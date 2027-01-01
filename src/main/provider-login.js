import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { terminateProcessGroup } from './shell-env.js';
import { providerCommandSpec } from './provider-cli.js';

// Browser sign-in for provider CLIs (`claude auth login`, `codex login`, …).
// The CLI opens the browser itself. This module keeps hold of the process so
// the app can offer the same link when no browser appears, take a pasted code,
// cancel, and report a CLI that stops before sign-in finishes. Raw CLI output
// can hold credentials, so it never leaves this module.
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
// macOS can take several seconds to vet a CLI the first time it runs.
const LINK_TIMEOUT_MS = 20_000;
// CLIs without a known sign-in link only get checked for an immediate exit.
const EARLY_EXIT_WINDOW_MS = 4_000;
// The paste prompt follows the link, sometimes in a later chunk.
const CODE_PROMPT_SETTLE_MS = 250;
const SUBMIT_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT = 20_000;
const CODE_PROMPT = /paste (?:the )?code/i;

const logins = new Map(); // providerId -> active login

export const parseProviderLoginUrl = (output, hosts = []) => {
  const text = String(output || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  // The trailing whitespace proves the link was not cut off mid-chunk.
  for (const [candidate] of text.matchAll(/https:\/\/[^\s"'<>]+(?=\s)/g)) {
    try {
      const url = new URL(candidate);
      if (hosts.includes(url.hostname) && /\/authorize$/.test(url.pathname)) return url.toString();
    } catch {}
  }
  return null;
};

const defaultSpawnLogin = async (argv, stdio) => {
  const spec = await providerCommandSpec(argv, { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' });
  return spawn(spec.command, spec.args, {
    ...spec.options,
    detached: process.platform !== 'win32',
    stdio,
  });
};

const stopLogin = (login, { superseded = false, silent = false } = {}) => {
  if (logins.get(login.config.id) === login) logins.delete(login.config.id);
  if (login.exited) return;
  login.cancelled = true;
  clearTimeout(login.timer);
  if (!silent) login.emit('cancelled', superseded ? { superseded: true } : {});
  void terminateProcessGroup(login.child, { forceKillDelayMs: 1500 });
};

const matchLogin = ({ providerId, attemptId, ownerId }) => {
  const login = logins.get(providerId);
  if (!login) return null;
  if (attemptId !== undefined && login.attemptId !== attemptId) return null;
  if (ownerId !== undefined && login.ownerId !== undefined && login.ownerId !== ownerId) return null;
  return login;
};

export const startProviderLogin = async (
  config,
  {
    ownerId,
    onProgress,
    spawnLogin = defaultSpawnLogin,
    linkTimeoutMs = config.id === 'codex' ? 10_000 : LINK_TIMEOUT_MS,
    earlyExitWindowMs = EARLY_EXIT_WINDOW_MS,
    loginTimeoutMs = LOGIN_TIMEOUT_MS,
  } = {}
) => {
  const args = config.authCommands?.[0];
  if (!args) {
    return {
      result: { ok: false, error: `No authentication command is configured for ${config.command}.` },
      completion: null,
    };
  }
  // A forgotten attempt would hold the CLI's local callback port.
  const previous = logins.get(config.id);
  if (previous) stopLogin(previous, { superseded: true });

  const argv = [config.command, ...args];
  const hosts = config.authUrlHosts ?? [];
  const attemptId = crypto.randomUUID();
  let child;
  try {
    // Only a CLI that takes a pasted code gets stdin. Others could wait on it.
    child = await spawnLogin(argv, [config.authCodeEntry ? 'pipe' : 'ignore', 'pipe', 'pipe']);
  } catch {
    return {
      result: { ok: false, attemptId, error: `Could not start ${config.label} sign-in.` },
      completion: null,
    };
  }

  const login = {
    config, attemptId, ownerId, child,
    output: '', url: null, codeSubmitted: false, cancelled: false, exited: false, timer: null,
    emit: (status, extra = {}) => {
      try {
        onProgress?.({ providerId: config.id, attemptId, status, ...extra });
      } catch {}
    },
  };
  // Two clicks can both get past the check above while spawnLogin is pending.
  const raced = logins.get(config.id);
  if (raced) stopLogin(raced, { superseded: true });
  logins.set(config.id, login);
  if (config.id === 'codex') login.emit('starting');

  login.timer = setTimeout(() => {
    const error = `${config.label} sign-in timed out. Start it again.`;
    login.emit('failed', { error });
    stopLogin(login, { silent: true });
  }, loginTimeoutMs);
  login.timer.unref?.();
  // Writing to a CLI that just exited must not crash the app.
  child.stdin?.on?.('error', () => {});

  // Set once the caller has its answer. Until then a failure is reported
  // through the returned result only, never twice.
  let reported = false;
  login.exit = new Promise((resolve) => {
    const finish = (outcome) => {
      if (login.exited) return;
      login.exited = true;
      clearTimeout(login.timer);
      if (logins.get(config.id) === login) logins.delete(config.id);
      if (reported && !login.cancelled) {
        login.emit(outcome.ok ? 'authenticated' : 'failed', outcome.ok ? {} : { error: outcome.error });
      }
      resolve(outcome);
    };
    child.once('error', () => finish({ ok: false, error: `Could not start ${config.label} sign-in.` }));
    child.once('exit', (code, signal) => {
      if (login.cancelled) finish({ ok: false, cancelled: true, error: 'Sign-in cancelled.' });
      else if (code === 0) finish({ ok: true, code, signal });
      else {
        finish({
          ok: false,
          code,
          signal,
          error: login.codeSubmitted
            ? `${config.label} did not accept that code. Start sign-in again to get a new one.`
            : login.url
              ? `${config.label} sign-in did not finish. Start it again.`
              : `${config.label} stopped before sign-in could start. Run \`${argv.join(' ')}\` in a terminal to see why.`,
        });
      }
    });
  });

  const linkReady = new Promise((resolve) => {
    let settling = false;
    const onData = (chunk) => {
      // Keep draining for the whole sign-in so the CLI never blocks on its pipe.
      if (reported) return;
      login.output = `${login.output}${chunk}`.slice(-OUTPUT_LIMIT);
      if (settling) return;
      login.url = parseProviderLoginUrl(login.output, hosts);
      if (!login.url) return;
      settling = true;
      setTimeout(resolve, config.authCodeEntry ? CODE_PROMPT_SETTLE_MS : 0);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
  });
  let waitTimer;
  const early = await Promise.race([
    login.exit,
    linkReady.then(() => null),
    new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve(null), hosts.length > 0 ? linkTimeoutMs : earlyExitWindowMs);
    }),
  ]);
  clearTimeout(waitTimer);
  if (!early && !login.url && config.id === 'codex') {
    // No callback link means there's no browser flow we can hand off.
    // Don't leave a silent CLI holding the callback port for 15 minutes.
    stopLogin(login, { silent: true });
    return {
      result: {
        ok: false, attemptId, stoppedEarly: true,
        error: 'Codex did not provide a sign-in link. Try again or run `codex login` in a terminal.',
      },
      completion: null,
    };
  }
  reported = true;

  if (early && !early.ok) {
    return {
      result: {
        ok: false,
        attemptId,
        error: early.error,
        ...(early.cancelled ? { cancelled: true } : { stoppedEarly: !login.url }),
      },
      completion: null,
    };
  }
  const codeEntry = Boolean(config.authCodeEntry) && CODE_PROMPT.test(login.output);
  login.output = '';
  login.codeEntry = codeEntry;
  // A CLI that takes pasted codes prints a link ending on a code page. Without
  // its paste prompt that code has nowhere to go, so don't offer the link.
  const url = config.authCodeEntry && !codeEntry ? null : login.url;
  return {
    result: early
      ? { ok: true, attemptId, completed: true }
      : { ok: true, attemptId, waiting: true, codeEntry, ...(url ? { url } : {}) },
    completion: login.exit,
  };
};

export const submitProviderLoginCode = async (
  { providerId, attemptId, ownerId, code },
  { timeoutMs = SUBMIT_TIMEOUT_MS } = {}
) => {
  const login = matchLogin({ providerId, attemptId, ownerId });
  if (!login) return { ok: false, stale: true, error: 'This sign-in is no longer active. Start it again.' };
  const value = String(code || '').trim();
  if (!login.codeEntry) return { ok: false, error: 'This sign-in takes no code.' };
  if (!value || /[\u0000-\u001F\u007F]/.test(value)) {
    return { ok: false, error: 'Paste the code from the sign-in page.' };
  }
  login.codeSubmitted = true;
  login.emit('authenticating');
  try {
    login.child.stdin.write(`${value}\n`);
  } catch {}
  let timer;
  const outcome = await Promise.race([
    login.exit,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome) return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
  const error = `${login.config.label} did not confirm the sign-in. Start it again.`;
  login.emit('failed', { error });
  stopLogin(login, { silent: true });
  return { ok: false, error };
};

export const cancelProviderLogin = (match) => {
  const login = matchLogin(match);
  if (!login) return { ok: true, ignored: true };
  stopLogin(login);
  return { ok: true };
};

export const disposeProviderLogins = () => {
  for (const login of [...logins.values()]) stopLogin(login, { silent: true });
};
