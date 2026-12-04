import * as THREE from 'three';
import { Viewer, Hit, Mode, type ExplodeMode } from './viewer';
import { loadModel, sha256, setNativeStepConverter } from './loaders';
import * as desktop from './desktop';
import { PrintChecks, CancelledError, thresholds, legend, type Check } from './checks';
import { HttpWorkspaceStore, LocalStore, CommentStore, ReviewDoc, ReviewComment, Severity, newId, fingerprint, mergeDocs, isClosed, upgradeDoc } from './comments';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const viewer = new Viewer($('#view'));
const checks = new PrintChecks(viewer);
const localStore = new LocalStore();
const desktopStore = desktop.isDesktop ? new desktop.ReviewStore() : null;
let workspaceStore: HttpWorkspaceStore | null = null;

function readAndStripApiToken(): string {
  const params = new URLSearchParams(location.hash.slice(1));
  const fromHash = params.get('token')?.trim();
  if (fromHash) {
    sessionStorage.setItem('tandemcad:token', fromHash);
    params.delete('token');
    const rest = params.toString();
    history.replaceState(null, '', rest ? `#${rest}` : location.pathname + location.search);
    return fromHash;
  }
  return sessionStorage.getItem('tandemcad:token') || '';
}
const apiToken = desktop.isDesktop ? '' : readAndStripApiToken();
const apiHeaders = (): Record<string, string> => (apiToken ? { authorization: `Bearer ${apiToken}` } : {});
const apiUrl = (rel: string) => new URL(rel.replace(/^\//, ''), document.baseURI).toString();

type LibItem = { title: string; path: string; url: string; isWorkspace?: boolean; isLfsPointer?: boolean };
let library: LibItem[] = [];
let current: { path: string; title: string; sha: string; doc: ReviewDoc; store: CommentStore } | null = null;
let draft: Hit | null = null;
let draftId: string | null = null;
let activeId: string | null = null;
let severity: Severity = 'major';
let fileStatus = '';

const author = () => localStorage.getItem('review:author') || 'Joey';
const status = (s: string) => ($('#status').textContent = s);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------- loading ----------
async function open(
  buf: ArrayBuffer,
  path: string,
  title = path.split(/[\\/]/).pop()!,
  serverSha?: string,
  targetStore: CommentStore = desktopStore ?? localStore,
) {
  status(`Loading ${title}…`);
  const t0 = performance.now();
  let loaded;
  try { loaded = await loadModel(buf, path); }
  catch (e) { status(`${title}: ${(e as Error).message}`); return; }
  const { root, upAxis, rev, note } = loaded;
  const sha = rev ?? serverSha ?? await sha256(buf).catch(() => 'unhashed');
  // Load review BEFORE swapping the scene so a failed review load never leaves geometry & `current` mismatched.
  let doc: ReviewDoc;
  try { doc = await targetStore.load(path, sha, buf.byteLength); }
  catch (e) { status(`${title}: ${(e as Error).message}`); return; }
  if (current?.path === path && current.sha !== sha && viewer.model) {
    const ex = $<HTMLInputElement>('#explode');
    viewer.setExplode(0);
    try { checks.captureBaseline(`previous revision (${current.sha.slice(0, 8)})`, true); }
    catch { /* nothing usable to compare against */ }
    viewer.setExplode(+ex.value);
  }
  checks.clear(); // restore and dispose overlay geometry on the old meshes before they are replaced
  viewer.setModel(root, upAxis);
  checks.reset();
  kindSel.value = '';
  $('#chk-msg').textContent = '';
  syncChecks();
  current = { path, title, sha, doc, store: targetStore };
  draft = null; draftId = null; activeId = null;
  ($('#explode') as HTMLInputElement).value = '0';
  ($('#sec-axis') as HTMLSelectElement).value = '';
  $('#sec-val').textContent = ''; $('#explode-val').textContent = '';
  hideComposer();
  buildTree();
  renderComments();
  const tris = viewer.meshes.reduce((n, m) => n + (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3, 0);
  status(fileStatus = `${title}${note ? ` (${note})` : ''} · ${viewer.meshes.length} bodies · ${(tris / 1000).toFixed(0)}k tris · rev ${sha.slice(0, 8)} · ${Math.round(performance.now() - t0)} ms`);
  const want = new URLSearchParams(location.hash.slice(1)).get('c');
  if (want) focusComment(want);
}

async function openUrl(item: LibItem) {
  const res = await fetch(item.url, { headers: item.isWorkspace ? apiHeaders() : {} });
  if (res.status === 401) return status('Workspace requires token: open with #token=<TANDEMCAD_API_TOKEN>');
  if (!res.ok) return status(`Could not fetch ${item.url} (${res.status})`);
  const serverSha = res.headers.get('x-content-sha256') || undefined;
  const buf = await res.arrayBuffer();
  if (new TextDecoder().decode(buf.slice(0, 40)).startsWith('version https://git-lfs')) {
    return status(`${item.path} is a Git LFS pointer — run: git lfs pull --include "${item.path}"`);
  }
  const existingC = new URLSearchParams(location.hash.slice(1)).get('c');
  setHash(existingC ? { file: item.path, c: existingC } : { file: item.path });
  const targetStore = item.isWorkspace && workspaceStore ? workspaceStore : localStore;
  await open(buf, item.path, item.title, serverSha, targetStore);
}

function setHash(p: Record<string, string>) {
  const h = new URLSearchParams(p).toString();
  history.replaceState(null, '', `#${h}`);
}

async function initLibrary() {
  let workspaceActive = false;
  if (!desktop.isDesktop) {
    try {
      const wr = await fetch(apiUrl('api/workspace'), { headers: apiHeaders() });
      if (wr.status === 401) {
        status('Workspace auth required — reopen with #token=<TANDEMCAD_API_TOKEN> (refusing silent localStorage fallback)');
        return;
      }
      if (wr.ok && (wr.headers.get('content-type') || '').includes('json')) {
        const w = await wr.json();
        if (w.enabled) {
          workspaceActive = true;
          workspaceStore = new HttpWorkspaceStore(apiToken);
          library = (w.models || []).map((m: { path: string; openComments?: number; isLfsPointer?: boolean }) => ({
            title: `${m.path}${m.openComments ? ` (${m.openComments} open)` : ''}${m.isLfsPointer ? ' [LFS pointer]' : ''}`,
            path: m.path,
            url: apiUrl(`api/workspace/file?path=${encodeURIComponent(m.path)}`),
            isWorkspace: true,
            isLfsPointer: !!m.isLfsPointer,
          }));
        }
      }
    } catch { /* fall back to static library.json */ }
  }
  if (!workspaceActive) {
    try {
      // library.local.json (gitignored) wins in dev; library.json is what a deployment ships
      for (const f of ['library.local.json', 'library.json']) {
        const r = await fetch(f);
        if (r.ok && (r.headers.get('content-type') || '').includes('json')) { library = (await r.json()).items; break; }
      }
    } catch { library = []; }
  }
  const sel = $<HTMLSelectElement>('#library');
  for (const it of library) sel.add(new Option(it.title, it.path));
  sel.onchange = () => { const it = library.find((i) => i.path === sel.value); if (it) openUrl(it); };
  const want = new URLSearchParams(location.hash.slice(1)).get('file');
  const it = library.find((i) => i.path === want) || library.find((i) => !i.isLfsPointer) || library[0];
  if (it) { sel.value = it.path; await openUrl(it); }
  else status(workspaceActive ? 'No models found in workspace; export STL/STEP files or drop a file' : 'Drop a 3MF, STEP, STL or GLB anywhere, or press File');
}

// ---------- desktop: native open, drop, live reload ----------
async function openNative(path: string) {
  await open(await desktop.readFile(path), path);
  await desktop.watch(path);
  reviewWatched = null;
}
let reviewWatched: string | null = null; // the review folder may not exist until the first save, so watch again then
if (desktop.isDesktop) {
  setNativeStepConverter(desktop.convertStep);
  $('#file').addEventListener('click', async (e) => {
    e.preventDefault(); // use the native dialog so we get a real path
    const p = await desktop.pickFile();
    if (p) await openNative(p);
  }, true);
  desktop.onDropPaths((p) => openNative(p));
  // A CAD program re-exported the file: reload in place. Comments for the old
  // revision are flagged by the existing hash check.
  desktop.onFileChanged(async (p) => {
    if (current?.path !== p) return;
    await open(await desktop.readFile(p), p);
    status(`${fileStatus} · reloaded ${new Date().toLocaleTimeString()}`);
  });
  // An agent (or another window) edited the review file: pick up its changes.
  desktop.onReviewChanged(async (p) => {
    const cur = current;
    if (cur?.path !== p || !desktopStore) return;
    const disk = await desktopStore.peek(p);
    if (!disk || current !== cur) return; // the user opened another model while we were reading
    // versions can tie while contents differ, so merge by comment id and compare contents
    const merged = mergeDocs(disk, cur.doc);
    const key = (d: ReviewDoc) => JSON.stringify([d.comments, d.deleted ?? []]);
    if (key(merged) === key(cur.doc)) return;
    Object.assign(cur.doc, merged);
    buildTree();
    renderComments();
  });
}

$<HTMLInputElement>('#file').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) await open(await f.arrayBuffer(), f.name, f.name, undefined, desktopStore ?? localStore);
};
document.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', async (e) => {
  e.preventDefault(); document.body.classList.remove('dragging');
  const f = e.dataTransfer?.files[0];
  if (f) await open(await f.arrayBuffer(), f.name, f.name, undefined, desktopStore ?? localStore);
});

// ---------- part tree ----------
function buildTree() {
  const ul = $('#tree');
  ul.innerHTML = '';
  // Assemblies: head each run of parts with its sub-assembly path, since
  // instance names like "bracket-1" repeat across sub-assemblies.
  const groupOf = (p: string) => p.split('/').slice(1, -1).join(' / ');
  const grouped = new Set(viewer.meshes.map((m) => groupOf(m.userData.part))).size > 1;
  let lastGroup: string | null = null;
  for (const m of viewer.meshes) {
    const g = groupOf(m.userData.part);
    if (grouped && g !== lastGroup) {
      const h = document.createElement('li');
      h.className = 'grp';
      h.textContent = g || '(top level)';
      ul.appendChild(h);
      lastGroup = g;
    }
    const li = document.createElement('li');
    li.dataset.part = m.userData.part;
    const col = '#' + (m.userData.baseColor as number).toString(16).padStart(6, '0');
    const n = current!.doc.comments.filter((c) => c.part === m.userData.part && !isClosed(c)).length;
    li.innerHTML = `<input type="checkbox" ${m.visible ? 'checked' : ''}/><span class="sw" style="background:${col}"></span>
      <span class="nm" title="${esc(m.userData.part)}">${esc(m.name)}</span>
      ${m.userData.kind === 'modifier' ? '<span class="mod">modifier</span>' : ''}${n ? `<span class="cnt">${n}</span>` : ''}`;
    const cb = li.querySelector('input')!;
    cb.onclick = (e) => { e.stopPropagation(); viewer.setVisible(m, cb.checked); };
    li.onclick = () => selectMesh(m);
    li.ondblclick = () => { viewer.isolate(viewer.meshes.every((x) => x === m || !x.visible) ? null : m); syncTreeChecks(); };
    ul.appendChild(li);
  }
}
function syncTreeChecks() {
  for (const li of Array.from(document.querySelectorAll<HTMLLIElement>('#tree li'))) {
    const m = viewer.meshes.find((x) => x.userData.part === li.dataset.part);
    if (m) li.querySelector('input')!.checked = m.visible;
  }
}
function selectMesh(m: THREE.Mesh | null) {
  viewer.select(m);
  for (const li of Array.from(document.querySelectorAll<HTMLLIElement>('#tree li'))) li.classList.toggle('sel', !!m && li.dataset.part === m.userData.part);
  const info = $('#info');
  if (!m) { info.innerHTML = ''; return; }
  const box = new THREE.Box3().setFromObject(m);
  const size = box.getSize(new THREE.Vector3()); // the viewer shows every model in mm
  const st = m.userData.settings as Record<string, string> | undefined;
  info.innerHTML = `<h3>Selected</h3><div><code>${esc(m.userData.part)}</code></div>
    <div>Bounds ${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} mm</div>
    ${st ? `<div>Slicer overrides: ${Object.entries(st).map(([k, v]) => `<code>${esc(k)}=${esc(v)}</code>`).join(' ')}</div>` : ''}`;
  if ($<HTMLSelectElement>('#filter').value === 'part') renderComments();
}

// ---------- modes ----------
function setMode(mode: Mode) {
  viewer.mode = mode;
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('#modes button'))) b.classList.toggle('on', b.dataset.mode === mode);
  $('#measure').hidden = mode !== 'measure';
  if (mode !== 'measure') viewer.measure.cancelPending();
  status(mode === 'pin' ? 'Tap the spot you want to comment on' : mode === 'measure' ? 'Tap two points to measure (snaps to corners)' : fileStatus);
}
for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('#modes button'))) b.onclick = () => setMode(b.dataset.mode as Mode);

viewer.onPick = (hit) => {
  if (viewer.mode === 'pin') {
    if (!hit) return;
    startDraft(hit);
    return;
  }
  selectMesh(hit?.mesh ?? null);
};
viewer.onMeasure = (t) => { $('#meas-msg').textContent = t ?? ''; if (t) status(t); };
for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('#meas-kind button'))) {
  b.onclick = () => {
    viewer.measure.setKind(b.dataset.k as 'distance' | 'angle');
    for (const o of Array.from(document.querySelectorAll('#meas-kind button'))) o.classList.toggle('on', o === b);
  };
}
$('#meas-undo').onclick = () => viewer.measure.undo();
$('#meas-clear').onclick = () => viewer.clearMeasure();

// ---------- composer ----------
function startDraft(hit: Hit) {
  draft = hit;
  draftId = newId();
  viewer.clearPins();
  drawPins();
  viewer.addPin('draft', '+', hit.part, hit.local.toArray() as [number, number, number], 'draft', () => {});
  selectMesh(hit.mesh);
  $('#c-target').innerHTML = `On <code>${esc(hit.mesh.name)}</code> at (${hit.local.toArray().map((v) => v.toFixed(1)).join(', ')})`;
  $('#composer').hidden = false;
  document.body.classList.add('show-right');
  $<HTMLTextAreaElement>('#c-text').focus();
}
function hideComposer() {
  $('#composer').hidden = true;
  $<HTMLTextAreaElement>('#c-text').value = '';
  $<HTMLTextAreaElement>('#c-fix').value = '';
  draft = null;
  draftId = null;
}
for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>('#c-sev button'))) b.onclick = () => {
  severity = b.dataset.v as Severity;
  for (const x of Array.from(document.querySelectorAll('#c-sev button'))) x.classList.toggle('on', x === b);
};
$('#c-cancel').onclick = () => { hideComposer(); renderComments(); };
$<HTMLFormElement>('#composer').onsubmit = async (e) => {
  e.preventDefault();
  if (!draft || !current) return;
  const now = new Date().toISOString();
  const id = draftId ?? newId();
  draftId = id;
  const c: ReviewComment = {
    id, part: draft.part,
    anchor: { p: round(draft.local.toArray()), n: round(draft.normal.toArray()) },
    severity, text: $<HTMLTextAreaElement>('#c-text').value.trim(),
    fix: $<HTMLTextAreaElement>('#c-fix').value.trim() || undefined,
    selectors: selectorsFor(draft),
    status: 'open', author: author(), created: now, updated: now, rev: current.sha,
  };
  const existingIdx = current.doc.comments.findIndex((x) => x.id === id);
  if (existingIdx >= 0) current.doc.comments[existingIdx] = c;
  else current.doc.comments.push(c);
  try {
    await current.store.save(current.doc);
  } catch (err) {
    current.doc.comments = current.doc.comments.filter((x) => x.id !== id);
    status(`Save failed: ${(err as Error).message}`);
    return;
  }
  if (desktop.isDesktop && reviewWatched !== current.path) { reviewWatched = current.path; desktop.watch(current.path).catch((err) => console.warn('could not watch the review file', err)); }
  hideComposer();
  activeId = c.id;
  buildTree();
  renderComments();
};
function selectorsFor(hit: Hit): ReviewComment['selectors'] {
  const g = hit.mesh.geometry;
  g.computeBoundingBox();
  const b = g.boundingBox!;
  const c = b.getCenter(new THREE.Vector3());
  const size = b.getSize(new THREE.Vector3());
  const tris = g.index ? g.index.count / 3 : g.attributes.position.count / 3;
  return {
    partName: hit.mesh.name,
    bbox: round6([b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z]),
    centroid: round(c.toArray()),
    fingerprint: fingerprint(g.attributes.position.count, tris, round(size.toArray())),
  };
}
const round6 = (a: number[]) => a.map((v) => Math.round(v * 1000) / 1000) as [number, number, number, number, number, number];
const round = (a: number[]) => a.map((v) => Math.round(v * 1000) / 1000) as [number, number, number];

// ---------- comment list + pins ----------
function visibleComments(): ReviewComment[] {
  if (!current) return [];
  const f = $<HTMLSelectElement>('#filter').value;
  return current.doc.comments.filter((c) =>
    f === 'all' ? true : f === 'part' ? c.part === viewer.selected?.userData.part : !isClosed(c));
}
function drawPins() {
  if (!current) return;
  current.doc.comments.forEach((c, i) => {
    const cls = isClosed(c) ? 'done' : c.severity;
    viewer.addPin(c.id, String(i + 1), c.part, c.anchor.p, cls, () => focusComment(c.id));
  });
  viewer.highlightPin(activeId);
}
function renderComments() {
  viewer.clearPins();
  drawPins();
  if (draft) viewer.addPin('draft', '+', draft.part, draft.local.toArray() as [number, number, number], 'draft', () => {});
  const ol = $('#comments');
  ol.innerHTML = '';
  if (!current) return;
  const all = current.doc.comments;
  $('#open-count').textContent = String(all.filter((c) => !isClosed(c)).length || '');
  for (const c of visibleComments()) {
    const n = all.indexOf(c) + 1;
    const li = document.createElement('li');
    li.className = `${esc(c.severity)} ${isClosed(c) ? 'done' : ''} ${c.id === activeId ? 'active' : ''} ${c.rev !== current.sha ? 'stale' : ''}`;
    const missing = !viewer.meshes.some((m) => m.userData.part === c.part);
    li.innerHTML = `<div class="meta"><b>#${n}</b><span>${esc(c.severity)}</span><span>${esc(c.part.split('/').pop()!)}</span>
        <span>${esc(c.author)}</span><span>${new Date(c.created).toLocaleString()}</span>${c.status !== 'open' ? `<span>${esc(c.status)}</span>` : ''}
        ${missing ? '<span style="color:var(--blocker)">part not in this file</span>' : ''}</div>
      <div class="txt">${esc(c.text)}</div>${c.fix ? `<div class="fix">${esc(c.fix)}</div>` : ''}
      ${c.resolved?.note ? `<div class="meta">Resolution: ${esc(c.resolved.note)}</div>` : ''}
      <div class="acts">${c.status !== 'fixed' && c.status !== 'wontfix'
        ? '<button data-a="fixed" class="btn">Fixed</button><button data-a="wontfix" class="btn">Won\'t fix</button>'
        : '<button data-a="open" class="btn">Reopen</button>'}
        <button data-a="link" class="btn">Link</button><button data-a="del" class="btn">Delete</button></div>`;
    li.onclick = (e) => {
      const a = (e.target as HTMLElement).dataset.a;
      if (a) return act(c, a);
      focusComment(c.id);
    };
    ol.appendChild(li);
  }
  if (!ol.children.length) ol.innerHTML = `<li class="done" style="border-left-color:var(--line)">No ${$<HTMLSelectElement>('#filter').value === 'all' ? '' : 'matching '}comments. Pick <b>Comment</b> and tap the part.</li>`;
}
async function act(c: ReviewComment, a: string) {
  if (!current) return;
  const session = current;
  const snapshot = JSON.stringify(session.doc);
  if (a === 'del') {
    if (!confirm('Delete this comment?')) return;
    session.doc.comments = session.doc.comments.filter((x) => x !== c);
    session.doc.deleted = [...(session.doc.deleted ?? []), c.id];
  } else if (a === 'link') {
    setHash({ file: session.path, c: c.id });
    await navigator.clipboard?.writeText(location.href).catch(() => {});
    status('Link copied');
    return;
  } else if (a === 'open') {
    c.status = 'open'; delete c.resolved; c.updated = new Date().toISOString();
  } else {
    const note = prompt(a === 'fixed' ? 'How was it fixed? (optional)' : 'Why not? (optional)') ?? undefined;
    c.status = a as 'fixed' | 'wontfix';
    c.resolved = { by: author(), at: new Date().toISOString(), rev: session.sha, note: note || undefined };
    c.updated = c.resolved.at;
  }
  try {
    await session.store.save(session.doc);
  } catch (err) {
    // Only roll back the doc we attempted to save; never overwrite a newly-opened model's `current.doc`.
    Object.assign(session.doc, JSON.parse(snapshot));
    if (current === session) status(`Save failed: ${(err as Error).message}`);
    return;
  }
  if (current === session) {
    buildTree();
    renderComments();
  }
}
function focusComment(id: string) {
  activeId = id;
  const c = current?.doc.comments.find((x) => x.id === id);
  const w = viewer.pinWorld(id);
  if (w) viewer.focus(w);
  if (c) selectMesh(viewer.meshes.find((m) => m.userData.part === c.part) ?? null);
  renderComments();
  document.querySelector('#comments li.active')?.scrollIntoView({ block: 'nearest' });
}
$('#filter').onchange = renderComments;

// ---------- export / import ----------
$('#export').onclick = () => {
  if (!current) return;
  const blob = new Blob([JSON.stringify(current.doc, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = current.path.split('/').pop() + '.review.json';
  a.click();
};
$<HTMLInputElement>('#import').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f || !current) return;
  const doc = upgradeDoc(JSON.parse(await f.text()), current.doc.file);
  const have = new Set(current.doc.comments.map((c) => c.id));
  const gone = new Set(current.doc.deleted ?? []);
  for (const c of doc.comments) if (!have.has(c.id) && !gone.has(c.id)) current.doc.comments.push(c);
  try { await current.store.save(current.doc); }
  catch (err) { status(`Import save failed: ${(err as Error).message}`); return; }
  buildTree(); renderComments();
};

// ---------- view controls ----------
const explode = () => {
  const f = +$<HTMLInputElement>('#explode').value;
  viewer.setExplode(f, $<HTMLSelectElement>('#explode-mode').value as ExplodeMode);
  $('#explode-val').textContent = f ? `${Math.round(f * 100)}%` : '';
  if ($<HTMLSelectElement>('#sec-axis').value) sec(); // the cut tracks the exploded extent
};
$('#explode').oninput = explode; $('#explode-mode').onchange = explode;
const sec = () => {
  const r = viewer.setSection(($<HTMLSelectElement>('#sec-axis').value || null) as any, +$<HTMLInputElement>('#sec-pos').value, $<HTMLInputElement>('#sec-flip').checked);
  $('#sec-val').textContent = r ? `Cut at ${r.at.toFixed(1)} of ${r.span.toFixed(1)} mm` : '';
};
$('#sec-axis').onchange = sec; $('#sec-pos').oninput = sec; $('#sec-flip').onchange = sec;
$<HTMLInputElement>('#show-mod').onchange = (e) => { viewer.showModifiers((e.target as HTMLInputElement).checked); syncTreeChecks(); };
$<HTMLSelectElement>('#views').onchange = (e) => viewer.view((e.target as HTMLSelectElement).value);
$('#fit').onclick = () => viewer.fit();
$('#toggle-left').onclick = () => { document.body.classList.toggle('show-left'); document.body.classList.remove('show-right'); };
$('#toggle-right').onclick = () => { document.body.classList.toggle('show-right'); document.body.classList.remove('show-left'); };
$('#view').addEventListener('pointerdown', () => document.body.classList.remove('show-left', 'show-right'));
document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).matches('input, textarea, select')) return;
  const k = e.key.toLowerCase();
  if (k === 's') setMode('select');
  if (k === 'c') setMode('pin');
  if (k === 'm') setMode('measure');
  if (k === 'z' && viewer.mode === 'measure' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) viewer.measure.undo();
  if (k === 'f') viewer.fit();
  if (k === 'escape') { hideComposer(); setMode('select'); renderComments(); }
});

initLibrary();

// ---------- print checks ----------
const kindSel = $<HTMLSelectElement>('#chk-kind');
function syncChecks() {
  const k = kindSel.value as Check | '';
  for (const c of ['overhang', 'wall', 'distance']) $(`#chk-th-${c}`).hidden = c !== k;
  const lg = $('#chk-legend');
  lg.hidden = !k;
  if (k) {
    const l = legend(k);
    (lg.querySelector('.bar') as HTMLElement).style.background = l.gradient;
    lg.querySelector('.ticks')!.innerHTML = l.ticks.map((t) => `<span>${esc(t)}</span>`).join('');
  }
}
async function runCheck() {
  const k = kindSel.value as Check | '';
  if (!k) { checks.clear(); $('#chk-msg').textContent = ''; return syncChecks(); }
  syncChecks();
  $('#chk-msg').textContent = 'Computing…';
  try {
    $('#chk-msg').textContent = (await checks.run(k, (f) => ($('#chk-msg').textContent = `Computing… ${Math.round(f * 100)}%`))).text;
  } catch (e) { if (!(e instanceof CancelledError)) $('#chk-msg').textContent = (e as Error).message; }
}
checks.onBaseline = (l) => ($('#chk-base-info').textContent = l ? `Baseline: ${l}` : '');
kindSel.onchange = runCheck;
$('#chk-run').onclick = runCheck;
$('#chk-base').onclick = () => {
  try { checks.captureBaseline(`${current?.title ?? 'model'} at ${new Date().toLocaleTimeString()}`); }
  catch (e) { $('#chk-msg').textContent = (e as Error).message; }
};
const bindTh = (id: string, set: (v: number) => void) => {
  $<HTMLInputElement>(id).onchange = (e) => { const v = +(e.target as HTMLInputElement).value; if (v > 0) { set(v); syncChecks(); checks.repaint(); } };
};
bindTh('#th-overhang', (v) => (thresholds.overhang = Math.min(80, Math.max(20, v))));
bindTh('#th-wall', (v) => (thresholds.thinWall = v));
bindTh('#th-dist', (v) => (thresholds.distRange = v));
(window as any).pmcChecks = checks; // for agents / debugging, next to the planned window.pmc
