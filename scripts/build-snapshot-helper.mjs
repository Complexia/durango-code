#!/usr/bin/env node
// Builds the macOS SnapShot helper (native/snapshot-helper/main.swift) into a
// universal arm64 + x86_64 binary at native/snapshot-helper/build/, which
// forge.config.js ships as an extra resource. Packaging runs this from a
// Forge hook; in development the app builds it on first use when swiftc is
// available (src/main/snapshot.js).
//
//   node scripts/build-snapshot-helper.mjs [--if-needed] [--host-only]
//
// --if-needed skips the build when the binary is newer than the source.
// --host-only builds just the current architecture (faster, for dev).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), '..');
export const snapshotHelperSource = path.join(root, 'native', 'snapshot-helper', 'main.swift');
const sources = [snapshotHelperSource, path.join(path.dirname(snapshotHelperSource), 'Companion.swift')];
export const snapshotHelperBuildDir = path.join(root, 'native', 'snapshot-helper', 'build');
export const snapshotHelperBinary = path.join(snapshotHelperBuildDir, 'durango-snapshot');
const minimumMacOS = '12.0';

const isFresh = () => {
  try {
    const binMtime = fs.statSync(snapshotHelperBinary).mtimeMs;
    const latestInputMtime = Math.max(
      ...sources.map((source) => fs.statSync(source).mtimeMs),
      fs.statSync(scriptPath).mtimeMs
    );
    return binMtime >= latestInputMtime;
  } catch {
    return false;
  }
};

const hasScreenCaptureKitFramework = () => {
  try {
    const sdkPath = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
    if (!sdkPath) return false;
    return fs.existsSync(
      path.join(sdkPath, 'System', 'Library', 'Frameworks', 'ScreenCaptureKit.framework')
    );
  } catch {
    return false;
  }
};

export const buildSnapshotHelper = ({ ifNeeded = false, hostOnly = false, log = console.log } = {}) => {
  if (process.platform !== 'darwin') throw new Error('The SnapShot helper only builds on macOS.');
  if (ifNeeded && isFresh()) return snapshotHelperBinary;
  fs.mkdirSync(snapshotHelperBuildDir, { recursive: true });
  const linkerFlags = hasScreenCaptureKitFramework()
    ? ['-Xlinker', '-weak_framework', '-Xlinker', 'ScreenCaptureKit']
    : [];
  const arches = hostOnly ? [process.arch === 'arm64' ? 'arm64' : 'x86_64'] : ['arm64', 'x86_64'];
  const slices = arches.map((arch) => {
    const output = path.join(snapshotHelperBuildDir, `durango-snapshot-${arch}`);
    log?.(`swiftc ${arch} → ${path.relative(root, output)}`);
    execFileSync(
      'xcrun',
      [
        'swiftc',
        '-O',
        '-target',
        `${arch}-apple-macos${minimumMacOS}`,
        ...linkerFlags,
        '-o',
        output,
        ...sources,
      ],
      { stdio: 'inherit' }
    );
    return output;
  });
  const staged = `${snapshotHelperBinary}.tmp`;
  if (slices.length === 1) fs.copyFileSync(slices[0], staged);
  else execFileSync('lipo', ['-create', '-output', staged, ...slices], { stdio: 'inherit' });
  fs.chmodSync(staged, 0o755);
  fs.renameSync(staged, snapshotHelperBinary);
  for (const slice of slices) fs.rmSync(slice, { force: true });
  log?.(`built ${path.relative(root, snapshotHelperBinary)}`);
  return snapshotHelperBinary;
};

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  buildSnapshotHelper({
    ifNeeded: process.argv.includes('--if-needed'),
    hostOnly: process.argv.includes('--host-only'),
  });
}
