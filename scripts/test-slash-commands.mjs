import assert from 'node:assert/strict';
import {
  addPromptContext,
  buildSlashCommandCandidates,
  filterSlashCommands,
  getSlashToken,
  parseCodexReviewCommand,
} from '../src/app/slashCommands.ts';

let slashPrompt = '/review 42';
slashPrompt = addPromptContext(slashPrompt, 'linked task context', true);
slashPrompt = addPromptContext(slashPrompt, '[Orion general instructions]', true);
assert.equal(
  slashPrompt,
  '/review 42\n\nlinked task context\n\n[Orion general instructions]',
  'Claude context must follow a slash command so the CLI can expand it'
);
assert.equal(
  addPromptContext('  /compact', 'inherited context', true),
  '/compact\n\ninherited context',
  'leading whitespace must not survive ahead of a Claude slash command'
);
assert.equal(
  addPromptContext('implement it', 'linked task context', true),
  'linked task context\n\nimplement it',
  'ordinary prompts must retain context-first ordering'
);

assert.deepEqual(getSlashToken('/rev'), { query: 'rev' });
assert.equal(getSlashToken('/review base '), null);
assert.deepEqual(parseCodexReviewCommand('/review'), {
  review: { mode: 'uncommitted' },
});
assert.deepEqual(parseCodexReviewCommand('/review base main'), {
  review: { mode: 'base', base: 'main' },
});
assert.deepEqual(parseCodexReviewCommand('/review commit abc1234'), {
  review: { mode: 'commit', commit: 'abc1234' },
});
assert.deepEqual(parseCodexReviewCommand('/review focus on lifecycle races'), {
  review: { mode: 'custom', instructions: 'focus on lifecycle races' },
});
assert.deepEqual(parseCodexReviewCommand('/review base'), {
  error: 'Name a base branch, e.g. “/review base main”.',
});
assert.equal(parseCodexReviewCommand('please review this'), null);
const filtered = filterSlashCommands(
  buildSlashCommandCandidates(
    { providerId: 'claude', claudeBacked: true, isTerminal: false },
    [{ name: 'review', description: 'Review a pull request', argumentHint: '<number>' }]
  ),
  'rev'
);
assert.equal(filtered[0]?.command.name, 'review');

const emptyReplacement = buildSlashCommandCandidates(
  { providerId: 'claude', claudeBacked: true, isTerminal: false },
  []
);
assert.equal(
  emptyReplacement.some((candidate) => candidate.command.name === 'compact'),
  false,
  'a live empty replacement must not fall back to stale built-ins'
);

const agyCommands = buildSlashCommandCandidates(
  { providerId: 'antigravity', claudeBacked: false, isTerminal: false },
  null
);
assert.ok(
  agyCommands.some((candidate) => candidate.command.name === 'goal' && candidate.source === 'antigravity'),
  'Antigravity threads should list native fallback slash commands'
);
const agyLive = buildSlashCommandCandidates(
  { providerId: 'antigravity', claudeBacked: false, isTerminal: false },
  [
    { name: 'plan', description: 'Plan work', argumentHint: '<task>' },
    { name: 'my-skill', description: 'Custom project skill', argumentHint: '' },
    { name: 'logout', description: 'Hidden in composer', argumentHint: '' },
  ]
);
assert.equal(
  agyLive.some((candidate) => candidate.command.name === 'my-skill'),
  true,
  'Antigravity live commands and discovered skills should appear in the slash menu'
);
assert.equal(
  agyLive.some((candidate) => candidate.command.name === 'logout'),
  false,
  'Overridden Antigravity commands must be filtered out'
);

console.log('slash command tests passed');
