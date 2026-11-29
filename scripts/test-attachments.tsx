import assert from 'node:assert/strict';

import {
  attachmentKindLabel,
  buildPromptWithAttachments,
  isHeicFile,
  isImageFile,
  isVideoFile,
} from '../src/app/attachments';
import {
  codeFilePreviewSrc,
  isPdfFilePath,
  isPreviewFilePath,
  isVideoFilePath,
} from '../src/app/codeFiles';
import { stepLightboxIndex, useImageLightbox } from '../src/app/imageLightbox';
import { linkedTaskAttachments } from '../src/app/promptContext';
import {
  ensureMediaExtension,
  getMimeTypeForMediaPath,
  mediaPreviewExtensions,
  videoMimeTypeByExtension,
} from '../src/main/media.js';

const pdfAttachment = {
  id: 'pdf-1',
  name: 'requirements.pdf',
  path: '/tmp/requirements.pdf',
  mimeType: 'application/pdf',
  size: 2048,
};
const imageAttachment = {
  id: 'image-1',
  name: 'diagram.png',
  path: '/tmp/diagram.png',
  mimeType: 'image/png',
  size: 1024,
};

assert.equal(attachmentKindLabel([pdfAttachment]), 'file');
assert.equal(attachmentKindLabel([imageAttachment]), 'image');
assert.equal(attachmentKindLabel([pdfAttachment, imageAttachment]), 'files');
assert.match(
  buildPromptWithAttachments('Summarize this', [pdfAttachment]),
  /Summarize this\n\nAttached file:\nUse these local file paths as references[\s\S]*requirements\.pdf: \/tmp\/requirements\.pdf/,
  'PDF attachments must be described by their readable local path'
);

assert.equal(isImageFile(new File(['image'], 'diagram.png', { type: '' })), true);
assert.equal(isHeicFile(new File(['image'], 'IMG_8336.HEIC', { type: '' })), true);
assert.equal(isHeicFile(new File(['image'], 'photo', { type: 'image/heif' })), true);
assert.equal(isHeicFile(new File(['image'], 'diagram.png', { type: 'image/png' })), false);
assert.equal(isVideoFile(new File(['video'], 'walkthrough.mov', { type: '' })), true);
assert.equal(ensureMediaExtension('pasted-image', 'image/png'), 'pasted-image.png');
assert.equal(ensureMediaExtension('screen-recording', 'video/quicktime'), 'screen-recording.mov');
assert.equal(ensureMediaExtension('diagram.webp', 'image/webp'), 'diagram.webp');
assert.equal(ensureMediaExtension('requirements', 'application/pdf'), 'requirements');
assert.equal(
  getMimeTypeForMediaPath(`/tmp/${ensureMediaExtension('pasted-image', 'image/png')}`),
  'image/png',
  'Copied extensionless media must retain a path-derived content type'
);

const boardAttachments = linkedTaskAttachments([
  {
    id: 'task-1',
    title: 'Read the spec',
    description: '',
    injected: false,
    attachments: [
      {
        id: 'attachment-1',
        name: 'spec.pdf',
        path: '/tmp/spec.pdf',
        mimeType: 'application/pdf',
        size: 42,
      },
    ],
  },
]);
assert.equal(boardAttachments[0]?.name, 'spec.pdf', 'Board PDFs must stay attached to the turn');

// Code tab preview predicates and URL encoding.
assert.equal(isPdfFilePath('/tmp/Report.PDF'), true);
assert.equal(isPdfFilePath('/tmp/report.pdf.txt'), false);
assert.equal(isPdfFilePath(null), false);
assert.equal(getMimeTypeForMediaPath('/tmp/report.pdf'), 'application/pdf');
assert.equal(mediaPreviewExtensions.has('.pdf'), true);
for (const extension of Object.keys(videoMimeTypeByExtension)) {
  assert.equal(isVideoFilePath(`/tmp/Recording${extension.toUpperCase()}`), true);
  assert.equal(isPreviewFilePath(`/tmp/Recording${extension}`), true);
}
for (const filePath of [null, undefined, '', '/tmp/clip.mp4.txt', '/tmp/clip.mp4/notes.md', '/tmp/clip.mp4?query']) {
  assert.equal(isVideoFilePath(filePath), false);
}
assert.equal(isPreviewFilePath('/tmp/report.PDF'), true);
assert.equal(isPreviewFilePath('/tmp/source.ts'), false);
const literalPath = '/tmp/録画 100%20 #1?.mp4';
const previewUrl = new URL(codeFilePreviewSrc(literalPath, 3));
assert.equal(previewUrl.searchParams.get('path'), literalPath);
assert.equal(previewUrl.searchParams.get('revision'), '3');

// Image lightbox navigation and gallery store.
assert.equal(stepLightboxIndex(0, 1, 3), 1);
assert.equal(stepLightboxIndex(2, 1, 3), 0, 'next from the last image wraps to the first');
assert.equal(stepLightboxIndex(0, -1, 3), 2, 'previous from the first image wraps to the last');
assert.equal(stepLightboxIndex(0, 1, 1), 0, 'a single image never moves');
assert.equal(stepLightboxIndex(0, -1, 0), 0, 'an empty gallery is a no-op');

const images = [
  { src: 'orion-attachment://local/image?path=%2Ftmp%2Fone.png', alt: 'one' },
  { src: 'orion-attachment://local/image?path=%2Ftmp%2Ftwo.png', alt: 'two' },
];
useImageLightbox.getState().open(images, 1);
assert.equal(useImageLightbox.getState().index, 1);
useImageLightbox.getState().step(1);
assert.equal(useImageLightbox.getState().index, 0, 'stepping past the end wraps');
useImageLightbox.getState().close();
assert.deepEqual(useImageLightbox.getState().images, []);
assert.equal(useImageLightbox.getState().index, 0);

console.log('Attachment tests passed.');
