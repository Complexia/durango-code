import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  activityAction,
  activityLabel,
  AgentActivityCard,
  AgentPlanChecklist,
  buildAgentRunSegments,
  FloatingTasksCard,
  liveThoughtPreview,
  partitionLiveActivities,
  sameActivityItems,
  summarizeActivities,
  summarizePlanEntries,
} from '../src/app/activity';
import { ActivityStreamBuffer, MessageChunkBuffer } from '../src/app/activityBuffer';
import { ChatMessage } from '../src/app/chat';
import { buildEditedThreadContext, buildReviewThreadContext, workspaceRemovedResumeContext } from '../src/app/promptContext';
import { createReasoningStream } from '../src/main/reasoning-stream.js';
import { useOrionStore, type AgentActivity, type AgentPlanEntry, type Message } from '../src/store';
import { subagentReportActivity } from '../src/subagent-reports.js';
import { messageSearchText, summarizeThreadMessages } from '../src/thread-shell.js';

const step = (id: string, fields: Partial<AgentActivity>): AgentActivity => ({
  id,
  type: 'tool',
  title: 'Tool - Read',
  status: 'done',
  ts: `2026-10-28T05:00:0${id.length % 10}.000Z`,
  ...fields,
});

const command = step('c1', { type: 'command', title: 'Command - git status', detail: 'git status --short', output: ' M a.ts' });
const read = step('r1', { title: 'Tool - Read', detail: '/Users/me/projects/durango/code/src/app/activity.tsx' });
const read2 = step('r2', { title: 'Tool - Read', detail: 'src/store.ts' });
const edit = step('e1', { title: 'Tool - Edit', detail: 'src/app/chat.tsx', diff: { path: 'src/app/chat.tsx', additions: 4, deletions: 2 } });
const mcp = step('m1', { title: 'Tool - mcp__orion__read_thread', detail: '{"thread_id":"x"}' });
const notice = step('n1', { title: 'Background task completed', detail: 'desktop release' });
const subagentReport = step(
  'sr1',
  subagentReportActivity({
    spawnId: 'sp-1',
    title: 'Workspace Quick Wins Orchestrator',
    model: 'Gemini 4 Neon',
    ok: true,
    result: 'All workstreams done.',
  })
);
const subagentFailed = step(
  'sr2',
  subagentReportActivity({
    spawnId: 'sp-2',
    title: 'Review',
    model: 'gpt-6.2-astra',
    ok: false,
    result: 'Timed out.',
  })
);

// --- Labels: one line saying what the step did ---------------------------------------------
assert.deepEqual(activityLabel(command), { text: 'git status --short', code: true });
assert.equal(activityLabel(read).text, 'Read …/src/app/activity.tsx', 'long paths keep their tail');
assert.equal(activityLabel(read2).text, 'Read src/store.ts');
assert.equal(activityLabel(edit).text, 'Edited src/app/chat.tsx');
assert.equal(activityLabel(mcp).text, 'Read thread · orion', 'MCP calls read as their tool, without the JSON input');
assert.equal(activityLabel(notice).text, 'Background task completed · desktop release');
assert.equal(activityAction(notice), 'update');
assert.equal(activityLabel(subagentReport).text, 'Subagent report · Workspace Quick Wins Orchestrator (Gemini 4 Neon)');
assert.equal(activityAction(subagentReport), 'update');
assert.equal(activityLabel(subagentFailed).text, 'Subagent failed · Review (gpt-6.2-astra)');
assert.equal(activityAction(subagentFailed), 'update');
assert.equal(summarizeActivities([subagentReport]), 'Received 1 update');
assert.equal(summarizeActivities([subagentReport, subagentFailed]), 'Received 2 updates');
const reportRun: Message = {
  id: 'run-subagent-report',
  role: 'agent',
  kind: 'agent-run',
  status: 'error',
  continuation: true,
  ts: '2026-10-28T05:05:00.000Z',
  content: '',
  activities: [subagentReport],
};
assert.ok(
  messageSearchText(reportRun).includes('all workstreams done'),
  'transcript search indexes subagent report output'
);
const brokenContext = buildEditedThreadContext([reportRun], 'session-broken');
assert.match(brokenContext, /Workspace Quick Wins Orchestrator/);
assert.match(brokenContext, /All workstreams done\./);

// Workspace removal carries conversation context into the next fresh session.
const workspaceRemovedMessages: Message[] = [
  { id: 'u-ws-1', role: 'user', content: 'Publish andromedus@0.2.2 when I get back', ts: '2026-12-08T14:09:39.000Z' },
  {
    id: 'a-ws-1',
    role: 'agent',
    kind: 'agent-run',
    content: 'Ready to publish andromedus@0.2.2 whenever you return.',
    ts: '2026-12-08T14:09:40.000Z',
    startedAt: '2026-12-08T14:09:40.000Z',
    completedAt: '2026-12-08T14:23:52.000Z',
    status: 'done',
  },
];
const workspaceRemovedCtx = buildEditedThreadContext(workspaceRemovedMessages, 'workspace-removed');
assert.match(workspaceRemovedCtx, /previous Durango workspace was removed/);
assert.match(workspaceRemovedCtx, /Publish andromedus@0\.2\.2 when I get back/);
assert.match(workspaceRemovedCtx, /Ready to publish andromedus@0\.2\.2/);

assert.ok(
  workspaceRemovedResumeContext(
    { durangoWorkspaceRemovedAt: '2026-12-08T15:39:44.095Z', agentSessionIds: undefined, pendingResumeContext: undefined },
    workspaceRemovedMessages
  )?.includes('Ready to publish andromedus@0.2.2'),
  'turn-start fallback carries prior messages when workspace was removed without pendingResumeContext'
);
assert.equal(
  workspaceRemovedResumeContext(
    {
      durangoWorkspaceRemovedAt: '2026-12-08T15:39:44.095Z',
      agentSessionIds: { antigravity: 'fresh-session-id' },
      pendingResumeContext: undefined,
    },
    workspaceRemovedMessages
  ),
  null,
  'turn-start fallback stops once a new provider session is bound'
);
assert.equal(
  workspaceRemovedResumeContext(
    {
      durangoWorkspaceRemovedAt: '2026-12-08T15:39:44.095Z',
      agentSessionIds: undefined,
      pendingResumeContext: workspaceRemovedCtx,
    },
    workspaceRemovedMessages
  ),
  null,
  'turn-start fallback yields when pendingResumeContext is already present'
);
assert.equal(
  workspaceRemovedResumeContext(
    { durangoWorkspaceRemovedAt: '2026-12-08T15:39:44.095Z', agentSessionIds: undefined, pendingResumeContext: undefined },
    [
      ...workspaceRemovedMessages,
      {
        id: 'a-ws-2',
        role: 'agent',
        kind: 'agent-run',
        content: 'Post-removal run',
        ts: '2026-12-08T22:23:23.248Z',
        startedAt: '2026-12-08T22:23:23.741Z',
        status: 'done',
      },
    ]
  ),
  null,
  'turn-start fallback does not re-inject after a post-removal agent run already started'
);
assert.equal(
  workspaceRemovedResumeContext(
    { durangoWorkspaceRemovedAt: undefined, agentSessionIds: undefined, pendingResumeContext: undefined },
    workspaceRemovedMessages
  ),
  null
);
// ACP drivers (Antigravity, Kimi, Grok) emit `kind` + `"Edit file - <path>"` instead of `"Tool - Edit"`.
assert.equal(
  activityLabel(
    step('acp-edit', {
      kind: 'edit',
      title: 'Edit file - /Users/me/.durango/ws/durango/chat-multi-message/chat/andromedus/components/chat/chat-composer.tsx',
      detail: '/Users/me/.durango/ws/durango/chat-multi-message/chat/andromedus/components/chat/chat-composer.tsx',
    })
  ).text,
  'Edited …/components/chat/chat-composer.tsx',
  'ACP file edits shorten long paths instead of duplicating them'
);
assert.equal(
  activityLabel(
    step('acp-read', {
      kind: 'read',
      title: 'Read file - /Users/me/.durango/ws/durango/chat-multi-message/chat/andromedus/lib/chat/follow-ups.ts',
      detail: '/Users/me/.durango/ws/durango/chat-multi-message/chat/andromedus/lib/chat/follow-ups.ts',
    })
  ).text,
  'Read …/lib/chat/follow-ups.ts',
  'ACP file reads shorten long paths instead of duplicating them'
);
assert.equal(
  activityLabel(
    step('acp-search', {
      kind: 'search',
      title: 'Search - followUpQueue',
      detail: 'followUpQueue',
    })
  ).text,
  'Search · followUpQueue',
  'ACP titles embedding detail do not repeat detail twice'
);

// --- Summaries: the two weightiest kinds, in order -----------------------------------------
assert.equal(summarizeActivities([command]), 'Ran 1 command');
assert.equal(summarizeActivities([read, command, read2]), 'Read 2 files and ran 1 command');
assert.equal(summarizeActivities([command, edit, read, mcp]), 'Ran 1 command, changed 1 file, and performed 2 other actions');
assert.equal(summarizeActivities([step('t1', { type: 'thought', title: 'Thinking', detail: 'hmm' })]), 'Thought');

// --- A finished turn: steps fold into one summary line between the agent's text ------------
const done: Message = {
  id: 'run-done',
  role: 'agent',
  kind: 'agent-run',
  status: 'done',
  ts: '2026-10-28T05:00:00.000Z',
  startedAt: '2026-10-28T05:00:00.000Z',
  completedAt: '2026-10-28T05:01:10.000Z',
  content: 'Checking the tree:\n\nAll clean.',
  activities: [
    { ...read, contentOffset: 18 },
    { ...read2, contentOffset: 18 },
    { ...command, contentOffset: 18 },
  ],
};
const doneHtml = renderToStaticMarkup(<ChatMessage message={done} runRunning={false} />);
assert.match(doneHtml, /Worked for/);

// Answer cards keep their position in a live run and survive folding the work log.
const questionAnswers = [
  { question: 'Which theme?', answer: 'Dark' },
  { question: 'Any notes?', answer: 'Keep the layout.\n\nQ: literal text <b>' },
];
const answered = {
  ...done,
  activities: [...done.activities!, step('answer', { contentOffset: 18, questionAnswers, output: 'Q: Which theme?\nA: Dark' })],
};
assert.ok(messageSearchText(answered).includes('dark'), 'answers stay searchable after moving out of a user bubble');
for (const context of [buildEditedThreadContext([answered]), buildReviewThreadContext({}, [answered])]) {
  assert.match(context, /Checking the tree.*User answered: Dark.*All clean/s);
}
for (const running of [true, false]) {
  const html = renderToStaticMarkup(
    <ChatMessage message={{ ...answered, status: running ? 'running' : 'done' }} runRunning={running} />
  );
  assert.match(html, /Answered 2 questions.*Which theme\?.*Dark.*Any notes\?.*Q: literal text &lt;b&gt;.*All clean/s);
  assert.equal(html.match(/answered-questions/g)?.length, 1);
  if (running) assert.ok(html.indexOf('Checking the tree') < html.indexOf('Answered 2 questions'));
}
const late = renderToStaticMarkup(
  <ChatMessage message={{ id: 'late', ts: done.ts, role: 'user', content: 'raw prompt', questionAnswers }} />
);
assert.match(late, /Answered 2 questions/);
assert.doesNotMatch(late, /message user|raw prompt/);

// --- A live turn: earlier steps stay put, the running step takes Thinking's place ------------
const live: Message = {
  ...done,
  id: 'run-live',
  status: 'running',
  completedAt: undefined,
  content: 'Checking the tree:\n\n',
  activities: [
    { ...read, contentOffset: 20 },
    { ...command, contentOffset: 20, status: 'running', output: undefined },
  ],
};
const liveHtml = renderToStaticMarkup(<ChatMessage message={live} runRunning />);
assert.match(liveHtml, /work-row-label code live">git status --short/, 'the running step shimmers');
assert.match(liveHtml, /Read …\/src\/app\/activity\.tsx/, 'the step before it stays where it was');
assert.doesNotMatch(liveHtml, />Thinking</, 'the running step replaces the Thinking line');

// Between steps the recent steps stay visible and Thinking ends the column; when the next
// step starts it swaps in for Thinking without flashing the recent rows closed.
const between: Message = {
  ...live,
  id: 'run-between',
  activities: [{ ...read, contentOffset: 20 }, { ...read2, contentOffset: 20 }, { ...command, contentOffset: 20 }],
};
const betweenHtml = renderToStaticMarkup(<ChatMessage message={between} runRunning />);
assert.match(betweenHtml, /Read …\/src\/app\/activity\.tsx/, 'recent steps stay visible between calls');
assert.match(betweenHtml, /git status --short/, 'most recent command stays visible');
assert.match(betweenHtml, /<div class="agent-steps">.*git status --short.*>Thinking<\/span><\/span><\/div><\/div>/s, 'Thinking ends the steps column');
const nextStep = renderToStaticMarkup(
  <ChatMessage message={{ ...between, activities: [...between.activities!, { ...command, id: 'c2', contentOffset: 20, status: 'running', output: undefined }] }} runRunning />
);
assert.match(nextStep, /Read …\/src\/app\/activity\.tsx/, 'recent steps stay visible while the next step runs');
assert.match(nextStep, /work-row-label code live">git status --short/, 'next running step shimmers');
assert.doesNotMatch(nextStep, />Thinking</);

// --- Long live tool-only run (e.g. Antigravity): summary + 4 recent actions + live thought ---
const thoughtDone = step('th0', { type: 'thought', title: 'Reasoning', detail: 'Earlier thought.', status: 'done' });
const thoughtLive = step('th1', {
  type: 'thought',
  title: 'Reasoning',
  status: 'running',
  detail: [
    'Initial inspection of backend files.',
    'Checking the turn settlement hook and remote sync effect.',
    'Verifying follow-up messages drain cleanly when the stream settles.',
    'Next: run the chat follow-ups test suite.',
  ].join('\n'),
});
const longActivities: AgentActivity[] = [
  thoughtDone,
  { ...read, id: 'old-r1', contentOffset: 0 },
  { ...read2, id: 'old-r2', contentOffset: 0 },
  { ...command, id: 'old-c1', detail: 'rg -n followUp chat/', contentOffset: 0 },
  { ...edit, id: 'rec-e1', detail: 'chat/andromedus/lib/chat/follow-ups.ts', diff: { path: 'chat/andromedus/lib/chat/follow-ups.ts', additions: 18, deletions: 4 }, contentOffset: 0 },
  { ...edit, id: 'rec-e2', detail: 'chat/andromedus/components/chat/chat-composer.tsx', diff: { path: 'chat/andromedus/components/chat/chat-composer.tsx', additions: 42, deletions: 11 }, contentOffset: 0 },
  { ...read, id: 'rec-r3', detail: 'chat/andromedus/components/chat/chat-thread.tsx', contentOffset: 0 },
  { ...command, id: 'rec-c2', detail: 'bun test chat/andromedus/lib/chat/follow-ups.test.ts', contentOffset: 0 },
  thoughtLive,
];

const partition = partitionLiveActivities(longActivities);
assert.equal(partition.hasOlderSteps, true);
assert.equal(partition.older.length, 4, 'older includes earlier tools and completed thoughts');
assert.deepEqual(
  partition.recentTools.map((a) => a.id),
  ['rec-e1', 'rec-e2', 'rec-r3', 'rec-c2'],
  'keeps the last 4 tool steps visible in chronological order'
);
assert.equal(partition.activeThought?.id, 'th1');

// Waiting-for-approval steps are never hidden behind the collapsed summary.
const waitingStep = step('w1', { type: 'command', title: 'Command - rm -rf tmp', detail: 'rm -rf tmp', status: 'waiting' });
const withWaiting = partitionLiveActivities([waitingStep, ...longActivities.slice(1, 8)]);
assert.ok(withWaiting.recentTools.some((a) => a.id === 'w1'), 'waiting step stays visible');

// Parallel running burst is capped cleanly at 4 live rows.
const parallelRunning = Array.from({ length: 10 }, (_, i) =>
  step(`p${i}`, { title: 'Tool - Edit', detail: `src/f${i}.ts`, status: 'running' })
);
assert.equal(partitionLiveActivities(parallelRunning).recentTools.length, 4);

// liveThoughtPreview keeps the latest 3 non-empty lines with leading ellipsis when truncated.
assert.equal(liveThoughtPreview(''), '');
assert.equal(liveThoughtPreview('Short check'), 'Short check');
assert.equal(
  liveThoughtPreview('Line 1\n\nLine 2\nLine 3\nLine 4'),
  '…Line 2\nLine 3\nLine 4'
);
const longPara = `${'word '.repeat(90)}final sentence here.`;
const previewed = liveThoughtPreview(longPara);
assert.ok(previewed.startsWith('…'), 'long single paragraph shows tail with leading ellipsis');
assert.ok(previewed.endsWith('final sentence here.'), 'tail preserves the newest words');
assert.ok(previewed.length <= 310);

const longLiveRun: Message = {
  id: 'run-agy-live',
  role: 'agent',
  kind: 'agent-run',
  status: 'running',
  ts: '2026-10-28T05:00:00.000Z',
  startedAt: '2026-10-28T05:00:00.000Z',
  content: '',
  activities: longActivities,
};
const longLiveHtml = renderToStaticMarkup(<ChatMessage message={longLiveRun} runRunning />);
assert.match(longLiveHtml, /Read 2 files and ran 1 command/, 'older steps fold into the summary line above the live trail');
assert.match(longLiveHtml, /Edited chat\/andromedus\/lib\/chat\/follow-ups\.ts/, 'recent edit stays visible live');
assert.match(longLiveHtml, /Edited …\/components\/chat\/chat-composer\.tsx/, 'long recent edit path keeps its tail');
assert.match(longLiveHtml, /bun test chat\/andromedus\/lib\/chat\/follow-ups\.test\.ts/, 'recent command stays visible live');
assert.match(longLiveHtml, /work-row-label live">Thinking/, 'live thought header shimmers');
assert.match(longLiveHtml, /work-row-thought-live">…Checking the turn settlement hook/, 'live thought shows multi-line tail preview');

// Once finished, the whole stretch folds back into a single compact summary line.
const longDoneHtml = renderToStaticMarkup(
  <ChatMessage message={{ ...longLiveRun, status: 'done', completedAt: '2026-10-28T05:20:00.000Z', content: 'All done.' }} runRunning={false} />
);
assert.doesNotMatch(longDoneHtml, /work-row-thought-live/, 'finished run folds away live thought preview');
assert.doesNotMatch(longDoneHtml, /Edited chat\/andromedus\/lib\/chat\/follow-ups\.ts/, 'finished run folds recent rows back into the summary');

// --- Per-step reasoning stream: each thinking phase closes before the next step -------------
const reasoningEvents: Array<{ key: string; status: string; detailDelta: string }> = [];
const reasoning = createReasoningStream({
  runId: 'run-1',
  intervalMs: 0,
  emit: (activity) => reasoningEvents.push({ key: activity.key, status: activity.status, detailDelta: activity.detailDelta }),
});
reasoning.push('\n\n');
assert.equal(reasoningEvents.length, 0, 'leading whitespace does not open an empty thought');
reasoning.push('Phase 1 ');
reasoning.push('thoughts.');
reasoning.finishStep();
reasoning.finishStep(); // idempotent when inactive
reasoning.push('\n\n');
assert.equal(reasoningEvents.filter((e) => e.key === 'run-1:reasoning:1').length, 0, 'whitespace after close does not open a new step');
reasoning.push('Phase 2 thoughts.');
reasoning.finishStep();
assert.deepEqual(
  reasoningEvents.map((e) => [e.key, e.status, e.detailDelta]),
  [
    ['run-1:reasoning:0', 'running', 'Phase 1 '],
    ['run-1:reasoning:0', 'running', 'thoughts.'],
    ['run-1:reasoning:0', 'done', ''],
    ['run-1:reasoning:1', 'running', 'Phase 2 thoughts.'],
    ['run-1:reasoning:1', 'done', ''],
  ]
);

// --- Expanded steps (Worked for › opened): a summary line, not every row --------------------
const stretch = renderToStaticMarkup(
  <ChatMessage
    message={{ ...done, id: 'run-steps', content: 'Checking:\n\nDone.', activities: done.activities!.map((a) => ({ ...a, contentOffset: 10 })) }}
    runRunning
  />
);
assert.ok(stretch.length > 0);

// --- Live task checklists: skipped (dashed circle + strikethrough) & failed states ----------
const mixedPlanEntries: AgentPlanEntry[] = [
  { content: 'Read codebase', status: 'completed' },
  { content: 'Run legacy migration', status: 'skipped' },
  { content: 'Execute integration tests', status: 'failed' },
  { content: 'Apply fix', status: 'in_progress' },
  { content: 'Open change', status: 'pending' },
];
const mixedPlanActivity = step('plan-mixed', {
  key: 'plan',
  type: 'plan',
  kind: 'plan',
  title: 'Tasks (1/5 · 1 failed · 1 skipped)',
  status: 'running',
  plan: mixedPlanEntries,
});

const liveChecklistHtml = renderToStaticMarkup(
  <AgentPlanChecklist activity={mixedPlanActivity} running />
);
assert.match(liveChecklistHtml, /agent-plan-entry completed[\s\S]*Read codebase/);
assert.match(liveChecklistHtml, /agent-plan-entry skipped[\s\S]*agent-plan-skipped[\s\S]*Run legacy migration/, 'skipped step renders dashed circle icon');
assert.match(liveChecklistHtml, /agent-plan-entry failed[\s\S]*agent-plan-failed[\s\S]*Execute integration tests/, 'failed step renders error icon');
assert.match(liveChecklistHtml, /agent-plan-entry in_progress[\s\S]*agent-plan-spinner[\s\S]*Apply fix/);
assert.match(liveChecklistHtml, /agent-plan-entry pending[\s\S]*agent-plan-dot[\s\S]*Open change/);
assert.doesNotMatch(liveChecklistHtml, /stopped here/, 'running checklist has no halted steps');

// When a run stops early, only in_progress becomes halted — skipped and failed keep their states.
const stoppedChecklistHtml = renderToStaticMarkup(
  <AgentPlanChecklist activity={mixedPlanActivity} running={false} />
);
assert.match(stoppedChecklistHtml, /agent-plan-entry in_progress halted[\s\S]*stopped here/);
assert.doesNotMatch(stoppedChecklistHtml, /agent-plan-entry skipped halted/, 'skipped step is never marked halted');
assert.doesNotMatch(stoppedChecklistHtml, /agent-plan-entry failed halted/, 'failed step is never marked halted');
assert.match(stoppedChecklistHtml, /agent-plan-entry skipped"[\s\S]*agent-plan-skipped[\s\S]*Run legacy migration/);
assert.match(stoppedChecklistHtml, /agent-plan-entry failed"[\s\S]*agent-plan-failed[\s\S]*Execute integration tests/);

// Summary calculations & FloatingTasksCard behavior:
const skippedDoneEntries: AgentPlanEntry[] = [
  { content: 'Inspect files', status: 'completed' },
  { content: 'Optional cleanup', status: 'skipped' },
  { content: 'Verify tests', status: 'completed' },
];
const skippedSummary = summarizePlanEntries(skippedDoneEntries);
assert.equal(skippedSummary.completed, 2);
assert.equal(skippedSummary.skipped, 1);
assert.equal(skippedSummary.failed, 0);
assert.equal(skippedSummary.allSettled, true);
assert.equal(skippedSummary.allDone, true, 'completed + skipped with zero failures counts as allDone');
assert.equal(skippedSummary.progressPercent, 100);

const noop = () => {};
const skippedDoneCardHtml = renderToStaticMarkup(
  <FloatingTasksCard
    activity={{ ...mixedPlanActivity, plan: skippedDoneEntries }}
    runStatus="done"
    runRunning={false}
    position={null}
    onMove={noop}
    collapsed={false}
    onToggleCollapsed={noop}
    onDismiss={noop}
  />
);
assert.match(skippedDoneCardHtml, /tasks-float-progress">2\/3</);
assert.match(skippedDoneCardHtml, /tasks-float-count skipped">1 skipped</);
assert.match(skippedDoneCardHtml, /tasks-float-state done/, 'all completed/skipped checklist shows done check');
assert.doesNotMatch(skippedDoneCardHtml, /tasks-float-state ended/, 'skipped steps do not cause false Ended badge');
assert.match(skippedDoneCardHtml, /width:100%/, 'meter reaches 100% when all steps are completed or skipped');

// A finished run with a failed step surfaces Failed rather than Done or Ended.
const failedDoneEntries: AgentPlanEntry[] = [
  { content: 'Build app', status: 'completed' },
  { content: 'Run smoke tests', status: 'failed' },
  { content: 'Deploy preview', status: 'skipped' },
];
const failedSummary = summarizePlanEntries(failedDoneEntries);
assert.equal(failedSummary.allSettled, true);
assert.equal(failedSummary.allDone, false, 'checklist with failed step is not allDone');
const failedCardHtml = renderToStaticMarkup(
  <FloatingTasksCard
    activity={{ ...mixedPlanActivity, plan: failedDoneEntries }}
    runStatus="done"
    runRunning={false}
    position={null}
    onMove={noop}
    collapsed={false}
    onToggleCollapsed={noop}
    onDismiss={noop}
  />
);
assert.match(failedCardHtml, /tasks-float-card ended failed/);
assert.match(failedCardHtml, /tasks-float-count failed">1 failed</);
assert.match(failedCardHtml, /tasks-float-count skipped">1 skipped</);
assert.match(failedCardHtml, /tasks-float-state ended failed">Failed</);

// Collapsed finished card with a failed step surfaces that failed step.
const collapsedFailedHtml = renderToStaticMarkup(
  <FloatingTasksCard
    activity={{ ...mixedPlanActivity, plan: failedDoneEntries }}
    runStatus="done"
    runRunning={false}
    position={null}
    onMove={noop}
    collapsed
    onToggleCollapsed={noop}
    onDismiss={noop}
  />
);
assert.match(collapsedFailedHtml, /tasks-float-current ended failed[\s\S]*Failed[\s\S]*Run smoke tests/);

// Collapsed finished card with BOTH a failed step AND an in_progress step points
// the Failed caption at the explicitly failed step, not the in_progress entry.
const failedAndInProgressEntries: AgentPlanEntry[] = [
  { content: 'Build app', status: 'completed' },
  { content: 'Lint pass', status: 'in_progress' },
  { content: 'Run smoke tests', status: 'failed' },
];
const collapsedFailedPriorityHtml = renderToStaticMarkup(
  <FloatingTasksCard
    activity={{ ...mixedPlanActivity, plan: failedAndInProgressEntries }}
    runStatus="done"
    runRunning={false}
    position={null}
    onMove={noop}
    collapsed
    onToggleCollapsed={noop}
    onDismiss={noop}
  />
);
assert.match(
  collapsedFailedPriorityHtml,
  /tasks-float-current ended failed[\s\S]*Failed[\s\S]*Run smoke tests/,
  'collapsed failed plan caption points to the failed step instead of an in_progress step'
);
assert.doesNotMatch(collapsedFailedPriorityHtml, /Lint pass/);

// Once every step is settled (completed/skipped/failed), the checklist stops
// spinning even if the outer run is still finishing its final response.
const allSettledFailedLiveHtml = renderToStaticMarkup(
  <FloatingTasksCard
    activity={{ ...mixedPlanActivity, plan: failedDoneEntries }}
    runStatus="running"
    runRunning
    position={null}
    onMove={noop}
    collapsed={false}
    onToggleCollapsed={noop}
    onDismiss={noop}
  />
);
assert.doesNotMatch(
  allSettledFailedLiveHtml,
  /agent-plan-spinner/,
  'settled plan with failed step stops spinning while the run wraps up'
);
assert.match(
  allSettledFailedLiveHtml,
  /tasks-float-state ended failed">Failed</,
  'settled plan with failed step shows Failed pill instead of spinner'
);

// Store completeInProgressPlanEntries preserves skipped & failed entries while finishing in_progress.
{
  const store = useOrionStore.getState();
  const prevThreads = store.threads;
  const prevTranscripts = store.transcripts;
  const threadId = 'plan-test-thread';
  const msgId = 'plan-test-msg';
  useOrionStore.setState({
    threads: [
      ...prevThreads,
      {
        id: threadId,
        projectId: 'p1',
        title: 'Plan test',
        status: 'running',
        modelId: 'antigravity:gemini-3-flash',
        accessMode: 'full-access',
        createdAt: '2026-11-28T00:00:00.000Z',
        summary: summarizeThreadMessages([]),
      },
    ],
    transcripts: {
      ...prevTranscripts,
      [threadId]: {
        messages: [
          {
            id: msgId,
            role: 'agent',
            kind: 'agent-run',
            status: 'done',
            content: '',
            ts: '2026-11-28T00:00:00.000Z',
            activities: [
              {
                ...mixedPlanActivity,
                plan: [
                  { content: 'Step 1', status: 'completed' },
                  { content: 'Step 2', status: 'skipped' },
                  { content: 'Step 3', status: 'in_progress' },
                ],
              },
            ],
          },
        ],
      },
    },
  });
  useOrionStore.getState().completeInProgressPlanEntries(threadId, msgId);
  const updatedPlan = useOrionStore.getState().transcripts[threadId]?.messages[0]?.activities?.[0];
  assert.deepEqual(
    updatedPlan?.plan?.map((e) => e.status),
    ['completed', 'skipped', 'completed'],
    'completeInProgressPlanEntries flips only in_progress and preserves skipped'
  );
  assert.equal(updatedPlan?.status, 'done');
  assert.equal(updatedPlan?.title, 'Tasks (2/3 · 1 skipped)');

  // With a failed entry present, status resolves to error instead of done.
  useOrionStore.setState((state) => ({
    transcripts: {
      ...state.transcripts,
      [threadId]: {
        messages: [
          {
            ...state.transcripts[threadId].messages[0],
            activities: [
              {
                ...mixedPlanActivity,
                plan: [
                  { content: 'Step 1', status: 'failed' },
                  { content: 'Step 2', status: 'skipped' },
                  { content: 'Step 3', status: 'in_progress' },
                ],
              },
            ],
          },
        ],
      },
    },
  }));
  useOrionStore.getState().completeInProgressPlanEntries(threadId, msgId);
  const failedPlan = useOrionStore.getState().transcripts[threadId]?.messages[0]?.activities?.[0];
  assert.deepEqual(
    failedPlan?.plan?.map((e) => e.status),
    ['failed', 'skipped', 'completed'],
    'completeInProgressPlanEntries preserves failed and skipped entries'
  );
  assert.equal(failedPlan?.status, 'error');
  assert.equal(failedPlan?.title, 'Tasks (1/3 · 1 failed · 1 skipped)');
  useOrionStore.setState({ threads: prevThreads, transcripts: prevTranscripts });
}

// --- ActivityStreamBuffer coalescing & immediate-flush guarantees ------------
{
  const buf = new ActivityStreamBuffer();

  // Streaming thought detailDelta coalesces into one buffered entry.
  assert.equal(
    buf.push('t1', 'm1', { key: 'th-1', type: 'thought', title: 'Thinking', detailDelta: 'Hello ', status: 'running' }, false),
    null
  );
  assert.equal(
    buf.push('t1', 'm1', { key: 'th-1', type: 'thought', title: 'Thinking', detailDelta: 'world', status: 'running' }, false),
    null
  );
  assert.equal(buf.size, 1);

  // Terminal `done` merges into the buffered entry and flushes synchronously in one entry.
  const flushed = buf.push('t1', 'm1', { key: 'th-1', type: 'thought', title: 'Thinking', status: 'done' }, false);
  assert.ok(flushed && flushed.length === 1);
  assert.equal(flushed[0].activity.detailDelta, 'Hello world');
  assert.equal(flushed[0].activity.status, 'done');
  assert.equal(buf.size, 0);

  // Brand-new non-delta tool call flushes immediately so new steps appear right away.
  const newStep = buf.push('t1', 'm1', { key: 'cmd-1', type: 'command', title: 'Command - ls', status: 'running' }, false);
  assert.ok(newStep && newStep.length === 1);
  assert.equal(newStep[0].activity.key, 'cmd-1');

  // Subsequent keyed incremental output updates for an existing step coalesce.
  assert.equal(
    buf.push('t1', 'm1', { key: 'cmd-1', type: 'command', title: 'Command - ls', output: 'a\n', status: 'running' }, true),
    null
  );
  assert.equal(
    buf.push('t1', 'm1', { key: 'cmd-1', type: 'command', title: 'Command - ls', output: 'a\nb\n', status: 'running' }, true),
    null
  );

  // Permission `waiting` or `visual` flushes pending entries for that message first.
  const waitFlush = buf.push('t1', 'm1', { key: 'cmd-2', type: 'command', title: 'Command - rm', status: 'waiting' }, false);
  assert.ok(waitFlush && waitFlush.length === 2);
  assert.equal(waitFlush[0].activity.key, 'cmd-1');
  assert.equal(waitFlush[0].activity.output, 'a\nb\n');
  assert.equal(waitFlush[1].activity.key, 'cmd-2');
  assert.equal(waitFlush[1].activity.status, 'waiting');

  // Unkeyed activities always flush immediately.
  const unkeyed = buf.push('t1', 'm1', { type: 'tool', title: 'Tool - Read', detail: 'a.ts', status: 'running' }, false);
  assert.ok(unkeyed && unkeyed.length === 1);

  // drainAll drains buffered entries across messages cleanly.
  assert.equal(buf.push('t2', 'm2', { key: 'th-2', type: 'thought', title: 'Thinking', detailDelta: 'abc', status: 'running' }, false), null);
  const drained = buf.drainAll();
  assert.equal(drained.length, 1);
  assert.equal(drained[0].threadId, 't2');
  assert.equal(drained[0].activity.detailDelta, 'abc');
  assert.equal(buf.size, 0);
}

// --- buildAgentRunSegments preserves unchanged activity-segment references ---
{
  const a1 = step('a1', { contentOffset: 5 });
  const a2 = step('a2', { contentOffset: 5 });
  const a3 = step('a3', { contentOffset: 12 });
  const first = buildAgentRunSegments('Intro middle', [a1, a2]);
  const second = buildAgentRunSegments('Intro middle and more text', [a1, a2, a3], [], first);
  assert.equal(first[0].kind, 'text');
  assert.equal(first[0].kind === 'text' ? first[0].startOffset : -1, 0);
  assert.equal(first[1].kind, 'activities');
  assert.equal(second[1].kind, 'activities');
  assert.strictEqual(
    first[1].kind === 'activities' ? first[1].activities : null,
    second[1].kind === 'activities' ? second[1].activities : null,
    'unchanged earlier activity segment keeps exact array identity'
  );
  assert.ok(sameActivityItems([a1, a2], [a1, a2]));
  assert.ok(!sameActivityItems([a1, a2], [a1, a3]));
}

if (process.env.WORK_LOG_PREVIEW) {
  const { readFile, writeFile } = await import('node:fs/promises');
  const indexCss = await readFile(new URL('../src/index.css', import.meta.url), 'utf8');
  const importedCss = await Promise.all(
    [...indexCss.matchAll(/@import\s+['"]([^'"]+)['"]\s*;/g)].map(([, rel]) =>
      readFile(new URL(rel, new URL('../src/index.css', import.meta.url)), 'utf8')
    )
  );
  const css = importedCss.length > 0 ? importedCss.join('\n') : indexCss;
  const { AgentActivityCard } = await import('../src/app/activity');
  const longTurn = renderToStaticMarkup(
    <div className="message agent agent-run done">
      <div className="agent-run-header"><span>Worked for 3m 55s</span></div>
      <p>Writing the change description and opening the change:</p>
      <AgentActivityCard activities={[notice, { ...command, id: 'c9', detail: "cat > /tmp/sidebar-v2-settle-narrow-chat.md <<'EOF' ## What and why" }]} runStatus="done" runRunning={false} />
      <p>Change opened. Landing it, as you asked:</p>
      <AgentActivityCard activities={[{ ...command, id: 'c10', detail: 'cd /Users/complexia/.durango/ws/durango/sidebar-v2-settle-narrow-chat && durango-code land chg_vmoebqx76nok7ypgv7fp 2>&1 | tail -4' }]} runStatus="done" runRunning={false} />
      <p>Merged. Now the desktop release. Checking the clone:</p>
      <AgentActivityCard activities={[read, read2, edit, { ...command, id: 'c11', exitCode: 1, status: 'error' }]} runStatus="done" runRunning={false} />
      <p>Writing release notes for 1.0.156 and starting the deploy in the background:</p>
      <AgentActivityCard activities={[read, { ...command, id: 'c12', status: 'running', detail: 'bun run deploy --bump patch --notes-file ~/.durango/release/notes-1.0.156.md' }]} runStatus="running" runRunning live />
    </div>
  );
  const agyLivePreview = renderToStaticMarkup(
    <div className="message agent agent-run running">
      <div className="agent-run-header"><span>Working for 20m 12s</span></div>
      <AgentActivityCard
        activities={[
          thoughtDone,
          ...Array.from({ length: 26 }, (_, i) => ({ ...command, id: `oc-${i}`, detail: `rg -n queue${i} chat/` })),
          ...Array.from({ length: 17 }, (_, i) => ({
            ...edit,
            id: `oe-${i}`,
            detail: `chat/andromedus/lib/f${i}.ts`,
            diff: { path: `chat/andromedus/lib/f${i}.ts`, additions: 5, deletions: 2 },
          })),
          ...Array.from({ length: 79 }, (_, i) => ({ ...read, id: `or-${i}`, detail: `chat/convex/r${i}.ts` })),
          { ...command, id: 'oc-fail', detail: 'bun test chat/convex/messages.test.ts', exitCode: 1, status: 'error' },
          { ...edit, id: 'live-e1', detail: 'chat/andromedus/components/chat/chat-composer.tsx', diff: { path: 'chat/andromedus/components/chat/chat-composer.tsx', additions: 18, deletions: 4 } },
          { ...edit, id: 'live-e2', detail: 'chat/andromedus/components/chat/chat-thread.tsx', diff: { path: 'chat/andromedus/components/chat/chat-thread.tsx', additions: 42, deletions: 11 } },
          { ...edit, id: 'live-e3', detail: 'chat/andromedus/lib/chat/follow-ups.ts', diff: { path: 'chat/andromedus/lib/chat/follow-ups.ts', additions: 9, deletions: 2 } },
          { ...command, id: 'live-c1', detail: 'bun test chat/andromedus/lib/chat/follow-ups.test.ts' },
          thoughtLive,
        ]}
        runStatus="running"
        runRunning
        live
      />
    </div>
  );
  await writeFile(
    process.env.WORK_LOG_PREVIEW,
    `<!doctype html><html class="dark"><head><style>${css}</style><style>body{background:#121212;padding:32px 64px;font-family:Inter,system-ui,sans-serif;color:#e5e5e5;font-size:15px}.message{max-width:820px}h3{margin:24px 0 8px;font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#777}</style></head><body><div class="chat-container"><h3>Live long tool-only run (Antigravity)</h3>${agyLivePreview}<h3>Finished &amp; short live turns</h3>${doneHtml}${longTurn}</div></body></html>`
  );
}

// --- Retroactive legacy call_mcp_tool + multiline brace commands + meta-tool polish --------
const legacyMcpReadThread = step('lm1', {
  type: 'command',
  kind: 'execute',
  title: 'MCP tool',
  input: JSON.stringify(
    {
      Arguments: { thread_id: 'thr-1', query: 'Review Andromedus Dev' },
      ServerName: 'orion',
      ToolName: 'read_thread',
    },
    null,
    2
  ),
});
const legacyMcpListNotes = step('lm2', {
  type: 'command',
  kind: 'execute',
  title: 'MCP tool',
  input: JSON.stringify({ Arguments: {}, ServerName: 'orion', ToolName: 'list_notes' }, null, 2),
});
const legacyMcpTruncated = step('lm3', {
  type: 'command',
  kind: 'execute',
  title: 'MCP tool',
  input: '{\n  "ServerName": "orion",\n  "ToolName": "create_note",\n  "Arguments": {\n    "content": "long text...\n…(2,000 characters hidden)…\n',
});
const legacyMcpFullyTruncated = step('lm4', {
  type: 'command',
  kind: 'execute',
  title: 'MCP tool',
  input: '{\n  "Arguments": {\n    "content": "very long text without trailing server name...\n…(4,000 characters hidden)…\n',
});

assert.deepEqual(activityLabel(legacyMcpReadThread), { text: 'Read thread · orion · Review Andromedus Dev' });
assert.equal(activityAction(legacyMcpReadThread), 'other', 'legacy call_mcp_tool is not classified as a shell command');
assert.deepEqual(activityLabel(legacyMcpListNotes), { text: 'List notes · orion' });
assert.deepEqual(activityLabel(legacyMcpTruncated), { text: 'Create note · orion' });
assert.equal(activityAction(legacyMcpTruncated), 'other');
assert.deepEqual(activityLabel(legacyMcpFullyTruncated), { text: 'MCP tool' });
assert.equal(activityAction(legacyMcpFullyTruncated), 'other');
assert.equal(
  summarizeActivities([legacyMcpReadThread, legacyMcpListNotes, legacyMcpTruncated, legacyMcpFullyTruncated]),
  'Used 4 tools',
  'legacy call_mcp_tool calls are counted as tools, not shell commands'
);

const legacyMcpHtml = renderToStaticMarkup(
  <AgentActivityCard activities={[legacyMcpReadThread]} runStatus="done" runRunning={false} />
);
assert.match(legacyMcpHtml, /Read thread · orion · Review Andromedus Dev/);
assert.doesNotMatch(legacyMcpHtml, /work-row-label code">\{</, 'never renders bare opening brace as command label');

// Multiline shell commands starting with braces, parens, comments, or shell boilerplate.
const braceCmd = step('mc1', {
  type: 'command',
  kind: 'execute',
  title: 'Command - { git status -s }',
  detail: '{\n  git status -s\n  git diff --stat\n}',
});
const parenCmd = step('mc2', {
  type: 'command',
  kind: 'execute',
  title: 'Command - ( cd code )',
  detail: '(\n  cd code\n  bun run typecheck\n)',
});
const boilerplateCmd = step('mc3', {
  type: 'command',
  kind: 'execute',
  title: 'Command - set -euo pipefail',
  detail: '#!/usr/bin/env bash\nset -euo pipefail\n# run lint\nbun run lint',
});
const summaryFallbackCmd = step('mc4', {
  type: 'command',
  kind: 'execute',
  title: 'Command - {',
  detail: '{\n  # setup only\n}',
  input: JSON.stringify({ CommandLine: '{\n  # setup only\n}', toolSummary: 'Run setup block' }, null, 2),
});
const jsonInputCmd = step('mc5', {
  type: 'command',
  kind: 'execute',
  title: 'Command',
  input: JSON.stringify({ CommandLine: 'bun run test:work-log', WaitMsBeforeAsync: 5000 }, null, 2),
});
const opaqueJsonCmd = step('mc6', {
  type: 'command',
  kind: 'execute',
  title: 'Command - Check build',
  input: JSON.stringify({ foo: 'bar' }, null, 2),
});

assert.deepEqual(activityLabel(braceCmd), { text: 'git status -s', code: true });
assert.deepEqual(activityLabel(parenCmd), { text: 'cd code', code: true });
assert.deepEqual(activityLabel(boilerplateCmd), { text: 'bun run lint', code: true });
assert.deepEqual(activityLabel(summaryFallbackCmd), { text: 'Run setup block' });
assert.deepEqual(activityLabel(jsonInputCmd), { text: 'bun run test:work-log', code: true });
assert.deepEqual(activityLabel(opaqueJsonCmd), { text: 'Check build', code: true });

// Retroactive bare Antigravity meta-tool summaries in saved transcripts.
assert.equal(
  activityLabel(step('mt1', { title: 'Task', input: JSON.stringify({ Action: 'status', TaskId: 't1' }, null, 2) })).text,
  'Task · status'
);
assert.equal(
  activityLabel(step('mt2', { title: 'Subagents', input: JSON.stringify({ Action: 'list' }, null, 2) })).text,
  'Subagents · list'
);
assert.equal(
  activityLabel(
    step('mt3', { title: 'Schedule', input: JSON.stringify({ DurationSeconds: 45, Prompt: 'Poll deploy' }, null, 2) })
  ).text,
  'Schedule · 45s · Poll deploy'
);
assert.equal(
  activityLabel(
    step('mt4', {
      title: 'Steps',
      input: JSON.stringify(
        {
          steps: [
            { title: 'Plan', status: 'done' },
            { title: 'Implement', status: 'in_progress' },
          ],
        },
        null,
        2
      ),
    })
  ).text,
  'Steps · Implement (1/2)'
);

// Review regression tests: ReDoS resistance, multi-option shopt, POSIX `[ -f ... ]` / brace commands in input,
// Grep/Find details starting with `[` or `{`, truncated MCP with nested `"command"`, and strict truncated-JSON matching.
{
  const { meaningfulCommandLine, parseLegacyAntigravityMcpInput, unwrapAntigravityMcpCall } = await import(
    '../src/shared/antigravity-tools.js'
  );

  // Linear-time boilerplate scanner: adversarial `set -o -o ... -o && echo hi` must not backtrack exponentially.
  const evilSetLine = `set ${'-o '.repeat(60)}&& echo done`;
  const startedAt = performance.now();
  assert.equal(meaningfulCommandLine(`${evilSetLine}\necho fallback`), evilSetLine);
  assert.ok(performance.now() - startedAt < 50, 'meaningfulCommandLine handles adversarial set -o chains in linear time');

  // Multi-option shopt boilerplate is skipped.
  assert.equal(meaningfulCommandLine('shopt -s globstar nullglob\nls **/*.ts'), 'ls **/*.ts');

  // POSIX test command `[ -f ... ]` and brace-grouped shell command stored only in `input` are preserved.
  const posixInputCmd = step('rx1', {
    type: 'command',
    kind: 'execute',
    title: 'Command',
    input: '[ -f package.json ] && bun test',
  });
  const braceInputCmd = step('rx2', {
    type: 'command',
    kind: 'execute',
    title: 'Command',
    input: '{\n  git status -s\n}',
  });
  assert.deepEqual(activityLabel(posixInputCmd), { text: '[ -f package.json ] && bun test', code: true });
  assert.deepEqual(activityLabel(braceInputCmd), { text: 'git status -s', code: true });

  // Grep regexes and Find globs starting with `[` or `{` are NOT suppressed as JSON.
  assert.equal(
    activityLabel(step('rx3', { kind: 'search', title: 'Grep - [TODO]', detail: '[TODO]' })).text,
    'Grep · [TODO]'
  );
  assert.equal(
    activityLabel(step('rx4', { kind: 'search', title: 'Find', detail: '{a,b}.ts' })).text,
    'Find · {a,b}.ts'
  );
  assert.equal(
    activityLabel(step('rx5', { title: 'Custom', detail: '{"opaque":1}' })).text,
    'Custom',
    'actual JSON object detail is still suppressed'
  );

  // Truncated call_mcp_tool whose nested Arguments contain `"command"` still unwraps cleanly.
  const nestedCmdTruncated = step('rx6', {
    type: 'command',
    kind: 'execute',
    title: 'MCP tool',
    input: '{\n  "ServerName": "ssh",\n  "ToolName": "run_remote",\n  "Arguments": {\n    "command": "uname -a",\n    "log": "…\n…(2,000 characters hidden)…\n',
  });
  assert.deepEqual(activityLabel(nestedCmdTruncated), { text: 'Run remote · ssh' });
  assert.equal(activityAction(nestedCmdTruncated), 'other');

  // Truncated non-MCP JSON with only `"server_name"` is NOT misclassified as MCP on an arbitrary command.
  const nonMcpTruncated = step('rx7', {
    type: 'command',
    kind: 'execute',
    title: 'Command - deploy',
    input: '{\n  "server_name": "staging",\n  "payload": "…\n…(1,000 characters hidden)…\n',
  });
  assert.equal(activityAction(nonMcpTruncated), 'command');
  assert.deepEqual(activityLabel(nonMcpTruncated), { text: 'deploy', code: true });
  assert.equal(parseLegacyAntigravityMcpInput(nonMcpTruncated.input), null);

  // Array Arguments in call_mcp_tool never violates the Record<string, unknown> | null contract.
  const arrayArgs = unwrapAntigravityMcpCall({
    toolName: 'call_mcp_tool',
    rawInput: { ServerName: 'orion', ToolName: 'list_notes', Arguments: ['unexpected'] },
  });
  assert.equal(arrayArgs?.arguments, null);
}

console.log('work log tests passed');

{
  const oldWindow = globalThis.window;
  const timers = new Map<number, () => void>();
  const delivered: string[] = [];
  try {
    Object.assign(globalThis, { window: {
      setTimeout: (deliver: () => void, delay: number) => { timers.set(delay, deliver); return delay; },
      clearTimeout: (id: number) => timers.delete(id),
    } });
    const chunks = new MessageChunkBuffer((_, id, text) => delivered.push(id + text),
      (thread) => thread === 'slow' ? 2_000_000 : 0, (thread) => thread !== 'slow');
    chunks.push('slow', 'a', '1');
    chunks.push('fast', 'b', '2');
    chunks.push('fast', 'b', '3');
    const late = timers.get(1500)!;
    timers.get(60)!();
    assert.deepEqual(delivered, ['b23']);
    chunks.flushAll();
    late();
    assert.deepEqual(delivered, ['b23', 'a1']);
    assert.equal(timers.size, 0);
  } finally {
    Object.assign(globalThis, { window: oldWindow });
  }
}
