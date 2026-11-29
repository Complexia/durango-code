import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const testHome = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-test-'));
const externalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-external-'));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
if (process.platform === 'win32') {
  const parsedHome = path.parse(testHome);
  process.env.HOMEDRIVE = parsedHome.root.replace(/[\\/]+$/, '');
  process.env.HOMEPATH = testHome.slice(parsedHome.root.length - 1);
}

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
  managedSkillRoots,
  projectSkillRoots,
  revealSkill,
  setSkillEnabled,
  skillPickerOptions,
  skillsDirectory,
} = await import('../src/main/skills.js');
const { app } = await import('electron');

// Guard: verify every managed root resolves strictly inside `testHome` before
// performing any filesystem mutations (important on Windows & CI).
const resolvedTestHome = path.resolve(testHome);
for (const root of managedSkillRoots()) {
  for (const dir of [root.activeDir, root.disabledDir]) {
    const resolvedDir = path.resolve(dir);
    assert.ok(
      resolvedDir.startsWith(`${resolvedTestHome}${path.sep}`),
      `managed root ${resolvedDir} escaped testHome ${resolvedTestHome}`
    );
  }
}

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
  //    symlink in ~/.agents/skills; toggling OFF parks both cleanly; upgrade
  //    reconciles missing ~/.agents/skills link for active bundled installs only.
  const bundledRoot = path.join(testHome, 'bundled');
  await writeSkill(path.join(bundledRoot, 'use-orion-cli'), 'use-orion-cli', 'bundled');
  await writeSkill(path.join(bundledRoot, 'upgrade-reconcile'), 'upgrade-reconcile', 'bundled-upgrade');
  await writeSkill(path.join(bundledRoot, 'deleted-bundle'), 'deleted-bundle', 'bundled-deleted');

  // Pre-seed an existing active bundled skill with receipt and NO ~/.agents link
  // (simulating an upgrade from an older Durango Code version), plus a
  // deliberately deleted bundle (receipt present, folder absent).
  await writeSkill(path.join(skillsDirectory(), 'upgrade-reconcile'), 'upgrade-reconcile', 'bundled-upgrade');
  await fs.writeFile(
    path.join(testHome, '.claude', '.orion-bundled-skills.json'),
    JSON.stringify({ installed: ['deleted-bundle', 'upgrade-reconcile'] })
  );

  const bundled = await installBundledSkillsFrom(bundledRoot);
  assert.deepEqual(bundled.installed, ['use-orion-cli']);
  assert.deepEqual(bundled.skipped.sort(), ['deleted-bundle', 'upgrade-reconcile']);

  // Upgrade reconciled missing ~/.agents/skills/upgrade-reconcile link.
  const reconciledLink = path.join(agentsSkillsDirectory(), 'upgrade-reconcile');
  assert.equal((await lstatOrNull(reconciledLink))?.isSymbolicLink(), true, 'upgrade should reconcile missing ~/.agents link for active bundled skill');
  assert.equal(
    await fs.realpath(reconciledLink),
    await fs.realpath(path.join(skillsDirectory(), 'upgrade-reconcile'))
  );
  // Deliberately deleted bundle must NOT be resurrected or linked.
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'deleted-bundle')), null);
  assert.equal(await lstatOrNull(path.join(agentsSkillsDirectory(), 'deleted-bundle')), null);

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
  assert.deepEqual(bundledAgain.installed, []);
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

  // Legacy ID-only toggle resolves the Claude identity FIRST (already enabled)
  // rather than falling through to toggling the separate disabled ~/.agents skill.
  assert.deepEqual(await setSkillEnabled({ id: 'no-clobber', enabled: true }), { ok: true });
  assert.equal(
    await lstatOrNull(existingAgentsDir),
    null,
    'legacy ID-only toggle must not touch separate non-Claude skill when Claude skill is already in requested state'
  );
  assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'no-clobber')));

  // 4. Deduplication of symlinked skill across ~/.claude/skills and ~/.gemini/config/skills,
  //    plus symlink-clean toggle OFF, toggle ON, and delete with disposition reporting.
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

  // Delete removes canonical folder AND companion symlink with accurate disposition.
  const deletedDesign = await deleteSkill({
    id: 'gemini-frontend-design',
    skillPath: frontendDesignDir,
    enabled: true,
    confirm: false,
  });
  assert.equal(deletedDesign.ok, true);
  assert.equal(deletedDesign.disposition, 'removed');
  assert.equal(deletedDesign.removedLinks, 1);
  assert.equal(await lstatOrNull(frontendDesignDir), null);
  assert.equal(await lstatOrNull(geminiDesignLink), null, 'delete must unlink companion symlink');
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // 5. Active symlinks pointing directly at a parked canonical folder (both
  //    absolute and relative) must retarget cleanly on toggle ON without leaving
  //    broken active links, AND mixed-state rows must delete cleanly.
  const parkedAbsDir = path.join(disabledSkillsDirectory(), 'parked-abs');
  await writeSkill(parkedAbsDir, 'parked-abs', 'parked abs target');
  const parkedAbsLink = path.join(geminiSkillsDirectory(), 'parked-abs');
  await fs.symlink(parkedAbsDir, parkedAbsLink);

  assert.deepEqual(
    await setSkillEnabled({ id: 'parked-abs', skillPath: parkedAbsDir, enabled: true }),
    { ok: true }
  );
  assert.equal(
    await fs.realpath(parkedAbsLink),
    await fs.realpath(path.join(skillsDirectory(), 'parked-abs')),
    'activating must retarget active symlink that pointed into skills-disabled'
  );
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  const parkedRelDir = path.join(disabledSkillsDirectory(), 'parked-rel');
  await writeSkill(parkedRelDir, 'parked-rel', 'parked rel target');
  const parkedRelLink = path.join(geminiSkillsDirectory(), 'parked-rel');
  const relToDisabled = path.relative(path.dirname(parkedRelLink), parkedRelDir);
  await fs.symlink(relToDisabled, parkedRelLink);

  assert.deepEqual(
    await setSkillEnabled({ id: 'parked-rel', skillPath: parkedRelDir, enabled: true }),
    { ok: true }
  );
  const retargetedRelRaw = await fs.readlink(parkedRelLink);
  assert.equal(path.isAbsolute(retargetedRelRaw), false, 'relative symlink should stay relative after retargeting');
  assert.equal(
    await fs.realpath(parkedRelLink),
    await fs.realpath(path.join(skillsDirectory(), 'parked-rel'))
  );
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // Mixed-state row (parked canonical + live active symlink -> aggregate enabled: true)
  // must NOT fail deleteSkill due to path-vs-aggregate enabled mismatch.
  const mixedDelDir = path.join(disabledSkillsDirectory(), 'mixed-del');
  await writeSkill(mixedDelDir, 'mixed-del', 'mixed state delete');
  const mixedDelLink = path.join(geminiSkillsDirectory(), 'mixed-del');
  await fs.symlink(mixedDelDir, mixedDelLink);

  listed = await listSkills();
  const mixedRow = listed.skills.find((s) => s.id === 'mixed-del');
  assert.ok(mixedRow);
  assert.equal(mixedRow.enabled, true);
  assert.equal(path.resolve(mixedRow.path), path.resolve(mixedDelDir));

  const mixedDeleted = await deleteSkill({
    id: mixedRow.id,
    skillPath: mixedRow.path,
    enabled: mixedRow.enabled,
    confirm: false,
  });
  assert.equal(mixedDeleted.ok, true, 'deleting a mixed-state row by validated path must succeed');
  assert.equal(mixedDeleted.removedLinks, 1);
  assert.equal(await lstatOrNull(mixedDelDir), null);
  assert.equal(await lstatOrNull(mixedDelLink), null);

  // 6. Legacy dangling symlink in active root (pointing to a disabled skill)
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

  // Delete cleans up both the disabled folder and the legacy dangling symlink.
  const legacyDeleted = await deleteSkill({
    id: 'legacy-linked',
    skillPath: legacyDisabledDir,
    enabled: false,
    confirm: false,
  });
  assert.equal(legacyDeleted.ok, true);
  assert.equal(legacyDeleted.removedLinks, 1);
  assert.equal(await lstatOrNull(legacyDisabledDir), null);
  assert.equal(await lstatOrNull(legacyDanglingLink), null);

  await fs.unlink(path.join(geminiSkillsDirectory(), 'totally-broken'));

  // 7. Standalone skills in ~/.agents/skills and ~/.gemini/config/skills, plus
  //    ambiguous non-Claude ID-only toggle requiring `skillPath`.
  const standaloneAgents = path.join(agentsSkillsDirectory(), 'standalone-agents');
  const standaloneGemini = path.join(geminiSkillsDirectory(), 'standalone-gemini');
  await writeSkill(standaloneAgents, 'standalone-agents', 'agents only');
  await writeSkill(standaloneGemini, 'standalone-gemini', 'gemini config only');

  const ambigAgents = path.join(agentsSkillsDirectory(), 'ambig-non-claude');
  const ambigGemini = path.join(geminiSkillsDirectory(), 'ambig-non-claude');
  await writeSkill(ambigAgents, 'ambig-non-claude', 'agents copy');
  await writeSkill(ambigGemini, 'ambig-non-claude', 'gemini copy');
  const ambigResult = await setSkillEnabled({ id: 'ambig-non-claude', enabled: false });
  assert.equal(ambigResult.ok, false, 'ambiguous non-Claude ID-only toggle must require skillPath');
  assert.ok(await lstatOrNull(ambigAgents));
  assert.ok(await lstatOrNull(ambigGemini));

  listed = await listSkills();
  for (const [id, expectedPath] of [
    ['standalone-agents', standaloneAgents],
    ['standalone-gemini', standaloneGemini],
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

  // Concurrent serialized toggles on the same skill do not corrupt state.
  const [t1, t2, t3] = await Promise.all([
    setSkillEnabled({ id: 'standalone-agents', skillPath: standaloneAgents, enabled: false }),
    setSkillEnabled({
      id: 'standalone-agents',
      skillPath: path.join(agentsDisabledSkillsDirectory(), 'standalone-agents'),
      enabled: true,
    }),
    setSkillEnabled({ id: 'standalone-agents', skillPath: standaloneAgents, enabled: false }),
  ]);
  assert.equal(t1.ok, true);
  assert.equal(t2.ok, true);
  assert.equal(t3.ok, true);
  assert.equal(await lstatOrNull(standaloneAgents), null);
  assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'standalone-agents')));

  assert.deepEqual(
    await setSkillEnabled({ id: 'standalone-gemini', skillPath: standaloneGemini, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini')));
  const standaloneDeleted = await deleteSkill({
    id: 'standalone-gemini',
    skillPath: path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini'),
    enabled: false,
    confirm: false,
  });
  assert.equal(standaloneDeleted.ok, true);
  assert.equal(standaloneDeleted.disposition, 'removed');
  assert.equal(standaloneDeleted.removedLinks, 0);
  assert.equal(await lstatOrNull(path.join(geminiDisabledSkillsDirectory(), 'standalone-gemini')), null);

  // 8. External symlinked managed root guard: if ~/.gemini/skills is a symlink
  //    to an external directory outside HOME, skills are discovery-only and
  //    neither deleteSkill nor setSkillEnabled can mutate/delete external files!
  const externalDotfilesSkills = path.join(externalRoot, 'dotfiles-skills');
  const externalDotfileSkill = path.join(externalDotfilesSkills, 'dotfiles-skill');
  await writeSkill(externalDotfileSkill, 'dotfiles-skill', 'external dotfiles skill');
  await fs.mkdir(path.dirname(geminiUserSkillsDirectory()), { recursive: true });
  await fs.symlink(externalDotfilesSkills, geminiUserSkillsDirectory());

  listed = await listSkills();
  const dotfilesRow = listed.skills.find((s) => s.id === 'dotfiles-skill');
  assert.ok(dotfilesRow, 'skills inside a symlinked managed root should still be discovered');

  const blockedExternalDelete = await deleteSkill({
    id: 'dotfiles-skill',
    skillPath: path.join(geminiUserSkillsDirectory(), 'dotfiles-skill'),
    enabled: true,
    confirm: false,
  });
  assert.equal(blockedExternalDelete.ok, false, 'deleteSkill must refuse to delete inside a symlinked/external root');
  assert.match(
    await fs.readFile(path.join(externalDotfileSkill, 'SKILL.md'), 'utf-8'),
    /external dotfiles skill/
  );

  const blockedExternalToggle = await setSkillEnabled({
    id: 'dotfiles-skill',
    skillPath: path.join(geminiUserSkillsDirectory(), 'dotfiles-skill'),
    enabled: false,
  });
  assert.equal(blockedExternalToggle.ok, false, 'setSkillEnabled must refuse to move inside a symlinked/external root');
  assert.match(
    await fs.readFile(path.join(externalDotfileSkill, 'SKILL.md'), 'utf-8'),
    /external dotfiles skill/
  );

  await fs.unlink(geminiUserSkillsDirectory());

  // Standalone real ~/.gemini/skills works normally when not symlinked.
  const standaloneGeminiUser = path.join(geminiUserSkillsDirectory(), 'standalone-gemini-user');
  await writeSkill(standaloneGeminiUser, 'standalone-gemini-user', 'gemini user only');
  assert.deepEqual(
    await setSkillEnabled({ id: 'standalone-gemini-user', skillPath: standaloneGeminiUser, enabled: false }),
    { ok: true }
  );
  assert.ok(await lstatOrNull(path.join(geminiUserDisabledSkillsDirectory(), 'standalone-gemini-user')));

  // 9. External symlinked skill (both ~/.claude/skills and ~/.agents/skills point to ~/dev/ext-skill):
  //    deduplicates into one row, toggles cleanly, and delete removes ONLY the symlinks with `unlinked` disposition.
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
  const extDeleted = await deleteSkill({
    id: 'ext-skill',
    skillPath: path.join(disabledSkillsDirectory(), 'ext-skill'),
    enabled: false,
    confirm: false,
  });
  assert.deepEqual(extDeleted, { ok: true, disposition: 'unlinked', removedLinks: 2 });
  assert.equal(await lstatOrNull(path.join(disabledSkillsDirectory(), 'ext-skill')), null);
  assert.equal(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'ext-skill')), null);
  assert.match(
    await fs.readFile(path.join(externalSkillDir, 'SKILL.md'), 'utf-8'),
    /external dev skill/,
    'deleting a symlink-only skill must never delete the external target directory'
  );

  // 10. Collision safety: toggling OFF must abort before moving anything if a
  //     companion root already has a collision in *-disabled.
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

  // 11. Path traversal & invalid path rejection.
  assert.equal((await setSkillEnabled({ id: '../escape', enabled: false })).ok, false);
  assert.equal(
    (await setSkillEnabled({ id: 'replace-me', skillPath: path.join(testHome, 'outside', 'replace-me'), enabled: false })).ok,
    false
  );

  // 12. Existing duplicate locateSkillDirectory regression checks.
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

  // 13. Platform file picker options.
  const linuxFiles = skillPickerOptions('linux', 'file');
  const linuxDirectory = skillPickerOptions('linux', 'directory');
  assert.deepEqual(linuxFiles.properties, ['openFile', 'multiSelections']);
  assert.deepEqual(linuxDirectory.properties, ['openDirectory', 'multiSelections']);
  assert.equal(linuxFiles.properties.includes('openDirectory'), false);
  assert.equal(linuxDirectory.properties.includes('openFile'), false);

  // 14. Independent per-provider toggles + canonical promotion + zero dangling symlinks.
  const promoClaude = path.join(skillsDirectory(), 'per-provider-promo');
  const promoAgents = path.join(agentsSkillsDirectory(), 'per-provider-promo');
  const promoGemini = path.join(geminiSkillsDirectory(), 'per-provider-promo');
  await writeSkill(promoClaude, 'per-provider-promo', 'promoted skill body');
  await fs.mkdir(agentsSkillsDirectory(), { recursive: true });
  await fs.mkdir(geminiSkillsDirectory(), { recursive: true });
  await fs.symlink(promoClaude, promoAgents);
  await fs.symlink(promoClaude, promoGemini);

  // Disable ONLY Claude while Antigravity remains active: canonical folder must
  // promote into ~/.agents/skills, ~/.gemini/config/skills symlink must retarget
  // to the promoted canonical folder, and ~/.claude/skills must have no entry.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'per-provider-promo',
      skillPath: promoClaude,
      enabled: false,
      provider: 'claude',
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(promoClaude), null, 'Claude active slot must be cleared');
  assert.equal((await lstatOrNull(promoAgents))?.isDirectory(), true, 'canonical folder should promote to ~/.agents/skills');
  assert.equal((await lstatOrNull(promoAgents))?.isSymbolicLink(), false);
  assert.equal((await lstatOrNull(promoGemini))?.isSymbolicLink(), true, 'second Antigravity link must remain a symlink');
  assert.equal(await fs.realpath(promoGemini), await fs.realpath(promoAgents), 'second Antigravity link must retarget to promoted canonical');
  assert.equal(
    (await lstatOrNull(path.join(disabledSkillsDirectory(), 'per-provider-promo')))?.isSymbolicLink(),
    true,
    'Claude disabled slot should hold a non-dangling parked symlink'
  );
  assert.equal(
    await fs.realpath(path.join(disabledSkillsDirectory(), 'per-provider-promo')),
    await fs.realpath(promoAgents)
  );
  await assertNoDanglingSymlinksIn(skillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  listed = await listSkills();
  let promoRow = listed.skills.find((s) => s.id === 'per-provider-promo');
  assert.ok(promoRow);
  assert.equal(promoRow.enabled, true);
  assert.equal(promoRow.providerStates.claude.enabled, false);
  assert.equal(promoRow.providerStates.antigravity.enabled, true);

  // Re-enable ONLY Claude: restores ~/.claude/skills symlink pointing to promoted canonical.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'per-provider-promo',
      skillPath: promoRow.path,
      enabled: true,
      provider: 'claude',
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(promoClaude))?.isSymbolicLink(), true);
  assert.equal(await fs.realpath(promoClaude), await fs.realpath(promoAgents));
  await assertNoDanglingSymlinksIn(skillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // Now disable ONLY Antigravity while Claude stays active: canonical promotes
  // back into ~/.claude/skills, and BOTH Antigravity roots park cleanly.
  listed = await listSkills();
  promoRow = listed.skills.find((s) => s.id === 'per-provider-promo');
  assert.deepEqual(
    await setSkillEnabled({
      id: 'per-provider-promo',
      skillPath: promoRow.path,
      enabled: false,
      provider: 'antigravity',
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(promoClaude))?.isDirectory(), true);
  assert.equal((await lstatOrNull(promoClaude))?.isSymbolicLink(), false);
  assert.equal(await lstatOrNull(promoAgents), null);
  assert.equal(await lstatOrNull(promoGemini), null);
  assert.equal(
    await fs.realpath(path.join(agentsDisabledSkillsDirectory(), 'per-provider-promo')),
    await fs.realpath(promoClaude)
  );
  assert.equal(
    await fs.realpath(path.join(geminiDisabledSkillsDirectory(), 'per-provider-promo')),
    await fs.realpath(promoClaude)
  );
  await assertNoDanglingSymlinksIn(skillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  listed = await listSkills();
  promoRow = listed.skills.find((s) => s.id === 'per-provider-promo');
  assert.equal(promoRow.enabled, true);
  assert.equal(promoRow.providerStates.claude.enabled, true);
  assert.equal(promoRow.providerStates.antigravity.enabled, false);

  // Disable Claude too -> both disabled; then enable ONLY Antigravity from disabled state.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'per-provider-promo',
      skillPath: promoRow.path,
      enabled: false,
      provider: 'claude',
    }),
    { ok: true }
  );
  listed = await listSkills();
  promoRow = listed.skills.find((s) => s.id === 'per-provider-promo');
  assert.equal(promoRow.enabled, false);
  assert.equal(promoRow.providerStates.claude.enabled, false);
  assert.equal(promoRow.providerStates.antigravity.enabled, false);

  assert.deepEqual(
    await setSkillEnabled({
      id: 'per-provider-promo',
      skillPath: promoRow.path,
      enabled: true,
      provider: 'antigravity',
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(promoAgents))?.isDirectory(), true, 'enabling Antigravity from disabled state promotes canonical to active ~/.agents/skills');
  assert.equal(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'per-provider-promo')), null, 'old parked symlink in promoted root must be removed');
  assert.equal(await lstatOrNull(promoClaude), null, 'Claude must remain disabled');
  assert.equal(await fs.realpath(promoGemini), await fs.realpath(promoAgents));
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiSkillsDirectory());

  // Enabling a provider that had NO previous entry creates a clean symlink.
  const soloClaudePath = path.join(skillsDirectory(), 'solo-claude');
  await writeSkill(soloClaudePath, 'solo-claude', 'claude only initially');
  assert.deepEqual(
    await setSkillEnabled({
      id: 'solo-claude',
      skillPath: soloClaudePath,
      enabled: true,
      provider: 'antigravity',
    }),
    { ok: true }
  );
  const soloAgentsLink = path.join(agentsSkillsDirectory(), 'solo-claude');
  assert.equal((await lstatOrNull(soloAgentsLink))?.isSymbolicLink(), true);
  assert.equal(await fs.realpath(soloAgentsLink), await fs.realpath(soloClaudePath));

  // Enabling a provider when its active slot already holds a DIFFERENT skill aborts cleanly.
  const clashClaude = path.join(skillsDirectory(), 'provider-clash');
  const clashAgents = path.join(agentsSkillsDirectory(), 'provider-clash');
  await writeSkill(clashClaude, 'provider-clash', 'claude version');
  await writeSkill(clashAgents, 'provider-clash', 'agents version');
  const clashEnable = await setSkillEnabled({
    id: 'provider-clash',
    skillPath: clashClaude,
    enabled: true,
    provider: 'antigravity',
  });
  assert.equal(clashEnable.ok, false, 'must refuse to clobber existing skill when enabling another provider');
  assert.match(await fs.readFile(path.join(clashAgents, 'SKILL.md'), 'utf-8'), /agents version/);

  // 15. Transactional rollback safety on mid-promotion filesystem failure.
  //     Move ~/.claude/skills-disabled aside and place a regular file there so
  //     the final parked-symlink write fails with EEXIST/ENOTDIR AFTER the
  //     canonical folder was moved into ~/.agents/skills; rollback must restore
  //     both ~/.claude/skills/rollback-promo (real dir) and ~/.agents/skills/rollback-promo (live symlink).
  const rbClaude = path.join(skillsDirectory(), 'rollback-promo');
  const rbAgents = path.join(agentsSkillsDirectory(), 'rollback-promo');
  await writeSkill(rbClaude, 'rollback-promo', 'rollback test body');
  await fs.symlink(rbClaude, rbAgents);

  const savedDisabledDir = path.join(testHome, '.claude', 'skills-disabled-backup-for-test');
  await fs.rename(disabledSkillsDirectory(), savedDisabledDir);
  await fs.writeFile(disabledSkillsDirectory(), 'blocker-file-not-a-directory');
  try {
    const failedPromo = await setSkillEnabled({
      id: 'rollback-promo',
      skillPath: rbClaude,
      enabled: false,
      provider: 'claude',
    });
    assert.equal(failedPromo.ok, false, 'mid-promotion failure must return ok: false');
    assert.equal((await lstatOrNull(rbClaude))?.isDirectory(), true, 'rollback must restore canonical folder in ~/.claude/skills');
    assert.equal((await lstatOrNull(rbClaude))?.isSymbolicLink(), false);
    assert.equal((await lstatOrNull(rbAgents))?.isSymbolicLink(), true, 'rollback must restore symlink in ~/.agents/skills');
    assert.equal(await fs.realpath(rbAgents), await fs.realpath(rbClaude), 'restored symlink must resolve cleanly to canonical folder');
    await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  } finally {
    await fs.rm(disabledSkillsDirectory(), { force: true });
    await fs.rename(savedDisabledDir, disabledSkillsDirectory());
  }

  // 16. Project-scoped skill discovery, per-provider toggle, import, delete,
  //     and strict containment / symlink-escape rejection.
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-project-'));
  try {
    const projClaude = path.join(projectDir, '.claude', 'skills', 'proj-shared');
    const projAgents = path.join(projectDir, '.agents', 'skills', 'proj-shared');
    const projGeminiOnly = path.join(projectDir, '.gemini', 'skills', 'proj-gemini');
    await writeSkill(projClaude, 'proj-shared', 'project shared skill');
    await fs.mkdir(path.join(projectDir, '.agents', 'skills'), { recursive: true });
    await fs.symlink(projClaude, projAgents);
    await writeSkill(projGeminiOnly, 'proj-gemini', 'project gemini only');

    // Verify projectSkillRoots stays strictly inside projectDir.
    const resolvedProj = path.resolve(projectDir);
    for (const root of projectSkillRoots(projectDir)) {
      assert.ok(path.resolve(root.activeDir).startsWith(`${resolvedProj}${path.sep}`));
      assert.ok(path.resolve(root.disabledDir).startsWith(`${resolvedProj}${path.sep}`));
    }

    const projList = await listSkills({ projectDir });
    assert.equal(projList.ok, true);
    assert.equal(path.resolve(projList.projectDir), path.resolve(projectDir));
    const projSharedRow = projList.skills.find((s) => s.scope === 'project' && s.id === 'proj-shared');
    const projGeminiRow = projList.skills.find((s) => s.scope === 'project' && s.id === 'proj-gemini');
    assert.ok(projSharedRow, 'project .claude + .agents symlinked skill should be discovered as one row');
    assert.equal(projSharedRow.scope, 'project');
    assert.equal(projSharedRow.providerStates.claude.enabled, true);
    assert.equal(projSharedRow.providerStates.antigravity.enabled, true);
    assert.ok(projGeminiRow, 'project .gemini/skills skill should be discovered');
    assert.equal(projGeminiRow.providerStates.claude.enabled, false);
    assert.equal(projGeminiRow.providerStates.antigravity.enabled, true);

    // Per-provider toggle in project scope: disable Claude while keeping Antigravity active.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-shared',
        skillPath: projClaude,
        enabled: false,
        provider: 'claude',
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    assert.equal(await lstatOrNull(projClaude), null);
    assert.equal((await lstatOrNull(projAgents))?.isDirectory(), true);
    assert.equal((await lstatOrNull(projAgents))?.isSymbolicLink(), false);
    await assertNoDanglingSymlinksIn(path.join(projectDir, '.agents', 'skills'));
    await assertNoDanglingSymlinksIn(path.join(projectDir, '.claude', 'skills'));

    // Enable Claude on project .gemini/skills-only skill -> creates <project>/.claude/skills/proj-gemini symlink.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-gemini',
        skillPath: projGeminiOnly,
        enabled: true,
        provider: 'claude',
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    const projGeminiClaudeLink = path.join(projectDir, '.claude', 'skills', 'proj-gemini');
    assert.equal((await lstatOrNull(projGeminiClaudeLink))?.isSymbolicLink(), true);
    assert.equal(await fs.realpath(projGeminiClaudeLink), await fs.realpath(projGeminiOnly));

    // Import into project scope installs into <project>/.claude/skills and links into <project>/.agents/skills.
    const projImportSrc = path.join(testHome, 'sources', 'proj-imported');
    await writeSkill(projImportSrc, 'proj-imported', 'imported into project');
    const projImported = await installSkillFrom(projImportSrc, {
      overwriteAll: true,
      scope: 'project',
      projectDir,
    });
    assert.equal(projImported.result.status, 'imported');
    assert.ok(await lstatOrNull(path.join(projectDir, '.claude', 'skills', 'proj-imported', 'SKILL.md')));
    assert.equal(
      (await lstatOrNull(path.join(projectDir, '.agents', 'skills', 'proj-imported')))?.isSymbolicLink(),
      true
    );

    // Delete project-scoped skill removes canonical + companion symlink.
    const projDeleted = await deleteSkill({
      id: 'proj-imported',
      skillPath: path.join(projectDir, '.claude', 'skills', 'proj-imported'),
      enabled: true,
      confirm: false,
      scope: 'project',
      projectDir,
    });
    assert.equal(projDeleted.ok, true);
    assert.equal(projDeleted.removedLinks, 1);
    assert.equal(await lstatOrNull(path.join(projectDir, '.claude', 'skills', 'proj-imported')), null);
    assert.equal(await lstatOrNull(path.join(projectDir, '.agents', 'skills', 'proj-imported')), null);

    // Strict containment & symlink-escape rejection for project scope:
    // (a) Invalid / missing / relative / home projectDir rejected.
    assert.equal(
      (await setSkillEnabled({ id: 'proj-shared', enabled: false, scope: 'project', projectDir: path.join(projectDir, 'does-not-exist') })).ok,
      false
    );
    assert.equal(
      (await setSkillEnabled({ id: 'proj-shared', enabled: false, scope: 'project', projectDir: 'relative/path' })).ok,
      false
    );
    assert.equal(
      (await setSkillEnabled({ id: 'proj-shared', enabled: false, scope: 'project', projectDir: testHome })).ok,
      false
    );
    // (b) Passing a user skill path under scope: 'project' rejected.
    assert.equal(
      (await setSkillEnabled({ id: 'solo-claude', skillPath: soloClaudePath, enabled: false, scope: 'project', projectDir })).ok,
      false
    );
    // (c) Symlink inside <project>/.claude/skills pointing OUTSIDE projectDir must be refused on toggle, delete, and reveal.
    const outsideSecretSkill = path.join(externalRoot, 'secret-outside-skill');
    await writeSkill(outsideSecretSkill, 'escape-skill', 'do not touch');
    const escapingProjLink = path.join(projectDir, '.claude', 'skills', 'escape-skill');
    await fs.symlink(outsideSecretSkill, escapingProjLink);
    assert.equal(
      (await setSkillEnabled({
        id: 'escape-skill',
        skillPath: escapingProjLink,
        enabled: true,
        provider: 'antigravity',
        scope: 'project',
        projectDir,
      })).ok,
      false,
      'must refuse to enable/re-link a project symlink pointing outside projectDir'
    );
    assert.equal(await lstatOrNull(path.join(projectDir, '.agents', 'skills', 'escape-skill')), null);
    assert.equal(
      (await deleteSkill({
        id: 'escape-skill',
        skillPath: escapingProjLink,
        enabled: true,
        confirm: false,
        scope: 'project',
        projectDir,
      })).ok,
      false,
      'must refuse to delete a project symlink pointing outside projectDir'
    );
    assert.equal(
      (await revealSkill({
        id: 'escape-skill',
        skillPath: escapingProjLink,
        enabled: true,
        scope: 'project',
        projectDir,
      })).ok,
      false,
      'must refuse to reveal a project symlink pointing outside projectDir'
    );
    assert.match(await fs.readFile(path.join(outsideSecretSkill, 'SKILL.md'), 'utf-8'), /do not touch/);
    await fs.unlink(escapingProjLink);

    // (d) Redirected project root (<project>/.agent/skills -> externalRoot) must block mutations.
    const externalAgentSkills = path.join(externalRoot, 'redirected-proj-agent');
    await writeSkill(path.join(externalAgentSkills, 'ext-proj-skill'), 'ext-proj-skill', 'external proj skill');
    await fs.mkdir(path.join(projectDir, '.agent'), { recursive: true });
    await fs.symlink(externalAgentSkills, path.join(projectDir, '.agent', 'skills'));
    assert.equal(
      (await setSkillEnabled({
        id: 'ext-proj-skill',
        skillPath: path.join(projectDir, '.agent', 'skills', 'ext-proj-skill'),
        enabled: false,
        scope: 'project',
        projectDir,
      })).ok,
      false
    );
    assert.equal(
      (await deleteSkill({
        id: 'ext-proj-skill',
        skillPath: path.join(projectDir, '.agent', 'skills', 'ext-proj-skill'),
        enabled: true,
        confirm: false,
        scope: 'project',
        projectDir,
      })).ok,
      false
    );
    assert.match(
      await fs.readFile(path.join(externalAgentSkills, 'ext-proj-skill', 'SKILL.md'), 'utf-8'),
      /external proj skill/
    );
    await fs.unlink(path.join(projectDir, '.agent', 'skills'));

    // 17. Conflict & shadowing detection across roots and scopes.
    // (a) ~/.gemini/config/skills overrides ~/.agents/skills for Antigravity.
    const shadowGeminiCfg = path.join(geminiSkillsDirectory(), 'agy-override');
    const shadowUserAgents = path.join(agentsSkillsDirectory(), 'agy-override');
    await writeSkill(shadowGeminiCfg, 'agy-override', 'gemini config winner');
    await writeSkill(shadowUserAgents, 'agy-override', 'agents loser');

    // (b) Project skill shadows user skill for BOTH Claude and Antigravity.
    const userScopedSkill = path.join(skillsDirectory(), 'scope-shadow');
    const userScopedAgentsLink = path.join(agentsSkillsDirectory(), 'scope-shadow');
    await writeSkill(userScopedSkill, 'scope-shadow', 'user copy');
    await fs.symlink(userScopedSkill, userScopedAgentsLink);

    const projScopedSkill = path.join(projectDir, '.claude', 'skills', 'scope-shadow');
    const projScopedAgentsLink = path.join(projectDir, '.agents', 'skills', 'scope-shadow');
    await writeSkill(projScopedSkill, 'scope-shadow', 'project override copy');
    await fs.symlink(projScopedSkill, projScopedAgentsLink);

    // (c) Divergent copies across Claude vs Antigravity (provider-clash already exists
    //     as distinct real dirs in ~/.claude/skills/provider-clash and ~/.agents/skills/provider-clash).

    // (d) ~/.gemini/skills overrides ~/.agents/skills for Antigravity, and
    //     ~/.gemini/config/skills overrides <project>/.agents/skills for Antigravity
    //     (matching src/main/antigravity-skills.js precedence).
    const gemUserWins = path.join(geminiUserSkillsDirectory(), 'gemini-user-vs-agents');
    const agentsLoses = path.join(agentsSkillsDirectory(), 'gemini-user-vs-agents');
    await writeSkill(gemUserWins, 'gemini-user-vs-agents', 'gemini user winner');
    await writeSkill(agentsLoses, 'gemini-user-vs-agents', 'user agents loser');

    const userGemCfgWins = path.join(geminiSkillsDirectory(), 'user-gem-vs-proj-agents');
    const projAgentsLoses = path.join(projectDir, '.agents', 'skills', 'user-gem-vs-proj-agents');
    await writeSkill(userGemCfgWins, 'user-gem-vs-proj-agents', 'user gemini config winner');
    await writeSkill(projAgentsLoses, 'user-gem-vs-proj-agents', 'project agents loser');

    const conflictList = await listSkills({ projectDir });
    assert.equal(conflictList.ok, true);

    // Check (a): ~/.gemini/config/skills wins over ~/.agents/skills for Antigravity.
    const agyWinner = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(shadowGeminiCfg));
    const agyLoser = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(shadowUserAgents));
    assert.ok(agyWinner && agyLoser);
    assert.equal(agyWinner.shadowedBy.length, 0);
    assert.equal(agyWinner.shadows.length, 1);
    assert.equal(agyWinner.shadows[0].provider, 'antigravity');
    assert.equal(agyWinner.shadows[0].root, 'agents');
    assert.equal(agyLoser.shadowedBy.length, 1);
    assert.equal(agyLoser.shadowedBy[0].provider, 'antigravity');
    assert.equal(agyLoser.shadowedBy[0].root, 'gemini');
    assert.equal(agyLoser.conflicts.some((c) => c.kind === 'shadowed' && c.provider === 'antigravity'), true);

    // Check (b): project skill shadows user skill for both Claude and Antigravity.
    const scopeProjRow = conflictList.skills.find((s) => s.scope === 'project' && s.id === 'scope-shadow');
    const scopeUserRow = conflictList.skills.find((s) => s.scope === 'user' && s.id === 'scope-shadow');
    assert.ok(scopeProjRow && scopeUserRow);
    assert.deepEqual(
      scopeProjRow.shadows.map((ref) => ref.provider).sort(),
      ['antigravity', 'claude']
    );
    assert.deepEqual(
      scopeUserRow.shadowedBy.map((ref) => ref.provider).sort(),
      ['antigravity', 'claude']
    );
    assert.equal(scopeUserRow.shadowedBy.every((ref) => ref.scope === 'project'), true);

    // Check (c): divergent copies in ~/.claude/skills vs ~/.agents/skills.
    const divClaude = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(clashClaude));
    const divAgents = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(clashAgents));
    assert.ok(divClaude && divAgents);
    assert.equal(divClaude.shadowedBy.length, 0);
    assert.equal(divClaude.conflicts.some((c) => c.kind === 'divergent' && c.root === 'agents'), true);
    assert.equal(divAgents.conflicts.some((c) => c.kind === 'divergent' && c.root === 'claude'), true);

    // Check (d): ~/.gemini/skills > ~/.agents/skills and ~/.gemini/config/skills > <project>/.agents/skills.
    const gemUserRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(gemUserWins));
    const agentsLoserRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(agentsLoses));
    assert.ok(gemUserRow && agentsLoserRow);
    assert.equal(gemUserRow.shadows.some((r) => r.provider === 'antigravity' && r.root === 'agents'), true);
    assert.equal(agentsLoserRow.shadowedBy.some((r) => r.provider === 'antigravity' && r.root === 'gemini-user'), true);

    const userGemCfgRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(userGemCfgWins));
    const projAgentsLoserRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(projAgentsLoses));
    assert.ok(userGemCfgRow && projAgentsLoserRow);
    assert.equal(userGemCfgRow.shadows.some((r) => r.provider === 'antigravity' && r.scope === 'project'), true);
    assert.equal(projAgentsLoserRow.shadowedBy.some((r) => r.provider === 'antigravity' && r.scope === 'user' && r.root === 'gemini'), true);

    // Check (e): `providers` map API toggles multiple providers in one call.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'scope-shadow',
        skillPath: projScopedSkill,
        enabled: true,
        providers: { claude: false, antigravity: true },
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    const partialProjList = await listSkills({ projectDir });
    const partialProjRow = partialProjList.skills.find((s) => s.scope === 'project' && s.id === 'scope-shadow');
    const partialUserRow = partialProjList.skills.find((s) => s.scope === 'user' && s.id === 'scope-shadow');
    assert.equal(partialProjRow.providerStates.claude.enabled, false);
    assert.equal(partialProjRow.providerStates.antigravity.enabled, true);
    // User skill is now shadowed ONLY for Antigravity, no longer for Claude!
    assert.deepEqual(partialUserRow.shadowedBy.map((r) => r.provider), ['antigravity']);

    // Check (f): properly symlinked skill (solo-claude) has ZERO conflicts.
    const soloRow = conflictList.skills.find((s) => s.scope === 'user' && s.id === 'solo-claude');
    assert.ok(soloRow);
    assert.equal(soloRow.conflicts.length, 0);

    // Disabling the shadowing project skill completely clears shadowedBy on the user skill.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'scope-shadow',
        skillPath: partialProjRow.path,
        enabled: false,
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    const afterDisableList = await listSkills({ projectDir });
    const userRowAfter = afterDisableList.skills.find((s) => s.scope === 'user' && s.id === 'scope-shadow');
    assert.equal(userRowAfter.shadowedBy.length, 0, 'disabled project skill must no longer shadow user skill');
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }

  console.log('Skill management regression checks passed.');
} finally {
  await fs.rm(testHome, { recursive: true, force: true });
  await fs.rm(externalRoot, { recursive: true, force: true });
  app.quit();
}
