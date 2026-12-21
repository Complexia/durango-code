import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ACP_MAX_IMAGE_BYTES,
  ACP_MAX_PDF_BYTES,
  ACP_MAX_TEXT_BYTES,
  ACP_MAX_TOTAL_BYTES,
  ACP_MAX_VIDEO_BYTES,
  NATIVE_IMAGE_MIME_TYPES,
  buildAcpPromptBlocks,
  normalizeMimeType,
  resolveAttachmentMimeType,
} from '../src/main/acp-prompt-blocks.js';
import { claudeUserContent } from '../src/main/claude-input.js';
import { buildValidatedImageCache, validateAttachmentImages } from '../src/main/image-validation.js';

// --- normalizeMimeType & resolveAttachmentMimeType -------------------------

assert.equal(normalizeMimeType('image/png; charset=binary'), 'image/png');
assert.equal(normalizeMimeType('image/jpg'), 'image/jpeg');
assert.equal(normalizeMimeType('  TEXT/PLAIN ; charset=utf-8  '), 'text/plain');
assert.equal(normalizeMimeType('application/pdf; version=1.7'), 'application/pdf');
assert.equal(normalizeMimeType(''), '');
assert.equal(normalizeMimeType(null), '');
assert.equal(normalizeMimeType(undefined), '');

// Parameterized, generic, and missing MIME types (shared by ACP, Claude, and Codex).
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'image/png; charset=binary' }, '/tmp/shot.bin'),
  'image/png'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'image/*' }, '/tmp/photo.JPG'),
  'image/jpeg'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'application/octet-stream' }, '/tmp/report.pdf'),
  'application/pdf'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: '' }, '/tmp/diagram.webp'),
  'image/webp'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/bitmap.bmp'),
  'image/bmp'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/voice.mp3'),
  'audio/mpeg'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/clip.wav'),
  'audio/wav'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/memo.m4a'),
  'audio/mp4'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/track.ogg'),
  'audio/ogg'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/lossless.flac'),
  'audio/flac'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/sound.aac'),
  'audio/aac'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'audio/webm; codecs=opus' }, '/tmp/voice.webm'),
  'audio/webm'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'audio/*' }, '/tmp/voice.webm'),
  'audio/webm'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/app.tsx'),
  'text/typescript'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/config.yaml'),
  'application/yaml'
);
assert.equal(
  resolveAttachmentMimeType({}, '/tmp/main.rs'),
  'text/x-rust'
);
assert.equal(
  resolveAttachmentMimeType({ mimeType: 'application/pdf; charset=binary' }, '/tmp/noext'),
  'application/pdf'
);

// --- buildAcpPromptBlocks --------------------------------------------------

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-acp-blocks-'));

try {
  // 1. Empty prompt with no attachments still emits one text block; empty prompt with image omits empty text block.
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  const bmpBytes = Buffer.from([
    0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00,
    0x28, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
    0x18, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  assert.deepEqual(await buildAcpPromptBlocks('', []), [{ type: 'text', text: '' }]);

  const pngPath = path.join(dir, 'screen.png');
  await fs.writeFile(pngPath, pngBytes);

  const emptyPromptWithImage = await buildAcpPromptBlocks('', [{ path: pngPath, mimeType: 'image/png' }]);
  assert.deepEqual(emptyPromptWithImage, [
    { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
  ]);

  // 2. Images, MIME params, generic MIME fallback, deduplication across non-normalized paths, and image:false gating.
  const subDir = path.join(dir, 'sub');
  await fs.mkdir(subDir);
  const bmpPath = path.join(dir, 'icon.bmp');
  await fs.writeFile(bmpPath, bmpBytes);
  const nonNormalizedPng = path.join(subDir, '..', 'screen.png');

  const imageBlocks = await buildAcpPromptBlocks('Inspect these', [
    { path: pngPath, mimeType: 'image/png; charset=binary' },
    { path: nonNormalizedPng, mimeType: 'image/png' },
    { path: bmpPath, mimeType: 'image/*' },
    { path: path.join(dir, 'missing.png'), mimeType: 'image/png' },
  ]);
  assert.deepEqual(imageBlocks, [
    { type: 'text', text: 'Inspect these' },
    { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
    { type: 'image', data: bmpBytes.toString('base64'), mimeType: 'image/bmp' },
  ]);

  // Corrupt/truncated/empty images fail pre-flight rather than being sent to the provider.
  const corruptPngPath = path.join(dir, 'corrupt.png');
  await fs.writeFile(corruptPngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await assert.rejects(
    buildAcpPromptBlocks('Inspect corrupt', [{ path: corruptPngPath, mimeType: 'image/png' }]),
    (error) => error?.name === 'ImageValidationError' && /corrupt\.png/.test(error.message)
  );

  const imagesDisabled = await buildAcpPromptBlocks(
    'No images',
    [{ path: pngPath, mimeType: 'image/png' }],
    { image: false }
  );
  assert.deepEqual(imagesDisabled, [{ type: 'text', text: 'No images' }]);

  // 3. Audio gating: skipped unless promptCapabilities.audio === true.
  const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1');
  const wavPath = path.join(dir, 'clip.wav');
  await fs.writeFile(wavPath, wavBytes);

  const audioSkipped = await buildAcpPromptBlocks('Listen', [{ path: wavPath }], { image: true });
  assert.deepEqual(audioSkipped, [{ type: 'text', text: 'Listen' }]);

  const audioIncluded = await buildAcpPromptBlocks(
    'Listen',
    [{ path: wavPath, mimeType: 'audio/wav; rate=16000' }],
    { image: true, audio: true }
  );
  assert.deepEqual(audioIncluded, [
    { type: 'text', text: 'Listen' },
    { type: 'audio', data: wavBytes.toString('base64'), mimeType: 'audio/wav' },
  ]);

  // 4. PDF resource_link: gated on embeddedContext === true.
  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
  const pdfPath = path.join(dir, 'spec.pdf');
  await fs.writeFile(pdfPath, pdfBytes);

  const pdfSkipped = await buildAcpPromptBlocks('Read PDF', [{ path: pdfPath }], { image: true });
  assert.deepEqual(pdfSkipped, [{ type: 'text', text: 'Read PDF' }]);

  const pdfIncluded = await buildAcpPromptBlocks(
    'Read PDF',
    [{ path: pdfPath, name: 'Architecture Spec.pdf', mimeType: 'application/octet-stream' }],
    { image: true, embeddedContext: true }
  );
  assert.deepEqual(pdfIncluded, [
    { type: 'text', text: 'Read PDF' },
    {
      type: 'resource_link',
      uri: pathToFileURL(pdfPath).href,
      name: 'Architecture Spec.pdf',
      mimeType: 'application/pdf',
      size: pdfBytes.length,
    },
  ]);

  // 5. Text/code files: UTF-8, UTF-16LE BOM, UTF-16BE BOM, binary NUL rejection, invalid UTF-8 rejection, folded pasted text.
  const utf8Path = path.join(dir, 'hello.ts');
  await fs.writeFile(utf8Path, 'export const greeting = "hello — world";\n', 'utf8');

  const utf16lePath = path.join(dir, 'utf16le.txt');
  const utf16leBody = 'UTF-16LE line ✓';
  await fs.writeFile(utf16lePath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16leBody, 'utf16le')]));

  const utf16bePath = path.join(dir, 'utf16be.md');
  const utf16beBody = 'UTF-16BE café';
  const lePayload = Buffer.from(utf16beBody, 'utf16le');
  const bePayload = Buffer.alloc(lePayload.length);
  for (let i = 0; i < lePayload.length; i += 2) {
    bePayload[i] = lePayload[i + 1];
    bePayload[i + 1] = lePayload[i];
  }
  await fs.writeFile(utf16bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]));

  const nulBinaryPath = path.join(dir, 'binary.txt');
  await fs.writeFile(nulBinaryPath, Buffer.from([0x61, 0x62, 0x00, 0x63]));

  const badUtf8Path = path.join(dir, 'invalid-utf8.txt');
  await fs.writeFile(badUtf8Path, Buffer.from([0x80, 0xff, 0xfe]));

  const pastedBySourcePath = path.join(dir, 'pasted-a.txt');
  await fs.writeFile(pastedBySourcePath, 'folded pasted content A', 'utf8');
  const pastedByFlagPath = path.join(dir, 'pasted-b.txt');
  await fs.writeFile(pastedByFlagPath, 'folded pasted content B', 'utf8');

  const textSkipped = await buildAcpPromptBlocks('Inspect code', [{ path: utf8Path }], { image: true });
  assert.deepEqual(textSkipped, [{ type: 'text', text: 'Inspect code' }]);

  const textBlocks = await buildAcpPromptBlocks(
    'Inspect code',
    [
      { path: utf8Path },
      { path: utf16lePath, mimeType: 'text/plain; charset=utf-16le' },
      { path: utf16bePath },
      { path: nulBinaryPath, mimeType: 'text/plain' },
      { path: badUtf8Path, mimeType: 'text/plain' },
      { path: pastedBySourcePath, mimeType: 'text/plain', source: { _tag: 'pasted-text' } },
      { path: pastedByFlagPath, mimeType: 'text/plain', pastedText: true },
    ],
    { image: true, embeddedContext: true }
  );
  assert.deepEqual(textBlocks, [
    { type: 'text', text: 'Inspect code' },
    {
      type: 'resource',
      resource: {
        uri: pathToFileURL(utf8Path).href,
        mimeType: 'text/typescript',
        text: 'export const greeting = "hello — world";\n',
      },
    },
    {
      type: 'resource',
      resource: {
        uri: pathToFileURL(utf16lePath).href,
        mimeType: 'text/plain',
        text: utf16leBody,
      },
    },
    {
      type: 'resource',
      resource: {
        uri: pathToFileURL(utf16bePath).href,
        mimeType: 'text/markdown',
        text: utf16beBody,
      },
    },
  ]);

  // 6. SnapShot accessibility outlines: inlined even without embeddedContext, deduplicated, missing file skipped.
  const outlinePath = path.join(dir, 'Safari - PR.snapshot.md');
  await fs.writeFile(outlinePath, 'SnapShot of Safari.\n\n- button "Merge" [10,20,80,30]\n', 'utf8');
  const outlineAttachment = {
    path: outlinePath,
    mimeType: 'text/markdown',
    snapshot: { kind: 'accessibility', appName: 'Safari', windowTitle: 'PR' },
  };
  const snapshotBlocks = await buildAcpPromptBlocks(
    'Look at this window',
    [
      { path: pngPath, mimeType: 'image/png', snapshot: { kind: 'image', appName: 'Safari' } },
      outlineAttachment,
      outlineAttachment,
      { ...outlineAttachment, path: path.join(dir, 'gone.snapshot.md') },
    ],
    { image: true }
  );
  assert.deepEqual(
    snapshotBlocks.map((block) => block.type),
    ['text', 'image', 'text']
  );
  assert.match(snapshotBlocks[2].text, /^<snapshot_app_text app="Safari"/);
  assert.match(snapshotBlocks[2].text, /- button "Merge" \[10,20,80,30\]/);

  // 7. Size caps: inline text cap falls back to lightweight resource_link, 10 MiB image cap drops oversized images,
  // and resource_link pointers for large PDFs do not consume the 50 MiB inline byte budget.
  const exactTextPath = path.join(dir, 'exact-1m.txt');
  await fs.writeFile(exactTextPath, Buffer.alloc(ACP_MAX_TEXT_BYTES, 0x61));
  const oversizeTextPath = path.join(dir, 'over-1m.txt');
  await fs.writeFile(oversizeTextPath, Buffer.alloc(ACP_MAX_TEXT_BYTES + 1, 0x61));

  const textCapBlocks = await buildAcpPromptBlocks(
    'Text cap',
    [{ path: exactTextPath }, { path: oversizeTextPath }],
    { embeddedContext: true }
  );
  assert.equal(textCapBlocks.length, 3);
  assert.equal(textCapBlocks[1].type, 'resource');
  assert.equal(textCapBlocks[1].resource.text.length, ACP_MAX_TEXT_BYTES);
  assert.equal(textCapBlocks[2].type, 'resource_link');
  assert.equal(textCapBlocks[2].size, ACP_MAX_TEXT_BYTES + 1);

  const oversizeImagePath = path.join(dir, 'over-10m.png');
  const overImgHandle = await fs.open(oversizeImagePath, 'w');
  await overImgHandle.truncate(ACP_MAX_IMAGE_BYTES + 1);
  await overImgHandle.close();

  const imageCapBlocks = await buildAcpPromptBlocks('Image cap', [{ path: oversizeImagePath }], {
    image: true,
  });
  assert.deepEqual(imageCapBlocks, [{ type: 'text', text: 'Image cap' }]);

  // Lightweight PDF resource_links stay path-referenced without consuming inline totalBytes,
  // so both PDFs and the subsequent small PNG are preserved.
  const bigPdfPath = path.join(dir, 'big-45m.pdf');
  const bigPdfHandle = await fs.open(bigPdfPath, 'w');
  await bigPdfHandle.truncate(45 * 1024 * 1024);
  await bigPdfHandle.close();

  const secondPdfPath = path.join(dir, 'extra-6m.pdf');
  const secondPdfHandle = await fs.open(secondPdfPath, 'w');
  await secondPdfHandle.truncate(6 * 1024 * 1024);
  await secondPdfHandle.close();

  const totalCapBlocks = await buildAcpPromptBlocks(
    'Total cap',
    [
      { path: bigPdfPath, mimeType: 'application/pdf' },
      { path: secondPdfPath, mimeType: 'application/pdf' },
      { path: pngPath, mimeType: 'image/png' },
    ],
    { image: true, embeddedContext: true }
  );
  assert.deepEqual(
    totalCapBlocks.map((block) => block.type),
    ['text', 'resource_link', 'resource_link', 'image']
  );
  assert.equal(totalCapBlocks[1].size, 45 * 1024 * 1024);
  assert.equal(totalCapBlocks[2].size, 6 * 1024 * 1024);

  const overTotalPdfPath = path.join(dir, 'over-50m.pdf');
  const overTotalHandle = await fs.open(overTotalPdfPath, 'w');
  await overTotalHandle.truncate(ACP_MAX_TOTAL_BYTES + 1);
  await overTotalHandle.close();
  const overTotalBlocks = await buildAcpPromptBlocks('Over 50M', [{ path: overTotalPdfPath }], {
    embeddedContext: true,
  });
  assert.equal(overTotalBlocks.length, 2);
  assert.equal(overTotalBlocks[0].text, 'Over 50M');
  assert.equal(overTotalBlocks[1].type, 'resource_link');
  assert.equal(overTotalBlocks[1].size, ACP_MAX_TOTAL_BYTES + 1);

  // 8. Multimodal embeddedMedia (agy 1.6.x): embeds valid PDFs and video clips as base64
  // resource blobs within caps, while falling back to resource_link for invalid/oversized files.
  const embeddedPdfBlocks = await buildAcpPromptBlocks(
    'Read inline PDF',
    [{ path: pdfPath, name: 'Architecture Spec.pdf', mimeType: 'application/pdf' }],
    { image: true, audio: true, embeddedContext: true, embeddedMedia: true }
  );
  assert.deepEqual(embeddedPdfBlocks, [
    { type: 'text', text: 'Read inline PDF' },
    {
      type: 'resource',
      resource: {
        uri: pathToFileURL(pdfPath).href,
        mimeType: 'application/pdf',
        blob: pdfBytes.toString('base64'),
      },
    },
  ]);

  const badPdfPath = path.join(dir, 'not-a-pdf.pdf');
  await fs.writeFile(badPdfPath, Buffer.from('plain text masquerading as pdf', 'utf8'));
  const badPdfBlocks = await buildAcpPromptBlocks(
    'Fallback bad PDF',
    [{ path: badPdfPath, mimeType: 'application/pdf' }],
    { embeddedContext: true, embeddedMedia: true }
  );
  assert.equal(badPdfBlocks[1].type, 'resource_link');

  const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const mp4Path = path.join(dir, 'demo.mp4');
  await fs.writeFile(mp4Path, mp4Bytes);
  const videoEmbedded = await buildAcpPromptBlocks(
    'Watch clip',
    [{ path: mp4Path }],
    { embeddedContext: true, embeddedMedia: true }
  );
  assert.deepEqual(videoEmbedded, [
    { type: 'text', text: 'Watch clip' },
    {
      type: 'resource',
      resource: {
        uri: pathToFileURL(mp4Path).href,
        mimeType: 'video/mp4',
        blob: mp4Bytes.toString('base64'),
      },
    },
  ]);

  const videoLinkOnly = await buildAcpPromptBlocks(
    'Link clip',
    [{ path: mp4Path }],
    { embeddedContext: true }
  );
  assert.equal(videoLinkOnly[1].type, 'resource_link');
  assert.equal(videoLinkOnly[1].mimeType, 'video/mp4');

  const oversizeVideoPath = path.join(dir, 'huge.mp4');
  const oversizeVideoHandle = await fs.open(oversizeVideoPath, 'w');
  await oversizeVideoHandle.truncate(ACP_MAX_VIDEO_BYTES + 1);
  await oversizeVideoHandle.close();
  const oversizeVideoBlocks = await buildAcpPromptBlocks(
    'Oversize clip',
    [{ path: oversizeVideoPath }],
    { embeddedContext: true, embeddedMedia: true }
  );
  assert.equal(oversizeVideoBlocks[1].type, 'resource_link');
  assert.equal(oversizeVideoBlocks[1].size, ACP_MAX_VIDEO_BYTES + 1);
  assert.ok(ACP_MAX_PDF_BYTES > 0);

  // --- Validated image buffer reuse (no second disk read or decode) ----------
  const cachedPngPath = path.join(dir, 'cached-once.png');
  await fs.copyFile(pngPath, cachedPngPath);
  const validatedResults = await validateAttachmentImages(
    [{ path: cachedPngPath, mimeType: 'image/png' }],
    { nativeImageMimeTypes: NATIVE_IMAGE_MIME_TYPES, maxBytes: ACP_MAX_IMAGE_BYTES, retainBuffer: true }
  );
  assert.equal(validatedResults.length, 1);
  assert.ok(Buffer.isBuffer(validatedResults[0].buffer), 'retainBuffer returns validated Buffer');
  const validatedCache = buildValidatedImageCache(validatedResults);
  assert.equal(validatedCache.size, 1);
  // Remove the file from disk to prove neither ACP nor Claude re-reads it.
  await fs.unlink(cachedPngPath);
  const acpFromCache = await buildAcpPromptBlocks(
    'From cache',
    [{ path: cachedPngPath, mimeType: 'image/png' }],
    { image: true },
    { validatedImages: validatedCache }
  );
  assert.equal(acpFromCache.length, 2);
  assert.equal(acpFromCache[1].type, 'image');
  assert.equal(acpFromCache[1].mimeType, 'image/png');
  assert.equal(acpFromCache[1].data, validatedResults[0].buffer.toString('base64'));

  const claudeFromCache = await claudeUserContent(
    'Claude from cache',
    [{ path: cachedPngPath, mimeType: 'image/png' }],
    { validatedImages: validatedCache }
  );
  assert.equal(claudeFromCache.length, 2);
  assert.equal(claudeFromCache[1].type, 'image');
  assert.equal(claudeFromCache[1].source.media_type, 'image/png');
  assert.equal(claudeFromCache[1].source.data, validatedResults[0].buffer.toString('base64'));

  // Over-cap cached buffer must still fall back to path-only in buildAcpPromptBlocks.
  const oversizeCachePath = path.join(dir, 'cached-over-cap.png');
  const oversizeCache = new Map([
    [oversizeCachePath, { buffer: Buffer.alloc(ACP_MAX_IMAGE_BYTES + 1), mimeType: 'image/png' }],
  ]);
  const acpOverCap = await buildAcpPromptBlocks(
    'Over cap cache',
    [{ path: oversizeCachePath, mimeType: 'image/png' }],
    { image: true },
    { validatedImages: oversizeCache }
  );
  assert.deepEqual(acpOverCap, [{ type: 'text', text: 'Over cap cache' }]);

  // maxRetainTotalBytes caps total retained buffers while still validating all images.
  const capPngA = path.join(dir, 'cap-a.png');
  const capPngB = path.join(dir, 'cap-b.png');
  await fs.copyFile(pngPath, capPngA);
  await fs.copyFile(pngPath, capPngB);
  const pngSize = (await fs.stat(capPngA)).size;
  const cappedRetain = await validateAttachmentImages(
    [
      { path: capPngA, mimeType: 'image/png' },
      { path: capPngB, mimeType: 'image/png' },
    ],
    {
      nativeImageMimeTypes: NATIVE_IMAGE_MIME_TYPES,
      maxBytes: ACP_MAX_IMAGE_BYTES,
      retainBuffer: true,
      maxRetainTotalBytes: pngSize,
    }
  );
  assert.equal(cappedRetain.length, 2, 'validates all images even when retain cap is reached');
  assert.ok(Buffer.isBuffer(cappedRetain[0].buffer), 'first image retained within budget');
  assert.equal(cappedRetain[1].buffer, undefined, 'second image omits retained buffer past maxRetainTotalBytes');

  console.log('ok  ACP prompt blocks & cross-provider MIME normalization tests passed');
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
