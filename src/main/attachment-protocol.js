import { createReadStream } from 'node:fs';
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

const isInsideDirectory = (candidate, directory) => {
  const relative = path.relative(directory, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

const responseSecurityHeaders = (isSvg) => ({
  'content-security-policy': isSvg ? ATTACHMENT_SVG_RESPONSE_CSP : ATTACHMENT_RESPONSE_CSP,
  'x-content-type-options': 'nosniff',
  ...(isSvg ? { 'x-frame-options': 'DENY' } : {}),
});

/**
 * Protocol handler for `orion-attachment://` requests.
 * Canonicalizes paths via `fs.realpath` so symlinks inside the attachment
 * directory cannot escape to arbitrary files, attaches sandbox/nosniff headers,
 * and prevents framing `.svg` documents. When `url.hostname === 'remote'`,
 * fetches media on demand from the paired remote host into the local cache.
 */
export const createAttachmentProtocolHandler = ({
  getAttachmentDirectoryPath,
  resolveRemoteMedia,
}) => async (request) => {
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
          if (resolved?.ok && resolved.localPath) {
            const canonicalCandidate = await fs.realpath(resolved.localPath).catch(() => null);
            const isMediaPreview =
              canonicalCandidate &&
              mediaPreviewExtensions.has(path.extname(canonicalCandidate).toLowerCase());
            if (canonicalCandidate && isMediaPreview) {
              const candidateStats = await fs.stat(canonicalCandidate).catch(() => null);
              if (candidateStats?.isFile()) {
                filePath = canonicalCandidate;
                stats = candidateStats;
              }
            }
          }
        }
      }
    } else {
      // The renderer may pass several `path` candidates for one media
      // reference (e.g. a relative markdown path resolved against the project
      // dir and against the grok session dir) — serve the first that exists.
      const requestedPaths = url.searchParams.getAll('path');
      const attachmentDir = path.resolve(getAttachmentDirectoryPath());
      const canonicalAttachmentDir = await fs.realpath(attachmentDir).catch(() => attachmentDir);
      const candidatePaths = requestedPaths.length
        ? requestedPaths.map((requestedPath) =>
            path.resolve(
              /^~[\\/]/.test(requestedPath)
                ? path.join(os.homedir(), requestedPath.slice(2))
                : requestedPath
            )
          )
        : [
            path.resolve(
              attachmentDir,
              path.basename(decodeURIComponent(url.pathname.replace(/^\/+/, '')))
            ),
          ];

      for (const candidate of candidatePaths) {
        const canonicalCandidate = await fs.realpath(candidate).catch(() => null);
        if (!canonicalCandidate) continue;
        const isSavedAttachment = isInsideDirectory(canonicalCandidate, canonicalAttachmentDir);
        const isMediaPreview = mediaPreviewExtensions.has(
          path.extname(canonicalCandidate).toLowerCase()
        );
        if (!isSavedAttachment && !isMediaPreview) continue;
        const candidateStats = await fs.stat(canonicalCandidate).catch(() => null);
        if (candidateStats?.isFile()) {
          filePath = canonicalCandidate;
          stats = candidateStats;
          break;
        }
      }
    }
    if (!filePath) {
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

    return new Response(Readable.toWeb(createReadStream(filePath, { start, end })), {
      status,
      headers,
    });
  } catch {
    return new Response('Not found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...responseSecurityHeaders(false),
      },
    });
  }
};
