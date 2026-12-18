// Verifies the preload <-> main IPC contract:
//   1. Every channel in IPC_CHANNELS (src/shared/ipc-contracts.ts) is used by
//      src/preload.ts and handled or emitted by src/main.js / src/main/**.
//   2. Every ipcMain.handle / ipcMain.on channel in main is registered in
//      IPC_CHANNELS (catches dead or undocumented handlers).
//   3. src/preload.ts never exposes raw ipcRenderer via contextBridge.
//
// Run: node --no-warnings --experimental-strip-types scripts/test-preload-ipc.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS } from '../src/shared/ipc-contracts.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const preloadPath = path.join(rootDir, 'src', 'preload.ts');
const preloadSource = fs.readFileSync(preloadPath, 'utf8');
const companionSource = fs.readFileSync(path.join(rootDir, 'src', 'companion-preload.ts'), 'utf8');
assert.match(companionSource, /contextBridge\.exposeInMainWorld\('companion'/);
assert.doesNotMatch(companionSource.slice(companionSource.indexOf('const companion:')), /'orion'|\bipcRenderer\s*[,}]/);

// 1. Preload security invariant: never expose raw ipcRenderer.
assert.ok(
  preloadSource.includes("contextBridge.exposeInMainWorld('orion'"),
  'src/preload.ts must expose window.orion via contextBridge'
);
assert.doesNotMatch(
  preloadSource,
  /exposeInMainWorld\([^)]*ipcRenderer/,
  'src/preload.ts must not expose raw ipcRenderer'
);
const apiBody = preloadSource.slice(preloadSource.indexOf('const orionApi'));
assert.doesNotMatch(
  apiBody,
  /\bipcRenderer\s*[,}]/,
  'src/preload.ts must not return or attach raw ipcRenderer'
);

// Collect every declared channel from IPC_CHANNELS.
const declaredChannels = new Map(); // channel -> "group.key"
for (const [group, entries] of Object.entries(IPC_CHANNELS)) {
  for (const [key, channel] of Object.entries(entries)) {
    assert.equal(typeof channel, 'string', `IPC_CHANNELS.${group}.${key} must be a string`);
    assert.ok(
      !declaredChannels.has(channel),
      `Duplicate IPC channel "${channel}" in IPC_CHANNELS.${group}.${key} and ${declaredChannels.get(channel)}`
    );
    declaredChannels.set(channel, `${group}.${key}`);
  }
}

// 2. Every declared channel must be referenced by preload.ts.
const missingInPreload = [];
for (const [channel, ref] of declaredChannels) {
  const panelOnly = ref.startsWith('companion.') && !['companion.getStatus', 'companion.setVisible', 'companion.setHideFromCapture', 'companion.status'].includes(ref);
  const source = panelOnly ? companionSource : preloadSource;
  if (panelOnly) assert.doesNotMatch(preloadSource, new RegExp(`IPC_CHANNELS\\.${ref.replace('.', '\\.')}\\b`));
  if (!source.includes(`IPC_CHANNELS.${ref}`) && !source.includes(`'${channel}'`)) {
    missingInPreload.push(`${ref} (${channel})`);
  }
}
assert.deepEqual(
  missingInPreload,
  [],
  `Channels declared in IPC_CHANNELS but unused in src/preload.ts: ${missingInPreload.join(', ')}`
);

// Walk src/main.js and src/main/** to inspect main-process handlers and senders.
function walkMainFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMainFiles(full));
    else if (/\.(?:[cm]?js|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const mainFiles = [
  path.join(rootDir, 'src', 'main.js'),
  ...walkMainFiles(path.join(rootDir, 'src', 'main')),
];
const mainSources = mainFiles.map((file) => ({
  file: path.relative(rootDir, file).replace(/\\/g, '/'),
  text: fs.readFileSync(file, 'utf8'),
}));

// 3. Every declared channel must appear in main (either handled or emitted).
const orphanChannels = [];
for (const [channel, ref] of declaredChannels) {
  const found = mainSources.some(({ text }) => text.includes(`'${channel}'`) || text.includes(`"${channel}"`));
  if (!found) orphanChannels.push(`${ref} (${channel})`);
}
assert.deepEqual(
  orphanChannels,
  [],
  `Channels in IPC_CHANNELS with no handler or sender in main: ${orphanChannels.join(', ')}`
);

// 4. Every ipcMain.handle / ipcMain.on registration in main must be in IPC_CHANNELS.
const unregisteredMainHandlers = [];
const handlerRe = /\bipcMain\.(?:handle|on)\(\s*['"]([^'"]+)['"]/g;
for (const { file, text } of mainSources) {
  for (const match of text.matchAll(handlerRe)) {
    const channel = match[1];
    if (!declaredChannels.has(channel)) {
      unregisteredMainHandlers.push(`${channel} (${file})`);
    }
  }
}
assert.deepEqual(
  unregisteredMainHandlers,
  [],
  `ipcMain handlers missing from IPC_CHANNELS / preload: ${unregisteredMainHandlers.join(', ')}`
);

console.log(`preload IPC contract tests passed (${declaredChannels.size} channels verified)`);
