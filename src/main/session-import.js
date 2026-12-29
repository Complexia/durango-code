import crypto from 'node:crypto';
import { stripPromptSuggestionInstruction, stripPromptSuggestions } from './prompt-suggestions.js';
import { listChatGptSessions } from './chatgpt-session-import.js';
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { antigravityToolLabel } from './antigravity-tool-labels.js';
import {
  meaningfulCommandLine,
  summarizeAntigravityMetaTool,
  unwrapAntigravityMcpCall,
} from '../shared/antigravity-tools.js';
import {
  DURANGO_ANTIGRAVITY_TEMP_PREFIXES,
  isSafeAntigravitySessionId,
} from './antigravity-session-files.js';
import { killAgentChild } from './run-registry.js';
import { execResolvedCli } from './provider-cli.js';
import { resolveCommandPath, trackActiveProbeChild } from './shell-env.js';
import {
  activityFromCandidate,
  clampToolText,
  codexPlanActivity,
  countDiffLines,
  formatToolInput,
  formatToolOutput,
  normalizePlanStepStatus,
  stringifySummary,
  summarizePlanProgress,
  summarizeToolInput,
} from './stream-adapters.js';
import { grokToolKindForName, grokToolLabel } from './grok-driver.js';

// Imports conversations the user had directly in Claude Code, Codex, or
// Antigravity into Orion threads. The thread keeps the provider's session id,
// so the next turn resumes the original conversation instead of starting over.
//
// Only sessions the user drove interactively are offered. Orion's own runs
// (Claude Agent SDK / `claude -p`, codex app-server with originator "orion"),
// `codex exec` one-shots, Durango temp probe sessions, and provider subagents
// all write to the same stores and would otherwise come back as duplicate or
// meaningless threads.

const SCAN_HEAD_BYTES = 256 * 1024;
const SCAN_TAIL_BYTES = 64 * 1024;
const TITLE_MAX_CHARS = 80;
// Imports can bring in hundreds of transcripts at once, and Orion keeps every
// thread in memory, so tool rows keep less text than a live run's 4000.
const IMPORT_TOOL_TEXT_LIMIT = 1500;
const ANTIGRAVITY_LIST_TIMEOUT_MS = 10_000;
const ANTIGRAVITY_LIST_MAX_PAGES = 20;
const GROK_EXPORT_TIMEOUT_MS = 10_000;
const GROK_EXPORT_MAX_BUFFER = 8 * 1024 * 1024;

const claudeProjectsRoot = (home) =>
  path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')), 'projects');
const codexHome = (home) => path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'));
const codexSessionsRoot = (home) => path.join(codexHome(home), 'sessions');
const codexSessionIndexPath = (home) => path.join(codexHome(home), 'session_index.jsonl');
const antigravityHome = (home) =>
  path.resolve(process.env.ANTIGRAVITY_CLI_HOME || path.join(home, '.gemini', 'antigravity-cli'));
const antigravityBrainRoot = (home) => path.join(antigravityHome(home), 'brain');
const antigravityTranscriptPath = (home, sessionId) =>
  path.join(antigravityBrainRoot(home), sessionId, '.system_generated', 'logs', 'transcript.jsonl');
const grokHome = (home, env = process.env) =>
  path.resolve(env.GROK_HOME || path.join(home, '.grok'));
const grokAgentHostSessionsRoot = (home, env = process.env) =>
  path.join(grokHome(home, env), 'agent-host', 'sessions');
const grokLegacySessionsRoot = (home, env = process.env) =>
  path.join(grokHome(home, env), 'sessions');
const isSafeGrokSessionId = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

const parseJsonLines = (text) => {
  const values = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      values.push(JSON.parse(line));
    } catch {
      // A partial trailing line (session still being written, or a head/tail
      // slice cut mid-record) is expected; skip it.
    }
  }
  return values;
};

const readSlice = async (filePath, start, length) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
};

// Finish the record crossing the head budget. Image attachments can make a
// single user message larger than that budget; discarding it would hide the
// session. Decode only after joining bytes so split UTF-8 characters survive.
const readHead = async (filePath, size) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const chunks = [];
    let position = 0;
    while (position < size) {
      const buffer = Buffer.alloc(Math.min(position === 0 ? SCAN_HEAD_BYTES : SCAN_TAIL_BYTES, size - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      // The first chunk ends at the budget; later chunks finish its record.
      const end = position === 0 ? (chunk.at(-1) === 10 ? chunk.length - 1 : -1) : chunk.indexOf(10);
      chunks.push(end >= 0 ? chunk.subarray(0, end + 1) : chunk);
      position += bytesRead;
      if (end >= 0) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
};

// Head and tail normally avoid reading the full transcript during the scan.
const readHeadAndTail = async (filePath, size) => {
  if (size <= SCAN_HEAD_BYTES + SCAN_TAIL_BYTES) {
    const text = await fs.readFile(filePath, 'utf8');
    return { head: text, tail: '' };
  }
  const [head, tail] = await Promise.all([
    readHead(filePath, size),
    readSlice(filePath, size - SCAN_TAIL_BYTES, SCAN_TAIL_BYTES),
  ]);
  // The head ends at a record boundary; drop only the tail's partial record.
  return {
    head,
    tail: tail.slice(tail.indexOf('\n') + 1),
  };
};

const pathExists = async (value) => {
  if (typeof value !== 'string' || !value) return false;
  try {
    return (await fs.stat(value)).isDirectory();
  } catch {
    return false;
  }
};

// Bare slash commands ("/model", "/clear") make poor titles.
const titleFromPrompts = (prompts) =>
  titleFromText(prompts.find((text) => text && !/^\/\S+$/.test(text.trim())) ?? prompts[0]);

const titleFromText = (text) => {
  const line = String(text ?? '')
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : line;
};

const PREVIEW_MAX_CHARS = 160;
const previewFromText = (text) => {
  const collapsed = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  return collapsed.length > PREVIEW_MAX_CHARS
    ? `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`
    : collapsed;
};

const latestIsoTimestamp = (...values) => {
  let best = '';
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const raw of values) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = raw.trim();
    }
  }
  return best;
};

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

// Agent SDK and `claude -p` sessions (entrypoint sdk-ts / sdk-cli) are
// Orion's own runs or scripts; only interactive sessions are importable.
const isInteractiveClaudeEntrypoint = (entrypoint) =>
  typeof entrypoint !== 'string' || !entrypoint.startsWith('sdk');

const CLAUDE_COMMAND_NAME = /<command-name>\s*([^<]*?)\s*<\/command-name>/;
const CLAUDE_COMMAND_ARGS = /<command-args>\s*([\s\S]*?)\s*<\/command-args>/;
const CLAUDE_BASH_INPUT = /<bash-input>\s*([\s\S]*?)\s*<\/bash-input>/;
// Harness-injected user-role text that the user never typed.
const CLAUDE_INJECTED_PREFIXES = [
  '<system-reminder>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<local-command-caveat>',
  '<bash-stdout>',
  '<bash-stderr>',
  '<task-notification>',
  '<user-prompt-submit-hook>',
  'Caveat: The messages below were generated by the user while running local commands',
];

const claudeUserText = (content) => {
  const texts =
    typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text)
        : [];
  const kept = [];
  for (const raw of texts) {
    const text = raw.trim();
    if (!text) continue;
    const command = text.match(CLAUDE_COMMAND_NAME);
    if (command) {
      const args = text.match(CLAUDE_COMMAND_ARGS)?.[1]?.trim();
      kept.push(args ? `${command[1]} ${args}` : command[1]);
      continue;
    }
    const bash = text.match(CLAUDE_BASH_INPUT);
    if (bash) {
      kept.push(`! ${bash[1]}`);
      continue;
    }
    if (CLAUDE_INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix))) continue;
    if (/^\[Request interrupted by user/.test(text)) continue;
    kept.push(text);
  }
  return kept.join('\n\n');
};

const isClaudeTranscriptLine = (value) =>
  (value?.type === 'user' || value?.type === 'assistant') && !value.isSidechain;

const isClaudeUserPrompt = (value) =>
  value?.type === 'user' &&
  !value.isSidechain &&
  !value.isMeta &&
  !value.isCompactSummary &&
  Boolean(claudeUserText(value.message?.content));

const claudeTitleFrom = (values) => {
  let custom = '';
  let ai = '';
  let summary = '';
  for (const value of values) {
    if (value?.type === 'custom-title' && typeof value.customTitle === 'string') custom = value.customTitle;
    else if (value?.type === 'ai-title' && typeof value.aiTitle === 'string') ai = value.aiTitle;
    else if (value?.type === 'summary' && typeof value.summary === 'string') summary = value.summary;
  }
  return (custom || ai || summary).trim();
};

const scanClaudeSession = async (filePath, stats) => {
  const { head, tail } = await readHeadAndTail(filePath, stats.size);
  const headValues = parseJsonLines(head);
  const tailValues = tail ? parseJsonLines(tail) : [];
  const first = headValues.find((value) => isClaudeTranscriptLine(value) && value.sessionId);
  if (!first) return null;
  if (!isInteractiveClaudeEntrypoint(first.entrypoint)) return null;
  const prompts = headValues.filter(isClaudeUserPrompt);
  const firstPrompt = prompts[0];
  // A session that never got past a local command (/model, /clear) has
  // nothing to continue.
  if (!firstPrompt || !headValues.some((value) => value?.type === 'assistant' && !value.isSidechain)) {
    if (stats.size <= SCAN_HEAD_BYTES + SCAN_TAIL_BYTES) return null;
  }
  if (!firstPrompt) return null;
  const promptTexts = [...prompts, ...tailValues.filter(isClaudeUserPrompt)]
    .map((value) => claudeUserText(value.message?.content))
    .filter((text) => text && !/^\/\S+$/.test(text.trim()));
  const title = claudeTitleFrom([...headValues, ...tailValues]) || titleFromPrompts(promptTexts);
  const preview = previewFromText(promptTexts.at(-1) ?? promptTexts[0] ?? '');
  const lastTimestamp = [...tailValues, ...headValues]
    .map((value) => value?.timestamp)
    .filter((value) => typeof value === 'string')
    .sort()
    .at(-1);
  return {
    providerId: 'claude',
    sessionId: first.sessionId,
    filePath,
    cwd: first.cwd ?? firstPrompt.cwd ?? null,
    title,
    ...(preview && preview !== title ? { preview } : {}),
    createdAt: first.timestamp ?? new Date(stats.birthtimeMs || stats.mtimeMs).toISOString(),
    updatedAt: lastTimestamp ?? new Date(stats.mtimeMs).toISOString(),
  };
};

const listClaudeSessionFiles = async (home) => {
  const root = claudeProjectsRoot(home);
  let projectDirs;
  try {
    projectDirs = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(root, dir.name);
    // Top-level <session>.jsonl only; <session>/subagents/*.jsonl are
    // sidechain transcripts of a parent session.
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path.join(dirPath, entry.name));
    }
  }
  return files;
};

// Claude transcripts are a tree (rewinds and edits fork it). Walk back from
// the newest line to recover the branch the conversation actually ended on;
// compaction boundaries reconnect through logicalParentUuid.
const claudeActiveBranch = (values) => {
  const byUuid = new Map();
  let leaf = null;
  values.forEach((value, index) => {
    if (typeof value?.uuid !== 'string' || value.isSidechain) return;
    byUuid.set(value.uuid, { value, index });
    if (value.type === 'user' || value.type === 'assistant') leaf = value;
  });
  if (!leaf) return [];
  const branch = [];
  const seen = new Set();
  let cursor = byUuid.get(leaf.uuid);
  let brokenChain = false;
  while (cursor && !seen.has(cursor.value.uuid)) {
    seen.add(cursor.value.uuid);
    branch.push(cursor);
    const parentId = cursor.value.parentUuid ?? cursor.value.logicalParentUuid;
    cursor = typeof parentId === 'string' ? byUuid.get(parentId) : undefined;
    if (typeof parentId === 'string' && !cursor) brokenChain = true;
  }
  // A parent that isn't in the file means the tree can't be trusted; showing
  // every line in file order beats silently dropping the conversation's start.
  if (brokenChain) return values.filter((value) => !value?.isSidechain);
  return branch.sort((a, b) => a.index - b.index).map((entry) => entry.value);
};

const newMessageId = () => crypto.randomUUID();

// Accumulates provider transcript records into Orion's message shape: one
// user message per prompt and one completed agent-run message per turn, with
// tool activity interleaved at the text offset it happened at.
const clampImportedActivity = (activity) => {
  const next = { ...activity };
  if (next.input) next.input = clampToolText(next.input, 'head', IMPORT_TOOL_TEXT_LIMIT);
  if (next.output) next.output = clampToolText(next.output, 'both', IMPORT_TOOL_TEXT_LIMIT);
  if (next.detail && next.type === 'thought') next.detail = clampToolText(next.detail, 'head', IMPORT_TOOL_TEXT_LIMIT);
  for (const field of ['input', 'output', 'detail']) if (next[field] === undefined) delete next[field];
  return next;
};

const createTranscriptBuilder = (providerId) => {
  const messages = [];
  let turn = null;
  const activitiesByCall = new Map();

  const closeTurn = () => {
    if (!turn) return;
    if (turn.content.trim() || turn.activities.length > 0) {
      messages.push({
        id: turn.id,
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: turn.content.trim(),
        activities: turn.activities.map(clampImportedActivity),
        ts: turn.startedAt,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        ...(turn.modelId ? { modelId: turn.modelId } : {}),
        ...(turn.externalId ? { externalId: turn.externalId } : {}),
      });
    }
    turn = null;
    activitiesByCall.clear();
  };

  const ensureTurn = (ts, externalId = null) => {
    if (!turn) {
      turn = {
        id: newMessageId(),
        content: '',
        activities: [],
        startedAt: ts,
        completedAt: ts,
        modelId: null,
        externalId: typeof externalId === 'string' && externalId ? externalId : null,
      };
    } else if (!turn.externalId && typeof externalId === 'string' && externalId) {
      turn.externalId = externalId;
    }
    if (ts) turn.completedAt = ts;
    return turn;
  };

  return {
    userPrompt(text, ts, externalId = null) {
      closeTurn();
      messages.push({
        id: newMessageId(),
        role: 'user',
        content: text,
        ts,
        ...(typeof externalId === 'string' && externalId ? { externalId } : {}),
      });
    },
    userPrompts() {
      return messages.filter((message) => message.role === 'user').map((message) => message.content);
    },
    rollbackUserTurns(count) {
      // Include the buffered reply and its tools in the removal. A user
      // prompt without a reply still counts as a turn for Codex rewinds.
      closeTurn();
      let start = messages.length;
      for (let index = messages.length - 1; index >= 0 && count > 0; index -= 1) {
        if (messages[index].role !== 'user') continue;
        start = index;
        count -= 1;
      }
      messages.splice(count > 0 ? 0 : start);
      return messages.findLast((message) => message.role === 'agent' && message.modelId)?.modelId ?? null;
    },
    agentText(text, ts, model, externalId = null) {
      const trimmed = String(text ?? '').trim();
      if (!trimmed) return;
      const current = ensureTurn(ts, externalId);
      if (model) current.modelId = `${providerId}:${model}`;
      current.content = current.content ? `${current.content}\n\n${trimmed}` : trimmed;
    },
    activity(activity, ts, callId, model, externalId = null) {
      if (!activity) return;
      const current = ensureTurn(ts, externalId);
      if (model) current.modelId = `${providerId}:${model}`;
      const { updateForKey: _ignored, key: _key, ...rest } = activity;
      const entry = {
        status: 'done',
        ...rest,
        id: newMessageId(),
        ts: ts ?? current.completedAt,
        contentOffset: current.content.length,
      };
      if (entry.status === 'running' || entry.status === 'waiting') entry.status = 'done';
      current.activities.push(entry);
      if (callId) activitiesByCall.set(callId, entry);
    },
    toolResult(callId, output, { isError = false, exitCode } = {}) {
      const entry = activitiesByCall.get(callId);
      if (!entry) return;
      const text = formatToolOutput(output);
      if (text) entry.output = text;
      if (typeof exitCode === 'number') entry.exitCode = exitCode;
      if (isError || (typeof exitCode === 'number' && exitCode !== 0)) entry.status = 'error';
    },
    finish() {
      closeTurn();
      // Local slash commands (/model, /clear, /cost) never reach the model;
      // alone they are UI noise with no reply under them.
      return messages
        .filter(
          (message, index) =>
            message.role !== 'user' ||
            !/^\/\S+$/.test(message.content.trim()) ||
            messages[index + 1]?.role === 'agent'
        )
        .map((message, index) => ({
          ...message,
          sourceTurnIndex: index,
        }));
    },
  };
};

const sourceCountsForMessages = (messages, { isPlaceholder = false } = {}) => {
  if (isPlaceholder || !Array.isArray(messages) || messages.length === 0) {
    return { sourceTurnCount: 0, sourceMessageCount: 0 };
  }
  let userCount = 0;
  let agentCount = 0;
  for (const message of messages) {
    if (message?.role === 'user') userCount += 1;
    else if (message?.role === 'agent') agentCount += 1;
  }
  return {
    sourceTurnCount: Math.max(userCount, agentCount),
    sourceMessageCount: messages.length,
  };
};

/**
 * Symlink-safe, no-follow file reader verifying every directory segment under
 * `rootDir` with `lstat`, checking `realpath` containment, opening with
 * `O_RDONLY | O_NOFOLLOW`, and verifying `fstat` regular-file identity matches
 * `(dev, ino)` before reading.
 */
const readSafeFileUnderRoot = async (rootDir, targetFilePath, { requiredExtension = '.jsonl' } = {}) => {
  if (typeof rootDir !== 'string' || !rootDir || typeof targetFilePath !== 'string' || !targetFilePath) {
    return { status: 'unsafe' };
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetFilePath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { status: 'unsafe' };
  }
  const segments = relative.split(path.sep);
  if (
    segments.length === 0 ||
    segments.some((seg) => !seg || seg === '.' || seg === '..') ||
    (requiredExtension && !segments.at(-1).endsWith(requiredExtension))
  ) {
    return { status: 'unsafe' };
  }

  let rootStat;
  try {
    rootStat = await fs.lstat(resolvedRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { status: 'unsafe' };

  let realRoot;
  try {
    realRoot = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }

  let current = realRoot;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'error' };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'unsafe' };
  }

  const leafPath = path.join(current, segments.at(-1));
  let leafStat;
  try {
    leafStat = await fs.lstat(leafPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) return { status: 'unsafe' };

  let realLeaf;
  try {
    realLeaf = await fs.realpath(leafPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  const expectedRealLeaf = path.join(realRoot, ...segments);
  if (realLeaf !== expectedRealLeaf || !realLeaf.startsWith(`${realRoot}${path.sep}`)) {
    return { status: 'unsafe' };
  }

  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let handle = null;
  try {
    handle = await fs.open(leafPath, openFlags);
    const fhStat = await handle.stat();
    if (!fhStat.isFile() || fhStat.dev !== leafStat.dev || fhStat.ino !== leafStat.ino) {
      return { status: 'unsafe' };
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    return { status: 'ok', content };
  } catch (error) {
    if (error?.code === 'ELOOP') return { status: 'unsafe' };
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  } finally {
    await handle?.close().catch(() => {});
  }
};

const convertClaudeSession = async (filePath, { content = null } = {}) => {
  const raw = typeof content === 'string' ? content : await fs.readFile(filePath, 'utf8');
  const values = parseJsonLines(raw);
  const first = values.find((value) => isClaudeTranscriptLine(value) && value.sessionId);
  if (!first || !isInteractiveClaudeEntrypoint(first.entrypoint)) return null;

  const builder = createTranscriptBuilder('claude');
  let model = null;
  for (const value of claudeActiveBranch(values)) {
    const ts = typeof value.timestamp === 'string' ? value.timestamp : undefined;
    const externalId = typeof value.uuid === 'string' && value.uuid ? `claude:${value.uuid}` : null;
    const contentBlocks = value.message?.content;
    if (value.type === 'user') {
      if (Array.isArray(contentBlocks)) {
        for (const block of contentBlocks) {
          if (block?.type !== 'tool_result') continue;
          builder.toolResult(block.tool_use_id, block.content, { isError: block.is_error === true });
        }
      }
      if (isClaudeUserPrompt(value)) builder.userPrompt(claudeUserText(contentBlocks), ts, externalId);
      continue;
    }
    if (value.type !== 'assistant' || !Array.isArray(contentBlocks)) continue;
    if (typeof value.message?.model === 'string' && !value.message.model.startsWith('<')) {
      model = value.message.model;
    }
    for (const block of contentBlocks) {
      if (block?.type === 'text') {
        builder.agentText(block.text, ts, model, externalId);
      } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
        builder.activity(
          { type: 'thought', title: 'Reasoning', detail: block.thinking.trim() },
          ts,
          null,
          model,
          externalId
        );
      } else if (block?.type === 'tool_use') {
        builder.activity(activityFromCandidate(block), ts, block.id, model, externalId);
      }
    }
  }
  const messages = builder.finish();
  if (!messages.some((message) => message.role === 'agent')) return null;
  const lastMessage = messages.at(-1);
  return {
    providerId: 'claude',
    sessionId: first.sessionId,
    cwd: first.cwd ?? null,
    title: claudeTitleFrom(values) || titleFromPrompts(builder.userPrompts()),
    createdAt: first.timestamp ?? messages[0]?.ts,
    updatedAt: latestIsoTimestamp(lastMessage?.completedAt, lastMessage?.ts, first.timestamp) || undefined,
    ...sourceCountsForMessages(messages),
    model,
    messages,
  };
};

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

// Interactive Codex clients (CLI/TUI, desktop app, IDE extension) all report a
// codex* originator. codex_exec is non-interactive; "orion" is Orion itself.
const isInteractiveCodexMeta = (meta) =>
  typeof meta?.originator === 'string' &&
  /^codex/i.test(meta.originator) &&
  meta.originator !== 'codex_exec' &&
  typeof meta.source !== 'object' &&
  meta.thread_source !== 'subagent' &&
  !meta.parent_thread_id;

// Context Codex injects as user-role messages. Only consulted for old
// rollouts that lack the user_message events carrying the typed prompt.
const CODEX_INJECTED_USER_PREFIXES = [
  '<environment_context>',
  '<user_instructions>',
  '<recommended_plugins>',
  '<permissions',
  '<app-context>',
  '<turn_aborted>',
  '<user_shell_command>',
  '<INSTRUCTIONS>',
  '# AGENTS.md instructions',
];

const codexContentText = (content) =>
  Array.isArray(content)
    ? content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n')
    : typeof content === 'string'
      ? content
      : '';

// A prompt can consist solely of images. Keep a visible placeholder and a
// user-turn boundary even when there is no text to render or use as a title.
const codexUserContentText = (content) => {
  const text = codexContentText(content).trim();
  if (text) return text;
  const hasImage = Array.isArray(content) && content.some((part) =>
    ['input_image', 'image', 'local_image'].includes(part?.type)
  );
  return hasImage ? 'Attached image' : '';
};

// Codex appends memory citations as inline markup its own UI hides.
const stripCodexCitations = (text) => text.replace(/\s*<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g, '');

const codexEventUserText = (payload) => {
  if (payload?.type === 'user_message' && typeof payload.message === 'string') {
    const text = stripPromptSuggestionInstruction(payload.message.trim());
    const hasImage = [payload.images, payload.local_images].some((images) => Array.isArray(images) && images.length > 0);
    return text || (hasImage ? 'Attached image' : '');
  }
  if (payload?.type === 'item_completed' && payload.item?.type === 'UserMessage') {
    return stripPromptSuggestionInstruction(codexUserContentText(payload.item.content));
  }
  return null;
};

const codexResponseUserText = (payload) => {
  if (payload?.type !== 'message' || payload.role !== 'user') return null;
  const text = stripPromptSuggestionInstruction(codexUserContentText(payload.content));
  if (CODEX_INJECTED_USER_PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  return text;
};

const readCodexSessionNames = async (home) => {
  const names = new Map();
  try {
    for (const entry of parseJsonLines(await fs.readFile(codexSessionIndexPath(home), 'utf8'))) {
      if (typeof entry?.id === 'string' && typeof entry.thread_name === 'string' && entry.thread_name.trim()) {
        names.set(entry.id, entry.thread_name.trim());
      }
    }
  } catch {}
  return names;
};

const scanCodexSession = async (filePath, stats, names) => {
  const { head, tail } = await readHeadAndTail(filePath, stats.size);
  const headValues = parseJsonLines(head);
  const meta = headValues[0]?.type === 'session_meta' ? headValues[0].payload : null;
  if (!meta || typeof meta.id !== 'string' || !isInteractiveCodexMeta(meta)) return null;
  const firstPrompt =
    headValues.map((value) => (value?.type === 'event_msg' ? codexEventUserText(value.payload) : null)).find((text) => text !== null) ??
    headValues.map((value) => (value?.type === 'response_item' ? codexResponseUserText(value.payload) : null)).find((text) => text !== null);
  // Large sessions can push the first prompt past the scanned head; they
  // still get imported and titled from the full transcript.
  if (firstPrompt == null && stats.size <= SCAN_HEAD_BYTES + SCAN_TAIL_BYTES) return null;
  const tailValues = parseJsonLines(tail);
  const extractCodexPrompts = (records) =>
    records
      .map((value) =>
        value?.type === 'event_msg'
          ? codexEventUserText(value.payload)
          : value?.type === 'response_item'
            ? codexResponseUserText(value.payload)
            : null
      )
      .filter((text) => typeof text === 'string' && text.trim());
  const lastPrompt =
    extractCodexPrompts(tailValues).at(-1) ??
    extractCodexPrompts(headValues).at(-1) ??
    firstPrompt;
  const title = names.get(meta.id) || titleFromText(firstPrompt) || 'Codex conversation';
  const preview = previewFromText(lastPrompt ?? firstPrompt ?? '');
  const lastTimestamp = [...tailValues, ...headValues]
    .map((value) => value?.timestamp)
    .filter((value) => typeof value === 'string')
    .sort()
    .at(-1);
  return {
    providerId: 'codex',
    sessionId: meta.id,
    filePath,
    cwd: meta.cwd ?? null,
    title,
    ...(preview && preview !== title ? { preview } : {}),
    createdAt: meta.timestamp ?? headValues[0].timestamp,
    updatedAt: lastTimestamp ?? new Date(stats.mtimeMs).toISOString(),
  };
};

const listCodexSessionFiles = async (home) => {
  try {
    const entries = await fs.readdir(codexSessionsRoot(home), { recursive: true });
    return entries
      .filter((entry) => entry.endsWith('.jsonl'))
      .map((entry) => path.join(codexSessionsRoot(home), entry));
  } catch {
    return [];
  }
};

const parseJsonMaybe = (value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

const codexShellCommand = (args) => {
  const command = args?.command ?? args?.cmd;
  if (Array.isArray(command)) {
    // ["bash", "-lc", "<script>"] reads best as just the script.
    if (command.length === 3 && /(^|\/)(ba|z)?sh$/.test(command[0]) && command[1].startsWith('-')) {
      return command[2];
    }
    return command.join(' ');
  }
  return typeof command === 'string' ? command : null;
};

const codexToolActivity = (name, rawArgs) => {
  const args = parseJsonMaybe(rawArgs);
  const command = ['shell', 'shell_command', 'exec_command', 'local_shell'].includes(name)
    ? codexShellCommand(args)
    : null;
  if (command) {
    return {
      type: 'command',
      kind: 'execute',
      title: `Command - ${stringifySummary(command, 80)}`,
      detail: stringifySummary(command),
      input: formatToolInput(command),
    };
  }
  // Code-mode Codex runs tools from a JS cell; its first shell command is
  // the best one-line summary of what the cell did.
  if (name === 'exec' && typeof args === 'string') {
    const firstCommand = args.match(/\bcmd\s*:\s*("(?:[^"\\]|\\.)*")/)?.[1];
    const summary = firstCommand ? String(parseJsonMaybe(firstCommand)) : args;
    return {
      type: 'command',
      kind: 'execute',
      title: `Command - ${stringifySummary(summary, 80)}`,
      detail: stringifySummary(summary),
      input: formatToolInput(args),
    };
  }
  if (name === 'update_plan' && Array.isArray(args?.plan)) {
    const plan = codexPlanActivity(args.plan);
    if (plan) {
      const { key: _key, ...rest } = plan;
      return { ...rest, status: 'done' };
    }
  }
  if (name === 'apply_patch') {
    const patch = typeof args === 'string' ? args : args?.input ?? args?.patch;
    const files = [...String(patch ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(
      (match) => match[1]
    );
    return {
      type: 'tool',
      kind: 'edit',
      title: files.length === 1 ? `Edit ${path.basename(files[0])}` : `File changes (${files.length})`,
      detail: stringifySummary(files.join(', ')),
      input: formatToolInput(patch),
    };
  }
  return {
    type: 'tool',
    title: `Tool - ${name || 'tool'}`,
    detail: summarizeToolInput(args),
    input: formatToolInput(rawArgs),
  };
};

// function_call_output bodies are sometimes a JSON envelope
// ({"output": "...", "metadata": {"exit_code": 0}}) rather than plain text.
const codexToolOutput = (raw) => {
  const parsed = parseJsonMaybe(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'output' in parsed) {
    return { output: parsed.output, exitCode: parsed.metadata?.exit_code };
  }
  return { output: raw };
};

const convertCodexSession = async (filePath, names, { content = null } = {}) => {
  const raw = typeof content === 'string' ? content : await fs.readFile(filePath, 'utf8');
  const values = parseJsonLines(raw);
  const meta = values[0]?.type === 'session_meta' ? values[0].payload : null;
  if (!meta || typeof meta.id !== 'string' || !isInteractiveCodexMeta(meta)) return null;

  // Rollouts record the user's typed prompt as an event; the matching
  // response_item also exists but alongside injected context. Prefer events
  // and fall back to filtered response items for old rollouts without them.
  const hasUserEvents = values.some((value) => value?.type === 'event_msg' && codexEventUserText(value.payload) !== null);
  const builder = createTranscriptBuilder('codex');
  let model = null;
  for (const value of values) {
    const ts = typeof value?.timestamp === 'string' ? value.timestamp : undefined;
    const payload = value?.payload;
    const externalId =
      typeof payload?.id === 'string' && payload.id
        ? `codex:${payload.id}`
        : typeof payload?.item?.id === 'string' && payload.item.id
          ? `codex:${payload.item.id}`
          : null;
    if (value?.type === 'turn_context' && typeof payload?.model === 'string') {
      model = payload.model;
      continue;
    }
    if (value?.type === 'event_msg') {
      if (payload?.type === 'thread_rolled_back') {
        if (Number.isSafeInteger(payload.num_turns) && payload.num_turns > 0) {
          const modelId = builder.rollbackUserTurns(payload.num_turns);
          // A context record from a discarded turn must not choose the
          // imported model or label a subsequent replacement reply.
          model = modelId?.slice('codex:'.length) ?? null;
        }
        continue;
      }
      const text = hasUserEvents ? codexEventUserText(payload) : null;
      if (text !== null) builder.userPrompt(text.trim(), ts, externalId);
      continue;
    }
    if (value?.type !== 'response_item' || !payload) continue;
    switch (payload.type) {
      case 'message': {
        if (payload.role === 'user') {
          const text = hasUserEvents ? null : codexResponseUserText(payload);
          if (text !== null) builder.userPrompt(text, ts, externalId);
        } else if (payload.role === 'assistant') {
          builder.agentText(stripPromptSuggestions(stripCodexCitations(codexContentText(payload.content))), ts, model, externalId);
        }
        break;
      }
      case 'reasoning': {
        const summary = (Array.isArray(payload.summary) ? payload.summary : [])
          .map((part) => (typeof part?.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('\n\n')
          .trim();
        if (summary) builder.activity({ type: 'thought', title: 'Reasoning', detail: summary }, ts, null, model, externalId);
        break;
      }
      case 'function_call':
        builder.activity(codexToolActivity(payload.name, payload.arguments), ts, payload.call_id, model, externalId);
        break;
      case 'custom_tool_call':
        builder.activity(codexToolActivity(payload.name, payload.input), ts, payload.call_id, model, externalId);
        break;
      case 'local_shell_call':
        builder.activity(
          codexToolActivity('local_shell', payload.action),
          ts,
          payload.call_id ?? payload.id,
          model,
          externalId
        );
        break;
      case 'web_search_call': {
        const query = payload.action?.query ?? payload.action?.queries?.join(', ') ?? '';
        builder.activity(
          { type: 'tool', kind: 'search', title: 'Web search', detail: stringifySummary(query), input: formatToolInput(query) },
          ts,
          null,
          model,
          externalId
        );
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'local_shell_call_output': {
        const { output, exitCode } = codexToolOutput(payload.output);
        builder.toolResult(payload.call_id, output, { exitCode });
        break;
      }
      default:
        break;
    }
  }
  const messages = builder.finish();
  if (!messages.some((message) => message.role === 'agent')) return null;
  const lastMessage = messages.at(-1);
  return {
    providerId: 'codex',
    sessionId: meta.id,
    cwd: meta.cwd ?? null,
    title: names.get(meta.id) || titleFromPrompts(builder.userPrompts()) || 'Codex conversation',
    createdAt: meta.timestamp ?? messages[0]?.ts,
    updatedAt: latestIsoTimestamp(lastMessage?.completedAt, lastMessage?.ts, meta.timestamp) || undefined,
    ...sourceCountsForMessages(messages),
    model,
    messages,
  };
};

// ---------------------------------------------------------------------------
// Antigravity (ACP `session/list` + local read-only `transcript.jsonl`)
// ---------------------------------------------------------------------------

const isAntigravityAuthError = (error) =>
  error?.code === -32000 || /auth|sign.?in|log.?in|credential|unauthenticated/i.test(error?.message ?? '');

const isDurangoTempCwd = (cwd) => {
  if (typeof cwd !== 'string' || !cwd) return false;
  const base = path.basename(cwd);
  return DURANGO_ANTIGRAVITY_TEMP_PREFIXES.some((prefix) => base.startsWith(prefix));
};

const normalizePathForCompare = (value) => {
  if (typeof value !== 'string' || !value.trim()) return '';
  const resolved = path.resolve(value.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * Lists Antigravity conversations via ACP `session/list` over `agy acp`.
 * Handles pagination (`nextCursor`), optional `cwd` filtering, clean shutdown,
 * and graceful fallback when `agy` is missing, older, or not signed in.
 */
export const listAntigravityAcpSessions = async ({
  cwd = null,
  timeoutMs = ANTIGRAVITY_LIST_TIMEOUT_MS,
  maxPages = ANTIGRAVITY_LIST_MAX_PAGES,
  command = null,
  spawnFn = spawn,
  clientVersion = '0.0.0',
} = {}) => {
  const agyBin = command || (spawnFn === spawn ? await resolveCommandPath('agy') : 'agy');
  if (!agyBin) {
    return { ok: false, reason: 'not-installed', sessions: [] };
  }

  let child = null;
  let timer = null;
  const pending = new Map();
  let nextId = 1;
  let closed = false;

  const failAll = (error) => {
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  let unregisterProbe = () => {};

  const cleanup = async () => {
    unregisterProbe();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {}
    try {
      if (child.exitCode === undefined && child.signalCode === undefined) {
        child.kill?.();
      } else {
        await killAgentChild(child);
      }
    } catch {}
  };

  try {
    child = spawnFn(agyBin, ['acp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      ...(spawnFn === spawn && process.platform !== 'win32' ? { detached: true } : {}),
    });
    if (spawnFn === spawn && child) {
      unregisterProbe = trackActiveProbeChild(child);
    }
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' ? 'not-installed' : 'error',
      sessions: [],
    };
  }

  // Prevent EPIPE / write-after-close from surfacing as an unhandled stream error.
  child.stdin?.on('error', () => {});
  // Set UTF-8 encoding so multi-byte characters split across pipe chunks decode cleanly.
  child.stdout?.setEncoding?.('utf8');

  let buffer = '';
  child.stdout?.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || 'ACP request failed');
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });
  // Drain stderr so the child never blocks on a full pipe.
  child.stderr?.on('data', () => {});
  child.on('error', (error) => {
    closed = true;
    failAll(error);
  });
  child.on('close', () => {
    closed = true;
    failAll(new Error('Antigravity ACP process exited unexpectedly'));
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed || !child?.stdin) {
        reject(new Error('Antigravity ACP connection closed'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Timed out listing Antigravity sessions');
      err.code = 'ETIMEDOUT';
      failAll(err);
      reject(err);
    }, timeoutMs);
  });

  try {
    const run = async () => {
      const initResult = await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'durango-code', version: clientVersion },
      });
      const caps = initResult?.agentCapabilities;
      const canList = Boolean(caps?.sessionCapabilities?.list || caps?.session_capabilities?.list);
      if (!canList) {
        return { ok: false, reason: 'unsupported', sessions: [] };
      }

      const sessions = [];
      const seenIds = new Set();
      const seenCursors = new Set();
      let cursor = null;
      let truncated = false;

      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const params = {};
        if (typeof cwd === 'string' && cwd.trim()) params.cwd = cwd.trim();
        if (cursor) params.cursor = cursor;
        const page = await request('session/list', params);
        const rawSessions = Array.isArray(page?.sessions) ? page.sessions : [];
        for (const item of rawSessions) {
          const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
          if (!isSafeAntigravitySessionId(sessionId) || seenIds.has(sessionId)) continue;
          seenIds.add(sessionId);
          sessions.push({
            sessionId,
            cwd: typeof item?.cwd === 'string' ? item.cwd.trim() : '',
            title: typeof item?.title === 'string' ? item.title.trim() : '',
            createdAt: typeof item?.createdAt === 'string' ? item.createdAt.trim() : '',
            updatedAt: typeof item?.updatedAt === 'string' ? item.updatedAt.trim() : '',
          });
        }
        const nextCursor =
          typeof page?.nextCursor === 'string' && page.nextCursor.trim()
            ? page.nextCursor.trim()
            : null;
        if (!nextCursor || seenCursors.has(nextCursor)) {
          cursor = null;
          break;
        }
        if (pageIndex === maxPages - 1) {
          truncated = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return { ok: true, sessions, truncated };
    };

    return await Promise.race([run(), timeoutPromise]);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, reason: 'not-installed', sessions: [] };
    if (isAntigravityAuthError(error)) return { ok: false, reason: 'not-signed-in', sessions: [] };
    return {
      ok: false,
      reason: error?.code === 'ETIMEDOUT' ? 'timeout' : 'error',
      error: error instanceof Error ? error.message : String(error),
      sessions: [],
    };
  } finally {
    await cleanup();
  }
};

const unwrapAntigravityUserText = (raw) => {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return stripPromptSuggestionInstruction((match ? match[1] : raw).trim());
};

const unquoteAntigravityArg = (value) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
};

const normalizeAntigravityToolArgs = (args) => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    out[key] = unquoteAntigravityArg(value);
  }
  return out;
};

const antigravityToolActivity = (call) => {
  const name = typeof call?.name === 'string' ? call.name.trim() : '';
  const args = normalizeAntigravityToolArgs(call?.args);
  const mcpCall = unwrapAntigravityMcpCall({ toolName: name, rawInput: args });
  if (mcpCall) {
    return {
      type: 'tool',
      kind: 'other',
      title: mcpCall.summary ? `${mcpCall.label} - ${stringifySummary(mcpCall.summary, 80)}` : mcpCall.label,
      ...(mcpCall.summary ? { detail: mcpCall.summary } : {}),
      input: formatToolInput(args),
    };
  }
  if (name === 'run_command') {
    const command = args?.CommandLine ?? args?.command ?? args?.commandLine ?? '';
    const commandPreview = meaningfulCommandLine(command);
    const summary = String(args?.toolSummary || commandPreview || command || 'Command');
    const boundedDetail =
      typeof command === 'string' && command.trim()
        ? clampToolText(command, 'head', IMPORT_TOOL_TEXT_LIMIT)
        : stringifySummary(summary);
    return {
      type: 'command',
      kind: 'execute',
      title: `Command - ${stringifySummary(summary, 80)}`,
      detail: boundedDetail,
      input: formatToolInput(command || args),
    };
  }
  const label = antigravityToolLabel(name);
  const metaSummary = summarizeAntigravityMetaTool(name, args);
  if (metaSummary) {
    return {
      type: 'tool',
      title: `${label} - ${stringifySummary(metaSummary, 80)}`,
      detail: metaSummary,
      input: formatToolInput(args),
    };
  }
  const candidate = activityFromCandidate({ name: name || 'tool', input: args });
  if (label && candidate) {
    return {
      ...candidate,
      title: candidate.title || label,
    };
  }
  return (
    candidate ?? {
      type: 'tool',
      title: label || `Tool - ${name || 'tool'}`,
      detail: summarizeToolInput(args),
      input: formatToolInput(args),
    }
  );
};

const extractAntigravitySessionIdFromPath = (brainRoot, resolvedPath) => {
  const relative = path.relative(brainRoot, resolvedPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const segments = relative.split(path.sep);
  // <sessionId>/.system_generated/logs/transcript.jsonl
  if (
    segments.length !== 4 ||
    segments[1] !== '.system_generated' ||
    segments[2] !== 'logs' ||
    segments[3] !== 'transcript.jsonl'
  ) {
    return null;
  }
  return isSafeAntigravitySessionId(segments[0]) ? segments[0] : null;
};

/**
 * Symlink-safe, no-follow reader for `<brainRoot>/<sessionId>/.system_generated/logs/transcript.jsonl`.
 * Validates every segment with `lstat`, verifies `realpath` containment under
 * `brainRoot`, opens with `O_NOFOLLOW` where supported, and verifies the opened
 * handle's `fstat` matches `(dev, ino)` and is a regular file.
 * Returns `{ status: 'ok', content }`, `{ status: 'missing' }` (confirmed ENOENT),
 * `{ status: 'unsafe' }` (symlink/traversal/non-regular file), or `{ status: 'error' }`.
 */
const ANTIGRAVITY_SUMMARY_CHUNK_BYTES = 64 * 1024;
const ANTIGRAVITY_SUMMARY_MAX_LINE_BYTES = 256 * 1024;
const ANTIGRAVITY_SUMMARY_CACHE_MAX_ENTRIES = 2000;
const antigravitySummaryCache = new Map();

/**
 * Symlink-safe, no-follow opener for `<brainRoot>/<sessionId>/.system_generated/logs/transcript.jsonl`.
 * Validates every segment with `lstat`, verifies `realpath` containment under
 * `brainRoot`, opens with `O_NOFOLLOW` where supported, and verifies the opened
 * handle's `fstat` matches `(dev, ino)` and is a regular file.
 */
const openSafeAntigravityTranscript = async (brainRoot, sessionId) => {
  if (!isSafeAntigravitySessionId(sessionId)) return { status: 'unsafe' };
  let brainStat;
  try {
    brainStat = await fs.lstat(brainRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  if (brainStat.isSymbolicLink() || !brainStat.isDirectory()) return { status: 'unsafe' };

  let realBrainRoot;
  try {
    realBrainRoot = await fs.realpath(brainRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }

  let current = realBrainRoot;
  for (const segment of [sessionId, '.system_generated', 'logs']) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
      return { status: 'error' };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'unsafe' };
  }

  const leafPath = path.join(current, 'transcript.jsonl');
  let leafStat;
  try {
    leafStat = await fs.lstat(leafPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) return { status: 'unsafe' };

  let realLeaf;
  try {
    realLeaf = await fs.realpath(leafPath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
  const expectedRealLeaf = path.join(realBrainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  if (realLeaf !== expectedRealLeaf) return { status: 'unsafe' };

  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let handle = null;
  try {
    handle = await fs.open(leafPath, openFlags);
    const fhStat = await handle.stat();
    if (!fhStat.isFile() || fhStat.dev !== leafStat.dev || fhStat.ino !== leafStat.ino) {
      await handle.close().catch(() => {});
      return { status: 'unsafe' };
    }
    return { status: 'ok', handle, stat: fhStat, realLeaf };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error?.code === 'ELOOP') return { status: 'unsafe' };
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  }
};

const readSafeAntigravityTranscript = async (brainRoot, sessionId) => {
  const opened = await openSafeAntigravityTranscript(brainRoot, sessionId);
  if (opened.status !== 'ok') return { status: opened.status };
  try {
    const content = await opened.handle.readFile({ encoding: 'utf8' });
    return { status: 'ok', content };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'error' };
  } finally {
    await opened.handle.close().catch(() => {});
  }
};

const rememberAntigravitySummary = (key, stat, summary) => {
  if (antigravitySummaryCache.has(key)) {
    antigravitySummaryCache.delete(key);
  } else if (antigravitySummaryCache.size >= ANTIGRAVITY_SUMMARY_CACHE_MAX_ENTRIES) {
    const oldest = antigravitySummaryCache.keys().next().value;
    if (oldest !== undefined) antigravitySummaryCache.delete(oldest);
  }
  antigravitySummaryCache.set(key, {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    summary,
  });
};

/**
 * Lightweight, symlink-safe, memory-bounded summary of an Antigravity
 * `transcript.jsonl` cached by `(dev, ino, size, mtimeMs)` so repeated scans
 * are O(changed files) and never buffer full transcripts in memory.
 */
const inspectAntigravityTranscriptSummary = async (brainRoot, sessionId) => {
  const opened = await openSafeAntigravityTranscript(brainRoot, sessionId);
  if (opened.status !== 'ok') return null;

  const { handle, stat, realLeaf } = opened;
  try {
    const cached = antigravitySummaryCache.get(realLeaf);
    if (
      cached &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs
    ) {
      return cached.summary;
    }

    let userCount = 0;
    let agentTurnCount = 0;
    let inAgentTurn = false;
    let lastUserText = '';
    let firstUserText = '';
    let lastAgentText = '';
    let lastTimestamp = '';

    const processRecord = (value) => {
      if (!value || typeof value !== 'object') return;
      if (typeof value.created_at === 'string' && value.created_at.trim()) {
        lastTimestamp = latestIsoTimestamp(lastTimestamp, value.created_at) || lastTimestamp;
      }
      if (value.type === 'USER_INPUT') {
        if (inAgentTurn) {
          agentTurnCount += 1;
          inAgentTurn = false;
        }
        const text = unwrapAntigravityUserText(value.content);
        if (text) {
          userCount += 1;
          if (!firstUserText) firstUserText = text;
          lastUserText = text;
        }
      } else if (value.type === 'PLANNER_RESPONSE') {
        const replyText =
          typeof value.content === 'string' && value.content.trim()
            ? value.content.trim()
            : typeof value.response === 'string' && value.response.trim()
              ? value.response.trim()
              : typeof value.text === 'string' && value.text.trim()
                ? value.text.trim()
                : '';
        const hasTools = Array.isArray(value.tool_calls) && value.tool_calls.length > 0;
        const hasThinking = typeof value.thinking === 'string' && value.thinking.trim().length > 0;
        if (replyText || hasTools || hasThinking) {
          inAgentTurn = true;
          if (replyText) lastAgentText = stripPromptSuggestions(replyText);
        }
      }
    };

    const processOversizedLinePrefix = (prefix) => {
      const tsMatch = prefix.match(/"created_at"\s*:\s*"([^"]+)"/);
      if (tsMatch?.[1]) {
        lastTimestamp = latestIsoTimestamp(lastTimestamp, tsMatch[1]) || lastTimestamp;
      }
      if (/"type"\s*:\s*"USER_INPUT"/.test(prefix)) {
        if (inAgentTurn) {
          agentTurnCount += 1;
          inAgentTurn = false;
        }
        userCount += 1;
      } else if (/"type"\s*:\s*"PLANNER_RESPONSE"/.test(prefix)) {
        inAgentTurn = true;
      }
    };

    const processLine = (lineChunks, truncated) => {
      if (lineChunks.length === 0) return;
      const lineText = Buffer.concat(lineChunks).toString('utf8').trim();
      if (!lineText) return;
      if (truncated) {
        processOversizedLinePrefix(lineText);
        return;
      }
      try {
        processRecord(JSON.parse(lineText));
      } catch {
        // Skip malformed or partial lines.
      }
    };

    const chunkBuf = Buffer.allocUnsafe(ANTIGRAVITY_SUMMARY_CHUNK_BYTES);
    let position = 0;
    let lineChunks = [];
    let lineBytes = 0;
    let lineTruncated = false;

    while (position < stat.size) {
      const { bytesRead } = await handle.read(
        chunkBuf,
        0,
        Math.min(ANTIGRAVITY_SUMMARY_CHUNK_BYTES, stat.size - position),
        position
      );
      if (bytesRead === 0) break;
      position += bytesRead;

      let start = 0;
      while (start < bytesRead) {
        const nl = chunkBuf.indexOf(10, start);
        const end = nl !== -1 && nl < bytesRead ? nl : bytesRead;
        if (!lineTruncated && end > start) {
          const remaining = ANTIGRAVITY_SUMMARY_MAX_LINE_BYTES - lineBytes;
          if (end - start <= remaining) {
            lineChunks.push(Buffer.from(chunkBuf.subarray(start, end)));
            lineBytes += end - start;
          } else {
            if (remaining > 0) {
              lineChunks.push(Buffer.from(chunkBuf.subarray(start, start + remaining)));
              lineBytes += remaining;
            }
            lineTruncated = true;
          }
        }
        if (nl !== -1 && nl < bytesRead) {
          processLine(lineChunks, lineTruncated);
          lineChunks = [];
          lineBytes = 0;
          lineTruncated = false;
          start = nl + 1;
        } else {
          break;
        }
      }
    }
    processLine(lineChunks, lineTruncated);

    if (inAgentTurn) agentTurnCount += 1;
    const messageCount = userCount + agentTurnCount;
    const preview = previewFromText(lastUserText || firstUserText || lastAgentText);
    const summary = {
      preview,
      turnCount: Math.max(userCount, agentTurnCount),
      messageCount,
      lastTimestamp: lastTimestamp || null,
    };
    rememberAntigravitySummary(realLeaf, stat, summary);
    return summary;
  } finally {
    await handle.close().catch(() => {});
  }
};

const convertAntigravitySession = async (brainRoot, summary = null) => {
  const sessionId = isSafeAntigravitySessionId(summary?.sessionId) ? summary.sessionId : null;
  if (!sessionId) return null;

  const transcriptRead = await readSafeAntigravityTranscript(brainRoot, sessionId);
  if (transcriptRead.status === 'unsafe' || transcriptRead.status === 'error') {
    return null;
  }

  const builder = createTranscriptBuilder('antigravity');
  let model = null;
  let firstTs = null;
  let pendingCallIds = [];

  if (transcriptRead.status === 'ok' && transcriptRead.content) {
    const values = parseJsonLines(transcriptRead.content);
    for (const value of values) {
      const ts = typeof value?.created_at === 'string' ? value.created_at : undefined;
      const externalId =
        typeof value?.step_index === 'number' && Number.isFinite(value.step_index)
          ? `antigravity:step:${value.step_index}`
          : null;
      if (ts && !firstTs) firstTs = ts;
      if (value?.type === 'USER_INPUT') {
        pendingCallIds = [];
        const text = unwrapAntigravityUserText(value.content);
        if (text) builder.userPrompt(text, ts, externalId);
        continue;
      }
      if (value?.type === 'PLANNER_RESPONSE') {
        if (typeof value.model === 'string' && value.model.trim()) {
          model = value.model.trim();
        }
        if (typeof value.thinking === 'string' && value.thinking.trim()) {
          builder.activity(
            { type: 'thought', title: 'Reasoning', detail: value.thinking.trim() },
            ts,
            null,
            model,
            externalId
          );
        }
        if (Array.isArray(value.tool_calls)) {
          for (const call of value.tool_calls) {
            const callId = newMessageId();
            builder.activity(antigravityToolActivity(call), ts, callId, model, externalId);
            pendingCallIds.push(callId);
          }
        }
        const replyText =
          typeof value.content === 'string' && value.content.trim()
            ? value.content
            : typeof value.response === 'string' && value.response.trim()
              ? value.response
              : typeof value.text === 'string' && value.text.trim()
                ? value.text
                : '';
        if (replyText) {
          builder.agentText(stripPromptSuggestions(replyText), ts, model, externalId);
        }
        continue;
      }
      if (value?.type === 'GENERIC' && pendingCallIds.length > 0) {
        const callId = pendingCallIds.shift();
        const statusUpper = typeof value.status === 'string' ? value.status.toUpperCase() : '';
        const isError =
          statusUpper === 'ERROR' ||
          statusUpper === 'FAILED' ||
          value.is_error === true ||
          Boolean(value.error);
        const exitCode =
          typeof value.exit_code === 'number'
            ? value.exit_code
            : typeof value.exitCode === 'number'
              ? value.exitCode
              : undefined;
        const output =
          typeof value.content === 'string'
            ? value.content
            : typeof value.error === 'string'
              ? value.error
              : '';
        builder.toolResult(callId, output, { isError, exitCode });
      }
    }
  }

  let messages = builder.finish();
  let isPlaceholder = false;
  if (messages.length === 0) {
    // Resume-only fallback is reserved strictly for genuinely missing transcripts
    // (`ENOENT`) or empty transcripts with a valid ACP workspace `cwd`.
    if (transcriptRead.status !== 'missing' && transcriptRead.status !== 'ok') return null;
    if (!summary?.cwd) return null;
    isPlaceholder = true;
    const fallbackTs = summary.updatedAt || summary.createdAt || new Date().toISOString();
    messages = [
      {
        id: newMessageId(),
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: 'Imported Antigravity conversation. Send a message below to resume it.',
        activities: [],
        ts: fallbackTs,
        startedAt: fallbackTs,
        completedAt: fallbackTs,
      },
    ];
  }

  const nativeTitle = titleFromText(summary?.title);
  const lastMessage = messages.at(-1);
  return {
    providerId: 'antigravity',
    sessionId,
    cwd: summary?.cwd ?? null,
    title: nativeTitle || titleFromPrompts(builder.userPrompts()) || 'Antigravity conversation',
    createdAt:
      summary?.createdAt ||
      firstTs ||
      messages[0]?.ts ||
      summary?.updatedAt ||
      new Date().toISOString(),
    updatedAt:
      latestIsoTimestamp(lastMessage?.completedAt, lastMessage?.ts, summary?.updatedAt, summary?.createdAt) ||
      undefined,
    ...sourceCountsForMessages(messages, { isPlaceholder }),
    model,
    messages,
  };
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * List importable Claude Code, Codex, and Antigravity sessions, newest first.
 * Sessions whose id is in excludeSessionIds (already linked to an Orion thread)
 * are skipped, as are sessions whose working directory no longer exists.
 */
// ---------------------------------------------------------------------------
// Grok (Grok 2.0 `agent-host/sessions/<id>/` and legacy `sessions/<cwd>/<id>/`)
// ---------------------------------------------------------------------------

const isoFromMsOrString = (value) => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return '';
};

const grokExportToolActivity = (line, index, { ts, contentOffset = 0 } = {}) => {
  const match = /^([A-Za-z][A-Za-z0-9 _-]{0,32}):\s*([\s\S]*)$/.exec(line.trim());
  const rawLabel = match ? match[1].trim() : 'Tool';
  const detail = match ? match[2].trim() : line.trim();
  const lower = rawLabel.toLowerCase();
  const kind =
    lower === 'execute' || lower === 'command' || lower === 'shell' || lower === 'bash'
      ? 'execute'
      : lower === 'edit' || lower === 'write' || lower === 'delete'
        ? 'edit'
        : lower === 'read' || lower === 'list' || lower === 'grep' || lower === 'glob'
          ? 'read'
          : lower.includes('search')
            ? 'search'
            : lower.includes('fetch')
              ? 'fetch'
              : lower === 'task' || lower === 'subagent'
                ? 'task'
                : 'tool';
  const titleLabel = kind === 'execute' ? 'Command' : rawLabel;
  return {
    id: newMessageId(),
    key: `grok-export-tool-${index}`,
    type: kind === 'execute' ? 'command' : 'tool',
    kind,
    title: detail ? `${titleLabel} - ${stringifySummary(detail, 80)}` : titleLabel,
    ...(detail ? { detail: clampToolText(detail, 'head', IMPORT_TOOL_TEXT_LIMIT) } : {}),
    status: 'done',
    contentOffset,
    ...(ts ? { ts } : {}),
  };
};

/**
 * Parse `grok export <sessionId>` Markdown (`## User`, `## Assistant`,
 * `## Tools`, optional `## Thinking`) into Orion transcript messages.
 */
export const parseGrokExportMarkdown = (markdown, { createdAt = '', updatedAt = '' } = {}) => {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const sections = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let current = null;
  let activeFence = null;
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!activeFence) activeFence = marker;
      else if (marker[0] === activeFence[0] && marker.length >= activeFence.length && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        activeFence = null;
      }
    }
    if (!activeFence) {
      const heading = /^##\s+(User|Assistant|Tools|Thinking|Reasoning)\s*$/i.exec(line);
      if (heading) {
        if (current) sections.push(current);
        current = { kind: heading[1].toLowerCase(), lines: [] };
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) sections.push(current);

  const fallbackTs = createdAt || updatedAt || new Date().toISOString();
  const messages = [];
  let activeAgent = null;
  let toolCounter = 0;
  let turnIndex = -1;

  const ensureAgent = () => {
    if (!activeAgent) {
      const ts = updatedAt || fallbackTs;
      activeAgent = {
        id: newMessageId(),
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: '',
        activities: [],
        ts,
        startedAt: ts,
        completedAt: ts,
        ...(turnIndex >= 0 ? { sourceTurnIndex: turnIndex } : {}),
      };
      messages.push(activeAgent);
    }
    return activeAgent;
  };

  for (const section of sections) {
    const body = section.lines.join('\n').trim();
    if (!body) continue;
    if (section.kind === 'user') {
      const cleaned = stripPromptSuggestionInstruction(body).trim();
      if (!cleaned) continue;
      activeAgent = null;
      turnIndex += 1;
      messages.push({
        id: newMessageId(),
        role: 'user',
        content: cleaned,
        ts: fallbackTs,
        sourceTurnIndex: turnIndex,
      });
    } else if (section.kind === 'assistant') {
      const cleaned = stripPromptSuggestions(body).trim();
      if (!cleaned) continue;
      const agent = ensureAgent();
      agent.content = agent.content ? `${agent.content}\n\n${cleaned}` : cleaned;
    } else if (section.kind === 'thinking' || section.kind === 'reasoning') {
      const agent = ensureAgent();
      agent.activities.push({
        id: newMessageId(),
        key: `grok-export-thought-${toolCounter++}`,
        type: 'thought',
        title: 'Reasoning',
        detail: clampToolText(body, 'head', IMPORT_TOOL_TEXT_LIMIT),
        status: 'done',
        contentOffset: agent.content.length,
        ts: agent.ts,
      });
    } else if (section.kind === 'tools') {
      const agent = ensureAgent();
      const bullets = [];
      for (const rawLine of section.lines) {
        if (/^-\s+/.test(rawLine)) {
          bullets.push(rawLine.replace(/^-\s+/, ''));
        } else if (bullets.length > 0 && rawLine.trim()) {
          bullets[bullets.length - 1] += `\n${rawLine}`;
        }
      }
      for (const bullet of bullets) {
        if (!bullet.trim()) continue;
        agent.activities.push(
          grokExportToolActivity(bullet, toolCounter++, {
            ts: agent.ts,
            contentOffset: agent.content.length,
          })
        );
      }
    }
  }

  const pruned = messages
    .map((msg) => {
      if (msg.role === 'agent' && msg.activities?.length === 0) {
        const { activities: _empty, ...rest } = msg;
        return rest;
      }
      return msg;
    })
    .filter((msg) => msg.role === 'user' || Boolean(msg.content) || Boolean(msg.activities?.length));

  return pruned.some((msg) => msg.role === 'user') ? pruned : [];
};

/**
 * Parse legacy Grok `updates.jsonl` (ACP `session/update` records) into Orion
 * transcript messages with normalized tool calls, diffs, reasoning, and plans.
 */
export const parseGrokUpdatesJsonl = (content, { createdAt = '', updatedAt = '' } = {}) => {
  const records = parseJsonLines(content);
  const messages = [];
  let activeAgent = null;
  let activeToolMap = new Map();
  let pendingBreak = false;
  let lastReasoning = '';
  let lastReasoningTs = '';
  let reasoningIndex = 0;
  let turnIndex = -1;

  const flushReasoning = () => {
    const trimmed = lastReasoning.trim();
    const ts = lastReasoningTs || activeAgent?.ts;
    lastReasoning = '';
    lastReasoningTs = '';
    if (!trimmed || !activeAgent) return;
    activeAgent.activities.push({
      id: newMessageId(),
      key: `grok-thought-${reasoningIndex++}`,
      type: 'thought',
      title: 'Reasoning',
      detail: clampToolText(trimmed, 'head', IMPORT_TOOL_TEXT_LIMIT),
      status: 'done',
      contentOffset: activeAgent.content.length,
      ...(ts ? { ts } : {}),
    });
  };

  const ensureAgent = (ts) => {
    if (!activeAgent) {
      activeAgent = {
        id: newMessageId(),
        role: 'agent',
        kind: 'agent-run',
        status: 'done',
        content: '',
        activities: [],
        ts,
        startedAt: ts,
        completedAt: ts,
        ...(turnIndex >= 0 ? { sourceTurnIndex: turnIndex } : {}),
      };
      activeToolMap = new Map();
      pendingBreak = false;
      messages.push(activeAgent);
    } else if (ts) {
      activeAgent.completedAt = ts;
    }
    return activeAgent;
  };

  const tsForRecord = (record) =>
    isoFromMsOrString(record?._meta?.agentTimestampMs) ||
    (typeof record?.timestamp === 'number' && Number.isFinite(record.timestamp)
      ? new Date(record.timestamp < 1e12 ? record.timestamp * 1000 : record.timestamp).toISOString()
      : '') ||
    updatedAt ||
    createdAt ||
    new Date().toISOString();

  for (const record of records) {
    const update = record?.params?.update;
    if (!update || typeof update !== 'object') continue;
    const kind = update.sessionUpdate;
    const ts = tsForRecord(record);

    if (kind === 'user_message_chunk') {
      const text = typeof update.content?.text === 'string' ? update.content.text : '';
      const cleaned = stripPromptSuggestionInstruction(text).trim();
      if (!cleaned) continue;
      if (messages.at(-1)?.role === 'user' && !activeAgent) {
        messages.at(-1).content += text;
      } else {
        flushReasoning();
        activeAgent = null;
        turnIndex += 1;
        messages.push({ id: newMessageId(), role: 'user', content: cleaned, ts, sourceTurnIndex: turnIndex });
      }
      continue;
    }

    if (kind === 'agent_thought_chunk') {
      const text = typeof update.content?.text === 'string' ? update.content.text : '';
      if (text) {
        ensureAgent(ts);
        if (!lastReasoningTs) lastReasoningTs = ts;
        lastReasoning += text;
      }
      continue;
    }

    if (kind === 'agent_message_chunk') {
      const text = typeof update.content?.text === 'string' ? update.content.text : '';
      if (!text) continue;
      const agent = ensureAgent(ts);
      flushReasoning();
      const prefix = pendingBreak && agent.content ? '\n\n' : '';
      pendingBreak = false;
      agent.content += `${prefix}${text}`;
      continue;
    }

    if (kind === 'plan') {
      const agent = ensureAgent(ts);
      flushReasoning();
      const list = Array.isArray(update.entries) ? update.entries : [];
      const plan = list.map((entry) => ({
        content: String(entry?.content ?? ''),
        status: normalizePlanStepStatus(entry?.status),
      }));
      const { allSettled, failed, summaryText } = summarizePlanProgress(plan);
      const existingIdx = agent.activities.findIndex((a) => a.key === 'plan');
      const existing = existingIdx >= 0 ? agent.activities[existingIdx] : null;
      const activity = {
        id: existing?.id ?? newMessageId(),
        key: 'plan',
        type: 'plan',
        kind: 'plan',
        title: `Tasks (${summaryText})`,
        status: allSettled ? (failed > 0 ? 'error' : 'done') : 'done',
        plan,
        contentOffset: existing?.contentOffset ?? agent.content.length,
        ts: existing?.ts ?? ts,
      };
      if (existingIdx >= 0) agent.activities[existingIdx] = activity;
      else agent.activities.push(activity);
      continue;
    }

    if (kind !== 'tool_call' && kind !== 'tool_call_update') continue;
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id) continue;
    const agent = ensureAgent(ts);
    flushReasoning();
    if (agent.content) pendingBreak = true;

    let state = activeToolMap.get(id);
    if (!state) {
      state = { status: 'done', activityId: newMessageId(), contentOffset: agent.content.length, ts };
      activeToolMap.set(id, state);
    }
    const meta = update._meta?.['x.ai/tool'] ?? null;
    if (typeof meta?.name === 'string') state.toolName = meta.name;
    const toolKind = update.kind ?? meta?.kind ?? state.kind ?? grokToolKindForName(state.toolName);
    if (toolKind) state.kind = toolKind === 'write' ? 'edit' : toolKind;
    if (typeof update.title === 'string' && update.title) state.grokTitle = update.title;
    if (update.rawInput && typeof update.rawInput === 'object') {
      state.input = clampToolText(formatToolInput(update.rawInput), 'head', IMPORT_TOOL_TEXT_LIMIT);
      if (typeof update.rawInput.command === 'string') state.command = update.rawInput.command;
      const fp = update.rawInput.file_path ?? update.rawInput.path;
      if (typeof fp === 'string') state.filePath = fp;
      if (typeof update.rawInput.query === 'string') state.query = update.rawInput.query;
      if (typeof update.rawInput.url === 'string') state.query = update.rawInput.url;
    }
    if (Array.isArray(update.content)) {
      for (const entry of update.content) {
        if (entry?.type === 'diff' && typeof entry.path === 'string') {
          state.filePath = entry.path;
          state.diff = {
            path: entry.path,
            additions: countDiffLines(entry.newText),
            deletions: countDiffLines(entry.oldText),
          };
        }
        if (entry?.type === 'content' && typeof entry.content?.text === 'string' && entry.content.text) {
          state.output = entry.content.text;
        }
      }
    }
    if (update.rawOutput && typeof update.rawOutput === 'object') {
      if (typeof update.rawOutput.exit_code === 'number') state.exitCode = update.rawOutput.exit_code;
      if (!state.output && typeof update.rawOutput.output_for_prompt === 'string' && update.rawOutput.output_for_prompt.trim()) {
        state.output = update.rawOutput.output_for_prompt;
      }
    }
    if (update.status === 'failed' || update.status === 'cancelled') state.status = 'error';
    else if (update.status === 'completed') state.status = 'done';
    if (typeof state.exitCode === 'number' && state.exitCode !== 0) state.status = 'error';

    const label = state.toolName
      ? grokToolLabel(state.toolName)
      : { execute: 'Command', edit: 'Edit', read: 'Read', search: 'Web search', fetch: 'Web fetch', task: 'Subagent' }[state.kind] ?? 'Tool';
    const activity = {
      id: state.activityId,
      key: id,
      type: state.kind === 'execute' ? 'command' : 'tool',
      ...(state.kind ? { kind: state.kind } : {}),
      title:
        state.kind === 'execute' && state.command
          ? `Command - ${stringifySummary(state.command, 80)}`
          : (state.kind === 'search' || state.kind === 'fetch') && state.query
            ? `${label} - ${stringifySummary(state.query, 80)}`
            : state.filePath
              ? `${label} - ${stringifySummary(state.filePath, 80)}`
              : state.grokTitle || label,
      ...(state.command ? { detail: state.command } : state.query ? { detail: state.query } : state.filePath ? { detail: state.filePath } : {}),
      ...(state.input ? { input: state.input } : {}),
      ...(state.output ? { output: clampToolText(formatToolOutput(state.output), 'both', IMPORT_TOOL_TEXT_LIMIT) } : {}),
      ...(typeof state.exitCode === 'number' ? { exitCode: state.exitCode } : {}),
      ...(state.diff ? { diff: state.diff } : {}),
      status: state.status,
      contentOffset: state.contentOffset,
      ts: state.ts,
    };
    const existingIdx = agent.activities.findIndex((a) => a.key === id);
    if (existingIdx >= 0) agent.activities[existingIdx] = activity;
    else agent.activities.push(activity);
  }
  flushReasoning();

  const pruned = messages
    .map((msg) => {
      if (msg.role === 'agent') {
        const cleaned = stripPromptSuggestions(msg.content).trim();
        const next = { ...msg, content: cleaned };
        if (next.activities?.length === 0) delete next.activities;
        return next;
      }
      return { ...msg, content: msg.content.trim() };
    })
    .filter((msg) => (msg.role === 'user' ? Boolean(msg.content) : Boolean(msg.content) || Boolean(msg.activities?.length)));

  return pruned.some((msg) => msg.role === 'user') ? pruned : [];
};

const grokChatHistoryText = (content) => {
  const parts =
    typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
        : [];
  return parts
    .map((part) => part.trim())
    .filter((part) => Boolean(part) && !part.startsWith('<system-reminder>'))
    .join('\n\n');
};

/** Parse older legacy Grok `chat_history.jsonl` transcripts into Orion messages. */
export const parseGrokChatHistoryJsonl = (content, { createdAt = '', updatedAt = '' } = {}) => {
  const records = parseJsonLines(content);
  const fallbackTs = createdAt || updatedAt || new Date().toISOString();
  const messages = [];
  for (const record of records) {
    if (record?.type !== 'user' && record?.type !== 'assistant') continue;
    const raw = grokChatHistoryText(record.content);
    const cleaned =
      record.type === 'user'
        ? stripPromptSuggestionInstruction(raw).trim()
        : stripPromptSuggestions(raw).trim();
    if (!cleaned) continue;
    const ts = isoFromMsOrString(record.timestamp) || fallbackTs;
    if (record.type === 'user') {
      messages.push({ id: crypto.randomUUID(), role: 'user', content: cleaned, ts });
    } else {
      const prev = messages.at(-1);
      if (prev?.role === 'agent') {
        prev.content = prev.content ? `${prev.content}\n\n${cleaned}` : cleaned;
      } else {
        messages.push({
          id: crypto.randomUUID(),
          role: 'agent',
          kind: 'agent-run',
          status: 'done',
          content: cleaned,
          ts,
        });
      }
    }
  }
  return messages.some((msg) => msg.role === 'user') ? messages : [];
};

const defaultExportGrokSession = async (sessionId, { env = process.env } = {}) => {
  if (!isSafeGrokSessionId(sessionId)) {
    throw new Error('Invalid Grok session id.');
  }
  const { stdout } = await execResolvedCli('grok', ['export', sessionId], {
    timeout: GROK_EXPORT_TIMEOUT_MS,
    maxBuffer: GROK_EXPORT_MAX_BUFFER,
    env: { ...process.env, ...(env.GROK_HOME ? { GROK_HOME: env.GROK_HOME } : {}) },
  });
  return String(stdout || '');
};

const scanGrokSessions = async ({ home, env = process.env, isExcluded, consider }) => {
  const seen = new Set();

  // 1. Grok 2.0 unified (`$GROK_HOME/agent-host/sessions/<sessionId>/meta.json`)
  const agentHostRoot = grokAgentHostSessionsRoot(home, env);
  let ahEntries = [];
  try {
    ahEntries = await fs.readdir(agentHostRoot, { withFileTypes: true });
  } catch {
    ahEntries = [];
  }
  for (const entry of ahEntries) {
    if (!entry.isDirectory() || !isSafeGrokSessionId(entry.name)) continue;
    const sessionId = entry.name;
    if (isExcluded('grok', sessionId) || seen.has(sessionId)) continue;
    const metaPath = path.join(agentHostRoot, sessionId, 'meta.json');
    const safeMeta = await readSafeFileUnderRoot(agentHostRoot, metaPath, { requiredExtension: '.json' });
    if (safeMeta.status !== 'ok') continue;
    let meta;
    try {
      meta = JSON.parse(safeMeta.content);
    } catch {
      continue;
    }
    if (!meta || typeof meta !== 'object' || meta.isArchived === true) continue;
    const cwd =
      Array.isArray(meta.workspacePaths) && typeof meta.workspacePaths[0] === 'string'
        ? meta.workspacePaths[0].trim()
        : '';
    if (!cwd || isDurangoTempCwd(cwd)) continue;

    let turnCount = 0;
    let usageUpdatedAt = '';
    const usagePath = path.join(agentHostRoot, sessionId, 'usage.json');
    const safeUsage = await readSafeFileUnderRoot(agentHostRoot, usagePath, { requiredExtension: '.json' });
    if (safeUsage.status === 'ok') {
      try {
        const usage = JSON.parse(safeUsage.content);
        if (Array.isArray(usage?.turns)) turnCount = usage.turns.length;
        usageUpdatedAt = isoFromMsOrString(usage?.updatedAt);
      } catch {}
    }

    const title = titleFromText(meta.title);
    // Skip empty sessions created by probes without any title or recorded turns.
    if (!title && turnCount === 0) continue;

    const createdAt = isoFromMsOrString(meta.createdAtMs) || new Date().toISOString();
    const updatedAt =
      latestIsoTimestamp(isoFromMsOrString(meta.updatedAtMs), usageUpdatedAt, createdAt) || createdAt;
    seen.add(sessionId);
    await consider({
      providerId: 'grok',
      sessionId,
      filePath: metaPath,
      cwd,
      title,
      ...(turnCount > 0 ? { turnCount } : {}),
      createdAt,
      updatedAt,
    });
  }

  // 2. Legacy Grok (`$GROK_HOME/sessions/<encoded-cwd>/<sessionId>/`)
  const legacyRoot = grokLegacySessionsRoot(home, env);
  let projectEntries = [];
  try {
    projectEntries = await fs.readdir(legacyRoot, { withFileTypes: true });
  } catch {
    projectEntries = [];
  }
  for (const project of projectEntries) {
    if (!project.isDirectory()) continue;
    let decodedCwd = '';
    try {
      decodedCwd = decodeURIComponent(project.name);
    } catch {
      decodedCwd = '';
    }
    let sessionEntries = [];
    try {
      sessionEntries = await fs.readdir(path.join(legacyRoot, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory() || !isSafeGrokSessionId(sessionEntry.name)) continue;
      const sessionId = sessionEntry.name;
      if (isExcluded('grok', sessionId) || seen.has(sessionId)) continue;
      const sessionDir = path.join(legacyRoot, project.name, sessionId);
      const updatesPath = path.join(sessionDir, 'updates.jsonl');
      const historyPath = path.join(sessionDir, 'chat_history.jsonl');
      let transcriptPath = null;
      let transcriptStat = null;
      for (const candidate of [updatesPath, historyPath]) {
        const stat = await fs.lstat(candidate).catch(() => null);
        if (stat?.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
          transcriptPath = candidate;
          transcriptStat = stat;
          break;
        }
      }
      if (!transcriptPath || !transcriptStat) continue;

      let summary = null;
      const summaryPath = path.join(sessionDir, 'summary.json');
      const safeSummary = await readSafeFileUnderRoot(legacyRoot, summaryPath, { requiredExtension: '.json' });
      if (safeSummary.status === 'ok') {
        try {
          summary = JSON.parse(safeSummary.content);
        } catch {}
      }
      const cwd =
        (typeof summary?.info?.cwd === 'string' && summary.info.cwd.trim()) || decodedCwd;
      if (!cwd || isDurangoTempCwd(cwd)) continue;

      const title = titleFromText(summary?.generated_title || summary?.session_summary);
      const createdAt =
        isoFromMsOrString(summary?.created_at) || transcriptStat.birthtime.toISOString();
      const updatedAt =
        latestIsoTimestamp(
          isoFromMsOrString(summary?.updated_at),
          isoFromMsOrString(summary?.last_active_at)
        ) ||
        latestIsoTimestamp(transcriptStat.mtime.toISOString(), createdAt) ||
        transcriptStat.mtime.toISOString();
      const messageCount =
        typeof summary?.num_messages === 'number' && summary.num_messages > 0
          ? summary.num_messages
          : undefined;
      seen.add(sessionId);
      await consider({
        providerId: 'grok',
        sessionId,
        filePath: transcriptPath,
        cwd,
        title,
        ...(messageCount ? { messageCount } : {}),
        createdAt,
        updatedAt,
      });
    }
  }
};

const convertGrokSession = async (
  session,
  { home, env = process.env, exportGrokSession = defaultExportGrokSession }
) => {
  const agentHostRoot = grokAgentHostSessionsRoot(home, env);
  const legacyRoot = grokLegacySessionsRoot(home, env);
  const resolved = typeof session?.filePath === 'string' && session.filePath ? path.resolve(session.filePath) : '';
  const requestedId =
    typeof session?.sessionId === 'string' && isSafeGrokSessionId(session.sessionId.trim())
      ? session.sessionId.trim()
      : null;

  // Agent-host session (`$GROK_HOME/agent-host/sessions/<id>/meta.json`)
  const safeMeta = resolved
    ? await readSafeFileUnderRoot(agentHostRoot, resolved, { requiredExtension: '.json' })
    : { status: 'unsafe' };
  if (safeMeta.status === 'ok' && path.basename(resolved) === 'meta.json') {
    const sessionDir = path.dirname(resolved);
    const dirSessionId = path.basename(sessionDir);
    if (!isSafeGrokSessionId(dirSessionId) || (requestedId && requestedId !== dirSessionId)) {
      return null;
    }
    let meta;
    try {
      meta = JSON.parse(safeMeta.content);
    } catch {
      return null;
    }
    const metaSessionId = typeof meta?.sessionId === 'string' ? meta.sessionId.trim() : dirSessionId;
    if (metaSessionId !== dirSessionId) return null;
    const cwd =
      (Array.isArray(meta?.workspacePaths) && typeof meta.workspacePaths[0] === 'string' && meta.workspacePaths[0].trim()) ||
      (typeof session?.cwd === 'string' ? session.cwd.trim() : '');
    if (!cwd) return null;

    let model = null;
    let usageUpdatedAt = '';
    let usageTurnCount = 0;
    const safeUsage = await readSafeFileUnderRoot(agentHostRoot, path.join(sessionDir, 'usage.json'), {
      requiredExtension: '.json',
    });
    if (safeUsage.status === 'ok') {
      try {
        const usage = JSON.parse(safeUsage.content);
        if (typeof usage?.session?.primaryModelId === 'string' && usage.session.primaryModelId.trim()) {
          model = usage.session.primaryModelId.trim();
        }
        if (Array.isArray(usage?.turns)) usageTurnCount = usage.turns.length;
        usageUpdatedAt = isoFromMsOrString(usage?.updatedAt);
      } catch {}
    }
    if (!model) {
      const safeModel = await readSafeFileUnderRoot(
        agentHostRoot,
        path.join(sessionDir, 'grok-session-model'),
        { requiredExtension: '' }
      );
      if (safeModel.status === 'ok' && safeModel.content.trim()) {
        model = safeModel.content.trim();
      }
    }

    const createdAt =
      isoFromMsOrString(meta?.createdAtMs) ||
      isoFromMsOrString(session?.createdAt) ||
      new Date().toISOString();
    const updatedAt =
      latestIsoTimestamp(
        isoFromMsOrString(meta?.updatedAtMs),
        usageUpdatedAt,
        isoFromMsOrString(session?.updatedAt),
        createdAt
      ) || createdAt;

    let messages = [];
    const safeUpdates = await readSafeFileUnderRoot(
      agentHostRoot,
      path.join(sessionDir, 'updates.jsonl'),
      { requiredExtension: '.jsonl' }
    );
    if (safeUpdates.status === 'ok') {
      messages = parseGrokUpdatesJsonl(safeUpdates.content, { createdAt, updatedAt });
    }
    if (messages.length === 0 && typeof exportGrokSession === 'function') {
      try {
        const exported = await exportGrokSession(dirSessionId, { env, cwd });
        messages = parseGrokExportMarkdown(exported, { createdAt, updatedAt });
      } catch {}
    }
    if (messages.length === 0) return null;
    const prompts = messages.filter((msg) => msg.role === 'user').map((msg) => msg.content);
    const title = titleFromText(meta?.title || session?.title) || titleFromPrompts(prompts) || 'Grok conversation';
    return {
      providerId: 'grok',
      sessionId: dirSessionId,
      cwd,
      title,
      createdAt,
      updatedAt,
      sourceTurnCount: Math.max(prompts.length, usageTurnCount),
      sourceMessageCount: messages.length,
      model,
      messages,
    };
  }

  // Legacy session (`$GROK_HOME/sessions/<encoded-cwd>/<id>/(updates|chat_history).jsonl`)
  const safeLegacy = resolved
    ? await readSafeFileUnderRoot(legacyRoot, resolved, { requiredExtension: '.jsonl' })
    : { status: 'unsafe' };
  if (safeLegacy.status !== 'ok') return null;
  const baseName = path.basename(resolved);
  if (baseName !== 'updates.jsonl' && baseName !== 'chat_history.jsonl') return null;
  const sessionDir = path.dirname(resolved);
  const dirSessionId = path.basename(sessionDir);
  if (!isSafeGrokSessionId(dirSessionId) || (requestedId && requestedId !== dirSessionId)) {
    return null;
  }

  let summary = null;
  const safeSummary = await readSafeFileUnderRoot(legacyRoot, path.join(sessionDir, 'summary.json'), {
    requiredExtension: '.json',
  });
  if (safeSummary.status === 'ok') {
    try {
      summary = JSON.parse(safeSummary.content);
    } catch {}
  }
  if (summary?.info?.id && summary.info.id !== dirSessionId) return null;
  let decodedCwd = '';
  try {
    decodedCwd = decodeURIComponent(path.basename(path.dirname(sessionDir)));
  } catch {}
  const cwd =
    (typeof summary?.info?.cwd === 'string' && summary.info.cwd.trim()) ||
    decodedCwd ||
    (typeof session?.cwd === 'string' ? session.cwd.trim() : '');
  if (!cwd) return null;

  const createdAt =
    isoFromMsOrString(summary?.created_at) ||
    isoFromMsOrString(session?.createdAt) ||
    new Date().toISOString();
  const updatedAt =
    latestIsoTimestamp(
      isoFromMsOrString(summary?.updated_at),
      isoFromMsOrString(summary?.last_active_at),
      isoFromMsOrString(session?.updatedAt),
      createdAt
    ) || createdAt;
  const messages =
    baseName === 'updates.jsonl'
      ? parseGrokUpdatesJsonl(safeLegacy.content, { createdAt, updatedAt })
      : parseGrokChatHistoryJsonl(safeLegacy.content, { createdAt, updatedAt });
  if (messages.length === 0) return null;
  const prompts = messages.filter((msg) => msg.role === 'user').map((msg) => msg.content);
  const title =
    titleFromText(summary?.generated_title || summary?.session_summary || session?.title) ||
    titleFromPrompts(prompts) ||
    'Grok conversation';
  const model =
    typeof summary?.current_model_id === 'string' && summary.current_model_id.trim()
      ? summary.current_model_id.trim()
      : null;

  const summaryMessageCount =
    typeof summary?.num_messages === 'number' && summary.num_messages > 0
      ? summary.num_messages
      : 0;

  return {
    providerId: 'grok',
    sessionId: dirSessionId,
    cwd,
    title,
    createdAt,
    updatedAt,
    sourceTurnCount: prompts.length,
    sourceMessageCount: Math.max(messages.length, summaryMessageCount),
    model,
    messages,
  };
};

export const scanImportableSessions = async ({
  excludeSessionIds = [],
  home = os.homedir(),
  env = process.env,
  cwd = null,
  includeAntigravity = true,
  includeGrok = true,
  listAntigravitySessions = null,
  spawnAgy = null,
  agyCommand = null,
  clientVersion = '0.0.0',
} = {}) => {
  const excluded = new Set(excludeSessionIds);
  const seenProviderSessions = new Set();
  const isExcluded = (providerId, sessionId) =>
    excluded.has(`${providerId}:${sessionId}`) || excluded.has(sessionId);
  const sessions = [];
  const warnings = [];
  let missingDirectory = 0;
  const cwdFilter = cwd ? normalizePathForCompare(cwd) : '';
  const consider = async (session) => {
    if (!session) return;
    const key = `${session.providerId}:${session.sessionId}`;
    if (isExcluded(session.providerId, session.sessionId) || seenProviderSessions.has(key)) return;
    seenProviderSessions.add(key);
    if (cwdFilter && normalizePathForCompare(session.cwd) !== cwdFilter) return;
    if (!(await pathExists(session.cwd))) {
      missingDirectory += 1;
      return;
    }
    sessions.push(session);
  };

  for (const filePath of await listClaudeSessionFiles(home)) {
    // The filename is the session id; skip known ones before any read.
    const claudeId = path.basename(filePath, '.jsonl');
    if (isExcluded('claude', claudeId)) continue;
    try {
      const stats = await fs.stat(filePath);
      await consider(await scanClaudeSession(filePath, stats));
    } catch (error) {
      console.warn('session-import: could not scan Claude session', filePath, error);
    }
  }

  const names = await readCodexSessionNames(home);
  let scanned = 0;
  for (const filePath of await listCodexSessionFiles(home)) {
    // rollout-<timestamp>-<uuid>.jsonl
    const idFromName = path.basename(filePath, '.jsonl').slice(-36);
    if (isExcluded('codex', idFromName)) continue;
    try {
      const stats = await fs.stat(filePath);
      await consider(await scanCodexSession(filePath, stats, names));
    } catch (error) {
      console.warn('session-import: could not scan Codex session', filePath, error);
    }
    if (++scanned % 50 === 0) await yieldToEventLoop();
  }

  for (const session of await listChatGptSessions(codexHome(home))) await consider(session);

  if (includeGrok !== false) {
    try {
      await scanGrokSessions({ home, env, isExcluded, consider });
    } catch (error) {
      console.warn('session-import: could not scan Grok sessions', error);
    }
  }

  // `agy acp` reads the OS user's own Antigravity store, so only invoke the
  // real CLI when scanning the user's real home (unless a test injects a mock).
  const usingRealHome = path.resolve(home) === path.resolve(os.homedir());
  const shouldScanAntigravity =
    includeAntigravity !== false &&
    (typeof listAntigravitySessions === 'function' ||
      typeof spawnAgy === 'function' ||
      usingRealHome);
  if (shouldScanAntigravity) {
    try {
      const agyResult =
        typeof listAntigravitySessions === 'function'
          ? await listAntigravitySessions({ cwd })
          : await listAntigravityAcpSessions({
              cwd,
              clientVersion,
              ...(typeof spawnAgy === 'function' ? { spawnFn: spawnAgy } : {}),
              ...(agyCommand ? { command: agyCommand } : {}),
            });
      if (agyResult && !Array.isArray(agyResult) && agyResult.ok === false) {
        if (agyResult.reason === 'not-signed-in') {
          warnings.push({
            providerId: 'antigravity',
            code: 'not-signed-in',
            message: 'Antigravity is not signed in. Sign in to Antigravity to import its conversations.',
          });
        } else if (agyResult.reason === 'timeout') {
          warnings.push({
            providerId: 'antigravity',
            code: 'timeout',
            message: 'Timed out while listing Antigravity conversations.',
          });
        } else if (agyResult.reason === 'error') {
          warnings.push({
            providerId: 'antigravity',
            code: 'error',
            message: agyResult.error || 'Could not list Antigravity conversations.',
          });
        }
      } else if (agyResult && !Array.isArray(agyResult) && agyResult.truncated) {
        warnings.push({
          providerId: 'antigravity',
          code: 'truncated',
          message: 'Showing the most recent Antigravity conversations; older pages were not loaded.',
        });
      }
      const agyList = Array.isArray(agyResult)
        ? agyResult
        : Array.isArray(agyResult?.sessions)
          ? agyResult.sessions
          : [];
      const brainRoot = antigravityBrainRoot(home);
      for (const item of agyList) {
        const sessionId = typeof item?.sessionId === 'string' ? item.sessionId.trim() : '';
        if (!isSafeAntigravitySessionId(sessionId) || isExcluded('antigravity', sessionId)) continue;
        if (!item?.cwd || isDurangoTempCwd(item.cwd)) continue;
        const transcriptInfo = await inspectAntigravityTranscriptSummary(brainRoot, sessionId).catch(() => null);
        const updatedAt =
          latestIsoTimestamp(item.updatedAt, transcriptInfo?.lastTimestamp, item.createdAt) ||
          item.updatedAt ||
          item.createdAt ||
          new Date().toISOString();
        const title = titleFromText(item.title);
        const preview =
          transcriptInfo?.preview && transcriptInfo.preview !== title ? transcriptInfo.preview : '';
        await consider({
          providerId: 'antigravity',
          sessionId,
          filePath: antigravityTranscriptPath(home, sessionId),
          cwd: item.cwd,
          // Preserve empty title & createdAt so convertAntigravitySession can
          // derive them from the transcript before falling back to display defaults.
          title,
          ...(preview ? { preview } : {}),
          ...(typeof transcriptInfo?.turnCount === 'number' && transcriptInfo.turnCount > 0
            ? { turnCount: transcriptInfo.turnCount }
            : {}),
          ...(typeof transcriptInfo?.messageCount === 'number' && transcriptInfo.messageCount > 0
            ? { messageCount: transcriptInfo.messageCount }
            : {}),
          createdAt: item.createdAt || '',
          updatedAt,
        });
      }
    } catch (error) {
      console.warn('session-import: could not scan Antigravity sessions', error);
      warnings.push({
        providerId: 'antigravity',
        code: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return { sessions, missingDirectory, warnings };
};

/**
 * Convert scanned sessions into Orion transcripts. Returns one entry per
 * input; null where the file vanished or held no user prompt.
 */
export const readImportableSessions = async ({
  sessions = [],
  home = os.homedir(),
  env = process.env,
  exportGrokSession = defaultExportGrokSession,
} = {}) => {
  const names = sessions.some((session) => session?.providerId === 'codex')
    ? await readCodexSessionNames(home)
    : new Map();
  const results = [];
  for (const session of sessions) {
    try {
      if (session?.providerId === 'grok') {
        results.push(await convertGrokSession(session, { home, env, exportGrokSession }));
        await yieldToEventLoop();
        continue;
      }
      if (session?.providerId === 'antigravity') {
        const brainRoot = antigravityBrainRoot(home);
        const resolved = typeof session?.filePath === 'string' && session.filePath ? path.resolve(session.filePath) : '';
        if (resolved) {
          const idFromPath = extractAntigravitySessionIdFromPath(brainRoot, resolved);
          if (!idFromPath) {
            results.push(null);
            continue;
          }
          if (session.sessionId && session.sessionId !== idFromPath) {
            results.push(null);
            continue;
          }
          results.push(
            await convertAntigravitySession(brainRoot, {
              ...session,
              sessionId: idFromPath,
            })
          );
        } else if (isSafeAntigravitySessionId(session.sessionId)) {
          results.push(await convertAntigravitySession(brainRoot, session));
        } else {
          results.push(null);
        }
        await yieldToEventLoop();
        continue;
      }

      const allowedRoot =
        session?.providerId === 'claude'
          ? claudeProjectsRoot(home)
          : session?.providerId === 'codex'
            ? codexSessionsRoot(home)
            : null;
      // The renderer echoes back paths from the scan; enforce symlink-safe
      // verified file handles strictly contained under the provider store root,
      // and verify the converted provider/session identity matches the request.
      const resolved = typeof session?.filePath === 'string' ? path.resolve(session.filePath) : '';
      if (!allowedRoot || !resolved) {
        results.push(null);
        continue;
      }
      const safeRead = await readSafeFileUnderRoot(allowedRoot, resolved, { requiredExtension: '.jsonl' });
      if (safeRead.status !== 'ok') {
        results.push(null);
        continue;
      }
      const converted =
        session.providerId === 'claude'
          ? await convertClaudeSession(resolved, { content: safeRead.content })
          : await convertCodexSession(resolved, names, { content: safeRead.content });
      const requestedSessionId =
        typeof session?.sessionId === 'string' && session.sessionId.trim() ? session.sessionId.trim() : null;
      if (
        !converted ||
        converted.providerId !== session.providerId ||
        (requestedSessionId && converted.sessionId !== requestedSessionId)
      ) {
        results.push(null);
        continue;
      }
      results.push(converted);
    } catch (error) {
      console.warn('session-import: could not read session', session?.filePath, error);
      results.push(null);
    }
    await yieldToEventLoop();
  }
  return results;
};
