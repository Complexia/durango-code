// Local file handling for Durango's own media tools (src/main/durango-media.js):
// references upload directly, and finished images, 3D models and audio are saved.
//   node --no-warnings scripts/test-durango-media.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDurangoMedia } from '../src/main/durango-media.js';
import { durangoCallOptions, durangoMcpHint } from '../src/main/durango-mcp.js';

const root = await mkdtemp(path.join(os.tmpdir(), 'durango-media-'));
const server = { name: 'durango', transport: 'http', url: 'https://mcp.durango.sh/mcp', headers: { Authorization: 'Bearer dgo_device' }, builtinDurango: true };
const bytes = { image: Buffer.from('jpeg-bytes'), glb: Buffer.from('glTF-bytes'), audio: Buffer.from('mp3-bytes') };
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://durango.sh');
  assert.equal(init.headers.Authorization, 'Bearer dgo_device');
  const body = init.body instanceof FormData ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : undefined;
  calls.push({ path: url.pathname + url.search, body });
  if (url.pathname === '/api/v1/images/uploads') {
    const name = body.file?.name ?? body.url ?? 'inline';
    return Response.json({ id: 'up_' + path.basename(name).replace(/\W/g, '_') });
  }
  if (url.pathname === '/api/v1/images/img1') return new Response(bytes.image, { headers: { 'content-type': 'image/jpeg' } });
  if (/^\/api\/v1\/3d\/generations\/mesh1\/content$/.test(url.pathname)) return new Response(bytes.glb, { headers: { 'content-type': 'model/gltf-binary' } });
  return Response.json({ error: 'Media not found.', code: 'media_not_found' }, { status: 404 });
};

const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const parsed = (result) => JSON.parse(result.content.find((item) => item.type === 'text').text);
try {
  const media = createDurangoMedia(server, root);
  assert.equal(createDurangoMedia({ ...server, builtinDurango: false }, root), null, 'never on a saved connector');
  await writeFile(path.join(root, 'hero.png'), 'png');
  await mkdir(path.join(root, 'assets'));

  const tools = media.modelTools(['generate_image', 'generate_video', 'generate_3d', 'generate_speech', 'wait_for_job'].map((name) => ({ name, inputSchema: { type: 'object', properties: {} } })));
  for (const name of ['generate_image', 'generate_3d', 'generate_speech', 'wait_for_job', 'download_media']) {
    assert.ok(tools.find((tool) => tool.name === name).inputSchema.properties.output_path, name);
  }

  // Local references upload directly, in order, and never travel through the connector.
  let sent;
  const image = await media.call('generate_image', {
    model: 'm', prompt: 'p', source_image_ids: ['first'], source_images: ['hero.png', 'https://example.com/b.png'], folder_id: 'f1', output_path: 'assets/',
  }, async (input) => { sent = input; return text({ id: 'run1', status: 'completed', data: [{ id: 'img1' }] }); });
  assert.deepEqual(sent, { model: 'm', prompt: 'p', source_image_ids: ['first', 'up_hero_png', 'up_b_png'], folder_id: 'f1' });
  assert.equal(calls[0].body.folder_role, 'reference');
  assert.equal(parsed(image).files[0].path.endsWith('assets/img1.jpg'), true, 'named after its real type');
  assert.deepEqual(await readFile(path.join(root, 'assets/img1.jpg')), bytes.image);

  // A refused run says which uploads to reuse.
  const refused = await media.call('generate_image', { source_images: ['hero.png'] }, async () => ({ isError: true, ...text({ error: {} }) }));
  assert.match(refused.content.at(-1).text, /up_hero_png/);
  // Mistakes are caught before anything is uploaded or paid for.
  const before = calls.length;
  const never = async () => assert.fail('must not start');
  await assert.rejects(media.call('generate_image', { source_images: ['../secret.png'] }, never));
  await assert.rejects(media.call('generate_image', { source_images: Array(5).fill('hero.png') }, never), /at most 4/);
  await assert.rejects(media.call('generate_3d', { output_path: 'hero.png' }, never), /\.glb/);
  await assert.rejects(media.call('generate_image', { output_path: 'hero.png' }, never), /overwrite/);
  assert.equal(calls.length, before);

  // A 3D job keeps its destination while it runs.
  const started = await media.call('generate_3d', { output_path: 'assets/hero.glb' }, async () => text({ id: 'mesh1', status: 'running' }));
  assert.equal(parsed(started).output_path, 'assets/hero.glb');
  const done = await media.call('wait_for_job', { kind: '3d_generation', id: 'mesh1' }, async () => text({ id: 'mesh1', status: 'completed' }));
  assert.equal(parsed(done).files.length, 1);
  assert.deepEqual(await readFile(path.join(root, 'assets/hero.glb')), bytes.glb);
  await media.call('download_media', { type: '3d', id: 'mesh1', output_path: 'again.glb' }, never);
  assert.deepEqual(await readFile(path.join(root, 'again.glb')), bytes.glb);
  await assert.rejects(media.call('download_media', { type: 'image', id: 'gone' }, never), /Media not found/);

  // Speech is written to disk instead of filling the context.
  const speech = await media.call('generate_speech', { input: 'hi', output_path: 'line.mp3' }, async (input) => {
    assert.equal(input.output_path, undefined);
    return { content: [{ type: 'text', text: '{"model":"v"}' }, { type: 'audio', data: bytes.audio.toString('base64'), mimeType: 'audio/mpeg' }] };
  });
  assert.equal(speech.content.length, 1);
  assert.deepEqual(await readFile(parsed(speech).file), bytes.audio);

  assert.equal((await readdir(root)).some((name) => name.endsWith('.part')), false);
  assert.equal(durangoCallOptions(server, 'generate_3d').timeout, 660_000);
  assert.match(durangoMcpHint(server), /already signed in/);
  media.close();
  console.log('durango media ok');
} finally {
  globalThis.fetch = realFetch;
  await rm(root, { recursive: true, force: true });
}
