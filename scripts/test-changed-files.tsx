import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentRunGroup } from '../src/app/chat';
import { changedFilePaths, summarizeRunFiles } from '../src/app/changedFilesSummary';
import type { ChangedFileSummary, Message } from '../src/store';

const file = (path: string, fields: Partial<ChangedFileSummary> = {}): ChangedFileSummary => ({
  path,
  status: 'modified',
  additions: 1,
  deletions: 0,
  root: '/ws/one',
  ...fields,
});

// A steered run reports in parts: one total, and a file changed twice counts once.
const summary = summarizeRunFiles([
  { changedFiles: [file('a.ts', { status: 'added', additions: 5 }), file('b.ts', { workspace: 'fix' })] },
  {},
  { changedFiles: [file('a.ts', { additions: 2, deletions: 1 }), file('a.ts', { root: '/ws/two', workspace: 'other' })] },
]);
assert.deepEqual([summary.count, summary.additions, summary.deletions], [3, 9, 1]);
assert.deepEqual(summary.groups.map((group) => [group.workspace, group.files.length]), [[undefined, 1], ['fix', 1], ['other', 1]]);
assert.equal(summary.groups[0].files[0].status, 'added');

assert.deepEqual(changedFilePaths(file('src/a.ts', { repo: '/repo/' })), ['/ws/one/src/a.ts', '/repo/src/a.ts']);
assert.deepEqual(changedFilePaths(file('src/a.ts', { root: 'C:\\ws', repo: 'C:\\ws' })), ['C:\\ws\\src\\a.ts']);
assert.deepEqual(changedFilePaths(file('src/a.ts', { root: undefined })), ['src/a.ts']);

const render = (fields: Partial<Message>) =>
  renderToStaticMarkup(
    <AgentRunGroup
      parts={[{ id: 'm', role: 'agent', kind: 'agent-run', content: 'Done.', timestamp: '2026-12-23T00:00:00Z', status: 'done', ...fields } as Message]}
      btwAsides={[undefined]}
    />
  );
const files = [file('a.ts', { additions: 12, deletions: 3 }), file('b.ts')];
const done = render({ changedFiles: files });
assert.match(done, /2 files changed/);
assert.match(done, /\+13/);
assert.match(done, /−3/);
assert.match(done, /aria-expanded="false"/);
assert.match(render({ changedFiles: files.slice(0, 1) }), /1 file changed/);
assert.doesNotMatch(render({ changedFiles: [] }), /changed-files/);
assert.doesNotMatch(render({}), /changed-files/);
assert.doesNotMatch(render({ changedFiles: files, status: 'running' }), /changed-files/);
console.log('Changed files checks passed.');
