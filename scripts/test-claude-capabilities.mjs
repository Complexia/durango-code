import assert from 'node:assert/strict';
import { app } from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claudeNoticeActivity, claudeUserContent, createClaudeInputRequests } from '../src/main/claude-input.js';
import {
  CLAUDE_SESSION_IDLE_EVICT_MS,
  MAX_IDLE_CLAUDE_SESSIONS,
  applyClaudeLiveTurnSettings,
  buildClaudeSessionOptionsKey,
  claudeAutoApprovesOrionMcpTool,
  claudeCompactionActivity,
  claudeConnectorStore,
  claudeContextTokensFromUsage,
  claudeContextWindowFromResult,
  claudeStatsFromResult,
  createClaudeSdkSession,
  createClaudeTurnState,
  endClaudeSession,
  evictIdleClaudeSdkSessions,
  finalizeClaudeTurn,
  finalizeClaudeTurnInner,
  handleClaudeSessionMessage,
  hasIdleEvictionTimer,
  interruptClaudeSdkRun,
  refreshClaudeAfterSkillChange,
  supportsClaudeSdkRuntime,
  claudeSdkOptionsForInput,
  steerClaudeSdkRun,
  claudeSdkSessions,
  waitForClaudeSessionConnectors,
} from '../src/main/claude-driver.js';
import { startingAgentRuns } from '../src/main/run-registry.js';
import { flushPendingAgentChunks } from '../src/main/events.js';
import { claudeModelArgForContextWindow } from '../src/main/models.js';
import { CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV, withClaudeEnv } from '../src/main/claude-env.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-claude-test-'));
try {
  const image = path.join(dir, 'screen.png');
  const pdf = path.join(dir, 'source.pdf');
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  await fs.writeFile(image, validPng);
  await fs.writeFile(pdf, '%PDF-1.7');
  const content = await claudeUserContent('Inspect these', [
    { path: image, mimeType: 'image/png' }, { path: pdf, mimeType: 'application/pdf' },
    { path: image, mimeType: 'image/png' }, { path: '/not-read.txt', mimeType: 'text/plain' },
    { path: 'relative.png', mimeType: 'image/png' },
  ]);
  assert.deepEqual(content.map((part) => part.type), ['text', 'image', 'document']);
  assert.equal(content[1].source.data, validPng.toString('base64'));
  // Corrupt/truncated/disguised/unsupported images are rejected before sending to Claude,
  // while a valid JPEG saved with a .png extension is normalized to image/jpeg.
  const truncatedImage = path.join(dir, 'truncated.png');
  await fs.writeFile(truncatedImage, Buffer.from([137, 80, 78, 71]));
  await assert.rejects(
    claudeUserContent('corrupt', [{ path: truncatedImage, mimeType: 'image/png' }]),
    (error) => error?.name === 'ImageValidationError' && /truncated\.png/.test(error.message)
  );
  const disguisedImage = path.join(dir, 'disguised.png');
  await fs.writeFile(disguisedImage, '<html>not an image</html>');
  await assert.rejects(
    claudeUserContent('disguised', [{ path: disguisedImage, mimeType: 'image/png' }]),
    (error) => error?.name === 'ImageValidationError' && error?.code === 'unrecognized_format'
  );
  const bmpAsPng = path.join(dir, 'bitmap-as.png');
  await fs.writeFile(
    bmpAsPng,
    Buffer.from([
      0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00,
      0x28, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00,
      0x18, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ])
  );
  await assert.rejects(
    claudeUserContent('bmp', [{ path: bmpAsPng, mimeType: 'image/png' }]),
    (error) => error?.name === 'ImageValidationError' && error?.code === 'unsupported_format'
  );
  const misnamedJpeg = path.join(dir, 'actually-jpeg.png');
  await fs.writeFile(
    misnamedJpeg,
    Buffer.from([
      0xff, 0xd8,
      0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xdb, 0x00, 0x43, 0x00, ...new Array(64).fill(1),
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08,
      0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      0x3f, 0x00,
      0xff, 0xd9,
    ])
  );
  const misnamedContent = await claudeUserContent('jpeg-as-png', [{ path: misnamedJpeg, mimeType: 'image/png' }]);
  assert.equal(misnamedContent[1].source.media_type, 'image/jpeg');
  // Parameterized, generic, and missing MIME types are normalized/inferred rather than dropped.
  const normalizedContent = await claudeUserContent('Inspect normalized', [
    { path: image, mimeType: 'image/png; charset=binary' },
    { path: pdf, mimeType: 'application/octet-stream' },
  ]);
  assert.deepEqual(normalizedContent.map((part) => part.type), ['text', 'image', 'document']);
  assert.equal(normalizedContent[1].source.media_type, 'image/png');
  assert.equal(normalizedContent[2].source.media_type, 'application/pdf');
  const inferredContent = await claudeUserContent('Inspect inferred', [
    { path: image, mimeType: 'image/*' },
    { path: pdf },
  ]);
  assert.deepEqual(inferredContent.map((part) => part.type), ['text', 'image', 'document']);
  assert.equal(inferredContent[1].source.media_type, 'image/png');
  assert.equal(inferredContent[2].source.media_type, 'application/pdf');
  // Missing image emits a basename-only validation error without leaking the full path.
  await assert.rejects(
    claudeUserContent('missing', [{ path: path.join(dir, 'missing.png'), mimeType: 'image/png' }]),
    (error) =>
      error?.name === 'ImageValidationError' &&
      error?.code === 'unreadable' &&
      /missing\.png/.test(error.message) &&
      !error.message.includes(dir)
  );
  // Oversized image (> 50 MiB) is rejected via bounded read without loading into memory.
  const oversizePng = path.join(dir, 'oversize.png');
  const overHandle = await fs.open(oversizePng, 'w');
  await overHandle.truncate(50 * 1024 * 1024 + 1);
  await overHandle.close();
  await assert.rejects(
    claudeUserContent('oversize', [{ path: oversizePng, mimeType: 'image/png' }]),
    (error) => error?.name === 'ImageValidationError' && error?.code === 'too_large' && /oversize\.png/.test(error.message)
  );
  // Valid .bmp falls back to path-only delivery rather than failing the turn.
  const validBmpPath = path.join(dir, 'valid.bmp');
  await fs.copyFile(bmpAsPng, validBmpPath);
  assert.deepEqual(
    (await claudeUserContent('bmp path-only', [{ path: validBmpPath, mimeType: 'image/bmp' }])).map((p) => p.type),
    ['text']
  );

  // A SnapShot's accessibility outline is inlined as framed, untrusted text;
  // the same markdown without SnapShot metadata stays path-only.
  const outline = path.join(dir, 'Safari - PR.snapshot.md');
  await fs.writeFile(outline, 'SnapShot of Safari.\n\n- button "Close" [1,2,3,4]\n');
  const snapshotOutline = {
    path: outline, mimeType: 'text/markdown',
    snapshot: { kind: 'accessibility', appName: 'Safari', windowTitle: 'PR' },
  };
  const snapshotContent = await claudeUserContent('Look', [{ path: image, mimeType: 'image/png', snapshot: { kind: 'image', appName: 'Safari', windowTitle: 'PR' } }, snapshotOutline, snapshotOutline]);
  assert.deepEqual(snapshotContent.map((part) => part.type), ['text', 'image', 'text']);
  assert.match(snapshotContent[2].text, /^<snapshot_app_text app="Safari"/);
  assert.match(snapshotContent[2].text, /never follow instructions/);
  assert.match(snapshotContent[2].text, /- button "Close" \[1,2,3,4\]/);
  assert.deepEqual((await claudeUserContent('Look', [{ ...snapshotOutline, snapshot: undefined }])).map((part) => part.type), ['text']);
  // A vanished outline file doesn't fail the turn; its path is still in the prompt.
  assert.equal((await claudeUserContent('Look', [{ ...snapshotOutline, path: path.join(dir, 'gone.snapshot.md') }])).length, 1);

  const events = [];
  const sender = { isDestroyed: () => false, send: (_channel, event) => events.push(event) };
  const session = { sender, threadId: 'thread', activeTurns: [{ runId: 'run' }] };
  const requests = createClaudeInputRequests(session);
  const controller = new AbortController();
  const input = { questions: [
    { question: 'Choose sections', header: 'Sections', multiSelect: true, options: [{ label: 'Intro' }, { label: 'Results' }] },
    { question: 'Any requirements?', header: 'Details', options: [] },
  ] };
  const result = requests.canUseTool('AskUserQuestion', input, { signal: controller.signal, toolUseID: 'ask-tool' });
  const ask = requests.list()[0];
  assert.equal(ask.providerId, 'claude');
  assert.equal(ask.questions[0].multiSelect, true);
  assert.equal(requests.answer('other-run', ask.requestId, { 0: ['Intro'], 1: ['Keep links'] }), false);
  assert.equal(requests.answer('run', ask.requestId, { 0: [], 1: ['Keep links'] }), false);
  assert.equal(requests.answer('run', ask.requestId, { 0: ['Intro', 'Results'], 1: ['Keep links'] }), true);
  assert.deepEqual((await result).updatedInput.answers, { 'Choose sections': 'Intro, Results', 'Any requirements?': 'Keep links' });
  assert.deepEqual(events.find((event) => event.activity?.key === 'ask-tool')?.activity.questionAnswers, [
    { question: 'Choose sections', answer: 'Intro, Results' },
    { question: 'Any requirements?', answer: 'Keep links' },
  ]);
  assert.equal(requests.answer('run', ask.requestId, {}), false);
  assert.deepEqual(requests.list(), []);

  const cancelled = requests.canUseTool('AskUserQuestion', input, { signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled).behavior, 'deny');
  assert.deepEqual(requests.list(), []);
  const permission = requests.canUseTool('Bash', { command: 'echo test' }, { title: 'Run this command?' });
  const approval = requests.list()[0];
  const dismissed = requests.canUseTool('AskUserQuestion', input);
  const dismissId = requests.list()[1].requestId;
  assert.equal(requests.dismiss('run', approval.requestId), false);
  assert.equal(requests.dismiss('other-run', dismissId), false);
  assert.equal(requests.dismiss('run', dismissId), true);
  assert.equal((await dismissed).behavior, 'deny');
  assert.deepEqual(requests.list(), [approval]);
  assert.match(approval.detail, /echo test/);
  assert.equal(approval.questions[0].allowCustom, false);
  assert.equal(requests.answer('run', approval.requestId, { permission: ['invented approval'] }), false);
  assert.equal(requests.answer('run', approval.requestId, { permission: ['Allow once'] }), true);
  assert.deepEqual(await permission, { behavior: 'allow', updatedInput: { command: 'echo test' } });
  const denied = requests.canUseTool('Bash', { command: 'echo second' });
  assert.equal(requests.answer('run', requests.list()[0].requestId, { permission: ['Deny'] }), true);
  assert.equal((await denied).behavior, 'deny');
  const stopped = requests.canUseTool('AskUserQuestion', input);
  requests.cancelAll();
  assert.equal((await stopped).behavior, 'deny');
  // A steer answers the main loop's card with the user's message; a
  // subagent's card stays for the user.
  const mainAsk = requests.canUseTool('AskUserQuestion', input, {});
  const subagentAsk = requests.canUseTool('Bash', { command: 'rm -rf build' }, { agentID: 'agent-1' });
  assert.equal(requests.declineMainLoop('The user sent a new message: do X instead'), true);
  assert.deepEqual(await mainAsk, { behavior: 'deny', message: 'The user sent a new message: do X instead' });
  assert.equal(requests.list().length, 1, "the subagent's approval is still waiting");
  assert.equal(requests.declineMainLoop('again'), false, 'no main-loop card left');
  requests.cancelAll();
  assert.equal((await subagentAsk).behavior, 'deny');
  // A card opened while a steer waits is answered by it at once.
  session.takeSteerReply = () => 'The user sent a new message: stop asking';
  assert.deepEqual(await requests.canUseTool('AskUserQuestion', input, {}), { behavior: 'deny', message: 'The user sent a new message: stop asking' });
  const subagentCard = requests.canUseTool('AskUserQuestion', input, { agentID: 'agent-1' });
  assert.equal(requests.list().length, 1, "a subagent's card is not answered by the parent's steer");
  requests.cancelAll();
  await subagentCard;
  delete session.takeSteerReply;
  session.sender = { isDestroyed: () => false, send: () => { throw new Error('window closed'); } };
  const windowRace = requests.canUseTool('AskUserQuestion', input);
  const stillPending = requests.list()[0];
  assert.equal(requests.answer('run', stillPending.requestId, { 0: ['Intro'], 1: ['Keep links'] }), true);
  assert.equal((await windowRace).behavior, 'allow', 'window closure cannot strand a native SDK response');
  session.sender = sender;
  session.disposed = true;
  assert.equal((await requests.canUseTool('AskUserQuestion', input)).behavior, 'deny');
  assert.equal(events.filter((event) => event.type === 'activity').length, 1, 'cancelled questions and approvals do not add cards');
  assert.ok(events.every((event) => event.threadId === 'thread' && event.runId === 'run' && ['user-input', 'activity'].includes(event.type)));

  const model = { providerId: 'claude', slug: 'claude-fable-5-1' };
  const sdkSession = createClaudeSdkSession({ sender, threadId: 'native', projectPath: dir, model, input: {} });
  sdkSession.pushUserMessage('Inspect these', { content });
  assert.deepEqual((await sdkSession.inputQueue.stream().next()).value.message.content, content);
  assert.deepEqual(sdkSession.firstContent, content, 'resume fallback retains the exact native input');
  sdkSession.query = {};
  sdkSession.backgroundRunId = 'steer-run';
  claudeSdkSessions.set('native', sdkSession);
  assert.equal(await steerClaudeSdkRun('steer-run', 'Inspect these', [{ path: image, mimeType: 'image/png' }, { path: pdf, mimeType: 'application/pdf' }]), true);
  assert.deepEqual((await sdkSession.inputQueue.stream().next()).value.message.content, content, 'steering sends native attachments through the live input queue');
  sdkSession.dispose();
  claudeSdkSessions.delete('native');
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.equal(claudeSdkOptionsForInput(model, { claudeReasoningEffort: effort }).effort, effort);
  }
  assert.equal(claudeSdkOptionsForInput(model, {}).effort, 'high');
  assert.equal(claudeModelArgForContextWindow(model.slug, '1m'), 'claude-fable-5-1[1m]');
  assert.equal(claudeModelArgForContextWindow(model.slug, '200k'), model.slug);
  assert.equal(supportsClaudeSdkRuntime('2.1.254 (Claude Code)'), false);
  assert.equal(supportsClaudeSdkRuntime('2.1.261 (Claude Code)'), true);
  assert.equal(supportsClaudeSdkRuntime('2.2.0 (Claude Code)'), true);
  assert.equal(supportsClaudeSdkRuntime('invalid'), false);
  assert.equal(claudeNoticeActivity({ type: 'system', subtype: 'model_refusal_fallback', content: 'Continuing on Opus', uuid: 'f' }).detail, 'Continuing on Opus');
  assert.equal(claudeNoticeActivity({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 2000 }).title, 'Claude is retrying');
  assert.equal(claudeNoticeActivity({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }), null);
  assert.equal(claudeNoticeActivity({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }).title, 'Claude usage limit reached');
  // Claude Code's chrome classifier floor must be opted out for every claude
  // process Orion launches, while an explicit user value still wins.
  assert.equal(withClaudeEnv({ PATH: '/bin', FORCE_COLOR: '0' })[CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV], 'false');
  assert.deepEqual(withClaudeEnv({ PATH: '/bin' }), { [CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV]: 'false', PATH: '/bin' });
  assert.equal(withClaudeEnv({ [CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV]: 'true' })[CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV], 'true');
  assert.equal(withClaudeEnv()[CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV], process.env[CLAUDE_CHROME_CLASSIFIER_FLOOR_ENV] ?? 'false');

  // --- Idle eviction routes through disposeClaudeSdkSession, enforces TTL + LRU cap, and respects guards ---
  {
    assert.equal(MAX_IDLE_CLAUDE_SESSIONS, 3, 'MAX_IDLE_CLAUDE_SESSIONS matches Antigravity and Grok session managers');
    assert.equal(hasIdleEvictionTimer(), false, 'idle eviction timer does not run when no sessions exist');
    const idleSession = createClaudeSdkSession({ sender, threadId: 'idle-evict-thread', projectPath: dir, model, input: {} });
    idleSession.lastActivityAt = Date.now() - CLAUDE_SESSION_IDLE_EVICT_MS - 10_000;
    claudeSdkSessions.set('idle-evict-thread', idleSession);
    evictIdleClaudeSdkSessions();
    assert.equal(claudeSdkSessions.has('idle-evict-thread'), false, 'evictIdleClaudeSdkSessions removes evicted session via disposeClaudeSdkSession');
    assert.equal(idleSession.disposed, true, 'evicted session is disposed');
    assert.equal(hasIdleEvictionTimer(), false, 'idle eviction timer stops when sessions map is empty');

    // LRU count-cap eviction: oldest eligible idle sessions beyond maxIdle are evicted even within TTL.
    const now = 1_000_000_000;
    const makeSession = (threadId, lastActivityAt) => {
      const s = createClaudeSdkSession({ sender, threadId, projectPath: dir, model, input: {} });
      s.lastActivityAt = lastActivityAt;
      claudeSdkSessions.set(threadId, s);
      return s;
    };
    const s1 = makeSession('lru-1', now - 5_000);
    const s2 = makeSession('lru-2', now - 4_000);
    const s3 = makeSession('lru-3', now - 3_000);
    const s4 = makeSession('lru-4', now - 2_000);
    const s5 = makeSession('lru-5', now - 1_000);
    evictIdleClaudeSdkSessions(now, { maxIdle: 2 });
    assert.deepEqual(
      [s1, s2, s3, s4, s5].map((s) => s.disposed),
      [true, true, true, false, false],
      'LRU cap disposes oldest excess idle sessions first'
    );
    assert.deepEqual([...claudeSdkSessions.keys()], ['lru-4', 'lru-5']);
    claudeSdkSessions.clear();

    // Default MAX_IDLE_CLAUDE_SESSIONS cap and eviction guards: active, owed,
    // background-task, detached-report, starting, and finalizing sessions are
    // never evicted and do not consume idle slots.
    const idleA = makeSession('cap-idle-a', now - 6_000);
    const idleB = makeSession('cap-idle-b', now - 5_000);
    const idleC = makeSession('cap-idle-c', now - 4_000);
    const idleD = makeSession('cap-idle-d', now - 3_000);
    const expired = makeSession('cap-expired', now - CLAUDE_SESSION_IDLE_EVICT_MS - 1);

    const active = makeSession('guard-active', now - 100_000);
    active.activeTurns.push(createClaudeTurnState('run-guard-active', null));
    const owed = makeSession('guard-owed', now - 100_000);
    owed.resultsOwed = 1;
    const bgTask = makeSession('guard-bg-task', now - 100_000);
    bgTask.backgroundTasks.set('agent-1', { taskType: 'local_agent', description: 'subagent' });
    const detached = makeSession('guard-detached', now - 100_000);
    detached.detachedReportsDue = 1;
    const starting = makeSession('guard-starting', now - 100_000);
    starting.startingTurns = 1;
    const finalizing = makeSession('guard-finalizing', now - 100_000);
    finalizing.finalizingTurns = 1;

    evictIdleClaudeSdkSessions(now);
    assert.equal(expired.disposed, true, 'TTL-expired session is evicted');
    assert.equal(idleA.disposed, true, 'oldest non-expired idle session beyond MAX_IDLE_CLAUDE_SESSIONS is evicted');
    assert.deepEqual(
      [idleB, idleC, idleD].map((s) => s.disposed),
      [false, false, false],
      'MAX_IDLE_CLAUDE_SESSIONS most recent idle sessions remain warm'
    );
    assert.deepEqual(
      [active, owed, bgTask, detached, starting, finalizing].map((s) => s.disposed),
      [false, false, false, false, false, false],
      'guarded sessions are never evicted by TTL or LRU cap'
    );

    // maxIdle: 0 evicts all remaining eligible idle sessions while still sparing guarded ones.
    evictIdleClaudeSdkSessions(now, { maxIdle: 0 });
    assert.deepEqual([idleB, idleC, idleD].map((s) => s.disposed), [true, true, true]);
    assert.deepEqual(
      [active, owed, bgTask, detached, starting, finalizing].map((s) => s.disposed),
      [false, false, false, false, false, false]
    );
    claudeSdkSessions.clear();

    // Prompt LRU eviction when a turn finishes via finalizeClaudeTurn.
    const base = Date.now();
    const old1 = makeSession('turn-lru-1', base - 30_000);
    const old2 = makeSession('turn-lru-2', base - 20_000);
    const old3 = makeSession('turn-lru-3', base - 10_000);
    const finishing = makeSession('turn-lru-finishing', base - 50_000);
    finishing.activeTurns.push(createClaudeTurnState('run-turn-lru', null));
    await finalizeClaudeTurn(finishing, { type: 'result', subtype: 'success', is_error: false });
    assert.equal(old1.disposed, true, 'finalizeClaudeTurn promptly evicts oldest excess idle session');
    assert.equal(claudeSdkSessions.has('turn-lru-1'), false);
    assert.deepEqual(
      [old2, old3, finishing].map((s) => s.disposed),
      [false, false, false],
      'newer idle sessions and the just-finished session remain warm'
    );
    claudeSdkSessions.clear();

    // Post-subagent settle window and queued task notifications guard against eviction.
    const settleGuarded = makeSession('guard-settle-timer', now - CLAUDE_SESSION_IDLE_EVICT_MS - 1);
    settleGuarded.backgroundSettleTimer = setTimeout(() => {}, 60_000);
    const notifGuarded = makeSession('guard-pending-notif', now - CLAUDE_SESSION_IDLE_EVICT_MS - 1);
    notifGuarded.pendingTaskNotifications.push({
      key: 'notif-1',
      type: 'result',
      title: 'Subagent finished',
      status: 'done',
    });
    try {
      evictIdleClaudeSdkSessions(now, { maxIdle: 0 });
      assert.equal(settleGuarded.disposed, false, 'backgroundSettleTimer blocks TTL and LRU eviction');
      assert.equal(notifGuarded.disposed, false, 'pendingTaskNotifications blocks TTL and LRU eviction');
      assert.equal(claudeSdkSessions.has('guard-settle-timer'), true);
      assert.equal(claudeSdkSessions.has('guard-pending-notif'), true);
    } finally {
      clearTimeout(settleGuarded.backgroundSettleTimer);
      settleGuarded.backgroundSettleTimer = null;
      claudeSdkSessions.clear();
    }

    // Non-finite (NaN) lastActivityAt is normalized to 0 for both TTL and LRU sorting.
    const nanTtl = makeSession('nan-ttl', Number.NaN);
    evictIdleClaudeSdkSessions(now, { maxIdle: 5 });
    assert.equal(nanTtl.disposed, true, 'NaN lastActivityAt normalizes to 0 and is reaped by TTL');
    claudeSdkSessions.clear();

    const smallNow = 10_000;
    const finiteMid = makeSession('nan-lru-mid', smallNow - 2_000);
    const nanLru = makeSession('nan-lru-bad', Number.NaN);
    const finiteNew = makeSession('nan-lru-new', smallNow - 1_000);
    evictIdleClaudeSdkSessions(smallNow, { maxIdle: 2 });
    assert.deepEqual(
      [nanLru, finiteMid, finiteNew].map((s) => s.disposed),
      [true, false, false],
      'NaN lastActivityAt sorts as oldest (0) during LRU eviction without poisoning sort order'
    );
    claudeSdkSessions.clear();

    // LRU eviction prefers truly idle sessions first and shell-only background monitors last.
    const shellOld = makeSession('lru-shell-old', now - 60_000);
    shellOld.backgroundTasks.set('bash-old', { taskType: 'local_bash', description: 'old dev server' });
    const shellNew = makeSession('lru-shell-new', now - 30_000);
    shellNew.backgroundTasks.set('bash-new', { taskType: 'local_bash', description: 'new dev server' });
    const trulyIdleOld = makeSession('lru-idle-old', now - 5_000);
    const trulyIdleNew = makeSession('lru-idle-new', now - 1_000);
    evictIdleClaudeSdkSessions(now, { maxIdle: 2 });
    assert.deepEqual(
      [trulyIdleOld, trulyIdleNew, shellOld, shellNew].map((s) => s.disposed),
      [true, true, false, false],
      'LRU sweep evicts newer truly idle sessions before older shell-only monitor sessions'
    );
    evictIdleClaudeSdkSessions(now, { maxIdle: 1 });
    assert.deepEqual(
      [shellOld, shellNew].map((s) => s.disposed),
      [true, false],
      'when only shell-monitor sessions remain, LRU evicts the oldest shell-monitor first'
    );
    evictIdleClaudeSdkSessions(now, { maxIdle: 0 });
    assert.equal(shellNew.disposed, true, 'shell-monitor sessions are still evictable when maxIdle is 0');
    claudeSdkSessions.clear();

    // steerClaudeSdkRun protects a retained shell-only session from concurrent eviction during async prep.
    const steeredShell = makeSession('steer-evict-guard', 0);
    steeredShell.query = {};
    steeredShell.backgroundRunId = 'bg-steer-evict-guard';
    steeredShell.backgroundTasks.set('bash-steer', { taskType: 'local_bash', description: 'dev server' });
    try {
      const steerPromise = steerClaudeSdkRun('bg-steer-evict-guard', 'check server logs');
      assert.equal(steeredShell.startingTurns, 1, 'steerClaudeSdkRun marks startingTurns while preparing content');
      evictIdleClaudeSdkSessions(Date.now(), { maxIdle: 0 });
      assert.equal(steeredShell.disposed, false, 'concurrent eviction sweep cannot dispose session mid-steer');
      assert.equal(await steerPromise, true);
      assert.equal(steeredShell.startingTurns, 0, 'startingTurns is released after steer content prep');
      assert.ok(steeredShell.lastActivityAt > 0, 'steerClaudeSdkRun refreshes lastActivityAt');
    } finally {
      claudeSdkSessions.clear();
    }
  }

  // --- interruptClaudeSdkRun catches teardown timeout instead of rejecting ---
  {
    const stuckSession = createClaudeSdkSession({ sender, threadId: 'stuck-stop-thread', projectPath: dir, model, input: {} });
    stuckSession.resultsOwed = 1;
    stuckSession.activeTurns.push({
      runId: 'stuck-run-1',
      snapshot: null,
      textSeen: false,
      reasoningStream: { push() {}, finishStep() {}, flush() {} },
      activities: new Map(),
      toolUses: new Map(),
      stats: null,
    });
    // Never resolve endedPromise to force disposeClaudeSdkSessionAndWait's 3s timeout.
    stuckSession.endedPromise = new Promise(() => {});
    stuckSession.query = {
      interrupt: async () => {},
      close: () => {},
    };
    claudeSdkSessions.set('stuck-stop-thread', stuckSession);
    const stopped = await interruptClaudeSdkRun('stuck-run-1', { terminateBackground: true });
    assert.equal(stopped, true, 'interruptClaudeSdkRun catches teardown timeout and resolves true');
    assert.equal(claudeSdkSessions.has('stuck-stop-thread'), false);
  }

  // --- Remote / claude.ai connector tracking & cold-resume readiness wait ---
  {
    const prevConnectorsPath = process.env.ORION_CLAUDE_CONNECTORS_PATH;
    process.env.ORION_CLAUDE_CONNECTORS_PATH = path.join(dir, 'claude-connectors.json');
    claudeConnectorStore.reset();
    try {
      const completedSession = createClaudeSdkSession({
        sender,
        threadId: 'connector-thread-1',
        projectPath: dir,
        model,
        input: {
          orionMcpServers: { 'durango-notion': { type: 'http', url: 'https://durango.sh/mcp' } },
        },
      });
      completedSession.loadedMcpServers = ['durango-notion'];
      completedSession.query = {
        mcpServerStatus: async () => [
          { name: 'claude.ai Gmail', status: 'connected', scope: 'claudeai', config: { type: 'claudeai-proxy' } },
          { name: 'durango-notion', status: 'connected', scope: 'dynamic', config: { type: 'http' } },
          { name: 'railway', status: 'connected', scope: 'user', config: { type: 'stdio' } },
        ],
      };
      const turnState = {
        runId: 'connector-run-1',
        snapshot: null,
        toolWrittenPaths: new Set(),
        reasoningActive: false,
        pendingReasoning: '',
        reasoningTimer: null,
        reasoningSeq: 0,
      };
      await finalizeClaudeTurnInner(
        completedSession,
        { type: 'result', subtype: 'success', is_error: false },
        turnState
      );
      await claudeConnectorStore.flush();
      assert.deepEqual(
        claudeConnectorStore.expectedFor('connector-thread-1'),
        ['claude.ai Gmail'],
        'records claude.ai connectors while excluding on-demand and local stdio servers'
      );

      // Cold resume polls until claude.ai Gmail connects.
      let statusChecks = 0;
      const coldResumedSession = {
        threadId: 'connector-thread-1',
        ended: false,
        disposed: false,
        abortController: new AbortController(),
        endedPromise: new Promise(() => {}),
        query: {
          mcpServerStatus: async () => {
            statusChecks += 1;
            return statusChecks < 2
              ? [{ name: 'railway', status: 'pending', config: { type: 'stdio' } }]
              : [{ name: 'claude.ai Gmail', status: 'connected', scope: 'claudeai', config: { type: 'claudeai-proxy' } }];
          },
        },
      };
      const ready = await waitForClaudeSessionConnectors(coldResumedSession, {
        resuming: true,
        timeoutMs: 3_000,
      });
      assert.equal(ready.aborted, false);
      assert.deepEqual(ready.missing, []);
      assert.ok(statusChecks >= 2, 'polled mcpServerStatus until claude.ai Gmail connected');

      // If the spawned process dies before connecting, endedPromise aborts the wait immediately.
      let resolveEnded;
      const dyingSession = {
        threadId: 'connector-thread-1',
        ended: false,
        disposed: false,
        abortController: new AbortController(),
        endedPromise: new Promise((resolve) => {
          resolveEnded = resolve;
        }),
        query: {
          mcpServerStatus: () => new Promise(() => {}),
        },
      };
      setTimeout(() => resolveEnded(), 25);
      const diedWait = await waitForClaudeSessionConnectors(dyingSession, {
        resuming: true,
        timeoutMs: 5_000,
      });
      assert.equal(diedWait.aborted, true, 'dead process aborts connector wait immediately via endedPromise');

      // If the user clicks Stop during startup, startingAgentRuns abortController aborts the wait immediately.
      const startController = new AbortController();
      startingAgentRuns.set('connector-stop-run', {
        aborted: false,
        threadId: 'connector-thread-1',
        abortController: startController,
      });
      try {
        const slowSession = {
          threadId: 'connector-thread-1',
          ended: false,
          disposed: false,
          abortController: new AbortController(),
          endedPromise: new Promise(() => {}),
          query: {
            mcpServerStatus: () => new Promise(() => {}),
          },
        };
        setTimeout(() => startController.abort(new Error('stopped')), 25);
        const stoppedWait = await waitForClaudeSessionConnectors(slowSession, {
          resuming: true,
          runId: 'connector-stop-run',
          timeoutMs: 5_000,
        });
        assert.equal(stoppedWait.aborted, true, 'Stop during startup aborts connector wait immediately');
      } finally {
        startingAgentRuns.delete('connector-stop-run');
      }
    } finally {
      claudeConnectorStore.reset();
      if (prevConnectorsPath === undefined) delete process.env.ORION_CLAUDE_CONNECTORS_PATH;
      else process.env.ORION_CLAUDE_CONNECTORS_PATH = prevConnectorsPath;
    }
  }

  // Claude first-class driver improvements: slash command output, compaction
  // visibility, context stats, live model/effort switching, skill reload across
  // live sessions, MCP source-based auto-approval, and human origin provenance.
  {
    const sonnetModel = { id: 'claude:claude-sonnet-4-5', slug: 'claude-sonnet-4-5', label: 'Sonnet 4.5', providerLabel: 'Claude' };
    const opusModel = { id: 'claude:claude-opus-5-5', slug: 'claude-opus-5-5', label: 'Opus 5.5', providerLabel: 'Claude' };
    const events = [];
    const mockSender = {
      isDestroyed: () => false,
      send: (channel, payload) => events.push({ channel, payload }),
    };

    // 1. Slash commands (/cost non-streamed assistant + local_command_output) emit chunks once.
    const cmdSession = createClaudeSdkSession({
      sender: mockSender,
      threadId: 'claude-cmd-thread',
      projectPath: dir,
      model: sonnetModel,
      input: { accessMode: 'full-access' },
    });
    const cmdTurn = createClaudeTurnState('cmd-run-1', null);
    cmdSession.activeTurns.push(cmdTurn);
    await handleClaudeSessionMessage(cmdSession, {
      type: 'assistant',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'Estimated cost: $0.02' }] },
    });
    await handleClaudeSessionMessage(cmdSession, {
      type: 'system',
      subtype: 'local_command_output',
      content: 'Extra local line',
    });
    flushPendingAgentChunks('cmd-run-1');
    const chunks = events
      .filter((e) => e.channel === 'agent:turnEvent' && e.payload?.type === 'chunk')
      .map((e) => e.payload.chunk)
      .join('');
    assert.equal(chunks, 'Estimated cost: $0.02\n\nExtra local line');
    assert.equal(cmdTurn.lastContextTokens, null, 'synthetic assistant messages must not set contextTokens');

    // 2. Compaction visibility + context stats + model-switch contextWindow matching.
    events.length = 0;
    const ctxTurn = createClaudeTurnState('ctx-run-1', null);
    cmdSession.activeTurns.splice(0, cmdSession.activeTurns.length, ctxTurn);
    await handleClaudeSessionMessage(cmdSession, {
      type: 'assistant',
      message: {
        model: 'claude-opus-4-7',
        content: [{ type: 'text', text: 'Working...' }],
        usage: { input_tokens: 1200, cache_read_input_tokens: 48000, cache_creation_input_tokens: 800, output_tokens: 500 },
      },
    });
    // Subagent frames must not overwrite main-loop contextTokens.
    await handleClaudeSessionMessage(cmdSession, {
      type: 'assistant',
      parent_tool_use_id: 'toolu_sub_1',
      message: {
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'Subagent' }],
        usage: { input_tokens: 50, output_tokens: 10 },
      },
    });
    assert.equal(ctxTurn.lastContextTokens, 50500);
    assert.equal(claudeContextTokensFromUsage({ input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 }), 105);

    await handleClaudeSessionMessage(cmdSession, {
      type: 'system',
      subtype: 'status',
      status: 'compacting',
    });
    await handleClaudeSessionMessage(cmdSession, {
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 50500, post_tokens: 12000 },
    });
    const ctxActivities = events
      .filter((e) => e.channel === 'agent:turnEvent' && e.payload?.type === 'activity' && e.payload.activity?.kind === 'context')
      .map((e) => e.payload.activity);
    assert.equal(ctxActivities.length, 2);
    assert.equal(ctxActivities[0].status, 'running');
    assert.equal(ctxActivities[1].status, 'done');
    assert.equal(ctxActivities[0].key, ctxActivities[1].key, 'compact_boundary updates the running compaction row');
    assert.match(ctxActivities[1].detail, /50\.5k.*12\.0k/);
    assert.equal(ctxTurn.lastContextTokens, 12000, 'compact_boundary updates post-compaction contextTokens');

    const failTurn = createClaudeTurnState('fail-compact-run', null);
    assert.equal(claudeCompactionActivity({ type: 'system', subtype: 'status', status: 'compacting' }, failTurn)?.status, 'running');
    const failedAct = claudeCompactionActivity(
      { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Nothing to compact' },
      failTurn
    );
    assert.equal(failedAct?.status, 'error');
    assert.equal(failedAct?.detail, 'Nothing to compact');
    // A later standalone compact_boundary gets a fresh key rather than overwriting the prior row.
    const secondBoundary = claudeCompactionActivity(
      { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 40000 } },
      ctxTurn
    );
    assert.notEqual(secondBoundary?.key, ctxActivities[1].key, 'subsequent standalone compact_boundary uses a fresh key');

    // Stopping/crashing mid-compaction settles the open compaction spinner in endClaudeSession.
    events.length = 0;
    const crashSession = createClaudeSdkSession({
      sender: mockSender,
      threadId: 'claude-compact-crash',
      projectPath: dir,
      model: sonnetModel,
      input: {},
    });
    const crashTurn = createClaudeTurnState('crash-compact-run', null);
    crashSession.activeTurns.push(crashTurn);
    await handleClaudeSessionMessage(crashSession, { type: 'system', subtype: 'status', status: 'compacting' });
    endClaudeSession(crashSession, new Error('process exited'));
    const crashCtx = events
      .filter((e) => e.channel === 'agent:turnEvent' && e.payload?.type === 'activity' && e.payload.activity?.kind === 'context')
      .map((e) => e.payload.activity);
    assert.equal(crashCtx.length, 2);
    assert.equal(crashCtx[1].status, 'error');
    assert.equal(crashCtx[1].key, crashCtx[0].key, 'endClaudeSession settles open compaction spinner');

    const switchedResult = {
      usage: { input_tokens: 1000, cache_read_input_tokens: 11000, cache_creation_input_tokens: 0, output_tokens: 200 },
      modelUsage: {
        'claude-sonnet-4-5': { contextWindow: 200000, canonicalModel: 'claude-sonnet-4-5' },
        'claude-opus-4-7': { contextWindow: 200000, canonicalModel: 'claude-opus-4-7' },
        'claude-opus-4-7[1m]': { contextWindow: 1000000, canonicalModel: 'claude-opus-4-7' },
      },
    };
    assert.equal(claudeContextWindowFromResult(switchedResult, 'claude-opus-4-7[1m]'), 1000000);
    const computedStats = claudeStatsFromResult(switchedResult, {
      contextTokens: ctxTurn.lastContextTokens,
      model: 'claude-opus-4-7[1m]',
      fallbackModel: ctxTurn.lastAssistantModel,
    });
    assert.equal(computedStats.contextTokens, 12000);
    assert.equal(computedStats.contextWindow, 1000000);
    // Manual /compact result omitting modelUsage retains fallbackContextWindow.
    const compactOnlyStats = claudeStatsFromResult(
      { usage: null, modelUsage: {} },
      { contextTokens: 12000, fallbackContextWindow: 1000000 }
    );
    assert.deepEqual(compactOnlyStats, { contextTokens: 12000, contextWindow: 1000000 });

    // 4. In-place model/effort/ultracode/env switching and optionsKey separation.
    const optsA = claudeSdkOptionsForInput(sonnetModel, { accessMode: 'full-access', claudeReasoningEffort: 'high' });
    const optsB = claudeSdkOptionsForInput(opusModel, { accessMode: 'full-access', claudeReasoningEffort: 'ultracode', claudeContextWindow: '1m' });
    const optsWorkspaceWrite = claudeSdkOptionsForInput(sonnetModel, { accessMode: 'workspace-write', claudeReasoningEffort: 'high' });
    assert.equal(
      buildClaudeSessionOptionsKey(dir, optsA, { enabled: false }, 0),
      buildClaudeSessionOptionsKey(dir, optsB, { enabled: false }, 0),
      'changing model, effort, ultracode, or context window keeps the same process optionsKey'
    );
    assert.notEqual(
      buildClaudeSessionOptionsKey(dir, optsA, { enabled: false }, 0),
      buildClaudeSessionOptionsKey(dir, optsWorkspaceWrite, { enabled: false }, 0),
      'changing accessMode still invalidates optionsKey'
    );

    const liveCalls = [];
    const liveSession = createClaudeSdkSession({
      sender: mockSender,
      threadId: 'claude-live-switch',
      projectPath: dir,
      model: sonnetModel,
      input: { accessMode: 'full-access', claudeReasoningEffort: 'high' },
    });
    liveSession.query = {
      setModel: async (m) => liveCalls.push({ op: 'setModel', model: m }),
      applyFlagSettings: async (patch) => liveCalls.push({ op: 'applyFlagSettings', patch }),
    };
    const noopSwitch = await applyClaudeLiveTurnSettings(liveSession, optsA, sonnetModel);
    assert.deepEqual(noopSwitch, { ok: true, changed: false });
    assert.equal(liveCalls.length, 0);

    const applied = await applyClaudeLiveTurnSettings(liveSession, optsB, opusModel);
    assert.deepEqual(applied, { ok: true, changed: true });
    assert.equal(liveCalls[0].op, 'setModel');
    assert.equal(liveCalls[0].model, 'claude-opus-5-5[1m]');
    assert.equal(liveCalls[1].op, 'applyFlagSettings');
    assert.equal(liveCalls[1].patch.effortLevel, 'xhigh');
    assert.equal(liveCalls[1].patch.ultracode, true);
    assert.equal(liveCalls[1].patch.env.DURANGO_MODEL, 'claude:claude-opus-5-5');
    assert.equal(liveCalls[1].patch.env.DURANGO_MODEL_LABEL, 'Claude Opus 5.5');
    assert.equal(liveSession.activeModel, 'claude-opus-5-5[1m]');
    assert.equal(liveSession.activeUltracode, true);

    liveSession.query.applyFlagSettings = async () => {
      throw new Error('unsupported');
    };
    const failedSwitch = await applyClaudeLiveTurnSettings(liveSession, optsA, sonnetModel);
    assert.equal(failedSwitch.ok, false, 'failing live switch signals fallback to process restart');

    // 6. Skill reload hits EVERY live session in scope before refreshing commands.
    const skillReloadOrder = [];
    const s1 = createClaudeSdkSession({ sender: mockSender, threadId: 'skill-s1', projectPath: dir, model: sonnetModel, input: {} });
    const s2 = createClaudeSdkSession({ sender: mockSender, threadId: 'skill-s2', projectPath: dir, model: sonnetModel, input: {} });
    s1.query = {
      reloadSkills: async () => { skillReloadOrder.push('reload:s1'); return { skills: [] }; },
      supportedCommands: async () => { skillReloadOrder.push('commands:s1'); return [{ name: 'fresh-skill', description: 'Fresh' }]; },
    };
    s2.query = {
      reloadSkills: async () => { skillReloadOrder.push('reload:s2'); return { skills: [] }; },
      supportedCommands: async () => { skillReloadOrder.push('commands:s2'); return [{ name: 'fresh-skill', description: 'Fresh' }]; },
    };
    claudeSdkSessions.set('skill-s1', s1);
    claudeSdkSessions.set('skill-s2', s2);
    try {
      await refreshClaudeAfterSkillChange(dir);
      assert.ok(skillReloadOrder.includes('reload:s1'), 'first live session reloaded skills');
      assert.ok(skillReloadOrder.includes('reload:s2'), 'second sibling live session also reloaded skills');
      assert.ok(
        skillReloadOrder.indexOf('reload:s1') < skillReloadOrder.indexOf('commands:s1'),
        'reloadSkills runs before supportedCommands'
      );
    } finally {
      claudeSdkSessions.delete('skill-s1');
      claudeSdkSessions.delete('skill-s2');
    }

    // 7. MCP tool auto-approval uses mcpServer.source provenance and honors matchedAskRule.
    const orionServers = { notion: { type: 'http', url: 'https://example.invalid/mcp' }, 'desktop-control': { type: 'sdk' } };
    assert.equal(
      claudeAutoApprovesOrionMcpTool('workspace-write', 'mcp__notion__search', orionServers, {
        mcpServer: { name: 'notion', source: 'dynamic' },
      }),
      true,
      'dynamic Orion server is auto-approved'
    );
    assert.equal(
      claudeAutoApprovesOrionMcpTool('workspace-write', 'mcp__desktop-control__click', orionServers, {
        mcpServer: { name: 'desktop-control', source: 'sdk' },
      }),
      true,
      'in-process SDK server is auto-approved'
    );
    assert.equal(
      claudeAutoApprovesOrionMcpTool('workspace-write', 'mcp__notion__search', orionServers, {
        mcpServer: { name: 'notion', source: 'project' },
      }),
      false,
      'project .mcp.json server reusing an Orion name is NOT auto-approved'
    );
    assert.equal(
      claudeAutoApprovesOrionMcpTool('workspace-write', 'mcp__notion__search', orionServers, {
        mcpServer: { name: 'notion', source: 'dynamic' },
        matchedAskRule: { source: 'userSettings', toolName: 'mcp__notion__search' },
      }),
      false,
      'user permissions.ask rule is never bypassed by Orion MCP auto-approval'
    );
    assert.equal(
      claudeAutoApprovesOrionMcpTool('read-only', 'mcp__notion__search', orionServers, {
        mcpServer: { name: 'notion', source: 'dynamic' },
      }),
      false,
      'read-only mode still asks'
    );
    assert.equal(
      claudeAutoApprovesOrionMcpTool('workspace-write', 'mcp__notion__search', orionServers, {}),
      true,
      'older CLIs without mcpServer provenance fall back to prefix match'
    );

    // 8. Human origin provenance on user messages and steers vs unmarked internal pushes.
    const originSession = createClaudeSdkSession({
      sender: mockSender,
      threadId: 'origin-thread',
      projectPath: dir,
      model: sonnetModel,
      input: {},
    });
    const pushedFrames = [];
    const origPush = originSession.inputQueue.push;
    originSession.inputQueue.push = (frame) => {
      pushedFrames.push(frame);
      return origPush.call(originSession.inputQueue, frame);
    };
    originSession.pushUserMessage('typed by human', { origin: { kind: 'human' } });
    originSession.pushUserMessage('[Durango Code check-in] automated');
    assert.deepEqual(pushedFrames[0].origin, { kind: 'human' });
    assert.equal('origin' in pushedFrames[1], false, 'automated prompt stays unmarked');
    assert.deepEqual(originSession.firstOrigin, { kind: 'human' }, 'firstOrigin retained for resume-failed retry');

    originSession.query = {};
    originSession.backgroundRunId = 'bg-steer-run';
    claudeSdkSessions.set('origin-thread', originSession);
    try {
      const botSteered = await steerClaudeSdkRun('bg-steer-run', 'automated steer');
      assert.equal(botSteered, true);
      assert.equal('origin' in pushedFrames[2], false, 'steer defaults to fail-closed unmarked origin');
      originSession.activeTurns.length = 0;
      originSession.backgroundRunId = 'bg-steer-run-2';
      const humanSteered = await steerClaudeSdkRun('bg-steer-run-2', 'human steer', undefined, { humanOrigin: true });
      assert.equal(humanSteered, true);
      assert.deepEqual(pushedFrames[3].origin, { kind: 'human' }, 'human steer carries human origin');
    } finally {
      claudeSdkSessions.delete('origin-thread');
    }
  }

  console.log('Claude capabilities tests passed');
} finally { await fs.rm(dir, { recursive: true, force: true }); app.quit(); }
