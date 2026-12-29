// Local file handling belongs to the built-in model bridge. Never install it
// on a saved connector or expose it to an embedded MCP App.
import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { link, lstat, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DEFAULT_PACKAGED_WEB_URL } from './web-origin.js';
import { isBuiltinDurango } from './durango-mcp.js';

const jobKinds = { generate_video: 'video_generation', edit_video: 'video_edit', generate_image: 'image_generation', generate_3d: '3d_generation' };
const jobTools = new Set([...Object.keys(jobKinds), 'wait_for_job']);
const audioTools = new Set(['generate_speech', 'generate_music']);
const referenceLimits = { generate_image: 4, generate_video: 2 };
const images = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp']]);
const videos = new Map([['.mp4', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm']]);
// The first extension names a file saved into a directory, unless its type says otherwise.
const saved = {
  video: { path: (id) => `videos/${id}`, type: 'video/', extensions: ['.mp4'] },
  image: { path: (id) => `images/${id}?download=1`, type: 'image/', extensions: ['.png', '.jpg', '.jpeg', '.webp'] },
  '3d': { path: (id) => `3d/generations/${id}/content`, type: 'model/gltf-binary', extensions: ['.glb'] },
  audio: { type: 'audio/', extensions: ['.mp3', '.wav', '.opus', '.ogg', '.aac', '.flac', '.pcm'] },
};
const typeExtensions = { 'image/jpeg': '.jpg', 'image/webp': '.webp', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
  'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/aac': '.aac', 'audio/flac': '.flac', 'audio/pcm': '.pcm' };
const mediaKind = (job) => job === '3d_generation' ? '3d' : job === 'image_generation' ? 'image' : 'video';
const output = (extensions) => ({ type: 'string', description: `New ${extensions} path inside this project, or an existing directory ending in /. Never overwrites.` });
const toolOutput = {
  generate_video: output('.mp4'), edit_video: output('.mp4'), generate_3d: output('.glb'), generate_image: output('.png, .jpg or .webp'),
  generate_speech: output('audio file'), generate_music: output('.mp3'),
  wait_for_job: output('.mp4, .glb or image'),
};
const downloads = [{
  name: 'download_video',
  description: 'Save a generated or edited video by video id, without starting a new job. Defaults to <video_id>.mp4 in the project.',
  inputSchema: { type: 'object', properties: { video_id: { type: 'string' }, output_path: output('.mp4') }, required: ['video_id'] },
}, {
  name: 'download_media',
  description: 'Save an image, a finished 3D model (GLB, by its generation id) or a video from the account into the project, without starting a new job. Needs no web sign-in.',
  inputSchema: { type: 'object', properties: {
    type: { type: 'string', enum: ['image', '3d', 'video'] }, id: { type: 'string' }, output_path: output('.png, .jpg, .webp, .glb or .mp4'),
  }, required: ['type', 'id'] },
}];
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
    if (toolOutput[tool.name]) properties.output_path = toolOutput[tool.name];
    if (tool.name === 'studio_frame') {
      properties.output_path = { type: 'string', description: 'Optional new .jpg or .jpeg path in this project. Saves a full-size frame by default. Never overwrites.' };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
  if (list.some((t) => t.name === 'generate_video')) list.push(...downloads.filter((d) => !list.some((t) => t.name === d.name)));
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

// Without a file name this only checks the target, before anything is paid for.
async function destination(root, target, fileName, index, extensions) {
  if (typeof target !== 'string' || !target) throw new Error('Missing output_path.');
  const directory = /[\\/]$/.test(target);
  if (directory && fileName === undefined) {
    const parent = await projectPath(root, target);
    if (!(await stat(parent)).isDirectory()) throw new Error('Output directory must exist.');
    return;
  }
  const file = directory ? path.join(target, fileName) : target;
  const extension = path.extname(file);
  if (!extensions.includes(extension.toLowerCase())) throw new Error(`Choose a ${extensions.join(', ')} file or a directory ending in /.`);
  const parent = await projectPath(root, path.dirname(file));
  if (!(await stat(parent)).isDirectory()) throw new Error('Output directory must exist.');
  const name = index && !directory ? `${path.basename(file, extension)}-${index + 1}${extension}` : path.basename(file);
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
    const json = body && !(body instanceof FormData);
    const response = await fetch(DEFAULT_PACKAGED_WEB_URL + '/api/v1/' + endpoint, {
      headers: { Authorization: server.headers.Authorization, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: json ? JSON.stringify(body) : body } : {}),
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600_000)]),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      throw new Error(detail?.error?.message || (typeof detail?.error === 'string' && detail.error) || `Media transfer failed (HTTP ${response.status}).`);
    }
    return response;
  }

  // Publish the complete file atomically, even if another run chose the same path.
  async function publish(dest, write) {
    const part = path.join(path.dirname(dest), '.' + randomUUID() + '.part');
    try {
      await write(part);
      await link(part, dest);
    } finally {
      await unlink(part).catch(() => {});
    }
  }

  async function save(kind, id, target, index = 0) {
    const media = saved[kind];
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`Invalid ${kind} id.`);
    await destination(root, target, undefined, index, media.extensions);
    const response = await request(media.path(id));
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
    if (!response.body || !type.startsWith(media.type)) {
      await response.body?.cancel();
      throw new Error(`Expected ${kind === '3d' ? 'a GLB' : kind === 'image' ? 'an image' : 'a video'} download.`);
    }
    let bytes = 0;
    try {
      const dest = await destination(root, target, id + (typeExtensions[type] ?? media.extensions[0]), index, media.extensions);
      await publish(dest, async (part) => {
        const stream = createWriteStream(part, { flags: 'wx', mode: 0o600 });
        await pipeline(response.body, stream, { signal: controller.signal });
        bytes = stream.bytesWritten;
        if (!bytes) throw new Error('Empty download.');
      });
      return { id, path: dest, bytes, content_type: type };
    } catch (error) {
      if (!response.body.locked) await response.body.cancel().catch(() => {});
      throw error;
    }
  }

  async function uploadFile(args, video) {
    const file = await sourceFile(root, args.source, video ? videos : images, video ? 2048 : 10);
    const form = new FormData();
    for (const field of ['name', 'folder_id', 'folder_role', 'folder_label']) {
      if (typeof args[field] === 'string') form.set(field, args[field]);
    }
    form.set('file', file.blob, file.name);
    return (await request(video ? 'videos/uploads' : 'images/uploads', form)).json();
  }

  // Local references go straight to the library. Sending them through the
  // connector would hit its request size limit. Keep the given order.
  async function uploadReferences(tool, input) {
    const given = input.source_image_ids ?? [];
    const max = referenceLimits[tool];
    if (given.length + input.source_images.length > max) throw new Error(`Pass at most ${max} reference images in total.`);
    for (const value of input.source_images) if (isLocal(value)) await sourceFile(root, value, images, 10);
    const folder = typeof input.folder_id === 'string' ? { folder_id: input.folder_id, folder_role: 'reference' } : {};
    const uploaded = await Promise.all(input.source_images.map(async (source) => {
      const { id } = isLocal(source) ? await uploadFile({ source, ...folder }, false)
        : await (await request('images/uploads', { [/^data:/i.test(source.trim()) ? 'data_url' : 'url']: source.trim(), ...folder })).json();
      if (typeof id !== 'string') throw new Error('The image upload did not return an id.');
      return id;
    }));
    delete input.source_images;
    input.source_image_ids = [...given, ...uploaded];
    return uploaded;
  }

  async function saveAudio(tool, input, remote) {
    const target = input.output_path;
    delete input.output_path;
    if (input.quote_only) return remote(input);
    await destination(root, target, undefined, 0, saved.audio.extensions);
    const result = await remote(input);
    if (result.isError) return result;
    const audio = result.content?.find((item) => item.type === 'audio');
    let details;
    try {
      if (typeof audio?.data !== 'string') throw new Error('The audio was too large to send inline. Open it with get_media_link and its clip_id.');
      const type = String(audio.mimeType).split(';')[0].trim().toLowerCase();
      const name = `${tool.replace('generate_', '')}-${Date.now()}${typeExtensions[type] ?? '.mp3'}`;
      const dest = await destination(root, target, name, 0, saved.audio.extensions);
      await publish(dest, (part) => writeFile(part, Buffer.from(audio.data, 'base64'), { flag: 'wx', mode: 0o600, signal: controller.signal }));
      details = { file: dest };
    } catch (error) {
      details = { download_error: error.message, next_step: 'The audio was generated and charged. Do not generate it again.' };
    }
    // The saved file replaces the inline copy, which would only fill the context.
    return { ...result, content: result.content.flatMap((item) => item === audio && details.file ? []
      : item.type === 'text' ? [{ ...item, text: JSON.stringify({ ...JSON.parse(item.text), ...details }) }] : [item]) };
  }

  async function call(tool, args, remote) {
    if (tool === 'download_video') return textResult(await save('video', args.video_id, args.output_path ?? './'));
    if (tool === 'download_media') {
      if (!['image', '3d', 'video'].includes(args.type)) throw new Error('Choose image, 3d or video.');
      return textResult(await save(args.type, args.id, args.output_path ?? './'));
    }
    if ((tool === 'upload_image' || tool === 'upload_video') && isLocal(args.source)) {
      return textResult(await uploadFile(args, tool === 'upload_video'));
    }
    const input = { ...args };
    if (tool === 'studio_frame' && input.output_path !== undefined) {
      if (/[\\/]$/.test(input.output_path)) throw new Error('Choose a .jpg or .jpeg path for a Studio frame.');
      const dest = await destination(root, input.output_path, undefined, 0, ['.jpg', '.jpeg']);
      delete input.output_path;
      input.size ??= 'full';
      const result = await remote(input);
      if (result.isError) return result;
      const image = result.content?.find((item) => item.type === 'image' && item.mimeType === 'image/jpeg');
      if (!image || typeof image.data !== 'string' || image.data.length > 16 * 1024 * 1024) throw new Error('Expected a Studio JPEG.');
      const bytes = Buffer.from(image.data, 'base64');
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new Error('Invalid Studio JPEG.');
      await publish(dest, (part) => writeFile(part, bytes, { flag: 'wx', mode: 0o600, signal: controller.signal }));
      const content = result.content.map((item) => {
        if (item.type !== 'text') return item;
        const details = JSON.parse(item.text);
        return { ...item, text: JSON.stringify({ ...details, file: dest }) };
      });
      return { ...result, content };
    }
    if (audioTools.has(tool) && input.output_path !== undefined) return saveAudio(tool, input, remote);
    if (!jobTools.has(tool)) return remote(input);

    const kind = tool === 'wait_for_job' ? args.kind : jobKinds[tool];
    const media = mediaKind(kind);
    const target = input.output_path ?? (tool === 'wait_for_job' ? pending.get(kind + '/' + args.id) : undefined);
    delete input.output_path;
    // Catch path errors before submitting a paid generation.
    if (target !== undefined && tool !== 'wait_for_job') {
      const ids = tool === 'generate_video' && Array.isArray(args.model_ids)
        ? new Set([args.model, ...args.model_ids]).size : 1;
      for (let index = 0; index < Math.min(ids, 3); index++) await destination(root, target, undefined, index, saved[media].extensions);
    }
    const references = referenceLimits[tool] && Array.isArray(input.source_images) && input.source_images.some(isLocal)
      ? await uploadReferences(tool, input) : [];
    const result = await remote(input);
    if (result.isError && references.length) {
      return { ...result, content: [...result.content, { type: 'text', text: `The reference images are already uploaded. Retry with source_image_ids ${JSON.stringify(input.source_image_ids)}.` }] };
    }
    if (target === undefined) return result;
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
        const ids = media === '3d' ? [job.id] : (job.data ?? []).map((item) => item.id);
        if (!ids.length) throw new Error('No completed files returned.');
        for (const [index, id] of ids.entries()) job.files.push(await save(media, id, target, index));
      } catch (error) {
        job.download_error = error.message;
        job.next_step = `Retry missing files with download_media, type '${media}' and ${media === '3d' ? 'this id' : 'data[].id'}. Do not regenerate.`;
      }
    }
    return { ...result, content: result.content.map((item) => item === block ? { ...item, text: JSON.stringify(job) } : item) };
  }
  return { modelTools, call, close: () => controller.abort() };
}
