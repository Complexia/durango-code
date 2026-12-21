import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { getMimeTypeForMediaPath } from './media.js';

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

// Upper bound for header dimensions to reject corrupted header fields (e.g.
// 0xFFFFFFFF) while still permitting tall/wide screenshots and panoramas.
export const MAX_IMAGE_DIMENSION = 100_000;

// Maximum total decoded pixels (width * height) accepted for any image.
// 64 MP caps decoded RGBA memory at ~256 MiB and rejects decompression bombs
// such as 12,000 x 12,000 (144 MP) before any synchronous decode runs.
export const MAX_IMAGE_PIXELS = 64_000_000;

// Maximum decoded pixel count allowed for synchronous Electron nativeImage
// (Skia) decoding on the main thread (~100 MiB RGBA). Images between
// MAX_NATIVE_DECODE_PIXELS and MAX_IMAGE_PIXELS still undergo full structural
// validation without blocking the main process with massive RGBA allocations.
export const MAX_NATIVE_DECODE_PIXELS = 25_000_000;

// Upper bound for synchronous pure-Node PNG IDAT inflation (64 MiB).
export const MAX_PNG_INFLATE_BYTES = 64 * 1024 * 1024;

// Cumulative pixel validation budget across frames of an animated GIF so
// pathological multi-hundred-frame GIFs stay fast on the main thread.
const MAX_GIF_CUMULATIVE_LZW_PIXELS = 32_000_000;

// Safety cap for pre-flight disk reads when a caller does not specify a tighter
// limit (e.g. ACP uses ACP_MAX_IMAGE_BYTES = 10 MiB).
export const DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES = 50 * 1024 * 1024;

const FORMAT_LABELS = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
  'image/bmp': 'BMP',
};

const MIME_ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-ms-bmp': 'image/bmp',
  'image/x-windows-bmp': 'image/bmp',
};

const EXTRA_IMAGE_MIME_BY_EXT = {
  '.bmp': 'image/bmp',
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_ALLOWED_BIT_DEPTHS = {
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
};

const PNG_SAMPLES_PER_PIXEL = {
  0: 1,
  2: 3,
  3: 1,
  4: 2,
  6: 4,
};

const PNG_ADAM7_PASSES = [
  [0, 8, 0, 8],
  [4, 8, 0, 8],
  [0, 4, 4, 8],
  [2, 4, 0, 4],
  [0, 2, 2, 4],
  [1, 2, 0, 2],
  [0, 1, 1, 2],
];

// Standard JPEG Start-of-Frame markers (excluding 0xC4 DHT, 0xC8 JPG, 0xCC DAC).
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

const BMP_VALID_BPP = new Set([1, 2, 4, 8, 16, 24, 32]);
const BMP_CORE_VALID_BPP = new Set([1, 4, 8, 24]);

export class ImageValidationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ImageValidationError';
    this.code = details.code ?? 'invalid_image';
    this.fileName = details.fileName ?? 'image';
    this.detectedMimeType = details.detectedMimeType ?? null;
    this.declaredMimeType = details.declaredMimeType ?? null;
    this.reason = details.reason ?? message;
  }
}

export const normalizeImageMimeType = (value) => {
  if (typeof value !== 'string') return '';
  const base = value.split(';', 1)[0].trim().toLowerCase();
  return MIME_ALIASES[base] ?? base;
};

const isGenericMime = (mime) =>
  !mime || mime === 'application/octet-stream' || mime.endsWith('/*');

export const resolveImageMimeForAttachment = (attachment, filePath) => {
  const declared = normalizeImageMimeType(attachment?.mimeType);
  if (!isGenericMime(declared)) return declared;

  const targetPath =
    typeof filePath === 'string' && filePath
      ? filePath
      : typeof attachment?.path === 'string' && attachment.path
        ? attachment.path
        : typeof attachment?.name === 'string'
          ? attachment.name
          : '';
  if (!targetPath) return declared;

  const fromMedia = normalizeImageMimeType(getMimeTypeForMediaPath(targetPath));
  if (fromMedia && fromMedia !== 'application/octet-stream') return fromMedia;

  const ext = path.extname(targetPath).toLowerCase();
  return EXTRA_IMAGE_MIME_BY_EXT[ext] || declared;
};

const toBuffer = (input) => {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
};

const safeFileName = (fileName, filePath) => {
  const raw =
    typeof fileName === 'string' && fileName.trim()
      ? fileName.trim()
      : typeof filePath === 'string' && filePath.trim()
        ? filePath.trim()
        : 'image';
  // Never expose full directory paths in user-facing error messages.
  return path.basename(raw.replace(/\\/g, '/')) || 'image';
};

const formatLabel = (mimeType) => FORMAT_LABELS[mimeType] ?? mimeType ?? 'image';

const formatMegabytes = (bytes) => {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
};

export const formatImageValidationFailure = (
  fileName,
  code,
  { detail = '', detectedMimeType = null, declaredMimeType = null, maxBytes = null } = {}
) => {
  const safeName = safeFileName(fileName);
  const quoted = `"${safeName}"`;
  switch (code) {
    case 'empty':
      return `Cannot attach ${quoted}: the image file is empty (0 bytes). Remove or replace the file and try again.`;
    case 'unreadable':
      return `Cannot attach ${quoted}: the image file could not be read or no longer exists. Remove or replace the file and try again.`;
    case 'too_large': {
      const limitText = typeof maxBytes === 'number' && maxBytes > 0 ? ` of ${formatMegabytes(maxBytes)}` : '';
      return `Cannot attach ${quoted}: the image exceeds the maximum supported size${limitText}. Resize or compress the file and try again.`;
    }
    case 'pixel_limit_exceeded': {
      const label = formatLabel(detectedMimeType || declaredMimeType);
      const suffix = detail ? ` (${detail})` : '';
      return `Cannot attach ${quoted}: the ${label} image dimensions exceed the maximum supported pixel limit${suffix}. Resize the image and try again.`;
    }
    case 'unrecognized_format': {
      const expected =
        declaredMimeType && FORMAT_LABELS[declaredMimeType]
          ? ` (expected ${FORMAT_LABELS[declaredMimeType]})`
          : '';
      return `Cannot attach ${quoted}: the file is not a valid image${expected} — unrecognized or corrupt header. Remove or replace the file and try again.`;
    }
    case 'truncated': {
      const label = formatLabel(detectedMimeType || declaredMimeType);
      const suffix = detail ? ` (${detail})` : '';
      return `Cannot attach ${quoted}: the ${label} image is truncated or incomplete${suffix}. Remove or replace the file and try again.`;
    }
    case 'corrupt': {
      const label = formatLabel(detectedMimeType || declaredMimeType);
      const suffix = detail ? ` (${detail})` : '';
      return `Cannot attach ${quoted}: the ${label} image appears corrupt${suffix}. Remove or replace the file and try again.`;
    }
    case 'decode_failed': {
      const label = formatLabel(detectedMimeType || declaredMimeType);
      return `Cannot attach ${quoted}: the ${label} image could not be decoded and appears corrupt. Remove or replace the file and try again.`;
    }
    case 'unsupported_format': {
      const label = formatLabel(detectedMimeType);
      return `Cannot attach ${quoted}: the file is a ${label} image, which is not supported by this provider.`;
    }
    case 'mime_mismatch': {
      const detected = formatLabel(detectedMimeType);
      const declared = formatLabel(declaredMimeType);
      return `Cannot attach ${quoted}: file contents are ${detected} but the attachment is declared as ${declared}.`;
    }
    default:
      return `Cannot attach ${quoted}: ${detail || 'the image file is invalid or corrupt'}. Remove or replace the file and try again.`;
  }
};

const makeFailure = ({
  fileName,
  code,
  detail,
  detectedMimeType = null,
  declaredMimeType = null,
  maxBytes = null,
}) => {
  const safeName = safeFileName(fileName);
  const message = formatImageValidationFailure(safeName, code, {
    detail,
    detectedMimeType,
    declaredMimeType,
    maxBytes,
  });
  return {
    ok: false,
    code,
    reason: detail || code,
    message,
    fileName: safeName,
    detectedMimeType,
    declaredMimeType,
  };
};

// ---------------------------------------------------------------------------
// IEEE CRC-32 (uses native zlib.crc32 on Node 22+, with JS table fallback)
// ---------------------------------------------------------------------------

let fallbackCrc32Table = null;
const computeCrc32 = (buf) => {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  if (!fallbackCrc32Table) {
    fallbackCrc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      fallbackCrc32Table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = fallbackCrc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

// ---------------------------------------------------------------------------
// Bounded single-open file readers (eliminates stat->readFile TOCTOU & OOM)
// ---------------------------------------------------------------------------

/**
 * Open `filePath` once, stat the same file descriptor, verify it is a regular
 * file within `maxBytes`, and read at most `maxBytes + 1` bytes from that same
 * descriptor so a concurrent resize or symlink swap cannot bypass `maxBytes`.
 */
export const readBoundedFile = async (filePath, maxBytes = DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES) => {
  const limit =
    typeof maxBytes === 'number' && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES;
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
  } catch (error) {
    return { ok: false, reason: 'unreadable', error };
  }
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      return { ok: false, reason: 'not_a_file', size: stat.size };
    }
    if (stat.size === 0) {
      return { ok: true, buffer: Buffer.alloc(0), size: 0 };
    }
    if (stat.size > limit) {
      return { ok: false, reason: 'exceeds_max_bytes', size: stat.size, maxBytes: limit };
    }

    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, limit + 1);
    while (total <= limit) {
      const toRead = Math.min(chunkSize, limit + 1 - total);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > limit) {
      return { ok: false, reason: 'exceeds_max_bytes', size: total, maxBytes: limit };
    }
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { ok: true, buffer, size: total };
  } catch (error) {
    return { ok: false, reason: 'unreadable', error };
  } finally {
    await fh.close().catch(() => {});
  }
};

/**
 * Synchronous single-open bounded file reader for legacy sync entrypoints
 * (such as direct `codexUserInput` unit calls). Prefer `readBoundedFile` in
 * async runtime paths.
 */
export const readBoundedFileSync = (filePath, maxBytes = DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES) => {
  const limit =
    typeof maxBytes === 'number' && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES;
  let fd;
  try {
    fd = fsSync.openSync(filePath, 'r');
  } catch (error) {
    return { ok: false, reason: 'unreadable', error };
  }
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: 'not_a_file', size: stat.size };
    }
    if (stat.size === 0) {
      return { ok: true, buffer: Buffer.alloc(0), size: 0 };
    }
    if (stat.size > limit) {
      return { ok: false, reason: 'exceeds_max_bytes', size: stat.size, maxBytes: limit };
    }

    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, limit + 1);
    while (total <= limit) {
      const toRead = Math.min(chunkSize, limit + 1 - total);
      const chunk = Buffer.allocUnsafe(toRead);
      const bytesRead = fsSync.readSync(fd, chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > limit) {
      return { ok: false, reason: 'exceeds_max_bytes', size: total, maxBytes: limit };
    }
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { ok: true, buffer, size: total };
  } catch (error) {
    return { ok: false, reason: 'unreadable', error };
  } finally {
    try {
      fsSync.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
};

// ---------------------------------------------------------------------------
// Magic-byte format detection
// ---------------------------------------------------------------------------

/**
 * Sniff actual raster image format from magic bytes.
 * Returns one of SUPPORTED_IMAGE_MIME_TYPES or null if unrecognized.
 */
export const detectImageMimeType = (input) => {
  const buf = toBuffer(input);
  if (!buf || buf.length < 2) return null;

  // PNG: 8-byte signature 89 50 4E 47 0D 0A 1A 0A (also recognize truncated 4+ byte PNG signature
  // starting with 89 50 4E 47 so truncated PNG headers report "truncated PNG" rather than generic).
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return 'image/png';
  }
  if (
    buf.length >= 4 &&
    buf.length < 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image/png';
  }

  // JPEG: SOI marker FF D8 (followed by FF for the first marker, or truncated right after FF D8).
  if (buf[0] === 0xff && buf[1] === 0xd8 && (buf.length === 2 || buf[2] === 0xff)) {
    return 'image/jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }

  // BMP: 'BM'
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }

  return null;
};

const isAsciiLetter = (b) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

const checkDimensionsAndPixels = (width, height, formatName) => {
  if (width < 1 || height < 1 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return { ok: false, code: 'corrupt', detail: `invalid ${formatName} dimensions` };
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      code: 'pixel_limit_exceeded',
      detail: `${width}×${height} pixels`,
    };
  }
  return null;
};

// ---------------------------------------------------------------------------
// PNG structural + CRC-32 + IDAT zlib validation
// ---------------------------------------------------------------------------

const expectedPngInflatedBytes = (width, height, bitDepth, colorType, interlace) => {
  const samples = PNG_SAMPLES_PER_PIXEL[colorType] ?? 0;
  const bitsPerPixel = samples * bitDepth;
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    return height * (1 + rowBytes);
  }
  let total = 0;
  for (const [xStart, xStep, yStart, yStep] of PNG_ADAM7_PASSES) {
    const passW = width > xStart ? Math.ceil((width - xStart) / xStep) : 0;
    const passH = height > yStart ? Math.ceil((height - yStart) / yStep) : 0;
    if (passW > 0 && passH > 0) {
      total += passH * (1 + Math.ceil((passW * bitsPerPixel) / 8));
    }
  }
  return total;
};

const validatePng = (buf) => {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, code: 'truncated', detail: 'truncated PNG signature' };
  }

  let offset = 8;
  let chunkIndex = 0;
  let hasIhdr = false;
  let hasPlte = false;
  let hasIend = false;
  let idatBytes = 0;
  const idatSlices = [];
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated PNG chunk header' };
    }
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff) {
      return { ok: false, code: 'corrupt', detail: 'invalid PNG chunk length' };
    }
    if (
      !isAsciiLetter(buf[offset + 4]) ||
      !isAsciiLetter(buf[offset + 5]) ||
      !isAsciiLetter(buf[offset + 6]) ||
      !isAsciiLetter(buf[offset + 7])
    ) {
      return { ok: false, code: 'corrupt', detail: 'invalid PNG chunk type' };
    }
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4; // 4-byte CRC
    if (chunkEnd > buf.length) {
      return { ok: false, code: 'truncated', detail: `truncated PNG ${type} chunk` };
    }

    const isCritical = (buf[offset + 4] & 0x20) === 0;
    const verifyChunkCrc = () => {
      const expectedCrc = buf.readUInt32BE(dataEnd);
      const actualCrc = computeCrc32(buf.subarray(offset + 4, dataEnd));
      return actualCrc === expectedCrc;
    };

    if (chunkIndex === 0) {
      if (type !== 'IHDR') {
        return { ok: false, code: 'corrupt', detail: 'missing leading IHDR chunk' };
      }
      if (length !== 13) {
        return { ok: false, code: 'corrupt', detail: 'invalid IHDR chunk length' };
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      const dimError = checkDimensionsAndPixels(width, height, 'PNG');
      if (dimError) return dimError;
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filter = buf[dataStart + 11];
      interlace = buf[dataStart + 12];
      const allowedDepths = PNG_ALLOWED_BIT_DEPTHS[colorType];
      if (
        !allowedDepths ||
        !allowedDepths.has(bitDepth) ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return { ok: false, code: 'corrupt', detail: 'invalid PNG IHDR metadata' };
      }
      if (!verifyChunkCrc()) {
        return { ok: false, code: 'corrupt', detail: 'corrupt PNG IHDR checksum' };
      }
      hasIhdr = true;
    } else if (type === 'PLTE') {
      if (length === 0 || length % 3 !== 0 || length > 768) {
        return { ok: false, code: 'corrupt', detail: 'invalid PNG PLTE chunk length' };
      }
      if (!verifyChunkCrc()) {
        return { ok: false, code: 'corrupt', detail: 'corrupt PNG PLTE checksum' };
      }
      hasPlte = true;
    } else if (type === 'IDAT') {
      if (!verifyChunkCrc()) {
        return { ok: false, code: 'corrupt', detail: 'corrupt PNG IDAT checksum' };
      }
      idatBytes += length;
      if (length > 0) {
        idatSlices.push(buf.subarray(dataStart, dataEnd));
      }
    } else if (type === 'IEND') {
      if (length !== 0) {
        return { ok: false, code: 'corrupt', detail: 'invalid IEND chunk length' };
      }
      if (!verifyChunkCrc()) {
        return { ok: false, code: 'corrupt', detail: 'corrupt PNG IEND checksum' };
      }
      hasIend = true;
      break;
    } else if (isCritical) {
      if (!verifyChunkCrc()) {
        return { ok: false, code: 'corrupt', detail: `corrupt PNG ${type} checksum` };
      }
    }

    offset = chunkEnd;
    chunkIndex += 1;
  }

  if (!hasIhdr) {
    return { ok: false, code: 'truncated', detail: 'missing IHDR header' };
  }
  if (colorType === 3 && !hasPlte) {
    return { ok: false, code: 'corrupt', detail: 'missing PNG PLTE palette chunk' };
  }
  if (idatBytes <= 0) {
    return { ok: false, code: 'corrupt', detail: 'missing PNG image data (IDAT)' };
  }
  if (!hasIend) {
    return { ok: false, code: 'truncated', detail: 'missing IEND terminator' };
  }

  // Validate concatenated IDAT zlib stream with a bounded output limit.
  const idatBuf = idatSlices.length === 1 ? idatSlices[0] : Buffer.concat(idatSlices, idatBytes);
  const expectedBytes = expectedPngInflatedBytes(width, height, bitDepth, colorType, interlace);
  if (expectedBytes <= MAX_PNG_INFLATE_BYTES) {
    let inflated;
    try {
      inflated = zlib.inflateSync(idatBuf, { maxOutputLength: expectedBytes });
    } catch {
      return { ok: false, code: 'corrupt', detail: 'corrupt or truncated PNG image data (IDAT)' };
    }
    if (inflated.length !== expectedBytes) {
      return { ok: false, code: 'truncated', detail: 'incomplete PNG scanline data' };
    }
    if (interlace === 0) {
      const samples = PNG_SAMPLES_PER_PIXEL[colorType];
      const stride = 1 + Math.ceil((width * samples * bitDepth) / 8);
      for (let row = 0; row < height; row += 1) {
        if (inflated[row * stride] > 4) {
          return { ok: false, code: 'corrupt', detail: 'invalid PNG scanline filter byte' };
        }
      }
    }
  } else {
    // Above the synchronous inflate budget (e.g. very large 16-bit RGBA within
    // MAX_IMAGE_PIXELS): still check that the zlib wrapper header is valid.
    if (idatBuf.length < 6) {
      return { ok: false, code: 'truncated', detail: 'truncated PNG zlib stream' };
    }
    const cmf = idatBuf[0];
    const flg = idatBuf[1];
    if ((cmf & 0x0f) !== 8 || (cmf >> 4) > 7 || ((cmf << 8) | flg) % 31 !== 0) {
      return { ok: false, code: 'corrupt', detail: 'invalid PNG zlib header' };
    }
  }

  return { ok: true, width, height };
};

// ---------------------------------------------------------------------------
// JPEG structural validation (baseline, progressive, EXIF, RST, DNL, padding)
// ---------------------------------------------------------------------------

const validateJpeg = (buf) => {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return { ok: false, code: 'truncated', detail: 'truncated JPEG header' };
  }

  let offset = 2;
  let hasSof = false;
  let hasSos = false;
  let hasEoi = false;
  let pendingDnl = false;
  let scanCount = 0;
  let width = 0;
  let height = 0;

  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return { ok: false, code: 'corrupt', detail: 'invalid JPEG marker framing' };
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated JPEG marker' };
    }
    const marker = buf[offset++];

    if (marker === 0x00) {
      return { ok: false, code: 'corrupt', detail: 'unexpected byte stuffing outside scan data' };
    }
    if (marker === 0xd9) {
      hasEoi = true;
      break;
    }
    // Standalone markers with no length payload: TEM (0x01) and RST0..RST7 (0xD0..0xD7).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd8) {
      return { ok: false, code: 'corrupt', detail: 'unexpected duplicate start-of-image marker' };
    }

    if (offset + 2 > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated JPEG segment header' };
    }
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) {
      return { ok: false, code: 'corrupt', detail: 'invalid JPEG segment length' };
    }
    if (offset + segLen > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated JPEG segment data' };
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8) {
        return { ok: false, code: 'corrupt', detail: 'invalid JPEG frame header' };
      }
      const precision = buf[offset + 2];
      const h = buf.readUInt16BE(offset + 3);
      const w = buf.readUInt16BE(offset + 5);
      const components = buf[offset + 7];
      if (
        (precision !== 8 && precision !== 12 && precision !== 16) ||
        components < 1 ||
        segLen < 8 + components * 3
      ) {
        return { ok: false, code: 'corrupt', detail: 'invalid JPEG frame header' };
      }
      if (w < 1 || w > MAX_IMAGE_DIMENSION || h > MAX_IMAGE_DIMENSION) {
        return { ok: false, code: 'corrupt', detail: 'invalid JPEG dimensions' };
      }
      if (h > 0) {
        const dimError = checkDimensionsAndPixels(w, h, 'JPEG');
        if (dimError) return dimError;
        pendingDnl = false;
      } else {
        // ITU-T T.81 allows height=0 in SOF only if a valid DNL (0xFF 0xDC)
        // segment defines a non-zero height immediately after the first scan.
        pendingDnl = true;
      }
      hasSof = true;
      width = w;
      height = h;
    } else if (marker === 0xdc) {
      // DNL (Define Number of Lines): must be 4 bytes and follow the first scan.
      if (segLen !== 4 || !hasSof || scanCount !== 1) {
        return { ok: false, code: 'corrupt', detail: 'invalid JPEG DNL segment' };
      }
      const nl = buf.readUInt16BE(offset + 2);
      const dimError = checkDimensionsAndPixels(width, nl, 'JPEG');
      if (dimError) return dimError;
      height = nl;
      pendingDnl = false;
    }

    if (marker === 0xda) {
      const scanComponents = segLen >= 3 ? buf[offset + 2] : 0;
      if (segLen < 6 || scanComponents < 1 || segLen !== 6 + scanComponents * 2) {
        return { ok: false, code: 'corrupt', detail: 'invalid JPEG scan header' };
      }
      hasSos = true;
      scanCount += 1;
      offset += segLen;

      // Walk entropy-coded scan data until the next unescaped marker.
      let scanBytes = 0;
      let foundNextMarker = false;
      while (offset < buf.length) {
        if (buf[offset] !== 0xff) {
          offset += 1;
          scanBytes += 1;
          continue;
        }
        let next = offset + 1;
        while (next < buf.length && buf[next] === 0xff) next += 1;
        if (next >= buf.length) {
          return { ok: false, code: 'truncated', detail: 'truncated JPEG scan data' };
        }
        const code = buf[next];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
          scanBytes += next - offset + 1;
          offset = next + 1;
          continue;
        }
        // Leave offset pointing at the 0xFF preceding the next marker.
        offset = next - 1;
        foundNextMarker = true;
        break;
      }

      if (!foundNextMarker) {
        return { ok: false, code: 'truncated', detail: 'missing end-of-image marker' };
      }
      if (scanBytes === 0) {
        return { ok: false, code: 'corrupt', detail: 'empty JPEG scan data' };
      }
      continue;
    }

    offset += segLen;
  }

  if (!hasSof) {
    return { ok: false, code: 'corrupt', detail: 'missing JPEG frame header' };
  }
  if (!hasSos) {
    return { ok: false, code: 'corrupt', detail: 'missing JPEG scan data' };
  }
  if (!hasEoi) {
    return { ok: false, code: 'truncated', detail: 'missing end-of-image marker' };
  }
  if (pendingDnl || height < 1) {
    return { ok: false, code: 'corrupt', detail: 'invalid JPEG dimensions' };
  }
  const finalDimError = checkDimensionsAndPixels(width, height, 'JPEG');
  if (finalDimError) return finalDimError;

  return { ok: true, width, height };
};

// ---------------------------------------------------------------------------
// WebP structural validation (RIFF padding, VP8, VP8L, VP8X, ALPH, ANMF)
// ---------------------------------------------------------------------------

const validateVp8Chunk = (buf, dataStart, chunkSize) => {
  if (chunkSize < 11) {
    return { ok: false, code: 'truncated', detail: 'truncated WebP VP8 frame header' };
  }
  const frameTag = buf[dataStart] | (buf[dataStart + 1] << 8) | (buf[dataStart + 2] << 16);
  const isKeyframe = (frameTag & 1) === 0;
  const version = (frameTag >> 1) & 0x7;
  const firstPartSize = (frameTag >> 5) & 0x7ffff;
  const validStartCode =
    buf[dataStart + 3] === 0x9d &&
    buf[dataStart + 4] === 0x01 &&
    buf[dataStart + 5] === 0x2a;
  if (!isKeyframe || version > 3 || !validStartCode) {
    return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8 frame header' };
  }
  if (firstPartSize === 0 || 10 + firstPartSize > chunkSize) {
    return { ok: false, code: 'truncated', detail: 'invalid or truncated WebP VP8 partition' };
  }
  const w = buf.readUInt16LE(dataStart + 6) & 0x3fff;
  const h = buf.readUInt16LE(dataStart + 8) & 0x3fff;
  const dimError = checkDimensionsAndPixels(w, h, 'WebP VP8');
  if (dimError) return dimError;
  return { ok: true, width: w, height: h };
};

// Minimal LSB-first bit reader for VP8L header sanity checks.
const createLsbBitReader = (buf, start, end) => {
  let bytePos = start;
  let bitBuf = 0;
  let bitCount = 0;
  return {
    read(n) {
      while (bitCount < n) {
        if (bytePos >= end) return -1;
        bitBuf |= buf[bytePos++] << bitCount;
        bitCount += 8;
      }
      const val = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCount -= n;
      return val;
    },
    remainingBits() {
      return (end - bytePos) * 8 + bitCount;
    },
  };
};

const validateVp8lChunk = (buf, dataStart, chunkSize) => {
  if (chunkSize < 6) {
    return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L header' };
  }
  if (buf[dataStart] !== 0x2f) {
    return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8L signature' };
  }
  const bits = buf.readUInt32LE(dataStart + 1);
  const version = (bits >>> 29) & 0x7;
  if (version !== 0) {
    return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8L version' };
  }
  const w = (bits & 0x3fff) + 1;
  const h = ((bits >>> 14) & 0x3fff) + 1;
  const dimError = checkDimensionsAndPixels(w, h, 'WebP VP8L');
  if (dimError) return dimError;

  // Inspect the VP8L bitstream header (transforms, color cache, and initial
  // Huffman prefix-code framing when no sub-image transform precedes it) so
  // zero-filled or truncated fake payloads are rejected.
  const reader = createLsbBitReader(buf, dataStart + 5, dataStart + chunkSize);
  const seenTransforms = new Set();
  let stoppedAtSubImageTransform = false;

  while (true) {
    const hasTransform = reader.read(1);
    if (hasTransform < 0) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L bitstream' };
    }
    if (hasTransform === 0) break;

    const transformType = reader.read(2);
    if (transformType < 0) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L transform header' };
    }
    if (seenTransforms.has(transformType)) {
      return { ok: false, code: 'corrupt', detail: 'duplicate WebP VP8L transform' };
    }
    seenTransforms.add(transformType);

    if (transformType === 2) {
      // SubtractGreen takes no extra header bits; continue transform loop.
      continue;
    }
    if (transformType === 0 || transformType === 1) {
      // Predictor / Color transform: 3-bit size_bits followed by a sub-image.
      const sizeBits = reader.read(3);
      if (sizeBits < 0 || reader.remainingBits() < 16) {
        return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L transform data' };
      }
      stoppedAtSubImageTransform = true;
      break;
    }
    // transformType === 3 (ColorIndexing): 8-bit color_table_size - 1 + sub-image.
    const tableSizeMinusOne = reader.read(8);
    if (tableSizeMinusOne < 0 || reader.remainingBits() < 16) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L color table' };
    }
    stoppedAtSubImageTransform = true;
    break;
  }

  if (!stoppedAtSubImageTransform) {
    const useColorCache = reader.read(1);
    if (useColorCache < 0) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L color cache header' };
    }
    if (useColorCache === 1) {
      const colorCacheBits = reader.read(4);
      if (colorCacheBits < 1 || colorCacheBits > 11) {
        return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8L color cache bits' };
      }
    }
    const useMetaPrefix = reader.read(1);
    if (useMetaPrefix < 0) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L prefix header' };
    }
    if (useMetaPrefix === 0) {
      // First Huffman prefix code of the 5-tree group must be well-formed.
      const isSimple = reader.read(1);
      if (isSimple < 0) {
        return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L Huffman header' };
      }
      if (isSimple === 1) {
        const numSymbolsMinusOne = reader.read(1);
        const isFirst8Bits = reader.read(1);
        if (numSymbolsMinusOne < 0 || isFirst8Bits < 0) {
          return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L simple Huffman code' };
        }
        const firstSym = reader.read(isFirst8Bits ? 8 : 1);
        if (firstSym < 0) {
          return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L simple Huffman code' };
        }
        if (numSymbolsMinusOne === 1 && reader.read(8) < 0) {
          return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L simple Huffman code' };
        }
        // Remaining 4 prefix codes require at least 16 bits.
        if (reader.remainingBits() < 16) {
          return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L prefix codes' };
        }
      } else {
        const numCodeLengthCodesMinus4 = reader.read(4);
        if (numCodeLengthCodesMinus4 < 0) {
          return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L Huffman table' };
        }
        const numCodeLengthCodes = numCodeLengthCodesMinus4 + 4;
        if (numCodeLengthCodes > 19) {
          return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8L Huffman table size' };
        }
        let nonZeroCodeLengths = 0;
        for (let i = 0; i < numCodeLengthCodes; i += 1) {
          const cl = reader.read(3);
          if (cl < 0) {
            return { ok: false, code: 'truncated', detail: 'truncated WebP VP8L Huffman table' };
          }
          if (cl > 0) nonZeroCodeLengths += 1;
        }
        if (nonZeroCodeLengths === 0) {
          return { ok: false, code: 'corrupt', detail: 'empty WebP VP8L Huffman code-length table' };
        }
      }
    }
  }

  return { ok: true, width: w, height: h };
};

const validateWebpAlphaChunk = (buf, dataStart, chunkSize, width, height) => {
  if (chunkSize < 1) {
    return { ok: false, code: 'truncated', detail: 'empty WebP ALPH chunk' };
  }
  const compression = buf[dataStart] & 0x03;
  if (compression !== 0 && compression !== 1) {
    return { ok: false, code: 'corrupt', detail: 'invalid WebP ALPH compression method' };
  }
  if (compression === 0 && width > 0 && height > 0 && chunkSize - 1 < width * height) {
    return { ok: false, code: 'truncated', detail: 'truncated uncompressed WebP ALPH data' };
  }
  if (compression === 1 && chunkSize < 2) {
    return { ok: false, code: 'truncated', detail: 'truncated compressed WebP ALPH data' };
  }
  return { ok: true };
};

const validateWebpAnmfChunk = (buf, dataStart, chunkSize) => {
  if (chunkSize <= 16) {
    return { ok: false, code: 'truncated', detail: 'truncated WebP animation frame' };
  }
  const frameW = 1 + (buf[dataStart + 6] | (buf[dataStart + 7] << 8) | (buf[dataStart + 8] << 16));
  const frameH = 1 + (buf[dataStart + 9] | (buf[dataStart + 10] << 8) | (buf[dataStart + 11] << 16));
  const dimError = checkDimensionsAndPixels(frameW, frameH, 'WebP ANMF');
  if (dimError) return dimError;

  let subOffset = dataStart + 16;
  const subEnd = dataStart + chunkSize;
  let hasFrameBitstream = false;

  while (subOffset < subEnd) {
    if (subOffset + 8 > subEnd) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP ANMF sub-chunk header' };
    }
    const subFourCC = buf.toString('ascii', subOffset, subOffset + 4);
    const subSize = buf.readUInt32LE(subOffset + 4);
    const subDataStart = subOffset + 8;
    const subPaddedEnd = subDataStart + subSize + (subSize & 1);
    if (subDataStart + subSize > subEnd || subPaddedEnd > subEnd) {
      return { ok: false, code: 'truncated', detail: `truncated WebP ANMF ${subFourCC.trim() || 'data'} sub-chunk` };
    }

    if (subFourCC === 'VP8 ') {
      const vp8 = validateVp8Chunk(buf, subDataStart, subSize);
      if (!vp8.ok) return vp8;
      hasFrameBitstream = true;
    } else if (subFourCC === 'VP8L') {
      const vp8l = validateVp8lChunk(buf, subDataStart, subSize);
      if (!vp8l.ok) return vp8l;
      hasFrameBitstream = true;
    } else if (subFourCC === 'ALPH') {
      const alph = validateWebpAlphaChunk(buf, subDataStart, subSize, frameW, frameH);
      if (!alph.ok) return alph;
    }

    subOffset = subPaddedEnd;
  }

  if (!hasFrameBitstream) {
    return { ok: false, code: 'corrupt', detail: 'missing VP8/VP8L bitstream inside WebP ANMF frame' };
  }
  return { ok: true, width: frameW, height: frameH };
};

const validateWebp = (buf) => {
  if (buf.length < 12) {
    return { ok: false, code: 'truncated', detail: 'truncated WebP header' };
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 12) {
    return { ok: false, code: 'truncated', detail: 'incomplete WebP RIFF container' };
  }
  const riffEnd = 8 + riffSize;
  if (riffEnd > buf.length) {
    return { ok: false, code: 'truncated', detail: 'truncated WebP RIFF payload' };
  }

  let offset = 12;
  let hasVp8x = false;
  let hasBitstream = false;
  let width = 0;
  let height = 0;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      return { ok: false, code: 'truncated', detail: 'truncated WebP chunk header' };
    }
    const fourCC = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const paddedEnd = dataStart + chunkSize + (chunkSize & 1);
    if (dataStart + chunkSize > riffEnd || paddedEnd > riffEnd) {
      return { ok: false, code: 'truncated', detail: `truncated WebP ${fourCC.trim() || 'data'} chunk` };
    }

    if (fourCC === 'VP8 ') {
      const vp8 = validateVp8Chunk(buf, dataStart, chunkSize);
      if (!vp8.ok) return vp8;
      hasBitstream = true;
      if (!width) {
        width = vp8.width;
        height = vp8.height;
      }
    } else if (fourCC === 'VP8L') {
      const vp8l = validateVp8lChunk(buf, dataStart, chunkSize);
      if (!vp8l.ok) return vp8l;
      hasBitstream = true;
      if (!width) {
        width = vp8l.width;
        height = vp8l.height;
      }
    } else if (fourCC === 'VP8X') {
      if (chunkSize !== 10) {
        return { ok: false, code: 'corrupt', detail: 'invalid WebP VP8X header length' };
      }
      const w = 1 + (buf[dataStart + 4] | (buf[dataStart + 5] << 8) | (buf[dataStart + 6] << 16));
      const h = 1 + (buf[dataStart + 7] | (buf[dataStart + 8] << 8) | (buf[dataStart + 9] << 16));
      const dimError = checkDimensionsAndPixels(w, h, 'WebP VP8X');
      if (dimError) return dimError;
      hasVp8x = true;
      width = w;
      height = h;
    } else if (fourCC === 'ALPH') {
      const alph = validateWebpAlphaChunk(buf, dataStart, chunkSize, width, height);
      if (!alph.ok) return alph;
    } else if (fourCC === 'ANMF') {
      const anmf = validateWebpAnmfChunk(buf, dataStart, chunkSize);
      if (!anmf.ok) return anmf;
      hasBitstream = true;
      if (!width) {
        width = anmf.width;
        height = anmf.height;
      }
    }

    offset = paddedEnd;
  }

  if (!hasBitstream) {
    if (hasVp8x) {
      return { ok: false, code: 'truncated', detail: 'missing WebP image bitstream chunk' };
    }
    return { ok: false, code: 'corrupt', detail: 'missing WebP VP8/VP8L/VP8X chunk' };
  }
  const dimError = checkDimensionsAndPixels(width, height, 'WebP');
  if (dimError) return dimError;

  return { ok: true, width, height };
};

// ---------------------------------------------------------------------------
// GIF structural + bounded LZW stream validation
// ---------------------------------------------------------------------------

const skipGifSubBlocks = (buf, startOffset) => {
  let pos = startOffset;
  let dataBytes = 0;
  while (pos < buf.length) {
    const size = buf[pos++];
    if (size === 0) return { nextOffset: pos, dataBytes };
    if (pos + size > buf.length) return null;
    pos += size;
    dataBytes += size;
  }
  return null;
};

/**
 * Bounded GIF LZW stream validator: walks LZW codes directly across the
 * sub-blocks using only a fixed 4096-entry length table (16 KiB) without
 * allocating a pixel buffer. Rejects invalid codes and streams that terminate
 * with fewer pixels than declared in the image descriptor.
 */
const validateGifLzwSubBlocks = (buf, startOffset, minCodeSize, expectedPixels) => {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const entryLen = new Uint32Array(4096);
  for (let i = 0; i < clearCode; i += 1) {
    entryLen[i] = 1;
  }

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let prevCode = -1;
  let decodedPixels = 0;
  let foundEoi = false;

  let pos = startOffset;
  let dataBytes = 0;
  let bitBuf = 0;
  let bitCount = 0;

  while (pos < buf.length) {
    const blockSize = buf[pos++];
    if (blockSize === 0) {
      if (dataBytes === 0) {
        return { ok: false, code: 'corrupt', detail: 'empty GIF image data' };
      }
      if (decodedPixels < expectedPixels) {
        return {
          ok: false,
          code: 'truncated',
          detail: 'incomplete GIF LZW image data',
        };
      }
      return { ok: true, nextOffset: pos, dataBytes };
    }
    if (pos + blockSize > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated GIF image sub-blocks' };
    }
    dataBytes += blockSize;

    const blockEnd = pos + blockSize;
    if (!foundEoi) {
      for (let i = pos; i < blockEnd; i += 1) {
        bitBuf |= buf[i] << bitCount;
        bitCount += 8;

        while (bitCount >= codeSize) {
          const code = bitBuf & ((1 << codeSize) - 1);
          bitBuf >>>= codeSize;
          bitCount -= codeSize;

          if (code === clearCode) {
            codeSize = minCodeSize + 1;
            nextCode = eoiCode + 1;
            prevCode = -1;
            continue;
          }
          if (code === eoiCode) {
            foundEoi = true;
            break;
          }
          if (prevCode === -1) {
            if (code >= clearCode) {
              return { ok: false, code: 'corrupt', detail: 'corrupt GIF LZW initial code' };
            }
            decodedPixels += 1;
            prevCode = code;
            continue;
          }

          let emitted;
          if (code < nextCode) {
            emitted = entryLen[code];
            if (nextCode < 4096) {
              entryLen[nextCode] = entryLen[prevCode] + 1;
              nextCode += 1;
            }
          } else if (code === nextCode && nextCode < 4096) {
            emitted = entryLen[prevCode] + 1;
            entryLen[nextCode] = emitted;
            nextCode += 1;
          } else {
            return { ok: false, code: 'corrupt', detail: 'corrupt GIF LZW bitstream' };
          }

          decodedPixels += emitted;
          if (nextCode === 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
          prevCode = code;
        }
        if (foundEoi) break;
      }
    }
    pos = blockEnd;
  }

  return { ok: false, code: 'truncated', detail: 'truncated GIF image sub-blocks' };
};

const validateGif = (buf) => {
  if (buf.length < 13) {
    return { ok: false, code: 'truncated', detail: 'truncated GIF header' };
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const dimError = checkDimensionsAndPixels(width, height, 'GIF');
  if (dimError) return dimError;

  const packed = buf[10];
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + gctSize > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated GIF global color table' };
    }
    offset += gctSize;
  }

  let hasImage = false;
  let hasTrailer = false;
  let cumulativeValidatedPixels = 0;

  while (offset < buf.length) {
    const introducer = buf[offset++];
    if (introducer === 0x3b) {
      hasTrailer = true;
      break;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > buf.length) {
        return { ok: false, code: 'truncated', detail: 'truncated GIF image descriptor' };
      }
      const imgWidth = buf.readUInt16LE(offset + 4);
      const imgHeight = buf.readUInt16LE(offset + 6);
      const imgPacked = buf[offset + 8];
      const frameDimError = checkDimensionsAndPixels(imgWidth, imgHeight, 'GIF frame');
      if (frameDimError) return frameDimError;
      offset += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset + lctSize > buf.length) {
          return { ok: false, code: 'truncated', detail: 'truncated GIF local color table' };
        }
        offset += lctSize;
      }
      if (offset >= buf.length) {
        return { ok: false, code: 'truncated', detail: 'truncated GIF image data' };
      }
      const lzwMinCodeSize = buf[offset++];
      if (lzwMinCodeSize < 2 || lzwMinCodeSize > 8) {
        return { ok: false, code: 'corrupt', detail: 'invalid GIF LZW code size' };
      }

      const framePixels = imgWidth * imgHeight;
      if (cumulativeValidatedPixels + framePixels <= MAX_GIF_CUMULATIVE_LZW_PIXELS) {
        const lzw = validateGifLzwSubBlocks(buf, offset, lzwMinCodeSize, framePixels);
        if (!lzw.ok) return lzw;
        offset = lzw.nextOffset;
        cumulativeValidatedPixels += framePixels;
      } else {
        const sub = skipGifSubBlocks(buf, offset);
        if (!sub) {
          return { ok: false, code: 'truncated', detail: 'truncated GIF image sub-blocks' };
        }
        if (sub.dataBytes <= 0) {
          return { ok: false, code: 'corrupt', detail: 'empty GIF image data' };
        }
        offset = sub.nextOffset;
      }
      hasImage = true;
      continue;
    }
    if (introducer === 0x21) {
      if (offset >= buf.length) {
        return { ok: false, code: 'truncated', detail: 'truncated GIF extension block' };
      }
      offset += 1; // extension label
      const sub = skipGifSubBlocks(buf, offset);
      if (!sub) {
        return { ok: false, code: 'truncated', detail: 'truncated GIF extension sub-blocks' };
      }
      offset = sub.nextOffset;
      continue;
    }
    if (introducer === 0x00 && hasImage) {
      // Tolerate stray zero padding after valid image blocks before trailer.
      continue;
    }
    return { ok: false, code: 'corrupt', detail: 'invalid GIF block structure' };
  }

  if (!hasImage) {
    return { ok: false, code: 'truncated', detail: 'missing GIF image frame' };
  }
  if (!hasTrailer) {
    return { ok: false, code: 'truncated', detail: 'missing GIF trailer' };
  }

  return { ok: true, width, height };
};

// ---------------------------------------------------------------------------
// BMP structural + palette + RLE8/RLE4 validation
// ---------------------------------------------------------------------------

const validateBmpRleStream = (buf, startOffset, endOffset, width, height, isRle4) => {
  let pos = startOffset;
  let x = 0;
  let y = 0;
  let foundEob = false;

  while (pos < endOffset) {
    if (pos + 2 > endOffset) {
      return { ok: false, code: 'truncated', detail: 'truncated BMP RLE stream' };
    }
    const count = buf[pos++];
    const val = buf[pos++];

    if (count > 0) {
      x += count;
    } else if (val === 0x00) {
      // End of line
      x = 0;
      y += 1;
    } else if (val === 0x01) {
      // End of bitmap
      foundEob = true;
      break;
    } else if (val === 0x02) {
      // Delta offset (dx, dy)
      if (pos + 2 > endOffset) {
        return { ok: false, code: 'truncated', detail: 'truncated BMP RLE delta escape' };
      }
      x += buf[pos++];
      y += buf[pos++];
    } else {
      // Absolute mode: val literal pixels, padded to an even byte boundary.
      const rawBytes = isRle4 ? (val + 1) >> 1 : val;
      const paddedBytes = rawBytes + (rawBytes & 1);
      if (pos + paddedBytes > endOffset) {
        return { ok: false, code: 'truncated', detail: 'truncated BMP RLE absolute run' };
      }
      pos += paddedBytes;
      x += val;
    }

    if (x > width + 1 || y > height) {
      return { ok: false, code: 'corrupt', detail: 'BMP RLE coordinates exceed image dimensions' };
    }
  }

  if (!foundEob) {
    return { ok: false, code: 'truncated', detail: 'truncated BMP RLE stream (missing end-of-bitmap)' };
  }
  return { ok: true };
};

const validateBmp = (buf) => {
  if (buf.length < 26) {
    return { ok: false, code: 'truncated', detail: 'truncated BMP header' };
  }
  const declaredFileSize = buf.readUInt32LE(2);
  const pixelOffset = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);

  if (dibSize < 12) {
    return { ok: false, code: 'corrupt', detail: 'invalid BMP DIB header size' };
  }
  if (14 + dibSize > buf.length) {
    return { ok: false, code: 'truncated', detail: 'truncated BMP DIB header' };
  }

  let width = 0;
  let height = 0;
  let rawHeight = 0;
  let planes = 0;
  let bpp = 0;
  let compression = 0;
  let clrUsed = 0;

  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
    rawHeight = height;
    planes = buf.readUInt16LE(22);
    bpp = buf.readUInt16LE(24);
    compression = 0;
  } else if (dibSize >= 40) {
    if (buf.length < 54) {
      return { ok: false, code: 'truncated', detail: 'truncated BMP info header' };
    }
    width = buf.readInt32LE(18);
    rawHeight = buf.readInt32LE(22);
    height = rawHeight === -2147483648 ? 0 : Math.abs(rawHeight);
    planes = buf.readUInt16LE(26);
    bpp = buf.readUInt16LE(28);
    compression = buf.readUInt32LE(30);
    clrUsed = buf.readUInt32LE(46);
  } else {
    return { ok: false, code: 'corrupt', detail: 'unsupported BMP DIB header size' };
  }

  const dimError = checkDimensionsAndPixels(width, height, 'BMP');
  if (dimError) return dimError;

  const validBppSet = dibSize === 12 ? BMP_CORE_VALID_BPP : BMP_VALID_BPP;
  if (planes !== 1 || !validBppSet.has(bpp)) {
    return { ok: false, code: 'corrupt', detail: 'invalid BMP color plane or bit depth' };
  }

  // Validate compression vs bit depth combinations.
  if (compression === 0) {
    // BI_RGB: valid for any supported bit depth.
  } else if (compression === 1) {
    // BI_RLE8: requires 8bpp and bottom-up orientation.
    if (bpp !== 8 || rawHeight < 0) {
      return { ok: false, code: 'corrupt', detail: 'invalid BMP RLE8 header parameters' };
    }
  } else if (compression === 2) {
    // BI_RLE4: requires 4bpp and bottom-up orientation.
    if (bpp !== 4 || rawHeight < 0) {
      return { ok: false, code: 'corrupt', detail: 'invalid BMP RLE4 header parameters' };
    }
  } else if (compression === 3 || compression === 6) {
    // BI_BITFIELDS (3) / BI_ALPHABITFIELDS (6): require 16bpp or 32bpp.
    if (bpp !== 16 && bpp !== 32) {
      return { ok: false, code: 'corrupt', detail: 'invalid BMP BITFIELDS bit depth' };
    }
  } else {
    return { ok: false, code: 'corrupt', detail: 'unsupported BMP compression mode' };
  }

  // Validate bitfield masks & color table extents fit before pixelOffset.
  let extraHeaderBytes = 0;
  if (dibSize === 40 && compression === 3) {
    extraHeaderBytes += 12; // 3 x uint32 RGB masks
  } else if (dibSize === 40 && compression === 6) {
    extraHeaderBytes += 16; // 4 x uint32 RGBA masks
  }

  let requiredPaletteBytes = 0;
  if (bpp <= 8) {
    const maxPaletteEntries = 1 << bpp;
    if (dibSize === 12) {
      requiredPaletteBytes = maxPaletteEntries * 3;
    } else {
      if (clrUsed > maxPaletteEntries) {
        return { ok: false, code: 'corrupt', detail: 'invalid BMP palette entry count' };
      }
      const entries = clrUsed > 0 ? clrUsed : maxPaletteEntries;
      requiredPaletteBytes = entries * 4;
    }
  }

  const minPixelOffset = 14 + dibSize + extraHeaderBytes + requiredPaletteBytes;
  if (pixelOffset < minPixelOffset) {
    return { ok: false, code: 'corrupt', detail: 'BMP color table or masks exceed pixel offset' };
  }
  if (pixelOffset >= buf.length) {
    return { ok: false, code: 'truncated', detail: 'BMP pixel data offset exceeds file size' };
  }
  if (declaredFileSize > 0 && declaredFileSize > buf.length) {
    return { ok: false, code: 'truncated', detail: 'BMP file is smaller than declared header size' };
  }

  if (compression === 0 || compression === 3 || compression === 6) {
    const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
    const expectedPixelBytes = rowStride * height;
    if (pixelOffset + expectedPixelBytes > buf.length) {
      return { ok: false, code: 'truncated', detail: 'truncated BMP pixel data' };
    }
  } else if (compression === 1 || compression === 2) {
    const streamEnd =
      declaredFileSize > pixelOffset && declaredFileSize <= buf.length
        ? declaredFileSize
        : buf.length;
    const rle = validateBmpRleStream(buf, pixelOffset, streamEnd, width, height, compression === 2);
    if (!rle.ok) return rle;
  }

  return { ok: true, width, height };
};

const STRUCTURAL_VALIDATORS = {
  'image/png': validatePng,
  'image/jpeg': validateJpeg,
  'image/webp': validateWebp,
  'image/gif': validateGif,
  'image/bmp': validateBmp,
};

// ---------------------------------------------------------------------------
// Content-hash memoization (prevents triple decode across save -> preflight -> driver)
// ---------------------------------------------------------------------------

const VALIDATION_CACHE_MAX_ENTRIES = 64;
const structuralCache = new Map();
const nativeDecodeCache = new Map();
const nativeImageIds = new WeakMap();
let nextNativeImageId = 1;

const cacheSet = (map, key, value) => {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > VALIDATION_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
};

const hashBuffer = (buf) => crypto.createHash('sha256').update(buf).digest('base64');

const getNativeImageId = (ni) => {
  let id = nativeImageIds.get(ni);
  if (!id) {
    id = nextNativeImageId++;
    nativeImageIds.set(ni, id);
  }
  return id;
};

let cachedNativeImage;
const loadElectronNativeImage = async () => {
  if (cachedNativeImage !== undefined) return cachedNativeImage;
  if (!process.versions?.electron) {
    cachedNativeImage = null;
    return null;
  }
  try {
    const electron = await import('electron');
    const ni = electron?.nativeImage ?? electron?.default?.nativeImage ?? null;
    cachedNativeImage = ni && typeof ni.createFromBuffer === 'function' ? ni : null;
  } catch {
    cachedNativeImage = null;
  }
  return cachedNativeImage;
};

const evaluateStructural = (buf, skipCache = false) => {
  const hash = !skipCache ? hashBuffer(buf) : null;
  if (hash && structuralCache.has(hash)) {
    const hit = structuralCache.get(hash);
    return { intrinsic: hit, hash };
  }

  const detectedMimeType = detectImageMimeType(buf);
  let intrinsic;
  if (!detectedMimeType) {
    intrinsic = {
      ok: false,
      code: 'unrecognized_format',
      detail: 'unrecognized or corrupt image header',
      detectedMimeType: null,
    };
  } else {
    const validator = STRUCTURAL_VALIDATORS[detectedMimeType];
    const structural = validator(buf);
    intrinsic = structural.ok
      ? {
          ok: true,
          detectedMimeType,
          width: structural.width,
          height: structural.height,
        }
      : {
          ok: false,
          code: structural.code,
          detail: structural.detail,
          detectedMimeType,
        };
  }

  if (hash) {
    cacheSet(structuralCache, hash, intrinsic);
  }
  return { intrinsic, hash };
};

const finalizeValidationResult = (intrinsic, { fileName, declaredMimeType, allowedMimeTypes, strictMimeMatch }) => {
  if (!intrinsic.ok) {
    return makeFailure({
      fileName,
      code: intrinsic.code,
      detail: intrinsic.detail,
      detectedMimeType: intrinsic.detectedMimeType,
      declaredMimeType,
    });
  }

  const detectedMimeType = intrinsic.detectedMimeType;
  const allowedSet =
    allowedMimeTypes instanceof Set
      ? allowedMimeTypes
      : Array.isArray(allowedMimeTypes)
        ? new Set(allowedMimeTypes.map(normalizeImageMimeType))
        : null;

  if (allowedSet && !allowedSet.has(detectedMimeType)) {
    return makeFailure({
      fileName,
      code: 'unsupported_format',
      detail: `${formatLabel(detectedMimeType)} is not supported by this provider`,
      detectedMimeType,
      declaredMimeType,
    });
  }

  const mimeMismatch = Boolean(declaredMimeType && declaredMimeType !== detectedMimeType);
  if (mimeMismatch && strictMimeMatch === true) {
    return makeFailure({
      fileName,
      code: 'mime_mismatch',
      detail: `expected ${formatLabel(declaredMimeType)}, got ${formatLabel(detectedMimeType)}`,
      detectedMimeType,
      declaredMimeType,
    });
  }

  return {
    ok: true,
    mimeType: detectedMimeType,
    detectedMimeType,
    declaredMimeType,
    mimeMismatch,
    width: intrinsic.width,
    height: intrinsic.height,
    fileName,
  };
};

// ---------------------------------------------------------------------------
// Public validation entrypoints
// ---------------------------------------------------------------------------

/**
 * Pure synchronous structural & magic-byte image validation (zero native/Electron deps).
 *
 * When a valid supported image has a mismatched declared MIME/extension (for
 * example, a real JPEG saved with a `.png` extension), this returns `ok: true`
 * with `mimeType` normalized to the actual detected MIME type and
 * `mimeMismatch: true` (unless `strictMimeMatch: true` or the detected format
 * is excluded by `allowedMimeTypes`). Disguised non-image payloads (e.g. text,
 * HTML, JSON, PDF renamed to `.png`) are always rejected.
 */
export const validateImageBufferSync = (input, options = {}) => {
  const fileName = safeFileName(options.fileName, options.filePath);
  const rawDeclared = normalizeImageMimeType(options.mimeType);
  const declaredMimeType = !isGenericMime(rawDeclared) ? rawDeclared : null;

  const buf = toBuffer(input);
  if (!buf || buf.length === 0) {
    return makeFailure({
      fileName,
      code: 'empty',
      detail: 'empty file (0 bytes)',
      declaredMimeType,
    });
  }

  const { intrinsic } = evaluateStructural(buf, options.skipCache === true);
  return finalizeValidationResult(intrinsic, {
    fileName,
    declaredMimeType,
    allowedMimeTypes: options.allowedMimeTypes,
    strictMimeMatch: options.strictMimeMatch,
  });
};

/**
 * Async image buffer validation: runs structural validation (including PNG
 * CRC-32 + bounded IDAT zlib inflate, WebP RIFF/ANMF, GIF LZW, BMP palette/RLE)
 * and, when executing inside Electron main process within the synchronous pixel
 * budget (`MAX_NATIVE_DECODE_PIXELS`), also verifies `nativeImage.createFromBuffer`
 * for PNG and JPEG. Results are memoized by buffer SHA-256 so save -> pre-flight
 * -> driver serialization does not decode the same buffer multiple times.
 */
export const validateImageBuffer = async (input, options = {}) => {
  const fileName = safeFileName(options.fileName, options.filePath);
  const rawDeclared = normalizeImageMimeType(options.mimeType);
  const declaredMimeType = !isGenericMime(rawDeclared) ? rawDeclared : null;

  const buf = toBuffer(input);
  if (!buf || buf.length === 0) {
    return makeFailure({
      fileName,
      code: 'empty',
      detail: 'empty file (0 bytes)',
      declaredMimeType,
    });
  }

  const skipCache = options.skipCache === true;
  const { intrinsic, hash } = evaluateStructural(buf, skipCache);
  const result = finalizeValidationResult(intrinsic, {
    fileName,
    declaredMimeType,
    allowedMimeTypes: options.allowedMimeTypes,
    strictMimeMatch: options.strictMimeMatch,
  });
  if (!result.ok) return result;

  const useNativeImage = options.useNativeImage !== false;
  const pixelCount = result.width * result.height;
  // Electron's nativeImage reliably decodes PNG and JPEG across platforms;
  // WebP/GIF/BMP support varies and can return empty NativeImage on valid files.
  // Enforce MAX_NATIVE_DECODE_PIXELS so large images never allocate hundreds of
  // megabytes of RGBA synchronously on the Electron main thread.
  if (
    useNativeImage &&
    pixelCount <= MAX_NATIVE_DECODE_PIXELS &&
    (result.detectedMimeType === 'image/png' || result.detectedMimeType === 'image/jpeg')
  ) {
    const ni = options.nativeImage ?? (await loadElectronNativeImage());
    if (ni && typeof ni.createFromBuffer === 'function') {
      const nativeCacheKey = hash ? `${hash}:${getNativeImageId(ni)}` : null;
      let outcome = nativeCacheKey ? nativeDecodeCache.get(nativeCacheKey) : undefined;
      if (outcome === undefined) {
        let decoded = null;
        let threw = false;
        try {
          decoded = ni.createFromBuffer(buf);
        } catch {
          // Headless Linux / display-less environment: fall back to structural check.
          threw = true;
        }
        if (threw || !decoded) {
          outcome = 'fallback';
        } else {
          try {
            const isEmpty = typeof decoded.isEmpty === 'function' ? decoded.isEmpty() : false;
            const size = typeof decoded.getSize === 'function' ? decoded.getSize() : null;
            outcome = isEmpty || (size && (size.width <= 0 || size.height <= 0)) ? 'failed' : 'ok';
          } catch {
            outcome = 'fallback';
          }
        }
        if (nativeCacheKey && outcome !== 'fallback') {
          cacheSet(nativeDecodeCache, nativeCacheKey, outcome);
        }
      }
      if (outcome === 'failed') {
        return makeFailure({
          fileName: result.fileName,
          code: 'decode_failed',
          detail: 'image pixel data failed to decode',
          detectedMimeType: result.detectedMimeType,
          declaredMimeType: result.declaredMimeType,
        });
      }
    }
  }

  return result;
};

export const assertValidImageBufferSync = (input, options = {}) => {
  const result = validateImageBufferSync(input, options);
  if (!result.ok) {
    throw new ImageValidationError(result.message, result);
  }
  return result;
};

export const assertValidImageBuffer = async (input, options = {}) => {
  const result = await validateImageBuffer(input, options);
  if (!result.ok) {
    throw new ImageValidationError(result.message, result);
  }
  return result;
};

/**
 * Validate a single image file on disk using a single-open bounded read
 * (no stat->readFile TOCTOU window, never reads more than `maxBytes + 1`).
 *
 * - Missing/unreadable files return `{ ok: true, skipped: true }` unless
 *   `requireExists: true`, in which case a basename-only `unreadable` failure
 *   is returned (or thrown via `validateAttachmentImages`).
 * - Oversized files (`> maxBytes`) return `{ ok: true, skipped: true }` when
 *   `rejectOversize` is falsy (e.g. ACP path-only fallback) or a structured
 *   `too_large` failure when `rejectOversize: true` (Claude/Codex/bots).
 */
export const validateImageFile = async (filePath, options = {}) => {
  const fileName = safeFileName(options.fileName, filePath);
  const rawDeclared = normalizeImageMimeType(options.mimeType);
  const declaredMimeType = !isGenericMime(rawDeclared) ? rawDeclared : null;
  const maxBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES;

  const read = await readBoundedFile(filePath, maxBytes);
  if (!read.ok) {
    if (read.reason === 'exceeds_max_bytes') {
      if (options.rejectOversize === true) {
        return makeFailure({
          fileName,
          code: 'too_large',
          detail: `exceeds maximum size of ${formatMegabytes(maxBytes)}`,
          declaredMimeType,
          maxBytes,
        });
      }
      return { ok: true, skipped: true, reason: 'exceeds_max_bytes' };
    }
    if (read.reason === 'not_a_file') {
      if (options.requireExists === true) {
        return makeFailure({
          fileName,
          code: 'unreadable',
          detail: 'not a regular file',
          declaredMimeType,
        });
      }
      return { ok: true, skipped: true, reason: 'not_a_file' };
    }
    if (options.requireExists === true) {
      return makeFailure({
        fileName,
        code: 'unreadable',
        detail: 'file could not be read',
        declaredMimeType,
      });
    }
    return { ok: true, skipped: true, reason: 'unreadable' };
  }

  const validated = await validateImageBuffer(read.buffer, { ...options, fileName, filePath });
  if (validated.ok && options.retainBuffer === true) {
    return { ...validated, buffer: read.buffer };
  }
  return validated;
};

/**
 * Builds a short-lived lookup map from `validateAttachmentImages(..., { retainBuffer: true })`
 * results so prompt builders can reuse already-read, already-validated buffers
 * without reading from disk or decoding images a second time.
 */
export const buildValidatedImageCache = (results) => {
  const cache = new Map();
  for (const entry of Array.isArray(results) ? results : []) {
    if (
      entry &&
      entry.ok &&
      typeof entry.path === 'string' &&
      Buffer.isBuffer(entry.buffer) &&
      typeof entry.mimeType === 'string'
    ) {
      cache.set(entry.path, { buffer: entry.buffer, mimeType: entry.mimeType });
    }
  }
  return cache;
};

/**
 * Pre-flight validation for all raster image attachments in a turn or steer.
 * Throws ImageValidationError on the first invalid image before any provider
 * subprocess or persistent session is touched.
 *
 * When `nativeImageMimeTypes` is supplied (e.g. Claude/Codex exclude BMP),
 * attachments whose resolved MIME type is a native image candidate are checked
 * against `nativeImageMimeTypes` (and `rejectOversize`), while other valid
 * raster formats such as `.bmp` are still validated for raster integrity
 * (rejecting corrupt/truncated `.bmp`) without rejecting valid files that fall
 * back to path-only delivery.
 */
export const validateAttachmentImages = async (attachments, options = {}) => {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length === 0) return [];

  const nativeSet =
    options.nativeImageMimeTypes instanceof Set
      ? options.nativeImageMimeTypes
      : Array.isArray(options.nativeImageMimeTypes)
        ? new Set(options.nativeImageMimeTypes.map(normalizeImageMimeType))
        : null;

  const seen = new Set();
  const results = [];
  const maxRetainTotalBytes =
    typeof options.maxRetainTotalBytes === 'number' && options.maxRetainTotalBytes > 0
      ? options.maxRetainTotalBytes
      : Infinity;
  let retainedBytes = 0;

  for (const attachment of list) {
    const rawPath = typeof attachment?.path === 'string' ? attachment.path.trim() : '';
    if (!rawPath) continue;
    const filePath = path.resolve(rawPath);
    if (seen.has(filePath)) continue;
    seen.add(filePath);

    if (attachment?.snapshot?.kind === 'accessibility') continue;
    if (attachment?.source?._tag === 'pasted-text' || attachment?.pastedText === true) continue;

    const mimeType = resolveImageMimeForAttachment(attachment, filePath);
    if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) continue;

    const isNativeCandidate = nativeSet ? nativeSet.has(mimeType) : true;
    const effectiveAllowedMimeTypes = nativeSet
      ? isNativeCandidate
        ? nativeSet
        : SUPPORTED_IMAGE_MIME_TYPES
      : options.allowedMimeTypes;
    const effectiveRejectOversize = nativeSet
      ? isNativeCandidate && options.rejectOversize === true
      : options.rejectOversize === true;
    const shouldRetain =
      options.retainBuffer === true && isNativeCandidate && retainedBytes < maxRetainTotalBytes;

    const result = await validateImageFile(filePath, {
      ...options,
      allowedMimeTypes: effectiveAllowedMimeTypes,
      rejectOversize: effectiveRejectOversize,
      retainBuffer: shouldRetain,
      fileName: attachment?.name || path.basename(filePath),
      mimeType,
    });
    if (!result.ok) {
      throw new ImageValidationError(result.message, result);
    }
    if (!result.skipped) {
      if (Buffer.isBuffer(result.buffer)) {
        if (retainedBytes + result.buffer.length <= maxRetainTotalBytes) {
          retainedBytes += result.buffer.length;
        } else {
          delete result.buffer;
        }
      }
      results.push({ path: filePath, ...result });
    }
  }

  return results;
};
