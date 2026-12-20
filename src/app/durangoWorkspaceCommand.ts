import type { AgentActivity } from '../store';

// Parses `durango-code ws new <name>` / `ws rm <name>` (and their CLI aliases:
// `ds`, `durango-source`, `orion-cli`, `workspace`, `create`, `remove`) out of
// shell commands an agent ran so the thread header adopts/releases workspaces.

const CLI_EXECUTABLES = new Set(['durango-code', 'ds', 'durango-source', 'orion-cli']);
const WRAPPER_EXECUTABLES = new Set(['env', 'nohup', 'nice', 'command', 'exec', 'time']);
const VALUE_WRAPPER_FLAGS: Record<string, Set<string>> = {
  env: new Set(['-u', '-C', '--chdir', '--unset']),
  nice: new Set(['-n', '--adjustment']),
};

/** Options accepted before or after `ws <action>` that consume the next token as a value. */
const WS_VALUE_FLAGS = new Set(['--from', '--repo', '--change', '--thread', '--project', '--token', '--path', '--target', '--target-branch', '--base', '--from-ref']);

function baseName(token: string): string {
  const idx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

/**
 * Splits a shell command string into individual command segments (token arrays)
 * respecting single quotes, double quotes, backslash escapes, and unquoted
 * separators (`;`, `&`, `&&`, `|`, `||`, newline).
 */
function splitShellCommands(text: string): string[][] {
  const commands: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inToken = false;

  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = '';
      inToken = false;
    }
  };
  const pushCommand = () => {
    pushToken();
    if (tokens.length > 0) {
      commands.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1]!;
        i += 1;
      } else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === '\\' && i + 1 < text.length) {
      current += text[i + 1]!;
      inToken = true;
      i += 1;
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      pushCommand();
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) i += 1;
    } else if (ch === ' ' || ch === '\t') {
      pushToken();
    } else {
      current += ch;
      inToken = true;
    }
  }
  pushCommand();
  return commands;
}

/** Advances past leading `FOO=bar` env assignments and transparent shell wrappers (`env`, `timeout`, `nohup`, …). */
function skipPrefixWrappers(tokens: string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i += 1;
      continue;
    }
    const exe = baseName(token);
    if (exe === 'timeout' || exe === 'gtimeout') {
      i += 1;
      // Skip timeout options and its duration positional.
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i += 1;
        if ((flag === '-s' || flag === '-k' || flag === '--signal' || flag === '--kill-after') && i < tokens.length) {
          i += 1;
        }
      }
      if (i < tokens.length) i += 1;
      continue;
    }
    if (WRAPPER_EXECUTABLES.has(exe)) {
      i += 1;
      const valueFlags = VALUE_WRAPPER_FLAGS[exe];
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        i += 1;
        if (flag === '--') break;
        if (valueFlags?.has(flag) && i < tokens.length) i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function parseWsTokens(tokens: string[]): { action: 'new' | 'rm'; name: string } | null {
  const start = skipPrefixWrappers(tokens);
  if (start >= tokens.length) return null;
  if (!CLI_EXECUTABLES.has(baseName(tokens[start]!))) return null;

  const positionals: string[] = [];
  let skipNext = false;
  for (let i = start + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') break;
    if (WS_VALUE_FLAGS.has(token)) {
      skipNext = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    positionals.push(token);
  }

  const [group, rawAction, name] = positionals;
  if (group !== 'ws' && group !== 'workspace') return null;
  if (rawAction !== 'new' && rawAction !== 'create' && rawAction !== 'rm' && rawAction !== 'remove') return null;
  if (!name) return null;
  const action: 'new' | 'rm' = rawAction === 'rm' || rawAction === 'remove' ? 'rm' : 'new';
  return { action, name };
}

export function workspaceNameFromWsArgs(args: string): string | null {
  const [tokens] = splitShellCommands(args);
  if (!tokens) return null;
  let skipNext = false;
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') break;
    if (WS_VALUE_FLAGS.has(token)) {
      skipNext = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    return token;
  }
  return null;
}

function parseWorkspaceCommandsInText(text: string): Array<{ action: 'new' | 'rm'; name: string }> {
  const found: Array<{ action: 'new' | 'rm'; name: string }> = [];
  for (const tokens of splitShellCommands(text)) {
    const parsed = parseWsTokens(tokens);
    if (parsed) found.push(parsed);
  }
  return found;
}

const COMMAND_TITLE_PREFIX = /^(?:Command|Bash|Shell|Run)\s*[-–:]\s*/;

/**
 * Extracts shell command strings from a desktop AgentActivity.
 * Providers emit `title: "Command - <truncated command>"` and `input` as either
 * a JSON object (`{ command | CommandLine | cmd | script }`) or raw shell text.
 * Prefers structured/raw `input` when it yields a workspace command (since
 * `title` is truncated to 80 chars), falling back to the unprefixed `title`.
 */
function parseWorkspaceCommandsInActivity(activity: Pick<AgentActivity, 'title' | 'input'>): Array<{ action: 'new' | 'rm'; name: string }> {
  const input = typeof activity.input === 'string' ? activity.input.trim() : '';
  if (input) {
    let fromInput: Array<{ action: 'new' | 'rm'; name: string }> = [];
    if (input.startsWith('{')) {
      try {
        const parsed = JSON.parse(input) as Record<string, unknown>;
        for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
          const value = parsed[key];
          if (typeof value === 'string' && value.trim()) {
            fromInput = fromInput.concat(parseWorkspaceCommandsInText(value));
          }
        }
      } catch {
        // Not valid JSON (e.g. truncated preview): fall through to raw parsing.
        fromInput = parseWorkspaceCommandsInText(input);
      }
    } else {
      fromInput = parseWorkspaceCommandsInText(input);
    }
    if (fromInput.length > 0) return fromInput;
  }
  const title = typeof activity.title === 'string' ? activity.title.replace(COMMAND_TITLE_PREFIX, '') : '';
  return title ? parseWorkspaceCommandsInText(title) : [];
}

export function activityRanWorkspaceCommand(activity: Pick<AgentActivity, 'title' | 'input'>): boolean {
  return parseWorkspaceCommandsInActivity(activity).length > 0;
}

/**
 * All `ws new` / `ws create` / `ws rm` / `ws remove` commands that succeeded
 * in a turn, in execution order. Mid-turn only finished commands count; once
 * the turn is over, so does any that did not fail.
 */
export function workspaceCommandsFromActivities(
  activities: Array<Pick<AgentActivity, 'title' | 'input' | 'status' | 'exitCode'>>,
  turnOver: boolean
): Array<{ action: 'new' | 'rm'; name: string }> {
  const commands: Array<{ action: 'new' | 'rm'; name: string }> = [];
  for (const activity of activities) {
    if (!turnOver && activity.status !== 'done' && activity.exitCode === undefined) continue;
    if (activity.status === 'error' || (activity.exitCode !== undefined && activity.exitCode !== 0)) continue;
    for (const cmd of parseWorkspaceCommandsInActivity(activity)) {
      commands.push(cmd);
    }
  }
  return commands;
}

/**
 * The last `ws new` / `ws create` / `ws rm` / `ws remove` that succeeded in a
 * turn. Mid-turn only finished commands count; once the turn is over, so does
 * any that did not fail.
 */
export function lastWorkspaceCommand(
  activities: Array<Pick<AgentActivity, 'title' | 'input' | 'status' | 'exitCode'>>,
  turnOver: boolean
): { action: 'new' | 'rm'; name: string } | null {
  const commands = workspaceCommandsFromActivities(activities, turnOver);
  return commands.length > 0 ? commands[commands.length - 1]! : null;
}
