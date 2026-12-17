import { DISPATCH_CLAIM_WAIT_MS, DurangoError } from './durango-client.js';
import {
  CHAT_INFERENCE_PROVIDERS,
  discoverChatInferenceProviders,
  normalizeChatInferenceSettings,
} from './chat-inference-harnesses.js';

// Worker for "Durango Chat on this computer" (local subscription inference).
//
// Strictly opt-in (`enabled: false` by default) and completely independent of
// Bots (bot-replies.js) and Agent Dispatch (durango-dispatch.js).
//
// When enabled and signed in:
// 1. Sends a heartbeat every 20 s advertising opted-in local CLI providers,
//    models, auth mode, quota health, and cooldowns; honors `cancelledJobIds`.
// 2. Runs a claim long-poll loop (`POST /api/v1/code/chat-inference/claim`).
// 3. Streams isolated text/reasoning progress (~350 ms throttled, monotonic
//    `seq`), honors server cancellation, and reports final result/error.
// 4. Sends a proactive `offline` beacon on disable, sign-out, suspend, or quit.

export const CHAT_INFERENCE_PROTOCOL_VERSION = 1;
export const CHAT_INFERENCE_CAPABILITIES = Object.freeze(['isolated-text-only']);
export const CHAT_INFERENCE_HEARTBEAT_MS = 20_000;
export const CHAT_INFERENCE_PROGRESS_THROTTLE_MS = 350;
export const CHAT_INFERENCE_LEASE_KEEPALIVE_MS = 30_000;
export const CHAT_INFERENCE_MAX_CONCURRENT = 3;
export const CHAT_INFERENCE_QUOTA_COOLDOWN_MS = 10 * 60_000;
export const CHAT_INFERENCE_AUTH_COOLDOWN_MS = 5 * 60_000;

const MAX_BACKOFF_MS = 60_000;
const OFFLINE_RECHECK_MS = 15_000;
const UNAVAILABLE_RECHECK_MS = 30_000;
const FINISH_RETRY_DELAYS_MS = [0, 1_000, 3_000];

const abortableSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted || !(ms > 0)) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

const parsePromptPayload = (raw) => {
  if (raw && typeof raw === 'object' && Array.isArray(raw.messages)) {
    return {
      version: Number(raw.version) || 1,
      isolatedTextOnly: raw.isolatedTextOnly !== false,
      messages: raw.messages,
    };
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) return null;
    return {
      version: Number(parsed.version) || 1,
      isolatedTextOnly: parsed.isolatedTextOnly !== false,
      messages: parsed.messages,
    };
  } catch {
    return null;
  }
};

const isTerminalApiError = (error) =>
  error instanceof DurangoError &&
  error.code === 'api' &&
  typeof error.status === 'number' &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

export const createChatInferenceWorker = ({
  client,
  getMachineId,
  getMachineName = async () => 'Computer',
  platform = process.platform,
  isSignedIn = async () => false,
  isOnline = () => true,
  listModels = async () => [],
  getLimits = () => null,
  getQuotaHealth = () => null,
  getAuthHints = async () => null,
  refreshLimits = null,
  runTurn,
  heartbeatMs = CHAT_INFERENCE_HEARTBEAT_MS,
  claimWaitMs = DISPATCH_CLAIM_WAIT_MS,
  progressThrottleMs = CHAT_INFERENCE_PROGRESS_THROTTLE_MS,
  leaseKeepaliveMs = CHAT_INFERENCE_LEASE_KEEPALIVE_MS,
  maxConcurrent = CHAT_INFERENCE_MAX_CONCURRENT,
  quotaCooldownMs = CHAT_INFERENCE_QUOTA_COOLDOWN_MS,
  authCooldownMs = CHAT_INFERENCE_AUTH_COOLDOWN_MS,
  onStateChange = null,
  now = () => Date.now(),
  log = (...args) => console.info('[chat inference]', ...args),
} = {}) => {
  let settings = normalizeChatInferenceSettings(null);
  let signedIn = false;
  let suspended = false;
  let stopped = false;
  let status = 'off';
  let lastHeartbeatAt = null;
  let lastError = null;
  let wasOnlineOnServer = false;

  const cooldowns = new Map(); // providerId -> { until, reason }
  const activeJobs = new Map(); // jobId -> { jobId, leaseId, provider, modelId, startedAt, abortController }
  const stateListeners = new Set();
  if (typeof onStateChange === 'function') stateListeners.add(onStateChange);

  let cachedProviders = discoverChatInferenceProviders({
    models: [],
    allowedProviders: settings.allowedProviders,
    now: now(),
  });

  let runGeneration = 0;
  let loopAbort = null;
  let heartbeatPromise = null;
  let claimPromise = null;
  let wakeClaimWaiter = null;

  const formatStateProviders = (providers) =>
    providers.map((entry) => ({
      ...entry,
      allowed: settings.allowedProviders[entry.id] === true,
      modelCount: Array.isArray(entry.models) ? entry.models.length : 0,
    }));

  const getState = () => ({
    enabled: settings.enabled,
    status,
    activeJobs: [...activeJobs.values()].map(({ jobId, provider, modelId, startedAt }) => ({
      jobId,
      provider,
      modelId,
      startedAt,
    })),
    providers: formatStateProviders(cachedProviders),
    lastHeartbeatAt,
    error: lastError,
  });

  const publish = () => {
    const snapshot = getState();
    for (const listener of [...stateListeners]) {
      try {
        listener(snapshot);
      } catch {}
    }
  };

  const setStatus = (nextStatus, error = null) => {
    const nextError = error ? String(error) : null;
    if (status === nextStatus && lastError === nextError) return;
    status = nextStatus;
    lastError = nextError;
    publish();
  };

  const refreshProviders = async ({ forHeartbeat = false } = {}) => {
    if (typeof refreshLimits === 'function') {
      try {
        refreshLimits(settings.allowedProviders);
      } catch {}
    }
    const [models, authHints] = await Promise.all([
      Promise.resolve(listModels()).catch(() => []),
      Promise.resolve(getAuthHints?.()).catch(() => null),
    ]);
    const limits = typeof getLimits === 'function' ? getLimits() : null;
    const quotaHealth = typeof getQuotaHealth === 'function' ? getQuotaHealth() : null;
    const discoveredAll = discoverChatInferenceProviders({
      models,
      allowedProviders: settings.allowedProviders,
      quotaHealth,
      cooldowns,
      limits,
      authHints,
      now: now(),
      forHeartbeat: false,
    });
    cachedProviders = discoveredAll;
    publish();
    if (!forHeartbeat) return discoveredAll;
    return discoverChatInferenceProviders({
      models,
      allowedProviders: settings.allowedProviders,
      quotaHealth,
      cooldowns,
      limits,
      authHints,
      now: now(),
      forHeartbeat: true,
    });
  };

  const cancelJob = (jobId) => {
    const entry = activeJobs.get(jobId);
    if (!entry) return false;
    entry.abortController.abort();
    return true;
  };

  const cancelAllJobs = () => {
    for (const entry of activeJobs.values()) {
      try {
        entry.abortController.abort();
      } catch {}
    }
  };

  const sendOfflineBeacon = async () => {
    if (!wasOnlineOnServer) return { ok: true, skipped: true };
    wasOnlineOnServer = false;
    const machineId = await Promise.resolve(getMachineId?.()).catch(() => null);
    if (!machineId || typeof client?.reportChatInferenceOffline !== 'function') return { ok: false };
    return await client.reportChatInferenceOffline({ machineId }).catch(() => ({ ok: false }));
  };

  const stopLoops = ({ sendOffline = false, cancelJobs = false } = {}) => {
    runGeneration += 1;
    if (loopAbort) {
      try {
        loopAbort.abort();
      } catch {}
      loopAbort = null;
    }
    if (wakeClaimWaiter) {
      const wake = wakeClaimWaiter;
      wakeClaimWaiter = null;
      wake();
    }
    if (cancelJobs) cancelAllJobs();
    if (sendOffline) void sendOfflineBeacon();
  };

  const shouldRun = () => !stopped && !suspended && settings.enabled && signedIn;

  const recordCooldown = (providerId, durationMs, reason) => {
    if (!CHAT_INFERENCE_PROVIDERS.includes(providerId)) return;
    cooldowns.set(providerId, {
      until: now() + durationMs,
      reason: String(reason || 'Temporarily unavailable').slice(0, 200),
    });
  };

  const pushHeartbeat = async (signal) => {
    const machineId = await Promise.resolve(getMachineId?.()).catch(() => null);
    if (!machineId) throw new Error('Machine id is not ready yet.');
    const [name, providers] = await Promise.all([
      Promise.resolve(getMachineName?.()).catch(() => 'Computer'),
      refreshProviders({ forHeartbeat: true }),
    ]);
    if (signal?.aborted) return null;
    const result = await client.sendChatInferenceHeartbeat({
      machineId,
      name: name || 'Computer',
      platform,
      protocolVersion: CHAT_INFERENCE_PROTOCOL_VERSION,
      capabilities: [...CHAT_INFERENCE_CAPABILITIES],
      providers,
      signal,
    });
    wasOnlineOnServer = true;
    lastHeartbeatAt = now();
    if (Array.isArray(result?.cancelledJobIds)) {
      for (const cancelledId of result.cancelledJobIds) {
        if (activeJobs.has(cancelledId)) {
          log(`server cancelled job ${cancelledId} via heartbeat`);
          cancelJob(cancelledId);
        }
      }
    }
    const anyAvailable = providers.some((provider) => provider.available);
    if (anyAvailable && wakeClaimWaiter) {
      const wake = wakeClaimWaiter;
      wakeClaimWaiter = null;
      wake();
    }
    if (activeJobs.size > 0) setStatus('running');
    else if (!anyAvailable) setStatus('unavailable');
    else setStatus('connected');
    return { result, providers };
  };

  const finishJobWithRetry = async (payload) => {
    for (let i = 0; i < FINISH_RETRY_DELAYS_MS.length; i += 1) {
      const delay = FINISH_RETRY_DELAYS_MS[i];
      if (delay > 0) await abortableSleep(delay, null);
      try {
        await client.finishChatInferenceJob(payload);
        return true;
      } catch (error) {
        if (isTerminalApiError(error)) return false;
        if (i === FINISH_RETRY_DELAYS_MS.length - 1) {
          log(`failed to report finish for job ${payload.jobId}:`, error?.message ?? error);
        }
      }
    }
    return false;
  };

  const executeJob = async (job, { machineId, account }) => {
    const jobAbort = new AbortController();
    const entry = {
      jobId: job.jobId,
      leaseId: job.leaseId,
      provider: job.provider,
      modelId: job.modelId,
      startedAt: now(),
      abortController: jobAbort,
    };
    activeJobs.set(job.jobId, entry);
    setStatus('running');

    try {
      if (!settings.enabled || settings.allowedProviders[job.provider] !== true) {
        await finishJobWithRetry({
          jobId: job.jobId,
          machineId,
          leaseId: job.leaseId,
          ok: false,
          errorCode: 'machine_provider_disabled',
          errorMessage: `${job.provider} is disabled for Durango Chat on this computer.`,
          account,
        });
        return;
      }

      const payload = parsePromptPayload(job.promptPayload);
      if (!payload || payload.messages.length === 0) {
        await finishJobWithRetry({
          jobId: job.jobId,
          machineId,
          leaseId: job.leaseId,
          ok: false,
          errorCode: 'machine_execution_failed',
          errorMessage: 'Chat inference job contained an empty or invalid prompt payload.',
          account,
        });
        return;
      }

      // Throttled, serialized progress reporter with monotonic `seq`.
      let seq = 0;
      let latestText = '';
      let latestReasoning = '';
      let dirty = false;
      let lastSentAt = 0;
      let throttleTimer = null;
      let inFlightProgress = null;
      let serverCancelled = false;

      const clearThrottle = () => {
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
      };

      const flushProgress = (forceKeepalive = false) => {
        clearThrottle();
        if ((!dirty && !forceKeepalive) || serverCancelled || jobAbort.signal.aborted) return;
        if (inFlightProgress) return;
        dirty = false;
        const nextSeq = (seq += 1);
        const textSnapshot = latestText;
        const reasoningSnapshot = latestReasoning;
        lastSentAt = now();
        inFlightProgress = Promise.resolve()
          .then(() =>
            client.reportChatInferenceProgress({
              jobId: job.jobId,
              machineId,
              leaseId: job.leaseId,
              seq: nextSeq,
              text: textSnapshot,
              ...(reasoningSnapshot ? { reasoning: reasoningSnapshot } : {}),
              signal: jobAbort.signal,
              account,
            })
          )
          .then((res) => {
            if (res?.cancelled === true) {
              serverCancelled = true;
              jobAbort.abort();
            }
          })
          .catch(() => {})
          .finally(() => {
            inFlightProgress = null;
            if (dirty && !serverCancelled && !jobAbort.signal.aborted) {
              scheduleProgress();
            }
          });
      };

      const keepaliveTimer =
        leaseKeepaliveMs > 0
          ? setInterval(() => {
              if (serverCancelled || jobAbort.signal.aborted) return;
              if (now() - lastSentAt >= leaseKeepaliveMs) {
                flushProgress(true);
              }
            }, Math.max(1_000, Math.min(leaseKeepaliveMs, 15_000)))
          : null;
      keepaliveTimer?.unref?.();

      const scheduleProgress = () => {
        if (serverCancelled || jobAbort.signal.aborted) return;
        const elapsed = now() - lastSentAt;
        if (elapsed >= progressThrottleMs && !inFlightProgress) {
          flushProgress();
          return;
        }
        if (throttleTimer) return;
        const delay = Math.max(0, progressThrottleMs - elapsed);
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          flushProgress();
        }, delay);
        throttleTimer.unref?.();
      };

      const onProgress = ({ text = '', reasoning = '' } = {}) => {
        if (typeof text === 'string' && text.length >= latestText.length) latestText = text;
        if (typeof reasoning === 'string' && reasoning.length >= latestReasoning.length) latestReasoning = reasoning;
        dirty = true;
        scheduleProgress();
      };

      let outcome;
      try {
        outcome = await runTurn({
          provider: job.provider,
          modelId: job.modelId,
          reasoningEffort: job.reasoningEffort ?? null,
          messages: payload.messages,
          signal: jobAbort.signal,
          onProgress,
        });
      } catch (error) {
        outcome = {
          ok: false,
          cancelled: jobAbort.signal.aborted,
          errorCode: jobAbort.signal.aborted ? 'machine_stopped' : 'machine_execution_failed',
          errorMessage: error?.message || String(error),
        };
      } finally {
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        clearThrottle();
        if (inFlightProgress) {
          await inFlightProgress.catch(() => {});
        }
      }

      if (serverCancelled || jobAbort.signal.aborted || outcome?.cancelled) {
        await finishJobWithRetry({
          jobId: job.jobId,
          machineId,
          leaseId: job.leaseId,
          ok: false,
          cancelled: true,
          ...(latestText ? { text: latestText } : {}),
          ...(latestReasoning ? { reasoning: latestReasoning } : {}),
          errorCode: 'machine_stopped',
          errorMessage: 'Turn was cancelled.',
          account,
        });
        return;
      }

      if (outcome?.ok) {
        const finalText = typeof outcome.text === 'string' ? outcome.text : latestText;
        const finalReasoning = typeof outcome.reasoning === 'string' ? outcome.reasoning : latestReasoning;
        await finishJobWithRetry({
          jobId: job.jobId,
          machineId,
          leaseId: job.leaseId,
          ok: true,
          text: finalText,
          ...(finalReasoning ? { reasoning: finalReasoning } : {}),
          ...(outcome.usage ? { usage: outcome.usage } : {}),
          account,
        });
        return;
      }

      const errorCode = outcome?.errorCode || 'machine_execution_failed';
      const errorMessage = outcome?.errorMessage || 'Local CLI turn failed.';
      if (errorCode === 'machine_quota_exhausted' || outcome?.isQuota) {
        recordCooldown(job.provider, quotaCooldownMs, errorMessage);
        if (shouldRun()) void pushHeartbeat(loopAbort?.signal).catch(() => {});
      } else if (errorCode === 'machine_provider_disabled' || outcome?.isAuthOrUnavailable) {
        recordCooldown(job.provider, authCooldownMs, errorMessage);
        if (shouldRun()) void pushHeartbeat(loopAbort?.signal).catch(() => {});
      }

      await finishJobWithRetry({
        jobId: job.jobId,
        machineId,
        leaseId: job.leaseId,
        ok: false,
        ...(latestText ? { text: latestText } : {}),
        ...(latestReasoning ? { reasoning: latestReasoning } : {}),
        errorCode,
        errorMessage,
        account,
      });
    } finally {
      activeJobs.delete(job.jobId);
      if (wakeClaimWaiter) {
        const wake = wakeClaimWaiter;
        wakeClaimWaiter = null;
        wake();
      }
      if (shouldRun()) {
        const anyAvailable = cachedProviders.some((provider) => provider.available);
        setStatus(activeJobs.size > 0 ? 'running' : anyAvailable ? 'connected' : 'unavailable');
      } else {
        publish();
      }
    }
  };

  const runHeartbeatLoop = (generation, signal) => {
    const previous = heartbeatPromise;
    const run = (async () => {
      if (previous) await previous.catch(() => {});
      if (generation !== runGeneration || signal.aborted || !shouldRun()) return;
      let backoffMs = 2_000;
      while (generation === runGeneration && !signal.aborted && shouldRun()) {
        if (!isOnline()) {
          setStatus('offline');
          await abortableSleep(OFFLINE_RECHECK_MS, signal);
          continue;
        }
        try {
          await pushHeartbeat(signal);
          backoffMs = 2_000;
          await abortableSleep(heartbeatMs, signal);
        } catch (error) {
          if (signal.aborted || generation !== runGeneration) break;
          if (error instanceof DurangoError && error.code === 'not_signed_in') {
            signedIn = false;
            setStatus('signed_out');
            break;
          }
          setStatus('error', error?.message || String(error));
          await abortableSleep(backoffMs, signal);
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
        }
      }
    })().finally(() => {
      if (heartbeatPromise === run) heartbeatPromise = null;
    });
    heartbeatPromise = run;
    return run;
  };

  const runClaimLoop = (generation, signal) => {
    const previous = claimPromise;
    const run = (async () => {
      if (previous) await previous.catch(() => {});
      if (generation !== runGeneration || signal.aborted || !shouldRun()) return;
      let backoffMs = 2_000;
      while (generation === runGeneration && !signal.aborted && shouldRun()) {
        if (!isOnline()) {
          await abortableSleep(OFFLINE_RECHECK_MS, signal);
          continue;
        }
        const anyAvailable = cachedProviders.some((provider) => provider.available);
        if (!anyAvailable) {
          await new Promise((resolve) => {
            if (signal.aborted || generation !== runGeneration) {
              resolve();
              return;
            }
            let doneFlag = false;
            const done = () => {
              if (doneFlag) return;
              doneFlag = true;
              clearTimeout(timer);
              signal.removeEventListener('abort', done);
              if (wakeClaimWaiter === done) wakeClaimWaiter = null;
              resolve();
            };
            const timer = setTimeout(done, UNAVAILABLE_RECHECK_MS);
            timer.unref?.();
            wakeClaimWaiter = done;
            signal.addEventListener('abort', done, { once: true });
          });
          continue;
        }
        if (activeJobs.size >= maxConcurrent) {
          await new Promise((resolve) => {
            if (signal.aborted || generation !== runGeneration || activeJobs.size < maxConcurrent) {
              resolve();
              return;
            }
            const done = () => {
              signal.removeEventListener('abort', done);
              if (wakeClaimWaiter === done) wakeClaimWaiter = null;
              resolve();
            };
            wakeClaimWaiter = done;
            signal.addEventListener('abort', done, { once: true });
          });
          continue;
        }
        const machineId = await Promise.resolve(getMachineId?.()).catch(() => null);
        if (!machineId) {
          await abortableSleep(2_000, signal);
          continue;
        }
        const account = typeof client?.currentAccount === 'function'
          ? await client.currentAccount().catch(() => null)
          : null;
        try {
          const { job } = await client.claimChatInferenceJob({
            machineId,
            waitMs: claimWaitMs,
            signal,
            ...(account ? { account } : {}),
          });
          backoffMs = 2_000;
          if (signal.aborted || generation !== runGeneration) break;
          if (job) {
            void executeJob(job, { machineId, account });
          }
        } catch (error) {
          if (signal.aborted || generation !== runGeneration) break;
          if (error instanceof DurangoError && (error.code === 'not_signed_in' || error.code === 'account_changed')) {
            if (error.code === 'not_signed_in') {
              signedIn = false;
              setStatus('signed_out');
            }
            break;
          }
          await abortableSleep(backoffMs, signal);
          backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
        }
      }
    })().finally(() => {
      if (claimPromise === run) claimPromise = null;
    });
    claimPromise = run;
    return run;
  };

  const reconcile = () => {
    if (stopped) {
      stopLoops({ sendOffline: true, cancelJobs: true });
      setStatus('off');
      return;
    }
    if (!settings.enabled) {
      stopLoops({ sendOffline: true, cancelJobs: true });
      setStatus('off');
      return;
    }
    if (!signedIn) {
      stopLoops({ sendOffline: true, cancelJobs: true });
      setStatus('signed_out');
      return;
    }
    if (suspended) {
      stopLoops({ sendOffline: true, cancelJobs: false });
      setStatus('paused');
      return;
    }
    if (!loopAbort || loopAbort.signal.aborted) {
      runGeneration += 1;
      const gen = runGeneration;
      loopAbort = new AbortController();
      const { signal } = loopAbort;
      setStatus(activeJobs.size > 0 ? 'running' : 'connecting');
      void runHeartbeatLoop(gen, signal);
      void runClaimLoop(gen, signal);
    } else {
      // Already running; push a fresh heartbeat right away so provider toggles propagate immediately.
      void pushHeartbeat(loopAbort.signal).catch(() => {});
    }
  };

  return {
    configure(nextSettings) {
      const prevEnabled = settings.enabled;
      settings = normalizeChatInferenceSettings(nextSettings?.settings ?? nextSettings);
      if (prevEnabled && !settings.enabled) {
        stopLoops({ sendOffline: true, cancelJobs: true });
      }
      void refreshProviders({ forHeartbeat: false }).finally(() => {
        reconcile();
      });
    },
    accountChanged(isNowSignedIn) {
      const next = isNowSignedIn === true;
      if (signedIn === next) {
        if (next && shouldRun()) reconcile();
        return;
      }
      signedIn = next;
      if (!signedIn) {
        stopLoops({ sendOffline: true, cancelJobs: true });
        setStatus(settings.enabled ? 'signed_out' : 'off');
      } else {
        void Promise.resolve(isSignedIn?.())
          .catch(() => true)
          .then((verified) => {
            signedIn = verified !== false;
            reconcile();
          });
      }
    },
    suspend() {
      if (suspended) return;
      suspended = true;
      stopLoops({ sendOffline: true, cancelJobs: false });
      if (settings.enabled && signedIn) setStatus('paused');
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      reconcile();
    },
    async notifyOffline() {
      return await sendOfflineBeacon();
    },
    stop() {
      stopped = true;
      stopLoops({ sendOffline: true, cancelJobs: true });
      setStatus('off');
    },
    cancelJob,
    refreshProviders: () => refreshProviders({ forHeartbeat: false }),
    getState,
    onState(listener) {
      if (typeof listener !== 'function') return () => {};
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
  };
};
