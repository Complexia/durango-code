import assert from 'node:assert/strict';

import {
  decideNativeSessionTitle,
  deriveTitle,
  getGoalTitleSeed,
  shouldApplyNativeSessionTitle,
  tryGenerateBetterTitle,
} from '../src/app/titles.ts';

const freshThread = {
  title: 'Thread 09:22 PM',
  summary: { messageCount: 0 },
};
const objective = 'ship the release safely';

assert.equal(
  getGoalTitleSeed(freshThread, { action: 'set', objective }),
  objective,
  'a new goal on an untouched thread should seed title generation from its objective'
);
assert.equal(
  deriveTitle(getGoalTitleSeed(freshThread, { action: 'set', objective })),
  'Ship The Release Safely',
  'the goal title seed should use the normal first-turn title derivation'
);
assert.equal(
  getGoalTitleSeed({ ...freshThread, title: 'Release Audit' }, { action: 'set', objective }),
  null,
  'a goal must preserve an existing custom title'
);
assert.equal(
  getGoalTitleSeed({ ...freshThread, summary: { messageCount: 1 } }, { action: 'set', objective }),
  null,
  'a goal must not retitle a thread with existing transcript messages'
);
assert.equal(
  getGoalTitleSeed(freshThread, { action: 'resume' }),
  null,
  'resuming a goal must preserve the existing title'
);

let resolveGeneratedTitle;
const generatedTitle = new Promise((resolve) => {
  resolveGeneratedTitle = resolve;
});
globalThis.window = {
  orion: {
    generateThreadTitle: () => generatedTitle,
  },
};

let currentTitle = deriveTitle(objective);
const titleUpdates = [];
const refinement = tryGenerateBetterTitle(
  'thread-1',
  objective,
  { modelId: 'codex:gpt-5.6-luna', reasoningEffort: null },
  '/tmp/project',
  (threadId, updates) => titleUpdates.push({ threadId, updates }),
  currentTitle,
  () => currentTitle
);

currentTitle = 'Manual Release Name';
resolveGeneratedTitle('Generated Release Plan');
await refinement;

assert.deepEqual(
  titleUpdates,
  [],
  'a manual rename while goal title generation is pending must be preserved'
);

currentTitle = deriveTitle(objective);
globalThis.window.orion.generateThreadTitle = async () => 'Generated Release Plan';
await tryGenerateBetterTitle(
  'thread-1',
  objective,
  { modelId: 'codex:gpt-5.6-luna', reasoningEffort: null },
  '/tmp/project',
  (threadId, updates) => titleUpdates.push({ threadId, updates }),
  currentTitle,
  () => currentTitle
);

assert.deepEqual(
  titleUpdates,
  [{ threadId: 'thread-1', updates: { title: 'Generated Release Plan' } }],
  'a generated title should still replace the unchanged heuristic title'
);

assert.equal(
  shouldApplyNativeSessionTitle('Ship The Release Safely', 'Ship The Release Safely', '"Refactor ACP Session Lifecycle"'),
  'Refactor ACP Session Lifecycle',
  'native session_info_update title replaces the unchanged heuristic title and strips quotes'
);
assert.equal(
  shouldApplyNativeSessionTitle('Thread 09:22 PM', undefined, 'Fix Subagent Approval Flow'),
  'Fix Subagent Approval Flow',
  'native session_info_update title replaces a default title even without a heuristic seed'
);
assert.equal(
  shouldApplyNativeSessionTitle('Manual Custom Name', 'Ship The Release Safely', 'Refactor ACP Session Lifecycle'),
  null,
  'native session_info_update title preserves a user manual rename'
);
assert.equal(
  shouldApplyNativeSessionTitle('Ship The Release Safely', 'Ship The Release Safely', 'Thread 10:15 AM'),
  null,
  'native session_info_update rejects implausible default-like titles'
);
assert.deepEqual(
  decideNativeSessionTitle('Thread 09:22 incident report', 'Ship The Release Safely', 'New Native Title'),
  { action: 'ignore', consumePending: true },
  'a manual rename starting with Thread HH:MM must never be overwritten and consumes pending state'
);
assert.deepEqual(
  decideNativeSessionTitle('Thread 09:22 incident report', undefined, 'New Native Title'),
  { action: 'ignore', consumePending: true },
  'a manual rename starting with Thread HH:MM is not treated as an exact default title'
);
assert.deepEqual(
  decideNativeSessionTitle('Ship The Release Safely', 'Ship The Release Safely', 'OK'),
  { action: 'ignore', consumePending: false },
  'a rejected implausible native title must retain the pending record for a later valid title or fallback'
);
assert.deepEqual(
  decideNativeSessionTitle('Ship The Release Safely', 'Ship The Release Safely', 'Better Native Title'),
  { action: 'apply', title: 'Better Native Title', consumePending: true },
  'a later valid native title applies cleanly after an earlier implausible one was retained'
);

console.log('Thread title regression checks passed.');
