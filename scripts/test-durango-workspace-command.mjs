import assert from 'node:assert/strict';
import {
  activityRanWorkspaceCommand,
  lastWorkspaceCommand,
  workspaceNameFromWsArgs,
} from '../src/app/durangoWorkspaceCommand.ts';

// Value flags (including --thread, --project, --repo with spaces, and --flag=value).
assert.equal(workspaceNameFromWsArgs('--thread th_123 fix-bug'), 'fix-bug');
assert.equal(workspaceNameFromWsArgs('--thread=th_123 fix-bug'), 'fix-bug');
assert.equal(workspaceNameFromWsArgs('--from main --repo "/Users/me/My Repo" --change chg_123 my-ws'), 'my-ws');
assert.equal(workspaceNameFromWsArgs('--repo="/Users/me/My Repo" --project proj_1 "quoted-ws"'), 'quoted-ws');
assert.equal(workspaceNameFromWsArgs('--copy-env --json my-ws -- extra'), 'my-ws');
assert.equal(workspaceNameFromWsArgs('--thread th_123'), null);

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

console.log('Durango workspace command parser tests passed');
