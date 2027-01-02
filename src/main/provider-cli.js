import {
  execFileAsync,
  guardShellCommandForMise,
  resolveCommandPath,
  shellInvocationForCommand,
  shellQuote,
  withLoginShellEnv,
} from './shell-env.js';

// Provider probes use fixed flags and package/tool identifiers. Never pass
// prompts, free-form commands or arbitrary user arguments through this path.
export const resolvedCliSpec = (binary, args, { platform = process.platform, env = process.env } = {}) => {
  if (platform !== 'win32' || /\.(exe|com)$/i.test(binary)) {
    return { command: binary, args, options: { env, windowsHide: true } };
  }
  // Node cannot execute npm's .cmd shims directly. Keep the resolved path
  // quoted and expand it once so spaces, &, parentheses and % stay literal.
  // Batch files can forward arguments through another round of cmd parsing.
  if (!/\.(cmd|bat)$/i.test(binary) || /["\r\n]/.test(binary) ||
      args.some((arg) => arg !== '' && !/^[\w@./:+-]+$/.test(arg))) {
    throw new Error('Unsupported Windows provider command or argument.');
  }
  return {
    command: env.ComSpec || env.COMSPEC || process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `""%DURANGO_CLI_SHIM%" ${args.map((arg) => arg === '' ? '""' : arg).join(' ')}"`],
    options: {
      env: { ...env, DURANGO_CLI_SHIM: binary },
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  };
};

export const execResolvedCli = (binary, args, options = {}) => {
  const spec = resolvedCliSpec(binary, args, options);
  return execFileAsync(spec.command, spec.args, { ...options, ...spec.options });
};

// Preserve login-shell discovery on POSIX. On Windows always use the same
// PATH resolution as provider detection, even when the working directory
// contains a program with the same name.
export const providerCommandSpec = async (argv, env) => {
  if (process.platform === 'win32') {
    const binary = await resolveCommandPath(argv[0]);
    if (!binary) throw new Error(`${argv[0]} is not installed.`);
    return resolvedCliSpec(binary, argv.slice(1), { env });
  }
  // Use the same binary for detection, status, login and updates. In
  // particular, a fresh macOS -lc can lose an interactive shell's PATH
  // or find an older copy than the one we detected.
  if (process.platform === 'linux' || argv[0] === 'codex' || argv[0] === 'claude') {
    const binary = await resolveCommandPath(argv[0]);
    if (binary) return resolvedCliSpec(binary, argv.slice(1), { env: withLoginShellEnv(env) });
  }
  const spec = shellInvocationForCommand(guardShellCommandForMise(argv.map(shellQuote).join(' ')));
  return { ...spec, options: { ...spec.options, env } };
};

export const runProviderCommand = async (argv, timeout, env) => {
  const spec = await providerCommandSpec(argv, { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env });
  return execFileAsync(spec.command, spec.args, {
    ...spec.options,
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
};
