import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClaudeRuntime, readClaudeRuntimeManifest } from '../src/main/claude-runtime.js';

const require = createRequire(import.meta.url);
const { claudeRuntimeManifest } = require('./claude-runtime-manifest.cjs');
const codeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-runtime-'));
const executable = process.platform === 'win32' ? 'claude.exe' : 'claude';

try {
  // Every platform the app ships for has a pinned, checksummed runtime.
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64'], ['win32', 'x64']]) {
    const manifest = claudeRuntimeManifest(codeDir, platform, arch);
    assert.match(manifest.url, new RegExp(`claude-agent-sdk-${platform}-${arch}-${manifest.version}\\.tgz$`));
    await fs.writeFile(path.join(root, 'claude-runtime.json'), JSON.stringify(manifest));
    assert.deepEqual(await readClaudeRuntimeManifest(root), manifest);
  }
  assert.throws(() => claudeRuntimeManifest(codeDir, 'sunos', 'sparc'), /no checksum/);
  await fs.writeFile(path.join(root, 'claude-runtime.json'), JSON.stringify({ version: '../x', url: 'https://x', integrity: 'sha512-AA==', executable }));
  assert.equal(await readClaudeRuntimeManifest(root), null);
  assert.equal(await readClaudeRuntimeManifest(path.join(root, 'missing')), null);

  // A registry-shaped archive: package/<executable>.
  await fs.mkdir(path.join(root, 'package'));
  await fs.writeFile(path.join(root, 'package', executable), 'runtime body');
  const archivePath = path.join(root, 'a.tgz');
  execFileSync('tar', ['-czf', path.basename(archivePath), 'package'], { cwd: root });
  const archive = await fs.readFile(archivePath);
  const integrity = `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}`;
  const manifest = { version: '0.3.400', url: 'https://registry.test/claude.tgz', integrity, executable };
  const usable = async (binary) => (await fs.readFile(binary, 'utf8').catch(() => '')) === 'runtime body';

  const directory = path.join(root, 'runtime');
  let requests = 0;
  const serve = async () => {
    requests += 1;
    return new Response(archive, { headers: { 'content-length': String(archive.length) } });
  };
  const make = (overrides = {}) =>
    createClaudeRuntime({ directory, getManifest: async () => manifest, isUsable: usable, fetchImpl: serve, ...overrides });

  // A damaged download is refused and leaves nothing behind.
  await assert.rejects(make({ getManifest: async () => ({ ...manifest, integrity: 'sha512-AAAA' }) }).ensure(), /checksum/);
  assert.deepEqual(await fs.readdir(directory), []);
  await assert.rejects(make({ fetchImpl: async () => new Response('no', { status: 503 }) }).ensure(), /HTTP 503/);
  // A download that stalls gives up.
  const stalled = async () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(4)) }));
  await assert.rejects(make({ fetchImpl: stalled, stallTimeoutMs: 50 }).ensure(), /stopped responding/);
  assert.deepEqual(await fs.readdir(directory), []);

  // An older copy that no longer qualifies is replaced; callers share one download.
  await fs.mkdir(path.join(directory, '0.3.100'));
  await fs.writeFile(path.join(directory, '0.3.100', executable), 'too old');
  requests = 0;
  const runtime = make();
  const seen = [];
  const [first, second] = await Promise.all([runtime.ensure({ onProgress: (value) => seen.push(value) }), runtime.ensure()]);
  assert.equal(first, path.join(directory, '0.3.400', executable));
  assert.equal(second, first);
  assert.equal(requests, 1);
  assert.deepEqual(seen.at(-1), { received: archive.length, total: archive.length });
  assert.deepEqual(await fs.readdir(directory), ['0.3.400']);
  if (process.platform !== 'win32') assert.ok((await fs.stat(first)).mode & 0o100);

  // Kept across app updates while it still qualifies, without a new download.
  assert.equal(await make({ getManifest: async () => ({ ...manifest, version: '0.3.500' }) }).ensure(), first);
  assert.equal(await make().installed(), first);
  assert.equal(requests, 1);
  // A build without a manifest (development) never downloads.
  assert.equal(await make({ directory: path.join(root, 'none'), getManifest: async () => null }).ensure(), null);
  console.log('Claude runtime download checks passed.');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
