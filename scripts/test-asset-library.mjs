import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAssetLibrary } from '../src/main/asset-library.js';
import { createIO, importAsset } from '../extensions/asset-library/library.mjs';
import { search, materialMaps } from '../extensions/asset-library/providers.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'asset-library-test-'));
const app = { getPath: () => root, getAppPath: () => process.cwd() };
const library = createAssetLibrary(app);
const input = { accessMode: 'workspace-write', projectPath: root };
const turn = (overrides = {}, connectors = []) => library.forTurn({ ...input, ...overrides }, [], connectors);
const client = new Client({ name: 'test', version: '1' });
try {
  assert.equal(turn(), null);
  assert.throws(() => library.setEnabled('true'));
  library.setEnabled(true);
  assert.equal(createAssetLibrary(app).enabled(), true);
  for (const args of [{ aside: true }, { codexReview: true }, { accessMode: 'read-only' }, { projectPath: '' }]) {
    assert.equal(turn(args), null);
  }
  assert.equal(turn({}, [{ name: 'asset_library' }]), null);
  const config = turn();
  assert.equal(config.name, 'asset_library');
  assert.equal(config.env.ELECTRON_RUN_AS_NODE, '1');
  assert.match(config.args[0], /asset-library\.cjs$/);
  config.args[0] = fileURLToPath(new URL('../extensions/asset-library/asset-library.mjs', import.meta.url));
  await client.connect(new StdioClientTransport(config));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['search_assets', 'import_asset']);
  assert.ok((await client.callTool({ name: 'import_asset', arguments: { source: 'polyhaven', id: '../unsafe' } })).isError);

  const hits = await search({ query: 'chair', kind: 'model', limit: 2 }, {
    async json(url) {
      if (url.includes('polyhaven')) throw new Error('provider unavailable');
      return { results: ['CC Attribution', 'CC0 Public Domain'].map(label => ({
        uid: 'id', name: 'chair', license: { label }, user: { displayName: 'author' },
      })) };
    },
  });
  assert.deepEqual(hits.unavailable, ['polyhaven']);
  assert.equal(hits.results.length, 1);
  assert.equal(hits.results[0].importable, false);

  // Two-entry fixture. Only the material map should be written.
  const zip = Buffer.from('UEsDBBQAAAAIAHeoml27qq2TBQAAAAMAAAAOAAAAV29vZF9Db2xvci5qcGfLTSwAAFBLAwQUAAAACAB3qJpdfVV2+AYAAAAEAAAACQAAAGV4dHJhLnR4dCvOziwAAFBLAQIUAxQAAAAIAHeoml27qq2TBQAAAAMAAAAOAAAAAAAAAAAAAACAAQAAAABXb29kX0NvbG9yLmpwZ1BLAQIUAxQAAAAIAHeoml19VXb4BgAAAAQAAAAJAAAAAAAAAAAAAACAATEAAABleHRyYS50eHRQSwUGAAAAAAIAAgBzAAAAXgAAAAAA', 'base64');
  const maps = await materialMaps(zip);
  assert.deepEqual([...maps.keys()], ['Wood_Color.jpg']);
  assert.equal(maps.get('Wood_Color.jpg').toString(), 'map');

  const options = { source: 'polyhaven', id: 'sample', resolution: '1k' };
  const signal = AbortSignal.timeout(10000);
  let uri = 'textures/color.jpg';
  const io = {
    async json(url) {
      if (url.includes('/info/')) return { type: 2, authors: { Ada: 'All' }, name: 'Table' };
      return { gltf: { '1k': { gltf: { url: 'model', include: { [uri]: { url: 'jpeg' } } } } } };
    },
    async download(url) {
      return url === 'model' ? Buffer.from(JSON.stringify({ images: [{ uri }] })) : Buffer.from('sample');
    },
  };
  const result = await importAsset(root, options, io, signal);
  const dir = path.join(root, result.directory);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'credits.json'))).author, 'Ada');
  await assert.rejects(importAsset(root, options, io, signal), /Already exists/);
  uri = '../elsewhere.jpg';
  await assert.rejects(importAsset(root, options, io, signal), /Unsupported glTF/);
  uri = 'textures/color.jpg';
  const other = path.join(root, 'second');
  await fs.mkdir(other);
  await fs.symlink(dir, path.join(other, 'assets'), 'junction');
  await assert.rejects(importAsset(other, options, io, signal), /cannot be a link/);
  const redirects = createIO(signal, async () => Response.redirect('https://example.org/file'));
  await assert.rejects(redirects.download('https://ambientcg.com/get'), /Unsupported asset host/);
  await assert.rejects(redirects.download('https://ambientcg.com/get', 129 * 1024 * 1024), /128 MiB/);

  const disconnected = new Promise(resolve => { client.onclose = resolve; });
  library.setEnabled(false);
  assert.equal(turn(), null);
  assert.equal(createAssetLibrary(app).enabled(), false);
  library.setEnabled(true);
  assert.notEqual(turn().args.at(-1), config.args.at(-1));
  const timeout = AbortSignal.timeout(5000);
  await Promise.race([disconnected, new Promise((_, reject) => {
    timeout.addEventListener('abort', () => reject(new Error('Old server remained active')));
  })]);
  assert.equal(await fs.readFile(path.join(dir, uri), 'utf8'), 'sample');
  console.log('Asset Library opt-in, stdio, import, provider isolation and revocation passed');
} finally {
  await client.close();
  await fs.rm(root, { recursive: true, force: true });
}
