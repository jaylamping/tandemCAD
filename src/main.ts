import * as THREE from 'three';
import { Viewer, type Hit, type Mode, type ExplodeMode, type Finish } from './viewer';
import { loadModel, sha256, setNativeStepConverter } from './loaders';
import * as desktop from './desktop';
import { PrintChecks, CancelledError, thresholds, legend, type Check } from './checks';
import {
  HttpWorkspaceStore,
  LocalStore,
  type CommentStore,
  type ReviewDoc,
  type ReviewComment,
  type Severity,
  newId,
  fingerprint,
  mergeDocs,
  isClosed,
  upgradeDoc,
} from './comments';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const $$ = <T extends HTMLElement = HTMLElement>(s: string) => Array.from(document.querySelectorAll<T>(s));
const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const viewer = new Viewer($('#view'));
const checks = new PrintChecks(viewer);
const localStore = new LocalStore();
const desktopStore = desktop.isDesktop ? new desktop.ReviewStore() : null;
let workspaceStore: HttpWorkspaceStore | null = null;

// ---------- auth & URL helpers ----------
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

function setHash(p: Record<string, string>) {
  const h = new URLSearchParams(p).toString();
  history.replaceState(null, '', `#${h}`);
}

// ---------- data model for grouped workspace library ----------
type RawModel = {
  title: string;
  path: string;
  url: string;
  ext: string;
  size: number;
  openComments: number;
  isWorkspace?: boolean;
  isLfsPointer?: boolean;
};

type ModelEntry = {
  stem: string;
  folder: string;
  region: string;
  displayName: string;
  stl?: RawModel;
  step?: RawModel;
  other?: RawModel;
  all: RawModel[];
  isAllLfs: boolean;
};

let rawModels: RawModel[] = [];
let entries: ModelEntry[] = [];
let activeRegion = 'all';
let searchQuery = '';
let hideLfs = true;
const collapsedGroups = new Set<string>();

let current: {
  path: string;
  title: string;
  folder: string;
  ext: string;
  entry?: ModelEntry;
  sha: string;
  doc: ReviewDoc;
  store: CommentStore;
} | null = null;

let loadSeq = 0;
let activeAbort: AbortController | null = null;

let draft: Hit | null = null;
let draftId: string | null = null;
let activeId: string | null = null;
let severity: Severity = 'major';
let commentFilter: 'open' | 'all' | 'part' = 'open';
let pendingCardAction: { id: string; kind: 'fixed' | 'wontfix' | 'del' } | null = null;
let userChoseFinish = false;

let activeDock: 'section' | 'explode' | 'measure' | null = null;
let sectionAxis: 'x' | 'y' | 'z' | null = null;
let lastSectionAxis: 'x' | 'y' | 'z' = 'z';
let sectionFlip = false;
let explodeMode: ExplodeMode = 'radial';
let activeCheck: Check | '' = '';

const author = () => localStorage.getItem('review:author') || 'Joey';

// ---------- formatting helpers ----------
const ACRONYMS = new Set(['RS00', 'RS01', 'RS02', 'RS03', 'RS04', 'CAD', 'STL', 'STEP', 'GLB', '3MF', 'PCB', 'IMU', 'LED', 'USB', 'HDMI', 'PETG', 'PLA', 'ABS', 'ASA', 'TPU', 'DOF', 'ROM', 'CNC', 'M2', 'M3', 'M4', 'M5', 'M6', 'M8']);

function humanizeToken(raw: string): string {
  return raw
    .replace(/\.[^.]+$/, '')
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => {
      const up = w.toUpperCase();
      if (ACRONYMS.has(up) || /^V\d+$/.test(up)) return up;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

function regionOfFolder(folder: string): string {
  if (!folder) return 'Root';
  const segs = folder.split('/').filter(Boolean);
  const meaningful = segs.filter((s) => !['cad', 'exports', 'export', 'models', 'parts', 'stl', 'step', 'out', 'dist'].includes(s.toLowerCase()));
  if (meaningful.length >= 2 && ['reference', 'ref', 'vendor', 'fixtures', 'archive'].includes(meaningful[0].toLowerCase())) {
    const prefix = meaningful[0].toLowerCase() === 'reference' ? 'Ref' : humanizeToken(meaningful[0]);
    return `${prefix} · ${humanizeToken(meaningful[meaningful.length - 1])}`;
  }
  const pick = meaningful[meaningful.length - 1] ?? segs[segs.length - 1] ?? 'Root';
  return humanizeToken(pick);
}

function regionOrder(region: string): number {
  if (region.startsWith('Ref ·')) return 2;
  if (region.startsWith('Vendor ·')) return 3;
  if (region.startsWith('Fixtures')) return 4;
  return 0;
}

function fmtBytes(n: number): string {
  if (!n || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtRelative(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const diff = Math.max(0, (Date.now() - t) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function entryOpenCount(e: ModelEntry): number {
  return e.all.reduce((sum, r) => sum + (r.openComments || 0), 0);
}

function preferredVariant(e: ModelEntry): RawModel {
  const nonLfs = e.all.filter((r) => !r.isLfsPointer);
  const pool = nonLfs.length ? nonLfs : e.all;
  return (
    pool.find((r) => r.ext === 'glb' || r.ext === 'gltf') ||
    pool.find((r) => r.ext === '3mf') ||
    pool.find((r) => r.ext === 'stl') ||
    pool.find((r) => r.ext === 'step' || r.ext === 'stp') ||
    pool[0]
  );
}

// ---------- toasts & loading ----------
function toast(
  msg: string,
  kind: 'info' | 'ok' | 'warn' | 'err' = 'info',
  action?: { label: string; onClick: () => void },
  ttl = 4200,
) {
  const stack = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<span class="toast-dot"></span><span>${esc(msg)}</span>`;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-act';
    btn.textContent = action.label;
    btn.onclick = () => {
      el.remove();
      action.onClick();
    };
    el.appendChild(btn);
  }
  stack.appendChild(el);
  while (stack.children.length > 3) stack.firstElementChild?.remove();
  if (ttl > 0) setTimeout(() => el.remove(), ttl);
}

function showLoading(title: string, sub: string) {
  $('#loading-title').textContent = title;
  $('#loading-sub').textContent = sub;
  $('#loading').hidden = false;
}
function hideLoading() {
  $('#loading').hidden = true;
}
$('#loading-cancel').onclick = () => {
  loadSeq++;
  activeAbort?.abort();
  activeAbort = null;
  hideLoading();
  renderModelList();
  toast('Load cancelled', 'info', undefined, 2000);
};

// ---------- build grouped workspace catalog ----------
function rebuildEntries() {
  const map = new Map<string, ModelEntry>();
  for (const m of rawModels) {
    const stem = m.path.replace(/\.(stl|step|stp|3mf|glb|gltf)$/i, '');
    const slash = m.path.lastIndexOf('/');
    const folder = slash >= 0 ? m.path.slice(0, slash) : '';
    const file = slash >= 0 ? m.path.slice(slash + 1) : m.path;
    let e = map.get(stem);
    if (!e) {
      e = {
        stem,
        folder,
        region: regionOfFolder(folder),
        displayName: humanizeToken(file),
        all: [],
        isAllLfs: true,
      };
      map.set(stem, e);
    }
    e.all.push(m);
    if (!m.isLfsPointer) e.isAllLfs = false;
    if (m.ext === 'stl' && (!e.stl || e.stl.isLfsPointer)) e.stl = m;
    else if ((m.ext === 'step' || m.ext === 'stp') && (!e.step || e.step.isLfsPointer)) e.step = m;
    else if (!e.other) e.other = m;
  }
  entries = Array.from(map.values()).sort((a, b) => {
    const ro = regionOrder(a.region) - regionOrder(b.region);
    if (ro !== 0) return ro;
    const rc = a.region.localeCompare(b.region);
    return rc !== 0 ? rc : a.displayName.localeCompare(b.displayName);
  });
}

function filteredEntries(): ModelEntry[] {
  const q = searchQuery.trim().toLowerCase();
  return entries.filter((e) => {
    if (hideLfs && e.isAllLfs) return false;
    if (activeRegion === '__notes__') {
      if (entryOpenCount(e) === 0) return false;
    } else if (activeRegion !== 'all' && e.region !== activeRegion) {
      return false;
    }
    if (!q) return true;
    return (
      e.displayName.toLowerCase().includes(q) ||
      e.stem.toLowerCase().includes(q) ||
      e.region.toLowerCase().includes(q)
    );
  });
}

function renderRegionPills() {
  const strip = $('#region-pills');
  const pool = entries.filter((e) => !hideLfs || !e.isAllLfs);
  const counts = new Map<string, number>();
  let noted = 0;
  for (const e of pool) {
    counts.set(e.region, (counts.get(e.region) || 0) + 1);
    if (entryOpenCount(e) > 0) noted++;
  }
  const pills: Array<{ id: string; label: string; count: number }> = [
    { id: 'all', label: 'All', count: pool.length },
  ];
  if (noted > 0) pills.push({ id: '__notes__', label: 'Noted', count: noted });
  if (counts.size > 1) {
    for (const [reg, n] of Array.from(counts.entries()).sort((a, b) => regionOrder(a[0]) - regionOrder(b[0]) || a[0].localeCompare(b[0]))) {
      pills.push({ id: reg, label: reg, count: n });
    }
  }
  if (activeRegion !== 'all' && !pills.some((p) => p.id === activeRegion)) activeRegion = 'all';

  strip.innerHTML = '';
  for (const p of pills) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `filter-chip${activeRegion === p.id ? ' on' : ''}`;
    b.innerHTML = `<span>${esc(p.label)}</span><span class="chip-n">${p.count}</span>`;
    b.onclick = () => {
      activeRegion = p.id;
      renderRegionPills();
      renderModelList();
    };
    strip.appendChild(b);
  }
}

function renderModelList() {
  const list = $('#model-list');
  const visible = filteredEntries();
  const lfsHiddenCount = entries.filter((e) => e.isAllLfs).length;
  const totalNonLfs = entries.length - lfsHiddenCount;

  $('#models-count').textContent = String(hideLfs ? totalNonLfs : entries.length);
  $('#lfs-count').textContent = lfsHiddenCount > 0 ? `(${lfsHiddenCount})` : '';
  $('#models-summary').textContent =
    entries.length === 0
      ? 'Drop a CAD file or click Open'
      : `${visible.length} ${visible.length === 1 ? 'part' : 'parts'}`;

  updatePartNav(visible);

  if (!visible.length) {
    list.innerHTML = `<div class="empty-state">
      <strong>${entries.length ? 'No matching parts' : 'No workspace models'}</strong>
      <p>${entries.length ? 'Clear the filter or toggle Hide LFS to view all files.' : 'Drop an STL, STEP, 3MF, or GLB anywhere on the canvas.'}</p>
    </div>`;
    return;
  }

  // Group by region
  const groups = new Map<string, ModelEntry[]>();
  for (const e of visible) {
    const arr = groups.get(e.region) || [];
    arr.push(e);
    groups.set(e.region, arr);
  }

  list.innerHTML = '';
  const showHeaders = groups.size > 1;
  for (const [region, items] of groups) {
    const grp = document.createElement('div');
    grp.className = `model-group${collapsedGroups.has(region) ? ' collapsed' : ''}`;

    if (showHeaders) {
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'group-head';
      head.innerHTML = `<svg class="group-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
        <span>${esc(region)}</span><span class="group-cnt">${items.length}</span>`;
      head.onclick = () => {
        if (collapsedGroups.has(region)) collapsedGroups.delete(region);
        else collapsedGroups.add(region);
        grp.classList.toggle('collapsed');
      };
      grp.appendChild(head);
    }

    const wrap = document.createElement('div');
    wrap.className = 'group-items';

    for (const e of items) {
      const isActive = !!current && (current.entry?.stem === e.stem || e.all.some((r) => r.path === current!.path));
      const row = document.createElement('div');
      row.className = `model-row${isActive ? ' active' : ''}${e.isAllLfs ? ' lfs' : ''}`;
      row.dataset.stem = e.stem;
      row.title = e.all.map((r) => r.path).join('\n');

      const openN = entryOpenCount(e);
      const pref = preferredVariant(e);
      const activeExt = isActive ? current!.ext : '';

      const fmtsHtml = e.all
        .map((r) => {
          const fmtLabel = r.ext === 'stp' ? 'STEP' : r.ext.toUpperCase();
          if (r.isLfsPointer) return `<span class="fmt-tag lfs-tag" title="Unpulled Git LFS pointer">LFS</span>`;
          const on = isActive && current!.path === r.path;
          return `<button type="button" class="fmt-tag${on ? ' on' : ''}" data-path="${esc(r.path)}" title="Open ${fmtLabel} (${fmtBytes(r.size)})">${fmtLabel}</button>`;
        })
        .join('');

      row.innerHTML = `<div class="mr-top">
          <span class="mr-name">${esc(e.displayName)}</span>
          ${openN > 0 ? `<span class="mr-notes">${openN}</span>` : ''}
        </div>
        <div class="mr-sub">
          <span class="mr-fmts">${fmtsHtml}</span>
          <span class="mr-size">${fmtBytes((isActive ? e.all.find((r) => r.path === current!.path) : pref)?.size || 0)}</span>
        </div>`;

      row.onclick = (ev) => {
        const fmtBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-path]');
        if (fmtBtn) {
          ev.stopPropagation();
          const target = e.all.find((r) => r.path === fmtBtn.dataset.path);
          if (target) openUrl(target, e);
          return;
        }
        // If already viewing a variant of this part, re-fit smoothly; otherwise open preferred format (STL first for instant load!)
        if (isActive && activeExt) {
          viewer.fit();
          closeMobileDrawers();
          return;
        }
        openUrl(pref, e);
        closeMobileDrawers();
      };
      wrap.appendChild(row);
    }

    grp.appendChild(wrap);
    list.appendChild(grp);
  }
}

function updatePartNav(visible: ModelEntry[]) {
  const nav = $('#part-nav');
  if (visible.length <= 1 || !current?.entry) {
    nav.hidden = true;
    return;
  }
  const idx = visible.findIndex((e) => e.stem === current!.entry!.stem);
  if (idx < 0) {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  $('#nav-pos').textContent = `${idx + 1} / ${visible.length}`;
}

function stepPart(delta: number) {
  const visible = filteredEntries();
  if (visible.length < 2) return;
  const idx = current?.entry ? visible.findIndex((e) => e.stem === current!.entry!.stem) : -1;
  const nextIdx = idx < 0 ? 0 : (idx + delta + visible.length) % visible.length;
  const nextEntry = visible[nextIdx];
  openUrl(preferredVariant(nextEntry), nextEntry);
}

$('#nav-prev').onclick = () => stepPart(-1);
$('#nav-next').onclick = () => stepPart(1);

// ---------- top bar part pill & telemetry ----------
function updateHeaderPart() {
  if (!current) {
    $('#part-folder').hidden = true;
    $('#part-title').textContent = 'No part loaded';
    $('#fmt-switch').hidden = true;
    $('#telemetry').hidden = true;
    return;
  }
  const folderLabel = current.entry ? current.entry.region : current.folder ? regionOfFolder(current.folder) : '';
  const folderEl = $('#part-folder');
  folderEl.textContent = folderLabel;
  folderEl.hidden = !folderLabel;
  $('#part-title').textContent = current.entry ? current.entry.displayName : humanizeToken(current.title);
  document.title = `${$('#part-title').textContent} — TandemCAD Studio`;

  const fmtEl = $('#fmt-switch');
  const hasBoth = !!(current.entry?.stl && !current.entry.stl.isLfsPointer && current.entry?.step && !current.entry.step.isLfsPointer);
  fmtEl.hidden = !hasBoth;
  if (hasBoth) {
    const isStep = current.ext === 'step' || current.ext === 'stp';
    for (const b of $$<HTMLButtonElement>('#fmt-switch button')) {
      b.classList.toggle('on', (b.dataset.fmt === 'step') === isStep);
    }
  }
}

function updateTelemetry(loadMs?: number) {
  if (!current || !viewer.model) {
    $('#telemetry').hidden = true;
    return;
  }
  const st = viewer.stats();
  $('#telemetry').hidden = false;
  $('#tel-dims').textContent = `${st.size[0].toFixed(1)} × ${st.size[1].toFixed(1)} × ${st.size[2].toFixed(1)} mm`;
  $('#tel-vol').textContent =
    st.volumeCm3 > 0.05
      ? `${st.volumeCm3.toFixed(1)} cm³ · ~${Math.round(st.petgGrams)} g PETG`
      : `${st.bodies} ${st.bodies === 1 ? 'body' : 'bodies'}`;
  $('#tel-tris').textContent = `${(st.tris / 1000).toFixed(st.tris >= 10000 ? 0 : 1)}k tris`;
  $('#tel-rev').textContent = `rev ${current.sha.slice(0, 7)}${loadMs != null ? ` · ${loadMs} ms` : ''}`;
}

for (const b of $$<HTMLButtonElement>('#fmt-switch button')) {
  b.onclick = () => {
    if (!current?.entry) return;
    const target = b.dataset.fmt === 'step' ? current.entry.step : current.entry.stl;
    if (target && target.path !== current.path) openUrl(target, current.entry);
  };
}

$('#part-pill-btn').onclick = () => {
  setLeftTab('models');
  openLeftPanel();
  $('#part-search').focus();
};

// ---------- loading pipeline (race-free via loadSeq + AbortController) ----------
async function openBuffer(
  buf: ArrayBuffer,
  path: string,
  title = path.split(/[\\/]/).pop()!,
  serverSha?: string,
  targetStore: CommentStore = desktopStore ?? localStore,
  entry?: ModelEntry,
  seq = ++loadSeq,
  signal?: AbortSignal,
) {
  const ext = (path.split('.').pop() || '').toLowerCase();
  const display = entry ? entry.displayName : humanizeToken(title);
  showLoading(
    display,
    ext === 'step' || ext === 'stp' ? 'Tessellating STEP via OpenCascade…' : `Parsing ${ext.toUpperCase()} geometry…`,
  );

  const t0 = performance.now();
  let loaded;
  try {
    loaded = await loadModel(buf, path, signal);
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || seq !== loadSeq) return;
    hideLoading();
    const fallbackStl = entry?.stl && !entry.stl.isLfsPointer && entry.stl.path !== path ? entry.stl : null;
    toast(
      `${display}: ${(err as Error).message}`,
      'err',
      fallbackStl ? { label: 'Open .STL instead', onClick: () => openUrl(fallbackStl, entry) } : undefined,
      8000,
    );
    return;
  }
  if (seq !== loadSeq) return;

  const { root, upAxis, rev } = loaded;
  const sha = rev ?? serverSha ?? (await sha256(buf).catch(() => 'unhashed'));
  if (seq !== loadSeq) return;

  let doc: ReviewDoc;
  try {
    doc = await targetStore.load(path, sha, buf.byteLength);
  } catch (err) {
    if (seq !== loadSeq) return;
    hideLoading();
    toast(`${display}: ${(err as Error).message}`, 'err', undefined, 6000);
    return;
  }
  if (seq !== loadSeq) return;

  // Same file re-exported: automatically snapshot previous geometry as baseline for Revision Diff
  if (current?.path === path && current.sha !== sha && viewer.model) {
    const exEl = $<HTMLInputElement>('#explode');
    viewer.setExplode(0);
    try {
      checks.captureBaseline(`previous rev (${current.sha.slice(0, 7)})`, true);
    } catch {
      /* ignore */
    }
    viewer.setExplode(+exEl.value);
  }

  checks.clear();
  viewer.setModel(root, upAxis);

  // Smart default finish unless user explicitly picked one
  if (!userChoseFinish) {
    const bodies = viewer.meshes.filter((m) => m.userData.kind !== 'modifier').length;
    setFinish(bodies > 1 ? 'palette' : 'white', false);
  }

  checks.reset();
  setActiveCheck('', false);

  const slash = path.lastIndexOf('/');
  current = {
    path,
    title,
    folder: slash >= 0 ? path.slice(0, slash) : '',
    ext,
    entry,
    sha,
    doc,
    store: targetStore,
  };

  // Sync open comment count back into workspace catalog
  const openN = doc.comments.filter((c) => !isClosed(c)).length;
  const rawHit = rawModels.find((r) => r.path === path);
  if (rawHit) rawHit.openComments = openN;

  // Reset per-model transient UI state
  draft = null;
  draftId = null;
  activeId = null;
  pendingCardAction = null;
  sectionAxis = null;
  sectionFlip = false;
  $('#sec-flip').classList.remove('on');
  $<HTMLInputElement>('#explode').value = '0';
  $('#explode-val').textContent = '0%';
  $('#sec-val').textContent = '';
  if (activeDock === 'section' || activeDock === 'explode') setDock(null);
  syncDockButtons();
  hideComposer();

  updateHeaderPart();
  updateTelemetry(Math.round(performance.now() - t0));
  buildTree();
  renderComments();
  renderRegionPills();
  renderModelList();
  hideLoading();

  // Scroll active model row gently into view
  if (entry) {
    document.querySelector(`.model-row[data-stem="${CSS.escape(entry.stem)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  const wantC = new URLSearchParams(location.hash.slice(1)).get('c');
  if (wantC) focusComment(wantC);
}

async function openUrl(item: RawModel, entry?: ModelEntry) {
  const seq = ++loadSeq;
  activeAbort?.abort();
  const abort = new AbortController();
  activeAbort = abort;

  const display = entry ? entry.displayName : humanizeToken(item.title);
  showLoading(display, `Fetching ${item.ext.toUpperCase()} (${fmtBytes(item.size) || 'stream'})…`);

  let res: Response;
  try {
    res = await fetch(item.url, {
      headers: item.isWorkspace ? apiHeaders() : {},
      signal: abort.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || seq !== loadSeq) return;
    hideLoading();
    toast(`Network error fetching ${display}`, 'err');
    return;
  }
  if (seq !== loadSeq) return;

  if (res.status === 401) {
    hideLoading();
    toast('Workspace requires token — reopen with #token=<TANDEMCAD_API_TOKEN>', 'err', undefined, 8000);
    return;
  }
  if (!res.ok) {
    hideLoading();
    toast(`Could not load ${display} (HTTP ${res.status})`, 'err');
    return;
  }

  const serverSha = res.headers.get('x-content-sha256') || undefined;
  let buf: ArrayBuffer;
  try {
    buf = await res.arrayBuffer();
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || seq !== loadSeq) return;
    hideLoading();
    toast(`Failed reading ${display}`, 'err');
    return;
  }
  if (seq !== loadSeq) return;

  if (new TextDecoder().decode(buf.slice(0, 40)).startsWith('version https://git-lfs')) {
    hideLoading();
    const sibling = entry?.all.find((r) => !r.isLfsPointer);
    toast(
      `${item.path} is an unpulled Git LFS pointer — run git lfs pull`,
      'warn',
      sibling ? { label: `Open ${sibling.ext.toUpperCase()}`, onClick: () => openUrl(sibling, entry) } : undefined,
      7000,
    );
    return;
  }

  const existingC = current?.path === item.path ? new URLSearchParams(location.hash.slice(1)).get('c') : null;
  setHash(existingC ? { file: item.path, c: existingC } : { file: item.path });
  const targetStore = item.isWorkspace && workspaceStore ? workspaceStore : localStore;
  await openBuffer(buf, item.path, item.title, serverSha, targetStore, entry, seq, abort.signal);
}

// ---------- workspace / static library boot ----------
async function initLibrary() {
  let workspaceActive = false;
  if (!desktop.isDesktop) {
    try {
      const wr = await fetch(apiUrl('api/workspace'), { headers: apiHeaders() });
      if (wr.status === 401) {
        toast('Workspace auth required — reopen with #token=<TANDEMCAD_API_TOKEN>', 'err', undefined, 0);
        $('#models-summary').textContent = 'Auth token required';
        return;
      }
      if (wr.ok && (wr.headers.get('content-type') || '').includes('json')) {
        const w = await wr.json();
        if (w.enabled) {
          workspaceActive = true;
          workspaceStore = new HttpWorkspaceStore(apiToken);
          if (w.rootName) {
            $('#ws-badge').textContent = w.rootName;
            $('#ws-badge').hidden = false;
          }
          rawModels = (w.models || []).map(
            (m: { path: string; size?: number; openComments?: number; isLfsPointer?: boolean }) => ({
              title: m.path.split('/').pop() || m.path,
              path: m.path,
              url: apiUrl(`api/workspace/file?path=${encodeURIComponent(m.path)}`),
              ext: (m.path.split('.').pop() || '').toLowerCase(),
              size: m.size || 0,
              openComments: m.openComments || 0,
              isWorkspace: true,
              isLfsPointer: !!m.isLfsPointer,
            }),
          );
        }
      }
    } catch {
      /* fall back to static library */
    }
  }

  if (!workspaceActive) {
    try {
      for (const f of ['library.local.json', 'library.json']) {
        const r = await fetch(f);
        if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
          const items = (await r.json()).items || [];
          rawModels = items.map((it: { title: string; path: string; url: string }) => ({
            title: it.title,
            path: it.path,
            url: it.url,
            ext: (it.path.split('.').pop() || '').toLowerCase(),
            size: 0,
            openComments: 0,
          }));
          break;
        }
      }
    } catch {
      rawModels = [];
    }
  }

  rebuildEntries();
  renderRegionPills();
  renderModelList();

  if (!entries.length) {
    setLeftTab('bodies');
    toast(
      workspaceActive
        ? 'No CAD exports found in workspace — drop an STL/STEP/3MF/GLB anywhere'
        : 'Drop an STL, STEP, 3MF, or GLB anywhere to start inspecting',
      'info',
      undefined,
      6000,
    );
    return;
  }

  const want = new URLSearchParams(location.hash.slice(1)).get('file');
  if (want) {
    const exactRaw = rawModels.find((r) => r.path === want);
    if (exactRaw) {
      const e = entries.find((x) => x.all.includes(exactRaw));
      await openUrl(exactRaw, e);
      return;
    }
  }
  const primaryPool = entries.filter((e) => !e.isAllLfs && regionOrder(e.region) === 0);
  const firstEntry =
    primaryPool.find((e) => (preferredVariant(e).size || 0) >= 120 * 1024) ||
    primaryPool[0] ||
    entries.find((e) => !e.isAllLfs) ||
    entries[0];
  await openUrl(preferredVariant(firstEntry), firstEntry);
}

// ---------- desktop (Tauri) bridge ----------
let reviewWatched: string | null = null;
async function openNative(path: string) {
  const buf = await desktop.readFile(path);
  await openBuffer(buf, path, desktop.fileName(path), undefined, desktopStore ?? localStore);
  await desktop.watch(path);
  reviewWatched = null;
}

if (desktop.isDesktop) {
  setNativeStepConverter(desktop.convertStep);
  $('#file').addEventListener(
    'click',
    async (e) => {
      e.preventDefault();
      const p = await desktop.pickFile();
      if (p) await openNative(p);
    },
    true,
  );
  desktop.onDropPaths((p) => openNative(p));
  desktop.onFileChanged(async (p) => {
    if (current?.path !== p) return;
    await openBuffer(await desktop.readFile(p), p, desktop.fileName(p), undefined, desktopStore ?? localStore);
    toast(`Reloaded ${desktop.fileName(p)} from disk`, 'ok');
  });
  desktop.onReviewChanged(async (p) => {
    const cur = current;
    if (cur?.path !== p || !desktopStore) return;
    const disk = await desktopStore.peek(p);
    if (!disk || current !== cur) return;
    const merged = mergeDocs(disk, cur.doc);
    const key = (d: ReviewDoc) => JSON.stringify([d.comments, d.deleted ?? []]);
    if (key(merged) === key(cur.doc)) return;
    Object.assign(cur.doc, merged);
    buildTree();
    renderComments();
    toast('Review updated externally', 'info', undefined, 2400);
  });
}

// Local file open + drag & drop
$<HTMLInputElement>('#file').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  if (!f) return;
  input.value = '';
  await openBuffer(await f.arrayBuffer(), f.name, f.name, undefined, desktopStore ?? localStore);
};
document.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('dragging');
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('dragging');
});
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const f = e.dataTransfer?.files[0];
  if (f) await openBuffer(await f.arrayBuffer(), f.name, f.name, undefined, desktopStore ?? localStore);
});

// ---------- sidebar search & filters ----------
const searchInput = $<HTMLInputElement>('#part-search');
const searchClear = $('#part-search-clear');
searchInput.oninput = () => {
  searchQuery = searchInput.value;
  searchClear.hidden = !searchQuery;
  renderModelList();
};
searchClear.onclick = () => {
  searchQuery = '';
  searchInput.value = '';
  searchClear.hidden = true;
  renderModelList();
  searchInput.focus();
};
$<HTMLInputElement>('#hide-lfs').onchange = (e) => {
  hideLfs = (e.target as HTMLInputElement).checked;
  renderRegionPills();
  renderModelList();
};

// ---------- left & right panel tabs & responsive drawers ----------
function setLeftTab(tab: 'models' | 'bodies') {
  for (const b of $$<HTMLButtonElement>('#left-tabs button')) b.classList.toggle('on', b.dataset.tab === tab);
  $('#tab-models').hidden = tab !== 'models';
  $('#tab-bodies').hidden = tab !== 'bodies';
}
for (const b of $$<HTMLButtonElement>('#left-tabs button')) {
  b.onclick = () => setLeftTab(b.dataset.tab as 'models' | 'bodies');
}

function setRightTab(tab: 'comments' | 'checks') {
  for (const b of $$<HTMLButtonElement>('#right-tabs button')) b.classList.toggle('on', b.dataset.rtab === tab);
  $('#rtab-comments').hidden = tab !== 'comments';
  $('#rtab-checks').hidden = tab !== 'checks';
}
for (const b of $$<HTMLButtonElement>('#right-tabs button')) {
  b.onclick = () => setRightTab(b.dataset.rtab as 'comments' | 'checks');
}

const isMobile = () => window.innerWidth <= 920;
function syncBackdrop() {
  $('#backdrop').hidden = !(isMobile() && (document.body.classList.contains('show-left') || document.body.classList.contains('show-right')));
}
function closeMobileDrawers() {
  document.body.classList.remove('show-left', 'show-right');
  syncBackdrop();
}
function openLeftPanel() {
  if (isMobile()) {
    document.body.classList.add('show-left');
    document.body.classList.remove('show-right');
    syncBackdrop();
  } else {
    document.body.classList.remove('collapse-left');
  }
}
function openRightPanel() {
  if (isMobile()) {
    document.body.classList.add('show-right');
    document.body.classList.remove('show-left');
    syncBackdrop();
  } else {
    document.body.classList.remove('collapse-right');
  }
}
$('#toggle-left').onclick = () => {
  if (isMobile()) {
    document.body.classList.toggle('show-left');
    document.body.classList.remove('show-right');
    syncBackdrop();
  } else {
    document.body.classList.toggle('collapse-left');
  }
};
$('#toggle-right').onclick = () => {
  if (isMobile()) {
    document.body.classList.toggle('show-right');
    document.body.classList.remove('show-left');
    syncBackdrop();
  } else {
    document.body.classList.toggle('collapse-right');
  }
};
$('#backdrop').onclick = closeMobileDrawers;
window.addEventListener('resize', syncBackdrop);

// ---------- bodies tree ----------
const EYE_OPEN = `<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 9s2.7-4.5 7-4.5S16 9 16 9s-2.7 4.5-7 4.5S2 9 2 9Z"/><circle cx="9" cy="9" r="2"/></svg>`;
const EYE_OFF = `<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 2.5 15.5 15.5M7.5 4.7A7 7 0 0 1 9 4.5c4.3 0 7 4.5 7 4.5a12 12 0 0 1-2.2 2.6M5.2 5.4A12 12 0 0 0 2 9s2.7 4.5 7 4.5c1 0 2-.2 2.8-.6"/></svg>`;

function buildTree() {
  const ul = $('#tree');
  ul.innerHTML = '';
  $('#bodies-count').textContent = viewer.meshes.length ? String(viewer.meshes.length) : '';
  if (!current || !viewer.meshes.length) return;

  const groupOf = (p: string) => p.split('/').slice(1, -1).join(' / ');
  const grouped = new Set(viewer.meshes.map((m) => groupOf(m.userData.part))).size > 1;
  let lastGroup: string | null = null;

  for (const m of viewer.meshes) {
    const g = groupOf(m.userData.part);
    if (grouped && g !== lastGroup) {
      const h = document.createElement('li');
      h.className = 'grp';
      h.textContent = g || 'Top Level';
      ul.appendChild(h);
      lastGroup = g;
    }
    const li = document.createElement('li');
    li.className = `body-item${!m.visible ? ' hidden-body' : ''}${viewer.selected === m ? ' sel' : ''}`;
    li.dataset.part = m.userData.part;
    const col = '#' + (m.userData.baseColor as number).toString(16).padStart(6, '0');
    const n = current.doc.comments.filter((c) => c.part === m.userData.part && !isClosed(c)).length;
    li.innerHTML = `<button type="button" class="eye-btn" title="Toggle visibility">${m.visible ? EYE_OPEN : EYE_OFF}</button>
      <span class="body-sw" style="background:${col}"></span>
      <span class="body-nm" title="${esc(m.userData.part)}">${esc(m.name)}</span>
      ${m.userData.kind === 'modifier' ? '<span class="mod-pill">MOD</span>' : ''}
      ${n ? `<span class="mr-notes">${n}</span>` : ''}`;

    const eye = li.querySelector<HTMLButtonElement>('.eye-btn')!;
    eye.onclick = (e) => {
      e.stopPropagation();
      viewer.setVisible(m, !m.visible);
      syncTreeChecks();
    };
    li.onclick = () => selectMesh(m);
    li.ondblclick = () => {
      viewer.isolate(viewer.meshes.every((x) => x === m || !x.visible) ? null : m);
      syncTreeChecks();
    };
    ul.appendChild(li);
  }
}

function syncTreeChecks() {
  for (const li of $$<HTMLLIElement>('#tree li.body-item')) {
    const m = viewer.meshes.find((x) => x.userData.part === li.dataset.part);
    if (!m) continue;
    li.classList.toggle('hidden-body', !m.visible);
    const eye = li.querySelector('.eye-btn');
    if (eye) eye.innerHTML = m.visible ? EYE_OPEN : EYE_OFF;
  }
}

function selectMesh(m: THREE.Mesh | null) {
  viewer.select(m);
  for (const li of $$<HTMLLIElement>('#tree li.body-item')) {
    li.classList.toggle('sel', !!m && li.dataset.part === m.userData.part);
  }
  const info = $('#info');
  if (!m) {
    info.hidden = true;
    info.innerHTML = '';
    if (commentFilter === 'part') renderComments();
    return;
  }
  const box = new THREE.Box3().setFromObject(m);
  const size = box.getSize(new THREE.Vector3());
  const st = m.userData.settings as Record<string, string> | undefined;
  info.hidden = false;
  info.innerHTML = `<h4>Selected Body</h4>
    <div><code>${esc(m.userData.part)}</code></div>
    <div class="bi-row">Bounds: ${size.x.toFixed(1)} × ${size.y.toFixed(1)} × ${size.z.toFixed(1)} mm</div>
    ${st ? `<div class="bi-row">Slicer: ${Object.entries(st).map(([k, v]) => `<code>${esc(k)}=${esc(v)}</code>`).join(' ')}</div>` : ''}`;
  if (commentFilter === 'part') renderComments();
}

$<HTMLInputElement>('#show-mod').onchange = (e) => {
  viewer.showModifiers((e.target as HTMLInputElement).checked);
  syncTreeChecks();
};
$('#bodies-show-all').onclick = () => {
  viewer.isolate(null);
  syncTreeChecks();
};

// ---------- studio finishes & display toggles ----------
function setFinish(f: Finish, userTriggered = true) {
  if (userTriggered) userChoseFinish = true;
  viewer.setFinish(f);
  for (const b of $$<HTMLButtonElement>('#finish-bar button')) {
    b.classList.toggle('on', b.dataset.finish === f);
  }
  buildTree();
}
for (const b of $$<HTMLButtonElement>('#finish-bar button')) {
  b.onclick = () => setFinish(b.dataset.finish as Finish, true);
}

let edgesOn = false;
let wireOn = false;
let gridOn = true;

function toggleEdges() {
  edgesOn = !edgesOn;
  viewer.setEdgesVisible(edgesOn);
  $('#btn-edges').classList.toggle('on', edgesOn);
}
function toggleWire() {
  wireOn = !wireOn;
  viewer.setWireframe(wireOn);
  $('#btn-wire').classList.toggle('on', wireOn);
}
function toggleGrid() {
  gridOn = !gridOn;
  viewer.setGridVisible(gridOn);
  $('#btn-grid').classList.toggle('on', gridOn);
}
$('#btn-edges').onclick = toggleEdges;
$('#btn-wire').onclick = toggleWire;
$('#btn-grid').onclick = toggleGrid;

$('#btn-shot').onclick = () => {
  const url = viewer.screenshot();
  const a = document.createElement('a');
  const stem = (current?.title || 'tandemcad').replace(/\.[^.]+$/, '');
  a.href = url;
  a.download = `${stem}-studio.png`;
  a.click();
  toast(`Saved ${a.download}`, 'ok', undefined, 2500);
};

// ---------- modes & contextual floating tool dock ----------
function setDock(dock: 'section' | 'explode' | 'measure' | null) {
  activeDock = dock;
  $('#tool-dock').hidden = !dock;
  $('#dock-section').hidden = dock !== 'section';
  $('#dock-explode').hidden = dock !== 'explode';
  $('#dock-measure').hidden = dock !== 'measure';
  if (dock === 'explode') {
    const canExplode = viewer.hasExplodable();
    $('#exp-single-note').hidden = canExplode;
    $<HTMLInputElement>('#explode').disabled = !canExplode;
  }
  syncDockButtons();
}

function syncDockButtons() {
  const expVal = +$<HTMLInputElement>('#explode').value;
  $('#btn-section').classList.toggle('on', activeDock === 'section' || sectionAxis !== null);
  $('#btn-explode').classList.toggle('on', activeDock === 'explode' || expVal > 0);
}

function setMode(mode: Mode) {
  viewer.mode = mode;
  document.body.classList.toggle('mode-pin', mode === 'pin');
  document.body.classList.toggle('mode-measure', mode === 'measure');
  for (const b of $$<HTMLButtonElement>('#modes button')) b.classList.toggle('on', b.dataset.mode === mode);

  const hint = $('#mode-hint');
  if (mode === 'pin') {
    hint.textContent = 'Click any surface to drop a review pin · Esc to exit';
    hint.hidden = false;
    if (activeDock === 'measure') setDock(null);
    viewer.measure.cancelPending();
  } else if (mode === 'measure') {
    hint.textContent = 'Click two points (snaps to vertices) · Z undo · Esc exit';
    hint.hidden = false;
    setDock('measure');
  } else {
    hint.hidden = true;
    viewer.measure.cancelPending();
    if (activeDock === 'measure') setDock(null);
  }
}
for (const b of $$<HTMLButtonElement>('#modes button')) {
  b.onclick = () => setMode(b.dataset.mode as Mode);
}

viewer.onPick = (hit) => {
  if (viewer.mode === 'pin') {
    if (!hit) return;
    startDraft(hit);
    return;
  }
  selectMesh(hit?.mesh ?? null);
};

viewer.onMeasure = (t) => {
  $('#meas-msg').textContent = t ?? (viewer.measure.kind === 'angle' ? 'Tap two faces' : 'Tap two points');
};
for (const b of $$<HTMLButtonElement>('#meas-kind button')) {
  b.onclick = () => {
    viewer.measure.setKind(b.dataset.k as 'distance' | 'angle');
    for (const o of $$<HTMLButtonElement>('#meas-kind button')) o.classList.toggle('on', o === b);
    $('#meas-msg').textContent = b.dataset.k === 'angle' ? 'Tap two faces' : 'Tap two points';
  };
}
$('#meas-undo').onclick = () => viewer.measure.undo();
$('#meas-clear').onclick = () => viewer.clearMeasure();

// Section cut controls
function applySection() {
  const pos = +$<HTMLInputElement>('#sec-pos').value;
  const r = viewer.setSection(sectionAxis, pos, sectionFlip);
  $('#sec-val').textContent = r ? `${r.at.toFixed(1)} / ${r.span.toFixed(1)} mm` : '';
  for (const b of $$<HTMLButtonElement>('#sec-axes button')) {
    b.classList.toggle('on', b.dataset.axis === sectionAxis);
  }
  syncDockButtons();
}

for (const b of $$<HTMLButtonElement>('#sec-axes button')) {
  b.onclick = () => {
    sectionAxis = b.dataset.axis as 'x' | 'y' | 'z';
    lastSectionAxis = sectionAxis;
    applySection();
  };
}
$<HTMLInputElement>('#sec-pos').oninput = applySection;
$('#sec-flip').onclick = () => {
  sectionFlip = !sectionFlip;
  $('#sec-flip').classList.toggle('on', sectionFlip);
  applySection();
};
$('#sec-close').onclick = () => {
  sectionAxis = null;
  applySection();
  setDock(null);
};

$('#btn-section').onclick = () => {
  if (activeDock === 'section') {
    sectionAxis = null;
    applySection();
    setDock(null);
  } else {
    if (viewer.mode === 'measure') setMode('select');
    sectionAxis = sectionAxis ?? lastSectionAxis;
    setDock('section');
    applySection();
  }
};

// Explode controls
function applyExplode() {
  const f = +$<HTMLInputElement>('#explode').value;
  viewer.setExplode(f, explodeMode);
  $('#explode-val').textContent = `${Math.round(f * 100)}%`;
  if (sectionAxis) applySection();
  syncDockButtons();
}
$<HTMLInputElement>('#explode').oninput = applyExplode;
for (const b of $$<HTMLButtonElement>('#exp-modes button')) {
  b.onclick = () => {
    explodeMode = b.dataset.em as ExplodeMode;
    for (const o of $$<HTMLButtonElement>('#exp-modes button')) o.classList.toggle('on', o === b);
    applyExplode();
  };
}
$('#exp-reset').onclick = () => {
  $<HTMLInputElement>('#explode').value = '0';
  applyExplode();
};
$('#exp-close').onclick = () => setDock(null);

$('#btn-explode').onclick = () => {
  if (activeDock === 'explode') {
    setDock(null);
  } else {
    if (viewer.mode === 'measure') setMode('select');
    setDock('explode');
  }
};

// Camera bar & turntable
for (const b of $$<HTMLButtonElement>('#cam-views button')) {
  b.onclick = () => viewer.view(b.dataset.view!);
}
$('#fit').onclick = () => viewer.fit();
$('#btn-turntable').onclick = () => viewer.setTurntable(!viewer.isTurntable());
viewer.onTurntableChange = (on) => $('#btn-turntable').classList.toggle('on', on);

// ---------- inline author editing (zero window.prompt) ----------
const authorPill = $('#author-pill');
const authorName = $('#author-name');
const authorInput = $<HTMLInputElement>('#author-input');
authorName.textContent = author();

authorPill.onclick = () => {
  authorPill.hidden = true;
  authorInput.hidden = false;
  authorInput.value = author();
  authorInput.focus();
  authorInput.select();
};
function commitAuthor() {
  const v = authorInput.value.trim();
  if (v) localStorage.setItem('review:author', v);
  authorName.textContent = author();
  authorInput.hidden = true;
  authorPill.hidden = false;
}
authorInput.onblur = commitAuthor;
authorInput.onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    authorInput.blur();
  } else if (e.key === 'Escape') {
    authorInput.value = author();
    authorInput.blur();
  }
};

// ---------- pin composer ----------
function startDraft(hit: Hit) {
  draft = hit;
  draftId = newId();
  viewer.clearPins();
  drawPins();
  viewer.addPin('draft', '+', hit.part, hit.local.toArray() as [number, number, number], 'draft', () => {});
  selectMesh(hit.mesh);
  $('#c-target').innerHTML = `<code>${esc(hit.mesh.name)}</code> · (${hit.local.toArray().map((v) => v.toFixed(1)).join(', ')})`;
  $('#composer').hidden = false;
  setRightTab('comments');
  openRightPanel();
  $<HTMLTextAreaElement>('#c-text').focus();
}

function hideComposer() {
  $('#composer').hidden = true;
  $<HTMLTextAreaElement>('#c-text').value = '';
  $<HTMLTextAreaElement>('#c-fix').value = '';
  draft = null;
  draftId = null;
}

for (const b of $$<HTMLButtonElement>('#c-sev button')) {
  b.onclick = () => {
    severity = b.dataset.v as Severity;
    for (const x of $$<HTMLButtonElement>('#c-sev button')) x.classList.toggle('on', x === b);
  };
}
$('#c-cancel').onclick = () => {
  hideComposer();
  renderComments();
};

const composerForm = $<HTMLFormElement>('#composer');
for (const ta of [$('#c-text'), $('#c-fix')]) {
  ta.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      composerForm.requestSubmit();
    }
  });
}

composerForm.onsubmit = async (e) => {
  e.preventDefault();
  if (!draft || !current) return;
  const text = $<HTMLTextAreaElement>('#c-text').value.trim();
  if (!text) return;

  const now = new Date().toISOString();
  const id = draftId ?? newId();
  draftId = id;
  const c: ReviewComment = {
    id,
    part: draft.part,
    anchor: { p: round(draft.local.toArray()), n: round(draft.normal.toArray()) },
    severity,
    text,
    fix: $<HTMLTextAreaElement>('#c-fix').value.trim() || undefined,
    selectors: selectorsFor(draft),
    status: 'open',
    author: author(),
    created: now,
    updated: now,
    rev: current.sha,
  };
  const existingIdx = current.doc.comments.findIndex((x) => x.id === id);
  if (existingIdx >= 0) current.doc.comments[existingIdx] = c;
  else current.doc.comments.push(c);

  try {
    await current.store.save(current.doc);
  } catch (err) {
    current.doc.comments = current.doc.comments.filter((x) => x.id !== id);
    toast(`Save failed: ${(err as Error).message}`, 'err');
    return;
  }

  if (desktop.isDesktop && reviewWatched !== current.path) {
    reviewWatched = current.path;
    desktop.watch(current.path).catch((err) => console.warn('could not watch review file', err));
  }
  hideComposer();
  activeId = c.id;
  syncCatalogOpenCount();
  buildTree();
  renderComments();
  toast('Review pin saved', 'ok', undefined, 2200);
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

// ---------- comment list, pins & inline actions ----------
function syncCatalogOpenCount() {
  if (!current) return;
  const openN = current.doc.comments.filter((c) => !isClosed(c)).length;
  const rawHit = rawModels.find((r) => r.path === current!.path);
  if (rawHit) {
    rawHit.openComments = openN;
    renderRegionPills();
    renderModelList();
  }
}

function visibleComments(): ReviewComment[] {
  if (!current) return [];
  return current.doc.comments.filter((c) =>
    commentFilter === 'all'
      ? true
      : commentFilter === 'part'
        ? c.part === viewer.selected?.userData.part
        : !isClosed(c),
  );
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
  if (draft) {
    viewer.addPin('draft', '+', draft.part, draft.local.toArray() as [number, number, number], 'draft', () => {});
  }

  const ol = $('#comments');
  ol.innerHTML = '';

  const all = current?.doc.comments ?? [];
  const openCount = all.filter((c) => !isClosed(c)).length;
  const headerBadge = $('#open-count');
  headerBadge.textContent = String(openCount);
  headerBadge.hidden = openCount === 0;
  $('#tab-open-count').textContent = openCount > 0 ? String(openCount) : '';

  if (!current) return;

  const list = visibleComments();
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty-state';
    li.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 21s6.5-5.1 6.5-10a6.5 6.5 0 1 0-13 0c0 4.9 6.5 10 6.5 10Z"/><circle cx="12" cy="11" r="2.2"/>
      </svg>
      <strong>${all.length ? 'No matching comments' : 'No review pins yet'}</strong>
      <p>${all.length ? 'Switch filter to All to see resolved notes.' : 'Drop a 3D pin directly onto any face or edge to flag an issue.'}</p>
      <button type="button" class="btn-primary" id="empty-pin-cta">Start Pin Mode (C)</button>`;
    li.querySelector<HTMLButtonElement>('#empty-pin-cta')!.onclick = () => {
      setMode('pin');
      closeMobileDrawers();
    };
    ol.appendChild(li);
    return;
  }

  for (const c of list) {
    const n = all.indexOf(c) + 1;
    const closed = isClosed(c);
    const missing = !viewer.meshes.some((m) => m.userData.part === c.part);
    const stale = !!current.sha && c.rev && c.rev !== current.sha;
    const agentStatus = c.status === 'claimed' || c.status === 'proposed' || c.status === 'suggested';
    const pending = pendingCardAction?.id === c.id ? pendingCardAction : null;

    const li = document.createElement('li');
    li.className = `c-card ${esc(c.severity)}${closed ? ' done' : ''}${c.id === activeId ? ' active' : ''}`;

    const threadHtml = c.thread?.length
      ? `<div class="c-thread">${c.thread.map((t) => `<div class="c-reply"><b>${esc(t.by)}</b>${esc(t.text)}</div>`).join('')}</div>`
      : '';

    let inlineHtml = '';
    if (pending?.kind === 'del') {
      inlineHtml = `<div class="inline-confirm" data-inline="1">
        <div class="inline-confirm-row">
          <span>Delete pin #${n}?</span>
          <div class="composer-acts">
            <button type="button" class="btn-ghost" data-ic="cancel">Cancel</button>
            <button type="button" class="btn-danger" data-ic="confirm-del">Delete</button>
          </div>
        </div>
      </div>`;
    } else if (pending?.kind === 'fixed' || pending?.kind === 'wontfix') {
      const lbl = pending.kind === 'fixed' ? 'How was it fixed? (optional)' : 'Reason for skipping? (optional)';
      inlineHtml = `<div class="inline-confirm" data-inline="1">
        <input type="text" class="ic-note" placeholder="${lbl}" />
        <div class="inline-confirm-row">
          <span>Mark as ${pending.kind === 'fixed' ? 'Fixed' : "Won't fix"}</span>
          <div class="composer-acts">
            <button type="button" class="btn-ghost" data-ic="cancel">Cancel</button>
            <button type="button" class="btn-primary" data-ic="confirm-res">Save</button>
          </div>
        </div>
      </div>`;
    }

    li.innerHTML = `<div class="c-top">
        <span class="c-num">#${n}</span>
        <span class="c-sev-tag">${esc(c.severity)}</span>
        <span class="c-part" title="${esc(c.part)}">${esc(c.part.split('/').pop() || c.part)}</span>
        ${c.status !== 'open' ? `<span class="c-status${agentStatus ? ' agent' : ''}">${esc(c.status)}</span>` : ''}
        ${stale ? '<span class="c-stale" title="Written on an earlier revision">old rev</span>' : ''}
        ${missing ? '<span class="c-missing">body missing</span>' : ''}
      </div>
      <div class="c-text">${esc(c.text)}</div>
      ${c.fix ? `<div class="c-fix">${esc(c.fix)}</div>` : ''}
      ${c.resolved?.note ? `<div class="c-res">Resolved by ${esc(c.resolved.by)}: ${esc(c.resolved.note)}</div>` : ''}
      ${threadHtml}
      <div class="c-meta-foot">
        <span>${esc(c.author)}</span>
        <span title="${esc(new Date(c.created).toLocaleString())}">${fmtRelative(c.created)}</span>
      </div>
      <div class="c-acts">
        ${
          !closed
            ? `<button type="button" data-a="fixed" class="c-act ok">Fixed</button>
               <button type="button" data-a="wontfix" class="c-act">Won't fix</button>`
            : `<button type="button" data-a="open" class="c-act">Reopen</button>`
        }
        <button type="button" data-a="link" class="c-act push-r">Link</button>
        <button type="button" data-a="del" class="c-act danger">Delete</button>
      </div>
      ${inlineHtml}`;

    li.onmouseenter = () => viewer.hoverPin(c.id);
    li.onmouseleave = () => viewer.hoverPin(null);

    li.onclick = (e) => {
      const target = e.target as HTMLElement;
      const ic = target.closest<HTMLElement>('[data-ic]')?.dataset.ic;
      if (ic) {
        e.stopPropagation();
        if (ic === 'cancel') {
          pendingCardAction = null;
          renderComments();
        } else if (ic === 'confirm-del') {
          pendingCardAction = null;
          commitCommentAction(c, 'del');
        } else if (ic === 'confirm-res' && pending && pending.kind !== 'del') {
          const note = li.querySelector<HTMLInputElement>('.ic-note')?.value.trim() || undefined;
          const kind = pending.kind;
          pendingCardAction = null;
          commitCommentAction(c, kind, note);
        }
        return;
      }
      if (target.closest('[data-inline="1"]')) {
        e.stopPropagation();
        return;
      }
      const a = target.closest<HTMLElement>('[data-a]')?.dataset.a;
      if (a) {
        e.stopPropagation();
        if (a === 'fixed' || a === 'wontfix' || a === 'del') {
          pendingCardAction = { id: c.id, kind: a };
          renderComments();
          const inp = ol.querySelector<HTMLInputElement>('.ic-note');
          if (inp) {
            inp.focus();
            inp.onkeydown = (ke) => {
              if (ke.key === 'Enter') {
                ke.preventDefault();
                const note = inp.value.trim() || undefined;
                pendingCardAction = null;
                commitCommentAction(c, a as 'fixed' | 'wontfix', note);
              } else if (ke.key === 'Escape') {
                pendingCardAction = null;
                renderComments();
              }
            };
          }
          return;
        }
        commitCommentAction(c, a as 'open' | 'link');
        return;
      }
      focusComment(c.id);
    };
    ol.appendChild(li);
  }
}

async function commitCommentAction(
  c: ReviewComment,
  a: 'fixed' | 'wontfix' | 'open' | 'del' | 'link',
  note?: string,
) {
  if (!current) return;
  const session = current;
  const snapshot = JSON.stringify(session.doc);

  if (a === 'link') {
    setHash({ file: session.path, c: c.id });
    await navigator.clipboard?.writeText(location.href).catch(() => {});
    toast('Deep link copied to clipboard', 'ok', undefined, 2200);
    return;
  }

  if (a === 'del') {
    session.doc.comments = session.doc.comments.filter((x) => x !== c);
    session.doc.deleted = [...(session.doc.deleted ?? []), c.id];
    if (activeId === c.id) activeId = null;
  } else if (a === 'open') {
    c.status = 'open';
    delete c.resolved;
    c.updated = new Date().toISOString();
  } else {
    c.status = a;
    c.resolved = { by: author(), at: new Date().toISOString(), rev: session.sha, note };
    c.updated = c.resolved.at;
  }

  try {
    await session.store.save(session.doc);
  } catch (err) {
    Object.assign(session.doc, JSON.parse(snapshot));
    if (current === session) toast(`Save failed: ${(err as Error).message}`, 'err');
    return;
  }

  if (current === session) {
    syncCatalogOpenCount();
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
  setRightTab('comments');
  renderComments();
  document.querySelector('#comments li.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

for (const b of $$<HTMLButtonElement>('#filter-pills button')) {
  b.onclick = () => {
    commentFilter = b.dataset.filter as 'open' | 'all' | 'part';
    for (const o of $$<HTMLButtonElement>('#filter-pills button')) o.classList.toggle('on', o === b);
    renderComments();
  };
}

// ---------- export / import review JSON ----------
$('#export').onclick = () => {
  if (!current) return;
  const blob = new Blob([JSON.stringify(current.doc, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = current.path.split('/').pop() + '.review.json';
  a.click();
  toast(`Exported ${a.download}`, 'ok', undefined, 2400);
};
$<HTMLInputElement>('#import').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f || !current) return;
  try {
    const doc = upgradeDoc(JSON.parse(await f.text()), current.doc.file);
    const have = new Set(current.doc.comments.map((c) => c.id));
    const gone = new Set(current.doc.deleted ?? []);
    let added = 0;
    for (const c of doc.comments) {
      if (!have.has(c.id) && !gone.has(c.id)) {
        current.doc.comments.push(c);
        added++;
      }
    }
    await current.store.save(current.doc);
    syncCatalogOpenCount();
    buildTree();
    renderComments();
    toast(`Imported ${added} new comment${added === 1 ? '' : 's'}`, 'ok');
  } catch (err) {
    toast(`Import failed: ${(err as Error).message}`, 'err');
  }
};

// ---------- print checks ----------
function syncChecksUI() {
  const k = activeCheck;
  for (const card of $$<HTMLButtonElement>('#check-cards button')) {
    card.classList.toggle('on', card.dataset.check === k);
  }
  $('#tab-check-dot').hidden = !k;
  $('#chk-run').hidden = !k;
  for (const c of ['overhang', 'wall', 'distance'] as const) {
    $(`#chk-th-${c}`).hidden = c !== k;
  }
  const lg = $('#chk-legend');
  lg.hidden = !k;
  if (k) {
    const l = legend(k);
    (lg.querySelector('.bar') as HTMLElement).style.background = l.gradient;
    lg.querySelector('.ticks')!.innerHTML = l.ticks.map((t) => `<span>${esc(t)}</span>`).join('');
  }
}

async function setActiveCheck(k: Check | '', runNow = true) {
  activeCheck = k;
  syncChecksUI();
  if (!k) {
    checks.clear();
    $('#chk-progress').hidden = true;
    $('#chk-msg').textContent = 'Select a print check to analyze visible bodies.';
    return;
  }
  if (runNow) await runCheck();
}

async function runCheck() {
  const k = activeCheck;
  if (!k) return;
  syncChecksUI();
  $('#chk-progress').hidden = false;
  $('#chk-progress-bar').style.width = '8%';
  $('#chk-msg').textContent = 'Computing…';
  try {
    const rep = await checks.run(k, (f) => {
      $('#chk-progress-bar').style.width = `${Math.max(8, Math.round(f * 100))}%`;
      $('#chk-msg').textContent = `Computing… ${Math.round(f * 100)}%`;
    });
    $('#chk-progress').hidden = true;
    $('#chk-msg').textContent = rep.text;
  } catch (e) {
    $('#chk-progress').hidden = true;
    if (!(e instanceof CancelledError)) $('#chk-msg').textContent = (e as Error).message;
  }
}

for (const card of $$<HTMLButtonElement>('#check-cards button')) {
  card.onclick = () => setActiveCheck((card.dataset.check || '') as Check | '', true);
}
$('#chk-run').onclick = runCheck;
checks.onBaseline = (l) => {
  $('#chk-base-info').textContent = l ? `Baseline: ${l}` : 'No baseline captured yet';
};
$('#chk-base').onclick = () => {
  try {
    const label = `${current?.entry?.displayName ?? current?.title ?? 'model'} (${new Date().toLocaleTimeString()})`;
    checks.captureBaseline(label);
    toast('Baseline geometry captured', 'ok', undefined, 2400);
    if (activeCheck === 'distance') runCheck();
  } catch (e) {
    toast((e as Error).message, 'err');
  }
};

function bindThreshold(numId: string, rangeId: string, apply: (v: number) => void) {
  const num = $<HTMLInputElement>(numId);
  const rng = $<HTMLInputElement>(rangeId);
  const update = (raw: number) => {
    if (!Number.isFinite(raw) || raw <= 0) return;
    apply(raw);
    syncChecksUI();
    checks.repaint();
  };
  num.oninput = () => {
    const v = +num.value;
    rng.value = String(v);
    update(v);
  };
  rng.oninput = () => {
    const v = +rng.value;
    num.value = String(v);
    update(v);
  };
}
bindThreshold('#th-overhang', '#th-overhang-range', (v) => (thresholds.overhang = Math.min(80, Math.max(20, v))));
bindThreshold('#th-wall', '#th-wall-range', (v) => (thresholds.thinWall = v));
bindThreshold('#th-dist', '#th-dist-range', (v) => (thresholds.distRange = v));

// ---------- shortcuts modal ----------
const shortcutsModal = $('#shortcuts-modal');
$('#btn-keys').onclick = () => {
  shortcutsModal.hidden = !shortcutsModal.hidden;
};
$('#shortcuts-close').onclick = () => {
  shortcutsModal.hidden = true;
};
shortcutsModal.onclick = (e) => {
  if (e.target === shortcutsModal) shortcutsModal.hidden = true;
};

// ---------- global keyboard shortcuts ----------
document.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).matches('input, textarea, select')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  const k = e.key.toLowerCase();
  if (e.key === '?') {
    shortcutsModal.hidden = !shortcutsModal.hidden;
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    setLeftTab('models');
    openLeftPanel();
    searchInput.focus();
    searchInput.select();
    return;
  }
  if (k === 'escape') {
    if (!shortcutsModal.hidden) {
      shortcutsModal.hidden = true;
      return;
    }
    if (pendingCardAction) {
      pendingCardAction = null;
      renderComments();
      return;
    }
    hideComposer();
    setMode('select');
    renderComments();
    return;
  }
  if (k === 's') setMode('select');
  else if (k === 'c') setMode('pin');
  else if (k === 'm') setMode('measure');
  else if (k === 'z' && viewer.mode === 'measure' && !e.repeat) viewer.measure.undo();
  else if (k === 'f') viewer.fit();
  else if (k === 'x') $('#btn-section').click();
  else if (k === 'e') $('#btn-explode').click();
  else if (k === 'g') toggleEdges();
  else if (k === 'w') toggleWire();
  else if (k === '[') $('#toggle-left').click();
  else if (k === ']') $('#toggle-right').click();
  else if (k === 'j' || e.key === 'ArrowDown') {
    e.preventDefault();
    stepPart(1);
  } else if (k === 'k' || e.key === 'ArrowUp') {
    e.preventDefault();
    stepPart(-1);
  } else if (k === '1') viewer.view('iso');
  else if (k === '2') viewer.view('front');
  else if (k === '3') viewer.view('back');
  else if (k === '4') viewer.view('left');
  else if (k === '5') viewer.view('right');
  else if (k === '6') viewer.view('top');
});

// Preserve debugging / agent hook
(window as any).pmcChecks = checks;

// Boot!
initLibrary();
