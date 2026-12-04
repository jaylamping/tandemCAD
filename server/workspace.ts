// Vite plugin + reusable HTTP handler for reviewing a local CAD workspace from any browser or phone.
//
// Activated when TANDEMCAD_WORKSPACE=<path> is set (works with both `npm run dev` and `npm run preview`,
// at root `/` or under a subpath like `/review/` via Tailscale Serve).
// Exposes:
//   GET  */api/workspace                  -> { enabled, rootName, models: [...] }
//   GET  */api/workspace/file?path=<rel>  -> streamed model bytes + X-Content-SHA256 + nosniff
//   GET  */api/workspace/review?path=<rel> -> Schema 2 ReviewDoc JSON (or null)
//   PUT  */api/workspace/review?path=<rel> -> cross-process locked CRDT merge via mergeDocs(), atomic rename
//
// Optional bearer auth: set TANDEMCAD_API_TOKEN=<secret> to require `Authorization: Bearer <secret>`.
import type { Plugin, Connect } from 'vite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants, createReadStream, existsSync, lstatSync, readFileSync, realpathSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isClosed, mergeDocs, upgradeDoc, type ReviewDoc } from '../src/reviewdoc.ts';

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_GUIDE_PATH = resolve(here, '../src-tauri/src/agent_guide.md');

const MODEL_EXTS = new Set(['.stl', '.step', '.stp', '.glb', '.gltf', '.3mf']);
const SKIP_DIRS = new Set(['.git', '.tandemcad', 'node_modules', 'target', 'dist', '_wip', '_sim', '_archive', '.checkpoints']);
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_FILES = 1000;
const MAX_PATH_DEPTH = 16;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const LFS_PREFIX = 'version https://git-lfs.github.com/spec/v1';

export interface WorkspaceModel {
  path: string;
  size: number;
  mtimeMs: number;
  openComments: number;
  isLfsPointer: boolean;
}

export interface WorkspaceOptions {
  apiToken?: string;
}

function loadAgentGuide(): string {
  try { return readFileSync(AGENT_GUIDE_PATH, 'utf-8'); }
  catch { return '# TandemCAD reviews\n\nReviews live at `.tandemcad/reviews/<model-path>.json` (schema 2).\n'; }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Reject any symlink component between realRoot and targetPath (including dangling symlinks). */
function assertNoSymlinkComponents(realRoot: string, relSegments: string[]): void {
  let cur = realRoot;
  for (const seg of relSegments) {
    cur = join(cur, seg);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err: any) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new HttpError(403, `symlink component rejected: ${seg}`);
    }
  }
}

/** Validate a relative workspace model path and return { rel, abs } strictly contained in root. */
export function resolveSafeModelPath(root: string, rawRel: string): { rel: string; abs: string } {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const cleaned = (rawRel || '').trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new HttpError(400, 'invalid model path');
  }
  const segs = cleaned.split('/');
  if (segs.length > MAX_PATH_DEPTH || segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new HttpError(400, 'invalid path segment');
  }
  const rel = segs.join('/');
  if (!MODEL_EXTS.has(extname(rel).toLowerCase())) {
    throw new HttpError(400, 'unsupported model file extension');
  }
  assertNoSymlinkComponents(realRoot, segs);
  const abs = resolve(realRoot, rel);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (!abs.startsWith(rootPrefix)) {
    throw new HttpError(403, 'path escapes workspace root');
  }
  if (existsSync(abs)) {
    const realAbs = realpathSync(abs);
    if (!realAbs.startsWith(rootPrefix)) {
      throw new HttpError(403, 'symlink escapes workspace root');
    }
  }
  return { rel, abs };
}

/** Resolve <realRoot>/.tandemcad/reviews/<safeRel>.json while rejecting any symlink along .tandemcad/reviews/... */
export function reviewFilePath(realRoot: string, safeRel: string): string {
  const segs = ['.tandemcad', 'reviews', ...safeRel.split('/')];
  segs[segs.length - 1] = `${segs[segs.length - 1]}.json`;
  assertNoSymlinkComponents(realRoot, segs);
  const abs = resolve(realRoot, ...segs);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  const reviewRoot = resolve(realRoot, '.tandemcad', 'reviews') + sep;
  if (!abs.startsWith(rootPrefix) || !abs.startsWith(reviewRoot)) {
    throw new HttpError(403, 'review path escapes .tandemcad/reviews');
  }
  return abs;
}

/** Shared cross-process O_EXCL lock protocol (<rpath>.lock) also used by cad-daddy Python and Tauri Rust.
 *  Stale-lock recovery is serialized behind an exclusive `<rpath>.lock.reclaim` guard and uses single-fd fstat. */
async function withCrossProcessReviewLock<T>(rpath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${rpath}.lock`;
  const reclaimPath = `${rpath}.lock.reclaim`;
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  await mkdir(dirname(rpath), { recursive: true });

  const createLock = async (): Promise<boolean> => {
    try {
      const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
      const fh = await open(lockPath, flags, 0o600);
      try {
        await fh.writeFile(`${token}\n${Date.now()}\n`, 'utf-8');
      } finally {
        await fh.close();
      }
      return true;
    } catch (err: any) {
      if (err?.code === 'EEXIST') return false;
      throw err;
    }
  };

  while (true) {
    if (await createLock()) break;
    let acquiredViaReclaim = false;
    try {
      const rf = await open(reclaimPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      await rf.close();
      try {
        let isStale = false;
        try {
          const lf = await open(lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
          try {
            const st = await lf.stat();
            isStale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
          } finally {
            await lf.close();
          }
        } catch { /* vanished concurrently */ }
        if (isStale) {
          await unlink(lockPath).catch(() => {});
          acquiredViaReclaim = await createLock();
        }
      } finally {
        await unlink(reclaimPath).catch(() => {});
      }
    } catch (rerr: any) {
      if (rerr?.code === 'EEXIST') {
        try {
          const rst = await stat(reclaimPath);
          if (Date.now() - rst.mtimeMs > LOCK_STALE_MS * 2) {
            await unlink(reclaimPath).catch(() => {});
          }
        } catch { /* vanished */ }
      }
    }
    if (acquiredViaReclaim) break;
    if (Date.now() >= deadline) {
      throw new HttpError(409, `timed out waiting for review lock ${basename(lockPath)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  try {
    return await fn();
  } finally {
    try {
      const cur = await readFile(lockPath, 'utf-8');
      if (cur.split('\n')[0] === token) await unlink(lockPath).catch(() => {});
    } catch { /* already removed */ }
  }
}

async function isLfsPointerFile(absPath: string, size: number): Promise<boolean> {
  if (size >= 512) return false;
  const fh = await open(absPath, fsConstants.O_RDONLY);
  try {
    const buf = Buffer.alloc(Math.min(size, 64));
    await fh.read(buf, 0, buf.length, 0);
    return buf.toString('utf-8').startsWith('version https://git-lfs');
  } finally {
    await fh.close();
  }
}

async function hashFileStreaming(absPath: string): Promise<string> {
  return new Promise((ok, fail) => {
    const hash = createHash('sha256');
    const rs = createReadStream(absPath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('end', () => ok(hash.digest('hex')));
    rs.on('error', fail);
  });
}

function contentTypeFor(rel: string): string {
  switch (extname(rel).toLowerCase()) {
    case '.stl': return 'model/stl';
    case '.glb': return 'model/gltf-binary';
    case '.gltf': return 'model/gltf+json';
    case '.3mf': return 'model/3mf';
    case '.step':
    case '.stp': return 'application/step';
    default: return 'application/octet-stream';
  }
}

function readBodyLimited(req: Connect.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const rawLen = req.headers['content-length'];
    if (rawLen !== undefined) {
      const n = Number(rawLen);
      if (!Number.isFinite(n) || n < 0) { fail(new HttpError(400, 'invalid content-length')); return; }
      if (n > maxBytes) { fail(new HttpError(413, 'request body too large')); return; }
    }
    const parts: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) { fail(new HttpError(413, 'request body too large')); req.destroy(); return; }
      parts.push(chunk);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', fail);
  });
}

export function checkBearer(req: Connect.IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return false;
  const got = Buffer.from(auth.slice(7).trim(), 'utf-8');
  const want = Buffer.from(expectedToken, 'utf-8');
  return got.length === want.length && timingSafeEqual(got, want);
}

async function scanWorkspaceModels(realRoot: string): Promise<WorkspaceModel[]> {
  const models: WorkspaceModel[] = [];
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  const stack = [realRoot];
  while (stack.length && models.length < MAX_SCAN_FILES) {
    const dir = stack.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (models.length >= MAX_SCAN_FILES) break;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;
      if (!MODEL_EXTS.has(extname(entry.name).toLowerCase())) continue;
      if (!full.startsWith(rootPrefix)) continue;
      try {
        const st = await stat(full);
        const rel = relative(realRoot, full).split(sep).join('/');
        const lfs = await isLfsPointerFile(full, st.size);
        let openComments = 0;
        try {
          const rpath = reviewFilePath(realRoot, rel);
          if (existsSync(rpath)) {
            const doc = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
            openComments = doc.comments.filter((c) => !isClosed(c)).length;
          }
        } catch { /* ignore unreadable/symlinked review during listing */ }
        models.push({
          path: rel,
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          openComments,
          isLfsPointer: lfs,
        });
      } catch { /* skip transient/unreadable file */ }
    }
  }
  models.sort((a, b) => a.path.localeCompare(b.path));
  return models;
}

function matchWorkspaceEndpoint(pathname: string): '' | 'root' | 'file' | 'review' | 'events' | 'context' | 'handoff' {
  const idx = pathname.indexOf('/api/workspace');
  if (idx === -1) return '';
  const suffix = pathname.slice(idx);
  if (suffix === '/api/workspace') return 'root';
  if (suffix === '/api/workspace/file') return 'file';
  if (suffix === '/api/workspace/review') return 'review';
  if (suffix === '/api/workspace/events') return 'events';
  if (suffix === '/api/workspace/context') return 'context';
  if (suffix === '/api/workspace/handoff') return 'handoff';
  return '';
}

const SOURCE_EXTS = new Set(['.py', '.scad', '.ts', '.js', '.fcstd', '.f3d', '.sldprt', '.sldasm', '.md']);

function readGitSnapshot(realRoot: string) {
  const run = (args: string[]): string => {
    try {
      return execFileSync('git', args, { cwd: realRoot, encoding: 'utf-8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return null;
  const head = run(['log', '-1', '--format=%h %s']);
  const recentRaw = run(['log', '-5', '--oneline']);
  const statusRaw = run(['status', '--short']);
  const recentCommits = recentRaw ? recentRaw.split('\n').filter(Boolean) : [];
  const dirtyFiles = statusRaw ? statusRaw.split('\n').filter(Boolean).slice(0, 25) : [];
  const rawDiff = run(['diff', '--unified=1', '--', '*.py', '*.scad', '*.ts', '*.js', '*.yaml', '*.yml', '*.toml']);
  const codeDiff = rawDiff ? rawDiff.slice(0, 1800) + (rawDiff.length > 1800 ? '\n…(truncated)' : '') : '';
  return { branch, head, recentCommits, dirtyFiles, codeDiff };
}

async function discoverRelatedSources(realRoot: string, modelRel: string): Promise<string[]> {
  const stem = basename(modelRel, extname(modelRel)).toLowerCase();
  const modelTop = modelRel.split('/')[0]?.toLowerCase() || '';
  const folderSegs = dirname(modelRel)
    .toLowerCase()
    .split(/[/_\-\s]+/)
    .filter((s) => s.length >= 3 && !['cad', 'exports', 'export', 'models', 'parts'].includes(s));
  const stop = new Set(['left', 'right', 'organic', 'part', 'model', 'mesh', 'export', 'cad', 'v1', 'v2', 'r1', 'r2', 'r1c', 'assy']);
  const tokens = stem.split(/[_\-\s]+/).filter((t) => t.length >= 3 && !stop.has(t));
  const scored: Array<{ rel: string; score: number }> = [];
  const queue = [realRoot];
  let visited = 0;

  while (queue.length && visited < 4000) {
    const dir = queue.shift()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$') || SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Explore matching top-level directory (e.g. cad/) first
        if (dir === realRoot && entry.name.toLowerCase() === modelTop) queue.unshift(full);
        else queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      visited++;
      const ext = extname(entry.name).toLowerCase();
      if (!SOURCE_EXTS.has(ext)) continue;
      const rel = relative(realRoot, full).split(sep).join('/');
      const low = rel.toLowerCase();
      const baseLow = basename(rel, ext).toLowerCase();
      const words = new Set(low.replace(/\.[^.]+$/, '').split(/[/._\-\s]+/).filter(Boolean));
      const baseWords = new Set(baseLow.split(/[_\-\s]+/).filter(Boolean));

      let score = 0;
      if (baseLow === stem || low.includes(stem)) score += 30;
      let tokenHits = 0;
      for (const tok of tokens) {
        if (baseWords.has(tok)) { score += 9; tokenHits++; }
        else if (words.has(tok)) { score += 5; tokenHits++; }
      }
      let folderHits = 0;
      for (const fs of folderSegs) {
        if (words.has(fs)) { score += 6; folderHits++; }
      }
      if (tokenHits === 0 && folderHits === 0) continue;
      if (modelTop && low.startsWith(`${modelTop}/`)) score += 5;
      if (ext === '.py' || ext === '.scad') score += 9;
      if (score >= 9) scored.push({ rel, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  return scored.slice(0, 8).map((s) => s.rel);
}

function handoffFilePath(realRoot: string, safeRel: string): string {
  const segs = ['.tandemcad', 'handoff', ...safeRel.split('/')];
  segs[segs.length - 1] = `${segs[segs.length - 1]}.json`;
  assertNoSymlinkComponents(realRoot, segs);
  const abs = resolve(realRoot, ...segs);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  const handoffRoot = resolve(realRoot, '.tandemcad', 'handoff') + sep;
  if (!abs.startsWith(rootPrefix) || !abs.startsWith(handoffRoot)) {
    throw new HttpError(403, 'handoff path escapes .tandemcad/handoff');
  }
  return abs;
}

export function createWorkspaceMiddleware(workspaceRoot: string | undefined, opts: WorkspaceOptions = {}): Connect.NextHandleFunction {
  const configured = (workspaceRoot || '').trim();
  const realRoot = configured && existsSync(configured) ? realpathSync(configured) : '';
  const apiToken = (opts.apiToken || '').trim();
  const writeQueues = new Map<string, Promise<unknown>>();
  const shaCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
  const guideText = loadAgentGuide();

  // Lazy recursive watcher for SSE clients (auto-closes when last client disconnects so tests never leak handles).
  const sseClients = new Set<import('node:http').ServerResponse>();
  let watcher: FSWatcher | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function broadcastEvent(event: string, data: Record<string, unknown>) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) {
      try { c.write(payload); } catch { sseClients.delete(c); }
    }
  }

  function startWatcher() {
    if (watcher || !realRoot) return;
    try {
      watcher = fsWatch(realRoot, { recursive: true }, (_ev, rawName) => {
        if (!rawName) return;
        const rel = String(rawName).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || rel.endsWith('.tmp') || rel.endsWith('.lock') || rel.endsWith('.lock.reclaim')) return;
        const segs = rel.split('/');
        if (segs[0] === '.tandemcad' && segs[1] === 'reviews' && rel.endsWith('.json')) {
          const modelRel = rel.slice('.tandemcad/reviews/'.length, -'.json'.length);
          const key = `rev:${modelRel}`;
          const prev = debounceTimers.get(key);
          if (prev) clearTimeout(prev);
          debounceTimers.set(key, setTimeout(() => {
            debounceTimers.delete(key);
            broadcastEvent('review-changed', { path: modelRel, ts: Date.now() });
          }, 220));
          return;
        }
        if (segs.some((s) => s.startsWith('.') || SKIP_DIRS.has(s))) return;
        if (!MODEL_EXTS.has(extname(rel).toLowerCase())) return;
        const key = `mod:${rel}`;
        const prev = debounceTimers.get(key);
        if (prev) clearTimeout(prev);
        debounceTimers.set(key, setTimeout(() => {
          debounceTimers.delete(key);
          const abs = resolve(realRoot, rel);
          if (existsSync(abs)) {
            broadcastEvent('model-changed', { path: rel, ts: Date.now() });
          } else {
            broadcastEvent('workspace-changed', { path: rel, ts: Date.now() });
          }
        }, 360));
      });
      watcher.on('error', () => { /* ignore transient fs.watch errors */ });
    } catch {
      /* recursive watch unsupported on this platform; client degrades gracefully */
    }
    if (!pingTimer) {
      pingTimer = setInterval(() => {
        for (const c of sseClients) {
          try { c.write(': ping\n\n'); } catch { sseClients.delete(c); }
        }
      }, 20_000);
      pingTimer.unref?.();
    }
  }

  function stopWatcherIfIdle() {
    if (sseClients.size > 0) return;
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    for (const t of debounceTimers.values()) clearTimeout(t);
    debounceTimers.clear();
  }

  function enqueueWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = writeQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    // Attach no-op rejection handler on the cleanup chain so a failed write never triggers unhandledRejection.
    const tracked = next.then(() => {}, () => {});
    writeQueues.set(key, tracked);
    tracked.finally(() => { if (writeQueues.get(key) === tracked) writeQueues.delete(key); });
    return next;
  }

  async function cachedSha256(abs: string, size: number, mtimeMs: number): Promise<string> {
    const hit = shaCache.get(abs);
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.sha256;
    const sha256 = await hashFileStreaming(abs);
    if (shaCache.size > 2000) shaCache.clear();
    shaCache.set(abs, { size, mtimeMs, sha256 });
    return sha256;
  }

  return async (req, res, next) => {
    const url = new URL(req.url || '', 'http://local');
    const ep = matchWorkspaceEndpoint(url.pathname);
    if (!ep) return next();

    const sendJson = (code: number, obj: unknown) => {
      const body = JSON.stringify(obj) + '\n';
      res.statusCode = code;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(body);
    };

    if (!realRoot) {
      if (ep === 'events' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        res.write(`event: ready\ndata: ${JSON.stringify({ rootName: basename(realRoot), ts: Date.now() })}\n\n`);
        sseClients.add(res);
        startWatcher();
        req.on('close', () => {
          sseClients.delete(res);
          stopWatcherIfIdle();
        });
        return;
      }

      if (ep === 'context' && req.method === 'GET') {
        const rawPath = url.searchParams.get('path') || '';
        let safeRel = '';
        if (rawPath) safeRel = resolveSafeModelPath(realRoot, rawPath).rel;
        const git = readGitSnapshot(realRoot);
        const relatedSources = safeRel ? await discoverRelatedSources(realRoot, safeRel) : [];
        let handoff: { constraints: string[]; journal: Array<{ id: string; provider: string; prompt: string; summary: string; tools: string[]; at: string; rev?: string }> } = {
          constraints: [],
          journal: [],
        };
        if (safeRel) {
          const hpath = handoffFilePath(realRoot, safeRel);
          if (existsSync(hpath)) {
            try {
              const parsed = JSON.parse(await readFile(hpath, 'utf-8'));
              if (Array.isArray(parsed?.constraints)) handoff.constraints = parsed.constraints.filter((x: unknown) => typeof x === 'string');
              if (Array.isArray(parsed?.journal)) handoff.journal = parsed.journal.slice(-20);
            } catch { /* ignore corrupt handoff */ }
          }
        }
        sendJson(200, {
          rootName: basename(realRoot),
          modelPath: safeRel || null,
          git,
          relatedSources,
          handoff,
        });
        return;
      }

      if (ep === 'handoff' && req.method === 'PUT') {
        const { rel } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        const rawBody = await readBodyLimited(req, 8 * 1024 * 1024);
        let payload: any;
        try { payload = JSON.parse(rawBody.toString('utf-8')); }
        catch { throw new HttpError(400, 'invalid JSON body'); }

        const tandemDir = join(realRoot, '.tandemcad');
        const handoffDir = join(tandemDir, 'handoff');
        await mkdir(handoffDir, { recursive: true });
        assertNoSymlinkComponents(realRoot, ['.tandemcad', '.gitignore']);
        try { await writeFile(join(tandemDir, '.gitignore'), '*\n', { encoding: 'utf-8', flag: 'wx' }); }
        catch (e: any) { if (e?.code !== 'EEXIST') throw e; }

        const hpath = handoffFilePath(realRoot, rel);
        await mkdir(dirname(hpath), { recursive: true });
        const state = {
          schema: 1,
          file: rel,
          updated: new Date().toISOString(),
          constraints: Array.isArray(payload.constraints)
            ? payload.constraints.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 40)
            : [],
          journal: Array.isArray(payload.journal) ? payload.journal.slice(-24) : [],
        };
        await writeFile(hpath, JSON.stringify(state, null, 2) + '\n', 'utf-8');

        let writtenMarkdown: string | null = null;
        if (typeof payload.markdown === 'string' && payload.markdown.trim()) {
          assertNoSymlinkComponents(realRoot, ['.tandemcad', 'handoff', 'HANDOFF.md']);
          await writeFile(join(handoffDir, 'HANDOFF.md'), payload.markdown.trimEnd() + '\n', 'utf-8');
          writtenMarkdown = '.tandemcad/handoff/HANDOFF.md';
        }

        let writtenSnapshot: string | null = null;
        if (typeof payload.snapshotDataUrl === 'string' && payload.snapshotDataUrl.startsWith('data:image/png;base64,')) {
          const b64 = payload.snapshotDataUrl.slice('data:image/png;base64,'.length);
          const png = Buffer.from(b64, 'base64');
          if (png.length > 0 && png.length <= 6 * 1024 * 1024) {
            assertNoSymlinkComponents(realRoot, ['.tandemcad', 'handoff', 'view.png']);
            await writeFile(join(handoffDir, 'view.png'), png);
            writtenSnapshot = '.tandemcad/handoff/view.png';
          }
        }

        sendJson(200, {
          ok: true,
          handoffPath: `.tandemcad/handoff/${rel}.json`,
          markdownPath: writtenMarkdown,
          snapshotPath: writtenSnapshot,
        });
        return;
      }

      if (ep === 'root' && req.method === 'GET') {
        sendJson(200, { enabled: false, models: [] });
        return;
      }
      sendJson(404, { error: 'workspace mode is not enabled (set TANDEMCAD_WORKSPACE)' });
      return;
    }

    if (!checkBearer(req, apiToken)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }

    try {
      if (ep === 'events' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        res.write(`event: ready\ndata: ${JSON.stringify({ rootName: basename(realRoot), ts: Date.now() })}\n\n`);
        sseClients.add(res);
        startWatcher();
        req.on('close', () => {
          sseClients.delete(res);
          stopWatcherIfIdle();
        });
        return;
      }

      if (ep === 'context' && req.method === 'GET') {
        const rawPath = url.searchParams.get('path') || '';
        let safeRel = '';
        if (rawPath) safeRel = resolveSafeModelPath(realRoot, rawPath).rel;
        const git = readGitSnapshot(realRoot);
        const relatedSources = safeRel ? await discoverRelatedSources(realRoot, safeRel) : [];
        let handoff: { constraints: string[]; journal: Array<{ id: string; provider: string; prompt: string; summary: string; tools: string[]; at: string; rev?: string }> } = {
          constraints: [],
          journal: [],
        };
        if (safeRel) {
          const hpath = handoffFilePath(realRoot, safeRel);
          if (existsSync(hpath)) {
            try {
              const parsed = JSON.parse(await readFile(hpath, 'utf-8'));
              if (Array.isArray(parsed?.constraints)) handoff.constraints = parsed.constraints.filter((x: unknown) => typeof x === 'string');
              if (Array.isArray(parsed?.journal)) handoff.journal = parsed.journal.slice(-20);
            } catch { /* ignore corrupt handoff */ }
          }
        }
        sendJson(200, {
          rootName: basename(realRoot),
          modelPath: safeRel || null,
          git,
          relatedSources,
          handoff,
        });
        return;
      }

      if (ep === 'handoff' && req.method === 'PUT') {
        const { rel } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        const rawBody = await readBodyLimited(req, 8 * 1024 * 1024);
        let payload: any;
        try { payload = JSON.parse(rawBody.toString('utf-8')); }
        catch { throw new HttpError(400, 'invalid JSON body'); }

        const tandemDir = join(realRoot, '.tandemcad');
        const handoffDir = join(tandemDir, 'handoff');
        await mkdir(handoffDir, { recursive: true });
        assertNoSymlinkComponents(realRoot, ['.tandemcad', '.gitignore']);
        try { await writeFile(join(tandemDir, '.gitignore'), '*\n', { encoding: 'utf-8', flag: 'wx' }); }
        catch (e: any) { if (e?.code !== 'EEXIST') throw e; }

        const hpath = handoffFilePath(realRoot, rel);
        await mkdir(dirname(hpath), { recursive: true });
        const state = {
          schema: 1,
          file: rel,
          updated: new Date().toISOString(),
          constraints: Array.isArray(payload.constraints)
            ? payload.constraints.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 40)
            : [],
          journal: Array.isArray(payload.journal) ? payload.journal.slice(-24) : [],
        };
        await writeFile(hpath, JSON.stringify(state, null, 2) + '\n', 'utf-8');

        let writtenMarkdown: string | null = null;
        if (typeof payload.markdown === 'string' && payload.markdown.trim()) {
          assertNoSymlinkComponents(realRoot, ['.tandemcad', 'handoff', 'HANDOFF.md']);
          await writeFile(join(handoffDir, 'HANDOFF.md'), payload.markdown.trimEnd() + '\n', 'utf-8');
          writtenMarkdown = '.tandemcad/handoff/HANDOFF.md';
        }

        let writtenSnapshot: string | null = null;
        if (typeof payload.snapshotDataUrl === 'string' && payload.snapshotDataUrl.startsWith('data:image/png;base64,')) {
          const b64 = payload.snapshotDataUrl.slice('data:image/png;base64,'.length);
          const png = Buffer.from(b64, 'base64');
          if (png.length > 0 && png.length <= 6 * 1024 * 1024) {
            assertNoSymlinkComponents(realRoot, ['.tandemcad', 'handoff', 'view.png']);
            await writeFile(join(handoffDir, 'view.png'), png);
            writtenSnapshot = '.tandemcad/handoff/view.png';
          }
        }

        sendJson(200, {
          ok: true,
          handoffPath: `.tandemcad/handoff/${rel}.json`,
          markdownPath: writtenMarkdown,
          snapshotPath: writtenSnapshot,
        });
        return;
      }

      if (ep === 'root' && req.method === 'GET') {
        const models = await scanWorkspaceModels(realRoot);
        sendJson(200, { enabled: true, rootName: basename(realRoot), models });
        return;
      }

      if (ep === 'file' && req.method === 'GET') {
        const { rel, abs } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        let fh;
        try {
          fh = await open(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        } catch (err: any) {
          if (err?.code === 'ENOENT') throw new HttpError(404, `model not found: ${rel}`);
          if (err?.code === 'ELOOP') throw new HttpError(403, `symlink rejected: ${rel}`);
          throw err;
        }
        try {
          const st = await fh.stat();
          if (!st.isFile()) throw new HttpError(400, `not a file: ${rel}`);
          // Compute LFS check and SHA-256 directly from this opened file handle so header and body match the same inode.
          let lfs = false;
          if (st.size < 512) {
            const head = Buffer.alloc(Math.min(st.size, 64));
            await fh.read(head, 0, head.length, 0);
            lfs = head.toString('utf-8').startsWith(LFS_PREFIX);
          }
          let sha = '';
          if (!lfs) {
            const h = createHash('sha256');
            const chunk = Buffer.alloc(65536);
            let pos = 0;
            while (pos < st.size) {
              const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, st.size - pos), pos);
              if (bytesRead <= 0) break;
              h.update(chunk.subarray(0, bytesRead));
              pos += bytesRead;
            }
            sha = h.digest('hex');
          }
          res.statusCode = 200;
          res.setHeader('content-type', contentTypeFor(rel));
          res.setHeader('content-length', String(st.size));
          res.setHeader('x-content-type-options', 'nosniff');
          res.setHeader('cache-control', 'no-store');
          if (sha) res.setHeader('x-content-sha256', sha);
          await new Promise<void>((ok, fail) => {
            const rs = fh.createReadStream({ start: 0, autoClose: false });
            rs.on('error', fail);
            res.on('finish', ok);
            rs.pipe(res);
          });
        } finally {
          await fh.close().catch(() => {});
        }
        return;
      }

      if (ep === 'review') {
        const { rel, abs: modelAbs } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        const rpath = reviewFilePath(realRoot, rel);

        if (req.method === 'GET') {
          if (!existsSync(rpath)) { sendJson(200, { doc: null }); return; }
          try {
            const parsed = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
            sendJson(200, { doc: parsed });
          } catch {
            throw new HttpError(409, `corrupt review JSON on disk for ${rel}; inspect ${basename(rpath)}`);
          }
          return;
        }

        if (req.method === 'PUT') {
          if (!existsSync(modelAbs)) {
            throw new HttpError(404, `cannot save review: model does not exist (${rel})`);
          }
          const rawBody = await readBodyLimited(req, MAX_REVIEW_BYTES);
          let payload: unknown;
          try { payload = JSON.parse(rawBody.toString('utf-8')); }
          catch { throw new HttpError(400, 'invalid JSON body'); }
          const incoming: ReviewDoc = upgradeDoc(payload, rel);
          incoming.file = rel;

          const merged = await enqueueWrite(rpath, () =>
            withCrossProcessReviewLock(rpath, async () => {
              // Re-verify symlink containment after mkdir and before writing
              reviewFilePath(realRoot, rel);
              const tandemDir = join(realRoot, '.tandemcad');
              await mkdir(tandemDir, { recursive: true });
              const writeMetaOnce = async (name: string, content: string) => {
                assertNoSymlinkComponents(realRoot, ['.tandemcad', name]);
                try {
                  await writeFile(join(tandemDir, name), content, { encoding: 'utf-8', flag: 'wx' });
                } catch (err: any) {
                  if (err?.code !== 'EEXIST') throw err;
                }
              };
              await writeMetaOnce('.gitignore', '*\n');
              await writeMetaOnce('AGENTS.md', guideText);
              await mkdir(dirname(rpath), { recursive: true });
              const realParent = realpathSync(dirname(rpath));
              const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
              if (!realParent.startsWith(rootPrefix)) {
                throw new HttpError(403, 'review parent directory escapes workspace root');
              }

              let disk: ReviewDoc | null = null;
              if (existsSync(rpath)) {
                try {
                  disk = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
                } catch {
                  throw new HttpError(409, `corrupt review JSON on disk for ${rel}`);
                }
              }
              const nextDoc = disk ? mergeDocs(disk, incoming) : upgradeDoc(incoming, rel);
              nextDoc.file = rel;
              nextDoc.version = (disk?.version ?? 0) + 1;
              const tmp = `${rpath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
              try {
                await writeFile(tmp, JSON.stringify(nextDoc, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx' });
                await rename(tmp, rpath);
              } catch (err) {
                await unlink(tmp).catch(() => {});
                throw err;
              }
              return nextDoc;
            }),
          );
          sendJson(200, { doc: merged });
          return;
        }

        sendJson(405, { error: 'method not allowed' });
        return;
      }

      sendJson(404, { error: `unknown workspace endpoint: ${url.pathname}` });
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(err.status, { error: err.message });
      } else {
        sendJson(500, { error: (err as Error).message });
      }
    }
  };
}

export function workspace(): Plugin {
  const mw = createWorkspaceMiddleware(process.env.TANDEMCAD_WORKSPACE, {
    apiToken: process.env.TANDEMCAD_API_TOKEN,
  });
  return {
    name: 'tandemcad:workspace',
    configureServer(server) { server.middlewares.use(mw); },
    configurePreviewServer(server) { server.middlewares.use(mw); },
  };
}
