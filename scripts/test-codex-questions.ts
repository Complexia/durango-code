import assert from 'node:assert/strict';
import { asyncAnswerText, questionAnswersComplete, resolveLocalQuestion, type CodexQuestionRequest } from '../src/app/CodexQuestions';
import { createThreadSteeringCoordinator } from '../src/app/thread-steering.js';
import {
  createAnswerAsyncQuestion,
  createRecordSteeredMessage,
  type RunOutputMessageEntry,
} from '../src/app/turnController';
import { createCompletedCodexQuestions } from '../src/main/codex-questions.js';

const request = (question: string): CodexQuestionRequest => ({
  runId: 'run', requestId: question, threadId: 'thread', async: true,
  questions: [{ id: '0', header: 'Question', question }],
});

// Local and paired controllers can decline or cancel without filling out a
// server's required fields. Approve still needs all required answers.
const mcpRequest: CodexQuestionRequest = {
  ...request('MCP'), async: false, elicitation: true, questions: [
    { id: 'mcp_decision', header: 'MCP', question: 'Allow?' },
    { id: 'field0', header: 'Scope', question: 'How long?', required: true },
    { id: 'field1', header: 'Reason', question: 'Why?', required: false },
  ],
};
for (const decision of ['Decline', 'Cancel', 'Approve']) {
  assert.equal(questionAnswersComplete(mcpRequest, (id) => id === 'mcp_decision' ? [decision] : []), decision !== 'Approve');
}
assert.equal(questionAnswersComplete(mcpRequest, (id) => id === 'mcp_decision' ? ['Approve'] : id === 'field0' ? ['once'] : []), true);
assert.equal(questionAnswersComplete({ ...mcpRequest, elicitation: false }, (id) => id === 'mcp_decision' ? ['Decline'] : []), false);

// A dismissal identifies just the card. Never steer the agent, send a draft,
// or resolve a consent prompt through the ordinary question action.
{
  const calls: unknown[][] = [];
  const bridge = { dismissQuestion: async (...args: unknown[]) => { calls.push(args); return true; } };
  Object.assign(globalThis, { window: { orion: bridge } });
  try {
    const dismiss = (card: CodexQuestionRequest) =>
      resolveLocalQuestion(card, { op: 'dismiss' }, () => assert.fail('dismissal steered the agent'));
    assert.equal(await dismiss(request('Which layout?')), true);
    assert.equal(await dismiss(mcpRequest), false);
    assert.equal(await dismiss({ ...request('Run?'), async: false, approval: { toolName: 'Bash', title: 'Run?' } }), false);
    assert.deepEqual(calls, [['run', 'Which layout?']]);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
}

// Identical answers to separate outstanding cards must stay distinguishable.
assert.equal(asyncAnswerText(request('Update the dependency?'), { 0: ['Yes'] }), 'Update the dependency?\nYes');
assert.equal(asyncAnswerText(request('Publish the release?'), { 0: ['Yes'] }), 'Publish the release?\nYes');
const multiple = request('Which design?');
multiple.questions.push({ id: '1', header: 'Scope', question: 'Which platforms?' });
assert.equal(asyncAnswerText(multiple, { 0: ['B'], 1: ['Mac', 'Linux'] }), 'Which design?\nB\n\nWhich platforms?\nMac, Linux');

// Execute the renderer's shared recording path with a live run, then with a
// run that completed before acknowledgement. Neither case may resend input.
for (const running of [true, false]) {
  const thread: any = { id: 'thread', messages: [{ id: 'agent', role: 'agent', content: 'Working', status: running ? 'running' : 'done' }] };
  const tracked = new Map<string, RunOutputMessageEntry>(running ? [['run', { threadId: 'thread', messageId: 'agent' }]] : []);
  let nextId = 0;
  const record = createRecordSteeredMessage({
    pinThreadToBottom: () => {},
    flushChunkBuffers: () => {},
    runOutputMessages: { current: tracked },
    getThreads: () => [thread],
    getLoadedMessages: (id: string) => (id === thread.id ? thread.messages : undefined),
    steeredRunCaption: 'Steered',
    updateThreadMessage: (_threadId: string, id: string, patch: object) => Object.assign(thread.messages.find((message: any) => message.id === id), patch),
    updateThread: (_threadId: string, patch: object) => Object.assign(thread, patch),
    updateThreadTranscript: () => {},
    addActivityToThreadMessage: (_, messageId, activity) => {
      assert.equal(messageId, 'agent');
      (thread.messages[0].activities ??= []).push(activity);
    },
    addMessageToThread: (_threadId: string, message: object) => {
      const id = `new-${++nextId}`;
      thread.messages.push({ id, ...message });
      return id;
    },
  });
  const sendAnswer = createAnswerAsyncQuestion({
    steeringCoordinatorRef: { current: createThreadSteeringCoordinator() },
    answerCodexQuestions: async (_run, _id, _answers, text) => {
      assert.equal(text, 'Which design?\nB\n\nWhich platforms?\nMac, Linux');
      return 'delivered';
    },
    recordSteeredMessage: record,
    performSteerWithContent: () => assert.fail('answer already delivered'),
  });
  const pairs = [{ question: 'Which design?', answer: 'B' }, { question: 'Which platforms?', answer: 'Mac, Linux' }];
  assert.equal(await sendAnswer(multiple, { 0: ['B'], 1: ['Mac', 'Linux'] }), true);
  if (!running) {
    assert.equal(thread.messages.length, 2);
    assert.deepEqual(thread.messages[1].questionAnswers, pairs);
    assert.equal(tracked.size, 0);
    continue;
  }
  assert.equal(thread.messages.length, 1, 'answer does not split a run');
  assert.equal(thread.messages[0].status, 'running');
  assert.equal(tracked.get('run')?.messageId, 'agent');
  const [card] = thread.messages[0].activities;
  assert.deepEqual(card.questionAnswers, pairs);
  assert.equal(card.output, 'Q: Which design?\nA: B\n\nQ: Which platforms?\nA: Mac, Linux');

  // A normal steer, even with identical-looking text, still creates a bubble.
  record('thread', 'run', { userContent: 'Which design?\nB', turnAttachments: [] });
  assert.equal(thread.messages.filter((message: any) => message.role === 'user').length, 1);
  assert.equal(thread.messages[1].content, 'Which design?\nB');
  assert.equal(thread.messages[0].status, 'done');
  assert.equal(thread.messages.length, 3);
  assert.equal(tracked.get('run')?.messageId, thread.messages[2].id);
}

const makeAnswer = (
  coordinator: ReturnType<typeof createThreadSteeringCoordinator>,
  send: (runId: string, requestId: string, answers: Record<string, string[]>, text?: string) => Promise<boolean | 'delivered'>,
  record: (...args: any[]) => any,
  followUp: (...args: any[]) => any
) =>
  createAnswerAsyncQuestion({
    steeringCoordinatorRef: { current: coordinator },
    answerCodexQuestions: send,
    recordSteeredMessage: record,
    performSteerWithContent: followUp,
  });

for (const stop of [false, true]) {
  for (const delivered of [false, true]) {
    const coordinator = createThreadSteeringCoordinator();
    const completed = createCompletedCodexQuestions();
    const question = request('Which design?');
    const effects: string[] = [];
    let settle!: (value: boolean) => void;
    const nativeReply = new Promise<boolean>((resolve) => { settle = resolve; });
    const answer = makeAnswer(coordinator,
      (runId, requestId, answers, text) => completed.deliver(runId, requestId, answers, text, { answerAsyncUserInput: () => nativeReply }),
      () => effects.push('record'),
      async (_threadId, _text, _attachments, cancelled, options) => {
        assert.deepEqual(options.questionAnswers, [{ question: 'Which design?', answer: 'B' }]);
        if (!cancelled()) effects.push('follow-up');
      },
    );
    const submission = answer(question, { 0: ['B'] });
    await Promise.resolve(); // Native submission is now in flight.
    completed.retain('run', [question]); // The run finishes before its RPC reply.
    if (stop) coordinator.cancel(['thread']);
    settle(delivered); // Disposal rejects, or a native acknowledgement arrives late.
    assert.equal(await submission, !stop);
    assert.deepEqual(effects, stop ? [] : [delivered ? 'record' : 'follow-up'], 'Stop must suppress both fallback delivery and late transcript updates');
  }
}

// A completion may retain an async question as its answer is in flight.
// Missing acknowledgement cannot turn that copy into an automatic replay.
{
  const completed = createCompletedCodexQuestions();
  const pending = request('Which design?');
  const result = await completed.deliver('run', pending.requestId, { 0: ['B'] }, 'B', {
    async answerAsyncUserInput() {
      completed.retain('run', [pending]);
      return 'unconfirmed';
    },
  });
  assert.equal(result, 'unconfirmed');
  assert.deepEqual(completed.list(), []);
}

// Cancellation must also survive asynchronous preparation of a follow-up.
{
  const coordinator = createThreadSteeringCoordinator();
  let finishPreparation!: () => void;
  let beganPreparation!: () => void;
  const preparing = new Promise<void>((resolve) => { beganPreparation = resolve; });
  const prepared = new Promise<void>((resolve) => { finishPreparation = resolve; });
  let sent = false;
  const answer = makeAnswer(coordinator, async () => true, () => assert.fail('not delivered'),
    async (_threadId, _text, _attachments, cancelled) => {
      beganPreparation();
      await prepared;
      if (!cancelled()) sent = true;
    });
  const submission = answer(request('Which design?'), { 0: ['B'] });
  await preparing;
  coordinator.cancel(['thread']);
  finishPreparation();
  assert.equal(await submission, false);
  assert.equal(sent, false, 'fallback preparation must keep the original cancellation check');
}

// A queued answer cancelled before its turn must never reach IPC.
{
  const coordinator = createThreadSteeringCoordinator();
  let release!: () => void;
  const first = coordinator.enqueue('thread', () => new Promise<void>((resolve) => { release = resolve; }));
  await Promise.resolve();
  const answer = makeAnswer(coordinator, () => assert.fail('cancelled answer reached IPC'), () => {}, () => {});
  const submission = answer(request('Which design?'), { 0: ['B'] });
  coordinator.cancel(['thread']);
  release();
  await first;
  assert.equal(await submission, false);
}
console.log('Codex async answer context, transcript, and cancellation checks passed.');
