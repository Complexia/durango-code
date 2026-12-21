import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { killAgentChild } from './run-registry.js';
import { spawnInShell, trackActiveProbeChild } from './shell-env.js';
import { removeAntigravitySessionFiles } from './antigravity-session-files.js';
import { closeAntigravitySession } from './antigravity-protocol.js';

// Dynamic ACP model, thinking-level, plan-tier and auth discovery for
// Antigravity (`agy acp`).
//
// `agy models` prints flat `<model>-<effort>` text rows, which requires regex
// suffix guessing and misses models whose thinking tiers aren't encoded in the
// slug. Probing `agy acp` via `initialize` + `session/new` +
// `session/set_config_option` (`configId: 'model'`) reads each model's live
// `thought_level` config option, advertised `authMethods` / `auth.logout`
// capability, and `_meta.antigravity.tier` directly from the server, then
// deletes the temporary probe session files so `~/.gemini/antigravity-cli`
// stays clean.

const REASONING_EFFORT_TIERS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const DEFAULT_ANTIGRAVITY_EFFORT = 'high';
export const FAVORITE_MODEL_SLUGS = new Set([
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon',
]);

const effortRank = (effort) => {
  const rank = REASONING_EFFORT_TIERS.indexOf(effort);
  return rank === -1 ? REASONING_EFFORT_TIERS.length : rank;
};

const flattenSelectOptions = (options) => {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const entry of options) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.value === 'string') {
      out.push(entry);
    } else if (Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        if (nested && typeof nested === 'object' && typeof nested.value === 'string') {
          out.push(nested);
        }
      }
    }
  }
  return out;
};

const normalizeEffortValue = (value) => {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'extra' || clean === 'extra_high' || clean === 'extra-high') return 'xhigh';
  return clean;
};

const normalizeModelDescription = (value) => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
};

const safeHttpsUpgradeUri = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
};

const isAuthRpcError = (error) =>
  error?.code === -32000 || /auth|sign.?in|log.?in|credential|unauthenticated/i.test(error?.message ?? '');

/**
 * Extracts `{ name, id, upgradeUri }` from a `session/new` (or `session/resume` /
 * `session/load`) response's `_meta.antigravity.tier`, or `null` when absent.
 * `upgradeUri` is included only when it is a non-empty `https://` URL.
 */
export const extractAntigravityPlanTier = (sessionSetup) => {
  const tier = sessionSetup?._meta?.antigravity?.tier;
  if (!tier || typeof tier !== 'object') return null;
  const rawName = typeof tier.name === 'string' ? tier.name.trim() : '';
  const rawId = typeof tier.id === 'string' ? tier.id.trim() : '';
  const name = rawName || rawId;
  if (!name) return null;
  const upgradeUri = safeHttpsUpgradeUri(tier.upgradeUri);
  return {
    name,
    id: rawId || null,
    upgradeUri,
  };
};

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

const isSupportedTerminalAuthArgSequence = (args) =>
  (args.length === 1 && args[0] === '--login') ||
  (args.length === 2 && args[0] === 'acp' && args[1] === '--login');

const validateTerminalAuthArgs = (rawArgs) => {
  if (rawArgs === undefined) return { ok: true, args: undefined };
  if (!Array.isArray(rawArgs)) return { ok: false, args: undefined };
  const cleaned = [];
  for (const item of rawArgs) {
    if (typeof item !== 'string' || CONTROL_CHAR_PATTERN.test(item)) {
      return { ok: false, args: undefined };
    }
    const trimmed = item.trim();
    if (!trimmed) return { ok: false, args: undefined };
    cleaned.push(trimmed);
  }
  if (!isSupportedTerminalAuthArgSequence(cleaned)) {
    return { ok: false, args: undefined };
  }
  return { ok: true, args: cleaned };
};

const extractTerminalAuthMetadata = (entry) => {
  if (!entry || typeof entry !== 'object') return null;
  const hasMetaTerminal =
    entry._meta && typeof entry._meta === 'object' && 'terminal-auth' in entry._meta;
  const rawMetaTerminal = hasMetaTerminal ? entry._meta['terminal-auth'] : null;
  if (
    hasMetaTerminal &&
    (!rawMetaTerminal || typeof rawMetaTerminal !== 'object' || Array.isArray(rawMetaTerminal))
  ) {
    return null;
  }
  const metaTerminal =
    rawMetaTerminal && typeof rawMetaTerminal === 'object' ? rawMetaTerminal : null;
  const isTerminalType =
    typeof entry.type === 'string' && entry.type.trim().toLowerCase() === 'terminal';
  if (!metaTerminal && !isTerminalType) return null;

  let command = '';
  if (metaTerminal && metaTerminal.command !== undefined && metaTerminal.command !== null) {
    if (typeof metaTerminal.command !== 'string' || CONTROL_CHAR_PATTERN.test(metaTerminal.command)) {
      return null;
    }
    command = metaTerminal.command.trim();
    if (!command) return null;
    const base = path.basename(command).toLowerCase();
    if (base !== 'agy' && base !== 'agy.exe') {
      return null;
    }
  }

  const rawArgs = metaTerminal && 'args' in metaTerminal ? metaTerminal.args : entry.args;
  const checkedArgs = validateTerminalAuthArgs(rawArgs);
  if (!checkedArgs.ok) return null;

  let label = '';
  if (metaTerminal && metaTerminal.label !== undefined && metaTerminal.label !== null) {
    if (typeof metaTerminal.label !== 'string' || CONTROL_CHAR_PATTERN.test(metaTerminal.label)) {
      return null;
    }
    label = metaTerminal.label.trim();
  }

  return {
    ...(command ? { command } : {}),
    ...(checkedArgs.args ? { args: checkedArgs.args } : {}),
    ...(label ? { label } : {}),
  };
};

const cloneAuthMethod = (method) => ({
  id: method.id,
  name: method.name,
  ...(method.description ? { description: method.description } : {}),
  ...(method.type ? { type: method.type } : {}),
  ...(method.terminalAuth
    ? {
        terminalAuth: {
          ...(method.terminalAuth.command ? { command: method.terminalAuth.command } : {}),
          ...(Array.isArray(method.terminalAuth.args) ? { args: [...method.terminalAuth.args] } : {}),
          ...(method.terminalAuth.label ? { label: method.terminalAuth.label } : {}),
        },
      }
    : {}),
});

/**
 * Extracts `{ authMethods, supportsLogout }` from an ACP `initialize` response,
 * including ACP terminal-auth metadata (`type: 'terminal'`, `args`, and/or
 * `_meta['terminal-auth']`).
 */
export const extractAntigravityAuthCapabilities = (initResult) => {
  const rawMethods = Array.isArray(initResult?.authMethods) ? initResult.authMethods : [];
  const seen = new Set();
  const authMethods = [];
  for (const entry of rawMethods) {
    if (!entry || typeof entry !== 'object') continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
    const description = typeof entry.description === 'string' ? entry.description.trim() : '';
    const type = typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim() : '';
    const terminalAuth = extractTerminalAuthMetadata(entry);
    authMethods.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(type ? { type } : {}),
      ...(terminalAuth ? { terminalAuth } : {}),
    });
  }
  const supportsLogout = Boolean(initResult?.agentCapabilities?.auth?.logout != null);
  return { authMethods, supportsLogout };
};

// In-memory cache of the last observed Antigravity ACP metadata (plan tier +
// advertised authMethods / logout capability), shared between model probes,
// live ACP sessions (antigravity-driver.js), and Settings → Providers / Usage.
// `antigravityAuthGeneration` bumps on logout or cache invalidation so an
// in-flight probe from an earlier account can never write stale tier/auth data.
let antigravityAuthGeneration = 0;
let antigravityClientVersion = null;
let cachedAntigravityAcpInfo = {
  planTier: null,
  authMethods: [],
  supportsLogout: false,
  updatedAt: 0,
  probedAuth: false,
  probedTier: false,
};

export const setAntigravityClientVersion = (version) => {
  const clean = typeof version === 'string' ? version.trim() : '';
  antigravityClientVersion = clean || null;
};

export const getAntigravityClientVersion = () =>
  antigravityClientVersion ||
  (typeof process.env.npm_package_version === 'string' && process.env.npm_package_version.trim()) ||
  '1';

export const getAntigravityAuthGeneration = () => antigravityAuthGeneration;

const planTierSignature = (tier) =>
  tier ? `${tier.name}|${tier.id ?? ''}|${tier.upgradeUri ?? ''}` : '';

export const getCachedAntigravityAcpInfo = () => ({
  planTier: cachedAntigravityAcpInfo.planTier ? { ...cachedAntigravityAcpInfo.planTier } : null,
  authMethods: cachedAntigravityAcpInfo.authMethods.map(cloneAuthMethod),
  supportsLogout: cachedAntigravityAcpInfo.supportsLogout,
  updatedAt: cachedAntigravityAcpInfo.updatedAt,
  probedAuth: cachedAntigravityAcpInfo.probedAuth,
  probedTier: cachedAntigravityAcpInfo.probedTier,
});

const planTierListeners = new Set();

export const onCachedAntigravityPlanTierChanged = (listener) => {
  if (typeof listener !== 'function') return () => {};
  planTierListeners.add(listener);
  return () => {
    planTierListeners.delete(listener);
  };
};

const emitPlanTierChanged = (tier) => {
  for (const listener of planTierListeners) {
    try {
      listener(tier ? { ...tier } : null);
    } catch {}
  }
};

export const setCachedAntigravityPlanTier = (tier, { expectedGeneration } = {}) => {
  if (expectedGeneration !== undefined && expectedGeneration !== antigravityAuthGeneration) {
    return false;
  }
  const normalized =
    tier && typeof tier === 'object' && typeof tier.name === 'string' && tier.name.trim()
      ? {
          name: tier.name.trim(),
          id: typeof tier.id === 'string' && tier.id.trim() ? tier.id.trim() : null,
          upgradeUri: safeHttpsUpgradeUri(tier.upgradeUri),
        }
      : null;
  const changed = planTierSignature(cachedAntigravityAcpInfo.planTier) !== planTierSignature(normalized);
  cachedAntigravityAcpInfo = {
    ...cachedAntigravityAcpInfo,
    planTier: normalized,
    probedTier: true,
    updatedAt: Date.now(),
  };
  if (changed) {
    emitPlanTierChanged(normalized);
  }
  return changed;
};

export const setCachedAntigravityAuthInfo = ({ authMethods, supportsLogout } = {}, { expectedGeneration } = {}) => {
  if (expectedGeneration !== undefined && expectedGeneration !== antigravityAuthGeneration) {
    return false;
  }
  const nextMethods = Array.isArray(authMethods)
    ? authMethods
        .filter((method) => method && typeof method.id === 'string' && method.id.trim())
        .map((method) =>
          cloneAuthMethod({
            id: method.id.trim(),
            name: typeof method.name === 'string' && method.name.trim() ? method.name.trim() : method.id.trim(),
            ...(typeof method.description === 'string' && method.description.trim()
              ? { description: method.description.trim() }
              : {}),
            ...(typeof method.type === 'string' && method.type.trim() ? { type: method.type.trim() } : {}),
            ...(method.terminalAuth ? { terminalAuth: method.terminalAuth } : {}),
          })
        )
    : cachedAntigravityAcpInfo.authMethods;
  cachedAntigravityAcpInfo = {
    ...cachedAntigravityAcpInfo,
    authMethods: nextMethods,
    supportsLogout: typeof supportsLogout === 'boolean' ? supportsLogout : cachedAntigravityAcpInfo.supportsLogout,
    probedAuth: true,
    updatedAt: Date.now(),
  };
  return true;
};

export const clearCachedAntigravityAcpInfo = ({ keepAuthCapabilities = false } = {}) => {
  const hadTier = cachedAntigravityAcpInfo.planTier !== null;
  antigravityAuthGeneration += 1;
  cachedAntigravityAcpInfo = {
    planTier: null,
    authMethods: keepAuthCapabilities ? cachedAntigravityAcpInfo.authMethods : [],
    supportsLogout: keepAuthCapabilities ? cachedAntigravityAcpInfo.supportsLogout : false,
    updatedAt: 0,
    probedAuth: keepAuthCapabilities ? cachedAntigravityAcpInfo.probedAuth : false,
    probedTier: false,
  };
  if (hadTier) {
    emitPlanTierChanged(null);
  }
};

/**
 * Extracts `{ efforts, defaultEffort }` from ACP `configOptions`'s
 * `thought_level` select option, or `null` when the active model has no
 * thinking-level selector.
 */
export const extractAntigravityThoughtLevelConfig = (configOptions) => {
  if (!Array.isArray(configOptions)) return null;
  const option = configOptions.find(
    (candidate) =>
      candidate &&
      candidate.type === 'select' &&
      (candidate.category === 'thought_level' || candidate.id === 'thought_level')
  );
  if (!option) return null;
  const rawOptions = flattenSelectOptions(option.options);
  const wireValues = {};
  const effortsSet = new Set();
  for (const entry of rawOptions) {
    const raw = entry.value.trim();
    const normalized = normalizeEffortValue(raw);
    if (!normalized) continue;
    if (!effortsSet.has(normalized)) {
      effortsSet.add(normalized);
      if (raw !== normalized) wireValues[normalized] = raw;
    }
  }
  const efforts = [...effortsSet].sort((a, b) => effortRank(a) - effortRank(b));
  if (efforts.length === 0) return null;
  const current = normalizeEffortValue(option.currentValue);
  const defaultEffort =
    current && efforts.includes(current)
      ? current
      : efforts.includes(DEFAULT_ANTIGRAVITY_EFFORT)
        ? DEFAULT_ANTIGRAVITY_EFFORT
        : efforts[0];
  return {
    efforts,
    defaultEffort,
    ...(Object.keys(wireValues).length > 0 ? { wireValues } : {}),
  };
};

/**
 * Extracts `{ currentModel, entries: [{ value, name, description? }] }` from ACP
 * `configOptions`'s `model` select option.
 */
export const extractAntigravityModelSelectConfig = (configOptions) => {
  if (!Array.isArray(configOptions)) return null;
  const option = Array.isArray(configOptions)
    ? configOptions.find(
        (candidate) =>
          candidate &&
          candidate.type === 'select' &&
          (candidate.id === 'model' || candidate.category === 'model')
      )
    : null;
  if (!option) return null;
  const seen = new Set();
  const entries = [];
  for (const raw of flattenSelectOptions(option.options)) {
    const value = raw.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : value;
    const description = normalizeModelDescription(raw.description);
    entries.push({ value, name, ...(description ? { description } : {}) });
  }
  return {
    currentModel: typeof option.currentValue === 'string' ? option.currentValue.trim() : null,
    entries,
  };
};

/**
 * Derives per-family thinking levels (`{ efforts, defaultEffort }`) from flat
 * `models.availableModels` rows (`<slug>-<effort>`), preserving the first
 * listed variant as the model family's default when it differs from `high`
 * (matching `agy`'s live ordering, e.g. `gemini-4-carbon-medium` listed first).
 */
export const extractAntigravityThinkingLevelsFromAvailableModels = (sessionSetup) => {
  const available = Array.isArray(sessionSetup?.models?.availableModels)
    ? sessionSetup.models.availableModels
    : [];
  const variantsByBase = new Map();
  for (const item of available) {
    const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
    if (!id) continue;
    const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(id);
    if (!match) continue;
    const baseSlug = match[1];
    const effort = normalizeEffortValue(match[2]);
    if (!baseSlug || !effort) continue;
    let list = variantsByBase.get(baseSlug);
    if (!list) {
      list = [];
      variantsByBase.set(baseSlug, list);
    }
    if (!list.includes(effort)) list.push(effort);
  }
  const result = new Map();
  for (const [baseSlug, rawEfforts] of variantsByBase.entries()) {
    if (rawEfforts.length < 2) continue;
    const firstEffort = rawEfforts[0];
    const efforts = [...rawEfforts].sort((a, b) => effortRank(a) - effortRank(b));
    result.set(baseSlug, {
      efforts,
      defaultEffort: firstEffort || (efforts.includes(DEFAULT_ANTIGRAVITY_EFFORT) ? DEFAULT_ANTIGRAVITY_EFFORT : efforts[0]),
    });
  }
  return result;
};

/**
 * Converts a `session/new` response plus per-model probed `thought_level`
 * configs into Durango Code's Antigravity model catalog entries.
 *
 * When `configOptions` has a `model` select option, each model gets the exact
 * `reasoningEfforts` and `defaultReasoningEffort` observed from its own
 * `thought_level` config option (or derived from flat `models.availableModels`
 * variants when already advertised). On older `agy` builds that only publish
 * flat `models.availableModels`, falls back to `fallbackGroupRows`.
 */
export const buildAntigravityModelsFromAcpProbe = (
  sessionSetup,
  thinkingLevelsByModel = new Map(),
  { fallbackGroupRows } = {}
) => {
  const available = Array.isArray(sessionSetup?.models?.availableModels)
    ? sessionSetup.models.availableModels
    : [];
  const derivedThinkingByModel = extractAntigravityThinkingLevelsFromAvailableModels(sessionSetup);
  const exactDescriptions = new Map();
  const familyDescriptions = new Map();
  for (const item of available) {
    const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
    const description = normalizeModelDescription(item?.description);
    if (!id || !description) continue;
    if (!exactDescriptions.has(id)) exactDescriptions.set(id, description);
    const baseMatch = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(id);
    if (baseMatch && !familyDescriptions.has(baseMatch[1])) {
      familyDescriptions.set(baseMatch[1], description);
    }
  }

  const modelSelect = extractAntigravityModelSelectConfig(sessionSetup?.configOptions);
  if (modelSelect && modelSelect.entries.length > 0) {
    const initialThinking = extractAntigravityThoughtLevelConfig(sessionSetup?.configOptions);
    const seenLabels = new Set();
    return modelSelect.entries.map((entry, index) => {
      const slug = entry.value;
      const baseLabel = entry.name;
      const label = seenLabels.has(baseLabel) ? `${baseLabel} (${slug})` : baseLabel;
      seenLabels.add(baseLabel);
      const description =
        entry.description ?? exactDescriptions.get(slug) ?? familyDescriptions.get(slug);

      const observed = thinkingLevelsByModel.has(slug)
        ? thinkingLevelsByModel.get(slug)
        : slug === modelSelect.currentModel
          ? initialThinking
          : (derivedThinkingByModel.get(slug) ?? null);

      return {
        id: `antigravity:${slug}`,
        providerId: 'antigravity',
        providerLabel: 'Antigravity',
        label,
        slug,
        command: 'agy',
        ...(description ? { description } : {}),
        ...(observed && observed.efforts.length > 0
          ? {
              reasoningEfforts: observed.efforts,
              defaultReasoningEffort: observed.defaultEffort,
              ...(observed.wireValues ? { antigravityThoughtLevelValues: observed.wireValues } : {}),
            }
          : {}),
        ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
        favorite: FAVORITE_MODEL_SLUGS.has(slug),
      };
    });
  }

  if (available.length > 0 && typeof fallbackGroupRows === 'function') {
    const rows = [];
    const seen = new Set();
    for (const item of available) {
      const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id;
      const description = normalizeModelDescription(item?.description);
      rows.push(description ? [id, name, description] : [id, name]);
    }
    return fallbackGroupRows(rows);
  }
  return [];
};

const defaultSpawnProbe = ({ cwd, env }) =>
  spawnInShell(['agy', 'acp'], {
    cwd,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...(env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  }, spawn);

const withAntigravityAcpClient = async (
  {
    spawnProcess = defaultSpawnProbe,
    terminateProcess = killAgentChild,
    removeSessionFiles = removeAntigravitySessionFiles,
    env,
    timeoutMs = 15_000,
  } = {},
  fn
) => {
  let tempCwd = null;
  try {
    tempCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-agy-models-'));
  } catch (error) {
    return { ok: false, error: error?.message || 'Could not create temporary directory.' };
  }

  let child = null;
  let capturedSessionId = null;
  let deadlineTimer = null;
  let closeProbeSession = null;
  let unregisterProbe = () => {};

  try {
    child = spawnProcess({ cwd: tempCwd, env });
    if (spawnProcess === defaultSpawnProbe && child) {
      unregisterProbe = trackActiveProbeChild(child);
    }
    const pending = new Map();
    let nextId = 1;
    let closed = false;
    let processExited = false;
    let buffer = '';

    const rejectAll = (reason) => {
      if (closed) return;
      closed = true;
      for (const resolve of pending.values()) resolve({ error: { message: reason } });
      pending.clear();
    };

    deadlineTimer = setTimeout(() => rejectAll('Antigravity ACP request timed out.'), Math.max(100, timeoutMs));
    deadlineTimer.unref?.();

    child.stdout?.on?.('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg && msg.id !== undefined && !msg.method) {
          const resolve = pending.get(msg.id);
          if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
          }
        }
      }
    });
    child.stderr?.resume?.();
    child.stdin?.on?.('error', (error) => rejectAll(error?.message || 'Antigravity ACP stdin error.'));
    child.on?.('error', () => {
      processExited = true;
      rejectAll('Antigravity ACP process failed.');
    });
    child.on?.('close', () => {
      processExited = true;
      rejectAll('Antigravity ACP process closed.');
    });

    const rpc = (method, params) => {
      if (closed) return Promise.resolve({ error: { message: 'Probe closed.' } });
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        } catch {
          pending.delete(id);
          resolve({ error: { message: 'Could not write to ACP stdin.' } });
        }
      });
    };

    return await fn({
      tempCwd,
      rpc,
      isClosed: () => closed,
      setCapturedSessionId: (sessionId) => {
        capturedSessionId = sessionId;
        closeProbeSession = () => {
          if (processExited || !capturedSessionId) return Promise.resolve(false);
          // If the probe timed out (`closed === true`) while the child is still alive,
          // send bounded `session/close` directly over child stdio so worker processes
          // don't leak before termination.
          return closeAntigravitySession(
            !closed
              ? { sessionId: capturedSessionId, request: rpc }
              : { sessionId: capturedSessionId, child, requestId: nextId++ }
          );
        };
      },
    });
  } catch (error) {
    return { ok: false, error: error?.message || 'Antigravity ACP call failed.' };
  } finally {
    unregisterProbe();
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (closeProbeSession) {
      await closeProbeSession().catch(() => {});
    }
    if (child) {
      await Promise.resolve(terminateProcess(child)).catch(() => {});
    }
    if (capturedSessionId) {
      await Promise.resolve(removeSessionFiles({ sessionId: capturedSessionId, cwd: tempCwd })).catch(() => {});
    }
    if (tempCwd) {
      await fs.rm(tempCwd, { recursive: true, force: true }).catch(() => {});
    }
  }
};

/**
 * Probes `agy acp` in a temporary directory to discover every model, its live
 * `thought_level` options, advertised ACP `authMethods` / `auth/logout`, and
 * `_meta.antigravity.tier`, then cleans up the temporary session files.
 * Returns `[]` on any error or timeout so callers can fall back to `agy models`.
 */
export const probeAntigravityModelsOverAcp = async ({
  spawnProcess = defaultSpawnProbe,
  terminateProcess = killAgentChild,
  removeSessionFiles = removeAntigravitySessionFiles,
  fallbackGroupRows,
  onMetadata,
  timeoutMs = 15_000,
} = {}) => {
  const generation = antigravityAuthGeneration;
  const outcome = await withAntigravityAcpClient(
    { spawnProcess, terminateProcess, removeSessionFiles, timeoutMs },
    async ({ tempCwd, rpc, isClosed, setCapturedSessionId }) => {
      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          auth: { terminal: true },
          _meta: { 'terminal-auth': true },
        },
        clientInfo: { name: 'durango-code', version: getAntigravityClientVersion() },
      });
      if (init.error || generation !== antigravityAuthGeneration) return [];

      const authInfo = extractAntigravityAuthCapabilities(init.result);
      setCachedAntigravityAuthInfo(authInfo, { expectedGeneration: generation });

      const session = await rpc('session/new', { cwd: tempCwd, mcpServers: [] });
      if (generation !== antigravityAuthGeneration) {
        if (typeof session.result?.sessionId === 'string') setCapturedSessionId(session.result.sessionId);
        return [];
      }
      if (session.error || typeof session.result?.sessionId !== 'string') {
        if (isAuthRpcError(session.error)) {
          setCachedAntigravityPlanTier(null, { expectedGeneration: generation });
        }
        onMetadata?.({ planTier: null, ...authInfo });
        return [];
      }
      const sessionId = session.result.sessionId;
      setCapturedSessionId(sessionId);

      const sessionSetup = session.result;
      const planTier = extractAntigravityPlanTier(sessionSetup);
      setCachedAntigravityPlanTier(planTier, { expectedGeneration: generation });
      onMetadata?.({ planTier, ...authInfo });

      const modelSelect = extractAntigravityModelSelectConfig(sessionSetup.configOptions);
      const thinkingLevelsByModel = new Map();
      const derivedThinkingByModel = extractAntigravityThinkingLevelsFromAvailableModels(sessionSetup);

      if (modelSelect && modelSelect.entries.length > 0) {
        if (modelSelect.currentModel) {
          thinkingLevelsByModel.set(
            modelSelect.currentModel,
            extractAntigravityThoughtLevelConfig(sessionSetup.configOptions)
          );
        }
        for (const entry of modelSelect.entries) {
          if (isClosed() || generation !== antigravityAuthGeneration) return [];
          if (entry.value === modelSelect.currentModel) continue;
          // Reuse complete `<slug>-<effort>` families already advertised in
          // `session/new`'s `models.availableModels` to avoid redundant
          // sequential model-switch RPCs during catalog discovery.
          if (derivedThinkingByModel.has(entry.value)) {
            thinkingLevelsByModel.set(entry.value, derivedThinkingByModel.get(entry.value));
            continue;
          }
          const switched = await rpc('session/set_config_option', {
            sessionId,
            configId: 'model',
            value: entry.value,
          });
          if (isClosed() || generation !== antigravityAuthGeneration) return [];
          // Tolerate single-model switch errors (e.g. temporarily unavailable or
          // plan-restricted entries) instead of discarding the entire ACP catalog.
          if (switched.error || !Array.isArray(switched.result?.configOptions)) {
            continue;
          }
          thinkingLevelsByModel.set(
            entry.value,
            extractAntigravityThoughtLevelConfig(switched.result.configOptions)
          );
        }
      }

      if (isClosed() || generation !== antigravityAuthGeneration) return [];
      return buildAntigravityModelsFromAcpProbe(sessionSetup, thinkingLevelsByModel, {
        fallbackGroupRows,
      });
    }
  );
  return Array.isArray(outcome) ? outcome : [];
};

/**
 * Lightweight ACP metadata probe (`initialize` + optional `session/new` for
 * `_meta.antigravity.tier`) without switching through every model.
 */
export const probeAntigravityAcpMetadata = async ({
  spawnProcess = defaultSpawnProbe,
  terminateProcess = killAgentChild,
  removeSessionFiles = removeAntigravitySessionFiles,
  includeTier = true,
  timeoutMs = 15_000,
} = {}) => {
  const generation = antigravityAuthGeneration;
  const outcome = await withAntigravityAcpClient(
    { spawnProcess, terminateProcess, removeSessionFiles, timeoutMs },
    async ({ tempCwd, rpc, setCapturedSessionId }) => {
      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          auth: { terminal: true },
          _meta: { 'terminal-auth': true },
        },
        clientInfo: { name: 'durango-code', version: getAntigravityClientVersion() },
      });
      if (init.error) {
        return { ok: false, error: init.error?.message || 'Antigravity ACP initialize failed.' };
      }
      if (generation !== antigravityAuthGeneration) {
        return { ok: false, stale: true, error: 'Antigravity sign-in state changed during probe.' };
      }
      const authInfo = extractAntigravityAuthCapabilities(init.result);
      setCachedAntigravityAuthInfo(authInfo, { expectedGeneration: generation });

      if (!includeTier) {
        return {
          ok: true,
          authenticated: null,
          planTier: cachedAntigravityAcpInfo.planTier ? { ...cachedAntigravityAcpInfo.planTier } : null,
          tierChanged: false,
          ...authInfo,
        };
      }

      const session = await rpc('session/new', { cwd: tempCwd, mcpServers: [] });
      if (typeof session.result?.sessionId === 'string') {
        setCapturedSessionId(session.result.sessionId);
      }
      if (generation !== antigravityAuthGeneration) {
        return { ok: false, stale: true, error: 'Antigravity sign-in state changed during probe.' };
      }
      if (session.error || typeof session.result?.sessionId !== 'string') {
        const unauthenticated = isAuthRpcError(session.error);
        const tierChanged = unauthenticated
          ? setCachedAntigravityPlanTier(null, { expectedGeneration: generation })
          : false;
        return {
          ok: true,
          authenticated: unauthenticated ? false : null,
          planTier: unauthenticated ? null : cachedAntigravityAcpInfo.planTier,
          tierChanged,
          ...authInfo,
        };
      }
      const planTier = extractAntigravityPlanTier(session.result);
      const tierChanged = setCachedAntigravityPlanTier(planTier, { expectedGeneration: generation });
      return {
        ok: true,
        authenticated: true,
        planTier,
        tierChanged,
        ...authInfo,
      };
    }
  );
  if (outcome?.ok) return outcome;
  return {
    ok: false,
    ...(outcome?.stale ? { stale: true } : {}),
    authenticated: null,
    planTier: cachedAntigravityAcpInfo.planTier ? { ...cachedAntigravityAcpInfo.planTier } : null,
    tierChanged: false,
    authMethods: cachedAntigravityAcpInfo.authMethods.map(cloneAuthMethod),
    supportsLogout: cachedAntigravityAcpInfo.supportsLogout,
    error: outcome?.error || 'Antigravity ACP metadata probe failed.',
  };
};

/**
 * Authenticates Antigravity using an advertised ACP `authMethods` id via the
 * standard ACP `authenticate` JSON-RPC request.
 */
export const authenticateAntigravityOverAcp = async ({
  methodId,
  env,
  spawnProcess = defaultSpawnProbe,
  terminateProcess = killAgentChild,
  timeoutMs = 60_000,
} = {}) => {
  const cleanMethodId = typeof methodId === 'string' ? methodId.trim() : '';
  if (!cleanMethodId) {
    return { ok: false, error: 'Missing Antigravity authentication method.' };
  }
  const generation = antigravityAuthGeneration;
  const outcome = await withAntigravityAcpClient(
    { spawnProcess, terminateProcess, env, timeoutMs },
    async ({ rpc }) => {
      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          auth: { terminal: true },
          _meta: { 'terminal-auth': true },
        },
        clientInfo: { name: 'durango-code', version: getAntigravityClientVersion() },
      });
      if (init.error) {
        return { ok: false, error: init.error?.message || 'Antigravity ACP initialize failed.' };
      }
      const authInfo = extractAntigravityAuthCapabilities(init.result);
      setCachedAntigravityAuthInfo(authInfo, { expectedGeneration: generation });

      const authRes = await rpc('authenticate', { methodId: cleanMethodId });
      if (authRes.error) {
        return {
          ok: false,
          methodId: cleanMethodId,
          error: authRes.error?.message || `Antigravity authentication (${cleanMethodId}) failed.`,
        };
      }
      return { ok: true, methodId: cleanMethodId };
    }
  );
  return outcome?.ok
    ? outcome
    : { ok: false, methodId: cleanMethodId, error: outcome?.error || 'Antigravity authentication failed.' };
};

/**
 * Signs out of Antigravity via ACP `auth/logout` when advertised by the server.
 */
export const logoutAntigravityOverAcp = async ({
  spawnProcess = defaultSpawnProbe,
  terminateProcess = killAgentChild,
  timeoutMs = 15_000,
} = {}) => {
  const outcome = await withAntigravityAcpClient(
    { spawnProcess, terminateProcess, timeoutMs },
    async ({ rpc }) => {
      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          auth: { terminal: true },
          _meta: { 'terminal-auth': true },
        },
        clientInfo: { name: 'durango-code', version: getAntigravityClientVersion() },
      });
      if (init.error) {
        return { ok: false, error: init.error?.message || 'Antigravity ACP initialize failed.' };
      }
      const authInfo = extractAntigravityAuthCapabilities(init.result);
      setCachedAntigravityAuthInfo(authInfo);

      if (!authInfo.supportsLogout) {
        return {
          ok: false,
          error: 'This version of Antigravity does not support ACP sign-out. Update Antigravity or sign out from `agy`.',
        };
      }

      const logoutRes = await rpc('auth/logout', {});
      if (logoutRes.error) {
        return { ok: false, error: logoutRes.error?.message || 'Antigravity sign-out failed.' };
      }
      clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
      return { ok: true };
    }
  );
  return outcome?.ok ? outcome : { ok: false, error: outcome?.error || 'Antigravity sign-out failed.' };
};
