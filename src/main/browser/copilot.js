// Browser Co-Pilot Handoff & Auto-Resume Hub, Blast-Radius Mutation Preview,
// and Run Audit & Compile Timeline.
//
// Pure Node ESM with zero Electron / zero `bun` dependency so unit tests run offline.
import crypto from 'node:crypto';
import { redactSecrets } from '../secret-requests.js';
import { redactJsonSecrets, sanitizeCapturedUrl } from './network-capture.js';
import {
  compileTrajectoryToPlaybook,
  detectSecretMaterial,
  normalizeOrigin,
  savePlaybook,
} from './playbooks.js';

const SECRET_SCRUB_PATTERNS = [
  /dsr_[0-9a-f]{32}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\b(?:Cookie|Set-Cookie)\s*:\s*[^\n;]{6,}/gi,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bdgo_[A-Za-z0-9_-]{12,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g,
];

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

const scrubRawText = (input) => {
  let text = redactSecrets(String(input ?? ''));
  for (const re of SECRET_SCRUB_PATTERNS) {
    text = text.replace(re, '[secret]');
  }
  return text;
};

const scrubUrl = (rawUrl) => sanitizeCapturedUrl(String(rawUrl ?? ''), { redactString: scrubRawText });

const scrubText = (input) => {
  let text = scrubRawText(input);
  if (text.includes('://')) {
    text = text.replace(URL_IN_TEXT_RE, (match) =>
      sanitizeCapturedUrl(match, { redactString: scrubRawText })
    );
  }
  return text;
};

// ---- 1. Risk Classification & Blast-Radius Preview --------------------------

const BILLING_RE =
  /(?<![a-z0-9])(?:billing|payments?|invoices?|cards?|subscriptions?|checkout|plans?|charges?)(?![a-z0-9])/i;
const DNS_NETWORK_RE =
  /(?<![a-z0-9])(?:dns|domains?|zones?|cnames?|nameservers?|firewalls?|routes?|proxies|proxy)(?![a-z0-9])/i;
const CREDENTIALS_ENV_RE =
  /(?<![a-z0-9])(?:env|envs|environment|secrets?|api.?keys?|webhooks?|tokens?|ssh|keys?|oauth|permissions?|roles?)(?![a-z0-9])/i;
const DESTRUCTIVE_RE =
  /(?<![a-z0-9])(?:delete|deleted|remove|removed|revoke|revoked|destroy|destroyed|terminate|terminated|drop|dropped|purge|purged|reset)(?![a-z0-9])/i;

const SENSITIVE_BODY_KEY_RE =
  /(?:^|[_-])(password|passwd|passcode|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|auth(?:orization)?|bearer|cookie|session[_-]?id|credential|credentials|otp|mfa|2fa|pin|cvv|cvc|ssn|card[_-]?number|credit[_-]?card)(?:$|[_-])/i;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const HIGH_RISK_CATEGORIES = Object.freeze(
  new Set([
    'billing',
    'destructive_action',
    'dns_network',
    'credentials_env',
    'webmcp_call',
    'evaluate',
    'upload',
    'repl_synthesis',
  ])
);

const CATEGORY_LABELS = Object.freeze({
  billing: 'Billing change',
  dns_network: 'DNS / network change',
  credentials_env: 'Credentials / env change',
  destructive_action: 'Destructive action',
  webmcp_call: 'WebMCP tool call',
  evaluate: 'Page script evaluation',
  upload: 'File upload',
  repl_synthesis: 'Synthesized script',
  api_write: 'API write',
  settings_change: 'Settings change',
});

const safeFileBasename = (rawPath) => {
  const s = String(rawPath ?? '').trim();
  if (!s) return '';
  const parts = s.split(/[\\/]/);
  return scrubText(parts[parts.length - 1] || s).slice(0, 80);
};

const extractSafeStepDescriptors = (steps) => {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const out = [];
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue;
    const action = String(raw.action || raw.tool || '').replace(/^browser_/, '').trim().toLowerCase();
    const method = typeof raw.method === 'string' ? raw.method.trim().toUpperCase() : '';
    const stepUrl = typeof raw.url === 'string' && raw.url.trim() ? scrubUrl(raw.url) : '';
    const toolName =
      typeof raw.tool_name === 'string' && raw.tool_name.trim()
        ? scrubText(raw.tool_name.trim())
        : typeof raw.toolName === 'string' && raw.toolName.trim()
          ? scrubText(raw.toolName.trim())
          : '';
    const isWebMcp =
      action === 'webmcp_call' ||
      (action === 'api' && (String(raw.apiAction || '').toLowerCase() === 'webmcp_call' || Boolean(toolName)));
    const isEvaluate = action === 'evaluate';
    const isUpload = action === 'upload' || (Array.isArray(raw.files) && raw.files.length > 0);

    const targetParts = [raw.name, raw.query, raw.label, raw.submit_query, toolName]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => scrubText(v.trim()));
    if (Array.isArray(raw.fields)) {
      for (const f of raw.fields) {
        if (f && typeof f === 'object') {
          const fname = [f.name, f.query, f.label].find((v) => typeof v === 'string' && v.trim());
          if (fname) targetParts.push(scrubText(fname.trim()));
        }
      }
    }
    const fileNames = Array.isArray(raw.files)
      ? raw.files.map(safeFileBasename).filter(Boolean).slice(0, 8)
      : [];
    if (fileNames.length > 0) {
      targetParts.push(fileNames.join(', '));
    }

    const classificationTerms = [...targetParts];
    if (typeof raw.expression === 'string' && raw.expression.trim()) {
      classificationTerms.push(scrubText(raw.expression.trim()).slice(0, 400));
    }
    if (typeof raw.text === 'string' && raw.text.trim()) {
      classificationTerms.push(scrubText(raw.text.trim()).slice(0, 200));
    }
    if (typeof raw.key === 'string' && raw.key.trim()) {
      classificationTerms.push(scrubText(raw.key.trim()).slice(0, 64));
    }
    if (Array.isArray(raw.files)) {
      for (const f of raw.files.slice(0, 8)) {
        if (typeof f === 'string' && f.trim()) {
          classificationTerms.push(scrubText(f.trim()).slice(0, 200));
        }
      }
    }

    const target = targetParts[0] || stepUrl || (typeof raw.role === 'string' ? raw.role.trim() : '');
    out.push({
      action: action || 'step',
      method,
      url: stepUrl,
      toolName,
      isWebMcp,
      isEvaluate,
      isUpload,
      target,
      allTargets: targetParts,
      classificationTerms,
    });
  }
  return out;
};

const isSensitiveBodyKey = (rawKey) => {
  const splitCamel = String(rawKey ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SENSITIVE_BODY_KEY_RE.test(rawKey) || SENSITIVE_BODY_KEY_RE.test(splitCamel);
};

const extractSafeBodyKeys = (body) => {
  if (body === null || body === undefined) return [];
  let source = body;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        source = JSON.parse(trimmed);
      } catch {
        return [];
      }
    } else {
      return [];
    }
  }
  const scrubbedObj = redactJsonSecrets(source, { redactString: scrubText });
  const keySet = new Set();
  const collectKeys = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const rawKey of Object.keys(obj)) {
      if (keySet.size >= 16) break;
      const cleanKey = scrubText(rawKey).trim();
      if (!cleanKey) continue;
      if (isSensitiveBodyKey(rawKey) || isSensitiveBodyKey(cleanKey)) continue;
      if (detectSecretMaterial(rawKey).secret) continue;
      keySet.add(cleanKey);
    }
  };

  if (Array.isArray(scrubbedObj)) {
    for (let i = 0; i < Math.min(scrubbedObj.length, 5); i += 1) {
      collectKeys(scrubbedObj[i]);
    }
  } else {
    collectKeys(scrubbedObj);
  }
  return [...keySet];
};

const computeItemCount = (body, steps) => {
  if (Array.isArray(body)) return body.length;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.length;
      } catch {}
    }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const key of ['items', 'records', 'entries', 'rows', 'ids', 'changes', 'operations']) {
      if (Array.isArray(body[key])) return body[key].length;
    }
  }
  if (Array.isArray(steps) && steps.length > 0) return steps.length;
  return 1;
};

const hostLabel = (origin, url) => {
  const candidate = origin || url || '';
  if (!candidate) return '';
  try {
    return new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`).host.toLowerCase();
  } catch {
    return '';
  }
};

const shortUrlPath = (rawUrl) => {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    return `${u.host}${u.pathname}`;
  } catch {
    return rawUrl.split('?')[0];
  }
};

/**
 * Classifies a pending browser or API mutation into a risk category and builds
 * a strictly secret-scrubbed blast-radius preview for Co-Pilot approval UI.
 */
export const summarizeMutationBlastRadius = ({
  kind = 'browser_action',
  origin = '',
  url = '',
  method = '',
  action = '',
  target = '',
  body = null,
  steps = [],
} = {}) => {
  const stepDescriptors = extractSafeStepDescriptors(steps);
  const scrubbedUrl = scrubUrl(url || stepDescriptors.find((s) => s.url)?.url || '');
  const normalizedOrigin = normalizeOrigin(origin || scrubbedUrl);
  const scrubbedOrigin = normalizedOrigin ? scrubUrl(normalizedOrigin) : '';

  const effectiveMethod = String(
    method || stepDescriptors.find((s) => s.method)?.method || ''
  )
    .trim()
    .toUpperCase();
  const effectiveAction = scrubText(
    String(action || stepDescriptors[0]?.action || kind || 'browser_action').trim()
  );
  const effectiveTarget = scrubText(
    String(target || stepDescriptors.find((s) => s.target)?.target || '').trim()
  );

  const bodyKeys = extractSafeBodyKeys(body);
  const itemCount = computeItemCount(body, steps);

  // Build safe classification haystack (never raw body values or typed secrets).
  const corpus = [
    scrubbedOrigin,
    scrubbedUrl,
    effectiveMethod,
    effectiveAction,
    effectiveTarget,
    ...bodyKeys,
    ...stepDescriptors.flatMap((s) => [s.action, s.method, s.url, s.toolName, ...s.classificationTerms]),
  ]
    .filter(Boolean)
    .join(' ');

  const hasWebMcp = kind === 'webmcp_call' || effectiveAction === 'webmcp_call' || stepDescriptors.some((s) => s.isWebMcp);
  const hasEvaluate = kind === 'evaluate' || effectiveAction === 'evaluate' || stepDescriptors.some((s) => s.isEvaluate);
  const hasUpload = kind === 'upload' || effectiveAction === 'upload' || stepDescriptors.some((s) => s.isUpload);
  const hasReplSynth = kind === 'repl_synthesis' || effectiveAction === 'synthesize_repl';

  let category = 'settings_change';
  if (BILLING_RE.test(corpus)) {
    category = 'billing';
  } else if (DNS_NETWORK_RE.test(corpus)) {
    category = 'dns_network';
  } else if (CREDENTIALS_ENV_RE.test(corpus)) {
    category = 'credentials_env';
  } else if (effectiveMethod === 'DELETE' || DESTRUCTIVE_RE.test(corpus)) {
    category = 'destructive_action';
  } else if (hasReplSynth) {
    category = 'repl_synthesis';
  } else if (hasWebMcp) {
    category = 'webmcp_call';
  } else if (hasEvaluate) {
    category = 'evaluate';
  } else if (hasUpload) {
    category = 'upload';
  } else if (
    (effectiveMethod && WRITE_METHODS.has(effectiveMethod)) ||
    kind === 'api_write' ||
    kind === 'api_call' ||
    stepDescriptors.some((s) => s.action === 'api' && WRITE_METHODS.has(s.method))
  ) {
    category = 'api_write';
  }

  const riskLevel =
    HIGH_RISK_CATEGORIES.has(category) || hasWebMcp || hasEvaluate || hasUpload || hasReplSynth
      ? 'high'
      : 'medium';
  const label = CATEGORY_LABELS[category] || 'Settings change';
  const host = hostLabel(scrubbedOrigin, scrubbedUrl);
  const pathRef = shortUrlPath(scrubbedUrl);

  let headline;
  if (effectiveMethod) {
    const endpoint = pathRef || effectiveTarget || host || 'endpoint';
    headline = `${label}: ${effectiveMethod} ${endpoint}`;
  } else if (effectiveTarget) {
    headline = `${label}: ${effectiveAction} "${effectiveTarget}"${host ? ` on ${host}` : ''}`;
  } else if (pathRef) {
    headline = `${label}: ${effectiveAction} on ${pathRef}`;
  } else {
    headline = `${label}: ${effectiveAction}`;
  }
  headline = scrubText(headline).slice(0, 200);

  const detailParts = [];
  if (scrubbedUrl) detailParts.push(`URL: ${scrubbedUrl}`);
  else if (scrubbedOrigin) detailParts.push(`Origin: ${scrubbedOrigin}`);
  if (effectiveMethod) detailParts.push(`Method: ${effectiveMethod}`);
  if (effectiveAction) detailParts.push(`Action: ${effectiveAction}`);
  if (effectiveTarget) detailParts.push(`Target: ${effectiveTarget}`);
  if (itemCount > 1) detailParts.push(`Items: ${itemCount}`);
  if (bodyKeys.length > 0) detailParts.push(`Fields: ${bodyKeys.join(', ')}`);
  if (stepDescriptors.length > 1) {
    const stepSummary = stepDescriptors
      .slice(0, 6)
      .map((s) => (s.target ? `${s.action}(${s.target})` : s.action))
      .join(' -> ');
    detailParts.push(`Steps (${stepDescriptors.length}): ${stepSummary}`);
  }
  const details = scrubText(detailParts.join(' · ')).slice(0, 1_000);

  return {
    category,
    riskLevel,
    headline,
    origin: scrubbedOrigin,
    url: scrubbedUrl,
    method: effectiveMethod,
    target: effectiveTarget,
    itemCount,
    bodyKeys,
    details,
  };
};

// ---- 2. Run Audit & Compile Timeline ----------------------------------------

const sanitizeStepEntryForTimeline = (step, index = 0) => {
  if (typeof step === 'string') {
    const scrubbed = scrubText(step).slice(0, 240);
    const arrowIdx = scrubbed.lastIndexOf(' -> ');
    const left = arrowIdx >= 0 ? scrubbed.slice(0, arrowIdx).trim() : scrubbed.trim();
    const right = arrowIdx >= 0 ? scrubbed.slice(arrowIdx + 4).trim() : 'ok';
    const firstSpace = left.indexOf(' ');
    const action = (firstSpace >= 0 ? left.slice(0, firstSpace) : left)
      .replace(/^browser_/, '')
      .slice(0, 64) || 'step';
    const rawTarget = firstSpace >= 0 ? left.slice(firstSpace + 1).trim() : '';
    const target = rawTarget.replace(/^"(.*)"$/, '$1').slice(0, 160);
    const parenIdx = right.indexOf('(');
    const status = (parenIdx >= 0 ? right.slice(0, parenIdx).trim() : right).slice(0, 32) || 'ok';
    const detail =
      parenIdx >= 0 && right.endsWith(')') ? right.slice(parenIdx + 1, -1).trim().slice(0, 160) : '';
    return {
      index,
      action,
      ...(target ? { target } : {}),
      status,
      ...(detail && status !== 'ok' ? { error: detail } : {}),
    };
  }
  if (!step || typeof step !== 'object') {
    return { index, action: 'step', target: scrubText(String(step ?? '')).slice(0, 160), status: 'ok' };
  }
  const out = {
    index: typeof step.index === 'number' && Number.isFinite(step.index) ? step.index : index,
    action:
      scrubText(String(step.action || step.tool || 'step').replace(/^browser_/, '')).slice(0, 64) ||
      'step',
    status: scrubText(step.status || 'ok').slice(0, 32) || 'ok',
  };
  if (step.url) out.url = scrubUrl(step.url);
  if (step.target || step.name || step.query) {
    out.target = scrubText(step.target || step.name || step.query).slice(0, 160);
  }
  if (step.error || step.detail || step.reason) {
    out.error = scrubText(step.error || step.detail || step.reason).slice(0, 160);
  }
  if (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)) {
    out.durationMs = Math.max(0, Math.round(step.durationMs));
  }
  return out;
};

const cloneSafeRawSteps = (rawSteps) => {
  try {
    return JSON.parse(JSON.stringify(rawSteps));
  } catch {
    return [];
  }
};

export const createRunTimelineStore = ({
  maxEntries = 30,
  emit = null,
  savePlaybookFn = null,
} = {}) => {
  const cap = Math.max(1, Math.round(Number(maxEntries) || 30));
  const entries = []; // [{ publicRecord, rawSteps }]
  let emitFn = typeof emit === 'function' ? emit : null;

  const setEmitter = (fn) => {
    emitFn = typeof fn === 'function' ? fn : null;
  };

  const safeEmit = (channel, payload) => {
    if (typeof emitFn !== 'function') return;
    try {
      emitFn(channel, payload);
    } catch {}
  };

  const clonePublic = (rec) => ({
    ...rec,
    steps: Array.isArray(rec.steps) ? rec.steps.map((s) => (s && typeof s === 'object' ? { ...s } : s)) : [],
  });

  const listRuns = ({ threadId = null, limit = 20 } = {}) => {
    const max = Math.max(1, Math.min(cap, Math.round(Number(limit) || 20)));
    const filterThread = threadId !== null && threadId !== undefined && threadId !== '';
    const out = [];
    for (const item of entries) {
      if (filterThread && item.publicRecord.threadId !== threadId) continue;
      out.push(clonePublic(item.publicRecord));
      if (out.length >= max) break;
    }
    return out;
  };

  const getRun = (runId) => {
    const found = entries.find((e) => e.publicRecord.id === runId);
    return found ? clonePublic(found.publicRecord) : null;
  };

  const recordRun = ({
    threadId = null,
    kind = 'run',
    goal = '',
    origin = '',
    startUrl = '',
    status = 'done',
    durationMs = 0,
    llmCalls = 0,
    autoResumed = 0,
    synthesizedScripts = 0,
    steps = [],
    rawSteps = [],
    error = null,
  } = {}) => {
    const id = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const scrubbedGoal = scrubText(goal).slice(0, 300);
    const scrubbedStartUrl = scrubUrl(startUrl);
    const normOrigin = normalizeOrigin(origin || scrubbedStartUrl);
    const scrubbedOrigin = normOrigin ? scrubUrl(normOrigin) : '';
    const scrubbedError = error
      ? scrubText(typeof error === 'string' ? error : error?.message || String(error)).slice(0, 400)
      : null;

    const sanitizedSteps = Array.isArray(steps)
      ? steps.slice(0, 50).map((s, idx) => sanitizeStepEntryForTimeline(s, idx))
      : [];

    const incomingRaw = Array.isArray(rawSteps) ? rawSteps : [];
    const secretCheck = incomingRaw.length > 0 ? detectSecretMaterial(incomingRaw) : { secret: false };

    let storedRawSteps = [];
    let compilable = false;
    let nonCompilableReason = null;

    if (secretCheck.secret) {
      storedRawSteps = [];
      compilable = false;
      nonCompilableReason = 'contains_secrets';
    } else if (incomingRaw.length === 0) {
      storedRawSteps = [];
      compilable = false;
      nonCompilableReason = status === 'done' ? 'no_steps' : 'run_not_completed';
    } else {
      storedRawSteps = cloneSafeRawSteps(incomingRaw);
      if (status === 'done' && storedRawSteps.length > 0) {
        compilable = true;
        nonCompilableReason = null;
      } else {
        compilable = false;
        nonCompilableReason = 'run_not_completed';
      }
    }

    const finishedAt = Date.now();
    const safeDurationMs = Math.max(0, Math.round(Number(durationMs) || 0));
    const startedAt = Math.max(0, finishedAt - safeDurationMs);

    const publicRecord = {
      id,
      runId: id,
      threadId: threadId ?? null,
      kind: String(kind || 'run'),
      goal: scrubbedGoal,
      origin: scrubbedOrigin,
      startUrl: scrubbedStartUrl,
      status: String(status || 'done'),
      durationMs: safeDurationMs,
      llmCalls: Math.max(0, Math.round(Number(llmCalls) || 0)),
      autoResumed: Math.max(0, Math.round(Number(autoResumed) || 0)),
      synthesizedScripts: Math.max(0, Math.round(Number(synthesizedScripts) || 0)),
      stepCount: sanitizedSteps.length || storedRawSteps.length,
      steps: sanitizedSteps,
      startedAt,
      finishedAt,
      error: scrubbedError,
      compilable,
      nonCompilableReason,
      compiledPlaybookId: null,
      createdAt: new Date(finishedAt).toISOString(),
    };

    entries.unshift({ publicRecord, rawSteps: storedRawSteps });
    if (entries.length > cap) {
      entries.length = cap;
    }

    safeEmit('browser:timelinesChanged', {
      runId: id,
      action: 'recorded',
      runs: listRuns({ limit: cap }),
    });
    return clonePublic(publicRecord);
  };

  const promoteRunToPlaybook = async (runId, { name } = {}) => {
    const entry = entries.find((e) => e.publicRecord.id === runId || e.publicRecord.runId === runId);
    if (!entry) {
      const msg = `Run "${runId}" not found.`;
      return { ok: false, reason: 'not_found', message: msg, error: msg };
    }
    if (!entry.publicRecord.compilable || !Array.isArray(entry.rawSteps) || entry.rawSteps.length === 0) {
      const reason = entry.publicRecord.nonCompilableReason || 'not_compilable';
      const msg =
        reason === 'contains_secrets'
          ? 'Refused to compile run: trajectory contained secret material.'
          : `Run cannot be compiled into a playbook (${reason}).`;
      return {
        ok: false,
        reason,
        message: msg,
        error: msg,
      };
    }
    if (detectSecretMaterial(entry.rawSteps).secret) {
      entry.rawSteps = [];
      entry.publicRecord.compilable = false;
      entry.publicRecord.nonCompilableReason = 'contains_secrets';
      const msg = 'Refused to compile run: trajectory contained secret material.';
      return {
        ok: false,
        reason: 'contains_secrets',
        message: msg,
        error: msg,
      };
    }

    const playbookName =
      (typeof name === 'string' && name.trim()) ||
      entry.publicRecord.goal.slice(0, 64) ||
      `Playbook ${entry.publicRecord.id}`;
    const compiled = compileTrajectoryToPlaybook({
      origin: entry.publicRecord.origin || entry.publicRecord.startUrl,
      name: playbookName,
      description: entry.publicRecord.goal,
      steps: entry.rawSteps,
      touchedSecrets: false,
    });
    if (!compiled.ok || !compiled.playbook) {
      const msg = compiled.message || 'Failed to compile run into a playbook.';
      return {
        ok: false,
        reason: compiled.reason || 'compile_failed',
        message: msg,
        error: msg,
      };
    }

    const saver = typeof savePlaybookFn === 'function' ? savePlaybookFn : savePlaybook;
    const saved = await saver(compiled.playbook);
    entry.publicRecord.compiledPlaybookId = saved.id;

    safeEmit('browser:playbooksChanged', {
      id: saved.id,
      action: 'saved',
    });
    safeEmit('browser:timelinesChanged', {
      runId: entry.publicRecord.id,
      action: 'promoted',
      runs: listRuns({ limit: cap }),
    });

    return {
      ok: true,
      id: saved.id,
      name: saved.name,
      stepCount: Array.isArray(saved.steps) ? saved.steps.length : compiled.playbook.steps.length,
    };
  };

  return {
    recordRun,
    listRuns,
    getRun,
    promoteRunToPlaybook,
    setEmitter,
  };
};

// ---- 3. Co-Pilot Handoff & Approval Hub -------------------------------------

const isNonEmptyState = (state) =>
  Boolean(
    state &&
      typeof state === 'object' &&
      (state.url || state.title || state.outline || state.text)
  );

const isBarrierActive = (detection) => {
  if (!detection) return false;
  if (typeof detection === 'object') return Boolean(detection.escalate);
  return Boolean(detection);
};

export const createBrowserCopilotHub = ({
  emit = null,
  savePlaybookFn = null,
  maxTimelineEntries = 30,
} = {}) => {
  let emitFn = typeof emit === 'function' ? emit : null;
  const activeHandoffs = new Map(); // handoffId -> { record, resolve }

  const safeEmit = (channel, payload) => {
    if (typeof emitFn !== 'function') return;
    try {
      emitFn(channel, payload);
    } catch {}
  };

  const timeline = createRunTimelineStore({
    maxEntries: maxTimelineEntries,
    emit: (channel, payload) => safeEmit(channel, payload),
    savePlaybookFn,
  });

  const setEmitter = (fn) => {
    emitFn = typeof fn === 'function' ? fn : null;
  };

  const serializeRecord = (record) => ({
    ...record,
    ...(record.preview ? { preview: { ...record.preview, bodyKeys: [...(record.preview.bodyKeys || [])] } } : {}),
  });

  const listActiveHandoffs = () => {
    const out = [];
    for (const entry of activeHandoffs.values()) {
      out.push(serializeRecord(entry.record));
    }
    return out;
  };

  const emitHandoffs = () => {
    safeEmit('browser:handoffState', { handoffs: listActiveHandoffs() });
  };

  const notifyPlaybooksChanged = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    safeEmit('browser:playbooksChanged', payload);
  };

  const VALID_ACTIONS_BY_KIND = Object.freeze({
    human_handoff: new Set(['resume', 'cancel']),
    mutation_approval: new Set(['approve', 'cancel']),
  });

  const resolveHandoff = (handoffId, action) => {
    const id = String(handoffId || '').trim();
    const normalizedAction = String(action || '').trim().toLowerCase();
    const entry = activeHandoffs.get(id);
    if (!entry) {
      return {
        ok: false,
        handoffId: id,
        action: normalizedAction,
        error: 'Handoff not found or already resolved.',
      };
    }
    const allowed = VALID_ACTIONS_BY_KIND[entry.record.kind];
    if (!allowed || !allowed.has(normalizedAction)) {
      return {
        ok: false,
        handoffId: id,
        action: normalizedAction,
        error: `Invalid action "${normalizedAction}" for ${entry.record.kind}.`,
      };
    }
    try {
      entry.cancelTimers?.();
    } catch {}
    activeHandoffs.delete(id);
    entry.record.status = normalizedAction === 'cancel' ? 'cancelled' : 'resolved';
    try {
      entry.resolve({ action: normalizedAction, manual: true });
    } catch {}
    emitHandoffs();
    return { ok: true, handoffId: id, action: normalizedAction };
  };

  const cancelMatchingHandoffs = (predicate) => {
    let count = 0;
    for (const [id, entry] of [...activeHandoffs.entries()]) {
      if (!predicate(entry.record)) continue;
      try {
        entry.cancelTimers?.();
      } catch {}
      activeHandoffs.delete(id);
      entry.record.status = 'cancelled';
      try {
        entry.resolve({ action: 'cancel', manual: false });
      } catch {}
      count += 1;
    }
    if (count > 0) emitHandoffs();
    return count;
  };

  const cancelHandoffsForTab = (tabId) => {
    const id = String(tabId || '').trim();
    if (!id) return 0;
    return cancelMatchingHandoffs((rec) => rec.tabId === id);
  };

  const cancelHandoffsForThread = (threadId) => {
    const id = String(threadId || '').trim();
    if (!id) return 0;
    return cancelMatchingHandoffs((rec) => rec.threadId === id);
  };

  const cancelAllHandoffs = () => cancelMatchingHandoffs(() => true);

  const watchForBarrierClearance = async ({
    threadId = null,
    tabId = null,
    backend = 'chrome',
    reason = '2fa',
    message = '',
    barrierUrl = '',
    initialBarrierDetected = undefined,
    inspectState,
    detectBarrier,
    pollMs = 200,
    timeoutMs = 120_000,
    signal,
  } = {}) => {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return { resumed: false, reason: 'aborted', elapsedMs: 0 };
    }

    const id = `handoff_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const normalizedReason = String(reason || '2fa').trim().toLowerCase();
    const scrubbedBarrierUrl = scrubUrl(barrierUrl);
    const scrubbedMessage = scrubText(message);
    const record = {
      id,
      kind: 'human_handoff',
      threadId: threadId ?? null,
      tabId: tabId ?? null,
      backend: String(backend || 'chrome'),
      reason: String(reason || '2fa'),
      message: scrubbedMessage,
      url: scrubbedBarrierUrl,
      startedAt,
      status: 'waiting',
    };

    const intervalMs = Math.max(20, Math.round(Number(pollMs) || 200));
    const maxWaitMs = Math.max(50, Math.round(Number(timeoutMs) || 120_000));

    let settled = false;
    let manualResolving = false;
    let pollTimer = null;
    let timeoutTimer = null;
    let onAbort = null;

    const clearTimers = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const resultPromise = new Promise((resolve) => {
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(outcome);
      };

      activeHandoffs.set(id, {
        record,
        cancelTimers: () => {
          manualResolving = true;
          clearTimers();
        },
        resolve: async ({ action }) => {
          manualResolving = true;
          clearTimers();
          if (action === 'cancel') {
            finish({ resumed: false, reason: 'cancelled', elapsedMs: Date.now() - startedAt });
            return;
          }
          let finalState = null;
          if (typeof inspectState === 'function') {
            try {
              finalState = await inspectState({ tabId });
            } catch {}
          }
          finish({
            resumed: true,
            reason: 'user_resumed',
            elapsedMs: Date.now() - startedAt,
            finalUrl: scrubUrl(finalState?.url || barrierUrl || ''),
            finalState,
          });
        },
      });

      emitHandoffs();

      timeoutTimer = setTimeout(() => {
        finish({ resumed: false, reason: 'timeout', elapsedMs: Date.now() - startedAt });
      }, maxWaitMs);
      timeoutTimer.unref?.();

      if (signal) {
        onAbort = () => {
          finish({ resumed: false, reason: 'aborted', elapsedMs: Date.now() - startedAt });
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      // NEVER auto-poll for destructive_confirmation — wait strictly for explicit user Resume/Cancel.
      const canAutoPoll =
        normalizedReason !== 'destructive_confirmation' &&
        typeof inspectState === 'function' &&
        typeof detectBarrier === 'function';

      if (canAutoPoll) {
        let cleanReads = 0;
        let checkedInitial = typeof initialBarrierDetected === 'boolean';
        let barrierDetectedOnInitial = initialBarrierDetected === true;
        let effectiveBarrierUrl = String(barrierUrl || '');

        const schedulePoll = () => {
          if (settled || manualResolving) return;
          pollTimer = setTimeout(async () => {
            pollTimer = null;
            if (settled || manualResolving) return;
            try {
              const state = await inspectState({ tabId });
              if (settled || manualResolving) return;
              if (isNonEmptyState(state)) {
                // Pause auto-resume while the user actively holds Take Over on the tab.
                if (state.controller === 'user') {
                  cleanReads = 0;
                  schedulePoll();
                  return;
                }
                if (!effectiveBarrierUrl && state.url) {
                  effectiveBarrierUrl = String(state.url);
                }
                const probeState = {
                  ...state,
                  snapshotText: state.snapshotText ?? state.outline ?? state.text ?? '',
                  isBuiltin: state.isBuiltin ?? backend !== 'chrome',
                };
                const barrier = await detectBarrier(probeState);
                if (settled || manualResolving) return;
                const activeNow = isBarrierActive(barrier);
                const navigatedAway = Boolean(
                  effectiveBarrierUrl && state.url && state.url !== effectiveBarrierUrl
                );

                if (!checkedInitial) {
                  checkedInitial = true;
                  if (activeNow) {
                    barrierDetectedOnInitial = true;
                    cleanReads = 0;
                  } else if (navigatedAway) {
                    // Already navigated away from barrier URL with no barrier active.
                    finish({
                      resumed: true,
                      reason: 'cleared',
                      elapsedMs: Date.now() - startedAt,
                      finalUrl: scrubUrl(state.url || ''),
                      finalState: state,
                    });
                    return;
                  } else {
                    // detectBarrier did NOT trigger on the initial page (e.g. visual CAPTCHA
                    // or Chrome auth_required): require real navigation away or manual Resume Now.
                    barrierDetectedOnInitial = false;
                    cleanReads = 0;
                  }
                } else if (!activeNow) {
                  if (navigatedAway) {
                    finish({
                      resumed: true,
                      reason: 'cleared',
                      elapsedMs: Date.now() - startedAt,
                      finalUrl: scrubUrl(state.url || ''),
                      finalState: state,
                    });
                    return;
                  }
                  if (barrierDetectedOnInitial) {
                    cleanReads += 1;
                    if (cleanReads >= 2) {
                      finish({
                        resumed: true,
                        reason: 'cleared',
                        elapsedMs: Date.now() - startedAt,
                        finalUrl: scrubUrl(state.url || ''),
                        finalState: state,
                      });
                      return;
                    }
                  }
                } else {
                  barrierDetectedOnInitial = true;
                  cleanReads = 0;
                }
              }
            } catch {
              // Ignore transient inspect errors while page navigates.
            }
            schedulePoll();
          }, intervalMs);
          pollTimer.unref?.();
        };
        schedulePoll();
      }
    });

    try {
      return await resultPromise;
    } finally {
      clearTimers();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      const existed = activeHandoffs.delete(id);
      if (existed) emitHandoffs();
    }
  };

  const requestMutationApproval = async ({
    threadId = null,
    tabId = null,
    backend = 'builtin',
    preview,
    timeoutMs = 120_000,
    signal,
  } = {}) => {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return { approved: false, reason: 'aborted', elapsedMs: 0 };
    }

    const safePreview =
      preview && typeof preview === 'object'
        ? {
            category: String(preview.category || 'settings_change'),
            riskLevel: String(preview.riskLevel || 'medium'),
            headline: scrubText(preview.headline || 'Approve browser mutation'),
            origin: scrubUrl(preview.origin || ''),
            url: scrubUrl(preview.url || ''),
            method: String(preview.method || ''),
            target: scrubText(preview.target || ''),
            itemCount: Number(preview.itemCount) || 1,
            bodyKeys: Array.isArray(preview.bodyKeys) ? preview.bodyKeys.map((k) => scrubText(k)) : [],
            details: scrubText(preview.details || ''),
          }
        : summarizeMutationBlastRadius({});

    const id = `approval_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record = {
      id,
      kind: 'mutation_approval',
      threadId: threadId ?? null,
      tabId: tabId ?? null,
      backend: String(backend || 'builtin'),
      reason: safePreview.category,
      message: safePreview.headline,
      url: safePreview.url,
      preview: safePreview,
      startedAt,
      status: 'waiting',
    };

    const maxWaitMs = Math.max(50, Math.round(Number(timeoutMs) || 120_000));
    let settled = false;
    let timeoutTimer = null;
    let onAbort = null;

    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const resultPromise = new Promise((resolve) => {
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve(outcome);
      };

      activeHandoffs.set(id, {
        record,
        cancelTimers: clearTimers,
        resolve: ({ action }) => {
          clearTimers();
          if (action === 'approve') {
            finish({ approved: true, reason: 'approved', elapsedMs: Date.now() - startedAt });
          } else {
            finish({ approved: false, reason: 'cancelled', elapsedMs: Date.now() - startedAt });
          }
        },
      });

      emitHandoffs();

      timeoutTimer = setTimeout(() => {
        finish({ approved: false, reason: 'timeout', elapsedMs: Date.now() - startedAt });
      }, maxWaitMs);
      timeoutTimer.unref?.();

      if (signal) {
        onAbort = () => {
          finish({ approved: false, reason: 'aborted', elapsedMs: Date.now() - startedAt });
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    try {
      return await resultPromise;
    } finally {
      clearTimers();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      const existed = activeHandoffs.delete(id);
      if (existed) emitHandoffs();
    }
  };

  return {
    activeHandoffs,
    listActiveHandoffs,
    emitHandoffs,
    notifyPlaybooksChanged,
    resolveHandoff,
    cancelHandoffsForTab,
    cancelHandoffsForThread,
    cancelAllHandoffs,
    watchForBarrierClearance,
    requestMutationApproval,
    setEmitter,
    timeline,
    recordRun: (...args) => timeline.recordRun(...args),
    listRuns: (...args) => timeline.listRuns(...args),
    getRun: (...args) => timeline.getRun(...args),
    promoteRunToPlaybook: (...args) => timeline.promoteRunToPlaybook(...args),
  };
};

const defaultCopilotHub = createBrowserCopilotHub();

export const configureBrowserCopilotEmitter = (emitFn) => {
  defaultCopilotHub.setEmitter(emitFn);
};

export const getBrowserCopilotHub = () => defaultCopilotHub;
