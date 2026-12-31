// The skills folder assembled from the app's own skills and the pinned CLI package.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBundledSkills } from './bundled-skills.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-skills-test-'));
const cliDir = fileURLToPath(new URL('../node_modules/durango-code', import.meta.url));
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
try {
  const outDir = path.join(root, 'out');
  fs.mkdirSync(path.join(outDir, 'stale'), { recursive: true });
  buildBundledSkills({ outDir });

  assert.deepEqual(fs.readdirSync(outDir).filter((name) => !name.startsWith('.')).sort(), [
    'durango-browser-use',
    'durango-creator-studio',
    'durango-movie-editor',
    'durango-workspaces',
    'use-orion-cli',
  ]);
  for (const id of fs.readdirSync(outDir).filter((name) => !name.startsWith('.'))) {
    const text = read(outDir, id, 'SKILL.md');
    assert.match(text, new RegExp(`^---\\nname: ${id}\\r?\\n`), `${id} must be named after its folder`);
    for (const [, link] of text.matchAll(/\]\((?!https?:|#)([^)#\s]+)/g)) {
      assert.ok(fs.existsSync(path.join(outDir, id, link)), `${id} links to missing ${link}`);
    }
  }
  assert.equal(read(outDir, 'durango-workspaces', 'SKILL.md'), read(cliDir, 'skills', 'durango-workspaces', 'SKILL.md'));
  assert.equal(read(outDir, 'use-orion-cli', 'references', 'commands.md'), read(cliDir, 'references', 'commands.md'));

  // A CLI whose skill was reworded fails the build instead of shipping a broken one.
  const changedCli = path.join(root, 'cli');
  fs.cpSync(cliDir, changedCli, { recursive: true, dereference: true });
  fs.writeFileSync(path.join(changedCli, 'SKILL.md'), '---\nname: renamed\n---\n');
  assert.throws(() => buildBundledSkills({ cliDir: changedCli, outDir: path.join(root, 'broken') }), /bundled-skills\.mjs/);
  console.log('Bundled skill assembly checks passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
