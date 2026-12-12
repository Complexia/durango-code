// Unit tests for Compiled "Muscle Memory" & Self-Healing Playbooks
// (src/main/browser/playbooks.js). Pure Node ESM, deterministic, offline.
//
//   node --no-warnings scripts/test-browser-playbooks.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SECRET_TYPED } from '../src/main/secret-requests.js';
import {
  CURATED_ROUTE_MAPS,
  compileTrajectoryToPlaybook,
  createPlaybookStore,
  detectSecretMaterial,
  extractPlaybookParams,
  findMatchingRoutes,
  normalizeOrigin,
  playbookIdFor,
  replayPlaybook,
  sanitizeStepForPlaybook,
  substitutePlaybookParams,
} from '../src/main/browser/playbooks.js';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-browser-playbooks-'));
const storeFile = path.join(testRoot, 'browser-playbooks.json');
const store = createPlaybookStore({ filePath: storeFile });

try {
  // 1. Origin normalization, slugging, and parameter extraction/substitution
  assert.equal(normalizeOrigin('https://GitHub.COM/owner/repo?tab=1'), 'https://github.com');
  assert.equal(normalizeOrigin('dashboard.stripe.com/webhooks'), 'https://dashboard.stripe.com');
  assert.equal(playbookIdFor('https://github.com/org/app', 'Create Webhook!'), 'github.com::create-webhook');

  const rawTemplateSteps = [
    { action: 'navigate', url: 'https://github.com/{{owner}}/{{repo}}/settings' },
    {
      action: 'click',
      role: 'button',
      name: '{{buttonLabel}}',
      if_text: '{{expectedSection}}',
      expect: { url_includes: '{{repo}}', text: 'Updated {{repo}}' },
    },
    { action: 'select', query: 'Environment', values: ['{{env}}'] },
  ];
  assert.deepEqual(extractPlaybookParams(rawTemplateSteps), ['owner', 'repo', 'buttonLabel', 'expectedSection', 'env']);

  const substituted = substitutePlaybookParams(rawTemplateSteps, {
    owner: 'acme',
    repo: 'web',
    buttonLabel: 'Save changes',
    expectedSection: 'General',
    env: 'production',
  });
  assert.equal(substituted[0].url, 'https://github.com/acme/web/settings');
  assert.equal(substituted[1].name, 'Save changes');
  assert.equal(substituted[1].if_text, 'General');
  assert.equal(substituted[1].expect.text, 'Updated web');
  assert.deepEqual(substituted[2].values, ['production']);

  assert.throws(
    () => substitutePlaybookParams(rawTemplateSteps, { owner: 'acme' }),
    /Missing required playbook parameter\(s\): repo, buttonLabel, expectedSection, env/
  );

  // 2. Step sanitization: strips ephemeral eN refs, upgrades via refMetaMap, drops unrecoverable ref-only steps
  const refMetaMap = new Map([
    ['e4', { role: 'button', name: 'Deploy now' }],
    ['e7', { role: 'textbox', name: 'Branch name' }],
  ]);

  const upgradedClick = sanitizeStepForPlaybook({ action: 'click', ref: 'e4', tab: 't2' }, { refMetaMap });
  assert.equal(upgradedClick.ok, true);
  assert.equal(upgradedClick.step.ref, undefined, 'ephemeral ref stripped');
  assert.equal(upgradedClick.step.tab, undefined, 'ephemeral tab stripped');
  assert.equal(upgradedClick.step.role, 'button');
  assert.equal(upgradedClick.step.name, 'Deploy now');

  const checkedClick = sanitizeStepForPlaybook(
    { action: 'click', ref: 'e4', expect: { enabled: false }, if_present: { ref: 'e7' } },
    { refMetaMap }
  );
  assert.deepEqual(checkedClick.step.expect.target, { role: 'button', name: 'Deploy now' });
  assert.deepEqual(checkedClick.step.if_present, { role: 'textbox', name: 'Branch name' });
  assert.equal(sanitizeStepForPlaybook({ action: 'snapshot', expect: { target: { ref: 'e99' }, count: 1 } }).ok, false);

  const refOnlyNoMeta = sanitizeStepForPlaybook({ action: 'click', ref: 'e99' });
  assert.equal(refOnlyNoMeta.ok, false);
  assert.equal(refOnlyNoMeta.reason, 'ephemeral_ref_only');

  const fillUpgraded = sanitizeStepForPlaybook(
    {
      action: 'fill',
      fields: [{ ref: 'e7', value: '{{branch}}' }],
      submit_ref: 'e4',
    },
    { refMetaMap }
  );
  assert.equal(fillUpgraded.ok, true);
  assert.equal(fillUpgraded.step.fields[0].ref, undefined);
  assert.equal(fillUpgraded.step.fields[0].role, 'textbox');
  assert.equal(fillUpgraded.step.fields[0].name, 'Branch name');
  assert.equal(fillUpgraded.step.submit_ref, undefined);
  assert.equal(fillUpgraded.step.submit_query, 'Deploy now');

  const dragUpgraded = sanitizeStepForPlaybook(
    { action: 'drag', from_ref: 'e4', to_ref: 'e7' },
    { refMetaMap }
  );
  assert.equal(dragUpgraded.ok, true);
  assert.equal(dragUpgraded.step.from_ref, undefined);
  assert.equal(dragUpgraded.step.to_ref, undefined);
  assert.equal(dragUpgraded.step.from_name, 'Deploy now');
  assert.equal(dragUpgraded.step.to_name, 'Branch name');

  const dragRefOnly = sanitizeStepForPlaybook({ action: 'drag', from_ref: 'e99', to_ref: 'e100' });
  assert.equal(dragRefOnly.ok, false);
  assert.equal(dragRefOnly.reason, 'ephemeral_ref_only');

  // 3. Strict secret safety invariant: NEVER persist secret refs, passwords, tokens, cookies, API keys
  const secretCases = [
    { label: 'dsr ref', step: { action: 'type', name: 'API Key', text: 'dsr_0123456789abcdef0123456789abcdef' } },
    { label: 'SECRET_TYPED symbol', step: { action: 'type', name: 'Search', text: 'anything', [SECRET_TYPED]: true } },
    { label: 'password field literal', step: { action: 'type', name: 'Password', text: 'hunter2!' } },
    { label: 'bearer token', step: { action: 'type', name: 'Header', text: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig123456789' } },
    { label: 'stripe key', step: { action: 'type', query: 'Webhook secret', text: ['sk', 'live', '1234567890abcdef1234567890'].join('_') } },
    { label: 'github pat', step: { action: 'type', query: 'Token input', text: ['ghp', '1234567890abcdefghij1234567890'].join('_') } },
    { label: 'aws key', step: { action: 'type', query: 'Key', text: ['AKIA', 'IOSFODNN7EXAMPLE'].join('') } },
    { label: 'cookie header', step: { action: 'evaluate', expression: 'Cookie: session_id=supersecretcookie123' } },
    { label: 'secretTainted flag', step: { action: 'click', name: 'Continue', secretTainted: true } },
  ];
  for (const tc of secretCases) {
    assert.equal(detectSecretMaterial(tc.step).secret, true, `detectSecretMaterial catches ${tc.label}`);
    const san = sanitizeStepForPlaybook(tc.step);
    assert.equal(san.ok, false, `sanitizeStepForPlaybook rejects ${tc.label}`);
    assert.equal(san.reason, 'secret_tainted', `reason is secret_tainted for ${tc.label}`);
  }

  // Pure {{param}} template in a field (with no literal secret) is allowed
  const templateField = sanitizeStepForPlaybook({ action: 'type', name: 'Search query', text: '{{query}}' });
  assert.equal(templateField.ok, true);

  // compileTrajectoryToPlaybook refuses when touchedSecrets is true OR any step is secret-tainted
  const refusedTouched = compileTrajectoryToPlaybook({
    origin: 'https://dashboard.stripe.com',
    name: 'Open Webhooks',
    steps: [{ action: 'navigate', url: 'https://dashboard.stripe.com/webhooks' }],
    touchedSecrets: true,
  });
  assert.equal(refusedTouched.ok, false);
  assert.equal(refusedTouched.saved, false);
  assert.equal(refusedTouched.reason, 'secret_tainted');

  const refusedStepSecret = compileTrajectoryToPlaybook({
    origin: 'https://dashboard.stripe.com',
    name: 'Login flow',
    steps: [
      { action: 'navigate', url: 'https://dashboard.stripe.com/login' },
      { action: 'type', name: 'Password', text: 'my-secret-pass' },
    ],
  });
  assert.equal(refusedStepSecret.ok, false);
  assert.equal(refusedStepSecret.saved, false);
  assert.equal(refusedStepSecret.reason, 'secret_tainted');

  // Direct store.save also refuses secret-tainted steps
  await assert.rejects(
    () =>
      store.save({
        origin: 'https://example.com',
        name: 'Bad',
        steps: [{ action: 'type', name: 'Token', text: 'dsr_abcdef0123456789abcdef0123456789' }],
      }),
    /secret-tainted/i
  );

  // 4. Compile & atomic persist + list/get/findMatching/delete
  const compiled = compileTrajectoryToPlaybook({
    origin: 'https://dashboard.stripe.com',
    name: 'Check Webhook Endpoint',
    description: 'Opens Stripe webhooks and clicks an endpoint',
    steps: [
      { action: 'navigate', url: 'https://dashboard.stripe.com/webhooks' },
      { action: 'click', role: 'button', name: 'Dismiss banner', if_text: 'Cookie preferences', optional: true },
      { action: 'click', ref: 'e4', expect: { text: '{{endpointName}}' } },
      { action: 'snapshot', mode: 'text' },
    ],
    refMetaMap: new Map([['e4', { role: 'button', name: 'Open endpoint' }]]),
  });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.playbook.id, 'dashboard.stripe.com::check-webhook-endpoint');
  assert.deepEqual(compiled.playbook.params, ['endpointName']);
  assert.equal(compiled.playbook.steps[2].role, 'button');
  assert.equal(compiled.playbook.steps[2].name, 'Open endpoint');
  assert.equal(compiled.playbook.steps[2].ref, undefined);

  const saved = await store.save(compiled.playbook);
  assert.equal(saved.id, 'dashboard.stripe.com::check-webhook-endpoint');
  const rawOnDisk = JSON.parse(await fs.readFile(storeFile, 'utf8'));
  assert.equal(rawOnDisk.version, 1);
  assert.ok(rawOnDisk.playbooks[saved.id], 'persisted atomically to disk');

  const listedStripe = await store.list({ origin: 'https://dashboard.stripe.com' });
  assert.equal(listedStripe.length, 1);
  assert.equal((await store.get('check-webhook-endpoint')).id, saved.id);
  const matched = await store.findMatching({
    url: 'https://dashboard.stripe.com/payments',
    intent: 'check webhook endpoint',
  });
  assert.equal(matched?.id, saved.id);

  // 5. Curated built-in developer route maps: all 8 platforms + deep-link lookups
  const platforms = CURATED_ROUTE_MAPS.map((g) => g.platform);
  for (const expected of [
    'GitHub',
    'Stripe',
    'Cloudflare',
    'Railway',
    'Vercel',
    'Linear',
    'AWS',
    'App Store Connect',
  ]) {
    assert.ok(platforms.includes(expected), `curated route maps include ${expected}`);
  }

  const stripeRoutes = findMatchingRoutes('stripe webhooks');
  assert.ok(stripeRoutes.some((r) => r.url === 'https://dashboard.stripe.com/webhooks'));
  const cfDns = findMatchingRoutes('https://dash.cloudflare.com dns records');
  assert.ok(cfDns.some((r) => r.id === 'cloudflare:dns'));
  const ascTf = findMatchingRoutes('app store connect testflight');
  assert.ok(ascTf.some((r) => r.id === 'asc:testflight'));
  const awsS3 = findMatchingRoutes('aws s3 buckets');
  assert.ok(awsS3.some((r) => r.id === 'aws:s3'));
  const vercelEnv = findMatchingRoutes('vercel environment variables');
  assert.ok(vercelEnv.some((r) => r.id === 'vercel:env'));
  const railwayTokens = findMatchingRoutes('railway tokens');
  assert.ok(railwayTokens.some((r) => r.id === 'railway:tokens'));
  const linearIssues = findMatchingRoutes('linear assigned issues');
  assert.ok(linearIssues.some((r) => r.id === 'linear:my-issues'));
  const ghActions = findMatchingRoutes('github actions secrets');
  assert.ok(ghActions.some((r) => r.id === 'github:repo-secrets'));

  // 6. 0-LLM deterministic replay (with guard skipping + expect pass)
  let pageState = {
    url: 'https://dashboard.stripe.com/',
    text: 'Stripe Dashboard',
    outline: 'Tab t1 · https://dashboard.stripe.com/\n- button "Open endpoint" [ref=e1]',
    refs: [{ ref: 'e1', role: 'button', name: 'Open endpoint' }],
  };
  const executedCalls = [];
  const replayOk = await replayPlaybook({
    playbook: saved,
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    inspectState: async () => pageState,
    persistPlaybook: (updated) => store.save(updated),
    runStep: async (toolName, stepArgs) => {
      executedCalls.push({ toolName, stepArgs });
      if (toolName === 'browser_navigate') {
        pageState = {
          ...pageState,
          url: stepArgs.url,
          text: 'Webhooks list',
          outline: 'Tab t1 · https://dashboard.stripe.com/webhooks\n- button "Open endpoint" [ref=e2]',
          refs: [{ ref: 'e2', role: 'button', name: 'Open endpoint' }],
        };
        return { ok: true, text: `Navigated to ${stepArgs.url}` };
      }
      if (toolName === 'browser_click' && stepArgs.name === 'Open endpoint') {
        pageState = {
          ...pageState,
          text: 'Endpoint prod-hook active',
          outline: 'Tab t1 · https://dashboard.stripe.com/webhooks/we_1\n- heading "prod-hook"',
          refs: [],
        };
        return { ok: true, text: 'Clicked Open endpoint' };
      }
      if (toolName === 'browser_snapshot') {
        return { ok: true, text: 'Endpoint prod-hook active' };
      }
      return { ok: false, text: `Unexpected call ${toolName}` };
    },
  });
  assert.equal(replayOk.ok, true, `0-LLM replay succeeded: ${replayOk.reason || ''}`);
  assert.equal(replayOk.llmCalls, 0, 'deterministic replay uses 0 LLM calls');
  assert.equal(replayOk.stepsRun, 3, '3 steps executed (banner step skipped by if_text guard)');
  assert.equal(replayOk.skippedCount, 1);
  assert.equal(replayOk.playbook.runCount, 1);
  assert.equal(replayOk.playbook.healCount, 0);
  assert.equal(replayOk.lastOutput, 'Endpoint prod-hook active');

  // 7. Read-only enforcement: allows GET navigate/open/snapshot, still blocks mutating click/type/drag
  let roNavRan = false;
  const roReplay = await replayPlaybook({
    playbook: saved,
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    readOnly: true,
    inspectState: async () => ({
      url: 'https://dashboard.stripe.com/webhooks',
      text: 'Webhooks',
      outline: 'Tab t1',
      refs: [],
    }),
    runStep: async (toolName) => {
      if (toolName === 'browser_navigate') {
        roNavRan = true;
        return { ok: true, text: 'Navigated' };
      }
      throw new Error(`runStep should not execute mutating ${toolName} in read-only mode`);
    },
  });
  assert.equal(roNavRan, true, 'read-only replay allows GET navigation');
  assert.equal(roReplay.ok, false);
  assert.equal(roReplay.status, 'blocked');
  assert.match(roReplay.reason, /browser_click is not allowed in read-only mode/i);

  // Pure read-only playbook (navigate + snapshot) succeeds in readOnly mode, upgrading initial navigate -> open when tab is null
  const readOnlyCompiled = compileTrajectoryToPlaybook({
    origin: 'https://news.ycombinator.com',
    name: 'hn-read',
    steps: [
      { action: 'navigate', url: 'https://news.ycombinator.com' },
      { action: 'snapshot', mode: 'text' },
    ],
  });
  assert.equal(readOnlyCompiled.ok, true);
  const roToolsCalled = [];
  const roPureReplay = await replayPlaybook({
    playbook: readOnlyCompiled.playbook,
    tab: null,
    readOnly: true,
    runStep: async (toolName, stepArgs) => {
      roToolsCalled.push({ toolName, stepArgs });
      if (toolName === 'browser_open') return { ok: true, tabId: 'c50', text: 'Opened c50' };
      if (toolName === 'browser_snapshot') return { ok: true, text: 'Top story 1' };
      return { ok: false, text: `Unexpected ${toolName}` };
    },
  });
  assert.equal(roPureReplay.ok, true, `read-only navigate+snapshot playbook succeeds: ${roPureReplay.reason || ''}`);
  assert.equal(roToolsCalled[0].toolName, 'browser_open', 'initial navigate upgrades to open when no tab is active');
  assert.equal(roToolsCalled[1].toolName, 'browser_snapshot');
  assert.equal(roToolsCalled[1].stepArgs.tab, 'c50');
  assert.equal(roPureReplay.llmCalls, 0);

  // Curated GitHub repositories route includes {{user}} template segment
  const ghRoutes = findMatchingRoutes('github repos');
  const ghRepos = ghRoutes.find((r) => r.id === 'github:repos');
  assert.ok(ghRepos, 'github:repos curated route exists');
  assert.equal(ghRepos.url, 'https://github.com/{{user}}?tab=repositories');

  let healCalledOnTakeOver = false;
  const takeOverReplay = await replayPlaybook({
    playbook: saved,
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    runStep: async () => ({ ok: false, text: 'The user is controlling this tab; wait until they hand it back.' }),
    healStep: async () => {
      healCalledOnTakeOver = true;
      return { steps: [] };
    },
  });
  assert.equal(takeOverReplay.ok, false);
  assert.equal(takeOverReplay.status, 'blocked');
  assert.equal(healCalledOnTakeOver, false, 'never attempts to heal past user Take Over');

  // 8. Surgical single-step auto-healing + automatic playbook patch & persistence
  let healInvocations = 0;
  let pageAfterRename = {
    url: 'https://dashboard.stripe.com/webhooks',
    text: 'Webhooks v2',
    outline: 'Tab t1 · https://dashboard.stripe.com/webhooks\n- button "View endpoint details" [ref=e10]',
    refs: [{ ref: 'e10', role: 'button', name: 'View endpoint details' }],
  };
  const healedReplay = await replayPlaybook({
    playbook: await store.get(saved.id),
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    inspectState: async () => pageAfterRename,
    persistPlaybook: (updated) => store.save(updated),
    runStep: async (toolName, stepArgs) => {
      if (toolName === 'browser_navigate') {
        return { ok: true, text: `Navigated to ${stepArgs.url}` };
      }
      if (toolName === 'browser_click') {
        if (stepArgs.name === 'Open endpoint') {
          return { ok: false, text: 'No element matching role "button" name "Open endpoint"' };
        }
        if (stepArgs.name === 'View endpoint details') {
          pageAfterRename = {
            ...pageAfterRename,
            text: 'Endpoint prod-hook active (v2)',
            outline: 'Tab t1 · https://dashboard.stripe.com/webhooks/we_2\n- heading "prod-hook"',
          };
          return { ok: true, text: 'Clicked View endpoint details' };
        }
      }
      if (toolName === 'browser_snapshot') {
        return { ok: true, text: 'Endpoint prod-hook active (v2)' };
      }
      return { ok: false, text: `Unknown step ${toolName}` };
    },
    healStep: async ({ stepIndex, failedStep, error }) => {
      healInvocations += 1;
      assert.equal(stepIndex, 2, 'only broken step 2 sent to healer');
      assert.equal(failedStep.name, 'Open endpoint');
      assert.match(error, /No element matching/);
      return {
        replacementSteps: [
          { action: 'click', role: 'button', name: 'View endpoint details', expect: { text: '{{endpointName}}' } },
        ],
      };
    },
  });
  assert.equal(healedReplay.ok, true, `healed replay succeeded: ${healedReplay.reason || ''}`);
  assert.equal(healedReplay.status, 'healed');
  assert.equal(healInvocations, 1);
  assert.equal(healedReplay.llmCalls, 1);
  assert.equal(healedReplay.healedSteps.length, 1);
  assert.equal(healedReplay.persisted, true);

  // Reload from disk and verify patch persisted + next replay takes 0 LLM calls!
  const reloaded = await store.get(saved.id);
  assert.equal(reloaded.healCount, 1);
  assert.equal(reloaded.runCount, 2);
  assert.equal(reloaded.lastStatus, 'healed');
  assert.equal(reloaded.steps[2].name, 'View endpoint details');

  const secondReplayAfterHeal = await replayPlaybook({
    playbook: reloaded,
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    inspectState: async () => pageAfterRename,
    persistPlaybook: (updated) => store.save(updated),
    runStep: async (toolName, stepArgs) => {
      if (toolName === 'browser_navigate') return { ok: true, text: 'Navigated' };
      if (toolName === 'browser_click' && stepArgs.name === 'View endpoint details') {
        return { ok: true, text: 'Clicked View endpoint details' };
      }
      if (toolName === 'browser_snapshot') return { ok: true, text: 'Done v2' };
      return { ok: false, text: 'Unexpected' };
    },
    healStep: async () => {
      throw new Error('Should not need healing after patch persisted');
    },
  });
  assert.equal(secondReplayAfterHeal.ok, true);
  assert.equal(secondReplayAfterHeal.llmCalls, 0, 'replays healed playbook deterministically with 0 LLM calls');

  // 9. Healer cannot inject secret-tainted replacement steps
  const badHeal = await replayPlaybook({
    playbook: reloaded,
    params: { endpointName: 'prod-hook' },
    tab: 't1',
    inspectState: async () => pageAfterRename,
    runStep: async (toolName) =>
      toolName === 'browser_navigate'
        ? { ok: true, text: 'ok' }
        : { ok: false, text: 'Button missing' },
    healStep: async () => ({
      replacementSteps: [{ action: 'type', name: 'Password', text: 'leaked-password-123' }],
    }),
  });
  assert.equal(badHeal.ok, false);
  assert.equal(badHeal.status, 'heal_rejected');
  assert.match(badHeal.reason, /secret_tainted/);

  // 10. Delete playbook
  assert.equal(await store.remove(saved.id), true);
  assert.equal(await store.get(saved.id), null);
  assert.equal(await store.remove('nonexistent::id'), false);

  // 11. Hardening: detectSecretMaterial catches JSON-stringified body secrets, URL query tokens,
  //     URL userinfo credentials, and Basic auth headers
  const dynApiKeyVal = ['val', '9876543210'].join('_');
  const dynPassVal = ['pass', 'word', '42'].join('-');
  const dynBasicHdr = ['Basic', 'YWRtaW46c2VjcmV0MTIz'].join(' ');
  const extraSecretCases = [
    {
      label: 'JSON-stringified body with sensitive key',
      step: {
        action: 'api',
        url: 'https://api.example.com/v1/auth',
        method: 'POST',
        body: JSON.stringify({ ['api_' + 'key']: dynApiKeyVal, name: 'test' }),
      },
    },
    {
      label: 'JSON-stringified nested array with sensitive key',
      step: {
        action: 'api',
        url: 'https://api.example.com/v1/users',
        method: 'POST',
        body: JSON.stringify([{ user: 'alice', ['pass' + 'word']: dynPassVal }]),
      },
    },
    {
      label: 'URL with ?token= query param',
      step: { action: 'navigate', url: `https://app.example.com/callback?token=${dynApiKeyVal}` },
    },
    {
      label: 'URL with ?api_key= query param',
      step: { action: 'navigate', url: `https://app.example.com/data?api_key=${dynApiKeyVal}` },
    },
    {
      label: 'URL with ?access_token= query param',
      step: { action: 'navigate', url: `https://app.example.com/oauth?access_token=${dynApiKeyVal}` },
    },
    {
      label: 'URL with ?code= query param',
      step: { action: 'navigate', url: `https://app.example.com/oauth?code=${dynApiKeyVal}` },
    },
    {
      label: 'URL with embedded user:pass@ userinfo',
      step: { action: 'navigate', url: `https://alice:${dynPassVal}@app.example.com/private` },
    },
    {
      label: 'Basic auth header string',
      step: { action: 'api', url: 'https://api.example.com/v1', headers: { XCustom: dynBasicHdr } },
    },
  ];
  for (const tc of extraSecretCases) {
    assert.equal(detectSecretMaterial(tc.step).secret, true, `detectSecretMaterial catches ${tc.label}`);
    const san = sanitizeStepForPlaybook(tc.step);
    assert.equal(san.ok, false, `sanitizeStepForPlaybook rejects ${tc.label}`);
    assert.equal(san.reason, 'secret_tainted', `reason is secret_tainted for ${tc.label}`);
  }

  // Pure {{param}} template in URL query param remains allowed
  const templateQueryStep = sanitizeStepForPlaybook({
    action: 'navigate',
    url: 'https://app.example.com/items?page={{pageNum}}',
  });
  assert.equal(templateQueryStep.ok, true);

  console.log('browser playbooks & curated routes: ok');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
}
