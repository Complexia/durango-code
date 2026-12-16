import crypto from 'node:crypto';

export const DISPATCH_START_TIMEOUT_MS = 120_000;
export const DISPATCH_COMPLETION_TIMEOUT_MS = 5 * 60_000;
export const DISPATCH_COMMAND_PREFIX = 'durango-dispatch:';
export const DEFAULT_ENSURE_RENDERER_TIMEOUT_MS = 20_000;

/**
 * Coordinates main → renderer dispatch commands (`runTurn`, `stopTurn`,
 * `threadState`, `threadTurnState`, `userAction`, `addProject`, etc.).
 *
 * When Electron is alive on macOS with all visible windows closed, invoking
 * `dispatchRemoteCommand` returns 0 because no renderer is registered. Instead
 * of immediately failing with "Open a Durango Code window...", this requester
 * calls `ensureRenderer()` (deduplicated across concurrent calls) to wake a
 * hidden background renderer window and then dispatches the command cleanly.
 */
export const createDispatchRendererCommandRequester = ({
  dispatchRemoteCommand,
  ensureRenderer = null,
  startTimeoutMs = DISPATCH_START_TIMEOUT_MS,
  completionTimeoutMs = DISPATCH_COMPLETION_TIMEOUT_MS,
  ensureTimeoutMs = DEFAULT_ENSURE_RENDERER_TIMEOUT_MS,
  randomId = () => crypto.randomUUID(),
  now = () => Date.now(),
} = {}) => {
  const pendingCommands = new Map(); // commandId -> { resolve, timer, claimed }
  let ensuringPromise = null;

  const settle = (commandId, result) => {
    const pending = pendingCommands.get(commandId);
    if (!pending) return false;
    pendingCommands.delete(commandId);
    clearTimeout(pending.timer);
    pending.resolve(result);
    return true;
  };

  const ensureOnce = (timeoutMs) => {
    if (typeof ensureRenderer !== 'function') return Promise.resolve(false);
    if (!ensuringPromise) {
      ensuringPromise = Promise.resolve()
        .then(() => ensureRenderer({ timeoutMs }))
        .then((ok) => ok === true)
        .catch(() => false)
        .finally(() => {
          ensuringPromise = null;
        });
    }
    return ensuringPromise;
  };

  const request = (command, timeoutMs = startTimeoutMs, authorized = () => true, commitSteer = null) =>
    new Promise((resolve) => {
      const commandId = `${DISPATCH_COMMAND_PREFIX}${randomId()}`;
      const timer = setTimeout(
        () => settle(commandId, { ok: false, error: 'Durango Code did not start the agent in time.' }),
        timeoutMs
      );
      timer.unref?.();
      pendingCommands.set(commandId, { resolve, timer, claimed: false, authorized, commitSteer });

      const sendNow = () =>
        dispatchRemoteCommand({ commandId, expiresAt: now() + timeoutMs, command });

      if (sendNow() > 0) return;

      if (typeof ensureRenderer !== 'function') {
        settle(commandId, {
          ok: false,
          error: 'Open a Durango Code window on this Mac to run agents from Durango Chat.',
        });
        return;
      }

      void ensureOnce(Math.min(timeoutMs, ensureTimeoutMs)).then((ready) => {
        if (!pendingCommands.has(commandId)) return;
        if (ready && sendNow() > 0) return;
        settle(commandId, {
          ok: false,
          error: 'Open a Durango Code window on this Mac to run agents from Durango Chat.',
        });
      });
    });

  const isCommand = (commandId) =>
    typeof commandId === 'string' && commandId.startsWith(DISPATCH_COMMAND_PREFIX);

  const claim = ({ commandId } = {}) => {
    const pending = pendingCommands.get(commandId);
    if (!pending || pending.claimed || !pending.authorized()) return { ok: false };
    pending.claimed = true;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(
      () => settle(commandId, pending.commitSteer
        ? { ok: false, deliveryUnconfirmed: true, error: 'Steer delivery timed out.' }
        : { ok: false, error: 'Durango Code did not confirm the agent start in time.' }),
      completionTimeoutMs
    );
    pending.timer.unref?.();
    if (pending.commitSteer) {
      // Reserve locally before awaiting the server. A lost reply never
      // authorizes injection, even if a duplicate claim comes in.
      return pending.commitSteer().then(ok => ({
        ok: ok && pendingCommands.get(commandId) === pending && pending.authorized(),
      }), () => ({ ok: false }));
    }
    return { ok: true };
  };

  const resolve = (payload) => ({
    ok: settle(payload?.commandId, {
      ok: payload?.ok === true,
      ...(payload?.deliveryUnconfirmed === true ? { deliveryUnconfirmed: true } : {}),
      ...(typeof payload?.steerRunId === 'string' ? { steerRunId: payload.steerRunId } : {}),
      threadId: typeof payload?.threadId === 'string' ? payload.threadId : undefined,
      threadTitle: typeof payload?.threadTitle === 'string' ? payload.threadTitle : undefined,
      projectId: typeof payload?.projectId === 'string' ? payload.projectId : undefined,
      modelId: typeof payload?.modelId === 'string' ? payload.modelId : undefined,
      reasoningEffort: typeof payload?.reasoningEffort === 'string' ? payload.reasoningEffort : undefined,
      accessMode: typeof payload?.accessMode === 'string' ? payload.accessMode : undefined,
      mirrored: payload?.mirrored === true ? true : undefined,
      ...(typeof payload?.appliedToTurn === 'boolean' ? { appliedToTurn: payload.appliedToTurn } : {}),
      running: typeof payload?.running === 'boolean' ? payload.running : undefined,
      requests: Array.isArray(payload?.requests)
        ? payload.requests
            .filter((item) => item && typeof item.id === 'string' && typeof item.action === 'string')
            .slice(0, 20)
            .map((item) => ({
              id: item.id,
              action: item.action.slice(0, 2_000),
              ...(typeof item.url === 'string' ? { url: item.url } : {}),
              ...(typeof item.threadId === 'string' ? { threadId: item.threadId } : {}),
            }))
        : undefined,
      secretIds: Array.isArray(payload?.secretIds)
        ? payload.secretIds.filter((id) => typeof id === 'string').slice(0, 20)
        : undefined,
      answeredRequest: typeof payload?.answeredRequest === 'string' ? payload.answeredRequest : undefined,
      error: typeof payload?.error === 'string' ? payload.error : undefined,
    }),
  });

  return {
    request,
    claim,
    resolve,
    settle,
    isCommand,
  };
};
