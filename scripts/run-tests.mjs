#!/usr/bin/env node
// Unified parallel test runner for Durango Code's package.json `test:*` scripts.
// Pure Node ESM, zero external dependencies. Works under both `node` and `bun run`.
//
// Usage:
//   node scripts/run-tests.mjs [--unit | --electron | --all | --changed]
//                              [--filter <substr>] [--concurrency <N>] [--list]

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CODE_DIR = path.resolve(__dirname, '..');
const PACKAGE_JSON_PATH = path.join(CODE_DIR, 'package.json');

const META_SCRIPTS = new Set(['test:unit', 'test:electron', 'test:changed', 'test:all']);

// Files whose edits are usually manifest/docs/lockfile changes rather than module code.
const IGNORED_CHANGED_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  '.gitignore',
]);

// Generic basenames that appear in prose/comments everywhere; for these we require
// a relative path or explicit filename-with-extension match rather than bare stem matching.
const GENERIC_STEMS = new Set([
  'index',
  'main',
  'app',
  'store',
  'types',
  'utils',
  'util',
  'preload',
  'renderer',
  'styles',
  'style',
  'config',
  'constants',
  'helpers',
  'helper',
  'client',
  'server',
  'common',
  'shared',
  'state',
  'model',
  'models',
  'test',
  'tests',
  'run-tests',
]);

function parseArgs(argv) {
  const opts = {
    unit: false,
    electron: false,
    all: false,
    changed: false,
    list: false,
    filter: null,
    concurrency: null,
    timeoutMs: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--unit') {
      opts.unit = true;
    } else if (arg === '--electron') {
      opts.electron = true;
    } else if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--changed') {
      opts.changed = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--filter' || arg === '-f') {
      opts.filter = argv[++i] ?? '';
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length);
    } else if (arg === '--concurrency' || arg === '-c') {
      const raw = argv[++i];
      opts.concurrency = parsePositiveInt(raw, '--concurrency');
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = parsePositiveInt(arg.slice('--concurrency='.length), '--concurrency');
    } else if (arg === '--timeout') {
      const raw = argv[++i];
      opts.timeoutMs = parsePositiveInt(raw, '--timeout') * 1000;
    } else if (arg.startsWith('--timeout=')) {
      opts.timeoutMs = parsePositiveInt(arg.slice('--timeout='.length), '--timeout') * 1000;
    } else {
      console.error(`Unknown argument: ${arg}`);
      printUsage();
      process.exit(2);
    }
  }

  return opts;
}

function parsePositiveInt(raw, flag) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) {
    console.error(`Invalid value for ${flag}: ${raw}`);
    process.exit(2);
  }
  return n;
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/run-tests.mjs [options]',
      '',
      'Options:',
      '  --unit              Run unit tests (default)',
      '  --electron          Run Electron tests',
      '  --all               Run both unit and Electron tests',
      '  --changed           Run only tests matching git-changed files',
      '  --filter <substr>   Run only test scripts whose name contains <substr>',
      '  --concurrency <N>   Max parallel workers (default: min(8, CPUs) for unit, 2 for electron)',
      '  --timeout <sec>     Per-script timeout in seconds (default: 120 unit, 240 electron)',
      '  --list              List classified/selected scripts without running them',
      '  -h, --help          Show this help',
    ].join('\n')
  );
}

function isElectronCommand(cmd) {
  return /\brun-electron-test\.mjs\b/.test(cmd) || /(^|&&|\|\||;)\s*electron\b/.test(cmd);
}

function extractScriptFiles(cmd) {
  const files = new Set();
  const re = /\bscripts\/[A-Za-z0-9._/-]+\.(?:m?js|cjs|tsx?|jsx?)\b/g;
  for (const match of cmd.matchAll(re)) {
    files.add(match[0]);
  }
  return [...files];
}

function loadTestScripts() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  const scripts = pkg.scripts ?? {};
  const entries = [];

  for (const [name, cmd] of Object.entries(scripts)) {
    if (!name.startsWith('test:')) continue;
    if (META_SCRIPTS.has(name)) continue;
    if (/\brun-tests\.mjs\b/.test(cmd)) continue;

    const kind = isElectronCommand(cmd) ? 'electron' : 'unit';
    const scriptFiles = extractScriptFiles(cmd);
    entries.push({ name, cmd, kind, scriptFiles });
  }

  return entries;
}

function runGit(args) {
  const res = spawnSync('git', args, {
    cwd: CODE_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout;
}

function getChangedFiles() {
  const files = new Set();

  // Prefer merge-base with origin/main; fall back to HEAD.
  let baseRef = runGit(['merge-base', 'HEAD', 'origin/main'])?.trim() || null;
  if (!baseRef) {
    baseRef = runGit(['rev-parse', '--verify', 'HEAD'])?.trim() || null;
  }

  if (baseRef) {
    // `--relative` scopes to CODE_DIR and strips any monorepo prefix automatically.
    const diffOut = runGit(['diff', '--name-only', '--relative', baseRef]);
    if (diffOut) {
      for (const line of diffOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  } else {
    const stagedOut = runGit(['diff', '--cached', '--name-only', '--relative']);
    if (stagedOut) {
      for (const line of stagedOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }

  // Untracked non-ignored files under CODE_DIR.
  const untrackedOut = runGit(['ls-files', '--others', '--exclude-standard']);
  if (untrackedOut) {
    for (const line of untrackedOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) files.add(trimmed);
    }
  }

  return [...files].sort();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toKebabCase(str) {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s.]+/g, '-')
    .toLowerCase();
}

function buildChangedMatcher(changedFiles) {
  const directFiles = new Set();
  const matchSpecs = [];

  for (const rawFile of changedFiles) {
    const relPath = rawFile.replace(/\\/g, '/').replace(/^\.\//, '');
    directFiles.add(relPath);

    const base = path.posix.basename(relPath);
    const ext = path.posix.extname(base).toLowerCase();

    if (IGNORED_CHANGED_BASENAMES.has(base)) continue;
    if (ext === '.md' || ext === '.txt' || ext === '.lock') continue;

    const noExt = ext ? relPath.slice(0, -ext.length) : relPath;
    let stem = ext ? base.slice(0, -ext.length) : base;
    let effectiveNoExt = noExt;

    if (stem === 'index') {
      const parent = path.posix.dirname(noExt);
      if (parent && parent !== '.') {
        effectiveNoExt = parent;
        stem = path.posix.basename(parent);
      }
    }

    const kebabStem = toKebabCase(stem);
    const isGeneric = stem.length < 4 || GENERIC_STEMS.has(stem.toLowerCase()) || GENERIC_STEMS.has(kebabStem);

    // Path-based regexes match relative imports like '../src/app/ConfirmDialog' or './release-git.mjs'.
    const pathCandidates = new Set([effectiveNoExt]);
    if (effectiveNoExt.startsWith('src/')) {
      pathCandidates.add(effectiveNoExt.slice('src/'.length));
    } else if (effectiveNoExt.startsWith('scripts/')) {
      pathCandidates.add(effectiveNoExt.slice('scripts/'.length));
    }

    const pathRegexes = [...pathCandidates]
      .filter((p) => p.length >= 4 && !GENERIC_STEMS.has(p.toLowerCase()))
      .map(
        (p) =>
          new RegExp(
            `(?:^|[/'"\`\\s.\\\\])${escapeRegExp(p)}(?:\\.(?:m?js|cjs|tsx?|jsx?|css|json))?(?=['"\`\\s?#),;]|$)`,
            'i'
          )
      );

    // Explicit filename with extension (catches `path.join(root, 'src', 'store.ts')`).
    const exactFileRegex =
      base.length >= 4 && ext
        ? new RegExp(`(?:^|[/'"\`\\s\\\\])${escapeRegExp(base)}(?=['"\`\\s?#),;]|$)`)
        : null;

    // Bare stem match for non-generic module names (catches `path.join(..., 'agent-models')` or identifiers).
    const stemRegex = !isGeneric
      ? new RegExp(
          `(?:^|[/'"\`\\s.\\\\])${escapeRegExp(stem)}(?:\\.(?:m?js|cjs|tsx?|jsx?|css|json))?(?=['"\`\\s?#),;]|$)`
        )
      : null;

    const nameRegex =
      !isGeneric && kebabStem.length >= 4
        ? new RegExp(`(?:^|-)${escapeRegExp(kebabStem)}(?:-|$)`)
        : null;

    matchSpecs.push({
      relPath,
      kebabStem,
      isGeneric,
      pathRegexes,
      exactFileRegex,
      stemRegex,
      nameRegex,
    });
  }

  return function matchesEntry(entry) {
    // 1. Directly edited test script (or runner script referenced in package.json command).
    for (const sf of entry.scriptFiles) {
      if (directFiles.has(sf)) return true;
    }

    if (matchSpecs.length === 0) return false;

    const scriptKey = entry.name.slice('test:'.length).toLowerCase();

    // 2. Script name match against changed file stems.
    for (const spec of matchSpecs) {
      if (spec.nameRegex && spec.nameRegex.test(scriptKey)) {
        return true;
      }
      if (
        !spec.isGeneric &&
        scriptKey.length >= 5 &&
        new RegExp(`(?:^|-)${escapeRegExp(scriptKey)}(?:-|$)`).test(spec.kebabStem)
      ) {
        return true;
      }
    }

    // 3. Test script source imports/references the changed file path or stem.
    let sourceText = '';
    for (const sf of entry.scriptFiles) {
      if (sf === 'scripts/run-electron-test.mjs') continue;
      const abs = path.join(CODE_DIR, sf);
      try {
        sourceText += '\n' + fs.readFileSync(abs, 'utf8');
      } catch {
        // Ignore unreadable/missing script file.
      }
    }

    if (!sourceText) return false;

    for (const spec of matchSpecs) {
      if (spec.pathRegexes.some((re) => re.test(sourceText))) return true;
      if (spec.exactFileRegex && spec.exactFileRegex.test(sourceText)) return true;
      if (spec.stemRegex && spec.stemRegex.test(sourceText)) return true;
    }

    return false;
  };
}

function formatDuration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function buildChildEnv() {
  const binDir = path.join(CODE_DIR, 'node_modules', '.bin');
  const existingPath = process.env.PATH ?? '';
  const pathSep = process.platform === 'win32' ? ';' : ':';
  const parts = existingPath.split(pathSep).filter(Boolean);
  const nextPath = parts.includes(binDir) ? existingPath : [binDir, ...parts].join(pathSep);
  return { ...process.env, PATH: nextPath };
}

function runSingleTest(entry, env, timeoutMs, activeChildren) {
  return new Promise((resolve) => {
    const start = performance.now();
    const chunks = [];
    let timedOut = false;

    const child = spawn(entry.cmd, {
      cwd: CODE_DIR,
      shell: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    activeChildren.add(child);

    const onData = (chunk) => {
      chunks.push(chunk);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    const killChild = () => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Process already exited.
      }
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : null;

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      activeChildren.delete(child);
      const durationMs = performance.now() - start;
      resolve({
        entry,
        ok: false,
        code: -1,
        timedOut,
        durationMs,
        output: Buffer.concat(chunks).toString('utf8') + `\nSpawn error: ${err.message}\n`,
      });
    });

    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      activeChildren.delete(child);
      const durationMs = performance.now() - start;
      const output = Buffer.concat(chunks).toString('utf8');
      resolve({
        entry,
        ok: !timedOut && code === 0,
        code: code ?? (signal ? 1 : -1),
        signal,
        timedOut,
        durationMs,
        output,
      });
    });
  });
}

async function runPool(entries, opts) {
  const cpuCount = Math.max(1, os.cpus().length);
  const hasOnlyElectron = entries.length > 0 && entries.every((e) => e.kind === 'electron');
  const maxConcurrency =
    opts.concurrency ?? (hasOnlyElectron ? Math.min(2, cpuCount) : Math.min(8, cpuCount));
  const maxElectronConcurrency = opts.concurrency ?? Math.min(2, cpuCount);

  const env = buildChildEnv();
  const activeChildren = new Set();

  const cleanupChildren = () => {
    for (const child of activeChildren) {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // Already gone.
      }
    }
  };

  const onSignal = (sig) => {
    cleanupChildren();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Schedule heavier scripts first (LPT heuristic by script file size) so long tests
  // start at t=0 rather than tail-stalling the pool, while capping concurrent Electron runs.
  const scriptWeight = (entry) => {
    let bytes = 0;
    for (const sf of entry.scriptFiles) {
      if (sf === 'scripts/run-electron-test.mjs') continue;
      try {
        bytes += fs.statSync(path.join(CODE_DIR, sf)).size;
      } catch {
        // Ignore missing file.
      }
    }
    return bytes;
  };
  const queue = [...entries].sort((a, b) => scriptWeight(b) - scriptWeight(a));
  const results = [];
  let runningTotal = 0;
  let runningElectron = 0;

  await new Promise((resolveDone) => {
    const pump = () => {
      if (queue.length === 0 && runningTotal === 0) {
        resolveDone();
        return;
      }

      while (runningTotal < maxConcurrency && queue.length > 0) {
        const nextIdx = queue.findIndex(
          (item) => item.kind !== 'electron' || runningElectron < maxElectronConcurrency
        );
        if (nextIdx === -1) break;

        const [entry] = queue.splice(nextIdx, 1);
        runningTotal++;
        if (entry.kind === 'electron') runningElectron++;

        const timeoutMs = opts.timeoutMs ?? (entry.kind === 'electron' ? 240_000 : 120_000);
        runSingleTest(entry, env, timeoutMs, activeChildren).then((res) => {
          results.push(res);
          runningTotal--;
          if (entry.kind === 'electron') runningElectron--;
          pump();
        });
      }
    };

    pump();
  });

  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  return { results, maxConcurrency };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const allEntries = loadTestScripts();
  const unitEntries = allEntries.filter((e) => e.kind === 'unit');
  const electronEntries = allEntries.filter((e) => e.kind === 'electron');

  // Determine mode.
  const explicitKind = opts.unit || opts.electron || opts.all;
  let selected;
  let modeLabel;

  if (opts.changed) {
    const changedFiles = getChangedFiles();
    const basePool =
      opts.unit && !opts.electron
        ? unitEntries
        : opts.electron && !opts.unit
          ? electronEntries
          : allEntries;
    const matches = buildChangedMatcher(changedFiles);
    selected = basePool.filter(matches);
    modeLabel = 'changed';

    if (opts.filter) {
      const needle = opts.filter.toLowerCase();
      selected = selected.filter((e) => e.name.toLowerCase().includes(needle));
    }

    if (selected.length === 0) {
      console.log(
        `No test scripts matched ${changedFiles.length} changed file${changedFiles.length === 1 ? '' : 's'}.`
      );
      return;
    }

    console.log(
      `Matched ${selected.length} test script${selected.length === 1 ? '' : 's'} for ${changedFiles.length} changed file${changedFiles.length === 1 ? '' : 's'}: ${selected.map((e) => e.name).join(', ')}`
    );
  } else if (opts.all || (opts.unit && opts.electron) || (opts.list && !explicitKind)) {
    selected = allEntries;
    modeLabel = 'all';
  } else if (opts.electron) {
    selected = electronEntries;
    modeLabel = 'electron';
  } else {
    selected = unitEntries;
    modeLabel = 'unit';
  }

  if (!opts.changed && opts.filter) {
    const needle = opts.filter.toLowerCase();
    selected = selected.filter((e) => e.name.toLowerCase().includes(needle));
  }

  if (opts.list) {
    console.log(
      `Classified ${allEntries.length} test scripts: ${unitEntries.length} unit, ${electronEntries.length} electron`
    );
    const showKinds =
      opts.changed || opts.all || (opts.unit && opts.electron) || !explicitKind
        ? ['unit', 'electron']
        : opts.electron
          ? ['electron']
          : ['unit'];

    for (const kind of showKinds) {
      const list = selected.filter((e) => e.kind === kind);
      if (list.length === 0) continue;
      console.log(`\n[${kind}] (${list.length})`);
      for (const entry of list) {
        console.log(`  ${entry.name}`);
      }
    }
    return;
  }

  if (selected.length === 0) {
    console.log(`No ${modeLabel} test scripts matched${opts.filter ? ` filter "${opts.filter}"` : ''}.`);
    return;
  }

  const wallStart = performance.now();
  const { results, maxConcurrency } = await runPool(selected, opts);
  const wallMs = performance.now() - wallStart;

  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;

  if (failed.length > 0) {
    for (const f of failed) {
      const reason = f.timedOut
        ? 'TIMED OUT'
        : f.signal
          ? `signal ${f.signal}`
          : `exit ${f.code}`;
      console.error(`\n--- FAIL ${f.entry.name} (${reason}, ${formatDuration(f.durationMs)}) ---`);
      console.error(`$ ${f.entry.cmd}`);
      const trimmed = f.output.trimEnd();
      if (trimmed) console.error(trimmed);
    }
    console.error('');
  }

  const slowest = [...results]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5)
    .map((r) => `${r.entry.name} (${formatDuration(r.durationMs)})`)
    .join(', ');

  const statusTag = failed.length === 0 ? 'PASS' : 'FAIL';
  console.log(
    `${statusTag} ${passed}/${results.length} ${modeLabel} tests (${failed.length} failed) in ${formatDuration(wallMs)} [concurrency=${maxConcurrency}]`
  );
  if (slowest) {
    console.log(`Slowest ${Math.min(5, results.length)}: ${slowest}`);
  }

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
