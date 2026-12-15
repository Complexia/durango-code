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
import {
  DESKTOP_SPECULATIVE_MAX_ACTIONS,
  normalizeDesktopStep,
  runDesktopBatch,
} from './speculative.js';

export const DESKTOP_PLAYBOOK_STORE_VERSION = 1;

const PARAM_TOKEN_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\}\}/g;
const PURE_TEMPLATE_RE = /^\{\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}\}$/;
const EPHEMERAL_REF_RE = /^e\d+$/i;

const SENSITIVE_KEY_TOKENS = new Set([
  'password',
  'passwd',
  'passcode',
  'pwd',
  'secret',
  'token',
  'bearer',
  'cookie',
  'otp',
  'mfa',
  '2fa',
  'pin',
  'cvv',
  'cvc',
  'apikey',
  'accesskey',
  'privatekey',
  'sessionid',
  'auth',
  'authorization',
]);

const SENSITIVE_KEY_COMPOUNDS = new Set([
  'api_key',
  'access_key',
  'private_key',
  'session_id',
  'auth_token',
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
]);

const isSensitiveObjectKey = (key) => {
  const tokens = String(key ?? '')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  for (const tok of tokens) {
    if (SENSITIVE_KEY_TOKENS.has(tok)) return true;
  }
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (SENSITIVE_KEY_COMPOUNDS.has(`${tokens[i]}_${tokens[i + 1]}`)) return true;
  }
  return false;
};

const FOCUS_PRESERVING_ACTIONS = new Set(['sleep', 'wait_for', 'snapshot', '']);
const FOCUS_PRESERVING_KEYS = new Set([
  'backspace',
  'delete',
  'forwarddelete',
  'del',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
]);

const getStepPressSpec = (step) => {
  if (!step || typeof step !== 'object') return { key: '', modifiers: new Set() };
  const container = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args : step;
  const rawKey = String(
    container.key ?? container.keys ?? container.chord ?? step.key ?? step.keys ?? step.chord ?? ''
  ).trim();
  const rawMods = Array.isArray(container.modifiers)
    ? container.modifiers
    : Array.isArray(step.modifiers)
      ? step.modifiers
      : [];
  const parts = rawKey
    ? rawKey
        .split('+')
        .map((p) => p.trim().toLowerCase())
        .filter(Boolean)
    : [];
  const key = parts.length > 0 ? parts[parts.length - 1] : '';
  const modifiers = new Set([
    ...parts.slice(0, -1),
    ...rawMods.map((m) => String(m ?? '').trim().toLowerCase()).filter(Boolean),
  ]);
  return { key, modifiers };
};

const hasPrimaryShortcutModifier = (modifiers) =>
  modifiers.has('cmd') ||
  modifiers.has('command') ||
  modifiers.has('meta') ||
  modifiers.has('super') ||
  modifiers.has('cmdorctrl') ||
  modifiers.has('commandorcontrol') ||
  modifiers.has('ctrl') ||
  modifiers.has('control');

const isFocusPreservingPress = (step) => {
  const { key, modifiers } = getStepPressSpec(step);
  if (!key) return false;
  if (FOCUS_PRESERVING_KEYS.has(key)) return true;
  if (key === 'a' && hasPrimaryShortcutModifier(modifiers)) return true;
  return false;
};

const isPastePress = (step) => {
  const { key, modifiers } = getStepPressSpec(step);
  return key === 'v' && hasPrimaryShortcutModifier(modifiers);
};

const DESKTOP_SENSITIVE_TARGET_RE =
  /\b(?:password|passwd|passcode|secret|token|api[\s_-]?key|access[\s_-]?key|private[\s_-]?key|bearer|auth[\s_-]?token|cookie|one[- ]time|otp|2fa|mfa|verification code|security code|cvv|cvc|credit card|pin)\b/i;

const TYPED_PAYLOAD_KEYS = new Set(['text', 'value', 'prompt_text', 'expression', 'content']);

const isPureTemplateString = (val) => typeof val === 'string' && PURE_TEMPLATE_RE.test(val.trim());

const isNonEmptyLiteralPayload = (val) => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return Boolean(trimmed) && !PURE_TEMPLATE_RE.test(trimmed);
  }
  if (typeof val === 'number' && Number.isFinite(val)) return true;
  return false;
};

const isPasswordRoleObject = (obj) => {
  if (!obj || typeof obj !== 'object') return false;
  const role = typeof obj.role === 'string' ? obj.role.trim().toLowerCase() : '';
  const rawRole = typeof obj.rawRole === 'string' ? obj.rawRole.trim() : '';
  const subrole = typeof obj.subrole === 'string' ? obj.subrole.trim() : '';
  return (
    role === 'password-field' ||
    role === 'axsecuretextfield' ||
    role === 'securetextfield' ||
    rawRole === 'AXSecureTextField' ||
    subrole === 'AXSecureTextField' ||
    obj.isPassword === true
  );
};

const getObjectTargetDescriptor = (obj) => {
  if (!obj || typeof obj !== 'object') return '';
  return [
    typeof obj.title === 'string' ? obj.title : '',
    typeof obj.query === 'string' ? obj.query : '',
    typeof obj.name === 'string' ? obj.name : '',
    typeof obj.label === 'string' ? obj.label : '',
    typeof obj.description === 'string' ? obj.description : '',
  ]
    .filter(Boolean)
    .join(' ');
};

const isSensitiveTargetObject = (obj) => {
  if (!obj || typeof obj !== 'object') return false;
  if (isPasswordRoleObject(obj)) return true;
  const descriptor = getObjectTargetDescriptor(obj);
  if (descriptor && DESKTOP_SENSITIVE_TARGET_RE.test(descriptor)) return true;
  if (obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)) {
    if (isPasswordRoleObject(obj.args)) return true;
    const argsDesc = getObjectTargetDescriptor(obj.args);
    if (argsDesc && DESKTOP_SENSITIVE_TARGET_RE.test(argsDesc)) return true;
  }
  return false;
};

const getStepActionName = (step) =>
  String(step?.action ?? step?.tool ?? '')
    .trim()
    .toLowerCase()
    .replace(/^computer_/, '');

const getStepTypedPayload = (step) => {
  if (!step || typeof step !== 'object') return undefined;
  const container = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args : step;
  if (container.text !== undefined) return container.text;
  if (container.value !== undefined) return container.value;
  if (container.content !== undefined) return container.content;
  if (step.text !== undefined) return step.text;
  if (step.value !== undefined) return step.value;
  if (step.content !== undefined) return step.content;
  return undefined;
};

const stepHasExplicitTarget = (step) => {
  if (!step || typeof step !== 'object') return false;
  const container = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args : step;
  return Boolean(
    container.ref ||
      container.query ||
      container.name ||
      container.title ||
      container.role ||
      container.rawRole ||
      step.ref ||
      step.query ||
      step.name ||
      step.title ||
      step.role ||
      step.rawRole
  );
};

const walkDesktopSecretCheck = (
  value,
  { sensitiveParent = false, sensitiveKeyParent = '', _depth = 0 } = {}
) => {
  if (value === null || value === undefined || _depth > 12) return { secret: false };

  if (typeof value === 'string' || typeof value === 'number') {
    if (sensitiveKeyParent && isNonEmptyLiteralPayload(value)) {
      return { secret: true, reason: `sensitive_key:${sensitiveKeyParent}` };
    }
    return { secret: false };
  }

  if (Array.isArray(value)) {
    let prevClickedSensitive = false;
    let lastClipboardLiteral = false;
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const itemCheck = walkDesktopSecretCheck(item, {
        sensitiveParent: false,
        sensitiveKeyParent,
        _depth: _depth + 1,
      });
      if (itemCheck.secret) return itemCheck;

      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const act = getStepActionName(item);
        if (act === 'click' || act === 'double_click') {
          prevClickedSensitive = isSensitiveTargetObject(item);
        } else if (act === 'type') {
          const payload = getStepTypedPayload(item);
          if (
            prevClickedSensitive &&
            (!stepHasExplicitTarget(item) || isSensitiveTargetObject(item)) &&
            isNonEmptyLiteralPayload(payload)
          ) {
            return { secret: true, reason: 'two_step_sensitive_type' };
          }
          prevClickedSensitive = isSensitiveTargetObject(item);
        } else if (act === 'clipboard_set') {
          const payload = getStepTypedPayload(item);
          const isLiteral = isNonEmptyLiteralPayload(payload);
          if (prevClickedSensitive && isLiteral) {
            return { secret: true, reason: 'two_step_sensitive_clipboard' };
          }
          lastClipboardLiteral = isLiteral;
          // clipboard_set does not change keyboard focus; keep prevClickedSensitive as-is
        } else if (act === 'press') {
          if (prevClickedSensitive && lastClipboardLiteral && isPastePress(item)) {
            return { secret: true, reason: 'two_step_sensitive_paste' };
          }
          if (!isFocusPreservingPress(item)) {
            prevClickedSensitive = false;
          }
        } else if (!FOCUS_PRESERVING_ACTIONS.has(act)) {
          prevClickedSensitive = false;
        }
      }
    }
    return { secret: false };
  }

  if (typeof value === 'object') {
    const localPasswordRole = isPasswordRoleObject(value);
    const localDescriptor = getObjectTargetDescriptor(value);
    const localSensitiveTarget =
      sensitiveParent || localPasswordRole || Boolean(localDescriptor && DESKTOP_SENSITIVE_TARGET_RE.test(localDescriptor));

    for (const [k, v] of Object.entries(value)) {
      if (TYPED_PAYLOAD_KEYS.has(k) && localSensitiveTarget && isNonEmptyLiteralPayload(v)) {
        return {
          secret: true,
          reason: localPasswordRole ? 'password_field_value' : 'sensitive_field_value',
        };
      }

      if (isSensitiveObjectKey(k) && !isPureTemplateString(v)) {
        if (isNonEmptyLiteralPayload(v)) {
          return { secret: true, reason: `sensitive_key:${k}` };
        }
        if (v && typeof v === 'object') {
          const nested = walkDesktopSecretCheck(v, {
            sensitiveParent: true,
            sensitiveKeyParent: k,
            _depth: _depth + 1,
          });
          if (nested.secret) return nested;
          continue;
        }
      }

      if (v && typeof v === 'object') {
        const propagateTarget = k === 'args' || k === 'input';
        const nested = walkDesktopSecretCheck(v, {
          sensitiveParent: propagateTarget ? localSensitiveTarget : false,
          sensitiveKeyParent,
          _depth: _depth + 1,
        });
        if (nested.secret) return nested;
      }
    }
  }

  return { secret: false };
};

/**
 * Extended desktop secret detector wrapping `detectSecretMaterial`.
 * Also catches password-field / AXSecureTextField roles, title/query/name
 * sensitive targets, camelCase sensitive object keys (excluding pure `{{param}}`
 * templates), and two-step click-sensitive-target → type-literal sequences.
 */
export const detectDesktopSecretMaterial = (value, opts = {}) => {
  const base = detectSecretMaterial(value, opts);
  if (base.secret) return base;
  return walkDesktopSecretCheck(value);
};

const ACTIONS_REQUIRING_DURABLE_TARGET = new Set([
  'click',
  'double_click',
  'right_click',
  'type',
  'select',
]);

const HARD_ACCESS_ERROR_RE =
  /take over|takeover|paused by user|read-only|read only mode|not allowed in read-only|requires full access|desktop control is off|app is not allowed|allowed apps only|is not allowed|scope-violation|cancelled|aborted/i;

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
        name: 'System Settings',
        app_action: 'launch',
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
      Object.freeze({ action: 'app', name: 'Finder', app_action: 'launch' }),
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
      const replacement = params && Object.hasOwn(params, name) ? params[name] : undefined;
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

const stripEphemeralIds = (obj) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const copy = { ...obj };
  delete copy.windowId;
  delete copy.window_id;
  delete copy.pid;
  return copy;
};

const sanitizeDesktopStepForPlaybook = (rawStep, { refMetaMap = null, index = 0 } = {}) => {
  const secretCheck = detectDesktopSecretMaterial(rawStep);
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
  const cleanArgs = stripEphemeralIds(args);

  if (action === 'fill') {
    if (!Array.isArray(cleanArgs.fields) || cleanArgs.fields.length === 0) {
      return { ok: false, reason: 'invalid_step', detail: 'fill step has no fields' };
    }
    const cleanFields = [];
    for (const rawField of cleanArgs.fields) {
      const fieldSecret = detectDesktopSecretMaterial(rawField);
      if (fieldSecret.secret) {
        return { ok: false, reason: 'secret_tainted', detail: fieldSecret.reason };
      }
      const field = stripEphemeralIds(rawField);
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
      const hadEphemeralSubmitRef = EPHEMERAL_REF_RE.test(rawSubmitRef);
      const meta = lookupRefMeta(rawSubmitRef, refMetaMap);
      if (meta && !cleanArgs.submit_query) {
        const label = meta.label || meta.name || meta.titleText || '';
        if (label) cleanArgs.submit_query = String(label).trim();
      }
      if (hadEphemeralSubmitRef) {
        delete cleanArgs.submit_ref;
        if (!cleanArgs.submit_query) {
          return {
            ok: false,
            reason: 'ephemeral_ref_only',
            detail: `fill submit_ref "${rawSubmitRef}" had no durable semantic replacement`,
          };
        }
      }
    }
  } else if (action === 'drag') {
    const cleanDragSide = (prefix, nestedKey) => {
      const nested = cleanArgs[nestedKey];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const copy = stripEphemeralIds(nested);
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

  delete cleanArgs.action;
  const out = { ...cleanArgs, action };
  if (guards) {
    if (guards.if_present !== undefined) out.if_present = guards.if_present;
    if (guards.if_absent !== undefined) out.if_absent = guards.if_absent;
    if (guards.if_text !== undefined) out.if_text = guards.if_text;
    if (guards.if_not_text !== undefined) out.if_not_text = guards.if_not_text;
    if (guards.if_window !== undefined) {
      if (guards.if_window && typeof guards.if_window === 'object') {
        const cleanIfWindow = stripEphemeralIds(guards.if_window);
        if (Object.keys(cleanIfWindow).length > 0) {
          out.if_window = cleanIfWindow;
        }
      } else {
        out.if_window = guards.if_window;
      }
    }
  }
  if (optional) out.optional = true;
  if (expect) out.expect = expect;

  // Final recursive secret check on assembled step
  const finalSecret = detectDesktopSecretMaterial(out);
  if (finalSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: finalSecret.reason };
  }

  return { ok: true, step: out };
};

/**
 * Compiles a desktop execution trajectory into a durable, secret-free playbook.
 * Rejects any step containing secrets (`detectDesktopSecretMaterial`) or ephemeral `eN` refs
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
  const metaSecret = detectDesktopSecretMaterial({ name, goal, app, bundleId, params });
  if (metaSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: metaSecret.reason };
  }

  if (!Array.isArray(steps) || steps.length === 0) {
    return { ok: false, reason: 'no_steps', detail: 'Cannot compile a desktop playbook with zero steps.' };
  }

  const rawStepsSecret = detectDesktopSecretMaterial(steps);
  if (rawStepsSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: rawStepsSecret.reason };
  }

  const cleanSteps = [];
  for (let i = 0; i < steps.length; i += 1) {
    const check = sanitizeDesktopStepForPlaybook(steps[i], { refMetaMap, index: i });
    if (!check.ok) {
      return { ok: false, reason: check.reason, detail: check.detail, stepIndex: i };
    }
    cleanSteps.push(check.step);
  }

  const cleanStepsSecret = detectDesktopSecretMaterial(cleanSteps);
  if (cleanStepsSecret.secret) {
    return { ok: false, reason: 'secret_tainted', detail: cleanStepsSecret.reason };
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
  const key = path.resolve(targetPath);
  const prev = storeWriteLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  storeWriteLocks.set(
    key,
    next.catch(() => {})
  );
  return next;
};

const emptyStoreData = () => ({
  version: DESKTOP_PLAYBOOK_STORE_VERSION,
  playbooks: {},
});

const readStoreFile = async (targetPath) => {
  let raw;
  try {
    raw = await fs.readFile(targetPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStoreData();
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      await fs.rename(targetPath, `${targetPath}.corrupt-${Date.now()}`).catch(() => {});
      return emptyStoreData();
    }
    throw error;
  }
  if (parsed && typeof parsed === 'object' && parsed.playbooks && typeof parsed.playbooks === 'object') {
    return {
      version: DESKTOP_PLAYBOOK_STORE_VERSION,
      playbooks: { ...parsed.playbooks },
    };
  }
  await fs.rename(targetPath, `${targetPath}.corrupt-${Date.now()}`).catch(() => {});
  return emptyStoreData();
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
  if (wantApp && recBundle && (recBundle === wantApp || recBundle.includes(wantApp))) {
    return true;
  }
  if (wantBundle && recApp && recApp === wantBundle) {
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

  const get = async (idOrQuery, { app = '', bundleId = '', includeBuiltins = true, exactId = false } = {}) => {
    const needle = String(idOrQuery || '').trim();
    if (!needle) return null;

    const data = await readStoreFile(resolvePath());
    const persisted = Object.values(data.playbooks);
    const pool = includeBuiltins ? [...persisted, ...BUILTIN_DESKTOP_RECIPES] : persisted;

    // Search is useful for discovery. A run needs a unique, explicit ID
    // and an exact app or bundle match when the caller specifies one.
    if (exactId) {
      const matches = pool.filter((rec) => rec.id === needle);
      if (matches.length !== 1) return null;
      const [rec] = matches;
      if (app && (rec.app || rec.bundleId) &&
          ![rec.app, rec.bundleId].map(normalizeAppKey).includes(normalizeAppKey(app))) return null;
      if (bundleId && normalizeAppKey(rec.bundleId) !== normalizeAppKey(bundleId)) return null;
      return rec;
    }

    const lower = needle.toLowerCase();
    const slug = slugify(needle, '');
    const hasFilter = Boolean(app || bundleId);
    const matchesFilterForGet = (rec) => {
      if (!hasFilter) return true;
      if (!rec.app && !rec.bundleId) return true;
      return matchesAppFilter(rec, app, bundleId);
    };

    // 1. Exact ID / slug / name match (respecting explicit app/bundleId filter)
    const exact = pool.find(
      (rec) =>
        matchesFilterForGet(rec) &&
        (rec.id.toLowerCase() === lower || rec.slug === slug || rec.name.toLowerCase() === lower)
    );
    if (exact) return exact;

    // 2. Fuzzy match by query (+ optional app/bundleId, including bundleId-only records)
    let best = null;
    let bestScore = 0;
    for (const rec of pool) {
      if (!matchesFilterForGet(rec)) continue;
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
    if (!playbook || typeof playbook !== 'object' || !Array.isArray(playbook.steps) || playbook.steps.length === 0) {
      throw new Error('save requires a valid desktop playbook object with a non-empty `steps` array.');
    }
    // Strict never-persist-secrets invariant on direct saves too
    const secretCheck = detectDesktopSecretMaterial(playbook);
    if (secretCheck.secret) {
      throw new Error(`Refused to persist secret-tainted desktop playbook (${secretCheck.reason}).`);
    }

    const cleanSteps = [];
    for (let i = 0; i < playbook.steps.length; i += 1) {
      const check = sanitizeDesktopStepForPlaybook(playbook.steps[i], { index: i });
      if (!check.ok) {
        throw new Error(`Refused to persist desktop playbook (${check.reason}: ${check.detail || 'invalid step'}).`);
      }
      cleanSteps.push(check.step);
    }
    const cleanSecretCheck = detectDesktopSecretMaterial(cleanSteps);
    if (cleanSecretCheck.secret) {
      throw new Error(`Refused to persist secret-tainted desktop playbook (${cleanSecretCheck.reason}).`);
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
            ...extractDesktopPlaybookParams(cleanSteps),
          ]),
        ],
        steps: cleanSteps,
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
  if (
    batchRes.code === 'TAKEOVER_PAUSED' ||
    batchRes.code === 'ABORTED' ||
    batchRes.code === 'APP_SCOPE_DENIED' ||
    batchRes.code === 'POLICY_DENIED'
  ) {
    return true;
  }
  return HARD_ACCESS_ERROR_RE.test(String(batchRes.reason || ''));
};

const classifyReplayFailureStatus = (batchRes, signal, fallback = 'failed') => {
  if (batchRes?.code === 'TAKEOVER_PAUSED' || signal?.reason?.code === 'TAKEOVER_PAUSED') return 'blocked';
  if (batchRes?.cancelled || signal?.aborted) return 'cancelled';
  if (batchRes?.readOnlyBlocked) return 'read_only_blocked';
  if (isHardReplayBlock(batchRes)) return 'blocked';
  return fallback;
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
    maxActions: Math.max(DESKTOP_SPECULATIVE_MAX_ACTIONS, resolvedSteps.length),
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
      status: classifyReplayFailureStatus(firstPass, signal, 'failed'),
      ...(firstPass.code ? { code: firstPass.code } : {}),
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
      status: signal?.reason?.code === 'TAKEOVER_PAUSED'
        ? 'blocked'
        : signal?.aborted
          ? 'cancelled'
          : 'heal_failed',
      ...(signal?.reason?.code ? { code: signal.reason.code } : {}),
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

  let resolvedReplacements;
  try {
    resolvedReplacements = substituteDesktopParams(replacementSteps, params);
  } catch (error) {
    return {
      ok: false,
      status: 'heal_failed',
      failedIndex,
      reason: error?.message ?? String(error),
      completed: firstPass.completed,
      skipped: firstPass.skipped,
      healed: false,
      healedSteps: [{ stepIndex: failedIndex, replacementSteps }],
      results: firstPass.results,
      recoverySnapshot: firstPass.recoverySnapshot,
      text: firstPass.text,
      durationMs: Date.now() - startedAt,
    };
  }

  const remainingSteps = resolvedSteps.slice(failedIndex + 1);
  const resumeActions = [...resolvedReplacements, ...remainingSteps];

  const resumePass = await runDesktopBatch({
    actions: resumeActions,
    executeStep,
    getSnapshot,
    getWindows,
    readOnly,
    signal,
    maxActions: Math.max(DESKTOP_SPECULATIVE_MAX_ACTIONS, resumeActions.length),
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
      status: classifyReplayFailureStatus(resumePass, signal, 'heal_failed'),
      ...(resumePass.code ? { code: resumePass.code } : {}),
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
  if (!detectDesktopSecretMaterial(replacementSteps).secret) {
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
      const candidateSteps = [
        ...playbook.steps.slice(0, failedIndex),
        ...sanitizedReplacements,
        ...playbook.steps.slice(failedIndex + 1),
      ];
      if (!detectDesktopSecretMaterial(candidateSteps).secret) {
        updatedSteps = candidateSteps;
      }
    }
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
