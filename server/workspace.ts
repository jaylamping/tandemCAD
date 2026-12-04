// Vite plugin + reusable HTTP handler for reviewing a local CAD workspace from any browser or phone.
//
// Activated when TANDEMCAD_WORKSPACE=<path> is set (works with both `npm run dev` and `npm run preview`).
// Exposes:
//   GET  /api/workspace                  -> { enabled, rootName, models: [...] }
//   GET  /api/workspace/file?path=<rel>  -> model bytes + X-Content-SHA256 header
//   GET  /api/workspace/review?path=<rel> -> Schema 2 ReviewDoc JSON (or null)
//   PUT  /api/workspace/review?path=<rel> -> CRDT-merges via mergeDocs(), writes atomically to .tandemcad/reviews/<rel>.json
//
// Optional bearer auth: set TANDEMCAD_API_TOKEN=<secret> to require `Authorization: Bearer <secret>`.
import type { Plugin, Connect } from 'vite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isClosed, mergeDocs, upgradeDoc, type ReviewDoc } from '../src/reviewdoc.ts';

const here = dirname(fileURLToPath(import.meta.url));
const AGENT_GUIDE_PATH = resolve(here, '../src-tauri/src/agent_guide.md');

const MODEL_EXTS = new Set(['.stl', '.step', '.stp', '.glb', '.gltf', '.3mf']);
const SKIP_DIRS = new Set(['.git', '.tandemcad', 'node_modules', 'target', 'dist', '_wip', '_sim', '_archive', '.checkpoints']);
const MAX_REVIEW_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_FILES = 1000;

export interface WorkspaceModel {
  path: string;
  size: number;
  sha256: string;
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

/** Validate a relative workspace model path and return { rel, abs } strictly contained in root. */
export function resolveSafeModelPath(root: string, rawRel: string): { rel: string; abs: string } {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const cleaned = (rawRel || '').trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new HttpError(400, 'invalid model path');
  }
  const segs = cleaned.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new HttpError(400, 'invalid path segment');
  }
  const rel = segs.join('/');
  if (!MODEL_EXTS.has(extname(rel).toLowerCase())) {
    throw new HttpError(400, 'unsupported model file extension');
  }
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

export function reviewFilePath(realRoot: string, safeRel: string): string {
  const abs = resolve(realRoot, '.tandemcad', 'reviews', `${safeRel}.json`);
  const reviewRoot = resolve(realRoot, '.tandemcad', 'reviews') + sep;
  if (!abs.startsWith(reviewRoot)) throw new HttpError(403, 'review path escapes .tandemcad/reviews');
  return abs;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isLfsPointerBuf(buf: Buffer): boolean {
  return buf.length < 512 && buf.subarray(0, 40).toString('utf-8').startsWith('version https://git-lfs');
}

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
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

function checkBearer(req: Connect.IncomingMessage, expectedToken: string): boolean {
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
      if (entry.isSymbolicLink()) continue; // never follow symlinks during directory scan
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (!entry.isFile()) continue;
      if (!MODEL_EXTS.has(extname(entry.name).toLowerCase())) continue;
      if (!full.startsWith(rootPrefix)) continue;
      try {
        const st = await stat(full);
        const rel = relative(realRoot, full).split(sep).join('/');
        const buf = await readFile(full);
        const lfs = isLfsPointerBuf(buf);
        let openComments = 0;
        const rpath = reviewFilePath(realRoot, rel);
        if (existsSync(rpath)) {
          try {
            const doc = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
            openComments = doc.comments.filter((c) => !isClosed(c)).length;
          } catch { /* ignore unreadable review during listing */ }
        }
        models.push({
          path: rel,
          size: st.size,
          sha256: lfs ? '' : sha256Buf(buf),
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

export function createWorkspaceMiddleware(workspaceRoot: string | undefined, opts: WorkspaceOptions = {}): Connect.NextHandleFunction {
  const configured = (workspaceRoot || '').trim();
  const realRoot = configured && existsSync(configured) ? realpathSync(configured) : '';
  const apiToken = (opts.apiToken || '').trim();
  const writeQueues = new Map<string, Promise<unknown>>();
  const guideText = loadAgentGuide();

  function enqueueWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = writeQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    writeQueues.set(key, next);
    next.finally(() => { if (writeQueues.get(key) === next) writeQueues.delete(key); });
    return next;
  }

  return async (req, res, next) => {
    const url = new URL(req.url || '', 'http://local');
    const p = url.pathname;
    if (!p.startsWith('/api/workspace')) return next();

    const sendJson = (code: number, obj: unknown) => {
      const body = JSON.stringify(obj) + '\n';
      res.statusCode = code;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(body);
    };

    if (!realRoot) {
      if (p === '/api/workspace' && req.method === 'GET') {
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
      if (p === '/api/workspace' && req.method === 'GET') {
        const models = await scanWorkspaceModels(realRoot);
        sendJson(200, { enabled: true, rootName: basename(realRoot), models });
        return;
      }

      if (p === '/api/workspace/file' && req.method === 'GET') {
        const { rel, abs } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        if (!existsSync(abs)) throw new HttpError(404, `model not found: ${rel}`);
        const buf = await readFile(abs);
        res.statusCode = 200;
        res.setHeader('content-type', contentTypeFor(rel));
        res.setHeader('cache-control', 'no-store');
        if (!isLfsPointerBuf(buf)) res.setHeader('x-content-sha256', sha256Buf(buf));
        res.end(buf);
        return;
      }

      if (p === '/api/workspace/review') {
        const { rel } = resolveSafeModelPath(realRoot, url.searchParams.get('path') || '');
        const rpath = reviewFilePath(realRoot, rel);

        if (req.method === 'GET') {
          if (!existsSync(rpath)) { sendJson(200, { doc: null }); return; }
          const parsed = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
          sendJson(200, { doc: parsed });
          return;
        }

        if (req.method === 'PUT') {
          const rawBody = await readBodyLimited(req, MAX_REVIEW_BYTES);
          let payload: unknown;
          try { payload = JSON.parse(rawBody.toString('utf-8')); }
          catch { throw new HttpError(400, 'invalid JSON body'); }
          const incoming: ReviewDoc = upgradeDoc(payload, rel);
          incoming.file = rel;

          const merged = await enqueueWrite(rpath, async () => {
            const tandemDir = join(realRoot, '.tandemcad');
            if (!existsSync(tandemDir)) {
              await mkdir(tandemDir, { recursive: true });
              await writeFile(join(tandemDir, '.gitignore'), '*\n', 'utf-8');
              await writeFile(join(tandemDir, 'AGENTS.md'), guideText, 'utf-8');
            }
            let disk: ReviewDoc | null = null;
            if (existsSync(rpath)) {
              disk = upgradeDoc(JSON.parse(await readFile(rpath, 'utf-8')), rel);
            }
            const nextDoc = disk ? mergeDocs(disk, incoming) : incoming;
            nextDoc.file = rel;
            nextDoc.version = Math.max(disk?.version ?? 0, incoming.version) + 1;
            await mkdir(dirname(rpath), { recursive: true });
            const tmp = `${rpath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.tmp`;
            try {
              await writeFile(tmp, JSON.stringify(nextDoc, null, 2) + '\n', 'utf-8');
              await rename(tmp, rpath);
            } catch (err) {
              await unlink(tmp).catch(() => {});
              throw err;
            }
            return nextDoc;
          });
          sendJson(200, { doc: merged });
          return;
        }

        sendJson(405, { error: 'method not allowed' });
        return;
      }

      sendJson(404, { error: `unknown workspace endpoint: ${p}` });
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
