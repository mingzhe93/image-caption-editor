import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { downloadFile } = require('../electron/download.js');
const { RELEASE, assetsFor, cudaMajorFor } = require('../electron/llama-release.js');
const { SidecarManager } = require('../electron/sidecar.js');

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ice-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const serve = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
};

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

test('downloads through a redirect and verifies the checksum', async (t) => {
  const url = await serve(t, (req, res) => {
    if (req.url === '/start') return res.writeHead(302, { Location: '/file' }).end();
    return res.end('payload');
  });
  const dest = path.join(tempDir(t), 'file.bin');
  await downloadFile(`${url}/start`, dest, { sha256: sha256('payload') });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'payload');
});

for (const [name, handler, options] of [
  ['connection drops midway', (_req, res) => {
    res.writeHead(200, { 'Content-Length': 1000 });
    res.write('partial', () => res.destroy());
  }],
  ['checksum is wrong', (_req, res) => res.end('tampered'), { sha256: sha256('payload') }],
  ['server returns 404', (_req, res) => res.writeHead(404).end('nope')],
]) {
  test(`leaves no file behind when the ${name}`, async (t) => {
    const url = await serve(t, handler);
    const dir = tempDir(t);
    await assert.rejects(downloadFile(url, path.join(dir, 'model.gguf'), options));
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('two requests for the same model share one download', async (t) => {
  let hits = 0;
  const url = await serve(t, (_req, res) => {
    hits += 1;
    setTimeout(() => res.end('weights'), 50);
  });
  const dir = tempDir(t);
  const sidecar = new SidecarManager({ getPath: () => dir });
  const [a, b] = await Promise.all([
    sidecar.downloadModel(`${url}/m.gguf?download=true`),
    sidecar.downloadModel(`${url}/m.gguf?download=true`),
  ]);
  assert.equal(hits, 1);
  assert.equal(a.modelPath, b.modelPath);
  assert.equal(fs.readFileSync(a.modelPath, 'utf8'), 'weights');
});

test('falls back to an older cached backend when the update fails', async (t) => {
  const dir = tempDir(t);
  const sidecar = new SidecarManager({ getPath: () => dir });
  const old = path.join(dir, 'llama', 'sidecar', 'b9592', 'cpu');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), '');
  sidecar.installPinned = async () => { throw new Error('offline'); };
  const result = await sidecar.ensureAcceleration('cpu');
  assert.equal(result.ok, true);
  assert.equal(result.tag, 'b9592');
  assert.match(result.message, /offline/);
});

test('picks the CUDA build from driver and GPU generation', () => {
  assert.equal(cudaMajorFor('621.47, 12.0'), 13); // RTX 5090
  assert.equal(cudaMajorFor('581.10, 6.1'), 12); // GTX 1080: new driver, but dropped by CUDA 13
  assert.equal(cudaMajorFor('551.23, 8.9'), 12); // RTX 4090 on an old driver
  assert.equal(cudaMajorFor(null), 12);
});

test('every supported platform resolves to pinned assets', () => {
  for (const [platform, arch, backend, count] of [
    ['win32', 'x64', 'cpu', 1],
    ['win32', 'x64', 'vulkan', 1],
    ['win32', 'x64', 'cuda', 2],
    ['darwin', 'arm64', 'metal', 1],
    ['darwin', 'arm64', 'cpu', 1],
    ['linux', 'x64', 'cpu', 1],
  ]) {
    const assets = assetsFor({ platform, arch, backend });
    assert.equal(assets?.length, count, `${platform} ${arch} ${backend}`);
    for (const { url, sha256: digest } of assets) {
      assert.ok(url.includes(`/${RELEASE.tag}/`));
      assert.match(digest, /^[0-9a-f]{64}$/);
    }
  }
  assert.equal(assetsFor({ platform: 'darwin', arch: 'x64', backend: 'cpu' }), null);
});

test('a server that dies on startup is reported as an error, not as running', async (t) => {
  const dir = tempDir(t);
  const model = path.join(dir, 'model.gguf');
  fs.writeFileSync(model, '');
  const sidecar = new SidecarManager({ getPath: () => dir });
  // node rejects llama-server's arguments and exits, like a server given a broken model.
  const result = await sidecar.launchServer(process.execPath, await sidecar.findFreePort(), model);
  assert.equal(result.ok, false);
  assert.match(result.error, /stopped unexpectedly/);
  assert.equal(sidecar.state.running, false);
});

const installFake = (dir, tag, backend) => {
  const binDir = path.join(dir, 'llama', 'sidecar', tag, backend);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), '');
  return binDir;
};

test('after a restart, serves the installed backend and the selected model', async (t) => {
  const dir = tempDir(t);
  installFake(dir, 'b1', 'cpu');
  const pinned = installFake(dir, RELEASE.tag, 'cpu');
  const models = path.join(dir, 'llama', 'models');
  fs.mkdirSync(models);
  for (const name of ['a.gguf', 'a.mmproj.gguf', 'b.gguf']) fs.writeFileSync(path.join(models, name), '');

  const sidecar = new SidecarManager({ getPath: () => dir });
  sidecar.installPinned = async () => assert.fail('must not download');
  const launched = [];
  sidecar.launchServer = async (server, _port, ...files) => {
    launched.push([path.dirname(server), ...files]);
    return { ok: true };
  };
  assert.equal((await sidecar.getStatus()).binDir, pinned);

  const hf = 'https://example.test/x/resolve/main';
  sidecar.state.downloadedModel = path.join(models, 'a.gguf');
  sidecar.state.downloadedMmproj = path.join(models, 'a.mmproj.gguf');
  await sidecar.start({ useExisting: true, modelPath: `${hf}/b.gguf?download=true`, mmprojPath: '' });
  assert.deepEqual(launched, [[pinned, path.join(models, 'b.gguf'), '']]);

  const missing = await sidecar.start({ useExisting: true, modelPath: `${hf}/c.gguf` });
  assert.match(missing.error, /c\.gguf is not downloaded yet/);
  assert.equal(launched.length, 1);
});

test('without an installed backend, status says so and nothing is started', async (t) => {
  const dir = tempDir(t);
  const model = path.join(dir, 'm.gguf');
  fs.writeFileSync(model, '');
  const sidecar = new SidecarManager({ getPath: () => dir });
  assert.equal((await sidecar.getStatus()).binDir, null);
  const result = await sidecar.start({ useExisting: true, modelPath: model });
  assert.equal(result.status, 'error');
  assert.match(result.error, /not installed yet/);
});
