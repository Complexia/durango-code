import assert from 'node:assert/strict';
import {
  AGENT_TAB_IDLE_CLOSE_MS,
  AGENT_TAB_UNVIEWED_CLOSE_MS,
  USER_OWNER,
  getTabAutoCloseDecision,
} from '../src/main/browser/policy.js';

const MIN = 60_000;

assert.equal(AGENT_TAB_IDLE_CLOSE_MS, 15 * MIN, 'regular idle close defaults to 15 minutes');
assert.equal(AGENT_TAB_UNVIEWED_CLOSE_MS, 2 * MIN, 'unviewed/finished idle close defaults to 2 minutes');

const makeTab = (overrides = {}) => ({
  ownerKey: 'thread-a',
  openedBy: 'agent',
  controller: 'agent',
  visible: false,
  lastUsedAt: 1_000_000,
  lastViewedAt: 0,
  previewedAt: 0,
  finishedAt: 0,
  humanInputUntil: 0,
  pendingDownload: null,
  activeDownloads: new Set(),
  awakeUses: 0,
  agentBusy: 0,
  queuedMutatingCount: 0,
  ...overrides,
});

// 1. User-owned, user-opened, user-controlled, and actively visible tabs are always exempt.
{
  const longLater = 1_000_000 + 60 * MIN;
  assert.deepEqual(
    getTabAutoCloseDecision(makeTab({ ownerKey: USER_OWNER, finishedAt: 1_000_000 }), { now: longLater }),
    { action: 'exempt' }
  );
  assert.deepEqual(
    getTabAutoCloseDecision(makeTab({ openedBy: 'user', finishedAt: 1_000_000 }), { now: longLater }),
    { action: 'exempt' }
  );
  assert.deepEqual(
    getTabAutoCloseDecision(makeTab({ controller: 'user', finishedAt: 1_000_000 }), { now: longLater }),
    { action: 'exempt' }
  );
  assert.deepEqual(
    getTabAutoCloseDecision(makeTab({ visible: true, finishedAt: 1_000_000 }), { now: longLater }),
    { action: 'exempt' },
    'actively viewed tab must never auto-close even after thread finish and long idle'
  );
}

// 2. Turn finish while hidden: stays open during the 2-minute window, then closes at 2 minutes.
{
  const t0 = 1_000_000;
  const tab = makeTab({ lastUsedAt: t0, finishedAt: t0 + 10_000 });
  // Right when finished: waits full 2 minutes from finishedAt.
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 10_000 }), {
    action: 'defer',
    delayMs: 2 * MIN,
  });
  // Midway through the 2-minute window: still open.
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 10_000 + 90_000 }), {
    action: 'defer',
    delayMs: 30_000,
  });
  // 1 ms before 2 minutes: still open.
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 10_000 + 2 * MIN - 1 }), {
    action: 'defer',
    delayMs: 1,
  });
  // Exactly at 2 minutes: closes.
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 10_000 + 2 * MIN }), {
    action: 'close',
    closedAfterMs: 2 * MIN,
  });
}

// 3. Turn finish long after last browser use: does NOT close immediately; waits 2 minutes from finish.
{
  const t0 = 1_000_000;
  const finishAt = t0 + 10 * MIN;
  const tab = makeTab({ lastUsedAt: t0, finishedAt: finishAt });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: finishAt }), {
    action: 'defer',
    delayMs: 2 * MIN,
  });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: finishAt + 2 * MIN }), {
    action: 'close',
    closedAfterMs: 2 * MIN,
  });
}

// 4. Tab viewed during the 2-minute window, then hidden: never closes while viewed,
//    and waits a full 2 minutes after hiding before closing.
{
  const t0 = 1_000_000;
  const finishAt = t0 + 10_000;
  const viewedStart = finishAt + 60_000;
  const hiddenAt = viewedStart + 30_000;

  // While visible (even past original finishAt + 2 min): exempt.
  const whileVisible = makeTab({
    lastUsedAt: t0,
    finishedAt: finishAt,
    visible: true,
    lastViewedAt: viewedStart,
  });
  assert.deepEqual(getTabAutoCloseDecision(whileVisible, { now: finishAt + 10 * MIN }), {
    action: 'exempt',
  });

  // Immediately after hiding: waits a fresh 2 minutes from hiddenAt.
  const afterHide = makeTab({
    lastUsedAt: t0,
    finishedAt: finishAt,
    visible: false,
    lastViewedAt: hiddenAt,
  });
  assert.deepEqual(getTabAutoCloseDecision(afterHide, { now: hiddenAt }), {
    action: 'defer',
    delayMs: 2 * MIN,
  });
  // At original finishAt + 2 min (only 30s after hiding): still open!
  assert.deepEqual(getTabAutoCloseDecision(afterHide, { now: finishAt + 2 * MIN }), {
    action: 'defer',
    delayMs: 90_000,
  });
  // 1 ms before hiddenAt + 2 min: still open.
  assert.deepEqual(getTabAutoCloseDecision(afterHide, { now: hiddenAt + 2 * MIN - 1 }), {
    action: 'defer',
    delayMs: 1,
  });
  // At hiddenAt + 2 min: closes.
  assert.deepEqual(getTabAutoCloseDecision(afterHide, { now: hiddenAt + 2 * MIN }), {
    action: 'close',
    closedAfterMs: 2 * MIN,
  });
}

// 5. Regular idle close (unfinished thread) respects the 2-minute unviewed floor
//    after the user stops looking at a tab near the 15-minute mark.
{
  const t0 = 1_000_000;
  const hiddenAt = t0 + 14 * MIN + 55_000;
  const tab = makeTab({ lastUsedAt: t0, lastViewedAt: hiddenAt });
  // At 15 minutes (only 5s since user stopped viewing): must NOT close!
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 15 * MIN }), {
    action: 'defer',
    delayMs: 2 * MIN - 5_000,
  });
  // At hiddenAt + 2 min: closes.
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: hiddenAt + 2 * MIN }), {
    action: 'close',
    closedAfterMs: 15 * MIN,
  });
}

// 6. Corner preview (previewedAt) keeps the tab open while active and for a full
//    2 minutes after the last preview capture.
{
  const t0 = 1_000_000;
  const previewAt = t0 + 60_000;
  const tab = makeTab({
    lastUsedAt: t0,
    finishedAt: t0,
    previewedAt: previewAt,
    lastViewedAt: previewAt,
  });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: previewAt + 5_000 }), {
    action: 'defer',
    delayMs: 2 * MIN - 5_000,
  });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: previewAt + 2 * MIN - 1 }), {
    action: 'defer',
    delayMs: 1,
  });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: previewAt + 2 * MIN }), {
    action: 'close',
    closedAfterMs: 2 * MIN,
  });
}

// 7. Active work (downloads, awakeUses, agentBusy, queuedMutatingCount, human input)
//    defers auto-closing even when deadlines have elapsed.
{
  const t0 = 1_000_000;
  const later = t0 + 30 * MIN;
  for (const [label, patch] of [
    ['pendingDownload', { pendingDownload: { id: 'd1' } }],
    ['activeDownloads', { activeDownloads: new Set([{}]) }],
    ['awakeUses', { awakeUses: 1 }],
    ['agentBusy', { agentBusy: 1 }],
    ['queuedMutatingCount', { queuedMutatingCount: 1 }],
    ['humanInputUntil', { humanInputUntil: later + 500 }],
  ]) {
    const decision = getTabAutoCloseDecision(
      makeTab({ lastUsedAt: t0, finishedAt: t0, ...patch }),
      { now: later }
    );
    assert.equal(decision.action, 'defer', `${label} must defer auto-close`);
    assert.ok(decision.delayMs >= 2 * MIN, `${label} defers by at least unviewedCloseMs`);
  }
}

// 8. Resuming agent work clears finishedAt and returns to the 15-minute idle window.
{
  const t0 = 1_000_000;
  const tab = makeTab({ lastUsedAt: t0, finishedAt: 0 });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 2 * MIN }), {
    action: 'defer',
    delayMs: 13 * MIN,
  });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0 + 15 * MIN }), {
    action: 'close',
    closedAfterMs: 15 * MIN,
  });
}

// 9. Smaller custom idleCloseMs scales default unviewedCloseMs cleanly.
{
  const t0 = 1_000_000;
  const tab = makeTab({ lastUsedAt: t0, finishedAt: t0 });
  assert.deepEqual(getTabAutoCloseDecision(tab, { now: t0, idleCloseMs: 2_500, previewSeenMs: 1_000 }), {
    action: 'defer',
    delayMs: 2_500,
  });
  assert.deepEqual(
    getTabAutoCloseDecision(tab, { now: t0 + 2_500, idleCloseMs: 2_500, previewSeenMs: 1_000 }),
    { action: 'close', closedAfterMs: 2_500 }
  );
}

console.log('browser tab auto-close policy: ok');
