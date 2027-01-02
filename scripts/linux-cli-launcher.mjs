import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CLI_COMMANDS, CLI_FLAGS } from '../src/main/cli-argv.js';

export const LINUX_LAUNCHER_NAME = 'durango-code-launcher';
export const LINUX_CLI_BOOTSTRAP_RELATIVE = path.join('resources', 'cli-launcher.mjs');

// Both the installed package and the per-user shims run the CLI with this
// prelude. Only children that re-execute Electron itself need Node mode.
export const cliRuntimePrelude = `import { createRequire, syncBuiltinESMExports } from 'node:module';

delete process.env.ELECTRON_RUN_AS_NODE;
// A Fleet host starts its worker as [execPath, argv[1], 'job', 'worker'].
// Keep the JavaScript bootstrap in argv[1] for this invocation. The public
// alias can be a shell script, a Windows launcher or a symlink to either.
if (['connect', 'remote'].includes(process.argv[2]) && process.argv.includes('--fleet')) {
  delete process.env.DURANGO_CODE_INVOKED_PATH;
  delete process.env.DURANGO_CODE_INVOKED_AS;
}
const require = createRequire(import.meta.url);
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  if (command === process.execPath) {
    const hasArgs = Array.isArray(args);
    const spawnOptions = (hasArgs ? options : args) ?? {};
    const env = { ...(spawnOptions.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' };
    return hasArgs
      ? spawn.call(this, command, args, { ...spawnOptions, env })
      : spawn.call(this, command, { ...spawnOptions, env });
  }
  return spawn.apply(this, arguments);
};
syncBuiltinESMExports();`;

const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

export function renderLinuxLauncherScript({
  commands = CLI_COMMANDS, flags = CLI_FLAGS, executableName = 'durango-code',
  bootstrapRelative = LINUX_CLI_BOOTSTRAP_RELATIVE,
} = {}) {
  const commandPattern = Array.from(commands, shellQuote).join('|');
  const flagPattern = Array.from(flags, shellQuote).join('|');
  return `#!/bin/sh
# Generated from the same commands and flags as cliArgsFromArgv.
is_cli_call() {
  cli_flag=0
  while [ "$#" -gt 0 ]; do
    arg="$1"
    shift
    case "$arg" in
      ${commandPattern}) return 0 ;;
      ${flagPattern}) cli_flag=1; continue ;;
      -*=*) ;;
      -*)
        if [ "$#" -gt 0 ]; then
          case "$1" in
            -*|${commandPattern}) ;;
            *) shift ;;
          esac
        fi
        ;;
      *) return 1 ;;
    esac
  done
  [ "$cli_flag" -eq 1 ]
}

case "$0" in
  */*) INVOKED_PATH="$0" ;;
  *) INVOKED_PATH="$(command -v "$0")" || INVOKED_PATH="$0" ;;
esac
SELF_PATH="$(readlink -f -- "$INVOKED_PATH")" || exit 1
APP_DIR="$(dirname -- "$SELF_PATH")"
ELECTRON="$APP_DIR"/${shellQuote(executableName)}
BOOTSTRAP="$APP_DIR"/${shellQuote(bootstrapRelative)}

if is_cli_call "$@" && [ -f "$BOOTSTRAP" ] && {
  { [ -n "\${ORION_BUNDLED_CLI_DIR:-}" ] && [ -f "\${ORION_BUNDLED_CLI_DIR}/dist/index.js" ]; } || [ -f "$APP_DIR/resources/app.asar.unpacked/node_modules/durango-code/dist/index.js" ]
}; then
  # setup-git needs the public launcher path, including its final symlink.
  invoked_dir="$(CDPATH= cd -P -- "$(dirname -- "$INVOKED_PATH")" && pwd -P)" || exit 1
  ELECTRON_RUN_AS_NODE=1 \\
  DURANGO_CODE_NO_UPDATE_CHECK=1 \\
  DURANGO_CODE_INVOKED_AS="\${0##*/}" \\
  DURANGO_CODE_INVOKED_PATH="$invoked_dir/\${INVOKED_PATH##*/}" \\
  exec "$ELECTRON" "$BOOTSTRAP" "$@"
fi
unset ELECTRON_RUN_AS_NODE
exec "$ELECTRON" "$@"
`;
}

export function renderLinuxCliBootstrap() {
  return `import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
${cliRuntimePrelude}

const invokedPath = process.env.DURANGO_CODE_INVOKED_PATH;
const invokedAs = process.env.DURANGO_CODE_INVOKED_AS;
delete process.env.DURANGO_CODE_INVOKED_PATH;
delete process.env.DURANGO_CODE_INVOKED_AS;
if (invokedPath && existsSync(invokedPath)) {
  process.argv[1] = invokedPath;
} else if (invokedAs) {
  process.argv[1] = path.join(path.dirname(process.argv[1]), invokedAs);
}

const entry = process.env.ORION_BUNDLED_CLI_DIR
  ? path.join(process.env.ORION_BUNDLED_CLI_DIR, 'dist', 'index.js')
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'app.asar.unpacked', 'node_modules', 'durango-code', 'dist', 'index.js');
await import(pathToFileURL(entry).href);
`;
}

export function installLinuxCliLauncher(outputPath) {
  const launcher = path.join(outputPath, LINUX_LAUNCHER_NAME);
  const bootstrap = path.join(outputPath, LINUX_CLI_BOOTSTRAP_RELATIVE);
  mkdirSync(path.dirname(bootstrap), { recursive: true });
  writeFileSync(launcher, renderLinuxLauncherScript());
  chmodSync(launcher, 0o755);
  writeFileSync(bootstrap, renderLinuxCliBootstrap());
  chmodSync(bootstrap, 0o644);
}
