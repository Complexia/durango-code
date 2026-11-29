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
  assert.equal(bundled.mirrored, true, 'bundled install and upgrade reconciliation should report mirrored: true');

  // Upgrade reconciled missing ~/.agents/skills/upgrade-reconcile link.
  const reconciledLink = path.join(agentsSkillsDirectory(), 'upgrade-reconcile');
  assert.equal((await lstatOrNull(reconciledLink))?.isSymbolicLink(), true, 'upgrade should reconcile missing ~/.agents link for active bundled skill');
  assert.equal(
    await fs.realpath(reconciledLink),
    await fs.realpath(path.join(skillsDirectory(), 'upgrade-reconcile'))
  );
  // One-time mirrored receipt: if the user intentionally unlinks the mirror later,
  // re-running installBundledSkillsFrom must not re-create it.
  await fs.unlink(reconciledLink);
  const afterUnlink = await installBundledSkillsFrom(bundledRoot);
  assert.equal(afterUnlink.mirrored, undefined);
  assert.equal(await lstatOrNull(reconciledLink), null, 'intentionally removed mirror must not be re-created on next launch');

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
  assert.deepEqual(bundledRow.providers, ['claude', 'antigravity', 'codex']);
  assert.equal(bundledRow.isExternalSymlink, false);
  assert.equal(bundledRow.enabled, true);

  assert.deepEqual(await setSkillEnabled({ id: 'use-orion-cli', enabled: false }), { ok: true });
  assert.match(
    await fs.readFile(path.join(disabledSkillsDirectory(), 'use-orion-cli', 'SKILL.md'), 'utf-8'),
    /bundled/
  );
  assert.equal(await lstatOrNull(bundledAgentsLink), null, 'toggling OFF must remove symlink from active ~/.agents/skills');
  const bundledDisabledAgentsLink = path.join(agentsDisabledSkillsDirectory(), 'use-orion-cli');
  assert.equal(
    (await lstatOrNull(bundledDisabledAgentsLink))?.isSymbolicLink(),
    true,
    'toggling OFF should park symlink in ~/.agents/skills-disabled'
  );
  assert.equal(
    await fs.realpath(bundledDisabledAgentsLink),
    await fs.realpath(path.join(disabledSkillsDirectory(), 'use-orion-cli')),
    'parked symlink in ~/.agents/skills-disabled must resolve to disabled canonical folder (zero dangling links)'
  );
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsDisabledSkillsDirectory());

  listed = await listSkills();
  const disabledBundledRows = listed.skills.filter((s) => s.id === 'use-orion-cli');
  assert.equal(disabledBundledRows.length, 1, 'disabled symlinked skill must stay deduplicated as one row');
  assert.equal(disabledBundledRows[0].enabled, false);
  assert.deepEqual(disabledBundledRows[0].providers, ['claude', 'antigravity', 'codex']);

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
  assert.ok(noClobberImport.result.warning, 'mirror collision should surface a warning on import');
  assert.equal((await lstatOrNull(existingAgentsDir))?.isSymbolicLink(), false, 'must not replace user real dir with symlink');
  assert.match(await fs.readFile(path.join(existingAgentsDir, 'SKILL.md'), 'utf-8'), /user-owned-agents-skill/);
  assert.match(await fs.readFile(path.join(skillsDirectory(), 'no-clobber', 'SKILL.md'), 'utf-8'), /imported-claude-skill/);

  listed = await listSkills();
  const noClobberRows = listed.skills.filter((s) => s.id === 'no-clobber');
  assert.equal(noClobberRows.length, 2, 'two distinct real directories with the same id must stay separate rows');
  const noClobberAgentsRow = noClobberRows.find((s) => path.resolve(s.path) === path.resolve(existingAgentsDir));
  const noClobberClaudeRow = noClobberRows.find((s) => path.resolve(s.path) === path.resolve(path.join(skillsDirectory(), 'no-clobber')));
  assert.deepEqual(noClobberAgentsRow?.providers, ['antigravity', 'codex']);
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
  await assertNoDanglingSymlinksIn(geminiDisabledSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsDisabledSkillsDirectory());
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
  for (const [id, expectedPath, expectedProviders] of [
    ['standalone-agents', standaloneAgents, ['antigravity', 'codex']],
    ['standalone-gemini', standaloneGemini, ['antigravity']],
  ]) {
    const row = listed.skills.find((s) => s.id === id);
    assert.ok(row, `${id} should be discovered`);
    assert.deepEqual(row.providers, expectedProviders);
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
  assert.deepEqual(extRows[0].providers, ['claude', 'antigravity', 'codex']);
  assert.equal(extRows[0].isExternalSymlink, true);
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

  // 9b. Chained external symlink where a stationary disabled alias pointed through
  //     an active alias must retarget directly and never dangle when disabled.
  const chainedExternal = path.join(testHome, 'dev', 'chained-ext');
  await writeSkill(chainedExternal, 'chained-ext', 'chained external');
  const activeClaudeExt = path.join(skillsDirectory(), 'chained-ext');
  const disabledAgentsChained = path.join(agentsDisabledSkillsDirectory(), 'chained-ext');
  await fs.symlink(chainedExternal, activeClaudeExt);
  await fs.symlink(activeClaudeExt, disabledAgentsChained);
  assert.deepEqual(
    await setSkillEnabled({ id: 'chained-ext', skillPath: activeClaudeExt, enabled: false }),
    { ok: true }
  );
  assert.equal(await fs.realpath(disabledAgentsChained), await fs.realpath(chainedExternal));
  await assertNoDanglingSymlinksIn(agentsDisabledSkillsDirectory());
  await assertNoDanglingSymlinksIn(disabledSkillsDirectory());

  // 9c. Replacing a disabled external symlink must NOT hijack an independent disabled
  //     alias pointing at the same external folder.
  const sharedExternal = path.join(testHome, 'dev', 'shared-ext');
  await writeSkill(sharedExternal, 'shared-ext', 'shared external original');
  await fs.symlink(sharedExternal, path.join(disabledSkillsDirectory(), 'ext-replace'));
  const independentDisabledAlias = path.join(agentsDisabledSkillsDirectory(), 'independent-alias');
  await fs.symlink(sharedExternal, independentDisabledAlias);
  const extReplaceSrc = path.join(testHome, 'sources', 'ext-replace-src');
  await writeSkill(extReplaceSrc, 'ext-replace', 'imported-new');
  const extReplaceResult = await installSkillFrom(extReplaceSrc, { overwriteAll: true });
  assert.equal(extReplaceResult.result.status, 'replaced');
  assert.equal(
    await fs.realpath(independentDisabledAlias),
    await fs.realpath(sharedExternal),
    'independent disabled alias pointing at external dir must stay untouched'
  );
  assert.equal(await lstatOrNull(path.join(agentsSkillsDirectory(), 'independent-alias')), null);

  // 9d. Deleting a disabled duplicate folder must NOT unlink a separate active duplicate's Agents symlink.
  const twinActive = path.join(skillsDirectory(), 'twin-skill');
  const twinDisabled = path.join(disabledSkillsDirectory(), 'twin-skill');
  const twinAgentsLink = path.join(agentsSkillsDirectory(), 'twin-skill');
  await writeSkill(twinActive, 'twin-skill', 'active-twin');
  await writeSkill(twinDisabled, 'twin-skill', 'disabled-twin');
  await fs.symlink(twinActive, twinAgentsLink);
  const twinDeleted = await deleteSkill({
    id: 'twin-skill',
    skillPath: twinDisabled,
    enabled: false,
    confirm: false,
  });
  assert.equal(twinDeleted.ok, true);
  assert.equal(twinDeleted.removedLinks, 0);
  assert.equal(await lstatOrNull(twinDisabled), null);
  assert.equal(
    await fs.realpath(twinAgentsLink),
    await fs.realpath(twinActive),
    'active duplicate Agents symlink must survive deleting the disabled duplicate'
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

  console.log('Skill management regression checks passed.');
} finally {
  await fs.rm(testHome, { recursive: true, force: true });
  await fs.rm(externalRoot, { recursive: true, force: true });
  app.quit();
}
