import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkspaceMiddleware, resolveSafeModelPath } from '../server/workspace.ts';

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
    assert.throws(() => resolveSafeModelPath(ws, 'cad/exports/escape.stl'), /symlink escapes/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('workspace HTTP API lists models, serves SHA-256, merges reviews atomically, and enforces bearer auth', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tandemcad-ws-api-'));
  mkdirSync(join(tmp, 'cad', 'exports', 'arm'), { recursive: true });
  mkdirSync(join(tmp, 'cad', '_wip'), { recursive: true });
  writeFileSync(join(tmp, 'cad', 'exports', 'arm', 'bracket.stl'), 'solid b\nendsolid b\n');
  writeFileSync(join(tmp, 'cad', 'exports', 'arm', 'pointer.step'), 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n');
  writeFileSync(join(tmp, 'cad', '_wip', 'scratch.stl'), 'solid s\nendsolid s\n');

  const { server, base } = await startTestServer(tmp, { apiToken: 'tok-xyz' });
  try {
    // Missing auth -> 401
    const unauth = await fetch(`${base}/api/workspace`);
    assert.equal(unauth.status, 401);

    const headers = { authorization: 'Bearer tok-xyz' };
    const listRes = await fetch(`${base}/api/workspace`, { headers });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.enabled, true);
    assert.deepEqual(list.models.map((m) => m.path), [
      'cad/exports/arm/bracket.stl',
      'cad/exports/arm/pointer.step',
    ]);
    assert.equal(list.models[0].isLfsPointer, false);
    assert.equal(list.models[0].sha256.length, 64);
    assert.equal(list.models[1].isLfsPointer, true);

    // Serve model with X-Content-SHA256
    const fileRes = await fetch(`${base}/api/workspace/file?path=cad/exports/arm/bracket.stl`, { headers });
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get('x-content-sha256'), list.models[0].sha256);

    // Save phone pin -> creates .tandemcad/.gitignore + AGENTS.md + review JSON
    const phoneDoc = {
      schema: 2,
      modelId: 'm_test',
      file: 'cad/exports/arm/bracket.stl',
      revisions: [{ sha: list.models[0].sha256, seen: '2026-12-04T00:00:00Z' }],
      version: 0,
      comments: [
        {
          id: 'c1',
          part: 'bracket',
          anchor: { p: [10, 20, 30], n: [0, 0, 1] },
          severity: 'major',
          text: 'Wall too thin near bore',
          fix: 'Thicken boss by 1.5 mm',
          status: 'open',
          author: 'Joey',
          created: '2026-12-04T00:00:00Z',
          updated: '2026-12-04T00:00:00Z',
          rev: list.models[0].sha256,
        },
      ],
    };
    const put1 = await fetch(`${base}/api/workspace/review?path=cad/exports/arm/bracket.stl`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(phoneDoc),
    });
    assert.equal(put1.status, 200);
    const saved1 = (await put1.json()).doc;
    assert.equal(saved1.version, 1);
    assert.equal(readFileSync(join(tmp, '.tandemcad', '.gitignore'), 'utf-8'), '*\n');
    assert.ok(readFileSync(join(tmp, '.tandemcad', 'AGENTS.md'), 'utf-8').includes('TandemCAD'));

    // Concurrent agent comment on disk is preserved when phone saves another comment
    const diskPath = join(tmp, '.tandemcad', 'reviews', 'cad', 'exports', 'arm', 'bracket.stl.json');
    const diskDoc = JSON.parse(readFileSync(diskPath, 'utf-8'));
    diskDoc.comments.push({
      id: 'c_agent',
      part: 'bracket',
      anchor: { p: [1, 2, 3], n: [1, 0, 0] },
      severity: 'minor',
      text: 'Agent check note',
      status: 'suggested',
      author: 'cad-agent',
      created: '2026-12-04T00:01:00Z',
      updated: '2026-12-04T00:01:00Z',
      rev: list.models[0].sha256,
    });
    writeFileSync(diskPath, JSON.stringify(diskDoc, null, 2));

    const put2 = await fetch(`${base}/api/workspace/review?path=cad/exports/arm/bracket.stl`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(phoneDoc),
    });
    assert.equal(put2.status, 200);
    const merged = (await put2.json()).doc;
    assert.deepEqual(merged.comments.map((c) => c.id).sort(), ['c1', 'c_agent']);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
