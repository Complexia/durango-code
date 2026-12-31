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
  analyzeSkillDiagnostics,
  antigravityCliSkillsDirectory,
  bundledSkillsSourceRoot,
  collectSkillSources,
  deleteSkill,
  disabledSkillsDirectory,
  enqueueSkillMutation,
  estimateSkillPromptTokens,
  extractArchive,
  geminiDisabledSkillsDirectory,
  geminiSkillsDirectory,
  geminiUserDisabledSkillsDirectory,
  geminiUserSkillsDirectory,
  hashSkillTree,
  installBundledSkillsFrom,
  installSkillFrom,
  isPathInside,
  isRootRedirected,
  isSafeSkillId,
  listSkills,
  locateSkillDirectory,
  managedSkillRoots,
  movePath,
  openSkillsFolder,
  projectSkillRoots,
  replaceSymlinkInPlace,
  resolveContainedSkillFile,
  resolveScopeContext,
  revealSkill,
  sanitizeSkillId,
  setSkillEnabled,
  skillPickerOptions,
  skillsDirectory,
  updateBundledSkill,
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

  // The retired andromedus skill: a switched-off, unedited copy is cleaned up
  // once. Enabled, edited and user-installed copies stay.
  {
    const id = 'andromedus';
    const receiptFile = path.join(testHome, '.claude', '.orion-bundled-skills.json');
    const parked = path.join(disabledSkillsDirectory(), id);
    const parkedLink = path.join(agentsDisabledSkillsDirectory(), id);
    const active = path.join(skillsDirectory(), id);
    const seed = async (directory, { recorded = true } = {}) => {
      for (const target of [parked, active]) await fs.rm(target, { recursive: true, force: true });
      await fs.rm(parkedLink, { force: true });
      await writeSkill(directory, id, 'shipped');
      if (directory === parked) {
        await fs.mkdir(path.dirname(parkedLink), { recursive: true });
        await fs.symlink(parked, parkedLink, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
      receipt.installed.push(id);
      receipt.mirrored.push(id);
      if (recorded) receipt.hashes[id] = await hashSkillTree(directory);
      await fs.writeFile(receiptFile, JSON.stringify(receipt));
    };
    const receiptsForgotten = async () => {
      const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
      assert.ok(!receipt.installed.includes(id) && !receipt.mirrored.includes(id) && !receipt.hashes[id]);
    };

    await seed(parked);
    await installBundledSkillsFrom(bundledRoot);
    assert.equal(await lstatOrNull(parked), null, 'switched-off, unedited copy is removed');
    assert.equal(await lstatOrNull(parkedLink), null, 'its parked link is removed');
    await receiptsForgotten();

    await seed(active);
    await installBundledSkillsFrom(bundledRoot);
    assert.ok(await lstatOrNull(active), 'an enabled copy stays');
    await receiptsForgotten();

    await seed(parked);
    await fs.appendFile(path.join(parked, 'SKILL.md'), 'my edit');
    await installBundledSkillsFrom(bundledRoot);
    assert.match(await fs.readFile(path.join(parked, 'SKILL.md'), 'utf8'), /my edit/, 'an edited copy stays');
    await receiptsForgotten();

    await seed(parked, { recorded: false });
    await installBundledSkillsFrom(bundledRoot);
    assert.ok(await lstatOrNull(parked), 'a copy the app never recorded stays');
    await receiptsForgotten();
    await installBundledSkillsFrom(bundledRoot);
    assert.ok(await lstatOrNull(parked), 'later launches leave it alone');
    await fs.rm(parkedLink, { force: true });
    await fs.rm(parked, { recursive: true, force: true });
  }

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

  // 15. Transactional rollback safety on a genuine post-move mid-promotion failure.
  //     Inject a failure AFTER `move-dir` has physically promoted the canonical
  //     folder from ~/.claude/skills into ~/.agents/skills; verify the move
  //     actually executed on disk AND that rollback restored both
  //     ~/.claude/skills/rollback-promo (real dir) and ~/.agents/skills/rollback-promo (live symlink).
  const rbClaude = path.join(skillsDirectory(), 'rollback-promo');
  const rbAgents = path.join(agentsSkillsDirectory(), 'rollback-promo');
  await writeSkill(rbClaude, 'rollback-promo', 'rollback test body');
  await fs.symlink(rbClaude, rbAgents);

  let observedRealMove = false;
  const failedPromo = await setSkillEnabled({
    id: 'rollback-promo',
    skillPath: rbClaude,
    enabled: false,
    provider: 'claude',
    _testHooks: {
      afterOp: async (op) => {
        if (op.kind === 'move-dir') {
          assert.equal(await lstatOrNull(rbClaude), null, 'move-dir must have vacated ~/.claude/skills/rollback-promo');
          assert.equal((await lstatOrNull(rbAgents))?.isDirectory(), true, 'move-dir must have promoted real dir to ~/.agents/skills/rollback-promo');
          assert.equal((await lstatOrNull(rbAgents))?.isSymbolicLink(), false);
          observedRealMove = true;
          throw new Error('Injected post-move failure during promotion');
        }
      },
    },
  });
  assert.equal(observedRealMove, true, 'rollback test must genuinely execute move-dir before injecting failure');
  assert.equal(failedPromo.ok, false, 'mid-promotion failure must return ok: false');
  assert.equal((await lstatOrNull(rbClaude))?.isDirectory(), true, 'rollback must restore canonical folder in ~/.claude/skills');
  assert.equal((await lstatOrNull(rbClaude))?.isSymbolicLink(), false);
  assert.match(await fs.readFile(path.join(rbClaude, 'SKILL.md'), 'utf-8'), /rollback test body/);
  assert.equal((await lstatOrNull(rbAgents))?.isSymbolicLink(), true, 'rollback must restore symlink in ~/.agents/skills');
  assert.equal(await fs.realpath(rbAgents), await fs.realpath(rbClaude), 'restored symlink must resolve cleanly to canonical folder');
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());

  // 15b. Cross-volume (EXDEV) fallback journaling & rollback recovery, plus
  //      recoverable backup-swap symlink replacement (Windows junction path).
  const exdevSrc = path.join(testHome, 'exdev-src');
  const exdevDst = path.join(testHome, 'exdev-dst');
  await writeSkill(exdevSrc, 'exdev-skill', 'exdev content');
  let exdevRemoveAttempted = false;
  await assert.rejects(
    movePath(exdevSrc, exdevDst, {
      forceExdev: true,
      _onBeforeRemoveSource: async ({ from, to }) => {
        exdevRemoveAttempted = true;
        assert.equal(await lstatOrNull(from), null, 'source should be quarantined before publish');
        assert.ok(await lstatOrNull(to), 'destination should be published before source removal');
        throw new Error('Simulated partial source removal failure');
      },
    }),
    /Simulated partial source removal failure/
  );
  assert.equal(exdevRemoveAttempted, true);
  assert.match(await fs.readFile(path.join(exdevSrc, 'SKILL.md'), 'utf-8'), /exdev content/, 'EXDEV rollback must restore source');
  assert.equal(await lstatOrNull(exdevDst), null, 'EXDEV rollback must remove published destination');
  await movePath(exdevSrc, exdevDst, { forceExdev: true });
  assert.equal(await lstatOrNull(exdevSrc), null);
  assert.match(await fs.readFile(path.join(exdevDst, 'SKILL.md'), 'utf-8'), /exdev content/);
  await fs.rm(exdevDst, { recursive: true, force: true });

  const swapTargetA = path.join(testHome, 'swap-target-a');
  const swapTargetB = path.join(testHome, 'swap-target-b');
  await writeSkill(swapTargetA, 'swap-a', 'target a');
  await writeSkill(swapTargetB, 'swap-b', 'target b');
  const swapLink = path.join(testHome, 'swap-link');
  await fs.symlink(swapTargetA, swapLink);
  await replaceSymlinkInPlace(swapLink, swapTargetB, { forceBackupSwap: true });
  assert.equal(await fs.realpath(swapLink), await fs.realpath(swapTargetB), 'recoverable backup-swap must retarget symlink cleanly');
  await fs.unlink(swapLink);
  await fs.rm(swapTargetA, { recursive: true, force: true });
  await fs.rm(swapTargetB, { recursive: true, force: true });

  // 15c. Blocking #2 — Reject escaping, broken, and circular symlinks inside import source trees.
  const outsideImportSecret = path.join(externalRoot, 'outside-secret.txt');
  await fs.writeFile(outsideImportSecret, 'TOP SECRET OUTSIDE DATA');
  const escapingImportSrc = path.join(testHome, 'sources', 'escaping-import');
  await writeSkill(escapingImportSrc, 'escaping-import', 'has outside symlink');
  await fs.symlink(outsideImportSecret, path.join(escapingImportSrc, 'leaked.txt'));
  const escapingImportOutcome = await installSkillFrom(escapingImportSrc, { overwriteAll: true });
  assert.equal(escapingImportOutcome.result.status, 'error', 'import containing symlink to outside file must be rejected');
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'escaping-import')), null);

  const escapingMdSrc = path.join(testHome, 'sources', 'escaping-md-import');
  await fs.mkdir(escapingMdSrc, { recursive: true });
  await fs.symlink(outsideImportSecret, path.join(escapingMdSrc, 'SKILL.md'));
  const escapingMdOutcome = await installSkillFrom(escapingMdSrc, { overwriteAll: true });
  assert.equal(escapingMdOutcome.result.status, 'error', 'import whose SKILL.md symlinks outside must be rejected');
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'escaping-md-import')), null);

  const circularImportSrc = path.join(testHome, 'sources', 'circular-import');
  await writeSkill(circularImportSrc, 'circular-import', 'circular link');
  await fs.symlink(circularImportSrc, path.join(circularImportSrc, 'loop'));
  const circularOutcome = await installSkillFrom(circularImportSrc, { overwriteAll: true });
  assert.equal(circularOutcome.result.status, 'error', 'import with circular directory symlink must be rejected');

  // 15d. Blocking #3 — Delete safety (no fallback recursive delete of non-skill dir,
  //      dangling symlink strictly unlink-only, preview identity binding rejects
  //      concurrent replacement while confirmation dialog is open).
  const nonSkillDir = path.join(skillsDirectory(), 'not-a-skill-folder');
  await fs.mkdir(nonSkillDir, { recursive: true });
  await fs.writeFile(path.join(nonSkillDir, 'important.txt'), 'keep me');
  const nonSkillDelete = await deleteSkill({
    id: 'not-a-skill-folder',
    skillPath: nonSkillDir,
    enabled: true,
    confirm: false,
  });
  assert.equal(nonSkillDelete.ok, false, 'deleteSkill must refuse recursive deletion of a non-skill directory absent from scan');
  assert.match(await fs.readFile(path.join(nonSkillDir, 'important.txt'), 'utf-8'), /keep me/);
  await fs.rm(nonSkillDir, { recursive: true, force: true });

  const danglingOnlyLink = path.join(skillsDirectory(), 'dangling-only');
  await fs.symlink(path.join(testHome, 'nonexistent-dangling-target'), danglingOnlyLink);
  const danglingDelete = await deleteSkill({
    id: 'dangling-only',
    skillPath: danglingOnlyLink,
    enabled: true,
    confirm: false,
  });
  assert.deepEqual(danglingDelete, { ok: true, disposition: 'unlinked', removedLinks: 1 });
  assert.equal(await lstatOrNull(danglingOnlyLink), null);

  const raceDelDir = path.join(skillsDirectory(), 'race-del');
  await writeSkill(raceDelDir, 'race-del', 'original before confirm');
  const raceDeleteOutcome = await deleteSkill({
    id: 'race-del',
    skillPath: raceDelDir,
    enabled: true,
    confirm: true,
    confirmHandler: async () => {
      // Simulate the skill being replaced while the delete dialog is open!
      await fs.rm(raceDelDir, { recursive: true, force: true });
      await writeSkill(raceDelDir, 'race-del', 'brand new replacement while dialog open');
      return true;
    },
  });
  assert.equal(raceDeleteOutcome.ok, false, 'deleteSkill must abort if skill identity changed while dialog was open');
  assert.match(raceDeleteOutcome.error || '', /changed on disk/i);
  assert.match(
    await fs.readFile(path.join(raceDelDir, 'SKILL.md'), 'utf-8'),
    /brand new replacement while dialog open/,
    'aborted delete must leave the concurrently replaced skill intact'
  );
  await fs.rm(raceDelDir, { recursive: true, force: true });

  // 15e. Blocking #4 — Re-import after canonical promotion updates the single
  //      canonical copy in place without splitting into two divergent copies.
  const promoReimportV1 = path.join(testHome, 'sources', 'promo-reimport-v1');
  const promoReimportV2 = path.join(testHome, 'sources', 'promo-reimport-v2');
  await writeSkill(promoReimportV1, 'promo-reimport', 'version-one');
  await writeSkill(promoReimportV2, 'promo-reimport', 'version-two-updated');

  const prImport1 = await installSkillFrom(promoReimportV1, { overwriteAll: true });
  assert.equal(prImport1.result.status, 'imported');
  // Disable Claude -> promotes canonical dir into ~/.agents/skills/promo-reimport
  // and parks a live symlink at ~/.claude/skills-disabled/promo-reimport.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'promo-reimport',
      skillPath: path.join(skillsDirectory(), 'promo-reimport'),
      enabled: false,
      provider: 'claude',
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'promo-reimport')), null);
  assert.equal((await lstatOrNull(path.join(agentsSkillsDirectory(), 'promo-reimport')))?.isDirectory(), true);
  assert.equal((await lstatOrNull(path.join(agentsSkillsDirectory(), 'promo-reimport')))?.isSymbolicLink(), false);
  assert.equal((await lstatOrNull(path.join(disabledSkillsDirectory(), 'promo-reimport')))?.isSymbolicLink(), true);

  // Re-import v2 with Replace: must update ~/.agents/skills/promo-reimport in place
  // without creating a second copy in ~/.claude/skills/promo-reimport!
  const prImport2 = await installSkillFrom(promoReimportV2, { overwriteAll: true });
  assert.equal(prImport2.result.status, 'replaced');
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'promo-reimport')), null, 'must NOT split into a second copy in ~/.claude/skills');
  assert.match(
    await fs.readFile(path.join(agentsSkillsDirectory(), 'promo-reimport', 'SKILL.md'), 'utf-8'),
    /version-two-updated/,
    'promoted canonical copy in ~/.agents/skills must be updated in place'
  );
  assert.equal(
    await fs.realpath(path.join(disabledSkillsDirectory(), 'promo-reimport')),
    await fs.realpath(path.join(agentsSkillsDirectory(), 'promo-reimport')),
    'Claude disabled symlink must stay cleanly wired to the updated canonical copy'
  );
  listed = await listSkills();
  const prRows = listed.skills.filter((s) => s.id === 'promo-reimport');
  assert.equal(prRows.length, 1, 're-imported promoted skill must remain a single deduplicated row');
  assert.equal(prRows[0].description, 'version-two-updated');
  assert.equal(prRows[0].providerStates.antigravity.enabled, true);
  assert.equal(prRows[0].providerStates.claude.enabled, false);
  assert.equal(prRows[0].conflicts.length, 0);

  // Re-enabling Claude points cleanly at the single updated canonical copy.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'promo-reimport',
      skillPath: prRows[0].path,
      enabled: true,
      provider: 'claude',
    }),
    { ok: true }
  );
  assert.equal(
    await fs.realpath(path.join(skillsDirectory(), 'promo-reimport')),
    await fs.realpath(path.join(agentsSkillsDirectory(), 'promo-reimport'))
  );

  // 15f. Medium #5 — Concurrent import conflict guard: if a destination slot
  //      that was empty at preview time becomes occupied before the mutation
  //      lock runs (and overwriteAll is false), refuse to silently overwrite.
  const concurrentSrc = path.join(testHome, 'sources', 'concurrent-guard');
  await writeSkill(concurrentSrc, 'concurrent-guard', 'incoming import');
  const concurrentOutcome = await installSkillFrom(concurrentSrc, {
    overwriteAll: false,
    _testHooks: {
      beforeLock: async () => {
        await writeSkill(path.join(skillsDirectory(), 'concurrent-guard'), 'concurrent-guard', 'appeared concurrently');
      },
    },
  });
  assert.equal(concurrentOutcome.result.status, 'error', 'must refuse silent overwrite when slot appeared after preview');
  assert.match(concurrentOutcome.result.error || '', /appeared in the destination/i);
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'concurrent-guard', 'SKILL.md'), 'utf-8'),
    /appeared concurrently/,
    'concurrently created skill must stay intact'
  );

  // 16. Project-scoped skill discovery, per-provider toggle, import, delete,
  //     and strict containment / symlink-escape rejection.
  const projectDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-project-')));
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
    assert.equal(await fs.realpath(projList.projectDir), await fs.realpath(projectDir));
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
    // (c) Symlink inside <project>/.claude/skills pointing OUTSIDE projectDir
    //     AND in-project dir whose SKILL.md symlinks OUTSIDE projectDir must
    //     NEVER leak outside file metadata, must be marked read-only with
    //     `skillFile: null`, and must be refused on toggle, delete, and reveal.
    const outsideSecretSkill = path.join(externalRoot, 'secret-outside-skill');
    await writeSkill(outsideSecretSkill, 'LEAKED_DIR_NAME', 'LEAKED_DIR_SECRET');
    const escapingProjLink = path.join(projectDir, '.claude', 'skills', 'escape-skill');
    await fs.symlink(outsideSecretSkill, escapingProjLink);

    const outsideSecretMd = path.join(externalRoot, 'secret-outside-md.md');
    await fs.writeFile(outsideSecretMd, '---\nname: LEAKED_MD_NAME\ndescription: LEAKED_MD_SECRET\n---\nsecret\n');
    const inProjSymlinkMdDir = path.join(projectDir, '.claude', 'skills', 'symlinked-md-skill');
    await fs.mkdir(inProjSymlinkMdDir, { recursive: true });
    await fs.symlink(outsideSecretMd, path.join(inProjSymlinkMdDir, 'SKILL.md'));

    const containmentList = await listSkills({ projectDir });
    assert.equal(containmentList.ok, true);
    const escapingRow = containmentList.skills.find((s) => s.scope === 'project' && s.id === 'escape-skill');
    assert.ok(escapingRow, 'escaping project dir symlink should be listed as read-only');
    assert.equal(escapingRow.readOnly, true);
    assert.equal(escapingRow.skillFile, null, 'must NOT return openable skillFile for escaping project skill dir');
    assert.equal(escapingRow.name, 'escape-skill', 'must NOT read outside SKILL.md frontmatter name');
    assert.equal(escapingRow.description, '', 'must NOT read outside SKILL.md description');

    const symlinkMdRow = containmentList.skills.find((s) => s.scope === 'project' && s.id === 'symlinked-md-skill');
    assert.ok(symlinkMdRow, 'in-project dir with escaping SKILL.md symlink should be listed as read-only');
    assert.equal(symlinkMdRow.readOnly, true);
    assert.equal(symlinkMdRow.skillFile, null, 'must NOT return openable skillFile when SKILL.md links outside projectDir');
    assert.equal(symlinkMdRow.name, 'symlinked-md-skill', 'must NOT read outside symlinked SKILL.md name');
    assert.equal(symlinkMdRow.description, '', 'must NOT read outside symlinked SKILL.md description');

    assert.equal(
      (await setSkillEnabled({
        id: 'symlinked-md-skill',
        skillPath: inProjSymlinkMdDir,
        enabled: true,
        provider: 'antigravity',
        scope: 'project',
        projectDir,
      })).ok,
      false,
      'must refuse to mutate/link an in-project skill whose SKILL.md points outside projectDir'
    );
    assert.equal(
      (await revealSkill({
        id: 'symlinked-md-skill',
        skillPath: inProjSymlinkMdDir,
        enabled: true,
        scope: 'project',
        projectDir,
      })).ok,
      false,
      'must refuse to reveal an in-project skill whose SKILL.md points outside projectDir'
    );
    await fs.rm(inProjSymlinkMdDir, { recursive: true, force: true });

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
    assert.match(await fs.readFile(path.join(outsideSecretSkill, 'SKILL.md'), 'utf-8'), /LEAKED_DIR_SECRET/);
    await fs.unlink(escapingProjLink);

    // (c2) Blocking #7 — Registered project allowlist enforcement at the IPC boundary.
    const unregisteredProj = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-unreg-'));
    try {
      const allowedList = [projectDir];
      const rejectedList = await listSkills({ projectDir: unregisteredProj, allowedProjectDirs: allowedList });
      assert.equal(rejectedList.projectDir, null);
      assert.match(rejectedList.projectDirError || '', /not a registered/i);
      assert.equal(
        (await setSkillEnabled({
          id: 'proj-shared',
          enabled: false,
          scope: 'project',
          projectDir: unregisteredProj,
          allowedProjectDirs: allowedList,
        })).ok,
        false
      );
      assert.equal(
        (await openSkillsFolder({
          scope: 'project',
          projectDir: unregisteredProj,
          allowedProjectDirs: allowedList,
        })).ok,
        false
      );
      const acceptedList = await listSkills({ projectDir, allowedProjectDirs: allowedList });
      assert.equal(acceptedList.ok, true);
      assert.equal(acceptedList.projectDirError, undefined);
      assert.equal(await fs.realpath(acceptedList.projectDir), await fs.realpath(projectDir));
    } finally {
      await fs.rm(unregisteredProj, { recursive: true, force: true });
    }

    // (c3) Medium #1 — Relative symlink targets for in-project links on POSIX
    //      survive renaming/relocating the project folder without breaking!
    if (process.platform !== 'win32') {
      const relocParent = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-reloc-'));
      const relocA = path.join(relocParent, 'proj-a');
      const relocB = path.join(relocParent, 'proj-b');
      try {
        await fs.mkdir(relocA, { recursive: true });
        const relocSrc = path.join(testHome, 'sources', 'reloc-skill');
        await writeSkill(relocSrc, 'reloc-skill', 'portable project skill');
        const relocImport = await installSkillFrom(relocSrc, {
          overwriteAll: true,
          scope: 'project',
          projectDir: relocA,
        });
        assert.equal(relocImport.result.status, 'imported');
        const relocAgentsLink = path.join(relocA, '.agents', 'skills', 'reloc-skill');
        const rawRelTarget = await fs.readlink(relocAgentsLink);
        assert.equal(path.isAbsolute(rawRelTarget), false, 'in-project managed symlink must be relative on POSIX');

        // Relocate the entire project directory!
        await fs.rename(relocA, relocB);
        const relocList = await listSkills({ projectDir: relocB });
        assert.equal(relocList.ok, true);
        const relocRow = relocList.skills.find((s) => s.scope === 'project' && s.id === 'reloc-skill');
        assert.ok(relocRow, 'relocated project skill must still be discovered');
        assert.equal(relocRow.providerStates.claude.enabled, true);
        assert.equal(relocRow.providerStates.antigravity.enabled, true);
        assert.equal(
          await fs.realpath(path.join(relocB, '.agents', 'skills', 'reloc-skill')),
          await fs.realpath(path.join(relocB, '.claude', 'skills', 'reloc-skill')),
          'relocated project symlink must resolve inside the new project directory'
        );
      } finally {
        await fs.rm(relocParent, { recursive: true, force: true });
      }
    }

    // (c4) Medium #2 — Cross-scope alias reference protection before moving/promoting
    //      a user-scope canonical folder while a project symlink references it.
    const crossUserClaude = path.join(skillsDirectory(), 'cross-scope-ref');
    const crossUserAgents = path.join(agentsSkillsDirectory(), 'cross-scope-ref');
    await writeSkill(crossUserClaude, 'cross-scope-ref', 'shared user canonical');
    await fs.symlink(crossUserClaude, crossUserAgents);
    const crossProjLink = path.join(projectDir, '.claude', 'skills', 'cross-scope-ref');
    await fs.symlink(crossUserClaude, crossProjLink);

    const blockedCrossMove = await setSkillEnabled({
      id: 'cross-scope-ref',
      skillPath: crossUserClaude,
      enabled: false,
      provider: 'claude',
      scope: 'user',
      knownProjectDirs: [projectDir],
    });
    assert.equal(blockedCrossMove.ok, false, 'must refuse promoting user skill referenced by a project symlink');
    assert.match(blockedCrossMove.error || '', /project-scoped symlink/i);
    assert.equal((await lstatOrNull(crossUserClaude))?.isDirectory(), true, 'user canonical dir must stay intact');
    assert.equal(await fs.realpath(crossProjLink), await fs.realpath(crossUserClaude));
    await fs.unlink(crossProjLink);
    await fs.unlink(crossUserAgents);
    await fs.rm(crossUserClaude, { recursive: true, force: true });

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

    // (b) Claude vs Antigravity independent scope precedence:
    //     - Claude: personal (`~/.claude/skills`) outranks project (`<project>/.claude/skills`).
    //     - Antigravity: project (`<project>/.agents/skills`) outranks user (`~/.agents/skills`).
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

    // (d) ~/.gemini/skills overrides ~/.agents/skills for Antigravity,
    //     ~/.gemini/config/skills overrides <project>/.agents/skills for Antigravity,
    //     and ~/.gemini/antigravity-cli/skills acts as a read-only Antigravity contender
    //     between <project>/.gemini/skills and <project>/.agents/skills.
    const gemUserWins = path.join(geminiUserSkillsDirectory(), 'gemini-user-vs-agents');
    const agentsLoses = path.join(agentsSkillsDirectory(), 'gemini-user-vs-agents');
    await writeSkill(gemUserWins, 'gemini-user-vs-agents', 'gemini user winner');
    await writeSkill(agentsLoses, 'gemini-user-vs-agents', 'user agents loser');

    const userGemCfgWins = path.join(geminiSkillsDirectory(), 'user-gem-vs-proj-agents');
    const projAgentsLoses = path.join(projectDir, '.agents', 'skills', 'user-gem-vs-proj-agents');
    await writeSkill(userGemCfgWins, 'user-gem-vs-proj-agents', 'user gemini config winner');
    await writeSkill(projAgentsLoses, 'user-gem-vs-proj-agents', 'project agents loser');

    const cliContenderDir = path.join(antigravityCliSkillsDirectory(), 'cli-precedence');
    const projAgentsUnderCli = path.join(projectDir, '.agents', 'skills', 'cli-precedence');
    await writeSkill(cliContenderDir, 'cli-precedence', 'antigravity-cli winner');
    await writeSkill(projAgentsUnderCli, 'cli-precedence', 'project agents loses to cli');

    const cliLosesToProjGem = path.join(antigravityCliSkillsDirectory(), 'proj-gem-beats-cli');
    const projGemBeatsCli = path.join(projectDir, '.gemini', 'skills', 'proj-gem-beats-cli');
    await writeSkill(cliLosesToProjGem, 'proj-gem-beats-cli', 'antigravity-cli loser');
    await writeSkill(projGemBeatsCli, 'proj-gem-beats-cli', 'project gemini winner');

    // (d2) Command-name normalization: leading slashes stripped, case-sensitive comparison.
    const slashNormWin = path.join(geminiSkillsDirectory(), 'slash-norm-win');
    const slashNormLose = path.join(agentsSkillsDirectory(), 'slash-norm-lose');
    await writeSkill(slashNormWin, '/slash-norm', 'leading slash winner');
    await writeSkill(slashNormLose, 'slash-norm', 'no slash loser');

    const caseUpper = path.join(geminiSkillsDirectory(), 'case-upper');
    const caseLower = path.join(agentsSkillsDirectory(), 'case-lower');
    await writeSkill(caseUpper, 'CaseSkill', 'upper case skill');
    await writeSkill(caseLower, 'caseskill', 'lower case skill');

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

    // Check (b): Claude winner is USER (personal > project) while Antigravity winner is PROJECT!
    const scopeProjRow = conflictList.skills.find((s) => s.scope === 'project' && s.id === 'scope-shadow');
    const scopeUserRow = conflictList.skills.find((s) => s.scope === 'user' && s.id === 'scope-shadow');
    assert.ok(scopeProjRow && scopeUserRow);
    // For Claude: user wins over project.
    assert.deepEqual(scopeUserRow.shadows.map((ref) => ref.provider), ['claude']);
    assert.equal(scopeUserRow.shadows[0].scope, 'project');
    assert.deepEqual(scopeProjRow.shadowedBy.map((ref) => ref.provider), ['claude']);
    assert.equal(scopeProjRow.shadowedBy[0].scope, 'user');
    // For Antigravity & Codex: project `.agents/skills` wins over user `~/.agents/skills`.
    assert.deepEqual(scopeProjRow.shadows.map((ref) => ref.provider), ['antigravity', 'codex']);
    assert.equal(scopeProjRow.shadows[0].scope, 'user');
    assert.deepEqual(scopeUserRow.shadowedBy.map((ref) => ref.provider), ['antigravity', 'codex']);
    assert.equal(scopeUserRow.shadowedBy[0].scope, 'project');

    // Check (c): divergent copies in ~/.claude/skills vs ~/.agents/skills.
    const divClaude = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(clashClaude));
    const divAgents = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(clashAgents));
    assert.ok(divClaude && divAgents);
    assert.equal(divClaude.shadowedBy.length, 0);
    assert.equal(divClaude.conflicts.some((c) => c.kind === 'divergent' && c.root === 'agents'), true);
    assert.equal(divAgents.conflicts.some((c) => c.kind === 'divergent' && c.root === 'claude'), true);

    // Check (d): ~/.gemini/skills > ~/.agents/skills, ~/.gemini/config/skills > <project>/.agents/skills,
    //            and ~/.gemini/antigravity-cli/skills read-only contender precedence.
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

    const projUnderCliRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(projAgentsUnderCli));
    assert.ok(projUnderCliRow);
    assert.equal(
      projUnderCliRow.shadowedBy.some((r) => r.provider === 'antigravity' && r.root === 'antigravity-cli'),
      true,
      '~/.gemini/antigravity-cli/skills must outrank <project>/.agents/skills for Antigravity'
    );
    const projGemBeatsCliRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(projGemBeatsCli));
    assert.ok(projGemBeatsCliRow);
    assert.equal(
      projGemBeatsCliRow.shadows.some((r) => r.provider === 'antigravity' && r.root === 'antigravity-cli'),
      true,
      '<project>/.gemini/skills must outrank ~/.gemini/antigravity-cli/skills for Antigravity'
    );
    assert.equal(
      conflictList.skills.some((s) => path.resolve(s.path) === path.resolve(cliContenderDir)),
      false,
      'antigravity-cli skills should remain read-only contenders rather than mutable rows'
    );

    // Check (d2): leading slash stripped + case-sensitive comparison.
    const slashWinRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(slashNormWin));
    const slashLoseRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(slashNormLose));
    assert.ok(slashWinRow && slashLoseRow);
    assert.equal(slashLoseRow.shadowedBy.some((r) => r.provider === 'antigravity' && r.root === 'gemini'), true);

    const caseUpperRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(caseUpper));
    const caseLowerRow = conflictList.skills.find((s) => path.resolve(s.path) === path.resolve(caseLower));
    assert.ok(caseUpperRow && caseLowerRow);
    assert.equal(caseUpperRow.conflicts.length, 0, 'case-different skill names must not falsely conflict');
    assert.equal(caseLowerRow.conflicts.length, 0, 'case-different skill names must not falsely conflict');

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
    // Project Claude is now disabled, so project is no longer shadowed by user Claude,
    // while user Antigravity & Codex are still shadowed by project `.agents/skills`!
    assert.equal(partialProjRow.shadowedBy.length, 0);
    assert.deepEqual(partialUserRow.shadowedBy.map((r) => r.provider), ['antigravity', 'codex']);
    assert.equal(partialUserRow.shadows.length, 0);

    // Check (e2): Codex per-provider toggle + shared-root conflict guard.
    const codexGemDir = path.join(geminiUserSkillsDirectory(), 'codex-gem-combo');
    const codexAgentsLink = path.join(agentsSkillsDirectory(), 'codex-gem-combo');
    await writeSkill(codexGemDir, 'codex-gem-combo', 'gemini + codex combo');
    assert.deepEqual(
      await setSkillEnabled({
        id: 'codex-gem-combo',
        skillPath: codexGemDir,
        enabled: true,
        provider: 'codex',
      }),
      { ok: true }
    );
    assert.equal((await lstatOrNull(codexAgentsLink))?.isSymbolicLink(), true);
    let codexList = await listSkills();
    let codexRow = codexList.skills.find((s) => s.id === 'codex-gem-combo');
    assert.ok(codexRow);
    assert.equal(codexRow.providerStates.codex.enabled, true);
    assert.equal(codexRow.providerStates.antigravity.enabled, true);
    assert.deepEqual(codexRow.providers, ['antigravity', 'codex']);
    // Disabling Codex parks ~/.agents/skills while keeping ~/.gemini/skills active for Antigravity.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'codex-gem-combo',
        skillPath: codexGemDir,
        enabled: false,
        provider: 'codex',
      }),
      { ok: true }
    );
    assert.equal(await lstatOrNull(codexAgentsLink), null);
    assert.ok(await lstatOrNull(path.join(agentsDisabledSkillsDirectory(), 'codex-gem-combo')));
    codexList = await listSkills();
    codexRow = codexList.skills.find((s) => s.id === 'codex-gem-combo');
    assert.equal(codexRow.providerStates.codex.enabled, false);
    assert.equal(codexRow.providerStates.antigravity.enabled, true);
    // Conflicting explicit override `{ antigravity: false, codex: true }` must fail closed.
    const conflictingOverride = await setSkillEnabled({
      id: 'codex-gem-combo',
      skillPath: codexGemDir,
      enabled: true,
      providers: { antigravity: false, codex: true },
    });
    assert.equal(conflictingOverride.ok, false);
    await fs.rm(codexGemDir, { recursive: true, force: true });
    await fs.unlink(path.join(agentsDisabledSkillsDirectory(), 'codex-gem-combo')).catch(() => {});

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

    // 18. True independent per-provider enablement (Antigravity-only without Codex) — Project scope.
    const projIsoClaude = path.join(projectDir, '.claude', 'skills', 'proj-iso');
    const projIsoAgents = path.join(projectDir, '.agents', 'skills', 'proj-iso');
    const projIsoGemini = path.join(projectDir, '.gemini', 'skills', 'proj-iso');
    const projIsoClaudeDisabled = path.join(projectDir, '.claude', 'skills-disabled', 'proj-iso');
    const projIsoAgentsDisabled = path.join(projectDir, '.agents', 'skills-disabled', 'proj-iso');
    const projIsoGeminiDisabled = path.join(projectDir, '.gemini', 'skills-disabled', 'proj-iso');
    await writeSkill(projIsoClaude, 'proj-iso', 'project isolation skill for provider testing');
    await fs.mkdir(path.join(projectDir, '.agents', 'skills'), { recursive: true });
    await fs.symlink(projIsoClaude, projIsoAgents);

    // Global -> Antigravity only ({ claude: false, antigravity: true, codex: false }).
    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-iso',
        skillPath: projIsoClaude,
        providers: { claude: false, antigravity: true, codex: false },
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    assert.equal(await lstatOrNull(projIsoClaude), null, 'project .claude/skills slot must be cleared');
    assert.equal(await lstatOrNull(projIsoAgents), null, 'project .agents/skills slot must be parked to disable Codex');
    assert.equal((await lstatOrNull(projIsoGemini))?.isDirectory(), true, 'canonical folder must promote to <project>/.gemini/skills');
    assert.equal((await lstatOrNull(projIsoGemini))?.isSymbolicLink(), false);
    assert.equal((await lstatOrNull(projIsoClaudeDisabled))?.isSymbolicLink(), true);
    assert.equal((await lstatOrNull(projIsoAgentsDisabled))?.isSymbolicLink(), true);
    assert.equal(await fs.realpath(projIsoClaudeDisabled), await fs.realpath(projIsoGemini));
    assert.equal(await fs.realpath(projIsoAgentsDisabled), await fs.realpath(projIsoGemini));
    for (const dir of [
      path.join(projectDir, '.claude', 'skills'),
      path.join(projectDir, '.claude', 'skills-disabled'),
      path.join(projectDir, '.agents', 'skills'),
      path.join(projectDir, '.agents', 'skills-disabled'),
      path.join(projectDir, '.gemini', 'skills'),
      path.join(projectDir, '.gemini', 'skills-disabled'),
    ]) {
      await assertNoDanglingSymlinksIn(dir);
    }

    let projIsoList = await listSkills({ projectDir });
    let projIsoRow = projIsoList.skills.find((s) => s.scope === 'project' && s.id === 'proj-iso');
    assert.ok(projIsoRow);
    assert.equal(projIsoRow.providerStates.claude.enabled, false);
    assert.equal(projIsoRow.providerStates.antigravity.enabled, true);
    assert.equal(projIsoRow.providerStates.codex.enabled, false);

    // Project Antigravity only -> Claude only.
    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-iso',
        skillPath: projIsoRow.path,
        providers: { claude: true, antigravity: false, codex: false },
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    assert.equal((await lstatOrNull(projIsoClaude))?.isDirectory(), true);
    assert.equal((await lstatOrNull(projIsoClaude))?.isSymbolicLink(), false);
    assert.equal(await lstatOrNull(projIsoGemini), null);
    assert.equal(await lstatOrNull(projIsoAgents), null);
    assert.equal(await fs.realpath(projIsoGeminiDisabled), await fs.realpath(projIsoClaude));
    assert.equal(await fs.realpath(projIsoAgentsDisabled), await fs.realpath(projIsoClaude));
    projIsoList = await listSkills({ projectDir });
    projIsoRow = projIsoList.skills.find((s) => s.scope === 'project' && s.id === 'proj-iso');
    assert.equal(projIsoRow.providerStates.claude.enabled, true);
    assert.equal(projIsoRow.providerStates.antigravity.enabled, false);
    assert.equal(projIsoRow.providerStates.codex.enabled, false);

    // Project Claude only -> All models -> Claude + Antigravity (without Codex).
    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-iso',
        skillPath: projIsoRow.path,
        providers: { claude: true, antigravity: true, codex: true },
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    projIsoList = await listSkills({ projectDir });
    projIsoRow = projIsoList.skills.find((s) => s.scope === 'project' && s.id === 'proj-iso');
    assert.equal(projIsoRow.providerStates.claude.enabled, true);
    assert.equal(projIsoRow.providerStates.antigravity.enabled, true);
    assert.equal(projIsoRow.providerStates.codex.enabled, true);

    assert.deepEqual(
      await setSkillEnabled({
        id: 'proj-iso',
        skillPath: projIsoRow.path,
        providers: { claude: true, antigravity: true, codex: false },
        scope: 'project',
        projectDir,
      }),
      { ok: true }
    );
    assert.equal(await lstatOrNull(projIsoAgents), null, 'Codex must be disabled by parking project .agents/skills');
    assert.equal((await lstatOrNull(projIsoGemini))?.isSymbolicLink(), true, 'Antigravity stays active via project .gemini/skills');
    projIsoList = await listSkills({ projectDir });
    projIsoRow = projIsoList.skills.find((s) => s.scope === 'project' && s.id === 'proj-iso');
    assert.equal(projIsoRow.providerStates.claude.enabled, true);
    assert.equal(projIsoRow.providerStates.antigravity.enabled, true);
    assert.equal(projIsoRow.providerStates.codex.enabled, false);
  } finally {
    await fs.rm(projectDir, { recursive: true, force: true });
  }

  // 19. True independent per-provider enablement (Antigravity-only without Codex) — User scope.
  const userIsoClaude = path.join(skillsDirectory(), 'user-iso');
  const userIsoAgents = path.join(agentsSkillsDirectory(), 'user-iso');
  const userIsoGemini = path.join(geminiUserSkillsDirectory(), 'user-iso');
  const userIsoClaudeDisabled = path.join(disabledSkillsDirectory(), 'user-iso');
  const userIsoAgentsDisabled = path.join(agentsDisabledSkillsDirectory(), 'user-iso');
  const userIsoGeminiDisabled = path.join(geminiUserDisabledSkillsDirectory(), 'user-iso');
  await writeSkill(userIsoClaude, 'user-iso', 'user isolation skill for provider transitions');
  await fs.symlink(userIsoClaude, userIsoAgents);

  // Global (claude + antigravity + codex) -> Antigravity only ({ claude: false, antigravity: true, codex: false }).
  assert.deepEqual(
    await setSkillEnabled({
      id: 'user-iso',
      skillPath: userIsoClaude,
      providers: { claude: false, antigravity: true, codex: false },
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(userIsoClaude), null, '~/.claude/skills must be cleared');
  assert.equal(await lstatOrNull(userIsoAgents), null, '~/.agents/skills must be parked so Codex is disabled');
  assert.equal((await lstatOrNull(userIsoGemini))?.isDirectory(), true, 'canonical folder must promote to ~/.gemini/skills');
  assert.equal((await lstatOrNull(userIsoGemini))?.isSymbolicLink(), false);
  assert.equal((await lstatOrNull(userIsoClaudeDisabled))?.isSymbolicLink(), true);
  assert.equal((await lstatOrNull(userIsoAgentsDisabled))?.isSymbolicLink(), true);
  assert.equal(await fs.realpath(userIsoClaudeDisabled), await fs.realpath(userIsoGemini));
  assert.equal(await fs.realpath(userIsoAgentsDisabled), await fs.realpath(userIsoGemini));
  await assertNoDanglingSymlinksIn(skillsDirectory());
  await assertNoDanglingSymlinksIn(disabledSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsSkillsDirectory());
  await assertNoDanglingSymlinksIn(agentsDisabledSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiUserSkillsDirectory());
  await assertNoDanglingSymlinksIn(geminiUserDisabledSkillsDirectory());

  listed = await listSkills();
  let userIsoRow = listed.skills.find((s) => s.scope === 'user' && s.id === 'user-iso');
  assert.ok(userIsoRow);
  assert.equal(userIsoRow.providerStates.claude.enabled, false);
  assert.equal(userIsoRow.providerStates.antigravity.enabled, true);
  assert.equal(userIsoRow.providerStates.codex.enabled, false);

  // Idempotent re-apply of Antigravity only succeeds cleanly.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'user-iso',
      skillPath: userIsoRow.path,
      providers: { claude: false, antigravity: true, codex: false },
    }),
    { ok: true }
  );

  // Antigravity only -> Claude only ({ claude: true, antigravity: false, codex: false }).
  assert.deepEqual(
    await setSkillEnabled({
      id: 'user-iso',
      skillPath: userIsoRow.path,
      providers: { claude: true, antigravity: false, codex: false },
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(userIsoClaude))?.isDirectory(), true);
  assert.equal((await lstatOrNull(userIsoClaude))?.isSymbolicLink(), false);
  assert.equal(await lstatOrNull(userIsoAgents), null);
  assert.equal(await lstatOrNull(userIsoGemini), null);
  assert.equal(await fs.realpath(userIsoGeminiDisabled), await fs.realpath(userIsoClaude));
  assert.equal(await fs.realpath(userIsoAgentsDisabled), await fs.realpath(userIsoClaude));
  listed = await listSkills();
  userIsoRow = listed.skills.find((s) => s.scope === 'user' && s.id === 'user-iso');
  assert.equal(userIsoRow.providerStates.claude.enabled, true);
  assert.equal(userIsoRow.providerStates.antigravity.enabled, false);
  assert.equal(userIsoRow.providerStates.codex.enabled, false);

  // Claude only -> All models ({ claude: true, antigravity: true, codex: true }).
  assert.deepEqual(
    await setSkillEnabled({
      id: 'user-iso',
      skillPath: userIsoRow.path,
      providers: { claude: true, antigravity: true, codex: true },
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(userIsoClaude))?.isDirectory(), true);
  assert.equal((await lstatOrNull(userIsoAgents))?.isSymbolicLink(), true);
  assert.equal(await fs.realpath(userIsoAgents), await fs.realpath(userIsoClaude));
  listed = await listSkills();
  userIsoRow = listed.skills.find((s) => s.scope === 'user' && s.id === 'user-iso');
  assert.equal(userIsoRow.providerStates.claude.enabled, true);
  assert.equal(userIsoRow.providerStates.antigravity.enabled, true);
  assert.equal(userIsoRow.providerStates.codex.enabled, true);
  assert.equal(userIsoRow.conflicts.length, 0);

  // All models -> Claude + Antigravity ({ claude: true, antigravity: true, codex: false }).
  assert.deepEqual(
    await setSkillEnabled({
      id: 'user-iso',
      skillPath: userIsoRow.path,
      providers: { claude: true, antigravity: true, codex: false },
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(userIsoClaude))?.isDirectory(), true);
  assert.equal(await lstatOrNull(userIsoAgents), null, '~/.agents/skills must be parked when Codex is OFF');
  assert.equal((await lstatOrNull(userIsoGemini))?.isSymbolicLink(), true, '~/.gemini/skills must be active for Antigravity');
  assert.equal(await fs.realpath(userIsoGemini), await fs.realpath(userIsoClaude));
  listed = await listSkills();
  userIsoRow = listed.skills.find((s) => s.scope === 'user' && s.id === 'user-iso');
  assert.equal(userIsoRow.providerStates.claude.enabled, true);
  assert.equal(userIsoRow.providerStates.antigravity.enabled, true);
  assert.equal(userIsoRow.providerStates.codex.enabled, false);

  // Direct Global (claude + agents, NO prior ~/.gemini/skills entry) -> Claude + Antigravity (codex: false).
  const directCaClaude = path.join(skillsDirectory(), 'direct-ca');
  const directCaAgents = path.join(agentsSkillsDirectory(), 'direct-ca');
  const directCaGemini = path.join(geminiUserSkillsDirectory(), 'direct-ca');
  await writeSkill(directCaClaude, 'direct-ca', 'direct claude + antigravity without codex');
  await fs.symlink(directCaClaude, directCaAgents);
  assert.deepEqual(
    await setSkillEnabled({
      id: 'direct-ca',
      skillPath: directCaClaude,
      providers: { claude: true, antigravity: true, codex: false },
    }),
    { ok: true }
  );
  assert.equal(await lstatOrNull(directCaAgents), null);
  assert.equal((await lstatOrNull(directCaGemini))?.isSymbolicLink(), true, 'must create ~/.gemini/skills symlink when .agents is parked');
  assert.equal(await fs.realpath(directCaGemini), await fs.realpath(directCaClaude));
  listed = await listSkills();
  const directCaRow = listed.skills.find((s) => s.id === 'direct-ca');
  assert.equal(directCaRow.providerStates.claude.enabled, true);
  assert.equal(directCaRow.providerStates.antigravity.enabled, true);
  assert.equal(directCaRow.providerStates.codex.enabled, false);

  // Standalone ~/.gemini/skills canonical -> All models ({ claude: true, antigravity: true, codex: true }).
  const gemToAllDir = path.join(geminiUserSkillsDirectory(), 'gem-to-all');
  await writeSkill(gemToAllDir, 'gem-to-all', 'gemini canonical expanded to all models');
  assert.deepEqual(
    await setSkillEnabled({
      id: 'gem-to-all',
      skillPath: gemToAllDir,
      providers: { claude: true, antigravity: true, codex: true },
    }),
    { ok: true }
  );
  assert.equal((await lstatOrNull(path.join(skillsDirectory(), 'gem-to-all')))?.isSymbolicLink(), true);
  assert.equal((await lstatOrNull(path.join(agentsSkillsDirectory(), 'gem-to-all')))?.isSymbolicLink(), true);
  listed = await listSkills();
  const gemToAllRow = listed.skills.find((s) => s.id === 'gem-to-all');
  assert.equal(gemToAllRow.providerStates.claude.enabled, true);
  assert.equal(gemToAllRow.providerStates.antigravity.enabled, true);
  assert.equal(gemToAllRow.providerStates.codex.enabled, true);

  // Explicit { antigravity: false, codex: true } continues to fail with error.
  const badCodexOnly = await setSkillEnabled({
    id: 'gem-to-all',
    skillPath: gemToAllRow.path,
    providers: { claude: false, antigravity: false, codex: true },
  });
  assert.equal(badCodexOnly.ok, false);

  // 20. Bundled skills content hashing, auto-update, user-edit protection, and updateBundledSkill.
  const bundledVRoot = path.join(testHome, 'bundled-v2-test');
  const bundleAutoSrc = path.join(bundledVRoot, 'bundle-auto');
  const bundleEditedSrc = path.join(bundledVRoot, 'bundle-edited');
  const bundlePromotedSrc = path.join(bundledVRoot, 'bundle-promoted');
  await writeSkill(bundleAutoSrc, 'bundle-auto', 'bundled auto update version one description');
  await writeSkill(bundleEditedSrc, 'bundle-edited', 'bundled edited version one description');
  await writeSkill(bundlePromotedSrc, 'bundle-promoted', 'bundled promoted version one description');

  // Verify hashSkillTree is deterministic and ignores .DS_Store / dot-temp files.
  const h1 = await hashSkillTree(bundleAutoSrc);
  assert.ok(typeof h1 === 'string' && h1.length === 64, 'hashSkillTree should return a SHA-256 hex digest');
  await fs.writeFile(path.join(bundleAutoSrc, '.DS_Store'), 'junk');
  await fs.writeFile(path.join(bundleAutoSrc, '.scratch.tmp'), 'temp');
  assert.equal(await hashSkillTree(bundleAutoSrc), h1, 'hashSkillTree must ignore .DS_Store and dot-temp files');
  await fs.unlink(path.join(bundleAutoSrc, '.DS_Store'));
  await fs.unlink(path.join(bundleAutoSrc, '.scratch.tmp'));

  const freshBundleInstall = await installBundledSkillsFrom(bundledVRoot);
  assert.deepEqual(freshBundleInstall.installed.sort(), ['bundle-auto', 'bundle-edited', 'bundle-promoted']);

  // Check listSkills annotates bundled skills with isBundled: true, bundledUpdateAvailable: false.
  let bundleList = await listSkills({ bundledSourceRoot: bundledVRoot });
  assert.equal(bundleList.homeDir, os.homedir(), 'listSkills must include homeDir');
  for (const bid of ['bundle-auto', 'bundle-edited', 'bundle-promoted']) {
    const row = bundleList.skills.find((s) => s.id === bid);
    assert.ok(row, `${bid} should appear in listSkills`);
    assert.equal(row.isBundled, true);
    assert.equal(row.bundledUpdateAvailable, false);
  }

  // Promote bundle-promoted to Antigravity-only (~/.gemini/skills) and locally edit bundle-edited.
  assert.deepEqual(
    await setSkillEnabled({
      id: 'bundle-promoted',
      skillPath: path.join(skillsDirectory(), 'bundle-promoted'),
      providers: { claude: false, antigravity: true, codex: false },
    }),
    { ok: true }
  );
  await writeSkill(
    path.join(skillsDirectory(), 'bundle-edited'),
    'bundle-edited',
    'user customized local edits that must not be clobbered'
  );

  // Disable bundle-auto so we also verify auto-update preserves disabled state & symlinks!
  assert.deepEqual(await setSkillEnabled({ id: 'bundle-auto', enabled: false }), { ok: true });

  // Ship v2 of all three bundled skills in bundledVRoot.
  await writeSkill(bundleAutoSrc, 'bundle-auto', 'bundled auto update version TWO description');
  await writeSkill(bundleEditedSrc, 'bundle-edited', 'bundled edited version TWO description');
  await writeSkill(bundlePromotedSrc, 'bundle-promoted', 'bundled promoted version TWO description');

  const autoUpdateResult = await installBundledSkillsFrom(bundledVRoot);
  assert.deepEqual(
    (autoUpdateResult.updated || []).sort(),
    ['bundle-auto', 'bundle-promoted'],
    'unmodified bundled skills (disabled or promoted) must auto-update'
  );
  assert.equal(
    autoUpdateResult.skipped.includes('bundle-edited'),
    true,
    'user-modified bundled skill must NOT be clobbered by auto-update'
  );
  // bundle-auto stayed disabled and got v2 content!
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'bundle-auto')), null, 'disabled bundle-auto must stay disabled');
  assert.match(
    await fs.readFile(path.join(disabledSkillsDirectory(), 'bundle-auto', 'SKILL.md'), 'utf-8'),
    /version TWO/
  );
  assert.equal(
    await fs.realpath(path.join(agentsDisabledSkillsDirectory(), 'bundle-auto')),
    await fs.realpath(path.join(disabledSkillsDirectory(), 'bundle-auto'))
  );
  // bundle-promoted stayed in ~/.gemini/skills (Antigravity-only) and got v2 content!
  assert.match(
    await fs.readFile(path.join(geminiUserSkillsDirectory(), 'bundle-promoted', 'SKILL.md'), 'utf-8'),
    /version TWO/
  );
  assert.equal(await lstatOrNull(path.join(agentsSkillsDirectory(), 'bundle-promoted')), null);
  // bundle-edited preserved user edits!
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'bundle-edited', 'SKILL.md'), 'utf-8'),
    /user customized local edits/
  );

  // listSkills should now report bundledUpdateAvailable: true ONLY for bundle-edited!
  bundleList = await listSkills({ bundledSourceRoot: bundledVRoot });
  assert.equal(bundleList.skills.find((s) => s.id === 'bundle-auto')?.bundledUpdateAvailable, false);
  assert.equal(bundleList.skills.find((s) => s.id === 'bundle-promoted')?.bundledUpdateAvailable, false);
  const editedRow = bundleList.skills.find((s) => s.id === 'bundle-edited');
  assert.equal(editedRow?.isBundled, true);
  assert.equal(editedRow?.bundledUpdateAvailable, true);

  // Explicit one-click updateBundledSkill resets bundle-edited to v2!
  const resetResult = await updateBundledSkill({ id: 'bundle-edited', sourceRoot: bundledVRoot });
  assert.deepEqual(resetResult, { ok: true, id: 'bundle-edited' });
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'bundle-edited', 'SKILL.md'), 'utf-8'),
    /version TWO/
  );
  bundleList = await listSkills({ bundledSourceRoot: bundledVRoot });
  assert.equal(bundleList.skills.find((s) => s.id === 'bundle-edited')?.bundledUpdateAvailable, false);

  // Deleting a bundled skill prevents auto-reinstall, while explicit updateBundledSkill restores it fresh.
  await deleteSkill({
    id: 'bundle-edited',
    skillPath: path.join(skillsDirectory(), 'bundle-edited'),
    enabled: true,
    confirm: false,
  });
  const afterDeleteBundled = await installBundledSkillsFrom(bundledVRoot);
  assert.equal(afterDeleteBundled.installed.includes('bundle-edited'), false);
  assert.equal(await lstatOrNull(path.join(skillsDirectory(), 'bundle-edited')), null);

  const restoredBundled = await updateBundledSkill({ id: 'bundle-edited', sourceRoot: bundledVRoot });
  assert.deepEqual(restoredBundled, { ok: true, id: 'bundle-edited' });
  assert.match(
    await fs.readFile(path.join(skillsDirectory(), 'bundle-edited', 'SKILL.md'), 'utf-8'),
    /version TWO/
  );

  // 21. Diagnostics, promptTokens, usageMap, and exported helper verification.
  const diagMissingDir = path.join(skillsDirectory(), 'diag-missing');
  await fs.mkdir(diagMissingDir, { recursive: true });
  await fs.writeFile(path.join(diagMissingDir, 'SKILL.md'), '# No frontmatter at all\nJust plain markdown.\n');

  const diagShortDir = path.join(skillsDirectory(), 'diag-short');
  await writeSkill(diagShortDir, 'diag-short', 'Too short');

  const diagLongDir = path.join(skillsDirectory(), 'diag-long');
  await writeSkill(diagLongDir, 'diag-long', 'x'.repeat(520));

  const diagLargeDir = path.join(skillsDirectory(), 'diag-large');
  await fs.mkdir(diagLargeDir, { recursive: true });
  await fs.writeFile(
    path.join(diagLargeDir, 'SKILL.md'),
    `---\nname: diag-large\ndescription: A normal length description for a large skill file.\n---\n${'a'.repeat(34000)}\n`
  );

  const diagDanglingDisabled = path.join(disabledSkillsDirectory(), 'diag-dangling');
  await writeSkill(diagDanglingDisabled, 'diag-dangling', 'A well-formed description for dangling check.');
  const diagDanglingLink = path.join(geminiSkillsDirectory(), 'diag-dangling');
  await fs.symlink(path.join(skillsDirectory(), 'diag-dangling'), diagDanglingLink);

  const diagList = await listSkills({
    bundledSourceRoot: bundledVRoot,
    usageMap: {
      'diag-short': { count: 7, lastUsedAt: '2026-11-30T12:00:00.000Z' },
    },
  });
  assert.equal(diagList.ok, true);
  assert.equal(diagList.homeDir, os.homedir());

  const missingRow = diagList.skills.find((s) => s.id === 'diag-missing');
  assert.ok(missingRow);
  assert.equal(missingRow.promptTokens, estimateSkillPromptTokens('diag-missing', ''));
  assert.ok(missingRow.diagnostics.some((d) => d.code === 'missing-frontmatter' && d.level === 'warning'));
  assert.ok(missingRow.diagnostics.some((d) => d.code === 'missing-description' && d.level === 'warning'));

  const shortRow = diagList.skills.find((s) => s.id === 'diag-short');
  assert.ok(shortRow);
  assert.equal(shortRow.promptTokens, estimateSkillPromptTokens('diag-short', 'Too short'));
  assert.ok(shortRow.diagnostics.some((d) => d.code === 'short-description' && d.level === 'info'));
  assert.equal(shortRow.usageCount, 7);
  assert.equal(shortRow.lastUsedAt, '2026-11-30T12:00:00.000Z');

  const longRow = diagList.skills.find((s) => s.id === 'diag-long');
  assert.ok(longRow);
  assert.ok(longRow.diagnostics.some((d) => d.code === 'long-description' && d.level === 'warning'));

  const largeRow = diagList.skills.find((s) => s.id === 'diag-large');
  assert.ok(largeRow);
  assert.ok(largeRow.diagnostics.some((d) => d.code === 'large-skill-file' && d.level === 'warning'));

  const danglingRow = diagList.skills.find((s) => s.id === 'diag-dangling');
  assert.ok(danglingRow);
  assert.ok(danglingRow.diagnostics.some((d) => d.code === 'dangling-symlink' && d.level === 'warning'));

  // Direct unit check on analyzeSkillDiagnostics & estimateSkillPromptTokens & required exports.
  assert.equal(estimateSkillPromptTokens('abc', '12345'), Math.ceil((3 + 5 + 24) / 4));
  assert.deepEqual(
    analyzeSkillDiagnostics('---\nname: ok\ndescription: A clear trigger description for this skill.\n---\nBody', {
      name: 'ok',
      description: 'A clear trigger description for this skill.',
    }, 100, false),
    []
  );
  for (const fn of [
    enqueueSkillMutation,
    resolveScopeContext,
    isSafeSkillId,
    sanitizeSkillId,
    extractArchive,
    collectSkillSources,
    bundledSkillsSourceRoot,
    updateBundledSkill,
    hashSkillTree,
    analyzeSkillDiagnostics,
    estimateSkillPromptTokens,
    resolveContainedSkillFile,
    isPathInside,
    isRootRedirected,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  assert.equal(typeof bundledSkillsSourceRoot(), 'string');

  console.log('Skill management regression checks passed.');
} finally {
  await fs.rm(testHome, { recursive: true, force: true });
  await fs.rm(externalRoot, { recursive: true, force: true });
  app.quit();
}
