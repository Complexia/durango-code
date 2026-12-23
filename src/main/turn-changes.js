import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addAgentEventListener } from './events.js';

// Which files a turn changed, whatever changed them: file tools, shell
// commands or a script. Each folder the thread works in (its project and its
// Durango workspaces) is written as a git tree when the turn starts, while
// commands run and when it ends, and the trees are compared. A private index
// and object folder keep the repository itself untouched.
//
// Looking while the turn runs matters: agents often commit, land and remove
// their workspace before they finish, and then the end alone shows nothing.

const MAX_FILES = 300;
const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 5_000;
const POLL_GAP_MS = 10_000;
const RUNNING_POLL_MS = 15_000;
const GIT_COMMAND_POLL_MS = 3_000;
const SLOW_SNAPSHOT_MS = 2_000;
const FINISH_TIMEOUT_MS = 5_000;
const MAX_TRACKERS_PER_THREAD = 4;
const TEMP_PREFIX = 'durango-turn-changes-';

// Commands that can move a branch or remove a workspace: look right away.
const GIT_COMMAND = /\b(git|durango-code|jj|gh)\b/;

const STATUS = { A: 'added', C: 'copied', D: 'deleted', M: 'modified', R: 'renamed', T: 'modified' };

const runGit = (dir, args, { env, input, timeout = 20_000 } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [
        '-C', dir,
        '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.safecrlf=false',
        '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
        ...args,
      ],
      { env: gitEnv(env), maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });

const gitEnv = (extra) => {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('GIT_')) env[key] = value;
  return { ...env, GIT_OPTIONAL_LOCKS: '0', ...extra };
};

/** Parses `git diff-tree --raw --numstat -z`. */
export const parseTreeDiff = (stdout) => {
  const files = new Map();
  const skipped = new Set();
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith(':')) {
      const [oldMode, newMode, , blob, status] = token.slice(1).split(' ');
      const letter = status[0];
      if (letter === 'R' || letter === 'C') i += 1;
      const file = tokens[(i += 1)];
      // A submodule's own commit pointer is not a file.
      if (oldMode === '160000' || newMode === '160000') skipped.add(file);
      else files.set(file, { status: STATUS[letter] ?? 'modified', additions: 0, deletions: 0, blob });
      continue;
    }
    const [additions, deletions, ...rest] = token.split('\t');
    let file = rest.join('\t');
    if (!file) {
      i += 2;
      file = tokens[i];
    }
    const entry = files.get(file);
    if (!entry || skipped.has(file)) continue;
    entry.additions = Number.parseInt(additions, 10) || 0;
    entry.deletions = Number.parseInt(deletions, 10) || 0;
  }
  return files;
};

/** Adds one stretch of work to what earlier stretches of the turn changed. */
const mergeFiles = (totals, files) => {
  for (const [file, next] of files) {
    const earlier = totals.get(file);
    if (!earlier) {
      totals.set(file, { ...next });
    } else if (earlier.status === 'added' && next.status === 'deleted') {
      totals.delete(file);
    } else {
      totals.set(file, {
        status: earlier.status === 'added' ? 'added' : next.status,
        additions: earlier.additions + next.additions,
        deletions: earlier.deletions + next.deletions,
        blob: next.blob,
      });
    }
  }
  return totals;
};

/** One folder: its last tree, and what the turn changed in it so far. */
const createRoot = async ({ dir, tempDir, workspace, repo, fresh = false }) => {
  const [toplevel, gitDir, commonDir] = (
    await runGit(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'])
  ).trim().split('\n');
  const folder = mkdtempSync(path.join(tempDir, 'root-'));
  const objects = path.join(folder, 'objects');
  const index = path.join(folder, 'index');
  const reflog = path.join(gitDir, 'logs', 'HEAD');
  mkdirSync(objects);
  try {
    copyFileSync(path.join(gitDir, 'index'), index);
    // Git trusts a file's size and date only when they are older than the
    // index, so the copy has to keep the original's date.
    const { atime, mtime } = statSync(path.join(gitDir, 'index'));
    utimesSync(index, atime, mtime);
  } catch {
    // A repository without an index yet.
  }
  const env = {
    GIT_INDEX_FILE: index,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(commonDir, 'objects'),
  };
  const git = (args, options) => runGit(toplevel, args, { ...options, env });
  const readHead = () => git(['rev-parse', '--verify', '-q', 'HEAD']).then((out) => out.trim(), () => null);
  const reflogSize = () => fs.stat(reflog).then((stat) => stat.size, () => 0);

  const writeTree = async () => {
    // Only this queue uses the index: a lock is left from a git that was cut off.
    rmSync(`${index}.lock`, { force: true });
    await git(['add', '-u']);
    const untracked = (await git(['ls-files', '-o', '--exclude-standard', '-z'])).split('\0');
    const small = [];
    for (const file of untracked.slice(0, MAX_UNTRACKED_FILES)) {
      if (!file || file.endsWith('/')) continue;
      const stat = await fs.lstat(path.join(toplevel, file)).catch(() => null);
      if (stat && stat.size <= MAX_UNTRACKED_BYTES && (stat.isFile() || stat.isSymbolicLink())) small.push(file);
    }
    if (small.length) await git(['update-index', '--add', '-z', '--stdin'], { input: `${small.join('\0')}\0` });
    return (await git(['write-tree'])).trim();
  };
  const diff = async (from, to) =>
    from === to
      ? new Map()
      : parseTreeDiff(await git(['diff-tree', '-r', '-M', '--raw', '--numstat', '--no-abbrev', '-z', from, to]));

  /** How HEAD got where it is: commits made here, or changes that came from elsewhere. */
  const readMoves = async (offset) => {
    const text = await fs.readFile(reflog).then((data) => data.subarray(offset).toString('utf8'), () => '');
    return text.split('\n').filter(Boolean).map((line) => {
      const [refs, message = ''] = line.split('\t');
      return { oid: refs.split(' ')[1], own: /^(commit|cherry-pick|revert)\b/.test(message) };
    });
  };

  const root = { dir: toplevel, workspace, repo };
  let head = await readHead();
  let logOffset = await reflogSize();
  let last = await writeTree();
  // A workspace made during the turn starts from its commit: edits made
  // before it was first seen count too.
  let start = fresh && head ? (await git(['rev-parse', `${head}^{tree}`])).trim() : last;
  let totals = new Map();
  // Worked out while the folder still exists: it can be gone at the end.
  let files = mergeFiles(new Map(), await diff(start, last));

  root.update = async () => {
    const nextHead = await readHead();
    const nextOffset = await reflogSize();
    const tree = await writeTree();
    if (nextHead !== head) {
      const moves = await readMoves(logOffset);
      if (!moves.length || moves.some((move) => !move.own)) {
        // Pulled, rebased, landed or switched: close this stretch, so other
        // people's changes that came along are not counted.
        mergeFiles(totals, await diff(start, last));
        for (const move of moves.filter((candidate) => candidate.own)) {
          const committed = parseTreeDiff(
            await git(['diff-tree', '-r', '-M', '--root', '--no-commit-id', '--raw', '--numstat', '--no-abbrev', '-z', move.oid])
          );
          for (const file of totals.keys()) committed.delete(file);
          mergeFiles(totals, committed);
        }
        if (head && nextHead) {
          const late = await diff(last, tree);
          for (const file of (await diff(head, nextHead)).keys()) late.delete(file);
          mergeFiles(totals, late);
        }
        start = tree;
      }
    }
    head = nextHead;
    logOffset = nextOffset;
    last = tree;
    files = mergeFiles(new Map(totals), await diff(start, last));
  };
  root.files = () => files;
  /** The next turn counts from here. */
  root.rollOver = () => {
    totals = new Map();
    files = new Map();
    start = last;
  };
  return root;
};

// Trackers of each thread, and which versions of a file a finished turn
// already reported: two threads in one folder must not both claim it.
const trackers = new Map(); // threadId -> Set(tracker)
const claims = new Map(); // folder -> Map(file -> blob)
let tempRoot = null;
let listening = false;

const ensureTempRoot = () => {
  if (tempRoot) return tempRoot;
  // Left behind by a run that crashed.
  try {
    for (const name of readdirSync(os.tmpdir())) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const pid = Number.parseInt(name.slice(TEMP_PREFIX.length), 10);
      try {
        if (pid) process.kill(pid, 0);
      } catch (error) {
        if (error?.code === 'ESRCH') rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
      }
    }
  } catch {}
  tempRoot = mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}${process.pid}-`));
  process.once('exit', () => rmSync(tempRoot, { recursive: true, force: true }));
  return tempRoot;
};

const realpath = (dir) => fs.realpath(dir).catch(() => path.resolve(dir));

const activeInFolder = (dir, threadId) =>
  [...trackers].some(([id, set]) => id !== threadId && [...set].some((tracker) => !tracker.idle && tracker.roots.has(dir)));

const createTracker = ({ threadId, projectPath, listWorkspaces }) => {
  const roots = new Map(); // folder -> root
  const seen = new Set();
  let tempDir = null;
  let queue = Promise.resolve();
  let timer = null;
  let lastPoll = 0;
  let slow = false;
  let commandRunning = false;
  let disposed = false;

  const add = async (options) => {
    const dir = await realpath(options.dir);
    const known = roots.get(dir);
    if (known) {
      // The thread's project can itself be one of its workspaces.
      known.workspace ??= options.workspace;
      known.repo ??= options.repo;
      return;
    }
    if (disposed || seen.has(dir)) return;
    seen.add(dir);
    try {
      tempDir ??= mkdtempSync(path.join(ensureTempRoot(), 'turn-'));
      const root = await createRoot({ ...options, dir, tempDir });
      const canonical = await realpath(root.dir);
      if (!disposed && !roots.has(canonical)) roots.set(canonical, root);
    } catch {
      // Not a repository, or git is missing: this folder has no summary.
    }
  };
  const addWorkspaces = async (fresh) => {
    const found = listWorkspaces({ threadId, projectPath })?.workspaces ?? [];
    await Promise.all(
      found.map((workspace) => add({ dir: workspace.path, workspace: workspace.name, repo: workspace.repo, fresh }))
    );
  };
  const updateAll = async () => {
    const startedAt = Date.now();
    await addWorkspaces(true);
    await Promise.all(
      // A removed workspace keeps what was last seen in it.
      [...roots.values()].map((root) => root.update().catch(() => {}))
    );
    slow = Date.now() - startedAt > SLOW_SNAPSHOT_MS;
    lastPoll = Date.now();
    if (commandRunning) schedule(RUNNING_POLL_MS);
  };
  const enqueue = (task) => {
    queue = queue.then(() => (disposed ? undefined : task())).catch(() => {});
    return queue;
  };

  const tracker = { threadId, roots, idle: false };
  // The turn waits for its project only. An agent cannot change a workspace
  // before the model has answered.
  tracker.ready = projectPath ? enqueue(() => add({ dir: projectPath })) : Promise.resolve();
  void enqueue(() => addWorkspaces(false)).then(() => {
    lastPoll = Date.now();
  });

  const schedule = (delay) => {
    if (disposed || slow) return;
    clearTimeout(timer);
    timer = setTimeout(() => void tracker.update(), delay);
    timer.unref?.();
  };
  tracker.noteActivity = (activity) => {
    if (activity?.type !== 'command' && activity?.type !== 'tool') return;
    commandRunning = activity.status === 'running';
    const text = commandRunning ? `${activity.title ?? ''} ${activity.detail ?? ''} ${activity.input ?? ''}` : '';
    if (GIT_COMMAND.test(text)) void tracker.update().then(() => schedule(GIT_COMMAND_POLL_MS));
    else schedule(Math.max(0, lastPoll + POLL_GAP_MS - Date.now()));
  };

  tracker.update = () => enqueue(updateAll);

  /** What the turn changed. The tracker then counts the thread's next turn. */
  tracker.finish = async ({ toolWrittenPaths } = {}) => {
    commandRunning = false;
    clearTimeout(timer);
    let timeout;
    await Promise.race([
      tracker.update(),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, FINISH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timeout);
    const written = new Set(await Promise.all([...(toolWrittenPaths ?? [])].map(realpath)));
    const result = [];
    for (const [dir, root] of roots) {
      const claimed = claims.get(dir);
      const reported = new Map(claimed);
      for (const [file, { blob, ...counts }] of root.files()) {
        if (claimed?.get(file) === blob && !written.has(path.join(dir, file))) continue;
        reported.set(file, blob);
        result.push({
          path: file,
          ...counts,
          root: root.dir,
          ...(root.workspace ? { workspace: root.workspace, ...(root.repo ? { repo: root.repo } : {}) } : {}),
        });
      }
      root.rollOver();
      if (activeInFolder(dir, threadId)) claims.set(dir, reported);
      else claims.delete(dir);
    }
    tracker.idle = true;
    result.sort((a, b) => (a.workspace ?? '').localeCompare(b.workspace ?? '') || a.path.localeCompare(b.path));
    return result.slice(0, MAX_FILES);
  };
  tracker.dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    const set = trackers.get(threadId);
    set?.delete(tracker);
    if (!set?.size) trackers.delete(threadId);
    void queue.then(() => (tempDir ? fs.rm(tempDir, { recursive: true, force: true }) : undefined)).catch(() => {});
  };
  return tracker;
};

/**
 * Starts counting for a turn. Resolves once the project's starting point is
 * recorded, so the agent must not be prompted before that. Never rejects.
 * `listWorkspaces` returns the thread's Durango workspaces right now.
 */
export const captureTurnSnapshot = async ({
  threadId,
  projectPath,
  listWorkspaces = () => null,
}) => {
  if (!listening) {
    listening = true;
    addAgentEventListener((event) => {
      if (event?.type !== 'activity') return;
      for (const tracker of trackers.get(event.threadId) ?? []) tracker.noteActivity(event.activity);
    });
  }
  // The new turn takes over from one that only waited for background work.
  const earlier = [...(trackers.get(threadId) ?? [])];
  for (const tracker of earlier) if (tracker.idle) tracker.dispose();
  for (const tracker of earlier.slice(0, -MAX_TRACKERS_PER_THREAD + 1)) tracker.dispose();
  const tracker = createTracker({ threadId, projectPath, listWorkspaces });
  if (!trackers.has(threadId)) trackers.set(threadId, new Set());
  trackers.get(threadId).add(tracker);
  await tracker.ready;
  return tracker;
};

/** The files a one-shot turn changed. Ends its tracker. */
export const summarizeChangedFiles = async (snapshot) => {
  const tracker = await snapshot;
  if (typeof tracker?.finish !== 'function') return [];
  const files = await tracker.finish().catch(() => []);
  tracker.dispose();
  return files;
};
