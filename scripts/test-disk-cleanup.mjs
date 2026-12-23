import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { removeLegacyThreadsTempFiles, trimBrowserCodeCache } from '../src/main/disk-cleanup.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'disk-cleanup-'));
try {
  // Only old leftovers of the single-file thread store go.
  const old = ['orion-threads.json.37280.tmp', 'orion-threads.json.59011.ab12.tmp'];
  const kept = ['orion-threads.json', 'orion-threads.json.77.tmp', 'orion-store.json', 'orion-store.json.5.tmp', 'orion-threads.v1-backup.json', 'notes.tmp'];
  for (const name of [...old, ...kept]) await fs.writeFile(path.join(root, name), 'x');
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of [...old, ...kept]) {
    if (name !== 'orion-threads.json.77.tmp') await fs.utimes(path.join(root, name), twoDaysAgo, twoDaysAgo);
  }
  assert.deepEqual((await removeLegacyThreadsTempFiles(root)).sort(), old);
  assert.deepEqual((await fs.readdir(root)).sort(), [...kept].sort());
  assert.deepEqual(await removeLegacyThreadsTempFiles(path.join(root, 'missing')), []);

  // The code cache is cleared only past its limit.
  await fs.mkdir(path.join(root, 'Code Cache', 'js'), { recursive: true });
  await fs.writeFile(path.join(root, 'Code Cache', 'js', 'a'), Buffer.alloc(2_000));
  let cleared = 0;
  const session = { storagePath: root, clearCodeCaches: async () => void (cleared += 1) };
  assert.equal(await trimBrowserCodeCache(session, 2_000), false);
  assert.equal(await trimBrowserCodeCache(session, 1_999), true);
  assert.equal(cleared, 1);
  assert.equal(await trimBrowserCodeCache({ storagePath: null }), false);
  console.log('Disk cleanup checks passed.');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
