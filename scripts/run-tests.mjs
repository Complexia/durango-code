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
  '.oxlintrc.json',
  '.gitignore',
]);

// Extensions probed when resolving local import/require specifiers.
const RESOLVE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.d.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
];

const GRAPH_IGNORED_DIRS = new Set(['node_modules', '.vite', 'out', 'dist', '.git', 'tmp', 'native']);

function indexWorkspaceFiles() {
  const files = new Set();
  const stack = [CODE_DIR];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!GRAPH_IGNORED_DIRS.has(entry.name)) stack.push(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const rel = path.relative(CODE_DIR, path.join(dir, entry.name)).replace(/\\/g, '/');
        files.add(rel);
      }
    }
  }
  return files;
}

function createImportGraph() {
  const fileIndex = indexWorkspaceFiles();
  // relPath -> { imports: Set<string>, reads: Set<string> }
  const edgeCache = new Map();

  const resolveLocal = (fromRel, spec) => {
    if (!spec || !spec.startsWith('.')) return [];
    const fromDir = path.posix.dirname(fromRel);
    const base = path.posix.normalize(path.posix.join(fromDir, spec));
    if (base.startsWith('..')) return [];

    const matches = [];
    for (const ext of RESOLVE_EXTENSIONS) {
      const candidate = base + ext;
      if (fileIndex.has(candidate)) matches.push(candidate);
    }

    // TypeScript ESM allows importing `.js`/`.mjs`/`.cjs` that resolve to `.ts`/`.tsx`/`.d.ts`
    // (or pairing a `.js` file with a sibling `.d.ts` declaration file).
    const jsExtMatch = /\.(?:m?js|cjs)$/.exec(base);
    if (jsExtMatch) {
      const stem = base.slice(0, -jsExtMatch[0].length);
      for (const ext of ['.ts', '.tsx', '.d.ts']) {
        const candidate = stem + ext;
        if (fileIndex.has(candidate)) matches.push(candidate);
      }
    } else if (!/\.[a-z0-9]+$/i.test(base) && fileIndex.has(`${base}.js`) && fileIndex.has(`${base}.d.ts`)) {
      matches.push(`${base}.d.ts`);
    }

    return [...new Set(matches)];
  };

  const scanFile = (relPath) => {
    const cached = edgeCache.get(relPath);
    if (cached) return cached;

    const result = { imports: new Set(), reads: new Set() };
    edgeCache.set(relPath, result);

    if (!/\.(?:[cm]?js|tsx?|jsx?|d\.ts)$/.test(relPath)) return result;

    let text = '';
    try {
      text = fs.readFileSync(path.join(CODE_DIR, relPath), 'utf8');
    } catch {
      return result;
    }

    // Linear-time patterns for static imports, re-exports, dynamic import(), and require().
    const importPatterns = [
      /\bfrom\s*['"](\.[^"'\r\n]+)['"]/g,
      /^[ \t]*import\s*['"](\.[^"'\r\n]+)['"]/gm,
      /\bimport\(\s*['"](\.[^"'\r\n]+)['"]\s*\)/g,
      /\brequire\(\s*['"](\.[^"'\r\n]+)['"]\s*\)/g,
    ];
    for (const re of importPatterns) {
      for (const match of text.matchAll(re)) {
        for (const target of resolveLocal(relPath, match[1])) {
          result.imports.add(target);
        }
      }
    }

    // Direct file references read as text/assets (e.g., `new URL('../src/main.js', import.meta.url)`
    // or `path.join(rootDir, 'src', 'preload.ts')`). Tracked as leaf dependencies so source-reading
    // tests re-run when that file changes without falsely pulling in all of its transitive imports.
    const urlPattern = /new\s+URL\(\s*['"](\.[^"'\r\n]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
    for (const match of text.matchAll(urlPattern)) {
      for (const target of resolveLocal(relPath, match[1])) {
        result.reads.add(target);
      }
    }

    if (relPath.startsWith('scripts/')) {
      const pathJoinPattern = /path\.join\(([^)\r\n]+)\)/g;
      for (const match of text.matchAll(pathJoinPattern)) {
        const parts = [...match[1].matchAll(/['"]([^"']+)['"]/g)].map((m) => m[1]);
        if (parts.length === 0) continue;
        const first = parts[0];
        if (
          first === 'src' ||
          first === 'scripts' ||
          first === 'assets' ||
          first === 'packaging' ||
          first.endsWith('.js') ||
          first.endsWith('.cjs') ||
          first.endsWith('.mjs') ||
          first.endsWith('.ts') ||
          first.endsWith('.tsx') ||
          first.endsWith('.html')
        ) {
          for (const target of resolveLocal('package.json', `./${parts.join('/')}`)) {
            result.reads.add(target);
          }
        }
      }
    }

    return result;
  };

  const getTestDependencies = (scriptFiles) => {
    const deps = new Set();
    const stack = [];
    for (const sf of scriptFiles) {
      deps.add(sf);
      if (sf !== 'scripts/run-electron-test.mjs') stack.push(sf);
    }

    while (stack.length > 0) {
      const current = stack.pop();
      const { imports, reads } = scanFile(current);
      for (const target of reads) {
        deps.add(target);
      }
      for (const target of imports) {
        if (!deps.has(target)) {
          deps.add(target);
          stack.push(target);
        }
      }
    }

    return deps;
  };

  return { getTestDependencies };
}

function parseArgs(argv) {
  const opts = {
    unit: false,
    electron: false,
    all: false,
    changed: false,
    changedFilesOverride: null,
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
    } else if (arg === '--files') {
      const raw = argv[++i] ?? '';
      opts.changedFilesOverride = [...(opts.changedFilesOverride ?? []), ...raw.split(',').filter(Boolean)];
    } else if (arg.startsWith('--files=')) {
      const raw = arg.slice('--files='.length);
      opts.changedFilesOverride = [...(opts.changedFilesOverride ?? []), ...raw.split(',').filter(Boolean)];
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
      '  --files <a,b,...>   Override changed files list (used with --changed)',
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

// Fallback test mapping for top-level UI/config hubs that are mounted lazily
// or read by the app shell rather than imported directly by unit tests.
const HUB_FALLBACK_TESTS = new Map([
  ['src/app/SettingsPage.tsx', ['test:workspace-sync-consent', 'test:model-info-tooltips', 'test:renderer-security']],
  ['src/app/BotsWorkspace.tsx', ['test:command-center', 'test:bot-ask-card', 'test:bot-drafts', 'test:bot-order']],
]);

function buildChangedMatcher(changedFiles) {
  const relevantFiles = new Set();

  for (const rawFile of changedFiles) {
    const relPath = rawFile.replace(/\\/g, '/').replace(/^\.\//, '');
    const base = path.posix.basename(relPath);
    const ext = path.posix.extname(base).toLowerCase();

    if (IGNORED_CHANGED_BASENAMES.has(base)) continue;
    if (ext === '.md' || ext === '.txt' || ext === '.lock') continue;

    relevantFiles.add(relPath);
  }

  if (relevantFiles.size === 0) {
    return () => false;
  }

  const graph = createImportGraph();
  const fallbackNames = new Set();
  for (const file of relevantFiles) {
    const names = HUB_FALLBACK_TESTS.get(file);
    if (names) {
      for (const name of names) fallbackNames.add(name);
    }
  }

  return function matchesEntry(entry) {
    if (fallbackNames.has(entry.name)) return true;

    const deps = graph.getTestDependencies(entry.scriptFiles);
    for (const file of relevantFiles) {
      if (deps.has(file)) return true;
    }

    return false;
  };
}

// A script that fails while others compete for the machine runs once more on its own.
// More failures than this point at the change, not the machine.
const MAX_ALONE_RERUNS = 12;

async function rerunFailuresAlone(results, opts) {
  const failures = results.filter((r) => !r.ok);
  if (results.length < 2 || failures.length === 0 || failures.length > MAX_ALONE_RERUNS) return [];
  console.error(`Running ${failures.length} failed test${failures.length === 1 ? '' : 's'} again, one at a time…`);
  const { results: again } = await runPool(failures.map((r) => r.entry), { ...opts, concurrency: 1 });
  const passedAlone = new Set(again.filter((r) => r.ok).map((r) => r.entry.name));
  return failures.filter((r) => passedAlone.has(r.entry.name));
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
    const changedFiles = opts.changedFilesOverride ?? getChangedFiles();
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
  const flaky = await rerunFailuresAlone(results, opts);
  const wallMs = performance.now() - wallStart;

  for (const f of flaky) {
    const reason = f.timedOut ? 'timed out' : `exit ${f.code}`;
    console.error(`\n--- FLAKY ${f.entry.name} (${reason} with other tests running, passed alone) ---`);
    console.error(f.output.trimEnd().split('\n').slice(-20).join('\n'));
  }

  const failed = results.filter((r) => !r.ok && !flaky.includes(r));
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
    `${statusTag} ${passed}/${results.length} ${modeLabel} tests (${failed.length} failed${flaky.length ? `, ${flaky.length} flaky` : ''}) in ${formatDuration(wallMs)} [concurrency=${maxConcurrency}]`
  );
  if (slowest) {
    console.log(`Slowest ${Math.min(5, results.length)}: ${slowest}`);
  }

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

await main();
