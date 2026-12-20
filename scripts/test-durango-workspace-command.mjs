import assert from 'node:assert/strict';
import {
  activityRanWorkspaceCommand,
  lastWorkspaceCommand,
  workspaceCommandsFromActivities,
  workspaceNameFromWsArgs,
} from '../src/app/durangoWorkspaceCommand.ts';
import {
  buildDetachedWorkspaceThreadPatch,
  detachThreadDurangoWorkspace,
  managedThreadDurangoWorkspace,
  mergeThreadDurangoWorkspaces,
  threadDurangoWorkspaces,
} from '../src/app/durangoWorkspace.ts';

import { pickComparisonBranch } from '../src/app/sourceComparison.ts';

const mainOnly = [{ name: 'trunk', oid: '1'.repeat(40) }];
const pair = [...mainOnly, { name: 'feature', oid: '2'.repeat(40) }];
assert.deepEqual(pickComparisonBranch(pair, 'trunk', 'feature', 'source', 'feature'), ['feature', 'trunk']);
assert.deepEqual(pickComparisonBranch(pair, 'trunk', 'feature', 'target', 'trunk'), ['feature', 'trunk']);
for (const side of ['source', 'target']) {
  assert.deepEqual(pickComparisonBranch(mainOnly, 'trunk', 'feature', side, 'trunk'), ['trunk', undefined]);
  assert.deepEqual(pickComparisonBranch(mainOnly, 'feature', 'trunk', side, 'trunk'), ['trunk', undefined]);
}

// Value flags (including --thread, --project, --repo with spaces, and --flag=value).
assert.equal(workspaceNameFromWsArgs('--thread th_123 fix-bug'), 'fix-bug');
assert.equal(workspaceNameFromWsArgs('--thread=th_123 fix-bug'), 'fix-bug');
assert.equal(workspaceNameFromWsArgs('--from main --repo "/Users/me/My Repo" --change chg_123 my-ws'), 'my-ws');
assert.equal(workspaceNameFromWsArgs('--repo="/Users/me/My Repo" --project proj_1 "quoted-ws"'), 'quoted-ws');
assert.equal(workspaceNameFromWsArgs('--copy-env --json my-ws -- extra'), 'my-ws');
assert.equal(workspaceNameFromWsArgs('--thread th_123'), null);
assert.equal(workspaceNameFromWsArgs('--target-branch release/v1 --target docs task'), 'task');

// Aliases: ws/workspace + new/create/rm/remove + CLI aliases.
assert.equal(activityRanWorkspaceCommand({ title: 'ds ws create foo', input: '' }), true);
assert.equal(activityRanWorkspaceCommand({ title: 'durango-code ws remove foo', input: '' }), true);
assert.equal(activityRanWorkspaceCommand({ title: 'durango-code workspace new foo', input: '' }), true);
assert.equal(activityRanWorkspaceCommand({ title: 'durango-code ws list', input: '' }), false);
assert.equal(activityRanWorkspaceCommand({ title: 'echo ds workspace create existing', input: '' }), false);

// Flags before `ws`, between `ws` and action, quoted `&`, and wrapper prefixes.
assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'ds --thread t ws new fresh', status: 'done' }],
    false
  ),
  { action: 'new', name: 'fresh' }
);
assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'ds --repo="/My Repo" ws new fresh', status: 'done' }],
    false
  ),
  { action: 'new', name: 'fresh' }
);
assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'ds ws --json create fresh', status: 'done' }],
    false
  ),
  { action: 'new', name: 'fresh' }
);
assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'ds --repo "/tmp/a&b" ws new fresh && echo done', status: 'done' }],
    false
  ),
  { action: 'new', name: 'fresh' }
);
assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'FOO=1 env -u BAR /usr/local/bin/ds ws create alpha', status: 'done' }],
    false
  ),
  { action: 'new', name: 'alpha' }
);

// Real desktop provider adapter shapes (`Command - …` title + JSON `{ command }` input).
assert.equal(
  activityRanWorkspaceCommand({
    title: 'Command - ds ws new parser-check',
    input: JSON.stringify({ command: 'ds ws new parser-check' }, null, 2),
  }),
  true
);
assert.deepEqual(
  lastWorkspaceCommand(
    [
      {
        title: 'Command - ds ws new parser-check',
        input: JSON.stringify({ command: 'ds ws new parser-check' }, null, 2),
        status: 'done',
      },
    ],
    false
  ),
  { action: 'new', name: 'parser-check' }
);
assert.deepEqual(
  lastWorkspaceCommand(
    [
      {
        title: 'Command - durango-code ws create --thread th_very_long_thread_id_that_truncates_title_at_80_chars…',
        input: JSON.stringify({
          CommandLine: 'durango-code ws create --thread th_very_long_thread_id_that_truncates_title_at_80_chars full-ws-name',
        }),
        status: 'done',
      },
    ],
    false
  ),
  { action: 'new', name: 'full-ws-name' }
);

// Non-executable position (e.g. `echo ds workspace create existing`) must NOT match.
assert.equal(
  lastWorkspaceCommand([{ title: 'echo ds workspace create existing', status: 'done' }], true),
  null
);

assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'durango-code ws new --thread th_abc fix-sidebar', status: 'done' }],
    false
  ),
  { action: 'new', name: 'fix-sidebar' }
);

assert.deepEqual(
  lastWorkspaceCommand(
    [{ title: 'ds ws create --repo "/tmp/my repo" --thread th_abc alpha', status: 'done' }],
    false
  ),
  { action: 'new', name: 'alpha' }
);

assert.deepEqual(
  lastWorkspaceCommand(
    [
      { title: 'durango-code --json workspace create alpha', status: 'done' },
      { title: 'orion-cli ws remove --force alpha', status: 'done' },
    ],
    false
  ),
  { action: 'rm', name: 'alpha' }
);

// Failed commands are ignored; in-progress commands wait for turnOver.
assert.deepEqual(
  lastWorkspaceCommand(
    [
      { title: 'ds ws new good-ws', status: 'done' },
      { title: 'ds ws create bad-ws', status: 'error', exitCode: 1 },
    ],
    true
  ),
  { action: 'new', name: 'good-ws' }
);

assert.equal(
  lastWorkspaceCommand([{ title: 'ds ws create pending-ws', status: 'running' }], false),
  null
);
assert.deepEqual(
  lastWorkspaceCommand([{ title: 'ds ws create pending-ws', status: 'running' }], true),
  { action: 'new', name: 'pending-ws' }
);

// M2: --target value flag does not steal workspace name.
assert.equal(workspaceNameFromWsArgs('--target durango-code-desktop my-desktop-ws'), 'my-desktop-ws');
assert.deepEqual(
  lastWorkspaceCommand([{ title: 'ds ws new --target code,cli my-desktop-ws', status: 'done' }], false),
  { action: 'new', name: 'my-desktop-ws' }
);

// M4: workspaceCommandsFromActivities extracts ALL workspace commands across a turn.
assert.deepEqual(
  workspaceCommandsFromActivities(
    [
      { title: 'ds ws new worker-1 && ds ws new worker-2', status: 'done' },
      {
        title: 'Command - durango-code ws create worker-3',
        input: JSON.stringify({ command: 'durango-code ws create --target code worker-3' }),
        status: 'done',
      },
      { title: 'ds ws new bad-worker', status: 'error', exitCode: 1 },
      { title: 'ds ws rm worker-2', status: 'done' },
      { title: 'ds ws new pending-worker', status: 'running' },
    ],
    false
  ),
  [
    { action: 'new', name: 'worker-1' },
    { action: 'new', name: 'worker-2' },
    { action: 'new', name: 'worker-3' },
    { action: 'rm', name: 'worker-2' },
  ]
);
assert.deepEqual(
  workspaceCommandsFromActivities(
    [
      { title: 'ds ws new worker-1', status: 'done' },
      { title: 'ds ws new pending-worker', status: 'running' },
    ],
    true
  ),
  [
    { action: 'new', name: 'worker-1' },
    { action: 'new', name: 'pending-worker' },
  ]
);

// M4: multi-workspace thread helpers (union, merge/dedupe, detach/promotion).
const wsA = {
  name: 'ws-a',
  path: '/tmp/ws/a',
  workingDir: '/tmp/ws/a',
  repo: '/tmp/repo',
  portBase: 3100,
  portBlock: 10,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const wsB = {
  name: 'ws-b',
  path: '/tmp/ws/b',
  workingDir: '/tmp/ws/b',
  repo: '/tmp/repo',
  portBase: 3200,
  portBlock: 10,
  createdAt: '2026-01-01T00:01:00.000Z',
  adopted: true,
};
const wsC = {
  name: 'ws-c',
  path: '/tmp/ws/c',
  workingDir: '/tmp/ws/c',
  repo: '/tmp/repo',
  portBase: 3300,
  portBlock: 10,
  createdAt: '2026-01-01T00:02:00.000Z',
  adopted: true,
};
assert.deepEqual(
  threadDurangoWorkspaces({ durangoWorkspace: wsA, durangoWorkspaces: [{ ...wsA, path: '/tmp/ws/a/' }, wsB] }).map(
    (w) => w.name
  ),
  ['ws-a', 'ws-b']
);
const merged = mergeThreadDurangoWorkspaces([wsA], [{ ...wsA, adopted: true }, wsB, wsC]);
assert.deepEqual(merged.map((w) => w.name), ['ws-a', 'ws-b', 'ws-c']);
assert.equal(merged[0].adopted, undefined, 'merge preserves primary non-adopted flag');

const detachedPrimary = detachThreadDurangoWorkspace({ durangoWorkspace: wsA, durangoWorkspaces: [wsA, wsB] }, '/tmp/ws/a');
assert.equal(detachedPrimary.changed, true);
assert.equal(detachedPrimary.removedWasPrimaryNonAdopted, true);
assert.equal(
  detachedPrimary.durangoWorkspace,
  undefined,
  'removing primary managed workspace does not promote adopted workspace into durangoWorkspace'
);
assert.deepEqual(detachedPrimary.durangoWorkspaces?.map((w) => w.name), ['ws-b'], 'preserves remaining adopted workspaces');
assert.equal(
  managedThreadDurangoWorkspace({
    durangoWorkspace: detachedPrimary.durangoWorkspace,
    durangoWorkspaces: detachedPrimary.durangoWorkspaces,
  }),
  undefined,
  'thread has no managed workspace after primary managed removal even when adopted workspaces remain'
);

const detachedSecondaryAdopted = detachThreadDurangoWorkspace(
  { durangoWorkspace: wsA, durangoWorkspaces: [wsA, wsB] },
  '/tmp/ws/b'
);
assert.equal(detachedSecondaryAdopted.changed, true);
assert.equal(detachedSecondaryAdopted.removedWasPrimaryNonAdopted, false);
assert.equal(detachedSecondaryAdopted.durangoWorkspace?.name, 'ws-a', 'keeps managed primary workspace');
assert.deepEqual(detachedSecondaryAdopted.durangoWorkspaces?.map((w) => w.name), ['ws-a']);
assert.equal(
  managedThreadDurangoWorkspace({
    durangoWorkspace: detachedSecondaryAdopted.durangoWorkspace,
    durangoWorkspaces: detachedSecondaryAdopted.durangoWorkspaces,
  })?.name,
  'ws-a'
);

const detachedAdoptedPrimary = detachThreadDurangoWorkspace(
  { durangoWorkspace: wsB, durangoWorkspaces: [wsB, wsC] },
  '/tmp/ws/b'
);
assert.equal(detachedAdoptedPrimary.changed, true);
assert.equal(detachedAdoptedPrimary.removedWasPrimaryNonAdopted, false);
assert.equal(detachedAdoptedPrimary.durangoWorkspace?.name, 'ws-c', 'promotes next adopted workspace when primary was already adopted');
assert.deepEqual(detachedAdoptedPrimary.durangoWorkspaces?.map((w) => w.name), ['ws-c']);

const detachedLast = detachThreadDurangoWorkspace({ durangoWorkspace: wsB, durangoWorkspaces: [wsB] }, '/tmp/ws/b');
assert.equal(detachedLast.changed, true);
assert.equal(detachedLast.removedWasPrimaryNonAdopted, false);
assert.equal(detachedLast.durangoWorkspace, undefined);
assert.equal(detachedLast.durangoWorkspaces, undefined);

// Detaching a primary non-adopted workspace clears sessions AND carries resume context.
const removedResumeCtx =
  '[Orion thread context]\nThis thread\'s previous Durango workspace was removed, so this is a fresh session.\n\nUser:\nPublish andromedus@0.2.2 when I get back\n[/Orion thread context]';

const primaryPatch = buildDetachedWorkspaceThreadPatch({
  thread: { durangoWorkspace: wsA, durangoWorkspaces: [wsA, wsB] },
  removedPath: '/tmp/ws/a',
  removedAt: '2026-12-08T15:39:44.095Z',
  resumeContext: removedResumeCtx,
});
assert.equal(primaryPatch.changed, true);
assert.equal(primaryPatch.removedWasPrimaryNonAdopted, true);
assert.equal(primaryPatch.patch.durangoWorkspace, undefined);
assert.deepEqual(primaryPatch.patch.durangoWorkspaces?.map((w) => w.name), ['ws-b']);
assert.equal(primaryPatch.patch.durangoWorkspaceRemovedAt, '2026-12-08T15:39:44.095Z');
assert.equal(primaryPatch.patch.agentSessionIds, undefined);
assert.equal(primaryPatch.patch.pendingForkProviders, undefined);
assert.equal(primaryPatch.patch.pendingResumeContext, removedResumeCtx);

// Existing pendingResumeContext (e.g. from an earlier handover) is preserved instead of overwritten.
const preservedPatch = buildDetachedWorkspaceThreadPatch({
  thread: {
    durangoWorkspace: wsA,
    durangoWorkspaces: [wsA],
    pendingResumeContext: '[Orion thread handover]\nExisting handover summary',
  },
  removedPath: '/tmp/ws/a',
  removedAt: '2026-12-08T15:39:44.095Z',
  resumeContext: removedResumeCtx,
});
assert.equal(preservedPatch.changed, true);
assert.equal(
  preservedPatch.patch.pendingResumeContext,
  '[Orion thread handover]\nExisting handover summary',
  'preserves existing pendingResumeContext on primary workspace removal'
);

// Detaching an adopted workspace never wipes sessions or sets durangoWorkspaceRemovedAt.
const adoptedPatch = buildDetachedWorkspaceThreadPatch({
  thread: { durangoWorkspace: wsB, durangoWorkspaces: [wsB] },
  removedPath: '/tmp/ws/b',
  removedAt: '2026-12-08T15:39:44.095Z',
  resumeContext: removedResumeCtx,
});
assert.equal(adoptedPatch.changed, true);
assert.equal(adoptedPatch.removedWasPrimaryNonAdopted, false);
assert.equal('agentSessionIds' in adoptedPatch.patch, false);
assert.equal('durangoWorkspaceRemovedAt' in adoptedPatch.patch, false);
assert.equal('pendingResumeContext' in adoptedPatch.patch, false);

console.log('Durango workspace command parser tests passed');
