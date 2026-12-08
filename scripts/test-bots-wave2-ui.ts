import assert from 'node:assert/strict';
import {
  mergeBotNotificationPrefs,
  mergeDurangoBotsSettings,
  defaultDurangoBotAllowedProviders,
} from '../src/store/defaults';
import {
  hasAvailableLocalHarness,
  isBotsCloudOnly,
  LOCAL_BOT_PLACE,
  sameDesktopBot,
  type DesktopBot,
  type DesktopBotMessage,
} from '../src/app/bots';
import {
  filterUtilityOneShotModels,
  filterUtilityOneShotProviders,
  isUtilityOneShotModel,
} from '../src/app/utilityModels';
import {
  applyBotLiveUpdate,
  applyBotWorkerState,
  clearBotLiveLane,
  formatCooldownRemaining,
  getActiveCooldowns,
  mergeLiveRepliesWithIpc,
  resetBotLiveStoreForTest,
  summarizeQuotaAlerts,
} from '../src/app/bots/botLiveStore';
import {
  compactBotContext,
  createBotRoutine,
  deleteBotRoutine,
  formatRoutineSchedule,
  formatUpcomingCountdown,
  getBotContext,
  getBotNotificationPrefs,
  listBotRoutineRuns,
  listBotRoutines,
  patchBotSettings,
  putBotNotificationPrefs,
  runBotRoutine,
  stopBotReply,
  updateBotContext,
  updateBotRoutine,
} from '../src/app/bots/botApiClient';
import { resolveMessageTrace } from '../src/app/bots/BotExecutionTrace';
import { deriveHandoffChains } from '../src/app/BotWorkRadarRail';

// --- 1. Utility one-shot model filtering (Antigravity & OpenCode hidden) ---
{
  const models = [
    { id: 'codex:gpt-6-luna', providerId: 'codex' as const, supportsUtilityOneShot: true },
    { id: 'claude:haiku', providerId: 'claude' as const, supportsUtilityOneShot: true },
    { id: 'antigravity:gemini-4-neon', providerId: 'antigravity' as const, supportsUtilityOneShot: false },
    { id: 'antigravity:gemini-4-flash', providerId: 'antigravity' as const },
    { id: 'opencode:foo', providerId: 'opencode' as const, supportsUtilityOneShot: false },
    { id: 'grok:grok-4', providerId: 'grok' as const },
    { id: 'custom:blocked', providerId: 'codex' as const, supportsUtilityOneShot: false },
  ];
  const filtered = filterUtilityOneShotModels(models);
  assert.deepEqual(
    filtered.map((m) => m.id),
    ['codex:gpt-6-luna', 'claude:haiku', 'grok:grok-4']
  );
  assert.equal(isUtilityOneShotModel({ providerId: 'antigravity', supportsUtilityOneShot: true }), false);
  assert.equal(isUtilityOneShotModel({ providerId: 'claude', supportsUtilityOneShot: false }), false);
  assert.equal(isUtilityOneShotModel({ providerId: 'claude', supportsUtilityOneShot: true }), true);

  const providers = [
    { id: 'codex' as const },
    { id: 'claude' as const },
    { id: 'antigravity' as const },
    { id: 'opencode' as const },
    { id: 'grok' as const },
  ];
  assert.deepEqual(
    filterUtilityOneShotProviders(providers, models).map((p) => p.id),
    ['codex', 'claude', 'grok']
  );
}

// --- 2. Multi-harness cloudOnly & localHarnessAvailable checks ---
{
  // Machine with Antigravity/Codex but NO Claude Code: signed in with machineReplies=false -> cloudOnly true!
  assert.equal(
    hasAvailableLocalHarness({
      mode: 'durango',
      claudeAvailable: false,
      localHarnessAvailable: true,
      availableProviders: ['antigravity', 'codex'],
    }),
    true
  );
  assert.equal(
    isBotsCloudOnly({
      mode: 'durango',
      claudeAvailable: false,
      localHarnessAvailable: true,
      availableProviders: ['antigravity'],
      machineReplies: false,
    }),
    true
  );
  // When machineReplies=true -> NOT cloudOnly.
  assert.equal(
    isBotsCloudOnly({
      mode: 'durango',
      claudeAvailable: false,
      localHarnessAvailable: true,
      machineReplies: true,
    }),
    false
  );
  // When no local harness at all -> NOT cloudOnly (banner wouldn't help).
  assert.equal(
    isBotsCloudOnly({
      mode: 'durango',
      claudeAvailable: false,
      localHarnessAvailable: false,
      availableProviders: [],
      machineReplies: false,
    }),
    false
  );
  // Signed-out local mode stays Claude-only.
  assert.equal(
    hasAvailableLocalHarness({
      mode: 'local',
      claudeAvailable: false,
      localHarnessAvailable: true,
      availableProviders: ['antigravity'],
    }),
    false
  );
}

// --- 3. DurangoBotsSettings & BotNotificationPrefs normalization ---
{
  const defaults = mergeDurangoBotsSettings(undefined);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.unattendedLocalTriggers, false);
  assert.deepEqual(defaults.allowedBotProviders, defaultDurangoBotAllowedProviders);
  assert.equal(defaults.notificationPrefs?.quietHoursEnabled, false);
  assert.equal(defaults.notificationPrefs?.urgentBreakthrough, true);

  const custom = mergeDurangoBotsSettings({
    enabled: true,
    allowedBotProviders: { claude: true, codex: false, antigravity: false, grok: true, muse: true },
    unattendedLocalTriggers: true,
    notificationPrefs: mergeBotNotificationPrefs({
      quietHoursEnabled: true,
      quietStart: '23:30',
      quietEnd: '07:15',
      dndEnabled: true,
      digestEnabled: true,
      digestIntervalMinutes: 180,
      urgentBreakthrough: false,
    }),
  });
  assert.equal(custom.allowedBotProviders?.antigravity, false);
  assert.equal(custom.allowedBotProviders?.codex, false);
  assert.equal(custom.unattendedLocalTriggers, true);
  assert.equal(custom.notificationPrefs?.quietStart, '23:30');
  assert.equal(custom.notificationPrefs?.digestIntervalMinutes, 180);
  assert.equal(custom.notificationPrefs?.urgentBreakthrough, false);

  // Invalid HH:MM falls back safely.
  const sanitized = mergeBotNotificationPrefs({ quietStart: '99:99', digestIntervalMinutes: 2 });
  assert.equal(sanitized.quietStart, '22:00');
  assert.equal(sanitized.digestIntervalMinutes, 60);
}

// --- 4. Live IPC streaming merge, cooldowns, quota health & trace resolution ---
{
  resetBotLiveStoreForTest();
  const now = 1_700_000_000_000;
  applyBotWorkerState({
    enabled: true,
    signedIn: true,
    status: 'running',
    lastError: null,
    allowedBotProviders: { claude: true, codex: true, antigravity: true, grok: true, muse: true },
    unattendedLocalTriggers: false,
    running: [
      {
        laneId: 'lane_1',
        botId: 'bot_1',
        botName: 'Chief',
        harness: 'antigravity',
        modelId: 'antigravity:gemini-4-neon',
        activeTool: 'read_file',
        startedAt: now - 2_000,
      },
    ],
    harnessCooldowns: {
      antigravity: { until: now + 180_000, reason: 'quota' },
      codex: { until: now - 5_000, reason: 'expired' },
    },
    quotaHealth: {
      claude: 'ok',
      antigravity: 'low',
      codex: 'exhausted',
    },
    availableProviders: ['claude', 'antigravity', 'codex'],
  });

  const cooldowns = getActiveCooldowns(
    {
      antigravity: { until: now + 180_000, reason: 'quota' },
      codex: { until: now - 5_000, reason: 'expired' },
    },
    now
  );
  assert.equal(cooldowns.length, 1);
  assert.equal(cooldowns[0].provider, 'antigravity');
  assert.equal(formatCooldownRemaining(180_000), '3m');
  assert.equal(formatCooldownRemaining(15_000), '15s');

  const alerts = summarizeQuotaAlerts({ claude: 'ok', antigravity: 'low', codex: 'exhausted' });
  assert.deepEqual(alerts, [
    { provider: 'codex', level: 'exhausted' },
    { provider: 'antigravity', level: 'low' },
  ]);

  // Zero-lag IPC merge upgrades polled reply and adds unpolled local replies.
  const merged = mergeLiveRepliesWithIpc(
    [{ messageId: 'm_1', place: 'machine:abc', content: 'Hi', activeTool: null, seq: 10 }],
    [
      {
        laneId: 'lane_1',
        botId: 'bot_1',
        botName: 'Chief',
        replyMessageId: 'm_1',
        status: 'running',
        harness: 'antigravity',
        modelId: 'antigravity:gemini-4-neon',
        place: 'machine',
        text: 'Hi there, checking files…',
        textDelta: ' there, checking files…',
        activeTool: 'read_file',
        toolTimeline: [{ id: 't1', name: 'read_file', label: 'Read package.json', startedAt: now - 500, status: 'running' }],
        updatedAt: now,
      },
    ],
    new Set()
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].content, 'Hi there, checking files…');
  assert.equal(merged[0].harness, 'antigravity');
  assert.equal(merged[0].laneId, 'lane_1');
  assert.equal(merged[0].seq, 10);

  // Finishing an IPC lane captures its trace and removes it from live map.
  applyBotLiveUpdate({
    laneId: 'lane_1',
    botId: 'bot_1',
    botName: 'Chief',
    replyMessageId: 'm_1',
    status: 'running',
    harness: 'antigravity',
    modelId: 'antigravity:gemini-4-neon',
    place: 'machine',
    text: 'Done',
    textDelta: '',
    activeTool: null,
    toolTimeline: [{ id: 't1', name: 'read_file', label: 'Read package.json', startedAt: now - 500, endedAt: now - 100, status: 'done' }],
    updatedAt: now - 100,
  });
  applyBotLiveUpdate({
    laneId: 'lane_1',
    botId: 'bot_1',
    botName: 'Chief',
    replyMessageId: 'm_1',
    status: 'finished',
    harness: 'antigravity',
    modelId: 'antigravity:gemini-4-neon',
    place: 'machine',
    text: 'Done',
    textDelta: '',
    activeTool: null,
    toolTimeline: [{ id: 't1', name: 'read_file', label: 'Read package.json', startedAt: now - 500, endedAt: now, status: 'done' }],
    updatedAt: now,
  });
  clearBotLiveLane('bot_1', 'lane_1');

  const resolvedTrace = resolveMessageTrace(
    { authorLabel: 'via MacBook Pro', trace: null },
    { place: LOCAL_BOT_PLACE, harness: 'antigravity', model: 'gemini-4-neon', durationMs: 500, toolCalls: [{ name: 'read_file' }] }
  );
  assert.equal(resolvedTrace?.harness, 'antigravity');
  assert.equal(resolvedTrace?.toolCalls?.length, 1);
}

// --- 5. Graceful Wave 1 REST + IPC client ---
async function testApiClient() {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const okFetch = async (input: string, init?: RequestInit) => {
    calls.push({
      url: input,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (input.endsWith('/stop')) {
      return new Response(JSON.stringify({ ok: true, cancelledLaneIds: ['lane_cloud_1'] }), { status: 200 });
    }
    if (input.endsWith('/routines') && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify({
          routines: [
            {
              id: 'r1',
              botId: 'b1',
              title: 'Morning brief',
              instructions: 'Summarize overnight changes',
              schedule: { kind: 'daily', localTime: '09:00', days: [1, 2, 3, 4, 5], timeZone: 'UTC' },
              enabled: true,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (input.includes('/routines/runs')) {
      return new Response(
        JSON.stringify({
          runs: [
            {
              id: 'run1',
              routineId: 'r1',
              outcome: 'replied',
              durationMs: 2400,
              place: 'cloud',
              harness: 'claude',
              model: 'claude-haiku-5.5',
              startedAt: 1_700_000_000_000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (input.endsWith('/context') && (init?.method ?? 'GET') === 'GET') {
      return new Response(
        JSON.stringify({
          earlier: 'Earlier notes',
          summary: 'Summary text',
          workingMemory: 'Active goal',
          projectNotes: [{ id: 'n1', content: 'Deploy via train' }],
          tokenBudget: { usedTokens: 30_000, maxTokens: 128_000, canCompact: true },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  // Stop reply calls cloud REST even without window.orion.
  const stopRes = await stopBotReply({ botId: 'b1', laneId: 'lane_cloud_1' }, { fetchImpl: okFetch });
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.cloudStopped, true);
  assert.deepEqual(stopRes.laneIds, ['lane_cloud_1']);

  const patchRes = await patchBotSettings('b1', { paused: true, trustTier: 'supervised' }, { fetchImpl: okFetch });
  assert.equal(patchRes.ok, true);

  const listRes = await listBotRoutines('b1', { fetchImpl: okFetch });
  assert.equal(listRes.ok, true);
  if (listRes.ok) {
    assert.equal(listRes.routines.length, 1);
    assert.equal(formatRoutineSchedule(listRes.routines[0].schedule), 'Weekdays at 09:00');
  }

  assert.equal((await createBotRoutine('b1', { title: 'T', instructions: 'I', schedule: { kind: 'interval', everyMinutes: 30 } }, { fetchImpl: okFetch })).ok, true);
  assert.equal((await updateBotRoutine('b1', 'r1', { enabled: false }, { fetchImpl: okFetch })).ok, true);
  assert.equal((await runBotRoutine('b1', 'r1', { dryRun: true }, { fetchImpl: okFetch })).ok, true);
  assert.equal((await deleteBotRoutine('b1', 'r1', { fetchImpl: okFetch })).ok, true);

  const runsRes = await listBotRoutineRuns('b1', { routineId: 'r1', limit: 10 }, { fetchImpl: okFetch });
  assert.equal(runsRes.ok, true);
  if (runsRes.ok) {
    assert.equal(runsRes.runs[0].outcome, 'replied');
    assert.equal(runsRes.runs[0].durationMs, 2400);
  }

  const ctxRes = await getBotContext('b1', { fetchImpl: okFetch });
  assert.equal(ctxRes.ok, true);
  if (ctxRes.ok) {
    assert.equal(ctxRes.context.summary, 'Summary text');
    assert.equal(ctxRes.context.tokenBudget.canCompact, true);
  }
  assert.equal((await updateBotContext('b1', { workingMemory: 'Updated' }, { fetchImpl: okFetch })).ok, true);
  assert.equal((await compactBotContext('b1', { fetchImpl: okFetch })).ok, true);

  const prefs = mergeBotNotificationPrefs({ quietHoursEnabled: true });
  assert.equal((await getBotNotificationPrefs({ fetchImpl: okFetch })).ok, true);
  assert.equal((await putBotNotificationPrefs(prefs, { fetchImpl: okFetch })).ok, true);

  // Graceful 404 degradation when backend route is not live yet.
  const notFoundFetch = async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  const degraded = await listBotRoutines('b1', { fetchImpl: notFoundFetch });
  assert.equal(degraded.ok, false);
  if (!degraded.ok) assert.equal(degraded.unavailable, true);

  // Verify sameDesktopBot detects trustTier changes.
  const baseBot: DesktopBot = {
    id: 'b1',
    name: 'Chief',
    emoji: null,
    role: 'primary',
    job: '',
    model: 'anthropic/claude-opus-5.5',
    status: 'idle',
    paused: false,
    trustTier: 'full-access',
    replies: [],
    lastActivityAt: 100,
    lastPreview: null,
    unread: 0,
    needsYou: false,
  };
  assert.equal(sameDesktopBot(baseBot, { ...baseBot, trustTier: 'supervised' }), false);

  // Schedule & countdown formatting + handoff chain derivation.
  assert.equal(formatRoutineSchedule({ kind: 'interval', everyMinutes: 30 }), 'Every 30m');
  assert.equal(formatRoutineSchedule({ kind: 'interval', everyMinutes: 60 }), 'Hourly');
  assert.equal(formatUpcomingCountdown(1_700_000_000_000 + 45 * 60_000, 1_700_000_000_000), 'in 45m');

  const msgs: DesktopBotMessage[] = [
    {
      id: 'm1',
      seq: 1,
      role: 'user',
      content: 'Please review PR #42 and check regressions.',
      authorLabel: 'Bot: Frontend',
      createdAt: 1_700_000_000_000,
    },
  ];
  const chains = deriveHandoffChains(undefined, msgs, { id: 'b1', name: 'Chief' }, [
    baseBot,
    { ...baseBot, id: 'b2', name: 'Frontend', role: 'bot' },
  ]);
  assert.equal(chains.length, 1);
  assert.equal(chains[0].fromBotId, 'b2');
  assert.equal(chains[0].toBotId, 'b1');
}

await testApiClient();
console.log('test-bots-wave2-ui: all assertions passed');
