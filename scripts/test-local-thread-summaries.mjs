// Summaries written on this computer: which threads qualify, reading the
// model's reply, and the queue (quiet wait, versions, reuse, reset).
//
//   node scripts/test-local-thread-summaries.mjs
import assert from 'node:assert/strict';
import {
  createLocalThreadSummaries,
  isWorthSummarizing,
  parseSummaryReply,
  summaryPrompt,
} from '../src/main/local-thread-summaries.js';

const finishedAt = new Date().toISOString();
const thread = (id, changes = {}) => ({
  id,
  title: `Thread ${id}`,
  status: 'done',
  messages: [
    { id: 'm1', role: 'user', content: 'Fix the login bug' },
    { id: 'm2', role: 'agent', content: 'Fixed it.', changedFiles: [{ path: 'src/login.ts' }], completedAt: finishedAt },
  ],
  ...changes,
});

assert.equal(isWorthSummarizing(thread('a')), true);
assert.equal(isWorthSummarizing(thread('a', { subagent: true })), false);
assert.equal(isWorthSummarizing(thread('a', { parentThreadId: 'p' })), false);
const talk = (length) => thread('a', { messages: [{ role: 'user', content: 'hi' }, { role: 'agent', content: 'x'.repeat(length) }] });
assert.equal(isWorthSummarizing(talk(20)), false);
assert.equal(isWorthSummarizing(talk(400)), true);
assert.equal(isWorthSummarizing(thread('a', { messages: [{ role: 'user', content: 'x'.repeat(400) }] })), false);

const digest = { summary: 'Fixed login.', outcomes: ['Fix landed'] };
assert.deepEqual(parseSummaryReply(JSON.stringify(digest)), digest);
assert.deepEqual(parseSummaryReply('Here it is:\n```json\n' + JSON.stringify(digest) + '\n```'), digest);
assert.deepEqual(parseSummaryReply('{"summary":" a\\n b ","outcomes":[1,""," x "]}'), { summary: 'a b', outcomes: ['x'] });
for (const bad of ['', undefined, 'I could not do it.', '{"summary":""}', '{"summary":4}', '{oops}']) assert.equal(parseSummaryReply(bad), null);

// The task and the latest work survive a transcript that is too long.
const long = thread('long', {
  messages: [
    { role: 'user', content: 'THE TASK' },
    ...Array.from({ length: 200 }, (_, index) => ({ role: 'agent', content: `step ${index} ${'x'.repeat(1_000)}` })),
  ],
});
const prompt = summaryPrompt(long, 'Earlier summary.');
assert.ok(prompt.length < 30_000);
assert.match(prompt, /USER: THE TASK/);
assert.match(prompt, /step 199/);
assert.doesNotMatch(prompt, /step 0 /);
assert.match(prompt, /Previous summary: Earlier summary\./);

const stored = new Map();
const prompts = [];
const sent = [];
const results = [];
let reply = async () => JSON.stringify(digest);
const summaries = createLocalThreadSummaries({
  quietMs: 20,
  readThread: async (id) => stored.get(id) ?? null,
  generate: async (text, options) => {
    prompts.push({ text, options });
    return reply(options);
  },
  send: async (summary) => sent.push(summary),
  onResult: (error) => results.push(error),
});
const upload = (value, version) => {
  stored.set(value.id, { thread: value, version });
  summaries.uploaded(value, version);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

// Off: nothing is announced, queued or run.
assert.equal(summaries.accepts(thread('a')), false);
upload(thread('a'), 'v0');
await settle();
assert.equal(prompts.length, 0);

summaries.configure({ modelId: 'claude:small', reasoningEffort: 'low' });
assert.equal(summaries.accepts(thread('a')), true);
// The first upload of an existing history is not summarized here.
const aged = (hours) => thread('a', { messages: thread('a').messages.map((message) => ({ ...message, completedAt: new Date(Date.now() - hours * 3_600_000).toISOString() })) });
assert.equal(summaries.accepts(aged(23)), true);
assert.equal(summaries.accepts(aged(25)), false);

// Several uploads in a row make one summary, of the last version.
upload(thread('a'), 'v1');
upload(thread('a'), 'v2');
await settle();
assert.equal(prompts.length, 1);
assert.equal(prompts[0].options.modelId, 'claude:small');
assert.equal(prompts[0].options.reasoningEffort, 'low');
assert.deepEqual(sent, [{ threadId: 'a', transcriptHash: 'v2', ...digest }]);

// A rename is a new version of the same conversation: sent again, not rewritten.
upload(thread('a', { title: 'Renamed' }), 'v3');
await settle();
assert.equal(prompts.length, 1);
assert.equal(sent.at(-1).transcriptHash, 'v3');

// More work builds on the previous summary.
const continued = thread('a', { messages: [...thread('a').messages, { id: 'm3', role: 'agent', content: 'Added tests.' }] });
upload(continued, 'v4');
await settle();
assert.equal(prompts.length, 2);
assert.match(prompts[1].text, /Previous summary: Fixed login\./);

// Running threads wait for the upload after they stop.
upload(thread('b'), 'b1');
upload(thread('b', { status: 'running' }), 'b2');
await settle();
assert.equal(prompts.length, 2);

// Changed on disk but not uploaded yet: left to that upload.
upload(thread('c'), 'c1');
stored.set('c', { thread: thread('c'), version: 'c2' });
await settle();
assert.equal(prompts.length, 2);

// A useless reply is reported and not sent; the next thread still runs.
const before = sent.length;
reply = async () => 'Sorry, no.';
upload(thread('d'), 'd1');
await settle();
assert.equal(sent.length, before);
assert.match(results.at(-1), /no usable summary/);
reply = async () => JSON.stringify(digest);
upload(thread('e'), 'e1');
await settle();
assert.equal(sent.at(-1).threadId, 'e');
assert.equal(results.at(-1), null);

// Paused: held, then run on resume.
summaries.pause();
upload(thread('f'), 'f1');
await settle();
assert.notEqual(sent.at(-1).threadId, 'f');
summaries.resume();
await settle();
assert.equal(sent.at(-1).threadId, 'f');

// Switching account or turning it off stops the turn in progress and sends nothing.
for (const stop of [() => summaries.reset(), () => summaries.configure(null)]) {
  const count = sent.length;
  let aborted = false;
  reply = ({ signal }) =>
    new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(JSON.stringify(digest)); }));
  upload(thread('g', { title: String(count) }), `g${count}`);
  upload(thread('h'), 'h1');
  await settle();
  stop();
  await settle();
  assert.equal(aborted, true);
  assert.equal(sent.length, count);
}

console.log('local thread summaries: ok');
