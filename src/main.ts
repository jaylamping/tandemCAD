import * as THREE from 'three';
import { Viewer, type Hit, type Mode, type ExplodeMode, type Finish } from './viewer';
import { loadModel, sha256, setNativeStepConverter } from './loaders';
import { initStudioTooltips } from './tooltips';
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
  s.replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c]!);

const sanitizeMdFence = (s: string) => s.replace(/```/g, '`\u200b``');

/** Clipboard copy that works in Safari (no pre-copy await) AND plain-HTTP LAN via hidden textarea fallback. */
async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to textarea copy */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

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
  buf: ArrayBuffer;
  doc: ReviewDoc;
  store: CommentStore;
} | null = null;

type SnapGeom = {
  size: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  volumeCm3: number;
  petgGrams: number;
  tris: number;
  bodies: number;
};
type LiveSnapshot = { sha: string; buf: ArrayBuffer; label: string; ts: number; geom?: SnapGeom };
const MAX_REV_COUNT = 10;
const MAX_REV_BYTES = 150 * 1024 * 1024;
let revHistory: LiveSnapshot[] = [];
let revActiveIdx = -1;
let revCounter = 0;
let liveDiskSha: string | null = null;

function captureCurrentGeom(): SnapGeom {
  const st = viewer.stats();
  const cb = viewer.cadBounds();
  const min: [number, number, number] = cb ? cb.min : [0, 0, 0];
  const max: [number, number, number] = cb ? cb.max : [0, 0, 0];
  return { size: st.size, min, max, volumeCm3: st.volumeCm3, petgGrams: st.petgGrams, tris: st.tris, bodies: st.bodies };
}

let loadSeq = 0;
let requestedPath: string | null = null;
let activeAbort: AbortController | null = null;

let draft: Hit | null = null;
let draftId: string | null = null;
let activeId: string | null = null;
let activeRightTab: 'comments' | 'checks' | 'agent' = 'comments';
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
let lastCheckReport: { kind: Check; text: string } | null = null;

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
  $('#hide-lfs-wrap').hidden = lfsHiddenCount === 0;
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
    // Never strand a sole matching search group collapsed behind a hidden header!
    const isCollapsed = showHeaders && !searchQuery.trim() && collapsedGroups.has(region);
    grp.className = `model-group${isCollapsed ? ' collapsed' : ''}`;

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
      row.tabIndex = 0;

      const openN = entryOpenCount(e);
      const pref = preferredVariant(e);
      const activeExt = isActive ? current!.ext : '';

      const fmtsHtml = e.all
        .map((r) => {
          const fmtLabel = esc(r.ext === 'stp' ? 'STEP' : r.ext.toUpperCase());
          if (r.isLfsPointer) return `<span class="fmt-tag lfs-tag" data-tip="Unpulled Git LFS pointer">LFS</span>`;
          const on = isActive && current!.path === r.path;
          const szStr = fmtBytes(r.size);
          const tip = szStr ? `Open ${fmtLabel} (${szStr})` : `Open ${fmtLabel}`;
          return `<button type="button" class="fmt-tag${on ? ' on' : ''}" data-path="${esc(r.path)}" data-tip="${tip}">${fmtLabel}</button>`;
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

      const activateRow = () => {
        if (isActive && activeExt) {
          viewer.fit();
          closeMobileDrawers();
          return;
        }
        openUrl(pref, e);
        closeMobileDrawers();
      };
      row.onkeydown = (ke) => {
        if (ke.key === 'Enter' || ke.key === ' ') {
          ke.preventDefault();
          activateRow();
        }
      };
      row.onclick = (ev) => {
        const fmtBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-path]');
        if (fmtBtn) {
          ev.stopPropagation();
          const target = e.all.find((r) => r.path === fmtBtn.dataset.path);
          if (target) openUrl(target, e);
          return;
        }
        activateRow();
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
  opts?: { preserveCamera?: boolean; isLiveUpdate?: boolean; fromHistoryIdx?: number },
) {
  const preserveCamera = !!opts?.preserveCamera;
  const isLiveUpdate = !!opts?.isLiveUpdate;
  const ext = (path.split('.').pop() || '').toLowerCase();
  const display = entry ? entry.displayName : humanizeToken(title);
  if (!isLiveUpdate) {
    showLoading(
      display,
      ext === 'step' || ext === 'stp' ? 'Tessellating STEP via OpenCascade…' : `Parsing ${ext.toUpperCase()} geometry…`,
    );
  }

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

  // Skip no-op live reload if file bytes hash identically
  if (isLiveUpdate && current?.path === path && current.sha === sha) return;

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

  const sameFileChanged = current?.path === path && current.sha !== sha && !!viewer.model;
  // Same file re-exported (NOT manual history scrub): snapshot previous geometry as Revision Diff baseline
  if (sameFileChanged && opts?.fromHistoryIdx == null) {
    const exEl = $<HTMLInputElement>('#explode');
    viewer.setExplode(0);
    try {
      const prevLabel = revHistory[revActiveIdx]?.label ?? `v${Math.max(1, revCounter)}`;
      checks.captureBaseline(`${prevLabel} (${current!.sha.slice(0, 7)})`, true);
    } catch {
      /* ignore */
    }
    viewer.setExplode(+exEl.value);
  }

  const wasDiffActive = activeCheck === 'distance';
  checks.clear();
  const preservedSec = viewer.setModel(root, upAxis, { preserveCamera: preserveCamera && current?.path === path });
  if (preserveCamera && preservedSec) {
    $('#sec-val').textContent = `${preservedSec.at.toFixed(1)} / ${preservedSec.span.toFixed(1)} mm`;
  }
  $('#btn-explode').toggleAttribute('disabled', !viewer.hasExplodable());

  // Smart default finish unless user explicitly picked one
  if (!userChoseFinish) {
    const bodies = viewer.meshes.filter((m) => m.userData.kind !== 'modifier').length;
    setFinish(bodies > 1 ? 'palette' : 'white', false);
  }

  checks.reset();
  if (sameFileChanged && wasDiffActive) {
    setActiveCheck('distance', true);
  } else {
    setActiveCheck('', false);
  }

  // Manage live revision timeline + byte budget + monotonic version numbering
  const geomNow = captureCurrentGeom();
  const isNewFile = current?.path !== path;
  if (opts?.fromHistoryIdx != null) {
    revActiveIdx = opts.fromHistoryIdx;
  } else if (isNewFile) {
    revCounter = 1;
    liveDiskSha = sha;
    revHistory = [{ sha, buf, label: 'v1', ts: Date.now(), geom: geomNow }];
    revActiveIdx = 0;
  } else if (sameFileChanged) {
    liveDiskSha = sha;
    const existingIdx = revHistory.findIndex((s) => s.sha === sha);
    if (existingIdx >= 0) {
      revActiveIdx = existingIdx;
    } else {
      revCounter += 1;
      revHistory.push({ sha, buf, label: `v${revCounter}`, ts: Date.now(), geom: geomNow });
      // Enforce count + byte budget while keeping at least the 2 most recent revisions
      let totalBytes = revHistory.reduce((s, r) => s + r.buf.byteLength, 0);
      while (revHistory.length > 2 && (revHistory.length > MAX_REV_COUNT || totalBytes > MAX_REV_BYTES)) {
        const dropped = revHistory.shift()!;
        totalBytes -= dropped.buf.byteLength;
      }
      revActiveIdx = revHistory.length - 1;
    }
  }

  const slash = path.lastIndexOf('/');
  if (isNewFile) workspaceCtx = null;
  current = {
    path,
    title,
    folder: slash >= 0 ? path.slice(0, slash) : '',
    ext,
    entry,
    sha,
    buf,
    doc,
    store: targetStore,
  };
  if (requestedPath === path) requestedPath = null;

  // Sync open comment count back into workspace catalog
  const openN = doc.comments.filter((c) => !isClosed(c)).length;
  const rawHit = rawModels.find((r) => r.path === path);
  if (rawHit) rawHit.openComments = openN;

  if (!preserveCamera) {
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
  } else if (draft) {
    // Geometry was hot-replaced: drop stale mesh reference while keeping any text the user already typed!
    draft = null;
    $('#c-target').innerHTML = `<span>Model updated — click surface to re-anchor draft</span>`;
    toast('Model updated — tap a spot on the new surface to re-anchor your draft', 'info', undefined, 4500);
  }

  updateHeaderPart();
  updateTelemetry(Math.round(performance.now() - t0));
  renderRevBar();
  buildTree();
  renderComments();
  renderRegionPills();
  renderModelList();
  void fetchWorkspaceContext(path);
  updateAgentContextSummary();
  if (seq === loadSeq) hideLoading();

  if (isLiveUpdate && sameFileChanged) {
    document.body.classList.remove('stage-flash');
    void document.body.offsetWidth;
    document.body.classList.add('stage-flash');
    setTimeout(() => document.body.classList.remove('stage-flash'), 1000);
    toast(
      `Live update: ${display} (${revHistory[revActiveIdx]?.label ?? 'new rev'})`,
      'ok',
      {
        label: 'Inspect Diff',
        onClick: () => {
          setRightTab('checks');
          openRightPanel();
          setActiveCheck('distance', true);
        },
      },
      6500,
    );
    appendAgentModelEvent(display, revHistory[revActiveIdx]?.label ?? sha.slice(0, 7));
  }

  // Scroll active model row gently into view
  if (entry && !isLiveUpdate) {
    document.querySelector(`.model-row[data-stem="${CSS.escape(entry.stem)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  const wantC = new URLSearchParams(location.hash.slice(1)).get('c');
  if (wantC && !isLiveUpdate) focusComment(wantC);
}

async function openUrl(item: RawModel, entry?: ModelEntry, opts?: { preserveCamera?: boolean; isLiveUpdate?: boolean }) {
  const isLiveUpdate = !!opts?.isLiveUpdate;
  // Never let a background live-watch event abort an active user navigation to another file!
  if (isLiveUpdate && requestedPath && requestedPath !== item.path) return;
  const seq = ++loadSeq;
  if (!isLiveUpdate) requestedPath = item.path;
  activeAbort?.abort();
  const abort = new AbortController();
  activeAbort = abort;

  const display = entry ? entry.displayName : humanizeToken(item.title);
  if (!isLiveUpdate) {
    showLoading(display, `Fetching ${item.ext.toUpperCase()} (${fmtBytes(item.size) || 'stream'})…`);
  }

  let res: Response;
  try {
    res = await fetch(item.url, {
      headers: item.isWorkspace ? apiHeaders() : {},
      signal: abort.signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || seq !== loadSeq) return;
    if (seq === loadSeq) hideLoading();
    if (!isLiveUpdate) toast(`Network error fetching ${display}`, 'err');
    return;
  }
  if (seq !== loadSeq) return;

  if (res.status === 401) {
    if (seq === loadSeq) hideLoading();
    toast('Workspace requires token — reopen with #token=<TANDEMCAD_API_TOKEN>', 'err', undefined, 8000);
    return;
  }
  if (!res.ok) {
    if (seq === loadSeq) hideLoading();
    if (!isLiveUpdate) toast(`Could not load ${display} (HTTP ${res.status})`, 'err');
    return;
  }

  const serverSha = res.headers.get('x-content-sha256') || undefined;
  // Fast early-out on live reload BEFORE reading/re-converting a huge STEP if server SHA is identical!
  if (isLiveUpdate && serverSha && current?.path === item.path && current.sha === serverSha) {
    if (seq === loadSeq) hideLoading();
    return;
  }
  let buf: ArrayBuffer;
  try {
    buf = await res.arrayBuffer();
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || seq !== loadSeq) return;
    if (seq === loadSeq) hideLoading();
    if (!isLiveUpdate) toast(`Failed reading ${display}`, 'err');
    return;
  }
  if (seq !== loadSeq) return;

  if (new TextDecoder().decode(buf.slice(0, 40)).startsWith('version https://git-lfs')) {
    if (seq === loadSeq) hideLoading();
    const sibling = entry?.all.find((r) => !r.isLfsPointer);
    toast(
      `${item.path} is an unpulled Git LFS pointer — run git lfs pull`,
      'warn',
      sibling ? { label: `Open ${sibling.ext.toUpperCase()}`, onClick: () => openUrl(sibling, entry) } : undefined,
      7000,
    );
    return;
  }

  const hashParams = new URLSearchParams(location.hash.slice(1));
  const hashFile = hashParams.get('file');
  const existingC = (current?.path === item.path || hashFile === item.path) ? hashParams.get('c') : null;
  setHash(existingC ? { file: item.path, c: existingC } : { file: item.path });
  const targetStore = item.isWorkspace && workspaceStore ? workspaceStore : localStore;
  await openBuffer(buf, item.path, item.title, serverSha, targetStore, entry, seq, abort.signal, opts);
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

  if (workspaceActive) {
    startLiveWatch();
    initAgentProviders();
  }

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
async function openNative(path: string, opts?: { preserveCamera?: boolean; isLiveUpdate?: boolean }) {
  const seq = ++loadSeq;
  if (!opts?.isLiveUpdate) requestedPath = path;
  const buf = await desktop.readFile(path);
  if (seq !== loadSeq) return;
  await openBuffer(buf, path, desktop.fileName(path), undefined, desktopStore ?? localStore, undefined, seq, undefined, opts);
  if (seq === loadSeq && current?.path === path) {
    await desktop.watch(path);
    reviewWatched = null;
  }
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
    await openNative(p, { preserveCamera: true, isLiveUpdate: true });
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

// Local file open + drag & drop (allocate loadSeq BEFORE reading file!)
$<HTMLInputElement>('#file').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  if (!f) return;
  input.value = '';
  const seq = ++loadSeq;
  requestedPath = f.name;
  const buf = await f.arrayBuffer();
  if (seq !== loadSeq) return;
  await openBuffer(buf, f.name, f.name, undefined, desktopStore ?? localStore, undefined, seq);
};
$('#drawer-open-file').onclick = () => $('#file').click();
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
  if (!f) return;
  const seq = ++loadSeq;
  requestedPath = f.name;
  const buf = await f.arrayBuffer();
  if (seq !== loadSeq) return;
  await openBuffer(buf, f.name, f.name, undefined, desktopStore ?? localStore, undefined, seq);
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

function setRightTab(tab: 'comments' | 'checks' | 'agent') {
  activeRightTab = tab;
  for (const b of $$<HTMLButtonElement>('#right-tabs button')) b.classList.toggle('on', b.dataset.rtab === tab);
  $('#rtab-comments').hidden = tab !== 'comments';
  $('#rtab-checks').hidden = tab !== 'checks';
  $('#rtab-agent').hidden = tab !== 'agent';
  if (tab === 'agent') updateAgentContextSummary();
  updateTether();
}
for (const b of $$<HTMLButtonElement>('#right-tabs button')) {
  b.onclick = () => setRightTab(b.dataset.rtab as 'comments' | 'checks' | 'agent');
}

const isMobile = () => window.innerWidth <= 1180;
function syncPanelsA11y() {
  const mob = isMobile();
  const leftEl = $('#left') as HTMLElement & { inert: boolean };
  const rightEl = $('#right') as HTMLElement & { inert: boolean };
  const leftOpen = mob ? document.body.classList.contains('show-left') : !document.body.classList.contains('collapse-left');
  const rightOpen = mob ? document.body.classList.contains('show-right') : !document.body.classList.contains('collapse-right');
  leftEl.inert = !leftOpen;
  rightEl.inert = !rightOpen;
  $('#toggle-left').setAttribute('aria-expanded', String(leftOpen));
  $('#toggle-right').setAttribute('aria-expanded', String(rightOpen));
  $('#toggle-right').classList.toggle('on', rightOpen);
  $('#backdrop').hidden = !(mob && (leftOpen || rightOpen));
}
function closeMobileDrawers() {
  document.body.classList.remove('show-left', 'show-right');
  syncPanelsA11y();
}
function openLeftPanel() {
  if (isMobile()) {
    document.body.classList.add('show-left');
    document.body.classList.remove('show-right');
  } else {
    document.body.classList.remove('collapse-left');
  }
  syncPanelsA11y();
}
function openRightPanel() {
  if (isMobile()) {
    document.body.classList.add('show-right');
    document.body.classList.remove('show-left');
  } else {
    document.body.classList.remove('collapse-right');
  }
  syncPanelsA11y();
}
$('#toggle-left').onclick = () => {
  if (isMobile()) {
    document.body.classList.toggle('show-left');
    document.body.classList.remove('show-right');
  } else {
    document.body.classList.toggle('collapse-left');
  }
  syncPanelsA11y();
};
$('#toggle-right').onclick = () => {
  if (isMobile()) {
    document.body.classList.toggle('show-right');
    document.body.classList.remove('show-left');
  } else {
    document.body.classList.toggle('collapse-right');
  }
  syncPanelsA11y();
};
$('#backdrop').onclick = closeMobileDrawers;
window.addEventListener('resize', syncPanelsA11y);
syncPanelsA11y();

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
    li.innerHTML = `<button type="button" class="eye-btn" aria-label="Toggle visibility for ${esc(m.name)}" title="Toggle visibility">${m.visible ? EYE_OPEN : EYE_OFF}</button>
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

// ---------- studio finishes, display toggles & View popover ----------
function setFinish(f: Finish, userTriggered = true) {
  if (userTriggered) userChoseFinish = true;
  viewer.setFinish(f);
  for (const b of $$<HTMLButtonElement>('#finish-bar button, #vp-finishes button')) {
    b.classList.toggle('on', b.dataset.finish === f);
  }
  buildTree();
}
for (const b of $$<HTMLButtonElement>('#finish-bar button, #vp-finishes button')) {
  b.onclick = () => setFinish(b.dataset.finish as Finish, true);
}

let edgesOn = viewer.isEdgesVisible();
let wireOn = false;
let gridOn = true;
let lightStage = false;

function syncDisplayButtons() {
  $('#btn-edges').classList.toggle('on', edgesOn);
  $('#btn-edges').setAttribute('aria-pressed', String(edgesOn));
  $('#btn-wire').classList.toggle('on', wireOn);
  $('#btn-wire').setAttribute('aria-pressed', String(wireOn));
  $('#btn-grid').classList.toggle('on', gridOn);
  $('#btn-grid').setAttribute('aria-pressed', String(gridOn));
  $('#btn-stage-theme').classList.toggle('on', lightStage);
  $('#btn-stage-theme').setAttribute('aria-pressed', String(lightStage));
  for (const b of $$<HTMLButtonElement>('#view-popover [data-vact]')) {
    const a = b.dataset.vact;
    if (a === 'edges') b.classList.toggle('on', edgesOn);
    else if (a === 'wire') b.classList.toggle('on', wireOn);
    else if (a === 'grid') b.classList.toggle('on', gridOn);
    else if (a === 'stage') b.classList.toggle('on', lightStage);
  }
}

function toggleEdges() {
  edgesOn = !edgesOn;
  viewer.setEdgesVisible(edgesOn);
  syncDisplayButtons();
}
function toggleWire() {
  wireOn = !wireOn;
  viewer.setWireframe(wireOn);
  syncDisplayButtons();
}
function toggleGrid() {
  gridOn = !gridOn;
  viewer.setGridVisible(gridOn);
  syncDisplayButtons();
}
function toggleStageTheme() {
  lightStage = !lightStage;
  document.body.classList.toggle('stage-light', lightStage);
  viewer.setStageTheme(lightStage ? 'light' : 'dark');
  syncDisplayButtons();
}
function takeScreenshot() {
  const url = viewer.screenshot();
  const a = document.createElement('a');
  const stem = (current?.title || 'tandemcad').replace(/\.[^.]+$/, '');
  a.href = url;
  a.download = `${stem}-studio.png`;
  a.click();
  toast(`Saved ${a.download}`, 'ok', undefined, 2500);
}
syncDisplayButtons();
$('#btn-edges').onclick = toggleEdges;
$('#btn-wire').onclick = toggleWire;
$('#btn-grid').onclick = toggleGrid;
$('#btn-stage-theme').onclick = toggleStageTheme;
$('#btn-shot').onclick = takeScreenshot;

// View popover (provides full finish & display controls at <=1340px and all mobile/Duo states)
const viewMenuBtn = $('#btn-view-menu');
const viewPopover = $('#view-popover');
function setViewMenu(open: boolean) {
  viewPopover.hidden = !open;
  viewMenuBtn.classList.toggle('on', open);
  viewMenuBtn.setAttribute('aria-expanded', String(open));
}
viewMenuBtn.onclick = (e) => {
  e.stopPropagation();
  setViewMenu(Boolean(viewPopover.hidden));
};
for (const b of $$<HTMLButtonElement>('#view-popover [data-vact]')) {
  b.onclick = () => {
    const a = b.dataset.vact;
    if (a === 'edges') toggleEdges();
    else if (a === 'wire') toggleWire();
    else if (a === 'grid') toggleGrid();
    else if (a === 'stage') toggleStageTheme();
    else if (a === 'shot') { takeScreenshot(); setViewMenu(false); }
    else if (a === 'keys') { setViewMenu(false); shortcutsModal.hidden = false; }
  };
}
document.addEventListener('pointerdown', (e) => {
  if (!viewPopover.hidden && !(e.target instanceof Element && e.target.closest('.view-menu-wrap'))) {
    setViewMenu(false);
  }
});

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
  for (const b of $$<HTMLButtonElement>('#modes button')) {
    const on = b.dataset.mode === mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }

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
  updateAgentContextSummary();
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

// ---------- unclipped spatial card bloom ghost + cached 60fps SVG Bezier callout tether ----------
const tetherSvg = $('#tether-layer');
const tetherGlow = $('#tether-glow');
const tetherLine = $('#tether-line');
const tetherSrc = $('#tether-src');
const tetherDst = $('#tether-dst');
let lastTetherKey = '';

function bloomCardFromPin(card: HTMLElement, pinId: string) {
  if (isMobile()) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const p = viewer.pinScreen(pinId);
  if (!p || !p.visible) return;
  const r = card.getBoundingClientRect();
  if (!r.width || !r.height) return;

  // Render a top-layer fixed ghost that blooms across the viewport unclipped by sidebar overflow!
  const ghost = document.createElement('div');
  ghost.className = 'bloom-ghost';
  ghost.style.left = `${r.left}px`;
  ghost.style.top = `${r.top}px`;
  ghost.style.width = `${r.width}px`;
  ghost.style.height = `${r.height}px`;
  document.body.appendChild(ghost);

  const dx = p.x - r.left;
  const dy = p.y - (r.top + Math.min(26, r.height * 0.35));
  const prevVis = card.style.opacity;
  card.style.opacity = '0';

  const anim = ghost.animate(
    [
      { transformOrigin: '0% 24px', transform: `translate(${dx}px, ${dy}px) scale(0.08)`, opacity: 0.25 },
      { transformOrigin: '0% 24px', transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
    ],
    { duration: 290, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
  );
  anim.onfinish = () => {
    ghost.remove();
    card.style.opacity = prevVis;
  };
  anim.oncancel = () => {
    ghost.remove();
    card.style.opacity = prevVis;
  };
}

function hideTether() {
  if (lastTetherKey !== '') {
    lastTetherKey = '';
    tetherSvg.classList.remove('visible');
  }
}

function updateTether() {
  if (isMobile() || document.body.classList.contains('collapse-right') || activeRightTab !== 'comments') {
    hideTether();
    return;
  }
  let pinId: string | null = null;
  let card: HTMLElement | null = null;
  if (draft && !$('#composer').hidden) {
    pinId = 'draft';
    card = $('#composer');
  } else if (activeId) {
    pinId = activeId;
    card = document.querySelector<HTMLElement>('#comments li.c-card.active');
  }
  if (!pinId || !card) {
    hideTether();
    return;
  }
  const p = viewer.pinScreen(pinId);
  if (!p || !p.visible) {
    hideTether();
    return;
  }
  const stageR = $('#stage').getBoundingClientRect();
  if (p.x < stageR.left || p.x > stageR.right || p.y < stageR.top || p.y > stageR.bottom) {
    hideTether();
    return;
  }
  const rightR = $('#right').getBoundingClientRect();
  const cardR = card.getBoundingClientRect();
  if (cardR.bottom < rightR.top + 48 || cardR.top > rightR.bottom - 12) {
    hideTether();
    return;
  }
  const sx = Math.round(p.x * 2) / 2;
  const sy = Math.round(p.y * 2) / 2;
  const tx = Math.round(cardR.left * 2) / 2;
  const ty = Math.round(Math.max(rightR.top + 56, Math.min(rightR.bottom - 20, cardR.top + 24)) * 2) / 2;
  const key = `${sx},${sy},${tx},${ty},${p.occluded ? 1 : 0}`;
  if (key === lastTetherKey) return;
  lastTetherKey = key;

  const span = Math.max(48, Math.abs(tx - sx) * 0.48);
  const d = `M ${sx} ${sy} C ${(sx + span).toFixed(1)} ${sy}, ${(tx - span).toFixed(1)} ${ty}, ${tx} ${ty}`;
  tetherGlow.setAttribute('d', d);
  tetherLine.setAttribute('d', d);
  tetherSrc.setAttribute('cx', String(sx));
  tetherSrc.setAttribute('cy', String(sy));
  tetherDst.setAttribute('cx', String(tx));
  tetherDst.setAttribute('cy', String(ty));
  tetherSvg.classList.toggle('occluded', p.occluded);
  tetherSvg.classList.add('visible');
}

viewer.onFrame = updateTether;
$('#comments').addEventListener('scroll', updateTether, { passive: true });

// ---------- pin composer ----------
function startDraft(hit: Hit) {
  draft = hit;
  draftId = newId();
  viewer.clearPins();
  drawPins();
  viewer.addPin(
    'draft',
    '+',
    hit.part,
    hit.local.toArray() as [number, number, number],
    'draft',
    () => {},
    hit.normal.toArray() as [number, number, number],
  );
  selectMesh(hit.mesh);
  $('#c-target').innerHTML = `<code>${esc(hit.mesh.name)}</code> · (${hit.local.toArray().map((v) => v.toFixed(1)).join(', ')})`;
  $('#composer').hidden = false;
  setRightTab('comments');
  openRightPanel();
  requestAnimationFrame(() => {
    bloomCardFromPin($('#composer'), 'draft');
    updateTether();
    $<HTMLTextAreaElement>('#c-text').focus();
  });
}

function hideComposer() {
  $('#composer').hidden = true;
  $<HTMLTextAreaElement>('#c-text').value = '';
  $<HTMLTextAreaElement>('#c-fix').value = '';
  draft = null;
  draftId = null;
  updateTether();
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
    viewer.addPin(c.id, String(i + 1), c.part, c.anchor.p, cls, () => focusComment(c.id, true), c.anchor.n);
  });
  viewer.highlightPin(activeId);
}

function renderComments() {
  viewer.clearPins();
  drawPins();
  if (draft) {
    viewer.addPin(
      'draft',
      '+',
      draft.part,
      draft.local.toArray() as [number, number, number],
      'draft',
      () => {},
      draft.normal.toArray() as [number, number, number],
    );
  }

  const ol = $('#comments');
  ol.innerHTML = '';

  const all = current?.doc.comments ?? [];
  const openCount = all.filter((c) => !isClosed(c)).length;
  const headerBadge = $('#open-count');
  headerBadge.textContent = String(openCount);
  headerBadge.hidden = openCount === 0;
  $('#tab-open-count').textContent = openCount > 0 ? String(openCount) : '';

  const dispatchBtn = $('#dispatch-pins-btn');
  dispatchBtn.hidden = openCount === 0;
  if (openCount > 0) {
    $('#dispatch-pins-label').textContent = `Send ${openCount} Open Pin${openCount === 1 ? '' : 's'} to Agent`;
  }
  updateAgentContextSummary();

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
    const inlineInp = li.querySelector<HTMLInputElement>('.ic-note');
    if (inlineInp && pending && pending.kind !== 'del') {
      inlineInp.onkeydown = (ke) => {
        if (ke.key === 'Enter') {
          ke.preventDefault();
          const note = inlineInp.value.trim() || undefined;
          const kind = pending.kind as 'fixed' | 'wontfix';
          pendingCardAction = null;
          commitCommentAction(c, kind, note);
        } else if (ke.key === 'Escape') {
          pendingCardAction = null;
          renderComments();
        }
      };
    }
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
    const copied = await copyText(location.href);
    toast(copied ? 'Deep link copied to clipboard' : 'URL updated — copy from address bar', copied ? 'ok' : 'info', undefined, 2600);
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

function focusComment(id: string, fromPin = false) {
  activeId = id;
  const c = current?.doc.comments.find((x) => x.id === id);
  // If user clicks or deep-links a resolved pin while Open filter is active, switch to All so the card is visible!
  if (c && isClosed(c) && commentFilter === 'open') {
    commentFilter = 'all';
    for (const o of $$<HTMLButtonElement>('#filter-pills button')) {
      o.classList.toggle('on', o.dataset.filter === 'all');
    }
  }
  const w = viewer.pinWorld(id);
  if (w) viewer.focus(w);
  if (c) selectMesh(viewer.meshes.find((m) => m.userData.part === c.part) ?? null);
  setRightTab('comments');
  openRightPanel();
  renderComments();
  const card = document.querySelector<HTMLElement>('#comments li.active');
  card?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (fromPin && card) requestAnimationFrame(() => bloomCardFromPin(card, id));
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
  $('#rev-diff-btn').classList.toggle('on', k === 'distance');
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
    lastCheckReport = null;
    checks.clear();
    $('#chk-progress').hidden = true;
    $('#chk-msg').textContent = 'Select a print check to analyze visible bodies.';
    updateAgentContextSummary();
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
    lastCheckReport = { kind: k, text: rep.text };
    $('#chk-progress').hidden = true;
    $('#chk-msg').textContent = rep.text;
    updateAgentContextSummary();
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
function isTextEntryTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el.matches('textarea, select')) return true;
  if (el instanceof HTMLInputElement) {
    return !['range', 'checkbox', 'radio', 'button', 'submit', 'file'].includes(el.type);
  }
  return false;
}

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();

  // Always handle Escape first — even when focus is inside a composer textarea, search box, or slider!
  if (k === 'escape') {
    if (!viewPopover.hidden) { setViewMenu(false); return; }
    if (!$('#handoff-modal').hidden) { $('#handoff-modal').hidden = true; return; }
    if (!shortcutsModal.hidden) { shortcutsModal.hidden = true; return; }
    if (document.activeElement === searchInput && searchInput.value) {
      searchClear.click();
      searchInput.blur();
      return;
    }
    if (pendingCardAction) {
      pendingCardAction = null;
      renderComments();
      return;
    }
    if (document.activeElement instanceof HTMLElement && isTextEntryTarget(document.activeElement)) {
      document.activeElement.blur();
    }
    hideComposer();
    setMode('select');
    renderComments();
    return;
  }

  if (isTextEntryTarget(e.target)) return;

  // Suppress viewport & part-navigation shortcuts while a modal dialog is open
  const modalOpen = !$('#handoff-modal').hidden || !shortcutsModal.hidden;
  if (e.key === '?') {
    if (!$('#handoff-modal').hidden) return;
    shortcutsModal.hidden = !shortcutsModal.hidden;
    return;
  }
  if (k === 'h' && shortcutsModal.hidden) {
    if (!$('#handoff-modal').hidden) $('#handoff-modal').hidden = true;
    else void openHandoffModal();
    return;
  }
  if (modalOpen) return;

  if (e.key === '/') {
    e.preventDefault();
    setLeftTab('models');
    openLeftPanel();
    searchInput.focus();
    searchInput.select();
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
  else if (k === 'b') toggleStageTheme();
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

// ---------- live revision scrubber (Before / After / Instant Diff) ----------
function renderRevBar() {
  const bar = $('#rev-bar');
  const stepsEl = $('#rev-steps');
  const nativeStep = desktop.isDesktop && (current?.ext === 'step' || current?.ext === 'stp');
  if (revHistory.length < 2 || !current || nativeStep) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  stepsEl.innerHTML = '';
  revHistory.forEach((snap, idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = idx === revActiveIdx ? 'on' : '';
    const isLive = snap.sha === liveDiskSha;
    b.textContent = isLive ? `${snap.label} (Live)` : snap.label;
    b.dataset.tip = `Switch to ${snap.label} (${snap.sha.slice(0, 7)})`;
    b.onclick = () => {
      if (!current || idx === revActiveIdx) return;
      openBuffer(
        snap.buf,
        current.path,
        current.title,
        snap.sha,
        current.store,
        current.entry,
        ++loadSeq,
        undefined,
        { preserveCamera: true, fromHistoryIdx: idx },
      );
    };
    stepsEl.appendChild(b);
  });
  $('#rev-diff-btn').classList.toggle('on', activeCheck === 'distance');
}

$('#rev-diff-btn').onclick = () => {
  if (activeCheck === 'distance') {
    setActiveCheck('', true);
    $('#rev-diff-btn').classList.remove('on');
    return;
  }
  if (!checks.hasBaseline()) {
    try {
      checks.captureBaseline(`${revHistory[revActiveIdx]?.label ?? 'current'} (${current?.sha.slice(0, 7) ?? ''})`);
      toast('Captured current geometry as diff baseline — switch revisions or re-export to compare', 'info', undefined, 3600);
    } catch (e) {
      toast((e as Error).message, 'err');
    }
    return;
  }
  setRightTab('checks');
  openRightPanel();
  setActiveCheck('distance', true);
  $('#rev-diff-btn').classList.add('on');
};

// ---------- real-time workspace SSE watch (Bearer auth in headers via fetch stream) ----------
async function refreshWorkspaceCatalog() {
  try {
    const wr = await fetch(apiUrl('api/workspace'), { headers: apiHeaders() });
    if (!wr.ok) return;
    const w = await wr.json();
    if (!w.enabled) return;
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
    rebuildEntries();
    if (current) {
      current.entry = entries.find((e) => e.all.some((r) => r.path === current!.path));
    }
    renderRegionPills();
    renderModelList();
  } catch {
    /* ignore transient refresh failure */
  }
}

async function consumeSseStream(
  res: Response,
  onEvent: (event: string, data: any) => void,
) {
  const reader = res.body?.getReader();
  if (!reader) return;
  const dec = new TextDecoder();
  let buf = '';
  let evName = 'message';
  let dataLines: string[] = [];

  const flush = () => {
    if (!dataLines.length) {
      evName = 'message';
      return;
    }
    const raw = dataLines.join('\n');
    dataLines = [];
    const name = evName;
    evName = 'message';
    try {
      onEvent(name, JSON.parse(raw));
    } catch {
      onEvent(name, { raw });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') flush();
      else if (line.startsWith(':')) continue;
      else if (line.startsWith('event:')) evName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
  }
  flush();
}

let liveWatchStarted = false;
function startLiveWatch() {
  if (liveWatchStarted || desktop.isDesktop) return;
  liveWatchStarted = true;
  let backoffMs = 3000;
  const loop = async () => {
    while (true) {
      try {
        const res = await fetch(apiUrl('api/workspace/events'), {
          headers: { ...apiHeaders(), accept: 'text/event-stream' },
        });
        if (res.status === 401) {
          $('#live-pill').hidden = true;
          toast('Live watch paused: auth token rejected', 'warn', undefined, 6000);
          return;
        }
        if (res.status === 404) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        backoffMs = 3000;
        $('#live-pill').hidden = false;
        $('#agent-status-text').textContent = 'Ready · live hot-reload armed';
        await consumeSseStream(res, async (event, data) => {
          if (event === 'model-changed' && typeof data?.path === 'string') {
            const changedPath = data.path as string;
            // Only hot-reload if it matches the active model AND user is not actively navigating elsewhere
            if (current && current.path === changedPath && (!requestedPath || requestedPath === changedPath)) {
              const rawItem = rawModels.find((r) => r.path === changedPath) ?? {
                title: current.title,
                path: changedPath,
                url: apiUrl(`api/workspace/file?path=${encodeURIComponent(changedPath)}`),
                ext: current.ext,
                size: 0,
                openComments: 0,
                isWorkspace: true,
              };
              await openUrl(rawItem, current.entry, { preserveCamera: true, isLiveUpdate: true });
            } else {
              await refreshWorkspaceCatalog();
            }
          } else if (event === 'workspace-changed') {
            await refreshWorkspaceCatalog();
          } else if (event === 'review-changed' && typeof data?.path === 'string') {
            const session = current;
            const store = workspaceStore;
            if (session && session.path === data.path && store) {
              try {
                const disk = await store.load(session.path, session.sha);
                // Guard against model switch while awaiting load!
                if (current !== session) return;
                const merged = mergeDocs(disk, session.doc);
                const key = (d: ReviewDoc) => JSON.stringify([d.comments, d.deleted ?? []]);
                if (key(merged) !== key(session.doc)) {
                  Object.assign(session.doc, merged);
                  syncCatalogOpenCount();
                  buildTree();
                  renderComments();
                  toast('Review pins synced live', 'info', undefined, 2400);
                }
              } catch {
                /* ignore transient conflict */
              }
            } else {
              await refreshWorkspaceCatalog();
            }
          }
        });
      } catch {
        /* reconnect with exponential backoff + jitter */
      }
      $('#live-pill').hidden = true;
      const jitter = Math.round(Math.random() * 800);
      await new Promise((r) => setTimeout(r, backoffMs + jitter));
      backoffMs = Math.min(60_000, Math.round(backoffMs * 1.6));
    }
  };
  void loop();
}

// ---------- live Agent Studio & Cross-Agent Design Handoff ----------
type AgentProvider = { id: 'agy' | 'claude' | 'codex'; name: string; binary: string; available: boolean; version?: string };
type JournalEntry = { id: string; provider: string; prompt: string; summary: string; tools: string[]; at: string; rev?: string };
type WorkspaceContext = {
  rootName: string;
  modelPath: string | null;
  git: { branch: string; head: string; recentCommits: string[]; dirtyFiles: string[]; codeDiff?: string } | null;
  relatedSources: string[];
  handoff: { constraints: string[]; journal: JournalEntry[] };
};

let agentProviders: AgentProvider[] = [];
let selectedProvider: 'agy' | 'claude' | 'codex' | null = null;
let handoffArmedForSwitch = false;
const agentSessions: Record<string, string> = {};
let agentRunning = false;
let agentAbort: AbortController | null = null;

let workspaceCtx: WorkspaceContext | null = null;
const handoffOpts = {
  git: true,
  geom: true,
  openPins: true,
  resolvedPins: true,
  journal: true,
  snapshot: false,
};

function providerNameOf(id: string | null): string {
  return agentProviders.find((p) => p.id === id)?.name || id || 'Agent';
}

async function fetchWorkspaceContext(forPath = current?.path) {
  if (desktop.isDesktop || !workspaceStore || !forPath) return;
  try {
    const res = await fetch(apiUrl(`api/workspace/context?path=${encodeURIComponent(forPath)}`), {
      headers: apiHeaders(),
    });
    if (!res.ok) return;
    const data = (await res.json()) as WorkspaceContext;
    // Discard stale context response if user switched models while fetching!
    if (current?.path !== forPath) return;
    workspaceCtx = data;
    updateAgentContextSummary();
    if (!$('#handoff-modal').hidden) renderHandoffModal();
  } catch {
    /* ignore */
  }
}

function intentFromMadlib(): string {
  const focus = $<HTMLInputElement>('#ho-intent-do')?.value.trim() || '';
  const keep = $<HTMLInputElement>('#ho-intent-keep')?.value.trim() || '';
  if (!focus && !keep) return '';
  if (focus && keep) return `Focus on: ${focus}. Preserve / do not alter: ${keep}.`;
  return focus ? `Focus on: ${focus}.` : `Preserve / do not alter: ${keep}.`;
}

async function persistHandoffToWorkspace(opts?: {
  writeMarkdown?: boolean;
  writeSnapshot?: boolean;
  forPath?: string;
  constraints?: string[];
  journal?: JournalEntry[];
}): Promise<{ markdownPath?: string; snapshotPath?: string } | null> {
  const targetPath = opts?.forPath ?? current?.path;
  if (desktop.isDesktop || !workspaceStore || !targetPath) return null;
  const sameCtx = workspaceCtx?.modelPath === targetPath ? workspaceCtx : null;
  const constraints = opts?.constraints ?? sameCtx?.handoff.constraints ?? [];
  const journal = opts?.journal ?? sameCtx?.handoff.journal ?? [];
  const markdown = opts?.writeMarkdown && current?.path === targetPath ? compileHandoffMarkdown(intentFromMadlib()) : undefined;
  const snapshotDataUrl = opts?.writeSnapshot && handoffOpts.snapshot && current?.path === targetPath ? viewer.screenshot() : undefined;
  try {
    const res = await fetch(apiUrl(`api/workspace/handoff?path=${encodeURIComponent(targetPath)}`), {
      method: 'PUT',
      headers: { ...apiHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ constraints, journal, markdown, snapshotDataUrl }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function renderAgentProviders() {
  const wrap = $('#agent-providers');
  wrap.innerHTML = '';
  const hasBackend = agentProviders.some((p) => p.available);
  $('#agent-send').toggleAttribute('disabled', !hasBackend || agentRunning);
  for (const b of $$<HTMLButtonElement>('#agent-quick button')) {
    b.disabled = !hasBackend || agentRunning;
  }
  if (!agentProviders.length) {
    wrap.innerHTML = `<span class="meta-text">Connect workspace + API token to run local agents (Copy Handoff works anytime)</span>`;
    return;
  }
  for (const p of agentProviders) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `prov-pill${p.available ? ' avail' : ''}${selectedProvider === p.id ? ' on' : ''}`;
    b.disabled = !p.available || agentRunning;
    b.dataset.tip = p.available ? `${p.name} (${p.version || p.binary})` : `${p.binary} CLI not found on host`;
    b.innerHTML = `<span class="prov-dot"></span><span>${esc(p.name)}</span>`;
    b.onclick = () => {
      if (selectedProvider === p.id) return;
      const prev = selectedProvider;
      selectedProvider = p.id;
      const hasHistory =
        (workspaceCtx?.handoff.journal.length ?? 0) > 0 ||
        (current?.doc.comments.length ?? 0) > 0 ||
        viewer.measure.count > 0 ||
        (workspaceCtx?.handoff.constraints.length ?? 0) > 0;
      if (prev && hasHistory) {
        handoffArmedForSwitch = true;
        $('#handoff-banner-text').textContent = `Handoff armed: ${providerNameOf(prev)} → ${p.name} · synced automatically on next turn`;
        $('#handoff-banner').hidden = false;
      }
      renderAgentProviders();
    };
    wrap.appendChild(b);
  }
}

async function initAgentProviders() {
  try {
    const res = await fetch(apiUrl('api/agent/providers'), { headers: apiHeaders() });
    if (!res.ok) return;
    const data = await res.json();
    if (!data.enabled) return;
    agentProviders = data.providers || [];
    const firstAvail = agentProviders.find((p) => p.available);
    selectedProvider = firstAvail?.id ?? null;
    renderAgentProviders();
  } catch {
    /* ignore */
  }
}

function contextItemCount(): number {
  let n = 0;
  if (current) n += 1;
  n += current?.doc.comments.filter((c) => !isClosed(c)).length ?? 0;
  n += viewer.measure.count;
  n += workspaceCtx?.handoff.constraints.length ?? 0;
  n += workspaceCtx?.handoff.journal.length ?? 0;
  return n;
}

function updateAgentContextSummary() {
  const el = $('#agent-ctx-summary');
  const badge = $('#ctx-badge');
  const cnt = contextItemCount();
  badge.textContent = cnt > 0 ? String(cnt) : '';
  if (!current) {
    el.textContent = 'No active part loaded';
    return;
  }
  const openN = current.doc.comments.filter((c) => !isClosed(c)).length;
  const measN = viewer.measure.count;
  const rulesN = workspaceCtx?.handoff.constraints.length ?? 0;
  const parts = [current.entry ? current.entry.displayName : humanizeToken(current.title)];
  if (openN > 0) parts.push(`${openN} pin${openN === 1 ? '' : 's'}`);
  if (measN > 0) parts.push(`${measN} meas`);
  if (rulesN > 0) parts.push(`${rulesN} rule${rulesN === 1 ? '' : 's'}`);
  el.textContent = parts.join(' · ');
}

function compileHandoffMarkdown(goal = '', opts = handoffOpts): string {
  const lines: string[] = [];
  const name = current ? (current.entry ? current.entry.displayName : humanizeToken(current.title)) : 'Workspace';
  lines.push(`# TandemCAD Design Handoff — ${name}`);
  lines.push('');

  if (current) {
    lines.push(`## Active Model`);
    lines.push(`- **File:** \`${current.path}\``);
    const siblingPaths = current.entry?.all.filter((r) => !r.isLfsPointer && r.path !== current!.path).map((r) => `\`${r.path}\``) ?? [];
    if (siblingPaths.length) lines.push(`- **Sibling CAD exports:** ${siblingPaths.join(', ')}`);
    lines.push(`- **Revision SHA:** \`${current.sha.slice(0, 12)}\`${revHistory.length > 1 ? ` (${revHistory.map((r) => r.label).join(' → ')})` : ''}`);
    lines.push(`- **Review JSON (Schema 2):** \`.tandemcad/reviews/${current.path}.json\` (agents may set \`claimed\` / \`proposed\` / \`suggested\` and add \`thread\` replies; never set \`fixed\`)`);
    if (opts.snapshot) {
      lines.push(`- **Viewport Snapshot (opt-in):** \`.tandemcad/handoff/view.png\``);
    }
    lines.push('');
  }

  const constraints = workspaceCtx?.handoff.constraints ?? [];
  if (constraints.length) {
    lines.push(`## Pinned Design Constraints (Do Not Violate)`);
    for (const r of constraints) lines.push(`- ${r}`);
    lines.push('');
  }

  if (opts.git && workspaceCtx) {
    lines.push(`## Workspace & CAD Source Map`);
    if (workspaceCtx.git) {
      lines.push(`- **Repo:** \`${workspaceCtx.rootName}\` on branch \`${workspaceCtx.git.branch}\``);
      if (workspaceCtx.git.head) lines.push(`- **HEAD:** \`${workspaceCtx.git.head}\``);
      if (workspaceCtx.git.dirtyFiles.length) {
        lines.push(`- **Uncommitted changes:**`);
        for (const df of workspaceCtx.git.dirtyFiles.slice(0, 12)) lines.push(`  - \`${df}\``);
      }
      if (workspaceCtx.git.recentCommits.length > 1) {
        lines.push(`- **Recent commits:**`);
        for (const cm of workspaceCtx.git.recentCommits.slice(0, 4)) lines.push(`  - \`${cm}\``);
      }
    }
    if (workspaceCtx.relatedSources.length) {
      lines.push(`- **Likely CAD source files for this part:**`);
      for (const s of workspaceCtx.relatedSources) lines.push(`  - \`${s}\``);
    }
    lines.push('');
  }

  if (opts.geom && current && viewer.model) {
    const st = viewer.stats();
    const meas = viewer.measure.entries();
    const cb = viewer.cadBounds();
    lines.push(`## Exact 3D Geometry & Inspection Telemetry`);
    lines.push(`- **CAD Size (mm):** ${st.size[0].toFixed(2)} × ${st.size[1].toFixed(2)} × ${st.size[2].toFixed(2)} mm`);
    if (cb) {
      const f = (n: number) => n.toFixed(2);
      lines.push(`- **CAD Local Extents (mm):** X [${f(cb.min[0])}, ${f(cb.max[0])}] · Y [${f(cb.min[1])}, ${f(cb.max[1])}] · Z [${f(cb.min[2])}, ${f(cb.max[2])}]`);
    }
    if (st.volumeCm3 > 0.05) {
      lines.push(`- **Volume / Mass:** ${st.volumeCm3.toFixed(1)} cm³ (~${Math.round(st.petgGrams)} g solid PETG) · ${st.tris.toLocaleString('en-US')} tris · ${st.bodies} ${st.bodies === 1 ? 'body' : 'bodies'}`);
    }
    if (viewer.meshes.length > 1) {
      lines.push(`- **Bodies:** ${viewer.meshes.map((m) => `\`${m.userData.part}\``).slice(0, 12).join(', ')}`);
    }
    if (meas.length) {
      lines.push(`- **Active 3D Measurements (taken by reviewer):**`);
      for (const m of meas) lines.push(`  - [${m.kind}] ${m.text}`);
    }
    if (lastCheckReport) {
      lines.push(`- **Active Print Check (${lastCheckReport.kind}):** ${lastCheckReport.text}`);
    }

    // Automatic Before → After geometric delta across live revisions (infers what physically changed!)
    if (revHistory.length >= 2) {
      const first = revHistory[0];
      const prev = revHistory[Math.max(0, revActiveIdx - 1)];
      const cur = revHistory[revActiveIdx] ?? revHistory[revHistory.length - 1];
      const base = prev !== cur ? prev : first;
      if (base?.geom && cur?.geom && base !== cur) {
        const sg = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
        const dSize = [cur.geom.size[0] - base.geom.size[0], cur.geom.size[1] - base.geom.size[1], cur.geom.size[2] - base.geom.size[2]];
        const dVol = cur.geom.volumeCm3 - base.geom.volumeCm3;
        const dMass = cur.geom.petgGrams - base.geom.petgGrams;
        const dTris = cur.geom.tris - base.geom.tris;
        const pctVol = base.geom.volumeCm3 > 0.01 ? (dVol / base.geom.volumeCm3) * 100 : 0;
        const movedFaces: string[] = [];
        (['X', 'Y', 'Z'] as const).forEach((ax, i) => {
          const dMin = cur.geom!.min[i] - base.geom!.min[i];
          const dMax = cur.geom!.max[i] - base.geom!.max[i];
          if (Math.abs(dMin) >= 0.05) movedFaces.push(`-${ax} face ${sg(dMin)} mm`);
          if (Math.abs(dMax) >= 0.05) movedFaces.push(`+${ax} face ${sg(dMax)} mm`);
        });
        lines.push(`- **Before → After Geometric Delta (${base.label} → ${cur.label}):**`);
        lines.push(`  - Size Δ: X ${sg(dSize[0])} mm · Y ${sg(dSize[1])} mm · Z ${sg(dSize[2])} mm`);
        lines.push(`  - Material Δ: ${sg(dVol)} cm³ (${sg(dMass)} g PETG, ${sg(pctVol)}% — ${dVol > 0.05 ? 'material added' : dVol < -0.05 ? 'material removed / cut' : 'volume preserved'})`);
        if (movedFaces.length) lines.push(`  - Shifted envelope faces: ${movedFaces.join(', ')}`);
        if (Math.abs(dTris) >= 10) lines.push(`  - Mesh complexity Δ: ${dTris > 0 ? '+' : ''}${dTris.toLocaleString('en-US')} tris (bodies ${base.geom.bodies} → ${cur.geom.bodies})`);
      }
    }
    lines.push('');
  }

  if (opts.git && workspaceCtx?.git?.codeDiff) {
    lines.push(`## Uncommitted CAD Script Diff (Recent Parameter Edits)`);
    lines.push('```diff');
    lines.push(sanitizeMdFence(workspaceCtx.git.codeDiff));
    lines.push('```');
    lines.push('');
  }

  if (opts.openPins && current) {
    const openPins = current.doc.comments.filter((c) => !isClosed(c));
    if (openPins.length) {
      lines.push(`## Open Spatial Review Pins (${openPins.length})`);
      openPins.forEach((c, idx) => {
        lines.push(`${idx + 1}. **[${c.severity.toUpperCase()} · ${c.status}]** \`id=${c.id}\` on \`${c.part}\` at \`[${c.anchor.p.join(', ')}]\` mm (normal \`[${c.anchor.n.join(', ')}]\`)`);
        lines.push(`   - Issue: ${sanitizeMdFence(c.text)}`);
        if (c.fix) lines.push(`   - Suggested fix: ${sanitizeMdFence(c.fix)}`);
        if (c.proposal?.note) lines.push(`   - Latest proposal (${c.proposal.by}): ${sanitizeMdFence(c.proposal.note)}`);
        if (c.thread?.length) {
          const last = c.thread[c.thread.length - 1];
          lines.push(`   - Latest reply (${last.by}): ${sanitizeMdFence(last.text)}`);
        }
      });
      lines.push('');
    }
  }

  if (opts.resolvedPins && current) {
    const closedPins = current.doc.comments.filter((c) => isClosed(c)).slice(-10);
    if (closedPins.length) {
      lines.push(`## Locked Decisions — Already Resolved (Do Not Regress)`);
      for (const c of closedPins) {
        lines.push(`- **${c.status.toUpperCase()}** on \`${c.part}\` (\`[${c.anchor.p.join(', ')}]\`): ${c.text}${c.resolved?.note ? ` → *Resolution: ${c.resolved.note}*` : ''}`);
      }
      lines.push('');
    }
  }

  if (opts.journal && workspaceCtx?.handoff.journal.length) {
    const recent = workspaceCtx.handoff.journal.slice(-6);
    lines.push(`## Cross-Agent Session Journal (Recent Work Already Completed)`);
    for (const j of recent) {
      lines.push(`- **${j.provider}** (${fmtRelative(j.at)}): asked *"${j.prompt.slice(0, 110)}"*`);
      if (j.tools.length) lines.push(`  - Actions: ${j.tools.slice(0, 5).join(' · ')}`);
      if (j.summary) lines.push(`  - Outcome: ${j.summary.slice(0, 220)}`);
    }
    lines.push('');
  }

  if (current) {
    lines.push(`## Live Iteration Loop`);
    lines.push(`Re-export modified geometry in place at \`${current.path}\` — TandemCAD Studio watches the workspace and will hot-reload the 3D viewport live with automatic Revision Diff.`);
  }

  if (goal.trim()) {
    lines.push('', `## Immediate Next Request`, goal.trim());
  }
  return lines.join('\n').trim();
}

function buildAgentPrompt(userRequest: string, includeContext: boolean): string {
  if (!includeContext || !current) return userRequest;
  return compileHandoffMarkdown(userRequest, handoffOpts);
}

// ---------- Context Packet & Handoff Modal Controller ----------
const handoffModal = $('#handoff-modal');

function renderHandoffConstraints() {
  const wrap = $('#ho-constraints');
  const rules = workspaceCtx?.handoff.constraints ?? [];
  wrap.innerHTML = '';
  if (!rules.length) {
    wrap.innerHTML = `<span class="meta-text">No pinned constraints yet — add key dimensions or print rules below.</span>`;
    return;
  }
  rules.forEach((rule, idx) => {
    const pill = document.createElement('span');
    pill.className = 'ho-rule';
    pill.innerHTML = `<span title="${esc(rule)}">${esc(rule)}</span><button type="button" aria-label="Remove constraint">×</button>`;
    pill.querySelector('button')!.onclick = async () => {
      if (!workspaceCtx) return;
      workspaceCtx.handoff.constraints.splice(idx, 1);
      renderHandoffModal();
      updateAgentContextSummary();
      await persistHandoffToWorkspace();
    };
    wrap.appendChild(pill);
  });
}

function renderHandoffModal() {
  const openN = current?.doc.comments.filter((c) => !isClosed(c)).length ?? 0;
  const resN = current?.doc.comments.filter((c) => isClosed(c)).length ?? 0;
  const measN = viewer.measure.count;
  const srcN = workspaceCtx?.relatedSources.length ?? 0;
  const jrN = workspaceCtx?.handoff.journal.length ?? 0;

  $('#ho-cnt-git').textContent = workspaceCtx?.git ? `${workspaceCtx.git.branch}${srcN ? ` · ${srcN} src` : ''}` : srcN ? `${srcN} src` : '';
  $('#ho-cnt-geom').textContent = measN ? `${measN} meas` : current ? 'live' : '';
  $('#ho-cnt-open').textContent = openN ? String(openN) : '0';
  $('#ho-cnt-res').textContent = resN ? String(resN) : '0';
  $('#ho-cnt-journal').textContent = jrN ? `${jrN} turn${jrN === 1 ? '' : 's'}` : '0';

  renderHandoffConstraints();
  const md = compileHandoffMarkdown(intentFromMadlib());
  $('#ho-preview').textContent = md;
  const estTokens = Math.max(1, Math.ceil(md.length / 4));
  $('#ho-tokens').textContent = `~${estTokens.toLocaleString('en-US')} tokens · ${(md.length / 1024).toFixed(1)} KB`;
  $('#ho-save-disk').textContent = handoffOpts.snapshot ? 'Save HANDOFF.md + PNG' : 'Save HANDOFF.md';
}

async function openHandoffModal() {
  handoffModal.hidden = false;
  renderHandoffModal();
  await fetchWorkspaceContext();
  renderHandoffModal();
}

$('#agent-open-handoff').onclick = () => void openHandoffModal();
$('#handoff-banner-open').onclick = () => void openHandoffModal();
$('#handoff-close').onclick = () => (handoffModal.hidden = true);
handoffModal.onclick = (e) => {
  if (e.target === handoffModal) handoffModal.hidden = true;
};

for (const cb of $$<HTMLInputElement>('#ho-sections input[type="checkbox"]')) {
  cb.onchange = () => {
    const sec = cb.dataset.sec as keyof typeof handoffOpts;
    if (sec in handoffOpts) handoffOpts[sec] = cb.checked;
    renderHandoffModal();
  };
}
$('#ho-refresh').onclick = async () => {
  await fetchWorkspaceContext();
  renderHandoffModal();
  toast('Refreshed git & workspace context', 'info', undefined, 1800);
};

$<HTMLFormElement>('#ho-constraint-form').onsubmit = async (e) => {
  e.preventDefault();
  const inp = $<HTMLInputElement>('#ho-constraint-input');
  const val = inp.value.trim();
  if (!val) return;
  inp.value = '';
  if (!workspaceCtx) {
    workspaceCtx = { rootName: '', modelPath: current?.path ?? null, git: null, relatedSources: [], handoff: { constraints: [], journal: [] } };
  }
  workspaceCtx.handoff.constraints.push(val);
  renderHandoffModal();
  updateAgentContextSummary();
  await persistHandoffToWorkspace();
};

$('#ho-intent-do').oninput = renderHandoffModal;
$('#ho-intent-keep').oninput = renderHandoffModal;
$('#ho-copy').onclick = async () => {
  const md = compileHandoffMarkdown(intentFromMadlib());
  const ok = await copyText(md);
  toast(ok ? `Copied Handoff (~${Math.ceil(md.length / 4)} tokens)` : 'Clipboard blocked — select text in preview to copy', ok ? 'ok' : 'warn', undefined, 3200);
};

$('#ho-save-disk').onclick = async () => {
  const saved = await persistHandoffToWorkspace({ writeMarkdown: true, writeSnapshot: handoffOpts.snapshot });
  if (saved?.markdownPath) {
    toast(
      `Saved ${saved.markdownPath}${saved.snapshotPath ? ' + view.png' : ''}`,
      'ok',
      {
        label: 'Copy path',
        onClick: async () => {
          const ok = await copyText(`Read ${saved.markdownPath}${saved.snapshotPath ? ` and inspect ${saved.snapshotPath}` : ''}`);
          if (!ok) toast('Clipboard unavailable on this origin', 'warn', undefined, 2400);
        },
      },
      5000,
    );
  } else {
    toast('Start in workspace mode to save .tandemcad/handoff/', 'warn');
  }
};

function formatAgentProse(raw: string): string {
  return esc(raw)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
}

function smartScrollFeed(feed: HTMLElement) {
  // Only stick to bottom if the reader hasn't scrolled up to read earlier messages
  if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 88) {
    feed.scrollTop = feed.scrollHeight;
  }
}

function appendAgentModelEvent(partName: string, revLabel: string) {
  const feed = $('#agent-feed');
  if (!feed.querySelector('.ag-msg')) return;
  const card = document.createElement('div');
  card.className = 'ag-msg event-card';
  card.innerHTML = `<span>Updated <strong>${esc(partName)}</strong> (${esc(revLabel)})</span>`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'mini-btn on';
  btn.textContent = 'Show Diff';
  btn.onclick = () => {
    setRightTab('checks');
    setActiveCheck('distance', true);
  };
  card.appendChild(btn);
  feed.appendChild(card);
  smartScrollFeed(feed);
}

async function runAgentPrompt(userText: string, forceHandoff = false): Promise<boolean> {
  const trimmed = userText.trim();
  if (!trimmed || agentRunning) return false;
  if (!selectedProvider) {
    toast('No local agent connected — use Copy Handoff or Details (H) to share with any external agent', 'warn', undefined, 4500);
    return false;
  }

  // Reserve client run lock immediately BEFORE any await!
  agentRunning = true;
  agentAbort = new AbortController();
  const prov = selectedProvider;
  const provLabel = providerNameOf(prov);
  const targetPath = current?.path ?? '';
  const targetSha = current?.sha ?? '';
  const sessionKey = `${prov}:${targetPath}`;
  const attachChecked = $<HTMLInputElement>('#agent-attach-ctx').checked;
  const isNewSession = !agentSessions[sessionKey];
  const includeFullContext = forceHandoff || handoffArmedForSwitch || (attachChecked && isNewSession);

  $('#agent-send').hidden = true;
  $('#agent-stop').hidden = false;
  $('#tab-agent-dot').hidden = false;
  $('#agent-status-text').textContent = `${provLabel} working…`;
  renderAgentProviders();

  const fullPrompt = buildAgentPrompt(trimmed, includeFullContext);
  handoffArmedForSwitch = false;
  $('#handoff-banner').hidden = true;

  const feed = $('#agent-feed');
  feed.querySelector('.agent-welcome')?.remove();

  const uEl = document.createElement('div');
  uEl.className = 'ag-msg user';
  uEl.textContent = trimmed;
  feed.appendChild(uEl);

  const bEl = document.createElement('div');
  bEl.className = 'ag-msg bot';
  bEl.innerHTML = `<div class="ag-head"><span class="ag-prov">${esc(provLabel)}${includeFullContext ? ' · Handoff synced' : ''}</span><span class="ag-timer">Running…</span></div>
    <div class="ag-tools"></div>
    <div class="ag-text"></div>`;
  feed.appendChild(bEl);
  feed.scrollTop = feed.scrollHeight;

  const timerEl = bEl.querySelector<HTMLElement>('.ag-timer')!;
  const toolsEl = bEl.querySelector<HTMLElement>('.ag-tools')!;
  const textEl = bEl.querySelector<HTMLElement>('.ag-text')!;
  let accText = '';
  const toolLog: string[] = [];

  const t0 = Date.now();
  const tick = setInterval(() => {
    timerEl.textContent = `${Math.floor((Date.now() - t0) / 1000)}s`;
  }, 1000);

  try {
    if (includeFullContext && targetPath && workspaceStore) {
      await persistHandoffToWorkspace({
        forPath: targetPath,
        writeMarkdown: true,
        writeSnapshot: handoffOpts.snapshot,
      });
    }

    const res = await fetch(apiUrl('api/agent/run'), {
      method: 'POST',
      headers: { ...apiHeaders(), 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({
        provider: prov,
        prompt: fullPrompt,
        mode: 'edit',
        sessionId: agentSessions[sessionKey],
      }),
      signal: agentAbort.signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); if (j.error) msg = j.error; } catch { /* ignore */ }
      throw new Error(msg);
    }

    await consumeSseStream(res, (event, data) => {
      if (event === 'session' && typeof data?.sessionId === 'string') {
        agentSessions[sessionKey] = data.sessionId;
      } else if (event === 'text') {
        if (typeof data?.delta === 'string') accText += data.delta;
        else if (typeof data?.text === 'string') accText = accText ? `${accText}\n${data.text}` : data.text;
        textEl.innerHTML = formatAgentProse(accText);
        smartScrollFeed(feed);
      } else if (event === 'tool') {
        const tName = String(data?.name || 'Tool');
        const tDetail = String(data?.detail || '');
        toolLog.push(tDetail ? `${tName}(${tDetail.slice(0, 48)})` : tName);
        const chip = document.createElement('div');
        chip.className = 'ag-tool';
        chip.innerHTML = `<span class="ag-tool-name">${esc(tName)}</span><span class="ag-tool-detail">${esc(tDetail)}</span>`;
        toolsEl.appendChild(chip);
        smartScrollFeed(feed);
      } else if (event === 'error' && data?.message) {
        const errBox = document.createElement('div');
        errBox.className = 'ag-err';
        errBox.textContent = String(data.message);
        bEl.appendChild(errBox);
        smartScrollFeed(feed);
      } else if (event === 'done') {
        if (data?.sessionId) agentSessions[sessionKey] = String(data.sessionId);
        const secs = ((Number(data?.ms) || Date.now() - t0) / 1000).toFixed(1);
        timerEl.textContent = data?.ok ? `Done · ${secs}s` : `Exited ${data?.code ?? 1} · ${secs}s`;
      }
    });

    // Record compressed turn against the ORIGINAL targetPath & targetSha (never corrupts a newly opened model!)
    if ((accText.trim() || toolLog.length) && targetPath) {
      const entry: JournalEntry = {
        id: newId(),
        provider: provLabel,
        prompt: trimmed.slice(0, 140),
        summary: accText.replace(/\s+/g, ' ').trim().slice(0, 260),
        tools: toolLog.slice(-6),
        at: new Date().toISOString(),
        rev: targetSha ? targetSha.slice(0, 8) : undefined,
      };
      if (current?.path === targetPath) {
        if (!workspaceCtx) {
          workspaceCtx = { rootName: '', modelPath: targetPath, git: null, relatedSources: [], handoff: { constraints: [], journal: [] } };
        }
        workspaceCtx.handoff.journal.push(entry);
        await persistHandoffToWorkspace({ forPath: targetPath, writeMarkdown: true });
        await fetchWorkspaceContext(targetPath);
      }
    }
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      timerEl.textContent = 'Stopped';
    } else {
      const errBox = document.createElement('div');
      errBox.className = 'ag-err';
      errBox.textContent = (err as Error).message;
      bEl.appendChild(errBox);
      timerEl.textContent = 'Failed';
    }
  } finally {
    clearInterval(tick);
    agentRunning = false;
    agentAbort = null;
    $('#agent-send').hidden = false;
    $('#agent-stop').hidden = true;
    $('#tab-agent-dot').hidden = true;
    $('#agent-status-text').textContent = $('#live-pill').hidden ? 'Ready' : 'Ready · live hot-reload armed';
    renderAgentProviders();
    updateAgentContextSummary();
  }
  return true;
}

// Synchronous clipboard copy (no await fetch before write — preserves Safari user gesture!)
$('#agent-copy-ctx').onclick = async () => {
  const md = compileHandoffMarkdown('');
  const ok = await copyText(md);
  toast(
    ok ? `Copied Handoff (~${Math.ceil(md.length / 4)} tokens)` : 'Clipboard blocked — open Details (H) to copy',
    ok ? 'ok' : 'warn',
    ok ? undefined : { label: 'Open Details', onClick: () => void openHandoffModal() },
    3200,
  );
};

function bindQuickChips() {
  const hasBackend = agentProviders.some((p) => p.available);
  for (const b of $$<HTMLButtonElement>('#agent-quick button')) {
    b.disabled = !hasBackend || agentRunning;
    b.onclick = () => {
      const q = b.dataset.q;
      if (q === 'fix-pins') {
        void runAgentPrompt('Claim and address all open review pins on this part, rebuild and re-export the updated STL/STEP in place, and mark each pin proposed with a summary.');
      } else if (q === 'inspect') {
        void runAgentPrompt('Review this part for geometry issues, tolerances, and printability, and summarize findings without modifying files yet.');
      }
    };
  }
}

$('#agent-new').onclick = () => {
  if (agentRunning) {
    toast('Stop the active run before starting a new chat', 'warn', undefined, 2200);
    return;
  }
  if (selectedProvider && current) delete agentSessions[`${selectedProvider}:${current.path}`];
  handoffArmedForSwitch = false;
  $('#handoff-banner').hidden = true;
  agentInput.value = '';
  resizeAgentInput();
  const feed = $('#agent-feed');
  feed.innerHTML = `<div class="agent-welcome">
    <div class="aw-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 14.6 9.4 21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6L12 3Z"/></svg></div>
    <strong>Fresh session ready</strong>
    <p>Pin spots on the 3D part or ask your connected agent below. Updated exports reload in place with automatic diff.</p>
    <div class="agent-quick-chips" id="agent-quick">
      <button type="button" data-q="fix-pins">Address open pins &amp; re-export</button>
      <button type="button" data-q="inspect">Review geometry &amp; printability</button>
    </div>
  </div>`;
  bindQuickChips();
  agentInput.focus();
  toast('Started fresh chat (design context preserved)', 'info', undefined, 2000);
};

$('#agent-stop').onclick = async () => {
  agentAbort?.abort();
  await fetch(apiUrl('api/agent/stop'), { method: 'POST', headers: apiHeaders() }).catch(() => {});
};

const agentForm = $<HTMLFormElement>('#agent-form');
const agentInput = $<HTMLTextAreaElement>('#agent-input');
const resizeAgentInput = () => {
  agentInput.style.height = 'auto';
  agentInput.style.height = `${Math.min(150, Math.max(54, agentInput.scrollHeight))}px`;
};
agentInput.addEventListener('input', resizeAgentInput);
agentInput.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    agentForm.requestSubmit();
  }
});
agentForm.onsubmit = (e) => {
  e.preventDefault();
  const txt = agentInput.value.trim();
  if (!txt) return;
  // Never discard typed text if a run is in progress or no backend is available!
  if (agentRunning) {
    toast('Wait for the current run to finish or click Stop', 'info', undefined, 2200);
    return;
  }
  if (!selectedProvider) {
    toast('No local agent connected — use Copy Handoff to share with an external agent', 'warn', undefined, 4000);
    return;
  }
  agentInput.value = '';
  resizeAgentInput();
  void runAgentPrompt(txt);
};

renderAgentProviders();
bindQuickChips();

$('#dispatch-pins-btn').onclick = () => {
  setRightTab('agent');
  openRightPanel();
  const openN = current?.doc.comments.filter((c) => !isClosed(c)).length ?? 0;
  agentInput.value = `Claim and fix all ${openN} open review pin${openN === 1 ? '' : 's'} on this part, rebuild and re-export the updated model in place, and update each pin status to proposed.`;
  resizeAgentInput();
  agentInput.focus();
};

// Preserve debugging / agent hook
(window as any).pmcChecks = checks;

// Boot!
initStudioTooltips();
initLibrary();
