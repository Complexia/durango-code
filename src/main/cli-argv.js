// Shared CLI routing rules for the packaged Linux launcher and direct launches
// of the Electron binary (run-cli-from-argv.js).
//
// The command is the first CLI command word, after any leading options (the
// CLI parses options anywhere: `durango-code --json ws list`). An option may
// take the next argument as its value (`--path /repo status`). A plain
// positional before any command word (an orion:// URL from the desktop sign-in,
// a path) makes it an app launch, as do arguments with no command word at all
// (no arguments, Chromium switches, `.` in development). `--version` / `--help`
// count on their own.

/** The durango-code CLI's commands: its `switch (command)` cases plus `git-credential`. */
export const CLI_COMMANDS = new Set([
  'activity',
  'approve',
  'blame',
  'bucket',
  'build',
  'change',
  'changes',
  'check',
  'clone',
  'collaborator',
  'collaborators',
  'commit',
  'configure',
  'connect',
  'deploy',
  'deploys',
  'domain',
  'env',
  'environment',
  'fleet',
  'git-credential',
  'history',
  'init',
  'job',
  'land',
  'list',
  'log',
  'login',
  'logout',
  'logs',
  'movie',
  'movies',
  'note',
  'notes',
  'open',
  'pr',
  'preview',
  'projection',
  'projections',
  'pull',
  'pull-request',
  'remote',
  'repo',
  'repos',
  'resources',
  'revert',
  'run',
  'secret',
  'secrets',
  'service',
  'setup-git',
  'show',
  'sl',
  'smartlog',
  'source',
  'status',
  'train',
  'verify',
  'whoami',
  'workspace',
  'ws',
]);

export const CLI_FLAGS = new Set(['--version', '-v', '--help', '-h']);

/**
 * The CLI arguments when `argv` (process.argv) is a CLI call, else null.
 * `defaultApp` is process.defaultApp: `electron .` in development, where
 * argv[1] is the app path.
 */
export const cliArgsFromArgv = (argv, { defaultApp = false } = {}) => {
  const args = argv.slice(defaultApp ? 2 : 1);
  let cliFlag = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== 'string') return null;
    if (CLI_COMMANDS.has(arg)) return args;
    if (CLI_FLAGS.has(arg)) {
      cliFlag = true;
      continue;
    }
    if (!arg.startsWith('-')) return null;
    const next = args[index + 1];
    if (!arg.includes('=') && typeof next === 'string' && !next.startsWith('-') && !CLI_COMMANDS.has(next)) {
      index += 1;
    }
  }
  return cliFlag ? args : null;
};
