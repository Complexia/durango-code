import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_REMOTE_STORAGE_WARNING_BYTES,
  RECOMMENDED_ANTIGRAVITY_VERSION,
  compareSemver,
  evaluateAntigravityVersionLag,
  extractSemverVersion,
  formatRemoteAntigravityBackupDetail,
  formatRemoteAntigravityStorageSummary,
  getRecommendedAntigravityVersion,
  getRemoteAntigravityCombinedStorageBytes,
  isRemoteAntigravityStorageWarning,
  maxSemver,
  parseSemver,
  resolveRemoteAntigravityStorageThresholdBytes,
  sanitizeRemoteAntigravityHealth,
} from '../src/remote-antigravity-health.js';
import {
  createAntigravityHealthCollector,
  scanAntigravityBackupBytes,
  scanAntigravityFallbackStorage,
} from '../src/main/remote-antigravity-health.js';
import {
  getAntigravityCliVersion,
  listAntigravityConversations,
  parseConversationsListOutput,
} from '../src/main/antigravity-session-files.js';
import {
  clearCachedAntigravityAcpInfo,
  onCachedAntigravityPlanTierChanged,
  setCachedAntigravityPlanTier,
} from '../src/main/antigravity-models-probe.js';

// ---------------------------------------------------------------------------
// 1. Strict SemVer 2.0.0 parsing, comparison, and version-lag evaluation

{
  assert.deepEqual(parseSemver('1.5.20'), {
    major: 1,
    minor: 5,
    patch: 20,
    prerelease: [],
    normalized: '1.5.20',
  });
  assert.equal(parseSemver('v1.5.20')?.normalized, '1.5.20');
  assert.equal(parseSemver('agy 1.5.20-beta.2+build.42')?.normalized, '1.5.20-beta.2');
  assert.equal(extractSemverVersion('agy 1.5.20-beta.2+build.42'), '1.5.20-beta.2+build.42');
  assert.equal(parseSemver('1.5.20-01a')?.normalized, '1.5.20-01a'); // alphanumeric allows leading 0
  assert.equal(parseSemver('1.5.20+001')?.normalized, '1.5.20'); // build metadata allows leading 0
  assert.equal(parseSemver(''), null);
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(parseSemver(null), null);
  assert.equal(parseSemver(undefined), null);

  // Strict SemVer 2.0.0 rejections: leading zeros, empty build/prerelease, malformed tokens
  assert.equal(parseSemver('1.05.20'), null, 'leading zero in minor must be rejected');
  assert.equal(parseSemver('01.5.20'), null, 'leading zero in major must be rejected');
  assert.equal(parseSemver('1.5.020'), null, 'leading zero in patch must be rejected');
  assert.equal(parseSemver('1.5.20-01'), null, 'leading zero in numeric prerelease must be rejected');
  assert.equal(parseSemver('1.5.20-alpha.01'), null, 'leading zero in dotted numeric prerelease must be rejected');
  assert.equal(parseSemver('1.5.20+'), null, 'empty build metadata must be rejected');
  assert.equal(parseSemver('1.5.20-'), null, 'empty prerelease must be rejected');
  assert.equal(parseSemver('1.5.20+build.'), null, 'trailing dot in build metadata must be rejected');
  assert.equal(parseSemver('1.5.20-alpha..1'), null, 'empty prerelease identifier must be rejected');
  assert.equal(parseSemver('1.5.20.1'), null, '4-part version must be rejected');
  assert.equal(parseSemver('1.5.20+a+b'), null, 'duplicate + in build metadata must be rejected');
  assert.equal(extractSemverVersion('agy 1.5.20+'), null);
  assert.equal(extractSemverVersion('agy 1.05.20'), null);

  assert.equal(compareSemver('1.5.12', '1.5.20'), -1);
  assert.equal(compareSemver('1.5.20', '1.5.20'), 0);
  assert.equal(compareSemver('1.5.25', '1.5.20'), 1);
  assert.equal(compareSemver('1.6.0', '1.5.99'), 1);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  // Pre-release precedence per SemVer 2.0.0
  assert.equal(compareSemver('1.5.20-rc.1', '1.5.20'), -1);
  assert.equal(compareSemver('1.5.20', '1.5.20-rc.1'), 1);
  assert.equal(compareSemver('1.5.20-alpha.2', '1.5.20-alpha.10'), -1);
  assert.equal(compareSemver('1.5.20-alpha.1', '1.5.20-alpha.beta'), -1);
  assert.equal(compareSemver('1.5.20-alpha', '1.5.20-alpha.1'), -1);
  // Numeric prerelease identifiers > Number.MAX_SAFE_INTEGER (9007199254740991)
  assert.equal(
    compareSemver('1.5.20-alpha.9007199254740992', '1.5.20-alpha.9007199254740993'),
    -1,
    'large numeric prerelease identifiers must not lose precision'
  );
  assert.equal(
    compareSemver('1.5.20-alpha.999999999999999999999', '1.5.20-alpha.1000000000000000000000'),
    -1,
    'longer numeric prerelease identifier must compare greater'
  );
  assert.equal(compareSemver('invalid', '1.5.20'), null);

  assert.equal(maxSemver('1.5.20', '1.5.14'), '1.5.20');
  assert.equal(maxSemver('1.5.20', '1.5.25'), '1.5.25');
  assert.equal(maxSemver('1.5.20', null), '1.5.20');
  assert.equal(maxSemver(null, '1.5.25'), '1.5.25');
  assert.equal(maxSemver('bad', 'also-bad'), null);

  assert.equal(getRecommendedAntigravityVersion(null), RECOMMENDED_ANTIGRAVITY_VERSION);
  assert.equal(getRecommendedAntigravityVersion('1.5.14'), '1.5.20');
  assert.equal(getRecommendedAntigravityVersion('1.5.20'), '1.5.20');
  assert.equal(getRecommendedAntigravityVersion('1.5.25'), '1.5.25');

  // Remote lagging behind 1.5.20 floor
  const lagFloor = evaluateAntigravityVersionLag('1.5.12', { localVersion: '1.5.20' });
  assert.equal(lagFloor.lagging, true);
  assert.equal(lagFloor.recommendedVersion, '1.5.20');
  assert.equal(lagFloor.comparedAgainst, 'minimum');
  assert.ok(lagFloor.affectedFeatures.includes('HTTP MCP'));
  assert.ok(lagFloor.affectedFeatures.includes('multi-block tool outputs'));
  assert.ok(lagFloor.affectedFeatures.includes('conversation compaction'));
  assert.match(lagFloor.summary, /1\.5\.12.*1\.5\.20/);

  // Remote equal to 1.5.20 and local is 1.5.20 -> not lagging
  const upToDate = evaluateAntigravityVersionLag('1.5.20', { localVersion: '1.5.20' });
  assert.equal(upToDate.lagging, false);
  assert.equal(upToDate.summary, null);

  // Remote is 1.5.20, local is newer 1.5.25 -> lagging behind local
  const lagLocal = evaluateAntigravityVersionLag('1.5.20', { localVersion: '1.5.25' });
  assert.equal(lagLocal.lagging, true);
  assert.equal(lagLocal.recommendedVersion, '1.5.25');
  assert.equal(lagLocal.comparedAgainst, 'local');
  assert.match(lagLocal.summary, /1\.5\.20.*1\.5\.25/);

  // Remote prerelease 1.5.20-rc.1 lags behind 1.5.20
  const lagPrerelease = evaluateAntigravityVersionLag('1.5.20-rc.1');
  assert.equal(lagPrerelease.lagging, true);

  // Invalid or missing remote version -> not lagging, graceful
  const invalidRemote = evaluateAntigravityVersionLag('unknown');
  assert.equal(invalidRemote.lagging, false);
  assert.equal(invalidRemote.remoteVersion, null);
  console.log('ok  strict SemVer 2.0.0 comparison, large prerelease ints, and version-lag evaluation');
}

// ---------------------------------------------------------------------------
// 2. End-to-end prerelease `agy --version` stdout -> collector -> version lag

{
  const cli = await getAntigravityCliVersion({
    command: '/usr/bin/agy',
    execFile: async () => ({ stdout: 'agy 1.5.20-beta.1+build.7\n', stderr: '' }),
  });
  assert.equal(cli.installed, true);
  assert.equal(cli.version, '1.5.20-beta.1+build.7');

  const collector = createAntigravityHealthCollector({
    getCliVersion: () =>
      getAntigravityCliVersion({
        command: '/usr/bin/agy',
        execFile: async () => ({ stdout: 'agy 1.5.20-beta.1\n', stderr: '' }),
      }),
    listConversations: async () => ({
      ok: true,
      supported: true,
      version: '1.5.20-beta.1',
      totalCount: 3,
      totalBytes: 1024,
      backupCount: null,
      backupBytes: null,
    }),
    scanBackupBytes: async () => null,
  });
  const snap = await collector.refresh();
  assert.equal(snap.cliVersion, '1.5.20-beta.1');
  const lag = evaluateAntigravityVersionLag(snap.cliVersion, { localVersion: '1.5.20' });
  assert.equal(lag.lagging, true, 'real prerelease host must trigger update nudge');
  assert.equal(lag.remoteVersion, '1.5.20-beta.1');
  assert.equal(lag.recommendedVersion, '1.5.20');
  console.log('ok  end-to-end prerelease agy --version stdout preserves prerelease through version-lag nudge');
}

// ---------------------------------------------------------------------------
// 3. Sanitization, plan-tier allowlist, threshold consistency & backup copy

{
  assert.equal(sanitizeRemoteAntigravityHealth(null), null);
  assert.equal(sanitizeRemoteAntigravityHealth('bad'), null);
  assert.equal(sanitizeRemoteAntigravityHealth([]), null);
  assert.equal(sanitizeRemoteAntigravityHealth({ installed: 'yes' }), null);

  const dirty = {
    installed: true,
    cliVersion: '  v1.5.20\n',
    commandPath: '/Users/example/.local/bin/agy',
    unexpectedField: 'should-be-stripped',
    planTier: {
      name: '  Google AI Ultra \u0007 ',
      id: 'g1-ultra-tier',
      upgradeUri: 'https://private.example/upgrade',
      email: 'user@example.com',
    },
    storage: {
      totalBytes: 1_084_479_242.4,
      conversationCount: 171,
      backupBytes: 52_428_800,
      thresholdBytes: 1024 ** 3,
      status: 'warning',
      conversations: [{ id: 'abc', title: 'Secret client project' }],
      dirPath: '/home/user/.gemini/antigravity-cli',
    },
    checkedAt: '2026-11-30T06:00:00Z',
    extraNested: { nestedFlag: true },
  };

  const clean = sanitizeRemoteAntigravityHealth(dirty);
  assert.deepEqual(Object.keys(clean).sort(), ['checkedAt', 'cliVersion', 'installed', 'planTier', 'storage']);
  assert.equal(clean.installed, true);
  assert.equal(clean.cliVersion, '1.5.20');
  assert.deepEqual(clean.planTier, { name: 'Google AI Ultra' }, 'planTier must drop unused raw id');
  assert.deepEqual(clean.storage, {
    totalBytes: 1_084_479_242,
    conversationCount: 171,
    backupBytes: 52_428_800,
    thresholdBytes: 1024 ** 3,
    status: 'warning',
  });
  assert.equal(clean.checkedAt, '2026-11-30T06:00:00.000Z');
  const serialized = JSON.stringify(clean);
  assert.ok(!serialized.includes('should-be-stripped'));
  assert.ok(!serialized.includes('nestedFlag'));
  assert.ok(!serialized.includes('user@example.com'));
  assert.ok(!serialized.includes('.gemini'));
  assert.ok(!serialized.includes('Secret client project'));
  assert.ok(!serialized.includes('upgradeUri'));
  assert.ok(!serialized.includes('g1-ultra-tier'));

  // Sensitive/arbitrary planTier strings (emails, paths, URLs, tokens, huge strings) must be stripped/omitted
  for (const unsafeTier of [
    { name: 'person@example.test', id: 'person@example.test' },
    { name: '/Users/alice/.gemini/antigravity-cli', id: '/etc/passwd' },
    { name: 'C:\\Users\\alice\\secret', id: 'C:\\secret' },
    { name: 'https://private.example/account?token=abc', id: 'https://evil.example' },
    { name: 'Bearer ya29.a0AfH6SM_secret_token', id: 'sk_live_123456' },
    { name: 'Custom Internal Org Name', id: 'org_internal_42' },
    { name: 'a'.repeat(10_000), id: 'b'.repeat(10_000) },
  ]) {
    const sanitized = sanitizeRemoteAntigravityHealth({
      installed: true,
      cliVersion: '1.5.20',
      planTier: unsafeTier,
      checkedAt: '2026-11-30T06:00:00.000Z',
    });
    assert.equal(sanitized.planTier, null, `unsafe planTier must be omitted: ${String(unsafeTier.name).slice(0, 32)}`);
  }

  // Known tier IDs map cleanly to canonical public labels
  assert.deepEqual(
    sanitizeRemoteAntigravityHealth({ installed: true, cliVersion: '1.5.20', planTier: { name: 'Pro', id: 'pro' } })
      .planTier,
    { name: 'Google AI Pro' }
  );
  assert.deepEqual(
    sanitizeRemoteAntigravityHealth({ installed: true, cliVersion: '1.5.20', planTier: { name: 'Free', id: 'free-tier' } })
      .planTier,
    { name: 'Free' }
  );

  // Missing CLI strips version/plan/storage cleanly
  const notInstalled = sanitizeRemoteAntigravityHealth({
    installed: false,
    cliVersion: '1.5.20',
    planTier: { name: 'Pro', id: 'pro' },
    storage: { totalBytes: 100, conversationCount: 1, status: 'ok' },
    checkedAt: '2026-11-30T06:00:00.000Z',
  });
  assert.deepEqual(notInstalled, {
    installed: false,
    cliVersion: null,
    planTier: null,
    storage: null,
    checkedAt: '2026-11-30T06:00:00.000Z',
  });

  // Formatting helpers: backups labeled as ADDITIONAL storage (not "Includes")
  assert.equal(
    formatRemoteAntigravityStorageSummary({
      totalBytes: Math.round(1.01 * 1024 ** 3),
      conversationCount: 171,
      backupBytes: 10 * 1024 ** 2,
      thresholdBytes: null,
      status: 'warning',
    }),
    '1.01 GB · 171 chats'
  );
  assert.equal(
    formatRemoteAntigravityStorageSummary({
      totalBytes: 512,
      conversationCount: 1,
      backupBytes: null,
      thresholdBytes: null,
      status: 'ok',
    }),
    '512 B · 1 chat'
  );
  assert.equal(
    formatRemoteAntigravityBackupDetail({
      totalBytes: 1000,
      conversationCount: 1,
      backupBytes: 15 * 1024 ** 2,
      thresholdBytes: null,
      status: 'ok',
    }),
    '+ 15.0 MB in pre-compact backups'
  );

  // Warning badge & tooltip threshold consistency (never contradicts its own threshold!)
  const twoGiB = 2 * 1024 ** 3;
  const fourGiB = 4 * 1024 ** 3;
  const hostDefaultWarnStorage = {
    totalBytes: twoGiB,
    conversationCount: 50,
    backupBytes: null,
    thresholdBytes: null, // host used its own default 1 GiB
    status: 'warning',
  };
  assert.equal(resolveRemoteAntigravityStorageThresholdBytes(hostDefaultWarnStorage, fourGiB), fourGiB);
  assert.equal(
    isRemoteAntigravityStorageWarning(hostDefaultWarnStorage, fourGiB),
    false,
    '2 GiB usage must not warn under a resolved 4 GiB threshold even if host defaulted to 1 GiB'
  );
  assert.equal(
    isRemoteAntigravityStorageWarning(hostDefaultWarnStorage, null),
    true,
    '2 GiB usage warns when effective threshold resolves to 1 GiB default'
  );

  const hostExplicitOneGiB = {
    totalBytes: twoGiB,
    conversationCount: 50,
    backupBytes: null,
    thresholdBytes: 1024 ** 3,
    status: 'warning',
  };
  assert.equal(resolveRemoteAntigravityStorageThresholdBytes(hostExplicitOneGiB, fourGiB), 1024 ** 3);
  assert.equal(isRemoteAntigravityStorageWarning(hostExplicitOneGiB, fourGiB), true);

  // Combined saved + pre-compact backups evaluated against threshold
  const splitAcrossSavedAndBackups = {
    totalBytes: 600 * 1024 ** 2,
    conversationCount: 25,
    backupBytes: 600 * 1024 ** 2,
    thresholdBytes: 1024 ** 3,
    status: 'ok',
  };
  assert.equal(getRemoteAntigravityCombinedStorageBytes(splitAcrossSavedAndBackups), 1200 * 1024 ** 2);
  assert.equal(isRemoteAntigravityStorageWarning(splitAcrossSavedAndBackups), true);

  assert.equal(
    isRemoteAntigravityStorageWarning({
      totalBytes: DEFAULT_REMOTE_STORAGE_WARNING_BYTES + 1,
      conversationCount: 10,
      backupBytes: null,
      thresholdBytes: null,
      status: 'ok',
    }),
    true
  );
  assert.equal(
    isRemoteAntigravityStorageWarning(
      {
        totalBytes: 600 * 1024 ** 2,
        conversationCount: 10,
        backupBytes: null,
        thresholdBytes: null,
        status: 'ok',
      },
      500 * 1024 ** 2
    ),
    true
  );
  console.log('ok  payload sanitization, plan-tier allowlist, threshold consistency, and backup formatting');
}

// ---------------------------------------------------------------------------
// 4. `agy 1.5.20` pre-compact backup parsing & propagation (probe + seedStorage)

{
  const agy1520Stdout = `Saved conversations: 180 (total 1.07 GB)

ID                                    SIZE      MODIFIED          STATUS  TITLE
11111111-1111-4111-8111-111111111111  42.5 MB   2026-10-12 09:15  idle    Sample conversation

Showing 1 of 180 conversations (use --limit 0 to show all).
180 pre-compact backup(s) use 1.07 GB in /home/example/.gemini/antigravity-cli/conversations_precompact.
`;
  const parsed = parseConversationsListOutput(agy1520Stdout);
  assert.equal(parsed.totalCount, 180);
  assert.equal(parsed.totalBytes, Math.round(1.07 * 1024 ** 3));
  assert.equal(parsed.backupCount, 180);
  assert.equal(parsed.backupBytes, Math.round(1.07 * 1024 ** 3));
  assert.equal(parsed.backupSizeLabel, '1.07 GB');
  assert.equal(parsed.combinedBytes, parsed.totalBytes + parsed.backupBytes);

  // Empty conversations + pre-compact backups still present
  const backupsOnlyStdout = `No saved conversations found.
180 pre-compact backup(s) use 1.07 GB in /home/example/.gemini/antigravity-cli/conversations_precompact.
`;
  const backupsOnly = parseConversationsListOutput(backupsOnlyStdout);
  assert.equal(backupsOnly.totalCount, 0);
  assert.equal(backupsOnly.totalBytes, 0);
  assert.equal(backupsOnly.backupCount, 180);
  assert.equal(backupsOnly.backupBytes, Math.round(1.07 * 1024 ** 3));

  // End-to-end through listAntigravityConversations -> collector (does NOT scan disk when CLI reported backups!)
  let fallbackBackupScans = 0;
  const agy1520Collector = createAntigravityHealthCollector({
    getCliVersion: async () => ({ installed: true, version: '1.5.20', command: '/usr/bin/agy' }),
    listConversations: () =>
      listAntigravityConversations({
        limit: 1,
        sort: 'size',
        command: '/usr/bin/agy',
        execFile: async (_bin, args) => {
          if (args[0] === '--version') return { stdout: 'agy 1.5.20\n', stderr: '' };
          return { stdout: agy1520Stdout, stderr: '' };
        },
      }),
    scanBackupBytes: async () => {
      fallbackBackupScans += 1;
      return 999;
    },
    getStorageThresholdBytes: () => 2 * 1024 ** 3, // 2 GiB: saved 1.07 GiB < 2 GiB, but saved+backup 2.14 GiB > 2 GiB!
  });

  const snap1520 = await agy1520Collector.refresh();
  assert.equal(fallbackBackupScans, 0, 'must use CLI-reported backupBytes directly without scanning disk');
  assert.equal(snap1520.storage.totalBytes, Math.round(1.07 * 1024 ** 3));
  assert.equal(snap1520.storage.backupBytes, Math.round(1.07 * 1024 ** 3));
  assert.equal(snap1520.storage.status, 'warning', 'combined saved + backup bytes must trigger warning');
  assert.ok(!JSON.stringify(snap1520).includes('conversations_precompact'));

  // seedStorage also carries backupBytes and evaluates combined bytes against threshold
  await agy1520Collector.seedStorage({
    ok: true,
    supported: true,
    version: '1.5.20',
    totalCount: 0,
    totalBytes: 0,
    backupCount: 180,
    backupBytes: Math.round(2.5 * 1024 ** 3),
  });
  const seededSnap = agy1520Collector.getCachedSnapshot({ triggerRefresh: false });
  assert.equal(seededSnap.storage.totalBytes, 0);
  assert.equal(seededSnap.storage.backupBytes, Math.round(2.5 * 1024 ** 3));
  assert.equal(seededSnap.storage.status, 'warning', 'backups-only exceeding threshold must warn');
  console.log('ok  agy 1.5.20 pre-compact backup parsing, probe propagation, and seedStorage');
}

// ---------------------------------------------------------------------------
// 5. Cached collector: non-blocking cold read, TTL caching, single-flight dedupe,
//    plan-tier listener hook (ACP + logout)

{
  let currentTime = 1_700_000_000_000;
  let versionCalls = 0;
  let listCalls = 0;
  let backupCalls = 0;
  const updates = [];

  clearCachedAntigravityAcpInfo();
  setCachedAntigravityPlanTier({ name: 'Google AI Pro', id: 'g1-pro-tier' });

  let releaseVersionProbe = null;
  const collector = createAntigravityHealthCollector({
    now: () => currentTime,
    versionTtlMs: 60_000,
    storageTtlMs: 120_000,
    getCliVersion: async () => {
      versionCalls += 1;
      if (versionCalls === 1) {
        await new Promise((resolve) => {
          releaseVersionProbe = resolve;
        });
      }
      return { installed: true, version: '1.5.20', command: '/usr/bin/agy' };
    },
    listConversations: async () => {
      listCalls += 1;
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        totalCount: 171,
        totalBytes: Math.round(1.01 * 1024 ** 3),
        backupCount: null,
        backupBytes: null,
        conversations: [{ id: 'secret-id', title: 'Should never leak' }],
      };
    },
    scanBackupBytes: async () => {
      backupCalls += 1;
      return 12 * 1024 ** 2;
    },
    getStorageThresholdBytes: () => 1024 ** 3,
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  const unsubTier = onCachedAntigravityPlanTierChanged(() => {
    collector.notifyPlanTierChanged();
  });

  try {
    // Cold read is synchronous & non-blocking: returns null while starting ONE refresh
    assert.equal(collector.getCachedSnapshot({ triggerRefresh: true }), null);
    assert.equal(versionCalls, 1);

    // Concurrent reads/refreshes deduplicate onto the single in-flight probe
    const p1 = collector.refresh();
    const p2 = collector.refresh();
    assert.equal(collector.getCachedSnapshot({ triggerRefresh: true }), null);
    assert.equal(versionCalls, 1);
    assert.equal(listCalls, 0);

    releaseVersionProbe();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, r2);
    assert.equal(versionCalls, 1);
    assert.equal(listCalls, 1);
    assert.equal(backupCalls, 1);
    assert.equal(updates.length, 1);
    assert.equal(r1.installed, true);
    assert.equal(r1.cliVersion, '1.5.20');
    assert.deepEqual(r1.planTier, { name: 'Google AI Pro' });
    assert.equal(r1.storage.conversationCount, 171);
    assert.equal(r1.storage.status, 'warning');
    assert.equal(r1.storage.backupBytes, 12 * 1024 ** 2);
    assert.ok(!JSON.stringify(r1).includes('Should never leak'));

    // Within TTL: synchronous getCachedSnapshot + async refresh hit cache with zero subprocesses
    currentTime += 30_000;
    const cached = collector.getCachedSnapshot({ triggerRefresh: true });
    assert.equal(cached.cliVersion, '1.5.20');
    await collector.refresh();
    assert.equal(versionCalls, 1);
    assert.equal(listCalls, 1);

    // Live ACP plan-tier change automatically notifies collector via shared listener
    setCachedAntigravityPlanTier({ name: 'Google AI Ultra', id: 'g1-ultra-tier' });
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1].planTier, { name: 'Google AI Ultra' });
    assert.equal(versionCalls, 1);
    assert.equal(listCalls, 1);

    // Logout clears plan tier and automatically notifies collector via shared listener
    clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
    assert.equal(updates.length, 3);
    assert.equal(updates[2].planTier, null);

    // Advance past version TTL (60s) but within storage TTL (120s): only version re-probes
    currentTime += 35_000; // total +65s
    await collector.refresh();
    assert.equal(versionCalls, 2);
    assert.equal(listCalls, 1);

    // Advance past storage TTL (120s): storage re-probes
    currentTime += 65_000; // total +130s
    await collector.refresh();
    assert.equal(versionCalls, 3);
    assert.equal(listCalls, 2);

    // invalidateStorage clears storage cache so next refresh re-probes storage
    collector.invalidateStorage();
    await collector.refresh();
    assert.equal(versionCalls, 3);
    assert.equal(listCalls, 3);
  } finally {
    unsubTier();
    clearCachedAntigravityAcpInfo();
  }
  console.log('ok  collector non-blocking read, TTL caching, single-flight dedupe, and live ACP/logout tier hook');
}

// ---------------------------------------------------------------------------
// 6. Race protection: in-flight pre-cleanup probe must not overwrite seedStorage
//    or invalidateStorage, and invalidateStorage schedules one follow-up refresh

{
  // Case A: seedStorage during in-flight storage probe
  let releaseStaleProbe = null;
  let listCalls = 0;
  const collectorA = createAntigravityHealthCollector({
    getCliVersion: async () => ({ installed: true, version: '1.5.20', command: '/usr/bin/agy' }),
    listConversations: async () => {
      listCalls += 1;
      await new Promise((resolve) => {
        releaseStaleProbe = resolve;
      });
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        totalCount: 999,
        totalBytes: 2 * 1024 ** 3,
        backupBytes: 500 * 1024 ** 2,
      };
    },
    scanBackupBytes: async () => null,
  });

  const refreshPromise = collectorA.refresh();
  // Wait until the storage probe is actually pending
  while (!releaseStaleProbe) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Seed fresh post-cleanup storage while old probe is still pending
  await collectorA.seedStorage({
    ok: true,
    supported: true,
    version: '1.5.20',
    totalCount: 3,
    totalBytes: 4096,
    backupBytes: 0,
  });
  // Release stale pre-cleanup probe — must be discarded!
  releaseStaleProbe();
  await refreshPromise;
  const afterSeedRace = collectorA.getCachedSnapshot({ triggerRefresh: false });
  assert.equal(afterSeedRace.storage.conversationCount, 3, 'stale in-flight probe must not overwrite seedStorage');
  assert.equal(afterSeedRace.storage.totalBytes, 4096);
  assert.equal(afterSeedRace.storage.backupBytes, null);
  assert.equal(listCalls, 1, 'seedStorage must not trigger a redundant follow-up probe');

  // Case B: invalidateStorage during in-flight storage probe -> discards stale probe & runs one follow-up
  let releaseFirst = null;
  let probeNumber = 0;
  const updatesB = [];
  const collectorB = createAntigravityHealthCollector({
    getCliVersion: async () => ({ installed: true, version: '1.5.20', command: '/usr/bin/agy' }),
    listConversations: async () => {
      probeNumber += 1;
      if (probeNumber === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
        return {
          ok: true,
          supported: true,
          version: '1.5.20',
          totalCount: 500,
          totalBytes: 3 * 1024 ** 3,
          backupBytes: 0,
        };
      }
      return {
        ok: true,
        supported: true,
        version: '1.5.20',
        totalCount: 12,
        totalBytes: 8192,
        backupBytes: 0,
      };
    },
    scanBackupBytes: async () => null,
    onUpdate: (snap) => updatesB.push(snap),
  });

  const pB = collectorB.refresh();
  while (!releaseFirst) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  collectorB.invalidateStorage();
  releaseFirst();
  await pB;

  // Wait for the scheduled follow-up refresh to finish
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && probeNumber < 2) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterInvalidateRace = collectorB.getCachedSnapshot({ triggerRefresh: false });
  assert.equal(probeNumber, 2, 'invalidateStorage during active probe must schedule one follow-up refresh');
  assert.equal(afterInvalidateRace.storage.conversationCount, 12, 'follow-up probe must populate post-cleanup storage');
  assert.equal(afterInvalidateRace.storage.totalBytes, 8192);
  assert.ok(
    updatesB.every((u) => u.storage?.conversationCount !== 500),
    'stale pre-cleanup storage must never be emitted'
  );
  console.log('ok  storageGeneration race protection for seedStorage and invalidateStorage');
}

// ---------------------------------------------------------------------------
// 7. Collector dispose() aborts active probes and suppresses late completions

{
  let capturedSignal = null;
  let releasePending = null;
  let updateCalls = 0;
  let versionCalls = 0;

  const disposable = createAntigravityHealthCollector({
    getCliVersion: async ({ signal } = {}) => {
      versionCalls += 1;
      capturedSignal = signal;
      await new Promise((resolve) => {
        releasePending = resolve;
      });
      return { installed: true, version: '1.5.20', command: '/usr/bin/agy' };
    },
    listConversations: async () => ({
      ok: true,
      supported: true,
      version: '1.5.20',
      totalCount: 5,
      totalBytes: 1024,
      backupBytes: 0,
    }),
    onUpdate: () => {
      updateCalls += 1;
    },
  });

  const pendingRefresh = disposable.refresh();
  while (!releasePending) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(capturedSignal, 'refresh must pass an AbortSignal to probes');
  assert.equal(capturedSignal.aborted, false);

  disposable.dispose();
  assert.equal(capturedSignal.aborted, true, 'dispose() must abort active probe AbortController');

  releasePending();
  const res = await pendingRefresh;
  assert.equal(res, null);
  assert.equal(disposable.getCachedSnapshot({ triggerRefresh: true }), null);
  assert.equal(await disposable.refresh(), null);
  assert.equal(versionCalls, 1, 'disposed collector must not start new probes');
  assert.equal(updateCalls, 0, 'disposed collector must never emit late notifications');
  console.log('ok  collector dispose() aborts active probes and blocks late completions');
}

// ---------------------------------------------------------------------------
// 8. Missing `agy` and probe error resilience

{
  let nowMs = 1_700_000_000_000;
  let listCalled = false;
  let versionCalls = 0;

  const missingCollector = createAntigravityHealthCollector({
    now: () => nowMs,
    missingCliTtlMs: 30_000,
    getCliVersion: async () => {
      versionCalls += 1;
      return { installed: false, version: null, command: null };
    },
    listConversations: async () => {
      listCalled = true;
      return { ok: true, totalBytes: 0, totalCount: 0 };
    },
  });

  const snap = await missingCollector.refresh();
  assert.equal(snap.installed, false);
  assert.equal(snap.cliVersion, null);
  assert.equal(snap.planTier, null);
  assert.equal(snap.storage, null);
  assert.equal(listCalled, false);

  // Cached for missingCliTtlMs
  nowMs += 10_000;
  await missingCollector.refresh();
  assert.equal(versionCalls, 1);

  nowMs += 25_000;
  await missingCollector.refresh();
  assert.equal(versionCalls, 2);

  // Probe throwing never throws unhandled rejection
  const errorCollector = createAntigravityHealthCollector({
    now: () => nowMs,
    getCliVersion: async () => {
      throw new Error('ENOENT');
    },
  });
  const errSnap = await errorCollector.refresh();
  assert.equal(errSnap.installed, false);
  console.log('ok  missing agy and probe error resilience');
}

// ---------------------------------------------------------------------------
// 9. Fallback storage scan (older agy < 1.5.19), conversations_precompact backups,
//    symlink rejection, entry-cap fail-closed, permission error, and dir-swap TOCTOU

{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-remote-agy-health-'));
  try {
    // Absent ~/.gemini/antigravity-cli -> ok: true, 0 chats (ENOENT only!)
    const absentHome = path.join(tmpRoot, 'empty-home');
    fs.mkdirSync(absentHome, { recursive: true });
    const absentResult = await scanAntigravityFallbackStorage({ homeDir: absentHome });
    assert.deepEqual(absentResult, { ok: true, totalBytes: 0, conversationCount: 0 });
    assert.equal(await scanAntigravityBackupBytes({ homeDir: absentHome }), null);

    // Realistic layout: conversations + conversations_precompact
    const cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
    const convDir = path.join(cliHome, 'conversations');
    const precompactDir = path.join(cliHome, 'conversations_precompact');
    const outsideFile = path.join(tmpRoot, 'outside.db');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(precompactDir, { recursive: true });
    fs.writeFileSync(path.join(convDir, 'conv-1.db'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(convDir, 'conv-1.db-wal'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(convDir, 'conv-2.pb'), Buffer.alloc(2048));
    fs.writeFileSync(path.join(convDir, 'conv-1.db.bak'), Buffer.alloc(512));
    fs.writeFileSync(path.join(precompactDir, 'conv-1.pb'), Buffer.alloc(1536));
    fs.writeFileSync(outsideFile, Buffer.alloc(100_000));
    fs.symlinkSync(outsideFile, path.join(convDir, 'evil-link.db'));
    fs.symlinkSync(outsideFile, path.join(precompactDir, 'evil-backup.pb'));

    const fallback = await scanAntigravityFallbackStorage({ homeDir: tmpRoot });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.conversationCount, 2, 'symlinked .db must not be counted');
    assert.equal(fallback.totalBytes, 4096 + 1024 + 2048, 'symlinked file bytes must not be included');

    const backupBytes = await scanAntigravityBackupBytes({ homeDir: tmpRoot });
    assert.equal(backupBytes, 512 + 1536, 'must scan conversations_precompact and ignore symlinks');

    // Entry cap exceeded must fail closed (unavailable) instead of silently truncating
    const capped = await scanAntigravityFallbackStorage({ homeDir: tmpRoot, maxEntries: 2 });
    assert.equal(capped.ok, false, 'exceeding entry cap must fail closed');
    assert.equal(capped.reason, 'entry-cap-exceeded');

    // Directory identity swap TOCTOU must discard the measurement
    const swapHome = path.join(tmpRoot, 'swap-home');
    const swapCliHome = path.join(swapHome, '.gemini', 'antigravity-cli');
    const swapConvDir = path.join(swapCliHome, 'conversations');
    const swapReplacement = path.join(swapCliHome, 'conversations-new');
    fs.mkdirSync(swapConvDir, { recursive: true });
    fs.mkdirSync(swapReplacement, { recursive: true });
    fs.writeFileSync(path.join(swapConvDir, 'conv-a.pb'), Buffer.alloc(1024));
    const swapped = await scanAntigravityFallbackStorage({
      homeDir: swapHome,
      onBeforeVerify: async () => {
        fs.renameSync(swapConvDir, path.join(swapCliHome, 'conversations-old'));
        fs.renameSync(swapReplacement, swapConvDir);
      },
    });
    assert.equal(swapped.ok, false, 'swapped directory inode must discard measurement');
    assert.equal(swapped.reason, 'dir-changed');

    // Symlinked conversations directory must fail closed (not "0 chats")
    const linkHome = path.join(tmpRoot, 'link-home');
    const linkCliHome = path.join(linkHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(linkCliHome, { recursive: true });
    fs.symlinkSync(convDir, path.join(linkCliHome, 'conversations'));
    const symlinkDirResult = await scanAntigravityFallbackStorage({ homeDir: linkHome });
    assert.equal(symlinkDirResult.ok, false, 'symlinked conversations dir must return unavailable, not 0 chats');

    // Permission error must return unavailable, not 0 chats (skip only if running as root)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const permHome = path.join(tmpRoot, 'perm-home');
      const permConvDir = path.join(permHome, '.gemini', 'antigravity-cli', 'conversations');
      fs.mkdirSync(permConvDir, { recursive: true });
      fs.writeFileSync(path.join(permConvDir, 'conv-x.pb'), Buffer.alloc(1024));
      fs.chmodSync(permConvDir, 0o000);
      try {
        const permResult = await scanAntigravityFallbackStorage({ homeDir: permHome });
        assert.equal(permResult.ok, false, 'unreadable conversations dir must return unavailable, not 0 chats');
      } finally {
        fs.chmodSync(permConvDir, 0o700);
      }
    }

    // Older agy (1.5.12) uses fallback scan automatically instead of `agy conversations list`
    let listCalled = false;
    const oldAgyCollector = createAntigravityHealthCollector({
      getCliVersion: async () => ({ installed: true, version: '1.5.12', command: '/usr/bin/agy' }),
      listConversations: async () => {
        listCalled = true;
        return { ok: false, reason: 'unsupported-version' };
      },
      scanFallbackStorage: () => scanAntigravityFallbackStorage({ homeDir: tmpRoot }),
      scanBackupBytes: () => scanAntigravityBackupBytes({ homeDir: tmpRoot }),
    });
    const oldSnap = await oldAgyCollector.refresh();
    assert.equal(listCalled, false);
    assert.equal(oldSnap.installed, true);
    assert.equal(oldSnap.cliVersion, '1.5.12');
    assert.equal(oldSnap.storage.conversationCount, 2);
    assert.equal(oldSnap.storage.totalBytes, 4096 + 1024 + 2048);
    assert.equal(oldSnap.storage.backupBytes, 512 + 1536);
    assert.equal(oldSnap.storage.status, 'ok');
    console.log('ok  fallback scan, conversations_precompact backups, symlink/cap/perm/TOCTOU safety');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('All remote Antigravity health unit tests passed.');
