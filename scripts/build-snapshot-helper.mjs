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
import { createHash } from 'node:crypto';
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

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// Builds share output paths, so only one runs at a time. A lock whose process is gone is taken over.
const withBuildLock = (work) => {
  const lock = path.join(snapshotHelperBuildDir, '.lock');
  const mine = `${lock}.${process.pid}`;
  fs.mkdirSync(snapshotHelperBuildDir, { recursive: true });
  fs.writeFileSync(mine, String(process.pid));
  try {
    for (;;) {
      try {
        // A link appears with its content, so a lock is never seen without its owner.
        fs.linkSync(mine, lock);
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      let owner = null;
      try {
        owner = Number(fs.readFileSync(lock, 'utf8'));
      } catch {
        continue; // just released
      }
      if (isRunning(owner)) pause(100);
      else fs.rmSync(lock, { force: true });
    }
    try {
      return work();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  } finally {
    fs.rmSync(mine, { force: true });
  }
};

// Verification cleans the build directory between runs but keeps node_modules, so unchanged sources
// reuse the last host-only build instead of compiling for up to a minute.
const cachedHostBuild = () => {
  const modules = path.join(root, 'node_modules');
  if (!fs.existsSync(modules)) return null;
  const hash = createHash('sha256').update(process.arch);
  for (const file of [...sources, scriptPath]) hash.update('\0').update(fs.readFileSync(file));
  return path.join(modules, '.cache', 'durango-snapshot', hash.digest('hex').slice(0, 32));
};

const install = (from) => {
  const staged = `${snapshotHelperBinary}.tmp`;
  fs.copyFileSync(from, staged);
  fs.chmodSync(staged, 0o755);
  fs.renameSync(staged, snapshotHelperBinary);
  const now = new Date();
  fs.utimesSync(snapshotHelperBinary, now, now);
};

export const buildSnapshotHelper = (options = {}) => {
  if (process.platform !== 'darwin') throw new Error('The SnapShot helper only builds on macOS.');
  if (options.ifNeeded && isFresh()) return snapshotHelperBinary;
  return withBuildLock(() => {
    // Another process may have built it while this one waited.
    if (options.ifNeeded && isFresh()) return snapshotHelperBinary;
    const cached = options.ifNeeded && options.hostOnly ? cachedHostBuild() : null;
    if (cached && fs.existsSync(cached)) {
      install(cached);
      return snapshotHelperBinary;
    }
    compile(options);
    if (cached) {
      fs.mkdirSync(path.dirname(cached), { recursive: true });
      fs.copyFileSync(snapshotHelperBinary, `${cached}.tmp`);
      fs.renameSync(`${cached}.tmp`, cached);
    }
    return snapshotHelperBinary;
  });
};

const compile = ({ hostOnly = false, log = console.log }) => {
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
};

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  buildSnapshotHelper({
    ifNeeded: process.argv.includes('--if-needed'),
    hostOnly: process.argv.includes('--host-only'),
  });
}
