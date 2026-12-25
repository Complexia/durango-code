import { DurangoError } from './durango-client.js';
import { clipMiddle, compactFileLinks } from '../report-clip.js';

// Dispatch worker: runs agents that the user started from Durango Chat
// (merge plan Phase 5, contracts §7 "Dispatch").
//
// Off by default ("Allow Durango Chat and Tasks to start agents on this Mac" in
// Settings → Durango). While it is on and the user is signed in, this
// machine registers itself (`POST /api/v1/code/machines`, allowlisted
// projects only) and long-polls `POST /api/v1/code/dispatches/claim`. A
// claimed dispatch is resolved to a local project and handed to the renderer
// through the same command bridge remote control uses for `runTurn`, so the
// renderer stays the authority over threads. A dispatch that names a thread
// (`threadId`, a follow-up from the API / Durango MCP) continues that thread
// instead; this machine advertises the "thread-follow-up" capability so
// Durango only sends follow-ups to builds that understand them. Status goes back to Durango:
// `running` (repeated as the lease heartbeat), then `finished` with the
// agent's final response or `failed` with the reason.
//
// Safety: a dispatch never runs with more access than the configured
// default (Read only unless the user picks otherwise), only in allowlisted
// projects, and never while signed out.

export const DISPATCH_ACCESS_MODES = ['read-only', 'workspace-write', 'full-access'];
// Durango Chat's confirmation card offers "ask" (ask before editing) and
// "auto-edit"; Tasks always sends "auto-edit". Durango Code has no per-edit
// approval prompt, so "ask" runs Read only: the agent can investigate and
// propose, not change files. "auto-edit" runs with this Mac's limit, so
// choosing Full access in Settings is what a Tasks run gets (Workspace write
// makes Claude ask before every Bash command, which no one is there to answer).

/**
 * What this build can do beyond new threads (agentDispatchPolicy.MACHINE_CAPABILITIES on Durango).
 * "model-choice": it lists its models (with their effort levels) when it
 * registers, applies a dispatch's `reasoningEffort`, and fails a run whose
 * model or effort it doesn't have instead of quietly using its default.
 */
// 'project-notes': threads read their project's notes with the project_notes
// tool (project-notes-tool.js), so Durango pastes none into bot-started threads.
// 'access-modes': understands canonical access modes ('read-only',
// 'workspace-write', 'full-access') in addition to legacy 'ask' / 'auto-edit'.
export const DISPATCH_CAPABILITIES = ['thread-follow-up', 'model-choice', 'project-notes', 'access-modes', 'dispatch-stop', 'persistent-mode', 'thread-access-change', 'live-steer'];
/** Most models a machine lists to Durango (OpenCode alone can have hundreds). */
export const MAX_REGISTERED_MODELS = 1000;
/**
 * Advertised as well when this machine can clone a Durango Source repository
 * it doesn't have (main/source-checkout.js) and every project may run agents
 * (no allowlist): Durango then sends it runs for any of the user's Source
 * repositories, and prefers a machine that already has the project.
 */
export const SOURCE_CHECKOUT_CAPABILITY = 'source-checkout';
/**
 * With it: this build also checks out for runs started with an API key (the
 * Durango MCP). Builds before it advertise only source-checkout and refuse
 * those, so Durango sends API checkouts only to machines with this.
 */
export const API_SOURCE_CHECKOUT_CAPABILITY = 'api-source-checkout';

/**
 * Whether a dispatch that matched no local project may be checked out of
 * Durango Source here, whoever started it (Chat, Tasks, or an API key such as
 * the Durango MCP). The clone, and the env files it restores, use this app's
 * own sign-in and stay on this machine, exactly as for a project the user
 * added by hand; the run's API key never touches them.
 */
export const canCheckoutDispatch = (dispatch, allowedProjectIds, checkoutAvailable) =>
  Boolean(
    checkoutAvailable &&
      (allowedProjectIds === null || allowedProjectIds === undefined) &&
      !dispatch?.threadId &&
      typeof dispatch?.project?.repoId === 'string' &&
      dispatch.project.repoId
  );

export const DISPATCH_SUMMARY_MAX_CHARS = 4_000;
export const DISPATCH_ERROR_MAX_CHARS = 1_000;
export const DISPATCH_HEARTBEAT_MS = 60_000;
export const DISPATCH_REALTIME_SWEEP_MS = 45_000;
const MAX_BACKOFF_MS = 60_000;
const OFFLINE_RECHECK_MS = 15_000;
const WINDOW_RECHECK_MS = 5_000;
const REPORT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

export const defaultDispatchSettings = Object.freeze({
  enabled: false,
  /** null = every project on this Mac. */
  allowedProjectIds: null,
  /** Ceiling and default for dispatched runs. */
  accessMode: 'read-only',
  /** null = the project's usual model (inherited from its last thread). */
  modelId: null,
  /**
   * Dispatched runs at a time; null = no limit. Replaces maxConcurrent (1 | 2,
   * default 1) under a new key so existing installs move to no limit.
   */
  maxRunning: null,
});

export const normalizeDispatchSettings = (raw) => {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: value.enabled === true,
    allowedProjectIds: Array.isArray(value.allowedProjectIds)
      ? [...new Set(value.allowedProjectIds.filter((id) => typeof id === 'string' && id))]
      : null,
    accessMode: DISPATCH_ACCESS_MODES.includes(value.accessMode) ? value.accessMode : defaultDispatchSettings.accessMode,
    modelId: typeof value.modelId === 'string' && value.modelId.trim() ? value.modelId.trim() : null,
    maxRunning: Number.isInteger(value.maxRunning) && value.maxRunning > 0 ? value.maxRunning : null,
  };
};

/**
 * Clamp a dispatch's requested access mode against this machine's configured
 * ceiling (`read-only` | `workspace-write` | `full-access`).
 * Legacy values: "ask" → read-only; "auto-edit" / null → machine ceiling.
 * Unknown strings fail closed to read-only.
 */
export const clampDispatchAccessMode = (requested, ceiling) => {
  const limit = DISPATCH_ACCESS_MODES.includes(ceiling) ? ceiling : defaultDispatchSettings.accessMode;
  if (requested === null || requested === undefined || requested === 'auto-edit') return limit;
  const wanted =
    requested === 'ask' ? 'read-only' : DISPATCH_ACCESS_MODES.includes(requested) ? requested : 'read-only';
  return DISPATCH_ACCESS_MODES.indexOf(wanted) <= DISPATCH_ACCESS_MODES.indexOf(limit) ? wanted : limit;
};

/**
 * A follow-up sent without an access mode (`accessMode: null`) keeps the
 * thread's own access, never above this Mac's limit.
 */
export const capThreadAccessMode = (current, ceiling) => {
  const limit = DISPATCH_ACCESS_MODES.includes(ceiling) ? ceiling : defaultDispatchSettings.accessMode;
  const own = DISPATCH_ACCESS_MODES.includes(current) ? current : defaultDispatchSettings.accessMode;
  return DISPATCH_ACCESS_MODES.indexOf(own) <= DISPATCH_ACCESS_MODES.indexOf(limit) ? own : limit;
};

export const isProjectAllowed = (projectId, allowedProjectIds) =>
  allowedProjectIds === null || allowedProjectIds === undefined || allowedProjectIds.includes(projectId);

const nameKey = (value) => String(value ?? '').trim().toLowerCase();

/**
 * The local project a dispatch runs in. Same order Durango matches machines
 * (repo id, then project id, then case-insensitive name), restricted to the
 * allowlist. `projects`: [{ id, name, path, repoId }].
 */
export const resolveDispatchProject = (dispatch, projects, allowedProjectIds = null) => {
  const wanted = dispatch?.project ?? {};
  const label = wanted.name || wanted.repoId || wanted.id;
  if (!wanted.repoId && !wanted.id && !nameKey(wanted.name)) {
    return {
      ok: false,
      error: `${dispatchSourceLabel(dispatch)} did not say which project to use. Name the project and start the agent again.`,
    };
  }
  const list = Array.isArray(projects) ? projects : [];
  const match =
    (wanted.repoId && list.find((project) => project.repoId && project.repoId === wanted.repoId)) ||
    (wanted.id && list.find((project) => project.id === wanted.id)) ||
    (nameKey(wanted.name) && list.find((project) => nameKey(project.name) === nameKey(wanted.name))) ||
    null;
  if (!match) {
    return {
      ok: false,
      error: `This machine has no project matching "${label}". Add it to Durango Code, or start the agent on another machine.`,
    };
  }
  if (!isProjectAllowed(match.id, allowedProjectIds)) {
    return {
      ok: false,
      error: `"${match.name}" is not allowed to run agents from Durango on this Mac. Allow it in Durango Code → Settings → Durango.`,
    };
  }
  return { ok: true, project: match };
};

/**
 * The local project a follow-up runs in: the thread's own project, which must
 * be allowlisted. `threadProjectId` is undefined when the thread is not on
 * this Mac, null for a thread without a project.
 */
export const resolveFollowUpProject = (dispatch, threadProjectId, projects, allowedProjectIds = null) => {
  if (threadProjectId === undefined) {
    return { ok: false, error: 'That Durango Code thread is not on this Mac.' };
  }
  const project = (Array.isArray(projects) ? projects : []).find((candidate) => candidate.id === threadProjectId) ?? null;
  const allowed = project ? isProjectAllowed(project.id, allowedProjectIds) : allowedProjectIds === null || allowedProjectIds === undefined;
  if (!allowed) {
    return {
      ok: false,
      error: `${project ? `"${project.name}"` : 'This thread'} is not allowed to run agents from Durango on this Mac. Allow it in Durango Code → Settings → Durango.`,
    };
  }
  return { ok: true, project };
};

/** `POST /api/v1/code/machines` body. Only allowlisted projects are advertised. */
/**
 * The models this machine can run, as Durango lists them to API callers:
 * `[{ id, label, provider, efforts }]`, available ones only. `models` come
 * from the deps' listModels() (main shapes the catalog, efforts included).
 */
export const registeredModels = (models) => {
  const out = [];
  const seen = new Set();
  for (const model of Array.isArray(models) ? models : []) {
    const id = typeof model?.id === 'string' ? model.id.trim() : '';
    // Ids are never cut: a cut id would not resolve here. Too long = not listed.
    if (!id || id.length > 120 || seen.has(id) || model.available === false) continue;
    seen.add(id);
    out.push({
      id,
      label: String(model.label ?? id).trim().slice(0, 120) || id,
      provider: String(model.provider ?? '').trim().slice(0, 80),
      efforts: (Array.isArray(model.efforts) ? model.efforts : [])
        .filter((effort) => typeof effort === 'string' && effort)
        .slice(0, 16)
        .map((effort) => effort.slice(0, 40)),
    });
    if (out.length >= MAX_REGISTERED_MODELS) break;
  }
  return out;
};

const modelKey = (value) => String(value ?? '').trim().toLowerCase();

/**
 * The model a dispatch asked for, from `models` (main's listModels()):
 * its id exactly, or (unless exactOnly) a unique match on id, slug or label
 * (so "Haiku 5.5" or "claude-haiku-5-5" work as well as the full id).
 * `{ ok: true, model: null }` when the dispatch named none.
 */
export const resolveDispatchModel = (modelId, models, machineName = 'this machine', { exactOnly = false } = {}) => {
  const wanted = String(modelId ?? '').trim();
  if (!wanted) return { ok: true, model: null };
  const list = Array.isArray(models) ? models : [];
  const exact = list.find((model) => model.id === wanted);
  let matches = exact ? [exact] : [];
  if (!exact && !exactOnly) {
    const key = modelKey(wanted);
    matches = list.filter((model) => [model.id, model.slug, model.label].some((value) => value && modelKey(value) === key));
  }
  const usable = matches.filter((model) => model.available !== false);
  if (usable.length === 1) return { ok: true, model: usable[0] };
  const choices = list
    .filter((model) => model.available !== false)
    .map((model) => model.id)
    .slice(0, 60)
    .join(', ');
  if (usable.length > 1) {
    return { ok: false, error: `"${wanted}" matches several models on ${machineName} (${usable.map((model) => model.id).join(', ')}). Pass the full model id.` };
  }
  if (matches.length > 0) {
    const reason = matches[0].unavailableReason ? ` ${matches[0].unavailableReason}` : '';
    return { ok: false, error: `${matches[0].label || matches[0].id} isn't available on ${machineName}.${reason}` };
  }
  return { ok: false, error: `${machineName} has no model "${wanted}". Models there: ${choices || 'none'}.` };
};

/**
 * The effort to run with, spelled as the turn's model lists it ("HIGH" →
 * "high"); without a known model, lowercase, as Durango Code's levels are.
 * The renderer still checks it against the model the turn runs on.
 */
export const dispatchEffort = (effort, model) => {
  const wanted = String(effort ?? '').trim();
  if (!wanted) return null;
  const listed = Array.isArray(model?.efforts) ? model.efforts : [];
  return listed.find((entry) => entry === wanted) ?? listed.find((entry) => modelKey(entry) === modelKey(wanted)) ?? (model ? wanted : wanted.toLowerCase());
};

// Providers with live mid-turn steering (kept in step with providerFollowUpSupport in src/agentCatalog.ts).
export const STEERABLE_DISPATCH_PROVIDERS = new Set(['codex', 'antigravity', 'claude', 'fx']);
export const isSteerableDispatchModel = (modelId) => {
  if (typeof modelId !== 'string') return false;
  const colon = modelId.indexOf(':');
  return colon > 0 && STEERABLE_DISPATCH_PROVIDERS.has(modelId.slice(0, colon));
};

// Only renderer-confirmed selections. Never substitute the requested settings.
export const dispatchSettings = (result) => {
  if (!result?.modelId) return undefined;
  const codex = result.modelId.startsWith('codex:');
  if (codex && !result.reasoningEffort) return undefined;
  return {
    modelId: result.modelId,
    ...(result.reasoningEffort ? { reasoningEffort: result.reasoningEffort } : {}),
    ...(result.accessMode ? { accessMode: result.accessMode } : {}),
    persistent: codex && result.reasoningEffort === 'persistent',
    ...(typeof result.appliedToTurn === 'boolean' ? { appliedToTurn: result.appliedToTurn } : {}),
  };
};

export const buildMachinePayload = ({
  machineId,
  name,
  platform,
  projects,
  allowedProjectIds = null,
  sourceCheckout = false,
  models = [],
  extraCapabilities = [],
}) => {
  const listed = registeredModels(models);
  const available = new Set(
    (Array.isArray(models) ? models : [])
      .filter((model) => typeof model?.id === 'string' && model.id.trim() && model.available !== false)
      .map((model) => model.id.trim())
  );
  return {
    machineId,
    name: String(name ?? '').trim().slice(0, 120) || 'Mac',
    platform: String(platform ?? '').slice(0, 40) || 'unknown',
    projects: (Array.isArray(projects) ? projects : [])
      .filter((project) => project?.id && project?.name && isProjectAllowed(project.id, allowedProjectIds))
      .slice(0, 500)
      .map((project) => ({
        id: String(project.id).slice(0, 200),
        name: String(project.name).slice(0, 200),
        repoId: typeof project.repoId === 'string' && project.repoId ? project.repoId : null,
      })),
    capabilities: [
      ...DISPATCH_CAPABILITIES,
      ...(sourceCheckout && (allowedProjectIds === null || allowedProjectIds === undefined)
        ? [SOURCE_CHECKOUT_CAPABILITY, API_SOURCE_CHECKOUT_CAPABILITY]
        : []),
      ...(Array.isArray(extraCapabilities)
        ? extraCapabilities.filter((capability) => typeof capability === 'string' && capability && !DISPATCH_CAPABILITIES.includes(capability))
        : []),
    ],
    models: listed,
    // Models left out (cap or overlong ids): Durango lets this machine judge unlisted ones.
    ...(listed.length < available.size ? { modelsTruncated: true } : {}),
  };
};

/**
 * Where a dispatch was started: a chat, a bot, or the API (labelled with the
 * key's name, e.g. "Grok (MCP)").
 */
export const dispatchSourceLabel = (dispatch) => {
  // A bot's task from Durango (a reply in the cloud or on another machine).
  if (typeof dispatch?.bot === 'string' && dispatch.bot.trim()) return `your bot ${dispatch.bot.trim().slice(0, 80)}`;
  if (typeof dispatch?.botId === 'string' && dispatch.botId.trim()) return 'your bot';
  if (dispatch?.origin === 'api') {
    const label = String(dispatch?.sourceLabel ?? '').trim().slice(0, 80);
    return label ? `${label} via Durango` : 'the Durango API';
  }
  return 'Durango Chat';
};

/** The page the run was started from (the chat). */
export const dispatchSourceUrl = (dispatch) => dispatch?.sourceChat?.url ?? null;

// Bot tasks also arrive with origin 'chat'. Keep their attribution even
// when the task links back to a conversation.
export const dispatchOrigin = (dispatch) => {
  if ((typeof dispatch?.bot === 'string' && dispatch.bot.trim()) ||
      (typeof dispatch?.botId === 'string' && dispatch.botId.trim())) return 'bot';
  return dispatch?.origin === 'api' ? 'api' : 'chat';
};

/** A person's Chat message is the user turn. Its link belongs in the separate thread notice. */
export const buildDispatchPrompt = (dispatch) => {
  const prompt = String(dispatch?.prompt ?? '');
  if (dispatch?.sourceChat?.threadId && dispatchOrigin(dispatch) === 'chat') return prompt;
  const label = dispatchSourceLabel(dispatch);
  const url = dispatchSourceUrl(dispatch);
  const verb = dispatch?.threadId ? 'Sent from' : 'Started from';
  const header = url ? `[${verb} ${label}: ${url}]` : `[${verb} ${label}]`;
  return `${header}\n\n${dispatch?.origin === 'chat' ? prompt : prompt.trim()}`;
};

/** A follow-up dispatch the thread took as the reply to its pending "Needs you" request. */
export const answeredRequestSummary = (requestId) =>
  `The thread was waiting on the person for request ${requestId}, so this message went to it as their reply (as the Reply button on its card would) and it carries on; no new turn was started for it. The thread's own task reports when its work ends.`;

export const truncateText = (value, max) => {
  const text = String(value ?? '').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

const abortableSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

const isAbort = (error) =>
  error?.name === 'AbortError' ||
  error?.cause?.name === 'AbortError' ||
  (error instanceof DurangoError && error.code === 'network' && error.cause?.name === 'AbortError');

/**
 * deps:
 * - client: { registerMachine, claimDispatch, reportDispatch }
 * - getMachineId(): Promise<string|null>   stable per-install id
 * - getMachineName(): string|Promise<string>
 * - platform: string
 * - isSignedIn(): Promise<boolean>
 * - startRun({ dispatch, project, threadId, prompt, accessMode, modelId, reasoningEffort }): Promise<{ ok, threadId?, threadTitle?, error? }>
 *     The renderer fails the start when reasoningEffort isn't one the turn's model takes.
 * - listModels(): Promise<Array<{ id, label, slug?, provider, efforts, available, unavailableReason? }>>
 *     this machine's agent models (cached; cheap enough to call before every claim)
 *     threadId set = a follow-up in that thread (project may be null)
 * - getThread(threadId): Promise<{ projectId: string|null, accessMode?: string }|undefined>   undefined = no such thread here
 * - stopRun(threadId, dispatchId): Promise<{ok: boolean}>     cancelled from Durango Chat
 * - notify({ dispatch, project, threadId }): void
 * - isOnline(): boolean
 * - canStart(): boolean            a renderer can take commands (a window is open)
 * - onStateChange(state): void
 * - extraCapabilities(): Promise<string[]>   what else this machine offers right now
 *     (e.g. "bot-replies" while Claude Code can run here); re-registers when it changes
 */
export const createDispatchWorker = ({
  client,
  getMachineId,
  getMachineName = () => 'Mac',
  platform = process.platform,
  isSignedIn,
  startRun,
  steerRun,
  setPersistence,
  listModels = async () => [],
  /**
   * ({ repoId, name, signal }) → { id, name, path, repoId }: clones a Durango
   * Source repository this machine doesn't have and adds it as a project.
   * Null: this build can't (runs need the project here).
   */
  checkoutProject = null,
  getThread = async () => undefined,
  stopRun = async () => {},
  notify = () => {},
  isOnline = () => true,
  isRealtimeSubscribed = () => false,
  canStart = () => true,
  activeThreadIds = () => [],
  onStateChange = () => {},
  extraCapabilities = async () => [],
  sleep = abortableSleep,
  random = Math.random,
  heartbeatMs = DISPATCH_HEARTBEAT_MS,
  realtimeSweepMs = DISPATCH_REALTIME_SWEEP_MS,
  reportRetryDelaysMs = REPORT_RETRY_DELAYS_MS,
  log = (...args) => console.warn('[durango dispatch]', ...args),
}) => {
  let settings = normalizeDispatchSettings(null);
  let projects = [];
  let signedIn = false;
  let suspended = false;
  let generation = 0;
  let controller = null;
  let idleWait = null;
  let pendingWake = false;
  let loopPromise = null;
  let status = 'off';
  let lastError = null;
  let registeredSignature = null;
  let settingsOnlyClaims = false;
  let registering = null;
  const running = new Map(); // dispatchId -> entry
  const cancelled = new Set();
  let slotWaiters = [];

  const publish = () => {
    try {
      onStateChange(getState());
    } catch {}
  };
  const setStatus = (next, error = lastError) => {
    if (status === next && lastError === error) return;
    status = next;
    lastError = error;
    publish();
  };

  const shouldRun = () => settings.enabled && signedIn && !suspended;

  const wakeSlotWaiters = () => {
    const waiters = slotWaiters;
    slotWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const atLimit = () => settings.maxRunning !== null && running.size >= settings.maxRunning;
  const listener = () => ({
    maxRunning: settings.maxRunning,
    inFlight: running.size,
    ready: canStart(),
    threadIds: [...new Set([...activeThreadIds(), ...Array.from(running.values(), entry => entry.threadId)].filter(Boolean))].slice(0, 200),
  });
  const waitForSlot = (signal) =>
    new Promise((resolve) => {
      if (signal?.aborted || !atLimit()) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        slotWaiters = slotWaiters.filter(waiter => waiter !== done);
        resolve();
      };
      const timer = setTimeout(done, 30_000);
      timer.unref?.();
      slotWaiters.push(done);
      signal.addEventListener('abort', done, { once: true });
    });

  const registrationSignature = async () => {
    const machineId = await getMachineId();
    if (!machineId) return null;
    const payload = buildMachinePayload({
      machineId,
      name: await getMachineName(),
      platform,
      projects,
      allowedProjectIds: settings.allowedProjectIds,
      sourceCheckout: Boolean(checkoutProject),
      models: await listModels().catch(() => []),
      extraCapabilities: await extraCapabilities().catch(() => []),
    });
    return { payload, signature: JSON.stringify(payload) };
  };

  const register = async ({ force = false } = {}) => {
    if (registering) return registering;
    registering = (async () => {
      const next = await registrationSignature();
      if (!next) throw new Error('Durango Code could not create a device id for this Mac.');
      if (!force && next.signature === registeredSignature) return next.payload;
      const registration = await client.registerMachine({ ...next.payload, listener: listener() });
      settingsOnlyClaims = registration?.settingsOnlyClaims === true;
      registeredSignature = next.signature;
      return next.payload;
    })();
    try {
      return await registering;
    } finally {
      registering = null;
    }
  };

  // --- reporting -------------------------------------------------------------------

  const machineIdForReports = async () => (await getMachineId().catch(() => null)) ?? undefined;

  /** One report; resolves to 'ok' | 'stop' (acknowledge once interrupted) | 'conflict' (cancelled/settled elsewhere) | 'failed' | 'retry' (Durango unreachable or 5xx through every retry). */
  const sendReport = async (dispatchId, body, { retries = [], onSteer, account } = {}) => {
    const machineId = await machineIdForReports();
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await client.reportDispatch(dispatchId, { ...body, ...(machineId ? { machineId } : {}) }, account);
        if (body.status === 'authorize' && result?.ok !== true) return 'failed';
        if (machineId && result?.steer) onSteer?.(result.steer, machineId);
        return 'ok';
      } catch (error) {
        if (error instanceof DurangoError && error.status === 409) return error.apiCode === 'stop_requested' ? 'stop' : 'conflict';
        if (error instanceof DurangoError && (error.code === 'not_signed_in' || error.status === 404)) {
          log(`report ${body.status} for ${dispatchId} dropped:`, error.message);
          return 'failed';
        }
        if (attempt >= retries.length) {
          log(`report ${body.status} for ${dispatchId} failed:`, error?.message ?? error);
          // Durango answered (a 4xx won't change on retry), or it couldn't be reached.
          return error instanceof DurangoError && error.status && error.status < 500 ? 'failed' : 'retry';
        }
        await sleep(retries[attempt]);
      }
    }
  };

  // Reports for one dispatch go out in order (running before finished).
  const queueReport = (entry, body, options) => {
    const { claimAttempt } = entry.dispatch;
    const next = entry.reports.then(() => sendReport(entry.dispatch.id, claimAttempt ? { ...body, claimAttempt } : body, { ...options, account: entry.account }));
    entry.reports = next.catch(() => 'failed');
    return next;
  };

  const release = (entry) => {
    if (entry.heartbeat) clearInterval(entry.heartbeat);
    entry.heartbeat = null;
    entry.forgetDelivery?.();
    if (running.get(entry.dispatch.id) === entry) {
      running.delete(entry.dispatch.id);
      const next = entry.replacement;
      if (next?.current() && !atLimit()) void handleDispatch(next.dispatch, next.current, next.account);
    }
    wakeSlotWaiters();
    publish();
  };

  // A chat stop needs positive acknowledgement. Keep the slot and retry
  // if the renderer is unavailable or delivery failed. Older servers and bot
  // cancellations have already settled the dispatch (ordinary conflict).
  const cancelFromChat = async (entry, outcome) => {
    if (entry.settled || entry.stopping) return;
    entry.stopping = true;
    entry.stopPending = outcome === 'stop';
    try {
      if (entry.threadId && !entry.interrupted) {
        const result = await stopRun(entry.threadId, entry.dispatch.id);
        if (entry.settled || (!result?.ok && entry.stopPending)) return;
      }
      entry.interrupted = true;
      if (entry.stopPending) {
        const ack = await queueReport(entry, {
          status: 'cancelled',
          ...(entry.threadId ? { codeThreadId: entry.threadId } : {}),
        }, { retries: reportRetryDelaysMs });
        if (ack !== 'ok' && ack !== 'conflict') return;
      }
      entry.settled = true;
      cancelled.add(entry.dispatch.id);
      release(entry);
    } catch (error) {
      log('could not stop a cancelled dispatch', error?.message ?? error);
    } finally {
      entry.stopping = false;
    }
  };

  const beatInterval = (entry) => entry.dispatch.sourceChat ? Math.min(heartbeatMs, 10_000) : heartbeatMs;

  // Heartbeats merely offer an instruction. Claim exactly once, at the
  // renderer's last gate before injection. Only the receipt is retryable.
  const handleSteer = async (entry, offer, machineId) => {
    if (entry.steering || !entry.steerRunId || offer.runId !== entry.steerRunId || offer.threadId !== entry.threadId ||
        typeof offer.steerId !== 'string' || !offer.steerId || typeof offer.message !== 'string' || !offer.message.trim()) return;
    entry.steering = true;
    const { steerId, threadId, runId } = offer;
    const { id } = entry.dispatch;
    const ceiling = settings.accessMode;
    const projectId = entry.project?.id;
    const access = entry.effective?.accessMode;
    const revision = generation;
    const authorized = () => revision === generation && shouldRun() && !entry.settled && !entry.stopping &&
      !entry.stopPending && !entry.interrupted && running.get(id) === entry &&
      settings.accessMode === ceiling && DISPATCH_ACCESS_MODES.includes(access) &&
      capThreadAccessMode(access, ceiling) === access && !!projectId &&
      projects.some(project => project.id === projectId && project.path === entry.project.path) &&
      isProjectAllowed(projectId, settings.allowedProjectIds);
    const sameAccount = async () => (await isSignedIn()) && (!entry.account || await client.currentAccount() === entry.account);
    const send = (action, error) => client.dispatchSteer(id, {
      machineId, steerId, threadId, runId, action,
      ...(error ? { error: truncateText(error, DISPATCH_ERROR_MAX_CHARS) } : {}),
    }, entry.account);
    let claimed = false;
    const commit = async () => {
      if (!(await sameAccount()) || !authorized()) return false;
      claimed = await send('claim');
      return claimed && authorized();
    };
    try {
      let result = { ok: false, error: 'The run, account or machine permissions changed before steering.' };
      if (authorized() && await sameAccount() && authorized()) {
        try {
          result = await steerRun({
            kind: 'steerTurn', threadId, runId, projectId, liveDispatchId: id,
            prompt: offer.message, clientUserMessageId: steerId, callerAccessMode: ceiling,
          }, authorized, commit);
        } catch {
          result = { ok: false, deliveryUnconfirmed: true, error: 'The desktop could not confirm delivery.' };
        }
      }
      const action = !claimed ? 'rejected' : result?.deliveryUnconfirmed ? 'unconfirmed'
        : result?.ok && result.threadId === threadId ? 'delivered' : 'failed';
      for (let attempt = 0; ; attempt++) {
        try {
          await send(action, result?.error);
          break;
        } catch (error) {
          if (attempt >= reportRetryDelaysMs.length || !signedIn) throw error;
          await sleep(reportRetryDelaysMs[attempt]);
        }
      }
    } finally {
      entry.steering = false;
    }
  };

  const beatEntry = (entry) => {
    if (entry.settled || entry.stopping || !signedIn) return;
    if (entry.interrupted) {
      void cancelFromChat(entry, 'stop');
      return;
    }
    if (entry.heartbeatPending) return;
    entry.heartbeatPending = true;
    void queueReport(entry, {
      status: 'running', codeThreadId: entry.threadId, effective: entry.effective,
      ...(entry.steerRunId && shouldRun() ? { steerRunId: entry.steerRunId } : {}),
    }, {
      onSteer: (offer, machineId) => {
        void handleSteer(entry, offer, machineId).catch(error => log('steer receipt failed', error?.message));
      },
    })
      .then((beat) => {
        if (beat === 'conflict' || beat === 'stop') void cancelFromChat(entry, beat);
      })
      .finally(() => {
        entry.heartbeatPending = false;
      });
  };

  const watchRun = (entry) => {
    if (!signedIn || entry.heartbeat) return;
    entry.heartbeat = setInterval(() => beatEntry(entry), beatInterval(entry));
    entry.heartbeat.unref?.();
  };

  const fail = async (entry, error) => {
    entry.settled = true;
    release(entry);
    await queueReport(
      entry,
      { status: 'failed', error: truncateText(error, DISPATCH_ERROR_MAX_CHARS) || 'The agent could not start.' },
      { retries: reportRetryDelaysMs }
    );
  };

  /**
   * Clones the dispatch's Source repository and adds it as a project. The
   * clone can outlast the lease. Renew with prepare until authorization
   * (legacy servers use running). Returns a resolution like
   * resolveDispatchProject's, or null when the run was cancelled from Durango.
   */
  const checkoutForDispatch = async (entry) => {
    const { dispatch } = entry;
    const wanted = dispatch.project ?? {};
    const abort = new AbortController();
    entry.abortCheckout = () => abort.abort();
    let cancelledFromChat = null;
    const beat = async () => {
      if (abort.signal.aborted) return;
      // Turned off, paused or signed out meanwhile: stop cloning.
      if (!entry.current()) {
        abort.abort();
        return;
      }
      const outcome = await queueReport(entry, { status: dispatch.claimAttempt ? 'prepare' : 'running' });
      if ((outcome === 'conflict' || outcome === 'stop') && !abort.signal.aborted) {
        cancelledFromChat = outcome;
        abort.abort();
      }
    };
    entry.beatCheckout = () => void beat();
    void beat();
    const timer = setInterval(() => void beat(), beatInterval(entry));
    timer.unref?.();
    try {
      const project = await checkoutProject({ repoId: wanted.repoId, name: wanted.name || null, signal: abort.signal });
      if (cancelledFromChat || entry.replacement) return null;
      if (!project?.id) return { ok: false, error: `Durango Code could not add the ${wanted.name || 'Source'} checkout as a project.` };
      // The project is on this machine from now on: advertise it like any other.
      if (!projects.some((candidate) => candidate.id === project.id)) projects = [...projects, project];
      void register().catch(() => {});
      return { ok: true, project };
    } catch (error) {
      if (cancelledFromChat || entry.replacement) return null;
      const reason = truncateText(error?.message ?? String(error), DISPATCH_ERROR_MAX_CHARS - 120);
      return { ok: false, error: `Could not check out ${wanted.name || wanted.repoId} from Durango Source: ${reason}` };
    } finally {
      entry.beatCheckout = null;
      clearInterval(timer);
      abort.abort();
      if (entry.replacement || (cancelledFromChat === 'conflict' && dispatch.claimAttempt)) {
        // This attempt lost the lease before authorization. Do not mark
        // the dispatch id cancelled: the very next claim may be for it.
        entry.settled = true;
        release(entry);
      } else if (cancelledFromChat) {
        watchRun(entry);
        await cancelFromChat(entry, cancelledFromChat);
      }
    }
  };

  const handleDispatch = async (dispatch, current, account) => {
    const entry = {
      dispatch, current, account,
      project: null,
      threadId: null,
      heartbeat: null,
      settled: false,
      reports: Promise.resolve('ok'),
      startedAt: Date.now(),
    };
    const sameAccount = async () => (await isSignedIn()) && (!account || await client.currentAccount() === account);
    const valid = async () => await sameAccount() && current() && !entry.replacement && !entry.settled;
    if (!dispatch.settingsOnly) running.set(dispatch.id, entry);
    publish();
    try {
      if (!(await valid())) {
        // Signed out between claim and start: never run. The lease expires
        // and Durango offers the dispatch again.
        entry.settled = true;
        release(entry);
        return;
      }
      if (dispatch.settingsOnly && (!dispatch.threadId || typeof dispatch.persistent !== 'boolean')) {
        await fail(entry, 'Missing thread or persistence setting.');
        return;
      }
      if (!dispatch.settingsOnly && !String(dispatch.prompt ?? '').trim()) {
        await fail(entry, 'The dispatch had an empty prompt.');
        return;
      }
      const followUpThreadId = dispatch.threadId || null;
      const followUpThread = followUpThreadId ? await getThread(followUpThreadId).catch(() => undefined) : null;
      let resolved = followUpThreadId
        ? resolveFollowUpProject(
            dispatch,
            followUpThread ? (followUpThread.projectId ?? null) : undefined,
            projects,
            settings.allowedProjectIds
          )
        : resolveDispatchProject(dispatch, projects, settings.allowedProjectIds);
      if (!resolved.ok && canCheckoutDispatch(dispatch, settings.allowedProjectIds, Boolean(checkoutProject))) {
        if (!(await valid())) return release(entry);
        resolved = await checkoutForDispatch(entry);
        if (resolved === null) return;
        // The clone can take minutes: dispatch may have been turned off, an
        // allowlist set, or the account signed out meanwhile. Start nothing then.
        if (
          resolved.ok &&
          (!(await valid()) || !canCheckoutDispatch(dispatch, settings.allowedProjectIds, true))
        ) {
          await fail(entry, 'Durango dispatch was turned off or restricted on this machine while the repository was being cloned. Nothing ran.');
          return;
        }
      }
      if (!resolved.ok) {
        await fail(entry, resolved.error);
        return;
      }
      entry.project = resolved.project;
      if (dispatch.settingsOnly) {
        // A separate renderer command, never a prompt or a stop/restart.
        const ceiling = settings.accessMode;
        const authorized = () => current() && settings.accessMode === ceiling &&
          resolveFollowUpProject(dispatch, followUpThread?.projectId ?? null, projects, settings.allowedProjectIds).ok;
        if (!(await valid()) || !authorized()) {
          entry.settled = true;
          release(entry);
          return;
        }
        const result = await setPersistence(followUpThreadId, dispatch.persistent, dispatch.applyNow, ceiling, dispatch.liveDispatchId, async () => await valid() && authorized());
        if (!result?.ok || !result.modelId || !result.reasoningEffort) {
          await fail(entry, result?.error || 'Durango Code could not verify the thread setting.');
          return;
        }
        const effective = dispatchSettings(result);
        if (!effective || effective.persistent !== dispatch.persistent) {
          await fail(entry, 'Durango Code did not confirm the requested persistence setting.');
          return;
        }
        entry.settled = true;
        release(entry);
        const timing = effective.appliedToTurn
          ? 'Applied to subsequent steps of this turn and saved for future turns.'
          : dispatch.applyNow ? 'Saved for future turns. No live update confirmed.' : 'Saved for future turns.';
        await queueReport(entry, {
          status: 'finished', codeThreadId: followUpThreadId, effective,
          summary: `Persistent mode ${effective.persistent ? 'on' : 'off'} · ${timing} No turn started.`,
        }, { retries: reportRetryDelaysMs });
        return;
      }
      // A model the caller named must exist here: running the thread's or
      // project's usual model instead would quietly ignore what they asked for.
      // Chat has already chosen advertised tokens. Never remap a stale ID
      // to another model's label or change an explicit effort on the way to
      // the renderer, which checks it against the actual thread model.
      const chatChoice = dispatch.origin === 'chat' && !dispatch.bot && !dispatch.botId;
      const requestedModelId = dispatch.modelId ?? (followUpThreadId ? null : settings.modelId) ?? null;
      let modelId = null;
      let resolvedModel = null;
      const models = requestedModelId ? await listModels().catch(() => []) : [];
      if (requestedModelId && models.length === 0) {
        // No catalog to check against (it failed to load): let the renderer decide.
        modelId = requestedModelId;
      } else if (requestedModelId) {
        const model = resolveDispatchModel(requestedModelId, models, await getMachineName(), {
          exactOnly: chatChoice && Boolean(dispatch.modelId),
        });
        if (!model.ok) {
          // The Settings default is this machine's own choice: fall back to the
          // project's usual model when it's gone, as before.
          if (dispatch.modelId) {
            await fail(entry, model.error);
            return;
          }
        } else {
          modelId = model.model?.id ?? null;
          resolvedModel = model.model;
        }
      }
      const ceiling = settings.accessMode;
      const accessMode =
        followUpThread && !dispatch.accessMode
          ? capThreadAccessMode(followUpThread.accessMode, ceiling)
          : clampDispatchAccessMode(dispatch.accessMode, ceiling);
      // Only the authenticated Chat queue can grant a writable change.
      // Never treat a clamp, a legacy default or an omitted mode as a grant.
      const ownerAccessChange = dispatch.ownerAccessChange === true;
      if (ownerAccessChange) {
        if (!chatChoice || !followUpThread || !resolved.project ||
            !['workspace-write', 'full-access'].includes(dispatch.accessMode)) {
          await fail(entry, 'Invalid Chat access change. Check the thread and its local project.');
          return;
        }
        if (accessMode !== dispatch.accessMode) {
          await fail(entry, `Access change denied. Requested ${dispatch.accessMode}, but this machine allows at most ${ceiling}. Nothing ran.`);
          return;
        }
      }
      const authorized = () => {
        if (!current() || settings.accessMode !== ceiling) return false;
        if (!followUpThread) return isProjectAllowed(resolved.project.id, settings.allowedProjectIds);
        const live = resolveFollowUpProject(dispatch, followUpThread.projectId, projects, settings.allowedProjectIds);
        return live.ok && (!ownerAccessChange || Boolean(live.project));
      };
      // A claim can be cancelled or replaced during preparation, including
      // on this same machine. Never send a turn on an ambiguous response.
      if (!(await valid())) return release(entry);
      if (dispatch.claimAttempt) {
        const authorization = await queueReport(entry, { status: 'authorize' });
        if (authorization !== 'ok') {
          if (authorization === 'conflict') release(entry);
          else await fail(entry, 'Could not confirm dispatch authorization. Check the connection to Durango Code. No turn started.');
          return;
        }
      }
      if (!(await valid()) || !authorized()) {
        await fail(entry, 'The account or machine policy changed before this run could start.');
        return;
      }
      let result;
      try {
        result = await startRun({
          dispatch,
          project: resolved.project,
          threadId: followUpThreadId,
          prompt: buildDispatchPrompt(dispatch),
          accessMode,
          authorized: async () => await valid() && authorized(),
          ...(chatChoice && followUpThread ? {
            threadAccess: { ceiling, projectId: followUpThread.projectId, ownerAccessChange },
          } : {}),
          // A follow-up keeps its thread's model unless the caller named one.
          modelId,
          reasoningEffort: dispatch.persistent ? 'persistent' : chatChoice
            ? dispatch.reasoningEffort
            : dispatchEffort(dispatch.reasoningEffort, dispatch.modelId ? resolvedModel : null),
        });
      } catch (error) {
        result = { ok: false, error: error?.message ?? String(error) };
      }
      if (result?.deliveryUnconfirmed) {
        if (entry.settled) return result.forget?.();
        entry.forgetDelivery = result.forget;
        result = await result.completion;
      }
      if (entry.settled) return;
      if (!result?.ok || !result.threadId) {
        await fail(entry, !authorized()
          ? 'The account or machine policy changed before this run could start.'
          : result?.error || 'The agent could not start.');
        return;
      }
      // A bot's follow-up to a thread waiting on a "Needs you" request went
      // to the request as the person's reply (App.tsx runTurn): the thread
      // carries on in its own turn, reported by its own task, so this one
      // ends now instead of failing as "already running a turn".
      if (typeof result.answeredRequest === 'string' && result.answeredRequest) {
        entry.threadId = result.threadId;
        entry.settled = true;
        release(entry);
        await queueReport(
          entry,
          {
            status: 'finished',
            codeThreadId: result.threadId,
            summary: answeredRequestSummary(result.answeredRequest),
          },
          { retries: reportRetryDelaysMs }
        );
        return;
      }
      entry.threadId = result.threadId;
      entry.effective = dispatchSettings(result);
      // Report the run ID for every provider that supports live mid-turn steering.
      if (dispatch.sourceChat && !dispatch.bot && dispatch.origin === 'chat' &&
          isSteerableDispatchModel(entry.effective?.modelId) && result.steerRunId && steerRun) {
        entry.steerRunId = result.steerRunId;
      }
      publish();
      // The renderer may already have reported a very quick finish; that
      // report is queued behind nothing, so do not send `running` after it.
      if (entry.settled) return;
      const outcome = await queueReport(entry, {
        status: 'running',
        codeThreadId: result.threadId,
        ...(entry.effective ? { effective: entry.effective } : {}),
        ...(entry.steerRunId ? { steerRunId: entry.steerRunId } : {}),
        ...(result.threadTitle ? { codeThreadTitle: String(result.threadTitle).slice(0, 200) } : {}),
      });
      if (entry.settled) return;
      watchRun(entry);
      if (outcome === 'conflict' || outcome === 'stop') {
        await cancelFromChat(entry, outcome);
        return;
      }
      try {
        notify({ dispatch, project: resolved.project, threadId: result.threadId });
      } catch {}
    } catch (error) {
      if (!entry.settled) await fail(entry, error?.message ?? String(error));
    }
  };

  // --- claim loop ------------------------------------------------------------------

  const loop = async (myGeneration, signal) => {
    let failures = 0;
    let reRegistered = false;
    const current = () => myGeneration === generation && !signal.aborted && shouldRun();
    const backoff = async (error) => {
      failures += 1;
      const base = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(failures - 1, 6));
      const delay = Math.round(base * (0.75 + random() * 0.5));
      setStatus('error', error?.message ?? String(error));
      await sleep(delay, signal);
    };
    while (current()) {
      if (!isOnline()) {
        setStatus('offline', null);
        await sleep(OFFLINE_RECHECK_MS, signal);
        continue;
      }
      try {
        await register();
      } catch (error) {
        if (!current()) break;
        if (error instanceof DurangoError && error.code === 'not_signed_in') {
          setStatus('signed_out', null);
          break;
        }
        await backoff(error);
        continue;
      }
      // No window to create the thread in (macOS keeps running without
      // one): leave dispatches queued on Durango instead of failing them.
      // A machine waiting on a real local limit still has a live listener.
      if (!canStart() || (atLimit() && !settingsOnlyClaims)) {
        try {
          await register({ force: true });
        } catch (error) {
          await backoff(error);
          continue;
        }
      }
      if (!canStart()) {
        setStatus('no_window', null);
        await sleep(WINDOW_RECHECK_MS, signal);
        continue;
      }
      // Never ask an older server for a filtered claim: it could hand us
      // another launch while the machine is at its user-configured ceiling.
      const busy = atLimit();
      if (busy && !settingsOnlyClaims) {
        setStatus('busy', null);
        await waitForSlot(signal);
        continue;
      }
      if (!current()) break;
      setStatus(busy ? 'busy' : 'listening', null);
      let claimed;
      let account;
      try {
        const machineId = await getMachineId();
        account = await client.currentAccount?.();
        if (!current()) break;
        if (client.currentAccount && !account) throw new DurangoError('not_signed_in', 'Sign in to Durango.');
        const realtimeActive = Boolean(isRealtimeSubscribed());
        claimed = await client.claimDispatch({
          machineId,
          signal,
          account,
          listener: listener(),
          ...(realtimeActive ? { waitMs: 0 } : {}),
          ...(busy ? { settingsOnly: true, ...(realtimeActive ? {} : { waitMs: 2500 }) } : {}),
        });
        failures = 0;
        reRegistered = false;
      } catch (error) {
        if (!current() || isAbort(error)) continue;
        if (error instanceof DurangoError && error.apiCode === 'machine_not_registered') {
          // Durango forgot this machine (pruned, or another account's
          // registration): register again right away, back off if it repeats.
          registeredSignature = null;
          if (reRegistered) await backoff(error);
          reRegistered = true;
          continue;
        }
        if (error instanceof DurangoError && error.code === 'not_signed_in') {
          setStatus('signed_out', null);
          break;
        }
        await backoff(error);
        continue;
      }
      const dispatch = claimed?.dispatch;
      if (!dispatch) {
        if (pendingWake) {
          pendingWake = false;
          continue;
        }
        if (isRealtimeSubscribed()) {
          const waiter = new AbortController();
          idleWait = waiter;
          try {
            await sleep(realtimeSweepMs, AbortSignal.any([signal, waiter.signal]));
          } finally {
            if (idleWait === waiter) idleWait = null;
          }
        }
        continue;
      }
      if (!current() || cancelled.has(dispatch.id)) continue;
      const previous = running.get(dispatch.id);
      if (previous) {
        // A stale checkout can still be unwinding when its replacement arrives.
        // Keep only the newest lease and hand it the slot synchronously on release.
        const lastAttempt = previous.replacement?.dispatch.claimAttempt ?? previous.dispatch.claimAttempt;
        if (lastAttempt && dispatch.claimAttempt > lastAttempt && !previous.threadId) {
          previous.replacement = { dispatch, current, account };
          previous.abortCheckout?.();
        }
        continue;
      }
      if ((busy || atLimit()) && !dispatch.settingsOnly) continue;
      // Serialize settings writes so two toggles cannot arrive out of order.
      if (dispatch.settingsOnly) await handleDispatch(dispatch, current, account);
      else void handleDispatch(dispatch, current, account);
    }
  };

  const restart = () => {
    generation += 1;
    idleWait?.abort();
    idleWait = null;
    pendingWake = false;
    controller?.abort();
    controller = null;
    wakeSlotWaiters();
    if (!shouldRun()) {
      setStatus(
        !settings.enabled ? 'off' : !signedIn ? 'signed_out' : suspended ? 'paused' : 'off',
        null
      );
      return;
    }
    const myController = new AbortController();
    controller = myController;
    const myGeneration = generation;
    const previous = loopPromise ?? Promise.resolve();
    loopPromise = previous
      .catch(() => {})
      .then(() => loop(myGeneration, myController.signal))
      .catch((error) => log('claim loop stopped', error?.message ?? error))
      .finally(() => {
        if (myGeneration === generation && status !== 'signed_out' && status !== 'error') {
          if (!shouldRun()) setStatus(!settings.enabled ? 'off' : 'paused', null);
        }
      });
  };

  const stopHeartbeats = () => {
    for (const entry of running.values()) {
      if (entry.heartbeat) clearInterval(entry.heartbeat);
      entry.heartbeat = null;
    }
  };

  function getState() {
    return {
      enabled: settings.enabled,
      signedIn,
      status,
      lastError,
      maxRunning: settings.maxRunning,
      running: [...running.values()].map((entry) => ({
        dispatchId: entry.dispatch.id,
        threadId: entry.threadId,
        projectName: entry.project?.name ?? entry.dispatch.project?.name ?? null,
      })),
    };
  }

  return {
    getState,
    /** Settings and the project list from the renderer (startup and every change). */
    configure({ settings: nextSettings, projects: nextProjects } = {}) {
      const previous = settings;
      settings = normalizeDispatchSettings(nextSettings);
      if (Array.isArray(nextProjects)) projects = nextProjects;
      const lifecycleChanged = previous.enabled !== settings.enabled;
      if (lifecycleChanged || !loopPromise) {
        restart();
      } else {
        if (settings.maxRunning !== previous.maxRunning) wakeSlotWaiters();
        // Projects or the allowlist changed: re-register now (no-op when the
        // payload is unchanged) instead of after the current long-poll.
        if (shouldRun()) void register().catch((error) => log('registration failed', error?.message ?? error));
      }
      publish();
    },
    /** Account transitions. Sign-out stops polling at once. */
    accountChanged(isSignedInNow) {
      const next = Boolean(isSignedInNow);
      // Same state: only a loop that gave up on the account (the key could
      // not be minted) restarts; an active long-poll is left alone.
      if (next === signedIn && !(next && (status === 'signed_out' || status === 'error'))) return;
      signedIn = next;
      registeredSignature = null;
      if (!signedIn) stopHeartbeats();
      else {
        for (const entry of running.values()) {
          if (!entry.heartbeat && !entry.settled && (entry.threadId || entry.interrupted)) watchRun(entry);
        }
      }
      restart();
    },
    /**
     * Interrupt the idle sweep (never an in-flight claim) and wake active-run
     * heartbeats immediately so stop/steer commands arrive near-instantly.
     */
    wake() {
      if (!shouldRun()) return;
      if (idleWait) idleWait.abort();
      else pendingWake = true;
      for (const entry of running.values()) {
        if (entry.settled || entry.stopping) continue;
        if (entry.threadId || entry.interrupted) beatEntry(entry);
        else entry.beatCheckout?.();
      }
    },
    suspend() {
      if (suspended) return;
      suspended = true;
      restart();
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      restart();
    },
    /**
     * The renderer saw a dispatched thread settle. `outcome`: finished |
     * failed | cancelled. Also accepted for dispatches this process no longer tracks
     * (app restarted mid-run), and again for each turn the thread later
     * resumes by itself or the end of its wait (`seq`, the report's sequence
     * number, grows). `{ retry: true }`: not delivered (offline); try again later.
     * `waiting`: the turn ended but the thread still waits on these.
     */
    async settle({ dispatchId, claimAttempt, threadId, outcome, summary, error, waiting, seq }) {
      if (!dispatchId || cancelled.has(dispatchId)) return { ok: true, skipped: true };
      const entry = running.get(dispatchId) ?? {
        dispatch: { id: dispatchId, claimAttempt, project: {} },
        threadId: threadId ?? null,
        heartbeat: null,
        settled: false,
        reports: Promise.resolve('ok'),
      };
      // A delayed renderer report must never inherit a replacement claim's
      // attempt or free its local slot, even on the same machine.
      if (claimAttempt !== entry.dispatch.claimAttempt || (entry.threadId && threadId && entry.threadId !== threadId)) {
        return { ok: true, skipped: true };
      }
      // The renderer marks messages stopped before native Stop finishes.
      // Only the command result can acknowledge a stop in flight.
      if (outcome === 'cancelled' && entry.stopPending) return { ok: false, retry: true };
      if (entry.settled && running.get(dispatchId) !== entry) return { ok: true, skipped: true };
      entry.settled = true;
      release(entry);
      const isBotDispatch = Boolean(entry.dispatch?.bot || entry.dispatch?.botId);
      const body =
        outcome === 'cancelled'
          ? { status: 'cancelled', ...(threadId || entry.threadId ? { codeThreadId: threadId || entry.threadId } : {}) }
          : outcome === 'finished'
          ? {
              status: 'finished',
              ...(threadId || entry.threadId ? { codeThreadId: threadId || entry.threadId } : {}),
              summary:
                clipMiddle(
                  compactFileLinks(summary),
                  DISPATCH_SUMMARY_MAX_CHARS,
                  isBotDispatch ? { threadId: threadId || entry.threadId } : undefined
                ) || 'The agent finished.',
              ...(Array.isArray(waiting) && waiting.length ? { waiting } : {}),
              ...(seq ? { reportSeq: seq } : {}),
            }
          : {
              status: 'failed',
              ...(threadId || entry.threadId ? { codeThreadId: threadId || entry.threadId } : {}),
              error: truncateText(error, DISPATCH_ERROR_MAX_CHARS) || 'The agent stopped with an error.',
              ...(seq ? { reportSeq: seq } : {}),
            };
      if (entry.effective) body.effective = entry.effective;
      const result = await queueReport(entry, body, { retries: reportRetryDelaysMs });
      return { ok: result !== 'failed' && result !== 'retry', result, ...(result === 'retry' ? { retry: true } : {}) };
    },
    /**
     * The dispatched thread still runs but needs the person (`kind: 'input'`)
     * or looks stuck (`'stuck'`): Durango passes it to the bot whose task this
     * is (a Durango Chat dispatch takes nothing). `seq`: the live run's final
     * report number, so Durango drops it once that run has reported. One
     * attempt: `{ retry: true }` when it didn't get through, and the renderer
     * sends it again only if it still holds (the request may be answered by
     * then).
     */
    async notice({ dispatchId, threadId, kind, key, seq, detail }) {
      if (!dispatchId || cancelled.has(dispatchId)) return { ok: true, skipped: true };
      const machineId = await machineIdForReports();
      if (!machineId) return { ok: false, retry: true };
      const body = {
        machineId,
        notice: { kind, key, seq, detail: clipMiddle(detail, DISPATCH_SUMMARY_MAX_CHARS, { threadId }) },
        ...(threadId ? { codeThreadId: threadId } : {}),
      };
      try {
        const result = await client.noticeDispatch(dispatchId, body);
        return { ok: result.ok !== false, ...(result.stale ? { stale: true } : {}) };
      } catch (error) {
        if (error instanceof DurangoError && error.code === 'api' && error.status && error.status < 500) return { ok: false };
        return { ok: false, retry: true };
      }
    },
    /** Quit: stop polling and heartbeats (in-flight runs die with the app). */
    stop() {
      settings = { ...settings, enabled: false };
      stopHeartbeats();
      restart();
    },
    /** For tests: resolves when the current loop exits. */
    idle: () => loopPromise ?? Promise.resolve(),
  };
};
