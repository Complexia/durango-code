// R2 layout for Durango Code releases. Every build writes only keys scoped to
// its own platform and architecture, so the macOS release built on a Mac and
// the Windows/Linux releases built in GitHub Actions never overwrite each
// other, even when they publish at the same time:
//
//   releases/v<version>/<os>/<arch>/<artifact>        immutable artifacts
//   releases/v<version>/<os>/<arch>/manifest.json     that build's manifest
//   releases/latest/<os>-<arch>.json                  newest stable build per platform
//   releases/latest.json                              legacy, macOS only (see below)
//
// durango.sh (/api/download and /api/update) reads the per-platform
// pointers. releases/latest.json keeps its old macOS-only shape for readers
// that predate the pointers.

import path from 'node:path';

export const productName = 'Durango Code';
export const artifactBaseName = 'Durango-Code';
export const legacyLatestKey = 'releases/latest.json';
export const defaultRetainedReleases = 10;

const osNames = { darwin: 'macos', win32: 'windows', linux: 'linux' };

// `download` is the file the website hands out by default; `updates` are the
// files electron-updater installs from that OS's feed (latest-mac.yml,
// latest.yml, latest-linux.yml). On Linux each install picks its own package
// type: .deb installs the .deb, Arch installs the .pacman.
export const platformFormats = {
  macos: { download: 'dmg', updates: ['zip'] },
  windows: { download: 'exe', updates: ['exe'] },
  linux: { download: 'deb', updates: ['deb', 'pacman'] },
};

const contentTypes = {
  zip: 'application/zip',
  dmg: 'application/x-apple-diskimage',
  exe: 'application/vnd.microsoft.portable-executable',
  deb: 'application/vnd.debian.binary-package',
  // An Arch Linux package (zstd tar), named as electron-updater expects.
  pacman: 'application/octet-stream',
};

export const releaseOsName = (platform) => {
  const osName = osNames[platform];
  if (!osName) throw new Error(`Unsupported release platform "${platform}"`);
  return osName;
};

export const isReleaseVersion = (version) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);

// Prereleases (1.2.3-rc.1) are uploaded but never become the latest
// download or update, so a release can be tried end to end without users
// receiving it.
export const isPrereleaseVersion = (version) => version.includes('-');

export const releaseTag = (version) => `v${version}`;

export const artifactFormat = (filePath) => path.extname(filePath).slice(1).toLowerCase();

export const isReleaseArtifact = (filePath) => Object.hasOwn(contentTypes, artifactFormat(filePath));

export const contentTypeFor = (format) => contentTypes[format] ?? 'application/octet-stream';

export const releaseArtifactLocation = ({ version, osName, arch, format }) => {
  const fileName = `${artifactBaseName}-${version}-${osName}-${arch}.${format}`;
  return { fileName, key: `releases/v${version}/${osName}/${arch}/${fileName}` };
};

export const platformManifestKey = ({ version, osName, arch }) => `releases/v${version}/${osName}/${arch}/manifest.json`;

export const platformLatestKey = ({ osName, arch }) => `releases/latest/${osName}-${arch}.json`;

// Each format appears once per build. Two candidates for the same format
// (for example a stale installer left in out/make) would make it ambiguous
// which file users receive, so refuse instead of picking one.
export const selectPlatformArtifacts = (osName, artifactPaths) => {
  const formats = platformFormats[osName];
  const byFormat = new Map();
  for (const artifactPath of artifactPaths) {
    const format = artifactFormat(artifactPath);
    if (!isReleaseArtifact(artifactPath)) continue;
    if (byFormat.has(format)) {
      throw new Error(`Found more than one .${format} artifact: ${byFormat.get(format)} and ${artifactPath}`);
    }
    byFormat.set(format, artifactPath);
  }
  for (const required of new Set([formats.download, ...formats.updates])) {
    if (!byFormat.has(required)) throw new Error(`${osName} release did not produce a .${required} artifact`);
  }
  return byFormat;
};

// Publish a usable download and feed before starting Docker. An Arch build
// or upload failure must still fail CI so the missing package can be retried.
export async function publishLinuxPackages({ artifactPaths, upload, publish, buildPacman }) {
  const debs = artifactPaths.filter((file) => artifactFormat(file) === 'deb');
  if (debs.length !== 1) throw new Error(`Expected one Linux .deb, found ${debs.length}`);
  await upload('deb', debs[0]);
  await publish({ pendingArch: true });
  const pacman = await buildPacman(debs[0]);
  await upload('pacman', pacman);
  await publish();
}

export const buildPlatformManifest = ({ version, osName, arch, releasedAt, artifacts, signed, releaseNotes = [] }) => {
  const formats = platformFormats[osName];
  const updates = formats.updates.filter((format) => artifacts.some((artifact) => artifact.format === format));
  return {
    product: productName,
    version,
    channel: isPrereleaseVersion(version) ? 'prerelease' : 'stable',
    releasedAt,
    platform: osName,
    arch,
    signed,
    notarized: osName === 'macos' && signed,
    download: formats.download,
    // `update` is the first update format, for readers that predate
    // `updates`.
    update: updates[0],
    updates,
    // One line per change (scripts/release-notes.mjs); the update feed passes
    // them to electron-updater as `releaseNotes`.
    releaseNotes,
    artifacts: Object.fromEntries(artifacts.map((artifact) => [artifact.format, artifact])),
  };
};

// The pre-pointer manifest shape: `downloads.macos.<arch>` (DMG) and
// `updates.macos.<arch>` (ZIP).
export const buildLegacyMacManifest = (manifest) => {
  if (manifest.platform !== 'macos') throw new Error('The legacy latest.json only describes macOS releases');
  const legacyArtifact = (format, kind) => ({ kind, ...manifest.artifacts[format] });
  const download = legacyArtifact(manifest.download, 'installer');
  const update = legacyArtifact(manifest.update, 'update');
  return {
    product: manifest.product,
    version: manifest.version,
    channel: manifest.channel,
    releasedAt: manifest.releasedAt,
    signed: manifest.signed,
    notarized: manifest.notarized,
    unsigned: !manifest.signed,
    downloads: { macos: { [manifest.arch]: download } },
    updates: { macos: { [manifest.arch]: update } },
    artifacts: [download, update],
  };
};

export const releaseVersionFromKey = (key) => {
  if (typeof key !== 'string' || !key.startsWith('releases/v')) return null;
  const slash = key.indexOf('/', 'releases/v'.length);
  if (slash === -1) return null;
  const version = key.slice('releases/v'.length, slash);
  return isReleaseVersion(version) ? version : null;
};

const parseVersionParts = (version) => {
  const dash = version.indexOf('-');
  const core = dash === -1 ? version : version.slice(0, dash);
  const prerelease = dash === -1 ? null : version.slice(dash + 1);
  const [major, minor, patch] = core.split('.').map(Number);
  return { major, minor, patch, prerelease };
};

export const compareReleaseVersionsDesc = (a, b) => {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (pb.major !== pa.major) return pb.major - pa.major;
  if (pb.minor !== pa.minor) return pb.minor - pa.minor;
  if (pb.patch !== pa.patch) return pb.patch - pa.patch;
  if (pa.prerelease === null && pb.prerelease !== null) return -1;
  if (pa.prerelease !== null && pb.prerelease === null) return 1;
  if (pa.prerelease === null && pb.prerelease === null) return 0;
  return pb.prerelease.localeCompare(pa.prerelease, 'en', { numeric: true });
};

// Choose old versioned release objects to remove while preserving the newest
// `keepCount` versions, any explicitly protected versions (such as the release
// currently being published), and all non-versioned keys (`releases/latest/*`).
export const selectReleaseKeysToPrune = (
  keys,
  { keepCount = defaultRetainedReleases, protectVersions = [] } = {},
) => {
  if (!Number.isInteger(keepCount) || keepCount <= 0) {
    return { keptVersions: [], prunedVersions: [], keysToDelete: [] };
  }
  const byVersion = new Map();
  for (const key of keys) {
    const version = releaseVersionFromKey(key);
    if (!version) continue;
    const list = byVersion.get(version) ?? [];
    list.push(key);
    byVersion.set(version, list);
  }
  const sorted = [...byVersion.keys()].sort(compareReleaseVersionsDesc);
  const keepSet = new Set(sorted.slice(0, keepCount));
  for (const version of protectVersions) {
    if (byVersion.has(version)) keepSet.add(version);
  }
  const keptVersions = sorted.filter((version) => keepSet.has(version));
  const prunedVersions = sorted.filter((version) => !keepSet.has(version));
  const keysToDelete = prunedVersions.flatMap((version) => byVersion.get(version));
  return { keptVersions, prunedVersions, keysToDelete };
};
