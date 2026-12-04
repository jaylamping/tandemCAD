// Vite plugin: provider-agnostic local coding agent bridge for TandemCAD Studio.
//
// Exposes (only when TANDEMCAD_WORKSPACE is set, protected by the same Bearer token):
//   GET  */api/agent/providers -> detected local agent CLIs (agy, claude, codex)
//   POST */api/agent/run       -> streams normalized SSE events while an agent edits the workspace
//   POST */api/agent/stop      -> terminates the active agent run
import type { Plugin, Connect } from 'vite';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { ServerResponse } from 'node:http';
import { checkBearer } from './workspace.ts';

export type ProviderId = 'agy' | 'claude' | 'codex';

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  binary: string;
  available: boolean;
  version?: string;
}

const MAX_BODY_BYTES = 256 * 1024;

const PROVIDER_DEFS: Array<{ id: ProviderId; name: string; binary: string }> = [
  { id: 'agy', name: 'Antigravity', binary: 'agy' },
  { id: 'claude', name: 'Claude Code', binary: 'claude' },
  { id: 'codex', name: 'Codex', binary: 'codex' },
];

let cachedProviders: ProviderInfo[] | null = null;

function detectProviders(): ProviderInfo[] {
  if (cachedProviders) return cachedProviders;
  cachedProviders = PROVIDER_DEFS.map((def) => {
    const r = spawnSync(def.binary, ['--version'], {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ok = !r.error && r.status === 0;
    const rawVer = (r.stdout || r.stderr || '').trim().split('\n')[0]?.trim();
    return {
      ...def,
      available: ok,
      version: ok && rawVer ? rawVer.slice(0, 48) : undefined,
    };
  });
  return cachedProviders;
}

function readJsonBody(req: Connect.IncomingMessage): Promise<any> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        fail(new Error('request body too large'));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on('end', () => {
      try {
        ok(JSON.parse(Buffer.concat(parts).toString('utf-8') || '{}'));
      } catch {
        fail(new Error('invalid JSON body'));
      }
    });
    req.on('error', fail);
  });
}

function matchAgentEndpoint(pathname: string): '' | 'providers' | 'run' | 'stop' {
  const idx = pathname.indexOf('/api/agent');
  if (idx === -1) return '';
  const suffix = pathname.slice(idx);
  if (suffix === '/api/agent/providers') return 'providers';
  if (suffix === '/api/agent/run') return 'run';
  if (suffix === '/api/agent/stop') return 'stop';
  return '';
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

function buildSpawnSpec(
  provider: ProviderId,
  prompt: string,
  mode: 'edit' | 'plan',
  sessionId?: string,
): { cmd: string; args: string[] } {
  const cleanSession = sessionId && /^[a-zA-Z0-9._:-]{4,128}$/.test(sessionId) ? sessionId : '';
  if (provider === 'agy') {
    const args = [
      '-p',
      prompt,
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
      prompt,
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
  // codex
  const args = ['exec', '--json'];
  if (mode !== 'plan') args.push('--full-auto');
  args.push(prompt);
  return { cmd: 'codex', args };
}

export function createAgentMiddleware(
  workspaceRoot: string | undefined,
  opts: { apiToken?: string } = {},
): Connect.NextHandleFunction {
  const configured = (workspaceRoot || '').trim();
  const realRoot = configured && existsSync(configured) ? realpathSync(configured) : '';
  const apiToken = (opts.apiToken || '').trim();

  let activeRun: { id: string; proc: ChildProcess; provider: ProviderId } | null = null;

  function killActive() {
    if (!activeRun) return false;
    const p = activeRun.proc;
    activeRun = null;
    try { p.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => {
      try { if (p.exitCode === null) p.kill('SIGKILL'); } catch { /* ignore */ }
    }, 2000).unref?.();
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

    if (!realRoot) {
      if (ep === 'providers' && req.method === 'GET') {
        sendJson(200, { enabled: false, providers: [], running: false });
        return;
      }
      sendJson(404, { error: 'workspace mode is not enabled (set TANDEMCAD_WORKSPACE)' });
      return;
    }

    if (!checkBearer(req, apiToken)) {
      sendJson(401, { error: 'unauthorized' });
      return;
    }

    if (ep === 'providers' && req.method === 'GET') {
      sendJson(200, {
        enabled: true,
        workspace: basename(realRoot),
        running: !!activeRun,
        activeRunId: activeRun?.id ?? null,
        activeProvider: activeRun?.provider ?? null,
        providers: detectProviders(),
      });
      return;
    }

    if (ep === 'stop' && req.method === 'POST') {
      sendJson(200, { stopped: killActive() });
      return;
    }

    if (ep === 'run' && req.method === 'POST') {
      if (activeRun) {
        sendJson(409, { error: `An agent run (${activeRun.provider}) is already in progress. Stop it first.` });
        return;
      }
      let body: any;
      try { body = await readJsonBody(req); }
      catch (e) { sendJson(400, { error: (e as Error).message }); return; }

      const provider = body.provider as ProviderId;
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const mode: 'edit' | 'plan' = body.mode === 'plan' ? 'plan' : 'edit';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : undefined;

      if (!['agy', 'claude', 'codex'].includes(provider)) {
        sendJson(400, { error: 'unsupported provider' });
        return;
      }
      if (!prompt) {
        sendJson(400, { error: 'prompt is required' });
        return;
      }
      const info = detectProviders().find((p) => p.id === provider);
      if (!info?.available) {
        sendJson(400, { error: `${provider} CLI is not installed on this host` });
        return;
      }

      const runId = randomBytes(6).toString('hex');
      const spec = buildSpawnSpec(provider, prompt, mode, sessionId);
      const t0 = Date.now();

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.setHeader('cache-control', 'no-cache, no-transform');
      res.setHeader('connection', 'keep-alive');
      res.setHeader('x-accel-buffering', 'no');

      const writeSse = (sr: ServerResponse, event: string, data: Record<string, unknown>) => {
        if (sr.writableEnded) return;
        try { sr.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* ignore */ }
      };

      const proc = spawn(spec.cmd, spec.args, {
        cwd: resolve(realRoot),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      });
      activeRun = { id: runId, proc, provider };
      writeSse(res, 'started', { runId, provider, mode });

      let discoveredSession = sessionId || '';
      let emittedDelta = false;
      let stdoutBuf = '';
      let stderrTail = '';
      const seenToolIds = new Set<string>();

      const handleJsonLine = (obj: any) => {
        if (!obj || typeof obj !== 'object') return;

        // Capture session / conversation / thread id for multi-turn continuation
        const sid = obj.session_id || obj.conversation_id || obj.thread_id || obj.sessionId || obj.conversationId;
        if (typeof sid === 'string' && sid && sid !== discoveredSession) {
          discoveredSession = sid;
          writeSse(res, 'session', { sessionId: sid });
        }

        // Claude / Antigravity partial stream delta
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

        // Direct delta envelopes (e.g. agy stream-json variants)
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

        // Assistant message blocks (Claude / Antigravity)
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

        // Generic tool_call / tool_use events
        if (obj.type === 'tool_use' || obj.type === 'tool_call') {
          const name = obj.name || obj.tool || 'tool';
          const detail = summarizeToolInput(name, obj.input || obj.arguments || obj.params);
          writeSse(res, 'tool', { name, detail, status: 'running' });
          return;
        }

        // Codex exec --json events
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

        // Final result envelope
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
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        const s = chunk.toString('utf-8');
        stderrTail = (stderrTail + s).slice(-2000);
        for (const l of s.split('\n')) {
          const t = l.trim();
          if (t) writeSse(res, 'log', { line: t.slice(0, 220) });
        }
      });

      const keepalive = setInterval(() => {
        if (!res.writableEnded) {
          try { res.write(': ping\n\n'); } catch { /* ignore */ }
        }
      }, 15_000);
      keepalive.unref?.();

      const finish = (ok: boolean, code: number | null, errMsg?: string) => {
        clearInterval(keepalive);
        if (activeRun?.id === runId) activeRun = null;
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
        if (activeRun?.id === runId && !res.writableEnded) {
          killActive();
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
