import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isPreviewFilePath } from '../../app/codeFiles.ts';
import { MAX_REPLY_IMAGE_BYTES, replyImagePathFor } from '../attachment-protocol.js';
import { linkedFileCandidates } from '../linked-navigation.js';
import { getMimeTypeForMediaPath, mediaPreviewExtensions } from '../media.js';
import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_MIRRORED_ATTACHMENT_BYTES,
  MAX_REMOTE_LINKED_TEXT_BYTES,
  remoteState,
} from './state.js';

const MAX_LINKED_HREF_CHARS = 4096;
const MAX_LINKED_BASE_DIRS = 16;
const SAFE_SESSION_SEGMENT = /^[A-Za-z0-9._-]+$/;
const REPLY_IMAGE_EXT_PATTERN = /\.(?:apng|avif|gif|jpe?g|png|svg|webp)$/i;
const REPLY_IMAGE_MENTION_PATTERN =
  /(?<=^|[\s(])(?:file:\/\/|~\/|\/)[^\s`'"<>()[\]]*\.(?:apng|avif|gif|jpe?g|png|svg|webp)(?=$|[\s,;:!?)\]]|\.(?:\s|$))/gi;
const REPLY_IMAGE_EMBED_SPACE_PATTERN =
  /!\[[^\]\n]*\]\(\s*((?:file:\/\/|~\/|\/|[a-zA-Z]:[\\/])[^\r\n<>]*?[ \t][^\r\n<>]*?\.(?:apng|avif|gif|jpe?g|png|svg|webp))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/gi;

const decodeHrefPath = (value) => {
  if (typeof value !== 'string' || !/%[0-9a-f]{2}/i.test(value)) return typeof value === 'string' ? value : '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isExplicitLocalImageTarget = (value) => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('//') || !REPLY_IMAGE_EXT_PATTERN.test(trimmed)) return false;
  return trimmed.startsWith('/') || trimmed.startsWith('~/') || /^file:\/\//i.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);
};

let fromMarkdownPromise = null;
const loadFromMarkdown = () => {
  fromMarkdownPromise ??= import('mdast-util-from-markdown')
    .then((mod) => mod.fromMarkdown)
    .catch((error) => {
      fromMarkdownPromise = null;
      throw error;
    });
  return fromMarkdownPromise;
};

// Extract explicit local image targets referenced by a host agent reply
// (Markdown images, reference images, inline-code/link/prose paths), skipping
// fenced code blocks so code examples are never treated as live media paths.
const extractReplyImageTargets = async (content) => {
  if (typeof content !== 'string' || !/\.(?:apng|avif|gif|jpe?g|png|svg|webp)\b/i.test(content)) {
    return [];
  }
  const targets = new Set();
  const addTarget = (raw) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (isExplicitLocalImageTarget(trimmed)) targets.add(trimmed);
  };
  let tree;
  try {
    const fromMarkdown = await loadFromMarkdown();
    tree = fromMarkdown(content);
  } catch {
    return [];
  }
  const definitions = new Map();
  const references = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'code') return;
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if (node.type === 'imageReference' && node.identifier) {
      references.add(node.identifier);
    } else if (node.type === 'image' && node.url) {
      addTarget(node.url);
    } else if (node.type === 'link' && node.url) {
      addTarget(node.url);
    } else if (node.type === 'inlineCode' && node.value) {
      addTarget(node.value);
    } else if (node.type === 'text' && node.value) {
      if (node.value.includes('](')) {
        for (const match of node.value.matchAll(REPLY_IMAGE_EMBED_SPACE_PATTERN)) {
          addTarget(match[1]);
        }
      }
      if (node.value.includes('/')) {
        for (const match of node.value.matchAll(REPLY_IMAGE_MENTION_PATTERN)) {
          addTarget(match[0]);
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  visit(tree);
  for (const id of references) {
    const url = definitions.get(id);
    if (url) addTarget(url);
  }
  return [...targets];
};

const isMediaLinkedFilePath = (filePath) =>
  Boolean(filePath && mediaPreviewExtensions.has(path.extname(filePath).toLowerCase()));

const isUnsafeWindowsPath = (value) => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:\\\\|\/\/|\\\/|\/\\)/.test(trimmed)) return true;
  if (/^\\\\[?.]\\/.test(trimmed) || /^\/\/[?.]\//.test(trimmed)) return true;
  return false;
};

const hasUnsafeWindowsHref = (href) => {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (isUnsafeWindowsPath(trimmed)) return true;
  if (/%[0-9a-f]{2}/i.test(trimmed)) {
    try {
      if (isUnsafeWindowsPath(decodeURIComponent(trimmed))) return true;
    } catch {}
  }
  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'file:') return false;
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return true;
      let decodedPath = url.pathname;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {}
      if (
        isUnsafeWindowsPath(decodedPath) ||
        isUnsafeWindowsPath(decodedPath.replace(/^\/(?=[\\])/, ''))
      ) {
        return true;
      }
    } catch {
      const stripped = trimmed.replace(/^file:/i, '');
      if (isUnsafeWindowsPath(stripped.replace(/^\/+/, '//'))) return true;
    }
  }
  return false;
};

const antigravityBrainRoot = (homeDir) => {
  const configured = typeof process.env.ANTIGRAVITY_CLI_HOME === 'string'
    ? process.env.ANTIGRAVITY_CLI_HOME.trim()
    : '';
  const base =
    configured && !isUnsafeWindowsPath(configured)
      ? expandHomeDir(configured, homeDir)
      : path.join(homeDir, '.gemini', 'antigravity-cli');
  return path.join(path.resolve(base), 'brain');
};

const grokHomeRoot = (homeDir) => {
  const configured = typeof process.env.GROK_HOME === 'string'
    ? process.env.GROK_HOME.trim()
    : '';
  const base =
    configured && !isUnsafeWindowsPath(configured)
      ? expandHomeDir(configured, homeDir)
      : path.join(homeDir, '.grok');
  return path.resolve(base);
};

const safeSessionDir = (rootDir, sessionId) => {
  const value = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!value || value === '.' || value === '..' || !SAFE_SESSION_SEGMENT.test(value)) return null;
  return path.join(rootDir, value);
};

const expandHomeDir = (value, homeDir) =>
  /^~[\\/]/.test(value) ? path.join(homeDir, value.slice(2)) : value;

const isPathWithinRoot = (target, root) => {
  if (!target || !root) return false;
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
};

const isWithinAnyRoot = (target, roots) =>
  Boolean(target) && Array.isArray(roots) && roots.some((root) => isPathWithinRoot(target, root));

const canonicalizeDirectory = async (candidate, homeDir) => {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || isUnsafeWindowsPath(trimmed)) return null;
  const expanded = expandHomeDir(trimmed, homeDir);
  if (isUnsafeWindowsPath(expanded)) return null;
  const resolved = path.resolve(expanded);
  try {
    const canonical = await fs.realpath(resolved);
    if (isUnsafeWindowsPath(canonical)) return null;
    const stats = await fs.stat(canonical);
    return stats.isDirectory() ? canonical : null;
  } catch {
    return null;
  }
};

const collectThreadAuthoritativeDirs = (thread, projectById, homeDir) => {
  const dirs = [];
  if (!thread || typeof thread !== 'object') return dirs;
  const pushDir = (value) => {
    if (typeof value === 'string' && value.trim() && !dirs.includes(value)) dirs.push(value);
  };
  const workingDirs = [];
  const pushWorkingDir = (value) => {
    if (typeof value === 'string' && value.trim() && !workingDirs.includes(value)) {
      workingDirs.push(value);
    }
  };

  pushDir(thread?.durangoWorkspace?.workingDir);
  pushDir(thread?.durangoWorkspace?.path);
  pushWorkingDir(thread?.durangoWorkspace?.workingDir ?? thread?.durangoWorkspace?.path);
  if (Array.isArray(thread?.durangoWorkspaces)) {
    for (const ws of thread.durangoWorkspaces) {
      pushDir(ws?.workingDir);
      pushDir(ws?.path);
      pushWorkingDir(ws?.workingDir ?? ws?.path);
    }
  }
  if (typeof thread?.projectId === 'string') {
    const projectPath = projectById.get(thread.projectId)?.path;
    pushDir(projectPath);
    pushWorkingDir(projectPath);
  }

  const grokSessionId = thread?.agentSessionIds?.grok;
  if (typeof grokSessionId === 'string' && grokSessionId.trim()) {
    for (const workingDir of workingDirs) {
      const grokDir = safeSessionDir(
        path.join(grokHomeRoot(homeDir), 'sessions', encodeURIComponent(workingDir)),
        grokSessionId
      );
      pushDir(grokDir);
    }
  }

  const agySessionId = thread?.agentSessionIds?.antigravity;
  if (typeof agySessionId === 'string' && agySessionId.trim()) {
    const agyDir = safeSessionDir(antigravityBrainRoot(homeDir), agySessionId);
    pushDir(agyDir);
  }

  return dirs;
};

const resolveHostLinkedFileScope = async ({
  threadId = '',
  projectId = '',
  baseDirs = [],
  homeDir = os.homedir(),
  mediaOnly = false,
} = {}) => {
  let threadsIndex = null;
  if (typeof remoteState.deps?.readThreadsIndex === 'function') {
    try {
      threadsIndex = await remoteState.deps.readThreadsIndex();
    } catch {}
  }
  const indexEntries = Array.isArray(threadsIndex?.entries) ? threadsIndex.entries : [];

  let thread = null;
  const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
  if (cleanThreadId) {
    const entry = indexEntries.find((candidate) => candidate?.id === cleanThreadId);
    thread = entry?.shell ?? null;
    if (!thread && typeof remoteState.deps?.readThreadById === 'function') {
      try {
        thread = await remoteState.deps.readThreadById(cleanThreadId);
      } catch {}
    }
  }

  let projects = [];
  if (typeof remoteState.deps?.readStoreState === 'function') {
    try {
      const state = (await remoteState.deps.readStoreState()) ?? {};
      projects = [
        ...(state.noProject ? [state.noProject] : []),
        ...(Array.isArray(state.projects) ? state.projects : []),
      ].filter(Boolean);
    } catch {}
  }
  const projectById = new Map(
    projects.filter((candidate) => typeof candidate?.id === 'string' && candidate.id).map((candidate) => [candidate.id, candidate])
  );

  const targetProjectId =
    (typeof thread?.projectId === 'string' && thread.projectId) ||
    (typeof projectId === 'string' ? projectId.trim() : '');
  const project = targetProjectId ? projectById.get(targetProjectId) ?? null : null;

  // 1. Collect host-authoritative roots (never trusting caller-supplied baseDirs).
  const rawAllowedRoots = [];
  const pushRawRoot = (candidate) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (trimmed && !rawAllowedRoots.includes(trimmed)) rawAllowedRoots.push(trimmed);
  };

  for (const dir of collectThreadAuthoritativeDirs(thread, projectById, homeDir)) pushRawRoot(dir);
  pushRawRoot(project?.path);
  for (const registered of projects) pushRawRoot(registered?.path);
  if (!cleanThreadId) {
    for (const entry of indexEntries) {
      for (const dir of collectThreadAuthoritativeDirs(entry?.shell, projectById, homeDir)) {
        pushRawRoot(dir);
      }
    }
  }
  if (typeof remoteState.deps?.getAttachmentDirectoryPath === 'function') {
    try {
      pushRawRoot(remoteState.deps.getAttachmentDirectoryPath());
    } catch {}
  }
  if (mediaOnly) {
    if (typeof remoteState.deps?.getBrowserScreenshotsDirectory === 'function') {
      try {
        pushRawRoot(remoteState.deps.getBrowserScreenshotsDirectory());
      } catch {}
    }
    if (typeof remoteState.deps?.getDeviceScreenshotsDirectory === 'function') {
      try {
        pushRawRoot(remoteState.deps.getDeviceScreenshotsDirectory());
      } catch {}
    }
  }
  if (rawAllowedRoots.length > 0 && typeof homeDir === 'string' && homeDir.trim()) {
    pushRawRoot(path.join(homeDir, '.claude', 'plans'));
  }

  const allowedRoots = [];
  for (const rawRoot of rawAllowedRoots) {
    const canonical = await canonicalizeDirectory(rawRoot, homeDir);
    if (canonical && !allowedRoots.includes(canonical)) allowedRoots.push(canonical);
  }
  if (allowedRoots.length === 0) {
    return { allowedRoots: [], baseDirs: [] };
  }

  // 2. Build search baseDirs: filter caller-supplied baseDirs to those strictly
  //    contained inside host-authoritative canonical roots, then append the
  //    thread/project/provider directories in priority order.
  const resolvedBaseDirs = [];
  const pushCanonicalBaseDir = (canonical) => {
    if (canonical && !resolvedBaseDirs.includes(canonical)) resolvedBaseDirs.push(canonical);
  };

  if (Array.isArray(baseDirs)) {
    for (const dir of baseDirs.slice(0, MAX_LINKED_BASE_DIRS)) {
      const canonical = await canonicalizeDirectory(dir, homeDir);
      if (canonical && isWithinAnyRoot(canonical, allowedRoots)) {
        pushCanonicalBaseDir(canonical);
      }
    }
  }

  const authoritativePriorityDirs = [
    ...collectThreadAuthoritativeDirs(thread, projectById, homeDir),
    project?.path,
  ];
  for (const dir of authoritativePriorityDirs) {
    const canonical = await canonicalizeDirectory(dir, homeDir);
    if (canonical && isWithinAnyRoot(canonical, allowedRoots)) {
      pushCanonicalBaseDir(canonical);
    }
  }

  return { allowedRoots, baseDirs: resolvedBaseDirs };
};

/**
 * Resolve host-side base directories for a linked file request. Explicit
 * `baseDirs` (used when following a relative link inside an already-open remote
 * file) are filtered to host-authoritative canonical roots and tried first,
 * followed by the host thread's workspace, project, and provider artifact/
 * session directories.
 */
export const resolveHostLinkedFileBaseDirs = async ({
  threadId = '',
  projectId = '',
  baseDirs = [],
  homeDir = os.homedir(),
} = {}) => {
  const { baseDirs: resolved } = await resolveHostLinkedFileScope({
    threadId,
    projectId,
    baseDirs,
    homeDir,
  });
  return resolved;
};

export const readLinkedFileChunk = async (
  handle,
  { size, offset, chunkBytes = ATTACHMENT_CHUNK_BYTES }
) => {
  const length = Math.min(chunkBytes, Math.max(0, size - offset));
  let bytesRead = 0;
  let slice = Buffer.alloc(0);
  if (length > 0) {
    const buffer = Buffer.alloc(length);
    ({ bytesRead } = await handle.read(buffer, 0, length, offset));
    slice = buffer.subarray(0, bytesRead);
  }
  const nextOffset =
    bytesRead > 0 && offset + bytesRead < size ? offset + bytesRead : null;
  return { slice, bytesRead, nextOffset };
};

const openAndReadVerifiedLinkedChunk = async (
  canonicalCandidate,
  { offset, mediaOnly, previewOverride = null, maxBytesOverride = null }
) => {
  const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
  let handle = null;
  try {
    handle = await fs.open(canonicalCandidate, openFlags);
    const [stats, lstats] = await Promise.all([handle.stat(), fs.lstat(canonicalCandidate)]);
    if (
      !stats.isFile() ||
      !lstats.isFile() ||
      stats.dev !== lstats.dev ||
      stats.ino !== lstats.ino
    ) {
      return null;
    }

    const preview = previewOverride ?? isPreviewFilePath(canonicalCandidate);
    const maxBytes =
      maxBytesOverride ??
      (preview || mediaOnly ? MAX_MIRRORED_ATTACHMENT_BYTES : MAX_REMOTE_LINKED_TEXT_BYTES);
    if (stats.size > maxBytes) {
      return {
        ok: false,
        tooLarge: true,
        error:
          preview || mediaOnly
            ? `The linked file exceeds the ${maxBytes / 1024 ** 2} MiB preview limit. Open it on the host.`
            : `The linked file exceeds the ${maxBytes / 1024 ** 2} MiB text limit. Open it on the host.`,
      };
    }
    if (offset > stats.size) {
      return { ok: false, error: 'Invalid file offset.' };
    }

    const { slice, nextOffset } = await readLinkedFileChunk(handle, {
      size: stats.size,
      offset,
    });

    return {
      ok: true,
      path: canonicalCandidate,
      preview,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      offset,
      data: slice.toString('base64'),
      nextOffset,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
};

/**
 * Host handler for `linkedFileRead`: resolves a linked file reference on this
 * machine (strictly contained within host-authoritative canonical workspace,
 * project, attachment, screenshot, and provider artifact directories, or a
 * preserved/referenced image of the host's own agent reply) and returns one
 * base64 chunk bounded under MAX_FRAME_BYTES.
 */
export const handleLinkedFileRead = async (message) => {
  const href = typeof message?.href === 'string' ? message.href.trim() : '';
  if (!href || href.length > MAX_LINKED_HREF_CHARS || hasUnsafeWindowsHref(href)) {
    return { ok: false, error: 'Invalid linked file reference.' };
  }
  const offset = Number(message?.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return { ok: false, error: 'Invalid file offset.' };
  }

  const homeDir = os.homedir();
  const mediaOnly = message?.media === true;
  const cleanThreadId = typeof message?.threadId === 'string' ? message.threadId.trim() : '';
  const cleanProjectId = typeof message?.projectId === 'string' ? message.projectId.trim() : '';
  const cleanMessageId = typeof message?.messageId === 'string' ? message.messageId.trim() : '';
  const cleanSource = typeof message?.source === 'string' ? message.source.trim() : '';
  const effectiveSource = cleanSource || decodeHrefPath(href);

  // 1. Prefer this host's preserved reply snapshot (`attachments/reply-<hash>`).
  //    It stays strictly inside the attachment directory and outlives workspace
  //    removal, `/tmp` cleanup, and browser-shot expiration.
  if (
    mediaOnly &&
    cleanMessageId &&
    effectiveSource &&
    typeof remoteState.deps?.getAttachmentDirectoryPath === 'function'
  ) {
    try {
      const rawAttachDir = remoteState.deps.getAttachmentDirectoryPath();
      const canonicalAttachDir = await canonicalizeDirectory(rawAttachDir, homeDir);
      const snapshotPath = canonicalAttachDir
        ? replyImagePathFor(canonicalAttachDir, cleanMessageId, effectiveSource)
        : null;
      if (snapshotPath && canonicalAttachDir) {
        const canonicalSnapshot = await fs.realpath(snapshotPath).catch(() => null);
        if (
          canonicalSnapshot &&
          !isUnsafeWindowsPath(canonicalSnapshot) &&
          isPathWithinRoot(canonicalSnapshot, canonicalAttachDir) &&
          isMediaLinkedFilePath(canonicalSnapshot)
        ) {
          const served = await openAndReadVerifiedLinkedChunk(canonicalSnapshot, {
            offset,
            mediaOnly: true,
            previewOverride: true,
          });
          if (served) return served;
        }
      }
    } catch {}
  }

  const safeInputBaseDirs = Array.isArray(message?.baseDirs)
    ? message.baseDirs.filter((dir) => typeof dir === 'string' && !isUnsafeWindowsPath(dir))
    : [];
  const { allowedRoots, baseDirs } = await resolveHostLinkedFileScope({
    threadId: cleanThreadId,
    projectId: cleanProjectId,
    baseDirs: safeInputBaseDirs,
    homeDir,
    mediaOnly,
  });

  const candidates = linkedFileCandidates(href, baseDirs, homeDir);

  if (allowedRoots.length > 0 && candidates.length > 0) {
    for (const candidate of candidates) {
      if (isUnsafeWindowsPath(candidate)) continue;
      if (mediaOnly && !isMediaLinkedFilePath(candidate)) continue;
      const canonicalCandidate = await fs.realpath(candidate).catch(() => null);
      if (
        !canonicalCandidate ||
        isUnsafeWindowsPath(canonicalCandidate) ||
        !isWithinAnyRoot(canonicalCandidate, allowedRoots)
      ) {
        continue;
      }
      if (mediaOnly && !isMediaLinkedFilePath(canonicalCandidate)) continue;

      const served = await openAndReadVerifiedLinkedChunk(canonicalCandidate, {
        offset,
        mediaOnly,
      });
      if (served) return served;
    }
  }

  // 3. Host-verified reply image fallback: when an agent reply on this host
  //    explicitly embeds or mentions a local image path outside workspace roots
  //    (e.g. `/tmp/shots/cream.jpg`) before a snapshot has been written, verify
  //    that the exact target appears in that agent message and serve only a
  //    non-symlink regular image file.
  if (
    mediaOnly &&
    cleanMessageId &&
    cleanThreadId &&
    typeof remoteState.deps?.readThreadById === 'function'
  ) {
    try {
      const fullThread = await remoteState.deps.readThreadById(cleanThreadId);
      const agentMessage = Array.isArray(fullThread?.messages)
        ? fullThread.messages.find((candidate) => candidate?.role === 'agent' && candidate?.id === cleanMessageId)
        : null;
      if (agentMessage && typeof agentMessage.content === 'string') {
        const referencedTargets = await extractReplyImageTargets(agentMessage.content);
        const requestedDecoded = decodeHrefPath(href);
        const continuationPaths = new Set(candidates);
        for (const target of referencedTargets) {
          const decodedTarget = decodeHrefPath(target);
          const directMatch =
            decodedTarget === effectiveSource ||
            target === effectiveSource ||
            decodedTarget === requestedDecoded ||
            target === href;
          if (!directMatch && offset === 0) continue;
          for (const targetCandidate of linkedFileCandidates(target, [], homeDir)) {
            if (isUnsafeWindowsPath(targetCandidate)) continue;
            if (!getMimeTypeForMediaPath(targetCandidate).startsWith('image/')) continue;
            const candidateLstat = await fs.lstat(targetCandidate).catch(() => null);
            if (!candidateLstat?.isFile()) continue;
            const canonicalCandidate = await fs.realpath(targetCandidate).catch(() => null);
            if (
              !canonicalCandidate ||
              isUnsafeWindowsPath(canonicalCandidate) ||
              !getMimeTypeForMediaPath(canonicalCandidate).startsWith('image/')
            ) {
              continue;
            }
            if (!directMatch && !continuationPaths.has(canonicalCandidate)) continue;
            const served = await openAndReadVerifiedLinkedChunk(canonicalCandidate, {
              offset,
              mediaOnly: true,
              previewOverride: true,
              maxBytesOverride: MAX_REPLY_IMAGE_BYTES,
            });
            if (served) return served;
          }
        }
      }
    } catch {}
  }

  return { ok: false, error: 'The linked file could not be found on that machine.' };
};
