import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  MAX_COPIED_DROP_MEDIA_BYTES,
  attachmentKindLabel,
  buildPromptWithAttachments,
  isHeicFile,
  isImageFile,
  isPathInsideAnyRoot,
  isVideoFile,
  remoteMediaSrc,
  saveFilesAsAttachments,
  shouldCopyDroppedAttachment,
} from '../src/app/attachments';
import {
  MarkdownBaseDirContext,
  MarkdownMedia,
  MarkdownRemoteContext,
} from '../src/app/markdown';
import {
  codeFilePreviewSrc,
  isPdfFilePath,
  isPreviewFilePath,
  isVideoFilePath,
} from '../src/app/codeFiles';
import { stepLightboxIndex, useImageLightbox } from '../src/app/imageLightbox';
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

// Remote inline markdown media routing.
const remoteUrl = new URL(
  remoteMediaSrc(
    '/home/user/shots/sidebar 1.png',
    { machineId: 'machine-omarchy', threadId: 'thread-42', projectId: 'proj-7' },
    ['/home/user/repo/docs']
  )
);
assert.equal(remoteUrl.protocol, 'orion-attachment:');
assert.equal(remoteUrl.hostname, 'remote');
assert.equal(remoteUrl.pathname, '/media');
assert.equal(remoteUrl.searchParams.get('machineId'), 'machine-omarchy');
assert.equal(remoteUrl.searchParams.get('href'), '/home/user/shots/sidebar 1.png');
assert.equal(remoteUrl.searchParams.get('threadId'), 'thread-42');
assert.equal(remoteUrl.searchParams.get('projectId'), 'proj-7');
assert.deepEqual(remoteUrl.searchParams.getAll('baseDir'), ['/home/user/repo/docs']);

const threadRemoteHtml = renderToStaticMarkup(
  <MarkdownRemoteContext.Provider
    value={{
      machineId: 'machine-omarchy',
      machineName: 'omarchy',
      threadId: 'thread-42',
      projectId: 'proj-7',
    }}
  >
    <MarkdownBaseDirContext.Provider value={['/Users/local-mac/repo']}>
      <MarkdownMedia src="/home/omarchy/shot.png" alt="Remote shot" />
    </MarkdownBaseDirContext.Provider>
  </MarkdownRemoteContext.Provider>
);
assert.match(threadRemoteHtml, /src="orion-attachment:\/\/remote\/media\?/);
assert.match(threadRemoteHtml, /machineId=machine-omarchy/);
assert.match(threadRemoteHtml, /threadId=thread-42/);
assert.doesNotMatch(
  threadRemoteHtml,
  /local-mac/,
  'Remote threads must not forward the controller machine local baseDirs'
);

const codePreviewRemoteHtml = renderToStaticMarkup(
  <MarkdownRemoteContext.Provider
    value={{ machineId: 'machine-omarchy', machineName: 'omarchy' }}
  >
    <MarkdownBaseDirContext.Provider value={['/home/omarchy/repo/docs']}>
      <MarkdownMedia src="./diagram.png" alt="Remote doc diagram" />
    </MarkdownBaseDirContext.Provider>
  </MarkdownRemoteContext.Provider>
);
assert.match(codePreviewRemoteHtml, /src="orion-attachment:\/\/remote\/media\?/);
assert.match(codePreviewRemoteHtml, /baseDir=%2Fhome%2Fomarchy%2Frepo%2Fdocs/);

const webImageInRemoteHtml = renderToStaticMarkup(
  <MarkdownRemoteContext.Provider
    value={{ machineId: 'machine-omarchy', machineName: 'omarchy', threadId: 'thread-42' }}
  >
    <MarkdownMedia src="https://example.com/pic.png" alt="Web pic" />
  </MarkdownRemoteContext.Provider>
);
assert.match(webImageInRemoteHtml, /src="https:\/\/example\.com\/pic\.png"/);

// Dropped/picked attachment copying policy for root containment.
assert.equal(
  isPathInsideAnyRoot('/Users/me/Desktop/projects/durango/code/icon.png', ['/Users/me/Desktop/projects/durango']),
  true
);
assert.equal(
  isPathInsideAnyRoot('/Users/me/Desktop/Screenshot 2026-12-05.png', ['/Users/me/Desktop/projects/durango']),
  false
);
assert.equal(
  isPathInsideAnyRoot('/Users/me/Desktop/projects/durango2/icon.png', ['/Users/me/Desktop/projects/durango']),
  false,
  'prefix-similar sibling folders must not match'
);
assert.equal(
  isPathInsideAnyRoot('/Users/me/Desktop/projects/durango/../Screenshot.png', ['/Users/me/Desktop/projects/durango']),
  false,
  'parent-directory traversal segments must not match'
);
assert.equal(
  isPathInsideAnyRoot('c:\\Users\\me\\repo\\assets\\shot.png', ['C:\\Users\\me\\repo']),
  true,
  'Windows drive-letter case and backslashes normalize cleanly'
);

const projectRoots = ['/Users/me/Desktop/projects/durango'];
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'Screenshot 2026-12-05 at 12.44.49\u202fPM.png', type: 'image/png', size: 4_500_000 },
    '/Users/me/Desktop/Screenshot 2026-12-05 at 12.44.49\u202fPM.png',
    projectRoots
  ),
  true,
  'Desktop screenshots outside project roots must be copied into attachment storage'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'clip.mov', type: 'video/quicktime', size: 12_000_000 },
    '/Users/me/Downloads/clip.mov',
    projectRoots
  ),
  true,
  'Dropped videos within size cap outside project roots must be copied'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'huge.mov', type: 'video/quicktime', size: MAX_COPIED_DROP_MEDIA_BYTES + 1 },
    '/Users/me/Downloads/huge.mov',
    projectRoots
  ),
  false,
  'Oversize videos must not be buffered into renderer memory'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'logo.png', type: 'image/png', size: 20_000 },
    '/Users/me/Desktop/projects/durango/assets/logo.png',
    projectRoots
  ),
  false,
  'Project-local images stay referenced at their real repo path'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'photo.heic', type: 'image/heic', size: 500_000 },
    '/Users/me/Desktop/projects/durango/assets/photo.heic',
    projectRoots
  ),
  true,
  'HEIC photos always route through saveAttachment for JPEG conversion'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'notes.txt', type: 'text/plain', size: 128 },
    '/Users/me/Desktop/notes.txt',
    projectRoots
  ),
  false,
  'Non-media files outside project roots stay referenced in place'
);
assert.equal(
  shouldCopyDroppedAttachment(
    { name: 'report.pdf', type: 'application/pdf', size: 4096 },
    '/Users/me/Desktop/report.pdf',
    projectRoots
  ),
  false,
  'PDF files render as file tiles and stay referenced in place'
);

// End-to-end saveFilesAsAttachments: Desktop screenshot copies via IPC, project image and Desktop txt keep paths.
{
  const prevWindow = (globalThis as { window?: unknown }).window;
  const savedCalls: Array<{ name: string; mimeType: string; byteLength: number }> = [];
  const desktopShot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'Screenshot 1.png', {
    type: 'image/png',
  });
  const projectIcon = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'icon.png', {
    type: 'image/png',
  });
  const desktopNotes = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  const filePaths = new Map<File, string>([
    [desktopShot, '/Users/me/Desktop/Screenshot 1.png'],
    [projectIcon, '/Users/me/Desktop/projects/durango/assets/icon.png'],
    [desktopNotes, '/Users/me/Desktop/notes.txt'],
  ]);
  (globalThis as { window?: unknown }).window = {
    orion: {
      getPathForFile: (file: File) => filePaths.get(file) ?? '',
      saveAttachment: async (input: { name: string; mimeType: string; data: ArrayBuffer }) => {
        savedCalls.push({
          name: input.name,
          mimeType: input.mimeType,
          byteLength: input.data.byteLength,
        });
        return {
          ok: true,
          attachment: {
            id: 'copied-1',
            name: 'Screenshot-1.png',
            path: '/Users/me/Library/Application Support/Orion/attachments/copied-1-Screenshot-1.png',
            mimeType: 'image/png',
            size: input.data.byteLength,
          },
        };
      },
    },
  };
  try {
    const attached = await saveFilesAsAttachments([desktopShot, projectIcon, desktopNotes], {
      allowedRoots: projectRoots,
    });
    assert.ok(attached);
    assert.equal(attached.length, 3);
    assert.equal(savedCalls.length, 1, 'only the Desktop screenshot should be copied via saveAttachment');
    assert.equal(savedCalls[0].name, 'Screenshot 1.png');
    assert.equal(
      attached[0].path,
      '/Users/me/Library/Application Support/Orion/attachments/copied-1-Screenshot-1.png'
    );
    assert.equal(attached[1].path, '/Users/me/Desktop/projects/durango/assets/icon.png');
    assert.equal(attached[2].path, '/Users/me/Desktop/notes.txt');
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
}

console.log('Attachment tests passed.');
