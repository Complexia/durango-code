// Assembles the skills the app installs for agents into build/generated/bundled-skills:
// the app's own (assets/bundled-skills) plus the two that ship inside the pinned
// durango-code CLI package, so their instructions always match the bundled CLI.
// Forge's generateAssets hook runs this for `start` and `package`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const codeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const replaceOnce = (text, from, to) => {
  if (text.split(from).length !== 2) {
    throw new Error(`durango-code's SKILL.md no longer contains exactly one ${JSON.stringify(from)}. Update scripts/bundled-skills.mjs.`);
  }
  return text.replace(from, () => to);
};

export function buildBundledSkills({
  assetsDir = path.join(codeDir, 'assets', 'bundled-skills'),
  cliDir = path.join(codeDir, 'node_modules', 'durango-code'),
  outDir = path.join(codeDir, 'build', 'generated', 'bundled-skills'),
} = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(assetsDir, outDir, { recursive: true });
  fs.cpSync(path.join(cliDir, 'skills', 'durango-workspaces'), path.join(outDir, 'durango-workspaces'), {
    recursive: true,
    dereference: true,
  });

  // Installed users have this skill as `use-orion-cli`. Keep that name so they
  // get updates and keep their on/off setting (docs/durango-rebrand.md).
  const cliSkill = path.join(outDir, 'use-orion-cli');
  fs.cpSync(path.join(cliDir, 'references'), path.join(cliSkill, 'references'), { recursive: true, dereference: true });
  let text = fs.readFileSync(path.join(cliDir, 'SKILL.md'), 'utf8');
  text = replaceOnce(text, 'name: use-durango-code\n', 'name: use-orion-cli\n');
  text = replaceOnce(text, '[durango-workspaces](skills/durango-workspaces/SKILL.md)', '`durango-workspaces`');
  fs.writeFileSync(path.join(cliSkill, 'SKILL.md'), text);
  return outDir;
}
