import { app, net } from 'electron';
import path from 'node:path';
import { durangoAgentEnv } from './durango-agent-env.js';
import { claudeNoticeActivity, claudeUserContent, createClaudeInputRequests } from './claude-input.js';
import { claudePermissionOptionsForAccessMode, fullAccessApproves, withClaudeEnv } from './claude-env.js';
import { createClaudeProcessSpawner } from './claude-process.js';
import { CLAUDE_CHROME_BROWSER_TIPS, claudeChromeLeaseHooks } from './claude-chrome.js';
import { claudeForegroundWaitHooks } from './claude-foreground-wait.js';
import {
  CLAUDE_CONNECTORS_TIP,
  CLAUDE_CONNECTOR_WAIT_MS,
  CLAUDE_FRESH_CONNECTOR_WAIT_MS,
  connectorsStillConnectingNote,
  createClaudeConnectorStore,
  readMcpServerStatuses,
  waitForConnectors,
} from './claude-connectors.js';
import {
  loadClaudeMcpServers,
  loadToolsDescription,
  syncClaudeMcpServers,
} from './claude-on-demand-mcps.js';
import { getClaudeConnectorsFilePath } from './paths.js';
import { existsSync } from 'node:fs';
import crypto from 'node:crypto';
import { emitAgentEvent, getAppWindows } from './events.js';
import { appendBoundedReasoningDelta } from './reasoning-stream.js';
import { recordClaudeRateLimit } from './usage-limits.js';
import { extractSkillNameFromActivity, recordSkillUsage } from './skills-usage.js';
import { requestSubagentSpawn, requestSubagentStop } from './mcp-bridge.js';
import { READ_THREAD_DEFAULT_LIMIT, READ_THREAD_MAX_LIMIT, readThreadForAgent } from './thread-reader.js';
import {
  DURANGO_TOOL_DESCRIPTIONS,
  READ_CHAT_DEFAULT_LIMIT,
  READ_CHAT_MAX_LIMIT,
  SEARCH_CHATS_DEFAULT_LIMIT,
  SEARCH_CHATS_MAX_LIMIT,
  runDurangoTool,
} from './durango-tools.js';
import {
  orionBuiltinToolNamesForAccessMode,
  orionThemeToolNamesForAccessMode,
  orionAppToolNamesForAccessMode,
  orionComputerToolNamesForAccessMode,
  orionDeviceToolNamesForAccessMode,
  orionMachineToolNamesForAccessMode,
  orionNotesToolNamesForAccessMode,
  orionMovieToolNamesForAccessMode,
  ORION_COMPUTER_READ_TOOL_NAMES,
  ORION_MACHINE_READ_TOOL_NAMES,
  ORION_MACHINE_TOOL_NAMES,
  ORION_PROJECT_NOTES_TOOL_NAMES,
} from './thread-reader-routing.js';
import { canDelegateFleetJobs, machineToolsAvailable, machineToolsForAccessMode, machineToolsPromptHint, runMachineTool } from './machine-tools.js';
import { browserModeFor, browserToolsForAccessMode, builtinBrowserTips, hasBuiltinBrowser, isChromeBridgeConnected, runBrowserTool, signedInBrowserFor } from './browser-tools.js';
import { DEVICE_TOOL_DESCRIPTIONS, DEVICE_TOOL_INPUT_SCHEMAS, DEVICE_TOOLS_PROMPT_HINT, runDeviceTool } from './device-tools.js';
import { agentDeviceAccessAllowed, getCachedDeviceSettings } from './devices/device-settings.js';
import { THEME_TOOLS_PROMPT_HINT, themeMcpToolDefinitions, runThemeTool } from './theme-tools.js';
import { APP_TOOLS_PROMPT_HINT, appMcpToolDefinitions, runAppTool } from './app-tools.js';
import {
  computerMcpToolDefinitions,
  computerSettingsForRuntime,
  computerToolTips,
  runComputerTool,
} from './computer-tools.js';
import { PROJECT_NOTES_PROMPT_HINT, projectNotesToolDefinitions, runProjectNotesTool } from './project-notes-tool.js';
import { NOTES_PROMPT_HINT, notesMcpToolDefinitions, runNotesTool } from './durango-notes-tools.js';
import { MOVIE_PROMPT_HINT, movieMcpToolDefinitions, runMovieTool } from './durango-movie-tools.js';
import { zodForJsonSchema, zodShapeForInputSchema } from './json-schema-zod.js';
import { VISUAL_MAX_HEIGHT, VISUAL_MIN_HEIGHT, VISUAL_TOOL_DESCRIPTIONS, VISUAL_TOOL_INPUT_SCHEMAS, runVisualTool } from './visual-tools.js';
import {
  USER_ACTION_CHECK_MAX_CHARS,
  USER_ACTION_MAX_CHARS,
  USER_ACTION_TOOL_DESCRIPTIONS,
  USER_ACTION_TOOL_INPUT_SCHEMAS,
  runUserActionTool,
} from './user-actions.js';
import {
  SECRET_LABEL_MAX_CHARS,
  SECRET_REASON_MAX_CHARS,
  SECRET_TIMEOUT_MAX_S,
  SECRET_TIMEOUT_MIN_S,
  SECRET_TOOL_DESCRIPTIONS,
  SECRET_TOOL_INPUT_SCHEMAS,
  cancelSecretRequests,
  redactSecrets,
  resolveSecretRefs,
  runSecretTool,
} from './secret-requests.js';
import { claudeEffortForCli, claudeModelArgForContextWindow, defaultClaudeContextWindow, defaultClaudeReasoningEffort, parseExtraArgs } from './models.js';
import { finalizingAgentRuns, startingAgentRuns } from './run-registry.js';
import { execFileAsync, resolveCommandPath } from './shell-env.js';
import {
  extractActivitiesFromJsonEvent,
  extractClaudeReasoningFromJsonEvent,
  extractClaudeTextFromJsonEvent,
  extractSessionIdFromJsonEvent,
  normalizePlanStepStatus,
  stringifySummary,
  summarizePlanProgress,
} from './stream-adapters.js';
import { extractMcpAppFromToolResult, issueMcpAppResourceHandle, parseMcpQualifiedToolName } from './mcp-apps.js';
import { createClaudeRuntime, readClaudeRuntimeManifest } from './claude-runtime.js';
import { claudeTaskOutputCandidates, createSubagentTracker, handleClaudeSubagentLine } from './subagent-trackers.js';

export let claudeSdkModulePromise = null;
export const loadClaudeSdk = () => {
  claudeSdkModulePromise ??= import('@anthropic-ai/claude-agent-sdk');
  return claudeSdkModulePromise;
};

export let zodModulePromise = null;
export const loadZod = () => {
  zodModulePromise ??= import('zod');
  return zodModulePromise;
};

// Prefer an up-to-date user CLI; an older install must not shadow the SDK's
// own runtime and prevent Fable 5.1 or current SDK controls from working.
export const supportsClaudeSdkRuntime = (version) => {
  const match = String(version).trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 261)));
};
const isUsableClaudeBinary = async (binary, timeout = 5000) => {
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], { timeout });
    return supportsClaudeSdkRuntime(stdout);
  } catch {
    return false;
  }
};
let claudeRuntime = null;
const getClaudeRuntime = () => {
  claudeRuntime ??= createClaudeRuntime({
    directory: path.join(app.getPath('userData'), 'claude-runtime'),
    getManifest: () => (app.isPackaged ? readClaudeRuntimeManifest(app.getAppPath()) : null),
    // The system may scan a new executable of this size before its first run.
    isUsable: (binary) => isUsableClaudeBinary(binary, 30_000),
    // Electron's fetch follows the system proxy settings.
    fetchImpl: (url, options) => net.fetch(url, options),
  });
  return claudeRuntime;
};
export let claudeBinaryPromise = null;
export const invalidateClaudeBinaryCache = () => {
  claudeBinaryPromise = null;
};
/**
 * The Claude Code executable to run: the user's own when recent enough, else
 * the one downloaded for this app, else null (the SDK's own, in development).
 * `onProgress` hears about a first-time download; `download: false` never
 * starts one.
 */
export const resolveClaudeBinary = async ({ download = true, onProgress } = {}) => {
  claudeBinaryPromise ??= (async () => {
    const binary = await resolveCommandPath('claude');
    if (binary && (await isUsableClaudeBinary(binary))) return binary;
    return getClaudeRuntime().installed();
  })();
  const found = await claudeBinaryPromise;
  if (found || !download) return found;
  let runtime;
  try {
    runtime = await getClaudeRuntime().ensure({ onProgress });
  } catch (error) {
    throw new Error(
      `Your Claude Code is missing or too old, and Durango Code could not download a current one: ${
        error?.message ?? error
      } Check your connection and try again, or update Claude Code in Settings → Providers.`
    );
  }
  // Looked up again next time, now that it is there.
  if (runtime) invalidateClaudeBinaryCache();
  return runtime;
};

export const claudeSdkSessions = new Map(); // threadId -> session
// Tracks remote MCP / claude.ai connectors observed on Claude thread sessions
// so cold starts (after idle eviction, restart, or model/effort switch) wait
// for them to reconnect before pushing the first user prompt.
export const claudeConnectorStore = createClaudeConnectorStore({
  getFilePath: () => process.env.ORION_CLAUDE_CONNECTORS_PATH || getClaudeConnectorsFilePath(),
});

const createLinkedAbortController = (signals = [], endedPromise = null) => {
  const controller = new AbortController();
  const cleanups = [];
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  for (const signal of signals) {
    if (!signal) continue;
    if (signal.aborted) {
      abort();
      return { signal: controller.signal, dispose: () => {} };
    }
    signal.addEventListener('abort', abort, { once: true });
    cleanups.push(() => signal.removeEventListener('abort', abort));
  }
  if (endedPromise && typeof endedPromise.then === 'function') {
    let active = true;
    endedPromise.then(() => {
      if (active) abort();
    });
    cleanups.push(() => {
      active = false;
    });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
};

const claudeSessionOnDemandMcpNames = (session) =>
  new Set([...Object.keys(session?.orionMcpServers ?? {}), ...(session?.loadedMcpServers ?? [])]);

export const waitForClaudeSessionConnectors = async (
  session,
  { resuming = false, runId = null, timeoutMs } = {}
) => {
  if (!session?.query || session.ended || session.disposed) {
    return { waitedMs: 0, missing: [], aborted: Boolean(session?.disposed) };
  }
  const expected = claudeConnectorStore.expectedFor(session.threadId);
  if (!expected.length) return { waitedMs: 0, missing: [], aborted: false };
  const startSignal = runId ? startingAgentRuns.get(runId)?.abortController?.signal : null;
  const linked = createLinkedAbortController([session.abortController?.signal, startSignal], session.endedPromise);
  try {
    return await waitForConnectors({
      query: session.query,
      names: expected,
      timeoutMs: timeoutMs ?? (resuming ? CLAUDE_CONNECTOR_WAIT_MS : CLAUDE_FRESH_CONNECTOR_WAIT_MS),
      signal: linked.signal,
    });
  } finally {
    linked.dispose();
  }
};

const withConnectorStillConnectingNote = (prompt, content, missing) => {
  if (!Array.isArray(missing) || !missing.length) return { prompt, content };
  if (typeof prompt === 'string' && prompt.trimStart().startsWith('/')) return { prompt, content };
  const note = connectorsStillConnectingNote(missing, { context: 'session' });
  if (!note) return { prompt, content };
  const nextPrompt = `${prompt}\n\n${note}`;
  const nextContent = Array.isArray(content)
    ? [...content, { type: 'text', text: note }]
    : [{ type: 'text', text: nextPrompt }];
  return { prompt: nextPrompt, content: nextContent };
};
// Slash commands reported by the CLI (built-ins, .claude/commands, skills,
// plugins). Keyed by projectPath — custom commands are user+project scoped, so
// every thread in a project shares one list. Survives session eviction; the
// next live session's init refreshes it.
export const claudeSlashCommandCache = new Map(); // projectPath -> SlashCommandInfo[]
// Cold-project harvests in flight (short-lived promptless CLI boots that only
// call supportedCommands()). Deduped per project so a burst of renderer pulls
// shares one spawn.
export const claudeSlashCommandHarvests = new Map(); // projectPath -> Promise<SlashCommandInfo[] | null>
// Sessions removed from claudeSdkSessions but whose SDK/CLI process has not
// acknowledged AbortController.abort() yet. Destructive workspace teardown
// waits for every entry for the thread instead of mistaking "removed from the
// active map" for "process exited".
export const terminatingClaudeSdkSessions = new Map(); // threadId -> Set<session>
// A foreground turn can finish while Claude-owned background agents keep
// running. Retain that completed run id as a cancellable handle until the
// background work settles or a new turn takes over.
export const claudeBackgroundRunSessions = new Map(); // runId -> session

export const clearClaudeBackgroundRun = (session) => {
  if (!session.backgroundRunId) return;
  if (claudeBackgroundRunSessions.get(session.backgroundRunId) === session) {
    claudeBackgroundRunSessions.delete(session.backgroundRunId);
  }
  session.backgroundRunId = null;
};

export const retainClaudeBackgroundRun = (session, runId) => {
  clearClaudeBackgroundRun(session);
  session.backgroundRunId = runId;
  claudeBackgroundRunSessions.set(runId, session);
};

// Claude only: other providers have no background-task roster to attach to.
export const WAIT_FOR_BACKGROUND_TASKS_DESCRIPTION =
  'Keep this Durango Code thread in Working while background commands you are waiting on run. Call it right after starting a background Bash command (run_in_background) whose result you will act on, such as a build, deploy, release, test run, or a wait-until loop, passing the task id it printed. When the command finishes you are re-invoked with its result, and the thread reads as Working the whole time instead of finished. Do not use it for work you leave running (dev servers, watchers, log tails). While the thread idles on a command that is still running, Durango Code re-invokes you to check on it (after check_in_seconds, then at doubling intervals), so a command that finished its work but has not exited does not hold the thread. `waiting: false` stops waiting without stopping the command.';

// The tool is usually deferred (only its name is listed), so say when to use it.
export const CLAUDE_BACKGROUND_WAIT_TIP = [
  '# Background commands (Durango Code)',
  'Run anything that can take more than a couple of minutes (deploys, releases, long builds or tests, wait-until loops) with run_in_background: Durango Code refuses foreground Bash calls with a timeout over 5 minutes, and polling loops or blocking TaskOutput waits over 2. When you will wait for its result before you are done, call mcp__orion__wait_for_background_tasks with its task id right after starting it, so the thread stays Working until it finishes (not for dev servers or watchers). Make background commands exit when their work is done (no pipelines padded with `sleep`, polling loops with a stop condition).',
].join('\n');

// SDK hooks are one object per session; join each event's matchers.
const mergeClaudeHooks = (...sets) => {
  const merged = {};
  for (const set of sets) {
    for (const [event, matchers] of Object.entries(set)) merged[event] = [...(merged[event] ?? []), ...matchers];
  }
  return merged;
};

// Same reason: say when to reach for request_user_action (user-actions.js).
export const CLAUDE_USER_ACTION_TIP = [
  '# Actions only the user can take (Durango Code)',
  'When the user must do something outside this chat (a browser login or OAuth you started, a device code, approving a prompt on their machine), call mcp__orion__request_user_action instead of asking in a message.',
].join('\n');

// Same reason: an agent that doesn't know request_secret asks for the value
// in chat. The tool itself is deferred (its description carries the rules).
// The hints in the system prompt stay one or two lines each: they are sent
// with every call of every thread, and each tool's description (read only
// when the tool is loaded) carries the details.
export const CLAUDE_SECRET_TIP = [
  '# Secrets only the user has (Durango Code)',
  "When you need a secret only the user has (API key, token, password, sudo password, PIN, 2FA or pairing code), call mcp__orion__request_secret: never ask for it in chat or hand the step to the user's terminal.",
].join('\n');

// Say when to illustrate with show_html (visual-tools.js); the tool
// description carries the page rules.
export const CLAUDE_VISUALS_TIP = [
  '# Visuals in the thread (Durango Code)',
  'When a chart, diagram or comparison explains something better than prose, or the user asks to see or visualize something, show it with mcp__orion__show_html.',
].join('\n');

// Mirrored in mcp-bridge-shim.cjs's spawn_subagent schema; keep in step.
const SPAWN_SUBAGENT_EFFORT_DESCRIPTION =
  'Reasoning effort for the subagent, e.g. "low", "medium", "high", "xhigh" or "max" (the levels the model supports in its effort picker). Omit to keep the default: the effort this thread last used for that provider.';

// In-process MCP server offered to every Claude SDK session so any thread can
// delegate to another model (via @-mentions or direct subagent spawns). The
// tool asks the renderer to spawn a subthread on another model and blocks
// until the subagent's final report arrives.
export const createOrionMcpServer = ({ createSdkMcpServer, tool }, { z }, session) =>
  createSdkMcpServer({
    name: 'orion',
    version: '1.0.0',
    tools: [
      tool(
        'spawn_subagent',
        'Spawn a Durango Code subagent on a specific model to perform a task. Blocks until the subagent finishes and returns its final report. Safe to call multiple times in one message — parallel calls run their subagents concurrently. Use for delegating work to another model or to a model the user asks for, whether by @-mention or by name. Prefer it to running that model\'s CLI yourself.',
        {
          model: z.string().describe('Target model ID, slug, or label'),
          prompt: z
            .string()
            .describe('Complete, self-contained task for the subagent, including all context it needs and what to report back'),
          title: z.string().optional().describe('Short title for the subthread shown in the sidebar'),
          role: z
            .string()
            .optional()
            .describe('Optional short role label describing the subagent\'s focus (e.g. "reviewer", "researcher", "implementation")'),
          effort: z
            .string()
            .optional()
            .describe(SPAWN_SUBAGENT_EFFORT_DESCRIPTION),
        },
        async (args) => {
          const name = String(args.title || args.model || 'subagent');
          let stopped = false;
          // A steer stops the wait, not the subagent (steerClaudeSdkRun).
          return runClaudeDetachableCall(
            session,
            requestSubagentSpawn(
              {
                getSender: () => session.sender,
                threadId: session.threadId,
                projectPath: session.projectPath,
                accessMode: session.accessMode,
              },
              args,
              { onOutcome: (outcome) => (stopped = outcome?.stopped === true) }
            ).then((resultText) => ({ content: [{ type: 'text', text: resultText }] })),
            {
              wasStopped: () => stopped,
              detachedText: `The subagent "${name}" is still running. The user sent you a message while you waited, so Durango Code stopped waiting without stopping the subagent. Its final report reaches you on its own when it finishes; it shows under this thread's subagents meanwhile.`,
              reportLabel: `The subagent "${name}"`,
            }
          );
        },
        {
          // INTENTIONAL, NOT A BUG — do not remove this annotation. It has
          // been flagged (and once wrongly "fixed") by automated review as an
          // unsafe hint on a mutating tool; removing it breaks multi-subagent
          // orchestration outright.
          //
          // Why it exists: Claude Code only runs MCP tool calls from one
          // assistant message concurrently when the tool's annotations
          // declare readOnlyHint (isConcurrencySafe falls back to false
          // otherwise). Since spawn_subagent blocks until its child's entire
          // multi-minute run completes, removing the hint serializes parallel
          // spawns behind the first child — killing subagent fan-out — and
          // queues a same-message stop_subagent behind the very spawn it is
          // meant to cancel.
          //
          // Why it is safe: the hint is honest at the layer it operates on.
          // The call mutates nothing in the driver's own session, and the
          // spawned child inherits the driver's access mode rather than
          // escalating it. No Orion driver keys approval off this hint —
          // every driver special-cases the orion tools by qualified name —
          // so in practice it governs call scheduling only, never
          // permissions. Concurrent children sharing one checkout is a
          // deliberate, prompt-level tradeoff the orchestrating model
          // manages, same as any client's native parallel task tools.
          //
          // Mirrored in mcp-bridge-shim.cjs for the non-Claude providers;
          // keep the two in sync.
          annotations: { readOnlyHint: true },
        }
      ),
      tool(
        'stop_subagent',
        'Stop a running Durango Code subagent that was started with spawn_subagent. Identify it by model and/or title; the selector must match exactly one running subagent unless `all` is true, which stops every match. With no arguments, stops the single running subagent. Use when the user asks to cancel a delegation or when abandoning a stalled subagent in favor of another. Returns a description of what was stopped, or the list of running subagents when the selector was ambiguous or matched nothing.',
        {
          model: z
            .string()
            .optional()
            .describe('Model of the subagent to stop: model id, slug, or label (fuzzy match)'),
          title: z
            .string()
            .optional()
            .describe('Title (or substring) of the subagent subthread to stop'),
          all: z
            .boolean()
            .optional()
            .describe(
              'Stop every running subagent the selector matches (or every running subagent when no selector is given) instead of requiring a unique match'
            ),
        },
        async (args) => {
          const resultText = await requestSubagentStop(
            {
              getSender: () => session.sender,
              threadId: session.threadId,
            },
            args
          );
          return { content: [{ type: 'text', text: resultText }] };
        },
        {
          // INTENTIONAL, NOT A BUG — do not remove; see the rationale on
          // spawn_subagent above. This hint matters even more here: without
          // it, a stop_subagent issued in the same assistant message queues
          // behind the blocking spawn it is trying to cancel, so the
          // "replace a stalled subagent" flow this tool exists for cannot
          // work at all. Yes, stopping is effectful — but no Orion driver
          // keys approval off this hint (each special-cases the orion tools
          // by qualified name), so it only governs call scheduling, and the
          // call mutates nothing in the driver's own session.
          annotations: { readOnlyHint: true },
        }
      ),
      tool(
        'read_thread',
        'Read the transcript of another Durango Code thread (a separate agent conversation in this app) by thread_id — use it when the user @-mentions a thread (the [Thread mentions] context block carries the ids) or when you need context from prior Durango Code work. Returns thread metadata plus a page of its messages, the newest page by default; browse earlier messages with offset/limit, or page through a very long message with offset, limit=1, and char_offset.',
        {
          thread_id: z
            .string()
            .describe('Thread id — the exact id from the [Thread mentions] block (a unique prefix or the @thread mention token also resolve)'),
          offset: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('1-based index of the first message to return; messages are ordered oldest to newest. Omit to get the newest messages.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(READ_THREAD_MAX_LIMIT)
            .optional()
            .describe(`Maximum number of messages to return (default ${READ_THREAD_DEFAULT_LIMIT})`),
          char_offset: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("1-based character offset into a long message's content (use with offset and limit=1 when a message was truncated)."),
        },
        async (args) => {
          const resultText = await readThreadForAgent(args);
          return { content: [{ type: 'text', text: resultText }] };
        },
        {
          // Genuinely read-only: reads persisted transcripts from disk and
          // mutates nothing. Mirrored in mcp-bridge-shim.cjs; keep in sync.
          annotations: { readOnlyHint: true },
        }
      ),
      tool(
        'load_tools',
        loadToolsDescription(session),
        {
          apps: z
            .array(z.string())
            .optional()
            .describe('Names of the apps to load. Omit to list the apps that can be loaded.'),
        },
        async ({ apps }) => ({ content: [{ type: 'text', text: await loadClaudeOrionMcpServers(session, apps) }] }),
        // Loading only connects a server the user already set up; its tools
        // keep their own approval (canUseTool), so calls can run in parallel.
        { annotations: { readOnlyHint: true } }
      ),
      tool(
        'wait_for_background_tasks',
        WAIT_FOR_BACKGROUND_TASKS_DESCRIPTION,
        {
          task_ids: z
            .array(z.string())
            .min(1)
            .max(20)
            .describe('Background task ids, as printed when the command started ("running in background with ID: …")'),
          waiting: z
            .boolean()
            .optional()
            .describe('false stops waiting on these tasks (they keep running); default true'),
          check_in_seconds: z
            .number()
            .int()
            .min(CLAUDE_BACKGROUND_CHECK_IN_MIN_S)
            .max(CLAUDE_BACKGROUND_CHECK_IN_MAX_S)
            .optional()
            .describe(
              `Seconds until you are re-invoked to check on a task that is still running (default ${CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S}; later check-ins double, up to ${CLAUDE_BACKGROUND_CHECK_IN_MAX_S}). Set it to when you expect the work to be done.`
            ),
        },
        async ({ task_ids: taskIds, waiting = true, check_in_seconds: checkInSeconds }) => {
          const { matched, unmatched } = setClaudeBackgroundTasksAwaited(session, taskIds, waiting);
          if (matched.length > 0) {
            updateClaudeBackgroundCheckIn(
              session,
              checkInSeconds === undefined ? undefined : checkInSeconds * 1000
            );
          }
          const lines = [];
          if (matched.length > 0) {
            lines.push(
              waiting
                ? `Waiting on ${matched.join(', ')}: the thread stays Working until ${matched.length === 1 ? 'it finishes' : 'they finish'} and you are re-invoked with the result. If ${matched.length === 1 ? 'it is' : 'any is'} still running in ${formatClaudeCheckInDelay(session.backgroundCheckIn?.delayMs)}, you are re-invoked to check on ${matched.length === 1 ? 'it' : 'them'}.`
                : `No longer waiting on ${matched.join(', ')}. ${matched.length === 1 ? 'It keeps' : 'They keep'} running.`
            );
          }
          if (unmatched.length > 0) {
            lines.push(`No running background task has the id ${unmatched.join(', ')}.`);
          }
          return {
            content: [{ type: 'text', text: lines.join('\n') }],
            ...(matched.length === 0 ? { isError: true } : {}),
          };
        },
        // Only changes how Durango Code presents this thread's own turn.
        { annotations: { readOnlyHint: true } }
      ),
      // User actions (user-actions.js). Mirrored in mcp-bridge-shim.cjs;
      // test-durango-tools.mjs keeps them in sync.
      tool(
        'request_user_action',
        USER_ACTION_TOOL_DESCRIPTIONS.request_user_action,
        {
          action: z
            .string()
            .max(USER_ACTION_MAX_CHARS)
            .describe(USER_ACTION_TOOL_INPUT_SCHEMAS.request_user_action.properties.action.description),
          url: z.string().optional().describe(USER_ACTION_TOOL_INPUT_SCHEMAS.request_user_action.properties.url.description),
          check: z
            .string()
            .max(USER_ACTION_CHECK_MAX_CHARS)
            .optional()
            .describe(USER_ACTION_TOOL_INPUT_SCHEMAS.request_user_action.properties.check.description),
        },
        async (args) =>
          durangoToolResult(
            await runUserActionTool('request_user_action', args, {
              getSender: () => session.sender,
              threadId: session.threadId,
              projectPath: session.projectPath,
              accessMode: session.accessMode,
            })
          ),
        // Only changes how Durango Code presents this thread.
        { annotations: { readOnlyHint: true } }
      ),
      tool(
        'resolve_user_action',
        USER_ACTION_TOOL_DESCRIPTIONS.resolve_user_action,
        {
          action_id: z
            .string()
            .optional()
            .describe(USER_ACTION_TOOL_INPUT_SCHEMAS.resolve_user_action.properties.action_id.description),
        },
        async (args) =>
          durangoToolResult(
            await runUserActionTool('resolve_user_action', args, {
              getSender: () => session.sender,
              threadId: session.threadId,
            })
          ),
        { annotations: { readOnlyHint: true } }
      ),
      // Secret requests (secret-requests.js). Mirrored in mcp-bridge-shim.cjs;
      // test-durango-tools.mjs keeps them in sync. Blocks until the user
      // answers; Stop (the SDK's abort) or disposing the session cancels it.
      tool(
        'request_secret',
        SECRET_TOOL_DESCRIPTIONS.request_secret,
        {
          label: z
            .string()
            .max(SECRET_LABEL_MAX_CHARS)
            .describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.label.description),
          reason: z
            .string()
            .max(SECRET_REASON_MAX_CHARS)
            .describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.reason.description),
          url: z.string().optional().describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.url.description),
          placeholder: z
            .string()
            .optional()
            .describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.placeholder.description),
          delivery: z
            .enum(['file', 'ref'])
            .optional()
            .describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.delivery.description),
          value: z.string().optional().describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.value.description),
          timeout_seconds: z
            .number()
            .int()
            .min(SECRET_TIMEOUT_MIN_S)
            .max(SECRET_TIMEOUT_MAX_S)
            .optional()
            .describe(SECRET_TOOL_INPUT_SCHEMAS.request_secret.properties.timeout_seconds.description),
        },
        async (args, extra) =>
          durangoToolResult(
            await runSecretTool('request_secret', args, {
              getSender: () => session.sender,
              threadId: session.threadId,
              owner: session,
              signal: extra?.signal instanceof AbortSignal ? extra.signal : undefined,
            })
          ),
        { annotations: { readOnlyHint: true } }
      ),
      // Inline visuals (visual-tools.js). Mirrored in mcp-bridge-shim.cjs;
      // test-durango-tools.mjs keeps them in sync.
      tool(
        'show_html',
        VISUAL_TOOL_DESCRIPTIONS.show_html,
        {
          html: z.string().describe(VISUAL_TOOL_INPUT_SCHEMAS.show_html.properties.html.description),
          title: z.string().describe(VISUAL_TOOL_INPUT_SCHEMAS.show_html.properties.title.description),
          height: z
            .number()
            .int()
            .min(VISUAL_MIN_HEIGHT)
            .max(VISUAL_MAX_HEIGHT)
            .optional()
            .describe(VISUAL_TOOL_INPUT_SCHEMAS.show_html.properties.height.description),
        },
        async (args) =>
          durangoToolResult(
            await runVisualTool('show_html', args, {
              getSender: () => session.sender,
              threadId: session.threadId,
              // The turn this call belongs to (a background turn included).
              runId: session.activeTurns?.[0]?.runId,
            })
          ),
        // A sandboxed page with no network: only changes how Durango Code
        // presents this thread.
        { annotations: { readOnlyHint: true } }
      ),
      // Durango Chat tools (durango-tools.js). Mirrored in mcp-bridge-shim.cjs
      // for the other providers; test-durango-tools.mjs keeps them in sync.
      tool(
        'search_chats',
        DURANGO_TOOL_DESCRIPTIONS.search_chats,
        {
          query: z.string().describe('Keywords to search chat titles and content'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(SEARCH_CHATS_MAX_LIMIT)
            .optional()
            .describe(`Maximum number of chats to return (default ${SEARCH_CHATS_DEFAULT_LIMIT})`),
        },
        async (args) => durangoToolResult(await runDurangoTool('search_chats', args, session)),
        { annotations: { readOnlyHint: true } }
      ),
      tool(
        'read_chat',
        DURANGO_TOOL_DESCRIPTIONS.read_chat,
        {
          chatId: z
            .string()
            .describe(
              'Durango chat id, @chat token, or durango.sh chat URL (from the [Durango chat mentions] block, search_chats, or a pasted /chats/...?thread=... or /c/... link)'
            ),
          cursor: z
            .string()
            .optional()
            .describe('Paging cursor returned by a previous read_chat call; omit for the newest messages'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(READ_CHAT_MAX_LIMIT)
            .optional()
            .describe(`Maximum number of messages to return (default ${READ_CHAT_DEFAULT_LIMIT})`),
        },
        async (args) => durangoToolResult(await runDurangoTool('read_chat', args, session)),
        { annotations: { readOnlyHint: true } }
      ),
      tool(
        'recall_memory',
        DURANGO_TOOL_DESCRIPTIONS.recall_memory,
        {
          query: z.string().describe('What to recall, e.g. "deployment preferences for futuremail"'),
        },
        async (args) => durangoToolResult(await runDurangoTool('recall_memory', args, session)),
        { annotations: { readOnlyHint: true } }
      ),
      tool(
        'remember',
        DURANGO_TOOL_DESCRIPTIONS.remember,
        {
          fact: z.string().describe('One short, self-contained fact, e.g. "Prefers bun over npm."'),
        },
        // Writes a pending memory candidate on Durango; refused in Read only.
        async (args) => durangoToolResult(await runDurangoTool('remember', args, session))
      ),
      // Built-in browser (browser-tools.js holds the schemas; the bridge shim
      // lists the same ones). Every browser mode but 'off' includes them;
      // 'chrome' adds Claude in Chrome for signed-in sites.
      ...(hasBuiltinBrowser(session.browserMode) ? claudeBrowserTools(tool, z, session) : []),
      ...(claudeDeviceToolsEnabled(session) ? createClaudeDeviceTools(tool, z, session) : []),
      ...(session.machinesEnabled ? claudeMachineTools(tool, z, session) : []),
      ...claudeThemeTools(tool, z, session),
      ...claudeAppTools(tool, z, session),
      ...((session.desktopControl ?? computerSettingsForRuntime()).enabled &&
      (session.desktopControl ?? computerSettingsForRuntime()).toolLoading !== 'on-demand'
        ? claudeComputerTools(tool, z, session)
        : []),
      ...claudeProjectNotesTools(tool, z, session),
      ...claudeNotesTools(tool, z, session),
      ...claudeMovieTools(tool, z, session),
    ],
  });

// Theme tools (theme-tools.js holds the schemas; the bridge lists the same
// ones through `__tools`): an agent restyles Durango Code live.
const claudeThemeTools = (tool, z, session) =>
  themeMcpToolDefinitions(session.accessMode).map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args, extra) =>
        durangoToolResultWithImages(
          await runThemeTool(definition.name, args, {
            getSender: () => session.sender,
            threadId: session.threadId,
            runId: session.activeTurns?.[0]?.runId,
            accessMode: session.accessMode,
            signal: extra?.signal instanceof AbortSignal ? extra.signal : undefined,
          })
        ),
      definition.annotations ? { annotations: definition.annotations } : undefined
    )
  );

// Using Durango Code's own window (app-tools.js holds the schemas; the bridge
// lists the same ones through `__tools`).
const claudeAppTools = (tool, z, session) =>
  appMcpToolDefinitions(session.accessMode).map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args) =>
        durangoToolResultWithImages(
          await runAppTool(definition.name, args, {
            getSender: () => session.sender,
            threadId: session.threadId,
            accessMode: session.accessMode,
          })
        ),
      definition.annotations ? { annotations: definition.annotations } : undefined
    )
  );

// Native Desktop Control (computer-tools.js holds the schemas; the bridge lists
// the same ones through `__tools`).
const claudeComputerTools = (tool, z, session) =>
  computerMcpToolDefinitions(session.accessMode).map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args, extra) =>
        durangoToolResultWithImages(
          await runComputerTool(definition.name, args, {
            threadId: session.threadId,
            accessMode: session.accessMode,
            signal: extra?.signal instanceof AbortSignal ? extra.signal : undefined,
          })
        ),
      definition.annotations ? { annotations: definition.annotations } : undefined
    )
  );

const createDesktopControlMcpServer = ({ createSdkMcpServer, tool }, { z }, session) =>
  createSdkMcpServer({
    name: 'desktop-control',
    version: '1.0.0',
    tools: claudeComputerTools(tool, z, session),
  });

// The thread's project notes (project-notes-tool.js holds the schema; the
// bridge lists the same one through `__tools`).
const claudeProjectNotesTools = (tool, z, session) =>
  projectNotesToolDefinitions().map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args) =>
        durangoToolResult(
          await runProjectNotesTool(definition.name, args, { projectId: session.projectId, projectPath: session.projectPath })
        ),
      { annotations: definition.annotations }
    )
  );

// Durango Notes (/notes, durango-notes-tools.js holds the schemas; the bridge
// lists the same ones through `__tools`).
const claudeNotesTools = (tool, z, session) =>
  notesMcpToolDefinitions(session.accessMode).map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args) =>
        durangoToolResult(
          await runNotesTool(definition.name, args, {
            accessMode: session.accessMode,
            threadId: session.threadId,
          })
        ),
      ...(definition.annotations ? [{ annotations: definition.annotations }] : [])
    )
  );

// Creator Studio Movie Editor (durango-movie-tools.js holds the schemas; the
// bridge lists the same ones through `__tools`).
const claudeMovieTools = (tool, z, session) =>
  movieMcpToolDefinitions({ accessMode: session.accessMode }).map((definition) =>
    tool(
      definition.name,
      definition.description,
      zodShapeForInputSchema(z, definition.inputSchema),
      async (args) =>
        durangoToolResult(
          await runMovieTool(definition.name, args, {
            accessMode: session.accessMode,
          })
        ),
      ...(definition.annotations ? [{ annotations: definition.annotations }] : [])
    )
  );

// The user's other machines (machine-tools.js holds the schemas; the bridge
// lists the same ones), registered while remote control can reach one.
const claudeMachineTools = (tool, z, session) =>
  machineToolsForAccessMode(session.accessMode, { hopDepth: session.hopDepth, threadId: session.threadId }).map((definition) => {
    const required = new Set(definition.inputSchema.required ?? []);
    const shape = {};
    for (const [key, property] of Object.entries(definition.inputSchema.properties ?? {})) {
      const type = zodForJsonSchema(z, property);
      shape[key] = required.has(key) ? type : type.optional();
    }
    return tool(
      definition.name,
      definition.description,
      shape,
      async (args, extra) => {
        // Once a steer stops the wait, this call's own abort (the turn here
        // ending) must not end the wait for the agent's reply.
        let detached = false;
        let stopped = false;
        const controller = new AbortController();
        const callSignal = extra?.signal instanceof AbortSignal ? extra.signal : undefined;
        if (callSignal?.aborted) controller.abort();
        callSignal?.addEventListener('abort', () => !detached && controller.abort(), { once: true });
        const result = runMachineTool(definition.name, args, {
          accessMode: session.accessMode,
          projectPath: session.projectPath,
          // Who is calling: an agent turn started there runs under this
          // thread here, with this model's provider by default.
          threadId: session.threadId,
          providerId: 'claude',
          modelId: session.createParams?.model?.id,
          hopDepth: session.hopDepth,
          remoteOriginChain: session.remoteOriginChain,
          signal: controller.signal,
        }).then((outcome) => {
          stopped = outcome?.stopped === true;
          return durangoToolResult(outcome);
        });
        // Waiting on an agent turn there: a steer stops the wait, not the
        // agent (steerClaudeSdkRun).
        const waitsOnRemoteTurn =
          (definition.name === 'machine_run_agent' && args?.wait !== false) ||
          (definition.name === 'machine_steer_agent' && args?.wait === true);
        if (!waitsOnRemoteTurn) return result;
        const where = typeof args?.machine === 'string' && args.machine ? args.machine : 'the other machine';
        return runClaudeDetachableCall(session, result, {
          detachedText: `The agent turn on ${where} is still running. The user sent you a message while you waited, so Durango Code stopped waiting without stopping that agent. Its final reply reaches you on its own when the turn ends; check on it meanwhile with machine_threads and machine_read_thread, or steer it mid-turn with machine_steer_agent.`,
          reportLabel:
            definition.name === 'machine_steer_agent'
              ? `The agent turn you steered on ${where}`
              : `The agent turn you started on ${where}`,
          onDetach: () => {
            detached = true;
          },
          wasStopped: () => stopped,
        });
      },
      definition.readOnly ? { annotations: { readOnlyHint: true } } : undefined
    );
  });

// Simulator tools (device-tools.js), registered only while the user lets
// agents use devices; each call re-checks. Mirrored in mcp-bridge-shim.cjs;
// test-durango-tools.mjs keeps them in sync.
export const claudeDeviceToolsEnabled = (session) =>
  session?.devicesEnabled ?? agentDeviceAccessAllowed(getCachedDeviceSettings());

const createClaudeDeviceTools = (tool, z, session) => {
  const props = (name) => DEVICE_TOOL_INPUT_SCHEMAS[name].properties;
  const run = (name) => async (args) =>
    durangoToolContentResult(
      await runDeviceTool(name, args, {
        threadId: session.threadId,
        getSender: () => session.sender,
        accessMode: session.accessMode,
      })
    );
  return [
    tool(
      'device_list',
      DEVICE_TOOL_DESCRIPTIONS.device_list,
      { platform: z.enum(['ios', 'android']).optional().describe(props('device_list').platform.description) },
      run('device_list'),
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      'device_open',
      DEVICE_TOOL_DESCRIPTIONS.device_open,
      {
        deviceId: z.string().optional().describe(props('device_open').deviceId.description),
        platform: z.enum(['ios', 'android']).optional().describe(props('device_open').platform.description),
      },
      run('device_open')
    ),
    tool(
      'device_screenshot',
      DEVICE_TOOL_DESCRIPTIONS.device_screenshot,
      { deviceId: z.string().optional().describe(props('device_screenshot').deviceId.description) },
      run('device_screenshot'),
      { annotations: { readOnlyHint: true } }
    ),
    tool(
      'device_close',
      DEVICE_TOOL_DESCRIPTIONS.device_close,
      {
        deviceId: z.string().optional().describe(props('device_close').deviceId.description),
        shutdown: z.boolean().optional().describe(props('device_close').shutdown.description),
      },
      run('device_close')
    ),
  ];
};

const durangoToolResult = ({ ok, text }) => ({
  content: [{ type: 'text', text }],
  ...(ok ? {} : { isError: true }),
});

// Like durangoToolResult, plus image blocks (browser screenshots).
const durangoToolResultWithImages = ({ ok, text, images }) => ({
  content: [
    { type: 'text', text },
    ...(images ?? []).map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
  ],
  ...(ok ? {} : { isError: true }),
});


// Claude Task subagents share their parent's session; the PreToolUse hook
// below stamps their agent id into `_agent` so each gets its own tabs.
export const CLAUDE_BROWSER_AGENT_ARG = '_agent';

export const claudeBrowserTools = (tool, z, session) =>
  browserToolsForAccessMode(session.accessMode).map((definition) => {
    const required = new Set(definition.inputSchema.required ?? []);
    const shape = {};
    for (const [key, property] of Object.entries(definition.inputSchema.properties ?? {})) {
      const type = zodForJsonSchema(z, property);
      shape[key] = required.has(key) ? type : type.optional();
    }
    shape[CLAUDE_BROWSER_AGENT_ARG] = z.string().optional().describe('Set by Durango Code; leave it out.');
    return tool(
      definition.name,
      definition.description,
      shape,
      async ({ [CLAUDE_BROWSER_AGENT_ARG]: agentId, ...args }, extra) =>
        durangoToolResultWithImages(
          await runBrowserTool(definition.name, args, {
            threadId: session.threadId,
            agentId: typeof agentId === 'string' && agentId ? agentId : null,
            projectPath: session.projectPath,
            accessMode: session.accessMode,
            browserMode: session.browserMode,
            signedInBrowser: signedInBrowserFor(session.browserMode),
            signal: extra?.signal instanceof AbortSignal ? extra.signal : undefined,
          })
        ),
      definition.readOnly ? { annotations: { readOnlyHint: true } } : undefined
    );
  });

// PreToolUse: inside a Task subagent the hook input carries agent_id.
export const claudeBrowserAgentHooks = () => ({
  PreToolUse: [
    {
      matcher: '^mcp__orion__browser_',
      hooks: [
        async (input) => {
          if (!input?.agent_id || !input.tool_input || typeof input.tool_input !== 'object') {
            return { continue: true };
          }
          return {
            // No permissionDecision: the input changes, approval stays with
            // the session's own rules (verified live with a Task subagent).
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              updatedInput: { ...input.tool_input, [CLAUDE_BROWSER_AGENT_ARG]: input.agent_id },
            },
          };
        },
      ],
    },
  ],
});

// Secrets saved through request_secret, kept from the model in Claude runs.
// Tools of other MCP servers in this session (apps connected through Durango
// Code, Claude in Chrome) take secret refs (delivery "ref"): the SDK runs
// those servers itself, so the ref becomes the value in the call's input here
// (PreToolUse); an unknown, expired or other thread's ref denies the call, so
// the ref itself is never sent. Orion's own tools resolve refs where they take
// them (browser-tools.js). Every tool's output (Bash printing a token read
// from a secret file, an app echoing its input) is scrubbed of saved secrets
// before the model reads it (PostToolUse; free while none is saved), and of
// the exact secrets a call was handed whatever their length. A failed call's
// error can't be rewritten by a hook (PostToolUseFailure only adds context).
export const claudeSecretRefHooks = (session) => {
  const isOwnedOrionTool = (name) =>
    typeof name === 'string' &&
    (name.startsWith('mcp__orion__') || name.startsWith('mcp__desktop-control__'));
  const appTool = (name) => typeof name === 'string' && name.startsWith('mcp__') && !isOwnedOrionTool(name);
  const handed = new Map(); // tool_use_id -> secrets that call was handed
  return {
    PreToolUse: [
      {
        matcher: '^mcp__',
        hooks: [
          async (input) => {
            if (!appTool(input?.tool_name) || !input.tool_input || typeof input.tool_input !== 'object') return { continue: true };
            const resolved = resolveSecretRefs(input.tool_input, { threadId: session.threadId });
            if (!resolved.ok) {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: resolved.text,
                },
              };
            }
            if (resolved.used === 0) return { continue: true };
            if (input.tool_use_id) handed.set(input.tool_use_id, resolved.values);
            // No permissionDecision: approval stays with the session's rules.
            return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: resolved.value } };
          },
        ],
      },
    ],
    PostToolUse: [
      {
        hooks: [
          async (input) => {
            const name = input?.tool_name;
            const alsoValues = handed.get(input?.tool_use_id) ?? [];
            handed.delete(input?.tool_use_id);
            // Orion's own tools (including `mcp__desktop-control__*`) resolve
            // and scrub secrets themselves.
            if (typeof name !== 'string' || isOwnedOrionTool(name)) return { continue: true };
            const scrubbed = redactSecrets(input.tool_response, { alsoValues });
            if (scrubbed === input.tool_response) return { continue: true };
            return {
              hookSpecificOutput: {
                hookEventName: 'PostToolUse',
                ...(appTool(name) ? { updatedMCPToolOutput: scrubbed } : { updatedToolOutput: scrubbed }),
              },
            };
          },
        ],
      },
    ],
    PostToolUseFailure: [
      {
        hooks: [
          async (input) => {
            handed.delete(input?.tool_use_id);
            return { continue: true };
          },
        ],
      },
    ],
  };
};

// Sibling of durangoToolResult for tools that may return MCP content blocks
// (an image from device_screenshot): `content` when present, else the text.
const durangoToolContentResult = ({ ok, text, content }) => ({
  content: Array.isArray(content) && content.length ? content : [{ type: 'text', text }],
  ...(ok ? {} : { isError: true }),
});

// Legacy extra-flags string ("--foo bar --baz") -> SDK extraArgs map.
export const claudeExtraArgsMap = (extraArgsString) => {
  const tokens = parseExtraArgs(extraArgsString);
  const map = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const eq = key.indexOf('=');
    if (eq !== -1) {
      map[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = tokens[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      map[key] = next;
      i += 1;
    } else {
      map[key] = null;
    }
  }
  return map;
};

export const claudeSdkOptionsForInput = (model, input) => {
  const accessMode = input.accessMode || 'full-access';
  const providerOptions =
    input.providerOptions && typeof input.providerOptions === 'object' ? input.providerOptions : {};
  const reasoningEffort = input.claudeReasoningEffort || defaultClaudeReasoningEffort;
  const contextWindow = input.claudeContextWindow || defaultClaudeContextWindow;
  // Browser MCP tools can mutate signed-in external state, so Read only must
  // not expose or pre-approve them even though the filesystem sandbox would
  // otherwise remain intact (browserModeFor turns Chrome off there).
  const browser = browserModeFor('claude', providerOptions, accessMode, {
    chromeConnected: isChromeBridgeConnected(),
  });
  const chrome = browser === 'chrome';
  const allowedTools =
    accessMode !== 'full-access'
      ? String(providerOptions.allowedTools || '')
          .split(',')
          .map((tool) => tool.trim())
          .filter(
            (tool) =>
              Boolean(tool) &&
              (accessMode !== 'read-only' || !tool.startsWith('mcp__claude-in-chrome'))
          )
      : [];
  // Claude in Chrome tools are MCP tools; headless runs can't show permission
  // prompts, so Workspace write pre-approves the server. Read only disabled it
  // above because browser actions are external mutations.
  if (chrome && accessMode !== 'full-access') allowedTools.push('mcp__claude-in-chrome');
  const extraArgs = claudeExtraArgsMap(providerOptions.extraArgs);
  // Browser control via the Claude Chrome extension. Verified to work in
  // headless --print/stream-json sessions (exposes mcp__claude-in-chrome__*).
  if (chrome) extraArgs.chrome = null; // bare --chrome flag
  return {
    model: claudeModelArgForContextWindow(model.slug, contextWindow),
    effort: claudeEffortForCli(reasoningEffort),
    accessMode,
    ultracode: reasoningEffort === 'ultracode',
    allowedTools,
    extraArgs,
    browser,
  };
};

// Async iterable the SDK reads user turns from; push() hands the next turn to
// a paused reader, close() ends the stream (and with it the CLI process).
export const createClaudeInputQueue = () => {
  const pending = [];
  let wake = null;
  let closed = false;
  return {
    push(message) {
      pending.push(message);
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    },
    close() {
      closed = true;
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    },
    async *stream() {
      while (true) {
        while (pending.length > 0) yield pending.shift();
        if (closed) return;
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
  };
};

const formatClaudeTokenShort = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
};

export const claudeContextTokensFromUsage = (usage) => {
  if (!usage || typeof usage !== 'object') return null;
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
  const total =
    count(usage.input_tokens) +
    count(usage.cache_read_input_tokens) +
    count(usage.cache_creation_input_tokens) +
    count(usage.output_tokens);
  return total > 0 ? total : null;
};

const stripClaudeModelSuffix = (name) =>
  typeof name === 'string' ? name.trim().replace(/\[[^\]]+\]$/, '') : '';

export const claudeContextWindowFromResult = (result, model = null) => {
  const modelUsage = result?.modelUsage;
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Object.entries(modelUsage).filter(
    ([, entry]) => typeof entry?.contextWindow === 'number' && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
  );
  if (entries.length === 0) return null;
  const target = typeof model === 'string' ? model.trim() : '';
  const targetBase = stripClaudeModelSuffix(target);
  if (target) {
    const exact = entries.find(([key, entry]) => key === target || entry.canonicalModel === target);
    if (exact) return exact[1].contextWindow;
    const baseMatch = entries.find(
      ([key, entry]) =>
        stripClaudeModelSuffix(key) === targetBase ||
        stripClaudeModelSuffix(entry.canonicalModel) === targetBase
    );
    if (baseMatch) return baseMatch[1].contextWindow;
  }
  return entries.length === 1 ? entries[0][1].contextWindow : entries[entries.length - 1][1].contextWindow;
};

export const claudeStatsFromResult = (
  result,
  { contextTokens = null, model = null, fallbackModel = null, fallbackContextWindow = null } = {}
) => {
  const usage = result?.usage;
  const cachedRead = usage && typeof usage === 'object' ? (usage.cache_read_input_tokens ?? 0) : 0;
  const inputTokens =
    usage && typeof usage === 'object'
      ? (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + cachedRead
      : 0;
  const outputTokens = usage && typeof usage === 'object' ? (usage.output_tokens ?? 0) : 0;
  const resolvedContextTokens =
    typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0
      ? contextTokens
      : null;
  const modelContextWindow =
    claudeContextWindowFromResult(result, model) ??
    (fallbackModel && fallbackModel !== model ? claudeContextWindowFromResult(result, fallbackModel) : null);
  const contextWindow =
    modelContextWindow ??
    (typeof fallbackContextWindow === 'number' &&
    Number.isFinite(fallbackContextWindow) &&
    fallbackContextWindow > 0
      ? fallbackContextWindow
      : null);
  if (inputTokens + outputTokens <= 0 && resolvedContextTokens === null) return null;
  return {
    ...(inputTokens + outputTokens > 0
      ? {
          totalTokens: inputTokens + outputTokens,
          inputTokens,
          outputTokens,
          cachedReadTokens: cachedRead,
        }
      : {}),
    ...(resolvedContextTokens !== null ? { contextTokens: resolvedContextTokens } : {}),
    ...(contextWindow !== null ? { contextWindow } : {}),
  };
};

export const claudeCompactionActivity = (message, turn) => {
  if (!message || message.type !== 'system' || !turn) return null;
  if (message.subtype === 'status') {
    if (message.status === 'compacting') {
      if (!turn.activeCompactionKey) {
        turn.compactionSeq = (turn.compactionSeq ?? 0) + 1;
        turn.activeCompactionKey = `${turn.runId}:compaction:${turn.compactionSeq}`;
        turn.lastCompactionKey = turn.activeCompactionKey;
      }
      return {
        key: turn.activeCompactionKey,
        type: 'tool',
        kind: 'context',
        title: 'Compacting Claude context',
        detail: 'Claude is summarizing earlier messages to free up context window.',
        status: 'running',
      };
    }
    if (message.status === null && turn.activeCompactionKey) {
      const key = turn.activeCompactionKey;
      if (message.compact_result === 'failed' || message.compact_error) {
        turn.activeCompactionKey = null;
        turn.lastCompactionKey = null;
        return {
          key,
          type: 'tool',
          kind: 'context',
          title: 'Claude compaction failed',
          detail:
            typeof message.compact_error === 'string' && message.compact_error.trim()
              ? message.compact_error.trim()
              : 'Claude could not compact the conversation.',
          status: 'error',
        };
      }
      if (message.compact_result === 'success') {
        turn.activeCompactionKey = null;
        return {
          key,
          type: 'tool',
          kind: 'context',
          title: 'Claude context compacted',
          detail: 'Claude compacted the conversation.',
          status: 'done',
        };
      }
    }
    return null;
  }
  if (message.subtype === 'compact_boundary') {
    const key =
      turn.activeCompactionKey ??
      turn.lastCompactionKey ??
      `${turn.runId}:compaction:${(turn.compactionSeq = (turn.compactionSeq ?? 0) + 1)}`;
    turn.activeCompactionKey = null;
    turn.lastCompactionKey = null;
    const meta = message.compact_metadata;
    const pre = formatClaudeTokenShort(meta?.pre_tokens);
    const post = formatClaudeTokenShort(meta?.post_tokens);
    const prefix = meta?.trigger === 'manual' ? 'Manual compaction' : 'Auto-compaction';
    const detail =
      pre && post
        ? `${prefix} reduced context from ${pre} to ${post} tokens.`
        : pre
          ? `${prefix} compacted context from ${pre} tokens.`
          : 'Claude compacted the conversation.';
    return {
      key,
      type: 'tool',
      kind: 'context',
      title: 'Claude context compacted',
      detail,
      status: 'done',
    };
  }
  return null;
};

const settleOpenClaudeCompaction = (session, turn, failed) => {
  if (!turn?.activeCompactionKey) return;
  const key = turn.activeCompactionKey;
  turn.activeCompactionKey = null;
  turn.lastCompactionKey = null;
  emitAgentEvent(session.sender, {
    runId: turn.runId,
    threadId: session.threadId,
    type: 'activity',
    activity: {
      key,
      type: 'tool',
      kind: 'context',
      title: failed ? 'Claude compaction failed' : 'Claude context compacted',
      detail: failed
        ? 'Claude ended the turn before compaction finished.'
        : 'Claude compacted the conversation.',
      status: failed ? 'error' : 'done',
    },
  });
};

export const CLAUDE_SDK_REASONING_EMIT_INTERVAL_MS = 150;

export const createClaudeTurnState = (runId, snapshot) => ({
  runId,
  snapshot,
  streamContext: { textSeen: false },
  knownToolActivities: new Map(),
  // Raw structured arguments keyed by tool_use_id so MCP App cards discovered
  // on tool_result still receive their original structured `toolInput`.
  knownToolInputs: new Map(),
  pendingReasoning: '',
  reasoningSeq: 0,
  reasoningActive: false,
  reasoningEmitted: false,
  reasoningEmitTimer: null,
  lastReasoningEmitAt: 0,
  toolWrittenPaths: new Set(),
  lastContextTokens: null,
  lastAssistantModel: null,
  compactionSeq: 0,
  activeCompactionKey: null,
  lastCompactionKey: null,
});

// Files this turn edited through the harness's file tools. Changed-files
// summaries diff the shared working tree, so this is the only signal that a
// change detected during the turn's window was actually this turn's doing
// (vs. a concurrent thread in the same folder) — see turn-changes.js.
export const CLAUDE_FILE_WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export const trackClaudeFileWrites = (turn, message) => {
  if (message?.type !== 'assistant') return;
  const content = Array.isArray(message?.message?.content) ? message.message.content : [];
  for (const part of content) {
    if (part?.type !== 'tool_use' || !CLAUDE_FILE_WRITE_TOOLS.has(part?.name)) continue;
    const filePath = part.input?.file_path ?? part.input?.notebook_path;
    if (typeof filePath === 'string' && filePath) {
      turn.toolWrittenPaths.add(path.resolve(filePath));
    }
  }
};

export const sendClaudeTurnReasoning = (session, turn, status = 'running') => {
  const detailDelta = turn.pendingReasoning;
  turn.pendingReasoning = '';
  if (!detailDelta && !turn.reasoningEmitted) return;
  turn.reasoningEmitted = true;
  emitAgentEvent(session.sender, {
    runId: turn.runId,
    threadId: session.threadId,
    type: 'activity',
    activity: {
      key: `${turn.runId}:reasoning:${turn.reasoningSeq ?? 0}`,
      type: 'thought',
      title: 'Reasoning',
      detailDelta,
      status,
    },
  });
};

export const queueClaudeTurnReasoning = (session, turn) => {
  const elapsed = Date.now() - turn.lastReasoningEmitAt;
  if (elapsed >= CLAUDE_SDK_REASONING_EMIT_INTERVAL_MS) {
    turn.lastReasoningEmitAt = Date.now();
    sendClaudeTurnReasoning(session, turn);
    return;
  }
  if (turn.reasoningEmitTimer) return;
  turn.reasoningEmitTimer = setTimeout(() => {
    turn.reasoningEmitTimer = null;
    turn.lastReasoningEmitAt = Date.now();
    sendClaudeTurnReasoning(session, turn);
  }, CLAUDE_SDK_REASONING_EMIT_INTERVAL_MS - elapsed);
};

export const finishClaudeTurnReasoning = (session, turn) => {
  if (turn.reasoningEmitTimer) {
    clearTimeout(turn.reasoningEmitTimer);
    turn.reasoningEmitTimer = null;
  }
  if (!turn.reasoningActive && !turn.pendingReasoning && !turn.reasoningEmitted) return;
  sendClaudeTurnReasoning(session, turn, 'done');
  turn.reasoningActive = false;
  turn.reasoningEmitted = false;
  turn.pendingReasoning = '';
  turn.reasoningSeq = (turn.reasoningSeq ?? 0) + 1;
};

// Only model output opens a turn on its own; bookkeeping system messages
// (background_tasks_changed, task_updated, status, ...) between turns don't.
// task_notification specifically must NOT open a turn: the harness sometimes
// delivers the notification without re-invoking the model, and a turn opened
// for it would never receive a `result` — leaving the thread stuck "running"
// forever (and poisoning the FIFO turn queue for every later turn). Pending
// notifications are stashed and flushed into the next turn that opens.
export const claudeMessageOpensTurn = (message) =>
  message?.type === 'assistant' || message?.type === 'stream_event';

// Claude Code's visible task list (the TUI's ctrl+t checklist) is driven by
// the TaskCreate/TaskUpdate tools (legacy CLIs: TodoWrite). Track them into a
// session-scoped task map — the CLI's list persists across turns — and emit
// the same 'plan' activity shape grok's ACP plan updates produce, so the
// renderer's existing task-checklist card renders Claude tasks unchanged.
// The raw tool rows are suppressed via session.taskToolUseIds (both the
// tool_use row and its tool_result update) so the plan card is the only
// surface, matching the Claude Code TUI.
export const CLAUDE_TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite']);
export const CLAUDE_TASK_STATUSES = new Set(['pending', 'in_progress', 'completed', 'skipped', 'failed']);
const CLAUDE_TASK_STATUS_ALIASES = new Set([
  'pending',
  'in_progress',
  'inprogress',
  'active',
  'completed',
  'done',
  'skipped',
  'failed',
  'error',
]);

// Returns true when the session's task list changed.
export const processClaudeTaskMessage = (session, message) => {
  const content = Array.isArray(message?.message?.content) ? message.message.content : [];
  let changed = false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'tool_use' && CLAUDE_TASK_TOOLS.has(part.name)) {
      if (typeof part.id === 'string') session.taskToolUseIds.add(part.id);
      if (part.name === 'TodoWrite') {
        // Legacy full-replacement list: input.todos is the complete new state.
        const todos = Array.isArray(part.input?.todos) ? part.input.todos : [];
        session.tasks = new Map(
          todos.map((todo, index) => [
            `todo:${index}`,
            {
              subject: String(todo?.content ?? ''),
              status: normalizePlanStepStatus(todo?.status, todo?.completed === true),
            },
          ])
        );
        changed = true;
      } else if (typeof part.id === 'string') {
        // TaskCreate/TaskUpdate apply on their tool_result: the create result
        // carries the harness-assigned task id, and applying on the result
        // also skips calls that errored or were interrupted.
        session.pendingTaskToolUses.set(part.id, { name: part.name, input: part.input ?? {} });
      }
      continue;
    }

    if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      const pending = session.pendingTaskToolUses.get(part.tool_use_id);
      if (!pending) continue;
      session.pendingTaskToolUses.delete(part.tool_use_id);
      if (part.is_error === true) continue;
      // The CLI/SDK put the structured result on the message envelope.
      const structured = message?.tool_use_result;

      if (pending.name === 'TaskCreate') {
        const subject = String(pending.input.subject ?? pending.input.description ?? '').trim();
        let taskId = structured?.task?.id != null ? String(structured.task.id) : null;
        if (!taskId) {
          const text = typeof part.content === 'string' ? part.content : '';
          taskId = /Task #(\S+?):?\s/.exec(`${text} `)?.[1] ?? crypto.randomUUID();
        }
        session.tasks.set(taskId, { subject: subject || `Task #${taskId}`, status: 'pending' });
        changed = true;
      } else if (pending.name === 'TaskUpdate') {
        const taskId = pending.input.taskId != null ? String(pending.input.taskId) : null;
        if (!taskId) continue;
        const rawStatus = structured?.statusChange?.to ?? pending.input.status;
        const statusText = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
        const task = session.tasks.get(taskId) ?? { subject: `Task #${taskId}`, status: 'pending' };
        if (typeof pending.input.subject === 'string' && pending.input.subject.trim()) {
          task.subject = pending.input.subject.trim();
        }
        if (statusText === 'deleted' || statusText === 'cancelled') {
          session.tasks.delete(taskId);
        } else {
          if (statusText && CLAUDE_TASK_STATUS_ALIASES.has(statusText)) {
            task.status = normalizePlanStepStatus(statusText);
          }
          session.tasks.set(taskId, task);
        }
        changed = true;
      }
    }
  }
  return changed;
};

// Same activity shape as grok's handlePlanUpdate so the renderer's plan card
// (checklist + "Tasks (n/m)" header) applies unchanged.
export const claudeTaskPlanActivity = (session) => {
  const list = [...session.tasks.values()];
  const plan = list.map((task) => ({ content: task.subject, status: task.status }));
  const { allSettled, failed, summaryText } = summarizePlanProgress(plan);
  const active = plan.find((task) => task.status === 'in_progress');
  return {
    key: 'plan',
    type: 'plan',
    kind: 'plan',
    title: active
      ? `Tasks (${summaryText}) - ${stringifySummary(active.content, 60)}`
      : `Tasks (${summaryText})`,
    status: allSettled ? (failed > 0 ? 'error' : 'done') : 'running',
    plan,
  };
};

export const claudeTaskNotificationActivity = (message) => ({
  key: `task:${message.task_id ?? crypto.randomUUID()}`,
  type: 'tool',
  title: `Background task ${message.status ?? 'update'}`,
  detail: stringifySummary(message.summary ?? message.task_id, 300),
  status: 'done',
});

// Emit any task notifications that arrived while no turn was active into the
// turn that just opened (the model reacts to them in that turn anyway).
export const flushPendingClaudeTaskNotifications = (session, turn) => {
  const pending = session.pendingTaskNotifications.splice(0);
  for (const activity of pending) {
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity,
    });
  }
};

// Claude Code keeps background shells distinct from work the model is waiting
// to rejoin. Agent/workflow completion re-invokes the model, so those tasks
// keep Orion working between turns. A local_bash dev server, log tail, or
// monitor can intentionally run forever: keep it visible and stoppable, but
// never let it pin the completed turn or the persistent SDK session forever —
// unless the model declared it waits on that shell (wait_for_background_tasks),
// which only it can know.
const liveClaudeBackgroundTasks = (session) =>
  [...session.backgroundTasks.entries()].filter(
    ([taskId]) => !session.skipTranscriptTaskIds.has(taskId)
  );

// Claude Code reports backgrounded Bash commands as local_bash. Keep the set
// deliberately narrow so an unknown provider task remains awaited rather than
// being mistaken for a disposable monitor.
const CLAUDE_BACKGROUND_SHELL_TASK_TYPES = new Set(['local_bash', 'bash', 'shell']);
const isClaudeBackgroundShellTask = (task) =>
  CLAUDE_BACKGROUND_SHELL_TASK_TYPES.has(task.taskType);
const claudeBackgroundTaskHoldsTurn = (session, taskId, task) =>
  !isClaudeBackgroundShellTask(task) || Boolean(session.awaitedBackgroundTaskIds?.has(taskId));

export const pendingClaudeBackgroundTasks = (session) =>
  liveClaudeBackgroundTasks(session)
    .filter(([taskId, task]) => claudeBackgroundTaskHoldsTurn(session, taskId, task))
    .map(([, task]) => task.description);

// wait_for_background_tasks: mark (or unmark) live background shells as work
// the model rejoins when they finish. Unknown ids are reported back so the
// model can correct a typo instead of silently ending its turn.
export const setClaudeBackgroundTasksAwaited = (session, taskIds, waiting = true) => {
  session.awaitedBackgroundTaskIds ??= new Set();
  const matched = [];
  const unmatched = [];
  for (const taskId of new Set(taskIds)) {
    if (!session.backgroundTasks.has(taskId)) {
      unmatched.push(taskId);
      continue;
    }
    matched.push(taskId);
    if (waiting) session.awaitedBackgroundTaskIds.add(taskId);
    else session.awaitedBackgroundTaskIds.delete(taskId);
  }
  return { matched, unmatched };
};

// An awaited shell can outlive its work: a pipeline held open by a trailing
// `sleep`, a prompt nobody will answer, a poll loop without a stop condition.
// Only the model can tell that from the output, so while the thread idles on
// one, re-invoke it on a backing-off schedule instead of waiting for an exit
// that may be many minutes away.
export const CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S = 120;
export const CLAUDE_BACKGROUND_CHECK_IN_MIN_S = 30;
export const CLAUDE_BACKGROUND_CHECK_IN_MAX_S = 30 * 60;

const awaitedLiveClaudeBackgroundTasks = (session) =>
  [...(session.awaitedBackgroundTaskIds ?? [])]
    .filter((taskId) => session.backgroundTasks.has(taskId))
    .map((taskId) => [taskId, session.backgroundTasks.get(taskId)]);

export const formatClaudeCheckInDelay = (delayMs = CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S * 1000) => {
  const seconds = Math.round(delayMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
};

export const clearClaudeBackgroundCheckIn = (session) => {
  if (session.backgroundCheckIn?.timer) clearTimeout(session.backgroundCheckIn.timer);
  session.backgroundCheckIn = null;
};

// delayMs given: (re)arm with it. Omitted: keep an armed schedule (a repeated
// wait call must not undo the backoff), else arm the default. Nothing awaited
// any more: disarm.
export const updateClaudeBackgroundCheckIn = (session, delayMs) => {
  if (session.ended || awaitedLiveClaudeBackgroundTasks(session).length === 0) {
    clearClaudeBackgroundCheckIn(session);
    return;
  }
  if (delayMs === undefined && session.backgroundCheckIn) return;
  const nextDelayMs = delayMs ?? CLAUDE_BACKGROUND_CHECK_IN_DEFAULT_S * 1000;
  const waitingSince = session.backgroundCheckIn?.waitingSince ?? Date.now();
  clearClaudeBackgroundCheckIn(session);
  session.backgroundCheckIn = {
    delayMs: nextDelayMs,
    waitingSince,
    timer: setTimeout(() => runClaudeBackgroundCheckIn(session), nextDelayMs),
  };
  session.backgroundCheckIn.timer.unref?.();
};

export const claudeBackgroundCheckInPrompt = (tasks, waitedMs, nextDelayMs) => {
  const list = tasks
    .map(([taskId, task]) => `- ${taskId}: ${task.description}`)
    .join('\n');
  const one = tasks.length === 1;
  return [
    `[Durango Code check-in] You are waiting on ${one ? 'a background command that is' : 'background commands that are'} still running after ${formatClaudeCheckInDelay(waitedMs)}:`,
    list,
    `Read ${one ? 'its' : 'their'} output now. If the work ${one ? 'it was' : 'they were'} started for is done, or ${one ? 'it is' : 'one is'} stuck (for example a pipeline held open by a \`sleep\`, or a prompt nobody will answer), stop ${one ? 'it' : 'that one'} and carry on with the task. If ${one ? 'it is' : 'they are'} still making progress, say so in one short line and end your turn: you stay waiting without calling wait_for_background_tasks again, and the next check-in is in ${formatClaudeCheckInDelay(nextDelayMs)} (pass check_in_seconds to change that).`,
  ].join('\n');
};

export const runClaudeBackgroundCheckIn = (session) => {
  const checkIn = session.backgroundCheckIn;
  if (!checkIn || session.ended || session.disposed) return;
  const tasks = awaitedLiveClaudeBackgroundTasks(session);
  if (tasks.length === 0) {
    clearClaudeBackgroundCheckIn(session);
    return;
  }
  const nextDelayMs = Math.min(checkIn.delayMs * 2, CLAUDE_BACKGROUND_CHECK_IN_MAX_S * 1000);
  const waitedMs = Date.now() - checkIn.waitingSince;
  // A busy model sees its tasks itself; look again after the next interval.
  if (session.activeTurns.length === 0 && session.query) {
    openClaudeBackgroundTurn(
      session,
      session.backgroundRunId ?? crypto.randomUUID(),
      'claude — checking on background work'
    );
    session.pushUserMessage(claudeBackgroundCheckInPrompt(tasks, waitedMs, nextDelayMs));
  }
  updateClaudeBackgroundCheckIn(session, nextDelayMs);
};

export const discardableClaudeBackgroundShellTasks = (session) => {
  const liveTasks = liveClaudeBackgroundTasks(session);
  if (
    liveTasks.length === 0 ||
    liveTasks.some(([taskId, task]) => claudeBackgroundTaskHoldsTurn(session, taskId, task))
  ) {
    return [];
  }
  return liveTasks.map(([taskId, task]) => ({
    taskId,
    description: task.description,
  }));
};

// SDK stopTask is the Claude Code-native way to end background work. Bound
// each acknowledgement independently: Stop must still reach the parent turn
// and runtime teardown when one child task's control channel is wedged.
export const stopClaudeBackgroundTasks = async (session, tasks, timeoutMs = 1500) => {
  if (typeof session.query?.stopTask !== 'function' || tasks.length === 0) return;
  await Promise.allSettled(
    tasks.map(async ({ taskId }) => {
      let timeoutId;
      try {
        await Promise.race([
          session.query.stopTask(taskId),
          new Promise((resolve) => {
            timeoutId = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }
    })
  );
};

// A thread left "working" by a done event that carried pending background
// tasks normally settles when a finished task's notification re-invokes the
// model (that turn's own done event finishes the thread). This timer covers
// the paths that never re-invoke — the task was killed or failed, or its
// notification was suppressed — so the thread can't hang in the working state.
// The delay gives an imminent task_notification time to open its turn first.
export const CLAUDE_BACKGROUND_SETTLE_DELAY_MS = 5000;
export const updateClaudeBackgroundSettle = (session) => {
  const shouldSettle =
    !session.ended &&
    session.activeTurns.length === 0 &&
    liveClaudeBackgroundTasks(session).length === 0;
  if (!shouldSettle) {
    if (session.backgroundSettleTimer) {
      clearTimeout(session.backgroundSettleTimer);
      session.backgroundSettleTimer = null;
    }
    return;
  }
  if (session.backgroundSettleTimer) return;
  session.backgroundSettleTimer = setTimeout(() => {
    session.backgroundSettleTimer = null;
    if (session.activeTurns.length > 0) return;
    clearClaudeBackgroundRun(session);
    emitAgentEvent(session.sender, {
      runId: crypto.randomUUID(),
      threadId: session.threadId,
      type: 'background-settled',
    });
    evictIdleClaudeSdkSessions();
  }, CLAUDE_BACKGROUND_SETTLE_DELAY_MS);
};

export const finalizeClaudeTurn = async (session, resultMessage) => {
  const turn = session.activeTurns.shift();
  if (!turn) return;
  // The main loop is between turns: no tool call of it is in flight.
  session.mainToolCalls?.clear();
  // Steered after the model's last tool call: the visible run goes on with
  // the message as its next turn, under the same run id, so this result is
  // only a boundary and emits no terminal event. Synchronous from the shift
  // above, so nothing can slip in between.
  const steers = takeClaudeSteers(session, turn);
  if (steers.length && !session.ended && !session.disposed && session.query) {
    finishClaudeTurnReasoning(session, turn);
    const continuation = createClaudeTurnState(turn.runId, turn.snapshot);
    // Keep reasoning step keys unique across the steered continuation on the same runId.
    continuation.reasoningSeq = turn.reasoningSeq;
    // Changed-file attribution spans both halves of the visible run.
    for (const filePath of turn.toolWrittenPaths) continuation.toolWrittenPaths.add(filePath);
    // Behind any turn already queued: results arrive in input order.
    session.activeTurns.push(continuation);
    updateClaudeBackgroundSettle(session);
    flushPendingClaudeTaskNotifications(session, continuation);
    // The model reads it as its next turn's prompt: mark it read, as a steer
    // read at a tool call is (the transcript's sent/seen receipt).
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity: claudeSteerActivity(steers),
    });
    const allHumanSteers = steers.every((steer) => steer.origin?.kind === 'human');
    session.pushUserMessage(steers.map((steer) => steer.text).join('\n\n'), {
      content: steers.flatMap((steer, index) => [
        ...(index > 0 ? [{ type: 'text', text: '\n\n' }] : []),
        ...steer.content,
      ]),
      ...(allHumanSteers ? { origin: { kind: 'human' } } : {}),
    });
    return;
  }
  // The turn is forgotten but its terminal event still awaits git
  // summarization below — advertise the gap so a racing steer can wait for
  // the real outcome (agent:isRunFinalizing).
  finalizingAgentRuns.add(turn.runId);
  session.finalizingTurns = (session.finalizingTurns ?? 0) + 1;
  try {
    await finalizeClaudeTurnInner(session, resultMessage, turn);
  } finally {
    finalizingAgentRuns.delete(turn.runId);
    session.finalizingTurns -= 1;
  }
  // Answered while this turn ran but no tool call came after. Only now: a
  // turn opened before the `done` above would read as finished by it.
  const reopened = flushClaudeUserActionNotices(session);
  if (
    !reopened &&
    !session.ended &&
    !session.disposed &&
    session.activeTurns.length === 0 &&
    session.resultsOwed <= 0
  ) {
    session.lastActivityAt = Date.now();
  }
  evictIdleClaudeSdkSessions();
};

export const finalizeClaudeTurnInner = async (session, resultMessage, turn) => {
  // The run a prompt suggestion arriving after this result belongs to.
  session.lastFinishedRunId = turn.runId;
  finishClaudeTurnReasoning(session, turn);
  const resultIsError = resultMessage?.is_error === true;
  settleOpenClaudeCompaction(session, turn, resultIsError);
  let changedFiles = [];
  const [turnFiles, connectorStatuses] = await Promise.all([
    Promise.resolve(turn.snapshot?.finish?.({ toolWrittenPaths: turn.toolWrittenPaths })).catch(() => null),
    !resultIsError && !session.disposed && !session.ended
      ? readMcpServerStatuses(session.query)
      : Promise.resolve(null),
  ]);
  if (turnFiles) {
    changedFiles = turnFiles;
    // It now counts from here, so a later harness-initiated turn also reports
    // files changed while the thread sits idle.
    session.lastTurnEndSnapshot = turn.snapshot;
  }
  if (Array.isArray(connectorStatuses)) {
    claudeConnectorStore.record(session.threadId, connectorStatuses, {
      exclude: claudeSessionOnDemandMcpNames(session),
    });
  }
  const stats = claudeStatsFromResult(resultMessage, {
    contextTokens: turn.lastContextTokens,
    model: session.activeModel ?? turn.lastAssistantModel ?? null,
    fallbackModel: turn.lastAssistantModel ?? null,
    fallbackContextWindow: session.lastContextWindow ?? null,
  });
  if (typeof stats?.contextWindow === 'number' && stats.contextWindow > 0) {
    session.lastContextWindow = stats.contextWindow;
  }
  // Error results (auth failure, max turns, execution error) must not read
  // as a finished run. When subtype is 'success' the error text has already
  // streamed as a chunk via the adapter, so keep the event's message short.
  let errorText = null;
  if (resultIsError) {
    const details = Array.isArray(resultMessage.errors)
      ? resultMessage.errors.filter(Boolean).join('; ')
      : '';
    errorText =
      details ||
      (resultMessage.subtype && resultMessage.subtype !== 'success'
        ? `Claude ended the turn with an error (${resultMessage.subtype}).`
        : 'Claude reported an error for this turn.');
  }
  // Agent/workflow tasks keep the thread working because their completion
  // re-invokes the model. Shell-only work is reported separately: the turn is
  // finished, while Orion retains a bounded, stoppable monitor handle.
  const pendingBackgroundTasks = resultIsError ? [] : pendingClaudeBackgroundTasks(session);
  const pendingBackgroundShellTasks = resultIsError
    ? []
    : discardableClaudeBackgroundShellTasks(session).map((task) => task.description);
  if (!resultIsError && liveClaudeBackgroundTasks(session).length > 0) {
    retainClaudeBackgroundRun(session, turn.runId);
  } else {
    clearClaudeBackgroundRun(session);
  }
  // A successful end finishes whatever checklist task was in flight, even if
  // the agent skipped the closing update. session.tasks persists across
  // turns, so a stale in_progress entry would re-emit as spinning next turn.
  if (!resultIsError && pendingBackgroundTasks.length === 0 && session.tasks) {
    for (const task of session.tasks.values()) {
      if (task.status === 'in_progress') task.status = 'completed';
    }
  }
  emitAgentEvent(session.sender, {
    runId: turn.runId,
    threadId: session.threadId,
    type: resultIsError ? 'error' : 'done',
    exitCode: resultIsError ? 1 : 0,
    changedFiles,
    ...(stats ? { stats } : {}),
    ...(errorText ? { error: errorText } : {}),
    ...(pendingBackgroundTasks.length > 0 ? { pendingBackgroundTasks } : {}),
    ...(pendingBackgroundShellTasks.length > 0 ? { pendingBackgroundShellTasks } : {}),
    providerId: 'claude',
  });
};

// Lazy per-session tracker for claude-native subagents (the harness's task
// system). Lives on the session, not a turn: a subagent can span turn
// boundaries (backgrounded Agent tool), and the tracker survives with it.
export const claudeSessionSubagentTracker = (session) => {
  if (!session.subagentTracker) {
    session.subagentTracker = createSubagentTracker({
      providerId: 'claude',
      threadId: session.threadId,
      getSender: () => session.sender,
      getRunId: () =>
        session.activeTurns[0]?.runId ?? session.backgroundRunId ?? 'claude-session',
    });
  }
  return session.subagentTracker;
};

// Normalize SDK SlashCommand objects to the plain shape the renderer caches;
// drops anything without a usable name and dedupes by name (skills and custom
// commands can shadow each other — e.g. a project and a user skill both named
// "verify" — and the CLI resolves the first one the same way).
// Commands the CLI reports but that only function in server-launched sessions;
// listing them in Orion's menu would offer commands that can never work.
const INTERNAL_CLAUDE_COMMANDS = new Set(['workflow-launch-exec']);

export const normalizeSlashCommands = (commands) => {
  const seen = new Set();
  return (Array.isArray(commands) ? commands : [])
    .map((command) => ({
      name: typeof command?.name === 'string' ? command.name.replace(/^\//, '').trim() : '',
      description: typeof command?.description === 'string' ? command.description : '',
      argumentHint: typeof command?.argumentHint === 'string' ? command.argumentHint : '',
      ...(Array.isArray(command?.aliases) && command.aliases.length > 0
        ? { aliases: command.aliases.map((alias) => String(alias).replace(/^\//, '')) }
        : {}),
    }))
    .filter((command) => {
      if (!command.name || seen.has(command.name)) return false;
      if (command.name.startsWith('__') || INTERNAL_CLAUDE_COMMANDS.has(command.name)) return false;
      seen.add(command.name);
      return true;
    });
};

export const pushSlashCommands = (sender, projectPath, commands) => {
  const normalized = normalizeSlashCommands(commands);
  claudeSlashCommandCache.set(projectPath, normalized);
  if (sender && !sender.isDestroyed()) {
    sender.send('agent:slashCommands', { projectPath, commands: normalized });
  }
};

export const refreshClaudeSlashCommands = async (session) => {
  if (!session.query || session.ended || session.disposed) return null;
  try {
    // supportedCommands() is a control-protocol request; guard with a timeout
    // so a wedged CLI can't hold anything hostage (nothing awaits this on the
    // turn path, but listClaudeSlashCommands does).
    const commands = await Promise.race([
      session.query.supportedCommands(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
    pushSlashCommands(session.sender, session.projectPath, commands);
    return claudeSlashCommandCache.get(session.projectPath) ?? null;
  } catch {
    return null;
  }
};

// A project with no session yet still deserves the real command list: boot the
// CLI with a prompt stream that never yields, ask supportedCommands() (a
// control request — no user turn, no model call, no tokens), cache + push the
// answer, and abort the process. settingSources matches real sessions so
// custom commands, skills, and plugin commands all appear; strictMcpConfig
// keeps the user's MCP servers from being spawned for a menu prefetch (their
// prompt-commands arrive later from the first real session's init).
export const harvestClaudeSlashCommands = ({ sender, projectPath }) => {
  const inFlight = claudeSlashCommandHarvests.get(projectPath);
  if (inFlight) return inFlight;
  const harvest = (async () => {
    const abortController = new AbortController();
    try {
      // A menu prefetch must not start a large download.
      const [sdk, claudeBinary] = await Promise.all([loadClaudeSdk(), resolveClaudeBinary({ download: false })]);
      if (!claudeBinary && app.isPackaged) return null;
      const query = sdk.query({
        // oxlint-disable-next-line require-yield -- holds the SDK session open without sending a prompt
        prompt: (async function* () {
          await new Promise(() => {});
        })(),
        options: {
          cwd: projectPath,
          settingSources: ['user', 'project', 'local'],
          strictMcpConfig: true,
          ...(claudeBinary ? { pathToClaudeCodeExecutable: claudeBinary } : {}),
          spawnClaudeCodeProcess: createClaudeProcessSpawner(),
          abortController,
          env: withClaudeEnv({ ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' }),
        },
      });
      const commands = await Promise.race([
        query.supportedCommands(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('slash command harvest timed out')), 20000)
        ),
      ]);
      pushSlashCommands(sender, projectPath, commands);
      return claudeSlashCommandCache.get(projectPath) ?? null;
    } catch {
      return null;
    } finally {
      try {
        abortController.abort();
      } catch {}
      claudeSlashCommandHarvests.delete(projectPath);
    }
  })();
  claudeSlashCommandHarvests.set(projectPath, harvest);
  return harvest;
};

// Renderer pull (agent:listSlashCommands). Prefers a live session for the
// thread, then the project cache (possibly stale after eviction — the next
// real turn's init refreshes it), then any live sibling session in the same
// project, and finally a one-shot harvest boot for cold projects.
export const listClaudeSlashCommands = async ({ sender, threadId, projectPath }) => {
  const session = threadId ? claudeSdkSessions.get(threadId) : null;
  if (session && !session.ended && !session.disposed && session.query) {
    // Pulls come from the currently open renderer. Persistent sessions can
    // outlive a closed BrowserWindow, so future commands_changed pushes must
    // follow the new webContents rather than the destroyed original sender.
    if (sender && !sender.isDestroyed()) {
      session.sender = sender;
      session.createParams.sender = sender;
    }
    const commands = await refreshClaudeSlashCommands(session);
    if (commands) return { ok: true, commands, source: 'live' };
  }
  const cached = projectPath ? claudeSlashCommandCache.get(projectPath) : null;
  if (cached) return { ok: true, commands: cached, source: 'cache' };
  if (!projectPath) return { ok: false };
  // Command lists are project-scoped, so any sibling thread's session answers
  // for this thread too — cheaper than booting a harvest process.
  for (const sibling of claudeSdkSessions.values()) {
    if (sibling.projectPath !== projectPath || sibling.ended || sibling.disposed || !sibling.query)
      continue;
    const commands = await refreshClaudeSlashCommands(sibling);
    if (commands) return { ok: true, commands, source: 'live' };
    break;
  }
  const harvested = await harvestClaudeSlashCommands({ sender, projectPath });
  if (harvested) return { ok: true, commands: harvested, source: 'harvest' };
  return { ok: false };
};

const getLiveBrowserWindows = () => {
  try {
    return getAppWindows().filter(
      (win) => !win.isDestroyed() && !win.webContents.isDestroyed()
    );
  } catch {
    return [];
  }
};

const broadcastClaudeSlashCommands = (projectPath, commands, excludeSender = null) => {
  if (!projectPath || !Array.isArray(commands)) return;
  for (const win of getLiveBrowserWindows()) {
    if (excludeSender && win.webContents === excludeSender) continue;
    win.webContents.send('agent:slashCommands', { projectPath, commands });
  }
};

export const reloadClaudeSessionSkills = async (session) => {
  if (!session?.query || session.ended || session.disposed) return false;
  if (typeof session.query.reloadSkills !== 'function') return false;
  try {
    await raceWithTimeout(session.query.reloadSkills(), 5000, 'reloadSkills');
    return true;
  } catch {
    return false;
  }
};

export const refreshClaudeAfterSkillChange = async (extraProjectPath) => {
  const trimmedExtra =
    typeof extraProjectPath === 'string' && extraProjectPath.trim() ? extraProjectPath.trim() : null;
  const normalizedExtra = trimmedExtra ? path.resolve(trimmedExtra) : null;

  const previouslyCachedProjects = new Set();
  if (normalizedExtra) {
    for (const cachedPath of [...claudeSlashCommandCache.keys()]) {
      if (cachedPath === trimmedExtra || path.resolve(cachedPath) === normalizedExtra) {
        previouslyCachedProjects.add(cachedPath);
        claudeSlashCommandCache.delete(cachedPath);
      }
    }
  } else {
    for (const cachedPath of claudeSlashCommandCache.keys()) {
      previouslyCachedProjects.add(cachedPath);
    }
    claudeSlashCommandCache.clear();
  }

  // Reload skills from disk on every live session in scope so newly installed
  // skills become runnable mid-session, and pick one representative session per
  // unique projectPath to broadcast the refreshed slash-command menu.
  const affectedLiveSessions = [];
  const liveSessionByProject = new Map();
  const liveNormalizedProjects = new Set();
  for (const session of claudeSdkSessions.values()) {
    if (!session || session.ended || session.disposed || !session.query) continue;
    const projectPath = typeof session.projectPath === 'string' ? session.projectPath.trim() : '';
    if (!projectPath) continue;
    const resolvedProject = path.resolve(projectPath);
    if (!normalizedExtra || resolvedProject === normalizedExtra) {
      affectedLiveSessions.push(session);
    }
    if (liveNormalizedProjects.has(resolvedProject)) continue;
    liveNormalizedProjects.add(resolvedProject);
    liveSessionByProject.set(projectPath, session);
  }

  if (affectedLiveSessions.length > 0) {
    await Promise.allSettled(affectedLiveSessions.map((session) => reloadClaudeSessionSkills(session)));
  }

  const liveRefreshes = [...liveSessionByProject.entries()].map(async ([projectPath, session]) => {
    const senderBefore = session.sender;
    const commands = await refreshClaudeSlashCommands(session);
    if (commands) {
      const alreadySent = senderBefore && !senderBefore.isDestroyed() ? senderBefore : null;
      broadcastClaudeSlashCommands(projectPath, commands, alreadySent);
    }
  });

  // For cached projects (or extraProjectPath) with no live session, ensure their
  // cache entry is cleared and kick off a deduped background harvest when a live
  // window exists so the composer menu updates promptly.
  const coldProjects = new Map();
  const addColdProject = (projectPath) => {
    if (typeof projectPath !== 'string' || !projectPath.trim()) return;
    const trimmed = projectPath.trim();
    const resolved = path.resolve(trimmed);
    if (liveNormalizedProjects.has(resolved)) return;
    if (!coldProjects.has(resolved)) coldProjects.set(resolved, trimmed);
  };
  for (const cachedPath of previouslyCachedProjects) addColdProject(cachedPath);
  if (trimmedExtra) addColdProject(trimmedExtra);

  const liveWindows = getLiveBrowserWindows();
  if (liveWindows.length > 0 && coldProjects.size > 0) {
    const primarySender = liveWindows[0].webContents;
    for (const projectPath of coldProjects.values()) {
      claudeSlashCommandCache.delete(projectPath);
      if (!existsSync(projectPath)) continue;
      void harvestClaudeSlashCommands({ sender: primarySender, projectPath })
        .then((commands) => {
          if (commands) {
            const alreadySent = primarySender && !primarySender.isDestroyed() ? primarySender : null;
            broadcastClaudeSlashCommands(projectPath, commands, alreadySent);
          }
        })
        .catch(() => {});
    }
  }

  await Promise.allSettled(liveRefreshes);
};

export const handleClaudeSessionMessage = async (session, message) => {
  session.lastActivityAt = Date.now();
  recordClaudeRateLimit(message);
  if (!session.sessionId) {
    const sessionId = extractSessionIdFromJsonEvent('claude', message);
    if (sessionId) {
      session.sessionId = sessionId;
      const runId = session.activeTurns[0]?.runId;
      if (runId) {
        emitAgentEvent(session.sender, {
          runId,
          threadId: session.threadId,
          type: 'session',
          providerId: 'claude',
          sessionId,
        });
      }
    }
  }
  if (message?.type === 'system' && message.subtype === 'init') {
    session.sawInit = true;
    // Fetch the full command list (init's slash_commands is names-only — no
    // descriptions or argument hints). Fire-and-forget; pushed to the
    // renderer + cached per project on resolve.
    void refreshClaudeSlashCommands(session);
  }
  if (message?.type === 'system' && message.subtype === 'commands_changed') {
    // Mid-session change (e.g. skills discovered as the agent works). The SDK
    // contract is REPLACE, not merge.
    pushSlashCommands(session.sender, session.projectPath, message.commands);
  }

  // Track the harness's live background tasks so a turn that ends while
  // subagents are still running doesn't read as Finished. skip_transcript
  // tasks are ambient housekeeping and never hold the thread open.
  if (message?.type === 'system' && message.subtype === 'task_started' && message.skip_transcript) {
    session.skipTranscriptTaskIds.add(message.task_id);
  }
  // A spawned subagent: tail its task output file (the subagent's own
  // session transcript) so the renderer can show it as a live, switchable
  // subagent thread.
  if (
    message?.type === 'system' &&
    message.subtype === 'task_started' &&
    !message.skip_transcript &&
    message.task_id &&
    /agent/i.test(String(message.task_type ?? ''))
  ) {
    const tracker = claudeSessionSubagentTracker(session);
    const taskId = message.task_id;
    const fileRef = { path: typeof message.output_file === 'string' ? message.output_file : null };
    session.subagentFileRefs.set(taskId, fileRef);
    const candidates = session.sessionId
      ? claudeTaskOutputCandidates(session.projectPath, session.sessionId, taskId)
      : [];
    tracker.start(
      {
        id: taskId,
        title: String(message.description ?? 'Subagent'),
        kind: typeof message.subagent_type === 'string' ? message.subagent_type : undefined,
        prompt: typeof message.prompt === 'string' ? message.prompt : undefined,
      },
      {
        resolveFile: async () => {
          if (fileRef.path && existsSync(fileRef.path)) return fileRef.path;
          return candidates.find((candidate) => existsSync(candidate)) ?? null;
        },
        handleLine: handleClaudeSubagentLine,
      }
    );
  }
  // Terminal task updates lack the notification's stats/summary — finish
  // after a grace window unless the richer task_notification lands first.
  if (
    message?.type === 'system' &&
    message.subtype === 'task_updated' &&
    message.task_id &&
    session.subagentTracker?.has(message.task_id)
  ) {
    const status = message.patch?.status;
    if (status === 'failed' || status === 'killed') {
      session.subagentTracker.finish(message.task_id, { status: 'error' });
    } else if (status === 'completed') {
      session.subagentTracker.finishSoon(message.task_id, { status: 'done' });
    }
  }
  if (message?.type === 'system' && message.subtype === 'background_tasks_changed') {
    // REPLACE semantics: the payload is the complete live set after the change.
    session.backgroundTasks = new Map(
      (Array.isArray(message.tasks) ? message.tasks : []).map((task) => [
        task.task_id,
        {
          taskType: String(task.task_type ?? ''),
          description: String(task.description ?? task.task_id ?? ''),
        },
      ])
    );
    // An awaited shell that left the live set is no longer waited on.
    for (const taskId of session.awaitedBackgroundTaskIds ?? []) {
      if (!session.backgroundTasks.has(taskId)) session.awaitedBackgroundTaskIds.delete(taskId);
    }
    updateClaudeBackgroundCheckIn(session);
    // A tracked subagent that left the live set without a terminal signal
    // (its notification was suppressed) still has to settle in the UI.
    if (session.subagentTracker) {
      for (const taskId of session.subagentTracker.ids()) {
        if (!session.backgroundTasks.has(taskId)) {
          session.subagentTracker.finishSoon(taskId, { status: 'done' });
        }
      }
    }
    updateClaudeBackgroundSettle(session);
    return;
  }

  let turn = session.activeTurns[0];

  // The predicted next prompt (promptSuggestions) arrives after the turn's
  // `result`. It never opens a turn, and one that lands after the user
  // already sent again (a turn is live) is stale.
  if (message?.type === 'prompt_suggestion') {
    const text = typeof message.suggestion === 'string' ? message.suggestion.trim() : '';
    if (text && !turn && session.lastFinishedRunId) {
      emitAgentEvent(session.sender, {
        runId: session.lastFinishedRunId,
        threadId: session.threadId,
        type: 'prompt-suggestion',
        suggestionModelId: session.createParams?.model?.id,
        suggestion: text,
      });
    }
    return;
  }

  // Subagent frames (parent_tool_use_id set) ride the main stream too, but
  // the subagent tracker already renders them from the subagent transcript.
  // They must never open a turn: a background subagent acting while the main
  // loop is idle would otherwise open a synthetic turn that no `result` ever
  // settles, leaving the thread "running" and unsteerable. Preserve shared
  // checklist updates and the live turn's changed-file attribution.
  if (message?.parent_tool_use_id) {
    if (turn) trackClaudeFileWrites(turn, message);
    const tasksChanged = processClaudeTaskMessage(session, message);
    const runId = turn?.runId ?? session.backgroundRunId;
    if (tasksChanged && runId) {
      emitAgentEvent(session.sender, {
        runId,
        threadId: session.threadId,
        type: 'activity',
        activity: claudeTaskPlanActivity(session),
      });
    }
    return;
  }

  // A task_notification never opens a turn (the harness may not re-invoke the
  // model for it, and a turn without a coming `result` dangles forever). With
  // no turn active, stash it; it flushes into the next turn that opens.
  if (message?.type === 'system' && message.subtype === 'task_notification') {
    if (message.task_id && session.subagentTracker?.has(message.task_id)) {
      const fileRef = session.subagentFileRefs.get(message.task_id);
      if (fileRef && typeof message.output_file === 'string') fileRef.path = message.output_file;
      session.subagentTracker.finish(message.task_id, {
        status: message.status === 'completed' ? 'done' : 'error',
        stats:
          typeof message.usage?.total_tokens === 'number'
            ? { totalTokens: message.usage.total_tokens }
            : undefined,
        summary: typeof message.summary === 'string' ? message.summary : undefined,
      });
    }
    const activity = claudeTaskNotificationActivity(message);
    if (turn) {
      emitAgentEvent(session.sender, {
        runId: turn.runId,
        threadId: session.threadId,
        type: 'activity',
        activity,
      });
    } else {
      session.pendingTaskNotifications.push(activity);
    }
    return;
  }

  if (!turn && claudeMessageOpensTurn(message)) {
    // The harness re-invoked the model between user turns (a background
    // subagent finished). Open a synthetic turn; the renderer adds a message.
    turn = createClaudeTurnState(crypto.randomUUID(), session.lastTurnEndSnapshot);
    session.activeTurns.push(turn);
    // The CLI owes this harness-initiated turn a result message of its own.
    session.resultsOwed += 1;
    updateClaudeBackgroundSettle(session); // a live turn cancels any pending settle
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'started',
      background: true,
      command: 'claude — background work continued',
    });
    flushPendingClaudeTaskNotifications(session, turn);
  }
  if (!turn) return;
  const compaction = claudeCompactionActivity(message, turn);
  if (compaction) {
    finishClaudeTurnReasoning(session, turn);
    if (message?.type === 'system' && message.subtype === 'compact_boundary') {
      const postTokens = message.compact_metadata?.post_tokens;
      turn.lastContextTokens =
        typeof postTokens === 'number' && Number.isFinite(postTokens) && postTokens > 0
          ? postTokens
          : null;
    }
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity: compaction,
    });
  }
  const notice = claudeNoticeActivity(message);
  if (notice) emitAgentEvent(session.sender, {
    runId: turn.runId, threadId: session.threadId, type: 'activity', activity: notice,
  });

  if (message?.type === 'system' && message.subtype === 'local_command_output') {
    const text = extractClaudeTextFromJsonEvent(message, turn.streamContext);
    if (text) {
      finishClaudeTurnReasoning(session, turn);
      turn.streamContext.textSeen = true;
      emitAgentEvent(session.sender, {
        runId: turn.runId,
        threadId: session.threadId,
        type: 'chunk',
        chunk: text,
      });
    }
    return;
  }

  // The SDK yields the same message shapes the CLI's stream-json emits, so
  // the one-shot path's claude adapter functions apply unchanged.
  if (
    message?.type !== 'assistant' &&
    message?.type !== 'user' &&
    message?.type !== 'stream_event' &&
    message?.type !== 'result'
  ) {
    return;
  }

  // Track the latest non-synthetic API call's context fill for the context meter.
  if (
    message?.type === 'assistant' &&
    !message.error &&
    message.message?.model !== '<synthetic>'
  ) {
    const contextTokens = claudeContextTokensFromUsage(message.message?.usage);
    if (contextTokens !== null) turn.lastContextTokens = contextTokens;
    if (typeof message.message?.model === 'string' && message.message.model) {
      turn.lastAssistantModel = message.message.model;
    }
  }

  const reasoningDelta = extractClaudeReasoningFromJsonEvent(message, turn.streamContext);
  if (reasoningDelta && (turn.reasoningActive || reasoningDelta.trim())) {
    turn.reasoningActive = true;
    turn.pendingReasoning = appendBoundedReasoningDelta(turn.pendingReasoning, reasoningDelta);
    queueClaudeTurnReasoning(session, turn);
  }

  trackClaudeFileWrites(turn, message);

  // Task tools drive the live checklist card instead of generic tool rows.
  if (processClaudeTaskMessage(session, message)) {
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity: claudeTaskPlanActivity(session),
    });
  }

  // Retain structured arguments per tool_use id so MCP Apps discovered at
  // tool_result time still receive `toolInput`.
  if (message?.type === 'assistant' && Array.isArray(message.message?.content)) {
    for (const part of message.message.content) {
      if (part?.type === 'tool_use' && typeof part.id === 'string' && part.id && part.input && typeof part.input === 'object') {
        turn.knownToolInputs?.set(part.id, part.input);
      }
    }
  }

  const bindClaudeMcpApp = (mcpApp, existingHandle = null) => {
    if (!mcpApp) return mcpApp;
    if (existingHandle && mcpApp.resourceHandle === existingHandle) return mcpApp;
    const safeMcpApp = redactSecrets(mcpApp);
    const handle = issueMcpAppResourceHandle(
      {
        runId: turn.runId,
        threadId: session.threadId,
        providerId: 'claude',
        serverKind: safeMcpApp.serverId ? 'orion' : null,
        serverName: safeMcpApp.serverName,
        serverId: safeMcpApp.serverId,
        resourceUri: safeMcpApp.resourceUri,
        projectPath: session.projectPath,
        accessMode: session.accessMode ?? session.createParams?.input?.accessMode ?? null,
        attachedServerIds: session.createParams?.input?.mcpServerIds,
        inlineHtml: safeMcpApp.inlineHtml ?? null,
        inlineCsp: safeMcpApp.csp ?? null,
        inlineMimeType: safeMcpApp.mimeType ?? null,
      },
      { redact: redactSecrets }
    );
    return handle ? { ...safeMcpApp, resourceHandle: handle } : safeMcpApp;
  };

  for (const { updateForKey, ...activity } of extractActivitiesFromJsonEvent(message)) {
    // Task tool calls and their results stay hidden — the plan card above is
    // their only surface (mirrors the Claude Code TUI).
    if (
      (activity.key && session.taskToolUseIds.has(activity.key)) ||
      (updateForKey && session.taskToolUseIds.has(updateForKey))
    ) {
      continue;
    }
    if (updateForKey) {
      const known = turn.knownToolActivities.get(updateForKey);
      const retainedInput = turn.knownToolInputs?.get(updateForKey);
      turn.knownToolInputs?.delete(updateForKey);
      if (known) {
        // The result block carries what the tool returned; fold it onto the
        // original row so expanding it shows the call and its output.
        if (activity.output) known.output = activity.output;
        const parsedKnown = parseMcpQualifiedToolName(known.toolName ?? '');
        const resultMcpApp =
          activity.mcpApp ??
          extractMcpAppFromToolResult(message?.tool_use_result ?? (activity.output ? { text: activity.output } : null), {
            serverName: known.mcpApp?.serverName ?? parsedKnown?.serverName ?? '',
            toolName: known.mcpApp?.toolName ?? parsedKnown?.toolName ?? '',
            toolInput: known.mcpApp?.toolInput ?? retainedInput,
            meta: message?.tool_use_result?._meta,
            redact: redactSecrets,
          });
        if (resultMcpApp || known.mcpApp) {
          const merged = {
            ...(known.mcpApp ?? {}),
            ...(resultMcpApp ?? {}),
            ...(known.mcpApp?.toolInput
              ? { toolInput: known.mcpApp.toolInput }
              : resultMcpApp?.toolInput
                ? { toolInput: resultMcpApp.toolInput }
                : retainedInput && typeof retainedInput === 'object'
                  ? { toolInput: retainedInput }
                  : {}),
            ...(resultMcpApp?.toolResult
              ? { toolResult: resultMcpApp.toolResult }
              : activity.output
                ? { toolResult: { content: [{ type: 'text', text: activity.output }], text: activity.output } }
                : {}),
          };
          const sameTarget =
            known.mcpApp?.resourceHandle &&
            known.mcpApp.resourceUri === merged.resourceUri &&
            known.mcpApp.serverName === merged.serverName;
          known.mcpApp = sameTarget
            ? { ...merged, resourceHandle: known.mcpApp.resourceHandle }
            : bindClaudeMcpApp(merged);
        }
        emitAgentEvent(session.sender, {
          runId: turn.runId,
          threadId: session.threadId,
          type: 'activity',
          activity: {
            ...known,
            key: updateForKey,
            status: activity.status === 'error' || activity.type === 'error' ? 'error' : 'done',
          },
        });
        continue;
      }
    }
    if (activity.mcpApp && !activity.mcpApp.resourceHandle) {
      activity.mcpApp = bindClaudeMcpApp(activity.mcpApp);
    }
    if (!activity.key || !turn.knownToolActivities.has(activity.key)) {
      finishClaudeTurnReasoning(session, turn);
    }
    if (activity.key) {
      const { key, status, ...rest } = activity;
      turn.knownToolActivities.set(key, rest);
    }
    if (
      (activity.type === 'tool' || activity.type === 'command') &&
      (!activity.status || activity.status === 'running')
    ) {
      const recordedKeys = (session.recordedSkillUsageKeys ??= new Set());
      if (!activity.key || !recordedKeys.has(activity.key)) {
        const skillName = extractSkillNameFromActivity(activity);
        if (skillName) {
          if (activity.key) {
            if (recordedKeys.size >= 500) {
              const oldest = recordedKeys.values().next().value;
              if (oldest !== undefined) recordedKeys.delete(oldest);
            }
            recordedKeys.add(activity.key);
          }
          recordSkillUsage(skillName, 'claude');
        }
      }
    }
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity,
    });
  }

  const text = extractClaudeTextFromJsonEvent(message, turn.streamContext);
  if (text) {
    finishClaudeTurnReasoning(session, turn);
    turn.streamContext.textSeen = true;
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'chunk',
      chunk: text,
    });
  }

  if (message?.type === 'result') {
    session.resultsOwed = Math.max(0, session.resultsOwed - 1);
    await finalizeClaudeTurn(session, message);
  }
};

export const endClaudeSession = (session, error) => {
  if (session.ended) return;
  session.ended = true;
  session.userInputs?.cancelAll();
  // Preserve completion notices separately from editable replies and steers.
  // Stop (disposed) drops them with the rest of the work.
  // Steers the model never read go back the same way (their attachments
  // are named in the text).
  // Passive reports (a subagent the user stopped) are dropped: handed back
  // they would start a turn.
  const undeliveredUserActions = [
    ...(session.userActionInbox?.splice(0) ?? []).filter((notice) => !notice.passive),
    ...(session.steerInbox?.splice(0) ?? []),
  ];
  session.mainToolCalls?.clear();
  session.detachableCalls?.clear();
  if (undeliveredUserActions.length > 0 && !session.disposed && !session.sender?.isDestroyed?.()) {
    try {
      const completions = undeliveredUserActions
        .filter((notice) => notice.kind === 'completion')
        .map(({ text, activity }) => ({ text, title: activity.title }));
      session.sender?.send('agent:userAction', {
        type: 'undelivered',
        threadId: session.threadId,
        texts: undeliveredUserActions.filter((notice) => notice.kind !== 'completion').map((notice) => notice.text),
        ...(completions.length ? { completions } : {}),
      });
    } catch {}
  }
  session.resolveEnded?.();
  const terminating = terminatingClaudeSdkSessions.get(session.threadId);
  if (terminating) {
    terminating.delete(session);
    if (terminating.size === 0) terminatingClaudeSdkSessions.delete(session.threadId);
  }
  clearClaudeBackgroundRun(session);
  session.subagentTracker?.dispose(
    session.disposed ? 'stopped' : error ? 'error' : 'done'
  );
  if (session.backgroundSettleTimer) {
    clearTimeout(session.backgroundSettleTimer);
    session.backgroundSettleTimer = null;
  }
  clearClaudeBackgroundCheckIn(session);
  if (claudeSdkSessions.get(session.threadId) === session) {
    claudeSdkSessions.delete(session.threadId);
    if (claudeSdkSessions.size === 0) stopIdleEvictionTimer();
  }

  const pendingTurns = session.activeTurns.splice(0);

  // The stored session may be gone (harness cache cleared, expired, or a CLI
  // update): the process dies before its init event. Retry once fresh,
  // re-driving the same runId so the renderer's message keeps streaming.
  if (
    error &&
    !session.disposed &&
    !session.sawInit &&
    session.resumeSessionId &&
    session.firstPrompt &&
    pendingTurns.length > 0
  ) {
    emitAgentEvent(session.sender, {
      runId: pendingTurns[0].runId,
      threadId: session.threadId,
      type: 'chunk',
      chunk: '_Could not resume the previous session; starting a fresh one._\n\n',
    });
    const fresh = createClaudeSdkSession({
      ...session.createParams,
      resumeSessionId: null,
      forkSession: false,
    });
    claudeSdkSessions.set(session.threadId, fresh);
    ensureIdleEvictionTimer();
    fresh.activeTurns.push(pendingTurns[0]);
    evictIdleClaudeSdkSessions();
    fresh
      .start()
      .then(() => syncClaudeOrionMcpServers(fresh, session.orionMcpServers))
      .then(() => waitForClaudeSessionConnectors(fresh, { resuming: false }))
      .then((connectorWait) => {
        if (fresh.disposed || fresh.ended) return;
        const outgoing = withConnectorStillConnectingNote(
          session.firstPrompt,
          session.firstContent,
          connectorWait?.aborted ? [] : connectorWait?.missing
        );
        fresh.pushUserMessage(outgoing.prompt, {
          content: outgoing.content,
          retryPrompt: session.firstPrompt,
          retryContent: session.firstContent,
          ...(session.firstOrigin ? { origin: session.firstOrigin } : {}),
        });
      })
      .catch((startError) => {
        fresh.dispose();
        endClaudeSession(fresh, startError);
      });
    return;
  }

  for (const { snapshot } of [...pendingTurns, { snapshot: session.lastTurnEndSnapshot }]) snapshot?.dispose?.();
  for (const turn of pendingTurns) {
    finishClaudeTurnReasoning(session, turn);
    settleOpenClaudeCompaction(session, turn, true);
    const stderrTail = session.stderrTail.trim();
    const errorText = session.disposed
      ? null
      : [error?.message ?? 'Claude session ended unexpectedly.', stderrTail]
          .filter(Boolean)
          .join('\n');
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: session.disposed ? 'done' : 'error',
      exitCode: session.disposed ? 0 : 1,
      changedFiles: [],
      ...(errorText ? { error: errorText } : {}),
      // Lets the renderer offer the Authenticate button when the failure text
      // reads as a logged-out CLI (e.g. "OAuth session expired").
      ...(session.disposed ? {} : { providerId: 'claude' }),
    });
  }

  // A thread left waiting on background agents (its last done event carried
  // pending tasks, no turn active) must not stay "working" after the session
  // that owned those agents is gone (stop, options change, process death).
  // With pending turns the done/error events above already settle the thread.
  if (pendingTurns.length === 0) {
    emitAgentEvent(session.sender, {
      runId: crypto.randomUUID(),
      threadId: session.threadId,
      type: 'background-settled',
    });
  }
};

export const pumpClaudeSession = async (session) => {
  try {
    for await (const message of session.query) {
      if (session.disposed) break;
      await handleClaudeSessionMessage(session, message);
    }
    endClaudeSession(session, null);
  } catch (error) {
    endClaudeSession(session, error);
  }
};

// MCP servers connected to Durango Code or to the Durango account (Notion,
// Gmail, ...) are not connected when a session starts or a turn begins: the
// agent loads the ones a task needs with orion's `load_tools`, mid-turn.
// Shared with bot-replies.js (claude-on-demand-mcps.js).
export { loadToolsDescription };

export const syncClaudeOrionMcpServers = (session, servers = {}) =>
  syncClaudeMcpServers(session, {
    ...(session?.builtinOnDemandMcpServers ?? {}),
    ...(servers && typeof servers === 'object' ? servers : {}),
  });

export const loadClaudeOrionMcpServers = (session, apps) =>
  loadClaudeMcpServers(session, apps);

const normalizeClaudeHopDepth = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
};

const normalizeClaudeOriginChain = (chain) =>
  Array.isArray(chain)
    ? [...new Set(chain.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    : [];

// Options that require a fresh CLI process when changed. Model, effort,
// ultracode, and Durango model-attribution env can be switched live inside a
// running session (applyClaudeLiveTurnSettings); access mode, allowed tools,
// browser mode, extra CLI flags, desktop control, project path, and remote hop
// isolation are bound at process launch.
export const buildClaudeSessionOptionsKey = (
  projectPath,
  sdkOptions,
  desktopControl = computerSettingsForRuntime(),
  hopDepth = 0
) => {
  const remoteHopBucket = normalizeClaudeHopDepth(hopDepth) >= 1 ? 1 : 0;
  const processOptions =
    sdkOptions && typeof sdkOptions === 'object'
      ? {
          accessMode: sdkOptions.accessMode,
          allowedTools: sdkOptions.allowedTools,
          extraArgs: sdkOptions.extraArgs,
          browser: sdkOptions.browser,
        }
      : sdkOptions;
  return remoteHopBucket > 0
    ? JSON.stringify([projectPath, processOptions, desktopControl, remoteHopBucket])
    : JSON.stringify([projectPath, processOptions, desktopControl]);
};

export const CLAUDE_LIVE_SETTINGS_TIMEOUT_MS = 5000;

const raceWithTimeout = async (promise, timeoutMs, label) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export const applyClaudeLiveTurnSettings = async (
  session,
  sdkOptions,
  model,
  { timeoutMs = CLAUDE_LIVE_SETTINGS_TIMEOUT_MS } = {}
) => {
  if (!session?.query || session.ended || session.disposed) return { ok: false };
  const nextModel = sdkOptions.model;
  const nextEffort = sdkOptions.effort;
  const nextUltracode = Boolean(sdkOptions.ultracode);
  const nextDurangoEnv = durangoAgentEnv({
    threadId: session.threadId ? String(session.threadId) : null,
    model,
  });

  const modelChanged = session.activeModel !== nextModel;
  const effortChanged = session.activeEffort !== nextEffort;
  const ultracodeChanged = Boolean(session.activeUltracode) !== nextUltracode;
  const envChanged =
    JSON.stringify(session.activeDurangoEnv ?? {}) !== JSON.stringify(nextDurangoEnv);

  if (!modelChanged && !effortChanged && !ultracodeChanged && !envChanged) {
    return { ok: true, changed: false };
  }

  try {
    if (modelChanged) {
      if (typeof session.query.setModel !== 'function') return { ok: false };
      await raceWithTimeout(session.query.setModel(nextModel), timeoutMs, 'setModel');
    }
    if (effortChanged || ultracodeChanged || envChanged) {
      if (typeof session.query.applyFlagSettings !== 'function') return { ok: false };
      const patch = {};
      if (effortChanged || ultracodeChanged) {
        patch.effortLevel = nextEffort;
        patch.ultracode = nextUltracode;
      }
      if (envChanged) {
        patch.env = nextDurangoEnv;
      }
      await raceWithTimeout(
        session.query.applyFlagSettings(patch),
        timeoutMs,
        'applyFlagSettings'
      );
    }
  } catch {
    return { ok: false };
  }

  session.activeModel = nextModel;
  session.activeEffort = nextEffort;
  session.activeUltracode = nextUltracode;
  session.activeDurangoEnv = nextDurangoEnv;
  return { ok: true, changed: true };
};

// Auto-approve tools belonging to Durango-connected MCP servers (outside Read
// only), keyed on the SDK's `mcpServer.source` provenance when available so a
// project/user/plugin `.mcp.json` server reusing one of those names is never
// auto-approved. User-configured `permissions.ask` rules (`matchedAskRule`)
// always remain with the person.
const TRUSTED_ORION_MCP_SOURCES = new Set(['sdk', 'dynamic']);

export const claudeAutoApprovesOrionMcpTool = (
  accessMode,
  toolName,
  orionMcpServers,
  toolOptions = {}
) => {
  if (accessMode === 'read-only') return false;
  if (toolOptions?.matchedAskRule) return false;
  const servers = orionMcpServers && typeof orionMcpServers === 'object' ? orionMcpServers : {};
  const mcpServer = toolOptions?.mcpServer;
  if (
    mcpServer &&
    typeof mcpServer === 'object' &&
    typeof mcpServer.source === 'string' &&
    mcpServer.source
  ) {
    return (
      TRUSTED_ORION_MCP_SOURCES.has(mcpServer.source) &&
      typeof mcpServer.name === 'string' &&
      Object.prototype.hasOwnProperty.call(servers, mcpServer.name)
    );
  }
  return (
    typeof toolName === 'string' &&
    Object.keys(servers).some((name) => toolName.startsWith(`mcp__${name}__`))
  );
};

// Shows a first-time Claude Code download as a step of the turn waiting on it.
const claudeDownloadReporter = ({ sender, threadId, runId }) => {
  if (!runId) return undefined;
  let shown = -1;
  return ({ received, total }) => {
    const percent = total ? Math.floor((received / total) * 100) : 0;
    if (percent === shown) return;
    shown = percent;
    const done = percent >= 100;
    emitAgentEvent(sender, {
      runId,
      threadId,
      type: 'activity',
      activity: {
        key: `claude-runtime-download:${runId}`,
        type: 'tool',
        title: done ? 'Downloaded Claude Code' : 'Downloading Claude Code',
        detail: `One-time download, because Claude Code on this computer is missing or too old.${
          total ? ` ${percent}% of ${Math.round(total / 1e6)} MB.` : ''
        }`,
        status: done ? 'done' : 'running',
      },
    });
  };
};

export const createClaudeSdkSession = ({
  sender,
  threadId,
  projectPath,
  model,
  input,
  resumeSessionId,
  forkSession,
  startRunId = null,
}) => {
  const sdkOptions = claudeSdkOptionsForInput(model, input);
  const hopDepth = normalizeClaudeHopDepth(input?.hopDepth);
  const remoteOriginChain = normalizeClaudeOriginChain(input?.remoteOriginChain);
  const inputQueue = createClaudeInputQueue();
  const abortController = new AbortController();
  let resolveEnded;
  const endedPromise = new Promise((resolve) => {
    resolveEnded = resolve;
  });
  const initialDurangoEnv = durangoAgentEnv({
    threadId: threadId ? String(threadId) : null,
    model,
  });
  const session = {
    threadId,
    projectPath,
    // The thread's Durango Code project (project_notes); projectPath may be a workspace outside it.
    projectId: typeof input?.projectId === 'string' && input.projectId ? input.projectId : null,
    accessMode: sdkOptions.accessMode,
    browserMode: sdkOptions.browser,
    activeModel: sdkOptions.model,
    activeEffort: sdkOptions.effort,
    activeUltracode: Boolean(sdkOptions.ultracode),
    activeDurangoEnv: initialDurangoEnv,
    lastContextWindow: null,
    hopDepth,
    remoteOriginChain,
    sender,
    optionsKey: buildClaudeSessionOptionsKey(projectPath, sdkOptions, undefined, hopDepth),
    createParams: { sender, threadId, projectPath, model, input },
    resumeSessionId: resumeSessionId ?? null,
    sessionId: null,
    sawInit: false,
    firstPrompt: null,
    activeTurns: [],
    startingTurns: 0,
    finalizingTurns: 0,
    // Task notifications that arrived while no turn was active; flushed as
    // activities into the next turn that opens.
    pendingTaskNotifications: [],
    // Answered user actions not yet delivered (notifyClaudeSession).
    userActionInbox: [],
    // Steers the model has not read yet ({ runId, text, content }):
    // delivered at the main loop's next tool call or as the turn's
    // continuation (steerClaudeSdkRun).
    steerInbox: [],
    // The main loop's tool calls in flight: tool_use_id -> tool name.
    mainToolCalls: new Map(),
    // Durango Code tool calls waiting on another agent that a steer can stop
    // waiting on (runClaudeDetachableCall).
    detachableCalls: new Set(),
    // How many `result` messages the CLI still owes (one per pushed user turn
    // and per harness-initiated synthetic turn). A steer left at turn end
    // consumes that turn's result and reserves one for its continuation. When
    // this hits zero, any turn still queued
    // can never finalize on its own — see
    // interruptClaudeSdkRun, which uses it to recover instead of interrupting.
    resultsOwed: 0,
    backgroundTasks: new Map(), // task_id -> { taskType, description }
    awaitedBackgroundTaskIds: new Set(), // shells the model waits on (wait_for_background_tasks)
    skipTranscriptTaskIds: new Set(),
    // Native subagents (Agent/Task tool): created lazily on first spawn.
    subagentTracker: null,
    subagentFileRefs: new Map(), // task_id -> { path } (output file, once known)
    // Visible task list (TaskCreate/TaskUpdate/TodoWrite) → plan activity.
    tasks: new Map(), // taskId -> { subject, status }
    pendingTaskToolUses: new Map(), // tool_use id -> { name, input }
    taskToolUseIds: new Set(), // suppress these ids from generic tool rows
    recordedSkillUsageKeys: new Set(), // bounded dedupe for skill usage tracking
    backgroundSettleTimer: null,
    backgroundCheckIn: null, // { timer, delayMs, waitingSince } while awaiting shells
    backgroundRunId: null,
    lastTurnEndSnapshot: null,
    inputQueue,
    abortController,
    query: null,
    stderrTail: '',
    // Servers the agent may load (load_tools); none are connected at start.
    orionMcpServers:
      input?.orionMcpServers && typeof input.orionMcpServers === 'object' ? input.orionMcpServers : {},
    loadedMcpServers: [],
    disposed: false,
    ended: false,
    endedPromise,
    resolveEnded,
    // Feeds idle eviction: bumped on every user push and every CLI message,
    // so background-agent chatter counts as activity.
    lastActivityAt: Date.now(),
  };

  session.userInputs = createClaudeInputRequests(session);
  session.takeSteerReply = () => takeClaudeSteerReply(session);
  session.pushUserMessage = (
    text,
    {
      expectResult = true,
      content = [{ type: 'text', text }],
      retryPrompt = text,
      retryContent = content,
      origin = null,
    } = {}
  ) => {
    if (session.firstPrompt === null) {
      session.firstPrompt = retryPrompt;
      session.firstContent = retryContent;
      session.firstOrigin = origin;
    }
    session.lastActivityAt = Date.now();
    if (expectResult) session.resultsOwed += 1;
    inputQueue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      ...(origin ? { origin } : {}),
    });
  };

  session.start = async () => {
    const [sdk, zod, claudeBinary] = await Promise.all([
      loadClaudeSdk(),
      loadZod(),
      resolveClaudeBinary({ onProgress: claudeDownloadReporter({ sender, threadId, runId: startRunId }) }),
    ]);
    // Fixed for the session's lifetime (the tools re-check on every call).
    const devicesEnabled = claudeDeviceToolsEnabled(session);
    session.devicesEnabled = devicesEnabled;
    const machinesEnabled = machineToolsAvailable();
    session.machinesEnabled = machinesEnabled;
    const desktopControl = computerSettingsForRuntime();
    session.desktopControl = desktopControl;
    if (desktopControl.enabled && desktopControl.toolLoading === 'on-demand') {
      session.builtinOnDemandMcpServers = {
        'desktop-control': createDesktopControlMcpServer(sdk, zod, session),
      };
      session.orionMcpServers = {
        ...session.builtinOnDemandMcpServers,
        ...(session.orionMcpServers ?? {}),
      };
    } else {
      session.builtinOnDemandMcpServers = {};
    }
    const orionMcpServer = createOrionMcpServer(sdk, zod, session);
    // setMcpServers replaces every SDK-supplied server, so later syncs must
    // resend this same instance alongside the Orion-connected ones.
    session.orionMcpServer = orionMcpServer;
    const chromeEnabled = 'chrome' in sdkOptions.extraArgs;
    const builtinBrowser = hasBuiltinBrowser(sdkOptions.browser);
    // Headless runs can't show permission prompts, so outside bypass mode the
    // spawn/stop tools must be pre-approved alongside any user-configured
    // allowlist.
    const allowedTools =
      sdkOptions.accessMode === 'full-access'
        ? sdkOptions.allowedTools
        : [
            ...new Set([
              ...sdkOptions.allowedTools,
              ...[
                ...orionBuiltinToolNamesForAccessMode(sdkOptions.accessMode),
                ...orionThemeToolNamesForAccessMode(sdkOptions.accessMode),
                ...orionAppToolNamesForAccessMode(sdkOptions.accessMode),
                ...(desktopControl.enabled && desktopControl.toolLoading !== 'on-demand'
                  ? orionComputerToolNamesForAccessMode(sdkOptions.accessMode)
                  : []),
                ...ORION_PROJECT_NOTES_TOOL_NAMES,
                ...orionNotesToolNamesForAccessMode(sdkOptions.accessMode),
                ...orionMovieToolNamesForAccessMode(sdkOptions.accessMode),
                ...(devicesEnabled ? orionDeviceToolNamesForAccessMode(sdkOptions.accessMode) : []),
                ...(machinesEnabled ? orionMachineToolNamesForAccessMode(sdkOptions.accessMode, { hopDepth: session.hopDepth }) : []),
                ...(machinesEnabled && canDelegateFleetJobs(session) ? ['machine_job'] : []),
                'wait_for_background_tasks',
                'load_tools',
                ...(builtinBrowser
                  ? browserToolsForAccessMode(sdkOptions.accessMode).map((definition) => definition.name)
                  : []),
              ].map((name) => `mcp__orion__${name}`),
              ...(desktopControl.enabled && desktopControl.toolLoading === 'on-demand'
                ? ORION_COMPUTER_READ_TOOL_NAMES.map((name) => `mcp__desktop-control__${name}`)
                : []),
            ]),
          ];
    const onStderr = (data) => {
      session.stderrTail = `${session.stderrTail}${data}`.slice(-2000);
    };
    session.query = sdk.query({
      prompt: inputQueue.stream(),
      options: {
        cwd: projectPath,
        model: sdkOptions.model,
        effort: sdkOptions.effort,
        // Servers the user connected to Orion (and enabled or @-mentioned)
        // are trusted like Codex's pre-approved ones; Read only still asks.
        // Full access approves what Claude Code's own safety checks still ask
        // about (claude-env.js fullAccessApproves).
        canUseTool: (toolName, toolInput, toolOptions) => {
          if (
            Number(session.hopDepth) >= 1 &&
            typeof toolName === 'string' &&
            toolName.startsWith('mcp__orion__')
          ) {
            const orionToolName = toolName.slice('mcp__orion__'.length);
            if (
              ORION_MACHINE_TOOL_NAMES.includes(orionToolName) &&
              !ORION_MACHINE_READ_TOOL_NAMES.includes(orionToolName)
            ) {
              return Promise.resolve({
                behavior: 'deny',
                message:
                  'Remote machine write tools are disabled in remote-spawned turns (hop depth >= 1).',
              });
            }
          }
          return claudeAutoApprovesOrionMcpTool(
            sdkOptions.accessMode,
            toolName,
            session.orionMcpServers,
            toolOptions
          ) || fullAccessApproves(sdkOptions.accessMode, toolName, toolOptions)
            ? Promise.resolve({ behavior: 'allow', updatedInput: toolInput })
            : session.userInputs.canUseTool(toolName, toolInput, toolOptions);
        },
        includePartialMessages: true,
        // A predicted next prompt after each turn, offered in the empty
        // composer (Tab accepts). It reuses the turn's prompt cache, and the
        // user's own promptSuggestionEnabled setting still turns it off.
        promptSuggestions: true,
        // Without this declaration every interrupt kills running background
        // agents/workflows, so an in-place interrupt would silently stop them. Stop
        // still halts everything: it stops each live task explicitly via
        // stopTask and then disposes the session.
        perTaskStopAffordance: true,
        // Match the CLI's behavior: the SDK defaults to a minimal/empty
        // system prompt, which drops Claude Code's narration + progress-update
        // guidance (runs go silent between tool calls without it).
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: [
            CLAUDE_BACKGROUND_WAIT_TIP,
            CLAUDE_USER_ACTION_TIP,
            CLAUDE_SECRET_TIP,
            CLAUDE_VISUALS_TIP,
            CLAUDE_CONNECTORS_TIP,
            THEME_TOOLS_PROMPT_HINT,
            APP_TOOLS_PROMPT_HINT,
            PROJECT_NOTES_PROMPT_HINT,
            NOTES_PROMPT_HINT,
            MOVIE_PROMPT_HINT,
            ...(chromeEnabled ? [CLAUDE_CHROME_BROWSER_TIPS] : []),
            ...(builtinBrowser ? [builtinBrowserTips(signedInBrowserFor(sdkOptions.browser))] : []),
            ...(devicesEnabled ? [DEVICE_TOOLS_PROMPT_HINT] : []),
            ...(machinesEnabled ? [machineToolsPromptHint({ accessMode: sdkOptions.accessMode, hopDepth: session.hopDepth, threadId: session.threadId })] : []),
            ...(desktopControl.enabled
              ? [
                  computerToolTips(desktopControl, {
                    onDemand: desktopControl.toolLoading === 'on-demand',
                    loaderHint: 'load_tools({ apps: ["desktop-control"] })',
                  }),
                ]
              : []),
          ].join('\n\n'),
        },
        // Match the CLI's behavior: without this the SDK loads no user or
        // project settings — no CLAUDE.md, no skills, no MCP servers.
        settingSources: ['user', 'project', 'local'],
        mcpServers: { orion: orionMcpServer },
        // Refuses long foreground waits, delivers steers and answered user
        // actions at the next tool call, and serializes Claude in Chrome across Orion's
        // Claude threads.
        hooks: mergeClaudeHooks(
          claudeForegroundWaitHooks(),
          claudeSteerHooks(session),
          claudeUserActionHooks(session),
          claudeSecretRefHooks(session),
          builtinBrowser ? claudeBrowserAgentHooks() : {},
          chromeEnabled
            ? claudeChromeLeaseHooks(session, {
                emitActivity: (activity) => {
                  const turn = session.activeTurns[0];
                  if (!turn) return;
                  emitAgentEvent(session.sender, {
                    runId: turn.runId, threadId: session.threadId, type: 'activity', activity,
                  });
                },
              })
            : {}
        ),
        ...(sdkOptions.ultracode ? { settings: JSON.stringify({ ultracode: true }) } : {}),
        ...claudePermissionOptionsForAccessMode(sdkOptions.accessMode),
        ...(allowedTools.length > 0 ? { allowedTools } : {}),
        ...(Object.keys(sdkOptions.extraArgs).length > 0 ? { extraArgs: sdkOptions.extraArgs } : {}),
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(forkSession ? { forkSession: true } : {}),
        ...(claudeBinary ? { pathToClaudeCodeExecutable: claudeBinary } : {}),
        spawnClaudeCodeProcess: createClaudeProcessSpawner({ stderr: onStderr }),
        abortController,
        stderr: onStderr,
        // DURANGO_THREAD_ID / DURANGO_MODEL(_LABEL): `durango-code change
        // create|amend` records the thread and model on the change (a Durango
        // task linked to the thread follows it; Source shows the models). Mid-
        // session model switches update these via applyFlagSettings({ env }).
        env: withClaudeEnv({
          ...process.env,
          FORCE_COLOR: '0',
          NO_COLOR: '1',
          ...initialDurangoEnv,
        }),
      },
    });
    void pumpClaudeSession(session);
  };

  session.dispose = () => {
    if (session.disposed) return;
    session.disposed = true;
    session.userInputs.cancelAll();
    inputQueue.close();
    try {
      abortController.abort();
    } catch {}
  };

  return session;
};

export const runClaudeSdkTurn = async ({ sender, input, model, runId, initialSnapshot, validatedImages = null }) => {
  const threadId = input.threadId;
  // A slash command must be the very start of the prompt or the CLI won't
  // expand it, so the ultrathink keyword is skipped for command prompts.
  const prompt =
    input.claudeReasoningEffort === 'ultrathink' && !input.prompt.trimStart().startsWith('/')
      ? `ultrathink\n\n${input.prompt}`
      : input.prompt;

  let content;
  try {
    content = await claudeUserContent(prompt, input.attachments, { validatedImages });
  } finally {
    validatedImages?.clear?.();
  }

  // The window can close and reopen (macOS keeps the app alive) while
  // sessions persist; a session bound to the old, destroyed webContents would
  // silently drop every event. Rebind to the live renderer on each turn.
  for (const persisted of claudeSdkSessions.values()) {
    if (persisted.sender.isDestroyed()) {
      persisted.sender = sender;
      persisted.createParams.sender = sender;
    }
  }

  const sdkOptions = claudeSdkOptionsForInput(model, input);
  const hopDepth = normalizeClaudeHopDepth(input?.hopDepth);
  const remoteOriginChain = normalizeClaudeOriginChain(input?.remoteOriginChain);
  const optionsKey = buildClaudeSessionOptionsKey(input.projectPath, sdkOptions, undefined, hopDepth);
  const existing = claudeSdkSessions.get(threadId);
  let session =
    existing && !existing.ended && !existing.disposed && existing.optionsKey === optionsKey
      ? existing
      : null;
  let claimedSession = null;
  const claimSession = (target) => {
    if (claimedSession === target) return;
    if (claimedSession) {
      claimedSession.startingTurns = Math.max(0, (claimedSession.startingTurns ?? 1) - 1);
    }
    claimedSession = target ?? null;
    if (claimedSession) {
      claimedSession.startingTurns = (claimedSession.startingTurns ?? 0) + 1;
    }
  };
  try {
    if (session) {
      session.sender = sender;
      session.createParams.sender = sender;
      session.hopDepth = hopDepth;
      session.remoteOriginChain = remoteOriginChain;
      // Claim the session before the startup awaits below (live settings / git
      // snapshot): a session idling near the eviction threshold or LRU cap must
      // not be disposed out from under a turn that is about to push into it —
      // the push would land in a closed input queue and the run would never get
      // a terminal event. Synchronous with the selection above, so the sweeper
      // can't interleave.
      session.lastActivityAt = Date.now();
      claimSession(session);
      // Apply model/effort/ultracode/env changes in-place when supported; if the
      // live update fails (older CLI, control timeout, or closed query), fall back
      // to replacing the process and resuming the same conversation below.
      const liveApplied = await applyClaudeLiveTurnSettings(session, sdkOptions, model);
      if (liveApplied.ok) {
        session.createParams.model = model;
        session.createParams.input = input;
      } else {
        // A failed or timed-out live switch may have partially mutated the CLI
        // subprocess (e.g., setModel succeeded before applyFlagSettings threw).
        // Dispose the desynced session immediately, even if a steer abort raced.
        if (claudeSdkSessions.get(threadId) === session) disposeClaudeSdkSession(threadId);
        else session.dispose();
        claimSession(null);
        session = null;
      }
      const abortedAfterLiveSwitch = startingAgentRuns.get(runId);
      if (abortedAfterLiveSwitch?.aborted) {
        if (
          abortedAfterLiveSwitch.terminateBackground &&
          session &&
          claudeSdkSessions.get(threadId) === session
        ) {
          disposeClaudeSdkSession(threadId);
        }
        return { ok: true, runId };
      }
    }

    if (existing && !session) {
      // Access mode, project, browser/tool options changed — or a live
      // model/effort switch could not be applied: replace the harness process,
      // resuming the same conversation. Background agents started by the old
      // process do not survive this. Route the old harness through the tracked
      // disposal path so destructive workspace teardown also waits for it after
      // the replacement takes over the thread's active map entry.
      if (claudeSdkSessions.get(threadId) === existing) disposeClaudeSdkSession(threadId);
      else existing.dispose();
    }

    const startFreshSession = async (resumeSessionId, forkSession) => {
      const fresh = createClaudeSdkSession({
        sender,
        threadId,
        projectPath: input.projectPath,
        model,
        input,
        resumeSessionId,
        forkSession,
        startRunId: runId,
      });
      claudeSdkSessions.set(threadId, fresh);
      claimSession(fresh);
      ensureIdleEvictionTimer();
      evictIdleClaudeSdkSessions();
      try {
        await fresh.start();
      } catch (error) {
        fresh.dispose();
        if (claudeSdkSessions.get(threadId) === fresh) {
          claudeSdkSessions.delete(threadId);
          if (claudeSdkSessions.size === 0) stopIdleEvictionTimer();
        }
        claimSession(null);
        return { ok: false, error: error?.message ?? String(error) };
      }
      return { ok: true, session: fresh };
    };

    let startedFreshSession = false;
    let resumingSession = false;
    if (!session) {
      const resumeSessionId =
        existing?.sessionId ??
        (typeof input.resumeSessionId === 'string' && input.resumeSessionId
          ? input.resumeSessionId
          : null);
      // A branched thread's first turn forks the parent session instead of
      // resuming it in place; replacement sessions resume their own id.
      const forkSession = Boolean(input.forkSession) && Boolean(resumeSessionId) && !existing;
      const started = await startFreshSession(resumeSessionId, forkSession);
      if (!started.ok) return { ok: false, error: started.error };
      session = started.session;
      startedFreshSession = true;
      resumingSession = Boolean(resumeSessionId);
    }

    let mcpErrors;
    try {
      mcpErrors = await syncClaudeOrionMcpServers(session, input.orionMcpServers);
    } catch (error) {
      if (claudeSdkSessions.get(threadId) === session) disposeClaudeSdkSession(threadId);
      else session.dispose();
      return { ok: false, error: error?.message ?? String(error) };
    }
    const failedMcpNames = Object.keys(mcpErrors);
    if (failedMcpNames.length > 0) {
      emitAgentEvent(sender, {
        runId,
        threadId,
        type: 'chunk',
        chunk: `_Could not connect ${failedMcpNames
          .map((name) => `@${name} (${String(mcpErrors[name]).slice(0, 200)})`)
          .join(', ')}._\n\n`,
      });
    }

    // A new foreground instruction supersedes any retained "waiting on
    // background agents" handle. The background work itself remains owned by
    // this persistent session unless the caller explicitly disposes it.
    clearClaudeBackgroundRun(session);
    // Overlap the git snapshot with waiting for known remote/claude.ai connectors
    // on freshly spawned processes so resumed sessions don't push the first
    // prompt before claude.ai MCP servers finish reconnecting.
    let [snapshot, connectorWait] = await Promise.all([
      initialSnapshot,
      startedFreshSession
        ? waitForClaudeSessionConnectors(session, { resuming: resumingSession, runId })
        : Promise.resolve(null),
    ]);
    // A stop/steer raced this startup (session/snapshot/connector waits above)
    // and aborted the run before its turn was registered anywhere stoppable —
    // honor it instead of pushing a turn the renderer already settled.
    const abortedStart = startingAgentRuns.get(runId);
    if (abortedStart?.aborted) {
      // An explicit Stop (terminateBackground) also means the just-started or
      // reused CLI process must not linger until idle eviction. A steer abort
      // keeps the session — its follow-up turn reuses it moments later. Stop
      // disposes the thread's current session even when it owns background
      // work: terminateBackground explicitly means that work must be aborted.
      if (
        abortedStart.terminateBackground &&
        claudeSdkSessions.get(threadId) === session
      ) {
        disposeClaudeSdkSession(threadId);
      }
      return { ok: true, runId };
    }
    // The persistent session can exit or be disposed while startup awaited
    // syncClaudeOrionMcpServers, the git snapshot, or connector readiness.
    // Never push a turn into an ended/disposed session (its input queue is closed,
    // which would leave the thread wedged in 'running' forever).
    if (session.ended || session.disposed || claudeSdkSessions.get(threadId) !== session) {
      if (!session.disposed && (claudeSdkSessions.get(threadId) === session || !claudeSdkSessions.has(threadId))) {
        if (claudeSdkSessions.get(threadId) === session) disposeClaudeSdkSession(threadId);
        const resumeSessionId =
          session.sessionId ??
          (typeof input.resumeSessionId === 'string' && input.resumeSessionId
            ? input.resumeSessionId
            : null);
        const restarted = await startFreshSession(resumeSessionId, false);
        if (!restarted.ok) return { ok: false, error: restarted.error };
        session = restarted.session;
        try {
          await syncClaudeOrionMcpServers(session, input.orionMcpServers);
        } catch (error) {
          if (claudeSdkSessions.get(threadId) === session) disposeClaudeSdkSession(threadId);
          else session.dispose();
          return { ok: false, error: error?.message ?? String(error) };
        }
        connectorWait = await waitForClaudeSessionConnectors(session, {
          resuming: Boolean(resumeSessionId),
          runId,
        });
        const abortedAfterRestart = startingAgentRuns.get(runId);
        if (abortedAfterRestart?.aborted) {
          if (
            abortedAfterRestart.terminateBackground &&
            claudeSdkSessions.get(threadId) === session
          ) {
            disposeClaudeSdkSession(threadId);
          }
          return { ok: true, runId };
        }
        if (session.ended || session.disposed || claudeSdkSessions.get(threadId) !== session) {
          return { ok: false, error: 'Claude session ended before the turn could start.' };
        }
      } else {
        return { ok: false, error: 'Claude session ended before the turn could start.' };
      }
    }
    const turn = createClaudeTurnState(runId, snapshot);
    session.activeTurns.push(turn);
    updateClaudeBackgroundSettle(session); // a live turn cancels any pending settle
    emitAgentEvent(sender, {
      runId,
      threadId,
      type: 'started',
      command: `claude --model ${sdkOptions.model} --effort ${sdkOptions.effort} (persistent session)`,
    });
    if (session.sessionId) {
      emitAgentEvent(sender, {
        runId,
        threadId,
        type: 'session',
        providerId: 'claude',
        sessionId: session.sessionId,
      });
    }
    const outgoing = withConnectorStillConnectingNote(
      prompt,
      content,
      connectorWait?.aborted ? [] : connectorWait?.missing
    );
    const userOrigin = input.humanOrigin === true ? { kind: 'human' } : null;
    session.pushUserMessage(outgoing.prompt, {
      content: outgoing.content,
      retryPrompt: prompt,
      retryContent: content,
      ...(userOrigin ? { origin: userOrigin } : {}),
    });
    // Notifications that landed while the thread sat idle (and never re-invoked
    // the model) surface in this turn — the model reads them here anyway.
    flushPendingClaudeTaskNotifications(session, turn);
    return { ok: true, runId };
  } finally {
    claimSession(null);
  }
};

// Open a foreground turn on an idle session that only holds background work
// (retained run id, or none), for input Durango Code pushes on its own.
const openClaudeBackgroundTurn = (session, runId, command) => {
  clearClaudeBackgroundRun(session);
  const turn = createClaudeTurnState(runId, session.lastTurnEndSnapshot);
  session.activeTurns.push(turn);
  updateClaudeBackgroundSettle(session);
  emitAgentEvent(session.sender, {
    runId,
    threadId: session.threadId,
    type: 'started',
    background: true,
    command,
  });
  flushPendingClaudeTaskNotifications(session, turn);
  return turn;
};

// User actions the user answered (Done, Reply) or a `check` saw done
// (user-actions.js) reach the model without interrupting it, unlike a steer:
// while it works, at its next tool call as PostToolUse context; otherwise in
// a turn of their own, opened at once on an idle session or as soon as the
// current turn ends. Notices are { text, activity }: the activity marks in
// the receiving turn where the model learned it.
// Reports of agents a steer stopped the wait on (runClaudeDetachableCall)
// share the inbox; they carry their own introduction.
export const claudeUserActionNoticeText = (notices) => {
  const answers = notices.filter((notice) => notice.kind !== 'report');
  const reports = notices.filter((notice) => notice.kind === 'report');
  return [
    ...(answers.length
      ? [
          `[Durango Code] ${answers.length === 1 ? 'The user answered an action you asked them for' : 'The user answered actions you asked them for'}. This reached you without interrupting your work; act on it when it fits.`,
          ...answers.map((notice) => notice.text),
        ]
      : []),
    ...reports.map((notice) => notice.text),
  ].join('\n\n');
};

const emitClaudeUserActionNotices = (session, turn, notices) => {
  for (const notice of notices) {
    if (!notice.activity) continue;
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity: notice.activity,
    });
  }
};

// A finishing turn has left activeTurns but not emitted `done` yet; it
// flushes once it has.
export const flushClaudeUserActionNotices = (session) => {
  if (
    !session.userActionInbox?.some((notice) => !notice.passive) ||
    session.activeTurns.length > 0 ||
    session.finalizingTurns > 0 ||
    session.ended ||
    session.disposed ||
    !session.query
  ) {
    return false;
  }
  const notices = session.userActionInbox.splice(0);
  const turn = openClaudeBackgroundTurn(
    session,
    session.backgroundRunId ?? crypto.randomUUID(),
    notices.every((notice) => notice.kind === 'report') ? 'claude — a subagent reported back' : 'claude — the user answered'
  );
  emitClaudeUserActionNotices(session, turn, notices);
  session.pushUserMessage(claudeUserActionNoticeText(notices));
  return true;
};

// Subagents' tool calls fire the same hooks (with agent_id): the notice is
// for the main loop, which asked.
export const claudeUserActionHooks = (session) => {
  const postToolUse = async (input) => {
    if (input?.agent_id || !session.userActionInbox?.length) return { continue: true };
    const turn = session.activeTurns[0];
    if (!turn) return { continue: true };
    const notices = session.userActionInbox.splice(0);
    emitClaudeUserActionNotices(session, turn, notices);
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: claudeUserActionNoticeText(notices),
      },
    };
  };
  return { PostToolUse: [{ hooks: [postToolUse] }] };
};

/**
 * Hands a user-action notice to the thread's live Claude session. With
 * `runId` (the renderer's running run) the session must own that run, so a
 * Claude session left from before the thread switched provider never takes
 * it. False when no session takes it so the renderer can resume the agent.
 */
export const notifyClaudeSession = (threadId, notice, { runId } = {}) => {
  const session = claudeSdkSessions.get(threadId);
  if (!session || session.ended || session.disposed || !session.query) return false;
  if (runId && session.backgroundRunId !== runId && !session.activeTurns.some((turn) => turn.runId === runId)) {
    return false;
  }
  session.userActionInbox ??= [];
  session.userActionInbox.push(notice);
  flushClaudeUserActionNotices(session);
  return true;
};

// Steering works like typing into Claude Code while it works: it never
// interrupts. A running command finishes; the model reads the message at its
// next tool call (PostToolUse context, claudeSteerHooks), or, when the turn
// ends first, as a continuation of the same Durango Code run. Three things
// would hold it back for long, so a steer clears them without killing
// anything:
// - a question or approval card of the main loop: declined with the message,
//   which the model reads as that tool's result;
// - a foreground Claude subagent (Agent/Task): moved to the background
//   (Ctrl+B, query.backgroundTasks); it keeps running and reports when done;
// - Durango Code's own tools that wait on another agent (spawn_subagent,
//   machine_run_agent): the call returns at once, the agent keeps running,
//   and its report arrives later like an answered user action.
// Stop is the only interrupt.
export const CLAUDE_STEER_HEADER = 'The user sent a new message while you were working:';

// Mid-turn this is text only, so files attached to the message (images, PDFs,
// snapshots) reach the model by their paths, which the message lists.
const claudeSteerText = (steers) =>
  [
    `[Durango Code] ${CLAUDE_STEER_HEADER}`,
    ...steers.map((steer) => steer.text),
    ...(steers.some((steer) => steer.content?.some((part) => part?.type !== 'text'))
      ? ['Its attachments are the local files listed above: open them with Read to see them (images and PDFs included).']
      : []),
    'It reached you without interrupting your work: take it into account now.',
  ].join('\n\n');

const claudeSteerActivity = (steers) => ({
  key: `steer-${crypto.randomUUID()}`,
  type: 'result',
  title: steers.length === 1 ? 'Read your message' : `Read your ${steers.length} messages`,
  status: 'done',
});

/** Steers waiting for `turn` (the session's running main-loop turn). */
const takeClaudeSteers = (session, turn) => {
  if (!turn || !session.steerInbox?.length) return [];
  const steers = session.steerInbox.filter((steer) => steer.runId === turn.runId);
  if (steers.length) session.steerInbox = session.steerInbox.filter((steer) => steer.runId !== turn.runId);
  return steers;
};

/**
 * A question or approval card the main loop opens while a steer waits: the
 * steer is its reply (claude-input.js), or the model would sit on the card
 * and never read the steer. Null when none waits.
 */
export const takeClaudeSteerReply = (session) => {
  const turn = session.activeTurns[0];
  const steers = takeClaudeSteers(session, turn);
  if (!steers.length) return null;
  emitAgentEvent(session.sender, {
    runId: turn.runId,
    threadId: session.threadId,
    type: 'activity',
    activity: claudeSteerActivity(steers),
  });
  return claudeSteerText(steers);
};

const hasClaudeSteerFor = (session, runId) =>
  Boolean(runId) && Boolean(session.steerInbox?.some((steer) => steer.runId === runId));

// Claude Code's own subagent tools, which block the main loop until the
// subagent ends unless they run in the background.
const CLAUDE_SUBAGENT_TOOLS = new Set(['Agent', 'Task']);

// A foreground subagent call only becomes a backgroundable task a moment after
// PreToolUse, so retry briefly; false (no such task) is not an error.
const backgroundClaudeSubagentCall = (session, toolUseId, attempt = 0) => {
  if (!session.mainToolCalls?.has(toolUseId) || session.ended || session.disposed) return;
  Promise.resolve()
    .then(() => session.query?.backgroundTasks?.(toolUseId))
    .then(
      (moved) => {
        if (moved === false && attempt < 5) {
          setTimeout(() => backgroundClaudeSubagentCall(session, toolUseId, attempt + 1), 400);
        }
      },
      () => {}
    );
};

// Clear what holds a pending steer back (see above): subagent calls that
// would block the main loop for minutes.
const releaseClaudeBlockingCalls = (session) => {
  for (const [toolUseId, toolName] of session.mainToolCalls ?? []) {
    if (CLAUDE_SUBAGENT_TOOLS.has(toolName)) backgroundClaudeSubagentCall(session, toolUseId);
  }
  for (const call of [...(session.detachableCalls ?? [])]) call.detach();
};

// Main-loop tool calls in flight (PreToolUse → PostToolUse/Failure), and the
// steer delivery. Subagents' tool calls (agent_id) don't carry it: the steer
// is for the main loop.
export const claudeSteerHooks = (session) => {
  const started = async (input) => {
    if (input?.agent_id || !input?.tool_use_id) return { continue: true };
    session.mainToolCalls ??= new Map();
    session.mainToolCalls.set(input.tool_use_id, input.tool_name);
    // Started while a steer waits: don't let it block that steer.
    if (CLAUDE_SUBAGENT_TOOLS.has(input.tool_name) && hasClaudeSteerFor(session, session.activeTurns[0]?.runId)) {
      setTimeout(() => backgroundClaudeSubagentCall(session, input.tool_use_id), 400);
    }
    return { continue: true };
  };
  const ended = (hookEventName) => async (input) => {
    if (input?.agent_id) return { continue: true };
    if (input?.tool_use_id) session.mainToolCalls?.delete(input.tool_use_id);
    const turn = session.activeTurns[0];
    const steers = takeClaudeSteers(session, turn);
    if (!steers.length) return { continue: true };
    emitAgentEvent(session.sender, {
      runId: turn.runId,
      threadId: session.threadId,
      type: 'activity',
      activity: claudeSteerActivity(steers),
    });
    return { hookSpecificOutput: { hookEventName, additionalContext: claudeSteerText(steers) } };
  };
  return {
    PreToolUse: [{ hooks: [started] }],
    PostToolUse: [{ hooks: [ended('PostToolUse')] }],
    PostToolUseFailure: [{ hooks: [ended('PostToolUseFailure')] }],
  };
};

/**
 * Runs one of Durango Code's own tool calls that waits on another agent
 * (`work`, resolving to an MCP tool result) so a steer can stop the waiting
 * without stopping the agent: the call then returns `detachedText` at once,
 * and the agent's result reaches the model later through the notice inbox
 * (as `reportLabel` reporting back).
 */
//
// `wasStopped()` tells, once `work` settles, that the user stopped or deleted
// that agent: its report then never re-invokes an idle parent (the user is
// halting work, not asking for more); it waits for the parent's next turn.
// Until a detached report is in, idle eviction keeps the session.
export const runClaudeDetachableCall = (session, work, { detachedText, reportLabel, onDetach, wasStopped }) =>
  new Promise((resolve) => {
    let settled = false;
    const call = {
      detach: () => {
        if (settled) return;
        settled = true;
        onDetach?.();
        session.detachableCalls?.delete(call);
        session.detachedReportsDue = (session.detachedReportsDue ?? 0) + 1;
        resolve({ content: [{ type: 'text', text: detachedText }] });
        Promise.resolve(work)
          .then(
            (result) =>
              deliverClaudeDetachedReport(session, reportLabel, result, { passive: wasStopped?.() === true }),
            (error) =>
              deliverClaudeDetachedReport(session, reportLabel, {
                content: [{ type: 'text', text: `It failed: ${error?.message ?? error}` }],
                isError: true,
              })
          )
          .finally(() => {
            session.detachedReportsDue = Math.max(0, (session.detachedReportsDue ?? 1) - 1);
          });
      },
    };
    session.detachableCalls ??= new Set();
    session.detachableCalls.add(call);
    Promise.resolve(work).then(
      (result) => {
        if (settled) return;
        settled = true;
        session.detachableCalls.delete(call);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        session.detachableCalls.delete(call);
        resolve({ content: [{ type: 'text', text: `Failed: ${error?.message ?? error}` }], isError: true });
      }
    );
    if (hasClaudeSteerFor(session, session.activeTurns[0]?.runId)) call.detach();
  });

const deliverClaudeDetachedReport = (session, label, result, { passive = false } = {}) => {
  if (session.ended || session.disposed) return;
  const text = (Array.isArray(result?.content) ? result.content : [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n\n')
    .trim();
  session.userActionInbox ??= [];
  session.userActionInbox.push({
    kind: 'report',
    passive,
    text: `[Durango Code] ${label}, which you stopped waiting on when the user messaged you, has finished${
      result?.isError ? ' with an error' : ''
    }. Its result:\n\n${text || '(no text)'}`,
    activity: {
      key: `report-${crypto.randomUUID()}`,
      type: 'result',
      title: 'A subagent reported back',
      detail: label,
      status: 'done',
    },
  });
  flushClaudeUserActionNotices(session);
};

export const steerClaudeSdkRun = async (
  runId,
  text,
  attachments,
  { humanOrigin = false, validatedImages = null } = {}
) => {
  const origin = humanOrigin ? { kind: 'human' } : null;
  let targetSession = null;
  for (const session of claudeSdkSessions.values()) {
    const ownsRun =
      session.activeTurns.some((turn) => turn.runId === runId) ||
      session.backgroundRunId === runId;
    if (!ownsRun) continue;
    if (session.ended || session.disposed || !session.query) return false;
    targetSession = session;
    break;
  }
  if (!targetSession) return false;

  // Guard the session against concurrent idle/LRU eviction (especially for
  // retained shell-only background runs) while async attachment/image prep runs.
  targetSession.startingTurns = (targetSession.startingTurns ?? 0) + 1;
  targetSession.lastActivityAt = Date.now();
  let content;
  try {
    content = await claudeUserContent(text, attachments, { validatedImages });
  } finally {
    targetSession.startingTurns = Math.max(0, (targetSession.startingTurns ?? 1) - 1);
  }
  // Re-verify ownership and liveness after awaiting content preparation.
  if (targetSession.ended || targetSession.disposed || !targetSession.query) return false;
  const activeOwner = targetSession.activeTurns.find((turn) => turn.runId === runId);
  const retainedOwner = targetSession.backgroundRunId === runId;
  if (!activeOwner && !retainedOwner) return false;
  targetSession.lastActivityAt = Date.now();

  if (activeOwner) {
    // Waiting on the user: the message is the answer, delivered now.
    if (activeOwner === targetSession.activeTurns[0] && targetSession.userInputs?.declineMainLoop?.(claudeSteerText([{ text, content }]))) {
      emitAgentEvent(targetSession.sender, {
        runId,
        threadId: targetSession.threadId,
        type: 'activity',
        activity: claudeSteerActivity([{ text }]),
      });
      return true;
    }
    targetSession.steerInbox ??= [];
    targetSession.steerInbox.push({ runId, text, content, ...(origin ? { origin } : {}) });
    releaseClaudeBlockingCalls(targetSession);
    return true;
  }
  openClaudeBackgroundTurn(targetSession, runId, 'claude — steered background work');
  // Its next turn's prompt: read now, like a steer at a turn's end.
  emitAgentEvent(targetSession.sender, {
    runId,
    threadId: targetSession.threadId,
    type: 'activity',
    activity: claudeSteerActivity([{ text }]),
  });
  targetSession.pushUserMessage(text, { content, ...(origin ? { origin } : {}) });
  return true;
};

// The renderer offers this only after a Claude turn has produced its final
// response while every remaining task is a background shell. Recheck that
// invariant here at click time: task membership may have changed while the
// intervention card was visible, and useful subagents/workflows must never be
// discarded by this narrow action.
export const discardClaudeBackgroundShellTasks = async (runId) => {
  const session = claudeBackgroundRunSessions.get(runId);
  if (!session || session.ended || session.disposed) {
    return { ok: true, alreadySettled: true, tasks: [] };
  }
  if (session.activeTurns.length > 0) {
    return {
      ok: false,
      error: 'Claude has resumed foreground work, so Durango Code left its background tasks alone.',
    };
  }
  const shellTasks = discardableClaudeBackgroundShellTasks(session);
  if (shellTasks.length === 0) {
    if (pendingClaudeBackgroundTasks(session).length === 0) {
      return { ok: true, alreadySettled: true, tasks: [] };
    }
    return {
      ok: false,
      error: 'Claude is now waiting on non-shell work, so Durango Code did not discard it.',
    };
  }

  // Ask Claude Code to stop each exact task first so it can tear down the
  // child process cleanly. Then dispose the now-shell-only persistent runtime
  // to prevent task notifications from starting a synthetic follow-up turn;
  // the next user prompt can still resume from the stored Claude session id.
  await stopClaudeBackgroundTasks(session, shellTasks);
  try {
    await disposeClaudeSdkSessionAndWait(session.threadId);
  } catch {
    // The bounded teardown force-closes and finalizes a wedged query before it
    // throws, so the requested shell discard has still completed locally.
  }
  return {
    ok: true,
    alreadySettled: false,
    tasks: shellTasks.map((task) => task.description),
  };
};

export const interruptClaudeSdkRun = async (runId, { terminateBackground = false } = {}) => {
  for (const session of claudeSdkSessions.values()) {
    if (session.activeTurns.some((turn) => turn.runId === runId)) {
      session.userInputs?.cancelAll();
      // Stopped: messages steered into this run go with it (the renderer
      // cancels its own pending steers on Stop too).
      session.steerInbox = (session.steerInbox ?? []).filter((steer) => steer.runId !== runId);
      // The CLI owes no results: nothing is running, so there is nothing to
      // interrupt and the queued turns can never finalize on their own (a
      // legacy dangling turn, e.g. opened by a task_notification that never
      // re-invoked the model). Drain them as done so the thread un-wedges
      // instead of poisoning the FIFO for every later turn.
      if (session.resultsOwed <= 0) {
        while (session.activeTurns.length > 0) {
          await finalizeClaudeTurn(session, null);
        }
        if (terminateBackground) {
          try {
            await disposeClaudeSdkSessionAndWait(session.threadId);
          } catch {}
        }
        return true;
      }
      if (terminateBackground) {
        // Explicit Stop: the user wants ALL work halted, including background
        // subagents still mutating the working tree. Ask Claude Code to stop
        // every exact task first, then interrupt the parent and tear down the
        // harness. This mirrors Claude Code/T3 stop-everything semantics while
        // keeping every control acknowledgement bounded.
        await stopClaudeBackgroundTasks(
          session,
          liveClaudeBackgroundTasks(session).map(([taskId, task]) => ({
            taskId,
            description: task.description,
          }))
        );
        try {
          await Promise.race([
            session.query?.interrupt?.(),
            new Promise((resolve) => setTimeout(resolve, 1000)),
          ]);
        } catch {}
        try {
          await disposeClaudeSdkSessionAndWait(session.threadId);
        } catch {}
        return true;
      }
      // Interrupt the turn in place; the session and any background
      // subagents it spawned keep running. Await the CLI's acknowledgement so
      // a follow-up prompt (pushed right after stopTurn resolves) can't race
      // the interrupt and be swallowed with the aborted turn — but cap the
      // wait so a wedged process can never hang the renderer.
      try {
        await Promise.race([
          session.query?.interrupt?.(),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      } catch {}
      // The in-place interrupt only frees the FIFO for the follow-up turn if
      // the CLI flushes a `result` for the aborted turn (that's what shifts
      // it off activeTurns). When that result never lands — interrupt
      // unsupported by the installed CLI, or the ack raced out — the stale
      // head would swallow every event of the next turn under the dead runId
      // and the steer hangs on "Waiting for the agent to produce output".
      // Wait briefly for the finalize; failing that, degrade to the Stop
      // path's teardown: the follow-up turn resumes the conversation in a
      // fresh process via the stored session id. Costs any background
      // subagents, but only on a session that is already wedged.
      const interrupted = session.activeTurns.find((turn) => turn.runId === runId);
      if (interrupted) {
        const deadline = Date.now() + 3000;
        while (
          session.activeTurns.includes(interrupted) &&
          !session.ended &&
          !session.disposed &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (session.activeTurns.includes(interrupted) && !session.ended && !session.disposed) {
          disposeClaudeSdkSession(session.threadId);
        }
      }
      return true;
    }
  }
  const backgroundSession = claudeBackgroundRunSessions.get(runId);
  if (backgroundSession) {
    clearClaudeBackgroundRun(backgroundSession);
    if (terminateBackground) {
      await stopClaudeBackgroundTasks(
        backgroundSession,
        liveClaudeBackgroundTasks(backgroundSession).map(([taskId, task]) => ({
          taskId,
          description: task.description,
        }))
      );
      try {
        await disposeClaudeSdkSessionAndWait(backgroundSession.threadId);
      } catch {}
    }
    // With no foreground turn there is nothing to interrupt. Returning true
    // still acknowledges the retained handle; a steer may now push a fresh
    // instruction, while Stop disposes the session above.
    return true;
  }
  return false;
};

export const disposeClaudeSdkSession = (threadId) => {
  const session = claudeSdkSessions.get(threadId);
  if (!session) return false;
  // Remove first so a late pump completion cannot affect a replacement
  // session created for the same thread id.
  claudeSdkSessions.delete(threadId);
  if (claudeSdkSessions.size === 0) stopIdleEvictionTimer();
  clearClaudeBackgroundRun(session);
  let terminating = terminatingClaudeSdkSessions.get(threadId);
  if (!terminating) {
    terminating = new Set();
    terminatingClaudeSdkSessions.set(threadId, terminating);
  }
  terminating.add(session);
  cancelSecretRequests({ owner: session });
  session.dispose();
  return true;
};

// Workspace removal must not delete a workspace while its persistent Claude process
// is still unwinding after AbortController.abort(). The ordinary disposal API
// stays synchronous for UI/model-switch call sites; destructive workspace
// lifecycle paths use this bounded acknowledgement.
export const disposeClaudeSdkSessionAndWait = async (threadId, timeoutMs = 3000) => {
  const sessions = new Set(terminatingClaudeSdkSessions.get(threadId) ?? []);
  const activeSession = claudeSdkSessions.get(threadId);
  if (activeSession) {
    disposeClaudeSdkSession(threadId);
    sessions.add(activeSession);
  }
  if (sessions.size === 0) return false;
  if ([...sessions].every((session) => session.ended)) return true;

  let timeoutId;
  const ended = await Promise.race([
    Promise.all([...sessions].map((session) => session.endedPromise)).then(() => true),
    new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  if (!ended) {
    // Abort is normally enough to unwind the SDK pump, but a wedged query
    // must not remain in terminatingClaudeSdkSessions forever. Force-close
    // only the sessions captured by this wait, then finalize their local
    // state so a later teardown attempt can make progress. A replacement
    // session added while this wait was pending remains tracked separately.
    for (const session of sessions) {
      if (session.ended) continue;
      try {
        session.query?.close?.();
      } catch {}
      endClaudeSession(session, null);
    }
    throw new Error(`Claude runtime for thread ${threadId} did not stop in time.`);
  }
  return true;
};

export const disposeAllClaudeSdkSessions = () => {
  // Keep every disposed harness in the terminating map until its query
  // acknowledges shutdown. On macOS a new window can open before those
  // acknowledgements arrive, and a workspace removal must still see
  // and wait for sessions owned by the previous window.
  for (const threadId of [...claudeSdkSessions.keys()]) {
    disposeClaudeSdkSession(threadId);
  }
  claudeBackgroundRunSessions.clear();
};

// Each persistent session pins a ~200-450MB CLI process, and threads are
// rarely deleted — without eviction every thread touched since launch keeps
// its process forever. Evict sessions idle past the threshold or beyond the
// LRU idle cap (matching Antigravity and Grok session managers); the next turn
// cold-starts via --resume with the same conversation. Live agent/workflow
// tasks block eviction. Shell-only monitors do not: after eviction the SDK
// runtime is torn down, which also prevents forgotten dev servers from
// surviving for hours.
export const CLAUDE_SESSION_IDLE_EVICT_MS = 15 * 60 * 1000;
export const MAX_IDLE_CLAUDE_SESSIONS = 3;
let idleEvictionTimer = null;
const stopIdleEvictionTimer = () => {
  if (idleEvictionTimer) {
    clearInterval(idleEvictionTimer);
    idleEvictionTimer = null;
  }
};
const ensureIdleEvictionTimer = () => {
  if (idleEvictionTimer || claudeSdkSessions.size === 0) return;
  idleEvictionTimer = setInterval(() => {
    evictIdleClaudeSdkSessions();
  }, 60 * 1000);
  idleEvictionTimer.unref?.();
};
export const hasIdleEvictionTimer = () => idleEvictionTimer !== null;

export const evictIdleClaudeSdkSessions = (
  now = Date.now(),
  { maxIdle = MAX_IDLE_CLAUDE_SESSIONS } = {}
) => {
  const idleSessions = [];
  for (const session of [...claudeSdkSessions.values()]) {
    if (session.ended || session.disposed) continue;
    if (session.activeTurns.length > 0 || session.resultsOwed > 0) continue;
    if (session.startingTurns > 0 || session.finalizingTurns > 0) continue;
    if (pendingClaudeBackgroundTasks(session).length > 0) continue;
    // Do not evict a session waiting in the post-subagent settle window (no live
    // background tasks left, waiting for a final task_notification) or holding
    // queued task notifications before its follow-up synthesis turn fires.
    if (session.backgroundSettleTimer && liveClaudeBackgroundTasks(session).length === 0) continue;
    if (session.pendingTaskNotifications?.length > 0) continue;
    // A subagent a steer stopped the wait on still owes this session its report.
    if (session.detachedReportsDue > 0) continue;
    const lastActivityAt = Number.isFinite(session.lastActivityAt) ? session.lastActivityAt : 0;
    if (now - lastActivityAt >= CLAUDE_SESSION_IDLE_EVICT_MS) {
      // Route through disposeClaudeSdkSession so the session is removed from
      // claudeSdkSessions, tracked in terminatingClaudeSdkSessions, and cancels
      // any pending secret requests before unwinding.
      disposeClaudeSdkSession(session.threadId);
      continue;
    }
    idleSessions.push({
      session,
      hasLiveShellTasks: liveClaudeBackgroundTasks(session).length > 0 ? 1 : 0,
      lastActivityAt,
    });
  }
  if (Number.isFinite(maxIdle) && maxIdle >= 0 && idleSessions.length > maxIdle) {
    // Evict truly idle sessions first and sessions with live shell-only
    // background tasks last (oldest first within each tier).
    idleSessions.sort(
      (a, b) => a.hasLiveShellTasks - b.hasLiveShellTasks || a.lastActivityAt - b.lastActivityAt
    );
    const excess = idleSessions.length - maxIdle;
    for (let i = 0; i < excess; i += 1) {
      disposeClaudeSdkSession(idleSessions[i].session.threadId);
    }
  }
  if (claudeSdkSessions.size === 0) stopIdleEvictionTimer();
};
