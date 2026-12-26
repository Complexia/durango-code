import { once } from 'node:events';
import { promisify } from 'node:util';
import yauzl from 'yauzl';

const poly = 'https://api.polyhaven.com';
const ambient = 'https://ambientcg.com/api/v3/assets';
const sketchfab = 'https://api.sketchfab.com/v3/search';
const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
export const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/;
const kinds = ['hdri', 'material', 'model'];
const catalogs = { hdri: 'hdris', material: 'textures', model: 'models' };
const cache = new Map();

function polyAsset(id, item) {
  return {
    source: 'polyhaven', id, title: item.name, kind: kinds[item.type],
    author: Object.keys(item.authors ?? {}).join(', '), license: cc0,
    page: 'https://polyhaven.com/a/' + id,
    preview: 'https://cdn.polyhaven.com/asset_img/thumbs/' + id + '.png?width=256',
    importable: true,
  };
}

async function searchPoly({ query, kind, limit }, io) {
  const key = catalogs[kind] || 'all';
  let entry = cache.get(key);
  if (!entry || Date.now() - entry.time > 15 * 60_000) {
    const data = await io.json(poly + '/assets?t=' + key);
    entry = { time: Date.now(), data };
    cache.set(key, entry);
  }
  const words = query.toLowerCase().split(/\s+/);
  return Object.entries(entry.data)
    .filter(([id, item]) => idPattern.test(id) && kinds[item.type] && (!kind || kind === kinds[item.type]))
    .map(([id, item]) => {
      const title = item.name.toLowerCase();
      const tags = [id, ...item.tags ?? [], ...item.categories ?? []].join(' ').toLowerCase();
      const scores = words.map(word => title.includes(word) ? 3 : tags.includes(word) ? 1 : 0);
      return { id, item, rank: scores.includes(0) ? 0 : scores.reduce((a, b) => a + b, 0) };
    })
    .filter(hit => hit.rank)
    .sort((a, b) => b.rank - a.rank || b.item.download_count - a.item.download_count)
    .slice(0, limit).map(({ id, item }) => polyAsset(id, item));
}

function ambientAsset(id) {
  return {
    source: 'ambientcg', id, title: id, kind: 'material', author: 'ambientCG', license: cc0,
    page: 'https://ambientcg.com/a/' + id, importable: true,
  };
}

async function searchAmbient({ query, limit }, io) {
  const data = await io.json(ambient + '?' + new URLSearchParams({ q: query, type: 'material', limit }));
  return data.assets.filter(item => idPattern.test(item.id)).map(item => ambientAsset(item.id));
}

async function searchSketchfab({ query, limit }, io) {
  const params = new URLSearchParams({
    type: 'models', q: query, licenses: 'cc0', downloadable: 'true', count: limit,
  });
  const data = await io.json(sketchfab + '?' + params);
  return data.results.filter(item => item.license?.label === 'CC0 Public Domain' && idPattern.test(item.uid))
    .map(item => ({
      source: 'sketchfab', id: item.uid, title: item.name, kind: 'model', author: item.user.displayName,
      license: cc0, page: 'https://sketchfab.com/models/' + item.uid,
      importable: false, download: 'Sign in on Sketchfab to download from the linked page.',
    }));
}

const providers = {
  polyhaven: { search: searchPoly, kinds },
  ambientcg: { search: searchAmbient, kinds: ['material'] },
  sketchfab: { search: searchSketchfab, kinds: ['model'] },
};

export async function search(options, io) {
  const sources = Object.keys(providers).filter(name =>
    (!options.source || options.source === name) && (!options.kind || providers[name].kinds.includes(options.kind)));
  if (!sources.length) throw new Error('This source does not offer that type of asset.');
  const lists = await Promise.allSettled(sources.map(name => providers[name].search(options, io)));
  const unavailable = lists.flatMap((list, i) => list.status === 'rejected' ? [sources[i]] : []);
  if (unavailable.length === lists.length) throw new Error('Search unavailable for ' + unavailable.join(', '));
  const results = [];
  for (let i = 0; i < options.limit; i++) {
    for (const list of lists) {
      if (list.value?.[i] && results.length < options.limit) results.push(list.value[i]);
    }
  }
  return { results, unavailable };
}

async function polyFiles(id, resolution, io) {
  const item = await io.json(poly + '/info/' + id);
  const files = await io.json(poly + '/files/' + id);
  const sky = item.type === 0;
  const file = sky ? files.hdri?.[resolution]?.hdr : files.gltf?.[resolution]?.gltf;
  if (!file || !kinds[item.type]) throw new Error('No compatible download at ' + resolution + '. Try another resolution or asset.');
  const main = id + (sky ? '.hdr' : '.gltf');
  const output = new Map([[main, await io.download(file.url, file.size)]]);
  if (!sky) {
    const model = JSON.parse(output.get(main).toString('utf8'));
    const refs = new Set([...(model.buffers ?? []), ...(model.images ?? [])].map(ref => ref.uri));
    if (refs.size > 64) throw new Error('Too many companion files.');
    for (const ref of refs) {
      if (typeof ref !== 'string' || !/^(textures\/)?[\w-][\w.-]*\.(bin|png|jpg|jpeg|webp)$/i.test(ref) ||
          !Object.hasOwn(file.include ?? {}, ref)) throw new Error('Unsupported glTF reference.');
      const part = file.include[ref];
      output.set(ref, await io.download(part.url, part.size));
    }
  }
  return { asset: polyAsset(id, item), main, output };
}

// Extract only image maps. Never unpack folders, scripts or arbitrary names from a ZIP.
export async function materialMaps(bytes) {
  const archive = await promisify(yauzl.fromBuffer)(bytes, { lazyEntries: true, strictFileNames: true });
  let remaining = 128 * 1024 * 1024;
  const output = new Map();
  try {
    if (archive.entryCount > 64) throw new Error('Too many archive entries.');
    for (let i = 0; i < archive.entryCount; i++) {
      const pending = once(archive, 'entry');
      archive.readEntry();
      const [entry] = await pending;
      if (!/^[\w-]+\.jpg$/i.test(entry.fileName)) continue;
      if (entry.uncompressedSize > remaining) throw new Error('Material exceeds the size limit.');
      const stream = await promisify(archive.openReadStream.bind(archive))(entry);
      const chunks = [];
      for await (const chunk of stream) {
        remaining -= chunk.length;
        if (remaining < 0) throw new Error('Material exceeds the size limit.');
        chunks.push(chunk);
      }
      output.set(entry.fileName, Buffer.concat(chunks));
    }
  } finally {
    archive.close();
  }
  if (!output.size) throw new Error('No JPEG maps found in this material.');
  return output;
}

async function ambientFiles(id, resolution, io) {
  const data = await io.json(ambient + '?' + new URLSearchParams({ id, type: 'material', include: 'downloads' }));
  const entry = data.assets.find(item => item.id === id);
  const file = entry?.downloads.find(f => f.attributes === resolution.toUpperCase() + '-JPG' && f.extension === 'zip');
  if (!file) throw new Error('No compatible ambientCG material at this resolution.');
  const output = await materialMaps(await io.download(file.url, file.size));
  return { asset: ambientAsset(id), main: [...output.keys()].find(name => /_Color\.jpg$/i.test(name)), output };
}

export function fetchAsset({ source, id, resolution }, io) {
  if (!idPattern.test(id)) throw new Error('Invalid asset ID.');
  if (source === 'polyhaven') return polyFiles(id, resolution, io);
  if (source === 'ambientcg') return ambientFiles(id, resolution, io);
  throw new Error('Download this asset from its original page.');
}
