// A foreground Bash call blocks the whole turn: the thread shows one frozen
// command until it exits, nobody can steer the agent meanwhile, and progress
// only appears at the end. Long waits (a deploy, a release, a long build or
// test run, a loop polling a log for a result) belong in the background with
// wait_for_background_tasks. The prompt says so; this PreToolUse hook makes it
// stick by refusing foreground calls that ask for a long timeout, with a reason
// that tells the agent how to rerun them. Blocking on a background task's
// output (TaskOutput with block) freezes the turn the same way, so it gets the
// same limit as a polling loop.

// Claude Code's own foreground default is 2 min; a call that asks for more than
// this expects to wait.
export const FOREGROUND_BASH_MAX_TIMEOUT_MS = 300_000;
// A loop that sleeps is a wait by construction, so it gets only the default.
export const FOREGROUND_POLL_MAX_TIMEOUT_MS = 120_000;

// A heredoc body is text for another program, such as a file being written, so
// it is not part of the command unless a shell runs it.
const HEREDOC = /^(.*?)(?<!<)<<-?[ \t]*(['"]?)([\w-]+)\2(.*)\n(?:[\s\S]*?\n)??[ \t]*\3[ \t]*$/gm;
const SHELL_INPUT = /\b(?:ba|z|da)?sh\b[^;&|]*$|\bssh\b[^;&|]*$/;
const withoutHeredocText = (command) =>
  command.replace(HEREDOC, (whole, before, _quote, _tag, after) =>
    SHELL_INPUT.test(before) ? whole : `${before} ${after}`);

// Loop starts, loop ends and sleeps, only where a shell would run them. Words
// inside arguments, or `sleep(…)` in another language, do not count.
const LOOP_TOKENS =
  /(?<=^\s*|[;&|(){}`'"\n!]\s*|\b(?:do|then|else|time|if|while|until)\s+)(?:(for|while|until)(?=\s)|(?<!['"])(done)(?=[\s;&|)<>'"]|$)|(?:command\s+|[\w./-]*\/)?(sleep)(?=\s))/g;

/** Whether a shell command sleeps inside a loop. */
const isPollingLoop = (command) => {
  const text = withoutHeredocText(command);
  let depth = 0;
  for (const { 1: loop, 2: done, 3: sleep, index } of text.matchAll(LOOP_TOKENS)) {
    if (loop && /[;\n]\s*do\s/.test(text.slice(index))) depth += 1;
    else if (done && depth > 0) depth -= 1;
    else if (sleep && depth > 0) return true;
  }
  return false;
};

export const foregroundWaitRefusal = (toolInput) => {
  if (!toolInput || toolInput.run_in_background === true) return null;
  const timeout = Number(toolInput.timeout) || 0;
  const command = String(toolInput.command ?? '');
  const polls = isPollingLoop(command);
  const limit = polls ? FOREGROUND_POLL_MAX_TIMEOUT_MS : FOREGROUND_BASH_MAX_TIMEOUT_MS;
  if (timeout <= limit) return null;
  const what = polls
    ? `a foreground polling loop with a timeout over ${limit / 60_000} minutes`
    : `a foreground command with a timeout over ${limit / 60_000} minutes`;
  return [
    `Durango Code refused ${what}: it would block this thread with no progress and no way to steer you until it exits.`,
    'Run it again with run_in_background: true, then call mcp__orion__wait_for_background_tasks with the task id it prints; you are re-invoked when it finishes, and can check its output file meanwhile.',
    'Background the command that does the waiting itself (for deploys, `durango-code deploys --watch` exits once nothing is deploying), give any polling loop a stop condition, and keep only quick commands in the foreground.',
  ].join(' ');
};

export const taskOutputWaitRefusal = (toolInput) => {
  if (!toolInput || toolInput.block === false) return null;
  const timeout = Number(toolInput.timeout) || 0;
  if (timeout <= FOREGROUND_POLL_MAX_TIMEOUT_MS) return null;
  return [
    `Durango Code refused blocking on a background task for over ${FOREGROUND_POLL_MAX_TIMEOUT_MS / 60_000} minutes: it would block this thread with no progress and no way to steer you until the task finishes.`,
    'For a background command, call mcp__orion__wait_for_background_tasks with its task id instead; you are re-invoked when it finishes. For a background agent, end your turn or keep working; you are notified when it completes.',
    'To look at progress meanwhile, call TaskOutput with block: false or read its output file.',
  ].join(' ');
};

const REFUSALS = { Bash: foregroundWaitRefusal, TaskOutput: taskOutputWaitRefusal };

export const claudeForegroundWaitHooks = () => {
  const preToolUse = async (input) => {
    const reason = REFUSALS[input?.tool_name]?.(input.tool_input) ?? null;
    if (!reason) return { continue: true };
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  };
  return { PreToolUse: [{ matcher: 'Bash|TaskOutput', hooks: [preToolUse] }] };
};
