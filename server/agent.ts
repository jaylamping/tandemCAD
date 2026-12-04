// Vite plugin: provider-agnostic local coding agent bridge for TandemCAD Studio.
//
// Fail-closed security: only active when TANDEMCAD_WORKSPACE AND TANDEMCAD_API_TOKEN are set
// (or TANDEMCAD_AGENT_ALLOW_NO_AUTH=1 for explicit local opt-in).
// Exposes:
//   GET  */api/agent/providers -> async-detected local agent CLIs (agy, claude, codex)
//   POST */api/agent/run       -> streams normalized SSE events while an agent edits the workspace
//   POST */api/agent/stop      -> terminates the active agent process group
import type { Plugin, Connect } from 'vite';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { ServerResponse } from 'node:http';
import { checkBearer } from './workspace.ts';

const execFileAsync = promisify(execFile);

export type ProviderId = 'agy' | 'claude' | 'codex';

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  binary: string;
  available: boolean;
  version?: string;
}

const MAX_BODY_BYTES = 256 * 1024;
const MAX_STDOUT_BUF_BYTES = 256 * 1024;
const MAX_RUN_MS = 12 * 60 * 1000;
const PROVIDER_CACHE_TTL_MS = 30_000;

const PROVIDER_DEFS: Array<{ id: ProviderId; name: string; binary: string }> = [
  { id: 'agy', name: 'Antigravity', binary: 'agy' },
  { id: 'claude', name: 'Claude Code', binary: 'claude' },
  { id: 'codex', name: 'Codex', binary: 'codex' },
];

let cachedProviders: { ts: number; list: ProviderInfo[] } | null = null;

async function detectProvidersAsync(): Promise<ProviderInfo[]> {
  if (cachedProviders && Date.now() - cachedProviders.ts < PROVIDER_CACHE_TTL_MS) {
    return cachedProviders.list;
  }
  const list = await Promise.all(
    PROVIDER_DEFS.map(async (def): Promise<ProviderInfo> => {
      try {
        const { stdout, stderr } = await execFileAsync(def.binary, ['--version'], {
          encoding: 'utf-8',
          timeout: 3000,
          maxBuffer: 64 * 1024,
        });
        const rawVer = (stdout || stderr || '').trim().split('\n')[0]?.trim();
        return { ...def, available: true, version: rawVer ? rawVer.slice(0, 48) : undefined };
      } catch {
        return { ...def, available: false };
      }
    }),
  );
  cachedProviders = { ts: Date.now(), list };
  return list;
}

class BodyError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

function readJsonBody(req: Connect.IncomingMessage): Promise<any> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        fail(new BodyError(413, 'request body too large'));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => {
      try {
        ok(JSON.parse(Buffer.concat(parts).toString('utf-8') || '{}'));
      } catch {
        fail(new BodyError(400, 'invalid JSON body'));
      }
    });
    req.on('error', (err) => fail(new BodyError(400, err.message)));
  });
}

function matchAgentEndpoint(pathname: string): '' | 'providers' | 'run' | 'stop' {
  const m = pathname.match(/(?:^|\/)api\/agent\/(providers|run|stop)$/);
  return (m?.[1] as 'providers' | 'run' | 'stop' | undefined) ?? '';
}

function summarizeToolInput(name: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  const cand =
    input.command ||
    input.CommandLine ||
    input.file_path ||
    input.Path ||
    input.path ||
    input.pattern ||
    input.query ||
    input.toolSummary ||
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return name;
  return s.length > 96 ? s.slice(0, 93) + '…' : s;
}

export function buildSpawnSpec(
  provider: ProviderId,
  prompt: string,
  mode: 'edit' | 'plan',
  sessionId?: string,
): { cmd: string; args: string[]; stdinText?: string } {
  const cleanSession = sessionId && /^[a-zA-Z0-9._:-]{4,128}$/.test(sessionId) ? sessionId : '';
  // Guard leading-dash prompts from being parsed as CLI flags
  const safePrompt = prompt.startsWith('-') ? ` ${prompt}` : prompt;

  if (provider === 'agy') {
    const args = [
      '-p',
      safePrompt,
      '--output-format',
      'stream-json',
      '--mode',
      mode === 'plan' ? 'plan' : 'accept-edits',
    ];
    if (cleanSession) args.push('--conversation', cleanSession);
    return { cmd: 'agy', args };
  }
  if (provider === 'claude') {
    const args = [
      '-p',
      safePrompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      mode === 'plan' ? 'plan' : 'acceptEdits',
    ];
    if (cleanSession) args.push('--resume', cleanSession);
    return { cmd: 'claude', args };
  }
  // codex-cli 0.174+: pass prompt via stdin (`-`) to avoid flag injection; use `exec resume` for follow-ups
  if (cleanSession) {
    return {
      cmd: 'codex',
      args: ['exec', 'resume', '--json', cleanSession, '-'],
      stdinText: prompt,
    };
  }
  return {
    cmd: 'codex',
    args: ['exec', '--json', '-s', mode === 'plan' ? 'read-only' : 'workspace-write', '-'],
    stdinText: prompt,
  };
}

function scrubChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };
  delete env.TANDEMCAD_API_TOKEN;
  return env;
}

function killProcessGroup(proc: ChildProcess) {
  const pid = proc.pid;
  const send = (sig: NodeJS.Signals) => {
    try {
      if (pid && process.platform !== 'win32') process.kill(-pid, sig);
      else proc.kill(sig);
    } catch {
      try { proc.kill(sig); } catch { /* already dead */ }
    }
  };
  send('SIGTERM');
  setTimeout(() => {
    if (proc.exitCode === null) send('SIGKILL');
  }, 2000).unref?.();
}

export function createAgentMiddleware(
  workspaceRoot: string | undefined,
  opts: { apiToken?: string; allowNoAuth?: boolean } = {},
): Connect.NextHandleFunction {
  const configured = (workspaceRoot || '').trim();
  const realRoot = configured && existsSync(configured) ? realpathSync(configured) : '';
  const apiToken = (opts.apiToken || '').trim();
  const allowNoAuth = !!opts.allowNoAuth || process.env.TANDEMCAD_AGENT_ALLOW_NO_AUTH === '1';
  const agentEnabled = Boolean(realRoot && (apiToken || allowNoAuth));

  let activeRun: { id: string; proc: ChildProcess | null; provider: ProviderId | null } | null = null;

  function killActiveById(runId?: string): boolean {
    if (!activeRun) return false;
    if (runId && activeRun.id !== runId) return false;
    const target = activeRun;
    activeRun = null;
    if (target.proc) killProcessGroup(target.proc);
    return true;
  }

  return async (req, res, next) => {
    const url = new URL(req.url || '', 'http://local');
    const ep = matchAgentEndpoint(url.pathname);
    if (!ep) return next();

    const sendJson = (code: number, obj: unknown) => {
      res.statusCode = code;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(obj) + '\n');
    };

    if (!agentEnabled) {
      if (ep === 'providers' && req.method === 'GET') {
        sendJson(200, {
          enabled: false,
          reason: !realRoot ? 'workspace_disabled' : 'token_required',
          providers: [],
          running: false,
        });
        return;
      }
      sendJson(realRoot ? 401 : 404, {
        error: !realRoot
          ? 'workspace mode is not enabled (set TANDEMCAD_WORKSPACE)'
          : 'agent bridge requires TANDEMCAD_API_TOKEN (fail-closed)',
      });
      return;
    }

    if (apiToken && !checkBearer(req, apiToken)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }

    if (ep === 'providers' && req.method === 'GET') {
      const providers = await detectProvidersAsync();
      sendJson(200, {
        enabled: true,
        workspace: basename(realRoot),
        running: !!activeRun,
        activeRunId: activeRun?.id ?? null,
        activeProvider: activeRun?.provider ?? null,
        providers,
      });
      return;
    }

    if (ep === 'stop' && req.method === 'POST') {
      sendJson(200, { stopped: killActiveById() });
      return;
    }

    if (ep === 'run' && req.method === 'POST') {
      if (activeRun) {
        sendJson(409, { error: `An agent run (${activeRun.provider || 'pending'}) is already in progress. Stop it first.` });
        return;
      }
      // Reserve the execution slot synchronously BEFORE any await to prevent check-then-spawn races
      const runId = randomBytes(6).toString('hex');
      activeRun = { id: runId, proc: null, provider: null };
      const releaseSlot = () => {
        if (activeRun?.id === runId) activeRun = null;
      };

      let body: any;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        releaseSlot();
        sendJson(e instanceof BodyError ? e.status : 400, { error: (e as Error).message });
        return;
      }

      const provider = body.provider as ProviderId;
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const mode: 'edit' | 'plan' = body.mode === 'plan' ? 'plan' : 'edit';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined;

      if (!['agy', 'claude', 'codex'].includes(provider)) {
        releaseSlot();
        sendJson(400, { error: 'unsupported provider' });
        return;
      }
      if (!prompt) {
        releaseSlot();
        sendJson(400, { error: 'prompt is required' });
        return;
      }
      const providers = await detectProvidersAsync();
      const info = providers.find((p) => p.id === provider);
      if (!info?.available) {
        releaseSlot();
        sendJson(400, { error: `${provider} CLI is not installed on this host` });
        return;
      }

      // Guard if /stop canceled us during async body/provider check
      if (activeRun?.id !== runId) {
        sendJson(409, { error: 'run was stopped before starting' });
        return;
      }

      const spec = buildSpawnSpec(provider, prompt, mode, sessionId);
      const t0 = Date.now();

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.setHeader('cache-control', 'no-cache, no-transform');
      res.setHeader('connection', 'keep-alive');
      res.setHeader('x-accel-buffering', 'no');

      const writeSse = (sr: ServerResponse, event: string, data: Record<string, unknown>) => {
        if (sr.writableEnded || sr.destroyed) return;
        try { sr.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* ignore */ }
      };

      const proc = spawn(spec.cmd, spec.args, {
        cwd: realRoot,
        detached: process.platform !== 'win32',
        stdio: [spec.stdinText != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: scrubChildEnv(),
      });
      if (spec.stdinText != null && proc.stdin) {
        proc.stdin.end(spec.stdinText, 'utf-8');
      }

      activeRun = { id: runId, proc, provider };
      writeSse(res, 'started', { runId, provider, mode });

      let discoveredSession = sessionId || '';
      let emittedDelta = false;
      let stdoutBuf = '';
      let stderrTail = '';
      let lastLogTs = 0;
      let finished = false;
      const seenToolIds = new Set<string>();

      const handleJsonLine = (obj: any) => {
        if (!obj || typeof obj !== 'object') return;

        const sid = obj.session_id || obj.conversation_id || obj.thread_id || obj.sessionId || obj.conversationId;
        if (typeof sid === 'string' && sid && sid !== discoveredSession) {
          discoveredSession = sid;
          writeSse(res, 'session', { sessionId: sid });
        }

        if (obj.type === 'stream_event' && obj.event) {
          const ev = obj.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            emittedDelta = true;
            writeSse(res, 'text', { delta: ev.delta.text });
            return;
          }
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
            const tb = ev.content_block;
            if (tb.id) seenToolIds.add(tb.id);
            writeSse(res, 'tool', { name: tb.name || 'tool', detail: '', status: 'running' });
            return;
          }
        }

        if (typeof obj.delta === 'string' && obj.delta) {
          emittedDelta = true;
          writeSse(res, 'text', { delta: obj.delta });
          return;
        }
        if (obj.type === 'text' && typeof obj.text === 'string') {
          emittedDelta = true;
          writeSse(res, 'text', { delta: obj.text });
          return;
        }

        if (obj.type === 'assistant' && obj.message && Array.isArray(obj.message.content)) {
          for (const blk of obj.message.content) {
            if (blk?.type === 'tool_use') {
              const key = blk.id || `${blk.name}:${JSON.stringify(blk.input || {}).slice(0, 60)}`;
              const detail = summarizeToolInput(blk.name || 'tool', blk.input);
              if (!seenToolIds.has(key) || detail) {
                seenToolIds.add(key);
                writeSse(res, 'tool', { name: blk.name || 'tool', detail, status: 'running' });
              }
            } else if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text && !emittedDelta) {
              writeSse(res, 'text', { text: blk.text });
            }
          }
          return;
        }

        if (obj.type === 'tool_use' || obj.type === 'tool_call') {
          const name = obj.name || obj.tool || 'tool';
          const detail = summarizeToolInput(name, obj.input || obj.arguments || obj.params);
          writeSse(res, 'tool', { name, detail, status: 'running' });
          return;
        }

        if (obj.type === 'item.completed' && obj.item) {
          const it = obj.item;
          if (it.type === 'agent_message' && typeof it.text === 'string') {
            writeSse(res, 'text', { text: it.text });
          } else if (it.type === 'command_execution') {
            writeSse(res, 'tool', { name: 'Shell', detail: String(it.command || '').slice(0, 96), status: 'done' });
          } else if (it.type === 'file_change') {
            const p = Array.isArray(it.changes) ? it.changes.map((c: any) => c.path).join(', ') : '';
            writeSse(res, 'tool', { name: 'Edit', detail: p.slice(0, 96), status: 'done' });
          }
          return;
        }

        if (obj.type === 'result' && typeof obj.result === 'string' && obj.result && !emittedDelta) {
          writeSse(res, 'text', { text: obj.result });
        }
      };

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            handleJsonLine(JSON.parse(trimmed));
            return;
          } catch {
            /* fall through as plain text */
          }
        }
        emittedDelta = true;
        writeSse(res, 'text', { delta: line + '\n' });
      };

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf-8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          processLine(line);
        }
        if (stdoutBuf.length > MAX_STDOUT_BUF_BYTES) {
          emittedDelta = true;
          writeSse(res, 'text', { delta: stdoutBuf });
          stdoutBuf = '';
        }
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        const s = chunk.toString('utf-8');
        stderrTail = (stderrTail + s).slice(-2000);
        const now = Date.now();
        if (now - lastLogTs >= 250) {
          lastLogTs = now;
          const first = s.split('\n').map((l) => l.trim()).find(Boolean);
          if (first) writeSse(res, 'log', { line: first.slice(0, 220) });
        }
      });

      const keepalive = setInterval(() => {
        if (!res.writableEnded) {
          try { res.write(': ping\n\n'); } catch { /* ignore */ }
        }
      }, 15_000);
      keepalive.unref?.();

      const runTimer = setTimeout(() => {
        killActiveById(runId);
        finish(false, 124, `Agent run timed out after ${Math.round(MAX_RUN_MS / 60000)} minutes.`);
      }, MAX_RUN_MS);
      runTimer.unref?.();

      const finish = (ok: boolean, code: number | null, errMsg?: string) => {
        if (finished) return;
        finished = true;
        clearInterval(keepalive);
        clearTimeout(runTimer);
        releaseSlot();
        if (stdoutBuf.trim()) processLine(stdoutBuf);
        stdoutBuf = '';
        if (errMsg) writeSse(res, 'error', { message: errMsg });
        writeSse(res, 'done', {
          ok,
          code: code ?? (ok ? 0 : 1),
          ms: Date.now() - t0,
          sessionId: discoveredSession || undefined,
        });
        if (!res.writableEnded) res.end();
      };

      proc.on('error', (err) => finish(false, 1, `Could not launch ${spec.cmd}: ${err.message}`));
      proc.on('close', (code) => {
        const ok = code === 0;
        const msg = !ok && stderrTail.trim() ? stderrTail.trim().split('\n').slice(-4).join('\n') : undefined;
        finish(ok, code, msg);
      });

      req.on('close', () => {
        if (!finished && activeRun?.id === runId) {
          killActiveById(runId);
          finish(false, 130);
        }
      });
      return;
    }

    sendJson(405, { error: 'method not allowed' });
  };
}

export function agentBridge(): Plugin {
  const mw = createAgentMiddleware(process.env.TANDEMCAD_WORKSPACE, {
    apiToken: process.env.TANDEMCAD_API_TOKEN,
  });
  return {
    name: 'tandemcad:agent',
    configureServer(server) { server.middlewares.use(mw); },
    configurePreviewServer(server) { server.middlewares.use(mw); },
  };
}
