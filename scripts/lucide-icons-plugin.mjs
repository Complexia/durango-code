// Vite plugin that packs all lucide-react dynamic icons into two tiny virtual
// modules instead of emitting 2,200+ individual JS chunks into dist/assets and
// app.asar:
//   - virtual:durango-lucide-names : JSON list of all known icon names/aliases
//     (bundled inside the lazy ThemeControls chunk; 0 KB at boot).
//   - virtual:durango-lucide-data  : single lazy-loaded chunk with stripped SVG
//     geometry for every canonical icon + alias table (loaded once on first
//     ThemeIcon render).

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NAMES_VIRTUAL_ID = 'virtual:durango-lucide-names';
const DATA_VIRTUAL_ID = 'virtual:durango-lucide-data';
const RESOLVED_NAMES_ID = `\0${NAMES_VIRTUAL_ID}`;
const RESOLVED_DATA_ID = `\0${DATA_VIRTUAL_ID}`;

const IMPORT_ENTRY_RE = /["']([^"']+)["']\s*:\s*\(\)\s*=>\s*import\(["']\.\/icons\/([^"']+?)\.(?:mjs|js)["']\)/g;
const KEBAB_ATTR_MAP = {
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset',
  'stroke-miterlimit': 'strokeMiterlimit',
  'stroke-opacity': 'strokeOpacity',
  'fill-rule': 'fillRule',
  'fill-opacity': 'fillOpacity',
  'clip-rule': 'clipRule',
  'clip-path': 'clipPath',
  'vector-effect': 'vectorEffect',
};

const toCamelAttr = (key) =>
  key.startsWith('aria-') || key.startsWith('data-')
    ? key
    : key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

const normalizeAttrs = (attrs) => {
  const clean = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'key' || value === undefined) continue;
    clean[KEBAB_ATTR_MAP[key] ?? toCamelAttr(key)] = value;
  }
  return clean;
};

let cachedCatalogPromise = null;

/**
 * Extracts every canonical Lucide icon's SVG node list + alias map directly
 * from the installed `lucide-react` ESM build. Pure Node, no bundler required.
 */
export async function extractLucideCatalog(fromUrl = import.meta.url) {
  const require = createRequire(fromUrl);
  const pkgPath = require.resolve('lucide-react/package.json');
  const esmDir = path.join(path.dirname(pkgPath), 'dist', 'esm');
  const importsFile = ['dynamicIconImports.mjs', 'dynamicIconImports.js']
    .map((name) => path.join(esmDir, name))
    .find((candidate) => fs.existsSync(candidate));
  if (!importsFile) {
    throw new Error(`lucide-icons-plugin: could not find dynamicIconImports in ${esmDir}`);
  }

  const ext = path.extname(importsFile);
  const importsSource = fs.readFileSync(importsFile, 'utf8');
  const pairs = [];
  for (const match of importsSource.matchAll(IMPORT_ENTRY_RE)) {
    pairs.push([match[1], match[2]]);
  }
  if (pairs.length < 100) {
    throw new Error(`lucide-icons-plugin: expected Lucide dynamic icon entries in ${importsFile}, found ${pairs.length}`);
  }

  const canonicalSet = new Set();
  const aliasPairs = [];
  const iconNames = [];
  for (const [name, canonical] of pairs) {
    iconNames.push(name);
    canonicalSet.add(canonical);
    if (name !== canonical) aliasPairs.push([name, canonical]);
  }
  aliasPairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const aliases = Object.fromEntries(aliasPairs);

  const icons = {};
  const canonicalList = [...canonicalSet].sort();
  // Read & import in bounded batches so we stay well below any FD limit, then
  // assign in sorted order so the serialized chunk and its hash stay deterministic.
  const BATCH = 64;
  for (let i = 0; i < canonicalList.length; i += BATCH) {
    const slice = canonicalList.slice(i, i + BATCH);
    const entries = await Promise.all(
      slice.map(async (canonical) => {
        const iconPath = path.join(esmDir, 'icons', `${canonical}${ext}`);
        const mod = await import(pathToFileURL(iconPath).href);
        const rawNode = mod.__iconData?.node ?? mod.__iconNode;
        if (!Array.isArray(rawNode)) {
          throw new Error(`lucide-icons-plugin: missing icon node array in ${iconPath}`);
        }
        return [canonical, rawNode.map(([tag, attrs]) => [tag, normalizeAttrs(attrs ?? {})])];
      }),
    );
    for (const [canonical, nodes] of entries) {
      icons[canonical] = nodes;
    }
  }

  return { iconNames, icons, aliases };
}

const getCachedCatalog = () => {
  if (!cachedCatalogPromise) {
    cachedCatalogPromise = extractLucideCatalog().catch((error) => {
      cachedCatalogPromise = null;
      throw error;
    });
  }
  return cachedCatalogPromise;
};

export function durangoLucideIconsPlugin() {
  return {
    name: 'durango-lucide-icons',
    resolveId(id) {
      if (id === NAMES_VIRTUAL_ID) return RESOLVED_NAMES_ID;
      if (id === DATA_VIRTUAL_ID) return RESOLVED_DATA_ID;
      return null;
    },
    async load(id) {
      if (id === RESOLVED_NAMES_ID) {
        const { iconNames } = await getCachedCatalog();
        return `export const iconNames = JSON.parse(${JSON.stringify(JSON.stringify(iconNames))});\n`;
      }
      if (id === RESOLVED_DATA_ID) {
        const { icons, aliases } = await getCachedCatalog();
        const payload = JSON.stringify({ icons, aliases });
        return `export const lucideCatalog = JSON.parse(${JSON.stringify(payload)});\n`;
      }
      return null;
    },
  };
}
