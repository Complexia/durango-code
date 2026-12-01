import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { linkedFileCandidates } from '../linked-navigation.js';
import { mediaPreviewExtensions } from '../media.js';
import {
  ATTACHMENT_CHUNK_BYTES,
  MAX_MIRRORED_ATTACHMENT_BYTES,
  MAX_REMOTE_LINKED_TEXT_BYTES,
  remoteState,
} from './state.js';

const MAX_LINKED_HREF_CHARS = 4096;
const MAX_LINKED_BASE_DIRS = 16;
const SAFE_SESSION_SEGMENT = /^[A-Za-z0-9._-]+$/;

const isPreviewLinkedFilePath = (filePath) =>
  Boolean(filePath && /\.(pdf|mp4|webm|mov|m4v|ogv|mkv|avi)$/i.test(filePath));

const isMediaLinkedFilePath = (filePath) =>
  Boolean(filePath && mediaPreviewExtensions.has(path.extname(filePath).toLowerCase()));

const antigravityBrainRoot = (homeDir) => {
  const configured = typeof process.env.ANTIGRAVITY_CLI_HOME === 'string'
    ? process.env.ANTIGRAVITY_CLI_HOME.trim()
    : '';
  return path.join(path.resolve(configured || path.join(homeDir, '.gemini', 'antigravity-cli')), 'brain');
};

const safeSessionDir = (rootDir, sessionId) => {
  const value = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!value || value === '.' || value === '..' || !SAFE_SESSION_SEGMENT.test(value)) return null;
  return path.join(rootDir, value);
};

/**
 * Resolve host-side base directories for a linked file request. Explicit
 * `baseDirs` (used when following a relative link inside an already-open remote
 * file) are tried first, followed by the host thread's workspace, project, and
 * provider artifact/session directories.
 */
export const resolveHostLinkedFileBaseDirs = async ({
  threadId = '',
  projectId = '',
  baseDirs = [],
  homeDir = os.homedir(),
} = {}) => {
  const resolved = [];
  const pushDir = (candidate) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (!trimmed || resolved.includes(trimmed)) return;
    resolved.push(trimmed);
  };

  if (Array.isArray(baseDirs)) {
    for (const dir of baseDirs.slice(0, MAX_LINKED_BASE_DIRS)) pushDir(dir);
  }

  let thread = null;
  const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
  if (cleanThreadId) {
    try {
      const index = typeof remoteState.deps?.readThreadsIndex === 'function'
        ? await remoteState.deps.readThreadsIndex()
        : null;
      const entry = (index?.entries ?? []).find((candidate) => candidate?.id === cleanThreadId);
      thread = entry?.shell ?? null;
    } catch {}
    if (!thread && typeof remoteState.deps?.readThreadById === 'function') {
      try {
        thread = await remoteState.deps.readThreadById(cleanThreadId);
      } catch {}
    }
  }

  const targetProjectId =
    (typeof thread?.projectId === 'string' && thread.projectId) ||
    (typeof projectId === 'string' ? projectId.trim() : '');
  let project = null;
  if (targetProjectId && typeof remoteState.deps?.readStoreState === 'function') {
    try {
      const state = (await remoteState.deps.readStoreState()) ?? {};
      const projects = [
        ...(state.noProject ? [state.noProject] : []),
        ...(Array.isArray(state.projects) ? state.projects : []),
      ];
      project = projects.find((candidate) => candidate?.id === targetProjectId) ?? null;
    } catch {}
  }

  const workingDir =
    thread?.durangoWorkspace?.workingDir ??
    thread?.durangoWorkspace?.path ??
    project?.path ??
    null;

  pushDir(thread?.durangoWorkspace?.workingDir);
  pushDir(thread?.durangoWorkspace?.path);
  pushDir(project?.path);

  const grokSessionId = thread?.agentSessionIds?.grok;
  if (workingDir && typeof grokSessionId === 'string' && grokSessionId.trim()) {
    const grokDir = safeSessionDir(
      path.join(homeDir, '.grok', 'sessions', encodeURIComponent(workingDir)),
      grokSessionId
    );
    pushDir(grokDir);
  }

  const agySessionId = thread?.agentSessionIds?.antigravity;
  if (typeof agySessionId === 'string' && agySessionId.trim()) {
    pushDir(safeSessionDir(antigravityBrainRoot(homeDir), agySessionId));
  }

  return resolved;
};

/**
 * Host handler for `linkedFileRead`: resolves a linked file reference on this
 * machine (using the thread's actual workspace/project/artifact directories)
 * and returns one base64 chunk bounded under MAX_FRAME_BYTES.
 */
export const handleLinkedFileRead = async (message) => {
  const href = typeof message?.href === 'string' ? message.href.trim() : '';
  if (!href || href.length > MAX_LINKED_HREF_CHARS) {
    return { ok: false, error: 'Invalid linked file reference.' };
  }
  const offset = Number(message?.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return { ok: false, error: 'Invalid file offset.' };
  }

  const homeDir = os.homedir();
  const baseDirs = await resolveHostLinkedFileBaseDirs({
    threadId: typeof message?.threadId === 'string' ? message.threadId : '',
    projectId: typeof message?.projectId === 'string' ? message.projectId : '',
    baseDirs: Array.isArray(message?.baseDirs) ? message.baseDirs : [],
    homeDir,
  });
  const candidates = linkedFileCandidates(href, baseDirs, homeDir);
  if (candidates.length === 0) {
    return { ok: false, error: 'The linked file could not be found on that machine.' };
  }

  const mediaOnly = message?.media === true;

  for (const candidate of candidates) {
    let handle = null;
    try {
      if (mediaOnly) {
        if (!isMediaLinkedFilePath(candidate)) continue;
        const canonicalCandidate = await fs.realpath(candidate).catch(() => null);
        if (!canonicalCandidate || !isMediaLinkedFilePath(canonicalCandidate)) continue;
      }
      handle = await fs.open(candidate, 'r');
      const stats = await handle.stat();
      if (!stats.isFile()) continue;

      const preview = isPreviewLinkedFilePath(candidate);
      const maxBytes =
        preview || mediaOnly ? MAX_MIRRORED_ATTACHMENT_BYTES : MAX_REMOTE_LINKED_TEXT_BYTES;
      if (stats.size > maxBytes) {
        return {
          ok: false,
          tooLarge: true,
          error:
            preview || mediaOnly
              ? 'The linked file is too large to preview remotely.'
              : 'The linked file is too large to open remotely.',
        };
      }
      if (offset > stats.size) {
        return { ok: false, error: 'Invalid file offset.' };
      }

      const length = Math.min(ATTACHMENT_CHUNK_BYTES, stats.size - offset);
      const buffer = Buffer.alloc(length);
      if (length > 0) await handle.read(buffer, 0, length, offset);

      return {
        ok: true,
        path: candidate,
        preview,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        offset,
        data: buffer.toString('base64'),
        nextOffset: offset + length < stats.size ? offset + length : null,
      };
    } catch {
      // Try the next candidate base directory or stripped source location.
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return { ok: false, error: 'The linked file could not be found on that machine.' };
};
