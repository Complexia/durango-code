import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// agy reports an upstream API failure (quota, rate limit, a model the plan
// lacks, a 5xx) as a chat message and a clean `end_turn`. Its per-session
// database ends that turn with an error step, so after the prompt resolves
// the driver reads the steps the prompt added, read-only, and fails the turn
// when the last one is an error. Same approach and patterns as T3 Code's
// apps/server/src/provider/acp/AntigravityTurnOutcome.ts. Verified on agy
// 1.5.14: ~/.gemini/antigravity-cli/conversations/<sessionId>.db, table
// `steps (idx, step_type, step_payload, …)`.

const ERROR_STEP_TYPE = 17; // CORTEX_STEP_TYPE_ERROR_MESSAGE
const PLANNER_RESPONSE_STEP_TYPE = 15; // the model answered within this turn
const PAYLOAD_BYTES = 16384;

const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const PREPAID_WALLET_EMPTY =
  /\breason:(?:(?:INSUFFICIENT|EMPTY|DEPLETED|EXHAUSTED)_PREPAID(?:_[A-Z_]+)?|PREPAID_(?:[A-Z_]+_)?(?:INSUFFICIENT|EMPTY|DEPLETED|EXHAUSTED))\b|prepaid\s+(?:balance\s+(?:is\s+)?insufficient|wallet\s+(?:is\s+)?empty|credits?\s+(?:are\s+)?(?:depleted|exhausted|insufficient))|insufficient\s+prepaid\s+(?:balance|credits?)|empty\s+prepaid\s+wallet/i;
const ROLLING_5H_LIMIT =
  /\b(?:reason:[A-Z0-9_]*?(?:FIVE_HOUR|ROLLING_5H|5H)_(?:(?:USAGE|WINDOW)_)?(?:LIMIT|QUOTA|CAP)[A-Z0-9_]*|(?:FIVE_HOUR|ROLLING_5H|5H)_(?:(?:USAGE|WINDOW)_)?(?:LIMIT|QUOTA|CAP)(?:_[A-Z0-9_]+)?|rolling[- ]+(?:5|five)[- ]?h(?:our)?\s+(?:(?:usage|window)\s+)?(?:limit|quota|cap)|(?:5|five)[- ]?hour\s+(?:(?:usage|window)\s+)?(?:limit|quota|cap)|5h\s+(?:(?:usage|window)\s+)?(?:limit|quota|cap))\b/i;
const FIVE_HOUR_MENTION =
  /\b(?:(?:5|five)[- ]?hour|5h\s+(?:usage|window|limit|quota|cap)|rolling[- _]?(?:5|five)[- _]?h(?:our)?|FIVE_HOUR|ROLLING_5H)\b/i;
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b/;
const HTTP_403_MARKER = /\b(?:HTTP\s+403|403\s+Forbidden|code[:\s]+403|status[:\s]+403)\b/i;
const PERMISSION_DENIED_403 = /\bPERMISSION_DENIED\b[\s\S]*\b403\b|\b403\b[\s\S]*\bPERMISSION_DENIED\b/;
const ACCOUNT_NOTICE_403 =
  /\b(?:reason:(?:ACCOUNT_(?:SUSPENDED|DISABLED|RESTRICTED|TERMINATED|LOCKED)|(?:TOS|TERMS_OF_SERVICE)_VIOLATION|BILLING_(?:ACCOUNT_)?(?:DISABLED|SUSPENDED|DELINQUENT|REQUIRED)|VALIDATION_REQUIRED)|ACCOUNT_SUSPENDED|TOS_VIOLATION|TERMS_OF_SERVICE_VIOLATION|BILLING_DISABLED|BILLING_ACCOUNT_DISABLED|VALIDATION_REQUIRED)\b|(?:account\s+(?:has\s+been\s+|is\s+)?(?:suspended|disabled|restricted|terminated|locked)|verify\s+your\s+account\s+to\s+continue|violat(?:ed|ing|ion\s+of)\s+(?:the\s+|our\s+)?(?:terms\s+of\s+service|tos|acceptable\s+use)|terms\s+of\s+service\s+(?:violation|suspension|notice)|billing\s+(?:account\s+)?(?:has\s+been\s+|is\s+)?(?:disabled|suspended|delinquent|required|issue))/i;
const VERIFY_ACTION_HINT =
  /\b(?:verify(?:\s+your)?\s+account|verification\s+required|validation_required)\b|accounts\.google\.com\/v3\/signin/i;
const APPEAL_ACTION_HINT =
  /\b(?:appeal|suspend(?:ed|ing)?|suspension|violat(?:e|ed|ing|ion)|terms\s+of\s+service|tos|policy|abuse|restrict(?:ed|ion)|disabled\s+account|account\s+disabled)\b/i;
const BILLING_ACTION_HINT = /\b(?:billing|credits?|payment|invoice|subscription|plan|wallet|delinquent)\b/i;
const VALIDATION_URL_FIELD = /\bvalidation_url["']?\s*[:=]\s*["']?(https:\/\/[^\s<>"'`\x00-\x1f\x7f\],}]+)/i;
const HTTPS_URL_CANDIDATE = /https:\/\/[^\s<>"'`\x00-\x1f\x7f\\]+/gi;
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const UNKNOWN_MODEL_CATALOG_ERROR =
  /\bunknown model key\b[^\n]*\bmodel not found\b|\bunknown model(?:\s+id)?:/i;
const TRANSIENT_NOT_FOUND_ENTITY = /^requested entity was not found\.?$/i;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s,\]]+)/;
const RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s,\]]|$)/;
const RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s,\]]|$)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const DURATION_UNIT_MS = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };
const TRANSIENT_STATUSES = new Set(['UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED', 'ABORTED']);

const SESSION_ID = /^[\w-]+$/;

export const antigravityConversationsDir = () =>
  path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');

const isSafeSegment = (segment) =>
  typeof segment === 'string' &&
  segment.length > 0 &&
  segment !== '.' &&
  segment !== '..' &&
  !segment.includes('/') &&
  !segment.includes('\\') &&
  !segment.includes('\0');

// Walks every managed component under `os.homedir()` using lstat + realpath so
// a symlinked `.gemini`, `antigravity-cli`, `conversations`, or `<id>.db` is
// never followed. `os.homedir()` itself is canonicalized first so temp homes
// under macOS `/var/folders` (`/var` -> `/private/var`) remain valid.
const resolveSafeSessionDb = (sessionId) => {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  let realHome;
  try {
    realHome = fs.realpathSync(os.homedir());
  } catch {
    return null;
  }
  const segments = ['.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`];
  let current = realHome;
  let stat = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!isSafeSegment(segment)) return null;
    current = path.join(current, segment);
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLeaf = index === segments.length - 1;
    if (isLeaf ? !stat.isFile() : !stat.isDirectory()) return null;
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(current);
  } catch {
    return null;
  }
  if (realTarget !== current) return null;
  return { path: realTarget, stat };
};

const matchesDbIdentity = (stat, identity) => {
  if (!identity) return true;
  if (typeof identity !== 'object') return false;
  return stat.dev === identity.dev && stat.ino === identity.ino;
};

/**
 * Snapshots the session DB's filesystem identity (`dev`, `ino`) after
 * symlink-safe validation, or null if the DB does not exist or fails checks.
 */
export const antigravitySnapshotDbIdentity = (sessionId) => {
  const resolved = resolveSafeSessionDb(sessionId);
  if (!resolved) return null;
  return { dev: resolved.stat.dev, ino: resolved.stat.ino };
};

let sqliteModule;
const openReadOnly = async (sessionId, identity = null) => {
  if (sqliteModule === undefined) {
    try {
      sqliteModule = await import('node:sqlite');
    } catch {
      sqliteModule = null;
    }
  }
  if (!sqliteModule) return null;
  const resolved = resolveSafeSessionDb(sessionId);
  if (!resolved || !matchesDbIdentity(resolved.stat, identity)) return null;
  let database = null;
  try {
    database = new sqliteModule.DatabaseSync(resolved.path, { readOnly: true });
    // Re-verify after opening to narrow TOCTOU replacement windows.
    const afterStat = fs.lstatSync(resolved.path);
    if (
      afterStat.isSymbolicLink() ||
      !afterStat.isFile() ||
      afterStat.dev !== resolved.stat.dev ||
      afterStat.ino !== resolved.stat.ino ||
      !matchesDbIdentity(afterStat, identity)
    ) {
      database.close();
      return null;
    }
    database.exec('PRAGMA busy_timeout = 100');
    const hasSteps = database
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
      .get();
    if (!hasSteps) {
      database.close();
      return null;
    }
    return database;
  } catch {
    try {
      database?.close();
    } catch {}
    return null;
  }
};

/** The session's last step index before a prompt (-1: none yet, or no database). */
export const antigravityStepCursor = async (sessionId) => {
  const database = await openReadOnly(sessionId);
  if (!database) return -1;
  try {
    const row = database.prepare('SELECT max(idx) AS idx FROM steps').get();
    return typeof row?.idx === 'number' ? row.idx : -1;
  } catch {
    return -1;
  } finally {
    database.close();
  }
};

// agy's CortexStepStatus (numbers from agy 1.5.14's protobuf descriptor).
// agy updates a step's status in place: a backgrounded command's step stays
// RUNNING until the command exits, and a step that needs a person (an
// approval nobody can give) stays WAITING.
const ACTIVE_STEP_STATUSES = [
  1, // PENDING
  2, // RUNNING
  11, // QUEUED
];
const GENERATING_STEP_STATUS = 8;
const WAITING_STEP_STATUS = 9;

/**
 * What agy still has in flight in a conversation, from its own step
 * statuses: counts of the steps after `cursor` that are running (commands,
 * tools), generating (a model step) or waiting on a person. null when the
 * database can't be read. A cursor taken when the process started leaves out
 * steps an earlier, killed process left RUNNING.
 */
export const antigravityConversationWork = async (sessionId, cursor = -1, identity = null) => {
  const database = await openReadOnly(sessionId, identity);
  if (!database) return null;
  try {
    const row = database
      .prepare(
        `SELECT
           coalesce(sum(status IN (${ACTIVE_STEP_STATUSES.join(', ')})), 0) AS running,
           coalesce(sum(status = ?), 0) AS generating,
           coalesce(sum(status = ?), 0) AS waiting
         FROM steps WHERE idx > ?`
      )
      .get(GENERATING_STEP_STATUS, WAITING_STEP_STATUS, cursor);
    return {
      running: Number(row?.running ?? 0),
      generating: Number(row?.generating ?? 0),
      waiting: Number(row?.waiting ?? 0),
    };
  } catch {
    return null;
  } finally {
    database.close();
  }
};

const resetAtFrom = (text, now) => {
  const stamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (stamp) {
    const time = Date.parse(stamp);
    if (Number.isFinite(time)) return time;
  }
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1];
  if (!delay) return null;
  let ms = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) ms += Number(amount) * DURATION_UNIT_MS[unit];
  return ms > 0 ? now + ms : null;
};

const resetSuffix = (resetAt) =>
  resetAt
    ? ` It resets ${new Date(resetAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`
    : '';

const cleanStatus = (rawStatus) => String(rawStatus || '').replace(/[\x00-\x1f].*$/, '').trim();

const stripTrailingUrlPunctuation = (raw) => {
  let candidate = raw;
  while (candidate.length > 8) {
    const last = candidate[candidate.length - 1];
    if (/[.,;:!?'"`>}\]]/.test(last)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (candidate.match(/\(/g) || []).length;
      const closes = (candidate.match(/\)/g) || []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return candidate;
};

const parseSafeHttpsUrl = (raw) => {
  const normalized = String(raw ?? '')
    .trim()
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&');
  if (!normalized || !/^https:\/\//i.test(normalized)) return null;
  const candidate = stripTrailingUrlPunctuation(normalized);
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return null;
};

const isGenericSupportHelpUrl = (href) => {
  try {
    const parsed = new URL(href);
    return parsed.hostname === 'support.google.com' && !APPEAL_ACTION_HINT.test(parsed.pathname + parsed.search);
  } catch {
    return false;
  }
};

const sanitizeActionLabel = (raw) => {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned && cleaned.length <= 48 ? cleaned : null;
};

const extractSafeHttpsUrls = (text) => {
  const normalized = String(text ?? '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&');
  const urls = [];
  for (const match of normalized.matchAll(HTTPS_URL_CANDIDATE)) {
    const index = match.index ?? 0;
    if (index > 0 && /[A-Za-z0-9_+-]/.test(normalized[index - 1])) continue;
    if (/(?:javascript|data|vbscript|file):$/i.test(normalized.slice(0, index))) continue;
    const safeUrl = parseSafeHttpsUrl(match[0]);
    if (safeUrl) urls.push(safeUrl);
  }
  return urls;
};

const tryExtractJsonErrorPayload = (source) => {
  const text = String(source ?? '');
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const start = text.indexOf('{', searchFrom);
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end !== -1) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        const nested = parsed?.error?.message ?? parsed?.message;
        const details = Array.isArray(parsed?.error?.details)
          ? parsed.error.details
          : Array.isArray(parsed?.details)
            ? parsed.details
            : [];
        if ((typeof nested === 'string' && nested.trim()) || details.length > 0) {
          return {
            message: typeof nested === 'string' && nested.trim() ? nested.trim() : null,
            details,
          };
        }
      } catch {
        // Not valid JSON; keep scanning for the next object.
      }
    }
    searchFrom = start + 1;
  }
  return null;
};

const extractStructuredHttp403Action = (details) => {
  if (!Array.isArray(details) || details.length === 0) return null;
  const candidates = [];
  const pushCandidate = (rawUrl, rawLabel, priority) => {
    const actionUrl = parseSafeHttpsUrl(rawUrl);
    if (!actionUrl) return;
    candidates.push({
      actionUrl,
      actionLabel: sanitizeActionLabel(rawLabel),
      priority,
      order: candidates.length,
    });
  };

  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    const metadata = detail.metadata && typeof detail.metadata === 'object' ? detail.metadata : null;
    if (metadata) {
      if (metadata.validation_url) {
        pushCandidate(metadata.validation_url, metadata.validation_url_link_text || 'Verify your account', 100);
      }
      if (metadata.appeal_url) {
        pushCandidate(metadata.appeal_url, metadata.appeal_url_link_text || 'Review & appeal', 90);
      }
      if (metadata.billing_url) {
        pushCandidate(metadata.billing_url, metadata.billing_url_link_text || 'Manage billing', 85);
      }
      if (metadata.validation_learn_more_url) {
        pushCandidate(metadata.validation_learn_more_url, metadata.validation_learn_more_link_text || 'Learn more', 20);
      }
    }
    if (Array.isArray(detail.links)) {
      for (const link of detail.links) {
        if (!link || typeof link !== 'object') continue;
        const safeUrl = parseSafeHttpsUrl(link.url);
        if (!safeUrl) continue;
        const desc = sanitizeActionLabel(link.description);
        const context = `${safeUrl} ${desc || ''}`;
        let priority = 15;
        let fallbackLabel = 'Learn more';
        if (VERIFY_ACTION_HINT.test(context) && !isGenericSupportHelpUrl(safeUrl)) {
          priority = 95;
          fallbackLabel = 'Verify your account';
        } else if (APPEAL_ACTION_HINT.test(context)) {
          priority = 88;
          fallbackLabel = 'Review & appeal';
        } else if (BILLING_ACTION_HINT.test(context)) {
          priority = 82;
          fallbackLabel = 'Manage billing';
        } else if (!isGenericSupportHelpUrl(safeUrl) && !/^learn\s+more$/i.test(desc || '')) {
          priority = 50;
        }
        pushCandidate(safeUrl, desc || fallbackLabel, priority);
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.priority - a.priority || a.order - b.order);
  return {
    actionUrl: candidates[0].actionUrl,
    actionLabel: candidates[0].actionLabel || 'Learn more',
  };
};

const stripPrefixedBracketBlocks = (text, prefixes) => {
  const source = String(text ?? '');
  let result = '';
  let index = 0;
  while (index < source.length) {
    if (source[index] === '[') {
      const rest = source.slice(index + 1);
      if (prefixes.some((prefix) => rest.startsWith(prefix))) {
        let depth = 1;
        let cursor = index + 1;
        while (cursor < source.length && depth > 0) {
          if (source[cursor] === '[') depth += 1;
          else if (source[cursor] === ']') depth -= 1;
          cursor += 1;
        }
        result += ' ';
        index = cursor;
        continue;
      }
    }
    result += source[index];
    index += 1;
  }
  return result;
};

const stripNoiseFromErrorText = (raw) => {
  let cleaned = String(raw ?? '');
  cleaned = cleaned.replace(
    /(?:\r?\n|\s+)(?:goroutine\s+\d+\b[\s\S]*|Traceback\s+\(most recent call last\)[\s\S]*|at\s+\S+\s+\([^)]+:\d+:\d+\)[\s\S]*)$/i,
    ''
  );
  cleaned = stripPrefixedBracketBlocks(cleaned, ['type.googleapis.com/', 'google.rpc.']);
  cleaned = cleaned.replace(/\b(?:reason|domain|metadata):[^\s,\]]+/g, ' ');
  cleaned = cleaned.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD]+/g, ' ');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  cleaned = cleaned.replace(/^[,;:\-\]]+\s*/, '').replace(/\s*[[\]]+$/, '').trim();
  return cleaned;
};

const formatHttp403Notice = (value, apiError) => {
  const apiMessage = apiError ? String(apiError[2] || '').trim() : '';
  const jsonPayload = tryExtractJsonErrorPayload(apiMessage) ?? tryExtractJsonErrorPayload(value);
  const fromJson = jsonPayload?.message ?? null;
  const rawCandidate = fromJson ?? (apiMessage || value);
  const cleaned = stripNoiseFromErrorText(rawCandidate);
  const message =
    cleaned && !/^(?:PERMISSION_DENIED|403|HTTP\s+403)$/i.test(cleaned)
      ? cleaned
      : apiMessage && !apiMessage.startsWith('{')
        ? stripNoiseFromErrorText(apiMessage) || 'Antigravity denied this request (HTTP 403).'
        : 'Antigravity denied this request (HTTP 403).';

  const structuredAction = extractStructuredHttp403Action(jsonPayload?.details);
  let actionUrl = structuredAction?.actionUrl ?? null;
  let actionLabel = structuredAction?.actionLabel;

  if (!actionUrl) {
    const rawValidationMatch = VALIDATION_URL_FIELD.exec(value);
    const rawValidationUrl = rawValidationMatch ? parseSafeHttpsUrl(rawValidationMatch[1]) : null;
    if (rawValidationUrl) {
      actionUrl = rawValidationUrl;
      actionLabel = 'Verify your account';
    }
  }

  if (!actionUrl) {
    const candidateUrls = extractSafeHttpsUrls(fromJson || apiMessage);
    const fallbackUrls = candidateUrls.length > 0 ? candidateUrls : extractSafeHttpsUrls(value);
    actionUrl = fallbackUrls.find((href) => !isGenericSupportHelpUrl(href)) ?? fallbackUrls[0] ?? null;
  }

  if (actionUrl && !actionLabel) {
    const context = `${actionUrl} ${message} ${value}`;
    if (VERIFY_ACTION_HINT.test(actionUrl) || (VERIFY_ACTION_HINT.test(context) && !isGenericSupportHelpUrl(actionUrl))) {
      actionLabel = 'Verify your account';
    } else if (APPEAL_ACTION_HINT.test(context)) {
      actionLabel = 'Review & appeal';
    } else if (BILLING_ACTION_HINT.test(context)) {
      actionLabel = 'Manage billing';
    } else {
      actionLabel = 'Learn more';
    }
  }

  return {
    message,
    brokenSession: false,
    retryable: false,
    code: 'http-403',
    ...(actionUrl ? { actionUrl, actionLabel } : {}),
  };
};

/**
 * The turn's failure from its error step's text:
 * `{ message, brokenSession, retryable, resumeWith?, code?, suggestModelSwitch?, actionUrl?, actionLabel? }`,
 * or null when the text shows no error. `brokenSession` means every later
 * prompt to this native session would fail the same way.
 */
export const antigravityFailureFromErrorText = (text, { stopReason, reachedModel = false, now = Date.now() } = {}) => {
  const value = String(text ?? '');
  if (!value && stopReason !== 'refusal') return null;
  const apiError = API_ERROR.exec(value) ?? (() => {
    const match = STATUS_ERROR.exec(value);
    return match ? [match[0], match[2], match[3], match[1]] : null;
  })();
  if (PREPAID_WALLET_EMPTY.test(value)) {
    return {
      message:
        "Your organization's Antigravity prepaid balance is insufficient. Contact your administrator to add funds.",
      brokenSession: false,
      retryable: false,
    };
  }
  const isRolling5hLimit =
    ROLLING_5H_LIMIT.test(value) ||
    ((stopReason === 'refusal' || QUOTA_EXHAUSTED.test(value) || /\b(?:429|RESOURCE_EXHAUSTED)\b/i.test(value)) &&
      FIVE_HOUR_MENTION.test(value));
  if (isRolling5hLimit) {
    return {
      message: `5-hour usage limit reached for this Antigravity model.${resetSuffix(resetAtFrom(value, now))} Select another model to keep working.`,
      brokenSession: false,
      retryable: false,
      code: 'rolling-5h-limit',
      suggestModelSwitch: true,
    };
  }
  if (QUOTA_EXHAUSTED.test(value)) {
    return {
      message: `You have reached your Antigravity quota for this period.${resetSuffix(resetAtFrom(value, now))} Check \`/usage\` in \`agy\` or the Antigravity app.`,
      brokenSession: false,
      retryable: false,
    };
  }
  if (INVALID_THINKING_SIGNATURE.test(value)) {
    return {
      message:
        "Antigravity's saved conversation can no longer be sent to the model. Send your message again: Durango Code starts a fresh Antigravity session for it.",
      brokenSession: true,
      retryable: false,
    };
  }
  if (UNKNOWN_MODEL_CATALOG_ERROR.test(value)) {
    return {
      message: 'Antigravity temporarily lost this model from its catalog.',
      brokenSession: false,
      retryable: true,
      recycleProcess: true,
      code: 'unknown-model',
      ...(reachedModel ? { resumeWith: 'continue' } : {}),
    };
  }
  const isHttp403 =
    (apiError && apiError[1] === '403') ||
    HTTP_403_MARKER.test(value) ||
    PERMISSION_DENIED_403.test(value) ||
    ACCOUNT_NOTICE_403.test(value);
  if (isHttp403) {
    return formatHttp403Notice(value, apiError);
  }
  if (stopReason === 'refusal') {
    return {
      message: `You have reached your Antigravity quota for this period.${resetSuffix(resetAtFrom(value, now))} Check \`/usage\` in \`agy\` or the Antigravity app.`,
      brokenSession: false,
      retryable: false,
    };
  }
  if (!apiError) {
    return {
      message: 'Antigravity stopped this turn because of an error.',
      brokenSession: false,
      retryable: false,
    };
  }
  const [, httpStatus, rawMessage, rawStatus] = apiError;
  const message = String(rawMessage || '').trim();
  const status = cleanStatus(rawStatus);
  const rateLimited = httpStatus === '429' || status === 'RESOURCE_EXHAUSTED';
  if (rateLimited) {
    return {
      message: `Antigravity is rate limited: ${message || status}.${resetSuffix(resetAtFrom(value, now))}`,
      brokenSession: false,
      retryable: false,
    };
  }
  if (httpStatus === '404' && !reachedModel) {
    if (TRANSIENT_NOT_FOUND_ENTITY.test(message)) {
      return {
        message: `Antigravity: ${message} (${status}, HTTP 404).`,
        brokenSession: false,
        retryable: true,
        resumeWith: 'retry',
      };
    }
    return {
      message: `Antigravity can't use this model: ${message || status}. Pick another Antigravity model.`,
      brokenSession: false,
      retryable: false,
    };
  }
  if (httpStatus === '404' && reachedModel) {
    return {
      message: `Antigravity: ${message || status} (${status}, HTTP 404).`,
      brokenSession: false,
      retryable: true,
      resumeWith: 'continue',
    };
  }
  const numericStatus = Number(httpStatus);
  const retryable =
    numericStatus === 408 ||
    (numericStatus >= 500 && numericStatus < 600) ||
    TRANSIENT_STATUSES.has(status);
  return {
    message: `Antigravity: ${message || status} (${status}, HTTP ${httpStatus}).`,
    brokenSession: false,
    retryable,
  };
};

/** Reads the steps after `cursor`; null when the turn ended cleanly. */
export const antigravityTurnFailure = async (sessionId, cursor, stopReason, identity = null) => {
  const database = await openReadOnly(sessionId, identity);
  if (!database) return stopReason === 'refusal' ? antigravityFailureFromErrorText('', { stopReason }) : null;
  try {
    const last = database
      .prepare(
        'SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1'
      )
      .get(PAYLOAD_BYTES, cursor);
    const reachedModel = Boolean(
      database.prepare('SELECT 1 AS ok FROM steps WHERE idx > ? AND step_type = ? LIMIT 1').get(cursor, PLANNER_RESPONSE_STEP_TYPE)
    );
    const errorText =
      last?.type === ERROR_STEP_TYPE && last.payload
        ? new TextDecoder().decode(last.payload instanceof Uint8Array ? last.payload : Buffer.from(last.payload))
        : null;
    if (errorText === null && stopReason !== 'refusal') return null;
    return antigravityFailureFromErrorText(errorText ?? '', { stopReason, reachedModel });
  } catch {
    return null;
  } finally {
    database.close();
  }
};
