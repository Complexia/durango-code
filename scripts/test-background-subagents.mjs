// Background subagents (src/main/background-subagents.js): providers whose
// MCP calls time out (Antigravity) get spawn_subagent back once the subthread
// starts; wait_subagents collects reports within the time limit, and reports
// nobody collected are delivered to the driver thread after its turn.
//
//   node scripts/test-background-subagents.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createBackgroundSubagents,
  spawnsSubagentsInBackground,
  subagentReportActivities,
  subagentReportActivity,
  subagentReportsMessage,
  subagentStartedText,
  waitSubagentsText,
  waitSubagentsTimeoutMs,
  WAIT_SUBAGENTS_MAX_MS,
} from '../src/main/background-subagents.js';
import {
  formatSubagentReportContext,
  isLegacySubagentReportText,
  isSubagentReportActivity,
  legacySubagentReportActivity,
  sanitizeInitialActivities,
  SUBAGENT_REPORT_ACTIVITY_PREFIX,
  SUBAGENT_REPORT_OUTPUT_LIMIT,
  toSubagentReportRef,
} from '../src/subagent-reports.js';

assert.equal(spawnsSubagentsInBackground('antigravity'), true);
for (const provider of ['claude', 'codex', 'kimi', 'cursor', 'grok', 'opencode', 'muse', 'fx']) {
  assert.equal(spawnsSubagentsInBackground(provider), false, provider);
}

// Waits never outlast Antigravity's 3-minute call limit.
assert.equal(waitSubagentsTimeoutMs(undefined), WAIT_SUBAGENTS_MAX_MS);
assert.equal(waitSubagentsTimeoutMs(600), WAIT_SUBAGENTS_MAX_MS);
assert.equal(waitSubagentsTimeoutMs(10), 10_000);
assert.equal(waitSubagentsTimeoutMs(-1), WAIT_SUBAGENTS_MAX_MS);
assert.ok(WAIT_SUBAGENTS_MAX_MS < 180_000);

const uncollected = [];
const make = () => createBackgroundSubagents({ onUncollected: (entry) => uncollected.push(entry.spawnId) });
const start = (registry, spawnId, driverThreadId = 'driver', title = spawnId) =>
  registry.start(spawnId, { driverThreadId, childThreadId: `child-${spawnId}`, title, model: 'Opus 5.5', getSender: () => null });

{
  // The started text names the subthread and steers away from re-spawning.
  const text = subagentStartedText(start(make(), 'a', 'driver', 'Review'));
  assert.match(text, /"Review" \(Opus 5\.5\)/);
  assert.match(text, /child-a/);
  assert.match(text, /Do not spawn it again/);
  assert.match(text, /wait_subagents/);
}

{
  // Parallel reviews: one wait returns once all have finished, each report once.
  uncollected.length = 0;
  const registry = make();
  start(registry, 'opus');
  start(registry, 'sol');
  start(registry, 'other', 'someone-else');
  const waiting = registry.wait('driver', { timeoutMs: 5_000 });
  assert.equal(registry.finish('opus', { ok: true, result: 'opus report' }), true);
  // Not everything finished yet: the wait keeps going and nothing is collected,
  // so the report is announced as uncollected (the renderer only delivers it
  // once the driver's turn has ended, when it is still uncollected).
  assert.deepEqual(uncollected, ['opus']);
  registry.finish('sol', { ok: false, result: 'Subagent failed: boom' });
  const outcome = await waiting;
  assert.deepEqual(outcome.finished.map((entry) => entry.spawnId), ['opus', 'sol']);
  assert.deepEqual(outcome.running, []);
  // `sol` was collected by the wait as it finished: not announced.
  assert.deepEqual(uncollected, ['opus']);
  const text = waitSubagentsText(outcome);
  assert.match(text, /2 subagent reports/);
  assert.match(text, /opus report/);
  assert.match(text, /"sol" \(Opus 5\.5\) — failed/);
  // Collected reports are gone: no duplicate on the next wait or at turn end.
  assert.deepEqual(await registry.wait('driver', { timeoutMs: 10 }), { finished: [], running: [] });
  assert.deepEqual(registry.take('driver'), []);
  assert.match(waitSubagentsText({ finished: [], running: [] }), /already been delivered/);
  // Another driver's subagent was never touched.
  assert.equal(registry.has('other'), true);
}

{
  // A wait that times out returns what finished and lists what still runs.
  const registry = make();
  start(registry, 'fast');
  start(registry, 'slow', 'driver', 'Slow review');
  registry.finish('fast', { ok: true, result: 'fast report' });
  const outcome = await registry.wait('driver', { timeoutMs: 20 });
  assert.deepEqual(outcome.finished.map((entry) => entry.spawnId), ['fast']);
  assert.deepEqual(outcome.running.map((entry) => entry.spawnId), ['slow']);
  assert.match(waitSubagentsText(outcome), /Still running: "Slow review"/);
  assert.match(waitSubagentsText(outcome), /do not spawn them again/);
}

{
  // The driver's run ends mid-wait: nothing is collected for a reader that is
  // gone; the report is delivered after the turn instead.
  const registry = make();
  start(registry, 'a');
  start(registry, 'b');
  const controller = new AbortController();
  const waiting = registry.wait('driver', { timeoutMs: 5_000, signal: controller.signal });
  registry.finish('a', { ok: true, result: 'a report' });
  controller.abort();
  assert.deepEqual((await waiting).finished, []);
  registry.finish('b', { ok: true, result: 'b report' });
  const taken = registry.take('driver');
  assert.deepEqual(taken.map((entry) => entry.spawnId), ['a', 'b']);
  const message = subagentReportsMessage(taken);
  assert.match(message, /subagents have finished/);
  assert.match(message, /a report[\s\S]*b report/);
  assert.deepEqual(registry.take('driver'), []);
}

{
  // Stopped subagents are not announced, delivered, or retained when nobody is waiting.
  uncollected.length = 0;
  const registry = make();
  start(registry, 'stopped');
  registry.finish('stopped', { ok: false, stopped: true, result: 'Subagent failed: stopped by the user' });
  assert.deepEqual(uncollected, []);
  assert.equal(registry.has('stopped'), false, 'stopped entry is dropped immediately without leaking getSender');
  assert.deepEqual(registry.readyDrivers(), []);
  assert.deepEqual(registry.take('driver'), []);
  // A second report for the same spawn (later turns on the subthread) is ignored.
  assert.equal(registry.finish('stopped', { ok: true, result: 'late' }), false);
}

{
  // Explicit wait_subagents still receives a stopped child when a sibling is still running.
  const registry = make();
  start(registry, 'stopped-child', 'driver', 'Stopped child');
  start(registry, 'live-sibling', 'driver', 'Live sibling');
  const waiting = registry.wait('driver', { timeoutMs: 5_000 });
  registry.finish('stopped-child', { ok: false, stopped: true, result: 'Subagent failed: stopped' });
  assert.equal(registry.has('stopped-child'), true, 'kept while active waiter waits on sibling');
  registry.finish('live-sibling', { ok: true, result: 'sibling ok' });
  const outcome = await waiting;
  assert.deepEqual(outcome.finished.map((e) => e.spawnId), ['stopped-child', 'live-sibling']);
  assert.equal(outcome.finished[0].stopped, true);
  assert.equal(registry.has('stopped-child'), false);
}

{
  // Aborting a wait drops stopped entries while preserving non-stopped finished reports.
  const registry = make();
  start(registry, 'stopped-a', 'driver', 'Stopped A');
  start(registry, 'ok-b', 'driver', 'Ok B');
  start(registry, 'running-c', 'driver', 'Running C');
  const controller = new AbortController();
  const waiting = registry.wait('driver', { timeoutMs: 5_000, signal: controller.signal });
  registry.finish('stopped-a', { ok: false, stopped: true, result: 'stopped' });
  registry.finish('ok-b', { ok: true, result: 'ok', childMessageCount: 4 });
  controller.abort();
  assert.deepEqual((await waiting).finished, []);
  assert.equal(registry.has('stopped-a'), false, 'stopped entry cleaned up on abort');
  const peeked = registry.peek('driver');
  assert.deepEqual(peeked.map((e) => e.spawnId), ['ok-b']);
  assert.equal(peeked[0].childMessageCount, 4);
}

{
  // Non-destructive peek + ack + readyDrivers survive reload/backoff without losing reports.
  const registry = make();
  start(registry, 'first', 'driver', 'First');
  start(registry, 'second', 'driver', 'Second');
  start(registry, 'still-going', 'other', 'Other');
  registry.finish('first', { ok: true, result: 'first report' });
  assert.deepEqual(registry.readyDrivers(), ['driver']);
  assert.deepEqual(registry.peek('driver').map((e) => e.spawnId), ['first']);
  // Peek is non-destructive: a reloaded renderer still sees the pending report.
  assert.deepEqual(registry.peek('driver').map((e) => e.spawnId), ['first']);
  // A second subagent finishes before the first is acked: acking only `first` preserves `second`.
  registry.finish('second', { ok: true, result: 'second report' });
  registry.ack('driver', ['first']);
  assert.deepEqual(registry.peek('driver').map((e) => e.spawnId), ['second']);
  assert.deepEqual(registry.readyDrivers(), ['driver']);
  registry.ack('driver', ['second']);
  assert.deepEqual(registry.peek('driver'), []);
  assert.deepEqual(registry.readyDrivers(), []);
}

{
  // An unknown spawn is not this registry's.
  assert.equal(make().finish('nope', { ok: true, result: '' }), false);
}

{
  // Discarding a stopped/deleted driver drops finished reports without touching
  // running subagents or other drivers.
  const registry = make();
  start(registry, 'done-one', 'driver', 'Finished');
  start(registry, 'still-running', 'driver', 'Running');
  start(registry, 'other-done', 'other-driver', 'Other');
  registry.finish('done-one', { ok: true, result: 'old report' });
  registry.finish('other-done', { ok: true, result: 'other report' });
  registry.discard('driver');
  assert.deepEqual(registry.take('driver'), []);
  assert.equal(registry.has('still-running'), true);
  assert.deepEqual(registry.take('other-driver').map((entry) => entry.spawnId), ['other-done']);
}

{
  // Work-log activity formatting, clamping, merging, and retry reconstruction.
  const okEntry = {
    spawnId: 'sp-1',
    childThreadId: 'child-1',
    title: 'Workspace Quick Wins Orchestrator',
    model: 'Gemini 4 Neon',
    ok: true,
    result: 'All workstreams completed.',
  };
  const failedEntry = {
    spawnId: 'sp-2',
    childThreadId: 'child-2',
    title: 'Lint check',
    model: '',
    ok: false,
    result: 'Subagent failed: exit code 1',
  };
  const activities = subagentReportActivities([okEntry, failedEntry]);
  assert.equal(activities.length, 2);
  assert.deepEqual(activities[0], {
    key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}sp-1`,
    type: 'tool',
    kind: 'task',
    title: 'Subagent report · Workspace Quick Wins Orchestrator (Gemini 4 Neon)',
    output: 'All workstreams completed.',
    status: 'done',
  });
  assert.deepEqual(activities[1], {
    key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}sp-2`,
    type: 'tool',
    kind: 'task',
    title: 'Subagent failed · Lint check',
    output: 'Subagent failed: exit code 1',
    status: 'error',
  });
  assert.equal(isSubagentReportActivity(activities[0]), true);
  assert.equal(isSubagentReportActivity(activities[1]), true);
  assert.equal(isSubagentReportActivity({ key: 'tool:1', title: 'Tool - Read' }), false);
  // A regular tool whose display title looks like a report must NOT classify as one.
  assert.equal(
    isSubagentReportActivity({ key: 'ordinary-tool', title: 'Subagent report · Build' }),
    false,
    'classifier keys only on subagent-report: prefix'
  );
  assert.deepEqual(toSubagentReportRef({ ...okEntry, childMessageCount: 5 }), {
    spawnId: 'sp-1',
    childThreadId: 'child-1',
    title: 'Workspace Quick Wins Orchestrator',
    model: 'Gemini 4 Neon',
    ok: true,
    childMessageCount: 5,
  });

  // Oversized report outputs clamp head+tail for the work-log row while the
  // full prompt still carries the entire text.
  const huge = `${'A'.repeat(3000)}${'B'.repeat(3000)}`;
  const hugeActivity = subagentReportActivity({ ...okEntry, result: huge });
  assert.ok(hugeActivity.output.length < huge.length);
  assert.ok(hugeActivity.output.includes('characters hidden'));
  assert.ok(hugeActivity.output.startsWith('A'.repeat(SUBAGENT_REPORT_OUTPUT_LIMIT / 2)));
  assert.ok(hugeActivity.output.endsWith('B'.repeat(SUBAGENT_REPORT_OUTPUT_LIMIT / 2)));

  // IPC sanitization enforces strict shape, allowed values, caps, and overflow coalescing.
  const sanitized = sanitizeInitialActivities([
    { ...activities[0], extra: 'dropped', plan: [{ content: 'x', status: 'pending' }] },
    { type: 'command', status: 'done', title: 'invalid type' },
    { type: 'tool', status: 'running', title: 'invalid status' },
    { type: 'tool', status: 'error', kind: 'execute', title: 'X'.repeat(600), output: 'Y'.repeat(5000) },
  ]);
  assert.equal(sanitized.length, 2);
  assert.deepEqual(Object.keys(sanitized[0]).sort(), ['key', 'kind', 'output', 'status', 'title', 'type']);
  assert.equal(sanitized[1].kind, undefined);
  assert.equal(sanitized[1].title.length, 500);
  assert.equal(sanitized[1].output.length, SUBAGENT_REPORT_OUTPUT_LIMIT + 200);

  const many = Array.from({ length: 67 }, (_, i) => ({
    key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}m-${i}`,
    type: 'tool',
    kind: 'task',
    title: `Subagent report · Task ${i}`,
    status: i === 66 ? 'error' : 'done',
  }));
  const coalesced = sanitizeInitialActivities(many);
  assert.equal(coalesced.length, 64);
  assert.equal(coalesced.at(-1).key, `${SUBAGENT_REPORT_ACTIVITY_PREFIX}overflow`);
  assert.equal(coalesced.at(-1).title, 'Subagent reports · +4 more');
  assert.equal(coalesced.at(-1).status, 'error');
  assert.match(coalesced.at(-1).output, /Task 63[\s\S]*Task 66/);

  // Context formatting for fresh sessions includes keyed report activities only.
  const ctx = formatSubagentReportContext([
    { key: 'ordinary-tool', title: 'Subagent report · Ignored', output: 'nope' },
    activities[0],
  ]);
  assert.match(ctx, /\[Subagent report · Workspace Quick Wins Orchestrator \(Gemini 4 Neon\)\]/);
  assert.match(ctx, /All workstreams completed\./);
  assert.doesNotMatch(ctx, /Ignored/);

  // Upgrade compatibility for legacy persisted queued subagent reports.
  const legacyText = subagentReportsMessage([okEntry]);
  assert.equal(isLegacySubagentReportText(legacyText), true);
  assert.equal(isLegacySubagentReportText('Normal user message'), false);
  const legacyAct = legacySubagentReportActivity('q1', legacyText);
  assert.equal(isSubagentReportActivity(legacyAct), true);
}

// The bridge shim lists wait_subagents and the background spawn description
// only for providers run with --background-subagents, and forwards the call.
{
  const shimPath = fileURLToPath(new URL('../src/mcp-bridge-shim.cjs', import.meta.url));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-bg-subagents-'));
  const socketPath = path.join(root, 'bridge.sock');
  const calls = [];
  const bridge = net.createServer((socket) => {
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk.toString();
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        calls.push(message);
        const reply = message.tool === '__tools' ? { id: message.id, ok: true, text: '', tools: [] } : { id: message.id, ok: true, text: `ran ${message.tool}` };
        socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  await new Promise((resolve) => bridge.listen(socketPath, resolve));
  const runShim = async (flags, requests) => {
    const child = spawn(process.execPath, [shimPath, '--socket', socketPath, '--token', 'tok', ...flags], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const replies = new Map();
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        replies.get(message.id)?.(message);
      }
    });
    const results = [];
    for (const [index, [method, params]] of requests.entries()) {
      results.push(
        await new Promise((resolve) => {
          replies.set(index + 1, resolve);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: index + 1, method, params })}\n`);
        })
      );
    }
    child.kill();
    return results;
  };
  try {
    const [plain] = await runShim([], [['tools/list', {}]]);
    const plainNames = plain.result.tools.map((tool) => tool.name);
    assert.ok(!plainNames.includes('wait_subagents'));
    assert.match(plain.result.tools.find((tool) => tool.name === 'spawn_subagent').description, /Blocks until the subagent finishes/);

    const [list, waited] = await runShim(['--background-subagents'], [
      ['tools/list', {}],
      ['tools/call', { name: 'wait_subagents', arguments: { timeout_seconds: 30 } }],
    ]);
    const names = list.result.tools.map((tool) => tool.name);
    assert.deepEqual(names.slice(0, 3), ['spawn_subagent', 'wait_subagents', 'stop_subagent']);
    const spawnTool = list.result.tools.find((tool) => tool.name === 'spawn_subagent');
    assert.match(spawnTool.description, /Returns as soon as the subagent has started/);
    assert.doesNotMatch(spawnTool.description, /Blocks until/);
    assert.deepEqual(waited.result.content, [{ type: 'text', text: 'ran wait_subagents' }]);
    assert.deepEqual(calls.at(-1).args, { timeout_seconds: 30 });
  } finally {
    bridge.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

console.log('background subagents: ok');
