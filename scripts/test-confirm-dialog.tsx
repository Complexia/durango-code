import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ReleaseNotesList, RestartToUpdateDialog } from '../src/app/AppUpdateUi';
import { ConfirmModal, confirmDialog, useConfirmDialog } from '../src/app/ConfirmDialog';

// 1. Imperative confirmDialog queues concurrent requests in FIFO order and resolves cleanly.
const firstPromise = confirmDialog({
  title: 'Delete bot?',
  description: 'This removes the bot and its conversation.',
  confirmLabel: 'Delete',
  tone: 'danger',
});
const secondPromise = confirmDialog({
  title: 'Land c42?',
  confirmLabel: 'Land',
});

assert.equal(useConfirmDialog.getState().queue.length, 2);
assert.equal(useConfirmDialog.getState().queue[0]?.options.title, 'Delete bot?');

useConfirmDialog.getState().settle(true);
assert.equal(await firstPromise, true);
assert.equal(useConfirmDialog.getState().queue.length, 1);
assert.equal(useConfirmDialog.getState().queue[0]?.options.title, 'Land c42?');

useConfirmDialog.getState().settle(false);
assert.equal(await secondPromise, false);
assert.equal(useConfirmDialog.getState().queue.length, 0);

// cancelAll resolves every queued dialog to false.
const queuedA = confirmDialog({ title: 'First?' });
const queuedB = confirmDialog({ title: 'Second?' });
useConfirmDialog.getState().cancelAll();
assert.deepEqual(await Promise.all([queuedA, queuedB]), [false, false]);
assert.equal(useConfirmDialog.getState().queue.length, 0);

// 2. ConfirmModal renders accessible alertdialog markup with optional detail and danger styling.
const dangerHtml = renderToStaticMarkup(
  <ConfirmModal
    title="Delete helper?"
    description="This removes the bot and its conversation."
    detail="line 1\nline 2"
    confirmLabel="Delete"
    cancelLabel="Cancel"
    tone="danger"
    onCancel={() => {}}
    onConfirm={() => {}}
  />
);
assert.match(dangerHtml, /role="alertdialog"/);
assert.match(dangerHtml, /aria-modal="true"/);
assert.match(dangerHtml, /aria-labelledby="[^"]+"/);
assert.match(dangerHtml, /aria-describedby="[^"]+"/);
assert.match(dangerHtml, /Delete helper\?/);
assert.match(dangerHtml, /This removes the bot and its conversation\./);
assert.match(dangerHtml, /<pre[^>]*>line 1/);
assert.match(dangerHtml, /from-\[#ef5350\] to-\[#dc2626\]/);

const titleOnlyHtml = renderToStaticMarkup(
  <ConfirmModal title="Proceed?" onCancel={() => {}} onConfirm={() => {}} />
);
assert.doesNotMatch(titleOnlyHtml, /aria-describedby=/);
assert.match(titleOnlyHtml, />Cancel<\/button>/);
assert.match(titleOnlyHtml, />Confirm<\/button>/);

// 3. RestartToUpdateDialog shares ConfirmModal and keeps its test id and copy.
const restartHtml = renderToStaticMarkup(
  <RestartToUpdateDialog version="v1.0.228" runningThreadCount={2} onCancel={() => {}} onConfirm={() => {}} />
);
assert.match(restartHtml, /data-testid="restart-to-update-dialog"/);
assert.match(restartHtml, /role="alertdialog"/);
assert.match(restartHtml, /Install update v1\.0\.228 and restart Durango Code\?/);
assert.match(restartHtml, /2 threads are running right now\./);

// 4. ReleaseNotesList renders inline Markdown safely and unwraps blocks.
{
  const html = (notes: string[]) => renderToStaticMarkup(<ReleaseNotesList notes={notes} />);
  const list = html([
    '**Your bots, answered here:** run `durango-code ws path <name>`, see [bots](https://durango.sh/bots).',
    '*Sidebar v3* is ~~gone~~ experimental',
  ]);
  assert.match(list, /^<ul class="release-notes-list /);
  assert.match(list, /<li[^>]*><strong>Your bots, answered here:<\/strong> run <code>durango-code ws path &lt;name&gt;<\/code>, see <a href="https:\/\/durango\.sh\/bots" title="https:\/\/durango\.sh\/bots">bots<\/a>\.<\/li>/);
  assert.match(list, /<li[^>]*><em>Sidebar v3<\/em> is <del>gone<\/del> experimental<\/li>/);
  assert.doesNotMatch(list, /\*\*|<p>/, 'no raw asterisks and no paragraph spacing inside list items');

  // Raw HTML is never rendered, and only web links become links.
  const unsafe = html(['Hi <img src=x onerror="alert(1)"><b>bold</b>', '[run](javascript:alert(1)) and [file](/etc/passwd)']);
  assert.doesNotMatch(unsafe, /<img|<b>|onerror/);
  assert.doesNotMatch(unsafe, /<a /);
  assert.match(unsafe, /run and file/);

  // Block Markdown inside a note is unwrapped to its text.
  assert.match(html(['> quoted `x`']), /<li[^>]*>\s*quoted <code>x<\/code>\s*<\/li>/);

  // Plain notes render as before.
  assert.match(html(['Show images inline in chat']), /<li[^>]*>Show images inline in chat<\/li>/);
}

// 5. No renderer TypeScript file invokes native browser confirm/alert/prompt.
const srcDir = new URL('../src', import.meta.url).pathname;

const collectTsFiles = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
};

const stripCommentsAndStrings = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""');

const nativeDialogPattern = /(?:^|[^.\w$])(?:window\.)?(?:confirm|alert|prompt)\(/m;
const offenders: string[] = [];
for (const file of await collectTsFiles(srcDir)) {
  const source = await readFile(file, 'utf8');
  if (nativeDialogPattern.test(stripCommentsAndStrings(source))) {
    offenders.push(path.relative(srcDir, file));
  }
}
assert.deepEqual(offenders, [], `Native JS dialog calls found in renderer: ${offenders.join(', ')}`);

console.log('confirm dialog tests passed');
