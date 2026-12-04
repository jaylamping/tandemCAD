import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspaceMiddleware, resolveSafeModelPath } from '../server/workspace.ts';
import { mergeDocs, upgradeDoc } from '../src/reviewdoc.ts';

function startTestServer(rootDir, opts = {}) {
  const mw = createWorkspaceMiddleware(rootDir, opts);
  const srv = http.createServer((req, res) => {
    mw(req, res, () => {
      res.statusCode = 404;
      res.end('not handled');
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, base: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('resolveSafeModelPath blocks traversal, hidden segments, non-models, and escaping symlinks', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tandemcad-ws-sec-'));
  const ws = join(tmp, 'repo');
  const outside = join(tmp, 'secret.stl');
  mkdirSync(join(ws, 'cad', 'exports'), { recursive: true });
  writeFileSync(outside, 'solid secret\nendsolid secret\n');
  writeFileSync(join(ws, 'cad', 'exports', 'ok.stl'), 'solid ok\nendsolid ok\n');
  symlinkSync(outside, join(ws, 'cad', 'exports', 'escape.stl'));

  try {
    assert.equal(resolveSafeModelPath(ws, 'cad/exports/ok.stl').rel, 'cad/exports/ok.stl');
    assert.throws(() => resolveSafeModelPath(ws, '../secret.stl'), /invalid path segment/);
    assert.throws(() => resolveSafeModelPath(ws, '/etc/passwd.stl'), /invalid model path/);
    assert.throws(() => resolveSafeModelPath(ws, '.git/config.stl'), /invalid path segment/);
    assert.throws(() => resolveSafeModelPath(ws, 'cad/exports/script.py'), /unsupported model file/);
    assert.throws(() => resolveSafeModelPath(ws, 'cad/exports/escape.stl'), /symlink/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('symlinked .tandemcad/reviews is rejected with 403 and never writes outside workspace', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tandemcad-ws-sym-'));
  const ws = join(tmp, 'repo');
  const outside = join(tmp, 'outside');
  mkdirSync(join(ws, '.tandemcad'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(ws, 'part.stl'), 'solid p\nendsolid p\n');
  symlinkSync(outside, join(ws, '.tandemcad', 'reviews'));

  const { server, base } = await startTestServer(ws);
  try {
    const res = await fetch(`${base}/api/workspace/review?path=part.stl`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schema: 2, modelId: 'm1', file: 'part.stl', revisions: [], version: 0, comments: [] }),
    });
    assert.equal(res.status, 403);
    assert.equal(existsSync(join(outside, 'part.stl.json')), false);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('workspace HTTP API supports subpath /review, streaming SHA-256 + nosniff, tombstones, and bearer auth', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tandemcad-ws-api-'));
  mkdirSync(join(tmp, 'cad', 'exports', 'arm'), { recursive: true });
  mkdirSync(join(tmp, 'cad', '_wip'), { recursive: true });
  writeFileSync(join(tmp, 'cad', 'exports', 'arm', 'bracket.stl'), 'solid b\nendsolid b\n');
  writeFileSync(join(tmp, 'cad', 'exports', 'arm', 'pointer.step'), 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n');
  writeFileSync(join(tmp, 'cad', '_wip', 'scratch.stl'), 'solid s\nendsolid s\n');

  const { server, base } = await startTestServer(tmp, { apiToken: 'tok-xyz' });
  try {
    const unauth = await fetch(`${base}/review/api/workspace`);
    assert.equal(unauth.status, 401);

    const headers = { authorization: 'Bearer tok-xyz' };
    const listRes = await fetch(`${base}/review/api/workspace`, { headers });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.enabled, true);
    assert.deepEqual(list.models.map((m) => m.path), [
      'cad/exports/arm/bracket.stl',
      'cad/exports/arm/pointer.step',
    ]);
    assert.equal(list.models[0].isLfsPointer, false);
    assert.equal(list.models[1].isLfsPointer, true);

    // Serve model with streaming X-Content-SHA256 + nosniff
    const fileRes = await fetch(`${base}/review/api/workspace/file?path=cad/exports/arm/bracket.stl`, { headers });
    assert.equal(fileRes.status, 200);
    const sha = fileRes.headers.get('x-content-sha256');
    assert.equal(sha?.length, 64);
    assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff');

    // PUT for nonexistent model returns 404
    const missingPut = await fetch(`${base}/review/api/workspace/review?path=cad/exports/arm/nope.stl`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ schema: 2, modelId: 'm0', file: 'cad/exports/arm/nope.stl', revisions: [], version: 0, comments: [] }),
    });
    assert.equal(missingPut.status, 404);

    // First PUT applies deleted[] tombstones and writes .gitignore + AGENTS.md
    const phoneDoc = {
      schema: 2,
      modelId: 'm_test',
      file: 'cad/exports/arm/bracket.stl',
      revisions: [{ sha, seen: '2026-12-04T00:00:00Z' }],
      version: 0,
      deleted: ['c_dead'],
      comments: [
        {
          id: 'c1', part: 'bracket', anchor: { p: [10, 20, 30], n: [0, 0, 1] },
          severity: 'major', text: 'Wall too thin near bore', fix: 'Thicken boss by 1.5 mm',
          status: 'open', author: 'Joey', created: '2026-12-04T00:00:00Z', updated: '2026-12-04T00:00:00Z', rev: sha,
        },
        {
          id: 'c_dead', part: 'bracket', anchor: { p: [0, 0, 0], n: [0, 0, 1] },
          severity: 'note', text: 'Deleted pin', status: 'open', author: 'Joey',
          created: '2026-12-04T00:00:00Z', updated: '2026-12-04T00:00:00Z', rev: sha,
        },
      ],
    };
    const put1 = await fetch(`${base}/review/api/workspace/review?path=cad/exports/arm/bracket.stl`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(phoneDoc),
    });
    assert.equal(put1.status, 200);
    const saved1 = (await put1.json()).doc;
    assert.equal(saved1.version, 1);
    assert.deepEqual(saved1.comments.map((c) => c.id), ['c1']);
    assert.equal(readFileSync(join(tmp, '.tandemcad', '.gitignore'), 'utf-8'), '*\n');
    assert.ok(readFileSync(join(tmp, '.tandemcad', 'AGENTS.md'), 'utf-8').includes('TandemCAD'));
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('mergeDocs preserves concurrent agent replies and human close decisions over clock skew', () => {
  const base = {
    id: 'c1', part: 'arm', anchor: { p: [1, 2, 3], n: [0, 0, 1] },
    severity: 'major', text: 'Thin wall', author: 'Joey', created: '2026-12-04T00:00:00Z', rev: 'aaa',
  };
  const disk = upgradeDoc({
    schema: 2, modelId: 'm1', file: 'arm.stl', revisions: [], version: 2,
    comments: [{
      ...base, status: 'claimed', updated: '2026-12-04T00:05:00Z',
      claim: { by: 'agent-1', at: '2026-12-04T00:05:00Z' },
      thread: [{ by: 'agent-1', at: '2026-12-04T00:05:00Z', text: 'Checking wall thickness' }],
    }],
  }, 'arm.stl');
  const phone = upgradeDoc({
    schema: 2, modelId: 'm1', file: 'arm.stl', revisions: [], version: 1,
    comments: [{
      ...base, status: 'fixed', updated: '2026-12-04T00:04:00Z', // phone clock 1 min behind agent
      resolved: { by: 'Joey', at: '2026-12-04T00:04:00Z', rev: 'bbb', note: 'Verified print' },
    }],
  }, 'arm.stl');
  const merged = mergeDocs(disk, phone);
  assert.equal(merged.comments[0].status, 'fixed');
  assert.equal(merged.comments[0].thread?.length, 1);
  assert.equal(merged.comments[0].thread?.[0].text, 'Checking wall thickness');

  // Even when an agent leaves status `open` and only appends a newer reply, human `fixed` still wins.
  const openWithNewerReply = upgradeDoc({
    schema: 2, modelId: 'm1', file: 'arm.stl', revisions: [], version: 2,
    comments: [{
      ...base, status: 'open', updated: '2026-12-04T00:06:00Z',
      thread: [{ by: 'agent-2', at: '2026-12-04T00:06:00Z', text: 'Re-measured bore' }],
    }],
  }, 'arm.stl');
  const merged2 = mergeDocs(openWithNewerReply, phone);
  assert.equal(merged2.comments[0].status, 'fixed');
  assert.equal(merged2.comments[0].thread?.[0].text, 'Re-measured bore');
});
