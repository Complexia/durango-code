import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Lightweight, persistent skill usage tracking stored at
// `<userData>/skill-usage.json` (with an injectable `filePath` parameter so
// unit tests can run cleanly without Electron).
//
// Disk format:
// {
//   "version": 1,
//   "skills": {
//     "<normalized-key>": {
//       "count": 3,
//       "lastUsedAt": "2026-01-01T00:00:00.000Z",
//       "lastProvider": "claude"
//     }
//   }
// }

const USAGE_FILE_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 500;
const require = createRequire(import.meta.url);

const cacheByPath = new Map();
let writeNonce = 0;

const resolveDefaultUsagePath = () => {
  try {
    const electron = require('electron');
    const userData = electron?.app?.getPath?.('userData');
    if (typeof userData === 'string' && userData.trim()) {
      return path.join(userData, 'skill-usage.json');
    }
  } catch {
    // Running outside Electron without an explicit filePath.
  }
  const fallbackDir = process.env.ORION_TEST_USERDATA || os.tmpdir();
  return path.join(fallbackDir, 'skill-usage.json');
};

const resolveUsagePath = (filePath) =>
  typeof filePath === 'string' && filePath.trim() ? path.resolve(filePath) : resolveDefaultUsagePath();

export const normalizeSkillUsageKey = (name) =>
  String(name || '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase();

const cloneUsageEntry = (entry) => ({
  count: entry.count,
  lastUsedAt: entry.lastUsedAt,
  lastProvider: entry.lastProvider,
});

const cloneSkillsMap = (skills) => {
  const out = {};
  for (const [key, entry] of Object.entries(skills)) {
    out[key] = cloneUsageEntry(entry);
  }
  return out;
};

const sanitizeLoadedData = (raw) => {
  const skills = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.skills && typeof raw.skills === 'object') {
    for (const [rawKey, entry] of Object.entries(raw.skills)) {
      const key = normalizeSkillUsageKey(rawKey);
      if (!key || !entry || typeof entry !== 'object') continue;
      const count = Number(entry.count);
      if (!Number.isFinite(count) || count < 0) continue;
      const lastUsedAt = typeof entry.lastUsedAt === 'string' && entry.lastUsedAt ? entry.lastUsedAt : '';
      const lastProvider =
        typeof entry.lastProvider === 'string' && entry.lastProvider.trim() ? entry.lastProvider.trim() : null;
      skills[key] = {
        count: Math.floor(count),
        lastUsedAt,
        lastProvider,
      };
    }
  }
  return { version: USAGE_FILE_VERSION, skills };
};

const getOrCreateState = (targetPath) => {
  let state = cacheByPath.get(targetPath);
  if (state) return state;

  let data = { version: USAGE_FILE_VERSION, skills: {} };
  try {
    const rawText = fs.readFileSync(targetPath, 'utf-8');
    const parsed = JSON.parse(rawText);
    data = sanitizeLoadedData(parsed);
  } catch {
    // Missing file, unreadable file, or corrupt JSON: start fresh cleanly.
  }

  state = {
    path: targetPath,
    data,
    dirty: false,
    timer: null,
    revision: 0,
    flushedRevision: 0,
    writeChain: Promise.resolve(),
  };
  cacheByPath.set(targetPath, state);
  return state;
};

const serializeUsageState = (data) => JSON.stringify({ version: USAGE_FILE_VERSION, skills: data.skills }, null, 2);

const writeStateAsync = (state) => {
  const targetRevision = state.revision;
  if (targetRevision <= state.flushedRevision && !state.dirty) return Promise.resolve();
  const payload = serializeUsageState(state.data);

  state.writeChain = state.writeChain
    .then(async () => {
      // Skip if a newer synchronous flush already wrote this or a newer revision.
      if (targetRevision <= state.flushedRevision) return;
      const dir = path.dirname(state.path);
      await fsp.mkdir(dir, { recursive: true });
      const tmpPath = `${state.path}.${process.pid}.${++writeNonce}.tmp`;
      try {
        await fsp.writeFile(tmpPath, payload, 'utf-8');
        if (targetRevision <= state.flushedRevision) {
          await fsp.unlink(tmpPath).catch(() => {});
          return;
        }
        await fsp.rename(tmpPath, state.path);
        if (targetRevision > state.flushedRevision) {
          state.flushedRevision = targetRevision;
        }
        if (state.flushedRevision >= state.revision) {
          state.dirty = false;
        }
      } catch (error) {
        await fsp.unlink(tmpPath).catch(() => {});
        console.error('[skills-usage] failed to persist skill usage:', error?.message || error);
      }
    })
    .catch(() => {});
  return state.writeChain;
};

const flushSingleStateSync = (state) => {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (!state.dirty && state.flushedRevision >= state.revision) return;

  const targetRevision = state.revision;
  const payload = serializeUsageState(state.data);
  const dir = path.dirname(state.path);
  const tmpPath = `${state.path}.${process.pid}.${++writeNonce}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, payload, 'utf-8');
    fs.renameSync(tmpPath, state.path);
    state.flushedRevision = Math.max(state.flushedRevision, targetRevision);
    state.dirty = false;
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    console.error('[skills-usage] failed to flush skill usage:', error?.message || error);
  }
};

export const loadSkillUsage = (filePath) => {
  const targetPath = resolveUsagePath(filePath);
  const state = getOrCreateState(targetPath);
  return {
    version: USAGE_FILE_VERSION,
    skills: cloneSkillsMap(state.data.skills),
  };
};

export const recordSkillUsage = (skillName, provider = null, filePath) => {
  const key = normalizeSkillUsageKey(skillName);
  if (!key) return null;

  const targetPath = resolveUsagePath(filePath);
  const state = getOrCreateState(targetPath);
  const existing = state.data.skills[key];
  const nextEntry = {
    count: (existing?.count || 0) + 1,
    lastUsedAt: new Date().toISOString(),
    lastProvider: typeof provider === 'string' && provider.trim() ? provider.trim() : null,
  };
  state.data.skills[key] = nextEntry;
  state.dirty = true;
  state.revision += 1;

  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    void writeStateAsync(state);
  }, DEFAULT_DEBOUNCE_MS);
  state.timer.unref?.();

  return cloneUsageEntry(nextEntry);
};

export const flushSkillUsage = (filePath) => {
  if (typeof filePath === 'string' && filePath.trim()) {
    const targetPath = path.resolve(filePath);
    const state = cacheByPath.get(targetPath);
    if (state) flushSingleStateSync(state);
    return;
  }
  for (const state of cacheByPath.values()) {
    flushSingleStateSync(state);
  }
};

export const getSkillUsageMap = (filePath) => {
  const targetPath = resolveUsagePath(filePath);
  const state = getOrCreateState(targetPath);
  return cloneSkillsMap(state.data.skills);
};

/** Clear in-memory cache (primarily for unit tests verifying cold reload from disk). */
export const resetSkillUsageCache = (filePath) => {
  if (typeof filePath === 'string' && filePath.trim()) {
    const targetPath = path.resolve(filePath);
    const state = cacheByPath.get(targetPath);
    if (state?.timer) clearTimeout(state.timer);
    cacheByPath.delete(targetPath);
    return;
  }
  for (const state of cacheByPath.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  cacheByPath.clear();
};

const SKILL_MD_PATH_RE =
  /(?:^|[\\/"'`\s(])(?:\.claude|\.agents|\.agent|\.gemini(?:[\\/](?:config|antigravity-cli))?)[\\/]skills[\\/]([^\\/:"'`\s)]+)[\\/]SKILL\.md(?:$|[\\/"'`\s):,?#])/i;

const collectCandidateStrings = (value, out, depth = 0) => {
  if (depth > 4 || value == null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return;
    out.push(trimmed);
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        collectCandidateStrings(JSON.parse(trimmed), out, depth + 1);
      } catch {
        // Not valid JSON; keep raw string.
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCandidateStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const field of Object.values(value)) {
      collectCandidateStrings(field, out, depth + 1);
    }
  }
};

const extractFromSkillToolPayload = (payload) => {
  if (payload == null) return null;

  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const candidate = payload.skill ?? payload.name ?? payload.skillName ?? payload.id;
    if (typeof candidate === 'string') {
      const normalized = normalizeSkillUsageKey(candidate);
      if (normalized) return normalized;
    }
    return null;
  }

  if (typeof payload !== 'string') return null;
  const trimmed = payload.trim();
  if (!trimmed) return null;

  // 1. JSON object string: {"skill": "durango-workspaces"} or {"name": "..."}
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const fromObj = extractFromSkillToolPayload(parsed);
      if (fromObj) return fromObj;
    } catch {
      // Fall through to regex extraction.
    }
  }

  // 2. Key/value form: skill: "durango-workspaces", name="foo"
  const kvMatch = /(?:^|[\s,{])(?:skill|name)\s*[:=]\s*["']?([^"',}\s]+)["']?/i.exec(trimmed);
  if (kvMatch) {
    const normalized = normalizeSkillUsageKey(kvMatch[1]);
    if (normalized) return normalized;
  }

  // 3. Call-like form: Skill(durango-workspaces)
  const callMatch = /^Skill\(\s*["']?([^"')]+?)["']?\s*\)$/i.exec(trimmed);
  if (callMatch) {
    const normalized = normalizeSkillUsageKey(callMatch[1]);
    if (normalized) return normalized;
  }

  // 4. Bare or quoted skill identifier (e.g. durango-workspaces or /durango-workspaces)
  const bareMatch = /^["']?(\/?[A-Za-z0-9._:-]+)["']?$/.exec(trimmed);
  if (bareMatch) {
    const normalized = normalizeSkillUsageKey(bareMatch[1]);
    if (normalized) return normalized;
  }

  return null;
};

/**
 * Pure helper that detects skill invocations from agent activity objects.
 * Supports Claude SDK `Skill` tool calls as well as Antigravity/Codex/Claude
 * reads of `SKILL.md` inside any recognized skills directory.
 */
export const extractSkillNameFromActivity = (activity) => {
  if (!activity || typeof activity !== 'object') return null;

  if (activity.toolName === 'Skill') {
    const fromInput = extractFromSkillToolPayload(activity.input);
    if (fromInput) return fromInput;
    const fromDetail = extractFromSkillToolPayload(activity.detail);
    if (fromDetail) return fromDetail;
  }

  const candidates = [];
  collectCandidateStrings(activity.detail, candidates);
  collectCandidateStrings(activity.title, candidates);
  collectCandidateStrings(activity.input, candidates);

  for (const text of candidates) {
    const match = SKILL_MD_PATH_RE.exec(text);
    if (!match) continue;
    const id = match[1];
    if (!id || id === '.' || id === '..') continue;
    const normalized = normalizeSkillUsageKey(id);
    if (normalized) return normalized;
  }

  return null;
};
