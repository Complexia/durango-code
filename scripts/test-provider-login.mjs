import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  cancelProviderLogin,
  parseProviderLoginUrl,
  startProviderLogin,
  submitProviderLoginCode,
} from '../src/main/provider-login.js';
import { authenticateProviderTool, providerUpdaterConfigs } from '../src/main/provider-updates.js';

const claude = providerUpdaterConfigs.find((config) => config.id === 'claude');
const codex = providerUpdaterConfigs.find((config) => config.id === 'codex');
const kimi = providerUpdaterConfigs.find((config) => config.id === 'kimi');

// Stand-in CLIs: real processes, so stdio, exit codes and signals are real.
const cli = (script) => async (_argv, stdio) =>
  spawn(process.execPath, ['-e', script], { stdio, detached: process.platform !== 'win32' });
const claudeUrl = 'https://claude.ai/oauth/authorize?code=true&state=s1';
const codexUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&state=s2';
const wait = 'setInterval(() => {}, 1000);';
const start = async (config, script, options = {}) => {
  const events = [];
  const started = await startProviderLogin(config, {
    ownerId: 1,
    spawnLogin: cli(script),
    onProgress: (event) => events.push(event),
    ...options,
  });
  return { ...started, events, statuses: () => events.map((event) => event.status) };
};

// Links: only the provider's own sign-in page, and only once fully printed.
assert.equal(parseProviderLoginUrl(`visit:\n${claudeUrl}\n`, claude.authUrlHosts), claudeUrl);
assert.equal(parseProviderLoginUrl(`visit: ${claudeUrl}`, claude.authUrlHosts), null);
assert.equal(parseProviderLoginUrl('https://evil.example/oauth/authorize?x=1\n', claude.authUrlHosts), null);
assert.equal(parseProviderLoginUrl('https://claude.ai.evil.example/oauth/authorize\n', claude.authUrlHosts), null);
assert.equal(parseProviderLoginUrl(`docs https://auth.openai.com/help\n${codexUrl}\n`, codex.authUrlHosts), codexUrl);

// Codex prints its link on stderr and finishes when the browser returns to it.
{
  const login = await start(codex, `console.error('Open:\\n${codexUrl}\\n'); setTimeout(() => process.exit(0), 300);`);
  assert.deepEqual(
    { ok: login.result.ok, waiting: login.result.waiting, url: login.result.url, codeEntry: login.result.codeEntry },
    { ok: true, waiting: true, url: codexUrl, codeEntry: false }
  );
  assert.equal((await login.completion).ok, true);
  assert.deepEqual(login.statuses(), ['starting', 'authenticated']);
}

// Claude takes a pasted code, and only from the window that started it.
const claudeScript = `console.log('visit:\\n${claudeUrl}'); process.stdout.write('Paste code here if prompted > ');
process.stdin.once('data', (d) => process.exit(String(d).trim() === 'good' ? 0 : 1));`;
{
  const login = await start(claude, claudeScript);
  assert.equal(login.result.codeEntry, true);
  assert.equal(login.result.url, claudeUrl);
  const { attemptId } = login.result;
  assert.equal((await submitProviderLoginCode({ providerId: 'claude', attemptId: 'old', ownerId: 1, code: 'good' })).stale, true);
  assert.equal((await submitProviderLoginCode({ providerId: 'claude', attemptId, ownerId: 2, code: 'good' })).stale, true);
  assert.equal((await submitProviderLoginCode({ providerId: 'claude', attemptId, ownerId: 1, code: 'a\nb' })).ok, false);
  assert.deepEqual(await submitProviderLoginCode({ providerId: 'claude', attemptId, ownerId: 1, code: ' good ' }), { ok: true });
  assert.deepEqual(login.statuses(), ['authenticating', 'authenticated']);
}
{
  const login = await start(claude, claudeScript);
  const rejected = await submitProviderLoginCode({ providerId: 'claude', attemptId: login.result.attemptId, ownerId: 1, code: 'bad' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /did not accept that code/);
  assert.deepEqual(login.statuses(), ['authenticating', 'failed']);
}

// Releases without the paste prompt can't use the code their link ends on.
{
  const login = await start(claude, `console.log('visit: ${claudeUrl}'); ${wait}`);
  assert.equal(login.result.waiting, true);
  assert.equal(login.result.url, undefined);
  assert.equal(login.result.codeEntry, false);

  // Starting again replaces the old attempt.
  const next = await start(claude, claudeScript);
  assert.equal((await login.completion).cancelled, true);
  assert.deepEqual(login.events.map(({ status, superseded }) => ({ status, superseded })), [{ status: 'cancelled', superseded: true }]);
  assert.equal(cancelProviderLogin({ providerId: 'claude', attemptId: login.result.attemptId, ownerId: 1 }).ignored, true);
  assert.deepEqual(cancelProviderLogin({ providerId: 'claude', attemptId: next.result.attemptId, ownerId: 1 }), { ok: true });
  assert.equal((await next.completion).cancelled, true);
  assert.deepEqual(next.statuses(), ['cancelled']);
}

// The original bug: a CLI that quits before sign-in starts is a failure, and
// what it printed stays out of the message.
{
  const login = await start(claude, `console.log('token sk-secret · Please run /login'); process.exit(1);`);
  assert.equal(login.result.ok, false);
  assert.equal(login.result.stoppedEarly, true);
  assert.match(login.result.error, /claude auth login/);
  assert.doesNotMatch(JSON.stringify([login.result, login.events]), /sk-secret/);
  assert.deepEqual(login.events, [], 'the result already reports it');
}
if (process.platform !== 'win32') {
  const login = await start(codex, `process.kill(process.pid, 'SIGKILL'); ${wait}`);
  assert.equal(login.result.stoppedEarly, true);
}

// Failing after the prompt is up reaches the prompt.
{
  const login = await start(codex, `console.error('${codexUrl}\\n'); setTimeout(() => process.exit(1), 300);`);
  await login.completion;
  assert.deepEqual(login.statuses(), ['starting', 'failed']);
  assert.match(login.events.at(-1).error, /did not finish/);
}
{
  const login = await start(codex, `console.error('${codexUrl}\\n'); ${wait}`, { loginTimeoutMs: 400 });
  await login.completion;
  assert.deepEqual(login.statuses(), ['starting', 'failed']);
  assert.match(login.events.at(-1).error, /timed out/);
}

// No browser link: the attempt is cancellable during startup and never
// drops into the full browser callback wait. A retry can use the same port.
{
  const login = await start(codex, wait, { linkTimeoutMs: 150 });
  assert.equal(login.result.ok, false);
  assert.equal(login.result.stoppedEarly, true);
  assert.match(login.result.error, /did not provide a sign-in link/);
  assert.equal(login.completion, null);
  assert.deepEqual(login.statuses(), ['starting']);
  assert.equal(cancelProviderLogin({ providerId: 'codex', ownerId: 1 }).ignored, true);
}
{
  const login = await start(codex, wait, {
    onProgress: ({ status, attemptId }) => {
      if (status === 'starting') setTimeout(() => cancelProviderLogin({ providerId: 'codex', ownerId: 1, attemptId }), 20);
    },
  });
  assert.equal(login.result.cancelled, true);
}
for (const probe of [{ version: null, blocked: true }, { version: null, blocked: false, timedOut: true }]) {
  const login = await authenticateProviderTool('codex', {
    _resolveCommandPath: async () => '/fixture/codex',
    _probeVersion: async () => probe,
    _readLatestVersion: () => assert.fail('repair must not wait for npm'),
    _startLogin: () => assert.fail('do not start another hung process'),
  });
  assert.equal(login.result.ok, false);
  if (probe.blocked) assert.equal(login.result.updateRequired, true);
  else assert.match(login.result.error, /did not respond/);
}

// CLIs without a known link still wait, and still report an immediate exit.
{
  const login = await start(kimi, wait, { earlyExitWindowMs: 150 });
  assert.equal(login.result.waiting, true);
  assert.equal(login.result.url, undefined);
  cancelProviderLogin({ providerId: 'kimi' });
  await login.completion;
  assert.equal((await start(kimi, 'process.exit(1)')).result.ok, false);
}

// An outdated CLI asks for an update. Nothing updates without the user.
const authenticate = async ({ login, state = {}, version = '2.1.358', blocked = false, latest = '2.1.358' }) => {
  let logins = 0;
  let checks = 0;
  const { result } = await authenticateProviderTool('claude', {
    _resolveCommandPath: async () => '/bin/claude',
    _probeVersion: async () => ({ version, blocked }),
    _readLatestVersion: async () => latest,
    _startLogin: async () => {
      logins += 1;
      return { result: login, completion: null };
    },
    _checkUpdate: async () => {
      checks += 1;
      return state;
    },
  });
  return { result, logins, checks };
};
const early = { ok: false, stoppedEarly: true, error: 'stopped' };
const waiting = { ok: true, waiting: true };
const required = { ok: false, updateRequired: true, latestVersion: '2.1.358', error: 'Update Claude Code to sign in.' };

// Claude Code releases without `auth login` would run it as a chat prompt, so
// they are never started.
assert.deepEqual(await authenticate({ login: waiting, version: '2.1.38' }), {
  result: { ...required, currentVersion: '2.1.38' }, logins: 0, checks: 0,
});
// Still true when the latest version can't be looked up.
assert.equal((await authenticate({ login: waiting, version: '2.1.38', latest: null })).result.updateRequired, true);
// A CLI the system blocks would hang on its login, so that never starts either.
assert.deepEqual(await authenticate({ login: waiting, version: null, blocked: true }), {
  result: { ...required, currentVersion: null }, logins: 0, checks: 0,
});
// An unreadable version alone is no reason to refuse.
assert.deepEqual(await authenticate({ login: waiting, version: null }), { result: waiting, logins: 1, checks: 0 });
// A CLI that quits early and is behind may only need the update.
assert.deepEqual(
  (await authenticate({ login: early, state: { currentVersion: '2.1.50', latestVersion: '2.1.358', updateAvailable: true } })).result,
  { ...required, currentVersion: '2.1.50' }
);
// Up to date but failing: an update won't help, so report the failure.
assert.deepEqual(await authenticate({ login: early, state: { updateAvailable: false } }), { result: early, logins: 1, checks: 1 });
assert.deepEqual(await authenticate({ login: { ok: false, error: 'x' } }), { result: { ok: false, error: 'x' }, logins: 1, checks: 0 });
// Merely being behind doesn't get in the way.
assert.deepEqual(await authenticate({ login: waiting, state: { updateAvailable: true } }), { result: waiting, logins: 1, checks: 0 });

console.log('Provider login tests passed.');
