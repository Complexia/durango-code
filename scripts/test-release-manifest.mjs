import assert from 'node:assert/strict';
import {
  buildLegacyMacManifest,
  buildPlatformManifest,
  compareReleaseVersionsDesc,
  defaultRetainedReleases,
  isPrereleaseVersion,
  isReleaseArtifact,
  isReleaseVersion,
  platformLatestKey,
  platformManifestKey,
  publishLinuxPackages,
  releaseArtifactLocation,
  releaseOsName,
  releaseVersionFromKey,
  selectPlatformArtifacts,
  selectReleaseKeysToPrune,
} from './release-manifest.mjs';
import { maxReleaseNotes, parseReleaseNotes, releaseNotesFromSubjects } from './release-notes.mjs';

const artifact = (osName, arch, format, version = '1.2.3') => ({
  format,
  platform: osName,
  arch,
  version,
  ...releaseArtifactLocation({ version, osName, arch, format }),
  size: 10,
  sha256: `${format}-sha256`,
  sha512: `${format}-sha512`,
  contentType: 'application/octet-stream',
});

// Platform names and versions.
assert.equal(releaseOsName('darwin'), 'macos');
assert.equal(releaseOsName('win32'), 'windows');
assert.equal(releaseOsName('linux'), 'linux');
assert.throws(() => releaseOsName('freebsd'), /Unsupported release platform/);
assert.equal(isReleaseVersion('1.0.150'), true);
assert.equal(isReleaseVersion('1.0.150-rc.1'), true);
assert.equal(isReleaseVersion('v1.0.150'), false);
assert.equal(isReleaseVersion('1.0'), false);
assert.equal(isPrereleaseVersion('1.0.150'), false);
assert.equal(isPrereleaseVersion('1.0.150-rc.1'), true);

// Every key a build writes is scoped to its own platform and architecture, so
// parallel builds never write the same object.
const writtenKeys = (osName, arch, formats) => [
  ...formats.map((format) => releaseArtifactLocation({ version: '1.2.3', osName, arch, format }).key),
  platformManifestKey({ version: '1.2.3', osName, arch }),
  platformLatestKey({ osName, arch }),
];
const builds = [
  writtenKeys('macos', 'arm64', ['dmg', 'zip']),
  writtenKeys('macos', 'x64', ['dmg', 'zip']),
  writtenKeys('windows', 'x64', ['exe']),
  writtenKeys('linux', 'x64', ['deb', 'pacman']),
];
const allKeys = builds.flat();
assert.equal(new Set(allKeys).size, allKeys.length, 'no two builds share an R2 key');
assert.deepEqual(builds[2], [
  'releases/v1.2.3/windows/x64/Durango-Code-1.2.3-windows-x64.exe',
  'releases/v1.2.3/windows/x64/manifest.json',
  'releases/latest/windows-x64.json',
]);

// Artifact discovery: only installer/update formats count, once each.
assert.equal(isReleaseArtifact('out/make/nsis/x64/Durango-Code-Setup-1.2.3-x64.exe'), true);
assert.equal(isReleaseArtifact('out/make/nsis/x64/Durango-Code-Setup-1.2.3-x64.exe.blockmap'), false);
assert.equal(isReleaseArtifact('out/make/nsis/x64/latest.yml'), false);
assert.equal(isReleaseArtifact('out/make/rpm/x64/durango-code-1.2.3-1.x86_64.rpm'), false);
assert.deepEqual(
  [...selectPlatformArtifacts('macos', ['a/Durango Code-1.2.3-arm64.dmg', 'b/Durango Code-darwin-arm64-1.2.3.zip'])],
  [['dmg', 'a/Durango Code-1.2.3-arm64.dmg'], ['zip', 'b/Durango Code-darwin-arm64-1.2.3.zip']],
);
assert.throws(() => selectPlatformArtifacts('macos', ['a.dmg']), /did not produce a \.zip/);
assert.throws(() => selectPlatformArtifacts('windows', []), /did not produce a \.exe/);
assert.throws(() => selectPlatformArtifacts('linux', ['a.deb', 'b.deb', 'c.pacman']), /more than one \.deb/);
assert.throws(() => selectPlatformArtifacts('linux', ['x/durango-code_1.2.3_amd64.deb']), /did not produce a \.pacman/);
assert.deepEqual(
  [...selectPlatformArtifacts('linux', ['x/durango-code_1.2.3_amd64.deb', 'y/durango-code-1.2.3-1-x86_64.pacman'])],
  [['deb', 'x/durango-code_1.2.3_amd64.deb'], ['pacman', 'y/durango-code-1.2.3-1-x86_64.pacman']],
);

// Platform manifests name the default download and the update file.
const windows = buildPlatformManifest({
  version: '1.2.3',
  osName: 'windows',
  arch: 'x64',
  releasedAt: '2026-10-24T00:00:00.000Z',
  artifacts: [artifact('windows', 'x64', 'exe')],
  signed: false,
});
assert.equal(windows.platform, 'windows');
assert.equal(windows.channel, 'stable');
assert.equal(windows.download, 'exe');
assert.equal(windows.update, 'exe');
assert.deepEqual(windows.updates, ['exe']);
assert.equal(windows.artifacts.exe.key, 'releases/v1.2.3/windows/x64/Durango-Code-1.2.3-windows-x64.exe');
assert.equal(windows.notarized, false);
assert.deepEqual(windows.releaseNotes, [], 'a release without notes lists none');

const linux = buildPlatformManifest({
  version: '1.2.4-rc.1',
  osName: 'linux',
  arch: 'x64',
  releasedAt: '2026-10-24T00:00:00.000Z',
  artifacts: [artifact('linux', 'x64', 'deb', '1.2.4-rc.1'), artifact('linux', 'x64', 'pacman', '1.2.4-rc.1')],
  signed: false,
});
assert.equal(linux.channel, 'prerelease');
assert.equal(linux.download, 'deb');
assert.equal(linux.update, 'deb');
assert.deepEqual(linux.updates, ['deb', 'pacman']);
assert.equal(linux.artifacts.pacman.key, 'releases/v1.2.4-rc.1/linux/x64/Durango-Code-1.2.4-rc.1-linux-x64.pacman');

// Docker and Arch upload failures leave a Debian-only release and fail
// the job. A failed Debian upload must never advance either manifest.
for (const failAt of ['deb', 'build', 'pacman', null]) {
  const uploads = [];
  const published = [];
  const failure = new Error('release step failed');
  const release = publishLinuxPackages({
    artifactPaths: ['out/app.deb'],
    upload(format, file) {
      assert.equal(file, `out/app.${format}`);
      if (failAt === format) throw failure;
      uploads.push(artifact('linux', 'x64', format));
    },
    publish({ pendingArch = false } = {}) {
      const manifest = buildPlatformManifest({ version: '1.2.3', osName: 'linux', arch: 'x64', artifacts: uploads });
      assert.equal(manifest.download, 'deb');
      assert.equal(manifest.update, 'deb');
      assert.deepEqual(manifest.updates, Object.keys(manifest.artifacts));
      assert.equal(pendingArch, !manifest.artifacts.pacman);
      published.push(manifest.updates);
    },
    buildPacman(deb) {
      assert.equal(deb, 'out/app.deb');
      assert.deepEqual(published, [['deb']]);
      if (failAt === 'build') throw failure;
      return 'out/app.pacman';
    },
  });
  if (failAt) await assert.rejects(release, (error) => error === failure);
  else await release;
  if (failAt === 'deb') assert.deepEqual(published, []);
  else if (failAt) assert.deepEqual(published, [['deb']]);
  else assert.deepEqual(published, [['deb'], ['deb', 'pacman']]);
}
for (const artifactPaths of [[], ['a.deb', 'b.deb']]) {
  await assert.rejects(publishLinuxPackages({ artifactPaths }), (error) => error.message.includes('Expected one Linux .deb'));
}

// The legacy latest.json keeps the shape older orion-next deploys read.
const mac = buildPlatformManifest({
  version: '1.2.3',
  osName: 'macos',
  arch: 'arm64',
  releasedAt: '2026-10-24T00:00:00.000Z',
  artifacts: [artifact('macos', 'arm64', 'dmg'), artifact('macos', 'arm64', 'zip')],
  signed: true,
  releaseNotes: ['Show images inline in chat'],
});
assert.deepEqual(mac.releaseNotes, ['Show images inline in chat']);
const legacy = buildLegacyMacManifest(mac);
assert.equal(legacy.version, '1.2.3');
assert.equal(legacy.signed, true);
assert.equal(legacy.notarized, true);
assert.equal(legacy.unsigned, false);
assert.equal(legacy.downloads.macos.arm64.key, 'releases/v1.2.3/macos/arm64/Durango-Code-1.2.3-macos-arm64.dmg');
assert.equal(legacy.downloads.macos.arm64.kind, 'installer');
assert.equal(legacy.updates.macos.arm64.key, 'releases/v1.2.3/macos/arm64/Durango-Code-1.2.3-macos-arm64.zip');
assert.equal(legacy.updates.macos.arm64.kind, 'update');
assert.equal(legacy.updates.macos.arm64.sha512, 'zip-sha512');
assert.equal(legacy.updates.macos.arm64.size, 10);
assert.deepEqual(Object.keys(legacy.downloads), ['macos']);
assert.throws(() => buildLegacyMacManifest(windows), /only describes macOS/);

// Release notes: commit subjects minus version bumps and repeats, or the
// lines of a --notes-file.
assert.deepEqual(
  releaseNotesFromSubjects([
    'Show images inline in chat',
    'Bump Durango Code package version to 1.0.153',
    '1.0.153',
    '',
    'Show images inline in chat',
    'Remove suggested tasks from Claude threads',
  ]),
  ['Show images inline in chat', 'Remove suggested tasks from Claude threads'],
);
assert.equal(
  releaseNotesFromSubjects(Array.from({ length: maxReleaseNotes + 5 }, (_, index) => `Change ${index}`)).length,
  maxReleaseNotes,
);
assert.deepEqual(parseReleaseNotes('## Notes\n\n- One\n* Two\n  3. Three\nFour\n'), ['One', 'Two', 'Three', 'Four']);
// Notes keep their inline Markdown (the app renders it); only the bullet goes.
assert.deepEqual(
  parseReleaseNotes('- **Your bots, answered here:** set `ORION_X=1`, see [bots](https://durango.sh/bots)\n* *Sidebar v3* (experimental)\n'),
  ['**Your bots, answered here:** set `ORION_X=1`, see [bots](https://durango.sh/bots)', '*Sidebar v3* (experimental)'],
);

// Release retention: keep the latest N semver releases and never touch pointers.
assert.equal(defaultRetainedReleases, 10);
assert.equal(releaseVersionFromKey('releases/v1.0.331/macos/arm64/manifest.json'), '1.0.331');
assert.equal(releaseVersionFromKey('releases/v1.0.152-rc.1/windows/x64/manifest.json'), '1.0.152-rc.1');
assert.equal(releaseVersionFromKey('releases/latest/macos-arm64.json'), null);
assert.equal(releaseVersionFromKey('releases/latest.json'), null);
assert.equal(releaseVersionFromKey('other/file.txt'), null);
assert.deepEqual(
  ['1.0.2', '1.0.10', '1.0.9', '1.0.10-rc.1', '1.0.10-rc.2'].sort(compareReleaseVersionsDesc),
  ['1.0.10', '1.0.10-rc.2', '1.0.10-rc.1', '1.0.9', '1.0.2'],
);

const sampleKeys = [
  'releases/latest.json',
  'releases/latest/macos-arm64.json',
  'releases/latest/windows-x64.json',
  'releases/latest/linux-x64.json',
  ...['1.0.8', '1.0.9', '1.0.10-rc.1', '1.0.10', '1.0.11'].flatMap((v) => [
    `releases/v${v}/macos/arm64/manifest.json`,
    `releases/v${v}/macos/arm64/Durango-Code-${v}-macos-arm64.dmg`,
  ]),
];
const pruned = selectReleaseKeysToPrune(sampleKeys, { keepCount: 2 });
assert.deepEqual(pruned.keptVersions, ['1.0.11', '1.0.10']);
assert.deepEqual(pruned.prunedVersions, ['1.0.10-rc.1', '1.0.9', '1.0.8']);
assert.equal(pruned.keysToDelete.length, 6);
assert.equal(pruned.keysToDelete.some((key) => key.startsWith('releases/latest')), false);

const protectedPrune = selectReleaseKeysToPrune(sampleKeys, { keepCount: 2, protectVersions: ['1.0.8'] });
assert.deepEqual(protectedPrune.keptVersions, ['1.0.11', '1.0.10', '1.0.8']);
assert.deepEqual(protectedPrune.prunedVersions, ['1.0.10-rc.1', '1.0.9']);

assert.deepEqual(selectReleaseKeysToPrune(sampleKeys, { keepCount: 0 }).keysToDelete, []);
assert.deepEqual(selectReleaseKeysToPrune(sampleKeys, { keepCount: 10 }).keysToDelete, []);

console.log('release manifest tests passed');
