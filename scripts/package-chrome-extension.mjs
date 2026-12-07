#!/usr/bin/env node
// Reproducible Chrome Web Store packager for code/extensions/chrome/.
// Produces a deterministic .zip (pure Node, no external zip binary required)
// with the unpacked-only `key` field stripped from manifest.json so Chrome Web
// Store accepts first-time uploads and updates cleanly.
//
// Usage:
//   bun run package:chrome-extension
//   node scripts/package-chrome-extension.mjs [--out <path>] [--keep-key]
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { DURANGO_CHROME_UNPACKED_EXTENSION_ID } from '../src/shared/chrome-extension-config.js';
import { extensionIdFromPublicKey } from '../src/main/browser/chrome-bridge.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const codeDir = path.resolve(scriptDir, '..');
const defaultSourceDir = path.join(codeDir, 'extensions', 'chrome');
const defaultOutDir = path.join(codeDir, 'dist');

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'node_modules']);
const IGNORED_EXTENSIONS = new Set(['.md', '.zip', '.crx', '.pem', '.map']);

// Standard IEEE 802.3 CRC-32 table for ZIP headers.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

/**
 * Builds a deterministic, standards-compliant ZIP buffer (stored/deflated,
 * fixed DOS date 1980-01-01 00:00:00, sorted UTF-8 paths) so identical inputs
 * always yield identical SHA-256 digests across macOS, Linux, and Windows.
 */
export const createDeterministicZipBuffer = (entries) => {
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // DOS time 00:00:00, DOS date 1980-01-01 (day 1, month 1, year 0 -> 0x0021)
  const dosTime = 0x0000;
  const dosDate = 0x0021;
  const utf8Flag = 0x0800;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;
    const checksum = crc32(rawData);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(utf8Flag, 6); // general purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // compression method
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by (UNIX, 2.0)
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attrs
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external file attrs (-rw-r--r--)
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(sorted.length, 8); // entries on this disk
  eocd.writeUInt16LE(sorted.length, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
};

const collectRuntimeFiles = async (rootDir, relPrefix = '') => {
  const dir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || IGNORED_NAMES.has(entry.name)) continue;
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectRuntimeFiles(rootDir, relPath)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (IGNORED_EXTENSIONS.has(ext)) continue;
      files.push(relPath);
    }
  }
  return files;
};

const collectManifestReferencedFiles = (manifest) => {
  const refs = new Set();
  if (typeof manifest?.background?.service_worker === 'string') {
    refs.add(manifest.background.service_worker);
  }
  if (typeof manifest?.action?.default_popup === 'string') {
    refs.add(manifest.action.default_popup);
  }
  for (const iconMap of [manifest?.icons, manifest?.action?.default_icon]) {
    if (iconMap && typeof iconMap === 'object') {
      for (const value of Object.values(iconMap)) {
        if (typeof value === 'string') refs.add(value);
      }
    }
  }
  return [...refs];
};

export const packageChromeExtension = async ({
  sourceDir = defaultSourceDir,
  outPath = null,
  keepKey = false,
} = {}) => {
  const manifestPath = path.join(sourceDir, 'manifest.json');
  const rawManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

  if (rawManifest.manifest_version !== 3) {
    throw new Error(`Expected manifest_version 3, got ${rawManifest.manifest_version}`);
  }
  const version = String(rawManifest.version ?? '').trim();
  if (!/^\d+(?:\.\d+){0,3}$/.test(version)) {
    throw new Error(`Invalid Chrome Web Store version string: "${version}"`);
  }
  const description = String(rawManifest.description ?? '').trim();
  if (!description || description.length > 132) {
    throw new Error(`Manifest description must be 1-132 chars for Chrome Web Store (got ${description.length}).`);
  }

  let unpackedExtensionId = null;
  if (typeof rawManifest.key === 'string' && rawManifest.key.trim()) {
    unpackedExtensionId = extensionIdFromPublicKey(rawManifest.key);
    if (sourceDir === defaultSourceDir && unpackedExtensionId !== DURANGO_CHROME_UNPACKED_EXTENSION_ID) {
      throw new Error(
        `extensions/chrome/manifest.json key derives ${unpackedExtensionId}, expected ${DURANGO_CHROME_UNPACKED_EXTENSION_ID}.`
      );
    }
  }

  const packagedManifest = { ...rawManifest };
  if (!keepKey) {
    delete packagedManifest.key;
  }

  const relFiles = await collectRuntimeFiles(sourceDir);
  const fileSet = new Set(relFiles);
  for (const ref of collectManifestReferencedFiles(packagedManifest)) {
    if (!fileSet.has(ref)) {
      throw new Error(`Manifest references missing file: ${ref}`);
    }
  }

  const zipEntries = [];
  for (const relPath of relFiles) {
    if (relPath === 'manifest.json') {
      zipEntries.push({
        name: 'manifest.json',
        data: Buffer.from(`${JSON.stringify(packagedManifest, null, 2)}\n`, 'utf8'),
      });
    } else {
      zipEntries.push({
        name: relPath,
        data: await fs.readFile(path.join(sourceDir, relPath)),
      });
    }
  }

  const zipBuffer = createDeterministicZipBuffer(zipEntries);
  const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const resolvedOutPath =
    outPath || path.join(defaultOutDir, `durango-chrome-extension-v${version}.zip`);
  await fs.mkdir(path.dirname(resolvedOutPath), { recursive: true });
  await fs.writeFile(resolvedOutPath, zipBuffer);

  return {
    outPath: resolvedOutPath,
    version,
    files: zipEntries.map((entry) => entry.name),
    bytes: zipBuffer.length,
    sha256,
    keyStripped: !keepKey,
    unpackedExtensionId,
  };
};

const parseCliArgs = (argv) => {
  let outPath = null;
  let keepKey = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && i + 1 < argv.length) {
      outPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--out=')) {
      outPath = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--keep-key') {
      keepKey = true;
    }
  }
  return { outPath, keepKey };
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { outPath, keepKey } = parseCliArgs(process.argv.slice(2));
  const result = await packageChromeExtension({ outPath, keepKey });
  console.log(`Packaged Durango Chrome Extension v${result.version}`);
  console.log(`  Output: ${result.outPath}`);
  console.log(`  Files:  ${result.files.join(', ')}`);
  console.log(`  Size:   ${result.bytes} bytes`);
  console.log(`  SHA256: ${result.sha256}`);
  console.log(`  Key:    ${result.keyStripped ? 'stripped for Chrome Web Store upload' : 'kept (unpacked ID)'}`);
}
