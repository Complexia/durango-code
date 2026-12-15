// Compiled "Muscle Memory" & Self-Healing Browser Playbooks:
// - Atomic JSON persistence (`browser-playbooks.json`)
// - Parameterized declarative steps (`{{param}}`) using durable semantic targets
//   (NEVER ephemeral `eN` refs, NEVER secrets/tokens/passwords/`dsr_…`)
// - Curated built-in route maps for top developer dashboards
// - 0-LLM deterministic replay + surgical single-step auto-healing
//
// Pure Node ESM with zero Electron dependency so unit tests run offline.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write.js';
import { SECRET_TYPED, hasSecretRef } from '../secret-requests.js';
import {
  evaluateExpect as defaultEvaluateExpect,
  evaluateGuards as defaultEvaluateGuards,
  hasExpect,
  hasGuards,
  isSpeculativeStepReadOnly,
  normalizeSpeculativeStep,
  sleepWithSignal,
} from './speculative.js';

export const PLAYBOOK_STORE_VERSION = 1;
const PARAM_TOKEN_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\}\}/g;
const PURE_TEMPLATE_RE = /^\{\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}\}$/;
const EPHEMERAL_REF_RE = /^e\d+$/i;

// ---- Secret Detection (Strict Never-Persist Invariant) ----------------------

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(password|passwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?|bearer|cookie|session[_-]?id|otp|mfa|2fa|pin|cvv|cvc)(?:$|[_-])/i;

const SENSITIVE_FIELD_TARGET_RE =
  /\b(password|passwd|passcode|secret|api[\s_-]?key|access[\s_-]?token|bearer|auth[\s_-]?token|cookie|one[- ]time|otp|2fa|mfa|verification code|security code|cvv|cvc|credit card)\b/i;

const SECRET_VALUE_PATTERNS = [
  { name: 'secret_ref', re: /dsr_[0-9a-f]{32}/i },
  { name: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i },
  { name: 'basic_auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/i },
  { name: 'cookie_header', re: /\b(?:Cookie|Set-Cookie)\s*:\s*[^;\n]{8,}/i },
  { name: 'stripe_key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: 'openai_key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { name: 'durango_key', re: /\bdgo_[A-Za-z0-9_-]{12,}\b/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'private_key_block', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
];

const SENSITIVE_URL_PARAM_RE =
  /^(?:token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|code|secret|password|passwd|pwd|key|session[_-]?id|sig|signature|jwt|bearer|client[_-]?secret|private[_-]?key)$/i;

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>]+/gi;

const detectUrlSecrets = (text) => {
  if (typeof text !== 'string' || !text.includes('://')) return null;
  const matches = text.match(URL_IN_TEXT_RE);
  if (!matches) return null;
  for (const rawCandidate of matches) {
    const cleaned = rawCandidate.replace(/[),.;]+$/, '');
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    if (parsed.username || parsed.password) {
      let decodedPass = parsed.password;
      let decodedUser = parsed.username;
      try {
        decodedPass = decodeURIComponent(parsed.password);
        decodedUser = decodeURIComponent(parsed.username);
      } catch {}
      const userIsTemplate = !decodedUser || PURE_TEMPLATE_RE.test(decodedUser.trim());
      const passIsTemplate = !decodedPass || PURE_TEMPLATE_RE.test(decodedPass.trim());
      if (!userIsTemplate || !passIsTemplate) {
        return 'url_userinfo';
      }
    }
    for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
      if (!SENSITIVE_URL_PARAM_RE.test(paramKey)) continue;
      const valTrimmed = String(paramVal || '').trim();
      if (valTrimmed && !PURE_TEMPLATE_RE.test(valTrimmed)) {
        return `url_query_param:${paramKey}`;
      }
    }
  }
  return null;
};

const containsSecretString = (text) => {
  if (typeof text !== 'string' || !text) return null;
  if (hasSecretRef(text)) return 'secret_ref';
  for (const { name, re } of SECRET_VALUE_PATTERNS) {
    if (re.test(text)) return name;
  }
  const urlHit = detectUrlSecrets(text);
  if (urlHit) return urlHit;
  return null;
};

/**
 * Recursively inspects a value for secret refs, API keys, tokens, cookies,
 * passwords, URL credentials/tokens, JSON-stringified bodies, or secret-tainted
 * symbols. Pure `{{param}}` templates are allowed.
 */
export const detectSecretMaterial = (value, { keyHint = '', targetHint = '', _depth = 0 } = {}) => {
  if (value === null || value === undefined) return { secret: false };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { secret: false };
    // A pure parameter placeholder like "{{api_name}}" is safe unless it literally embeds a secret.
    const patternHit = containsSecretString(trimmed);
    if (patternHit) return { secret: true, reason: patternHit };
    if (!PURE_TEMPLATE_RE.test(trimmed)) {
      if (keyHint && SENSITIVE_KEY_RE.test(keyHint)) {
        return { secret: true, reason: `sensitive_key:${keyHint}` };
      }
      if (targetHint && SENSITIVE_FIELD_TARGET_RE.test(targetHint)) {
        return { secret: true, reason: 'sensitive_field_value' };
      }
      // Inspect stringified JSON payloads (e.g. API request bodies) recursively.
      if (
        _depth < 6 &&
        ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
          (trimmed.startsWith('[') && trimmed.endsWith(']')))
      ) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') {
            const nestedCheck = detectSecretMaterial(parsed, {
              keyHint: '',
              targetHint,
              _depth: _depth + 1,
            });
            if (nestedCheck.secret) return nestedCheck;
          }
        } catch {
          // Not valid JSON; ignore.
        }
      }
    }
    return { secret: false };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const check = detectSecretMaterial(item, { keyHint, targetHint, _depth: _depth + 1 });
      if (check.secret) return check;
    }
    return { secret: false };
  }
  if (typeof value === 'object') {
    if (value[SECRET_TYPED] === true || value.secretTainted === true || value.touchedSecrets === true) {
      return { secret: true, reason: 'secret_tainted_flag' };
    }
    const localTargetHint = [
      typeof value.name === 'string' ? value.name : '',
      typeof value.query === 'string' ? value.query : '',
      typeof value.label === 'string' ? value.label : '',
      targetHint,
    ]
      .filter(Boolean)
      .join(' ');

    for (const [k, v] of Object.entries(value)) {
      const isTypedPayloadKey = k === 'text' || k === 'value' || k === 'prompt_text' || k === 'expression';
      const check = detectSecretMaterial(v, {
        keyHint: k,
        targetHint: isTypedPayloadKey ? localTargetHint : '',
        _depth: _depth + 1,
      });
      if (check.secret) return check;
    }
  }
  return { secret: false };
};

// ---- Normalization & Identifiers --------------------------------------------

export const normalizeOrigin = (raw) => {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input) ? input : `https://${input}`);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return input.toLowerCase().replace(/\/+$/, '');
  }
};

export const hostFromOrigin = (origin) => {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return 'unknown';
  try {
    return new URL(normalized).host.toLowerCase();
  } catch {
    return normalized.replace(/^https?:\/\//, '').split('/')[0] || 'unknown';
  }
};

export const slugifyPlaybookName = (raw) => {
  const slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'playbook';
};

export const playbookIdFor = (origin, nameOrSlug) =>
  `${hostFromOrigin(origin)}::${slugifyPlaybookName(nameOrSlug)}`;

// ---- Parameter Extraction & Substitution ------------------------------------

export const extractPlaybookParams = (value, out = new Set()) => {
  if (typeof value === 'string') {
    for (const match of value.matchAll(PARAM_TOKEN_RE)) {
      out.add(match[1]);
    }
    return [...out];
  }
  if (Array.isArray(value)) {
    for (const item of value) extractPlaybookParams(item, out);
    return [...out];
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractPlaybookParams(v, out);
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
 * Recursively substitutes `{{param}}` placeholders across playbook steps.
 * Throws a descriptive validation Error if any required parameter is missing.
 */
export const substitutePlaybookParams = (steps, params = {}) => {
  const missing = new Set();
  const resolved = substituteValue(steps, params && typeof params === 'object' ? params : {}, missing);
  if (missing.size > 0) {
    throw new Error(`Missing required playbook parameter(s): ${[...missing].join(', ')}`);
  }
  return resolved;
};

// ---- Step Sanitization & Trajectory Compilation -----------------------------

const ACTIONS_REQUIRING_TARGET = new Set(['click', 'hover', 'type', 'select', 'upload']);

const hasDurableTarget = (obj) =>
  Boolean(
    obj &&
      typeof obj === 'object' &&
      ((typeof obj.query === 'string' && obj.query.trim()) ||
        (typeof obj.name === 'string' && obj.name.trim()) ||
        (typeof obj.role === 'string' && obj.role.trim()) ||
        (typeof obj.x === 'number' && typeof obj.y === 'number'))
  );

const upgradeRefFromMeta = (targetObj, refMetaMap) => {
  if (!targetObj || typeof targetObj !== 'object') return false;
  const rawRef = typeof targetObj.ref === 'string' ? targetObj.ref.trim() : '';
  if (!rawRef) return false;
  if (!hasDurableTarget(targetObj) && refMetaMap) {
    const meta =
      typeof refMetaMap.get === 'function' ? refMetaMap.get(rawRef) : refMetaMap[rawRef];
    if (meta && typeof meta === 'object') {
      if (meta.role) targetObj.role = String(meta.role).trim().toLowerCase();
      if (meta.name) targetObj.name = String(meta.name).trim();
      else if (meta.placeholder) targetObj.query = String(meta.placeholder).trim();
    }
  }
  if (EPHEMERAL_REF_RE.test(rawRef)) {
    delete targetObj.ref;
  }
  return hasDurableTarget(targetObj);
};

/**
 * Sanitizes a single step for durable playbook storage:
 * - Rejects any secret refs, passwords, tokens, cookies, API keys, or secret-tainted flags
 * - Strips ephemeral `eN` refs (upgrading via `refMetaMap` when available, or rejecting
 *   ref-only interactive steps that cannot survive across sessions)
 * - Strips ephemeral tab IDs (`t1`, `c2`)
 */
export const sanitizeStepForPlaybook = (rawStep, { refMetaMap = null } = {}) => {
  const secretCheck = detectSecretMaterial(rawStep);
  if (secretCheck.secret) {
    return { ok: false, reason: 'secret_tainted', detail: secretCheck.reason };
  }

  let normalized;
  try {
    normalized = normalizeSpeculativeStep(rawStep, 0);
  } catch (error) {
    return { ok: false, reason: 'invalid_step', detail: error?.message ?? String(error) };
  }

  const { actionName, stepArgs, guards, expect, optional } = normalized;
  const cleanArgs = { ...stepArgs };
  delete cleanArgs.tab;
  delete cleanArgs.snapshot;

  for (const target of [guards?.if_present, expect?.present, expect?.absent, expect?.target]) {
    if (target?.ref && !upgradeRefFromMeta(target, refMetaMap)) {
      return { ok: false, reason: 'ephemeral_ref_only', detail: 'guard or assertion needs a durable target' };
    }
  }

  if (actionName === 'fill') {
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
      if (typeof field.ref === 'string') {
        upgradeRefFromMeta(field, refMetaMap);
      }
      if (!hasDurableTarget(field)) {
        return { ok: false, reason: 'ephemeral_ref_only', detail: 'fill field only had an ephemeral ref' };
      }
      cleanFields.push(field);
    }
    cleanArgs.fields = cleanFields;
    if (typeof cleanArgs.submit_ref === 'string') {
      const submitMeta = refMetaMap
        ? typeof refMetaMap.get === 'function'
          ? refMetaMap.get(cleanArgs.submit_ref)
          : refMetaMap[cleanArgs.submit_ref]
        : null;
      if (submitMeta?.name && !cleanArgs.submit_query) {
        cleanArgs.submit_query = String(submitMeta.name).trim();
      }
      if (EPHEMERAL_REF_RE.test(cleanArgs.submit_ref.trim())) {
        delete cleanArgs.submit_ref;
      }
    }
  } else if (actionName === 'drag') {
    const upgradeDragEndpoint = (prefix, nestedObjKey) => {
      const refKey = `${prefix}_ref`;
      const roleKey = `${prefix}_role`;
      const nameKey = `${prefix}_name`;
      const queryKey = `${prefix}_query`;
      const xKey = `${prefix}_x`;
      const yKey = `${prefix}_y`;
      const nested = cleanArgs[nestedObjKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const copy = { ...nested };
        if (typeof copy.ref === 'string') upgradeRefFromMeta(copy, refMetaMap);
        cleanArgs[nestedObjKey] = copy;
        return hasDurableTarget(copy);
      }
      if (typeof cleanArgs[refKey] === 'string') {
        const rawRef = cleanArgs[refKey].trim();
        const hasSemantic = Boolean(cleanArgs[queryKey] || cleanArgs[nameKey] || cleanArgs[roleKey]);
        if (!hasSemantic && refMetaMap) {
          const meta = typeof refMetaMap.get === 'function' ? refMetaMap.get(rawRef) : refMetaMap[rawRef];
          if (meta && typeof meta === 'object') {
            if (meta.role) cleanArgs[roleKey] = String(meta.role).trim().toLowerCase();
            if (meta.name) cleanArgs[nameKey] = String(meta.name).trim();
            else if (meta.placeholder) cleanArgs[queryKey] = String(meta.placeholder).trim();
          }
        }
        if (EPHEMERAL_REF_RE.test(rawRef)) delete cleanArgs[refKey];
      }
      return Boolean(
        (typeof cleanArgs[queryKey] === 'string' && cleanArgs[queryKey].trim()) ||
          (typeof cleanArgs[nameKey] === 'string' && cleanArgs[nameKey].trim()) ||
          (typeof cleanArgs[roleKey] === 'string' && cleanArgs[roleKey].trim()) ||
          (typeof cleanArgs[xKey] === 'number' && typeof cleanArgs[yKey] === 'number')
      );
    };
    const hasFrom = upgradeDragEndpoint('from', 'from');
    const hasTo = upgradeDragEndpoint('to', 'to');
    if (!hasFrom || !hasTo) {
      return {
        ok: false,
        reason: 'ephemeral_ref_only',
        detail: 'drag step needs durable source and destination targets',
      };
    }
  } else if (typeof cleanArgs.ref === 'string') {
    upgradeRefFromMeta(cleanArgs, refMetaMap);
  }

  if (ACTIONS_REQUIRING_TARGET.has(actionName) && !hasDurableTarget(cleanArgs)) {
    return {
      ok: false,
      reason: 'ephemeral_ref_only',
      detail: `${actionName} step has no durable semantic target (query/role/name)`,
    };
  }

  // Final secret check on sanitized args + guards + expect
  const finalCheck = detectSecretMaterial({ cleanArgs, guards, expect });
  if (finalCheck.secret) {
    return { ok: false, reason: 'secret_tainted', detail: finalCheck.reason };
  }

  const step = {
    action: actionName,
    ...cleanArgs,
    ...(guards ? guards : {}),
    ...(expect ? { expect } : {}),
    ...(optional ? { optional: true } : {}),
  };
  return { ok: true, step };
};

/**
 * Compiles a successful execution trajectory into a clean, reusable playbook record.
 * Refuses immediately (`{ saved: false, ok: false, reason: 'secret_tainted' }`) if
 * the run touched secrets or any step contains secret material.
 */
export const compileTrajectoryToPlaybook = ({
  origin,
  name,
  description = '',
  steps = [],
  touchedSecrets = false,
  refMetaMap = null,
  params: explicitParams = [],
  now = new Date().toISOString(),
} = {}) => {
  if (touchedSecrets) {
    return {
      ok: false,
      saved: false,
      reason: 'secret_tainted',
      message: 'Trajectory touched secrets and cannot be saved as a playbook.',
    };
  }
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) {
    return { ok: false, saved: false, reason: 'missing_origin', message: 'Playbook requires a valid origin URL.' };
  }
  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return { ok: false, saved: false, reason: 'missing_name', message: 'Playbook requires a non-empty name.' };
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, saved: false, reason: 'empty_steps', message: 'Playbook requires at least one step.' };
  }

  const sanitizedSteps = [];
  const dropped = [];
  for (let i = 0; i < steps.length; i += 1) {
    const raw = steps[i];
    const check = sanitizeStepForPlaybook(raw, { refMetaMap });
    if (!check.ok) {
      if (check.reason === 'secret_tainted') {
        return {
          ok: false,
          saved: false,
          reason: 'secret_tainted',
          detail: check.detail,
          stepIndex: i,
          message: `Refused to save playbook: step ${i + 1} contains secret material (${check.detail}).`,
        };
      }
      dropped.push({ stepIndex: i, reason: check.reason, detail: check.detail });
      continue;
    }
    sanitizedSteps.push(check.step);
  }

  if (sanitizedSteps.length === 0) {
    return {
      ok: false,
      saved: false,
      reason: 'no_durable_steps',
      dropped,
      message: 'No durable replayable steps remained after sanitization.',
    };
  }

  const paramSet = new Set(Array.isArray(explicitParams) ? explicitParams.filter(Boolean).map(String) : []);
  for (const p of extractPlaybookParams(sanitizedSteps)) paramSet.add(p);

  const slug = slugifyPlaybookName(cleanName);
  const id = `${hostFromOrigin(normalizedOrigin)}::${slug}`;

  return {
    ok: true,
    saved: true,
    dropped,
    playbook: {
      id,
      origin: normalizedOrigin,
      name: cleanName,
      slug,
      description: String(description || '').trim(),
      params: [...paramSet],
      steps: sanitizedSteps,
      createdAt: now,
      updatedAt: now,
      runCount: 0,
      healCount: 0,
      lastRunAt: null,
      lastStatus: null,
    },
  };
};

// ---- Persistent Atomic Store ------------------------------------------------

let defaultPlaybookStorePath = path.join(os.tmpdir(), 'durango-browser-playbooks.json');
const storeWriteQueues = new Map();

export const setPlaybookStorePath = (filePath) => {
  if (typeof filePath === 'string' && filePath.trim()) {
    defaultPlaybookStorePath = filePath.trim();
  }
};

export const getPlaybookStorePath = () => defaultPlaybookStorePath;

const serializeStoreWrite = (filePath, op) => {
  const prev = storeWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.then(op, op);
  storeWriteQueues.set(filePath, next.catch(() => {}));
  return next;
};

const readStoreFile = async (filePath) => {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.playbooks && typeof parsed.playbooks === 'object') {
      return {
        version: PLAYBOOK_STORE_VERSION,
        playbooks: parsed.playbooks,
      };
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // Corrupt JSON shouldn't crash callers; treat as empty.
    }
  }
  return { version: PLAYBOOK_STORE_VERSION, playbooks: {} };
};

const writeStoreFile = async (filePath, storeData) => {
  await writeFileAtomic(filePath, `${JSON.stringify(storeData, null, 2)}\n`, { mode: 0o600 });
};

export const createPlaybookStore = ({ filePath = null } = {}) => {
  const resolvePath = () => filePath || defaultPlaybookStorePath;

  const list = async ({ origin = '', query = '' } = {}) => {
    const data = await readStoreFile(resolvePath());
    let records = Object.values(data.playbooks);
    if (origin) {
      const targetHost = hostFromOrigin(origin);
      records = records.filter((rec) => hostFromOrigin(rec.origin) === targetHost);
    }
    if (query) {
      const q = String(query).trim().toLowerCase();
      records = records.filter((rec) =>
        `${rec.id} ${rec.name} ${rec.description} ${rec.origin} ${(rec.params || []).join(' ')}`
          .toLowerCase()
          .includes(q)
      );
    }
    records.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return records;
  };

  const get = async (idOrSlug, { origin = '', exactId = false } = {}) => {
    const needle = String(idOrSlug || '').trim();
    if (!needle) return null;
    const data = await readStoreFile(resolvePath());
    // Only discovery may resolve names or slugs across saved workflows.
    if (exactId) {
      const record = data.playbooks[needle];
      return record?.id === needle && (!origin || normalizeOrigin(record.origin) === normalizeOrigin(origin)) ? record : null;
    }
    if (data.playbooks[needle]) return data.playbooks[needle];
    if (origin) {
      const candidateId = playbookIdFor(origin, needle);
      if (data.playbooks[candidateId]) return data.playbooks[candidateId];
    }
    const slug = slugifyPlaybookName(needle);
    const lower = needle.toLowerCase();
    return (
      Object.values(data.playbooks).find(
        (rec) =>
          rec.id.toLowerCase() === lower ||
          rec.slug === slug ||
          rec.name.toLowerCase() === lower
      ) ?? null
    );
  };

  const save = async (playbook) => {
    if (!playbook || typeof playbook !== 'object') {
      throw new Error('savePlaybook requires a playbook object.');
    }
    // Enforce secret invariant even on direct save calls.
    const secretCheck = detectSecretMaterial(playbook.steps);
    if (secretCheck.secret) {
      throw new Error(`Refused to persist secret-tainted playbook (${secretCheck.reason}).`);
    }
    const targetPath = resolvePath();
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      const origin = normalizeOrigin(playbook.origin);
      const slug = slugifyPlaybookName(playbook.slug || playbook.name);
      const id = playbook.id || `${hostFromOrigin(origin)}::${slug}`;
      const existing = data.playbooks[id];
      const now = new Date().toISOString();
      const merged = {
        id,
        origin,
        name: playbook.name || existing?.name || slug,
        slug,
        description: playbook.description ?? existing?.description ?? '',
        params: Array.isArray(playbook.params)
          ? [...new Set([...playbook.params, ...extractPlaybookParams(playbook.steps)])]
          : extractPlaybookParams(playbook.steps),
        steps: playbook.steps,
        createdAt: existing?.createdAt || playbook.createdAt || now,
        updatedAt: playbook.updatedAt || now,
        runCount: playbook.runCount ?? existing?.runCount ?? 0,
        healCount: playbook.healCount ?? existing?.healCount ?? 0,
        lastRunAt: playbook.lastRunAt !== undefined ? playbook.lastRunAt : (existing?.lastRunAt ?? null),
        lastStatus: playbook.lastStatus !== undefined ? playbook.lastStatus : (existing?.lastStatus ?? null),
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

  const findMatching = async ({ id = '', origin = '', url = '', intent = '' } = {}) => {
    const effectiveOrigin = origin || url;
    if (id) {
      const exact = await get(id, { origin: effectiveOrigin });
      if (exact) return exact;
    }
    const records = await list({ origin: effectiveOrigin });
    if (records.length === 0) return null;
    const intentSlug = slugifyPlaybookName(intent);
    const intentTokens = String(intent || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    if (intentTokens.length === 0) return null;

    let best = null;
    let bestScore = 0;
    for (const rec of records) {
      let score = 0;
      if (rec.slug === intentSlug) score += 100;
      const hay = `${rec.name} ${rec.slug} ${rec.description}`.toLowerCase();
      let hits = 0;
      for (const token of intentTokens) {
        if (hay.includes(token)) hits += 1;
      }
      if (hits > 0) {
        score += (hits / intentTokens.length) * 60 + hits * 10;
      }
      if (score > bestScore && score >= 45) {
        bestScore = score;
        best = rec;
      }
    }
    return best;
  };

  return { list, get, save, remove, delete: remove, findMatching, getPath: resolvePath };
};

const defaultStore = createPlaybookStore();

export const listPlaybooks = (opts) => defaultStore.list(opts);
export const getPlaybook = (idOrSlug, opts) => defaultStore.get(idOrSlug, opts);
export const savePlaybook = (playbook) => defaultStore.save(playbook);
export const deletePlaybook = (id) => defaultStore.remove(id);
export const findMatchingPlaybook = (opts) => defaultStore.findMatching(opts);

// ---- Curated Built-in Developer Route Maps ----------------------------------

export const CURATED_ROUTE_MAPS = Object.freeze([
  {
    platform: 'GitHub',
    hosts: ['github.com'],
    origin: 'https://github.com',
    routes: [
      { id: 'github:repos', title: 'User Repositories', url: 'https://github.com/{{user}}?tab=repositories', tags: ['repos', 'repositories', 'code'] },
      { id: 'github:new-repo', title: 'New Repository', url: 'https://github.com/new', tags: ['new', 'create', 'repo', 'repository'] },
      { id: 'github:repo-settings', title: 'Repository Settings', url: 'https://github.com/{{owner}}/{{repo}}/settings', tags: ['settings', 'repo', 'configuration'] },
      { id: 'github:repo-secrets', title: 'Actions Secrets & Variables', url: 'https://github.com/{{owner}}/{{repo}}/settings/secrets/actions', tags: ['secrets', 'actions', 'env', 'variables', 'ci'] },
      { id: 'github:repo-actions', title: 'GitHub Actions Workflows', url: 'https://github.com/{{owner}}/{{repo}}/actions', tags: ['actions', 'workflows', 'ci', 'runs', 'builds'] },
      { id: 'github:repo-pulls', title: 'Pull Requests', url: 'https://github.com/{{owner}}/{{repo}}/pulls', tags: ['pulls', 'pr', 'pull requests', 'reviews'] },
      { id: 'github:tokens', title: 'Personal Access Tokens', url: 'https://github.com/settings/tokens', tags: ['tokens', 'pat', 'api', 'auth', 'developer settings'] },
      { id: 'github:ssh-keys', title: 'SSH & GPG Keys', url: 'https://github.com/settings/keys', tags: ['ssh', 'gpg', 'keys', 'security'] },
    ],
  },
  {
    platform: 'Stripe',
    hosts: ['dashboard.stripe.com', 'stripe.com'],
    origin: 'https://dashboard.stripe.com',
    routes: [
      { id: 'stripe:home', title: 'Stripe Dashboard', url: 'https://dashboard.stripe.com/', tags: ['dashboard', 'home', 'overview'] },
      { id: 'stripe:webhooks', title: 'Webhooks (Live)', url: 'https://dashboard.stripe.com/webhooks', tags: ['webhooks', 'endpoints', 'events', 'developers'] },
      { id: 'stripe:apikeys', title: 'API Keys (Live)', url: 'https://dashboard.stripe.com/apikeys', tags: ['api', 'keys', 'publishable', 'secret', 'developers'] },
      { id: 'stripe:test-dashboard', title: 'Sandbox / Test Mode Dashboard', url: 'https://dashboard.stripe.com/test/dashboard', tags: ['sandbox', 'test', 'test mode', 'dashboard'] },
      { id: 'stripe:test-webhooks', title: 'Test Webhooks', url: 'https://dashboard.stripe.com/test/webhooks', tags: ['sandbox', 'test', 'webhooks', 'endpoints'] },
      { id: 'stripe:test-apikeys', title: 'Test API Keys', url: 'https://dashboard.stripe.com/test/apikeys', tags: ['sandbox', 'test', 'api', 'keys'] },
      { id: 'stripe:payments', title: 'Payments', url: 'https://dashboard.stripe.com/payments', tags: ['payments', 'charges', 'transactions', 'refunds'] },
      { id: 'stripe:customers', title: 'Customers', url: 'https://dashboard.stripe.com/customers', tags: ['customers', 'subscriptions', 'billing'] },
      { id: 'stripe:products', title: 'Product Catalog & Prices', url: 'https://dashboard.stripe.com/products', tags: ['products', 'prices', 'plans', 'billing'] },
      { id: 'stripe:logs', title: 'Developer API Logs', url: 'https://dashboard.stripe.com/logs', tags: ['logs', 'requests', 'errors', 'developers'] },
    ],
  },
  {
    platform: 'Cloudflare',
    hosts: ['dash.cloudflare.com', 'cloudflare.com'],
    origin: 'https://dash.cloudflare.com',
    routes: [
      { id: 'cloudflare:home', title: 'Cloudflare Dashboard', url: 'https://dash.cloudflare.com/', tags: ['dashboard', 'home', 'accounts', 'zones'] },
      { id: 'cloudflare:workers', title: 'Workers & Pages', url: 'https://dash.cloudflare.com/?to=/:account/workers-and-pages', tags: ['workers', 'pages', 'serverless', 'deployments'] },
      { id: 'cloudflare:dns', title: 'DNS Records', url: 'https://dash.cloudflare.com/?to=/:account/:zone/dns/records', tags: ['dns', 'records', 'cname', 'a record', 'domains'] },
      { id: 'cloudflare:r2', title: 'R2 Object Storage', url: 'https://dash.cloudflare.com/?to=/:account/r2/overview', tags: ['r2', 'buckets', 'storage', 's3'] },
      { id: 'cloudflare:tokens', title: 'API Tokens', url: 'https://dash.cloudflare.com/profile/api-tokens', tags: ['api', 'tokens', 'keys', 'profile'] },
      { id: 'cloudflare:domains', title: 'Domain Registration', url: 'https://dash.cloudflare.com/?to=/:account/domains', tags: ['domains', 'registrar', 'ssl'] },
    ],
  },
  {
    platform: 'Railway',
    hosts: ['railway.com', 'railway.app'],
    origin: 'https://railway.com',
    routes: [
      { id: 'railway:dashboard', title: 'Railway Dashboard', url: 'https://railway.com/dashboard', tags: ['dashboard', 'projects', 'services'] },
      { id: 'railway:new', title: 'New Project', url: 'https://railway.com/new', tags: ['new', 'create', 'project', 'deploy'] },
      { id: 'railway:project', title: 'Project Canvas & Services', url: 'https://railway.com/project/{{projectId}}', tags: ['project', 'services', 'variables', 'deployments', 'logs'] },
      { id: 'railway:tokens', title: 'Account API Tokens', url: 'https://railway.com/account/tokens', tags: ['tokens', 'api', 'cli', 'auth'] },
      { id: 'railway:billing', title: 'Usage & Billing', url: 'https://railway.com/account/billing', tags: ['billing', 'usage', 'invoices', 'plan'] },
    ],
  },
  {
    platform: 'Vercel',
    hosts: ['vercel.com'],
    origin: 'https://vercel.com',
    routes: [
      { id: 'vercel:dashboard', title: 'Vercel Dashboard', url: 'https://vercel.com/dashboard', tags: ['dashboard', 'projects', 'overview'] },
      { id: 'vercel:deployments', title: 'Project Deployments', url: 'https://vercel.com/{{team}}/{{project}}/deployments', tags: ['deployments', 'builds', 'logs', 'previews'] },
      { id: 'vercel:env', title: 'Environment Variables', url: 'https://vercel.com/{{team}}/{{project}}/settings/environment-variables', tags: ['env', 'environment', 'variables', 'secrets', 'settings'] },
      { id: 'vercel:domains', title: 'Domains', url: 'https://vercel.com/dashboard/domains', tags: ['domains', 'dns', 'ssl'] },
      { id: 'vercel:tokens', title: 'Account Tokens', url: 'https://vercel.com/account/tokens', tags: ['tokens', 'api', 'auth'] },
      { id: 'vercel:logs', title: 'Runtime Logs', url: 'https://vercel.com/{{team}}/{{project}}/logs', tags: ['logs', 'runtime', 'errors'] },
    ],
  },
  {
    platform: 'Linear',
    hosts: ['linear.app'],
    origin: 'https://linear.app',
    routes: [
      { id: 'linear:inbox', title: 'Linear Inbox', url: 'https://linear.app/inbox', tags: ['inbox', 'notifications', 'triage'] },
      { id: 'linear:my-issues', title: 'My Assigned Issues', url: 'https://linear.app/my-issues/assigned', tags: ['issues', 'tasks', 'assigned', 'tickets'] },
      { id: 'linear:api', title: 'API & Webhooks Settings', url: 'https://linear.app/settings/api', tags: ['api', 'keys', 'webhooks', 'settings'] },
      { id: 'linear:settings', title: 'Workspace Settings', url: 'https://linear.app/settings', tags: ['settings', 'workspace', 'teams'] },
    ],
  },
  {
    platform: 'AWS',
    hosts: ['console.aws.amazon.com', 'aws.amazon.com', 's3.console.aws.amazon.com'],
    origin: 'https://console.aws.amazon.com',
    routes: [
      { id: 'aws:console', title: 'AWS Console Home', url: 'https://console.aws.amazon.com/console/home', tags: ['console', 'home', 'dashboard'] },
      { id: 'aws:iam', title: 'IAM Users, Roles & Policies', url: 'https://console.aws.amazon.com/iam/home', tags: ['iam', 'users', 'roles', 'policies', 'access keys', 'security'] },
      { id: 'aws:s3', title: 'S3 Buckets', url: 'https://s3.console.aws.amazon.com/s3/buckets', tags: ['s3', 'buckets', 'storage', 'objects'] },
      { id: 'aws:lambda', title: 'AWS Lambda Functions', url: 'https://console.aws.amazon.com/lambda/home', tags: ['lambda', 'functions', 'serverless'] },
      { id: 'aws:cloudwatch', title: 'CloudWatch Log Groups', url: 'https://console.aws.amazon.com/cloudwatch/home#logsV2:log-groups', tags: ['cloudwatch', 'logs', 'metrics', 'alarms'] },
      { id: 'aws:route53', title: 'Route 53 DNS', url: 'https://console.aws.amazon.com/route53/v2/home', tags: ['route53', 'dns', 'domains', 'hosted zones'] },
      { id: 'aws:ec2', title: 'EC2 Instances', url: 'https://console.aws.amazon.com/ec2/home', tags: ['ec2', 'instances', 'servers', 'vms'] },
    ],
  },
  {
    platform: 'App Store Connect',
    hosts: ['appstoreconnect.apple.com'],
    origin: 'https://appstoreconnect.apple.com',
    routes: [
      { id: 'asc:apps', title: 'Apps', url: 'https://appstoreconnect.apple.com/apps', tags: ['apps', 'ios', 'releases', 'review', 'app store'] },
      { id: 'asc:testflight', title: 'TestFlight Builds', url: 'https://appstoreconnect.apple.com/apps/{{appId}}/testflight/ios', tags: ['testflight', 'builds', 'beta', 'testers', 'ios'] },
      { id: 'asc:users', title: 'Users & Access', url: 'https://appstoreconnect.apple.com/access/users', tags: ['users', 'access', 'team', 'roles'] },
      { id: 'asc:api-keys', title: 'App Store Connect API Keys', url: 'https://appstoreconnect.apple.com/access/integrations/api', tags: ['api', 'keys', 'integrations', 'p8'] },
      { id: 'asc:agreements', title: 'Business & Agreements', url: 'https://appstoreconnect.apple.com/agreements', tags: ['agreements', 'tax', 'banking', 'business'] },
      { id: 'asc:analytics', title: 'App Analytics', url: 'https://appstoreconnect.apple.com/analytics', tags: ['analytics', 'downloads', 'metrics'] },
    ],
  },
]);

/**
 * Finds curated developer dashboard deep-link routes matching an origin, URL,
 * platform name, or natural-language intent query.
 */
export const findMatchingRoutes = (originOrQuery = '', { limit = 8 } = {}) => {
  const raw = String(originOrQuery ?? '').trim();
  const maxResults = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)));
  if (!raw) {
    return CURATED_ROUTE_MAPS.map((group) => ({
      platform: group.platform,
      origin: group.origin,
      id: group.routes[0].id,
      title: group.routes[0].title,
      url: group.routes[0].url,
      tags: group.routes[0].tags,
      routeCount: group.routes.length,
    })).slice(0, maxResults);
  }

  const lower = raw.toLowerCase();
  let queryHost = '';
  try {
    if (/^https?:\/\//i.test(raw) || /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(raw)) {
      queryHost = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).host.toLowerCase();
    }
  } catch {}

  const tokens = lower
    .replace(/^https?:\/\//, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !['https', 'http', 'www', 'com', 'app', 'the', 'and', 'for', 'open', 'goto'].includes(t));

  const scored = [];
  for (const group of CURATED_ROUTE_MAPS) {
    const platformLower = group.platform.toLowerCase();
    const hostExact =
      Boolean(queryHost) &&
      group.hosts.some((h) => queryHost === h || queryHost.endsWith(`.${h}`) || h.endsWith(`.${queryHost}`));
    const platformMatch =
      hostExact ||
      lower.includes(platformLower) ||
      group.hosts.some((h) => lower.includes(h)) ||
      (platformLower === 'app store connect' && (lower.includes('appstoreconnect') || lower.includes('testflight'))) ||
      (platformLower === 'aws' && /\baws\b|amazon web services/.test(lower));

    for (const route of group.routes) {
      let score = 0;
      if (hostExact) score += 60;
      else if (platformMatch) score += 40;

      const titleLower = route.title.toLowerCase();
      const urlLower = route.url.toLowerCase();
      const tagText = route.tags.join(' ').toLowerCase();

      for (const token of tokens) {
        if (route.tags.some((tag) => tag === token || tag.includes(token))) score += 28;
        else if (titleLower.includes(token)) score += 22;
        else if (urlLower.includes(token)) score += 14;
        else if (platformLower.includes(token)) score += 10;
        else if (tagText.includes(token)) score += 10;
      }

      if (score >= 25) {
        scored.push({
          score,
          platform: group.platform,
          origin: group.origin,
          id: route.id,
          title: route.title,
          url: route.url,
          tags: route.tags,
        });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, maxResults).map(({ score: _score, ...rest }) => rest);
};

// ---- 0-LLM Deterministic Replay + Surgical Auto-Healing ---------------------

const USER_CONTROL_OR_ACCESS_ERROR_RE =
  /controlling this tab|take over|revoked|let agent use|read only mode|read-only|not available in read only|disabled in read only/i;

const isHardAccessError = (message) => USER_CONTROL_OR_ACCESS_ERROR_RE.test(String(message || ''));

/**
 * Deterministically replays a saved playbook with 0 LLM calls.
 * If a step breaks and `healStep` is provided, surgically heals JUST that step,
 * completes the remaining steps, and auto-patches + persists the updated playbook.
 */
export const replayPlaybook = async ({
  playbook,
  params = {},
  extract = null,
  tab = null,
  runStep,
  evaluateGuard = defaultEvaluateGuards,
  evaluateExpect = defaultEvaluateExpect,
  inspectState = null,
  healStep = null,
  readOnly = false,
  signal = undefined,
  persistPlaybook = null,
  persist = true,
  pollIntervalMs = 100,
} = {}) => {
  if (!playbook || typeof playbook !== 'object' || !Array.isArray(playbook.steps)) {
    return { ok: false, status: 'invalid', reason: 'Invalid playbook object or missing steps.' };
  }
  if (typeof runStep !== 'function') {
    throw new Error('replayPlaybook requires a `runStep` handler.');
  }

  let resolvedSteps;
  try {
    resolvedSteps = substitutePlaybookParams(playbook.steps, params);
  } catch (error) {
    return {
      ok: false,
      status: 'validation_error',
      reason: error?.message ?? String(error),
      llmCalls: 0,
      stepsRun: 0,
      healedSteps: [],
    };
  }

  // Apply optional replay-time extraction overrides (query / max_chars / max_lines) to the final snapshot step.
  if (extract && typeof extract === 'object' && resolvedSteps.length > 0) {
    const lastIdx = resolvedSteps.length - 1;
    const lastStep = resolvedSteps[lastIdx];
    const lastAction = String(lastStep?.action || lastStep?.tool || '').trim().toLowerCase().replace(/^browser_/, '');
    if (lastAction === 'snapshot') {
      const patched = { ...lastStep };
      if (typeof extract.query === 'string' && extract.query.trim()) patched.query = extract.query.trim();
      if (Number.isFinite(Number(extract.max_chars)) && Number(extract.max_chars) >= 400) {
        patched.max_chars = Math.round(Number(extract.max_chars));
      }
      if (Number.isFinite(Number(extract.max_lines)) && Number(extract.max_lines) >= 1) {
        patched.max_lines = Math.round(Number(extract.max_lines));
      }
      resolvedSteps = [...resolvedSteps.slice(0, lastIdx), patched];
    }
  }

  let activeTab = typeof tab === 'string' && tab.trim() ? tab.trim() : null;
  const stepResults = [];
  const healedSteps = [];
  let stepsRun = 0;
  let skippedCount = 0;
  let llmCalls = 0;
  let lastOutput = '';

  const executeSingleStep = async (rawStep, stepIndex, isLast) => {
    const normalized = normalizeSpeculativeStep(rawStep, stepIndex);
    const { actionName, stepArgs: rawArgs, guards, expect, optional } = normalized;
    const stepArgs = { ...rawArgs };
    const effectiveTab =
      actionName !== 'open' && typeof stepArgs.tab === 'string' && stepArgs.tab.trim()
        ? stepArgs.tab.trim()
        : activeTab;

    if (hasGuards(guards)) {
      const guardRes = await evaluateGuard(guards, inspectState, { tabId: effectiveTab, signal });
      if (!guardRes?.shouldRun) {
        return { outcome: 'skipped', actionName, reason: guardRes?.reason || 'guard false' };
      }
    }

    if (readOnly && !isSpeculativeStepReadOnly(actionName, stepArgs)) {
      return {
        outcome: 'blocked',
        actionName,
        reason: `browser_${actionName} is not allowed in read-only mode.`,
      };
    }

    if (actionName === 'sleep') {
      const ms = Math.max(0, Math.min(10_000, Math.round(Number(stepArgs.ms ?? 250) || 0)));
      await sleepWithSignal(ms, signal);
      return { outcome: 'ok', actionName, text: `waited ${ms}ms` };
    }

    const effectiveAction = !activeTab && actionName === 'navigate' && stepArgs.url ? 'open' : actionName;
    const toolName = `browser_${effectiveAction}`;
    if (readOnly && effectiveAction === 'api') {
      stepArgs.read_only = true;
    }
    if (effectiveAction !== 'open' && !stepArgs.tab && activeTab) {
      stepArgs.tab = activeTab;
    }
    if (!isLast && stepArgs.snapshot === undefined && effectiveAction !== 'snapshot') {
      stepArgs.snapshot = false;
    }

    let res;
    try {
      res = await runStep(toolName, stepArgs, { stepIndex, actionName: effectiveAction, activeTab, readOnly, signal });
    } catch (error) {
      res = { ok: false, text: error?.message ?? String(error) };
    }

    if (res?.ok === false) {
      const reason = res.text ?? 'Unknown step failure';
      if (optional && !isHardAccessError(reason)) {
        return { outcome: 'skipped', actionName: effectiveAction, optional: true, reason };
      }
      return { outcome: isHardAccessError(reason) ? 'blocked' : 'failed', actionName: effectiveAction, reason };
    }

    if (effectiveAction === 'open' && res?.tabId) {
      activeTab = res.tabId;
    } else if (typeof stepArgs.tab === 'string' && stepArgs.tab.trim()) {
      activeTab = stepArgs.tab.trim();
    }

    if (hasExpect(expect)) {
      const expectRes = await evaluateExpect(expect, inspectState, {
        tabId: activeTab,
        signal,
        pollIntervalMs,
      });
      if (!expectRes?.ok) {
        if (optional) {
          return {
            outcome: 'skipped',
            actionName,
            optional: true,
            reason: `expect mismatch: ${expectRes?.reason || 'failed'}`,
          };
        }
        return {
          outcome: 'failed',
          actionName,
          reason: `expect failed: ${expectRes?.reason || 'assertion mismatch'}`,
          expectMismatch: expectRes,
        };
      }
    }

    return { outcome: 'ok', actionName, text: res?.text ?? 'ok', data: res?.data };
  };

  for (let i = 0; i < resolvedSteps.length; i += 1) {
    if (signal?.aborted) {
      return {
        ok: false,
        status: 'cancelled',
        reason: 'Playbook replay cancelled.',
        stepsRun,
        skippedCount,
        llmCalls,
        healedSteps,
        stepResults,
        activeTab,
      };
    }

    const isLast = i === resolvedSteps.length - 1;
    const outcome = await executeSingleStep(resolvedSteps[i], i, isLast);

    if (outcome.outcome === 'skipped') {
      skippedCount += 1;
      stepResults.push({ index: i, action: outcome.actionName, status: 'skipped', reason: outcome.reason });
      continue;
    }

    if (outcome.outcome === 'ok') {
      stepsRun += 1;
      lastOutput = outcome.text || lastOutput;
      stepResults.push({ index: i, action: outcome.actionName, status: 'ok', text: outcome.text });
      continue;
    }

    if (outcome.outcome === 'blocked') {
      return {
        ok: false,
        status: 'blocked',
        reason: outcome.reason,
        failedStepIndex: i,
        stepsRun,
        skippedCount,
        llmCalls,
        healedSteps,
        stepResults,
        activeTab,
      };
    }

    // Step failed: try surgical single-step auto-healing if healStep is provided
    if (typeof healStep === 'function' && !readOnly) {
      let currentSnapshot = null;
      if (typeof inspectState === 'function') {
        try {
          currentSnapshot = await inspectState({
            tabId: activeTab,
            needText: true,
            needPresence: true,
            signal,
          });
        } catch {}
      }
      llmCalls += 1;
      let healResult = null;
      try {
        healResult = await healStep({
          playbook,
          stepIndex: i,
          failedStep: resolvedSteps[i],
          originalTemplateStep: playbook.steps[i],
          error: outcome.reason,
          currentSnapshot,
          tab: activeTab,
          signal,
        });
      } catch (healErr) {
        return {
          ok: false,
          status: 'heal_failed',
          reason: `Step ${i + 1} failed (${outcome.reason}) and healing threw: ${healErr?.message ?? healErr}`,
          failedStepIndex: i,
          stepsRun,
          skippedCount,
          llmCalls,
          healedSteps,
          stepResults,
          activeTab,
        };
      }

      const rawReplacements = Array.isArray(healResult?.replacementSteps)
        ? healResult.replacementSteps
        : Array.isArray(healResult?.steps)
          ? healResult.steps
          : healResult?.step
            ? [healResult.step]
            : [];

      if (rawReplacements.length === 0) {
        return {
          ok: false,
          status: 'failed',
          reason: `Step ${i + 1} (${outcome.actionName}) failed: ${outcome.reason}${healResult?.reason ? ` (unhealable: ${healResult.reason})` : ''}`,
          failedStepIndex: i,
          stepsRun,
          skippedCount,
          llmCalls,
          healedSteps,
          stepResults,
          activeTab,
        };
      }

      // Sanitize replacement steps (strict secret check & durable semantic targets)
      const sanitizedReplacements = [];
      for (const candidate of rawReplacements) {
        const sanitized = sanitizeStepForPlaybook(candidate);
        if (!sanitized.ok) {
          return {
            ok: false,
            status: 'heal_rejected',
            reason: `Healed step rejected (${sanitized.reason}): ${sanitized.detail || ''}`.trim(),
            failedStepIndex: i,
            stepsRun,
            skippedCount,
            llmCalls,
            healedSteps,
            stepResults,
            activeTab,
          };
        }
        sanitizedReplacements.push(sanitized.step);
      }

      // Substitute params and execute the replacement step(s)
      let substitutedReplacements;
      try {
        substitutedReplacements = substitutePlaybookParams(sanitizedReplacements, params);
      } catch (paramErr) {
        return {
          ok: false,
          status: 'heal_failed',
          reason: paramErr?.message ?? String(paramErr),
          failedStepIndex: i,
          stepsRun,
          skippedCount,
          llmCalls,
          healedSteps,
          stepResults,
          activeTab,
        };
      }

      let healSucceeded = true;
      let healFailureReason = '';
      for (let j = 0; j < substitutedReplacements.length; j += 1) {
        const subOutcome = await executeSingleStep(
          substitutedReplacements[j],
          i,
          isLast && j === substitutedReplacements.length - 1
        );
        if (subOutcome.outcome === 'ok') {
          stepsRun += 1;
          lastOutput = subOutcome.text || lastOutput;
        } else if (subOutcome.outcome === 'skipped') {
          skippedCount += 1;
        } else {
          healSucceeded = false;
          healFailureReason = subOutcome.reason;
          break;
        }
      }

      if (!healSucceeded) {
        return {
          ok: false,
          status: 'heal_failed',
          reason: `Step ${i + 1} failed (${outcome.reason}) and healed replacement failed: ${healFailureReason}`,
          failedStepIndex: i,
          stepsRun,
          skippedCount,
          llmCalls,
          healedSteps,
          stepResults,
          activeTab,
        };
      }

      healedSteps.push({
        stepIndex: i,
        oldStep: playbook.steps[i],
        newSteps: sanitizedReplacements,
      });
      stepResults.push({
        index: i,
        action: outcome.actionName,
        status: 'healed',
        healedTo: sanitizedReplacements,
        text: lastOutput,
      });
      continue;
    }

    // No healer -> fail immediately
    return {
      ok: false,
      status: 'failed',
      reason: `Step ${i + 1} (${outcome.actionName}) failed: ${outcome.reason}`,
      failedStepIndex: i,
      stepsRun,
      skippedCount,
      llmCalls,
      healedSteps,
      stepResults,
      activeTab,
    };
  }

  // Completed! Patch healed steps back into the playbook template & persist.
  const now = new Date().toISOString();
  const patchedSteps = [...playbook.steps];
  if (healedSteps.length > 0) {
    for (const heal of [...healedSteps].sort((a, b) => b.stepIndex - a.stepIndex)) {
      patchedSteps.splice(heal.stepIndex, 1, ...heal.newSteps);
    }
  }

  const updatedPlaybook = {
    ...playbook,
    steps: patchedSteps,
    params: [...new Set([...(playbook.params || []), ...extractPlaybookParams(patchedSteps)])],
    runCount: (playbook.runCount ?? 0) + 1,
    healCount: (playbook.healCount ?? 0) + healedSteps.length,
    lastRunAt: now,
    lastStatus: healedSteps.length > 0 ? 'healed' : 'ok',
    updatedAt: healedSteps.length > 0 ? now : (playbook.updatedAt || now),
  };

  let persisted = false;
  if (persist) {
    if (typeof persistPlaybook === 'function') {
      await persistPlaybook(updatedPlaybook);
      persisted = true;
    } else if (updatedPlaybook.id) {
      await savePlaybook(updatedPlaybook);
      persisted = true;
    }
  }

  return {
    ok: true,
    status: healedSteps.length > 0 ? 'healed' : 'ok',
    playbook: updatedPlaybook,
    persisted,
    stepsRun,
    skippedCount,
    llmCalls,
    healedSteps,
    stepResults,
    activeTab,
    lastOutput,
  };
};
