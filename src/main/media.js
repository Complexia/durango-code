import path from 'node:path';

export const imageExtensionsByMimeType = {
  'image/apng': '.apng',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/gif': '.gif',
  'image/x-icon': '.ico',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/svg+xml': '.svg',
  'image/webp': '.webp',
};
export const imageMimeTypeByExtension = {
  ...Object.fromEntries(Object.entries(imageExtensionsByMimeType).map(([mimeType, ext]) => [ext, mimeType])),
  '.cur': 'image/x-icon',
  '.jfif': 'image/jpeg',
  '.jpe': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
};

export const videoMimeTypeByExtension = {
  '.avi': 'video/x-msvideo',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.ogv': 'video/ogg',
  '.webm': 'video/webm',
};

// Previews the renderer may load from arbitrary local paths (agent-referenced
// images/videos in markdown and PDFs in Code), beyond saved attachments.
export const mediaMimeTypeByExtension = {
  ...imageMimeTypeByExtension,
  ...videoMimeTypeByExtension,
  '.pdf': 'application/pdf',
};
export const mediaPreviewExtensions = new Set(Object.keys(mediaMimeTypeByExtension));

export const getMimeTypeForMediaPath = (filePath) =>
  mediaMimeTypeByExtension[path.extname(filePath).toLowerCase()] || 'application/octet-stream';

export const videoExtensionsByMimeType = Object.fromEntries(
  Object.entries(videoMimeTypeByExtension).map(([ext, mimeType]) => [mimeType, ext])
);

export const extensionFromMediaInput = (name, mimeType) => {
  const normalizedMimeType = String(mimeType || '').toLowerCase();
  const fromMime =
    imageExtensionsByMimeType[normalizedMimeType] || videoExtensionsByMimeType[normalizedMimeType];
  if (fromMime) return fromMime;

  const ext = path.extname(String(name || '')).toLowerCase();
  if (imageMimeTypeByExtension[ext] || videoMimeTypeByExtension[ext]) return ext;
  return normalizedMimeType.startsWith('video/') ? '.mp4' : '.png';
};

export const ensureMediaExtension = (name, mimeType) => {
  const normalizedName = String(name || '');
  const normalizedMimeType = String(mimeType || '').toLowerCase();
  if (!normalizedMimeType.startsWith('image/') && !normalizedMimeType.startsWith('video/')) {
    return normalizedName;
  }

  const ext = path.extname(normalizedName).toLowerCase();
  if (imageMimeTypeByExtension[ext] || videoMimeTypeByExtension[ext]) {
    return normalizedName;
  }
  return `${normalizedName}${extensionFromMediaInput(normalizedName, normalizedMimeType)}`;
};

export const sanitizeAttachmentName = (name) => {
  const baseName = path.basename(String(name || 'attachment')).replace(/[^\w.-]+/g, '-');
  const trimmed = baseName.replace(/^-+|-+$/g, '');
  return trimmed || 'attachment';
};
