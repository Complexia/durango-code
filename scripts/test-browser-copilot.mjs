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
        (e) => e.channel === 'browser:playbooksChanged' && e.payload.playbookId === 'app.example.com::check-usage'
      ),
      'emitted browser:playbooksChanged on promotion'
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

    // 4a. runBrowserGoal executes runRepl on synthesize_repl and tracks synthesizedScripts
    const replCalls = [];
    const timelineEvents = [];
    const synthRun = await runBrowserGoal({
      goal: 'Bulk archive 5 rows',
      tab: 't1',
      playbookStore,
      inspectState: async () => ({
        url: 'https://app.example.com/items',
        outline: '- heading "Items"',
        refs: [],
      }),
      runStep: async () => ({ ok: true, text: 'ok' }),
      runRepl: async ({ code, tab }) => {
        replCalls.push({ code, tab });
        return { ok: true, text: 'Archived 5 items' };
      },
      recordTimeline: (rec) => timelineEvents.push(rec),
      complete: async ({ turn }) => {
        if (turn === 1) {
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
    assert.match(synthRun.text, /repl_scripts=1/);
    assert.equal(timelineEvents.length, 1);
    assert.equal(timelineEvents[0].synthesizedScripts, 1);

    // 4b. synthesize_repl is blocked in readOnly mode (never invokes runRepl)
    let replRanInReadOnly = false;
    const roSynthRun = await runBrowserGoal({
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

  console.log('✓ browser-copilot tests passed');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}
