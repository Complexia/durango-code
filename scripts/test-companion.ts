// Deterministic exercise of the live session. No Electron, provider, network,
// screen, microphone, filesystem access or actual meeting content required.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { companionSettings, type CompanionSettings } from '../src/shared/companion';
import { captureArguments, startMacCapture } from '../src/main/companion/capture.js';
import { buildCompanionPrompt, meetingCue, sameCue, suggestionText } from '../src/main/companion/context';
import { CompanionSession, type CaptureEvent } from '../src/main/companion/session';
import type { LocalRunner } from '../src/main/companion/inference';

const source = { id: 'window:42', kind: 'window', name: 'Design review' } as const;
const settings = companionSettings();
const decision = 'I am still undecided whether we need two tables for hot and cold customer records.';
const question = 'Should we split hot and cold records into separate tables?';
const slide = { event: 'frame', text: 'Today\n' + question } as const;
const speak = (text: string, final = true, source: 'system' | 'mic' = 'system') =>
  ({ event: 'speech', source, text, final, start: 0, end: 2 } as const);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

assert.equal(settings.model, 'codex:gpt-6-luna');
assert.equal(settings.mic, false);
assert.equal(settings.hideFromCapture, true);
assert.equal(companionSettings({ model: 'fx:openai/gpt-6-luna' as never }).model, settings.model);
assert.equal(companionSettings({ model: 'antigravity:gemini-helium' }).model, 'antigravity:gemini-helium');
assert.equal(companionSettings({ model: 'antigravity:gemini-4-hydrogen' as never }).model, 'antigravity:gemini-helium');
assert.equal(companionSettings({ mic: 'true' as never }).mic, false);
assert.equal(companionSettings({ hideFromCapture: false }).hideFromCapture, false);
assert.equal(meetingCue(decision), decision);
assert.equal(meetingCue('One more thing. ' + question), question);
assert.equal(meetingCue('Any thoughts?'), 'Any thoughts?');
assert.equal(meetingCue('Sam, could you explain the price change'), 'Sam, could you explain the price change');
assert.equal(meetingCue('Can you hear me?'), null);
assert.equal(meetingCue('I will share the slides.'), null);
assert.equal(meetingCue('Here is the agenda\n' + question + '\nOther items', true), question);
assert.equal(meetingCue(decision, true), null);
assert.equal(suggestionText('Suggested reply: “Use one table.”'), 'Use one table.');
assert.equal(suggestionText('**Suggested reply:** "Consider the index."'), 'Consider the index.');
assert.ok(sameCue('What is the expected query load?', 'What is the expected query load'));
assert.ok(!sameCue('Should we use 2 tables for customer records?', 'Should we use 3 tables for customer records?'));
assert.ok(!sameCue('Should we use this approach?', 'Should we not use this approach?'));
{
  const transcript = Array.from({ length: 24 }, (_, i) => ({ ...speak('Z'.repeat(1500) + i), at: i }));
  const prompt = buildCompanionPrompt({ transcript, answers: [], screens: [] }, { kind: 'suggestion', id: 1, question, text: '' });
  assert.ok(prompt.length < 6700);
  assert.match(prompt, /Z23/);
  assert.doesNotMatch(prompt, /Z10/);
}

assert.deepEqual(captureArguments({ source, settings, excludeId: 5 }),
  ['companion', '--window-id', '42', '--exclude-id', '5', '--panel-protected', '--screen', '--audio']);
assert.deepEqual(captureArguments({ source, settings: { ...settings, hideFromCapture: false }, excludeId: 5 }),
  ['companion', '--window-id', '42', '--exclude-id', '5', '--screen', '--audio']);
assert.throws(() => captureArguments({ source: { ...source, id: 'bad' }, settings, excludeId: 5 }));
assert.throws(() => captureArguments({ source: { ...source, id: 'display:42' }, settings, excludeId: 5 }));
{
  // Pausing during a permission prompt must never launch a late helper.
  const ctrl = new AbortController();
  const requests: CaptureEvent[] = [];
  let spawned = 0;
  const deps = {
    resolveHelper: async () => '/unused', excludeId: '5',
    systemPreferences: { askForMediaAccess: async () => true },
    spawnHelper() { spawned++; throw Error('Unexpected capture'); },
  };
  const args = { source, settings: { ...settings, mic: true }, signal: ctrl.signal, send: (e: CaptureEvent) => requests.push(e) };
  const started = startMacCapture(args, deps);
  ctrl.abort();
  await started;
  assert.equal(spawned, 0);
  assert.deepEqual(requests, []);
  await startMacCapture({ ...args, signal: new AbortController().signal }, {
    ...deps, systemPreferences: { askForMediaAccess: async () => false },
  });
  assert.equal(requests[0]?.permission, 'microphone');
  assert.equal(spawned, 0);
}
{
  const ctrl = new AbortController();
  const events: CaptureEvent[] = [];
  let killSignal = '';
  let stdinWritten = '';
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null,
    kill: (signal: string) => { killSignal = signal; },
  });
  child.stdin.on('data', (chunk) => { stdinWritten += chunk.toString(); });
  const handle = await startMacCapture({ source, settings, signal: ctrl.signal, send: (e: CaptureEvent) => events.push(e) }, {
    resolveHelper: async () => '/fake', excludeId: '7', spawnHelper: () => child,
  });
  child.stdout.write('bad data' + '\n{"event":"rea');
  child.stdout.write('dy"}\n');
  const snapPromise = handle.snapshot();
  assert.match(stdinWritten, /"cmd":"snapshot","id":1/);
  child.stdout.write('{"event":"snapshot","id":1,"jpeg":"ON_DEMAND_JPEG"}\n');
  assert.equal(await snapPromise, 'ON_DEMAND_JPEG');
  const lateSnap = handle.snapshot();
  ctrl.abort();
  assert.equal(await lateSnap, undefined);
  child.stdout.write(JSON.stringify(slide) + '\n');
  child.emit('close');
  assert.equal(killSignal, 'SIGKILL');
  assert.deepEqual(events, [{ event: 'ready' }]);
}

function fixture(overrides: Partial<CompanionSettings> = {}) {
  const captures: { send: (event: CaptureEvent) => void; signal: AbortSignal }[] = [];
  const runs: Parameters<LocalRunner>[0][] = [];
  const replies: ((res: Awaited<ReturnType<LocalRunner>>) => void)[] = [];
  const sent: { prompt: string; jpeg?: string }[] = [];
  let snapshotCalls = 0;
  const runTurn: LocalRunner = (run) => {
    runs.push(run);
    void run.input.then((input) => { if (input && !run.signal.aborted) sent.push(input); });
    return new Promise((resolve) => replies.push(resolve));
  };
  const session = new CompanionSession({
    source, settings: { ...settings, ...overrides }, changed() {}, runTurn,
    startCapture: async (args) => {
      captures.push(args);
      return {
        snapshot: async () => {
          snapshotCalls++;
          return 'IMAGE';
        },
      };
    },
  });
  const emit = (data: CaptureEvent) => captures.at(-1)!.send(data);
  const start = () => { session.start(); emit({ event: 'ready' }); };
  return { session, emit, runs, sent, captures, replies, start, getSnapshotCalls: () => snapshotCalls };
}

// Control only the session's wall clock and deadlines, keeping provider
// promises asynchronous. This script runs in its own process.
let now = 1_000_000;
const timers = new Map<number, { at: number; fire: () => void }>();
let seq = 0;
Date.now = () => now;
globalThis.setTimeout = ((fire: () => void, ms: number) => {
  timers.set(++seq, { fire, at: now + ms });
  return seq;
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((id: number) => timers.delete(id)) as unknown as typeof clearTimeout;
const advance = (ms: number) => {
  const until = now + ms;
  while (timers.size) {
    const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    if (timer.at > until) break;
    timers.delete(id);
    now = timer.at;
    timer.fire();
  }
  now = until;
};
{
  const { session, emit, captures, runs, sent, replies, start, getSnapshotCalls } = fixture();
  assert.equal(runs.length, 0);
  session.start();
  session.start();
  assert.equal(captures.length, 1);
  emit(slide); // A static window may submit its only frame before ready.
  assert.equal(session.state().hasFrame, false);
  emit({ event: 'ready' });
  assert.equal(session.state().hasFrame, true);
  assert.ok(!JSON.stringify(session.state()).includes('IMAGE'));
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].messages.map(m => m.role), ['system']);
  assert.ok(!JSON.stringify(runs[0].messages).includes(question));
  emit(speak('We have a design review.'));
  emit(speak('How can I get an answer?', true, 'mic')); // disabled
  advance(2000);
  await flush();
  assert.equal(sent.length, 0, 'idle and ordinary speech cannot start an inference');
  session.configure({ model: 'antigravity:gemini-helium', mic: true, hideFromCapture: false });
  assert.deepEqual(session.settings, { ...settings, hideFromCapture: false }, 'cannot change live provider or capture inputs, but can toggle screen-share hiding');
  session.configure({ hideFromCapture: true });
  emit(speak('I am still undecided', false));
  advance(200);
  emit(speak(decision));
  emit(speak('What would', false));
  emit(speak('What would you recommend?'));
  advance(500);
  await flush();
  assert.equal(sent.length, 1, 'a finalized decision and a generic follow-up must produce just one turn');
  assert.equal(sent[0].jpeg, undefined);
  assert.equal(getSnapshotCalls(), 0, 'automatic suggestions must not request a JPEG snapshot');
  assert.ok(sent[0].prompt.includes(decision) && sent[0].prompt.includes(question));
  assert.equal(session.state().transcript.length, 3);
  runs[0].onProgress({ text: 'sk' });
  assert.equal(session.state().suggestion, null, 'case-insensitive skip prefix stays hidden');
  runs[0].onProgress({ text: 'S' });
  assert.equal(session.state().suggestion, null);
  runs[0].onProgress({ text: 'Start with one table.' });
  assert.equal(session.state().suggestion, 1);
  session.ask('What is blue?');
  assert.equal(runs[0].signal.aborted, true);
  replies[0]({ ok: true, text: 'Late answer' });
  await flush();
  assert.equal(getSnapshotCalls(), 1, 'direct question fetches on-demand JPEG');
  assert.equal(sent[1].jpeg, 'IMAGE');
  assert.equal(session.state().answers.length, 0);
  emit(speak('Which table should we delete?'));
  advance(9000);
  assert.equal(session.state().pending?.kind, 'ask');
  replies[1]({ ok: true, text: 'The header.' });
  await flush();
  assert.equal(session.state().answers[0].text, 'The header.');
  const standby = runs.at(-1)!;
  session.pause();
  assert.equal(standby.signal.aborted, true);
  assert.equal(await standby.input, null);
  assert.equal(captures[0].signal.aborted, true);
  assert.equal(session.state().hasFrame, false);
  assert.equal(session.phase, 'paused');
  session.ask('What did we discuss?');
  await flush();
  assert.equal(sent.at(-1)?.jpeg, undefined);
  assert.ok(sent.at(-1)?.prompt.includes(decision));
  assert.ok(!sent.at(-1)?.prompt.includes(question), 'pause clears screen text too');
  // While paused, inputs and capture source can change without losing history,
  // while the session stays pinned to its provider.
  session.configure({ mic: true, model: 'antigravity:gemini-helium' });
  session.selectSource({ id: 'display:1', kind: 'display', name: 'Display 1' });
  assert.equal(session.settings.mic, true);
  assert.equal(session.settings.model, settings.model);
  assert.equal(session.source.id, 'display:1');
  assert.equal(session.state().transcript.length, 4);
  assert.equal(session.state().answers.length, 1);
  start();
  const current = session.state();
  captures[0].send({ event: 'error', message: 'old helper' });
  captures[0].send(slide);
  assert.deepEqual(session.state(), current);
  const generation = current.generation;
  session.stop();
  assert.equal(session.phase, 'off');
  assert.equal(session.state().generation, generation + 1);
  assert.deepEqual(session.state().answers, []);
  assert.deepEqual(session.state().transcript, []);
  assert.equal(session.state().hasFrame, false);
  assert.ok(runs.at(-1)!.signal.aborted);
}
{
  const { session, emit, runs, sent, replies, start } = fixture({ audio: false });
  start();
  emit(slide);
  advance(499);
  await flush();
  assert.equal(sent.length, 0);
  advance(1);
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jpeg, undefined);
  replies[0]({ ok: true, text: 'Look at reads per second.' });
  await flush();
  assert.ok(session.state().suggestion);
  advance(25_000);
  assert.equal(session.state().suggestion, null);
  advance(45_000);
  emit({ ...slide, text: slide.text + '\n12:01' });
  advance(1000);
  await flush();
  assert.equal(sent.length, 1, 'unchanged questions should not repeat');
  emit({ event: 'blank' });
  assert.equal(session.state().hasFrame, false);
  session.ask('Where are we?');
  await flush();
  assert.equal(sent[1].jpeg, undefined);
  assert.ok(!sent[1].prompt.includes('Today'));
  session.stop();
  runs[1].onProgress({ text: 'late' });
  replies[1]({ ok: true, text: 'late' });
  await flush();
  assert.deepEqual(session.state().answers, []);
}
{
  const { session, emit, runs, sent, replies, start } = fixture({ mic: true, screen: false });
  start();
  emit(slide);
  emit(speak('Can you hear me?'));
  emit(speak(question, true, 'mic'));
  advance(2000);
  await flush();
  assert.equal(sent.length, 0);
  emit(speak('Do we need 2 tables for customer records?', false));
  advance(250);
  await flush();
  assert.equal(sent.length, 1);
  runs[0].onProgress({ text: 'One idea' });
  emit(speak('Do we need 3 tables for customer records?'));
  await flush();
  assert.equal(runs[0].signal.aborted, true, 'substantive speech correction invalidates earlier reply');
  assert.equal(sent[1].jpeg, undefined);
  assert.match(sent[1].prompt, /3 tables/);
  assert.match(sent[1].prompt, /"speaker":"me"/);
  assert.equal(session.state().suggestion, null);
  replies[1]({ ok: true, text: 'SKIP' });
  await flush();
  assert.equal(session.state().answers.length, 0);
  session.configure({ proactive: false });
  emit(speak('Where is the best data source?'));
  advance(3000);
  await flush();
  assert.equal(sent.length, 2);
  session.stop();
}
{
  const { session, start, emit, sent, replies } = fixture();
  start();
  for (let i = 0; i < 8; i++) {
    emit(speak('Should we allocate ' + i + ' gigabytes?'));
    await flush();
    if (session.state().pending) replies[i]({ ok: true, text: 'SKIP' });
    await flush();
    advance(4000);
  }
  assert.equal(sent.length, 6, 'suggestions have a rolling per-minute cap');
  advance(30_000);
  emit(speak('What should we benchmark?'));
  await flush();
  assert.equal(sent.length, 7);
  replies[6]({ ok: false, isQuota: true });
  await flush();
  assert.match(session.state().error!, /usage limit/);
  assert.equal(session.settings.proactive, false);
  session.stop();
}
{
  const { session, emit, captures, runs, sent } = fixture();
  session.start();
  emit({ event: 'error', permission: 'screen', message: 'Screen recording denied' });
  assert.equal(captures[0].signal.aborted, true);
  assert.equal(session.phase, 'off');
  assert.equal(session.state().permission, 'screen');
  session.ask('Hello without capture');
  await flush();
  assert.equal(sent[0].jpeg, undefined);
  assert.equal(captures.length, 1);
  advance(46_000);
  assert.equal(runs[0].signal.aborted, true);
  assert.equal(session.state().pending, null);
  assert.match(session.state().error!, /too long/);
  session.stop();
}
{
  const { session, start, replies, sent } = fixture();
  start();
  replies[0]({ ok: false, isAuthOrUnavailable: true });
  await flush();
  assert.equal(sent.length, 0, 'subscription failure is shown before a prompt');
  assert.match(session.state().error!, /Codex subscription/);
  assert.equal(session.settings.proactive, false);
  session.stop();
}
{
  // A transient idle standby crash must not mute proactive suggestions, and a
  // dead standby consumed by a turn transparently retries once with a fresh turn.
  const { session, start, replies, runs, sent } = fixture();
  start();
  replies[0]({ ok: false, errorCode: 'machine_error' });
  await flush();
  assert.equal(session.state().error, null);
  assert.equal(session.settings.proactive, true);
  session.ask('Retry through a fresh process');
  await flush();
  assert.equal(runs.length, 2);
  replies[1]({ ok: true, text: 'Recovered' });
  await flush();
  assert.equal(session.state().answers[0].text, 'Recovered');
  // Now standby #3 is armed; fail it right after submission to exercise retry.
  assert.equal(runs.length, 3);
  session.ask('Consume dead standby');
  await flush();
  replies[2]({ ok: false, errorCode: 'machine_error' });
  await flush();
  assert.equal(runs.length, 4, 'dead standby transparently spawns a fresh retry');
  replies[3]({ ok: true, text: 'Second chance worked' });
  await flush();
  assert.equal(session.state().answers[1].text, 'Second chance worked');
  assert.equal(sent.length, 3);
  session.stop();
}
{
  const { session, start, replies, emit, sent } = fixture();
  session.ask('Private off-session question');
  replies[0]({ ok: true, text: 'Private reply' });
  await flush();
  session.start();
  emit({ event: 'error', message: 'Not allowed' });
  assert.equal(session.state().answers.length, 1);
  start();
  assert.equal(session.state().answers.length, 0);
  emit(speak(question));
  await flush();
  assert.doesNotMatch(sent.at(-1)!.prompt, /Private/);
  session.stop();
}
{
  // Instant-answer hotkey (`assist`) works even with proactive suggestions muted,
  // shows the peek card immediately, fetches a fresh screen image while live,
  // never drops a reply on SKIP, stays up for 60s, and still works while paused.
  const { session, start, emit, runs, sent, replies, getSnapshotCalls } = fixture({ proactive: false });
  session.assist();
  await flush();
  assert.equal(runs.length, 0, 'assist does nothing while off');
  start();
  emit(slide);
  emit(speak('Hey Roman, what do you think about splitting the table?'));
  await flush();
  assert.equal(sent.length, 0, 'proactive off stays quiet before hotkey');
  session.assist();
  assert.equal(session.state().pending?.kind, 'assist');
  assert.equal(session.state().suggestion, session.state().pending?.id, 'peek card opens immediately while thinking');
  await flush();
  assert.equal(getSnapshotCalls(), 1, 'hotkey assist captures an on-demand JPEG while live');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jpeg, 'IMAGE');
  assert.match(sent[0].prompt, /Instant catch-up requested via hotkey/);
  assert.match(sent[0].prompt, /Hey Roman/);
  assert.match(sent[0].prompt, /separate tables/);
  runs[0].onProgress({ text: 'Start with one table.' });
  assert.equal(session.state().pending?.text, 'Start with one table.');
  replies[0]({ ok: true, text: 'Start with one table until read load proves a split.\nContext: They are debating splitting hot and cold records.' });
  await flush();
  assert.equal(session.state().answers.length, 1);
  assert.equal(session.state().answers[0].kind, 'assist');
  assert.equal(session.state().suggestion, session.state().answers[0].id);
  advance(30_000);
  assert.equal(session.state().suggestion, session.state().answers[0].id, 'hotkey assist stays visible past 25s');
  advance(30_000);
  assert.equal(session.state().suggestion, null, 'hotkey assist fades after 60s');
  // Dismissing while an assist is in flight aborts it cleanly.
  session.assist();
  assert.equal(session.state().pending?.kind, 'assist');
  session.dismiss();
  assert.equal(session.state().pending, null);
  assert.equal(session.state().suggestion, null);
  assert.equal(runs.at(-1)!.signal.aborted, true);
  // Paused sessions can still answer from transcript without requesting a JPEG.
  session.pause();
  const snapshotsBeforePause = getSnapshotCalls();
  session.assist();
  await flush();
  assert.equal(getSnapshotCalls(), snapshotsBeforePause, 'paused assist does not request a JPEG');
  assert.equal(sent.at(-1)?.jpeg, undefined);
  assert.match(sent.at(-1)!.prompt, /Hey Roman/);
  replies.at(-1)!({ ok: true, text: 'You can ask for the write volume first.' });
  await flush();
  assert.equal(session.state().answers.length, 2);
  session.stop();
}
assert.equal(timers.size, 0);
console.log('Companion session, privacy, timing and capture checks passed');
