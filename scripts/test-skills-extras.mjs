import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Isolate HOME / USERPROFILE before importing skills modules so all user roots
// live inside a temporary directory.
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-skills-extras-test-'));
const testHome = path.join(testRoot, 'home');
const testUserData = path.join(testRoot, 'userData');
const testProject = path.join(testRoot, 'project');
const externalDir = path.join(testRoot, 'external');
await Promise.all([
  fs.mkdir(testHome, { recursive: true }),
  fs.mkdir(testUserData, { recursive: true }),
  fs.mkdir(testProject, { recursive: true }),
  fs.mkdir(externalDir, { recursive: true }),
]);

process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.ORION_TEST_USERDATA = testUserData;
if (process.platform === 'win32') {
  const parsedHome = path.parse(testHome);
  process.env.HOMEDRIVE = parsedHome.root.replace(/[\\/]+$/, '');
  process.env.HOMEPATH = testHome.slice(parsedHome.root.length - 1);
}

// Stub 'electron' in-process so this test runs cleanly under plain Node 24+.
const electronStubUrl = 'data:text/javascript,' + encodeURIComponent(`
export const app = {
  isPackaged: false,
  isReady: () => false,
  getPath: () => process.env.ORION_TEST_USERDATA,
  getAppPath: () => process.cwd(),
};
export const dialog = {
  showSaveDialog: async () => ({ canceled: true }),
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  showMessageBox: async () => ({ response: 1, checkboxChecked: false }),
};
export const shell = {
  trashItem: async () => { throw new Error('Trash unavailable in unit tests'); },
  showItemInFolder: () => {},
  openPath: async () => '',
};
export default { app, dialog, shell };
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: electronStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  agentsSkillsDirectory,
  extractArchive,
  geminiUserSkillsDirectory,
  installBundledSkillsFrom,
  listSkills,
  managedSkillRoots,
  skillsDirectory,
} = await import('../src/main/skills.js');

const {
  extractSkillNameFromActivity,
  flushSkillUsage,
  getSkillUsageMap,
  loadSkillUsage,
  normalizeSkillUsageKey,
  recordSkillUsage,
  resetSkillUsageCache,
} = await import('../src/main/skills-usage.js');

const {
  buildZipBuffer,
  copySkillToScope,
  createSkill,
  createSkillsWatcher,
  exportSkillZip,
  importSkillFromUrl,
  installSerializedSkillBundle,
  parseSkillUrl,
  previewSkillUrl,
  readSkillContent,
  readSkillFile,
  resolveSkillConflict,
  saveSkillFile,
  serializeSkillBundle,
} = await import('../src/main/skills-extras.js');

// Guard: ensure every managed user root stays strictly inside testHome.
const resolvedTestHome = path.resolve(testHome);
for (const root of managedSkillRoots()) {
  for (const dir of [root.activeDir, root.disabledDir]) {
    assert.ok(
      path.resolve(dir).startsWith(`${resolvedTestHome}${path.sep}`),
      `managed root ${dir} escaped testHome ${resolvedTestHome}`
    );
  }
}

const makeMockResponse = (body, { status = 200, headers = {} } = {}) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf-8');
  const lowerHeaders = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => lowerHeaders.get(String(name).toLowerCase()) ?? null,
    },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => buf.toString('utf-8'),
  };
};

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`  ok - ${name}`);
};

try {
  console.log('Running skills-extras unit tests...');

  // 1. skills-usage.js
  await test('skills-usage: normalize, record, flush, persist, and corrupt JSON tolerance', async () => {
    assert.equal(normalizeSkillUsageKey('  /Durango-Workspaces  '), 'durango-workspaces');
    assert.equal(normalizeSkillUsageKey('///'), '');

    const usageFile = path.join(testRoot, 'usage-test', 'skill-usage.json');
    assert.deepEqual(getSkillUsageMap(usageFile), {});

    const first = recordSkillUsage('/Durango-Workspaces', 'claude', usageFile);
    assert.equal(first.count, 1);
    assert.equal(first.lastProvider, 'claude');
    assert.ok(first.lastUsedAt);

    const second = recordSkillUsage('durango-workspaces', 'codex', usageFile);
    assert.equal(second.count, 2);
    assert.equal(second.lastProvider, 'codex');

    recordSkillUsage('Omarchy', 'antigravity', usageFile);
    flushSkillUsage(usageFile);

    const onDisk = JSON.parse(await fs.readFile(usageFile, 'utf-8'));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.skills['durango-workspaces'].count, 2);
    assert.equal(onDisk.skills['durango-workspaces'].lastProvider, 'codex');
    assert.equal(onDisk.skills.omarchy.count, 1);

    // Cold reload from disk.
    resetSkillUsageCache(usageFile);
    const loaded = loadSkillUsage(usageFile);
    assert.equal(loaded.version, 1);
    assert.equal(loaded.skills['durango-workspaces'].count, 2);
    assert.equal(getSkillUsageMap(usageFile).omarchy.lastProvider, 'antigravity');

    // Corrupt JSON file is tolerated cleanly.
    const corruptFile = path.join(testRoot, 'usage-test', 'corrupt.json');
    await fs.writeFile(corruptFile, '{not valid json', 'utf-8');
    resetSkillUsageCache(corruptFile);
    assert.deepEqual(getSkillUsageMap(corruptFile), {});
  });

  await test('skills-usage: extractSkillNameFromActivity detects Claude Skill tool and SKILL.md reads', async () => {
    // Claude Skill tool variations
    assert.equal(
      extractSkillNameFromActivity({ toolName: 'Skill', input: '{"skill":"durango-workspaces"}' }),
      'durango-workspaces'
    );
    assert.equal(
      extractSkillNameFromActivity({ toolName: 'Skill', input: { name: '/My-Skill' } }),
      'my-skill'
    );
    assert.equal(
      extractSkillNameFromActivity({ toolName: 'Skill', detail: 'skill: "use-orion-cli"' }),
      'use-orion-cli'
    );
    assert.equal(
      extractSkillNameFromActivity({ toolName: 'Skill', detail: '"durango-workspaces"' }),
      'durango-workspaces'
    );

    // SKILL.md read paths across all supported roots + Windows separators
    assert.equal(
      extractSkillNameFromActivity({ detail: '/Users/alice/.claude/skills/deploy-helper/SKILL.md' }),
      'deploy-helper'
    );
    assert.equal(
      extractSkillNameFromActivity({ title: 'Read C:\\Users\\bob\\.agents\\skills\\Win-Skill\\SKILL.md' }),
      'win-skill'
    );
    assert.equal(
      extractSkillNameFromActivity({ detail: '.agent/skills/local-agent-skill/SKILL.md' }),
      'local-agent-skill'
    );
    assert.equal(
      extractSkillNameFromActivity({ input: JSON.stringify({ path: '/home/u/.gemini/skills/ag-skill/SKILL.md' }) }),
      'ag-skill'
    );
    assert.equal(
      extractSkillNameFromActivity({ detail: '/home/u/.gemini/config/skills/frontend-design/SKILL.md' }),
      'frontend-design'
    );
    assert.equal(
      extractSkillNameFromActivity({ detail: '/home/u/.gemini/antigravity-cli/skills/cli-skill/SKILL.md' }),
      'cli-skill'
    );
    assert.equal(
      extractSkillNameFromActivity({ input: '{"file":"C:\\\\Users\\\\bob\\\\.agents\\\\skills\\\\json-win\\\\SKILL.md"}' }),
      'json-win'
    );

    // Unrelated activities return null
    assert.equal(extractSkillNameFromActivity({ toolName: 'Read', detail: '/tmp/README.md' }), null);
    assert.equal(extractSkillNameFromActivity(null), null);
  });

  // 2. parseSkillUrl
  await test('parseSkillUrl: handles GitHub shorthand, repo, tree, blob, markdown, zip, and rejects bad schemes', async () => {
    const shortRepo = parseSkillUrl('anthropics/skills');
    assert.equal(shortRepo.kind, 'github');
    assert.equal(shortRepo.owner, 'anthropics');
    assert.equal(shortRepo.repo, 'skills');
    assert.equal(shortRepo.branch, null);
    assert.equal(shortRepo.subpath, '');

    const shortPath = parseSkillUrl('anthropics/skills/skills/pdf');
    assert.equal(shortPath.kind, 'github');
    assert.equal(shortPath.subpath, 'skills/pdf');

    const repoUrl = parseSkillUrl('https://github.com/anthropics/skills');
    assert.equal(repoUrl.kind, 'github');
    assert.equal(repoUrl.owner, 'anthropics');
    assert.equal(repoUrl.repo, 'skills');

    const treeUrl = parseSkillUrl('https://github.com/anthropics/skills/tree/main/skills/docx');
    assert.equal(treeUrl.kind, 'github');
    assert.equal(treeUrl.branch, 'main');
    assert.equal(treeUrl.subpath, 'skills/docx');

    const blobSkill = parseSkillUrl('https://github.com/anthropics/skills/blob/dev/skills/docx/SKILL.md');
    assert.equal(blobSkill.kind, 'github');
    assert.equal(blobSkill.branch, 'dev');
    assert.equal(blobSkill.subpath, 'skills/docx');

    const rawMd = parseSkillUrl('https://raw.githubusercontent.com/org/repo/main/my-skill/SKILL.md');
    assert.equal(rawMd.kind, 'markdown');

    const directZip = parseSkillUrl('https://example.com/downloads/pack.zip');
    assert.equal(directZip.kind, 'zip');

    const localZip = parseSkillUrl('http://127.0.0.1:9999/test.zip');
    assert.equal(localZip.kind, 'zip');

    // Rejections
    assert.ok(parseSkillUrl('file:///etc/passwd').error);
    assert.ok(parseSkillUrl('javascript:alert(1)').error);
    assert.ok(parseSkillUrl('http://example.com/skill.zip').error);
    assert.ok(parseSkillUrl('ftp://example.com/skill.zip').error);
    assert.ok(parseSkillUrl('owner/repo/../escape').error);
    assert.ok(parseSkillUrl('').error);
  });

  // 3. buildZipBuffer round-trip
  await test('buildZipBuffer: produces valid PKZIP archive that extracts cleanly', async () => {
    const zipBuf = buildZipBuffer([
      { name: 'demo-skill/SKILL.md', data: '---\nname: demo-skill\ndescription: A demo skill for testing.\n---\n# Demo\n' },
      { name: 'demo-skill/references/notes.txt', data: 'Hello UTF-8 — café 🚀\n'.repeat(20) },
      { name: 'demo-skill/empty.txt', data: '' },
    ]);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

    const zipPath = path.join(testRoot, 'roundtrip.zip');
    await fs.writeFile(zipPath, zipBuf);
    const extracted = await extractArchive(zipPath);
    try {
      const skillMd = await fs.readFile(path.join(extracted, 'demo-skill', 'SKILL.md'), 'utf-8');
      assert.match(skillMd, /name: demo-skill/);
      const notes = await fs.readFile(path.join(extracted, 'demo-skill', 'references', 'notes.txt'), 'utf-8');
      assert.equal(notes, 'Hello UTF-8 — café 🚀\n'.repeat(20));
      const empty = await fs.readFile(path.join(extracted, 'demo-skill', 'empty.txt'), 'utf-8');
      assert.equal(empty, '');
    } finally {
      await fs.rm(extracted, { recursive: true, force: true });
    }
  });

  // 4. createSkill, readSkillContent, readSkillFile, saveSkillFile, containment
  await test('createSkill + readSkillContent + saveSkillFile + path traversal rejection', async () => {
    // Reject invalid provider combination
    const badProv = await createSkill({
      name: 'Invalid Providers',
      providers: { claude: false, antigravity: false, codex: true },
    });
    assert.equal(badProv.ok, false);

    // Create Global (All providers) skill
    const created = await createSkill({
      name: 'Alpha Helper',
      description: 'Helps test skill creation, reading, and editing flows end to end.',
      instructions: '# Alpha Helper\n\nFollow these steps carefully.',
      version: '1.0.0',
      scope: 'user',
    });
    assert.equal(created.ok, true);
    assert.equal(created.id, 'alpha-helper');
    assert.equal(path.dirname(created.path), skillsDirectory());

    // Companion symlink in ~/.agents/skills should exist for All providers
    const agentsLink = await fs.lstat(path.join(agentsSkillsDirectory(), 'alpha-helper'));
    assert.equal(agentsLink.isSymbolicLink(), true);

    // Collision rejected cleanly
    const duplicate = await createSkill({ name: 'Alpha Helper', scope: 'user' });
    assert.equal(duplicate.ok, false);

    // Create Claude + Antigravity (without Codex) skill
    const claudeAg = await createSkill({
      name: 'Claude AG Only',
      description: 'Available in Claude and Antigravity without Codex.',
      scope: 'user',
      providers: { claude: true, antigravity: true, codex: false },
    });
    assert.equal(claudeAg.ok, true);
    const listedAfter = await listSkills();
    const claudeAgEntry = listedAfter.userSkills.find((s) => s.id === 'claude-ag-only');
    assert.ok(claudeAgEntry);
    assert.equal(claudeAgEntry.providerStates.claude.enabled, true);
    assert.equal(claudeAgEntry.providerStates.antigravity.enabled, true);
    assert.equal(claudeAgEntry.providerStates.codex.enabled, false);

    // Create Antigravity-only skill
    const agOnly = await createSkill({
      name: 'AG Solo',
      description: 'Available strictly in Antigravity user skills directory.',
      scope: 'user',
      providers: { claude: false, antigravity: true, codex: false },
    });
    assert.equal(agOnly.ok, true);
    assert.equal(path.dirname(agOnly.path), geminiUserSkillsDirectory());

    // readSkillContent
    const contentRes = await readSkillContent({ id: 'alpha-helper', scope: 'user' });
    assert.equal(contentRes.ok, true);
    assert.equal(contentRes.frontmatter.name, 'Alpha Helper');
    assert.equal(contentRes.frontmatter.version, '1.0.0');
    assert.equal(contentRes.files[0].relPath, 'SKILL.md');
    assert.equal(contentRes.files[0].editable, true);
    assert.ok(Array.isArray(contentRes.diagnostics));
    assert.ok(contentRes.promptTokens > 0);

    // saveSkillFile on nested file + readSkillFile
    const saveNested = await saveSkillFile({
      id: 'alpha-helper',
      scope: 'user',
      relPath: 'references/checklist.md',
      content: '# Checklist\n- Step 1\n',
    });
    assert.equal(saveNested.ok, true);

    const readNested = await readSkillFile({
      id: 'alpha-helper',
      scope: 'user',
      relPath: 'references/checklist.md',
    });
    assert.equal(readNested.ok, true);
    assert.equal(readNested.content, '# Checklist\n- Step 1\n');

    // saveSkillFile on SKILL.md returns refreshed frontmatter, diagnostics, promptTokens
    const updatedMd = '---\nname: Alpha Helper\ndescription: Updated description for alpha helper skill.\n---\n# Updated\n';
    const saveMain = await saveSkillFile({
      id: 'alpha-helper',
      scope: 'user',
      relPath: 'SKILL.md',
      content: updatedMd,
    });
    assert.equal(saveMain.ok, true);
    assert.equal(saveMain.frontmatter.description, 'Updated description for alpha helper skill.');
    assert.ok(Array.isArray(saveMain.diagnostics));
    assert.ok(saveMain.promptTokens > 0);

    // Path traversal & symlink escape rejections
    for (const badPath of ['../outside.txt', 'references/../../outside.txt', '/etc/passwd', 'C:\\evil.txt', '.git/config']) {
      const r1 = await readSkillFile({ id: 'alpha-helper', scope: 'user', relPath: badPath });
      assert.equal(r1.ok, false, `readSkillFile should reject ${badPath}`);
      const r2 = await saveSkillFile({ id: 'alpha-helper', scope: 'user', relPath: badPath, content: 'nope' });
      assert.equal(r2.ok, false, `saveSkillFile should reject ${badPath}`);
    }

    // Symlink inside skill escaping outside skill dir must be rejected
    const outsideSecret = path.join(externalDir, 'secret.txt');
    await fs.writeFile(outsideSecret, 'TOP SECRET', 'utf-8');
    await fs.symlink(outsideSecret, path.join(created.path, 'escape-link.txt'));
    const escapeRead = await readSkillFile({ id: 'alpha-helper', scope: 'user', relPath: 'escape-link.txt' });
    assert.equal(escapeRead.ok, false);
    const escapeSave = await saveSkillFile({
      id: 'alpha-helper',
      scope: 'user',
      relPath: 'escape-link.txt',
      content: 'overwritten',
    });
    assert.equal(escapeSave.ok, false);
    assert.equal(await fs.readFile(outsideSecret, 'utf-8'), 'TOP SECRET');
    await fs.unlink(path.join(created.path, 'escape-link.txt'));

    // exportSkillZip round-trip
    const exportPath = path.join(testRoot, 'exports', 'alpha-helper.zip');
    const exp = await exportSkillZip({ id: 'alpha-helper', scope: 'user', outputPath: exportPath });
    assert.equal(exp.ok, true);
    assert.equal(exp.files, 2);
    const unpacked = await extractArchive(exportPath);
    try {
      assert.equal(await fs.readFile(path.join(unpacked, 'alpha-helper', 'SKILL.md'), 'utf-8'), updatedMd);
      assert.equal(
        await fs.readFile(path.join(unpacked, 'alpha-helper', 'references', 'checklist.md'), 'utf-8'),
        '# Checklist\n- Step 1\n'
      );
    } finally {
      await fs.rm(unpacked, { recursive: true, force: true });
    }
  });

  // 5. serializeSkillBundle + installSerializedSkillBundle round-trip
  await test('serializeSkillBundle + installSerializedSkillBundle: round-trip and validation', async () => {
    const bundle = await serializeSkillBundle({ id: 'alpha-helper', scope: 'user' });
    assert.equal(bundle.ok, true);
    assert.equal(bundle.id, 'alpha-helper');
    assert.equal(bundle.files.length, 2);
    assert.ok(bundle.totalBytes > 0);

    // Reject oversized bundle
    const tooSmallLimit = await serializeSkillBundle({ id: 'alpha-helper', scope: 'user', maxBytes: 10 });
    assert.equal(tooSmallLimit.ok, false);

    // Reject traversal path in bundle
    const badBundle = await installSerializedSkillBundle({
      id: 'evil-skill',
      files: [{ relPath: '../escape.md', contentBase64: Buffer.from('x').toString('base64') }],
      scope: 'project',
      projectDir: testProject,
    });
    assert.equal(badBundle.ok, false);

    // Install serialized bundle into project scope as Antigravity-only
    const installed = await installSerializedSkillBundle({
      id: bundle.id,
      files: bundle.files,
      scope: 'project',
      projectDir: testProject,
      providers: { claude: false, antigravity: true, codex: false },
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.id, 'alpha-helper');

    const projRead = await readSkillFile({
      id: 'alpha-helper',
      scope: 'project',
      projectDir: testProject,
      relPath: 'references/checklist.md',
    });
    assert.equal(projRead.ok, true);
    assert.equal(projRead.content, '# Checklist\n- Step 1\n');

    const projList = await listSkills({ projectDir: testProject });
    const projSkill = projList.projectSkills.find((s) => s.id === 'alpha-helper');
    assert.ok(projSkill);
    assert.equal(projSkill.providerStates.claude.enabled, false);
    assert.equal(projSkill.providerStates.antigravity.enabled, true);
    assert.equal(projSkill.providerStates.codex.enabled, false);
  });

  // 6. previewSkillUrl + importSkillFromUrl with mocked fetchImpl
  await test('previewSkillUrl + importSkillFromUrl: raw markdown, zip pack, and GitHub shorthand', async () => {
    const rawMdText = [
      '---',
      'name: Remote Prompt',
      'description: A remotely fetched skill imported via direct markdown URL.',
      'version: 2.1.0',
      '---',
      '# Remote Prompt',
      'Use this skill for remote testing.',
    ].join('\n');

    const packZip = buildZipBuffer([
      {
        name: 'repo-main/skills/pack-one/SKILL.md',
        data: '---\nname: pack-one\ndescription: First skill inside a zip archive pack.\n---\n# Pack One\n',
      },
      {
        name: 'repo-main/skills/pack-two/SKILL.md',
        data: '---\nname: pack-two\ndescription: Second skill inside a zip archive pack.\n---\n# Pack Two\n',
      },
    ]);

    const mockFetch = async (url) => {
      if (url === 'https://raw.githubusercontent.com/acme/repo/main/remote-prompt/SKILL.md') {
        return makeMockResponse(rawMdText);
      }
      if (url === 'https://example.com/skills-pack.zip') {
        return makeMockResponse(packZip);
      }
      if (url === 'https://api.github.com/repos/acme/skill-pack/zipball') {
        return makeMockResponse(packZip);
      }
      return makeMockResponse('Not Found', { status: 404 });
    };

    // Raw markdown preview + import as Claude-only
    const mdPreview = await previewSkillUrl({
      url: 'https://raw.githubusercontent.com/acme/repo/main/remote-prompt/SKILL.md',
      fetchImpl: mockFetch,
    });
    assert.equal(mdPreview.ok, true);
    assert.equal(mdPreview.skills.length, 1);
    assert.equal(mdPreview.skills[0].id, 'remote-prompt');
    assert.equal(mdPreview.skills[0].version, '2.1.0');

    const mdImport = await importSkillFromUrl({
      url: 'https://raw.githubusercontent.com/acme/repo/main/remote-prompt/SKILL.md',
      scope: 'user',
      providers: { claude: true, antigravity: false, codex: false },
      fetchImpl: mockFetch,
    });
    assert.equal(mdImport.ok, true);
    assert.equal(mdImport.results[0].status, 'imported');
    const afterMd = await listSkills();
    const mdSkill = afterMd.userSkills.find((s) => s.id === 'remote-prompt');
    assert.ok(mdSkill);
    assert.equal(mdSkill.providerStates.claude.enabled, true);
    assert.equal(mdSkill.providerStates.antigravity.enabled, false);
    assert.equal(mdSkill.providerStates.codex.enabled, false);

    // Direct .zip preview + selective import (selectedIds)
    const zipPreview = await previewSkillUrl({
      url: 'https://example.com/skills-pack.zip',
      fetchImpl: mockFetch,
    });
    assert.equal(zipPreview.ok, true);
    assert.equal(zipPreview.skills.length, 2);

    const zipImport = await importSkillFromUrl({
      url: 'https://example.com/skills-pack.zip',
      scope: 'user',
      selectedIds: ['pack-two'],
      fetchImpl: mockFetch,
    });
    assert.equal(zipImport.ok, true);
    assert.equal(zipImport.results.length, 1);
    assert.equal(zipImport.results[0].id, 'pack-two');
    assert.equal(zipImport.results[0].status, 'imported');

    // GitHub shorthand with subpath
    const ghPreview = await previewSkillUrl({
      url: 'acme/skill-pack/skills/pack-one',
      fetchImpl: mockFetch,
    });
    assert.equal(ghPreview.ok, true);
    assert.equal(ghPreview.skills.length, 1);
    assert.equal(ghPreview.skills[0].id, 'pack-one');
  });

  // 7. copySkillToScope (user <-> project)
  await test('copySkillToScope: copies user -> project and moves project -> user', async () => {
    const copyRes = await copySkillToScope({
      id: 'pack-two',
      fromScope: 'user',
      toScope: 'project',
      projectDir: testProject,
    });
    assert.equal(copyRes.ok, true);
    assert.equal(copyRes.moved, false);

    // Duplicate without overwrite fails cleanly
    const dupCopy = await copySkillToScope({
      id: 'pack-two',
      fromScope: 'user',
      toScope: 'project',
      projectDir: testProject,
      overwrite: false,
    });
    assert.equal(dupCopy.ok, false);

    // Create a project-only skill and move it to user scope
    const projCreated = await createSkill({
      name: 'Proj Mover',
      description: 'Project skill that will be moved cleanly to user scope.',
      scope: 'project',
      projectDir: testProject,
    });
    assert.equal(projCreated.ok, true);

    const moveRes = await copySkillToScope({
      id: 'proj-mover',
      fromScope: 'project',
      toScope: 'user',
      projectDir: testProject,
      move: true,
    });
    assert.equal(moveRes.ok, true);
    assert.equal(moveRes.moved, true);

    const listed = await listSkills({ projectDir: testProject });
    assert.ok(listed.userSkills.some((s) => s.id === 'proj-mover'));
    assert.equal(listed.projectSkills.some((s) => s.id === 'proj-mover'), false);
  });

  // 8. resolveSkillConflict
  await test('resolveSkillConflict: read-diff validates containment and disable-shadowed disables provider', async () => {
    const userAlphaPath = path.join(skillsDirectory(), 'alpha-helper');
    const projList = await listSkills({ projectDir: testProject });
    const projAlpha = projList.projectSkills.find((s) => s.id === 'alpha-helper');
    assert.ok(projAlpha);

    // Diff between user alpha-helper and project alpha-helper
    const diff = await resolveSkillConflict({
      action: 'read-diff',
      id: 'alpha-helper',
      skillPath: userAlphaPath,
      scope: 'user',
      projectDir: testProject,
      otherPath: projAlpha.path,
      otherScope: 'project',
    });
    assert.equal(diff.ok, true);
    assert.match(diff.primary.content, /Alpha Helper/);
    assert.match(diff.other.content, /Alpha Helper/);

    // Reject reading an arbitrary external path
    const badDiff = await resolveSkillConflict({
      action: 'read-diff',
      id: 'alpha-helper',
      skillPath: userAlphaPath,
      scope: 'user',
      otherPath: externalDir,
    });
    assert.equal(badDiff.ok, false);

    // disable-shadowed disables a specific provider cleanly
    const dis = await resolveSkillConflict({
      action: 'disable-shadowed',
      id: 'pack-two',
      scope: 'project',
      projectDir: testProject,
      provider: 'claude',
    });
    assert.equal(dis.ok, true);
    const afterDis = await listSkills({ projectDir: testProject });
    const packTwoProj = afterDis.projectSkills.find((s) => s.id === 'pack-two');
    assert.equal(packTwoProj.providerStates.claude.enabled, false);
  });

  // 9. createSkillsWatcher
  await test('createSkillsWatcher: watches skill roots, debounces changes, and stops cleanly', async () => {
    let changeCount = 0;
    const watcher = createSkillsWatcher({
      debounceMs: 50,
      onChange: () => {
        changeCount += 1;
      },
    });
    watcher.setProjectDir(testProject);
    watcher.start();
    try {
      const watchedDir = path.join(skillsDirectory(), 'watcher-probe');
      await fs.mkdir(watchedDir, { recursive: true });
      await fs.writeFile(path.join(watchedDir, 'SKILL.md'), '---\nname: watcher-probe\n---\nhello\n');
      // File events arrive late on a busy machine.
      const deadline = Date.now() + 10_000;
      while (changeCount === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(changeCount >= 1, `expected watcher onChange to fire at least once, got ${changeCount}`);
    } finally {
      watcher.stop();
    }
  });

  // 10. installBundledSkillsFrom fast-path & dirty-receipt skip
  await test('installBundledSkillsFrom: unchanged second run skips rewriting receipts; source change invalidates stamp', async () => {
    const bundledDir = path.join(testRoot, 'bundled-fastpath');
    const skillADir = path.join(bundledDir, 'fast-bundle-a');
    const skillBDir = path.join(bundledDir, 'fast-bundle-b');
    await Promise.all([
      fs.mkdir(skillADir, { recursive: true }),
      fs.mkdir(skillBDir, { recursive: true }),
    ]);
    await fs.writeFile(
      path.join(skillADir, 'SKILL.md'),
      '---\nname: fast-bundle-a\ndescription: First bundled skill for fast-path verification.\n---\n# A v1\n',
      'utf-8'
    );
    await fs.writeFile(
      path.join(skillBDir, 'SKILL.md'),
      '---\nname: fast-bundle-b\ndescription: Second bundled skill for fast-path verification.\n---\n# B v1\n',
      'utf-8'
    );

    const receiptFile = path.join(testHome, '.claude', '.orion-bundled-skills.json');
    const first = await installBundledSkillsFrom(bundledDir);
    assert.deepEqual(first.installed.sort(), ['fast-bundle-a', 'fast-bundle-b']);

    // Backdate receipt mtime so any rewrite is unambiguously detectable.
    const past = new Date(Date.now() - 10_000);
    await fs.utimes(receiptFile, past, past);
    const statBefore = await fs.stat(receiptFile, { bigint: true });
    const receiptBefore = JSON.parse(await fs.readFile(receiptFile, 'utf-8'));
    assert.ok(typeof receiptBefore.stamp === 'string' && receiptBefore.stamp.length === 64, 'receipt records bundled stamp');

    // Second unchanged run hits fast path and does NOT rewrite receipts.
    const second = await installBundledSkillsFrom(bundledDir);
    assert.deepEqual(second.installed, []);
    assert.deepEqual(second.skipped.sort(), ['fast-bundle-a', 'fast-bundle-b']);
    const statAfterSecond = await fs.stat(receiptFile, { bigint: true });
    assert.equal(statAfterSecond.mtimeNs, statBefore.mtimeNs, 'unchanged second run must not rewrite receipts');
    assert.equal(statAfterSecond.ino, statBefore.ino, 'unchanged second run must not atomically replace receipts');

    // Removing an installed bundle falls through fast path to full scan, but still does not rewrite unchanged receipts.
    await fs.rm(path.join(skillsDirectory(), 'fast-bundle-b'), { recursive: true, force: true });
    await fs.rm(path.join(agentsSkillsDirectory(), 'fast-bundle-b'), { force: true });
    const afterDelete = await installBundledSkillsFrom(bundledDir);
    assert.deepEqual(afterDelete.installed, []);
    assert.deepEqual(afterDelete.skipped.sort(), ['fast-bundle-a', 'fast-bundle-b']);
    const statAfterDelete = await fs.stat(receiptFile, { bigint: true });
    assert.equal(statAfterDelete.mtimeNs, statBefore.mtimeNs, 'full scan with unchanged receipts must not rewrite receipts');

    // Updating a bundled source file invalidates the stamp, auto-updates the remaining skill, and updates receipts.
    await fs.writeFile(
      path.join(skillADir, 'SKILL.md'),
      '---\nname: fast-bundle-a\ndescription: First bundled skill updated to version two.\n---\n# A v2\n',
      'utf-8'
    );
    const third = await installBundledSkillsFrom(bundledDir);
    assert.deepEqual(third.updated, ['fast-bundle-a']);
    assert.match(await fs.readFile(path.join(skillsDirectory(), 'fast-bundle-a', 'SKILL.md'), 'utf-8'), /# A v2/);
    const receiptAfterUpdate = JSON.parse(await fs.readFile(receiptFile, 'utf-8'));
    assert.notEqual(receiptAfterUpdate.stamp, receiptBefore.stamp, 'source change updates receipt stamp');
  });

  console.log(`\nAll ${passed} skills-extras tests passed.`);
} finally {
  flushSkillUsage();
  resetSkillUsageCache();
  await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}
