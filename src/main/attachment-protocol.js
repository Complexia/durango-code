import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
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
    const flags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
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

const resolveCanonicalAllowedRoots = async (getAllowedLocalRoots) => {
  if (typeof getAllowedLocalRoots !== 'function') return [];
  let rawRoots = [];
  try {
    const value = await getAllowedLocalRoots();
    if (Array.isArray(value)) rawRoots = value;
  } catch {
    return [];
  }
  const canonicalRoots = [];
  for (const rawRoot of rawRoots) {
    if (typeof rawRoot !== 'string') continue;
    const trimmed = rawRoot.trim();
    if (!trimmed || isUnsafeWindowsPath(trimmed)) continue;
    const expanded = /^~[\\/]/.test(trimmed) ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
    if (isUnsafeWindowsPath(expanded)) continue;
    const canonical = await fs.realpath(path.resolve(expanded)).catch(() => null);
    if (canonical && !isUnsafeWindowsPath(canonical) && !canonicalRoots.includes(canonical)) {
      canonicalRoots.push(canonical);
    }
  }
  return canonicalRoots;
};

const responseSecurityHeaders = (isSvg) => ({
  'content-security-policy': isSvg ? ATTACHMENT_SVG_RESPONSE_CSP : ATTACHMENT_RESPONSE_CSP,
  'x-content-type-options': 'nosniff',
  ...(isSvg ? { 'x-frame-options': 'DENY' } : {}),
});

/**
 * Protocol handler for `orion-attachment://` requests.
 * Canonicalizes paths via `fs.realpath` so symlinks cannot escape allowed
 * directories (the attachment directory or host-authoritative local roots for
 * media previews), attaches sandbox/nosniff headers, and prevents framing
 * `.svg` documents. When `url.hostname === 'remote'`, fetches media on demand
 * from the paired remote host into the local cache.
 */
export const createAttachmentProtocolHandler = ({
  getAttachmentDirectoryPath,
  getRemoteAttachmentCacheDir,
  resolveRemoteMedia,
  getAllowedLocalRoots,
}) => async (request) => {
  let fileHandle = null;
  try {
    const url = new URL(request.url);
    let filePath = null;
    let stats = null;

    if (url.hostname === 'remote') {
      if (typeof resolveRemoteMedia === 'function') {
        const machineId = url.searchParams.get('machineId')?.trim() ?? '';
        const href = url.searchParams.get('href')?.trim() ?? '';
        const threadId = url.searchParams.get('threadId')?.trim() ?? '';
        const projectId = url.searchParams.get('projectId')?.trim() ?? '';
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
      // within the attachment directory or an authorized local root.
      const requestedPaths = url.searchParams.getAll('path');
      const rawAttachmentDir =
        typeof getAttachmentDirectoryPath === 'function' ? getAttachmentDirectoryPath() : null;
      const attachmentDir =
        typeof rawAttachmentDir === 'string' &&
        rawAttachmentDir.trim() &&
        !isUnsafeWindowsPath(rawAttachmentDir)
          ? path.resolve(rawAttachmentDir.trim())
          : null;
      const [canonicalAttachmentDir, canonicalAllowedRoots] = await Promise.all([
        attachmentDir ? fs.realpath(attachmentDir).catch(() => null) : Promise.resolve(null),
        resolveCanonicalAllowedRoots(getAllowedLocalRoots),
      ]);
      const candidatePaths = [];
      if (requestedPaths.length) {
        for (const requestedPath of requestedPaths) {
          if (typeof requestedPath !== 'string') continue;
          const trimmed = requestedPath.trim();
          if (!trimmed || isUnsafeWindowsPath(trimmed)) continue;
          const expanded = /^~[\\/]/.test(trimmed)
            ? path.join(os.homedir(), trimmed.slice(2))
            : trimmed;
          if (isUnsafeWindowsPath(expanded)) continue;
          candidatePaths.push(path.resolve(expanded));
        }
      } else if (attachmentDir) {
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
        const isInAllowedLocalRoot = canonicalAllowedRoots.some((root) =>
          isInsideDirectory(canonicalCandidate, root)
        );
        const isMediaPreview = mediaPreviewExtensions.has(
          path.extname(canonicalCandidate).toLowerCase()
        );
        if (!isSavedAttachment && !(isInAllowedLocalRoot && isMediaPreview)) continue;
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
