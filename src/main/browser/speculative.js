// Speculative multi-step browser pipeline engine:
// - Pre-step conditional branch guards (if_text, if_not_text, if_url_includes, if_present)
// - Post-step inline expect assertions on text, URL, presence and control state
// - Optional soft-skip steps (optional: true)
// - Local execution at Shadow Engine speed, halting immediately on expect mismatch
//   with structured mismatch details + fresh compact recovery snapshot.
//
// Pure Node ESM with zero Electron dependency so unit tests run offline.
import { parseQueryClauses, matchesQueryClauses } from './snapshot.js';
import { matchesWithin, normalizeWithin } from './semantic-scope.js';

export const SPECULATIVE_MAX_ACTIONS = 25;
export const SPECULATIVE_MAX_SLEEP_MS = 10_000;
export const SPECULATIVE_MAX_EXPECT_TIMEOUT_MS = 10_000;
export const DEFAULT_EXPECT_TIMEOUT_MS = 500;
export const EXPECT_OUTLINE_MAX_CHARS = 12_000;
export const SPECULATIVE_MAX_IMAGES = 4;

export const SPECULATIVE_ALLOWED_ACTIONS = new Set([
  'open',
  'navigate',
  'snapshot',
  'click',
  'scroll',
  'hover',
  'drag',
  'upload',
  'fill',
  'type',
  'press',
  'select',
  'evaluate',
  'console',
  'network',
  'clipboard',
  'api',
  'wait_for',
  'dialog',
  'resize',
  'close',
]);

export const SPECULATIVE_SNAPSHOT_CAPABLE = new Set([
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_drag',
  'browser_fill',
  'browser_type',
  'browser_press',
  'browser_select',
  'browser_dialog',
]);

export const SPECULATIVE_STATE_CHANGING = new Set([
  'open',
  'navigate',
  'click',
  'drag',
  'fill',
  'type',
  'press',
  'select',
  'dialog',
  'upload',
  'api',
]);

export const SPECULATIVE_READ_ONLY_ACTIONS = new Set([
  'open',
  'navigate',
  'scroll',
  'status',
  'snapshot',
  'console',
  'network',
  'wait_for',
  'sleep',
]);

const ALWAYS_READ_ONLY_ACTIONS = new Set([
  'open',
  'navigate',
  'scroll',
  'status',
  'snapshot',
  'wait_for',
  'sleep',
]);

const READ_ONLY_API_METHODS = new Set(['GET', 'HEAD']);

/**
 * Authoritative read-only classifier for a speculative/playbook/Motor Cortex step.
 * - Allows `open`, `navigate`, `scroll`, `status`, `snapshot`, `wait_for`, `sleep`.
 * - Allows `console` and `network` ONLY when `clear !== true`.
 * - Allows `api` ONLY when `action === 'discover'` (or inferred discover with no url/tool_name)
 *   OR a non-`webmcp_call` request whose method is omitted / `GET` / `HEAD`.
 */
export const isSpeculativeStepReadOnly = (actionShort, stepArgs = {}) => {
  const action = String(actionShort || '')
    .trim()
    .toLowerCase()
    .replace(/^browser_/, '');
  if (!action) return false;
  if (ALWAYS_READ_ONLY_ACTIONS.has(action)) return true;

  const args = stepArgs && typeof stepArgs === 'object' ? stepArgs : {};
  if (action === 'console' || action === 'network') {
    return args.clear !== true;
  }
  if (action === 'api') {
    const rawApiAction = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
    if (rawApiAction === 'discover') return true;
    if (rawApiAction === 'webmcp_call') return false;
    const rawToolName =
      typeof args.tool_name === 'string'
        ? args.tool_name.trim()
        : typeof args.toolName === 'string'
          ? args.toolName.trim()
          : '';
    if (rawToolName) return false;
    const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
    if (!rawApiAction && !rawUrl) return true; // inferred 'discover'
    const method = args.method ? String(args.method).trim().toUpperCase() : 'GET';
    return READ_ONLY_API_METHODS.has(method);
  }
  return false;
};

const SPECULATIVE_CONTROL_KEYS = new Set([
  'if_text',
  'ifText',
  'if_not_text',
  'ifNotText',
  'if_url_includes',
  'ifUrlIncludes',
  'if_present',
  'ifPresent',
  'expect',
  'optional',
]);

const ROLE_COMPAT = {
  textbox: new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']),
  searchbox: new Set(['searchbox', 'textbox', 'combobox']),
  combobox: new Set(['combobox', 'listbox', 'button', 'textbox']),
  listbox: new Set(['listbox', 'combobox', 'menu']),
  button: new Set(['button', 'menuitem', 'tab', 'link']),
  link: new Set(['link', 'button']),
  checkbox: new Set(['checkbox', 'switch']),
  switch: new Set(['switch', 'checkbox']),
  radio: new Set(['radio']),
};

export const sleepWithSignal = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Batch cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Batch cancelled.'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

const applyAlias = (target, canonical, aliases, transform) => {
  if (target[canonical] !== undefined) return;
  for (const alias of aliases) {
    if (target[alias] !== undefined) {
      target[canonical] = transform ? transform(target[alias]) : target[alias];
      delete target[alias];
      return;
    }
  }
};

const normalizePresenceTarget = (raw) => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { query: trimmed } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.role === 'string' && raw.role.trim()) out.role = raw.role.trim().toLowerCase();
  if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.trim();
  if (typeof raw.query === 'string' && raw.query.trim()) out.query = raw.query.trim();
  if (typeof raw.ref === 'string' && raw.ref.trim()) out.ref = raw.ref.trim();
  if (!Object.keys(out).length) return null;
  if (raw.within !== undefined) out.within = normalizeWithin(raw.within);
  if (raw.nth !== undefined) {
    if (!Number.isInteger(raw.nth) || raw.nth < 0) throw new Error('Expected a non-negative target nth.');
    out.nth = raw.nth;
  }
  return out;
};

const STATE_CHECKS = ['enabled', 'checked', 'visible', 'value', 'count'];
const normalizeExpectSpec = (raw, actionTarget) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const spec = {};
  const text = raw.text;
  const textGone = raw.text_gone ?? raw.textGone;
  const urlIncludes = raw.url_includes ?? raw.urlIncludes ?? raw.url;
  const present = normalizePresenceTarget(raw.present);
  const absent = normalizePresenceTarget(raw.absent);
  const timeoutRaw = raw.timeout_ms ?? raw.timeoutMs ?? raw.timeout;

  if (typeof text === 'string' && text.trim()) spec.text = text.trim();
  if (typeof textGone === 'string' && textGone.trim()) spec.text_gone = textGone.trim();
  if (typeof urlIncludes === 'string' && urlIncludes.trim()) spec.url_includes = urlIncludes.trim();
  if (present) spec.present = present;
  if (absent) spec.absent = absent;
  for (const key of STATE_CHECKS) {
    if (raw[key] === undefined) continue;
    if (key === 'count') {
      if (!Number.isInteger(raw[key]) || raw[key] < 0) throw new Error('expect.count needs a non-negative integer.');
    } else {
      const type = key === 'value' ? 'string' : 'boolean';
      if (typeof raw[key] !== type) throw new Error(`expect.${key} needs a ${type}.`);
    }
    spec[key] = raw[key];
    spec.target ??= normalizePresenceTarget(raw.target ?? present ?? actionTarget);
    if (!spec.target) throw new Error(`expect.${key} requires a target. Set expect.target to a query or { role, name }.`);
  }
  if (timeoutRaw !== undefined && timeoutRaw !== null) {
    const n = Math.round(Number(timeoutRaw));
    if (Number.isFinite(n) && n >= 0) {
      spec.timeout_ms = Math.min(SPECULATIVE_MAX_EXPECT_TIMEOUT_MS, n);
    }
  }
  const hasAssertion = Boolean(spec.text || spec.text_gone || spec.url_includes || spec.present || spec.absent || spec.target);
  return hasAssertion ? spec : null;
};

const normalizeGuards = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const guards = {};
  const ifText = raw.if_text ?? raw.ifText;
  const ifNotText = raw.if_not_text ?? raw.ifNotText;
  const ifUrlIncludes = raw.if_url_includes ?? raw.ifUrlIncludes;
  const ifPresent = normalizePresenceTarget(raw.if_present ?? raw.ifPresent);
  if (typeof ifText === 'string' && ifText.trim()) guards.if_text = ifText.trim();
  if (typeof ifNotText === 'string' && ifNotText.trim()) guards.if_not_text = ifNotText.trim();
  if (typeof ifUrlIncludes === 'string' && ifUrlIncludes.trim()) guards.if_url_includes = ifUrlIncludes.trim();
  if (ifPresent) guards.if_present = ifPresent;
  return Object.keys(guards).length > 0 ? guards : null;
};

export const normalizeBatchStepArgs = (actionName, stepArgs) => {
  // Saved and model-generated steps cannot opt into screenshot inference.
  if (actionName === 'click') delete stepArgs.spatial_model;
  if (actionName === 'wait_for') {
    applyAlias(stepArgs, 'url_includes', ['url', 'urlIncludes']);
    applyAlias(stepArgs, 'text_gone', ['textGone']);
    applyAlias(stepArgs, 'timeout_ms', ['timeout', 'timeoutMs']);
  } else if (actionName === 'select') {
    applyAlias(stepArgs, 'values', ['value'], (v) => (Array.isArray(v) ? v : [String(v)]));
    if (typeof stepArgs.values === 'string') {
      stepArgs.values = [stepArgs.values];
    }
  } else if (actionName === 'sleep') {
    applyAlias(stepArgs, 'ms', ['duration', 'duration_ms', 'durationMs']);
  } else if (actionName === 'dialog') {
    applyAlias(stepArgs, 'prompt_text', ['promptText', 'text']);
  } else if (actionName === 'network') {
    applyAlias(stepArgs, 'url_includes', ['url', 'urlIncludes']);
    applyAlias(stepArgs, 'json_only', ['jsonOnly']);
    applyAlias(stepArgs, 'include_body', ['includeBody']);
    applyAlias(stepArgs, 'request_id', ['requestId']);
    applyAlias(stepArgs, 'failed_only', ['failedOnly']);
    applyAlias(stepArgs, 'all_pages', ['allPages']);
  } else if (actionName === 'open' || actionName === 'navigate' || actionName === 'snapshot') {
    applyAlias(stepArgs, 'interactive_only', ['interactiveOnly']);
    applyAlias(stepArgs, 'max_chars', ['maxChars']);
    if (actionName === 'snapshot') applyAlias(stepArgs, 'max_lines', ['maxLines']);
    if (actionName === 'open') {
      applyAlias(stepArgs, 'new_tab', ['newTab']);
      applyAlias(stepArgs, 'allow_images', ['allowImages']);
    }
    if (actionName === 'navigate') {
      applyAlias(stepArgs, 'wait_until', ['waitUntil']);
      applyAlias(stepArgs, 'timeout_ms', ['timeout', 'timeoutMs']);
      applyAlias(stepArgs, 'allow_images', ['allowImages']);
    }
  } else if (actionName === 'type') {
    if (stepArgs.text === undefined && typeof stepArgs.value === 'string') {
      stepArgs.text = stepArgs.value;
      delete stepArgs.value;
    }
  } else if (actionName === 'press') {
    if (stepArgs.key === undefined && typeof stepArgs.text === 'string') {
      stepArgs.key = stepArgs.text;
      delete stepArgs.text;
    }
  } else if (actionName === 'evaluate') {
    applyAlias(stepArgs, 'expression', ['code', 'script']);
    applyAlias(stepArgs, 'timeout_ms', ['timeout', 'timeoutMs']);
  } else if (actionName === 'scroll') {
    applyAlias(stepArgs, 'into_view', ['intoView']);
  } else if (actionName === 'fill') {
    applyAlias(stepArgs, 'submit_ref', ['submitRef']);
    applyAlias(stepArgs, 'submit_query', ['submitQuery']);
  } else if (actionName === 'drag') {
    applyAlias(stepArgs, 'from_ref', ['fromRef']);
    applyAlias(stepArgs, 'from_query', ['fromQuery']);
    applyAlias(stepArgs, 'from_role', ['fromRole']);
    applyAlias(stepArgs, 'from_name', ['fromName']);
    applyAlias(stepArgs, 'from_nth', ['fromNth']);
    applyAlias(stepArgs, 'from_within', ['fromWithin']);
    applyAlias(stepArgs, 'from_strict', ['fromStrict']);
    applyAlias(stepArgs, 'from_x', ['fromX']);
    applyAlias(stepArgs, 'from_y', ['fromY']);
    applyAlias(stepArgs, 'to_ref', ['toRef']);
    applyAlias(stepArgs, 'to_query', ['toQuery']);
    applyAlias(stepArgs, 'to_role', ['toRole']);
    applyAlias(stepArgs, 'to_name', ['toName']);
    applyAlias(stepArgs, 'to_nth', ['toNth']);
    applyAlias(stepArgs, 'to_within', ['toWithin']);
    applyAlias(stepArgs, 'to_strict', ['toStrict']);
    applyAlias(stepArgs, 'to_x', ['toX']);
    applyAlias(stepArgs, 'to_y', ['toY']);
  } else if (actionName === 'api') {
    applyAlias(stepArgs, 'url_includes', ['urlIncludes']);
    applyAlias(stepArgs, 'auto_csrf', ['autoCsrf']);
    applyAlias(stepArgs, 'dry_run', ['dryRun']);
    applyAlias(stepArgs, 'read_only', ['readOnly']);
    applyAlias(stepArgs, 'tool_name', ['toolName']);
    applyAlias(stepArgs, 'timeout_ms', ['timeout', 'timeoutMs']);
  }
  return stepArgs;
};

/**
 * Normalizes a raw batch/pipeline step into `{ actionName, stepArgs, guards, expect, optional }`.
 * Keeps `stepArgs` strictly clean of speculative control properties so downstream
 * tool schema validation never rejects them.
 */
export const normalizeSpeculativeStep = (rawStep, index = 0) => {
  if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
    throw new Error(`Batch step ${index + 1} must be an object with an \`action\`.`);
  }
  const actionKey =
    rawStep.action !== undefined
      ? 'action'
      : rawStep.tool !== undefined
        ? 'tool'
        : 'name';
  const rawAction = rawStep[actionKey];
  if (typeof rawAction !== 'string' || !rawAction.trim()) {
    throw new Error(`Batch step ${index + 1} needs a string \`action\`.`);
  }
  const actionName = rawAction.trim().toLowerCase().replace(/^browser_/, '');
  if (actionName === 'batch' || actionName === 'repl' || actionName === 'run' || actionName === 'playbook') {
    throw new Error(`Batch step ${index + 1} cannot nest \`${rawAction}\` inside browser_batch.`);
  }
  if (actionName !== 'sleep' && !SPECULATIVE_ALLOWED_ACTIONS.has(actionName)) {
    throw new Error(`Batch step ${index + 1} has unknown action "${rawAction}".`);
  }

  const nested =
    rawStep.args && typeof rawStep.args === 'object' && !Array.isArray(rawStep.args)
      ? rawStep.args
      : rawStep.input && typeof rawStep.input === 'object' && !Array.isArray(rawStep.input)
        ? rawStep.input
        : {};

  const mergedControl = { ...nested, ...rawStep };
  const guards = normalizeGuards(mergedControl);
  const optional = mergedControl.optional === true;

  const stepArgs = {};
  for (const [key, value] of Object.entries(nested)) {
    if (SPECULATIVE_CONTROL_KEYS.has(key)) continue;
    stepArgs[key] = value;
  }
  for (const [key, value] of Object.entries(rawStep)) {
    if (key === actionKey || key === 'args' || key === 'input' || SPECULATIVE_CONTROL_KEYS.has(key)) continue;
    stepArgs[key] = value;
  }
  normalizeBatchStepArgs(actionName, stepArgs);
  const expect = normalizeExpectSpec(mergedControl.expect, stepArgs);
  return { actionName, stepArgs, guards, expect, optional };
};

export const hasGuards = (guards) => Boolean(guards && Object.keys(guards).length > 0);
export const hasExpect = (expectSpec) => Boolean(expectSpec && Object.keys(expectSpec).length > 0);

/**
 * Case-insensitive substring match with `|` OR clauses.
 * Example: `"Accept all|Allow cookies"` matches if either substring appears.
 */
export const matchesTextPattern = (haystack, pattern) => {
  if (typeof pattern !== 'string' || !pattern.trim()) return true;
  const lower = String(haystack ?? '').toLowerCase();
  const clauses = pattern
    .split('|')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  if (clauses.length === 0) return true;
  return clauses.some((clause) => lower.includes(clause));
};

const matchesUrlPattern = (url, pattern) => {
  if (typeof pattern !== 'string' || !pattern.trim()) return true;
  const lowerUrl = String(url ?? '').toLowerCase();
  const clauses = pattern
    .split('|')
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  if (clauses.length === 0) return true;
  return clauses.some((clause) => lowerUrl.includes(clause));
};

/**
 * Parses compact accessibility outline lines (e.g. `- button "Save" [ref=e4]`)
 * into structured ref candidates as a fallback when `tab.refs.meta` is unavailable.
 */
export const parseOutlineRefs = (outlineText) => {
  const out = [];
  if (typeof outlineText !== 'string' || !outlineText) return out;
  const lines = outlineText.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('- ')) continue;
    const body = trimmed.slice(2);
    const refMatch = /\[ref=(e\d+)\]/i.exec(body);
    const roleMatch = /^([a-zA-Z0-9_-]+)/.exec(body);
    if (!roleMatch) continue;
    const role = roleMatch[1].toLowerCase();
    const rest = body.slice(roleMatch[0].length);
    const quotedMatch = /^\s+"((?:[^"\\]|\\.)*)"/.exec(rest);
    let name = '';
    if (quotedMatch) {
      try {
        name = JSON.parse(`"${quotedMatch[1]}"`);
      } catch {
        name = quotedMatch[1];
      }
    }
    const placeholderMatch = /\bplaceholder="([^"]*)"/i.exec(rest);
    const valueMatch = /\bvalue="([^"]*)"/i.exec(rest);
    out.push({
      ref: refMatch ? refMatch[1] : null,
      role,
      name,
      ...(placeholderMatch ? { placeholder: placeholderMatch[1] } : {}),
      ...(valueMatch ? { value: valueMatch[1] } : {}),
      ...(trimmed.includes('[disabled]') ? { disabled: true } : {}),
      ...(trimmed.includes('[checked]') ? { checked: true } : {}),
      ...(trimmed.includes('[checked=mixed]') ? { checked: 'mixed' } : {}),
      line: trimmed,
    });
  }
  return out;
};

const normalizeMatchText = (value) =>
  String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const describePresenceTarget = (spec) => {
  const normalized = normalizePresenceTarget(spec);
  if (!normalized) return 'element';
  const parts = [];
  if (normalized.ref) parts.push(`ref=${normalized.ref}`);
  if (normalized.role) parts.push(`role=${JSON.stringify(normalized.role)}`);
  if (normalized.name) parts.push(`name=${JSON.stringify(normalized.name)}`);
  if (normalized.query) parts.push(`query=${JSON.stringify(normalized.query)}`);
  return parts.join(' ');
};

/**
 * Checks whether an element matching `spec` (`{ role?, name?, query? }` or string query)
 * is present in the inspected page state (`state.refs` or fallback parsed `state.outline`).
 */
function* matchingRefs(state, spec, strictRole = false) {
  const target = normalizePresenceTarget(spec);
  if (!target) return;
  const refs =
    Array.isArray(state?.refs) && state.refs.length > 0
      ? state.refs
      : parseOutlineRefs(state?.outline ?? state?.text ?? '');
  const wantRole = target.role || '';
  const wantName = target.name ? normalizeMatchText(target.name) : '';
  const clauses = target.query ? parseQueryClauses(target.query) : [];

  let index = 0;
  for (const entry of refs) {
    if (!entry || typeof entry !== 'object') continue;
    if (target.ref && target.ref !== entry.ref) continue;
    const candRole = String(entry.role || '').trim().toLowerCase();
    if (wantRole) {
      const compat = ROLE_COMPAT[wantRole];
      if (candRole !== wantRole && (strictRole || !compat?.has?.(candRole))) continue;
    }
    const candName = normalizeMatchText(entry.name);
    const candPh = normalizeMatchText(entry.placeholder);
    const candVal = normalizeMatchText(entry.value);
    const candOpts = Array.isArray(entry.options)
      ? entry.options.map((o) => normalizeMatchText(o)).filter(Boolean).join(' ')
      : '';
    const combined = `${candName} ${candPh} ${candVal} ${candOpts}`.trim();

    if (wantName) {
      const nameHit =
        (candName && candName.includes(wantName)) ||
        (candPh && candPh.includes(wantName)) ||
        (candVal && candVal.includes(wantName)) ||
        (candOpts && candOpts.includes(wantName));
      if (!nameHit) continue;
    }

    if (clauses.length > 0) {
      const fullHaystack = `${candRole} ${combined} ${normalizeMatchText(entry.line)}`.trim();
      if (!matchesQueryClauses(fullHaystack, clauses)) continue;
    }

    if (target.within && !matchesWithin(state.semanticContext, entry.ref, target.within)) continue;
    if (target.nth !== undefined && index++ !== target.nth) continue;
    yield entry;
    if (target.nth !== undefined) return;
  }
}

export const matchesPresenceSpec = (state, spec) => !matchingRefs(state, spec).next().done;

const combinedStateText = (state) => {
  const parts = [];
  if (typeof state?.text === 'string' && state.text) parts.push(state.text);
  if (typeof state?.outline === 'string' && state.outline && state.outline !== state.text) {
    parts.push(state.outline);
  }
  if (typeof state?.title === 'string' && state.title) parts.push(state.title);
  return parts.join('\n');
};

/**
 * Evaluates pre-step conditional guards against live page state.
 * Returns `{ shouldRun: true, state? }` or `{ shouldRun: false, reason, state? }`.
 */
export const evaluateGuards = async (guards, inspectState, { tabId = null, signal } = {}) => {
  if (!hasGuards(guards)) return { shouldRun: true };
  if (typeof inspectState !== 'function') {
    return { shouldRun: false, reason: 'no page state inspector available for guard evaluation' };
  }
  const needText = Boolean(guards.if_text || guards.if_not_text);
  const needPresence = Boolean(guards.if_present);
  const state = await inspectState({ tabId, needText, needPresence, needScope: Boolean(guards.if_present?.within), signal });
  if (!state) {
    return { shouldRun: false, reason: 'no active tab available for guard evaluation' };
  }

  if (guards.if_url_includes && !matchesUrlPattern(state.url, guards.if_url_includes)) {
    return {
      shouldRun: false,
      reason: `if_url_includes ${JSON.stringify(guards.if_url_includes)} did not match ${JSON.stringify(state.url || '')}`,
      state,
    };
  }
  if (guards.if_text) {
    const haystack = combinedStateText(state);
    if (!matchesTextPattern(haystack, guards.if_text)) {
      return {
        shouldRun: false,
        reason: `if_text ${JSON.stringify(guards.if_text)} not found on page`,
        state,
      };
    }
  }
  if (guards.if_not_text) {
    const haystack = combinedStateText(state);
    if (matchesTextPattern(haystack, guards.if_not_text)) {
      return {
        shouldRun: false,
        reason: `if_not_text ${JSON.stringify(guards.if_not_text)} was present on page`,
        state,
      };
    }
  }
  if (guards.if_present && !matchesPresenceSpec(state, guards.if_present)) {
    return {
      shouldRun: false,
      reason: `if_present (${describePresenceTarget(guards.if_present)}) not found on page`,
      state,
    };
  }
  return { shouldRun: true, state };
};

const CHECKABLE_ROLES = new Set(['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio']);
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

const checkTarget = (spec, state) => {
  const matches = [...matchingRefs(state, spec.target, true)];
  const mismatch = (reason) => ({ ok: false, reason: `expected ${describePresenceTarget(spec.target)} ${reason}` });
  if (spec.count !== undefined && matches.length !== spec.count) {
    return mismatch(`count=${spec.count}, found ${matches.length}`);
  }
  if (spec.visible !== undefined && matches.some((entry) => entry.visibleBox !== false) !== spec.visible) {
    return mismatch(`visible=${spec.visible}`);
  }
  if (spec.enabled === undefined && spec.checked === undefined && spec.value === undefined) return { ok: true };
  if (matches.length !== 1) return mismatch(`to identify one element, found ${matches.length}. Use within or nth.`);
  const [entry] = matches;
  const enabled = entry.disabled !== true;
  if (spec.enabled !== undefined && enabled !== spec.enabled) return mismatch(`enabled=${spec.enabled}`);
  if (spec.checked !== undefined) {
    const checked = entry.checked === true || entry.checked === 'true';
    if (!CHECKABLE_ROLES.has(entry.role) || entry.checked === 'mixed' || checked !== spec.checked) {
      return mismatch(`checked=${spec.checked}`);
    }
  }
  // Only compare the already-sanitized snapshot value. Never echo field values in errors.
  if (spec.value !== undefined && (entry.masked || !VALUE_ROLES.has(entry.role) || (entry.value ?? '') !== spec.value)) {
    return mismatch('to have the requested value');
  }
  return { ok: true };
};

const checkExpectOnce = (expectSpec, state) => {
  if (!state) {
    return { ok: false, reason: 'no active tab available to verify expect assertion' };
  }
  if (expectSpec.url_includes && !matchesUrlPattern(state.url, expectSpec.url_includes)) {
    return {
      ok: false,
      reason: `expected URL to include ${JSON.stringify(expectSpec.url_includes)}, got ${JSON.stringify(state.url || '')}`,
    };
  }
  if (expectSpec.text) {
    const haystack = combinedStateText(state);
    if (!matchesTextPattern(haystack, expectSpec.text)) {
      return {
        ok: false,
        reason: `expected page text to match ${JSON.stringify(expectSpec.text)}`,
      };
    }
  }
  if (expectSpec.text_gone) {
    const haystack = combinedStateText(state);
    if (matchesTextPattern(haystack, expectSpec.text_gone)) {
      return {
        ok: false,
        reason: `expected page text ${JSON.stringify(expectSpec.text_gone)} to disappear`,
      };
    }
  }
  if (expectSpec.present && !matchesPresenceSpec(state, expectSpec.present)) {
    return {
      ok: false,
      reason: `expected element (${describePresenceTarget(expectSpec.present)}) to be present`,
    };
  }
  if (expectSpec.absent && matchesPresenceSpec(state, expectSpec.absent)) {
    return {
      ok: false,
      reason: `expected element (${describePresenceTarget(expectSpec.absent)}) to be absent`,
    };
  }
  if (expectSpec.target) return checkTarget(expectSpec, state);
  return { ok: true };
};

/**
 * Check immediately, then on shadow notifications with a bounded poll fallback.
 */
export const evaluateExpect = async (
  expectSpec,
  inspectState,
  { tabId = null, signal, pollIntervalMs = 100 } = {}
) => {
  if (!hasExpect(expectSpec)) return { ok: true, expected: expectSpec, actualUrl: '' };
  if (typeof inspectState !== 'function') {
    return {
      ok: false,
      reason: 'no page state inspector available for expect assertion',
      expected: expectSpec,
      actualUrl: '',
    };
  }
  const needText = Boolean(expectSpec.text || expectSpec.text_gone);
  const needPresence = Boolean(expectSpec.present || expectSpec.absent || expectSpec.target);
  const needScope = Boolean(expectSpec.present?.within || expectSpec.absent?.within || expectSpec.target?.within);
  const timeoutMs = Math.max(
    0,
    Math.min(SPECULATIVE_MAX_EXPECT_TIMEOUT_MS, Math.round(Number(expectSpec.timeout_ms ?? DEFAULT_EXPECT_TIMEOUT_MS) || 0))
  );
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  let lastCheck = { ok: false, reason: 'expect assertion did not pass' };

  for (;;) {
    if (signal?.aborted) {
      return {
        ok: false,
        reason: 'Batch cancelled while checking expect assertion.',
        expected: expectSpec,
        actualUrl: lastState?.url || '',
        state: lastState,
      };
    }
    lastState = await inspectState({ tabId, needText, needPresence, needScope, watchChanges: timeoutMs > 0, signal });
    tabId ??= lastState?.tabId;
    lastCheck = checkExpectOnce(expectSpec, lastState);
    if (lastCheck.ok) {
      return { ok: true, expected: expectSpec, actualUrl: lastState?.url || '', state: lastState };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const waitMs = Math.min(pollIntervalMs, remaining);
    if (lastState?.waitForChange) await lastState.waitForChange(waitMs, signal);
    else await sleepWithSignal(waitMs, signal);
  }

  return {
    ok: false,
    reason: lastCheck.reason,
    expected: expectSpec,
    actualUrl: lastState?.url || '',
    state: lastState,
  };
};

// Only overlap independent, unconditional reads when the caller explicitly
// allows later steps to run on failure. Chrome snapshots may restore hover by
// moving the pointer in a shared window, so keep those serial as well.
const independentReads = (steps, start) => {
  const tabs = new Set();
  for (let i = start; i < steps.length && tabs.size < 4; i++) {
    const { actionName, stepArgs, guards, expect } = steps[i];
    const tab = typeof stepArgs.tab === 'string' ? stepArgs.tab.trim() : '';
    if (!/^[ct]\d+$/.test(tab) || tabs.has(tab) || hasGuards(guards) || hasExpect(expect)) break;
    if (actionName === 'snapshot') {
      if (!tab.startsWith('t') || stepArgs.live_stream !== undefined ||
          stepArgs.screenshot || stepArgs.mode === 'screenshot' || stepArgs.region) break;
    } else if (!['console', 'network'].includes(actionName) || stepArgs.clear) break;
    tabs.add(tab);
  }
  return tabs.size;
};

/**
 * Executes a speculative batch of 1–25 steps with conditional guards, optional
 * soft-skips, and post-step inline `expect` assertions.
 */
export const runSpeculativeBatch = async ({
  actions,
  initialTab = null,
  stopOnError = true,
  finalSnapshot = undefined,
  signal = undefined,
  readOnly = false,
  runStep,
  inspectState = null,
  captureRecoverySnapshot = null,
  resolveActiveTabAfterOpen = null,
  pollIntervalMs = 100,
} = {}) => {
  if (!Array.isArray(actions) || actions.length === 0) {
    return { ok: false, text: 'browser_batch needs a non-empty `actions` array.', steps: [] };
  }
  if (actions.length > SPECULATIVE_MAX_ACTIONS) {
    return {
      ok: false,
      text: `browser_batch accepts at most ${SPECULATIVE_MAX_ACTIONS} actions per call.`,
      steps: [],
    };
  }
  if (typeof runStep !== 'function') {
    throw new Error('runSpeculativeBatch requires a `runStep` handler.');
  }

  const normalizedSteps = actions.map((step, index) => normalizeSpeculativeStep(step, index));
  // Visual captures need a committed frame even when the DOM already matches.
  const needsPaint = normalizedSteps.some(({ actionName, stepArgs }) =>
    actionName === 'snapshot' && (stepArgs.screenshot || stepArgs.mode === 'screenshot' || stepArgs.region || stepArgs.live_stream)
  );
  let activeTab = typeof initialTab === 'string' && initialTab.trim() ? initialTab.trim() : null;
  const stepLines = [];
  const stepResults = [];
  const collectedImages = [];
  let completed = 0;
  let skipped = 0;
  let failedAny = false;
  let failedAction = null;
  let failure = null;
  let expectMismatch = null;
  let hadStateChange = false;
  let lastStepIncludedSnapshot = false;
  let lastInspectOutline = null;
  const completedReads = new Map();

  for (let i = 0; i < normalizedSteps.length; i += 1) {
    const startedAt = Date.now();
    const recordStep = (result) => stepResults.push({
      ...result, durationMs: completedReads.get(i)?.durationMs ?? Date.now() - startedAt,
    });
    if (signal?.aborted) {
      failedAny = true;
      failure = { stepIndex: i, action: normalizedSteps[i].actionName, reason: 'cancelled' };
      stepLines.push(`${i + 1}. cancelled (aborted after ${completed}/${normalizedSteps.length} steps)`);
      recordStep({ index: i, action: normalizedSteps[i].actionName, status: 'cancelled' });
      break;
    }

    const { actionName, stepArgs: rawStepArgs, guards, expect, optional } = normalizedSteps[i];
    const isLast = i === normalizedSteps.length - 1;
    const stepArgs = { ...rawStepArgs };
    const effectiveTab =
      actionName !== 'open' && typeof stepArgs.tab === 'string' && stepArgs.tab.trim()
        ? stepArgs.tab.trim()
        : activeTab;

    // 1. Pre-step conditional branch guards
    if (hasGuards(guards)) {
      let guardRes;
      try {
        guardRes = await evaluateGuards(guards, inspectState, { tabId: effectiveTab, signal });
      } catch (error) {
        guardRes = { shouldRun: false, reason: `guard inspection error: ${error?.message ?? error}` };
      }
      if (!guardRes.shouldRun) {
        skipped += 1;
        recordStep({
          index: i,
          action: actionName,
          status: 'skipped',
          reason: guardRes.reason,
        });
        stepLines.push(`${i + 1}. ${actionName} SKIPPED: ${guardRes.reason}`);
        continue;
      }
    }

    // Read-only enforcement for non-read-only actions
    if (readOnly && !isSpeculativeStepReadOnly(actionName, stepArgs)) {
      const reason = `browser_${actionName} is not allowed in read-only mode.`;
      failedAny = true;
      failedAction = actionName;
      failure = { stepIndex: i, action: actionName, reason };
      recordStep({ index: i, action: actionName, status: 'failed', reason });
      stepLines.push(`${i + 1}. ${actionName} FAILED: ${reason}`);
      if (stopOnError) break;
      continue;
    }
    if (readOnly && actionName === 'api') {
      stepArgs.read_only = true;
    }

    // 2. Execute the step
    if (!stopOnError && !completedReads.has(i)) {
      const count = independentReads(normalizedSteps, i);
      if (count > 1) {
        // Join the whole group before any dependent step, then process its
        // results in input order using the normal error and active-tab logic.
        await Promise.all(normalizedSteps.slice(i, i + count).map(async (step, offset) => {
          const index = i + offset;
          const { actionName, stepArgs } = step;
          let result;
          try {
            result = await runStep(`browser_${actionName}`, { ...stepArgs }, {
              stepIndex: index, actionName, activeTab: stepArgs.tab.trim(),
            });
          } catch (error) {
            result = { ok: false, text: error?.message ?? String(error) };
          }
          completedReads.set(index, { result, durationMs: Date.now() - startedAt });
        }));
      }
    }
    if (actionName === 'sleep') {
      const ms = Math.max(
        0,
        Math.min(SPECULATIVE_MAX_SLEEP_MS, Math.round(Number(stepArgs.ms ?? stepArgs.duration_ms ?? 250) || 0))
      );
      try {
        await sleepWithSignal(ms, signal);
        completed += 1;
        recordStep({ index: i, action: 'sleep', status: 'ok', text: `waited ${ms}ms` });
        stepLines.push(`${i + 1}. sleep: waited ${ms}ms`);
      } catch (error) {
        const reason = error?.message ?? String(error);
        if (optional) {
          skipped += 1;
          recordStep({ index: i, action: 'sleep', status: 'skipped', optional: true, reason });
          stepLines.push(`${i + 1}. sleep SKIPPED (optional): ${reason}`);
        } else {
          failedAny = true;
          failedAction = actionName;
          failure = { stepIndex: i, action: actionName, reason };
          recordStep({ index: i, action: 'sleep', status: 'failed', reason });
          stepLines.push(`${i + 1}. sleep FAILED: ${reason}`);
          if (stopOnError) break;
        }
      }
      continue;
    }

    const toolName = `browser_${actionName}`;
    if (actionName !== 'open' && !stepArgs.tab && activeTab) {
      stepArgs.tab = activeTab;
    }
    const stepHasExpect = hasExpect(expect);
    let stepExplicitSnapshot = false;
    let wantsPostExpectSnapshot = false;
    if (SPECULATIVE_SNAPSHOT_CAPABLE.has(toolName)) {
      const explicitFilter =
        (toolName === 'browser_open' || toolName === 'browser_navigate') &&
        (stepArgs.mode === 'text' || Boolean(stepArgs.query) || stepArgs.interactive_only === true);
      stepExplicitSnapshot = stepArgs.snapshot === true || explicitFilter;
      const wouldSnapshotOnLast =
        isLast &&
        stepArgs.snapshot === undefined &&
        (toolName === 'browser_drag'
          ? finalSnapshot === true
          : finalSnapshot !== false && (toolName !== 'browser_type' || finalSnapshot === true || stepArgs.submit === true));
      if (stepHasExpect && (stepExplicitSnapshot || wouldSnapshotOnLast)) {
        // Defer snapshot until after `expect` finishes waiting so callers don't get a stale pre-wait snapshot.
        wantsPostExpectSnapshot = true;
        stepArgs.snapshot = false;
      } else if (!isLast && stepArgs.snapshot === undefined && !explicitFilter) {
        stepArgs.snapshot = false;
      } else if (isLast && stepArgs.snapshot === undefined) {
        if (toolName === 'browser_drag') {
          stepArgs.snapshot = finalSnapshot === true;
        } else if (finalSnapshot === false) {
          stepArgs.snapshot = false;
        } else if (finalSnapshot === true && toolName === 'browser_type') {
          stepArgs.snapshot = true;
        }
      }
    }

    // If the action has to change the DOM, its mandatory postcondition can
    // take over from the generic frame/quiet wait on the first mutation.
    // A URL change alone (including hash navigation) never qualifies. Keep
    // this callback out of tool arguments and evaluate it on the fresh state
    // used for semantic targeting, without a second pre-action snapshot.
    const meta = { stepIndex: i, actionName, activeTab };
    if (actionName === 'click' && stepHasExpect && stepArgs.snapshot === false &&
        !needsPaint && !stepArgs.capture_clipboard && !optional && stopOnError &&
        typeof inspectState === 'function' && (expect.timeout_ms ?? DEFAULT_EXPECT_TIMEOUT_MS) >= 100) {
      const domChecks = { ...expect, url_includes: undefined };
      meta.requiresDomChange = (state) => {
        // A shorter assertion outline can omit text that was visible during
        // targeting. Truncation alone must never qualify as a transition.
        if ((expect.text || expect.text_gone) && state.outline?.length > EXPECT_OUTLINE_MAX_CHARS) return false;
        return !checkExpectOnce(domChecks, state).ok;
      };
    }
    let res;
    try {
      res = completedReads.has(i) ? completedReads.get(i).result : await runStep(toolName, stepArgs, meta);
    } catch (error) {
      res = { ok: false, text: error?.message ?? String(error) };
    }

    if (Array.isArray(res?.images) && res.images.length > 0 && collectedImages.length < SPECULATIVE_MAX_IMAGES) {
      for (const img of res.images) {
        if (collectedImages.length >= SPECULATIVE_MAX_IMAGES) break;
        collectedImages.push(img);
      }
    }

    if (res?.ok === false) {
      const reason = res.text ?? 'Unknown error';
      if (optional) {
        skipped += 1;
        recordStep({ index: i, action: actionName, status: 'skipped', optional: true, reason });
        stepLines.push(`${i + 1}. ${actionName} SKIPPED (optional): ${reason}`);
        continue;
      }
      failedAny = true;
      failedAction = actionName;
      failure = { stepIndex: i, action: actionName, reason };
      recordStep({ index: i, action: actionName, status: 'failed', reason });
      stepLines.push(`${i + 1}. ${actionName} FAILED: ${reason}`);
      if (stopOnError) break;
      continue;
    }

    if (actionName === 'open') {
      const resolvedTab = res?.tabId ?? (typeof resolveActiveTabAfterOpen === 'function' ? resolveActiveTabAfterOpen() : null);
      if (resolvedTab) activeTab = resolvedTab;
    } else if (actionName === 'close') {
      if (!stepArgs.tab || stepArgs.tab === activeTab) activeTab = null;
    } else if (typeof stepArgs.tab === 'string' && stepArgs.tab.trim()) {
      activeTab = stepArgs.tab.trim();
    }

    if (SPECULATIVE_STATE_CHANGING.has(actionName)) hadStateChange = true;
    lastStepIncludedSnapshot = actionName === 'snapshot' || stepExplicitSnapshot;

    // 3. Post-step inline expect assertions
    let expectNote = '';
    let postExpectSnapshot = null;
    if (stepHasExpect) {
      const expectRes = await evaluateExpect(expect, inspectState, {
        tabId: activeTab,
        signal,
        pollIntervalMs,
      });
      if (!expectRes.ok) {
        if (expectRes.state?.outline) lastInspectOutline = expectRes.state.outline;
        if (optional) {
          skipped += 1;
          recordStep({
            index: i,
            action: actionName,
            status: 'skipped',
            optional: true,
            reason: `expect mismatch: ${expectRes.reason}`,
          });
          stepLines.push(`${i + 1}. ${actionName} SKIPPED (optional expect): ${expectRes.reason}`);
          continue;
        }
        failedAny = true;
        failedAction = actionName;
        expectMismatch = {
          stepIndex: i,
          action: actionName,
          expected: expect,
          actualUrl: expectRes.actualUrl || '',
          reason: expectRes.reason,
        };
        failure = { stepIndex: i, action: actionName, reason: expectRes.reason, expectMismatch };
        recordStep({
          index: i,
          action: actionName,
          status: 'expect_failed',
          text: res?.text ?? 'ok',
          expectMismatch,
        });
        stepLines.push(
          `${i + 1}. ${actionName} EXPECT FAILED: ${expectRes.reason}${expectRes.actualUrl ? ` (url: ${expectRes.actualUrl})` : ''}`
        );
        if (stopOnError) break;
        continue;
      }
      const checkedParts = [];
      if (expect.text) checkedParts.push(`text=${JSON.stringify(expect.text)}`);
      if (expect.text_gone) checkedParts.push(`text_gone=${JSON.stringify(expect.text_gone)}`);
      if (expect.url_includes) checkedParts.push(`url_includes=${JSON.stringify(expect.url_includes)}`);
      if (expect.present) checkedParts.push('present');
      if (expect.absent) checkedParts.push('absent');
      for (const key of STATE_CHECKS) if (expect[key] !== undefined) checkedParts.push(key);
      expectNote = checkedParts.length > 0 ? ` [expect ok: ${checkedParts.join(', ')}]` : ' [expect ok]';
      if (wantsPostExpectSnapshot) {
        if (typeof captureRecoverySnapshot === 'function') {
          try {
            postExpectSnapshot = await captureRecoverySnapshot(activeTab);
          } catch {}
        }
        if (!postExpectSnapshot && expectRes.state?.outline) {
          postExpectSnapshot = expectRes.state.outline;
        }
        if (postExpectSnapshot) lastStepIncludedSnapshot = true;
      }
    }

    completed += 1;
    const baseText = `${res?.text ?? 'ok'}${expectNote}`;
    const finalStepText = postExpectSnapshot ? `${baseText}\n\n${postExpectSnapshot}` : baseText;
    recordStep({
      index: i,
      action: actionName,
      status: 'ok',
      text: finalStepText,
      ...(stepHasExpect ? { expectPassed: true } : {}),
      ...(res?.data !== undefined ? { data: res.data } : {}),
    });
    stepLines.push(`${i + 1}. ${actionName}: ${finalStepText}`);
  }

  // Recovery snapshot on failure or expect mismatch so caller / Motor Cortex can recover in 1 turn.
  let recoverySnapshot = null;
  const shouldAttachRecovery =
    failedAny &&
    finalSnapshot !== false &&
    (Boolean(expectMismatch) ||
      (completed > 0 && (hadStateChange || failedAction === 'wait_for') && !lastStepIncludedSnapshot));

  if (shouldAttachRecovery) {
    if (typeof captureRecoverySnapshot === 'function') {
      try {
        recoverySnapshot = await captureRecoverySnapshot(activeTab);
      } catch {}
    }
    if (!recoverySnapshot && lastInspectOutline) {
      recoverySnapshot = lastInspectOutline;
    }
    if (recoverySnapshot) {
      stepLines.push(`Current page state after completed steps:\n${recoverySnapshot}`);
    }
  }

  const total = normalizedSteps.length;
  const skippedSuffix = skipped > 0 ? ` (${skipped} skipped)` : '';
  const header = failedAny
    ? `Batch stopped after ${completed}/${total} steps${skippedSuffix}:`
    : `Batch completed ${completed}/${total} step${total === 1 ? '' : 's'}${skippedSuffix}:`;
  const text = `${header}\n\n${stepLines.join('\n\n')}`;

  return {
    ok: !failedAny,
    text,
    ...(collectedImages.length > 0 ? { images: collectedImages } : {}),
    steps: stepResults,
    completed,
    skipped,
    total,
    failedAny,
    activeTab,
    failure,
    expectMismatch,
    recoverySnapshot,
  };
};
