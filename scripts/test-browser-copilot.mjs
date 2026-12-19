// Unit tests for Browser Co-Pilot Handoff & Auto-Resume Hub, Blast-Radius
// Mutation Preview, Run Audit & Compile Timeline (copilot.js), and Motor Cortex
// Instant Script Synthesis / Auto-Resume / Mutation Approval (motor-cortex.js).
// Pure Node ESM, deterministic, offline (zero network calls, zero Electron).
//
//   node --no-warnings scripts/test-browser-copilot.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  configureBrowserCopilotEmitter,
  createBrowserCopilotHub,
  createRunTimelineStore,
  getBrowserCopilotHub,
  summarizeMutationBlastRadius,
} from '../src/main/browser/copilot.js';
import {
  buildCortexUserPrompt,
  detectRepetitiveLoop,
  parseCortexResponse,
  runBrowserGoal,
} from '../src/main/browser/motor-cortex.js';
import { createPlaybookStore } from '../src/main/browser/playbooks.js';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-browser-copilot-'));
const playbookStore = createPlaybookStore({ filePath: path.join(testRoot, 'playbooks.json') });
// Keep Node event loop alive while awaiting unref'd hub timers in standalone unit tests.
const keepAlive = setInterval(() => {}, 60_000);

try {
  // =========================================================================
  // PART 1: Blast-Radius Risk Classification & Secret Redaction
  // =========================================================================
  {
    const fakeStripeKey = ['sk', 'live', '1234567890abcdef1234567890'].join('_');
    const fakeDsr = 'dsr_0123456789abcdef0123456789abcdef';

    // Billing -> high
    const billing = summarizeMutationBlastRadius({
      kind: 'browser_action',
      url: 'https://dashboard.stripe.com/billing/checkout?token=topsecret123',
      action: 'click',
      target: `Pay now with ${fakeStripeKey}`,
      body: {
        planId: 'pro_annual',
        seats: 5,
        cardNumber: '4242-4242-4242-4242',
        cvv: '999',
        apiKey: fakeStripeKey,
        ['client_' + 'secret']: ['fixture', 'value'].join('_'),
      },
    });
    assert.equal(billing.category, 'billing');
    assert.equal(billing.riskLevel, 'high');
    assert.deepEqual(billing.bodyKeys, ['planId', 'seats']);
    assert.equal(billing.url.includes('topsecret123'), false, 'query token scrubbed');
    assert.match(billing.url, /token=\[redacted\]/);
    assert.equal(billing.headline.includes(fakeStripeKey), false, 'stripe key scrubbed from headline');
    assert.equal(billing.details.includes(fakeStripeKey), false, 'stripe key scrubbed from details');
    assert.equal(billing.details.includes('pro_annual'), false, 'body values never leaked into details');
    assert.equal(billing.details.includes('4242'), false, 'card number never leaked');

    // DNS / network -> high
    const dns = summarizeMutationBlastRadius({
      kind: 'api_write',
      url: 'https://api.cloudflare.com/client/v4/zones/z1/dns_records',
      method: 'POST',
      body: [
        { type: 'CNAME', name: 'app', content: 'target.example.com', api_token: 'tok_secret' },
        { type: 'A', name: 'www', content: '1.2.3.4' },
      ],
    });
    assert.equal(dns.category, 'dns_network');
    assert.equal(dns.riskLevel, 'high');
    assert.equal(dns.itemCount, 2, 'array length extracted as itemCount');
    assert.deepEqual(dns.bodyKeys, ['type', 'name', 'content']);

    // Credentials / env -> high
    const creds = summarizeMutationBlastRadius({
      kind: 'browser_action',
      url: 'https://vercel.com/team/app/settings/environment-variables',
      action: 'fill',
      target: `Save webhook ${fakeDsr}`,
      steps: [
        { action: 'fill', fields: [{ name: 'Variable Name', value: 'STRIPE_KEY' }] },
        { action: 'click', name: 'Save Environment Variable' },
      ],
    });
    assert.equal(creds.category, 'credentials_env');
    assert.equal(creds.riskLevel, 'high');
    assert.equal(creds.itemCount, 2, 'step count extracted as itemCount');
    assert.equal(creds.headline.includes(fakeDsr), false, 'dsr ref scrubbed');
    assert.equal(creds.details.includes(fakeDsr), false, 'dsr ref scrubbed from details');

    // Destructive action via DELETE method -> high
    const delApi = summarizeMutationBlastRadius({
      kind: 'api_write',
      url: 'https://api.example.com/v1/projects/proj_99',
      method: 'DELETE',
    });
    assert.equal(delApi.category, 'destructive_action');
    assert.equal(delApi.riskLevel, 'high');

    // Destructive action via UI step in multi-step batch -> high
    const delUi = summarizeMutationBlastRadius({
      url: 'https://app.example.com/workspaces/general',
      steps: [
        { action: 'click', name: 'More options' },
        { action: 'click', name: 'Delete workspace permanently' },
      ],
    });
    assert.equal(delUi.category, 'destructive_action');
    assert.equal(delUi.riskLevel, 'high');

    // Generic POST API write -> api_write (medium)
    const apiWrite = summarizeMutationBlastRadius({
      kind: 'api_write',
      url: 'https://api.example.com/v1/tasks',
      method: 'POST',
      body: { title: 'Ship Wave D2', priority: 'P0' },
    });
    assert.equal(apiWrite.category, 'api_write');
    assert.equal(apiWrite.riskLevel, 'medium');
    assert.deepEqual(apiWrite.bodyKeys, ['title', 'priority']);

    // Fallback settings_change -> medium
    const settings = summarizeMutationBlastRadius({
      url: 'https://app.example.com/preferences',
      action: 'click',
      target: 'Enable compact sidebar',
    });
    assert.equal(settings.category, 'settings_change');
    assert.equal(settings.riskLevel, 'medium');
  }

  // =========================================================================
  // PART 2: Co-Pilot Handoff Hub — Barrier Clearance, Manual Resume, Cancel
  // =========================================================================
  {
    const events = [];
    const hub = createBrowserCopilotHub({
      emit: (channel, payload) => events.push({ channel, payload }),
      savePlaybookFn: (pb) => playbookStore.save(pb),
    });

    // 2a. Auto-resumes within <300ms when barrier clears & URL navigates
    let pollStep = 0;
    const t0 = Date.now();
    const watchPromise = hub.watchForBarrierClearance({
      threadId: 'thread-1',
      tabId: 'c1',
      backend: 'chrome',
      reason: '2fa',
      message: 'Enter your 6-digit authenticator code',
      barrierUrl: 'https://app.example.com/mfa?token=leaked_tok',
      pollMs: 25,
      timeoutMs: 3_000,
      inspectState: async () => {
        pollStep += 1;
        if (pollStep < 3) {
          return {
            url: 'https://app.example.com/mfa',
            outline: '- heading "Two-factor authentication"\n- textbox "Enter the 6-digit code"',
          };
        }
        return {
          url: 'https://app.example.com/dashboard',
          outline: '- heading "Dashboard"\n- text "Welcome back"',
        };
      },
      detectBarrier: (state) => ({
        escalate: /two-factor|6-digit/i.test(state.snapshotText || ''),
      }),
    });

    // Active handoff is visible & scrubbed while waiting
    const activeDuring = hub.listActiveHandoffs();
    assert.equal(activeDuring.length, 1);
    assert.equal(activeDuring[0].kind, 'human_handoff');
    assert.equal(activeDuring[0].reason, '2fa');
    assert.equal(activeDuring[0].url.includes('leaked_tok'), false);
    assert.equal(typeof activeDuring[0].resolve, 'undefined', 'no functions leaked in public list');

    const cleared = await watchPromise;
    const wallMs = Date.now() - t0;
    assert.equal(cleared.resumed, true);
    assert.equal(cleared.reason, 'cleared');
    assert.equal(cleared.finalUrl, 'https://app.example.com/dashboard');
    assert.ok(wallMs < 300, `expected auto-resume <300ms, got ${wallMs}ms`);
    assert.equal(hub.listActiveHandoffs().length, 0, 'handoff cleaned up in finally');
    assert.ok(
      events.some((e) => e.channel === 'browser:handoffState' && e.payload.handoffs.length === 1),
      'emitted active handoff state'
    );
    assert.equal(events.at(-1).channel, 'browser:handoffState');
    assert.equal(events.at(-1).payload.handoffs.length, 0, 'emitted empty handoff state on cleanup');

    // 2b. Manual `resume` override resolves immediately
    const manualPromise = hub.watchForBarrierClearance({
      threadId: 'thread-1',
      tabId: 'c1',
      reason: 'captcha',
      message: 'Complete human check',
      barrierUrl: 'https://app.example.com/challenge',
      pollMs: 500,
      timeoutMs: 5_000,
      inspectState: async () => ({
        url: 'https://app.example.com/after-captcha',
        outline: '- heading "Success"',
      }),
      detectBarrier: () => ({ escalate: true }),
    });
    const [pendingManual] = hub.listActiveHandoffs();
    assert.ok(pendingManual?.id);
    const manualAction = hub.resolveHandoff(pendingManual.id, 'resume');
    assert.equal(manualAction.ok, true);
    const manualRes = await manualPromise;
    assert.equal(manualRes.resumed, true);
    assert.equal(manualRes.reason, 'user_resumed');
    assert.equal(manualRes.finalUrl, 'https://app.example.com/after-captcha');
    assert.equal(hub.listActiveHandoffs().length, 0);

    // 2c. Manual `cancel` returns resumed: false
    const cancelPromise = hub.watchForBarrierClearance({
      threadId: 'thread-1',
      tabId: 'c1',
      reason: '2fa',
      barrierUrl: 'https://app.example.com/mfa',
      pollMs: 500,
      timeoutMs: 5_000,
      inspectState: async () => ({ url: 'https://app.example.com/mfa', outline: '2FA' }),
      detectBarrier: () => ({ escalate: true }),
    });
    const [pendingCancel] = hub.listActiveHandoffs();
    hub.resolveHandoff(pendingCancel.id, 'cancel');
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.resumed, false);
    assert.equal(cancelRes.reason, 'cancelled');
    assert.equal(hub.listActiveHandoffs().length, 0);

    // 2d. AbortSignal aborts cleanly
    const ac = new AbortController();
    const abortPromise = hub.watchForBarrierClearance({
      threadId: 'thread-1',
      tabId: 'c1',
      barrierUrl: 'https://app.example.com/mfa',
      pollMs: 500,
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    ac.abort();
    const abortRes = await abortPromise;
    assert.equal(abortRes.resumed, false);
    assert.equal(abortRes.reason, 'aborted');
    assert.equal(hub.listActiveHandoffs().length, 0);

    // 2e. Mutation Approval — approve and cancel flows
    const preview = summarizeMutationBlastRadius({
      kind: 'api_write',
      url: 'https://api.example.com/v1/billing/subscriptions/sub_1',
      method: 'DELETE',
    });
    const approvePromise = hub.requestMutationApproval({
      threadId: 'thread-2',
      tabId: 't1',
      backend: 'builtin',
      preview,
      timeoutMs: 5_000,
    });
    const [pendingApproval] = hub.listActiveHandoffs();
    assert.equal(pendingApproval.kind, 'mutation_approval');
    assert.equal(pendingApproval.reason, 'billing');
    assert.equal(pendingApproval.preview.riskLevel, 'high');
    hub.resolveHandoff(pendingApproval.id, 'approve');
    const approvedRes = await approvePromise;
    assert.equal(approvedRes.approved, true);
    assert.equal(approvedRes.reason, 'approved');
    assert.equal(hub.listActiveHandoffs().length, 0);

    const denyPromise = hub.requestMutationApproval({
      threadId: 'thread-2',
      tabId: 't1',
      backend: 'builtin',
      preview,
      timeoutMs: 5_000,
    });
    const [pendingDeny] = hub.listActiveHandoffs();
    hub.resolveHandoff(pendingDeny.id, 'cancel');
    const deniedRes = await denyPromise;
    assert.equal(deniedRes.approved, false);
    assert.equal(deniedRes.reason, 'cancelled');
    assert.equal(hub.listActiveHandoffs().length, 0);

    // 2f. Default singleton emitter configuration
    const singletonEvents = [];
    configureBrowserCopilotEmitter((ch, p) => singletonEvents.push({ ch, p }));
    getBrowserCopilotHub().emitHandoffs();
    assert.equal(singletonEvents.length, 1);
    assert.equal(singletonEvents[0].ch, 'browser:handoffState');
    configureBrowserCopilotEmitter(null);
  }

  // =========================================================================
  // PART 3: Run Audit Timeline — Ring Buffer, Secret Protection, 1-Click Compile
  // =========================================================================
  {
    const emitted = [];
    const timeline = createRunTimelineStore({
      maxEntries: 3,
      emit: (channel, payload) => emitted.push({ channel, payload }),
      savePlaybookFn: (pb) => playbookStore.save(pb),
    });

    const fakeGithubPat = ['ghp', '1234567890abcdefghij1234567890'].join('_');

    // Secret-tainted run MUST drop rawSteps and refuse promotion
    const secretRun = timeline.recordRun({
      threadId: 'thread-sec',
      goal: `Configure token ${fakeGithubPat}`,
      origin: 'https://app.example.com',
      startUrl: 'https://app.example.com/settings?api_key=super_secret_val',
      status: 'done',
      durationMs: 420,
      llmCalls: 2,
      steps: [`type "${fakeGithubPat}" -> ok`],
      rawSteps: [
        { action: 'navigate', url: 'https://app.example.com/settings' },
        { action: 'type', name: 'API Token', text: fakeGithubPat },
      ],
      error: null,
    });
    assert.equal(secretRun.compilable, false);
    assert.equal(secretRun.nonCompilableReason, 'contains_secrets');
    assert.equal(secretRun.rawSteps, undefined, 'rawSteps omitted from public payload');
    assert.equal(secretRun.goal.includes(fakeGithubPat), false, 'secret scrubbed from goal');
    assert.equal(secretRun.startUrl.includes('super_secret_val'), false, 'secret scrubbed from startUrl');
    assert.equal(JSON.stringify(secretRun).includes(fakeGithubPat), false, 'secret absent from public record');

    const refusedPromo = await timeline.promoteRunToPlaybook(secretRun.id);
    assert.equal(refusedPromo.ok, false);
    assert.equal(refusedPromo.reason, 'contains_secrets');

    // Clean run can be promoted 1-click to a saved playbook & emits browser:playbooksChanged
    const cleanRun = timeline.recordRun({
      threadId: 'thread-clean',
      goal: 'Open billing usage tab',
      origin: 'https://app.example.com',
      startUrl: 'https://app.example.com/home',
      status: 'done',
      durationMs: 310,
      llmCalls: 1,
      steps: ['navigate "https://app.example.com/home" -> ok', 'click "Usage" -> ok'],
      rawSteps: [
        { action: 'navigate', url: 'https://app.example.com/home' },
        { action: 'click', role: 'button', name: 'Usage' },
      ],
    });
    assert.equal(cleanRun.compilable, true);
    assert.equal(cleanRun.nonCompilableReason, null);
    assert.equal(cleanRun.rawSteps, undefined);

    const promoted = await timeline.promoteRunToPlaybook(cleanRun.id, { name: 'Check Usage' });
    assert.equal(promoted.ok, true, `expected promotion ok: ${JSON.stringify(promoted)}`);
    assert.equal(promoted.id, 'app.example.com::check-usage');
    assert.equal(promoted.stepCount, 2);
    assert.equal(timeline.getRun(cleanRun.id).compiledPlaybookId, 'app.example.com::check-usage');
    assert.ok(
      emitted.some(
        (e) =>
          e.channel === 'browser:playbooksChanged' &&
          e.payload.id === 'app.example.com::check-usage' &&
          e.payload.action === 'saved'
      ),
      'emitted browser:playbooksChanged with { id, action: "saved" } on promotion'
    );
    const persistedPb = await playbookStore.get('app.example.com::check-usage');
    assert.ok(persistedPb, 'promoted playbook persisted in store');
    assert.equal(persistedPb.steps.length, 2);

    // Ring buffer cap (maxEntries = 3)
    timeline.recordRun({ threadId: 'thread-3', goal: 'Run 3', status: 'done' });
    timeline.recordRun({ threadId: 'thread-4', goal: 'Run 4', status: 'done' });
    const allRuns = timeline.listRuns({ limit: 10 });
    assert.equal(allRuns.length, 3, 'ring buffer capped at maxEntries=3');
    assert.equal(allRuns[0].goal, 'Run 4', 'most recent run first');
    assert.equal(
      allRuns.some((r) => r.id === secretRun.id),
      false,
      'oldest run evicted when cap exceeded'
    );

    // Thread filtering
    const threadCleanRuns = timeline.listRuns({ threadId: 'thread-clean' });
    assert.equal(threadCleanRuns.length, 1);
    assert.equal(threadCleanRuns[0].id, cleanRun.id);
  }

  // =========================================================================
  // PART 4: Motor Cortex Instant Script Synthesis (`detectRepetitiveLoop` + `synthesize_repl`)
  // =========================================================================
  {
    assert.deepEqual(detectRepetitiveLoop([]), { detected: false, count: 0 });
    assert.deepEqual(detectRepetitiveLoop(['click "Row 1" -> ok']), { detected: false, count: 1 });
    assert.deepEqual(detectRepetitiveLoop(['click "Row 1" -> ok', 'click "Row 2" -> ok']), {
      detected: true,
      repeatedAction: 'click',
      count: 2,
    });
    assert.deepEqual(
      detectRepetitiveLoop(['click "Row 1" -> ok', 'snapshot -> ok', 'click "Row 2" -> ok', 'click "Row 3" -> ok']),
      { detected: true, repeatedAction: 'click', count: 3 }
    );
    assert.deepEqual(
      detectRepetitiveLoop(['click "Row 1" -> ok', 'click "Row 2" -> ok', 'synthesize_repl "batch" -> ok']),
      { detected: false, count: 0 }
    );

    // parseCortexResponse handles synthesize_repl and rejects empty / oversized code
    const parsedSynth = parseCortexResponse(
      JSON.stringify({
        status: 'synthesize_repl',
        code: 'return await page.evaluate(() => document.title);',
        summary: 'Read all rows in one pass',
      })
    );
    assert.equal(parsedSynth.ok, true);
    assert.equal(parsedSynth.status, 'synthesize_repl');
    assert.equal(parsedSynth.summary, 'Read all rows in one pass');

    assert.equal(parseCortexResponse(JSON.stringify({ status: 'synthesize_repl', code: '   ' })).ok, false);
    assert.equal(
      parseCortexResponse(JSON.stringify({ status: 'synthesize_repl', code: 'x'.repeat(8_001) })).ok,
      false
    );

    // buildCortexUserPrompt adds synthesis hint only when allowReplSynthesis is true & loop detected
    const promptWithHint = buildCortexUserPrompt({
      goal: 'Approve all 20 rows',
      allowReplSynthesis: true,
      actionLog: ['click "Approve Row 1" -> ok', 'click "Approve Row 2" -> ok'],
      pageState: { url: 'https://app.example.com/queue', outline: '- button "Approve Row 3"' },
    });
    assert.match(promptWithHint, /synthesize_repl/);
    const promptWithoutHint = buildCortexUserPrompt({
      goal: 'Approve all 20 rows',
      allowReplSynthesis: false,
      actionLog: ['click "Approve Row 1" -> ok', 'click "Approve Row 2" -> ok'],
      pageState: { url: 'https://app.example.com/queue', outline: '- button "Approve Row 3"' },
    });
    assert.doesNotMatch(promptWithoutHint, /synthesize_repl/);

    // 4a. runBrowserGoal executes runRepl on synthesize_repl ONLY after repetitive loop is detected
    // and marks run non-compilable (rawSteps: [] and skips savePlaybook).
    const replCalls = [];
    const timelineEvents = [];
    const synthRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Bulk archive 5 rows',
      tab: 't1',
      savePlaybook: true,
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- heading "Items"\n- button "Archive 1" [ref=e1]\n- button "Archive 2" [ref=e2]',
        refs: [
          { ref: 'e1', role: 'button', name: 'Archive 1' },
          { ref: 'e2', role: 'button', name: 'Archive 2' },
        ],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async ({ code, tab, timeout_ms }) => {
        replCalls.push({ code, tab, timeout_ms });
        return { ok: true, text: 'Archived 5 items' };
      },
      recordTimeline: (rec) => timelineEvents.push(rec),
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'steps',
            steps: [
              { action: 'click', role: 'button', name: 'Archive 1' },
              { action: 'click', role: 'button', name: 'Archive 2' },
            ],
          });
        }
        if (turn === 2) {
          return JSON.stringify({
            status: 'synthesize_repl',
            summary: 'Archive all 5 rows in one script',
            code: 'for (let i = 0; i < 5; i++) await page.click({ query: "Archive" }); return "done";',
          });
        }
        return JSON.stringify({ status: 'done', result: 'Archived all 5 rows.' });
      },
    });
    assert.equal(synthRun.ok, true);
    assert.equal(synthRun.synthesizedScripts, 1);
    assert.equal(replCalls.length, 1);
    assert.equal(replCalls[0].tab, 't1');
    assert.ok(replCalls[0].timeout_ms >= 1_000 && replCalls[0].timeout_ms <= 20_000);
    assert.match(synthRun.text, /repl_scripts=1/);
    assert.equal(synthRun.savedPlaybook?.saved, false, 'run with synthesize_repl not compiled to playbook');
    assert.equal(synthRun.savedPlaybook?.reason, 'contains_synthesized_repl');
    assert.equal(timelineEvents.length, 1);
    assert.equal(timelineEvents[0].synthesizedScripts, 1);
    assert.deepEqual(timelineEvents[0].rawSteps, [], 'rawSteps cleared when run used synthesize_repl');

    // 4a-bis. synthesize_repl rejected on turn 1 when NO repetitive loop exists
    let prematureReplRan = false;
    const prematureSynthRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Bulk archive rows',
      tab: 't1',
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- heading "Items"',
        refs: [],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async () => {
        prematureReplRan = true;
        return { ok: true, text: 'should not run' };
      },
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'synthesize_repl',
            summary: 'Premature script',
            code: 'return await page.evaluate(() => document.title);',
          });
        }
        return JSON.stringify({ status: 'done', result: 'Fell back cleanly.' });
      },
    });
    assert.equal(prematureSynthRun.ok, true);
    assert.equal(prematureReplRan, false, 'synthesize_repl rejected on turn 1 without repetitive loop');
    assert.equal(prematureSynthRun.synthesizedScripts, 0);

    // 4a-ter. synthesize_repl gated behind requestApproval when previewMutations: true & timeout clamped to deadline
    let gatedReplRan = false;
    let approvalPreviewSeen = null;
    const gatedCancelRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Bulk archive rows',
      tab: 't1',
      previewMutations: true,
      timeoutMs: 4_000,
      playbookStore,
      requestApproval: async ({ preview }) => {
        approvalPreviewSeen = preview;
        return { approved: false, reason: 'cancelled', elapsedMs: 10 };
      },
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- button "Archive 1" [ref=e1]\n- button "Archive 2" [ref=e2]',
        refs: [
          { ref: 'e1', role: 'button', name: 'Archive 1' },
          { ref: 'e2', role: 'button', name: 'Archive 2' },
        ],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async () => {
        gatedReplRan = true;
        return { ok: true, text: 'should not run' };
      },
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'steps',
            steps: [
              { action: 'click', role: 'button', name: 'Archive 1' },
              { action: 'click', role: 'button', name: 'Archive 2' },
            ],
          });
        }
        return JSON.stringify({
          status: 'synthesize_repl',
          summary: 'Archive remaining items',
          code: 'return await page.click({ query: "Archive" });',
        });
      },
    });
    assert.equal(gatedCancelRun.ok, false);
    assert.equal(gatedCancelRun.escalationReason, 'user_cancelled_mutation');
    assert.equal(gatedReplRan, false, 'runRepl blocked when mutation approval denied');
    assert.equal(approvalPreviewSeen?.riskLevel, 'high', 'synthesize_repl preview classified high risk');

    // Clamp runRepl timeout_ms to remaining deadline (< 20_000) & escalate immediately on Take Over
    let observedClampedTimeout = 0;
    const takeOverReplRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Bulk archive rows',
      tab: 't1',
      timeoutMs: 3_000,
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- button "Archive 1" [ref=e1]\n- button "Archive 2" [ref=e2]',
        refs: [
          { ref: 'e1', role: 'button', name: 'Archive 1' },
          { ref: 'e2', role: 'button', name: 'Archive 2' },
        ],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async ({ timeout_ms }) => {
        observedClampedTimeout = timeout_ms;
        return { ok: false, text: 'The user is controlling this tab (Take Over active).' };
      },
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'steps',
            steps: [
              { action: 'click', role: 'button', name: 'Archive 1' },
              { action: 'click', role: 'button', name: 'Archive 2' },
            ],
          });
        }
        return JSON.stringify({
          status: 'synthesize_repl',
          summary: 'Archive items',
          code: 'return await page.click({ query: "Archive" });',
        });
      },
    });
    assert.ok(
      observedClampedTimeout >= 1_000 && observedClampedTimeout <= 3_000,
      `expected runRepl timeout_ms clamped to remaining deadline (<=3000), got ${observedClampedTimeout}`
    );
    assert.equal(takeOverReplRun.ok, false);
    assert.equal(takeOverReplRun.status, 'escalate');
    assert.equal(takeOverReplRun.reason, 'blocked');

    // 4b. synthesize_repl is blocked in readOnly mode (never invokes runRepl)
    let replRanInReadOnly = false;
    const roSynthRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Read items',
      tab: 't1',
      readOnly: true,
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- heading "Items"',
        refs: [],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async () => {
        replRanInReadOnly = true;
        return { ok: true, text: 'should not run' };
      },
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'synthesize_repl',
            code: 'return await page.evaluate(() => 1);',
          });
        }
        return JSON.stringify({ status: 'done', result: 'Read items cleanly.' });
      },
    });
    assert.equal(roSynthRun.ok, true);
    assert.equal(replRanInReadOnly, false, 'runRepl never called in readOnly mode');
    assert.equal(roSynthRun.synthesizedScripts, 0);
  }

  // =========================================================================
  // PART 5: Motor Cortex End-to-End Auto-Resume on 2FA + Mutation Approval
  // =========================================================================
  {
    const hub = createBrowserCopilotHub({
      savePlaybookFn: (pb) => playbookStore.save(pb),
    });

    // 5a. Auto-resume seamlessly continues after simulated 2FA barrier clears
    let reads = 0;
    let currentState = {
      url: 'https://app.example.com/mfa',
      title: 'Verify Identity',
      outline: '- heading "Two-factor authentication"\n- textbox "Enter the 6-digit code"',
      refs: [],
    };

    const autoResumeRun = await runBrowserGoal({
      model: 'test/planner',
      goal: 'Read account plan status',
      tab: 'c1',
      target: 'chrome',
      autoResume: true,
      autoResumeTimeoutMs: 3_000,
      waitForHumanHandoff: (opts) => hub.watchForBarrierClearance({ ...opts, pollMs: 25 }),
      recordTimeline: (rec) => hub.recordRun(rec),
      threadId: 'thread-auto-resume',
      playbookStore,
      inspectState: async () => {
        reads += 1;
        if (reads >= 3) {
          currentState = {
            url: 'https://app.example.com/billing',
            title: 'Billing',
            outline: '- heading "Plan: Enterprise"\n- text "Active"',
            refs: [],
          };
        }
        return currentState;
      },
      runStep: async () => ({ ok: true, text: 'ok' }),
      complete: async ({ pageState }) => {
        assert.equal(pageState.url, 'https://app.example.com/billing', 'LLM sees post-2FA cleared page');
        return JSON.stringify({ status: 'done', result: 'Plan is Enterprise (Active).' });
      },
    });
    assert.equal(autoResumeRun.ok, true, `autoResume run succeeded: ${autoResumeRun.text}`);
    assert.equal(autoResumeRun.status, 'done');
    assert.equal(autoResumeRun.autoResumed, 1);
    assert.match(autoResumeRun.text, /auto_resumed=1/);
    const runs = hub.listRuns({ threadId: 'thread-auto-resume' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].autoResumed, 1);

    // 5b. Mutation Blast-Radius Approval: cancelling blocks runStep and returns user_cancelled_mutation
    let destructiveStepRan = false;
    const cancelMutationPromise = runBrowserGoal({
      model: 'test/planner',
      goal: 'Delete the staging project',
      tab: 't1',
      previewMutations: true,
      requestApproval: (opts) => hub.requestMutationApproval({ ...opts, timeoutMs: 3_000 }),
      threadId: 'thread-mut-cancel',
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/projects/staging/settings',
        outline: '- button "Delete project" [ref=e1]',
        refs: [{ ref: 'e1', role: 'button', name: 'Delete project' }],
      }),
      runStep: async () => {
        destructiveStepRan = true;
        return { ok: true, text: 'deleted' };
      },
      complete: async () =>
        JSON.stringify({
          status: 'steps',
          steps: [{ action: 'click', role: 'button', name: 'Delete project' }],
        }),
    });

    // Wait briefly for approval handoff to register, then cancel it
    await new Promise((r) => setTimeout(r, 20));
    const [pendingMut] = hub.listActiveHandoffs();
    assert.ok(pendingMut, 'high-risk mutation approval registered');
    assert.equal(pendingMut.kind, 'mutation_approval');
    assert.equal(pendingMut.preview.category, 'destructive_action');
    hub.resolveHandoff(pendingMut.id, 'cancel');

    const cancelledMutRun = await cancelMutationPromise;
    assert.equal(cancelledMutRun.ok, false);
    assert.equal(cancelledMutRun.status, 'escalated');
    assert.equal(cancelledMutRun.escalationReason, 'user_cancelled_mutation');
    assert.equal(destructiveStepRan, false, 'destructive step never executed after cancel');

    // 5c. Mutation Blast-Radius Approval: approving executes runStep and succeeds
    let approvedStepRan = false;
    const approveMutationPromise = runBrowserGoal({
      model: 'test/planner',
      goal: 'Delete the staging project',
      tab: 't1',
      previewMutations: true,
      requestApproval: (opts) => hub.requestMutationApproval({ ...opts, timeoutMs: 3_000 }),
      threadId: 'thread-mut-ok',
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/projects/staging/settings',
        outline: '- button "Delete project" [ref=e1]',
        refs: [{ ref: 'e1', role: 'button', name: 'Delete project' }],
      }),
      runStep: async () => {
        approvedStepRan = true;
        return { ok: true, text: 'Clicked Delete project' };
      },
      complete: async ({ turn }) => {
        if (turn === 1) {
          return JSON.stringify({
            status: 'steps',
            steps: [{ action: 'click', role: 'button', name: 'Delete project' }],
          });
        }
        return JSON.stringify({ status: 'done', result: 'Staging project deleted.' });
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    const [pendingMut2] = hub.listActiveHandoffs();
    assert.ok(pendingMut2);
    hub.resolveHandoff(pendingMut2.id, 'approve');

    const approvedMutRun = await approveMutationPromise;
    assert.equal(approvedMutRun.ok, true);
    assert.equal(approvedStepRan, true, 'approved destructive step executed');
  }

  // =========================================================================
  // PART 6: Hardening Regressions (Handoff Safety, Action Validation, High-Risk Preview)
  // =========================================================================
  {
    const hub = createBrowserCopilotHub({
      savePlaybookFn: (pb) => playbookStore.save(pb),
    });

    // 6a. resolveHandoff rejects mismatched action WITHOUT cancelling active handoff
    const mutPreview = summarizeMutationBlastRadius({
      kind: 'webmcp_call',
      url: 'https://app.example.com/tools',
      action: 'webmcp_call',
      target: 'update_records',
      steps: [{ action: 'webmcp_call', tool_name: 'update_records' }],
    });
    assert.equal(mutPreview.riskLevel, 'high', 'webmcp_call classified high risk');

    const evalPreview = summarizeMutationBlastRadius({
      url: 'https://app.example.com/settings',
      steps: [{ action: 'evaluate', expression: 'document.title' }],
    });
    assert.equal(evalPreview.riskLevel, 'high', 'evaluate classified high risk');

    const uploadPreview = summarizeMutationBlastRadius({
      url: 'https://app.example.com/import',
      steps: [{ action: 'upload', files: ['/tmp/data.csv'] }],
    });
    assert.equal(uploadPreview.riskLevel, 'high', 'upload classified high risk');

    const approvalWait = hub.requestMutationApproval({
      threadId: 'thread-validate',
      tabId: 't1',
      backend: 'builtin',
      preview: mutPreview,
      timeoutMs: 3_000,
    });
    const [pendingApp] = hub.listActiveHandoffs();
    assert.ok(pendingApp);
    // Wrong action ('resume') on mutation_approval must be rejected without cancelling
    const badRes = hub.resolveHandoff(pendingApp.id, 'resume');
    assert.equal(badRes.ok, false);
    assert.match(badRes.error || '', /Invalid action/);
    assert.equal(hub.listActiveHandoffs().length, 1, 'handoff remains active after invalid action');
    // Now approve succeeds
    const okRes = hub.resolveHandoff(pendingApp.id, 'approve');
    assert.equal(okRes.ok, true);
    assert.equal((await approvalWait).approved, true);

    // 6b. watchForBarrierClearance NEVER auto-resumes on destructive_confirmation
    let destructivePolls = 0;
    const destructiveWatch = hub.watchForBarrierClearance({
      threadId: 'thread-destr',
      tabId: 'c1',
      backend: 'chrome',
      reason: 'destructive_confirmation',
      message: 'Confirm irreversible deletion',
      barrierUrl: 'https://app.example.com/delete',
      pollMs: 20,
      timeoutMs: 120,
      inspectState: async () => {
        destructivePolls += 1;
        return { url: 'https://app.example.com/other', outline: 'Clean page' };
      },
      detectBarrier: () => ({ escalate: false }),
    });
    const destrRes = await destructiveWatch;
    assert.equal(destrRes.resumed, false);
    assert.equal(destrRes.reason, 'timeout');
    assert.equal(destructivePolls, 0, 'destructive_confirmation never auto-polls');

    // 6c. Same-URL visual CAPTCHA / Chrome auth_required where detectBarrier is false initially
    // MUST NOT auto-resume on same URL, ONLY after actual navigation away!
    let visualPoll = 0;
    const visualWatch = hub.watchForBarrierClearance({
      threadId: 'thread-visual',
      tabId: 'c1',
      backend: 'chrome',
      reason: 'auth_required',
      message: 'Sign in on Chrome',
      barrierUrl: 'https://accounts.example.com/login',
      pollMs: 20,
      timeoutMs: 2_000,
      inspectState: async () => {
        visualPoll += 1;
        if (visualPoll <= 4) {
          return { url: 'https://accounts.example.com/login', outline: '- button "Continue"' };
        }
        return { url: 'https://app.example.com/home', outline: '- heading "Home"' };
      },
      detectBarrier: () => ({ escalate: false }),
    });
    const visualRes = await visualWatch;
    assert.equal(visualRes.resumed, true);
    assert.equal(visualRes.reason, 'cleared');
    assert.equal(visualRes.finalUrl, 'https://app.example.com/home');
    assert.ok(visualPoll >= 5, `expected no premature same-URL resume; polls=${visualPoll}`);

    // 6d. When detectBarrier WAS true initially, same-URL clearance requires >= 2 consecutive clean reads
    // AND pauses while state.controller === 'user'
    let sameUrlPoll = 0;
    const sameUrlWatch = hub.watchForBarrierClearance({
      threadId: 'thread-sameurl',
      tabId: 't1',
      backend: 'builtin',
      reason: '2fa',
      message: 'Enter 2FA code',
      barrierUrl: 'https://app.example.com/spa',
      pollMs: 20,
      timeoutMs: 2_000,
      inspectState: async () => {
        sameUrlPoll += 1;
        if (sameUrlPoll === 1) {
          return { url: 'https://app.example.com/spa', outline: 'Two-factor authentication', controller: 'agent' };
        }
        if (sameUrlPoll === 2) {
          // User holds Take Over -> must NOT count as clean read
          return { url: 'https://app.example.com/spa', outline: 'Dashboard loaded', controller: 'user' };
        }
        // Polls 3 and 4: clean reads on same URL with controller !== 'user' -> resumes on poll 4 (2nd clean read)
        return { url: 'https://app.example.com/spa', outline: 'Dashboard loaded', controller: 'agent' };
      },
      detectBarrier: (s) => ({ escalate: /Two-factor/i.test(s.snapshotText || '') }),
    });
    const sameUrlRes = await sameUrlWatch;
    assert.equal(sameUrlRes.resumed, true);
    assert.equal(sameUrlRes.reason, 'cleared');
    assert.equal(sameUrlPoll, 4, 'paused during user Take Over and required 2 consecutive clean reads on same URL');

    // 6e. cancelHandoffsForThread cancels pending handoffs for that thread only
    const threadAPromise = hub.watchForBarrierClearance({
      threadId: 'thread-A',
      tabId: 't1',
      reason: 'destructive_confirmation',
      timeoutMs: 5_000,
    });
    const threadBPromise = hub.watchForBarrierClearance({
      threadId: 'thread-B',
      tabId: 't2',
      reason: 'destructive_confirmation',
      timeoutMs: 5_000,
    });
    assert.equal(hub.cancelHandoffsForThread('thread-A'), 1);
    assert.equal((await threadAPromise).reason, 'cancelled');
    assert.equal(hub.listActiveHandoffs().length, 1);
    assert.equal(hub.cancelAllHandoffs(), 1);
    assert.equal((await threadBPromise).reason, 'cancelled');

    // 6f. Timeline scrubbing strips Basic auth, Cookie headers, and URL query tokens
    const basicToken = ['Basic', 'dXNlcjpwYXNzMTIzNDU2'].join(' ');
    const cookieHdr = ['Cookie', ': session_id=abc123def456'].join('');
    const scrubbedRun = hub.recordRun({
      threadId: 'thread-scrub',
      goal: `Call with ${basicToken} and ${cookieHdr} on https://api.example.com/v1?access_token=top_secret_val`,
      status: 'done',
      steps: [
        `navigate "https://user:pass99@api.example.com/v1?token=leak_me" -> ok`,
      ],
    });
    const serializedScrub = JSON.stringify(scrubbedRun);
    assert.equal(serializedScrub.includes('dXNlcjpwYXNzMTIzNDU2'), false, 'Basic auth scrubbed');
    assert.equal(serializedScrub.includes('abc123def456'), false, 'Cookie header scrubbed');
    assert.equal(serializedScrub.includes('top_secret_val'), false, 'URL query access_token scrubbed');
    assert.equal(serializedScrub.includes('leak_me'), false, 'step URL query token scrubbed');
    assert.equal(serializedScrub.includes('pass99'), false, 'step URL userinfo scrubbed');
  }

  console.log('✓ browser-copilot tests passed');
} finally {
  clearInterval(keepAlive);
  await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}
