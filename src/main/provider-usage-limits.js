// Plan limits read live from the providers' own quota endpoints or CLIs, with
// the sign-in their CLI already stored (Settings → Usage). Claude Code and
// Codex query their endpoints directly (keeping local fallbacks from SDK
// rate_limit_event messages in usage-limits.js and Codex session logs in
// usage-stats.js). Grok Build queries `grok usage --json` (which handles both
// unified Cursor logins and automatic token refresh) and falls back to x.ai's
// billing endpoint on older/shell-route installs.
//
// Antigravity queries its official CLI probe (`agy usage --json`). Durango
// never reads agy's OAuth token/keyring or calls Google's internal Cloud Code
// endpoints directly; `agy` itself handles authentication and quota retrieval,
// while token history comes from agy's local session files (usage-stats.js).

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveCommandPath } from './shell-env.js';
import { execResolvedCli } from './provider-cli.js';

const REQUEST_TIMEOUT_MS = 10_000;
const GROK_CLI_TIMEOUT_MS = 20_000;
const ANTIGRAVITY_CLI_TIMEOUT_MS = 20_000;
const CACHE_MS = 60_000;
// Background bot quota probes must not cold-boot `agy usage --json` every few
// minutes 24/7: refresh gently when healthy, faster when near quota or right
// after a reset window elapses, and back off when Google asks for verification
// or the account is signed out.
export const ANTIGRAVITY_BACKGROUND_HEALTHY_CACHE_MS = 60 * 60_000;
export const ANTIGRAVITY_BACKGROUND_NEAR_LIMIT_CACHE_MS = 15 * 60_000;
export const ANTIGRAVITY_BACKGROUND_MIN_RESET_CACHE_MS = 5 * 60_000;
export const ANTIGRAVITY_BACKGROUND_ERROR_CACHE_MS = 30 * 60_000;
export const ANTIGRAVITY_VERIFICATION_BACKOFF_MS = 2 * 60 * 60_000;
export const ANTIGRAVITY_INTERACTIVE_VERIFICATION_CACHE_MS = 15 * 60_000;
const ANTIGRAVITY_NEAR_LIMIT_PERCENT = 80;

const execCommand = async (command, args, timeoutMs = 8000) => {
  try {
    const { stdout, stderr } = await execResolvedCli(command, args, {
      timeout: timeoutMs,
      maxBuffer: 1 << 20,
    });
    return {
      ok: true,
      stdout: String(stdout || '').trim(),
      stderr: String(stderr || '').trim(),
      error: null,
      timedOut: false,
    };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || '').trim(),
      stderr: String(error?.stderr || '').trim(),
      error,
      timedOut: Boolean(error && (error.timedOut || error.killed || error.code === 'ETIMEDOUT')),
    };
  }
};

const execText = async (command, args, timeoutMs = 8000) => {
  const result = await execCommand(command, args, timeoutMs);
  return result.ok ? result.stdout : null;
};

const fetchJson = async (url, init) => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, ok: response.ok, body };
};

const clampPercent = (value) => Math.min(100, Math.max(0, value));
const isoTime = (value) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
};

// --- Claude Code -------------------------------------------------------------

const titleCase = (value) => {
  const text = String(value || '').trim();
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : null;
};

const claudeCredentialsPath = () =>
  path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')), '.credentials.json');

const readClaudeToken = async () => {
  let raw = null;
  if (process.platform === 'darwin') {
    raw = await execText('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
  }
  if (!raw) {
    try {
      raw = await fs.readFile(claudeCredentialsPath(), 'utf8');
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const oauth = parsed?.claudeAiOauth ?? parsed;
    if (typeof oauth?.accessToken !== 'string' || !oauth.accessToken) return null;
    const rawExpiry = Number(oauth.expiresAt);
    const expiresAt = Number.isFinite(rawExpiry) && rawExpiry > 0 ? (rawExpiry < 1e12 ? rawExpiry * 1000 : rawExpiry) : null;
    return {
      accessToken: oauth.accessToken,
      expiresAt,
      plan: titleCase(oauth.subscriptionType),
    };
  } catch {
    return null;
  }
};

const CLAUDE_OAUTH_WINDOWS = [
  ['five_hour', '5-hour session', 300],
  ['seven_day', 'Weekly · all models', 10080],
  ['seven_day_opus', 'Weekly · Opus', 10080],
  ['seven_day_sonnet', 'Weekly · Sonnet', 10080],
  ['seven_day_cowork', 'Weekly · Cowork', 10080],
];

/** /api/oauth/usage → normalized rate-limit windows (5-hour, weekly, scoped model limits, extra usage). */
export const claudeWindowsFromOAuthUsage = (body) => {
  if (!body || typeof body !== 'object') return [];
  const windows = [];
  const seenIds = new Set();
  const seenModels = new Set();
  for (const [key, label, windowMinutes] of CLAUDE_OAUTH_WINDOWS) {
    const entry = body[key];
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) continue;
    windows.push({
      id: key,
      label,
      usedPercent: clampPercent(entry.utilization),
      resetsAt: isoTime(entry.resets_at),
      windowMinutes,
    });
    seenIds.add(key);
    if (key === 'seven_day_opus') seenModels.add('opus');
    if (key === 'seven_day_sonnet') seenModels.add('sonnet');
  }
  for (const limit of Array.isArray(body.limits) ? body.limits : []) {
    if (!limit || typeof limit !== 'object') continue;
    if (typeof limit.percent !== 'number' || !Number.isFinite(limit.percent)) continue;
    if ((limit.kind === 'five_hour' || limit.group === '5h' || limit.group === 'session') && !seenIds.has('five_hour')) {
      windows.unshift({
        id: 'five_hour',
        label: '5-hour session',
        usedPercent: clampPercent(limit.percent),
        resetsAt: isoTime(limit.resets_at),
        windowMinutes: 300,
      });
      seenIds.add('five_hour');
      continue;
    }
    if (limit.kind === 'weekly_all' && !seenIds.has('seven_day')) {
      windows.push({
        id: 'seven_day',
        label: 'Weekly · all models',
        usedPercent: clampPercent(limit.percent),
        resetsAt: isoTime(limit.resets_at),
        windowMinutes: 10080,
      });
      seenIds.add('seven_day');
      continue;
    }
    const scopedName = typeof limit.scope?.model?.display_name === 'string' ? limit.scope.model.display_name.trim() : '';
    if (scopedName && !seenModels.has(scopedName.toLowerCase())) {
      const id = `weekly_${scopedName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      if (!seenIds.has(id)) {
        windows.push({
          id,
          label: `Weekly · ${scopedName}`,
          usedPercent: clampPercent(limit.percent),
          resetsAt: isoTime(limit.resets_at),
          windowMinutes: limit.group === '5h' ? 300 : 10080,
        });
        seenIds.add(id);
        seenModels.add(scopedName.toLowerCase());
      }
    }
  }
  if (body.extra_usage?.is_enabled && typeof body.extra_usage.utilization === 'number' && Number.isFinite(body.extra_usage.utilization)) {
    windows.push({
      id: 'extra_usage',
      label: 'Extra usage',
      usedPercent: clampPercent(body.extra_usage.utilization),
      resetsAt: null,
      windowMinutes: null,
    });
  }
  return windows;
};

const claudeExtraUsageNote = (body) => {
  const extra = body?.extra_usage;
  const spend = body?.spend;
  if (extra?.is_enabled) {
    const currency = extra.currency || 'USD';
    const scale = 10 ** (Number.isFinite(Number(extra.decimal_places)) ? Number(extra.decimal_places) : 2);
    const fmt = (minor) =>
      typeof minor === 'number' && Number.isFinite(minor)
        ? (minor / scale).toLocaleString('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : null;
    const used = fmt(extra.used_credits);
    const limit = fmt(extra.monthly_limit);
    if (used && limit) return `Extra usage: ${used} of ${limit}`;
    if (used) return `Extra usage: ${used} used`;
    return 'Extra usage enabled';
  }
  if (spend?.enabled && typeof spend.used?.amount_minor === 'number') {
    const scale = 10 ** (Number.isFinite(Number(spend.used.exponent)) ? Number(spend.used.exponent) : 2);
    const used = (spend.used.amount_minor / scale).toLocaleString('en-US', {
      style: 'currency',
      currency: spend.used.currency || 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return `Extra usage: ${used} used`;
  }
  return null;
};

export const readClaudeLimits = async () => {
  const token = await readClaudeToken();
  if (!token) {
    if (process.env.ANTHROPIC_API_KEY) {
      return { status: 'unavailable', detail: 'Claude Code uses an API key here (ANTHROPIC_API_KEY), which has no plan limits.' };
    }
    return { status: 'signed-out', detail: 'Sign in to Claude Code to see live plan limits.' };
  }
  if (token.expiresAt && token.expiresAt <= Date.now() + 60_000) {
    return { status: 'expired', detail: "Claude Code's sign-in token has expired. Run a Claude turn to renew it, then refresh." };
  }
  try {
    const response = await fetchJson('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-code/2.1.0',
      },
    });
    if (response.status === 401) {
      return { status: 'expired', detail: "Claude Code's sign-in has expired. Run a Claude turn to renew it, then refresh." };
    }
    if (!response.ok) {
      const message = typeof response.body?.error === 'string' ? response.body.error : response.body?.error?.message;
      return { status: 'error', detail: message || `HTTP ${response.status}` };
    }
    const windows = claudeWindowsFromOAuthUsage(response.body);
    const extra = claudeExtraUsageNote(response.body);
    return {
      status: 'ok',
      windows,
      ...(token.plan ? { plan: token.plan } : {}),
      ...(extra ? { extra } : {}),
    };
  } catch (error) {
    return { status: 'error', detail: error?.message || String(error) };
  }
};

// --- Grok --------------------------------------------------------------------

const GROK_AUTH_KEYS = ['https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828', 'https://accounts.x.ai/sign-in'];
const GROK_CURSOR_AUTH_KEY = 'cursor::session';
const GROK_EXPIRED_DETAIL = "Grok's sign-in has expired. Re-authenticate Grok in Settings → Providers, then refresh.";

const formatUsdCents = (cents) =>
  typeof cents === 'number' && Number.isFinite(cents)
    ? (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : null;

const grokExtraFromPayAsYouGo = (payAsYouGo) => {
  if (!payAsYouGo || typeof payAsYouGo !== 'object') return null;
  const mode = String(payAsYouGo.mode || '').trim();
  const used = formatUsdCents(payAsYouGo.usedCents);
  const limit = formatUsdCents(payAsYouGo.limitCents);
  if (mode === 'limited') {
    if (used && limit) return `Pay-as-you-go: ${used} of ${limit}`;
    if (used) return `Pay-as-you-go: ${used} used`;
    return 'Pay-as-you-go enabled';
  }
  if (mode === 'unlimited') {
    if (used && payAsYouGo.usedCents > 0) return `Pay-as-you-go: ${used} used (unlimited)`;
    return 'Pay-as-you-go: unlimited';
  }
  if (mode === 'noPersonalLimit') {
    if (used && payAsYouGo.usedCents > 0) return `Pay-as-you-go: ${used} used`;
    return 'Pay-as-you-go enabled';
  }
  return null;
};

/** `grok usage --json` → normalized live limits report (supports unified Cursor & x.ai accounts). */
export const grokLimitsFromCliUsage = (body) => {
  if (!body || typeof body !== 'object') return null;
  const status = String(body.status || '').trim();
  if (status === 'managedByTeam') {
    return { status: 'unavailable', detail: 'Grok usage limits are managed by your team.' };
  }
  if (status === 'apiKey' || status === 'modelEndpoint') {
    return { status: 'unavailable', detail: 'Grok uses an API key or custom model endpoint here, which has no plan limits.' };
  }
  if (status === 'noBillingData') {
    return { status: 'unavailable', detail: 'Grok reported no billing data for this account.' };
  }
  if (status !== 'ok') return null;

  const plan = typeof body.plan === 'string' && body.plan.trim() ? body.plan.trim() : null;
  const extra = grokExtraFromPayAsYouGo(body.payAsYouGo);
  const period = String(body.period || '').trim().toLowerCase();
  const label = period === 'weekly' ? 'Weekly' : period === 'monthly' ? 'Monthly' : 'Subscription';
  const windowMinutes = period === 'weekly' ? 10080 : null;
  const resetsAt =
    isoTime(body.resetsAt) ??
    (typeof body.resetsAtMs === 'number' && Number.isFinite(body.resetsAtMs) ? body.resetsAtMs : null);
  const used =
    typeof body.usedPercent === 'number' && Number.isFinite(body.usedPercent)
      ? clampPercent(body.usedPercent)
      : null;
  const partialFailure =
    typeof body.partialFailure === 'string' && body.partialFailure.trim() ? body.partialFailure.trim() : null;
  if (used === null && partialFailure) {
    return { status: 'error', detail: partialFailure, ...(plan ? { plan } : {}) };
  }
  const windows =
    used === null
      ? []
      : [
          {
            id: 'subscription',
            label,
            usedPercent: used,
            resetsAt,
            windowMinutes,
          },
        ];
  return {
    status: 'ok',
    windows,
    ...(plan ? { plan } : {}),
    ...(extra ? { extra } : {}),
  };
};

/** The billing response's one window: the current credit period. */
export const grokWindowsFromBilling = (body) => {
  const config = body?.config;
  if (!config || typeof config !== 'object') return [];
  const period = config.currentPeriod ?? {};
  const type = String(period.type || '').replace(/^USAGE_PERIOD_TYPE_/, '');
  const start = isoTime(period.start);
  const end = isoTime(period.end);
  const label = type === 'WEEKLY' ? 'Weekly' : type === 'MONTHLY' ? 'Monthly' : 'Subscription';
  const used =
    typeof config.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent)
      ? clampPercent(config.creditUsagePercent)
      : (type === 'WEEKLY' || type === 'MONTHLY') && start !== null && end !== null && start < end
        ? 0
        : null;
  if (used === null) return [];
  return [
    {
      id: 'subscription',
      label,
      usedPercent: used,
      resetsAt: end,
      windowMinutes: start !== null && end !== null && end > start ? Math.round((end - start) / 60000) : null,
    },
  ];
};

const isUsableGrokSessionEntry = (value) =>
  Boolean(value && typeof value === 'object' && value.auth_mode !== 'api_key' && typeof value.key === 'string' && value.key);

const readGrokAuth = async (home, env) => {
  try {
    const raw = env.GROK_AUTH || (await fs.readFile(path.join(home, 'auth.json'), 'utf8'));
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

const findLegacyGrokEntry = (auth) =>
  GROK_AUTH_KEYS.map((key) => auth?.[key]).find((value) => isUsableGrokSessionEntry(value)) ?? null;

const cleanGrokCliError = (text) =>
  String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^Error:\s*/i, '') ?? '';

export const readGrokLimits = async ({
  env = process.env,
  home = env.GROK_HOME || path.join(os.homedir(), '.grok'),
  resolveGrokBin = () => resolveCommandPath('grok'),
  runCli = execCommand,
  fetchBilling = fetchJson,
} = {}) => {
  const auth = await readGrokAuth(home, env);
  const legacyEntry = findLegacyGrokEntry(auth);
  const hasCursorSession = isUsableGrokSessionEntry(auth?.[GROK_CURSOR_AUTH_KEY]);
  const hasAnySession = Boolean(
    hasCursorSession ||
      legacyEntry ||
      (auth && Object.values(auth).some((value) => isUsableGrokSessionEntry(value)))
  );

  if (!hasAnySession && !env.GROK_AUTH_PROVIDER_COMMAND) {
    if (env.XAI_API_KEY) {
      return { status: 'unavailable', detail: 'Grok uses an API key here (XAI_API_KEY), which has no plan limits.' };
    }
    return { status: 'signed-out', detail: 'Sign in to Grok Build to see its limits.' };
  }

  // Prefer `grok usage --json` so unified Cursor logins (stored under
  // `cursor::session`) and automatic token refreshes are handled by Grok Build
  // itself instead of hitting the legacy x.ai billing proxy with a stale token.
  const grokBin = await resolveGrokBin();
  if (grokBin) {
    const cli = await runCli(grokBin, ['usage', '--json'], GROK_CLI_TIMEOUT_MS);
    if (cli?.stdout) {
      try {
        const report = grokLimitsFromCliUsage(JSON.parse(cli.stdout));
        if (report) return report;
      } catch {}
    }
    const output = [cli?.stderr, cli?.stdout].filter(Boolean).join('\n').trim();
    const unsupportedCli =
      /can't show your plan's usage here yet|can't report usage yet|unrecognized subcommand|unexpected argument|unknown option|found argument ['"]--json['"]/i.test(
        output
      );
    const authExpired = /not signed in|unauthenticated|login required|sign in required|expired/i.test(output);

    if (authExpired && (hasCursorSession || !legacyEntry)) {
      return hasAnySession
        ? { status: 'expired', detail: GROK_EXPIRED_DETAIL }
        : { status: 'signed-out', detail: 'Sign in to Grok Build to see its limits.' };
    }
    if (!unsupportedCli && (hasCursorSession || !legacyEntry)) {
      if (cli?.timedOut) {
        return { status: 'error', detail: 'Timed out reading Grok Build limits. Try refreshing again.' };
      }
      return {
        status: 'error',
        detail: cleanGrokCliError(output) || cli?.error?.message || 'Failed to read Grok Build limits.',
      };
    }
    if (unsupportedCli && !legacyEntry) {
      return {
        status: 'unavailable',
        detail: cleanGrokCliError(output) || 'Update Grok Build to read plan limits for this account.',
      };
    }
  }

  if (!legacyEntry) {
    if (hasCursorSession) {
      return { status: 'unavailable', detail: 'Install or update Grok Build to read plan limits for this account.' };
    }
    return { status: 'signed-out', detail: 'Sign in to Grok Build with your grok.com account to see its limits.' };
  }

  const fetchLegacyBilling = (key) =>
    fetchBilling('https://cli-chat-proxy.grok.com/v1/billing?format=credits', {
      headers: { Authorization: `Bearer ${key}` },
    });

  try {
    let response = await fetchLegacyBilling(legacyEntry.key);
    // On the legacy x.ai shell route, let the CLI refresh an expired OIDC
    // access token via its stored refresh_token without requiring a full turn.
    if (response.status === 401 && grokBin && !env.GROK_AUTH && typeof legacyEntry.refresh_token === 'string' && legacyEntry.refresh_token) {
      await runCli(grokBin, ['whoami'], REQUEST_TIMEOUT_MS);
      const refreshedEntry = findLegacyGrokEntry(await readGrokAuth(home, env));
      if (refreshedEntry && refreshedEntry.key !== legacyEntry.key) {
        response = await fetchLegacyBilling(refreshedEntry.key);
      }
    }
    if (response.status === 401) {
      return { status: 'expired', detail: GROK_EXPIRED_DETAIL };
    }
    if (!response.ok) {
      const message = typeof response.body?.error === 'string' ? response.body.error : response.body?.error?.message;
      if (response.status === 403 && /privacy-mode/i.test(String(message))) {
        return { status: 'unavailable', detail: 'Grok shows plan limits only with Privacy Mode on in your grok.com settings.' };
      }
      return { status: 'error', detail: message || `HTTP ${response.status}` };
    }
    return { status: 'ok', windows: grokWindowsFromBilling(response.body) };
  } catch (error) {
    return { status: 'error', detail: error?.message || String(error) };
  }
};

// --- Codex -------------------------------------------------------------------

// The shared Codex app-server answers account/rateLimits/read live; the
// result uses the session logs' snake_case shape the Limits view already
// renders (latestCodexLimits in usage-stats.js).
const snakeWindow = (window) =>
  window && typeof window === 'object'
    ? {
        used_percent: typeof window.usedPercent === 'number' ? window.usedPercent : null,
        window_minutes: typeof window.windowDurationMins === 'number' ? window.windowDurationMins : null,
        resets_at: typeof window.resetsAt === 'number' ? window.resetsAt : null,
      }
    : null;

export const codexLimitsFromRateLimitsRead = (result) => {
  const snapshot = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!snapshot || typeof snapshot !== 'object') return null;
  const credits = snapshot.credits && typeof snapshot.credits === 'object'
    ? { balance: snapshot.credits.balance ?? null, unlimited: snapshot.credits.unlimited === true, has_credits: snapshot.credits.hasCredits === true }
    : null;
  return {
    at: Date.now(),
    live: true,
    value: {
      primary: snakeWindow(snapshot.primary),
      secondary: snakeWindow(snapshot.secondary),
      ...(credits ? { credits } : {}),
      plan_type: typeof snapshot.planType === 'string' ? snapshot.planType : null,
    },
  };
};

/** `manager` is codexAppServerManager; null unless its shared app-server is already running. */
export const readCodexLiveLimits = async (manager, clientVersion = '0.0.0') => {
  // Only borrow a server that is already up: opening the Limits tab must not
  // start Codex for someone who doesn't use it (the session-log snapshot
  // covers that case).
  if (!manager?.acquire || manager.snapshot?.().running !== true) return null;
  const lease = await manager.acquire().catch(() => null);
  if (!lease?.persistent || !lease.child) {
    lease?.release?.();
    return null;
  }
  const { child } = lease;
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  const pendingTimers = new Set();
  const onData = (data) => {
    buffer += data.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined && !message.method && pending.has(message.id)) {
          const resolvePending = pending.get(message.id);
          pending.delete(message.id);
          resolvePending(message);
        }
      } catch {}
    }
  };
  child.stdout.on('data', onData);
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (pending.delete(id)) resolve({ error: { message: 'timeout' } });
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      pendingTimers.add(timer);
      const settle = (value) => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
        resolve(value);
      };
      pending.set(id, settle);
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch {
        pending.delete(id);
        settle({ error: { message: 'closed' } });
      }
    });
  try {
    const init = await request('initialize', {
      clientInfo: { name: 'orion', title: 'Durango Code', version: clientVersion },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    if (init.error) return null;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
    const read = await request('account/rateLimits/read', null);
    return read.error ? null : codexLimitsFromRateLimitsRead(read.result);
  } catch {
    return null;
  } finally {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    pending.clear();
    child.stdout.off?.('data', onData);
    lease.release();
  }
};

const whamWindow = (window) =>
  window && typeof window === 'object'
    ? {
        used_percent: typeof window.used_percent === 'number' && Number.isFinite(window.used_percent) ? clampPercent(window.used_percent) : null,
        window_minutes:
          typeof window.limit_window_seconds === 'number' && Number.isFinite(window.limit_window_seconds) && window.limit_window_seconds > 0
            ? Math.round(window.limit_window_seconds / 60)
            : null,
        resets_at: typeof window.reset_at === 'number' && Number.isFinite(window.reset_at) ? window.reset_at : null,
      }
    : null;

/** ChatGPT /backend-api/wham/usage → Codex limits snapshot (same shape as session logs + app-server). */
export const codexLimitsFromWhamUsage = (body) => {
  if (!body || typeof body !== 'object') return null;
  const primary = whamWindow(body.rate_limit?.primary_window);
  const secondary = whamWindow(body.rate_limit?.secondary_window);
  const additional = [];
  const codeReview = whamWindow(body.code_review_rate_limit?.primary_window);
  if (codeReview) additional.push({ label: 'Code review', ...codeReview });
  for (const extra of Array.isArray(body.additional_rate_limits) ? body.additional_rate_limits : []) {
    const win = whamWindow(extra?.rate_limit?.primary_window);
    if (!win) continue;
    const label = String(extra.limit_name || extra.metered_feature || 'Additional limit').trim();
    additional.push({ label, ...win });
  }
  const credits =
    body.credits && typeof body.credits === 'object'
      ? {
          balance: body.credits.balance ?? null,
          unlimited: body.credits.unlimited === true,
          has_credits: body.credits.has_credits === true,
        }
      : null;
  if (!primary && !secondary && !additional.length && !credits) return null;
  return {
    at: Date.now(),
    live: true,
    value: {
      primary,
      secondary,
      ...(additional.length ? { additional } : {}),
      ...(credits ? { credits } : {}),
      plan_type: typeof body.plan_type === 'string' ? body.plan_type : null,
      ...(typeof body.rate_limit_reached_type === 'string' ? { rate_limit_reached_type: body.rate_limit_reached_type } : {}),
    },
  };
};

export const readCodexWhamLimits = async () => {
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  let auth = null;
  try {
    auth = JSON.parse(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8'));
  } catch {
    if (process.env.OPENAI_API_KEY) {
      return { status: 'unavailable', detail: 'Codex uses an API key here (OPENAI_API_KEY), which has no plan limits.' };
    }
    return { status: 'signed-out', detail: 'Sign in to Codex with your ChatGPT account to see live limits.' };
  }
  const accessToken = auth?.tokens?.access_token;
  if (typeof accessToken !== 'string' || !accessToken) {
    if (auth?.auth_mode === 'api_key' || auth?.OPENAI_API_KEY || process.env.OPENAI_API_KEY) {
      return { status: 'unavailable', detail: 'Codex uses an API key here, which has no plan limits.' };
    }
    return { status: 'signed-out', detail: 'Sign in to Codex with your ChatGPT account to see live limits.' };
  }
  const headers = { Authorization: `Bearer ${accessToken}` };
  if (typeof auth?.tokens?.account_id === 'string' && auth.tokens.account_id) {
    headers['ChatGPT-Account-Id'] = auth.tokens.account_id;
  }
  try {
    const response = await fetchJson('https://chatgpt.com/backend-api/wham/usage', { headers });
    if (response.status === 401) {
      return { status: 'expired', detail: "Codex's sign-in has expired. Run a Codex turn to renew it, then refresh." };
    }
    if (!response.ok) {
      const message = typeof response.body?.detail === 'string' ? response.body.detail : response.body?.error?.message;
      return { status: 'error', detail: message || `HTTP ${response.status}` };
    }
    return codexLimitsFromWhamUsage(response.body) ?? { status: 'unavailable', detail: 'Codex reported no plan limits.' };
  } catch (error) {
    return { status: 'error', detail: error?.message || String(error) };
  }
};

// --- Antigravity -------------------------------------------------------------

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const cleanAntigravityCliError = (text) =>
  String(text || '')
    .replace(ANSI_ESCAPE_RE, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^Error:\s*/i, '') ?? '';

const antigravityWindowMeta = (bucket) => {
  const rawWindow = String(bucket?.window || '').trim().toLowerCase();
  if (rawWindow === '5h' || rawWindow === 'five_hour' || rawWindow === '5-hour') {
    return { label: '5-hour', windowMinutes: 300 };
  }
  if (rawWindow === 'weekly' || rawWindow === '7d' || rawWindow === '1w' || rawWindow === 'seven_day') {
    return { label: 'Weekly', windowMinutes: 10080 };
  }
  if (rawWindow === 'daily' || rawWindow === '24h' || rawWindow === '1d') {
    return { label: 'Daily', windowMinutes: 1440 };
  }
  const hoursMatch = rawWindow.match(/^(\d+)h$/);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (hours > 0) return { label: `${hours}-hour`, windowMinutes: hours * 60 };
  }
  const daysMatch = rawWindow.match(/^(\d+)d$/);
  if (daysMatch) {
    const days = Number(daysMatch[1]);
    if (days > 0) return { label: `${days}-day`, windowMinutes: days * 1440 };
  }
  const minsMatch = rawWindow.match(/^(\d+)m$/);
  if (minsMatch) {
    const mins = Number(minsMatch[1]);
    if (mins > 0) return { label: `${mins}-minute`, windowMinutes: mins };
  }
  const rawName = typeof bucket?.name === 'string' ? bucket.name.trim() : '';
  const cleanedName = rawName
    .replace(/\s+limit\s+remaining$/i, '')
    .replace(/\s+remaining$/i, '')
    .trim();
  if (/^five\s+hour$/i.test(cleanedName)) return { label: '5-hour', windowMinutes: 300 };
  if (/^weekly$/i.test(cleanedName)) return { label: 'Weekly', windowMinutes: 10080 };
  if (/^daily$/i.test(cleanedName)) return { label: 'Daily', windowMinutes: 1440 };
  return { label: cleanedName || rawWindow || 'Usage window', windowMinutes: null };
};

// `agy usage --json` emits epoch zero ("1970-01-01T00:00:00Z") or Go zero time
// for untouched buckets that have no active reset window yet.
const antigravityResetTime = (value) => {
  const parsed = isoTime(value);
  return parsed !== null && parsed > 0 ? parsed : null;
};

/** `agy usage --json` → normalized live limits report (official CLI probe). */
export const antigravityLimitsFromCliUsage = (body) => {
  if (!body || typeof body !== 'object') return null;
  const data = body.command?.data ?? body.data ?? body;
  if (!Array.isArray(data?.groups)) {
    const status = typeof body.status === 'string' ? body.status.trim().toUpperCase() : '';
    if (status && status !== 'SUCCESS' && status !== 'OK') {
      const message =
        (typeof body.error === 'string' && body.error) ||
        (typeof body.error?.message === 'string' && body.error.message) ||
        (typeof body.message === 'string' && body.message) ||
        (typeof body.response === 'string' && body.response) ||
        '';
      return {
        status: 'error',
        detail: cleanAntigravityCliError(message) || 'Failed to read Antigravity limits.',
      };
    }
    return null;
  }

  const windows = [];
  const infoNotes = [];
  const seenIds = new Set();
  for (let groupIndex = 0; groupIndex < data.groups.length; groupIndex += 1) {
    const group = data.groups[groupIndex];
    if (!group || typeof group !== 'object') continue;
    const groupName = typeof group.name === 'string' ? group.name.trim() : '';
    const groupDetail =
      typeof group.description === 'string' && group.description.trim() ? group.description.trim() : undefined;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    if (rawBuckets.length === 0) {
      const note = groupName && groupDetail ? `${groupName}: ${groupDetail}` : (groupDetail || groupName);
      if (note) infoNotes.push(note);
      continue;
    }
    const groupWindows = [];
    for (let bucketIndex = 0; bucketIndex < rawBuckets.length; bucketIndex += 1) {
      const bucket = rawBuckets[bucketIndex];
      if (!bucket || typeof bucket !== 'object') continue;
      const remaining = bucket.remaining_fraction;
      const hasFraction = typeof remaining === 'number' && Number.isFinite(remaining);
      const remainingAmount = bucket.remaining_amount;
      const hasAmount = typeof remainingAmount === 'number' && Number.isFinite(remainingAmount);
      const totalAmount = bucket.total_amount ?? bucket.limit_amount ?? bucket.limit;
      const hasTotalAmount = typeof totalAmount === 'number' && Number.isFinite(totalAmount) && totalAmount > 0;
      const bucketDescription =
        typeof bucket.description === 'string' && bucket.description.trim() ? bucket.description.trim() : undefined;

      let usedPercent = null;
      let status;
      let valueText;
      let normalizedRemainingAmount;
      if (hasFraction) {
        usedPercent = remaining >= 1 ? 0 : remaining <= 0 ? 100 : clampPercent((1 - remaining) * 100);
      } else if (hasAmount) {
        normalizedRemainingAmount = Math.max(0, Math.round(remainingAmount));
        if (hasTotalAmount) {
          usedPercent = clampPercent(((totalAmount - normalizedRemainingAmount) / totalAmount) * 100);
        }
        valueText = `${normalizedRemainingAmount.toLocaleString('en-US')} remaining`;
      } else {
        // agy 1.6.1+ omits remaining_fraction/remaining_amount when quota data
        // is missing rather than reporting a misleading 0% remaining.
        usedPercent = null;
        status = 'unavailable';
        valueText = 'Quota info unavailable';
      }

      const { label: windowLabel, windowMinutes } = antigravityWindowMeta(bucket);
      const baseId =
        typeof bucket.id === 'string' && bucket.id.trim()
          ? bucket.id.trim()
          : `${groupName || `group_${groupIndex}`}_${windowLabel}_${bucketIndex}`
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_');
      let id = baseId;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${baseId}_${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);
      const detail = groupDetail || bucketDescription;
      groupWindows.push({
        id,
        label: groupName ? `${groupName} · ${windowLabel}` : windowLabel,
        usedPercent,
        resetsAt: antigravityResetTime(bucket.reset_time),
        windowMinutes,
        ...(detail ? { detail } : {}),
        ...(normalizedRemainingAmount !== undefined ? { remainingAmount: normalizedRemainingAmount } : {}),
        ...(status ? { status } : {}),
        ...(valueText ? { valueText } : {}),
        _order: bucketIndex,
      });
    }
    groupWindows.sort((a, b) => {
      const aMins = a.windowMinutes ?? Number.POSITIVE_INFINITY;
      const bMins = b.windowMinutes ?? Number.POSITIVE_INFINITY;
      return aMins !== bMins ? aMins - bMins : a._order - b._order;
    });
    for (const { _order, ...window } of groupWindows) windows.push(window);
  }
  const topDescription =
    typeof data.description === 'string' && data.description.trim() ? data.description.trim() : '';
  const extra = infoNotes.length > 0 ? infoNotes.join(' · ') : (windows.length === 0 && topDescription ? topDescription : undefined);
  return { status: 'ok', windows, ...(extra ? { extra } : {}) };
};

const classifyAntigravityCliFailure = (output, env) => {
  const unsupportedCli =
    /unexpected argument ["']?usage["']?|unknown (?:sub)?command|unrecognized (?:sub)?command|unknown option|unknown flag/i.test(
      output
    );
  if (unsupportedCli) {
    return {
      status: 'unavailable',
      detail: 'Update the Antigravity CLI (agy) to read live plan limits.',
    };
  }
  const verificationRequired =
    /\bVALIDATION_REQUIRED\b|verify your account to continue|support\.google\.com\/accounts\?p=al_alert/i.test(output);
  if (verificationRequired) {
    return {
      status: 'error',
      code: 'verification-required',
      detail: 'Google requires account verification for Antigravity. Complete verification in your browser, then refresh.',
    };
  }
  const authExpired = /token.*expired|session.*expired|sign-?in.*expired|re-?authenticate/i.test(output);
  if (authExpired) {
    return {
      status: 'expired',
      detail: "Antigravity's sign-in has expired. Re-authenticate Antigravity in Settings → Providers, then refresh.",
    };
  }
  const signedOut =
    /please sign in|not signed in|unauthenticated|login required|sign in required|log in to view|launch the cli without arguments to sign in/i.test(
      output
    );
  if (signedOut) {
    if (env.GEMINI_API_KEY) {
      return {
        status: 'unavailable',
        detail: 'Sign in to Antigravity with a Google account to see plan limits (API keys have no plan limits).',
      };
    }
    return {
      status: 'signed-out',
      detail: 'Sign in to Antigravity in Settings → Providers to see live plan limits.',
    };
  }
  return null;
};

export const readAntigravityLimits = async ({
  env = process.env,
  resolveAgyBin = () => resolveCommandPath('agy'),
  runCli = execCommand,
} = {}) => {
  const agyBin = await resolveAgyBin();
  if (!agyBin) {
    return { status: 'unavailable', detail: 'Install the Antigravity CLI (agy) to see live plan limits.' };
  }
  const cli = await runCli(agyBin, ['usage', '--json'], ANTIGRAVITY_CLI_TIMEOUT_MS);
  if (cli?.stdout) {
    try {
      const report = antigravityLimitsFromCliUsage(JSON.parse(cli.stdout));
      if (report) {
        if (report.status === 'error') {
          return classifyAntigravityCliFailure(report.detail, env) ?? report;
        }
        return report;
      }
    } catch {}
  }
  const output = [cli?.stderr, cli?.stdout].filter(Boolean).join('\n').trim();
  const classified = classifyAntigravityCliFailure(output, env);
  if (classified) return classified;
  if (cli?.timedOut) {
    return { status: 'error', detail: 'Timed out reading Antigravity limits. Try refreshing again.' };
  }
  return {
    status: 'error',
    detail: cleanAntigravityCliError(output) || cli?.error?.message || 'Failed to read Antigravity limits.',
  };
};

// --- cache -------------------------------------------------------------------

const cache = new Map();
const inFlight = new Map();
let codexReader = async () => null;
const readers = {
  claude: readClaudeLimits,
  codex: async () => (await codexReader()) ?? (await readCodexWhamLimits()),
  antigravity: readAntigravityLimits,
  grok: readGrokLimits,
};

/** Lets main.js hand over the shared Codex app-server without importing Electron here. */
export const configureCodexLiveLimits = (manager, clientVersion) => {
  codexReader = () => readCodexLiveLimits(manager, clientVersion);
};

// Rolling notifications are sparse. Keep existing quota metadata, ignore
// other products' windows and let the normal refresh fill missing fields.
export const recordCodexLimitUpdate = snapshot => {
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return;
  const update = codexLimitsFromRateLimitsRead({ rateLimits: snapshot });
  if (!update?.value || (!update.value.primary && !update.value.secondary)) return;
  const previous = cache.get('codex')?.value;
  if (!previous && (!update.value.primary || !update.value.secondary)) return;
  const available = Object.fromEntries(Object.entries(update.value).filter(([, value]) => value != null));
  cache.set('codex', { ...update, value: { ...previous, ...available } });
};

const readOnce = (providerId) => {
  if (!inFlight.has(providerId)) {
    const pending = readers[providerId]()
      .catch((error) => ({ status: 'error', detail: error?.message || String(error) }))
      .then((report) => {
        const stamped = { ...report, at: Date.now() };
        cache.set(providerId, stamped);
        return stamped;
      })
      .finally(() => inFlight.delete(providerId));
    inFlight.set(providerId, pending);
  }
  return inFlight.get(providerId);
};

/** Forget cached reports (a provider's sign-in changed). */
export const clearProviderUsageLimitsCache = (providerIds = Object.keys(readers)) => {
  for (const providerId of providerIds) cache.delete(providerId);
};

/** Synchronous non-blocking read of already-cached provider limit reports (never spawns CLIs or HTTP). */
export const getCachedProviderUsageLimits = () => Object.fromEntries(cache.entries());

/** Minimum cache window before re-probing a provider's live usage limits. */
export const providerUsageCacheTtlMs = (providerId, report, { background = false, now = Date.now() } = {}) => {
  if (providerId !== 'antigravity' || !report) return CACHE_MS;
  if (report.code === 'verification-required') {
    return background ? ANTIGRAVITY_VERIFICATION_BACKOFF_MS : ANTIGRAVITY_INTERACTIVE_VERIFICATION_CACHE_MS;
  }
  if (!background) return CACHE_MS;
  if (report.status === 'signed-out' || report.status === 'expired' || report.status === 'unavailable') {
    return ANTIGRAVITY_VERIFICATION_BACKOFF_MS;
  }
  if (report.status !== 'ok') return ANTIGRAVITY_BACKGROUND_ERROR_CACHE_MS;
  const windows = Array.isArray(report.windows) ? report.windows : [];
  const fetchedAt = Number(report.at) || 0;
  let nearLimit = false;
  for (const window of windows) {
    const used = Number(window?.usedPercent);
    if (!Number.isFinite(used) || used < ANTIGRAVITY_NEAR_LIMIT_PERCENT) continue;
    nearLimit = true;
    const resetsAt = Number(window?.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt > fetchedAt && resetsAt <= now) {
      return ANTIGRAVITY_BACKGROUND_MIN_RESET_CACHE_MS;
    }
  }
  return nearLimit ? ANTIGRAVITY_BACKGROUND_NEAR_LIMIT_CACHE_MS : ANTIGRAVITY_BACKGROUND_HEALTHY_CACHE_MS;
};

/** `{ claude, codex, antigravity, grok }` reports (`at` = when read); cached per provider unless forced. */
export const readProviderUsageLimits = async ({ force = false, background = false, providers } = {}) =>
  Object.fromEntries(
    await Promise.all(
      Object.keys(readers).filter((providerId) => !Array.isArray(providers) || providers.includes(providerId)).map(async (providerId) => {
        const cached = cache.get(providerId);
        const now = Date.now();
        if (!force && cached && now - cached.at < providerUsageCacheTtlMs(providerId, cached, { background, now })) {
          return [providerId, cached];
        }
        return [providerId, await readOnce(providerId)];
      })
    )
  );
