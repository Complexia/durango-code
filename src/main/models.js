import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexFallbackDefault, codexFallbackEfforts, codexFallbackModels } from '../shared/codex-catalog.js';
import { checkCommandAvailable, resolveCommandPath, shellPathSyncPromise, terminateProcessGroup, trackActiveProbeChild, withLoginShellEnv } from './shell-env.js';
import { execResolvedCli } from './provider-cli.js';
import { fxFallbackModels, listFxModels } from './fx-provider.js';
import { probeAntigravityModelsOverAcp } from './antigravity-models-probe.js';
import { codexAppServerManager } from './codex-app-server-manager.js';
import { isUtilityOneShotModelAllowed } from './utility-one-shot.js';

export const normalizeModelDescription = (value) => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
};

// Canonical low→high order of every reasoning tier any harness advertises.
export const reasoningEffortTiers = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const effortRank = (effort) => {
  const rank = reasoningEffortTiers.indexOf(effort);
  return rank === -1 ? reasoningEffortTiers.length : rank;
};

// Keep an effort the model supports; otherwise step down to the nearest tier
// it does support (Ultra → Max → Extra High), or use the model's default.
export const clampReasoningEffort = (effort, efforts, fallback) => {
  if (!effort) return fallback;
  if (efforts.includes(effort)) return effort;
  for (let rank = reasoningEffortTiers.indexOf(effort) - 1; rank >= 0; rank -= 1) {
    if (efforts.includes(reasoningEffortTiers[rank])) return reasoningEffortTiers[rank];
  }
  return fallback;
};

// Effort tiers discovered from a provider's live catalog, when there are any.
export const discoveredReasoningEfforts = (model) =>
  Array.isArray(model?.reasoningEfforts) && model.reasoningEfforts.length > 0 ? model.reasoningEfforts : null;

export const defaultCodexReasoningEffort = 'medium';
export { gpt56CodexModelSlugs, gpt6CodexModelSlugs } from '../shared/codex-catalog.js';
export const codexReasoningEffortsForModel = (model) =>
  discoveredReasoningEfforts(model) ?? codexFallbackEfforts(model.slug);
export const codexDefaultReasoningEffortForModel = (model) =>
  model.defaultReasoningEffort || codexFallbackDefault(model.slug);
export const codexReasoningEffortForModel = (model, effort) =>
  clampReasoningEffort(effort, codexReasoningEffortsForModel(model), codexDefaultReasoningEffortForModel(model));
export const defaultCodexServiceTier = 'default';
// Older catalogs omit this list. An explicit empty list means no Fast tier.
export const codexServiceTierForModel = (model, tier) =>
  tier === 'priority' && (!Array.isArray(model?.codexServiceTiers) ||
    model.codexServiceTiers.some((option) => option?.id === 'priority'))
    ? 'priority'
    : defaultCodexServiceTier;
export const defaultClaudeReasoningEffort = 'high';
export const defaultAntigravityReasoningEffort = 'high';
// Matches the muse CLI's own --reasoning-effort default.
export const defaultMuseReasoningEffort = 'high';
export const defaultClaudeContextWindow = '200k';
export const claudeOneMillionContextModels = new Set([
  'claude-fable-5-1',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5',
  'claude-opus-5',
]);

// Cursor's CLI catalog is account-backed, but its raw order currently starts
// with legacy Codex 5.3 variants. Pin one representative from each current
// frontier family ahead of that raw order while retaining every discovered
// model below them.
export const cursorFrontierModelSlugs = [
  'auto',
  'cursor-grok-4.6-high-fast',
  'claude-opus-5-thinking-high',
  'claude-fable-5-thinking-high',
  'claude-sonnet-5-thinking-high',
  'gpt-5.6-sol-high',
  'gpt-5.6-terra-high',
  'gpt-5.6-luna-high',
  'kimi-k3-high',
  'gemini-3.6-flash-high',
  'composer-2.5',
];

const cursorFrontierModelRank = new Map(
  cursorFrontierModelSlugs.map((slug, index) => [slug, index])
);

export const sortCursorModels = (models) =>
  models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      const aRank = cursorFrontierModelRank.get(a.model.slug);
      const bRank = cursorFrontierModelRank.get(b.model.slug);
      if (aRank !== undefined || bRank !== undefined) {
        if (aRank === undefined) return 1;
        if (bRank === undefined) return -1;
        return aRank - bRank;
      }
      return a.index - b.index;
    })
    .map(({ model }) => model);

export const cursorFallbackModels = [
  {
    id: 'cursor:auto',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Auto',
    slug: 'auto',
    command: 'cursor-agent',
    favorite: true,
  },
  {
    id: 'cursor:cursor-grok-4.6-high-fast',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Cursor Grok 4.6 Fast',
    slug: 'cursor-grok-4.6-high-fast',
    command: 'cursor-agent',
    favorite: true,
  },
  {
    id: 'cursor:claude-opus-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Opus 5 1M Thinking',
    slug: 'claude-opus-5-thinking-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:claude-fable-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Fable 5 1M Thinking (NO ZDR)',
    slug: 'claude-fable-5-thinking-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:claude-sonnet-5-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Sonnet 5 1M Thinking',
    slug: 'claude-sonnet-5-thinking-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:gpt-5.6-sol-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Sol 1M High',
    slug: 'gpt-5.6-sol-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:gpt-5.6-terra-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Terra 1M High',
    slug: 'gpt-5.6-terra-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:gpt-5.6-luna-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.6 Luna 1M High',
    slug: 'gpt-5.6-luna-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:kimi-k3-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Kimi K3 High',
    slug: 'kimi-k3-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:gemini-3.6-flash-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Gemini 3.6 Flash',
    slug: 'gemini-3.6-flash-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:composer-2.5',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Composer 2.5',
    slug: 'composer-2.5',
    command: 'cursor-agent',
    favorite: true,
  },
  {
    id: 'cursor:cursor-grok-4.5-high-fast',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Cursor Grok 4.5 Fast',
    slug: 'cursor-grok-4.5-high-fast',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:claude-opus-4-8-thinking-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'Opus 4.8 1M Thinking',
    slug: 'claude-opus-4-8-thinking-high',
    command: 'cursor-agent',
  },
  {
    id: 'cursor:gpt-5.5-high',
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: 'GPT-5.5 1M High',
    slug: 'gpt-5.5-high',
    command: 'cursor-agent',
  },
];

// Antigravity's model list for a Google sign-in (agy 1.5.14, 2026-11-21).
// The live list comes from `agy models` and replaces this block; it depends
// on the account's plan. `agy models` prints flat `<model>-<effort>` rows
// (`gemini-4-neon-high`, `gemini-4-neon-xhigh`, …) which we group into one
// model entry with `reasoningEfforts` so the picker shows the model family
// and the prompt box picks the thinking level like Claude/Codex/Grok/Muse.
const antigravityEffortLabelPatterns = {
  none: /\s*\(none\)$/i,
  minimal: /\s*\(minimal\)$/i,
  low: /\s*\(low\)$/i,
  medium: /\s*\(medium\)$/i,
  high: /\s*\(high\)$/i,
  xhigh: /\s*\((?:xhigh|extra\s*high|extra)\)$/i,
  max: /\s*\(max\)$/i,
  ultra: /\s*\(ultra\)$/i,
};

export const parseAntigravityEffortVariant = (slug, label) => {
  const cleanSlug = String(slug || '').trim();
  const cleanLabel = String(label || '').trim();
  const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(cleanSlug);
  if (!match) return null;
  const effort = match[2].toLowerCase();
  const pattern = antigravityEffortLabelPatterns[effort];
  if (!pattern || !pattern.test(cleanLabel)) return null;
  const baseSlug = match[1];
  const baseLabel = cleanLabel.replace(pattern, '').trim();
  if (!baseSlug || !baseLabel) return null;
  return { baseSlug, baseLabel, effort };
};

export const antigravityFavoriteModelSlugs = new Set([
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon',
]);

export const groupAntigravityModelRows = (rows) => {
  const entries = [];
  const groups = new Map();
  for (const [rawSlug, rawLabel, rawDescription] of rows) {
    const description = normalizeModelDescription(rawDescription);
    const variant = parseAntigravityEffortVariant(rawSlug, rawLabel);
    if (variant) {
      let group = groups.get(variant.baseSlug);
      if (!group) {
        group = {
          kind: 'group',
          baseSlug: variant.baseSlug,
          baseLabel: variant.baseLabel,
          description,
          variants: [],
        };
        groups.set(variant.baseSlug, group);
        entries.push(group);
      } else if (!group.description && description) {
        group.description = description;
      }
      if (!group.variants.some((candidate) => candidate.effort === variant.effort)) {
        group.variants.push({ slug: rawSlug, label: rawLabel, effort: variant.effort, description });
      }
    } else {
      entries.push({ kind: 'single', slug: rawSlug, label: rawLabel, description });
    }
  }

  return entries.map((entry, index) => {
    if (entry.kind === 'group' && entry.variants.length > 1) {
      const reasoningEfforts = entry.variants
        .map((variant) => variant.effort)
        .sort((a, b) => effortRank(a) - effortRank(b));
      const defaultReasoningEffort = reasoningEfforts.includes(defaultAntigravityReasoningEffort)
        ? defaultAntigravityReasoningEffort
        : entry.variants[0].effort;
      return {
        id: `antigravity:${entry.baseSlug}`,
        providerId: 'antigravity',
        providerLabel: 'Antigravity',
        label: entry.baseLabel,
        slug: entry.baseSlug,
        command: 'agy',
        ...(entry.description ? { description: entry.description } : {}),
        reasoningEfforts,
        defaultReasoningEffort,
        ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
        favorite: antigravityFavoriteModelSlugs.has(entry.baseSlug),
      };
    }
    const single = entry.kind === 'group' ? entry.variants[0] : entry;
    const singleDescription = entry.kind === 'group' ? (entry.description ?? single.description) : single.description;
    return {
      id: `antigravity:${single.slug}`,
      providerId: 'antigravity',
      providerLabel: 'Antigravity',
      label: single.label,
      slug: single.slug,
      command: 'agy',
      ...(singleDescription ? { description: singleDescription } : {}),
      ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
      favorite: antigravityFavoriteModelSlugs.has(single.slug),
    };
  });
};

export const antigravityReasoningEffortForModel = (model, effort) => {
  const efforts = discoveredReasoningEfforts(model);
  if (!efforts) return undefined;
  const fallback =
    model.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort)
      ? model.defaultReasoningEffort
      : efforts.includes(defaultAntigravityReasoningEffort)
        ? defaultAntigravityReasoningEffort
        : efforts[0];
  return clampReasoningEffort(effort, efforts, fallback);
};

export const antigravityWireModelId = (model, effort) => {
  const effective = antigravityReasoningEffortForModel(model, effort);
  return effective ? `${model.slug}-${effective}` : model.slug;
};

// Retired Antigravity models with a direct successor in the catalog; mirrors
// the Antigravity entries in agentModelSuccessors (src/agentCatalog.ts).
export const antigravityModelSuccessors = {
  'antigravity:gemini-4-argon': 'antigravity:gemini-4-carbon',
  'antigravity:gemini-3.8-flash': 'antigravity:gemini-4-carbon',
  'antigravity:claude-sonnet-4-6': 'antigravity:claude-sonnet-5-5',
  'antigravity:claude-opus-4-6-thinking': 'antigravity:claude-opus-5-5',
  'antigravity:gpt-oss-120b-medium': 'antigravity:gemini-4-carbon',
};

export const resolveLegacyAntigravityModelId = (models, modelId) => {
  if (typeof modelId !== 'string' || !modelId.startsWith('antigravity:')) return null;
  const exact = models.find((candidate) => candidate.id === modelId);
  if (exact) return { model: exact, effort: undefined };
  const directSuccessorId = antigravityModelSuccessors[modelId];
  if (directSuccessorId) {
    const directSuccessor = models.find((candidate) => candidate.id === directSuccessorId);
    if (directSuccessor) return { model: directSuccessor, effort: undefined };
  }
  const rawSlug = modelId.slice('antigravity:'.length);
  const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(rawSlug);
  if (!match) return null;
  const baseId = `antigravity:${match[1]}`;
  const rawEffort = match[2].toLowerCase();
  const grouped = models.find((candidate) => candidate.id === baseId);
  if (grouped) {
    return {
      model: grouped,
      effort: antigravityReasoningEffortForModel(grouped, rawEffort),
    };
  }
  const successorId = antigravityModelSuccessors[baseId];
  if (successorId) {
    const successor = models.find((candidate) => candidate.id === successorId);
    if (successor) {
      return {
        model: successor,
        effort: antigravityReasoningEffortForModel(successor, rawEffort),
      };
    }
  }
  return null;
};

// Current live Antigravity lineup (agy 1.5.19), replacing the Nov 30, 2026
// deprecated models (gemini-4-argon, gemini-3.8-flash, gpt-oss-120b, Claude 4.6).
export const antigravityFallbackModels = [
  {
    id: 'antigravity:gemini-4-neon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Neon',
    slug: 'gemini-4-neon',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘1',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-4-hydrogen',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Hydrogen',
    slug: 'gemini-4-hydrogen',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘2',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-4-carbon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini 4 Carbon',
    slug: 'gemini-4-carbon',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
    shortcut: '⌘3',
    favorite: false,
  },
  {
    id: 'antigravity:gemini-helium',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Gemini Helium',
    slug: 'gemini-helium',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘4',
    favorite: false,
  },
  {
    id: 'antigravity:gemini-pro-orchestrator-neon',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Orchestrator (Neon)',
    slug: 'gemini-pro-orchestrator-neon',
    command: 'agy',
    shortcut: '⌘5',
    favorite: true,
  },
  {
    id: 'antigravity:gemini-pro-orchestrator',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Orchestrator (Carbon)',
    slug: 'gemini-pro-orchestrator',
    command: 'agy',
    shortcut: '⌘6',
    favorite: false,
  },
  {
    id: 'antigravity:claude-sonnet-5-5',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Claude Sonnet 5.5',
    slug: 'claude-sonnet-5-5',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘7',
    favorite: false,
  },
  {
    id: 'antigravity:claude-opus-5-5',
    providerId: 'antigravity',
    providerLabel: 'Antigravity',
    label: 'Claude Opus 5.5',
    slug: 'claude-opus-5-5',
    command: 'agy',
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'high',
    shortcut: '⌘8',
    favorite: false,
  },
];

// Kimi Code's managed models (K3.1 Pro shipped 2026-10-23), in the order
// listKimiModels pins them; the live list (including any user-added
// providers) comes from `kimi provider list --json` and replaces this block.
export const kimiFallbackModels = [
  {
    id: 'kimi:kimi-code/k3.1-pro',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3.1 Pro',
    slug: 'kimi-code/k3.1-pro',
    command: 'kimi',
    shortcut: '⌘1',
    favorite: true,
  },
  {
    id: 'kimi:kimi-code/k3.1-pro-highspeed',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3.1 Pro Highspeed',
    slug: 'kimi-code/k3.1-pro-highspeed',
    command: 'kimi',
    shortcut: '⌘2',
  },
  {
    id: 'kimi:kimi-code/k3',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3',
    slug: 'kimi-code/k3',
    command: 'kimi',
    shortcut: '⌘3',
    favorite: true,
  },
  {
    id: 'kimi:kimi-code/kimi-for-coding',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K2.8 Preview',
    slug: 'kimi-code/kimi-for-coding',
    command: 'kimi',
    shortcut: '⌘4',
  },
  {
    id: 'kimi:kimi-code/kimi-for-coding-highspeed',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K2.7 Code Highspeed',
    slug: 'kimi-code/kimi-for-coding-highspeed',
    command: 'kimi',
    shortcut: '⌘5',
  },
  {
    id: 'kimi:kimi-code/k3-256k',
    providerId: 'kimi',
    providerLabel: 'Kimi',
    label: 'K3-256k',
    slug: 'kimi-code/k3-256k',
    command: 'kimi',
    shortcut: '⌘6',
  },
];

// Muse Code (Meta) ships the Muse Wonder and Muse Spark families. Wonder Full
// is subscription-only (Power/Maximum plans) and never appears in the API.
// Each Spark generation comes in two tiers: the standard model and a
// discounted "contributor" tier whose sessions may be used by Meta for
// product improvement. The CLI caches the provider's live catalog on disk
// after each run, which listMuseModels reads to replace this block; these
// are the current rows as of Muse Code 1.4.12.
export const museFallbackModelSpecs = [
  ['muse-wonder-full-1.0', 'Muse Wonder Full 1.0'],
  ['muse-wonder-1.0', 'Muse Wonder 1.0'],
  ['muse-spark-1.3', 'Muse Spark 1.3'],
  ['muse-spark-1.3-contributor', 'Muse Spark 1.3 Contributor'],
  ['muse-spark-1.2', 'Muse Spark 1.2'],
  ['muse-spark-1.2-contributor', 'Muse Spark 1.2 Contributor'],
];

export const museFavoriteModelSlugs = new Set([
  'muse-wonder-1.0',
  'muse-spark-1.3',
  'muse-spark-1.3-contributor',
]);

export const museFallbackModels = museFallbackModelSpecs.map(([slug, label], index) => ({
  id: `muse:${slug}`,
  providerId: 'muse',
  providerLabel: 'Muse',
  label,
  slug,
  command: 'muse',
  ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
  favorite: museFavoriteModelSlugs.has(slug),
}));

// OpenCode exposes the models that are actually usable with the current
// installation (built-in Zen models plus models from configured providers)
// through `opencode models`. Keep its current built-ins as a launch fallback;
// live discovery replaces this entire block whenever the CLI is available.
export const openCodeFallbackModels = [
  ['opencode/flint-40b-free', 'Flint 40B Free', ['low', 'medium', 'high', 'xhigh', 'max']],
  ['opencode/nemotron-3.5-super-vl-free', 'Nemotron 3.5 Super VL Free', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']],
  ['opencode/beam-free', 'Beam Free', ['low', 'medium', 'high', 'xhigh', 'max']],
  ['opencode/mimo-v2.6-flash-free', 'MiMo-V2.6-Flash Free', []],
  ['opencode/deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free', ['low', 'high', 'max']],
  ['opencode/glm-5.3-flash-free', 'GLM-5.3-Flash Free', ['low', 'high', 'max']],
  ['opencode/nemotron-3.5-lightning-free', 'Nemotron 3.5 Lightning Free', []],
  ['opencode/nemotron-3-ultra-free', 'Nemotron 3 Ultra Free', []],
  ['opencode/big-pickle', 'Big Pickle', []],
].map(([slug, label, reasoningVariants], index) => ({
  id: `opencode:${slug}`,
  providerId: 'opencode',
  providerLabel: 'OpenCode',
  label,
  slug,
  command: 'opencode',
  ...(reasoningVariants.length > 0 ? { reasoningVariants } : {}),
  ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
  favorite: slug === 'opencode/big-pickle',
}));

// Embedded-terminal pseudo-model: the thread runs the interactive `claude`
// TUI in a PTY (see the terminal:* IPC handlers), never agent:runTurn. Live
// Claude discovery re-appends it after the discovered models.
export const claudeCodeCliModel = {
  id: 'claude:claude-code-cli',
  providerId: 'claude',
  providerLabel: 'Claude',
  label: 'Claude Code CLI',
  slug: 'claude-code-cli',
  command: 'claude',
};

export const agentModels = [
  {
    id: 'grok:grok-4.7',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.7',
    slug: 'grok-4.7',
    command: 'grok',
    grokFastSupported: true,
    shortcut: '⌘1',
    favorite: true,
  },
  {
    // The CLI's model id for the fast variant is `grok-4.7-build-fast`
    // (advertised as "Grok 4.7 Fast — 2x the price").
    id: 'grok:grok-4.7-build-fast',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.7 Fast',
    slug: 'grok-4.7-build-fast',
    command: 'grok',
    shortcut: '⌘2',
  },
  {
    id: 'grok:grok-4.6',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.6',
    slug: 'grok-4.6',
    command: 'grok',
    grokFastSupported: true,
    shortcut: '⌘3',
  },
  {
    id: 'grok:grok-4.5',
    providerId: 'grok',
    providerLabel: 'Grok',
    label: 'Grok 4.5',
    slug: 'grok-4.5',
    command: 'grok',
    shortcut: '⌘4',
  },
  ...codexFallbackModels.map((model) => ({ ...model, command: 'codex' })),
  {
    id: 'claude:claude-fable-5-1',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Fable 5.1',
    slug: 'claude-fable-5-1',
    command: 'claude',
    shortcut: '⌘1',
  },
  {
    id: 'claude:claude-opus-5-6',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5.6',
    slug: 'claude-opus-5-6',
    command: 'claude',
    shortcut: '⌘2',
  },
  {
    id: 'claude:claude-opus-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5.5',
    slug: 'claude-opus-5-5',
    command: 'claude',
  },
  {
    id: 'claude:claude-sonnet-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Sonnet 5.5',
    slug: 'claude-sonnet-5-5',
    command: 'claude',
    shortcut: '⌘3',
  },
  {
    id: 'claude:claude-haiku-5-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Haiku 5.5',
    slug: 'claude-haiku-5-5',
    command: 'claude',
    shortcut: '⌘4',
  },
  {
    id: 'claude:claude-fable-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Fable 5',
    slug: 'claude-fable-5',
    command: 'claude',
    shortcut: '⌘5',
  },
  {
    id: 'claude:claude-opus-5',
    providerId: 'claude',
    providerLabel: 'Claude',
    label: 'Claude Opus 5',
    slug: 'claude-opus-5',
    command: 'claude',
    shortcut: '⌘6',
  },
  claudeCodeCliModel,
  ...kimiFallbackModels,
  ...antigravityFallbackModels,
  ...fxFallbackModels,
  ...museFallbackModels,
  ...cursorFallbackModels,
  ...openCodeFallbackModels,
];
export const humanizeModelSlug = (slug) =>
  String(slug)
    .replace(/^[^/]+\//, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .replace(/(\d) (?=\d\b)/g, '$1.')
    .replace(/\bGpt\b/g, 'GPT')
    .replace(/\bMimo\b/g, 'MiMo')
    .replace(/\bOpenai\b/g, 'OpenAI')
    .replace(/\bAi\b/g, 'AI');

export const cleanCursorModelLabel = (label) =>
  String(label || '')
    .replace(
      /\s+\((?:current|default|selected)(?:\s*,\s*(?:current|default|selected))*\)/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();

// Keep favorites stable as Cursor changes the ordering of `--list-models`.
// These are primary selector entries, not every effort/fast variant.
export const cursorFavoriteModelSlugs = new Set([
  'auto',
  'cursor-grok-4.6-high-fast',
  'composer-2.5',
]);

export const cursorModelFromCliRow = (slug, label, description) => {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return null;
  const cleanLabel = cleanCursorModelLabel(label) || humanizeModelSlug(cleanSlug);
  const cleanDescription = normalizeModelDescription(description);
  return {
    id: `cursor:${cleanSlug}`,
    providerId: 'cursor',
    providerLabel: 'Cursor',
    label: cleanLabel,
    slug: cleanSlug,
    command: 'cursor-agent',
    ...(cleanDescription ? { description: cleanDescription } : {}),
    favorite: cursorFavoriteModelSlugs.has(cleanSlug),
  };
};

export const parseCursorModelObject = (value) => {
  if (!value || typeof value !== 'object') return null;
  const slug =
    value.id ||
    value.model ||
    value.name ||
    value.slug ||
    value.modelId ||
    value.sku ||
    value.value;
  const label =
    value.label ||
    value.displayName ||
    value.display_name ||
    value.title ||
    value.name ||
    value.model ||
    slug;
  return cursorModelFromCliRow(slug, label, value.description);
};

export const parseCursorModelsOutput = (output) => {
  const text = String(output || '').trim();
  if (!text || /no models available/i.test(text) || /authentication required/i.test(text)) return [];

  try {
    const parsed = JSON.parse(text);
    const values = Array.isArray(parsed) ? parsed : parsed.models || parsed.data || parsed.items;
    if (Array.isArray(values)) {
      return sortCursorModels(values.map(parseCursorModelObject).filter(Boolean));
    }
  } catch {}

  const models = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^[-\s|]+$/.test(trimmed) || /^id\s+/i.test(trimmed)) continue;

    const dashMatch = trimmed.match(/^(\S+)\s+-\s+(.+)$/);
    if (dashMatch) {
      const model = cursorModelFromCliRow(dashMatch[1], dashMatch[2]);
      if (model) models.push(model);
      continue;
    }

    const columns = trimmed.split(/\s{2,}/).filter(Boolean);
    if (columns.length >= 2) {
      const model = cursorModelFromCliRow(columns[0], columns.slice(1).join(' '));
      if (model) models.push(model);
      continue;
    }

    if (/^[a-z0-9][a-z0-9._:/[\]=,-]*$/i.test(trimmed)) {
      const model = cursorModelFromCliRow(trimmed, trimmed);
      if (model) models.push(model);
    }
  }

  const seen = new Set();
  return sortCursorModels(models.filter((model) => {
    if (seen.has(model.slug)) return false;
    seen.add(model.slug);
    return true;
  }));
};

export const listCursorAgentModels = async () => {
  const binary = await resolveCommandPath('cursor-agent');
  if (!binary) return [];

  for (const args of [['--list-models'], ['models']]) {
    try {
      const { stdout, stderr } = await execResolvedCli(binary, args, {
        timeout: 15000,
        env: {
          ...process.env,
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
      });
      const models = parseCursorModelsOutput(`${stdout || ''}\n${stderr || ''}`);
      if (models.length > 0) return models;
    } catch (error) {
      const models = parseCursorModelsOutput(`${error?.stdout || ''}\n${error?.stderr || ''}`);
      if (models.length > 0) return models;
    }
  }

  return [];
};

export const kimiPinnedModelAliases = ['kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed', 'kimi-code/k3'];
export const kimiFavoriteModelAliases = new Set(['kimi-code/k3.1-pro', 'kimi-code/k3']);

// Kimi models come from the CLI's own provider registry (managed kimi-code
// models plus any custom providers the user imported). Aliases double as
// model slugs: they are what `-m` and the ACP model config option accept.
export const listKimiModels = async () => {
  const binary = await resolveCommandPath('kimi');
  if (!binary) return [];
  try {
    const { stdout } = await execResolvedCli(binary, ['provider', 'list', '--json'], {
      timeout: 15000,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const parsed = JSON.parse(String(stdout || '').trim());
    const models = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {};
    // The CLI registry's key order puts newer models last; pin the current
    // flagships to the top of the picker (stable sort keeps the rest in
    // registry order).
    const pinRank = (alias) => {
      const rank = kimiPinnedModelAliases.indexOf(alias);
      return rank === -1 ? kimiPinnedModelAliases.length : rank;
    };
    return Object.entries(models)
      .sort(([a], [b]) => pinRank(a) - pinRank(b))
      .map(([alias, value], index) => {
        if (!alias || typeof alias !== 'string') return null;
        const label =
          (value && typeof value === 'object' && typeof value.displayName === 'string' && value.displayName) ||
          humanizeModelSlug(alias);
        const description = normalizeModelDescription(value && typeof value === 'object' ? value.description : undefined);
        return {
          id: `kimi:${alias}`,
          providerId: 'kimi',
          providerLabel: 'Kimi',
          label,
          slug: alias,
          command: 'kimi',
          ...(description ? { description } : {}),
          ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
          favorite: kimiFavoriteModelAliases.has(alias),
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
};

// `agy models` prints the signed-in account's models as `<id>\t<name>`
// lines (after a "Fetching available models..." banner). It needs a Google
// sign-in; signed out it prints nothing usable and the fallback stays.
export const parseAntigravityModelsOutput = (output) => {
  const rows = [];
  const seen = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9][\w.\-/]*)\t+(.+)$/.exec(line.trim());
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    rows.push([match[1], match[2].trim()]);
  }
  return groupAntigravityModelRows(rows);
};

export const listAntigravityModels = async ({
  previousModels,
  probe = probeAntigravityModelsOverAcp,
  resolveBinary = resolveCommandPath,
  execModelsCli = null,
} = {}) => {
  const binary = await resolveBinary('agy');
  if (!binary) return [];
  const baselineCount = Math.max(
    Array.isArray(previousModels) ? previousModels.length : 0,
    antigravityFallbackModels.length
  );
  // Upstream Antigravity catalog blips intermittently return a truncated
  // subset of models (e.g. 3 of 8 families). Confirm any sharp drop with one
  // fresh probe before replacing the picker catalog.
  const looksDegraded = (models) =>
    models.length > 0 && baselineCount >= 4 && models.length <= Math.floor(baselineCount / 2);

  // Prefer live ACP `configOptions` probing so each model gets its exact
  // `thought_level` tiers directly from `agy acp`; fall back to `agy models`
  // text parsing if probing returns nothing (older CLI or transient failure).
  try {
    const probed = await probe({
      fallbackGroupRows: groupAntigravityModelRows,
    });
    if (probed.length > 0) {
      if (looksDegraded(probed)) {
        try {
          const retried = await probe({
            fallbackGroupRows: groupAntigravityModelRows,
          });
          if (retried.length > probed.length) return retried;
          if (retried.length === 0 && Array.isArray(previousModels) && previousModels.length > probed.length) {
            return previousModels;
          }
        } catch {}
      }
      return probed;
    }
  } catch {}
  const runModelsCli =
    typeof execModelsCli === 'function'
      ? () => execModelsCli(binary)
      : async () => {
          const { stdout } = await execResolvedCli(binary, ['models'], {
            timeout: 20000,
            env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
          });
          return parseAntigravityModelsOutput(stdout);
        };
  try {
    const parsed = await runModelsCli();
    if (looksDegraded(parsed)) {
      try {
        const retried = await runModelsCli();
        if (retried.length > parsed.length) return retried;
      } catch {}
    }
    return parsed;
  } catch {
    return [];
  }
};

// Pull the effort tier names out of a catalog's per-model effort list,
// ordered low → high.
const effortValues = (list, key) =>
  [...new Set(
    (Array.isArray(list) ? list : [])
      .map((entry) => (typeof entry === 'string' ? entry : entry?.[key]))
      .filter((value) => typeof value === 'string' && value)
  )].sort((a, b) => effortRank(a) - effortRank(b));

const readJsonFile = async (filePath) => JSON.parse(await fs.readFile(filePath, 'utf8'));

// Muse Code has no models subcommand, but it caches each provider profile's
// live catalog under its XDG data dir after every run (rows carry model_id,
// display_label, visibility, is_default). Reading that cache costs no process
// spawn and needs no auth; a user who has never run muse just keeps the
// static fallback.
export const museModelCatalogDir = () =>
  path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'muse',
    'model-catalog'
  );

// Turn the catalog rows (possibly from several provider profiles) into
// picker entries. Rows honour the provider's display_order when it is set;
// otherwise newest release first, with the standard tier ahead of its
// contributor tier. The row muse itself marks as the default is a favorite,
// as is the newest standard model so both tiers of the current generation
// surface at the top of the picker.
export const museModelsFromCatalogRows = (rows) => {
  const seen = new Set();
  const records = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.model_id !== 'string' || !row.model_id) continue;
    if (row.visibility === 'hidden') continue;
    const slug = row.model_id.trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    records.push({
      slug,
      row,
      index: records.length,
      releasedAt: Date.parse(row.release_date || '') || 0,
      contributor: /(^|-)contributor(-|$)/i.test(slug),
    });
  }
  records.sort((a, b) => {
    const aOrder = typeof a.row.display_order === 'number' ? a.row.display_order : null;
    const bOrder = typeof b.row.display_order === 'number' ? b.row.display_order : null;
    if (aOrder !== null || bOrder !== null) {
      if (aOrder === null) return 1;
      if (bOrder === null) return -1;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    return (
      b.releasedAt - a.releasedAt ||
      Number(a.contributor) - Number(b.contributor) ||
      a.index - b.index
    );
  });
  const newestStandard = records.find((record) => !record.contributor) ?? records[0];
  return records.map(({ slug, row }, index) => {
    const reasoningEfforts = effortValues(row.reasoning_effort_variants, 'tier');
    const description =
      normalizeModelDescription(row.description) ?? normalizeModelDescription(row.short_description);
    return {
      id: `muse:${slug}`,
      providerId: 'muse',
      providerLabel: 'Muse',
      label: humanizeModelSlug(row.display_label || slug),
      slug,
      command: 'muse',
      ...(description ? { description } : {}),
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
      favorite: row.is_default === true || slug === newestStandard?.slug,
    };
  });
};

export const listMuseModels = async () => {
  if (!(await checkCommandAvailable('muse'))) return [];
  try {
    const catalogDir = museModelCatalogDir();
    const files = (await fs.readdir(catalogDir)).filter((name) => name.endsWith('.json'));
    const rows = [];
    for (const name of files) {
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(catalogDir, name), 'utf8'));
        if (Array.isArray(parsed?.rows)) rows.push(...parsed.rows);
      } catch {}
    }
    return museModelsFromCatalogRows(rows);
  } catch {
    return [];
  }
};

// Codex caches the account's model catalog (the list its own /model picker
// shows) in $CODEX_HOME/models_cache.json. Rows carry a visibility
// ("list"/"hide"), a priority (lower first), and per-model reasoning tiers
// and default, so reading it costs no process spawn.
export const codexModelsCachePath = () =>
  path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');

// Codex hyphenates the variant word ("GPT-6.1-Sol"); the picker spaces it
// ("GPT-6.1 Sol") like the static catalog.
export const codexModelLabel = (displayName, slug) =>
  String(displayName || '').trim().replace(/-(?=[A-Za-z])/g, ' ') || humanizeModelSlug(slug);

// The cache uses snake_case and has extra capabilities that model/list
// doesn't return yet. Only expose typed model metadata to the renderer.
const codexCapabilities = (row) => {
  const result = {};
  const modalities = row.inputModalities ?? row.input_modalities;
  if (Array.isArray(modalities)) {
    result.inputModalities = modalities.filter((type) => ['text', 'image', 'audio'].includes(type));
  }
  const tiers = row.serviceTiers ?? row.service_tiers ?? row.codexServiceTiers;
  if (Array.isArray(tiers)) {
    result.codexServiceTiers = tiers.filter((tier) => tier?.id === 'priority').map((tier) => ({
      id: tier.id,
      name: typeof tier.name === 'string' && tier.name.trim() ? tier.name.trim() : 'Fast',
      description: typeof tier.description === 'string' ? tier.description.trim() : '',
    }));
  }
  const original = row.supportsImageDetailOriginal ?? row.supports_image_detail_original;
  const experimental = row.supportsExperimentalContext ?? row.supports_experimental_context;
  if (typeof original === 'boolean') result.supportsImageDetailOriginal = original;
  if (typeof experimental === 'boolean') result.supportsExperimentalContext = experimental;
  const contextWindow = row.contextWindow ?? row.context_window;
  if (Number.isSafeInteger(contextWindow) && contextWindow > 0) result.contextWindow = contextWindow;
  return result;
};

export const codexModelsFromCache = (cache) => {
  const priority = (row) => (typeof row.priority === 'number' ? row.priority : Number.MAX_SAFE_INTEGER);
  const seen = new Set();
  return (Array.isArray(cache?.models) ? cache.models : [])
    .filter((row) => row && typeof row.slug === 'string' && row.slug.trim() && row.visibility !== 'hide')
    .map((row, index) => ({ row, index }))
    .sort((a, b) => priority(a.row) - priority(b.row) || a.index - b.index)
    .filter(({ row }) => !seen.has(row.slug) && seen.add(row.slug))
    .map(({ row }) => {
      const slug = row.slug.trim();
      const reasoningEfforts = effortValues(row.supported_reasoning_levels, 'effort');
      const description = normalizeModelDescription(row.description);
      return {
        id: `codex:${slug}`,
        providerId: 'codex',
        providerLabel: 'Codex',
        label: codexModelLabel(row.display_name, slug),
        slug,
        command: 'codex',
        ...codexCapabilities(row),
        ...(description ? { description } : {}),
        ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
        ...(typeof row.default_reasoning_level === 'string' && row.default_reasoning_level
          ? { defaultReasoningEffort: row.default_reasoning_level }
          : {}),
      };
    });
};

export const codexModelsFromAppServerList = (response) => {
  const rows = Array.isArray(response?.data) ? response.data : [];
  const seen = new Set();
  const mapped = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.hidden === true) continue;
    const slug = String(row.model || row.id || '').trim();
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const reasoningEfforts = effortValues(row.supportedReasoningEfforts, 'reasoningEffort');
    const description = normalizeModelDescription(row.description);
    mapped.push({
      isDefault: row.isDefault === true,
      model: {
        id: `codex:${slug}`,
        providerId: 'codex',
        providerLabel: 'Codex',
        label: codexModelLabel(row.displayName, slug),
        slug,
        command: 'codex',
        ...codexCapabilities(row),
        ...(description ? { description } : {}),
        ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
        ...(typeof row.defaultReasoningEffort === 'string' && row.defaultReasoningEffort
          ? { defaultReasoningEffort: row.defaultReasoningEffort }
          : {}),
      },
    });
  }
  const defaultIndex = mapped.findIndex((entry) => entry.isDefault);
  if (defaultIndex > 0) {
    const [defaultEntry] = mapped.splice(defaultIndex, 1);
    mapped.unshift(defaultEntry);
  }
  return mapped.map((entry) => entry.model);
};

export const probeCodexModelsOverAppServer = async ({
  acquireServer = () => codexAppServerManager.acquire(),
  timeoutMs = 5000,
} = {}) => {
  let lease = null;
  try {
    lease = await acquireServer();
    const child = lease?.child;
    if (!child?.stdin || !child?.stdout) return [];

    return await new Promise((resolve) => {
      let settled = false;
      let buffer = '';
      let nextId = 1;
      const pending = new Map();

      const finish = (models) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off?.('data', onData);
        child.off?.('exit', onExit);
        child.off?.('close', onExit);
        resolve(models);
      };

      const sendRequest = (method, params) =>
        new Promise((resolveReq) => {
          const id = nextId++;
          pending.set(id, resolveReq);
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          } catch {
            pending.delete(id);
            resolveReq({ error: 'write_failed' });
          }
        });

      const onData = (chunk) => {
        buffer += chunk.toString();
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.id !== undefined && pending.has(msg.id)) {
            const resolver = pending.get(msg.id);
            pending.delete(msg.id);
            resolver(msg);
          }
        }
      };

      const onExit = () => finish([]);
      const timer = setTimeout(() => finish([]), Math.max(500, timeoutMs));
      timer.unref?.();

      child.stdout.on('data', onData);
      child.once?.('exit', onExit);
      child.once?.('close', onExit);

      void (async () => {
        const init = await sendRequest('initialize', {
          clientInfo: { name: 'orion', title: 'Durango Code', version: '0.0.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        if (settled || init?.error) return finish([]);
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
        } catch {
          return finish([]);
        }
        const listed = await sendRequest('model/list', { includeHidden: false });
        if (settled || listed?.error) return finish([]);
        finish(codexModelsFromAppServerList(listed?.result));
      })();
    });
  } catch {
    return [];
  } finally {
    try {
      lease?.release?.();
    } catch {}
  }
};

// Rechecking the same stale file every five minutes would continually reset
// the app-server's ten-minute idle timer. Recheck sooner if the file changes.
const CODEX_UNCHANGED_RECHECK_MS = 30 * 60_000;
let lastSuccessfulCodexProbeAt = 0;

export const listCodexModels = async ({
  fresh = false,
  previousModels = [],
  checkAvailable = checkCommandAvailable,
  readCache = () => readJsonFile(codexModelsCachePath()),
  probeLive = probeCodexModelsOverAppServer,
} = {}) => {
  if (!(await checkAvailable('codex'))) return [];
  const readCached = async () => {
    try {
      const cache = await readCache();
      return { models: codexModelsFromCache(cache), fetchedAt: Date.parse(cache?.fetched_at) };
    } catch {
      return { models: [], fetchedAt: NaN };
    }
  };

  // Other clients can rewrite models_cache.json for a different provider or
  // sign-in. Let Codex verify a changed lineup, including same-size swaps.
  // Keep the frequent, unchanged case local and respect Codex's five-minute TTL.
  if (!fresh && previousModels.length) {
    const { models, fetchedAt } = await readCached();
    const unchanged = models.length === previousModels.length &&
      models.every((model, index) => model.slug === previousModels[index].slug);
    const age = Date.now() - fetchedAt;
    if (unchanged && age >= 0 && age < AGENT_MODELS_CACHE_TTL_MS) return models;
    const sinceProbe = Date.now() - lastSuccessfulCodexProbeAt;
    if ((unchanged || !models.length) && sinceProbe >= 0 && sinceProbe < CODEX_UNCHANGED_RECHECK_MS) {
      return previousModels;
    }
  }

  const live = await probeLive().catch(() => []);
  if (live.length) lastSuccessfulCodexProbeAt = Date.now();
  // On failure keep the last successful discovery. After a sign-in
  // change even the CLI file could belong to the previous account.
  if (!live.length && (previousModels.length || clearedProvidersSinceBoot.has('codex'))) return previousModels;
  // model/list can refresh the file. Read after the probe for cache-only
  // capabilities, but let the live response decide membership and order.
  const { models } = await readCached();
  if (!live.length) return models;
  const bySlug = new Map(models.map((model) => [model.slug, model]));
  return live.map((model) => {
    const prior = bySlug.get(model.slug);
    return prior ? { ...codexCapabilities(prior), ...model } : model;
  });
};

// Grok Build caches the account's model catalog in either
// `$GROK_HOME/agent-host/models_cache.json` (Grok 2.0 unified) or the legacy
// `$GROK_HOME/models_cache.json` (x.ai shell route), keyed in picker order.
export const grokHomeDir = (env = process.env, home = os.homedir()) =>
  path.resolve(env.GROK_HOME || path.join(home, '.grok'));

export const grokModelsCachePath = (env = process.env, home = os.homedir()) =>
  path.join(grokHomeDir(env, home), 'models_cache.json');

export const grokAgentHostModelsCachePath = (env = process.env, home = os.homedir()) =>
  path.join(grokHomeDir(env, home), 'agent-host', 'models_cache.json');

export const grokFavoriteModelSlugs = new Set(['grok-4.7']);

const GROK_EFFORT_PARAM_IDS = new Set(['reasoning_effort', 'effort', 'reasoning']);

const descriptionFromGrokTooltip = (markdown) => {
  if (typeof markdown !== 'string' || !markdown.trim()) return undefined;
  const parts = markdown
    .split(/<br\s*\/?>|\r?\n/gi)
    .map((part) => part.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1').trim())
    .filter(Boolean);
  // First segment is usually the bolded model title (`**Grok 4.7**`); pick the
  // descriptive sentence that follows, skipping context/version metadata lines.
  const body = parts
    .slice(1)
    .find(
      (part) =>
        !/^\d+[km]\s+context\s+window$/i.test(part) &&
        !/^version:\s*/i.test(part)
    );
  return normalizeModelDescription(body ?? parts[0]);
};

const grokUnifiedModelEntry = (key, value) => {
  if (!value || typeof value !== 'object') return null;
  if (value.hidden === true || value.supportsAgent === false) return null;
  const slug = String(value.serverModelName || value.name || key || '').trim();
  if (!slug) return null;

  const params = Array.isArray(value.parameterDefinitions) ? value.parameterDefinitions : [];
  const effortParam = params.find(
    (param) =>
      GROK_EFFORT_PARAM_IDS.has(param?.id) &&
      Array.isArray(param?.parameterType?.enumParameter?.values)
  );
  const rawEffortOptions = effortParam?.parameterType?.enumParameter?.values;
  const reasoningEfforts = effortValues(rawEffortOptions, 'value');
  const grokFastSupported = params.some((param) => param?.id === 'fast');

  const variants = Array.isArray(value.variants) ? value.variants : [];
  const defaultVariant =
    variants.find((variant) => variant?.isDefaultNonMaxConfig === true) ??
    variants.find((variant) => variant?.isDefaultMaxConfig === true) ??
    null;
  const defaultParamValue =
    effortParam && Array.isArray(defaultVariant?.parameterValues)
      ? defaultVariant.parameterValues.find((param) => param?.id === effortParam.id)?.value
      : null;
  const defaultReasoningEffort =
    typeof defaultParamValue === 'string' && reasoningEfforts.includes(defaultParamValue)
      ? defaultParamValue
      : undefined;

  const label =
    (typeof value.clientDisplayName === 'string' && value.clientDisplayName.trim()) ||
    (typeof value.inputboxShortModelName === 'string' && value.inputboxShortModelName.trim()) ||
    humanizeModelSlug(slug);
  const description =
    normalizeModelDescription(value.tagline) ||
    descriptionFromGrokTooltip(value.tooltipData?.markdownContent) ||
    descriptionFromGrokTooltip(variants[0]?.tooltipData?.markdownContent);
  const contextWindow =
    typeof value.contextTokenLimit === 'number' &&
    Number.isFinite(value.contextTokenLimit) &&
    value.contextTokenLimit > 0
      ? value.contextTokenLimit
      : undefined;

  return {
    slug,
    label,
    ...(description ? { description } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
    ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    ...(grokFastSupported ? { grokFastSupported: true } : {}),
  };
};

export const grokModelsFromCache = (cache) => {
  const models = [];
  const entries = cache?.models && typeof cache.models === 'object' ? Object.entries(cache.models) : [];
  for (const [key, value] of entries) {
    if (!value || typeof value !== 'object') continue;
    const isLegacy = Boolean(value.info && typeof value.info === 'object');
    let parsed;
    if (isLegacy) {
      const info = value.info;
      const slug = String(info.id || key || '').trim();
      if (!slug || info.hidden === true) continue;
      const reasoningEfforts =
        info.supports_reasoning_effort === false ? [] : effortValues(info.reasoning_efforts, 'value');
      const defaultReasoningEffort =
        (Array.isArray(info.reasoning_efforts) && info.reasoning_efforts.find((effort) => effort?.default)?.value) ||
        info.reasoning_effort;
      const description = normalizeModelDescription(info.description);
      const contextWindow =
        typeof info.context_window === 'number' &&
        Number.isFinite(info.context_window) &&
        info.context_window > 0
          ? info.context_window
          : undefined;
      parsed = {
        slug,
        label: (typeof info.name === 'string' && info.name.trim()) || humanizeModelSlug(slug),
        ...(description ? { description } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
        ...(reasoningEfforts.length > 0 && typeof defaultReasoningEffort === 'string' && defaultReasoningEffort
          ? { defaultReasoningEffort }
          : {}),
      };
    } else {
      parsed = grokUnifiedModelEntry(key, value);
    }
    if (!parsed || models.some((model) => model.slug === parsed.slug)) continue;
    const index = models.length;
    models.push({
      id: `grok:${parsed.slug}`,
      providerId: 'grok',
      providerLabel: 'Grok',
      label: parsed.label,
      slug: parsed.slug,
      command: 'grok',
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.contextWindow ? { contextWindow: parsed.contextWindow } : {}),
      ...(parsed.reasoningEfforts ? { reasoningEfforts: parsed.reasoningEfforts } : {}),
      ...(parsed.defaultReasoningEffort ? { defaultReasoningEffort: parsed.defaultReasoningEffort } : {}),
      ...(parsed.grokFastSupported ? { grokFastSupported: true } : {}),
      ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
      favorite: grokFavoriteModelSlugs.has(parsed.slug),
    });
  }
  return models;
};

export const readGrokModelsFromCaches = async ({ env = process.env, home = os.homedir() } = {}) => {
  const candidates = [
    { path: grokAgentHostModelsCachePath(env, home), priority: 1 },
    { path: grokModelsCachePath(env, home), priority: 0 },
  ];
  const loaded = [];
  for (const candidate of candidates) {
    try {
      const [stat, data] = await Promise.all([
        fs.stat(candidate.path),
        readJsonFile(candidate.path),
      ]);
      const models = grokModelsFromCache(data);
      if (models.length === 0) continue;
      const fetchedAtMs = typeof data?.fetched_at === 'string' ? Date.parse(data.fetched_at) : NaN;
      const timestamp = Number.isFinite(fetchedAtMs) ? fetchedAtMs : stat.mtimeMs;
      loaded.push({ models, timestamp, priority: candidate.priority });
    } catch {}
  }
  if (loaded.length === 0) return [];
  loaded.sort((a, b) => (b.timestamp - a.timestamp) || (b.priority - a.priority));
  return loaded[0].models;
};

export const listGrokModels = async () => {
  if (!(await checkCommandAvailable('grok'))) return [];
  try {
    return await readGrokModelsFromCaches();
  } catch {
    return [];
  }
};

// Claude Code caches its model picker catalog per account under
// <config dir>/cache/model-catalog. Models in the "main" section are the
// current lineup; of the older "overflow" section only the models listed
// here stay in the picker (Sonnet 5, Haiku 4.5 and the 4.x line are left out
// on purpose).
export const claudeModelCatalogDir = () =>
  path.join(
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    'cache',
    'model-catalog'
  );

export const claudeOverflowModelSlugs = new Set(['claude-opus-5-6', 'claude-fable-5', 'claude-opus-5']);

export const claudeModelsFromCatalog = (cacheFile) => {
  const rows = cacheFile?.catalog?.config?.models;
  const seen = new Set();
  const kept = (Array.isArray(rows) ? rows : []).filter((row) => {
    const slug = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!slug || seen.has(slug) || row.hidden === true) return false;
    if (row.section !== 'main' && !claudeOverflowModelSlugs.has(slug)) return false;
    seen.add(slug);
    return true;
  });
  // Main section first, each section in catalog order.
  const ordered = [
    ...kept.filter((row) => row.section === 'main'),
    ...kept.filter((row) => row.section !== 'main'),
  ];
  return ordered.map((row, index) => {
    const slug = row.id.trim();
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const reasoningEfforts = effortValues(row.runtime?.effort_levels);
    const defaultReasoningEffort = row.runtime?.default_effort;
    const description = normalizeModelDescription(row.description);
    return {
      id: `claude:${slug}`,
      providerId: 'claude',
      providerLabel: 'Claude',
      label: name ? (/^claude\b/i.test(name) ? name : `Claude ${name}`) : humanizeModelSlug(slug),
      slug,
      command: 'claude',
      ...(description ? { description } : {}),
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(typeof defaultReasoningEffort === 'string' && defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
    };
  });
};

let claudeModelsCatalogCache = { dir: null, stamp: null, at: 0, models: [] };

// Initialize the CLI's catalog without a user turn. A version check alone
// never refreshes it. Only do this on an explicit refresh, with no project,
// tools, session persistence or MCP servers.
let lastClaudeCatalogProbe = 0;
export const refreshClaudeCatalog = async (binary) => {
  const child = spawn(binary, [
    '--print', '--output-format', 'stream-json', '--input-format', 'stream-json',
    '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '',
  ], { cwd: os.tmpdir(), env: withLoginShellEnv(), stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  trackActiveProbeChild(child);
  await new Promise((resolve) => {
    const finish = () => { clearTimeout(close); clearTimeout(timeout); resolve(); };
    const close = setTimeout(() => child.stdin.end(), 2000);
    const timeout = setTimeout(() => { void terminateProcessGroup(child).then(finish, finish); }, 5000);
    child.once('close', finish);
    child.once('error', finish);
    child.stdin.on('error', () => {});
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'catalog', request: { subtype: 'initialize' } }) + '\n');
  });
};

export const listClaudeModels = async ({ fresh = false } = {}) => {
  const binary = await resolveCommandPath('claude');
  if (!binary) return [];
  try {
    const catalogDir = claudeModelCatalogDir();
    const files = (await fs.readdir(catalogDir).catch(() => [])).filter((name) => name.endsWith('.json')).sort();
    const stats = await Promise.all(
      files.map(async (name) => {
        try {
          const info = await fs.stat(path.join(catalogDir, name));
          return `${name}:${info.size}:${info.mtimeMs}`;
        } catch {
          return `${name}:missing`;
        }
      })
    );
    const stamp = stats.join('|');
    if (
      !fresh && claudeModelsCatalogCache.dir === catalogDir &&
      claudeModelsCatalogCache.stamp === stamp &&
      Date.now() - claudeModelsCatalogCache.at < 60_000
    ) {
      return claudeModelsCatalogCache.models;
    }
    let latest = null;
    const parsedFiles = await Promise.all(
      files.map((name) => readJsonFile(path.join(catalogDir, name)).catch(() => null))
    );
    for (const parsed of parsedFiles) {
      if (parsed && (!latest || (Number(parsed?.fetchedAt) || 0) > (Number(latest?.fetchedAt) || 0))) {
        latest = parsed;
      }
    }
    // A stale catalog replaces the entire fallback list, hiding new models.
    // Re-read it once after initialization, including newly created files.
    if (fresh && process.platform === 'linux' && !(Number(latest?.staleAt) > Date.now()) &&
        Date.now() - lastClaudeCatalogProbe > 60_000) {
      lastClaudeCatalogProbe = Date.now();
      await refreshClaudeCatalog(binary).catch(() => {});
      claudeModelsCatalogCache.stamp = null;
      return listClaudeModels();
    }
    const models = claudeModelsFromCatalog(latest);
    const result = models.length > 0 ? [...models, claudeCodeCliModel] : [];
    claudeModelsCatalogCache = { dir: catalogDir, stamp, at: Date.now(), models: result };
    return result;
  } catch {
    return [];
  }
};

export const openCodeModelFromCliRow = (slug, metadata = {}, index = 0) => {
  const cleanSlug = String(slug || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*$/i.test(cleanSlug)) return null;
  const slashIndex = cleanSlug.indexOf('/');
  const providerSlug = cleanSlug.slice(0, slashIndex);
  const modelSlug = cleanSlug.slice(slashIndex + 1);
  const modelLabel = humanizeModelSlug(modelSlug);
  const discoveredLabel = typeof metadata.name === 'string' ? metadata.name.trim() : '';
  const baseLabel = discoveredLabel || modelLabel;
  const label = cleanSlug === 'opencode/x-preview-f-free'
    ? '0x Alpha Free (Unlimited)'
    : providerSlug === 'opencode'
      ? baseLabel
      : `${baseLabel} (${humanizeModelSlug(providerSlug)})`;
  const reasoningVariants =
    metadata.variants && typeof metadata.variants === 'object'
      ? Object.keys(metadata.variants).filter(Boolean)
      : [];
  const description = normalizeModelDescription(metadata?.description);
  return {
    id: `opencode:${cleanSlug}`,
    providerId: 'opencode',
    providerLabel: 'OpenCode',
    label,
    slug: cleanSlug,
    command: 'opencode',
    ...(description ? { description } : {}),
    ...(reasoningVariants.length > 0 ? { reasoningVariants } : {}),
    ...(index < 9 ? { shortcut: `⌘${index + 1}` } : {}),
    favorite: cleanSlug === 'opencode/big-pickle',
  };
};

export const parseOpenCodeModelsOutput = (output) => {
  const text = String(output || '').replace(/\u001b\[[0-9;]*m/g, '');
  const matches = [...text.matchAll(/^([a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:/-]*)\s*$/gim)];
  const seen = new Set();
  const records = matches
    .map((match, index) => {
      const slug = match[1];
      if (seen.has(slug)) return null;
      seen.add(slug);
      const block = text
        .slice((match.index ?? 0) + match[0].length, matches[index + 1]?.index ?? text.length)
        .trim();
      let metadata = {};
      if (block.startsWith('{')) {
        try {
          metadata = JSON.parse(block);
        } catch {}
      }
      return {
        slug,
        metadata,
        index,
        releasedAt: Date.parse(metadata.release_date || '') || 0,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.releasedAt - a.releasedAt || a.index - b.index);
  return records
    .map((record, index) => openCodeModelFromCliRow(record.slug, record.metadata, index))
    .filter(Boolean);
};

export const listOpenCodeModels = async () => {
  const binary = await resolveCommandPath('opencode');
  if (!binary) return [];
  for (const args of [['models', '--verbose'], ['models']]) {
    try {
      const { stdout } = await execResolvedCli(binary, args, {
        timeout: 20000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      });
      const models = parseOpenCodeModelsOutput(stdout);
      if (models.length > 0) return models;
    } catch (error) {
      const models = parseOpenCodeModelsOutput(`${error?.stdout || ''}\n${error?.stderr || ''}`);
      if (models.length > 0) return models;
    }
  }
  return [];
};

// Replace a provider's static catalog block with its discovered models,
// keeping the block's position in the picker order.
export const spliceProviderModels = (models, providerId, replacements) => {
  if (replacements.length === 0) return models;
  const firstIndex = models.findIndex((model) => model.providerId === providerId);
  if (firstIndex === -1) return [...models, ...replacements];
  return [
    ...models.slice(0, firstIndex).filter((model) => model.providerId !== providerId),
    ...replacements,
    ...models.slice(firstIndex).filter((model) => model.providerId !== providerId),
  ];
};

// One live reader per provider. Codex, Grok, Claude and Muse parse the
// catalog their CLI already caches on disk (no spawn, no auth); Cursor, Kimi,
// Antigravity and OpenCode have to spawn their CLI; fx lists Durango's chat catalog. A
// reader returns [] when it cannot discover anything, which keeps that
// provider's previous block.
export const agentModelDiscoverers = {
  grok: listGrokModels,
  codex: listCodexModels,
  claude: listClaudeModels,
  kimi: listKimiModels,
  antigravity: listAntigravityModels,
  fx: listFxModels,
  muse: listMuseModels,
  cursor: listCursorAgentModels,
  opencode: listOpenCodeModels,
};

const providerCommands = {
  grok: 'grok',
  codex: 'codex',
  claude: 'claude',
  kimi: 'kimi',
  antigravity: 'agy',
  fx: 'fx',
  muse: 'muse',
  cursor: 'cursor-agent',
  opencode: 'opencode',
};

// Discovered blocks replace the static ones in place; providers without a
// block keep their static fallback.
export const buildAgentModels = (providerBlocks) =>
  Object.entries(providerBlocks).reduce(
    (models, [providerId, block]) => spliceProviderModels(models, providerId, block),
    agentModels
  );

export const discoverAgentModels = async (discoverers = agentModelDiscoverers, options = {}) => {
  // Finder-launched builds start with launchd's minimal PATH. The renderer can
  // request models as soon as its window loads, so do not let that first
  // request cache fallback catalogs before the interactive-shell PATH arrives.
  await shellPathSyncPromise;
  return Object.fromEntries(
    await Promise.all(
      Object.entries(discoverers).map(async ([providerId, discover]) => [
        providerId,
        await discover({
          ...options,
          previousModels: options.previousProviderModels?.[providerId],
        }).catch(() => []),
      ])
    )
  );
};

// Model catalog cache. Stale-while-revalidate: once any catalog exists (from
// this session or the on-disk copy of the last discovery), callers get it
// immediately and an expired one refreshes in the background, so neither a
// turn, a title generation nor a model switch ever waits on CLI probes. Only
// the very first launch (no disk cache yet) or an explicit fresh request
// waits for discovery. Listeners hear about every refresh that changes the
// list, so the renderer can pick it up.
export const AGENT_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
// Antigravity model discovery cold-boots `agy acp` and authenticates against
// Google's Cloud Code backend; keep background refreshes infrequent so idle
// dispatch/bot claim polls do not hammer Google's risk engine. Explicit
// `{ fresh: true }` refreshes (model picker refresh, sign-in/out, CLI update,
// unknown-model recovery) and `invalidateAgentModelsCache()` always bypass this.
export const ANTIGRAVITY_MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const ANTIGRAVITY_MODELS_EMPTY_RETRY_MS = 30 * 60 * 1000;
const AGENT_MODELS_DISK_CACHE_VERSION = 1;
let agentModelsCacheFile = null;
let activeAgentModelDiscoverers = agentModelDiscoverers;
let agentModelsDiskCacheLoad = Promise.resolve();
let agentModelsDiscoveryPromise = null;
let agentModelsDiscoveryIsFresh = false;
let discoveredProviderModels = {};
let discoveredProviderModelsAt = {};
let cachedAgentModels = null;
let cachedAgentModelsAt = 0;
let agentModelsCacheGeneration = 0;
const clearedProvidersSinceBoot = new Set();
const agentModelsListeners = new Set();
// CLI availability as of the last probe (persisted with the model cache), and
// whether this launch has probed yet; see listAgentModelsWithAvailability.
const lastKnownCommandAvailability = new Map();
let availabilityProbedOnce = false;

export const onAgentModelsChanged = (listener) => {
  agentModelsListeners.add(listener);
  return () => agentModelsListeners.delete(listener);
};

// Upgrade cached flat Antigravity rows (`gemini-4-neon-high`, …) written by
// earlier builds into grouped family entries immediately on load.
const normalizeCachedProviderBlock = (providerId, block) => {
  if (providerId !== 'antigravity') return block;
  if (block.some((model) => Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0)) {
    return block;
  }
  const grouped = groupAntigravityModelRows(
    block.map((model) => (model.description ? [model.slug, model.label, model.description] : [model.slug, model.label]))
  );
  return grouped.length < block.length ? grouped : block;
};

// Only well-formed rows for the provider survive a reload, and the spawn
// command always comes from this module rather than the file.
const sanitizeProviderBlocks = (providers) =>
  Object.fromEntries(
    Object.entries(providers && typeof providers === 'object' ? providers : {})
      .filter(([providerId, block]) => providerCommands[providerId] && Array.isArray(block))
      .map(([providerId, block]) => [
        providerId,
        normalizeCachedProviderBlock(
          providerId,
          block
            .filter(
              (model) =>
                model &&
                model.providerId === providerId &&
                typeof model.id === 'string' &&
                typeof model.slug === 'string' &&
                typeof model.label === 'string'
            )
            .map(({ description, ...model }) => {
              const cleanDescription = normalizeModelDescription(description);
              return {
                ...model,
                ...(cleanDescription ? { description: cleanDescription } : {}),
                command: providerCommands[providerId],
              };
            })
        ),
      ])
      .filter(([, block]) => block.length > 0)
  );

const loadAgentModelsDiskCache = async (filePath) => {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    // A discovery that finished first is newer than anything on disk.
    if (parsed?.version !== AGENT_MODELS_DISK_CACHE_VERSION || cachedAgentModels) return;
    const loadedProviders = sanitizeProviderBlocks(parsed.providers);
    // Older versions stored hard-pinned fx ordering and could omit the
    // adult-only rows entirely. Rebuild only that provider on upgrade.
    const staleFx = loadedProviders.fx && parsed.fxCatalogVersion !== 2;
    if (staleFx) delete loadedProviders.fx;
    for (const providerId of clearedProvidersSinceBoot) delete loadedProviders[providerId];
    discoveredProviderModels = loadedProviders;
    cachedAgentModels = buildAgentModels(discoveredProviderModels);
    cachedAgentModelsAt = Math.min(Number(parsed.savedAt) || 0, Date.now());
    const loadedProviderAt = {};
    const rawProviderSavedAt =
      parsed.providerSavedAt && typeof parsed.providerSavedAt === 'object' ? parsed.providerSavedAt : null;
    for (const providerId of Object.keys(providerCommands)) {
      if (clearedProvidersSinceBoot.has(providerId)) continue;
      const savedTs = Number(rawProviderSavedAt?.[providerId]);
      if (Number.isFinite(savedTs) && savedTs > 0) {
        loadedProviderAt[providerId] = Math.min(savedTs, Date.now());
      } else if (loadedProviders[providerId]?.length > 0 && cachedAgentModelsAt > 0) {
        loadedProviderAt[providerId] = cachedAgentModelsAt;
      }
    }
    // A recent write for another provider can leave a missing or expired
    // Codex catalog looking fresh for a full TTL after relaunch.
    if (!loadedProviders.codex?.length) delete loadedProviderAt.codex;
    cachedAgentModelsAt = Math.min(cachedAgentModelsAt, loadedProviderAt.codex ?? 0);
    if (staleFx) {
      delete loadedProviderAt.fx;
      cachedAgentModelsAt = 0;
    }
    discoveredProviderModelsAt = loadedProviderAt;
    const knownCommands = new Set(Object.values(providerCommands));
    for (const [command, available] of Object.entries(
      parsed.availability && typeof parsed.availability === 'object' ? parsed.availability : {}
    )) {
      if (knownCommands.has(command) && typeof available === 'boolean') {
        lastKnownCommandAvailability.set(command, available);
      }
    }
  } catch {}
};

let diskCacheWriteSeq = 0;
let diskCacheWriteQueue = Promise.resolve();

const saveAgentModelsDiskCache = (providers) => {
  if (!agentModelsCacheFile) return Promise.resolve();
  const targetFile = agentModelsCacheFile;
  const payload = JSON.stringify({
    version: AGENT_MODELS_DISK_CACHE_VERSION,
    fxCatalogVersion: 2,
    savedAt: Date.now(),
    providers,
    providerSavedAt: discoveredProviderModelsAt,
    availability: Object.fromEntries(lastKnownCommandAvailability),
  });
  const write = diskCacheWriteQueue.then(async () => {
    const tempPath = `${targetFile}.${process.pid}.${++diskCacheWriteSeq}.tmp`;
    try {
      await fs.writeFile(tempPath, payload);
      await fs.rename(tempPath, targetFile);
    } catch {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  });
  diskCacheWriteQueue = write.catch(() => {});
  return write;
};

// Called once at startup with a path under userData. Tests swap in fake
// discoverers so no provider CLI is spawned.
export const configureAgentModelsCache = (filePath, { discoverers = agentModelDiscoverers } = {}) => {
  agentModelsCacheFile = filePath;
  activeAgentModelDiscoverers = discoverers;
  agentModelsDiskCacheLoad = loadAgentModelsDiskCache(filePath);
  return agentModelsDiskCacheLoad;
};

// Marks the catalog stale (after a CLI update or sign-in) without dropping
// it: the next request still answers from it while a fresh discovery runs,
// and a discovery already in flight is not committed.
export const invalidateAgentModelsCache = () => {
  claudeModelsCatalogCache = { dir: null, stamp: null, at: 0, models: [] };
  agentModelsCacheGeneration += 1;
  agentModelsDiscoveryPromise = null;
  agentModelsDiscoveryIsFresh = false;
  cachedAgentModelsAt = 0;
  discoveredProviderModelsAt = {};
};

// Drops a provider's persisted and in-memory discovered catalog (e.g. after
// logout or account switch) so stale models from the previous account revert
// immediately to the static fallback and never survive a restart.
export const clearDiscoveredProviderModels = (providerIds) => {
  const ids = (Array.isArray(providerIds) ? providerIds : [providerIds]).filter(
    (id) => typeof id === 'string' && id
  );
  if (ids.length === 0) return;
  agentModelsCacheGeneration += 1;
  agentModelsDiscoveryPromise = null;
  agentModelsDiscoveryIsFresh = false;
  cachedAgentModelsAt = 0;
  let removedAny = false;
  for (const providerId of ids) {
    clearedProvidersSinceBoot.add(providerId);
    delete discoveredProviderModelsAt[providerId];
    if (providerId in discoveredProviderModels) {
      delete discoveredProviderModels[providerId];
      removedAny = true;
    }
  }
  const nextModels = buildAgentModels(discoveredProviderModels);
  const changed = !cachedAgentModels || JSON.stringify(nextModels) !== JSON.stringify(cachedAgentModels);
  cachedAgentModels = nextModels;
  if (removedAny || changed) {
    void saveAgentModelsDiskCache(discoveredProviderModels);
    for (const listener of agentModelsListeners) {
      try {
        listener(nextModels);
      } catch {}
    }
  }
};

const providerBackgroundRefreshTtlMs = (providerId, hasDiscovered) => {
  if (providerId === 'antigravity') {
    return hasDiscovered ? ANTIGRAVITY_MODELS_CACHE_TTL_MS : ANTIGRAVITY_MODELS_EMPTY_RETRY_MS;
  }
  return AGENT_MODELS_CACHE_TTL_MS;
};

const selectDueDiscoverers = (discoverers, { fresh = false, now = Date.now() } = {}) => {
  if (fresh) return discoverers;
  return Object.fromEntries(
    Object.entries(discoverers).filter(([providerId]) => {
      const lastAt = Number(discoveredProviderModelsAt[providerId]) || 0;
      if (lastAt <= 0) return true;
      const hasDiscovered = Array.isArray(discoveredProviderModels[providerId]) && discoveredProviderModels[providerId].length > 0;
      return now - lastAt >= providerBackgroundRefreshTtlMs(providerId, hasDiscovered);
    })
  );
};

const refreshAgentModels = ({ fresh = false } = {}) => {
  if (agentModelsDiscoveryPromise) {
    // Non-fresh callers share any in-flight discovery; fresh callers only share
    // an already-running `fresh: true` discovery (e.g. main-process auth refresh
    // + renderer `agent:listModels({ force: true })`). A `fresh: true` request
    // must supersede a `fresh: false` discovery because providers like Codex
    // can otherwise answer from disk without checking the live catalog.
    if (!fresh || agentModelsDiscoveryIsFresh) return agentModelsDiscoveryPromise;
    agentModelsCacheGeneration += 1;
    agentModelsDiscoveryPromise = null;
    agentModelsDiscoveryIsFresh = false;
  }
  const cacheGeneration = agentModelsCacheGeneration;
  const dueDiscoverers = selectDueDiscoverers(activeAgentModelDiscoverers, { fresh });
  const queriedProviders = Object.keys(dueDiscoverers);
  const discovery = discoverAgentModels(dueDiscoverers, {
    fresh,
    previousProviderModels: discoveredProviderModels,
  }).then((blocks) => {
    const providers = { ...discoveredProviderModels };
    for (const [providerId, block] of Object.entries(blocks)) {
      if (block.length > 0) providers[providerId] = block;
    }
    const models = buildAgentModels(providers);
    if (cacheGeneration !== agentModelsCacheGeneration) return models;
    const now = Date.now();
    const changed = !cachedAgentModels || JSON.stringify(models) !== JSON.stringify(cachedAgentModels);
    const updatedSlowProvider = queriedProviders.includes('antigravity');
    discoveredProviderModels = providers;
    for (const providerId of queriedProviders) {
      discoveredProviderModelsAt[providerId] = now;
    }
    cachedAgentModels = models;
    cachedAgentModelsAt = now;
    if (changed || updatedSlowProvider) {
      void saveAgentModelsDiskCache(providers);
    }
    if (changed) {
      for (const listener of agentModelsListeners) {
        try {
          listener(models);
        } catch {}
      }
    }
    return models;
  });
  const sharedDiscovery = discovery.finally(() => {
    if (agentModelsDiscoveryPromise === sharedDiscovery) {
      agentModelsDiscoveryPromise = null;
      agentModelsDiscoveryIsFresh = false;
    }
  });
  agentModelsDiscoveryPromise = sharedDiscovery;
  agentModelsDiscoveryIsFresh = Boolean(fresh);
  return sharedDiscovery;
};

export const getAgentModels = async ({ fresh = false } = {}) => {
  await agentModelsDiskCacheLoad;
  if (cachedAgentModels && !fresh) {
    if (Date.now() - cachedAgentModelsAt >= AGENT_MODELS_CACHE_TTL_MS) {
      refreshAgentModels().catch(() => {});
    }
    return cachedAgentModels;
  }
  return refreshAgentModels({ fresh });
};

const probeCommandAvailability = async (commands) => {
  const availability = new Map(
    await Promise.all(commands.map(async (command) => [command, await checkCommandAvailable(command)]))
  );
  const changed = [...availability].some(([command, available]) => lastKnownCommandAvailability.get(command) !== available);
  for (const [command, available] of availability) lastKnownCommandAvailability.set(command, available);
  // Saved alongside a discovered catalog only, never as a catalog of its own.
  if (changed && Object.keys(discoveredProviderModels).length > 0) {
    void saveAgentModelsDiskCache(discoveredProviderModels);
  }
  return { availability, changed };
};

// Shared by the agent:listModels IPC and the remote-control `models` request.
// Availability is probed once per provider CLI (not per model), and the
// internal `command` field never leaves the main process. Probing waits for
// the login shell's PATH and spawns a shell per CLI, so a plain request at
// startup answers from the last launch's availability (saved with the model
// cache) and probes in the background, telling windows to refetch if a CLI
// appeared or went away.
export const listAgentModelsWithAvailability = async ({ fresh = false } = {}) => {
  const models = await getAgentModels({ fresh });
  const uniqueCommands = [...new Set(models.map((model) => model.command).filter(Boolean))];
  let availability;
  if (!fresh && !availabilityProbedOnce && uniqueCommands.every((command) => lastKnownCommandAvailability.has(command))) {
    availability = new Map(uniqueCommands.map((command) => [command, lastKnownCommandAvailability.get(command)]));
    availabilityProbedOnce = true;
    void probeCommandAvailability(uniqueCommands)
      .then(({ changed }) => {
        if (!changed) return;
        for (const listener of agentModelsListeners) {
          try {
            listener(cachedAgentModels);
          } catch {}
        }
      })
      .catch(() => {});
  } else {
    availabilityProbedOnce = true;
    const probe = await probeCommandAvailability(uniqueCommands);
    availability = probe.availability;
  }

  return models.map(({ command, ...model }) => {
    const supportsUtilityOneShot = isUtilityOneShotModelAllowed(model);
    // Models without a CLI command require no PATH probe.
    if (!command) return { ...model, available: true, supportsUtilityOneShot };
    const available = availability.get(command) === true;
    return {
      ...model,
      available,
      supportsUtilityOneShot,
      ...(available ? {} : { unavailableReason: `Install or authenticate ${command} on PATH.` }),
    };
  });
};

export const claudeEffortForCli = (reasoningEffort = defaultClaudeReasoningEffort) => {
  if (reasoningEffort === 'ultracode') return 'xhigh';
  if (reasoningEffort === 'ultrathink') return defaultClaudeReasoningEffort;
  return reasoningEffort;
};

export const claudeModelArgForContextWindow = (modelArg, contextWindow = defaultClaudeContextWindow) => {
  if (contextWindow !== '1m' || !claudeOneMillionContextModels.has(modelArg)) return modelArg;
  return `${modelArg}[1m]`;
};

// Tokenize a user-provided flags string, respecting single/double quotes.
export const parseExtraArgs = (value) => {
  const text = String(value || '').trim();
  if (!text) return [];
  const args = [];
  const tokenPattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = tokenPattern.exec(text))) {
    args.push(match[1] ?? match[2] ?? match[3]);
  }
  return args;
};

// Browser control runs through npx rather than Orion's bundled node_modules,
// so keep the reviewed MCP release explicit. Never use @latest here: that
// would let a published Orion build silently execute different third-party
// code on a later run.
export const chromeDevtoolsMcpPackage = 'chrome-devtools-mcp@1.6.0';
