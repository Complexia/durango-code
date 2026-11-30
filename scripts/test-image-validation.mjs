import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
  ImageValidationError,
  MAX_IMAGE_PIXELS,
  MAX_NATIVE_DECODE_PIXELS,
  SUPPORTED_IMAGE_MIME_TYPES,
  assertValidImageBuffer,
  assertValidImageBufferSync,
  detectImageMimeType,
  normalizeImageMimeType,
  readBoundedFile,
  readBoundedFileSync,
  validateAttachmentImages,
  validateImageBuffer,
  validateImageBufferSync,
  validateImageFile,
} from '../src/main/image-validation.js';
import {
  ACP_MAX_IMAGE_BYTES,
  buildAcpPromptBlocks,
  normalizeMimeType,
  resolveAttachmentMimeType,
} from '../src/main/acp-prompt-blocks.js';
import { classifySteerTurnResult } from '../src/app/thread-steering.js';

const NO_BMP_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// ---------------------------------------------------------------------------
// Real encoder-produced fixtures (each independently verified with ImageMagick
// `magick <file> null:` + `identify` to confirm full pixel decodability)
// ---------------------------------------------------------------------------

const PNG_RGB_4X3 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqCx4GJR0zZUN1AAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTMwVDA2OjM3OjI5KzAwOjAwkxQ84wAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0zMFQwNjozNzoyOSswMDowMOJJhF8AAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMzBUMDY6Mzc6MjkrMDA6MDC1XKWAAAAAF0lEQVQI12P8z4AALI0MDXAOIwMDQg4ASKwDBmdu3csAAAAASUVORK5CYII=',
  'base64'
);
const PNG_INTERLACED_4X3 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAHD855QAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqCx4GJR0zZUN1AAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTExLTMwVDA2OjM3OjI5KzAwOjAwkxQ84wAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMS0zMFQwNjozNzoyOSswMDowMOJJhF8AAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTEtMzBUMDY6Mzc6MjkrMDA6MDC1XKWAAAAAJUlEQVQI10XIsQ0AMAzDMOZzn9bP3CEoqkkgUaLTKswSX3J2XhejsAy7b6E8vwAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_INDEXED_4X3 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAMAAACDKl70AAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAJUExURf8AAP+AgP///3LpbvwAAAABYktHRAJmC3xkAAAAB3RJTUUH6gseBiUdM2VDdQAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0xMS0zMFQwNjozNzoyOSswMDowMJMUPOMAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMTEtMzBUMDY6Mzc6MjkrMDA6MDDiSYRfAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTExLTMwVDA2OjM3OjI5KzAwOjAwtVylgAAAABFJREFUCNdjYAABRiBgYAICAABBAA2SVHp/AAAAAElFTkSuQmCC',
  'base64'
);
const JPEG_BASE_4X3 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAADAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAZEAEAAgMAAAAAAAAAAAAAAAAAAwUVVJH/xAAVAQEBAAAAAAAAAAAAAAAAAAAECP/EABwRAAAHAQEAAAAAAAAAAAAAAAACAwVUktEVFv/aAAwDAQACEQMRAD8Am/MWe5L0BWXm2eInQuAnfdZKlzaP/9k=',
  'base64'
);
const JPEG_PROG_8X6 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wgARCAAGAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAVAQEBAAAAAAAAAAAAAAAAAAAEB//aAAwDAQACEAMQAAABnwobf//EABYQAAMAAAAAAAAAAAAAAAAAAAABFP/aAAgBAQABBQKhn//EABgRAAIDAAAAAAAAAAAAAAAAAAABBBVT/9oACAEDAQE/Abeboz//xAAYEQACAwAAAAAAAAAAAAAAAAAAAQQVU//aAAgBAgEBPwGkgZI//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFRABAQAAAAAAAAAAAAAAAAAAAHH/2gAIAQEAAT8hu//aAAwDAQACAAMAAAAQC//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Qd//EABcRAAMBAAAAAAAAAAAAAAAAAAAB0fD/2gAIAQIBAT8QyOn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EC//2Q==',
  'base64'
);
// 32x16 JPEG with APP1 EXIF containing an embedded JPEG thumbnail, DRI/RST0 restart marker, and trailing zero padding after EOI.
const JPEG_EXIF_RST_PAD_32X16 = Buffer.from(
  '/9j/4QFTRXhpZgAASUkqAAgAAAAAAAAAAAD/2P/gABBKRklGAAEBAAABAAEAAP/bAEMABQMEBAQDBQQEBAUFBQYHDAgHBwcHDwsLCQwRDxISEQ8RERMWHBcTFBoVEREYIRgaHR0fHx8TFyIkIh4kHB4fHv/bAEMBBQUFBwYHDggIDh4UERQeHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHv/AABEIAAMABAMBIgACEQEDEQH/xAAVAAEBAAAAAAAAAAAAAAAAAAAACP/EABkQAQACAwAAAAAAAAAAAAAAAAADBRVUkf/EABUBAQEAAAAAAAAAAAAAAAAAAAQI/8QAHBEAAAcBAQAAAAAAAAAAAAAAAAIDBVSS0RUW/9oADAMBAAIRAxEAPwCb8xZ7kvQFZebZ4idC4Cd91kqXNo//2f/gABBKRklGAAEBAAABAAEAAP/bAEMABQMEBAQDBQQEBAUFBQYHDAgHBwcHDwsLCQwRDxISEQ8RERMWHBcTFBoVEREYIRgaHR0fHx8TFyIkIh4kHB4fHv/bAEMBBQUFBwYHDggIDh4UERQeHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHv/AABEIABAAIAMBIgACEQEDEQH/xAAWAAEBAQAAAAAAAAAAAAAAAAAABgf/xAAXEAADAQAAAAAAAAAAAAAAAAAAFGFi/8QAFAEBAAAAAAAAAAAAAAAAAAAAB//EABYRAAMAAAAAAAAAAAAAAAAAAAAXYv/dAAQAAf/aAAwDAQACEQMRAD8Axt7Qe0Sz9D9ERWQKrJs//9DG3tB7RLP0P0RFZAqsmz//2QAAAAA=',
  'base64'
);
const WEBP_VP8_4X3 = Buffer.from(
  'UklGRlYAAABXRUJQVlA4IEoAAABwAwCdASoEAAMAAgA0JagCdGuA/gGEAfwD2/7sA/QAGBrNsAAA/vsA2dMn/3OscC0P//c6xwLQ//+QH/8gNHHXNGNqMnfyeJAAAA==',
  'base64'
);
// Odd-sized VP8L chunk (33 bytes + 1 RIFF pad byte).
const WEBP_VP8L_4X3 = Buffer.from(
  'UklGRi4AAABXRUJQVlA4TCEAAAAvA4AAABcQAoKi65YTkCT4vOfNf/gUCASSJJecOKL/0QAA',
  'base64'
);
const WEBP_VP8X_ALPHA_4X3 = Buffer.from(
  'UklGRmAAAABXRUJQVlA4WAoAAAAQAAAAAwAAAgAAQUxQSAoAAAABB1DAiAhERP8DVlA4IDAAAADQAQCdASoEAAMAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=',
  'base64'
);
const WEBP_ANIM_4X3 = Buffer.from(
  'UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAwAAAgAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAMAAAIAAGQAAAJWUDggMAAAANABAJ0BKgQAAwACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAAAwAAAgAAZAAAAFZQOCAsAAAAlAEAnQEqBAADAAAANCWgAnS6AAOYAP75k2//kB//kB//kB//ID/iF3sgMAA=',
  'base64'
);
const WEBP_ANIM_LOSSLESS_4X3 = Buffer.from(
  'UklGRqoAAABXRUJQVlA4WAoAAAACAAAAAwAAAgAAQU5JTQYAAAD/////AABBTk1GOgAAAAAAAAAAAAMAAAIAAGQAAAJWUDhMIQAAAC8DgAAAFxACgqLrlhOQJPi8581/+BQIBJIkl5w4ov/RAABBTk1GPAAAAAAAAAAAAAMAAAIAAGQAAABWUDhMIwAAAC8DgAAAFyAQSNRSm3wNAUmCz3tezH/8EAgEkiSXnDii/9EAAA==',
  'base64'
);
const GIF87A_4X3 = Buffer.from(
  'R0lGODdhBAADAPEAAP8AAAAA/4AAgAAAACwAAAAABAADAAACBYQhKcFRADs=',
  'base64'
);
const GIF89A_ANIM_4X3 = Buffer.from(
  'R0lGODlhBAADAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAABAADAAACA4SPVgAh+QQACgAAACwAAAAABAADAIAAAP8AAAACA4SPVgA7',
  'base64'
);
const BMP_RGB_4X3 = Buffer.from(
  'Qk1aAAAAAAAAADYAAAAoAAAABAAAAAMAAAABABgAAAAAACQAAAAAAAAAAAAAAAAAAAAAAAAA/wAA/wAA/wAA/wAAgACAgACAgACAgACAAAD/AAD/AAD/AAD/',
  'base64'
);
const BMP_INDEXED_4X3 = Buffer.from(
  'Qk2CAAAAAAAAAHYAAAAoAAAABAAAAAMAAAABAAQAAAAAAAwAAAAAAAAAAAAAABAAAAAQAAAAAAD/AP8AAACAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABERAAAiIgAAAAAAAA==',
  'base64'
);
const BMP_RLE8_8X6 = Buffer.from(
  'Qk1QBAAAAAAAADYEAAAoAAAACAAAAAYAAAABAAgAAQAAABoAAAAAAAAAAAAAAAABAAAAAQAAAAD/ADMAzABmAJkAmQBmAMwAMwD/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgFAAAIBAAACAMAAAgCAAAIAQAACAAAAAAB',
  'base64'
);

// Helper builders for targeted synthetic edge cases (CRC tests, pixel bombs,
// BMP CORE/top-down/BITFIELDS, and deliberately-broken negative fixtures).
const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crc32Table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, data) => {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
};

const makeSyntheticPng = ({ width = 1, height = 1, bitDepth = 8, colorType = 2, idatData = null } = {}) => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  let compressed = idatData;
  if (!compressed) {
    const bytesPerPixel = colorType === 6 ? 4 : colorType === 0 ? 1 : colorType === 4 ? 2 : 3;
    const rawScanlines = Buffer.alloc(height * (1 + width * bytesPerPixel), 0);
    compressed = zlib.deflateSync(rawScanlines);
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

const makeRiffWebp = (chunks) => {
  const payload = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
};

const webpChunk = (fourCC, data) => {
  const head = Buffer.alloc(8);
  head.write(fourCC, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  const pad = data.length & 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
  return Buffer.concat([head, data, pad]);
};

const makeValidBmp = ({ width = 2, height = 2, topDown = false, coreHeader = false, bitfields = false } = {}) => {
  const bpp = bitfields ? 32 : 24;
  const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
  const pixelBytes = rowStride * height;
  const dibSize = coreHeader ? 12 : 40;
  const maskBytes = bitfields ? 12 : 0;
  const pixelOffset = 14 + dibSize + maskBytes;
  const totalSize = pixelOffset + pixelBytes;

  const buf = Buffer.alloc(totalSize, 0);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(totalSize, 2);
  buf.writeUInt32LE(pixelOffset, 10);
  buf.writeUInt32LE(dibSize, 14);

  if (coreHeader) {
    buf.writeUInt16LE(width, 18);
    buf.writeUInt16LE(height, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt16LE(bpp, 24);
  } else {
    buf.writeInt32LE(width, 18);
    buf.writeInt32LE(topDown ? -height : height, 22);
    buf.writeUInt16LE(1, 26);
    buf.writeUInt16LE(bpp, 28);
    buf.writeUInt32LE(bitfields ? 3 : 0, 30);
    buf.writeUInt32LE(pixelBytes, 34);
    if (bitfields) {
      buf.writeUInt32LE(0x00ff0000, 54);
      buf.writeUInt32LE(0x0000ff00, 58);
      buf.writeUInt32LE(0x000000ff, 62);
    }
  }
  return buf;
};

// ---------------------------------------------------------------------------
// 1. Real verified formats pass magic-byte + structural validation
// ---------------------------------------------------------------------------

const validBmpTopDown = makeValidBmp({ width: 3, height: 2, topDown: true });
const validBmpCore = makeValidBmp({ width: 2, height: 1, coreHeader: true });
const validBmpBitfields = makeValidBmp({ width: 2, height: 2, bitfields: true });

assert.equal(detectImageMimeType(PNG_RGB_4X3), 'image/png');
assert.equal(detectImageMimeType(JPEG_BASE_4X3), 'image/jpeg');
assert.equal(detectImageMimeType(WEBP_VP8_4X3), 'image/webp');
assert.equal(detectImageMimeType(GIF89A_ANIM_4X3), 'image/gif');
assert.equal(detectImageMimeType(BMP_RGB_4X3), 'image/bmp');
assert.equal(detectImageMimeType(Buffer.from('not an image')), null);

for (const [label, buf, mime, w, h] of [
  ['PNG RGB', PNG_RGB_4X3, 'image/png', 4, 3],
  ['PNG Adam7 interlaced', PNG_INTERLACED_4X3, 'image/png', 4, 3],
  ['PNG indexed PLTE', PNG_INDEXED_4X3, 'image/png', 4, 3],
  ['JPEG baseline', JPEG_BASE_4X3, 'image/jpeg', 4, 3],
  ['JPEG progressive SOF2', JPEG_PROG_8X6, 'image/jpeg', 8, 6],
  ['JPEG EXIF+RST+padding', JPEG_EXIF_RST_PAD_32X16, 'image/jpeg', 32, 16],
  ['WebP VP8 lossy', WEBP_VP8_4X3, 'image/webp', 4, 3],
  ['WebP VP8L odd-sized lossless', WEBP_VP8L_4X3, 'image/webp', 4, 3],
  ['WebP VP8X+ALPH+VP8', WEBP_VP8X_ALPHA_4X3, 'image/webp', 4, 3],
  ['WebP animated lossy', WEBP_ANIM_4X3, 'image/webp', 4, 3],
  ['WebP animated lossless', WEBP_ANIM_LOSSLESS_4X3, 'image/webp', 4, 3],
  ['GIF87a', GIF87A_4X3, 'image/gif', 4, 3],
  ['GIF89a animated', GIF89A_ANIM_4X3, 'image/gif', 4, 3],
  ['BMP RGB 24-bit', BMP_RGB_4X3, 'image/bmp', 4, 3],
  ['BMP indexed 4-bit', BMP_INDEXED_4X3, 'image/bmp', 4, 3],
  ['BMP RLE8 8-bit', BMP_RLE8_8X6, 'image/bmp', 8, 6],
  ['BMP top-down', validBmpTopDown, 'image/bmp', 3, 2],
  ['BMP CORE', validBmpCore, 'image/bmp', 2, 1],
  ['BMP BITFIELDS 32-bit', validBmpBitfields, 'image/bmp', 2, 2],
]) {
  const r = validateImageBufferSync(buf, { fileName: `${label}.img`, mimeType: mime });
  assert.equal(r.ok, true, `real valid fixture "${label}" should pass: ${r.message ?? ''}`);
  assert.equal(r.mimeType, mime);
  assert.equal(r.width, w);
  assert.equal(r.height, h);
  assert.equal(r.mimeMismatch, false);
}

// Uint8Array and ArrayBuffer inputs work as well as Node Buffer.
assert.equal(validateImageBufferSync(new Uint8Array(PNG_RGB_4X3), { fileName: 'u8.png' }).ok, true);
assert.equal(
  validateImageBufferSync(
    PNG_RGB_4X3.buffer.slice(PNG_RGB_4X3.byteOffset, PNG_RGB_4X3.byteOffset + PNG_RGB_4X3.byteLength),
    { fileName: 'ab.png' }
  ).ok,
  true
);

// Canonicalize image/jpg -> image/jpeg (and BMP aliases) across shared MIME helpers.
assert.equal(normalizeImageMimeType('image/jpg'), 'image/jpeg');
assert.equal(normalizeImageMimeType('IMAGE/JPG; charset=binary'), 'image/jpeg');
assert.equal(normalizeMimeType('image/jpg'), 'image/jpeg');
assert.equal(resolveAttachmentMimeType({ mimeType: 'image/jpg' }, '/tmp/photo'), 'image/jpeg');
assert.equal(normalizeMimeType('image/x-ms-bmp'), 'image/bmp');
{
  const r = validateImageBufferSync(JPEG_BASE_4X3, { fileName: 'photo.jpg', mimeType: 'image/jpg' });
  assert.equal(r.ok, true);
  assert.equal(r.mimeType, 'image/jpeg');
  assert.equal(r.mimeMismatch, false);
}

// ---------------------------------------------------------------------------
// 2. Zero-byte / empty rejection
// ---------------------------------------------------------------------------

{
  const r = validateImageBufferSync(Buffer.alloc(0), { fileName: '/secret/home/empty.png', mimeType: 'image/png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'empty');
  assert.equal(r.fileName, 'empty.png');
  assert.match(r.message, /empty\.png/);
  assert.match(r.message, /empty|0 bytes/i);
  assert.doesNotMatch(r.message, /\/secret\/home/);
}

// ---------------------------------------------------------------------------
// 3. Truncated, corrupt, & CRC/IDAT-damaged PNGs (caught even in pure-Node mode)
// ---------------------------------------------------------------------------

{
  const r = validateImageBufferSync(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { fileName: 'short.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(PNG_RGB_4X3.subarray(0, 8), { fileName: 'sig-only.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(PNG_RGB_4X3.subarray(0, 20), { fileName: 'cut-ihdr.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(PNG_RGB_4X3.subarray(0, PNG_RGB_4X3.length - 16), { fileName: 'cut-idat.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(PNG_RGB_4X3.subarray(0, PNG_RGB_4X3.length - 12), { fileName: 'no-iend.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
  assert.match(r.message, /IEND/i);
}
{
  const bad = Buffer.from(PNG_RGB_4X3);
  bad.writeUInt32BE(0, 16);
  const r = validateImageBufferSync(bad, { fileName: 'zero-w.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
  assert.match(r.message, /dimensions/i);
}
{
  const bad = Buffer.from(PNG_RGB_4X3);
  bad[24] = 4; // invalid bitDepth for colorType=2 (RGB)
  bad[25] = 2;
  const r = validateImageBufferSync(bad, { fileName: 'bad-depth.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Missing IDAT (IHDR + IEND only)
  const sig = PNG_RGB_4X3.subarray(0, 8);
  const ihdr = PNG_RGB_4X3.subarray(8, 33);
  const iend = PNG_RGB_4X3.subarray(PNG_RGB_4X3.length - 12);
  const r = validateImageBufferSync(Buffer.concat([sig, ihdr, iend]), { fileName: 'no-idat.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
  assert.match(r.message, /IDAT/i);
}
{
  // Corrupt byte inside IDAT while preserving chunk length & IEND (bad CRC-32 caught in pure-Node mode).
  const badCrc = Buffer.from(PNG_RGB_4X3);
  const idatIdx = badCrc.indexOf(Buffer.from('IDAT', 'ascii'));
  assert.ok(idatIdx > 0);
  badCrc[idatIdx + 6] ^= 0xff;
  const r = validateImageBufferSync(badCrc, { fileName: 'corrupt-idat-crc.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Corrupt zlib payload inside IDAT with RECOMPUTED valid CRC-32 + valid IEND
  // (pure-Node bounded zlib.inflateSync catches the damaged deflate stream!).
  const badZlibPng = makeSyntheticPng({
    width: 4,
    height: 3,
    idatData: Buffer.from([0x78, 0x9c, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]),
  });
  const r = validateImageBufferSync(badZlibPng, { fileName: 'corrupt-zlib-valid-crc.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Indexed PNG (colorType=3) missing required PLTE palette chunk.
  const noPlte = makeSyntheticPng({ width: 2, height: 2, bitDepth: 8, colorType: 3, idatData: zlib.deflateSync(Buffer.alloc(6)) });
  const r = validateImageBufferSync(noPlte, { fileName: 'no-plte.png' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}

// ---------------------------------------------------------------------------
// 4. Truncated, corrupt, & DNL JPEGs
// ---------------------------------------------------------------------------

{
  const r = validateImageBufferSync(Buffer.from([0xff, 0xd8]), { fileName: 'soi-only.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(JPEG_BASE_4X3.subarray(0, 14), { fileName: 'cut-seg.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(JPEG_BASE_4X3.subarray(0, JPEG_BASE_4X3.length - 2), { fileName: 'no-eoi.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
  assert.match(r.message, /end-of-image/i);
}
{
  const r = validateImageBufferSync(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { fileName: 'empty-frame.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Height = 0 in SOF0 WITHOUT a following DNL marker is rejected.
  const bad = Buffer.from(JPEG_BASE_4X3);
  const sofIndex = bad.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(sofIndex > 0);
  bad.writeUInt16BE(0, sofIndex + 5);
  const r = validateImageBufferSync(bad, { fileName: 'zero-dim-no-dnl.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');

  // Height = 0 in SOF0 WITH a valid DNL (FF DC 00 04 00 03) immediately after the first scan is accepted.
  const eoiIndex = bad.length - 2;
  const dnlSeg = Buffer.from([0xff, 0xdc, 0x00, 0x04, 0x00, 0x03]);
  const withDnl = Buffer.concat([bad.subarray(0, eoiIndex), dnlSeg, bad.subarray(eoiIndex)]);
  const okDnl = validateImageBufferSync(withDnl, { fileName: 'valid-dnl.jpg' });
  assert.equal(okDnl.ok, true);
  assert.equal(okDnl.width, 4);
  assert.equal(okDnl.height, 3);
}
{
  const bad = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0xff, 0xd9]);
  const r = validateImageBufferSync(bad, { fileName: 'bad-len.jpg' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}

// ---------------------------------------------------------------------------
// 5. Truncated & corrupt WebP (including previously-undecodable fake WebPs!)
// ---------------------------------------------------------------------------

{
  // Truncated RIFF payload
  const r = validateImageBufferSync(WEBP_VP8_4X3.subarray(0, WEBP_VP8_4X3.length - 4), { fileName: 'cut.webp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  // Odd-sized VP8L chunk missing its required RIFF pad byte (riffSize shrunk by 1).
  const badPad = Buffer.from(WEBP_VP8L_4X3.subarray(0, WEBP_VP8L_4X3.length - 1));
  badPad.writeUInt32LE(badPad.length - 8, 4);
  const r = validateImageBufferSync(badPad, { fileName: 'missing-riff-pad.webp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  // VP8X header without image bitstream chunk
  const vp8xOnly = makeRiffWebp([webpChunk('VP8X', Buffer.from([0, 0, 0, 0, 15, 0, 0, 15, 0, 0]))]);
  const r = validateImageBufferSync(vp8xOnly, { fileName: 'vp8x-only.webp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  // Corrupt VP8 start code
  const bad = Buffer.from(WEBP_VP8_4X3);
  bad[23] = 0x00;
  const r = validateImageBufferSync(bad, { fileName: 'bad-vp8.webp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Corrupt VP8L signature byte
  const bad = Buffer.from(WEBP_VP8L_4X3);
  bad[20] = 0x00;
  const r = validateImageBufferSync(bad, { fileName: 'bad-vp8l.webp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Regression: fake VP8 with firstPartSize=0 (undecodable) MUST be rejected.
  const fakeVp8Frame = Buffer.alloc(12);
  fakeVp8Frame[0] = 0x10;
  fakeVp8Frame[3] = 0x9d;
  fakeVp8Frame[4] = 0x01;
  fakeVp8Frame[5] = 0x2a;
  fakeVp8Frame.writeUInt16LE(16, 6);
  fakeVp8Frame.writeUInt16LE(12, 8);
  const r = validateImageBufferSync(makeRiffWebp([webpChunk('VP8 ', fakeVp8Frame)]), { fileName: 'fake-vp8.webp' });
  assert.equal(r.ok, false, 'undecodable VP8 with firstPartSize=0 must be rejected');
}
{
  // Regression: fake VP8L with zero-filled Huffman header (undecodable) MUST be rejected.
  const fakeVp8l = Buffer.alloc(8);
  fakeVp8l[0] = 0x2f;
  fakeVp8l.writeUInt32LE(((19 & 0x3fff) | ((9 & 0x3fff) << 14)) >>> 0, 1);
  const r = validateImageBufferSync(makeRiffWebp([webpChunk('VP8L', fakeVp8l)]), { fileName: 'fake-vp8l.webp' });
  assert.equal(r.ok, false, 'undecodable VP8L with empty Huffman table must be rejected');
}
{
  // Regression: fake animated WebP with garbage ANMF payload (no nested VP8/VP8L sub-chunk) MUST be rejected.
  const vp8x = Buffer.from([0x02, 0, 0, 0, 31, 0, 0, 23, 0, 0]);
  const fakeAnmf = Buffer.alloc(24, 0x01);
  const r = validateImageBufferSync(makeRiffWebp([webpChunk('VP8X', vp8x), webpChunk('ANMF', fakeAnmf)]), {
    fileName: 'fake-anmf.webp',
  });
  assert.equal(r.ok, false, 'undecodable ANMF without valid nested VP8/VP8L sub-chunk must be rejected');
}

// ---------------------------------------------------------------------------
// 6. Truncated & corrupt GIF (including LZW pixel-count underflow!)
// ---------------------------------------------------------------------------

{
  const r = validateImageBufferSync(GIF89A_ANIM_4X3.subarray(0, 13), { fileName: 'header-only.gif' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(GIF89A_ANIM_4X3.subarray(0, GIF89A_ANIM_4X3.length - 1), {
    fileName: 'no-trailer.gif',
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
  assert.match(r.message, /trailer/i);
}
{
  const bad = Buffer.from(GIF89A_ANIM_4X3);
  bad.writeUInt16LE(0, 6);
  const r = validateImageBufferSync(bad, { fileName: 'zero-dim.gif' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  const r = validateImageBufferSync(GIF89A_ANIM_4X3.subarray(0, GIF89A_ANIM_4X3.length - 4), {
    fileName: 'cut-data.gif',
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  // Regression: GIF declaring 5x4 (20 pixels) but containing only 1 pixel of LZW data MUST be rejected!
  const header = Buffer.from('GIF89a', 'ascii');
  const lsd = Buffer.from([5, 0, 4, 0, 0x80, 0, 0]);
  const gct = Buffer.from([0, 0, 0, 255, 255, 255]);
  const imgDesc = Buffer.from([0x2c, 0, 0, 0, 0, 5, 0, 4, 0, 0]);
  const shortLzw = Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]); // only 1 pixel before EOI
  const underflowGif = Buffer.concat([header, lsd, gct, imgDesc, shortLzw, Buffer.from([0x3b])]);
  const r = validateImageBufferSync(underflowGif, { fileName: 'underflow-lzw.gif' });
  assert.equal(r.ok, false, 'GIF with fewer decoded LZW pixels than width*height must be rejected');
  assert.equal(r.code, 'truncated');
}
{
  // Invalid LZW minCodeSize (> 8) rejected.
  const bad = Buffer.from(GIF87A_4X3);
  // In GIF87A_4X3, find image descriptor (0x2c) -> +10 bytes is lzwMinCodeSize.
  const descIdx = bad.indexOf(0x2c);
  assert.ok(descIdx >= 13);
  bad[descIdx + 10] = 9;
  const r = validateImageBufferSync(bad, { fileName: 'bad-lzw-min.gif' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}

// ---------------------------------------------------------------------------
// 7. Truncated & corrupt BMP (palette, compression/bpp, RLE8)
// ---------------------------------------------------------------------------

{
  const r = validateImageBufferSync(Buffer.from([0x42, 0x4d, 0x00, 0x01]), { fileName: 'short.bmp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const r = validateImageBufferSync(BMP_RGB_4X3.subarray(0, BMP_RGB_4X3.length - 2), { fileName: 'cut-pixels.bmp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  const bad = Buffer.from(BMP_RGB_4X3);
  bad.writeInt32LE(0, 18);
  const r = validateImageBufferSync(bad, { fileName: 'zero-w.bmp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}
{
  // Truncated RLE8 BMP (strip trailing 00 01 end-of-bitmap marker and adjust declared file size).
  const truncRle = Buffer.from(BMP_RLE8_8X6.subarray(0, BMP_RLE8_8X6.length - 2));
  truncRle.writeUInt32LE(truncRle.length, 2);
  const r = validateImageBufferSync(truncRle, { fileName: 'trunc-rle8.bmp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'truncated');
}
{
  // Invalid compression/bpp combinations: RLE8 with 24bpp, BITFIELDS with 8bpp, unknown compression=99.
  const badRle24 = Buffer.from(BMP_RGB_4X3);
  badRle24.writeUInt32LE(1, 30); // BI_RLE8 on 24bpp
  assert.equal(validateImageBufferSync(badRle24, { fileName: 'rle8-24bpp.bmp' }).code, 'corrupt');

  const badBf8 = Buffer.from(BMP_INDEXED_4X3);
  badBf8.writeUInt32LE(3, 30); // BI_BITFIELDS on 4bpp
  assert.equal(validateImageBufferSync(badBf8, { fileName: 'bf-4bpp.bmp' }).code, 'corrupt');

  const badComp = Buffer.from(BMP_RGB_4X3);
  badComp.writeUInt32LE(99, 30);
  assert.equal(validateImageBufferSync(badComp, { fileName: 'unknown-comp.bmp' }).code, 'corrupt');
}
{
  // Indexed BMP missing color table space (pixelOffset points directly to byte 54).
  const noPalette = Buffer.from(BMP_INDEXED_4X3);
  noPalette.writeUInt32LE(54, 10);
  const r = validateImageBufferSync(noPalette, { fileName: 'missing-palette.bmp' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'corrupt');
}

// ---------------------------------------------------------------------------
// 8. Pixel-bomb rejection & nativeImage pixel budget + memoization
// ---------------------------------------------------------------------------

{
  // 12,000 x 12,000 = 144,000,000 pixels (> MAX_IMAGE_PIXELS 64M): rejected BEFORE nativeImage!
  let decodeCalls = 0;
  const countingNative = {
    createFromBuffer: () => {
      decodeCalls += 1;
      return { isEmpty: () => false, getSize: () => ({ width: 12000, height: 12000 }) };
    },
  };
  const bombPng = makeSyntheticPng({ width: 12000, height: 12000, idatData: Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]) });
  const bombPngRes = await validateImageBuffer(bombPng, { fileName: 'bomb.png', nativeImage: countingNative });
  assert.equal(bombPngRes.ok, false);
  assert.equal(bombPngRes.code, 'pixel_limit_exceeded');
  assert.equal(decodeCalls, 0, 'nativeImage must not run on pixel-bomb PNG');

  const bombJpeg = Buffer.from(JPEG_BASE_4X3);
  const sofIdx = bombJpeg.indexOf(Buffer.from([0xff, 0xc0]));
  bombJpeg.writeUInt16BE(12000, sofIdx + 5);
  bombJpeg.writeUInt16BE(12000, sofIdx + 7);
  const bombJpegRes = await validateImageBuffer(bombJpeg, { fileName: 'bomb.jpg', nativeImage: countingNative });
  assert.equal(bombJpegRes.ok, false);
  assert.equal(bombJpegRes.code, 'pixel_limit_exceeded');
  assert.equal(decodeCalls, 0, 'nativeImage must not run on pixel-bomb JPEG');

  // 6,000 x 6,000 = 36,000,000 pixels (<= MAX_IMAGE_PIXELS, > MAX_NATIVE_DECODE_PIXELS 25M):
  // passes structural check without blocking main thread on synchronous Skia nativeImage decode.
  assert.ok(6000 * 6000 > MAX_NATIVE_DECODE_PIXELS && 6000 * 6000 <= MAX_IMAGE_PIXELS);
  const largeJpeg = Buffer.from(JPEG_BASE_4X3);
  largeJpeg.writeUInt16BE(6000, sofIdx + 5);
  largeJpeg.writeUInt16BE(6000, sofIdx + 7);
  const largeRes = await validateImageBuffer(largeJpeg, { fileName: 'large.jpg', nativeImage: countingNative });
  assert.equal(largeRes.ok, true);
  assert.equal(decodeCalls, 0, 'nativeImage must be skipped above MAX_NATIVE_DECODE_PIXELS');
}

// ---------------------------------------------------------------------------
// 9. Disguised non-image files & MIME mismatch normalization
// ---------------------------------------------------------------------------

for (const [name, mimeType, payload] of [
  ['screenshot.png', 'image/png', Buffer.from('Hello, I am plain text disguised as a PNG\n', 'utf8')],
  ['banner.jpg', 'image/jpeg', Buffer.from('<!doctype html><html><body>404 Not Found</body></html>', 'utf8')],
  ['avatar.webp', 'image/webp', Buffer.from('{"error":"access denied"}', 'utf8')],
  ['scan.png', 'image/png', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'utf8')],
  ['random.gif', 'image/gif', Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04])],
]) {
  const r = validateImageBufferSync(payload, { fileName: name, mimeType });
  assert.equal(r.ok, false, `disguised ${name} must be rejected`);
  assert.equal(r.code, 'unrecognized_format');
  assert.match(r.message, new RegExp(name.replace('.', '\\.')));
}

{
  const normalized = validateImageBufferSync(JPEG_BASE_4X3, { fileName: 'misnamed.png', mimeType: 'image/png' });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.mimeType, 'image/jpeg');
  assert.equal(normalized.declaredMimeType, 'image/png');
  assert.equal(normalized.mimeMismatch, true);

  const strict = validateImageBufferSync(JPEG_BASE_4X3, {
    fileName: 'misnamed.png',
    mimeType: 'image/png',
    strictMimeMatch: true,
  });
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'mime_mismatch');
}

{
  const r = validateImageBufferSync(BMP_RGB_4X3, {
    fileName: 'bitmap-as.png',
    mimeType: 'image/png',
    allowedMimeTypes: NO_BMP_IMAGE_MIME_TYPES,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unsupported_format');
  assert.match(r.message, /BMP/);
}

// ---------------------------------------------------------------------------
// 10. Electron nativeImage decode check, memoization, & safe headless fallback
// ---------------------------------------------------------------------------

{
  let calls = 0;
  const okNativeImage = {
    createFromBuffer: () => {
      calls += 1;
      return { isEmpty: () => false, getSize: () => ({ width: 4, height: 3 }) };
    },
  };
  const r1 = await validateImageBuffer(PNG_RGB_4X3, { fileName: 'ok.png', nativeImage: okNativeImage });
  const r2 = await validateImageBuffer(PNG_RGB_4X3, { fileName: 'ok-again.png', nativeImage: okNativeImage });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(calls, 1, 'repeated validation of identical bytes must hit memoization cache');

  // WebP/GIF/BMP must NOT invoke nativeImage.
  calls = 0;
  const emptyNativeImage = {
    createFromBuffer: () => {
      calls += 1;
      return { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) };
    },
  };
  assert.equal((await validateImageBuffer(WEBP_VP8_4X3, { fileName: 'a.webp', nativeImage: emptyNativeImage })).ok, true);
  assert.equal((await validateImageBuffer(GIF89A_ANIM_4X3, { fileName: 'a.gif', nativeImage: emptyNativeImage })).ok, true);
  assert.equal((await validateImageBuffer(BMP_RGB_4X3, { fileName: 'a.bmp', nativeImage: emptyNativeImage })).ok, true);
  assert.equal(calls, 0, 'nativeImage must not be called for WebP/GIF/BMP');

  // Empty NativeImage on structurally-valid PNG fails with decode_failed (separate WeakMap id from okNativeImage).
  const badDecode = await validateImageBuffer(PNG_RGB_4X3, { fileName: 'corrupt-zlib.png', nativeImage: emptyNativeImage });
  assert.equal(badDecode.ok, false);
  assert.equal(badDecode.code, 'decode_failed');
  assert.equal(calls, 1);

  // Throwing nativeImage (e.g. headless display error) falls back cleanly to structural result.
  const throwingNativeImage = {
    createFromBuffer: () => {
      throw new Error('Cannot open display');
    },
  };
  const fallback = await validateImageBuffer(PNG_RGB_4X3, { fileName: 'headless.png', nativeImage: throwingNativeImage });
  assert.equal(fallback.ok, true);
}

assert.throws(
  () => assertValidImageBufferSync(Buffer.alloc(0), { fileName: '/private/path/bad.png', mimeType: 'image/png' }),
  (error) => {
    assert.ok(error instanceof ImageValidationError);
    assert.equal(error.code, 'empty');
    assert.equal(error.fileName, 'bad.png');
    assert.doesNotMatch(error.message, /\/private\/path/);
    return true;
  }
);

await assert.rejects(
  () => assertValidImageBuffer(Buffer.from('not an image'), { fileName: 'text.png', mimeType: 'image/png' }),
  (error) => error instanceof ImageValidationError && error.code === 'unrecognized_format'
);

// ---------------------------------------------------------------------------
// 11. Single-open bounded reader, provider BMP fallback, & steer error routing
// ---------------------------------------------------------------------------

assert.deepEqual(classifySteerTurnResult(true), { status: 'steered' });
assert.deepEqual(classifySteerTurnResult(false), { status: 'unsteered' });
assert.deepEqual(classifySteerTurnResult(null), { status: 'unsteered' });
assert.deepEqual(
  classifySteerTurnResult({ ok: false, validationError: true, error: 'Cannot attach "bad.png": corrupt.' }),
  { status: 'validation_error', error: 'Cannot attach "bad.png": corrupt.' }
);

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-img-val-'));
try {
  const validPngPath = path.join(dir, 'valid.png');
  const misnamedJpegPath = path.join(dir, 'actually-jpeg.png');
  const emptyPngPath = path.join(dir, 'empty.png');
  const truncatedPngPath = path.join(dir, 'truncated.png');
  const truncatedJpegPath = path.join(dir, 'truncated.jpg');
  const disguisedPngPath = path.join(dir, 'disguised.png');
  const validBmpPath = path.join(dir, 'valid.bmp');
  const corruptBmpPath = path.join(dir, 'corrupt.bmp');
  const textPath = path.join(dir, 'notes.txt');
  const svgPath = path.join(dir, 'diagram.svg');
  const overCapPath = path.join(dir, 'huge.png');

  await fs.writeFile(validPngPath, PNG_RGB_4X3);
  await fs.writeFile(misnamedJpegPath, JPEG_BASE_4X3);
  await fs.writeFile(emptyPngPath, Buffer.alloc(0));
  await fs.writeFile(truncatedPngPath, PNG_RGB_4X3.subarray(0, PNG_RGB_4X3.length - 12));
  await fs.writeFile(truncatedJpegPath, JPEG_BASE_4X3.subarray(0, JPEG_BASE_4X3.length - 2));
  await fs.writeFile(disguisedPngPath, '<html>not a png</html>');
  await fs.writeFile(validBmpPath, BMP_RGB_4X3);
  await fs.writeFile(corruptBmpPath, Buffer.from([0x42, 0x4d, 0x00, 0x01]));
  await fs.writeFile(textPath, 'hello world');
  await fs.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const fh = await fs.open(overCapPath, 'w');
  await fh.truncate(ACP_MAX_IMAGE_BYTES + 1);
  await fh.close();

  // Bounded single-open file readers enforce maxBytes cleanly (both async & sync).
  const boundedOk = await readBoundedFile(validPngPath, 1024);
  assert.equal(boundedOk.ok, true);
  assert.equal(boundedOk.buffer.equals(PNG_RGB_4X3), true);
  const boundedOver = await readBoundedFile(overCapPath, ACP_MAX_IMAGE_BYTES);
  assert.equal(boundedOver.ok, false);
  assert.equal(boundedOver.reason, 'exceeds_max_bytes');
  const boundedSyncOver = readBoundedFileSync(overCapPath, ACP_MAX_IMAGE_BYTES);
  assert.equal(boundedSyncOver.ok, false);
  assert.equal(boundedSyncOver.reason, 'exceeds_max_bytes');
  const boundedMissing = await readBoundedFile(path.join(dir, 'missing.png'), 1024);
  assert.equal(boundedMissing.ok, false);
  assert.equal(boundedMissing.reason, 'unreadable');

  // validateImageFile: skip vs rejectOversize policy + requireExists basename-only error.
  assert.equal((await validateImageFile(path.join(dir, 'missing.png'))).skipped, true);
  const reqMissing = await validateImageFile(path.join(dir, 'missing.png'), { requireExists: true });
  assert.equal(reqMissing.ok, false);
  assert.equal(reqMissing.code, 'unreadable');
  assert.doesNotMatch(reqMissing.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  assert.equal((await validateImageFile(overCapPath, { maxBytes: ACP_MAX_IMAGE_BYTES })).skipped, true);
  const rejectOver = await validateImageFile(overCapPath, {
    maxBytes: ACP_MAX_IMAGE_BYTES,
    rejectOversize: true,
  });
  assert.equal(rejectOver.ok, false);
  assert.equal(rejectOver.code, 'too_large');
  assert.match(rejectOver.message, /10 MB/);

  assert.equal((await validateImageFile(emptyPngPath)).code, 'empty');
  assert.equal((await validateImageFile(truncatedPngPath)).code, 'truncated');

  // validateAttachmentImages: accepts valid + non-image + SVG + SnapShot outline + folded pasted text + missing.
  const preflightOk = await validateAttachmentImages([
    { path: validPngPath, mimeType: 'image/png' },
    { path: misnamedJpegPath, mimeType: 'image/png' },
    { path: textPath, mimeType: 'text/plain' },
    { path: svgPath, mimeType: 'image/svg+xml' },
    { path: emptyPngPath, mimeType: 'text/markdown', snapshot: { kind: 'accessibility' } },
    { path: emptyPngPath, mimeType: 'image/png', pastedText: true },
    { path: path.join(dir, 'missing.png'), mimeType: 'image/png' },
  ]);
  assert.equal(preflightOk.length, 2);
  assert.equal(preflightOk[0].mimeType, 'image/png');
  assert.equal(preflightOk[1].mimeType, 'image/jpeg');

  // Claude/Codex nativeImageMimeTypes policy:
  // 1. Valid .bmp passes pre-flight so Claude/Codex can fall back to path-only delivery.
  const validBmpRes = await validateAttachmentImages([{ path: validBmpPath, mimeType: 'image/bmp' }], {
    nativeImageMimeTypes: NO_BMP_IMAGE_MIME_TYPES,
    maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
    rejectOversize: true,
  });
  assert.equal(validBmpRes.length, 1);
  assert.equal(validBmpRes[0].mimeType, 'image/bmp');

  // 2. Corrupt .bmp is STILL rejected even though Claude/Codex only path-attach BMPs.
  await assert.rejects(
    () =>
      validateAttachmentImages([{ path: corruptBmpPath, mimeType: 'image/bmp' }], {
        nativeImageMimeTypes: NO_BMP_IMAGE_MIME_TYPES,
        rejectOversize: true,
      }),
    (error) => error instanceof ImageValidationError && error.code === 'truncated'
  );

  // 3. Valid .bmp disguised as .png IS rejected as unsupported_format because Claude/Codex would try to inline it.
  await assert.rejects(
    () =>
      validateAttachmentImages([{ path: validBmpPath, mimeType: 'image/png' }], {
        nativeImageMimeTypes: NO_BMP_IMAGE_MIME_TYPES,
        rejectOversize: true,
      }),
    (error) => error instanceof ImageValidationError && error.code === 'unsupported_format'
  );

  // 4. Oversized native image rejected when rejectOversize: true (Claude/Codex), skipped when false (ACP).
  await assert.rejects(
    () =>
      validateAttachmentImages([{ path: overCapPath, mimeType: 'image/png' }], {
        nativeImageMimeTypes: NO_BMP_IMAGE_MIME_TYPES,
        maxBytes: ACP_MAX_IMAGE_BYTES,
        rejectOversize: true,
      }),
    (error) => error instanceof ImageValidationError && error.code === 'too_large'
  );
  const acpSkipOver = await validateAttachmentImages([{ path: overCapPath, mimeType: 'image/png' }], {
    nativeImageMimeTypes: SUPPORTED_IMAGE_MIME_TYPES,
    maxBytes: ACP_MAX_IMAGE_BYTES,
    rejectOversize: false,
  });
  assert.equal(acpSkipOver.length, 0);

  // Corrupt/empty/truncated/disguised images rejected with basename-only messages.
  for (const [badPath, expectedCode] of [
    [emptyPngPath, 'empty'],
    [truncatedPngPath, 'truncated'],
    [truncatedJpegPath, 'truncated'],
    [disguisedPngPath, 'unrecognized_format'],
    [corruptBmpPath, 'truncated'],
  ]) {
    await assert.rejects(
      () => validateAttachmentImages([{ path: badPath }]),
      (error) => {
        assert.ok(error instanceof ImageValidationError);
        assert.equal(error.code, expectedCode);
        assert.doesNotMatch(error.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      }
    );
  }

  // buildAcpPromptBlocks rejects corrupt images before building blocks & normalizes misnamed JPEG.
  await assert.rejects(
    () => buildAcpPromptBlocks('Inspect', [{ path: emptyPngPath, mimeType: 'image/png' }]),
    (error) => error instanceof ImageValidationError && error.code === 'empty'
  );
  await assert.rejects(
    () => buildAcpPromptBlocks('Inspect', [{ path: truncatedPngPath, mimeType: 'image/png' }]),
    (error) => error instanceof ImageValidationError && error.code === 'truncated'
  );
  await assert.rejects(
    () => buildAcpPromptBlocks('Inspect', [{ path: disguisedPngPath, mimeType: 'image/png' }]),
    (error) => error instanceof ImageValidationError && error.code === 'unrecognized_format'
  );
  const acpNormalized = await buildAcpPromptBlocks('Inspect', [
    { path: misnamedJpegPath, mimeType: 'image/png' },
  ]);
  assert.equal(acpNormalized[1].type, 'image');
  assert.equal(acpNormalized[1].mimeType, 'image/jpeg');

  assert.equal(SUPPORTED_IMAGE_MIME_TYPES.size, 5);
  console.log('ok  Pre-flight image validation tests passed');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
