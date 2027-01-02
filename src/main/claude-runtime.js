import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

// The Claude Code executable the Agent SDK drives. Durango Code uses the
// user's own `claude` when it is recent enough. Otherwise it downloads the
// build its SDK is pinned to, once, from the npm registry into
// <userData>/claude-runtime/<version>/. Shipping that copy inside the app made
// every update more than twice as large for people who never run it.
//
// Packaging writes the pinned version, URL and checksum of the target platform
// to claude-runtime.json (scripts/claude-runtime-manifest.cjs). Development
// runs have no such file: the SDK finds its executable in node_modules.

const execFileAsync = promisify(execFile);

export const CLAUDE_RUNTIME_MANIFEST = 'claude-runtime.json';
/** Give up when the download delivers nothing for this long. */
const STALL_TIMEOUT_MS = 60_000;

export const supportsClaudeSdkRuntime = (version) => {
  const match = String(version).trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 261)));
};

const validManifest = (value) =>
  typeof value?.version === 'string' &&
  /^\d+\.\d+\.\d+$/.test(value.version) &&
  typeof value.url === 'string' &&
  value.url.startsWith('https://') &&
  /^sha512-[A-Za-z0-9+/]+=*$/.test(value.integrity ?? '') &&
  /^claude(\.exe)?$/.test(value.executable ?? '')
    ? value
    : null;

export const readClaudeRuntimeManifest = async (appPath) => {
  try {
    return validManifest(JSON.parse(await fs.readFile(path.join(appPath, CLAUDE_RUNTIME_MANIFEST), 'utf8')));
  } catch {
    return null;
  }
};

// Windows' own tar: a Git for Windows tar earlier on PATH reads `C:\…` as a host.
const tarCommand = () =>
  process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

const extractExecutable = (archive, directory, executable) =>
  execFileAsync(tarCommand(), ['-xzf', archive, '-C', directory, `package/${executable}`], { windowsHide: true });

/**
 * @param directory  where runtimes are kept, one folder per version
 * @param getManifest  () => Promise<manifest | null>
 * @param isUsable  (binary) => Promise<boolean>, whether an executable runs and is recent enough
 */
export const createClaudeRuntime = ({
  directory,
  getManifest,
  isUsable,
  fetchImpl = fetch,
  extract = extractExecutable,
  stallTimeoutMs = STALL_TIMEOUT_MS,
}) => {
  let downloading = null;
  let progress = null;
  const listeners = new Set();
  const report = (next) => {
    progress = next;
    for (const listener of listeners) {
      try {
        listener(next);
      } catch {
        // A closed window must not break the download.
      }
    }
  };

  const installedVersions = async () => {
    const names = await fs.readdir(directory).catch(() => []);
    return names
      .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  };

  /** A runtime downloaded earlier that still works, newest first, or null. */
  const installed = async () => {
    const executable = process.platform === 'win32' ? 'claude.exe' : 'claude';
    for (const version of await installedVersions()) {
      const binary = path.join(directory, version, executable);
      if (await isUsable(binary)) return binary;
    }
    return null;
  };

  const download = async (manifest) => {
    await fs.mkdir(directory, { recursive: true });
    // Same volume as the destination, so the last step is one rename.
    const staging = await fs.mkdtemp(path.join(directory, 'download-'));
    const abort = new AbortController();
    let stallTimer = null;
    const progressed = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => abort.abort(new Error('The download stopped responding.')), stallTimeoutMs);
    };
    try {
      progressed();
      const response = await fetchImpl(manifest.url, { signal: abort.signal });
      if (!response.ok || !response.body) throw new Error(`The download failed (HTTP ${response.status}).`);
      const total = Number(response.headers.get('content-length')) || null;
      const hash = crypto.createHash('sha512');
      let received = 0;
      report({ received, total });
      const archive = path.join(staging, 'claude.tgz');
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, _encoding, done) {
            progressed();
            hash.update(chunk);
            received += chunk.length;
            report({ received, total });
            done(null, chunk);
          },
        }),
        createWriteStream(archive),
        { signal: abort.signal }
      );
      clearTimeout(stallTimer);
      if (`sha512-${hash.digest('base64')}` !== manifest.integrity) {
        throw new Error('The download did not match its checksum.');
      }
      await extract(archive, staging, manifest.executable);
      const unpacked = path.join(staging, 'package');
      if (process.platform !== 'win32') await fs.chmod(path.join(unpacked, manifest.executable), 0o755);
      const target = path.join(directory, manifest.version);
      await fs.rm(target, { recursive: true, force: true });
      await fs.rename(unpacked, target);
      const binary = path.join(target, manifest.executable);
      if (!(await isUsable(binary))) throw new Error('The downloaded copy does not run on this computer.');
      // Older copies: one still running on Windows can't be removed, and goes next time.
      for (const version of await installedVersions()) {
        if (version !== manifest.version) {
          await fs.rm(path.join(directory, version), { recursive: true, force: true }).catch(() => {});
        }
      }
      return binary;
    } catch (error) {
      throw abort.signal.aborted ? (abort.signal.reason ?? error) : error;
    } finally {
      clearTimeout(stallTimer);
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  };

  /**
   * The runtime's path, downloading it first if needed (callers share one
   * download), or null when this build has no manifest. `onProgress` gets
   * { received, total } in bytes while a download runs.
   */
  const ensure = async ({ onProgress } = {}) => {
    if (onProgress) {
      listeners.add(onProgress);
      if (progress) onProgress(progress);
    }
    try {
      downloading ??= (async () => {
        try {
          const existing = await installed();
          if (existing) return existing;
          const manifest = await getManifest();
          return manifest ? await download(manifest) : null;
        } finally {
          downloading = null;
          progress = null;
        }
      })();
      return await downloading;
    } finally {
      if (onProgress) listeners.delete(onProgress);
    }
  };

  return { installed, ensure };
};
