// Vite plugin: POST /api/step2glb?name=<file.step> with the STEP bytes, get a GLB back.
//
// Runs tools/step2glb/step2glb.py (OpenCascade via cadquery-ocp) on the machine
// that serves the app, so a phone on the same Wi-Fi can open a full SolidWorks
// assembly without doing any CAD work itself. Results are cached atomically by
// the STEP's SHA-256, so re-opening the same revision is instant.
//
// Python resolution: TANDEMCAD_PYTHON if set; otherwise async-probes python3/python
// for OCP+numpy, and falls back to `uv run --python 3.12 --with cadquery-ocp --with numpy python`.
import type { Plugin, Connect } from 'vite';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkBearer } from './workspace.ts';

const execFileAsync = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
const script = resolve(here, '../tools/step2glb/step2glb.py');
const cacheDir = resolve(here, '../node_modules/.cache/step2glb');
const scriptHash = createHash('sha256').update(readFileSync(script)).digest('hex').slice(0, 12);
const MAX_BYTES = 256 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 90_000;
const MAX_CONCURRENT = 2;

const inflight = new Map<string, Promise<string>>();
let activeJobs = 0;
const waitQueue: Array<() => void> = [];

async function withConcurrency<T>(fn: () => Promise<T>): Promise<T> {
  if (activeJobs >= MAX_CONCURRENT) {
    await new Promise<void>((ok) => waitQueue.push(ok));
  }
  activeJobs++;
  try {
    return await fn();
  } finally {
    activeJobs--;
    const next = waitQueue.shift();
    if (next) next();
  }
}

type Runner = { cmd: string; prefix: string[] };
let resolvedRunnerPromise: Promise<Runner> | null = null;

async function resolveRunner(): Promise<Runner> {
  if (resolvedRunnerPromise) return resolvedRunnerPromise;
  resolvedRunnerPromise = (async (): Promise<Runner> => {
    if (process.env.TANDEMCAD_PYTHON) {
      return { cmd: process.env.TANDEMCAD_PYTHON, prefix: [] };
    }
    const py = process.platform === 'win32' ? 'python' : 'python3';
    try {
      await execFileAsync(py, ['-c', 'import OCP, numpy'], { timeout: 5000 });
      return { cmd: py, prefix: [] };
    } catch { /* fall through */ }

    const uvCmd = process.platform === 'win32' ? 'uv.exe' : 'uv';
    try {
      await execFileAsync(uvCmd, ['--version'], { timeout: 3000 });
      return {
        cmd: uvCmd,
        prefix: ['run', '--python', '3.12', '--with', 'cadquery-ocp', '--with', 'numpy', 'python'],
      };
    } catch { /* fall through */ }

    return { cmd: py, prefix: [] };
  })();
  return resolvedRunnerPromise;
}

function readBody(req: Connect.IncomingMessage): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > MAX_BYTES) { fail(new Error('file too large (max 256 MB)')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', fail);
  });
}

async function run(args: string[]): Promise<void> {
  const { cmd, prefix } = await resolveRunner();
  return new Promise((ok, fail) => {
    const p = spawn(cmd, [...prefix, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { p.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => { try { if (p.exitCode === null) p.kill('SIGKILL'); } catch { /* ignore */ } }, 2000).unref?.();
    }, CONVERT_TIMEOUT_MS);
    timer.unref?.();

    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', (e) => {
      clearTimeout(timer);
      fail(new Error(`could not start ${cmd}: ${e.message}. Install Python 3 and "pip install -r tools/step2glb/requirements.txt", or set TANDEMCAD_PYTHON.`));
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) fail(new Error(`STEP conversion timed out after ${CONVERT_TIMEOUT_MS / 1000}s`));
      else if (code === 0) ok();
      else fail(new Error(err.trim().split('\n').slice(-6).join('\n') || `exit ${code}`));
    });
  });
}

async function convert(step: Buffer, name: string): Promise<string> {
  const sha = createHash('sha256').update(step).digest('hex');
  const safe = name.replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '') || 'model.step';
  const dir = join(cacheDir, `${sha}-${scriptHash}`);
  const out = join(dir, safe.replace(/\.(step|stp)$/i, '') + '.glb');
  if (existsSync(out)) return out;
  if (!inflight.has(out)) {
    inflight.set(
      out,
      withConcurrency(async () => {
        await mkdir(dir, { recursive: true });
        const src = join(dir, safe);
        const tmpOut = `${out}.${process.pid}.${randomBytes(4).toString('hex')}.tmp.glb`;
        await writeFile(src, step);
        try {
          await run([script, src, '-o', tmpOut, '--tree', '--quiet']);
          await rename(tmpOut, out);
          return out;
        } catch (err) {
          await unlink(tmpOut).catch(() => {});
          throw err;
        }
      }).finally(() => inflight.delete(out)),
    );
  }
  return inflight.get(out)!;
}

const middleware: Connect.NextHandleFunction = async (req, res, next) => {
  const url = new URL(req.url || '', 'http://local');
  if (!/(?:^|\/)api\/step2glb$/.test(url.pathname)) return next();
  if (req.method !== 'POST') { res.statusCode = 405; res.end('POST a STEP file'); return; }
  const apiToken = (process.env.TANDEMCAD_API_TOKEN || '').trim();
  if (apiToken && !checkBearer(req, apiToken)) {
    res.statusCode = 401;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end('unauthorized');
    return;
  }
  const t0 = Date.now();
  try {
    const name = url.searchParams.get('name') || 'model.step';
    const glb = await readFile(await convert(await readBody(req), name));
    res.setHeader('content-type', 'model/gltf-binary');
    res.setHeader('x-convert-ms', String(Date.now() - t0));
    res.end(glb);
  } catch (e) {
    res.statusCode = 500;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end((e as Error).message);
  }
};

export function step2glb(): Plugin {
  return {
    name: 'tandemcad:step2glb',
    configureServer(server) { server.middlewares.use(middleware); },
    configurePreviewServer(server) { server.middlewares.use(middleware); },
  };
}
