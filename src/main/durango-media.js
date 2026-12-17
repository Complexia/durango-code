// Local file handling belongs to the built-in model bridge. Never install it
// on a saved connector or expose it to an embedded MCP App.
import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { link, lstat, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_PACKAGED_WEB_URL } from './web-origin.js';
import { isBuiltinDurango } from './durango-mcp.js';

const videoTools = new Set(['generate_video', 'edit_video', 'wait_for_job']);
const images = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp']]);
const videos = new Map([['.mp4', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm']]);
const output = { type: 'string', description: 'New .mp4 path inside this project, or an existing directory ending in /. Never overwrites.' };
const download = {
  name: 'download_video',
  description: 'Save a generated or edited video by video id, without starting a new job. Defaults to <video_id>.mp4 in the project.',
  inputSchema: { type: 'object', properties: { video_id: { type: 'string' }, output_path: output }, required: ['video_id'] },
};
const isLocal = (value) => typeof value === 'string' && !/^(https?:|data:)/i.test(value.trim());
const textResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

function modelTools(tools) {
  const list = tools.map((tool) => {
    const properties = { ...tool.inputSchema?.properties };
    const field = ['generate_image', 'generate_video'].includes(tool.name) ? 'source_images'
      : ['upload_image', 'upload_video'].includes(tool.name) ? 'source' : null;
    if (field && properties[field]) {
      properties[field] = { ...properties[field], description: (properties[field].description || '') +
        ' Also accepts local paths inside the active project. File contents will be sent to Durango.' };
    }
    if (videoTools.has(tool.name)) properties.output_path = output;
    if (tool.name === 'studio_frame') {
      properties.output_path = { type: 'string', description: 'Optional new .jpg or .jpeg path in this project. Saves a full-size frame by default. Never overwrites.' };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
  if (list.some((t) => t.name === 'generate_video') && !list.some((t) => t.name === download.name)) list.push(download);
  return list;
}

async function projectPath(root, value) {
  const resolved = await realpath(path.resolve(root, value));
  const relative = path.relative(await realpath(root), resolved);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Media paths must stay inside the project.');
  }
  return resolved;
}

async function sourceFile(root, value, types, maxMb) {
  const file = await projectPath(root, value);
  const type = types.get(path.extname(file).toLowerCase());
  const info = await stat(file);
  if (!type || !info.isFile() || !info.size || info.size > maxMb * 1024 * 1024) {
    throw new Error(`Expected a nonempty ${[...types.keys()].join('/')} file up to ${maxMb} MB.`);
  }
  return { blob: await openAsBlob(file, { type }), name: path.basename(file) };
}

async function destination(root, target, id, index, jpeg = false) {
  if (typeof target !== 'string' || !target) throw new Error('Missing output_path.');
  if (jpeg && !/\.jpe?g$/i.test(target)) throw new Error('Choose a .jpg or .jpeg path for a Studio frame.');
  const directory = /[\\/]$/.test(target);
  if (directory && id === undefined) {
    const parent = await projectPath(root, target);
    if (!(await stat(parent)).isDirectory()) throw new Error('Output directory must exist.');
    return;
  }
  const file = directory ? path.join(target, id + '.mp4') : target;
  if (!jpeg && !/\.mp4$/i.test(file)) throw new Error('Choose an .mp4 file or a directory ending in /.');
  const parent = await projectPath(root, path.dirname(file));
  if (!(await stat(parent)).isDirectory()) throw new Error('Output directory must exist.');
  const name = index && !directory ? path.basename(file).replace(/\.mp4$/i, `-${index + 1}.mp4`) : path.basename(file);
  const dest = path.join(parent, name);
  const exists = await lstat(dest).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (exists) throw new Error(`Refusing to overwrite ${dest}.`);
  return dest;
}

export function createDurangoMedia(server, root) {
  if (!root || !isBuiltinDurango(server)) return null;
  const controller = new AbortController();
  const pending = new Map();
  async function request(endpoint, body) {
    const response = await fetch(DEFAULT_PACKAGED_WEB_URL + '/api/v1/' + endpoint, {
      headers: { Authorization: server.headers.Authorization },
      ...(body ? { method: 'POST', body } : {}),
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.error?.message || `Media transfer failed (HTTP ${response.status}).`);
    }
    return response;
  }

  async function save(id, target, index = 0) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid video id.');
    const dest = await destination(root, target, id, index);
    const response = await request('videos/' + id);
    if (!response.body || !response.headers.get('content-type')?.startsWith('video/')) {
      await response.body?.cancel();
      throw new Error('Expected a video download.');
    }
    // Publish the complete file atomically, even if another run chose the same path.
    const part = path.join(path.dirname(dest), '.' + randomUUID() + '.part');
    const stream = createWriteStream(part, { flags: 'wx', mode: 0o600 });
    try {
      await pipeline(response.body, stream, { signal: controller.signal });
      if (!stream.bytesWritten) throw new Error('Empty video download.');
      await link(part, dest);
      return { id, path: dest, bytes: stream.bytesWritten };
    } finally {
      await unlink(part).catch(() => {});
    }
  }

  async function call(tool, args, remote) {
    if (tool === 'download_video') return textResult(await save(args.video_id, args.output_path ?? './'));
    if ((tool === 'upload_image' || tool === 'upload_video') && isLocal(args.source)) {
      const video = tool === 'upload_video';
      const file = await sourceFile(root, args.source, video ? videos : images, video ? 2048 : 20);
      const form = new FormData();
      for (const field of ['name', 'folder_id', 'folder_role', 'folder_label']) {
        if (typeof args[field] === 'string') form.set(field, args[field]);
      }
      form.set('file', file.blob, file.name);
      const response = await request(video ? 'videos/uploads' : 'images/uploads', form);
      return textResult(await response.json());
    }
    const input = { ...args };
    if (tool === 'studio_frame' && input.output_path !== undefined) {
      const dest = await destination(root, input.output_path, undefined, 0, true);
      delete input.output_path;
      input.size ??= 'full';
      const result = await remote(input);
      if (result.isError) return result;
      const image = result.content?.find((item) => item.type === 'image' && item.mimeType === 'image/jpeg');
      if (!image || typeof image.data !== 'string' || image.data.length > 16 * 1024 * 1024) throw new Error('Expected a Studio JPEG.');
      const bytes = Buffer.from(image.data, 'base64');
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Error('Invalid Studio JPEG.');
      const part = path.join(path.dirname(dest), '.' + randomUUID() + '.part');
      try {
        await writeFile(part, bytes, { flag: 'wx', mode: 0o600, signal: controller.signal });
        await link(part, dest);
      } finally {
        await unlink(part).catch(() => {});
      }
      const content = result.content.map((item) => {
        if (item.type !== 'text') return item;
        const details = JSON.parse(item.text);
        return { ...item, text: JSON.stringify({ ...details, file: dest }) };
      });
      return { ...result, content };
    }
    if (['generate_image', 'generate_video'].includes(tool) && Array.isArray(input.source_images)) {
      if (input.source_images.length > (tool === 'generate_video' ? 2 : 4)) throw new Error('Too many source images.');
      input.source_images = await Promise.all(input.source_images.map(async (value) => {
        if (!isLocal(value)) return value;
        const { blob } = await sourceFile(root, value, images, 10);
        return `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
      }));
    }
    if (!videoTools.has(tool)) return remote(input);

    const kind = tool === 'wait_for_job' ? args.kind : tool === 'edit_video' ? 'video_edit' : 'video_generation';
    const target = input.output_path ?? (tool === 'wait_for_job' ? pending.get(kind + '/' + args.id) : undefined);
    delete input.output_path;
    if (target === undefined) return remote(input);
    // Catch path errors before submitting a paid generation.
    if (tool !== 'wait_for_job') {
      const ids = tool === 'generate_video' && Array.isArray(args.model_ids)
        ? new Set([args.model, ...args.model_ids]).size : 1;
      for (let index = 0; index < Math.min(ids, 3); index++) await destination(root, target, undefined, index);
    }
    const result = await remote(input);
    const block = result.content?.find((item) => item.type === 'text');
    if (result.isError || !block) return result;
    let job;
    try { job = JSON.parse(block.text); } catch { return result; }
    if (!job?.id) return result;
    const key = kind + '/' + job.id;
    if (job.status !== 'completed') {
      pending.set(key, target);
      job.output_path = target;
    } else {
      pending.delete(key);
      job.files = [];
      // Preserve paid results and ids on a transfer failure. Retrying the
      // generation would charge the user twice.
      try {
        if (!Array.isArray(job.data) || !job.data.length) throw new Error('No completed videos returned.');
        for (const [index, video] of job.data.entries()) job.files.push(await save(video.id, target, index));
      } catch (error) {
        job.download_error = error.message;
        job.next_step = 'Retry missing files with download_video and data[].id. Do not regenerate.';
      }
    }
    return { ...result, content: result.content.map((item) => item === block ? { ...item, text: JSON.stringify(job) } : item) };
  }
  return { modelTools, call, close: () => controller.abort() };
}
