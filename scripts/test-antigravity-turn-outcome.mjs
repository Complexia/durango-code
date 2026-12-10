// Unit tests for Antigravity turn outcome classification (rolling 5-hour usage
// limits, actionable HTTP 403 / appeal / billing notices, and regression guards)
// plus ACP prompt block oversized local file `resource_link` fallback.
//   node --no-warnings scripts/test-antigravity-turn-outcome.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { antigravityFailureFromErrorText } from '../src/main/antigravity-turn-outcome.js';
import { createAntigravityAcpDriver, isAntigravityUnknownModelError } from '../src/main/antigravity-driver.js';
import { EventEmitter } from 'node:events';
import {
  ACP_MAX_AUDIO_BYTES,
  ACP_MAX_IMAGE_BYTES,
  ACP_MAX_TEXT_BYTES,
  ACP_MAX_TOTAL_BYTES,
  buildAcpPromptBlocks,
} from '../src/main/acp-prompt-blocks.js';

const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
};

// --- Part 1: Rolling 5-hour usage limits ------------------------------------

await check('rolling 5-hour usage limit is never retryable and suggests model switch', () => {
  const cases = [
    'RESOURCE_EXHAUSTED (code 429): You have reached the 5-hour usage limit for this model.',
    'Error 429, Message: Five-hour limit exceeded on this model, Status: RESOURCE_EXHAUSTED',
    'Error 503, Message: 5h usage limit reached, Status: UNAVAILABLE',
    'Error 500, Message: reason:ROLLING_5H_LIMIT hit, Status: INTERNAL',
    'RESOURCE_EXHAUSTED (code 429): reason:FIVE_HOUR_QUOTA_EXHAUSTED',
    'Error 429, Message: rolling 5-hour window exceeded, Status: RESOURCE_EXHAUSTED',
    'RESOURCE_EXHAUSTED (code 429): out of quota reason:QUOTA_EXHAUSTED (5-hour window)',
  ];

  for (const text of cases) {
    const outcome = antigravityFailureFromErrorText(text);
    assert.ok(outcome, `expected failure for: ${text}`);
    assert.equal(outcome.code, 'rolling-5h-limit', `expected rolling-5h-limit for: ${text}`);
    assert.equal(outcome.retryable, false, `must never be retryable for: ${text}`);
    assert.equal(outcome.brokenSession, false);
    assert.equal(outcome.suggestModelSwitch, true);
    assert.equal(
      outcome.message,
      '5-hour usage limit reached for this Antigravity model. Select another model to keep working.'
    );
  }
});

await check('rolling 5-hour usage limit formats reset suffix when reset delay or timestamp is present', () => {
  const withDelay = antigravityFailureFromErrorText(
    'RESOURCE_EXHAUSTED (code 429): 5-hour usage limit reached reason:QUOTA_EXHAUSTED quotaResetDelay:2h30m ]',
    { now: Date.UTC(2026, 11, 7, 10, 0, 0) }
  );
  assert.equal(withDelay.code, 'rolling-5h-limit');
  assert.equal(withDelay.retryable, false);
  assert.equal(withDelay.suggestModelSwitch, true);
  assert.match(
    withDelay.message,
    /^5-hour usage limit reached for this Antigravity model\. It resets .+\. Select another model to keep working\.$/
  );

  const withStamp = antigravityFailureFromErrorText(
    'Error 429, Message: Rolling 5-hour usage limit quotaResetTimeStamp:2026-12-07T15:30:00Z, Status: RESOURCE_EXHAUSTED',
    { stopReason: 'refusal' }
  );
  assert.equal(withStamp.code, 'rolling-5h-limit');
  assert.equal(withStamp.retryable, false);
  assert.match(withStamp.message, /It resets /);
  assert.match(withStamp.message, /Select another model to keep working\.$/);
});

await check('unrelated 5xx errors mentioning 5-hour window or rolling 5h remain retryable', () => {
  const transientWindow = antigravityFailureFromErrorText(
    'Error 503, Message: Upstream telemetry lag in 5-hour window, Status: UNAVAILABLE'
  );
  assert.equal(transientWindow.code, undefined);
  assert.equal(transientWindow.retryable, true);
  assert.equal(transientWindow.suggestModelSwitch, undefined);

  const transientRolling = antigravityFailureFromErrorText(
    'Error 503, Message: Temporary failure computing rolling 5h metrics, Status: UNAVAILABLE'
  );
  assert.equal(transientRolling.code, undefined);
  assert.equal(transientRolling.retryable, true);

  const explicitLimit = antigravityFailureFromErrorText('5-hour usage limit reached');
  assert.equal(explicitLimit.code, 'rolling-5h-limit');
  assert.equal(explicitLimit.retryable, false);

  const rateLimitedWindow = antigravityFailureFromErrorText(
    'Error 429, Message: Exceeded 5-hour window, Status: RESOURCE_EXHAUSTED'
  );
  assert.equal(rateLimitedWindow.code, 'rolling-5h-limit');
  assert.equal(rateLimitedWindow.retryable, false);
});

// --- Part 2: HTTP 403 / appeal / billing notices ----------------------------

await check('HTTP 403 strips embedded JSON noise and extracts safe https appeal URL', () => {
  const embeddedJson = JSON.stringify({
    error: {
      code: 403,
      message:
        'Your account has been suspended for violating the Terms of Service. Review or appeal at (https://support.google.com/antigravity/appeal?case=123).',
      status: 'PERMISSION_DENIED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCOUNT_SUSPENDED' }],
    },
  });
  const outcome = antigravityFailureFromErrorText(
    `Error 403, Message: ${embeddedJson}, Status: PERMISSION_DENIED`
  );
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.brokenSession, false);
  assert.equal(outcome.retryable, false);
  assert.equal(
    outcome.message,
    'Your account has been suspended for violating the Terms of Service. Review or appeal at (https://support.google.com/antigravity/appeal?case=123).'
  );
  assert.doesNotMatch(outcome.message, /"details"|type\.googleapis\.com/);
  assert.equal(outcome.actionUrl, 'https://support.google.com/antigravity/appeal?case=123');
  assert.equal(outcome.actionLabel, 'Review & appeal');
});

await check('HTTP 403 billing error picks Manage billing label and strips trailing punctuation', () => {
  const outcome = antigravityFailureFromErrorText(
    'PERMISSION_DENIED (code 403): Billing account is disabled. Update payment at https://console.cloud.google.com/billing/012345].'
  );
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.brokenSession, false);
  assert.equal(outcome.actionUrl, 'https://console.cloud.google.com/billing/012345');
  assert.equal(outcome.actionLabel, 'Manage billing');
});

await check('HTTP 403 generic permission error uses Learn more label and strips stack/protobuf noise', () => {
  const outcome = antigravityFailureFromErrorText(
    'Error 403, Message: Access denied for this project. See <https://antigravity.google/docs/access> [type.googleapis.com/google.rpc.DebugInfo detail]\n    at callUpstream (/app/client.js:91:12), Status: PERMISSION_DENIED'
  );
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.actionUrl, 'https://antigravity.google/docs/access');
  assert.equal(outcome.actionLabel, 'Learn more');
  assert.doesNotMatch(outcome.message, /at callUpstream|type\.googleapis\.com/);
});

await check('HTTP 403 strips nested protobuf bracket blocks completely without stray ] or metadata noise', () => {
  const outcome = antigravityFailureFromErrorText(
    'Error 403, Message: Access denied for this workspace. [type.googleapis.com/google.rpc.ErrorInfo reason:PERMISSION_DENIED metadata:map[k:v]] Please contact support., Status: PERMISSION_DENIED'
  );
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.message, 'Access denied for this workspace. Please contact support.');
  assert.doesNotMatch(outcome.message, /[\[\]]|metadata|PERMISSION_DENIED|type\.googleapis\.com/);
});

await check('HTTP 403 rejects userinfo-spoofed https URLs and returns canonical parsed.href', () => {
  const spoofedOnly = antigravityFailureFromErrorText(
    'Error 403, Message: Account suspended. Appeal at https://accounts.google.com@evil.example/appeal, Status: PERMISSION_DENIED'
  );
  assert.equal(spoofedOnly.code, 'http-403');
  assert.equal('actionUrl' in spoofedOnly, false);
  assert.equal('actionLabel' in spoofedOnly, false);

  const spoofedWithPass = antigravityFailureFromErrorText(
    'Error 403, Message: Account suspended. Appeal at https://accounts.google.com:secret@evil.example/appeal then https://SUPPORT.GOOGLE.COM/antigravity/appeal, Status: PERMISSION_DENIED'
  );
  assert.equal(spoofedWithPass.code, 'http-403');
  assert.equal(spoofedWithPass.actionUrl, 'https://support.google.com/antigravity/appeal');
  assert.equal(spoofedWithPass.actionLabel, 'Review & appeal');
});

await check('HTTP 403 rejects javascript:/http: URLs and skips to first safe https:// URL', () => {
  const unsafeOnly = antigravityFailureFromErrorText(
    'Error 403, Message: Forbidden. See javascript:alert(1) or http://insecure.example/appeal, Status: PERMISSION_DENIED'
  );
  assert.equal(unsafeOnly.code, 'http-403');
  assert.equal(unsafeOnly.retryable, false);
  assert.equal('actionUrl' in unsafeOnly, false);
  assert.equal('actionLabel' in unsafeOnly, false);

  const javascriptPrefixed = antigravityFailureFromErrorText(
    'Error 403, Message: Forbidden javascript:https://evil.example/x and http://plain.example/y, Status: PERMISSION_DENIED'
  );
  assert.equal(javascriptPrefixed.code, 'http-403');
  assert.equal('actionUrl' in javascriptPrefixed, false);

  const mixedUrls = antigravityFailureFromErrorText(
    'Error 403, Message: Terms of service violation: http://insecure.example/ignore then https://support.google.com/tos/appeal"., Status: PERMISSION_DENIED'
  );
  assert.equal(mixedUrls.code, 'http-403');
  assert.equal(mixedUrls.actionUrl, 'https://support.google.com/tos/appeal');
  assert.equal(mixedUrls.actionLabel, 'Review & appeal');
});

await check('HTTP 403 VALIDATION_REQUIRED surfaces validation_url and Verify your account over Learn more', () => {
  const verifyUrl =
    'https://accounts.google.com/v3/signin/continue?plt=abc123&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser';
  const payload =
    'Verification Required\nPERMISSION_DENIED (code 403): Verify your account to continue.\nHTTP 403 Forbidden\nHeaders: {"Content-Type":["text/event-stream"]}\n\n' +
    JSON.stringify({
      error: {
        code: 403,
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            domain: 'example.googleapis.com',
            metadata: {
              validation_error_message: 'Verify your account to continue.',
              validation_learn_more_link_text: 'Learn more',
              validation_learn_more_url: 'https://support.google.com/accounts?p=al_alert',
              validation_url: verifyUrl.replace(/&/g, '\\u0026'),
              validation_url_link_text: 'Verify your account',
            },
            reason: 'VALIDATION_REQUIRED',
          },
          {
            '@type': 'type.googleapis.com/google.rpc.Help',
            links: [
              { description: 'Verify your account', url: verifyUrl },
              { description: 'Learn more', url: 'https://support.google.com/accounts?p=al_alert' },
            ],
          },
        ],
        message: 'Verify your account to continue.',
        status: 'PERMISSION_DENIED',
      },
    });
  const outcome = antigravityFailureFromErrorText(payload);
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.brokenSession, false);
  assert.equal(outcome.message, 'Verify your account to continue.');
  assert.equal(outcome.actionUrl, verifyUrl);
  assert.equal(outcome.actionLabel, 'Verify your account');

  // Non-JSON protobuf/Go map fallback with learn-more listed before validation_url.
  const rawFallback = antigravityFailureFromErrorText(
    `PERMISSION_DENIED (code 403): Verify your account to continue. metadata:map[validation_learn_more_url:https://support.google.com/accounts?p=al_alert validation_url:${verifyUrl}]`
  );
  assert.equal(rawFallback.code, 'http-403');
  assert.equal(rawFallback.actionUrl, verifyUrl);
  assert.equal(rawFallback.actionLabel, 'Verify your account');

  // When only the generic support learn-more URL is present, keep Learn more.
  const learnMoreOnly = antigravityFailureFromErrorText(
    'PERMISSION_DENIED (code 403): Verify your account to continue. See https://support.google.com/accounts?p=al_alert'
  );
  assert.equal(learnMoreOnly.code, 'http-403');
  assert.equal(learnMoreOnly.actionUrl, 'https://support.google.com/accounts?p=al_alert');
  assert.equal(learnMoreOnly.actionLabel, 'Learn more');
});

await check('explicit account-suspension text without Error 403 wrapper still classifies as http-403', () => {
  const outcome = antigravityFailureFromErrorText(
    '\u0012\u0000Your account has been suspended for a Terms of Service violation. Appeal: https://support.google.com/appeal',
    { stopReason: 'refusal' }
  );
  assert.equal(outcome.code, 'http-403');
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.actionUrl, 'https://support.google.com/appeal');
  assert.equal(outcome.actionLabel, 'Review & appeal');
});

await check('existing error classifications remain intact', () => {
  const prepaid = antigravityFailureFromErrorText(
    'RESOURCE_EXHAUSTED (code 429): reason:INSUFFICIENT_PREPAID_BALANCE'
  );
  assert.match(prepaid.message, /prepaid balance is insufficient/i);
  assert.equal(prepaid.retryable, false);

  const quota = antigravityFailureFromErrorText(
    'RESOURCE_EXHAUSTED (code 429): out of quota reason:QUOTA_EXHAUSTED quotaResetDelay:1h30m ]',
    { now: 0 }
  );
  assert.match(quota.message, /quota for this period/);
  assert.equal(quota.code, undefined);
  assert.equal(quota.retryable, false);

  const thinking = antigravityFailureFromErrorText('messages.3.content.0.thinking.signature: Field required');
  assert.equal(thinking.brokenSession, true);
  assert.equal(thinking.retryable, false);

  const rateLimited = antigravityFailureFromErrorText('Error 429, Message: slow down, Status: RESOURCE_EXHAUSTED');
  assert.match(rateLimited.message, /rate limited: slow down/);
  assert.equal(rateLimited.retryable, false);

  const notFound = antigravityFailureFromErrorText('NOT_FOUND (code 404): model missing');
  assert.match(notFound.message, /can't use this model/);
  assert.equal(notFound.retryable, false);

  const entityBlip404 = antigravityFailureFromErrorText(
    'agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.'
  );
  assert.equal(entityBlip404.retryable, true);
  assert.equal(entityBlip404.resumeWith, 'retry');
  assert.doesNotMatch(entityBlip404.message, /can't use this model/);

  const unknownModelKeyMidTurn = antigravityFailureFromErrorText(
    'agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found',
    { reachedModel: true }
  );
  assert.equal(unknownModelKeyMidTurn.retryable, true);
  assert.equal(unknownModelKeyMidTurn.recycleProcess, true);
  assert.equal(unknownModelKeyMidTurn.brokenSession, false);
  assert.equal(unknownModelKeyMidTurn.code, 'unknown-model');
  assert.equal(unknownModelKeyMidTurn.resumeWith, 'continue');

  const unknownModelKeyFirstStep = antigravityFailureFromErrorText(
    'generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found'
  );
  assert.equal(unknownModelKeyFirstStep.retryable, true);
  assert.equal(unknownModelKeyFirstStep.recycleProcess, true);
  assert.equal(unknownModelKeyFirstStep.resumeWith, undefined);

  const midTurn404 = antigravityFailureFromErrorText('Error 404, Message: edge blip, Status: NOT_FOUND', {
    reachedModel: true,
  });
  assert.equal(midTurn404.retryable, true);
  assert.equal(midTurn404.resumeWith, 'continue');

  const transient503 = antigravityFailureFromErrorText('Error 503, Message: backend down, Status: UNAVAILABLE');
  assert.equal(transient503.retryable, true);
});

await check('createAntigravityAcpDriver flags Unknown model ID setup errors for worker recycle', async () => {
  assert.equal(isAntigravityUnknownModelError({ code: -32602, message: 'Unknown model ID: gemini-4-neon-high' }), true);
  assert.equal(isAntigravityUnknownModelError('unknown model key MODEL_PLACEHOLDER_M532: model not found'), true);
  assert.equal(isAntigravityUnknownModelError({ code: -32602, message: 'Invalid parameter' }), false);

  const child = new EventEmitter();
  let driver;
  child.stdin = {
    write(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        if (msg.method === 'initialize') {
          driver.handleMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentInfo: { version: '1.5.27' }, agentCapabilities: {} },
          });
        } else if (msg.method === 'session/new') {
          driver.handleMessage({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'sess-degraded-catalog' },
          });
        } else if (msg.method === 'session/set_model') {
          driver.handleMessage({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Unknown model ID: gemini-4-neon-high' },
          });
        } else if (msg.method === 'session/set_config_option') {
          driver.handleMessage({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Unknown model ID: gemini-4-neon' },
          });
        }
      });
    },
  };

  let fatal = null;
  driver = createAntigravityAcpDriver({
    child,
    cwd: process.cwd(),
    model: {
      id: 'antigravity:gemini-4-neon',
      slug: 'gemini-4-neon',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
    },
    reasoningEffort: 'high',
    promptText: 'Hello',
    accessMode: 'full-access',
    callbacks: {
      onSessionId: () => {},
      onReasoning: () => {},
      onText: () => {},
      onActivity: () => {},
      onTurnEnd: () => {},
      onFatal: (message, meta) => {
        fatal = { message, meta };
      },
    },
  });

  await driver.start();
  assert.ok(fatal, 'expected fatal callback on Unknown model ID');
  assert.match(fatal.message, /Unknown model ID: gemini-4-neon-high/);
  assert.deepEqual(fatal.meta, {
    code: 'unknown-model',
    retryable: true,
    recycleProcess: true,
    promptSent: false,
  });
});

// --- Part 3: ACP prompt blocks oversized local file resource_link fallback --

await check('buildAcpPromptBlocks emits resource_link for oversized text/CSV/PDF/office files without consuming inline budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-acp-oversize-'));
  try {
    const smallTextPath = path.join(dir, 'small.json');
    await fs.writeFile(smallTextPath, '{"ok":true}\n', 'utf8');

    const oversizeLogPath = path.join(dir, 'server.log');
    await fs.writeFile(oversizeLogPath, Buffer.alloc(ACP_MAX_TEXT_BYTES + 4096, 0x61));

    const oversizeCsvPath = path.join(dir, 'export.csv');
    await fs.writeFile(oversizeCsvPath, Buffer.alloc(ACP_MAX_TEXT_BYTES + 1024, 0x62));

    const docxPath = path.join(dir, 'proposal.docx');
    await fs.writeFile(docxPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));

    const hugePdfPath = path.join(dir, 'archive.pdf');
    const hugePdfHandle = await fs.open(hugePdfPath, 'w');
    await hugePdfHandle.truncate(ACP_MAX_TOTAL_BYTES + 1024);
    await hugePdfHandle.close();

    const subDirPath = path.join(dir, 'folder');
    await fs.mkdir(subDirPath);

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    const pngPath = path.join(dir, 'pixel.png');
    await fs.writeFile(pngPath, pngBytes);

    const blocks = await buildAcpPromptBlocks(
      'Analyze attachments',
      [
        { path: hugePdfPath, name: 'Big Archive.pdf' },
        { path: oversizeLogPath },
        { path: oversizeCsvPath, name: 'Metrics.csv' },
        { path: docxPath, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        { path: smallTextPath },
        { path: pngPath, mimeType: 'image/png' },
        { path: subDirPath },
        { path: path.join(dir, 'does-not-exist.log') },
      ],
      { image: true, embeddedContext: true }
    );

    assert.deepEqual(
      blocks.map((b) => b.type),
      ['text', 'resource_link', 'resource_link', 'resource_link', 'resource_link', 'resource', 'image']
    );

    assert.deepEqual(blocks[1], {
      type: 'resource_link',
      uri: pathToFileURL(hugePdfPath).href,
      name: 'Big Archive.pdf',
      mimeType: 'application/pdf',
      size: ACP_MAX_TOTAL_BYTES + 1024,
    });
    assert.deepEqual(blocks[2], {
      type: 'resource_link',
      uri: pathToFileURL(oversizeLogPath).href,
      name: 'server.log',
      mimeType: 'text/plain',
      size: ACP_MAX_TEXT_BYTES + 4096,
    });
    assert.deepEqual(blocks[3], {
      type: 'resource_link',
      uri: pathToFileURL(oversizeCsvPath).href,
      name: 'Metrics.csv',
      mimeType: 'text/csv',
      size: ACP_MAX_TEXT_BYTES + 1024,
    });
    assert.deepEqual(blocks[4], {
      type: 'resource_link',
      uri: pathToFileURL(docxPath).href,
      name: 'proposal.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: 6,
    });
    assert.equal(blocks[5].resource.text, '{"ok":true}\n');
    assert.equal(blocks[6].mimeType, 'image/png');

    // Without embeddedContext, non-media files are not emitted as resource_link.
    const noEmbedded = await buildAcpPromptBlocks(
      'No embedded',
      [{ path: oversizeLogPath }, { path: docxPath }, { path: hugePdfPath }],
      { image: true, embeddedContext: false }
    );
    assert.deepEqual(noEmbedded, [{ type: 'text', text: 'No embedded' }]);

    // Images and audio remain subject to their existing size limits.
    const oversizeImgPath = path.join(dir, 'huge.png');
    const imgHandle = await fs.open(oversizeImgPath, 'w');
    await imgHandle.truncate(ACP_MAX_IMAGE_BYTES + 1);
    await imgHandle.close();

    const oversizeAudioPath = path.join(dir, 'huge.wav');
    const audioHandle = await fs.open(oversizeAudioPath, 'w');
    await audioHandle.truncate(ACP_MAX_AUDIO_BYTES + 1);
    await audioHandle.close();

    const mediaCapped = await buildAcpPromptBlocks(
      'Media caps',
      [{ path: oversizeImgPath }, { path: oversizeAudioPath }],
      { image: true, audio: true, embeddedContext: true }
    );
    assert.deepEqual(mediaCapped, [{ type: 'text', text: 'Media caps' }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

console.log('antigravity turn outcome: ok');
