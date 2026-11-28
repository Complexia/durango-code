import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-test-'));
process.env.HOME = testHome;

const {
  agentsDisabledSkillsDirectory,
  agentsSkillsDirectory,
  deleteSkill,
  disabledSkillsDirectory,
  geminiDisabledSkillsDirectory,
  geminiSkillsDirectory,
  geminiUserDisabledSkillsDirectory,
  geminiUserSkillsDirectory,
  installBundledSkillsFrom,
  installSkillFrom,
  listSkills,
  locateSkillDirectory,
  setSkillEnabled,
  skillPickerOptions,
  skillsDirectory,
} = await import('../src/main/skills.js');
const { app } = await import('electron');

const writeSkill = async (directory, name, marker) => {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`);
};

const lstatOrNull = (target) => fs.lstat(target).catch(() => null);

const assertNoDanglingSymlinksIn = async (dir) => {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    const targetStat = await fs.stat(full).catch(() => null);
    assert.ok(targetStat, `unexpected dangling symlink in ${dir}: ${entry.name}`);
  }
};

try {
  // 1. Bundled install creates canonical folder in ~/.claude/skills AND managed
  //    symlink in ~/.agents/skills; toggling OFF parks both cleanly.
  const bundledRoot = path.join(testHome, 'bundled');
  await writeSkill(path.join(bundledRoot, 'use-orion-cli'), 'use-orion-cli', 'bundled');
  const bundled = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(bundled.installed, ['use-orion-cli']);
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'use-orion-cli', 'SKILL.md'), 'utf-8'),
    /bundled/
  );
  const bundledAgentsLink = path.join(agentsSkillsDirectory(), 'use-orion-cli');
  assert.equal((await lstatOrNull(bundledAgentsLink))?.isSymbolicLink(), true, 'bundled skill should link into ~/.agents/skills');
  assert.equal(
    await fs.realpath(bundledAgentsLink),
    await fs.realpath(path.join(skillsDirectory(), 'use-orion-cli'))
  );

  let listed = await listSkills();
  assert.equal(listed.ok, true);
  const bundledRow = listed.skills.find((s) => s.id === 'use-orion-cli');
  assert.ok(bundledRow, 'bundled skill should appear once in listSkills');
  assert.deepEqual(bundledRow.providers, ['claude', 'antigravity']);
  assert.equal(bundledRow.enabled, true);

  assert.deepEqual(await setSkillEnabled({ id: 'use-orion-cli', enabled: false }), { ok: true });
  assert.match(
    await fs.readFile(path.join(disabledSkillsDirectory(), 'use-orion-cli', 'SKILL.md'), 'utf-8'),
    /bundled/
  );
  assert.equal(await lstatOrNull(bundledAgentsLink), null, 'toggling OFF must remove symlink from active ~/.agents/skills');
  assert.equal(
    (await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'use-orion-cli')))?.isSymbolicLink(),
    true,
    'toggling OFF should park symlink in ~/.agents/skills-disabled'
  );
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());

  listed = await listSkills();
  const disabledBundledRows = listed.skills.filter((s) => s.id === 'use-orion-cli');
  assert.equal(disabledBundledRows.length, 1, 'disabled symlinked skill must stay deduplicated as one row');
  assert.equal(disabledBundledRows[0].enabled, false);
  assert.deepEqual(disabledBundledRows[0].providers, ['claude', 'antigravity']);

  const bundledAgain = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(bundledAgain, { installed: [], skipped: ['use-orion-cli'] });
  assert.equal(await lstatOrNull(bundledAgentsLink), null, 're-running bundled install must not re-enable disabled link');

  // 2. Import + staged failure + replacement + disabled replacement.
  const originalSource = path.join(testHome, 'sources', 'original');
  await writeSkill(originalSource, 'replace-me', 'original');
  const firstInstall = await installSkillFrom(originalSource, { overwriteAll: true });
  assert.equal(firstInstall.result.status, 'imported');
  assert.equal(
    (await lstatOrNull(path.join(agentsSkillsDirectory(), 'replace-me')))?.isSymbolicLink(),
    true,
    'imported skill should create managed symlink in ~/.agents/skills'
  );

  const installedFile = path.join(skillsDirectory(), 'replace-me', 'SKILL.md');
  const brokenSource = path.join(testHome, 'sources', 'broken');
  await writeSkill(brokenSource, 'replace-me', 'broken');
  await fs.symlink(path.join(brokenSource, 'missing-target'), path.join(brokenSource, 'broken-link'));
  const failedReplacement = await installSkillFrom(brokenSource, { overwriteAll: true });
  assert.equal(failedReplacement.result.status, 'error');
  assert.match(await fs.readFile(installedFile, 'utf-8'), /original/);
  assert.equal(
    (await fs.readdir(skillsDirectory())).some((entry) => entry.startsWith('.orion-skill-import-')),
    false,
    'a failed staged copy should leave the installed skill intact and clean up partial data'
  );

  const replacementSource = path.join(testHome, 'sources', 'replacement');
  await writeSkill(replacementSource, 'replace-me', 'replacement');
  const replacement = await installSkillFrom(replacementSource, { overwriteAll: true });
  assert.equal(replacement.result.status, 'replaced');
  assert.match(await fs.readFile(installedFile, 'utf-8'), /replacement/);

  const disabledReplacementSource = path.join(testHome, 'sources', 'disabled-replacement');
  const disabledTarget = path.join(disabledSkillsDirectory(), 'replace-disabled');
  await writeSkill(disabledTarget, 'replace-disabled', 'disabled-original');
  await fs.mkdir(agentsDisabledSkillsDirectory(), { recursive: true });
  await fs.symlink(
    path.join(skillsDirectory(), 'replace-disabled'),
    path.join(agentsDisabledSkillsDirectory(), 'replace-disabled')
  );
  await writeSkill(disabledReplacementSource, 'replace-disabled', 'enabled-replacement');
  const disabledReplacement = await installSkillFrom(disabledReplacementSource, { overwriteAll: true });
  assert.equal(disabledReplacement.result.status, 'replaced');
  assert.equal(await fs.stat(disabledTarget).catch(() => null), null);
  assert.equal(
    await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'replace-disabled')),
    null,
    'replacing a disabled skill should restore its parked companion symlink'
  );
  assert.equal(
    (await lstatOrNull(path.join(agentsSkillsDirectory(), 'replace-disabled')))?.isSymbolicLink(),
    true
  );
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'replace-disabled', 'SKILL.md'), 'utf-8'),
    /enabled-replacement/
  );

  // 3. Import must NOT clobber an existing real directory in ~/.agents/skills/<id>.
  const existingAgentsDir = path.join(agentsSkillsDirectory(), 'no-clobber');
  await writeSkill(existingAgentsDir, 'no-clobber', 'user-owned-agents-skill');
  const claudeImportSource = path.join(testHome, 'sources', 'no-clobber');
  await writeSkill(claudeImportSource, 'no-clobber', 'imported-claude-skill');
  const noClobberImport = await installSkillFrom(claudeImportSource, { overwriteAll: true });
  assert.equal(noClobberImport.result.status, 'imported');
  assert.equal((await lstatOrNull(existingAgentsDir))?.isSymbolicLink(), false, 'must not replace user real dir with symlink');
  assert.match(await fs.readFile(path.join(existingAgentsDir, 'SKILL.md'), 'utf-8'), /user-owned-agents-skill/);
  assert.match(await fs.readFile(path.join(skillsDirectory(), 'no-clobber', 'SKILL.md'), 'utf-8'), /imported-claude-skill/);

  listed = await listSkills();
  const noClobberRows = listed.skills.filter((s) => s.id === 'no-clobber');
  assert.equal(noClobberRows.length, 2, 'two distinct real directories with the same id must stay separate rows');
  const noClobberAgentsRow = noClobberRows.find((s) => path.resolve(s.path) === path.resolve(existingAgentsDir));
  const noClobberClaudeRow = noClobberRows.find((s) => path.resolve(s.path) === path.resolve(path.join(skillsDirectory(), 'no-clobber')));
  assert.deepEqual(noClobberAgentsRow?.providers, ['antigravity']);
  assert.deepEqual(noClobberClaudeRow?.providers, ['claude']);

  // Toggling only the ~/.agents/skills copy by path leaves the ~/.claude/skills copy active.
  assert.deepEqual(
    await setSkillEnabled({ id: 'no-clobber', skillPath: existingAgentsDir, enabled: false }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(existingAgentsDir), null);
  assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'no-clobber')));
  assert.ok(await lstatOrNull(path.join(skillsDirectory(), 'no-clobber')));

  // 4. Deduplication of symlinked skill across ~/.claude/skills and ~/.gemini/config/skills,
  //    plus symlink-clean toggle OFF, toggle ON, and delete.
  const frontendDesignDir = path.join(skillsDirectory(), 'gemini-frontend-design');
  await writeSkill(frontendDesignDir, 'gemini-frontend-design', 'frontend design skill');
  await fs.mkdir(geminiSkillsDirectory(), { recursive: true });
  const geminiDesignLink = path.join(geminiSkillsDirectory(), 'gemini-frontend-design');
  await fs.symlink(frontendDesignDir, geminiDesignLink);

  listed = await listSkills();
  const designRows = listed.skills.filter((s) => s.id === 'gemini-frontend-design');
  assert.equal(designRows.length, 1, 'symlinked Claude + Gemini skill must deduplicate into one row');
  assert.deepEqual(designRows[0].providers, ['claude', 'antigravity']);
  assert.equal(designRows[0].locations.length, 2);
  assert.equal(designRows[0].enabled, true);

  // Toggle OFF leaves ZERO dangling symlinks in ~/.gemini/config/skills.
  assert.deepEqual(
    await setSkillEnabled({ id: 'gemini-frontend-design', skillPath: designRows[0].path, enabled: false }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(frontendDesignDir), null);
  assert.equal(await lstatOrNull(geminiDesignLink), null);
  assert.ok(await lstatOrNull(path.join(disabledSkillsDirectory(), 'gemini-frontend-design')));
  assert.equal(
    (await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'gemini-frontend-design')))?.isSymbolicLink(),
    true
  );
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(skillsDirectory());

  listed = await listSkills();
  const designDisabledRows = listed.skills.filter((s) => s.id === 'gemini-frontend-design');
  assert.equal(designDisabledRows.length, 1, 'disabled symlinked skill must not create a ghost row');
  assert.equal(designDisabledRows[0].enabled, false);
  assert.deepEqual(designDisabledRows[0].providers, ['claude', 'antigravity']);

  // Toggle ON restores both canonical folder and Gemini symlink cleanly.
  assert.deepEqual(
    await setSkillEnabled({ id: 'gemini-frontend-design', skillPath: designDisabledRows[0].path, enabled: true }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(frontendDesignDir));
  assert.equal((await lstatOrNull(geminiDesignLink))?.isSymbolicLink(), true);
  assert.equal(await fs.realpath(geminiDesignLink), await fs.realpath(frontendDesignDir));
  assert.equal(await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'gemini-frontend-design')), null);
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // Delete removes canonical folder AND companion symlink with zero dangling symlinks left.
  assert.deepEqual(
    await deleteSkill({
      id: 'gemini-frontend-design',
      skillPath: frontendDesignDir,
      enabled: true,
      confirm: false,
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(frontendDesignDir), null);
  assert.equal(await lstatOrNull(geminiDesignLink), null, 'delete must unlink companion symlink');
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // 5. Legacy dangling symlink in active root (pointing to a disabled skill)
  //    associates cleanly with the disabled skill rather than creating a ghost row.
  const legacyDisabledDir = path.join(disabledSkillsDirectory(), 'legacy-linked');
  await writeSkill(legacyDisabledDir, 'legacy-linked', 'legacy disabled skill');
  const legacyDanglingLink = path.join(geminiSkillsDirectory(), 'legacy-linked');
  await fs.symlink(path.join(skillsDirectory(), 'legacy-linked'), legacyDanglingLink);

  // Orphaned broken symlink pointing nowhere must be ignored safely.
  await fs.symlink(
    path.join(testHome, 'does-not-exist-anywhere'),
    path.join(geminiSkillsDirectory(), 'totally-broken')
  );

  listed = await listSkills();
  const legacyRows = listed.skills.filter((s) => s.id === 'legacy-linked');
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0].enabled, false);
  assert.deepEqual(legacyRows[0].providers, ['claude', 'antigravity']);
  assert.equal(listed.skills.some((s) => s.id === 'totally-broken'), false);

  // Delete cleans up both the disabled folder and the legacy dangling symlink!
  assert.deepEqual(
    await deleteSkill({
      id: 'legacy-linked',
      skillPath: legacyDisabledDir,
      enabled: false,
      confirm: false,
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(legacyDisabledDir), null);
  assert.equal(await lstatOrNull(legacyDanglingLink), null);

  // Clean up the intentionally broken orphan symlink before remaining checks.
  await fs.unlink(path.join(geminiSkillsDirectory(), 'totally-broken'));

  // 6. Standalone skills in ~/.agents/skills, ~/.gemini/config/skills, and ~/.gemini/skills.
  const standaloneAgents = path.join(agentsSkillsDirectory(), 'standalone-agents');
  const standaloneGemini = path.join(geminiSkillsDirectory(), 'standalone-gemini');
  const standaloneGeminiUser = path.join(geminiUserSkillsDirectory(), 'standalone-gemini-user');
  await writeSkill(standaloneAgents, 'standalone-agents', 'agents only');
  await writeSkill(standaloneGemini, 'standalone-gemini', 'gemini config only');
  await writeSkill(standaloneGeminiUser, 'standalone-gemini-user', 'gemini user only');

  listed = await listSkills();
  for (const [id, expectedPath] of [
    ['standalone-agents', standaloneAgents],
    ['standalone-gemini', standaloneGemini],
    ['standalone-gemini-user', standaloneGeminiUser],
  ]) {
    const row = listed.skills.find((s) => s.id === id);
    assert.ok(row, `${id} should be discovered`);
    assert.deepEqual(row.providers, ['antigravity']);
    assert.equal(path.resolve(row.path), path.resolve(expectedPath));
    assert.deepEqual(
      await locateSkillDirectory({ id, skillPath: expectedPath, enabled: true }),
      { directory: expectedPath, enabled: true }
    );
  }

  // Toggle standalone skills OFF and back ON.
  assert.deepEqual(
    await setSkillEnabled({ id: 'standalone-agents', skillPath: standaloneAgents, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'standalone-agents')));
  assert.deepEqual(
    await setSkillEnabled({
      id: 'standalone-agents',
      skillPath: path.join(agentsDisabledSkillsDirectory(), 'standalone-agents'),
      enabled: true,
    }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(standaloneAgents));

  assert.deepEqual(
    await setSkillEnabled({ id: 'standalone-gemini', skillPath: standaloneGemini, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini')));
  assert.deepEqual(
    await deleteSkill({
      id: 'standalone-gemini',
      skillPath: path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini'),
      enabled: false,
      confirm: false,
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini')), null);

  assert.deepEqual(
    await setSkillEnabled({ id: 'standalone-gemini-user', skillPath: standaloneGeminiUser, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(path.join(geminiUserDisabledSkillsDirectory(), 'standalone-gemini-user')));

  // 7. External symlinked skill (both ~/.claude/skills and ~/.agents/skills point to ~/dev/ext-skill):
  //    deduplicates into one row, toggles cleanly, and delete removes ONLY the symlinks, never ~/dev/ext-skill.
  const externalSkillDir = path.join(testHome, 'dev', 'ext-skill');
  await writeSkill(externalSkillDir, 'ext-skill', 'external dev skill');
  const extClaudeLink = path.join(skillsDirectory(), 'ext-skill');
  const extAgentsLink = path.join(agentsSkillsDirectory(), 'ext-skill');
  await fs.symlink(externalSkillDir, extClaudeLink);
  await fs.symlink(externalSkillDir, extAgentsLink);

  listed = await listSkills();
  const extRows = listed.skills.filter((s) => s.id === 'ext-skill');
  assert.equal(extRows.length, 1);
  assert.deepEqual(extRows[0].providers, ['claude', 'antigravity']);
  assert.deepEqual(await setSkillEnabled({ id: 'ext-skill', skillPath: extClaudeLink, enabled: false }), { ok: true });
  assert.equal(await lstatOrNull(extClaudeLink), null);
  assert.equal(await lstatOrNull(extAgentsLink), null);
  assert.ok(await lstatOrNull(path.join(disabledSkillsDirectory(), 'ext-skill')));
  assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'ext-skill')));
  assert.deepEqual(
    await deleteSkill({
      id: 'ext-skill',
      skillPath: path.join(disabledSkillsDirectory(), 'ext-skill'),
      enabled: false,
      confirm: false,
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(path.join(disabledSkillsDirectory(), 'ext-skill')), null);
  assert.equal(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'ext-skill')), null);
  assert.match(
    await fs.readFile(path.join(externalSkillDir, 'SKILL.md'), 'utf-8'),
    /external dev skill/,
    'deleting a symlink-only skill must never delete the external target directory'
  );

  // 8. Collision safety: toggling OFF must abort before moving anything if a
  //    companion root already has a collision in *-disabled.
  const collideClaude = path.join(skillsDirectory(), 'collide-off');
  const collideAgentsLink = path.join(agentsSkillsDirectory(), 'collide-off');
  const collideAgentsDisabledBlocker = path.join(agentsDisabledSkillsDirectory(), 'collide-off');
  await writeSkill(collideClaude, 'collide-off', 'active canonical');
  await fs.symlink(collideClaude, collideAgentsLink);
  await writeSkill(collideAgentsDisabledBlocker, 'collide-off', 'existing disabled blocker');
  const blockedToggle = await setSkillEnabled({ id: 'collide-off', skillPath: collideClaude, enabled: false });
  assert.equal(blockedToggle.ok, false);
  assert.ok(await lstatOrNull(collideClaude), 'failed toggle must leave canonical folder in place');
  assert.ok(await lstatOrNull(collideAgentsLink), 'failed toggle must leave companion symlink in place');

  // 9. Path traversal & invalid path rejection.
  assert.equal((await setSkillEnabled({ id: '../escape', enabled: false })).ok, false);
  assert.equal(
    (await setSkillEnabled({ id: 'replace-me', skillPath: path.join(testHome, 'outside', 'replace-me'), enabled: false })).ok,
    false
  );

  // 10. Existing duplicate locateSkillDirectory regression checks.
  const duplicateActive = path.join(skillsDirectory(), 'duplicate');
  const duplicateDisabled = path.join(disabledSkillsDirectory(), 'duplicate');
  await writeSkill(duplicateActive, 'duplicate', 'active');
  await writeSkill(duplicateDisabled, 'duplicate', 'disabled');
  assert.deepEqual(
    await locateSkillDirectory({ id: 'duplicate', skillPath: duplicateActive, enabled: true }),
    { directory: duplicateActive, enabled: true }
  );
  assert.deepEqual(
    await locateSkillDirectory({ id: 'duplicate', skillPath: duplicateDisabled, enabled: false }),
    { directory: duplicateDisabled, enabled: false }
  );
  assert.equal(
    await locateSkillDirectory({ id: 'duplicate', skillPath: duplicateDisabled, enabled: true }),
    null,
    'a row path must not resolve to the same id in the other managed root'
  );
  assert.equal(
    await locateSkillDirectory({ id: 'duplicate' }),
    null,
    'an ambiguous legacy request must not fall back to the active directory'
  );

  // 11. Platform file picker options.
  const linuxFiles = skillPickerOptions('linux', 'file');
  const linuxDirectory = skillPickerOptions('linux', 'directory');
  assert.deepEqual(linuxFiles.properties, ['openFile', 'multiSelections']);
  assert.deepEqual(linuxDirectory.properties, ['openDirectory', 'multiSelections']);
  assert.equal(linuxFiles.properties.includes('openDirectory'), false);
  assert.equal(linuxDirectory.properties.includes('openFile'), false);

  console.log('Skill management regression checks passed.');
} finally {
  await fs.rm(testHome, { recursive: true, force: true });
  app.quit();
}
