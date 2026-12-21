// Guards that Durango Code reads Antigravity's plan limits strictly through
// the official `agy usage --json` CLI probe (never Google's internal Cloud
// Code API or agy's OAuth token/keyring), plus unit tests for Antigravity
// usage parsing and native Antigravity skills discovery (antigravity-skills.js).
//   node --no-warnings scripts/test-antigravity-skills-and-limits.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as providerUsageLimits from '../src/main/provider-usage-limits.js';
import {
  MAX_SCAN_BYTES,
  MAX_SCAN_ENTRIES,
  MAX_SKILL_BYTES,
  discoverAntigravitySkills,
  mergeAntigravitySlashCommands,
  parseAntigravitySkillFrontmatter,
} from '../src/main/antigravity-skills.js';
import { createAntigravitySessionManager } from '../src/main/antigravity-session-manager.js';
import {
  antigravityEnvForOptions,
  validateAntigravityAutoCompactOverride,
} from '../src/main/command-for-model.js';

const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
};

const writeSkill = async (dir, content) => {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), content, 'utf8');
};

// --- Part 1: Antigravity limits strictly via `agy usage --json` ---------------
//
// Antigravity exposes an official CLI probe (`agy usage --json`). Durango must
// only invoke `agy` and must never read agy's OAuth token/keyring or call
// Google's internal Cloud Code endpoints directly.

const srcDir = fileURLToPath(new URL('../src/', import.meta.url));

await check('provider-usage-limits exports Antigravity CLI reader and no keyring reader', () => {
  assert.equal(typeof providerUsageLimits.antigravityLimitsFromCliUsage, 'function');
  assert.equal(typeof providerUsageLimits.readAntigravityLimits, 'function');
  const keyringNames = Object.keys(providerUsageLimits).filter((name) => /keyring/i.test(name));
  assert.deepEqual(keyringNames, []);
});

await check('antigravityLimitsFromCliUsage parses multi-group buckets, orders 5h before weekly, and drops zero reset times', () => {
  const report = providerUsageLimits.antigravityLimitsFromCliUsage({
    conversation_id: '',
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Within each group, models share a weekly limit and a 5-hour limit.',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.975,
                reset_time: '2026-12-13T02:39:38Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.8,
                reset_time: '2026-12-07T04:09:13Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '1970-01-01T00:00:00Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0,
                reset_time: '0001-01-01T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  });

  assert.equal(report.status, 'ok');
  assert.deepEqual(
    report.windows.map((w) => [w.id, w.label, Math.round(w.usedPercent * 100) / 100, w.windowMinutes, w.resetsAt]),
    [
      ['gemini-5h', 'Gemini Models · 5-hour', 20, 300, Date.parse('2026-12-07T04:09:13Z')],
      ['gemini-weekly', 'Gemini Models · Weekly', 2.5, 10080, Date.parse('2026-12-13T02:39:38Z')],
      ['3p-5h', 'Claude and GPT models · 5-hour', 100, 300, null],
      ['3p-weekly', 'Claude and GPT models · Weekly', 0, 10080, null],
    ]
  );
  assert.equal(report.windows[0].detail, 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon');
});

await check('antigravityLimitsFromCliUsage handles agy 1.6.x counted buckets, unavailable buckets, and informational Workspace groups', () => {
  const counted = providerUsageLimits.antigravityLimitsFromCliUsage({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'counted-only', name: 'Daily Requests', window: 'daily', remaining_amount: 42 },
              {
                id: 'counted-total',
                name: 'Weekly Requests',
                window: 'weekly',
                remaining_amount: 25,
                total_amount: 100,
              },
              { id: 'missing-data', name: 'Five Hour Limit Remaining', window: '5h' },
            ],
          },
          {
            name: 'Workspace Shared Pool',
            description: 'Quota is shared across your organization.',
            buckets: [],
          },
        ],
      },
    },
  });

  assert.equal(counted.status, 'ok');
  assert.equal(counted.windows.length, 3);
  assert.equal(counted.windows[0].id, 'missing-data');
  assert.equal(counted.windows[0].usedPercent, null);
  assert.equal(counted.windows[0].status, 'unavailable');
  assert.equal(counted.windows[0].valueText, 'Quota info unavailable');
  assert.equal(counted.windows[1].id, 'counted-only');
  assert.equal(counted.windows[1].usedPercent, null);
  assert.equal(counted.windows[1].remainingAmount, 42);
  assert.equal(counted.windows[1].valueText, '42 remaining');
  assert.equal(counted.windows[2].id, 'counted-total');
  assert.equal(counted.windows[2].usedPercent, 75);
  assert.equal(counted.windows[2].valueText, '25 remaining');
  assert.equal(counted.extra, 'Workspace Shared Pool: Quota is shared across your organization.');

  // Informational-only plan with zero metered buckets surfaces its note via extra.
  const infoOnly = providerUsageLimits.antigravityLimitsFromCliUsage({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Google Workspace',
            description: 'Managed shared-pool quota.',
            buckets: [],
          },
        ],
      },
    },
  });
  assert.equal(infoOnly.status, 'ok');
  assert.deepEqual(infoOnly.windows, []);
  assert.equal(infoOnly.extra, 'Google Workspace: Managed shared-pool quota.');
});

await check('readAntigravityLimits handles CLI states cleanly without calling fetch', async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    throw new Error('network disabled in this test');
  };
  try {
    // 1. Missing binary.
    const missing = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => null,
    });
    assert.equal(missing.status, 'unavailable');
    assert.match(missing.detail, /Install the Antigravity CLI/);

    // 2. Success via `agy usage --json`.
    let invokedArgs = null;
    const ok = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async (_bin, args) => {
        invokedArgs = args;
        return {
          ok: true,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-07T04:09:13Z' },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
          timedOut: false,
        };
      },
    });
    assert.deepEqual(invokedArgs, ['usage', '--json']);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.windows.length, 1);
    assert.equal(Math.round(ok.windows[0].usedPercent), 10);

    // 3. Signed out.
    const signedOut = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({
        ok: false,
        stdout: '',
        stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.',
        timedOut: false,
      }),
    });
    assert.equal(signedOut.status, 'signed-out');
    assert.match(signedOut.detail, /Settings → Providers/);

    // 4. Signed out with GEMINI_API_KEY set.
    const apiKeyOnly = await providerUsageLimits.readAntigravityLimits({
      env: { GEMINI_API_KEY: 'test-key' },
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({
        ok: false,
        stdout: '',
        stderr: 'Error: Please sign in to view account usage.',
        timedOut: false,
      }),
    });
    assert.equal(apiKeyOnly.status, 'unavailable');
    assert.match(apiKeyOnly.detail, /API keys have no plan limits/);

    // 5. Older `agy` without `usage` subcommand.
    const olderCli = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({
        ok: false,
        stdout: '',
        stderr: 'Error: unexpected argument "usage".\nPrompts are read only from -p/--print.',
        timedOut: false,
      }),
    });
    assert.equal(olderCli.status, 'unavailable');
    assert.match(olderCli.detail, /Update the Antigravity CLI/);

    // 6. Expired session.
    const expired = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({
        ok: false,
        stdout: '',
        stderr: 'Error: OAuth token expired. Please re-authenticate.',
        timedOut: false,
      }),
    });
    assert.equal(expired.status, 'expired');

    // 7. Verification required (HTTP 403 VALIDATION_REQUIRED).
    const verifyRequired = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({
        ok: false,
        stdout: '',
        stderr:
          'PERMISSION_DENIED (code 403): Verify your account to continue. reason: VALIDATION_REQUIRED https://support.google.com/accounts?p=al_alert',
        timedOut: false,
      }),
    });
    assert.equal(verifyRequired.status, 'error');
    assert.equal(verifyRequired.code, 'verification-required');
    assert.match(verifyRequired.detail, /account verification/i);

    // 8. Timeout.
    const timedOut = await providerUsageLimits.readAntigravityLimits({
      env: {},
      resolveAgyBin: async () => '/usr/local/bin/agy',
      runCli: async () => ({ ok: false, stdout: '', stderr: '', timedOut: true }),
    });
    assert.equal(timedOut.status, 'error');
    assert.match(timedOut.detail, /Timed out/);

    assert.deepEqual(urls, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('providerUsageCacheTtlMs throttles background Antigravity probes and backs off on verification', () => {
  const t0 = Date.UTC(2026, 11, 10, 9, 0, 0);
  // Healthy background Antigravity caches for 60 minutes.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'ok', at: t0, windows: [{ id: '5h', usedPercent: 25, resetsAt: t0 + 3 * 3600_000 }] },
      { background: true, now: t0 + 10 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_BACKGROUND_HEALTHY_CACHE_MS
  );
  // Near-limit (>=80%) refreshes faster (15 minutes) in background.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'ok', at: t0, windows: [{ id: '5h', usedPercent: 85, resetsAt: t0 + 2 * 3600_000 }] },
      { background: true, now: t0 + 10 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_BACKGROUND_NEAR_LIMIT_CACHE_MS
  );
  // Once an exhausted/near-limit window's reset time passes, allow refresh after the 5-minute floor.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'ok', at: t0, windows: [{ id: '5h', usedPercent: 100, resetsAt: t0 + 6 * 60_000 }] },
      { background: true, now: t0 + 7 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_BACKGROUND_MIN_RESET_CACHE_MS
  );
  // Verification-required backs off 2 hours in background and 15 minutes interactively.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'error', code: 'verification-required', at: t0 },
      { background: true, now: t0 + 10 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_VERIFICATION_BACKOFF_MS
  );
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'error', code: 'verification-required', at: t0 },
      { background: false, now: t0 + 2 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_INTERACTIVE_VERIFICATION_CACHE_MS
  );
  // Signed-out/expired backs off 2 hours in background, but stays 60s interactively.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'signed-out', at: t0 },
      { background: true, now: t0 + 10 * 60_000 }
    ),
    providerUsageLimits.ANTIGRAVITY_VERIFICATION_BACKOFF_MS
  );
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'antigravity',
      { status: 'ok', at: t0, windows: [] },
      { background: false, now: t0 + 30_000 }
    ),
    60_000
  );
  // Other providers keep the 60s cache window even in background.
  assert.equal(
    providerUsageLimits.providerUsageCacheTtlMs(
      'claude',
      { status: 'ok', at: t0, windows: [] },
      { background: true, now: t0 + 30_000 }
    ),
    60_000
  );
});

await check('readProviderUsageLimits reads Antigravity without calling globalThis.fetch', async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    throw new Error('network disabled in this test');
  };
  try {
    const only = await providerUsageLimits.readProviderUsageLimits({ force: true, providers: ['antigravity'] });
    assert.ok(only.antigravity && typeof only.antigravity.status === 'string');
    assert.equal(typeof only.antigravity.at, 'number');
    assert.deepEqual(urls, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('no app source calls Google Cloud Code or reads agy\'s OAuth token', async () => {
  const banned = [
    [/cloudcode-pa|cloudcode\.googleapis|v1internal:/i, 'Google Cloud Code internal API'],
    [/antigravity\/hub/i, 'borrowed Antigravity User-Agent'],
    [/loadCodeAssist|retrieveUserQuotaSummary|fetchAvailableModels/, 'Cloud Code quota call'],
    [/['"]-s['"],\s*['"]gemini['"]|gemini:antigravity|['"]service['"],\s*['"]gemini['"]/, "agy's keyring item"],
  ];
  // provider-sign-in-watch.js only stats the token file (mtime + size) to
  // notice sign-in changes; it never opens it.
  const tokenFileAllowed = new Set([path.join('main', 'provider-sign-in-watch.js')]);
  const hits = [];
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!/\.(m?js|cjs|tsx?)$/.test(entry.name)) continue;
      const rel = path.relative(srcDir, full);
      const text = await fs.readFile(full, 'utf8');
      for (const [pattern, label] of banned) if (pattern.test(text)) hits.push(`${rel}: ${label}`);
      if (/antigravity-oauth-token/.test(text) && !tokenFileAllowed.has(rel)) hits.push(`${rel}: agy OAuth token file`);
    }
  };
  await walk(srcDir);
  assert.deepEqual(hits, []);
});

// --- Part 2: Antigravity skills discovery ------------------------------------

await check('budget constants match specification', () => {
  assert.equal(MAX_SCAN_BYTES, 8_000_000);
  assert.equal(MAX_SCAN_ENTRIES, 10_000);
  assert.equal(MAX_SKILL_BYTES, 1_000_000);
});

await check('parseAntigravitySkillFrontmatter handles quotes, folded blocks, wrapped lines, and BOM', () => {
  assert.deepEqual(
    parseAntigravitySkillFrontmatter(
      '\uFEFF---\nname: "quoted-skill"\ndescription: >-\n  First line\n  second line.\n---\n# Body\n'
    ),
    { name: 'quoted-skill', description: 'First line second line.' }
  );
  assert.deepEqual(
    parseAntigravitySkillFrontmatter(
      "---\nname: 'single-skill'\ndescription: 'It''s quoted'\n---\n"
    ),
    { name: 'single-skill', description: "It's quoted" }
  );
  assert.deepEqual(
    parseAntigravitySkillFrontmatter(
      '---\nname: plain-wrap\ndescription: Starts here\n  continues here\n---\n'
    ),
    { name: 'plain-wrap', description: 'Starts here continues here' }
  );
});

await check('discoverAntigravitySkills respects root priority order, scopes, and large-file 64 KB head read', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-priority-'));
  try {
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');

    // Root 1: <home>/.gemini/config/skills (user) — highest priority
    await writeSkill(path.join(homeDir, '.gemini', 'config', 'skills', 's-collide-1'), '---\nname: collide-1\ndescription: from root 1\n---\n');
    await writeSkill(path.join(homeDir, '.gemini', 'config', 'skills', 'only-root-1'), '---\nname: only-root-1\ndescription: user config\n---\n');

    // Root 2: <cwd>/.gemini/skills (project)
    await writeSkill(path.join(cwd, '.gemini', 'skills', 's-collide-1'), '---\nname: collide-1\ndescription: from root 2\n---\n');
    await writeSkill(path.join(cwd, '.gemini', 'skills', 's-collide-2'), '---\nname: collide-2\ndescription: from root 2\n---\n');

    // Root 3: <home>/.gemini/antigravity-cli/skills (user)
    await writeSkill(path.join(homeDir, '.gemini', 'antigravity-cli', 'skills', 's-collide-2'), '---\nname: collide-2\ndescription: from root 3\n---\n');
    await writeSkill(path.join(homeDir, '.gemini', 'antigravity-cli', 'skills', 's-collide-3'), '---\nname: collide-3\ndescription: from root 3\n---\n');

    // Root 4: <cwd>/.agents/skills (project)
    await writeSkill(path.join(cwd, '.agents', 'skills', 's-collide-3'), '---\nname: collide-3\ndescription: from root 4\n---\n');
    await writeSkill(path.join(cwd, '.agents', 'skills', 's-collide-4'), '---\nname: collide-4\ndescription: from root 4\n---\n');

    // Root 5: <cwd>/.agent/skills (project) — includes large (200 KB) SKILL.md and directory-name fallback
    await writeSkill(path.join(cwd, '.agent', 'skills', 's-collide-4'), '---\nname: collide-4\ndescription: from root 5\n---\n');
    await writeSkill(
      path.join(cwd, '.agent', 'skills', 'large-doc'),
      `---\nname: large-doc\ndescription: Leading frontmatter\n---\n${'x'.repeat(200_000)}`
    );
    await writeSkill(path.join(cwd, '.agent', 'skills', 'fallback-dir-name'), '# No frontmatter\n');

    const skills = await discoverAntigravitySkills({ cwd, homeDir });
    const byName = Object.fromEntries(skills.map((s) => [s.name, s]));

    // Sorted alphabetically.
    assert.deepEqual(
      skills.map((s) => s.name),
      [...skills.map((s) => s.name)].sort((a, b) => a.localeCompare(b))
    );

    assert.equal(byName['collide-1'].description, 'from root 1');
    assert.equal(byName['collide-1'].scope, 'user');
    assert.equal(byName['collide-2'].description, 'from root 2');
    assert.equal(byName['collide-2'].scope, 'project');
    assert.equal(byName['collide-3'].description, 'from root 3');
    assert.equal(byName['collide-3'].scope, 'user');
    assert.equal(byName['collide-4'].description, 'from root 4');
    assert.equal(byName['collide-4'].scope, 'project');
    assert.equal(byName['large-doc'].description, 'Leading frontmatter');
    assert.equal(byName['large-doc'].argumentHint, '');
    assert.equal(byName['fallback-dir-name'].description, '');
    assert.equal(byName['fallback-dir-name'].scope, 'project');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills honors skills.json inherits, entries, include_only, exclude, cycle detection, and max depth 10', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-manifest-'));
  try {
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');

    // Shared skills referenced via project .agents/skills.json
    await writeSkill(path.join(cwd, 'team-skills', 'lint'), '---\nname: lint\ndescription: Team linter\n---\n');
    await writeSkill(path.join(cwd, 'team-skills', 'experimental-foo'), '---\nname: experimental-foo\ndescription: Excluded by regex\n---\n');

    // Home-relative skills referenced via ~/.gemini/config/skills.json
    await writeSkill(path.join(homeDir, 'my-extra', 'personal-tool'), '---\nname: personal-tool\ndescription: Personal\n---\n');
    await writeSkill(path.join(homeDir, 'my-extra', 'skipped-tool'), '---\nname: skipped-tool\ndescription: Not in include_only\n---\n');

    // Inherited manifest with cycle: shared-a.json -> shared-b.json -> shared-a.json
    await writeSkill(path.join(root, 'shared-skills', 'keep-me'), '---\nname: keep-me\ndescription: Inherited kept\n---\n');
    await writeSkill(path.join(root, 'shared-skills', 'drop-me'), '---\nname: drop-me\ndescription: Inherited dropped\n---\n');
    await writeSkill(path.join(root, 'shared-skills', 'not-listed'), '---\nname: not-listed\ndescription: Outside include_only\n---\n');

    await fs.mkdir(path.join(root, 'manifests'), { recursive: true });
    const manifestA = path.join(root, 'manifests', 'shared-a.json');
    const manifestB = path.join(root, 'manifests', 'shared-b.json');
    await fs.writeFile(
      manifestA,
      JSON.stringify({
        inherits: [{ path: manifestB }],
        entries: [{ path: path.join(root, 'shared-skills') }],
      })
    );
    await fs.writeFile(
      manifestB,
      JSON.stringify({
        inherits: [{ path: manifestA }], // cycle back to A!
      })
    );

    // Depth chain: depth-0 (.agent/skills.json) -> depth-1 -> ... -> depth-10 (included) -> depth-11 (exceeds max depth 10, ignored)
    const chainDir = path.join(root, 'chain');
    await fs.mkdir(chainDir, { recursive: true });
    await writeSkill(path.join(chainDir, 'skill-d10', 'depth-10'), '---\nname: depth-10\ndescription: At max depth 10\n---\n');
    await writeSkill(path.join(chainDir, 'skill-d11', 'depth-11'), '---\nname: depth-11\ndescription: Beyond max depth\n---\n');
    for (let d = 1; d <= 11; d += 1) {
      const next = d < 11 ? [{ path: path.join(chainDir, `m${d + 1}.json`) }] : [];
      const entries =
        d === 10
          ? [{ path: path.join(chainDir, 'skill-d10') }]
          : d === 11
            ? [{ path: path.join(chainDir, 'skill-d11') }]
            : [];
      await fs.writeFile(path.join(chainDir, `m${d}.json`), JSON.stringify({ inherits: next, entries }));
    }

    await fs.mkdir(path.join(cwd, '.agents'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.agents', 'skills.json'),
      JSON.stringify({
        entries: [{ path: 'team-skills', exclude: ['experimental-.*'] }],
        inherits: [{ path: manifestA, include_only: ['keep-me', 'drop-me'], exclude: ['drop-me'] }],
      })
    );

    await fs.mkdir(path.join(cwd, '.agent'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.agent', 'skills.json'),
      JSON.stringify({
        inherits: [{ path: path.join(chainDir, 'm1.json') }],
      })
    );

    await fs.mkdir(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.gemini', 'config', 'skills.json'),
      JSON.stringify({
        entries: [{ path: '~/my-extra', include_only: ['personal-tool'] }],
      })
    );

    const skills = await discoverAntigravitySkills({ cwd, homeDir });
    const names = skills.map((s) => s.name);
    assert.deepEqual(names, ['depth-10', 'keep-me', 'lint', 'personal-tool']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills discovers enabled plugin skills and skips disabled plugins', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-plugins-'));
  try {
    const homeDir = path.join(root, 'home');
    const geminiHome = path.join(root, 'custom-gemini');
    const pluginsRoot = path.join(geminiHome, 'config', 'plugins');

    await writeSkill(path.join(pluginsRoot, 'enabled-plug', 'skills', 'plug-a'), '---\nname: plug-a\ndescription: Enabled plugin skill\n---\n');
    await writeSkill(path.join(pluginsRoot, 'disabled-plug', 'skills', 'plug-b'), '---\nname: plug-b\ndescription: Disabled via config\n---\n');
    await writeSkill(path.join(pluginsRoot, 'shipped-off', 'skills', 'plug-c'), '---\nname: plug-c\ndescription: Disabled via plugin.json\n---\n');
    await fs.writeFile(path.join(pluginsRoot, 'shipped-off', 'plugin.json'), JSON.stringify({ disabled: true }));
    await writeSkill(path.join(pluginsRoot, 're-enabled', 'skills', 'plug-d'), '---\nname: plug-d\ndescription: Re-enabled via config\n---\n');
    await fs.writeFile(path.join(pluginsRoot, 're-enabled', 'plugin.json'), JSON.stringify({ disabled: true }));

    await fs.writeFile(
      path.join(geminiHome, 'config', 'config.json'),
      JSON.stringify({
        plugins: {
          'disabled-plug': { enabled: false },
          're-enabled': { enabled: true },
        },
      })
    );

    const skills = await discoverAntigravitySkills({ homeDir, geminiHome });
    assert.deepEqual(
      skills.map((s) => [s.name, s.scope]),
      [
        ['plug-a', 'plugin'],
        ['plug-d', 'plugin'],
      ]
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills enforces MAX_SKILL_BYTES and MAX_SCAN_BYTES budgets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-budget-'));
  try {
    const homeDir = path.join(root, 'home');
    const skillsDir = path.join(homeDir, '.gemini', 'config', 'skills');

    // One skill exceeding MAX_SKILL_BYTES (1 MB) must be skipped.
    await writeSkill(
      path.join(skillsDir, '00-oversized'),
      `---\nname: oversized\ndescription: Too big\n---\n${'a'.repeat(MAX_SKILL_BYTES + 100)}`
    );

    // 10 skills of 900 KB each: total 9 MB > MAX_SCAN_BYTES (8 MB), so only 8 fit (8 * 900 KB = 7.2 MB <= 8 MB).
    const chunk = 'b'.repeat(900_000);
    for (let i = 1; i <= 10; i += 1) {
      const id = String(i).padStart(2, '0');
      await writeSkill(
        path.join(skillsDir, `s-${id}`),
        `---\nname: skill-${id}\ndescription: Bulk ${id}\n---\n${chunk}`
      );
    }

    const skills = await discoverAntigravitySkills({ homeDir });
    assert.equal(skills.some((s) => s.name === 'oversized'), false, 'skill over MAX_SKILL_BYTES must be skipped');
    assert.equal(skills.length, 8, 'scan stops once MAX_SCAN_BYTES budget would be exceeded');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('mergeAntigravitySlashCommands lets live commands win, normalizes shape, and sorts alphabetically', () => {
  const merged = mergeAntigravitySlashCommands(
    [
      { name: '/zeta', description: 'Live zeta', input: { hint: '<arg>' } },
      { name: 'deploy', description: 'Live deploy', argumentHint: '[env]' },
    ],
    [
      { name: 'deploy', description: 'Skill deploy (should lose)', argumentHint: '', path: '/x/SKILL.md', scope: 'project' },
      { name: 'alpha', description: 'Skill alpha', argumentHint: '', path: '/y/SKILL.md', scope: 'user' },
    ]
  );

  assert.deepEqual(merged, [
    { name: 'alpha', description: 'Skill alpha', argumentHint: '' },
    { name: 'deploy', description: 'Live deploy', argumentHint: '[env]' },
    { name: 'zeta', description: 'Live zeta', argumentHint: '<arg>' },
  ]);
  assert.deepEqual(mergeAntigravitySlashCommands(null, undefined), []);
});

await check('discoverAntigravitySkills handles pathological ReDoS filter patterns in linear time', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-redos-'));
  try {
    const cwd = path.join(root, 'repo');
    const homeDir = path.join(root, 'home');
    const evilName = `${'a'.repeat(35)}!`;
    await writeSkill(
      path.join(cwd, 'custom-skills', evilName),
      `---\nname: ${evilName}\ndescription: Should not hang\n---\nBody\n`
    );
    await writeSkill(
      path.join(cwd, 'custom-skills', 'good-skill'),
      '---\nname: good-skill\ndescription: Matched cleanly\n---\nBody\n'
    );
    await fs.mkdir(path.join(cwd, '.agents'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.agents', 'skills.json'),
      JSON.stringify({
        entries: [{ path: 'custom-skills', include_only: ['(a+)+$', 'good-.*'] }],
      })
    );
    const t0 = Date.now();
    const skills = await discoverAntigravitySkills({ cwd, homeDir });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `expected linear-time match (<500ms), took ${elapsedMs}ms`);
    assert.deepEqual(skills.map((s) => s.name), ['good-skill']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills discovers ~/.gemini/skills and ~/.agents/skills with correct precedence and symlink handling', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-user-roots-'));
  try {
    const homeDir = path.join(root, 'home');
    const cwd = path.join(root, 'project');

    // User-global ~/.gemini/config/skills wins over ~/.gemini/skills and ~/.agents/skills.
    await writeSkill(
      path.join(homeDir, '.gemini', 'config', 'skills', 'config-wins'),
      '---\nname: config-wins\ndescription: from gemini config\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.gemini', 'skills', 'config-wins'),
      '---\nname: config-wins\ndescription: from gemini skills\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.agents', 'skills', 'config-wins'),
      '---\nname: config-wins\ndescription: from agents skills\n---\n'
    );

    // User-global ~/.gemini/skills wins over ~/.agents/skills.
    await writeSkill(
      path.join(homeDir, '.gemini', 'skills', 'gemini-wins'),
      '---\nname: gemini-wins\ndescription: from gemini skills\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.agents', 'skills', 'gemini-wins'),
      '---\nname: gemini-wins\ndescription: from agents skills\n---\n'
    );

    // Project-local <cwd>/.agents/skills wins over user-global ~/.gemini/skills and ~/.agents/skills.
    await writeSkill(
      path.join(cwd, '.agents', 'skills', 'project-wins'),
      '---\nname: project-wins\ndescription: from project agents\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.gemini', 'skills', 'project-wins'),
      '---\nname: project-wins\ndescription: from user gemini skills\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.agents', 'skills', 'project-wins'),
      '---\nname: project-wins\ndescription: from user agents skills\n---\n'
    );

    // Standalone skills in ~/.gemini/skills and ~/.agents/skills.
    await writeSkill(
      path.join(homeDir, '.gemini', 'skills', 'only-gemini-skills'),
      '---\nname: only-gemini-skills\ndescription: user gemini skills\n---\n'
    );
    await writeSkill(
      path.join(homeDir, '.agents', 'skills', 'only-agents-skills'),
      '---\nname: only-agents-skills\ndescription: user agents skills\n---\n'
    );

    // Symlinked skills from ~/.claude/skills -> ~/.gemini/config/skills and ~/.agents/skills.
    const claudeDesign = path.join(homeDir, '.claude', 'skills', 'gemini-frontend-design');
    const claudeShared = path.join(homeDir, '.claude', 'skills', 'shared-agent-skill');
    await writeSkill(claudeDesign, '---\nname: gemini-frontend-design\ndescription: Linked from Claude\n---\n');
    await writeSkill(claudeShared, '---\nname: shared-agent-skill\ndescription: Linked into ~/.agents/skills\n---\n');
    await fs.symlink(claudeDesign, path.join(homeDir, '.gemini', 'config', 'skills', 'gemini-frontend-design'));
    await fs.symlink(claudeShared, path.join(homeDir, '.agents', 'skills', 'shared-agent-skill'));

    // Dangling symlinks must be skipped cleanly without errors.
    await fs.symlink(
      path.join(homeDir, '.claude', 'skills', 'does-not-exist'),
      path.join(homeDir, '.gemini', 'config', 'skills', 'broken-config-link')
    );
    await fs.symlink(
      path.join(homeDir, '.claude', 'skills', 'also-missing'),
      path.join(homeDir, '.agents', 'skills', 'broken-agents-link')
    );

    const skills = await discoverAntigravitySkills({ cwd, homeDir });
    const byName = Object.fromEntries(skills.map((s) => [s.name, s]));

    assert.equal(byName['config-wins']?.description, 'from gemini config');
    assert.equal(byName['config-wins']?.scope, 'user');
    assert.equal(byName['gemini-wins']?.description, 'from gemini skills');
    assert.equal(byName['gemini-wins']?.scope, 'user');
    assert.equal(byName['project-wins']?.description, 'from project agents');
    assert.equal(byName['project-wins']?.scope, 'project');
    assert.equal(byName['only-gemini-skills']?.scope, 'user');
    assert.equal(byName['only-agents-skills']?.scope, 'user');
    assert.equal(byName['gemini-frontend-design']?.description, 'Linked from Claude');
    assert.equal(byName['shared-agent-skill']?.description, 'Linked into ~/.agents/skills');
    assert.equal(byName['broken-config-link'], undefined);
    assert.equal(byName['broken-agents-link'], undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('antigravitySessionManager.recycleIdleSessions recycles idle sessions immediately and busy sessions on release', async () => {
  const { EventEmitter } = await import('node:events');
  const terminated = [];
  const makeFakeChild = (id) => {
    const child = new EventEmitter();
    child.id = id;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: () => true };
    return child;
  };
  let nextId = 1;
  const manager = createAntigravitySessionManager({
    spawnProcess: () => makeFakeChild(`child-${nextId++}`),
    terminateProcess: (child) => {
      child.killed = true;
      terminated.push(child.id);
    },
    idleTimeoutMs: 60_000,
    maxIdleSessions: 5,
  });

  const idleLease = await manager.acquire({
    threadId: 'thread-idle',
    cwd: '/tmp/p',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  idleLease.entry.initialized = { ok: true };
  idleLease.entry.sessionId = 'sess-idle';
  await idleLease.release({ keepAlive: true });

  const busyLease = await manager.acquire({
    threadId: 'thread-busy',
    cwd: '/tmp/p',
    accessMode: 'full-access',
    commandArgs: ['agy', 'acp'],
  });
  busyLease.entry.initialized = { ok: true };
  busyLease.entry.sessionId = 'sess-busy';

  const recycled = await manager.recycleIdleSessions();
  assert.equal(recycled, 1);
  assert.deepEqual(terminated, ['child-1']);
  assert.equal(manager.snapshot().count, 1, 'busy session must not be killed mid-turn');

  await busyLease.release({ keepAlive: true });
  assert.deepEqual(terminated, ['child-1', 'child-2'], 'busy session must recycle immediately upon release');
  assert.equal(manager.snapshot().count, 0);
});

await check('main.js guards Antigravity slash-command pushes with monotonic skills generation', async () => {
  const mainSource = await fs.readFile(new URL('../src/main/ipc/agent-turns.js', import.meta.url), 'utf8');
  assert.match(mainSource, /let antigravitySkillsGeneration = 0;/);
  assert.match(mainSource, /const generation = \+\+antigravitySkillsGeneration;/);
  assert.match(mainSource, /if \(generation !== antigravitySkillsGeneration\) return;/);
  assert.match(mainSource, /antigravityLease\.entry\.skillsGeneration = turnSkillsGeneration;/);
  assert.match(mainSource, /if \(sessionGeneration !== antigravitySkillsGeneration\) return;/);
});

await check('discoverAntigravitySkills resolves versioned skill dirs (stable priority, SemVer 2.0.0, fallback dirName, summary)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-versioned-'));
  try {
    const homeDir = path.join(root, 'home');
    const skillsRoot = path.join(homeDir, '.gemini', 'config', 'skills');

    // 1. `stable` always wins over higher SemVer versions (including case-insensitive `Stable`).
    await writeSkill(
      path.join(skillsRoot, 'pkg-stable', '3.0.0'),
      '---\nname: pkg-stable\ndescription: Newer semver\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-stable', 'Stable'),
      '---\nname: pkg-stable\ndescription: Stable release wins\n---\n'
    );

    // 2. Highest SemVer wins: release > prerelease, numeric minor/patch (1.10.0 > 1.2.3), v-prefix supported.
    await writeSkill(
      path.join(skillsRoot, 'pkg-semver', '1.2.3'),
      '---\ndescription: Old 1.2.3\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-semver', '1.10.0'),
      '---\ndescription: Middle 1.10.0\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-semver', '2.0.0-rc.1'),
      '---\ndescription: Prerelease 2.0.0-rc.1\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-semver', 'v2.0.0'),
      '---\nsummary: Summary fallback for v2.0.0\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-semver', 'latest'),
      '---\ndescription: Non-semver latest must be ignored\n---\n'
    );

    // 3. Prerelease comparison per SemVer 2.0.0: beta.10 > beta.2, alphanumeric > numeric.
    await writeSkill(
      path.join(skillsRoot, 'pkg-pre', '2.0.0-beta.2'),
      '---\nname: pkg-pre\ndescription: beta 2\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-pre', '2.0.0-beta.10'),
      '---\nname: pkg-pre\ndescription: beta 10 wins\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-pre', '2.0.0-100'),
      '---\nname: pkg-pre\ndescription: numeric pre loses to alphanumeric\n---\n'
    );

    // 4. Non-semver subdirectories alone are ignored (no skill loaded).
    await writeSkill(
      path.join(skillsRoot, 'pkg-ignored', 'canary'),
      '---\nname: pkg-ignored\ndescription: Not semver\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-ignored', '01.2.3'),
      '---\nname: pkg-ignored-leading-zero\ndescription: Leading zero invalid\n---\n'
    );

    // 5. Symlinked `stable -> 1.2.0` works cleanly; self-referential symlink is skipped.
    await writeSkill(
      path.join(skillsRoot, 'pkg-symlink', '1.2.0'),
      '---\ndescription: Linked stable version\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'pkg-symlink', '2.0.0'),
      '---\ndescription: Higher unlinked version\n---\n'
    );
    await fs.symlink(
      path.join(skillsRoot, 'pkg-symlink', '1.2.0'),
      path.join(skillsRoot, 'pkg-symlink', 'stable')
    );
    await fs.mkdir(path.join(skillsRoot, 'pkg-loop'), { recursive: true });
    await fs.symlink(
      path.join(skillsRoot, 'pkg-loop'),
      path.join(skillsRoot, 'pkg-loop', '1.0.0')
    );

    // 6. Frontmatter description wins over summary when both are present.
    await writeSkill(
      path.join(skillsRoot, 'desc-and-summary'),
      '---\nname: desc-and-summary\ndescription: Primary description\nsummary: Secondary summary\n---\n'
    );
    await writeSkill(
      path.join(skillsRoot, 'summary-only'),
      '---\nname: summary-only\nsummary: Summary used when description missing\n---\n'
    );

    const skills = await discoverAntigravitySkills({ homeDir });
    const byName = Object.fromEntries(skills.map((s) => [s.name, s]));

    assert.equal(byName['pkg-stable']?.description, 'Stable release wins');
    assert.match(byName['pkg-stable']?.path, /pkg-stable[/\\]Stable[/\\]SKILL\.md$/);

    // Fallback dirName must be package name (`pkg-semver`), not `v2.0.0`, and summary fallback applies.
    assert.equal(byName['pkg-semver']?.description, 'Summary fallback for v2.0.0');
    assert.match(byName['pkg-semver']?.path, /pkg-semver[/\\]v2\.0\.0[/\\]SKILL\.md$/);
    assert.equal(byName['v2.0.0'], undefined);

    assert.equal(byName['pkg-pre']?.description, 'beta 10 wins');
    assert.equal(byName['pkg-ignored'], undefined);
    assert.equal(byName['pkg-ignored-leading-zero'], undefined);
    assert.equal(byName['pkg-symlink']?.description, 'Linked stable version');
    assert.equal(byName['pkg-loop'], undefined);
    assert.equal(byName['desc-and-summary']?.description, 'Primary description');
    assert.equal(byName['summary-only']?.description, 'Summary used when description missing');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills supports Agent Plugins 1.1.0 plugin.json skills paths and rejects escapes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-plugins-110-'));
  try {
    const homeDir = path.join(root, 'home');
    const geminiHome = path.join(root, 'gemini');
    const pluginsRoot = path.join(geminiHome, 'config', 'plugins');

    // Outside directory that traversal / escaping symlinks try to reach.
    const outsideSkills = path.join(root, 'outside-skills');
    await writeSkill(
      path.join(outsideSkills, 'secret-skill'),
      '---\nname: secret-skill\ndescription: Must never be loaded\n---\n'
    );

    // Plugin A: string `skills` path + default `skills/` dir.
    const plugA = path.join(pluginsRoot, 'plug-string');
    await writeSkill(
      path.join(plugA, 'custom-skills', 'from-string'),
      '---\nname: from-string\nsummary: From string skills path\n---\n'
    );
    await writeSkill(
      path.join(plugA, 'skills', 'from-default'),
      '---\nname: from-default\ndescription: From default skills dir\n---\n'
    );
    await fs.writeFile(path.join(plugA, 'plugin.json'), JSON.stringify({ skills: 'custom-skills' }));

    // Plugin B: array of strings and `{ path }` objects, plus traversal, absolute, and symlink escapes.
    const plugB = path.join(pluginsRoot, 'plug-array');
    await writeSkill(
      path.join(plugB, 'pack-a', 'alpha'),
      '---\nname: pack-alpha\ndescription: Pack A\n---\n'
    );
    await writeSkill(
      path.join(plugB, 'pack-b', 'beta'),
      '---\nname: pack-beta\ndescription: Pack B\n---\n'
    );
    await fs.symlink(outsideSkills, path.join(plugB, 'symlink-escape'));
    await fs.mkdir(path.join(plugB, 'pack-a'), { recursive: true });
    await fs.symlink(
      path.join(outsideSkills, 'secret-skill'),
      path.join(plugB, 'pack-a', 'nested-escape')
    );
    await fs.writeFile(
      path.join(plugB, 'plugin.json'),
      JSON.stringify({
        skills: [
          'pack-a',
          { path: './pack-b' },
          './pack-a', // duplicate canonical path
          '../../../outside-skills',
          outsideSkills,
          'symlink-escape',
        ],
      })
    );

    const skills = await discoverAntigravitySkills({ homeDir, geminiHome });
    assert.deepEqual(
      skills.map((s) => [s.name, s.scope]),
      [
        ['from-default', 'plugin'],
        ['from-string', 'plugin'],
        ['pack-alpha', 'plugin'],
        ['pack-beta', 'plugin'],
      ]
    );
    assert.equal(skills.find((s) => s.name === 'from-string')?.description, 'From string skills path');
    assert.equal(skills.some((s) => s.name === 'secret-skill'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('discoverAntigravitySkills handles direct versioned package dirs, ..foo names, and escaping plugin.json symlinks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-skills-direct-ver-'));
  try {
    const homeDir = path.join(root, 'home');
    const geminiHome = path.join(root, 'gemini');
    const pluginsRoot = path.join(geminiHome, 'config', 'plugins');

    // 1. plugin.json `skills` pointing directly at a versioned package directory with `stable`, `1.0.0`, `2.0.0`.
    const plugStable = path.join(pluginsRoot, 'plug-direct-stable');
    await writeSkill(
      path.join(plugStable, 'pkg-alpha', '1.0.0'),
      '---\ndescription: Alpha v1\n---\n'
    );
    await writeSkill(
      path.join(plugStable, 'pkg-alpha', '2.0.0'),
      '---\ndescription: Alpha v2\n---\n'
    );
    await writeSkill(
      path.join(plugStable, 'pkg-alpha', 'stable'),
      '---\ndescription: Alpha stable\n---\n'
    );
    await fs.writeFile(path.join(plugStable, 'plugin.json'), JSON.stringify({ skills: 'pkg-alpha' }));

    // 2. plugin.json `skills` pointing directly at a versioned package directory without `stable` -> picks highest SemVer (`2.0.0`) with package dir name fallback.
    const plugSemver = path.join(pluginsRoot, 'plug-direct-semver');
    await writeSkill(
      path.join(plugSemver, 'pkg-beta', '1.0.0'),
      '---\ndescription: Beta v1\n---\n'
    );
    await writeSkill(
      path.join(plugSemver, 'pkg-beta', '2.0.0'),
      '---\ndescription: Beta v2 wins\n---\n'
    );
    await fs.writeFile(path.join(plugSemver, 'plugin.json'), JSON.stringify({ skills: 'pkg-beta' }));

    // 3. `..foo` directory name inside a plugin must NOT be false-rejected by isPathInsideRoot.
    const plugDotDot = path.join(pluginsRoot, 'plug-dotdot');
    await writeSkill(
      path.join(plugDotDot, '..foo', 'dotdot-skill'),
      '---\nname: dotdot-skill\ndescription: Valid ..foo dir inside plugin\n---\n'
    );
    await fs.writeFile(path.join(plugDotDot, 'plugin.json'), JSON.stringify({ skills: '..foo' }));

    // 4. Symlinked plugin.json escaping pluginDir must be rejected (never read external manifest).
    const outsidePluginJson = path.join(root, 'outside-plugin.json');
    await fs.writeFile(outsidePluginJson, JSON.stringify({ skills: 'hidden-skills' }));
    const plugEscapedJson = path.join(pluginsRoot, 'plug-escaped-json');
    await writeSkill(
      path.join(plugEscapedJson, 'hidden-skills', 'from-escaped-json'),
      '---\nname: from-escaped-json\ndescription: Declared by escaped plugin.json\n---\n'
    );
    await writeSkill(
      path.join(plugEscapedJson, 'skills', 'default-in-escaped-plugin'),
      '---\nname: default-in-escaped-plugin\ndescription: Default in escaped plugin\n---\n'
    );
    await fs.symlink(outsidePluginJson, path.join(plugEscapedJson, 'plugin.json'));

    const skills = await discoverAntigravitySkills({ homeDir, geminiHome });
    const byName = Object.fromEntries(skills.map((s) => [s.name, s]));

    assert.deepEqual(
      skills.map((s) => s.name),
      ['dotdot-skill', 'pkg-alpha', 'pkg-beta']
    );
    assert.equal(byName['pkg-alpha']?.description, 'Alpha stable');
    assert.match(byName['pkg-alpha']?.path, /pkg-alpha[/\\]stable[/\\]SKILL\.md$/);
    assert.equal(byName['pkg-beta']?.description, 'Beta v2 wins');
    assert.match(byName['pkg-beta']?.path, /pkg-beta[/\\]2\.0\.0[/\\]SKILL\.md$/);
    assert.equal(byName['1.0.0'], undefined);
    assert.equal(byName['2.0.0'], undefined);
    assert.equal(byName['stable'], undefined);
    assert.equal(byName['dotdot-skill']?.description, 'Valid ..foo dir inside plugin');
    assert.equal(byName['from-escaped-json'], undefined);
    assert.equal(byName['default-in-escaped-plugin'], undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

await check('validateAntigravityAutoCompactOverride supports percentages, K/M shorthands, numbers, and rejects invalid inputs', () => {
  assert.deepEqual(validateAntigravityAutoCompactOverride(undefined), { ok: true, value: null });
  assert.deepEqual(validateAntigravityAutoCompactOverride(null), { ok: true, value: null });
  assert.deepEqual(validateAntigravityAutoCompactOverride(''), { ok: true, value: null });
  assert.deepEqual(validateAntigravityAutoCompactOverride('   '), { ok: true, value: null });

  // Plain numbers & decimal strings preserve numeric return type.
  assert.deepEqual(validateAntigravityAutoCompactOverride(0.8), { ok: true, value: 0.8 });
  assert.deepEqual(validateAntigravityAutoCompactOverride('0.8'), { ok: true, value: 0.8 });
  assert.deepEqual(validateAntigravityAutoCompactOverride('700000'), { ok: true, value: 700000 });

  // Percentages.
  assert.deepEqual(validateAntigravityAutoCompactOverride('80%'), { ok: true, value: '80%' });
  assert.deepEqual(validateAntigravityAutoCompactOverride(' 85.5% '), { ok: true, value: '85.5%' });
  assert.deepEqual(validateAntigravityAutoCompactOverride('100%'), { ok: true, value: '100%' });

  // K / M token shorthands normalize unit to uppercase.
  assert.deepEqual(validateAntigravityAutoCompactOverride('800K'), { ok: true, value: '800K' });
  assert.deepEqual(validateAntigravityAutoCompactOverride('500k'), { ok: true, value: '500K' });
  assert.deepEqual(validateAntigravityAutoCompactOverride('0.5M'), { ok: true, value: '0.5M' });
  assert.deepEqual(validateAntigravityAutoCompactOverride('1.2m'), { ok: true, value: '1.2M' });
  assert.deepEqual(validateAntigravityAutoCompactOverride('10M'), { ok: true, value: '10M' });

  // Env helper passes validated values cleanly.
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: '80%' }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%',
  });
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: '800k' }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K',
  });
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: '0.5m' }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '0.5M',
  });
  assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: 700000 }), {
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '700000',
  });

  // Valid values always survive round-trip validation (including stringified values) without scientific notation.
  for (const valid of ['0.01%', '80%', '85.5%', '100%', '0.001K', '800k', '0.0001M', '0.5m', '10M', '0.0001', 0.8, '700000']) {
    const first = validateAntigravityAutoCompactOverride(valid);
    assert.equal(first.ok, true, `expected valid for ${JSON.stringify(valid)}`);
    assert.doesNotMatch(String(first.value), /[eE]/, `normalized value must not use scientific notation for ${JSON.stringify(valid)}`);
    const roundTrip = validateAntigravityAutoCompactOverride(first.value);
    assert.deepEqual(roundTrip, first, `expected round-trip stability for ${JSON.stringify(valid)}`);
    const stringRoundTrip = validateAntigravityAutoCompactOverride(String(first.value));
    assert.deepEqual(stringRoundTrip, first, `expected string round-trip stability for ${JSON.stringify(valid)}`);
  }

  // Invalid inputs rejected with helpful format message (including tiny values that would stringify to 1e-7).
  for (const bad of [
    '0%',
    '0.0000001%',
    '0.001%',
    '1e-7%',
    '100.1%',
    '-10%',
    '0K',
    '0.0001K',
    '0.0000001M',
    '1e-7M',
    '10.1M',
    '10001K',
    '50G',
    '80 %',
    '0.0000001',
    1e-7,
    '1e-7',
    'abc',
    -5,
    0,
    10_000_001,
    [100],
    {},
  ]) {
    const res = validateAntigravityAutoCompactOverride(bad);
    assert.equal(res.ok, false, `expected invalid for ${JSON.stringify(bad)}`);
    assert.match(res.error, /80%.*800K.*0\.5M.*700000/);
    assert.deepEqual(antigravityEnvForOptions({ antigravityAutoCompactOverride: bad }), {});
  }
  const ctrl = validateAntigravityAutoCompactOverride('80%\n');
  assert.equal(ctrl.ok, false);
  assert.match(ctrl.error, /control characters/i);
});

console.log('antigravity skills and limits: ok');
