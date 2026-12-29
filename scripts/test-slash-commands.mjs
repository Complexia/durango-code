import assert from 'node:assert/strict';
import {
  addPromptContext,
  buildSlashCommandCandidates,
  filterSlashCommands,
  getSlashToken,
  parseCodexCommand,
  parseCodexThreadAction,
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

const codexContext = { providerId: 'codex', isTerminal: false, claudeBacked: false };
const codexSkills = ['compact', 'plan', 'fast', 'my-skill'].map(name => ({ name, description: name, argumentHint: '' }));
const codexCandidates = buildSlashCommandCandidates(codexContext, codexSkills);
const names = codexCandidates.map(({ command }) => command.name);
assert.equal(names.length, new Set(names).size, 'native commands take precedence over homonymous skills');
for (const name of [
  'status', 'compact', 'plan', 'fork', 'side', 'btw', 'fast', 'reasoning', 'persistent', 'memories',
  'terminals', 'search', 'usage', 'mcp', 'voice', 'init', 'worktree', 'new', 'rename', 'pin', 'archive',
]) {
  assert.ok(names.includes(name), 'Codex menu lists /' + name);
  assert.deepEqual(parseCodexCommand('/' + name), { name, argument: '' });
}
assert.ok(names.includes('my-skill'));
for (const name of ['/my-skill', '/plan-release task', '/compact/a.md', '/review base main', '/goal status', '/model']) {
  assert.equal(parseCodexCommand(name), null, name + ' retains its other handler');
}
assert.deepEqual(parseCodexCommand('  /PLAN  /review\nasync tasks  '), { name: 'plan', argument: '/review\nasync tasks' });
const restrictedNames = buildSlashCommandCandidates({
  ...codexContext, fastAvailable: false, persistentAvailable: false,
}, codexSkills).map(({ command }) => command.name);
assert.ok(!restrictedNames.includes('fast') && !restrictedNames.includes('persistent'));
const remoteNames = buildSlashCommandCandidates({ ...codexContext, remote: true }, codexSkills).map(({ command }) => command.name);
assert.ok(remoteNames.includes('reasoning'));
for (const providerId of ['codex', 'claude', 'antigravity']) {
  const candidates = buildSlashCommandCandidates(
    { providerId, isTerminal: false, remote: true, claudeBacked: providerId === 'claude' },
    [{ name: 'btw', description: 'conflicting skill', argumentHint: '' }]
  );
  assert.deepEqual(candidates.filter(({ command }) => command.name === 'btw').map(({ source }) => source),
    ['orion'], 'remote ' + providerId + ' exposes one native /btw');
}
for (const name of ['plan', 'compact', 'side', 'terminals', 'memories', 'worktree', 'search']) assert.ok(!remoteNames.includes(name));
assert.deepEqual(parseCodexThreadAction('terminals', ''), { action: 'terminals' });
assert.deepEqual(parseCodexThreadAction('terminals', 'stop 12'), { action: 'terminate', processId: '12' });
assert.deepEqual(parseCodexThreadAction('terminals', 'clean'), { action: 'clean' });
for (const invalid of ['stop', 'stop 12 13', 'clean 12', 'kill all']) assert.equal(parseCodexThreadAction('terminals', invalid), null);
assert.deepEqual(parseCodexThreadAction('memories', 'ON'), { action: 'enableMemory' });
assert.deepEqual(parseCodexThreadAction('memories', 'off'), { action: 'disableMemory' });
assert.equal(parseCodexThreadAction('memories', 'clean'), null);
assert.equal(parseCodexThreadAction('search', ''), null);
assert.deepEqual(parseCodexThreadAction('search', 'plan review'), { action: 'search', query: 'plan review' });

// Grok slash commands: seeded fallback, Orion `/model` override, and live replacement.
{
  const grokFallback = buildSlashCommandCandidates(
    { providerId: 'grok', claudeBacked: false, isTerminal: false },
    null
  );
  assert.ok(
    grokFallback.some((c) => c.source === 'orion' && c.command.name === 'model'),
    'Grok slash menu should include Orion /model'
  );
  for (const expected of ['compact', 'context', 'session-info', 'memory', 'flush', 'dream', 'feedback']) {
    assert.ok(
      grokFallback.some((c) => c.source === 'grok' && c.command.name === expected),
      `Grok fallback slash menu should include /${expected}`
    );
  }
  assert.ok(
    !grokFallback.some((c) => c.command.name === 'always-approve'),
    'Grok fallback slash menu must not expose /always-approve (would bypass access-mode approval)'
  );
  const grokLive = buildSlashCommandCandidates(
    { providerId: 'grok', claudeBacked: false, isTerminal: false },
    [
      { name: 'compact', description: 'Live compact', argumentHint: '' },
      { name: 'model', description: 'Grok model (overridden)', argumentHint: '' },
      { name: 'logout', description: 'Grok logout (hidden)', argumentHint: '' },
      { name: 'always-approve', description: 'Grok always-approve (hidden)', argumentHint: 'on|off' },
    ]
  );
  assert.deepEqual(
    grokLive.map((c) => `${c.source}:${c.command.name}`),
    ['orion:model', 'grok:compact'],
    'live Grok slash commands should replace fallback and filter overridden names including always-approve'
  );
}

console.log('slash command tests passed');
