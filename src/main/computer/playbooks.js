// Desktop Playbooks ("Muscle Memory") for native macOS apps:
// - Atomic JSON persistence (`computer-playbooks.json`)
// - Parameterized declarative steps (`{{param}}`) using durable semantic targets
//   (NEVER ephemeral `eN` refs, NEVER secrets/tokens/passwords/`dsr_…`)
// - Curated built-in recipes for common macOS desktop flows
// - 0-LLM deterministic replay via `runDesktopBatch` + surgical 1-step auto-healing
//
// Pure Node ESM (zero Electron imports, zero bun-only APIs).

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write.js';
import { detectSecretMaterial } from '../browser/playbooks.js';
import { normalizeDesktopStep, runDesktopBatch } from './speculative.js';

export const DESKTOP_PLAYBOOK_STORE_VERSION = 1;

const PARAM_TOKEN_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\}\}/g;
const EPHEMERAL_REF_RE = /^e\d+$/i;

const ACTIONS_REQUIRING_DURABLE_TARGET = new Set([
  'click',
  'double_click',
  'right_click',
  'type',
  'select',
]);

const HARD_ACCESS_ERROR_RE =
  /take over|takeover|paused by user|read-only|read only mode|not allowed in read-only|requires full access|desktop control is off|app is not allowed|cancelled|aborted/i;

let configuredStorePath = null;

export const setDesktopPlaybookStorePath = (filePath) => {
  configuredStorePath = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
};

export const getDesktopPlaybookStorePath = () =>
  configuredStorePath || path.join(os.homedir(), '.durango', 'computer-playbooks.json');

const slugify = (raw, fallback = 'playbook') => {
  const slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || fallback;
};

const normalizeAppKey = (raw) =>
  String(raw ?? '')
    .trim()
    .replace(/\.app$/i, '')
    .toLowerCase();

const desktopPlaybookIdFor = (appOrBundleId, nameOrSlug) =>
  `${slugify(appOrBundleId || 'desktop', 'desktop')}::${slugify(nameOrSlug)}`;

/**
 * Curated built-in macOS desktop recipes.
 */
export const BUILTIN_DESKTOP_RECIPES = Object.freeze([
  Object.freeze({
    id: 'macos-open-system-settings-pane',
    slug: 'macos-open-system-settings-pane',
    name: 'Open macOS System Settings Pane',
    goal: 'Open macOS System Settings and navigate to a specific settings pane',
    app: 'System Settings',
    bundleId: 'com.apple.systempreferences',
    builtin: true,
    params: Object.freeze(['pane']),
    steps: Object.freeze([
      Object.freeze({
        action: 'app',
        app: 'System Settings',
        subaction: 'activate',
        expect: Object.freeze({ window_title: 'System Settings', timeout_ms: 4_000 }),
      }),
      Object.freeze({ action: 'press', key: 'Command+f' }),
      Object.freeze({ action: 'type', query: 'Search', text: '{{pane}}', optional: true }),
      Object.freeze({ action: 'press', key: 'Return' }),
    ]),
  }),
  Object.freeze({
    id: 'macos-finder-go-to-folder',
    slug: 'macos-finder-go-to-folder',
    name: 'Finder Go to Folder',
    goal: 'Activate Finder and jump directly to a folder path via Go to Folder',
    app: 'Finder',
    bundleId: 'com.apple.finder',
    builtin: true,
    params: Object.freeze(['path']),
    steps: Object.freeze([
      Object.freeze({ action: 'app', app: 'Finder', subaction: 'activate' }),
      Object.freeze({ action: 'press', key: 'Command+Shift+g' }),
      Object.freeze({ action: 'sleep', ms: 200 }),
      Object.freeze({ action: 'type', text: '{{path}}' }),
      Object.freeze({ action: 'press', key: 'Return' }),
    ]),
  }),
  Object.freeze({
    id: 'macos-file-dialog-pick',
    slug: 'macos-file-dialog-pick',
    name: 'Pick File in Native macOS File Dialog',
    goal: 'Select a file path in an open macOS Open/Save file sheet dialog',
    app: '',
    bundleId: '',
    builtin: true,
    params: Object.freeze(['path']),
    steps: Object.freeze([
      Object.freeze({ action: 'select_file', path: '{{path}}' }),
    ]),
  }),
]);

// ---- Parameter Extraction & Substitution ------------------------------------

export const extractDesktopPlaybookParams = (value, out = new Set()) => {
  if (typeof value === 'string') {
    for (const match of value.matchAll(PARAM_TOKEN_RE)) {
      out.add(match[1]);
    }
    return [...out];
  }
  if (Array.isArray(value)) {
    for (const item of value) extractDesktopPlaybookParams(item, out);
    return [...out];
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractDesktopPlaybookParams(v, out);
  }
  return [...out];
};

const substituteValue = (value, params, missing) => {
  if (typeof value === 'string') {
    return value.replace(PARAM_TOKEN_RE, (_full, name) => {
      const replacement = params?.[name];
      if (replacement === undefined || replacement === null || replacement === '') {
        missing.add(name);
        return `{{${name}}}`;
      }
      return String(replacement);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteValue(item, params, missing));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteValue(v, params, missing);
    }
    return out;
  }
  return value;
};

/**
 * Recursively replaces `{{param}}` placeholders across desktop playbook steps.
 * Throws a descriptive validation Error if any required parameter is missing/empty.
 */
export const substituteDesktopParams = (steps, params = {}) => {
  const missing = new Set();
  const safeParams = params && typeof params === 'object' ? params : {};
  const resolved = substituteValue(steps, safeParams, missing);
  if (missing.size > 0) {
    throw new Error(`Missing required desktop playbook parameter(s): ${[...missing].join(', ')}`);
  }
  return resolved;
};

// ---- Step Sanitization & Trajectory Compilation -----------------------------

const hasDurableSemanticTarget = (obj) =>
  Boolean(
    obj &&
      typeof obj === 'object' &&
      ((typeof obj.query === 'string' && obj.query.trim()) ||
        (typeof obj.name === 'string' && obj.name.trim()) ||
        (typeof obj.role === 'string' && obj.role.trim()) ||
        (typeof obj.title === 'string' && obj.title.trim()) ||
        (typeof obj.description === 'string' && obj.description.trim()))
  );

const lookupRefMeta = (ref, refMetaMap) => {
  if (!ref || !refMetaMap) return null;
  const meta = typeof refMetaMap.get === 'function' ? refMetaMap.get(ref) : refMetaMap[ref];
  return meta && typeof meta === 'object' ? meta : null;
};

const upgradeOrStripEphemeralRef = (targetObj, refMetaMap) => {
  if (!targetObj || typeof targetObj !== 'object') return false;
  const rawRef = typeof targetObj.ref === 'string' ? targetObj.ref.trim() : '';
  if (!rawRef) return hasDurableSemanticTarget(targetObj);

  if (!hasDurableSemanticTarget(targetObj)) {
    const meta = lookupRefMeta(rawRef, refMetaMap);
    if (meta) {
      if (meta.role) targetObj.role = String(meta.role).trim().toLowerCase();
      const label = meta.label || meta.name || meta.titleText || meta.description || '';
      if (label) targetObj.name = String(label).trim();
    }
  }
  if (EPHEMERAL_REF_RE.test(rawRef)) {
    delete targetObj.ref;
  }
  return hasDurableSemanticTarget(targetObj);
};

const sanitizeDesktopStepForPlaybook = (rawStep, { refMetaMap = null, index = 0 } = {}) => {
  const secretCheck = detectSecretMaterial(rawStep);
  if (secretCheck.secret) {
    return { ok: false, reason: 'secret_tainted', detail: secretCheck.reason };
  }

  let normalized;
  try {
    normalized = normalizeDesktopStep(rawStep, index);
  } catch (error) {
    return { ok: false, reason: 'invalid_step', detail: error?.message ?? String(error) };
  }

  const { action, args, guards, optional, expect } = normalized;
  const cleanArgs = { ...args };
  // Strip session-ephemeral identifiers
  delete cleanArgs.windowId;
  delete cleanArgs.window_id;
  delete cleanArgs.pid;

  if (action === 'fill') {
    if (!Array.isArray(cleanArgs.fields) || cleanArgs.fields.length === 0) {
      return { ok: false, reason: 'invalid_step', detail: 'fill step has no fields' };
    }
    const cleanFields = [];
    for (const rawField of cleanArgs.fields) {
      const fieldSecret = detectSecretMaterial(rawField);
      if (fieldSecret.secret) {
        return { ok: false, reason: 'secret_tainted', detail: fieldSecret.reason };
      }
      const field = { ...rawField };
      const hadEphemeralRef = typeof field.ref === 'string' && EPHEMERAL_REF_RE.test(field.ref.trim());
      if (typeof field.ref === 'string') {
        upgradeOrStripEphemeralRef(field, refMetaMap);
      }
      if (hadEphemeralRef && !hasDurableSemanticTarget(field)) {
        return {
          ok: false,
          reason: 'ephemeral_ref_only',
          detail: 'fill field only had an ephemeral ref without a durable semantic target',
        };
      }
      if (!hasDurableSemanticTarget(field)) {
        return {
          ok: false,
          reason: 'ephemeral_ref_only',
          detail: 'fill field lacks a durable semantic target',
        };
      }
      cleanFields.push(field);
    }
    cleanArgs.fields = cleanFields;
    if (typeof cleanArgs.submit_ref === 'string') {
      const rawSubmitRef = cleanArgs.submit_ref.trim();
      const meta = lookupRefMeta(rawSubmitRef, refMetaMap);
      if (meta && !cleanArgs.submit_query) {
        const label = meta.label || meta.name || meta.titleText || '';
        if (label) cleanArgs.submit_query = String(label).trim();
      }
      if (EPHEMERAL_REF_RE.test(rawSubmitRef)) {
        delete cleanArgs.submit_ref;
      }
    }
  } else if (action === 'drag') {
    const cleanDragSide = (prefix, nestedKey) => {
      const nested = cleanArgs[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const copy = { ...nested };
        const hadRef = typeof copy.ref === 'string' && EPHEMERAL_REF_RE.test(copy.ref.trim());
        if (typeof copy.ref === 'string') upgradeOrStripEphemeralRef(copy, refMetaMap);
        cleanArgs[nestedKey] = copy;
        if (hadRef && !hasDurableSemanticTarget(copy)) return false;
        return hasDurableSemanticTarget(copy) || (typeof copy.x === 'number' && typeof copy.y === 'number');
      }
      const refKey = `${prefix}_ref`;
      const queryKey = `${prefix}_query`;
      const roleKey = `${prefix}_role`;
      const nameKey = `${prefix}_name`;
      const xKey = `${prefix}_x`;
      const yKey = `${prefix}_y`;
      const hadRef = typeof cleanArgs[refKey] === 'string' && EPHEMERAL_REF_RE.test(cleanArgs[refKey].trim());
      if (typeof cleanArgs[refKey] === 'string') {
        const hasSem = Boolean(cleanArgs[queryKey] || cleanArgs[roleKey] || cleanArgs[nameKey]);
        if (!hasSem) {
          const meta = lookupRefMeta(cleanArgs[refKey].trim(), refMetaMap);
          if (meta) {
            if (meta.role) cleanArgs[roleKey] = String(meta.role).trim().toLowerCase();
            const label = meta.label || meta.name || meta.titleText || '';
            if (label) cleanArgs[nameKey] = String(label).trim();
          }
        }
        if (EPHEMERAL_REF_RE.test(cleanArgs[refKey].trim())) delete cleanArgs[refKey];
      }
      const hasSemNow = Boolean(cleanArgs[queryKey] || cleanArgs[roleKey] || cleanArgs[nameKey]);
      if (hadRef && !hasSemNow) return false;
      return hasSemNow || (typeof cleanArgs[xKey] === 'number' && typeof cleanArgs[yKey] === 'number');
    };
    if (!cleanDragSide('from', 'from') || !cleanDragSide('to', 'to')) {
      return {
        ok: false,
        reason: 'ephemeral_ref_only',
        detail: 'drag step requires durable semantic targets (or coordinates) instead of ephemeral refs',
      };
    }
  } else {
    const rawRef = typeof cleanArgs.ref === 'string' ? cleanArgs.ref.trim() : '';
    const hadEphemeralRef = Boolean(rawRef && EPHEMERAL_REF_RE.test(rawRef));
    if (rawRef) {
      upgradeOrStripEphemeralRef(cleanArgs, refMetaMap);
    }
    if (hadEphemeralRef && !hasDurableSemanticTarget(cleanArgs)) {
      return {
        ok: false,
        reason: 'ephemeral_ref_only',
        detail: `step "${action}" relied on ephemeral ref "${rawRef}" without a durable semantic target`,
      };
    }
    if (
      ACTIONS_REQUIRING_DURABLE_TARGET.has(action) &&
      action !== 'type' &&
      !hasDurableSemanticTarget(cleanArgs) &&
      !(typeof cleanArgs.x === 'number' && typeof cleanArgs.y === 'number')
    ) {
      return {
        ok: false,
        reason: 'ephemeral_ref_only',
        detail: `step "${action}" has no durable target`,
      };
    }
  }

  const out = { action, ...cleanArgs };
  if (guards) {
    if (guards.if_present !== undefined) out.if_present = guards.if_present;
    if (guards.if_absent !== undefined) out.if_absent = guards.if_absent;
    if (guards.if_text !== undefined) out.if_text = guards.if_text;
    if (guards.if_not_text !== undefined) out.if_not_text = guards.if_not_text;
    if (guards.if_window !== undefined) out.if_window = guards.if_window;
  }
  if (optional) out.optional = true;
  if (expect) out.expect = expect;

  // Final recursive secret check on assembled step
  const finalSecret = detectSecretMaterial(out);
  if (finalSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: finalSecret.reason };
  }

  return { ok: true, step: out };
};

/**
 * Compiles a desktop execution trajectory into a durable, secret-free playbook.
 * Rejects any step containing secrets (`detectSecretMaterial`) or ephemeral `eN` refs
 * lacking a durable semantic target.
 */
export const compileDesktopTrajectoryToPlaybook = ({
  name = '',
  goal = '',
  app = '',
  bundleId = '',
  steps = [],
  params = [],
  refMetaMap = null,
} = {}) => {
  const metaSecret = detectSecretMaterial({ name, goal, app, bundleId, params });
  if (metaSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: metaSecret.reason };
  }

  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, reason: 'no_steps', detail: 'Cannot compile a desktop playbook with zero steps.' };
  }

  const cleanSteps = [];
  for (let i = 0; i < steps.length; i += 1) {
    const check = sanitizeDesktopStepForPlaybook(steps[i], { refMetaMap, index: i });
    if (!check.ok) {
      return { ok: false, reason: check.reason, detail: check.detail, stepIndex: i };
    }
    cleanSteps.push(check.step);
  }

  const cleanName = String(name || goal || 'Desktop Playbook').trim().slice(0, 120);
  const slug = slugify(cleanName);
  const cleanApp = String(app || '').trim();
  const cleanBundleId = String(bundleId || '').trim();
  const id = desktopPlaybookIdFor(cleanBundleId || cleanApp || 'desktop', slug);

  const paramSet = new Set(
    (Array.isArray(params) ? params : [])
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => p.trim())
  );
  for (const extracted of extractDesktopPlaybookParams(cleanSteps)) {
    paramSet.add(extracted);
  }

  const now = new Date().toISOString();
  const playbook = {
    id,
    slug,
    name: cleanName,
    goal: String(goal || '').trim(),
    app: cleanApp,
    bundleId: cleanBundleId,
    params: [...paramSet],
    steps: cleanSteps,
    createdAt: now,
    updatedAt: now,
    runCount: 0,
    successCount: 0,
    failCount: 0,
    healCount: 0,
    lastRunAt: null,
    lastStatus: null,
    avgDurationMs: null,
  };

  return { ok: true, playbook };
};

// ---- Atomic JSON Store ------------------------------------------------------

const storeWriteLocks = new Map();

const serializeStoreWrite = (targetPath, fn) => {
  const prev = storeWriteLocks.get(targetPath) || Promise.resolve();
  const next = prev.then(fn, fn);
  storeWriteLocks.set(
    targetPath,
    next.catch(() => {})
  );
  return next;
};

const emptyStoreData = () => ({
  version: DESKTOP_PLAYBOOK_STORE_VERSION,
  playbooks: {},
});

const readStoreFile = async (targetPath) => {
  try {
    const raw = await fs.readFile(targetPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.playbooks && typeof parsed.playbooks === 'object') {
      return {
        version: DESKTOP_PLAYBOOK_STORE_VERSION,
        playbooks: { ...parsed.playbooks },
      };
    }
    return emptyStoreData();
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStoreData();
    return emptyStoreData();
  }
};

const writeStoreFile = async (targetPath, data) => {
  const payload = JSON.stringify(
    {
      version: DESKTOP_PLAYBOOK_STORE_VERSION,
      playbooks: data.playbooks || {},
    },
    null,
    2
  );
  await writeFileAtomic(targetPath, `${payload}\n`, { mode: 0o600 });
};

const matchesAppFilter = (rec, app, bundleId) => {
  const wantApp = normalizeAppKey(app);
  const wantBundle = normalizeAppKey(bundleId);
  if (!wantApp && !wantBundle) return true;
  const recApp = normalizeAppKey(rec.app);
  const recBundle = normalizeAppKey(rec.bundleId);
  if (wantBundle && recBundle && recBundle === wantBundle) return true;
  if (wantApp && recApp && (recApp === wantApp || recApp.includes(wantApp) || wantApp.includes(recApp))) {
    return true;
  }
  return false;
};

const scorePlaybookQuery = (rec, query, app = '', bundleId = '') => {
  const rawQuery = String(query || '').trim();
  if (!rawQuery) return 0;
  const lower = rawQuery.toLowerCase();
  const querySlug = slugify(rawQuery, '');
  let score = 0;

  if (rec.id.toLowerCase() === lower || rec.slug === querySlug || rec.name.toLowerCase() === lower) {
    score += 120;
  }

  const tokens = lower
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length > 0) {
    const hay = `${rec.name} ${rec.slug} ${rec.goal || ''} ${rec.app || ''} ${rec.bundleId || ''}`.toLowerCase();
    let hits = 0;
    for (const token of tokens) {
      if (hay.includes(token)) hits += 1;
    }
    if (hits > 0) {
      score += (hits / tokens.length) * 60 + hits * 8;
    }
  }

  if ((app || bundleId) && matchesAppFilter(rec, app, bundleId)) {
    score += 20;
  }

  return score;
};

/**
 * Creates a file-backed atomic desktop playbook store.
 */
export const createDesktopPlaybookStore = ({ filePath = null } = {}) => {
  const resolvePath = () =>
    typeof filePath === 'string' && filePath.trim() ? filePath.trim() : getDesktopPlaybookStorePath();

  const list = async ({ app = '', bundleId = '', query = '', includeBuiltins = false } = {}) => {
    const data = await readStoreFile(resolvePath());
    let records = Object.values(data.playbooks);
    if (includeBuiltins) {
      const seen = new Set(records.map((r) => r.id));
      for (const recipe of BUILTIN_DESKTOP_RECIPES) {
        if (!seen.has(recipe.id)) records.push(recipe);
      }
    }
    if (app || bundleId) {
      records = records.filter((rec) => matchesAppFilter(rec, app, bundleId));
    }
    const cleanQuery = String(query || '').trim();
    if (cleanQuery) {
      const lower = cleanQuery.toLowerCase();
      records = records.filter((rec) => {
        const hay = `${rec.id} ${rec.name} ${rec.slug} ${rec.goal || ''} ${rec.app || ''} ${rec.bundleId || ''}`.toLowerCase();
        return hay.includes(lower) || scorePlaybookQuery(rec, cleanQuery, app, bundleId) >= 40;
      });
    }
    records.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id));
    return records;
  };

  const get = async (idOrQuery, { app = '', bundleId = '', includeBuiltins = true } = {}) => {
    const needle = String(idOrQuery || '').trim();
    if (!needle) return null;

    const data = await readStoreFile(resolvePath());
    const persisted = Object.values(data.playbooks);
    const pool = includeBuiltins ? [...persisted, ...BUILTIN_DESKTOP_RECIPES] : persisted;

    const lower = needle.toLowerCase();
    const slug = slugify(needle, '');

    // 1. Exact ID / slug / name match
    const exact = pool.find(
      (rec) =>
        rec.id.toLowerCase() === lower ||
        rec.slug === slug ||
        rec.name.toLowerCase() === lower
    );
    if (exact) return exact;

    // 2. Fuzzy match by query (+ optional app/bundleId)
    let best = null;
    let bestScore = 0;
    for (const rec of pool) {
      if ((app || bundleId) && rec.app && !matchesAppFilter(rec, app, bundleId)) continue;
      const score = scorePlaybookQuery(rec, needle, app, bundleId);
      const minThreshold = rec.builtin ? 65 : 45;
      if (score >= minThreshold && score > bestScore) {
        bestScore = score;
        best = rec;
      }
    }
    return best;
  };

  const save = async (playbook) => {
    if (!playbook || typeof playbook !== 'object' || !Array.isArray(playbook.steps)) {
      throw new Error('save requires a valid desktop playbook object with a `steps` array.');
    }
    // Strict never-persist-secrets invariant on direct saves too
    const secretCheck = detectSecretMaterial(playbook);
    if (secretCheck.secret) {
      throw new Error(`Refused to persist secret-tainted desktop playbook (${secretCheck.reason}).`);
    }

    const targetPath = resolvePath();
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      const slug = slugify(playbook.slug || playbook.name || playbook.goal);
      const app = String(playbook.app || '').trim();
      const bundleId = String(playbook.bundleId || '').trim();
      const id = playbook.id || desktopPlaybookIdFor(bundleId || app || 'desktop', slug);
      const existing = data.playbooks[id];
      const now = new Date().toISOString();

      const merged = {
        id,
        slug,
        name: String(playbook.name || existing?.name || slug).trim(),
        goal: String(playbook.goal ?? existing?.goal ?? '').trim(),
        app: app || existing?.app || '',
        bundleId: bundleId || existing?.bundleId || '',
        params: [
          ...new Set([
            ...(Array.isArray(playbook.params) ? playbook.params : []),
            ...extractDesktopPlaybookParams(playbook.steps),
          ]),
        ],
        steps: playbook.steps,
        createdAt: existing?.createdAt || playbook.createdAt || now,
        updatedAt: now,
        runCount: playbook.runCount ?? existing?.runCount ?? 0,
        successCount: playbook.successCount ?? existing?.successCount ?? 0,
        failCount: playbook.failCount ?? existing?.failCount ?? 0,
        healCount: playbook.healCount ?? existing?.healCount ?? 0,
        lastRunAt: playbook.lastRunAt !== undefined ? playbook.lastRunAt : (existing?.lastRunAt ?? null),
        lastStatus: playbook.lastStatus !== undefined ? playbook.lastStatus : (existing?.lastStatus ?? null),
        avgDurationMs:
          playbook.avgDurationMs !== undefined ? playbook.avgDurationMs : (existing?.avgDurationMs ?? null),
      };

      data.playbooks[id] = merged;
      await writeStoreFile(targetPath, data);
      return merged;
    });
  };

  const remove = async (id) => {
    const needle = String(id || '').trim();
    if (!needle) return false;
    const targetPath = resolvePath();
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      if (!data.playbooks[needle]) return false;
      delete data.playbooks[needle];
      await writeStoreFile(targetPath, data);
      return true;
    });
  };

  const recordOutcome = async (id, { ok = false, durationMs = 0, healed = false } = {}) => {
    const needle = String(id || '').trim();
    if (!needle) return null;
    const targetPath = resolvePath();
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      const existing = data.playbooks[needle];
      if (!existing) return null;

      const prevRuns = Number(existing.runCount) || 0;
      const nextRuns = prevRuns + 1;
      const ms = Math.max(0, Math.round(Number(durationMs) || 0));
      const prevAvg = Number.isFinite(Number(existing.avgDurationMs)) ? Number(existing.avgDurationMs) : null;
      const nextAvg = prevAvg === null ? ms : Math.round((prevAvg * prevRuns + ms) / nextRuns);

      const updated = {
        ...existing,
        runCount: nextRuns,
        successCount: (Number(existing.successCount) || 0) + (ok ? 1 : 0),
        failCount: (Number(existing.failCount) || 0) + (ok ? 0 : 1),
        healCount: (Number(existing.healCount) || 0) + (healed ? 1 : 0),
        lastRunAt: new Date().toISOString(),
        lastStatus: ok ? 'ok' : 'failed',
        avgDurationMs: nextAvg,
        updatedAt: new Date().toISOString(),
      };
      data.playbooks[needle] = updated;
      await writeStoreFile(targetPath, data);
      return updated;
    });
  };

  return {
    list,
    get,
    save,
    delete: remove,
    remove,
    recordOutcome,
    getPath: resolvePath,
  };
};

// ---- 0-LLM Deterministic Replay + Surgical 1-Step Healing -------------------

const isHardReplayBlock = (batchRes) => {
  if (!batchRes) return false;
  if (batchRes.cancelled || batchRes.readOnlyBlocked) return true;
  if (batchRes.code === 'TAKEOVER_PAUSED' || batchRes.code === 'ABORTED') return true;
  return HARD_ACCESS_ERROR_RE.test(String(batchRes.reason || ''));
};

/**
 * Replays a desktop playbook deterministically via `runDesktopBatch`.
 * If a single step fails and `onHealStep` is provided, invokes `onHealStep` once
 * for surgical 1-step healing before resuming the remaining steps.
 */
export const replayDesktopPlaybook = async ({
  playbook,
  params = {},
  executeStep,
  getSnapshot = null,
  getWindows = null,
  readOnly = false,
  signal = undefined,
  onHealStep = null,
  pollIntervalMs = 100,
} = {}) => {
  const startedAt = Date.now();
  if (!playbook || typeof playbook !== 'object' || !Array.isArray(playbook.steps) || playbook.steps.length === 0) {
    return {
      ok: false,
      status: 'invalid',
      reason: 'Invalid desktop playbook or empty steps.',
      completed: 0,
      skipped: 0,
      healed: false,
      results: [],
      durationMs: Date.now() - startedAt,
    };
  }
  if (typeof executeStep !== 'function') {
    throw new Error('replayDesktopPlaybook requires an `executeStep` handler.');
  }

  let resolvedSteps;
  try {
    resolvedSteps = substituteDesktopParams(playbook.steps, params);
  } catch (error) {
    return {
      ok: false,
      status: 'validation_error',
      reason: error?.message ?? String(error),
      completed: 0,
      skipped: 0,
      healed: false,
      results: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const firstPass = await runDesktopBatch({
    actions: resolvedSteps,
    executeStep,
    getSnapshot,
    getWindows,
    readOnly,
    signal,
    pollIntervalMs,
  });

  if (firstPass.ok) {
    return {
      ok: true,
      status: 'ok',
      completed: firstPass.completed,
      skipped: firstPass.skipped,
      healed: false,
      healedSteps: [],
      results: firstPass.results,
      snapshot: firstPass.snapshot,
      images: firstPass.images,
      text: firstPass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  const failedIndex = Number.isInteger(firstPass.failedIndex) ? firstPass.failedIndex : 0;

  if (
    readOnly ||
    signal?.aborted ||
    isHardReplayBlock(firstPass) ||
    typeof onHealStep !== 'function'
  ) {
    return {
      ok: false,
      status: firstPass.cancelled
        ? 'cancelled'
        : firstPass.readOnlyBlocked
          ? 'read_only_blocked'
          : isHardReplayBlock(firstPass)
            ? 'blocked'
            : 'failed',
      failedIndex,
      mismatch: firstPass.mismatch,
      reason: firstPass.reason || firstPass.mismatch?.reason || 'Playbook replay failed.',
      completed: firstPass.completed,
      skipped: firstPass.skipped,
      healed: false,
      healedSteps: [],
      results: firstPass.results,
      recoverySnapshot: firstPass.recoverySnapshot,
      images: firstPass.images,
      text: firstPass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  // Surgical 1-step healing
  let healResult;
  try {
    healResult = await onHealStep({
      playbook,
      stepIndex: failedIndex,
      failedStep: resolvedSteps[failedIndex],
      originalTemplateStep: playbook.steps[failedIndex],
      error: firstPass.reason || firstPass.mismatch?.reason || 'Step failed',
      recoverySnapshot: firstPass.recoverySnapshot,
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      status: 'heal_failed',
      failedIndex,
      reason: `Healing step ${failedIndex + 1} threw: ${error?.message ?? String(error)}`,
      completed: firstPass.completed,
      skipped: firstPass.skipped,
      healed: false,
      healedSteps: [],
      results: firstPass.results,
      recoverySnapshot: firstPass.recoverySnapshot,
      text: firstPass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  const replacementSteps = Array.isArray(healResult)
    ? healResult.slice(0, 2)
    : Array.isArray(healResult?.replacementSteps)
      ? healResult.replacementSteps.slice(0, 2)
      : healResult?.step && typeof healResult.step === 'object'
        ? [healResult.step]
        : [];

  if (replacementSteps.length === 0) {
    return {
      ok: false,
      status: 'heal_failed',
      failedIndex,
      reason: healResult?.reason || firstPass.reason || 'Healer produced no replacement steps.',
      completed: firstPass.completed,
      skipped: firstPass.skipped,
      healed: false,
      healedSteps: [],
      results: firstPass.results,
      recoverySnapshot: firstPass.recoverySnapshot,
      text: firstPass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  const remainingSteps = resolvedSteps.slice(failedIndex + 1);
  const resumeActions = [...replacementSteps, ...remainingSteps];

  const resumePass = await runDesktopBatch({
    actions: resumeActions,
    executeStep,
    getSnapshot,
    getWindows,
    readOnly,
    signal,
    pollIntervalMs,
  });

  const combinedResults = [
    ...firstPass.results.slice(0, failedIndex),
    ...resumePass.results.map((r, offset) => ({ ...r, index: failedIndex + offset })),
  ];
  const combinedCompleted = firstPass.completed + resumePass.completed;
  const combinedSkipped = firstPass.skipped + resumePass.skipped;
  const combinedImages = [...(firstPass.images || []), ...(resumePass.images || [])].slice(0, 4);

  if (!resumePass.ok) {
    return {
      ok: false,
      status: 'heal_failed',
      failedIndex: failedIndex + (Number.isInteger(resumePass.failedIndex) ? resumePass.failedIndex : 0),
      mismatch: resumePass.mismatch,
      reason: resumePass.reason || resumePass.mismatch?.reason || 'Resumed playback failed after healing.',
      completed: combinedCompleted,
      skipped: combinedSkipped,
      healed: false,
      healedSteps: [{ stepIndex: failedIndex, replacementSteps }],
      results: combinedResults,
      recoverySnapshot: resumePass.recoverySnapshot,
      images: combinedImages,
      text: resumePass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  // Produce sanitized patched template steps if replacement steps are clean & secret-free
  let updatedSteps = null;
  const sanitizedReplacements = [];
  let canPatchTemplate = true;
  for (let idx = 0; idx < replacementSteps.length; idx += 1) {
    const check = sanitizeDesktopStepForPlaybook(replacementSteps[idx], { index: idx });
    if (!check.ok) {
      canPatchTemplate = false;
      break;
    }
    sanitizedReplacements.push(check.step);
  }
  if (canPatchTemplate) {
    updatedSteps = [
      ...playbook.steps.slice(0, failedIndex),
      ...sanitizedReplacements,
      ...playbook.steps.slice(failedIndex + 1),
    ];
  }

  return {
    ok: true,
    status: 'healed',
    completed: combinedCompleted,
    skipped: combinedSkipped,
    healed: true,
    healedSteps: [{ stepIndex: failedIndex, replacementSteps }],
    ...(updatedSteps ? { updatedSteps } : {}),
    results: combinedResults,
    snapshot: resumePass.snapshot,
    images: combinedImages,
    text: resumePass.text,
    durationMs: Date.now() - startedAt,
  };
};
