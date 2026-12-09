// Shared pure helpers for normalizing Antigravity tool calls (`call_mcp_tool`,
// multiline shell commands, and bare meta-tools) across the main-process ACP
// driver, subagent/session parsers, and the work-log renderer.

const orionFriendlyMcpLabel = (toolName) => {
  switch (toolName) {
    case 'show_html':
      return 'Showed a visual';
    case 'set_app_theme':
      return 'Restyled Durango Code';
    case 'get_app_theme':
      return 'Looked at the app theme';
    case 'manage_app_themes':
      return 'Managed app themes';
    case 'generate_theme_media':
      return 'Generated a theme backdrop';
    case 'request_secret':
      return 'Asked for a secret';
    default:
      return '';
  }
};

const MCP_SUMMARY_KEYS = [
  'toolsummary',
  'summary',
  'url',
  'uri',
  'path',
  'file_path',
  'filepath',
  'absolutepath',
  'targetfile',
  'target_file',
  'filename',
  'file',
  'folder',
  'query',
  'searchquery',
  'search',
  'q',
  'pattern',
  'url_includes',
  'goal',
  'title',
  'name',
  'role',
  'action',
  'method',
  'tool',
  'topic',
  'names',
  'tools',
  'thread_id',
  'threadid',
  'chat_id',
  'chatid',
  'note_id',
  'noteid',
  'session_id',
  'id',
  'command',
  'commandline',
  'sql',
  'text',
  'prompt',
  'message',
  'description',
  'fact',
];

const collapseLine = (text, maxLength = 120) => {
  if (typeof text !== 'string') return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLength ? `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…` : cleaned;
};

const isJsonContainerText = (text) => {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed.startsWith('{') || trimmed.startsWith('[');
};

const parseJsonObject = (value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const pickCaseInsensitive = (record, keys) => {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const map = new Map();
  for (const [key, value] of Object.entries(record)) {
    const lower = key.toLowerCase();
    if (!map.has(lower)) map.set(lower, value);
  }
  for (const wanted of keys) {
    if (map.has(wanted)) {
      const value = map.get(wanted);
      if (value !== undefined && value !== null) return value;
    }
  }
  return undefined;
};

const pickStringField = (record, keys) => {
  const value = pickCaseInsensitive(record, keys);
  if (typeof value !== 'string') return '';
  return value.trim();
};

const formatDurationSeconds = (seconds) => {
  const total = Math.round(seconds);
  if (!Number.isFinite(total) || total <= 0) return '';
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const remSeconds = total % 60;
  if (minutes < 60) return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
};

const formatServerName = (serverName) =>
  String(serverName ?? '')
    .trim()
    .replace(/^claude_ai_/, '')
    .replace(/_/g, ' ');

const formatToolNamePart = (toolName) => {
  const cleaned = String(toolName ?? '')
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`;
};

/**
 * Formats an MCP server + tool pair into the work-log style used across
 * providers (e.g. `Read thread · orion`, `List notes · orion`).
 */
export const formatMcpToolLabel = (serverName, toolName) => {
  const rawServer = typeof serverName === 'string' ? serverName.trim() : '';
  const rawTool = typeof toolName === 'string' ? toolName.trim() : '';
  if (rawServer === 'orion' && rawTool) {
    const friendly = orionFriendlyMcpLabel(rawTool);
    if (friendly) return friendly;
  }
  const tool = formatToolNamePart(rawTool);
  const server = formatServerName(rawServer);
  if (tool && server) return `${tool} · ${server}`;
  if (tool) return tool;
  if (server) return `MCP tool · ${server}`;
  return 'MCP tool';
};

/**
 * Extracts a concise single-line summary from an MCP tool's `Arguments` object
 * (URL, file path, query, title, etc.), skipping raw JSON blobs and noisy fields.
 */
export const summarizeMcpArguments = (args, maxLength = 120) => {
  const record = parseJsonObject(args);
  if (!record) return '';
  const byLower = new Map();
  for (const [key, value] of Object.entries(record)) {
    const lower = key.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, value);
  }
  for (const key of MCP_SUMMARY_KEYS) {
    if (!byLower.has(key)) continue;
    const value = byLower.get(key);
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || isJsonContainerText(trimmed)) continue;
      const summary = collapseLine(trimmed, maxLength);
      if (summary) return summary;
    } else if (Array.isArray(value) && (key === 'names' || key === 'tools')) {
      const items = value
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .map((entry) => entry.trim());
      if (items.length > 0) {
        const preview = items.length <= 3 ? items.join(', ') : `${items.slice(0, 3).join(', ')} +${items.length - 3}`;
        return collapseLine(preview, maxLength);
      }
    }
  }
  return '';
};

const hasCommandField = (record) =>
  Boolean(
    record &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      pickStringField(record, ['commandline', 'command', 'command_line', 'cmd'])
  );

/**
 * True when `text` looks like a JSON object/array payload (including bare `{`/`[`
 * or clamped/truncated JSON), without flagging shell commands (`[ -f ... ]`,
 * `{ git status; }`) or search patterns (`[TODO]`, `{a,b}.ts`).
 */
export const looksLikeJsonPayload = (text) => {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === '{' || trimmed === '[') return true;
  const head = trimmed.slice(0, 512);
  if (head.startsWith('{')) {
    return /^\{\s*(?:"(?:[^"\\\n\r]|\\.)*"\s*:|\})/.test(head);
  }
  if (head.startsWith('[')) {
    return /^\[\s*(?:"|\{|\[|-?\d|true\b|false\b|null\b|\])/.test(head);
  }
  return false;
};

/**
 * Unwraps Antigravity's generic `call_mcp_tool` wrapper (or raw `{ ServerName, ToolName, Arguments }`
 * payload / `_meta` fields) into `{ serverName, toolName, arguments, label, summary }`.
 */
export const unwrapAntigravityMcpCall = ({ toolName = '', rawInput = null, meta = null } = {}) => {
  const inputRecord = parseJsonObject(rawInput);
  const metaRecord = parseJsonObject(meta);

  const inputServer = pickStringField(inputRecord, ['servername', 'server_name']);
  const inputTool = pickStringField(inputRecord, ['toolname', 'tool_name']);
  const metaServer = pickStringField(metaRecord, ['mcp_server_name', 'servername', 'server_name']);
  const metaTool = pickStringField(metaRecord, ['mcp_tool_name', 'toolname', 'tool_name']);

  const looksLikeWrapperPayload = Boolean(inputServer && inputTool && !hasCommandField(inputRecord));
  const isExplicitWrapper = toolName === 'call_mcp_tool' || looksLikeWrapperPayload;
  const isDirectMcpMeta = !isExplicitWrapper && metaRecord?.is_mcp_tool_call === true;

  if (!isExplicitWrapper && !isDirectMcpMeta) return null;

  const serverName = inputServer || metaServer;
  const resolvedTool = inputTool || metaTool;

  // For direct/eager MCP tools that merely carry `_meta.is_mcp_tool_call: true`
  // without server/tool metadata, leave standard driver field extraction intact.
  if (isDirectMcpMeta && !serverName && !resolvedTool) return null;

  const rawArgs = pickCaseInsensitive(inputRecord, ['arguments', 'args']);
  const parsedArgs = isExplicitWrapper
    ? parseJsonObject(rawArgs)
    : (parseJsonObject(rawArgs) ?? inputRecord);
  const summary = parsedArgs ? summarizeMcpArguments(parsedArgs) : '';

  return {
    serverName,
    toolName: resolvedTool,
    arguments: parsedArgs,
    label: formatMcpToolLabel(serverName, resolvedTool),
    summary,
  };
};

// Linear single-pass scanner over top-level (brace depth 1) string properties of
// a JSON object, tolerant of clamped/truncated payloads where JSON.parse fails.
const scanTopLevelJsonFields = (text) => {
  const fields = new Map();
  let depth = 0;
  let i = 0;
  const len = text.length;

  const readJsonString = () => {
    if (text[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < len) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const raw = text.slice(start, i + 1);
        i += 1;
        try {
          return JSON.parse(raw);
        } catch {
          return raw.slice(1, -1);
        }
      }
      i += 1;
    }
    return null;
  };

  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      if (depth === 1) {
        const key = readJsonString();
        if (key === null) break;
        while (i < len && /\s/.test(text[i])) i += 1;
        if (text[i] === ':') {
          i += 1;
          while (i < len && /\s/.test(text[i])) i += 1;
          const lower = key.toLowerCase();
          if (text[i] === '"') {
            const val = readJsonString();
            if (val !== null && !fields.has(lower)) fields.set(lower, val);
          } else if (!fields.has(lower)) {
            // Record presence of non-string top-level key (e.g. CommandLine) without consuming nested container.
            fields.set(lower, null);
          }
          continue;
        }
      } else {
        if (readJsonString() === null) break;
      }
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth <= 0) break;
    }
    i += 1;
  }
  return fields;
};

const TOP_LEVEL_COMMAND_KEYS = ['commandline', 'command', 'command_line', 'cmd'];

/**
 * Parses a persisted legacy `activity.input` payload from `call_mcp_tool`,
 * including inputs truncated by `clampToolText` where `JSON.parse` fails.
 */
export const parseLegacyAntigravityMcpInput = (inputText, { allowPartial = false } = {}) => {
  if (typeof inputText !== 'string') return null;
  const trimmed = inputText.trim();
  if (!trimmed.startsWith('{')) return null;

  const parsed = parseJsonObject(trimmed);
  if (parsed) {
    return unwrapAntigravityMcpCall({ rawInput: parsed });
  }

  // Fallback for clamped/truncated JSON inputs: inspect top-level keys only.
  const topFields = scanTopLevelJsonFields(trimmed);
  if (TOP_LEVEL_COMMAND_KEYS.some((key) => topFields.has(key))) return null;
  const serverName = String(topFields.get('servername') ?? topFields.get('server_name') ?? '').trim();
  const toolName = String(topFields.get('toolname') ?? topFields.get('tool_name') ?? '').trim();
  if (allowPartial ? !serverName && !toolName : !serverName || !toolName) return null;

  return {
    serverName,
    toolName,
    arguments: null,
    label: formatMcpToolLabel(serverName, toolName),
    summary: '',
  };
};

const PURE_PUNCTUATION_LINE = /^[{}()[\];&|\\]+$/;
const SET_FLAG_TOKEN = /^[-+][a-zA-Z0-9]+$/;
const SHOPT_OPT_TOKEN = /^[a-zA-Z0-9_]+$/;
const SHELL_CONTROL_TOKEN = /^(?:&&|\|\||[;|&<>]+)$/;

const isShellBoilerplateLine = (line) => {
  const stripped = line.replace(/;+\s*$/, '').trim();
  if (!stripped) return false;
  const tokens = stripped.split(/\s+/);
  if (tokens[0] === 'set') {
    if (tokens.length < 2) return false;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!SET_FLAG_TOKEN.test(token)) return false;
      if (token.endsWith('o')) {
        i += 1;
        if (i >= tokens.length) return false;
        const opt = tokens[i];
        if (!opt || opt.startsWith('-') || opt.startsWith('+') || SHELL_CONTROL_TOKEN.test(opt)) {
          return false;
        }
      }
    }
    return true;
  }
  if (tokens[0] === 'shopt') {
    if (tokens.length < 3) return false;
    if (tokens[1] !== '-s' && tokens[1] !== '-u') return false;
    for (let i = 2; i < tokens.length; i += 1) {
      if (!SHOPT_OPT_TOKEN.test(tokens[i])) return false;
    }
    return true;
  }
  return false;
};

/**
 * Picks the first meaningful command line from a shell command string.
 * For single-line commands, returns that line unchanged (unless pure punctuation).
 * For multiline commands, skips empty lines, pure punctuation (`{`, `(`, `)`, `}`),
 * comments/shebangs (`#...`), and shell option boilerplate (`set -euo pipefail`, `shopt ...`).
 */
export const meaningfulCommandLine = (commandText) => {
  if (typeof commandText !== 'string') return '';
  const trimmed = commandText.trim();
  if (!trimmed) return '';
  const lines = trimmed
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .slice(0, 40)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  if (lines.length === 1) {
    return PURE_PUNCTUATION_LINE.test(lines[0]) ? '' : lines[0];
  }
  for (const line of lines) {
    if (PURE_PUNCTUATION_LINE.test(line)) continue;
    if (line.startsWith('#')) continue;
    if (isShellBoilerplateLine(line)) continue;
    return line;
  }
  return '';
};

/**
 * Extracts `{ command, summary }` from a JSON-formatted command input payload
 * (e.g. `{ "CommandLine": "...", "toolSummary": "..." }`), including truncated JSON.
 */
export const extractCommandFromJsonInput = (inputText) => {
  if (typeof inputText !== 'string') return null;
  const trimmed = inputText.trim();
  if (!trimmed.startsWith('{')) return null;

  const parsed = parseJsonObject(trimmed);
  if (parsed) {
    const command = pickStringField(parsed, ['commandline', 'command', 'command_line', 'cmd']);
    const summary = pickStringField(parsed, ['toolsummary', 'summary']);
    if (!command && !summary) return null;
    return { command, summary };
  }

  const topFields = scanTopLevelJsonFields(trimmed);
  const command = String(
    topFields.get('commandline') ??
      topFields.get('command') ??
      topFields.get('command_line') ??
      topFields.get('cmd') ??
      ''
  ).trim();
  const summary = String(
    topFields.get('toolsummary') ?? topFields.get('tool_summary') ?? topFields.get('summary') ?? ''
  ).trim();
  if (!command && !summary) return null;
  return { command, summary };
};

/**
 * Produces concise one-line context for generic Antigravity meta-tools
 * (`manage_task`, `manage_subagents`, `schedule`, `update_steps`, `swarm`, `send_message`).
 */
export const summarizeAntigravityMetaTool = (toolName, rawInput) => {
  const input = parseJsonObject(rawInput);
  if (!input) return '';

  switch (toolName) {
    case 'manage_task': {
      const action = pickStringField(input, ['action']).replace(/_/g, ' ');
      return collapseLine(action, 60);
    }
    case 'manage_subagents': {
      const action = pickStringField(input, ['action']).replace(/_/g, ' ');
      if (!action) return '';
      const ids = parseJsonArray(pickCaseInsensitive(input, ['conversationids', 'conversation_ids']));
      if (action === 'kill' && ids && ids.length > 1) {
        return `kill (${ids.length})`;
      }
      return collapseLine(action, 60);
    }
    case 'schedule': {
      const durationRaw = pickCaseInsensitive(input, ['durationseconds', 'duration_seconds']);
      const durationNum =
        typeof durationRaw === 'number'
          ? durationRaw
          : typeof durationRaw === 'string' && durationRaw.trim()
            ? Number(durationRaw)
            : NaN;
      const timing = Number.isFinite(durationNum) && durationNum > 0
        ? formatDurationSeconds(durationNum)
        : pickStringField(input, ['cronexpression', 'cron_expression']);
      const prompt = collapseLine(pickStringField(input, ['prompt']), 70);
      if (timing && prompt) return `${timing} · ${prompt}`;
      return timing || prompt;
    }
    case 'update_steps': {
      const steps = parseJsonArray(pickCaseInsensitive(input, ['steps']));
      if (!steps || steps.length === 0) return '';
      const total = steps.length;
      let done = 0;
      let activeTitle = '';
      let failedTitle = '';
      let pendingTitle = '';
      for (const entry of steps) {
        if (!entry || typeof entry !== 'object') continue;
        const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
        const title = typeof entry.title === 'string' ? collapseLine(entry.title, 70) : '';
        if (status === 'done' || status === 'completed') {
          done += 1;
        } else if (status === 'in_progress' && !activeTitle && title) {
          activeTitle = title;
        } else if (status === 'failed' && !failedTitle && title) {
          failedTitle = title;
        } else if (status === 'pending' && !pendingTitle && title) {
          pendingTitle = title;
        }
      }
      if (activeTitle) return `${activeTitle} (${done}/${total})`;
      if (done === total) return `All ${total} done`;
      if (failedTitle) return `Failed: ${failedTitle} (${done}/${total})`;
      if (pendingTitle) return `${pendingTitle} (${done}/${total})`;
      return `${done}/${total} done`;
    }
    case 'swarm': {
      const action = pickStringField(input, ['action']).replace(/_/g, ' ');
      if (!action) return '';
      const name = pickStringField(input, ['name']);
      const title = collapseLine(pickStringField(input, ['title']), 60);
      if (name) return collapseLine(`${action} ${name}`, 80);
      if (title) return collapseLine(`${action} · ${title}`, 80);
      return collapseLine(action, 60);
    }
    case 'send_message': {
      return collapseLine(pickStringField(input, ['message']), 80);
    }
    default:
      return '';
  }
};
