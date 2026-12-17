import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { writeFileAtomic } from './atomic-write.js';
import { createSerialQueue } from './lib/async.js';
import { getMimeTypeForMediaPath, mediaPreviewExtensions } from './media.js';
import { ATTACHMENT_RESPONSE_CSP, ATTACHMENT_SVG_RESPONSE_CSP } from '../renderer-csp.js';

const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'document', 'embed', 'object']);

const isFrameDestination = (request) => {
  const dest = String(request?.destination || '').toLowerCase();
  if (FRAME_DESTINATIONS.has(dest)) return true;
  const fetchDest = String(request?.headers?.get?.('sec-fetch-dest') || '').toLowerCase();
  return FRAME_DESTINATIONS.has(fetchDest);
};

const isUnsafeWindowsPath = (value) => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:\\\\|\/\/|\\\/|\/\\)/.test(trimmed)) return true;
  if (/^\\\\[?.]\\/.test(trimmed) || /^\/\/[?.]\//.test(trimmed)) return true;
  return false;
};

const openVerifiedRegularFile = async (canonicalCandidate) => {
  if (!canonicalCandidate || isUnsafeWindowsPath(canonicalCandidate)) return null;
  let handle = null;
  try {
    const flags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0);
    handle = await fs.open(canonicalCandidate, flags);
    const [stats, lstats] = await Promise.all([handle.stat(), fs.lstat(canonicalCandidate)]);
    if (
      !stats.isFile() ||
      !lstats.isFile() ||
      stats.dev !== lstats.dev ||
      stats.ino !== lstats.ino
    ) {
      await handle.close().catch(() => {});
      return null;
    }
    return { handle, stats };
  } catch {
    await handle?.close().catch(() => {});
    return null;
  }
};

const isInsideDirectory = (candidate, directory) => {
  if (!candidate || !directory) return false;
  const prefix = directory.endsWith(path.sep) ? directory : `${directory}${path.sep}`;
  return candidate.startsWith(prefix);
};

const localCandidates = (url) => {
  const paths = [];
  for (const raw of url.searchParams.getAll('path')) {
    const trimmed = raw.trim();
    if (!trimmed || isUnsafeWindowsPath(trimmed)) continue;
    const expanded = /^~[\\/]/.test(trimmed)
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed;
    if (!isUnsafeWindowsPath(expanded)) paths.push(path.resolve(expanded));
  }
  return paths;
};

// Use the original Markdown target, not the resolved path. A relative link's
// base directory can disappear or change after landing. Message ids are UUIDs,
// so reusing a screenshot filename on another turn keeps both versions.
export const replyImagePathFor = (directory, message, source) => {
  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  const cleanSource = typeof source === 'string' ? source.trim() : '';
  if (!directory || !cleanMessage || !cleanSource || !getMimeTypeForMediaPath(cleanSource).startsWith('image/')) {
    return null;
  }
  const hash = createHash('sha256').update(JSON.stringify([cleanMessage, cleanSource])).digest('hex');
  return path.join(directory, `reply-${hash}${path.extname(cleanSource).toLowerCase()}`);
};

const replyImagePath = (directory, url) =>
  replyImagePathFor(directory, url.searchParams.get('message'), url.searchParams.get('source'));

export const MAX_REPLY_IMAGE_BYTES = 25 * 1024 * 1024;
// Many images may mount together. Bound memory to one image across IPC calls.
const replyCopies = createSerialQueue();

const copyVerifiedImageFile = async (canonical, destination, mime) => {
  if (!canonical || getMimeTypeForMediaPath(canonical) !== mime) return false;
  const opened = await openVerifiedRegularFile(canonical);
  if (!opened) return false;
  const { handle, stats } = opened;
  try {
    if (!stats.size || stats.size > MAX_REPLY_IMAGE_BYTES) return false;
    // Read only the verified descriptor, bounded even if the file grows.
    const data = Buffer.allocUnsafe(stats.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) return false;
      offset += bytesRead;
    }
    await writeFileAtomic(destination, data, { mode: 0o600 });
    return true;
  } finally {
    await handle.close();
  }
};

const copyReplyImage = async (url, destination) => {
  // The streaming view and turn completion may both request the same copy.
  if (await fs.lstat(destination).catch(() => null)) return;
  const mime = getMimeTypeForMediaPath(destination);
  for (const candidate of localCandidates(url)) {
    const canonical = await fs.realpath(candidate).catch(() => null);
    if (await copyVerifiedImageFile(canonical, destination, mime)) return;
  }
};

const copyRemoteReplyImage = async (url, destination, { getRemoteAttachmentCacheDir, resolveRemoteMedia }) => {
  if (typeof resolveRemoteMedia !== 'function' || typeof getRemoteAttachmentCacheDir !== 'function') return;
  if (await fs.lstat(destination).catch(() => null)) return;
  const machineId = url.searchParams.get('machineId')?.trim() ?? '';
  const href = url.searchParams.get('href')?.trim() ?? '';
  if (!machineId || !href) return;
  const threadId = url.searchParams.get('threadId')?.trim() ?? '';
  const projectId = url.searchParams.get('projectId')?.trim() ?? '';
  const messageId = url.searchParams.get('message')?.trim() ?? '';
  const source = url.searchParams.get('source')?.trim() ?? '';
  const baseDirs = url.searchParams
    .getAll('baseDir')
    .map((dir) => dir.trim())
    .filter(Boolean);
  const resolved = await resolveRemoteMedia({
    machineId,
    href,
    ...(threadId ? { threadId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(source ? { source } : {}),
    ...(baseDirs.length ? { baseDirs } : {}),
    allowStaleCache: true,
  });
  const rawRemoteCacheDir = getRemoteAttachmentCacheDir();
  const canonicalRemoteCacheDir =
    typeof rawRemoteCacheDir === 'string' &&
    rawRemoteCacheDir.trim() &&
    !isUnsafeWindowsPath(rawRemoteCacheDir)
      ? await fs.realpath(path.resolve(rawRemoteCacheDir.trim())).catch(() => null)
      : null;
  if (
    !canonicalRemoteCacheDir ||
    !resolved?.ok ||
    typeof resolved.localPath !== 'string' ||
    !resolved.localPath.trim() ||
    isUnsafeWindowsPath(resolved.localPath)
  ) {
    return;
  }
  const canonicalCandidate = await fs.realpath(path.resolve(resolved.localPath.trim())).catch(() => null);
  if (!canonicalCandidate || !isInsideDirectory(canonicalCandidate, canonicalRemoteCacheDir)) return;
  const mime = getMimeTypeForMediaPath(destination);
  await copyVerifiedImageFile(canonicalCandidate, destination, mime);
};

// Only the desktop bridge can request a copy. Loading a protocol URL (e.g.
// from a Markdown preview) never causes writes or downloads remote media.
export const preserveReplyImages = async (
  directory,
  urls,
  { getRemoteAttachmentCacheDir, resolveRemoteMedia } = {}
) => {
  if (!Array.isArray(urls)) return;
  for (const raw of urls.slice(0, 32)) {
    try {
      if (typeof raw !== 'string' || raw.length > 32768) continue;
      const url = new URL(raw);
      if (url.protocol !== 'orion-attachment:' || url.pathname !== '/media') continue;
      const destination = replyImagePath(directory, url);
      if (!destination) continue;
      if (url.host === 'local') {
        await replyCopies.enqueue(() => copyReplyImage(url, destination));
      } else if (url.host === 'remote') {
        await replyCopies.enqueue(() =>
          copyRemoteReplyImage(url, destination, { getRemoteAttachmentCacheDir, resolveRemoteMedia })
        );
      }
    } catch {
      // A missing source or a full disk must not affect the turn or other images.
    }
  }
};

const responseSecurityHeaders = (isSvg) => ({
  'content-security-policy': isSvg ? ATTACHMENT_SVG_RESPONSE_CSP : ATTACHMENT_RESPONSE_CSP,
  'x-content-type-options': 'nosniff',
  ...(isSvg ? { 'x-frame-options': 'DENY' } : {}),
});

/**
 * Protocol handler for `orion-attachment://` requests.
 * Canonicalizes paths via `fs.realpath` so symlinks cannot escape the
 * attachment directory to serve non-media files, serves local media previews
 * (images, videos, PDFs) directly from disk while rejecting Windows UNC/device
 * paths, attaches sandbox/nosniff headers, and prevents framing `.svg`
 * documents. When `url.hostname === 'remote'`, fetches media on demand from
 * the paired remote host into the local remote cache dir (strictly contained).
 */
export const createAttachmentProtocolHandler = ({
  getAttachmentDirectoryPath,
  getRemoteAttachmentCacheDir,
  resolveRemoteMedia,
}) => async (request) => {
  let fileHandle = null;
  try {
    const url = new URL(request.url);
    let filePath = null;
    let stats = null;

    if (url.hostname === 'remote') {
      const rawAttachmentDir =
        typeof getAttachmentDirectoryPath === 'function' ? getAttachmentDirectoryPath() : null;
      const attachmentDir =
        typeof rawAttachmentDir === 'string' &&
        rawAttachmentDir.trim() &&
        !isUnsafeWindowsPath(rawAttachmentDir)
          ? path.resolve(rawAttachmentDir.trim())
          : null;
      const canonicalAttachmentDir = attachmentDir
        ? await fs.realpath(attachmentDir).catch(() => null)
        : null;
      const snapshot = replyImagePath(attachmentDir, url);
      if (snapshot && canonicalAttachmentDir) {
        const canonicalSnapshot = await fs.realpath(snapshot).catch(() => null);
        const isMediaPreview =
          canonicalSnapshot &&
          mediaPreviewExtensions.has(path.extname(canonicalSnapshot).toLowerCase());
        if (
          canonicalSnapshot &&
          isMediaPreview &&
          isInsideDirectory(canonicalSnapshot, canonicalAttachmentDir)
        ) {
          const opened = await openVerifiedRegularFile(canonicalSnapshot);
          if (opened) {
            filePath = canonicalSnapshot;
            fileHandle = opened.handle;
            stats = opened.stats;
          }
        }
      }
      if (!fileHandle && typeof resolveRemoteMedia === 'function') {
        const machineId = url.searchParams.get('machineId')?.trim() ?? '';
        const href = url.searchParams.get('href')?.trim() ?? '';
        const threadId = url.searchParams.get('threadId')?.trim() ?? '';
        const projectId = url.searchParams.get('projectId')?.trim() ?? '';
        const messageId = url.searchParams.get('message')?.trim() ?? '';
        const source = url.searchParams.get('source')?.trim() ?? '';
        const baseDirs = url.searchParams
          .getAll('baseDir')
          .map((dir) => dir.trim())
          .filter(Boolean);
        if (machineId && href) {
          const resolved = await resolveRemoteMedia({
            machineId,
            href,
            ...(threadId ? { threadId } : {}),
            ...(projectId ? { projectId } : {}),
            ...(messageId ? { messageId } : {}),
            ...(source ? { source } : {}),
            ...(baseDirs.length ? { baseDirs } : {}),
            allowStaleCache: Boolean(request.headers.get('range')),
          });
          const rawRemoteCacheDir =
            typeof getRemoteAttachmentCacheDir === 'function' ? getRemoteAttachmentCacheDir() : null;
          const canonicalRemoteCacheDir =
            typeof rawRemoteCacheDir === 'string' &&
            rawRemoteCacheDir.trim() &&
            !isUnsafeWindowsPath(rawRemoteCacheDir)
              ? await fs.realpath(path.resolve(rawRemoteCacheDir.trim())).catch(() => null)
              : null;
          if (
            canonicalRemoteCacheDir &&
            resolved?.ok &&
            typeof resolved.localPath === 'string' &&
            resolved.localPath.trim() &&
            !isUnsafeWindowsPath(resolved.localPath)
          ) {
            const canonicalCandidate = await fs
              .realpath(path.resolve(resolved.localPath.trim()))
              .catch(() => null);
            const isMediaPreview =
              canonicalCandidate &&
              mediaPreviewExtensions.has(path.extname(canonicalCandidate).toLowerCase());
            if (
              canonicalCandidate &&
              isMediaPreview &&
              isInsideDirectory(canonicalCandidate, canonicalRemoteCacheDir)
            ) {
              const opened = await openVerifiedRegularFile(canonicalCandidate);
              if (opened) {
                filePath = canonicalCandidate;
                fileHandle = opened.handle;
                stats = opened.stats;
              }
            }
          }
        }
      }
    } else {
      // The renderer may pass several `path` candidates for one media
      // reference (e.g. a relative markdown path resolved against the project
      // dir and against the grok session dir) — serve the first that exists
      // within the attachment directory or as a verified local media preview.
      const rawAttachmentDir =
        typeof getAttachmentDirectoryPath === 'function' ? getAttachmentDirectoryPath() : null;
      const attachmentDir =
        typeof rawAttachmentDir === 'string' &&
        rawAttachmentDir.trim() &&
        !isUnsafeWindowsPath(rawAttachmentDir)
          ? path.resolve(rawAttachmentDir.trim())
          : null;
      const canonicalAttachmentDir = attachmentDir
        ? await fs.realpath(attachmentDir).catch(() => null)
        : null;
      const candidatePaths = localCandidates(url);
      const snapshot = replyImagePath(attachmentDir, url);
      if (snapshot) candidatePaths.unshift(snapshot);
      if (!url.searchParams.has('path') && !snapshot && attachmentDir) {
        candidatePaths.push(
          path.resolve(
            attachmentDir,
            path.basename(decodeURIComponent(url.pathname.replace(/^\/+/, '')))
          )
        );
      }

      for (const candidate of candidatePaths) {
        if (isUnsafeWindowsPath(candidate)) continue;
        const canonicalCandidate = await fs.realpath(candidate).catch(() => null);
        if (!canonicalCandidate || isUnsafeWindowsPath(canonicalCandidate)) continue;
        const isSavedAttachment = Boolean(
          canonicalAttachmentDir && isInsideDirectory(canonicalCandidate, canonicalAttachmentDir)
        );
        const isMediaPreview = mediaPreviewExtensions.has(
          path.extname(canonicalCandidate).toLowerCase()
        );
        if (!isSavedAttachment && !isMediaPreview) continue;
        const opened = await openVerifiedRegularFile(canonicalCandidate);
        if (opened) {
          filePath = canonicalCandidate;
          fileHandle = opened.handle;
          stats = opened.stats;
          break;
        }
      }
    }
    if (!filePath || !fileHandle) {
      return new Response('Not found', {
        status: 404,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          ...responseSecurityHeaders(false),
        },
      });
    }

    const contentType = getMimeTypeForMediaPath(filePath);
    const isSvg =
      contentType === 'image/svg+xml' || path.extname(filePath).toLowerCase() === '.svg';

    if (isSvg && isFrameDestination(request)) {
      return new Response('SVG attachments cannot be framed.', {
        status: 403,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          ...responseSecurityHeaders(true),
        },
      });
    }

    const headers = {
      'content-type': contentType,
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      ...responseSecurityHeaders(isSvg),
    };

    if (stats.size === 0) {
      return new Response(new Uint8Array(), { headers });
    }

    // Honor Range requests so <video> can seek.
    let start = 0;
    let end = stats.size - 1;
    let status = 200;
    const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
    if (rangeMatch && (rangeMatch[1] || rangeMatch[2])) {
      if (rangeMatch[1]) {
        start = Number(rangeMatch[1]);
        if (rangeMatch[2]) end = Math.min(end, Number(rangeMatch[2]));
      } else {
        start = Math.max(0, stats.size - Number(rangeMatch[2]));
      }
      if (start > end || start >= stats.size) {
        return new Response('Range not satisfiable', {
          status: 416,
          headers: {
            'content-range': `bytes */${stats.size}`,
            ...responseSecurityHeaders(isSvg),
          },
        });
      }
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${stats.size}`;
    }
    headers['content-length'] = String(end - start + 1);

    const stream = fileHandle.createReadStream({ start, end, autoClose: true });
    try {
      const response = new Response(Readable.toWeb(stream), {
        status,
        headers,
      });
      fileHandle = null;
      return response;
    } catch (error) {
      stream.destroy();
      throw error;
    }
  } catch {
    return new Response('Not found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...responseSecurityHeaders(false),
      },
    });
  } finally {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
  }
};
