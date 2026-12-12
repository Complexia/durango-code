import path from 'node:path';
import { chromeDevtoolsMcpPackage, claudeEffortForCli, claudeModelArgForContextWindow, codexReasoningEffortForModel, defaultClaudeContextWindow, defaultClaudeReasoningEffort, codexServiceTierForModel, defaultMuseReasoningEffort, parseExtraArgs } from './models.js';
import { codexBrowserEnvironmentNote, codexBrowserMcpConfig, codexConfigArgs, codexModelConfig, codexPersonalizationConfig, splitCodexConfigContextArgs } from './codex-config.js';
import { grokPermissionModeForAccessMode } from './grok-access-mode.js';
import { CLAUDE_CHROME_BROWSER_TIPS } from './claude-chrome.js';
import { browserModeFor, isChromeBridgeConnected } from './browser-tools.js';

export const ANTIGRAVITY_AUTO_COMPACT_MAX = 10_000_000;
export const ANTIGRAVITY_AUTO_COMPACT_MIN = 0.0001;
export const ANTIGRAVITY_AUTO_COMPACT_PERCENT_MIN = 0.01;
export const ANTIGRAVITY_AUTO_COMPACT_SHORTHAND_MIN_NUM = 0.0001;
export const ANTIGRAVITY_MAX_AGENT_LENGTH = 256;
export const ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES = 64;
export const ANTIGRAVITY_MAX_DIR_LENGTH = 4096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const POSITIVE_DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const AUTO_COMPACT_PERCENT_PATTERN = /^(\d+(?:\.\d+)?|\.\d+)%$/;
const AUTO_COMPACT_SHORTHAND_PATTERN = /^(\d+(?:\.\d+)?|\.\d+)([kKmM])$/;
const AUTO_COMPACT_FORMAT_HINT = 'e.g. 80%, 800K, 0.5M, or 700000';

const normalizeDirPath = (raw, cwd = null) => {
  const base =
    typeof cwd === 'string' && cwd.trim() && !path.isAbsolute(raw)
      ? path.resolve(cwd.trim(), raw)
      : path.normalize(raw);
  const root = path.parse(base).root;
  if (base.length > root.length && /[\\/]+$/.test(base)) {
    return base.replace(/[\\/]+$/, '');
  }
  return base;
};

export const validateAntigravityAgent = (value) => {
  if (value === undefined || value === null || value === '') return { ok: true, value: '' };
  if (typeof value !== 'string') {
    return { ok: false, error: 'Antigravity agent must be a string.' };
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return { ok: false, error: 'Antigravity agent name cannot contain control characters.' };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > ANTIGRAVITY_MAX_AGENT_LENGTH) {
    return {
      ok: false,
      error: `Antigravity agent name is too long (max ${ANTIGRAVITY_MAX_AGENT_LENGTH} characters).`,
    };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'Antigravity agent name cannot start with "-".' };
  }
  return { ok: true, value: trimmed };
};

export const validateAntigravityAdditionalDirectories = (value, { cwd = null } = {}) => {
  if (value === undefined || value === null || value === '') return { ok: true, value: [] };
  let rawList;
  if (Array.isArray(value)) {
    rawList = value;
  } else if (typeof value === 'string') {
    if (value.includes('\0')) {
      return { ok: false, error: 'Additional directory path cannot contain control characters.' };
    }
    rawList = value.split(/\r?\n/);
  } else {
    return { ok: false, error: 'Antigravity additional directories must be a list of paths.' };
  }

  const seen = new Set();
  const out = [];
  for (const entry of rawList) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'Each Antigravity additional directory must be a string.' };
    }
    if (CONTROL_CHAR_PATTERN.test(entry)) {
      return { ok: false, error: 'Additional directory path cannot contain control characters.' };
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > ANTIGRAVITY_MAX_DIR_LENGTH) {
      return {
        ok: false,
        error: `Additional directory path is too long (max ${ANTIGRAVITY_MAX_DIR_LENGTH} characters).`,
      };
    }
    if (trimmed.startsWith('-')) {
      return { ok: false, error: 'Additional directory path cannot start with "-".' };
    }
    const normalized = normalizeDirPath(trimmed, cwd);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
      if (out.length > ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES) {
        return {
          ok: false,
          error: `Too many Antigravity additional directories (max ${ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES}).`,
        };
      }
    }
  }
  return { ok: true, value: out };
};

export const validateAntigravityScopeOverrides = (scope, { cwd = null } = {}) => {
  if (scope === undefined || scope === null) {
    return {
      ok: true,
      normalized: {
        hasAgentOverride: false,
        agent: '',
        additionalDirectories: [],
        replaceAdditionalDirectories: false,
      },
    };
  }
  if (typeof scope !== 'object' || Array.isArray(scope)) {
    return { ok: false, error: 'Antigravity scope overrides must be an object.' };
  }
  if (
    scope.replaceAdditionalDirectories !== undefined &&
    typeof scope.replaceAdditionalDirectories !== 'boolean'
  ) {
    return { ok: false, error: 'Antigravity replaceAdditionalDirectories must be a boolean.' };
  }
  const hasAgentOverride = scope.agent !== undefined && scope.agent !== null;
  const agent = hasAgentOverride ? validateAntigravityAgent(scope.agent) : { ok: true, value: '' };
  if (!agent.ok) return agent;
  const dirs = validateAntigravityAdditionalDirectories(scope.additionalDirectories, { cwd });
  if (!dirs.ok) return dirs;
  return {
    ok: true,
    normalized: {
      hasAgentOverride,
      agent: agent.value,
      additionalDirectories: dirs.value,
      replaceAdditionalDirectories: scope.replaceAdditionalDirectories === true,
    },
  };
};

const mergeAdditionalDirectoryLists = (baseDirs, layerDirs, replace = false) => {
  const source = replace ? layerDirs : [...baseDirs, ...layerDirs];
  const seen = new Set();
  const merged = [];
  for (const dir of source) {
    if (!seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged;
};

/**
 * Resolves layered Antigravity options across global defaults, project overrides,
 * and thread overrides, validating every layer strictly.
 *
 * Resolution rules:
 * - `antigravityAgent`: thread override (if present) -> project override (if present)
 *   -> global default -> `''`. An explicit empty string (`""`) on a project or thread
 *   clears an inherited agent back to Antigravity's default agent.
 * - `antigravityAdditionalDirectories`: starts with global directories, then merges
 *   project directories (or replaces when `replaceAdditionalDirectories` is true),
 *   then merges thread directories (or replaces when `replaceAdditionalDirectories`
 *   is true), deduplicated and capped at `ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES`.
 */
export const resolveAntigravityLayeredOptions = ({
  globalOptions,
  projectOverrides,
  threadOverrides,
  cwd = null,
} = {}) => {
  const checkedGlobal = validateAntigravityProviderOptions(globalOptions, { cwd });
  if (!checkedGlobal.ok) return checkedGlobal;

  const checkedProject = validateAntigravityScopeOverrides(projectOverrides, { cwd });
  if (!checkedProject.ok) return checkedProject;

  const checkedThread = validateAntigravityScopeOverrides(threadOverrides, { cwd });
  if (!checkedThread.ok) return checkedThread;

  const effectiveAgent = checkedThread.normalized.hasAgentOverride
    ? checkedThread.normalized.agent
    : checkedProject.normalized.hasAgentOverride
      ? checkedProject.normalized.agent
      : checkedGlobal.normalized.antigravityAgent;

  const afterProject = mergeAdditionalDirectoryLists(
    checkedGlobal.normalized.antigravityAdditionalDirectories,
    checkedProject.normalized.additionalDirectories,
    checkedProject.normalized.replaceAdditionalDirectories
  );
  const effectiveDirs = mergeAdditionalDirectoryLists(
    afterProject,
    checkedThread.normalized.additionalDirectories,
    checkedThread.normalized.replaceAdditionalDirectories
  );

  if (effectiveDirs.length > ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES) {
    return {
      ok: false,
      error: `Too many Antigravity additional directories across global, project, and thread settings (max ${ANTIGRAVITY_MAX_ADDITIONAL_DIRECTORIES}).`,
    };
  }

  return {
    ok: true,
    normalized: {
      ...checkedGlobal.normalized,
      antigravityAgent: effectiveAgent,
      antigravityAdditionalDirectories: effectiveDirs,
    },
  };
};

export const validateAntigravityAutoCompactOverride = (value) => {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  let parsed;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    if (CONTROL_CHAR_PATTERN.test(value)) {
      return { ok: false, error: 'Auto-compact threshold cannot contain control characters.' };
    }
    const trimmed = value.trim();
    if (!trimmed) return { ok: true, value: null };

    const percentMatch = AUTO_COMPACT_PERCENT_PATTERN.exec(trimmed);
    if (percentMatch) {
      const pct = Number(percentMatch[1]);
      if (!Number.isFinite(pct) || pct < ANTIGRAVITY_AUTO_COMPACT_PERCENT_MIN || pct > 100) {
        return {
          ok: false,
          error: `Auto-compact percentage must be between ${ANTIGRAVITY_AUTO_COMPACT_PERCENT_MIN}% and 100% (${AUTO_COMPACT_FORMAT_HINT}).`,
        };
      }
      return { ok: true, value: `${pct}%` };
    }

    const shorthandMatch = AUTO_COMPACT_SHORTHAND_PATTERN.exec(trimmed);
    if (shorthandMatch) {
      const num = Number(shorthandMatch[1]);
      const unit = shorthandMatch[2].toUpperCase();
      const resolved = num * (unit === 'M' ? 1_000_000 : 1_000);
      if (
        !Number.isFinite(num) ||
        !Number.isFinite(resolved) ||
        num < ANTIGRAVITY_AUTO_COMPACT_SHORTHAND_MIN_NUM ||
        resolved < 1 ||
        resolved > ANTIGRAVITY_AUTO_COMPACT_MAX
      ) {
        return {
          ok: false,
          error: `Auto-compact threshold must be at least 1 and at most ${ANTIGRAVITY_AUTO_COMPACT_MAX.toLocaleString('en-US')} tokens (${AUTO_COMPACT_FORMAT_HINT}).`,
        };
      }
      return { ok: true, value: `${num}${unit}` };
    }

    if (!POSITIVE_DECIMAL_PATTERN.test(trimmed)) {
      return {
        ok: false,
        error: `Auto-compact threshold must be a positive number, percentage, or K/M token count (${AUTO_COMPACT_FORMAT_HINT}).`,
      };
    }
    parsed = Number(trimmed);
  } else {
    return {
      ok: false,
      error: `Auto-compact threshold must be a positive number, percentage, or K/M token count (${AUTO_COMPACT_FORMAT_HINT}).`,
    };
  }
  if (!Number.isFinite(parsed) || parsed < ANTIGRAVITY_AUTO_COMPACT_MIN || parsed > ANTIGRAVITY_AUTO_COMPACT_MAX) {
    return {
      ok: false,
      error: `Auto-compact threshold must be a finite number between ${ANTIGRAVITY_AUTO_COMPACT_MIN} and ${ANTIGRAVITY_AUTO_COMPACT_MAX.toLocaleString('en-US')} (${AUTO_COMPACT_FORMAT_HINT}).`,
    };
  }
  return { ok: true, value: parsed };
};

export const validateAntigravityProviderOptions = (options, { cwd = null } = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return {
      ok: true,
      normalized: {
        antigravitySandbox: false,
        antigravityAgent: '',
        antigravityAdditionalDirectories: [],
        antigravityAutoCompactOverride: null,
      },
    };
  }
  const agent = validateAntigravityAgent(options.antigravityAgent);
  if (!agent.ok) return agent;
  const dirs = validateAntigravityAdditionalDirectories(options.antigravityAdditionalDirectories, { cwd });
  if (!dirs.ok) return dirs;
  const compact = validateAntigravityAutoCompactOverride(options.antigravityAutoCompactOverride);
  if (!compact.ok) return compact;
  return {
    ok: true,
    normalized: {
      ...options,
      antigravitySandbox: options.antigravitySandbox === true,
      antigravityAgent: agent.value,
      antigravityAdditionalDirectories: dirs.value,
      antigravityAutoCompactOverride: compact.value,
    },
  };
};

export const normalizeAntigravityAdditionalDirectories = (value, { cwd = null } = {}) => {
  const checked = validateAntigravityAdditionalDirectories(value, { cwd });
  return checked.ok ? checked.value : [];
};

export const antigravityEnvForOptions = (options) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
  const checked = validateAntigravityAutoCompactOverride(options.antigravityAutoCompactOverride);
  if (!checked.ok || checked.value === null) return {};
  return { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(checked.value) };
};

export const commandForModel = (model, input) => {
  const prompt =
    model.providerId === 'claude' && input.claudeReasoningEffort === 'ultrathink'
      ? `ultrathink\n\n${input.prompt}`
      : input.prompt;
  const cwd = input.projectPath;
  const modelArg = model.slug;
  const accessMode = input.accessMode || 'full-access';
  const options = input.providerOptions && typeof input.providerOptions === 'object' ? input.providerOptions : {};
  const extraArgs = parseExtraArgs(options.extraArgs);
  const resumeSessionId =
    typeof input.resumeSessionId === 'string' && input.resumeSessionId ? input.resumeSessionId : null;

  if (model.providerId === 'codex') {
    // Codex turns speak JSON-RPC over `codex app-server` so Orion can deliver
    // native turn/steer input while a turn is still running. Model, sandbox,
    // and config overrides travel in the dialog, not argv.
    if (input.codexAppServer || input.codexGoal || input.codexReview) {
      const { configArgs, commandArgs } = splitCodexConfigContextArgs(options);
      return ['codex', ...configArgs, 'app-server', ...commandArgs];
    }
    const reasoningEffort = codexReasoningEffortForModel(model, input.codexReasoningEffort);
    const serviceTier = codexServiceTierForModel(model, input.codexServiceTier);
    const configArgs = [
      '--config',
      `model_reasoning_effort="${reasoningEffort}"`,
      // GPT-5.6 models default to no reasoning summaries on the CLI — request
      // them so the Reasoning activity streams like the desktop app.
      '--config',
      'model_reasoning_summary="detailed"',
      '--config',
      `service_tier="${serviceTier}"`,
      ...codexConfigArgs(codexPersonalizationConfig(options)),
      ...codexConfigArgs(codexModelConfig(model, options)),
    ];
    if (options.networkAccess) configArgs.push('--config', 'sandbox_workspace_write.network_access=true');
    if (options.webSearch) configArgs.push('--config', 'tools.web_search=true');
    configArgs.push(
      ...codexConfigArgs(codexBrowserMcpConfig(options, accessMode, chromeDevtoolsMcpPackage, { builtinAvailable: Boolean(input.orionMcp) }))
    );
    // Orion's spawn_subagent bridge (@-mention delegation / orchestration).
    // A spawned subagent can run for a long time, so lift codex's 60s default
    // MCP tool timeout well clear of real runs.
    if (input.orionMcp) {
      configArgs.push(
        '--config',
        `mcp_servers.orion.command=${JSON.stringify(input.orionMcp.command)}`,
        '--config',
        `mcp_servers.orion.args=${JSON.stringify(input.orionMcp.args)}`,
        '--config',
        'mcp_servers.orion.env={ELECTRON_RUN_AS_NODE = "1"}',
        '--config',
        'mcp_servers.orion.startup_timeout_sec=30',
        '--config',
        'mcp_servers.orion.tool_timeout_sec=7200',
        // codex 0.144 gates MCP tools behind an approval prompt that headless
        // exec runs auto-cancel ("user cancelled MCP tool call") — pre-approve
        // Orion's own tool. The spawned subthread runs with the driver
        // thread's access mode, so this grants nothing extra.
        '--config',
        'mcp_servers.orion.default_tools_approval_mode="approve"',
      );
    }
    // The selected and runtime-verified browser backend gets an explicit steer
    // so Codex does not try the unavailable alternative first and stop there.
    const browserNote = codexBrowserEnvironmentNote(options, accessMode, {
      builtinAvailable: Boolean(input.orionMcp),
      durangoChrome: isChromeBridgeConnected(),
      desktopHostMissing: input.codexDesktopHostMissing,
    });
    const codexPrompt = `${browserNote}${prompt}`;

    if (resumeSessionId) {
      // `exec resume` has no --cd/--sandbox/--color flags: cwd comes from the
      // spawn cwd and the sandbox from a config override.
      const accessArgs =
        accessMode === 'full-access'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['--config', `sandbox_mode="${accessMode === 'read-only' ? 'read-only' : 'workspace-write'}"`];
      return [
        'codex',
        'exec',
        'resume',
        resumeSessionId,
        '--json',
        '--skip-git-repo-check',
        '--model',
        modelArg,
        ...configArgs,
        ...accessArgs,
        ...extraArgs,
        codexPrompt,
      ];
    }

    const accessArgs =
      accessMode === 'full-access'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', accessMode === 'read-only' ? 'read-only' : 'workspace-write'];
    return [
      'codex',
      'exec',
      '--json',
      '--cd',
      cwd,
      '--skip-git-repo-check',
      '--color',
      'never',
      '--model',
      modelArg,
      ...configArgs,
      ...accessArgs,
      ...extraArgs,
      codexPrompt,
    ];
  }

  if (model.providerId === 'claude') {
    const reasoningEffort = input.claudeReasoningEffort || defaultClaudeReasoningEffort;
    const contextWindow = input.claudeContextWindow || defaultClaudeContextWindow;
    const claudeModelArg = claudeModelArgForContextWindow(modelArg, contextWindow);
    const settingsArgs = reasoningEffort === 'ultracode' ? ['--settings', JSON.stringify({ ultracode: true })] : [];
    const accessArgs =
      accessMode === 'full-access'
        ? ['--dangerously-skip-permissions']
        : ['--permission-mode', accessMode === 'read-only' ? 'plan' : 'acceptEdits'];
    // Headless runs can't show permission prompts, so tools outside the
    // permission mode's defaults must be pre-approved here. Claude in Chrome
    // tools are MCP tools, so enabling --chrome also pre-approves its server.
    const chromeEnabled = browserModeFor('claude', options, accessMode) === 'chrome';
    // One-shot runs have no SDK hooks, so they get the usage tips but not the
    // cross-thread Chrome lease.
    const chromeArgs = chromeEnabled
      ? ['--chrome', '--append-system-prompt', CLAUDE_CHROME_BROWSER_TIPS]
      : [];
    const configuredAllowedTools = String(options.allowedTools || '')
      .split(',')
      .map((tool) => tool.trim())
      .filter(
        (tool) =>
          Boolean(tool) &&
          (accessMode !== 'read-only' || !tool.startsWith('mcp__claude-in-chrome'))
      );
    const allowedTools = [...configuredAllowedTools, chromeEnabled ? 'mcp__claude-in-chrome' : '']
      .filter(Boolean)
      .join(',');
    // MUST be the single-token --flag=value form: --allowedTools is variadic
    // (space-separated), so `--allowedTools a,b <prompt>` swallows the prompt.
    const allowedToolsArgs =
      accessMode !== 'full-access' && allowedTools ? [`--allowedTools=${allowedTools}`] : [];
    const resumeArgs = resumeSessionId
      ? ['--resume', resumeSessionId, ...(input.forkSession ? ['--fork-session'] : [])]
      : [];
    return [
      'claude',
      '--print',
      '--verbose',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--model',
      claudeModelArg,
      '--effort',
      claudeEffortForCli(reasoningEffort),
      ...settingsArgs,
      ...accessArgs,
      ...chromeArgs,
      ...allowedToolsArgs,
      ...resumeArgs,
      ...extraArgs,
      prompt,
    ];
  }

  if (model.providerId === 'cursor') {
    const accessArgs = accessMode === 'read-only' ? ['--mode', 'plan'] : ['--force'];
    const resumeArgs = resumeSessionId ? ['--resume', resumeSessionId] : [];
    const pluginArgs = input.orionMcp?.pluginDir
      ? ['--plugin-dir', input.orionMcp.pluginDir]
      : [];
    return [
      'cursor-agent',
      '--print',
      '--output-format',
      'stream-json',
      '--stream-partial-output',
      '--trust',
      '--workspace',
      cwd,
      '--model',
      modelArg,
      ...pluginArgs,
      ...accessArgs,
      ...resumeArgs,
      ...extraArgs,
      prompt,
    ];
  }

  if (model.providerId === 'grok') {
    // Real turns speak ACP (JSON-RPC over `grok agent stdio`): the prompt,
    // cwd, session resume, and permission answers travel over the dialog, not
    // flags. The headless streaming-json format only ever emits thought/text/
    // end, so ACP is the only way to stream tool calls, plans, and diffs.
    if (input.acp) {
      const effortArgs = input.grokReasoningEffort
        ? ['--reasoning-effort', input.grokReasoningEffort]
        : [];
      const pluginArgs = input.orionMcp?.pluginDir
        ? ['--plugin-dir', input.orionMcp.pluginDir]
        : [];
      const permissionMode = grokPermissionModeForAccessMode(accessMode);
      return [
        'grok',
        ...(permissionMode
          ? ['--permission-mode', permissionMode]
          : ['--always-approve']),
        'agent',
        '-m',
        modelArg,
        ...effortArgs,
        ...pluginArgs,
        ...extraArgs,
        'stdio',
      ];
    }

    // One-shot text-only path (thread title generation). --reasoning-effort is
    // a global flag, so it applies here as well as on the ACP path above.
    const effortArgs = input.grokReasoningEffort
      ? ['--reasoning-effort', input.grokReasoningEffort]
      : [];
    const accessArgs =
      accessMode === 'full-access'
        ? ['--permission-mode', 'bypassPermissions', '--always-approve']
        : ['--permission-mode', grokPermissionModeForAccessMode(accessMode)];
    const resumeArgs = resumeSessionId
      ? ['--resume', resumeSessionId, ...(input.forkSession ? ['--fork-session'] : [])]
      : [];
    return [
      'grok',
      '--cwd',
      cwd,
      '--model',
      modelArg,
      '--output-format',
      'streaming-json',
      ...effortArgs,
      ...accessArgs,
      ...resumeArgs,
      ...extraArgs,
      '--single',
      prompt,
    ];
  }

  if (model.providerId === 'muse') {
    // Muse Code turns run over `muse exec --json` (headless JSONL events on
    // stdout); the cwd becomes the workspace root, so no path flag is needed.
    // Approval prompts cannot be answered headlessly, so approval is always
    // off and the access mode maps onto muse's sandbox/write/shell switches:
    // full access lifts the sandbox entirely (--yolo, which also trusts the
    // workspace), workspace write keeps the OS sandbox on and trusts the
    // workspace's own skills/rules, and read only additionally disables the
    // shell and all filesystem writes. `--session-id <id>` appends the turn
    // to that session's event log, which is muse's resume (verified live on
    // 0.1.0: reruns with the same id continue the prior conversation).
    const effortArgs = [
      '--reasoning-effort',
      input.museReasoningEffort || defaultMuseReasoningEffort,
    ];
    const accessArgs =
      accessMode === 'full-access'
        ? ['--yolo']
        : accessMode === 'read-only'
          ? ['--disable-approval', '--disable-write', '--disable-shell']
          : ['--disable-approval', '--trust-workspace'];
    const resumeArgs = resumeSessionId ? ['--session-id', resumeSessionId] : [];
    return [
      'muse',
      'exec',
      '--json',
      '--model',
      modelArg,
      ...effortArgs,
      ...accessArgs,
      ...resumeArgs,
      ...extraArgs,
      prompt,
    ];
  }

  if (model.providerId === 'kimi') {
    // kimi always speaks ACP (JSON-RPC over `kimi acp`): the prompt, cwd,
    // session resume (session/load), model selection (session/set_config_option)
    // and permission mode (session/set_mode: plan/default/yolo) all travel
    // over the dialog, not argv. Prompt mode (`kimi -p`) is never used, even
    // for hidden one-shot turns: it auto-approves every tool and rejects
    // --plan ("Cannot combine --prompt with --plan" on 0.26), so it cannot
    // honor any access mode below Full access. Title generation goes through
    // kimiPlanModeOneShot (ACP plan mode) instead.
    return ['kimi', ...extraArgs, 'acp'];
  }

  if (model.providerId === 'antigravity') {
    // agy always speaks ACP (`agy acp --process-per-session`): the prompt, cwd,
    // session resume (session/resume / session/load), model (session/set_model)
    // and permission mode (`auto`, `accept-edits`, `plan`, or `default`) travel
    // over the dialog, and every approval is answered by the driver's
    // access-mode policy. `--process-per-session` isolates each session in its
    // own worker and enables direct HTTP MCP (`mcpCapabilities.http: true`).
    // Documented `agy acp` flags (--sandbox, --agent, repeatable --add-dir,
    // plus extraArgs) follow the subcommand. Full access also passes
    // `--dangerously-skip-permissions` to auto-approve every tool call without
    // round-trips (and avoids stalls on pre-1.5.16 builds whose subagents did
    // not forward approval requests over ACP).
    const processPerSessionArgs = extraArgs.includes('--process-per-session')
      ? []
      : ['--process-per-session'];
    const skipArgs = accessMode === 'full-access' ? ['--dangerously-skip-permissions'] : [];
    const sandboxArgs = options.antigravitySandbox === true ? ['--sandbox'] : [];
    const checkedAgent = validateAntigravityAgent(options.antigravityAgent);
    const agentArgs = checkedAgent.ok && checkedAgent.value ? ['--agent', checkedAgent.value] : [];
    const addDirArgs = normalizeAntigravityAdditionalDirectories(
      options.antigravityAdditionalDirectories,
      { cwd }
    ).flatMap((dir) => ['--add-dir', dir]);
    return [
      'agy',
      'acp',
      ...processPerSessionArgs,
      ...skipArgs,
      ...sandboxArgs,
      ...agentArgs,
      ...addDirArgs,
      ...extraArgs,
    ];
  }

  if (model.providerId === 'fx') {
    // fx always speaks ACP (`fx acp`): the route (provider + model), cwd,
    // session resume and permission mode travel over the dialog, and its
    // startup provider and credentials in the environment (prepareFxLaunch).
    // Global flags such as --add-dir must precede `acp`.
    return ['fx', ...extraArgs, 'acp'];
  }

  // OpenCode's JSONL stream carries the session id, text deltas, reasoning,
  // and completed tool calls. Its run command resumes with --session and can
  // fork that session natively, keeping branched Orion threads isolated.
  const resumeArgs = resumeSessionId
    ? ['--session', resumeSessionId, ...(input.forkSession ? ['--fork'] : [])]
    : [];
  const variantArgs =
    input.openCodeReasoningEffort && input.openCodeReasoningEffort !== 'default'
      ? ['--variant', input.openCodeReasoningEffort]
      : [];
  const accessArgs = accessMode === 'full-access' ? ['--auto'] : [];
  return [
    'opencode',
    'run',
    '--format',
    'json',
    '--model',
    modelArg,
    ...resumeArgs,
    ...variantArgs,
    ...accessArgs,
    ...extraArgs,
    prompt,
  ];
};
