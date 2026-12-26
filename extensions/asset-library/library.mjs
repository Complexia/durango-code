import fs from 'node:fs/promises';
import path from 'node:path';
import { fetchAsset } from './providers.mjs';

const metadata = new Set(['api.polyhaven.com', 'ambientcg.com', 'api.sketchfab.com']);
const downloads = new Set(['dl.polyhaven.org', 'ambientcg.com', 'acg-download.struffelproductions.com']);
const MiB = 1024 * 1024;

export function createIO(signal, request = fetch) {
  let remaining = 128 * MiB;
  async function read(url, hosts, limit) {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const target = new URL(url);
      if (target.protocol !== 'https:' || target.port || target.username || target.password || !hosts.has(target.hostname)) {
        throw new Error('Unsupported asset host.');
      }
      const response = await request(target, {
        headers: { 'User-Agent': 'DurangoAssetLibrary/1.0 (https://durango.sh/code)' },
        redirect: 'manual', signal,
      });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        url = new URL(location, target);
        continue;
      }
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
        throw new Error(response.ok ? 'File exceeds size limit.' : 'Asset service returned HTTP ' + response.status);
      }
      const buffers = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error('File exceeds size limit.');
        buffers.push(chunk);
      }
      return Buffer.concat(buffers);
    }
    throw new Error('Too many redirects.');
  }
  return {
    json: async url => JSON.parse((await read(url, metadata, 8 * MiB)).toString('utf8')),
    async download(url, expected) {
      if (expected > remaining) throw new Error('Select a smaller resolution. Maximum download is 128 MiB.');
      const bytes = await read(url, downloads, remaining);
      if (!bytes.length || (expected && expected !== bytes.length)) throw new Error('Incomplete asset download.');
      remaining -= bytes.length;
      return bytes;
    },
  };
}

export async function importAsset(root, options, io, signal) {
  const { asset, main, output } = await fetchAsset(options, io);
  signal.throwIfAborted();
  const project = await fs.realpath(root);
  const base = path.join(project, 'assets');
  await fs.mkdir(base, { recursive: true });
  if (!(await fs.lstat(base)).isDirectory() || await fs.realpath(base) !== base) {
    throw new Error('The assets directory must be inside the project and cannot be a link.');
  }

  const folder = asset.source + '-' + asset.id + '-' + options.resolution;
  const destination = path.join(base, folder);
  // Reserve a new directory exclusively. Never merge with or replace project files.
  try {
    await fs.mkdir(destination);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Already exists at assets/' + folder + '. Use the local files.');
    throw error;
  }
  try {
    const files = [...output.keys()];
    const attribution = { ...asset, resolution: options.resolution, files, main };
    output.set('credits.json', JSON.stringify(attribution, null, 2) + '\n');
    for (const [file, bytes] of output) {
      const target = path.join(destination, file);
      if (!target.startsWith(destination + path.sep)) throw new Error('Invalid asset filename.');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx', signal });
    }
    return { directory: 'assets/' + folder, ...attribution };
  } catch (error) {
    await fs.rm(destination, { recursive: true, force: true });
    throw error;
  }
}
