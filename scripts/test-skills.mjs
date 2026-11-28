import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-test-'));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

const symlinkDir = (target, linkPath) =>
  fs.symlink(path.resolve(target), linkPath, process.platform === 'win32' ? 'junction' : 'dir');

const {
  agentsSkillsDirectory,
  deleteSkill,
  disabledAgentsSkillsDirectory,
  disabledGeminiSkillsDirectory,
  disabledSkillsDirectory,
  geminiSkillsDirectory,
  installBundledSkillsFrom,
  installSkillFrom,
  listSkills,
  locateSkillDirectory,
  setSkillEnabled,
  skillPickerOptions,
  skillsDirectory,
} = await import('../src/main/skills.js');
const { app } = await import('electron');

const writeSkill = async (directory, name, marker, description = '') => {
  await fs.mkdir(directory, { recursive: true });
  const descLine = description ? `description: ${description}\n` : '';
  await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\n${descLine}---\n${marker}\n`);
};

const lstatOrNull = (target) => fs.lstat(target).catch(() => null);

const assertNoDanglingSymlinksIn = async (dirs) => {
  for (const dir of dirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const lstat = await lstatOrNull(full);
      if (!lstat?.isSymbolicLink()) continue;
      const stat = await fs.stat(full).catch(() => null);
      assert.ok(stat, `dangling symlink found: ${full}`);
    }
  }
};

const allSkillRoots = () => [
  skillsDirectory(),
  disabledSkillsDirectory(),
  agentsSkillsDirectory(),
  disabledAgentsSkillsDirectory(),
  geminiSkillsDirectory(),
  disabledGeminiSkillsDirectory(),
];

const resolvedTestHome = path.resolve(testHome);
for (const root of allSkillRoots()) {
  assert.ok(
    path.resolve(root).startsWith(`${resolvedTestHome}${path.sep}`),
    `refusing to run test outside fixture home: ${root}`
  );
}

try {
  // 1. Bundled skills install into ~/.claude/skills AND mirror into ~/.agents/skills.
  const bundledRoot = path.join(testHome, 'bundled');
  await writeSkill(path.join(bundledRoot, 'use-orion-cli'), 'use-orion-cli', 'bundled');
  const bundled = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(bundled.installed, ['use-orion-cli']);
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'use-orion-cli', 'SKILL.md'), 'utf-8'),
    /bundled/
  );
  const bundledMirrorPath = path.join(agentsSkillsDirectory(), 'use-orion-cli');
  assert.equal((await lstatOrNull(bundledMirrorPath))?.isSymbolicLink(), true, 'bundled skill is mirrored in ~/.agents/skills');
  assert.equal(
    await fs.realpath(bundledMirrorPath),
    await fs.realpath(path.join(skillsDirectory(), 'use-orion-cli'))
  );

  // Deactivating moves both canonical dir and managed symlink together (zero dangling links).
  assert.deepEqual(await setSkillEnabled({ id: 'use-orion-cli', enabled: false }), { ok: true });
  assert.match(
    await fs.readFile(path.join(disabledSkillsDirectory(), 'use-orion-cli', 'SKILL.md'), 'utf-8'),
    /bundled/
  );
  assert.equal(await lstatOrNull(bundledMirrorPath), null, 'active ~/.agents/skills mirror is removed on disable');
  const bundledDisabledMirror = path.join(disabledAgentsSkillsDirectory(), 'use-orion-cli');
  assert.equal((await lstatOrNull(bundledDisabledMirror))?.isSymbolicLink(), true, 'disabled mirror preserved in ~/.agents/skills-disabled');
  assert.equal(
    await fs.realpath(bundledDisabledMirror),
    await fs.realpath(path.join(disabledSkillsDirectory(), 'use-orion-cli'))
  );
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Re-running bundled install does not re-enable or re-mirror a disabled bundled skill.
  const bundledAgain = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(bundledAgain, { installed: [], skipped: ['use-orion-cli'] });
  assert.equal(await lstatOrNull(bundledMirrorPath), null);

  // 2. One-time upgrade migration: legacy bundled skill already in ~/.claude/skills gets mirrored once.
  const legacyBundledDir = path.join(skillsDirectory(), 'durango-workspaces');
  await writeSkill(path.join(bundledRoot, 'durango-workspaces'), 'durango-workspaces', 'workspaces');
  await writeSkill(legacyBundledDir, 'durango-workspaces', 'workspaces');
  await fs.writeFile(
    path.join(testHome, '.claude', '.orion-bundled-skills.json'),
    JSON.stringify({ installed: ['use-orion-cli', 'durango-workspaces'] }, null, 2)
  );
  const migrated = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(migrated.installed, []);
  assert.equal(migrated.mirrored, true);
  assert.equal(
    await fs.realpath(path.join(agentsSkillsDirectory(), 'durango-workspaces')),
    await fs.realpath(legacyBundledDir),
    'existing active bundled skill is mirrored once on upgrade'
  );
  // Disabled bundled skill stays unmirrored during upgrade migration.
  assert.equal(await lstatOrNull(bundledMirrorPath), null);
  // Subsequent launch does not re-mirror if the user removes or disables it.
  await setSkillEnabled({ id: 'durango-workspaces', enabled: false });
  const afterMigrateDisable = await installBundledSkillsFrom(bundledRoot);
  assert.equal(afterMigrateDisable.mirrored, undefined);
  assert.equal(await lstatOrNull(path.join(agentsSkillsDirectory(), 'durango-workspaces')), null);

  // 3. Import mirrors into ~/.agents/skills, handles staged replacement & rollback cleanly.
  const originalSource = path.join(testHome, 'sources', 'original');
  await writeSkill(originalSource, 'replace-me', 'original');
  const firstInstall = await installSkillFrom(originalSource, { overwriteAll: true });
  assert.equal(firstInstall.result.status, 'imported');
  assert.equal(
    (await lstatOrNull(path.join(agentsSkillsDirectory(), 'replace-me')))?.isSymbolicLink(),
    true,
    'imported skill is mirrored into ~/.agents/skills'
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
  assert.match(
    await fs.readFile(path.join(agentsSkillsDirectory(), 'replace-me', 'SKILL.md'), 'utf-8'),
    /replacement/
  );

  // Replacing a disabled skill activates it and retargets its disabled mirror with zero dangling links.
  const disabledReplacementSource = path.join(testHome, 'sources', 'disabled-replacement');
  const disabledTarget = path.join(disabledSkillsDirectory(), 'replace-disabled');
  await writeSkill(disabledTarget, 'replace-disabled', 'disabled-original');
  await fs.mkdir(disabledAgentsSkillsDirectory(), { recursive: true });
  await symlinkDir(disabledTarget, path.join(disabledAgentsSkillsDirectory(), 'replace-disabled'));
  await writeSkill(disabledReplacementSource, 'replace-disabled', 'enabled-replacement');
  const disabledReplacement = await installSkillFrom(disabledReplacementSource, { overwriteAll: true });
  assert.equal(disabledReplacement.result.status, 'replaced');
  assert.equal(await fs.stat(disabledTarget).catch(() => null), null);
  assert.equal(await lstatOrNull(path.join(disabledAgentsSkillsDirectory(), 'replace-disabled')), null);
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'replace-disabled', 'SKILL.md'), 'utf-8'),
    /enabled-replacement/
  );
  assert.match(
    await fs.readFile(path.join(agentsSkillsDirectory(), 'replace-disabled', 'SKILL.md'), 'utf-8'),
    /enabled-replacement/
  );
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // 4. Multi-root deduplication by realPath + provider badges (gemini-frontend-design, omarchy, standalone roots).
  const geminiDesignCanonical = path.join(skillsDirectory(), 'gemini-frontend-design');
  await writeSkill(geminiDesignCanonical, 'gemini-frontend-design', 'frontend', 'Frontend design skill');
  await fs.mkdir(geminiSkillsDirectory(), { recursive: true });
  await symlinkDir(geminiDesignCanonical, path.join(geminiSkillsDirectory(), 'gemini-frontend-design'));

  const externalOmarchy = path.join(testHome, 'external-share', 'omarchy');
  await writeSkill(externalOmarchy, 'omarchy', 'omarchy-body', 'Omarchy system config');
  await symlinkDir(externalOmarchy, path.join(skillsDirectory(), 'omarchy'));
  await symlinkDir(externalOmarchy, path.join(agentsSkillsDirectory(), 'omarchy'));

  const agentsOnlyDir = path.join(agentsSkillsDirectory(), 'codex-only');
  await writeSkill(agentsOnlyDir, 'codex-only', 'agents-root', 'Agents root skill');

  const geminiOnlyDir = path.join(geminiSkillsDirectory(), 'agy-only');
  await writeSkill(geminiOnlyDir, 'agy-only', 'gemini-root', 'Gemini root skill');

  // Same ID in two roots with DIFFERENT real folders -> must remain two separate rows!
  const claudeSeparate = path.join(skillsDirectory(), 'split-name');
  const agentsSeparate = path.join(agentsSkillsDirectory(), 'split-name');
  await writeSkill(claudeSeparate, 'split-name', 'claude-copy');
  await writeSkill(agentsSeparate, 'split-name', 'agents-copy');

  const listed = await listSkills();
  assert.equal(listed.ok, true);
  const byPath = new Map(listed.skills.map((s) => [s.path, s]));

  const gfdRows = listed.skills.filter((s) => s.id === 'gemini-frontend-design');
  assert.equal(gfdRows.length, 1, 'symlinked gemini-frontend-design deduplicates to one row');
  assert.deepEqual(gfdRows[0].providers, ['claude', 'antigravity']);
  assert.equal(gfdRows[0].enabled, true);
  assert.equal(gfdRows[0].isExternalSymlink, false);

  const omarchyRows = listed.skills.filter((s) => s.id === 'omarchy');
  assert.equal(omarchyRows.length, 1, 'external symlinks in multiple roots deduplicate to one row');
  assert.deepEqual(omarchyRows[0].providers, ['claude', 'antigravity', 'codex']);
  assert.equal(omarchyRows[0].isExternalSymlink, true);

  assert.deepEqual(byPath.get(agentsOnlyDir)?.providers, ['antigravity', 'codex']);
  assert.deepEqual(byPath.get(geminiOnlyDir)?.providers, ['antigravity']);
  assert.equal(listed.skills.filter((s) => s.id === 'split-name').length, 2, 'distinct folders with same id stay separate');

  // Toggling gemini-frontend-design moves canonical dir AND manual ~/.gemini/config/skills symlink together.
  assert.deepEqual(
    await setSkillEnabled({ id: 'gemini-frontend-design', skillPath: geminiDesignCanonical, enabled: false }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(geminiDesignCanonical), null);
  assert.equal(await lstatOrNull(path.join(geminiSkillsDirectory(), 'gemini-frontend-design')), null);
  assert.equal(
    await fs.realpath(path.join(disabledGeminiSkillsDirectory(), 'gemini-frontend-design')),
    await fs.realpath(path.join(disabledSkillsDirectory(), 'gemini-frontend-design'))
  );
  await assertNoDanglingSymlinksIn(allSkillRoots());

  const listedAfterDisable = await listSkills();
  const gfdDisabled = listedAfterDisable.skills.filter((s) => s.id === 'gemini-frontend-design');
  assert.equal(gfdDisabled.length, 1);
  assert.equal(gfdDisabled[0].enabled, false);
  assert.deepEqual(gfdDisabled[0].providers, ['claude', 'antigravity'], 'inactive row keeps its provider badges');

  // Re-enabling gemini-frontend-design restores both locations cleanly.
  assert.deepEqual(
    await setSkillEnabled({ id: 'gemini-frontend-design', skillPath: gfdDisabled[0].path, enabled: true }),
    { ok: true }
  );
  assert.equal(
    await fs.realpath(path.join(geminiSkillsDirectory(), 'gemini-frontend-design')),
    await fs.realpath(geminiDesignCanonical)
  );
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Toggling external symlink (omarchy) moves symlinks without touching the external target.
  assert.deepEqual(
    await setSkillEnabled({ id: 'omarchy', skillPath: omarchyRows[0].path, enabled: false }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'omarchy')), null);
  assert.equal(await lstatOrNull(path.join(agentsSkillsDirectory(), 'omarchy')), null);
  assert.equal(await fs.realpath(path.join(disabledSkillsDirectory(), 'omarchy')), await fs.realpath(externalOmarchy));
  assert.equal(await fs.realpath(path.join(disabledAgentsSkillsDirectory(), 'omarchy')), await fs.realpath(externalOmarchy));
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Deleting an external symlink removes links in all roots without deleting the external folder.
  assert.deepEqual(
    await deleteSkill({
      id: 'omarchy',
      skillPath: path.join(disabledSkillsDirectory(), 'omarchy'),
      enabled: false,
      confirm: false,
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(path.join(disabledSkillsDirectory(), 'omarchy')), null);
  assert.equal(await lstatOrNull(path.join(disabledAgentsSkillsDirectory(), 'omarchy')), null);
  assert.match(await fs.readFile(path.join(externalOmarchy, 'SKILL.md'), 'utf-8'), /omarchy-body/, 'external target untouched');

  // Deleting a canonical skill also removes its manual/managed symlinks (zero dangling links).
  const trashedPaths = [];
  assert.deepEqual(
    await deleteSkill({
      id: 'gemini-frontend-design',
      skillPath: geminiDesignCanonical,
      enabled: true,
      confirm: false,
      trashItem: async (target) => {
        trashedPaths.push(target);
        await fs.rm(target, { recursive: true, force: true });
      },
    }),
    { ok: true }
  );
  assert.deepEqual(trashedPaths, [geminiDesignCanonical]);
  assert.equal(await lstatOrNull(geminiDesignCanonical), null);
  assert.equal(await lstatOrNull(path.join(geminiSkillsDirectory(), 'gemini-frontend-design')), null);
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Deleting a disabled skill with a pre-existing dangling symlink pointing at its active path cleans it up too.
  const staleDisabled = path.join(disabledSkillsDirectory(), 'stale-dangling');
  const staleActiveTarget = path.join(skillsDirectory(), 'stale-dangling');
  const staleGeminiLink = path.join(geminiSkillsDirectory(), 'stale-dangling');
  await writeSkill(staleDisabled, 'stale-dangling', 'disabled-stale');
  await symlinkDir(staleActiveTarget, staleGeminiLink);
  assert.equal(await fs.stat(staleGeminiLink).catch(() => null), null, 'precondition: symlink is dangling');
  assert.deepEqual(
    await deleteSkill({
      id: 'stale-dangling',
      skillPath: staleDisabled,
      enabled: false,
      confirm: false,
      trashItem: async (target) => {
        await fs.rm(target, { recursive: true, force: true });
      },
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(staleDisabled), null);
  assert.equal(await lstatOrNull(staleGeminiLink), null, 'dangling symlink cleaned up on delete');
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Deleting a disabled duplicate folder must NOT unlink the separate active duplicate's Agents mirror.
  const dupActive = path.join(skillsDirectory(), 'twin-skill');
  const dupDisabled = path.join(disabledSkillsDirectory(), 'twin-skill');
  const dupActiveAgentsLink = path.join(agentsSkillsDirectory(), 'twin-skill');
  await writeSkill(dupActive, 'twin-skill', 'active-twin');
  await writeSkill(dupDisabled, 'twin-skill', 'disabled-twin');
  await symlinkDir(dupActive, dupActiveAgentsLink);
  assert.deepEqual(
    await deleteSkill({
      id: 'twin-skill',
      skillPath: dupDisabled,
      enabled: false,
      confirm: false,
      trashItem: async (target) => {
        await fs.rm(target, { recursive: true, force: true });
      },
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(dupDisabled), null);
  assert.equal(
    await fs.realpath(dupActiveAgentsLink),
    await fs.realpath(dupActive),
    'active duplicate Agents symlink must survive deleting the disabled duplicate'
  );

  // Replacing a disabled external symlink must NOT redirect an independent active alias pointing at the same external dir.
  const independentExternal = path.join(testHome, 'external-share', 'shared-ext');
  await writeSkill(independentExternal, 'shared-ext', 'ext-original');
  await symlinkDir(independentExternal, path.join(disabledSkillsDirectory(), 'ext-replace'));
  const independentAgentsAlias = path.join(agentsSkillsDirectory(), 'independent-alias');
  await symlinkDir(independentExternal, independentAgentsAlias);
  const extReplacementSrc = path.join(testHome, 'sources', 'ext-replace-src');
  await writeSkill(extReplacementSrc, 'ext-replace', 'imported-new');
  const extReplaceResult = await installSkillFrom(extReplacementSrc, { overwriteAll: true });
  assert.equal(extReplaceResult.result.status, 'replaced');
  assert.equal(
    await fs.realpath(independentAgentsAlias),
    await fs.realpath(independentExternal),
    'independent external alias must keep pointing to external folder'
  );

  // Mixed-state row (canonical in skills-disabled, active Agents symlink) returned by listSkills() must be deletable.
  const mixedCanonical = path.join(disabledSkillsDirectory(), 'mixed-row');
  const mixedAgentsLink = path.join(agentsSkillsDirectory(), 'mixed-row');
  await writeSkill(mixedCanonical, 'mixed-row', 'mixed');
  await symlinkDir(mixedCanonical, mixedAgentsLink);
  const mixedListed = (await listSkills()).skills.find((s) => s.id === 'mixed-row');
  assert.ok(mixedListed, 'mixed-state row appears in listSkills');
  assert.equal(mixedListed.enabled, true);
  assert.equal(mixedListed.path, mixedCanonical);
  assert.deepEqual(
    await deleteSkill({
      id: mixedListed.id,
      skillPath: mixedListed.path,
      enabled: mixedListed.enabled,
      confirm: false,
      trashItem: async (target) => {
        await fs.rm(target, { recursive: true, force: true });
      },
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(mixedCanonical), null);
  assert.equal(await lstatOrNull(mixedAgentsLink), null);
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // External chained symlink where stationary disabled alias pointed through active alias must not dangle on disable.
  const chainedExternal = path.join(testHome, 'external-share', 'chained-ext');
  await writeSkill(chainedExternal, 'chained-ext', 'chained');
  const activeClaudeExt = path.join(skillsDirectory(), 'chained-ext');
  const disabledAgentsChained = path.join(disabledAgentsSkillsDirectory(), 'chained-ext');
  await symlinkDir(chainedExternal, activeClaudeExt);
  await symlinkDir(activeClaudeExt, disabledAgentsChained);
  assert.deepEqual(
    await setSkillEnabled({ id: 'chained-ext', skillPath: activeClaudeExt, enabled: false }),
    { ok: true }
  );
  assert.equal(await fs.realpath(disabledAgentsChained), await fs.realpath(chainedExternal));
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // Import collision in ~/.agents/skills leaves unrelated folder intact and reports a warning.
  const unrelatedAgentsFolder = path.join(agentsSkillsDirectory(), 'mirror-collision');
  await writeSkill(unrelatedAgentsFolder, 'mirror-collision', 'unrelated-agents');
  const collisionImportSrc = path.join(testHome, 'sources', 'mirror-collision');
  await writeSkill(collisionImportSrc, 'mirror-collision', 'imported-claude');
  const collisionImport = await installSkillFrom(collisionImportSrc, { overwriteAll: true });
  assert.equal(collisionImport.result.status, 'imported');
  assert.ok(collisionImport.result.warning, 'mirror collision reports a warning');
  assert.match(await fs.readFile(path.join(unrelatedAgentsFolder, 'SKILL.md'), 'utf-8'), /unrelated-agents/);

  // Toggling one of two non-symlinked same-id skills only toggles the targeted path.
  assert.deepEqual(
    await setSkillEnabled({ id: 'split-name', skillPath: agentsSeparate, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(claudeSeparate), 'Claude copy stays active');
  assert.equal(await lstatOrNull(agentsSeparate), null, 'Agents copy was deactivated');
  assert.ok(await lstatOrNull(path.join(disabledAgentsSkillsDirectory(), 'split-name')));

  // Collision check: pre-flight rejects move without partially moving canonical folder.
  const collideClaude = path.join(skillsDirectory(), 'collide-move');
  await writeSkill(collideClaude, 'collide-move', 'active-copy');
  await symlinkDir(collideClaude, path.join(agentsSkillsDirectory(), 'collide-move'));
  await writeSkill(path.join(disabledAgentsSkillsDirectory(), 'collide-move'), 'collide-move', 'blocking-disabled');
  const collideResult = await setSkillEnabled({ id: 'collide-move', skillPath: collideClaude, enabled: false });
  assert.equal(collideResult.ok, false);
  assert.ok(await lstatOrNull(collideClaude), 'canonical folder remains untouched on collision');
  assert.ok(await lstatOrNull(path.join(agentsSkillsDirectory(), 'collide-move')), 'active symlink remains untouched on collision');
  await assertNoDanglingSymlinksIn(allSkillRoots());

  // 5. Existing duplicate-ID locateSkillDirectory safety assertions.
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

  // 6. Picker options regression check.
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
