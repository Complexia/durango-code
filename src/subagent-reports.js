// Shared formatting, validation, and recovery helpers for uncollected
// background subagent reports (src/main/background-subagents.js). Plain JS so
// main, the renderer, and node test scripts can all import it without Electron
// dependencies.

export const SUBAGENT_REPORT_ACTIVITY_PREFIX = 'subagent-report:';
export const SUBAGENT_REPORT_OUTPUT_LIMIT = 4000;
const MAX_INITIAL_ACTIVITIES = 64;
const MAX_INITIAL_KEY_LENGTH = 200;
const MAX_INITIAL_TITLE_LENGTH = 500;
const MAX_INITIAL_OUTPUT_LENGTH = SUBAGENT_REPORT_OUTPUT_LIMIT + 200;
const LEGACY_SUBAGENT_REPORT_RE = /^Your background subagents? (?:has|have) finished\. Reports?:\n\n### /;

const clampReportOutput = (text, limit = SUBAGENT_REPORT_OUTPUT_LIMIT) => {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed.length <= limit) return trimmed;
  const dropped = trimmed.length - limit;
  const half = Math.floor(limit / 2);
  return `${trimmed.slice(0, half)}\n…(${dropped.toLocaleString()} characters hidden)…\n${trimmed.slice(-half)}`;
};

export const describeSubagentReport = (entry) =>
  `"${entry.title || 'Subagent'}"${entry.model ? ` (${entry.model})` : ''}`;

export const subagentReportBlock = (entry) =>
  `### ${describeSubagentReport(entry)}${entry.stopped ? ' — stopped' : entry.ok ? '' : ' — failed'}\n\n${entry.result}`;

export const subagentReportsMessage = (entries) =>
  `Your background subagent${entries.length === 1 ? ' has' : 's have'} finished. ` +
  `Report${entries.length === 1 ? '' : 's'}:\n\n${entries.map(subagentReportBlock).join('\n\n')}`;

/** Compact persisted reference stored on the continuation agent-run message. */
export const toSubagentReportRef = (entry) => ({
  spawnId: String(entry.spawnId ?? ''),
  childThreadId: String(entry.childThreadId ?? ''),
  title: String(entry.title || 'Subagent'),
  model: String(entry.model ?? ''),
  ok: entry.ok === true,
  ...(typeof entry.childMessageCount === 'number' && Number.isInteger(entry.childMessageCount) && entry.childMessageCount >= 0
    ? { childMessageCount: entry.childMessageCount }
    : {}),
});

/**
 * Work-log activity for a background subagent report received by a driver
 * thread. Lives inside the continuation agent-run's collapsible steps rather
 * than as a user message in the main chat area.
 */
export const subagentReportActivity = (entry) => {
  const title = entry.title || 'Subagent';
  const model = entry.model ? ` (${entry.model})` : '';
  const output = clampReportOutput(entry.result);
  return {
    key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}${entry.spawnId}`,
    type: 'tool',
    kind: 'task',
    title: entry.ok ? `Subagent report · ${title}${model}` : `Subagent failed · ${title}${model}`,
    ...(output ? { output } : {}),
    status: entry.ok ? 'done' : 'error',
  };
};

export const subagentReportActivities = (entries) => entries.map(subagentReportActivity);

/**
 * Matches only keyed subagent-report work-log rows (never arbitrary tool rows
 * whose display title happens to look similar).
 */
export const isSubagentReportActivity = (activity) =>
  Boolean(
    activity &&
      typeof activity === 'object' &&
      typeof activity.key === 'string' &&
      activity.key.startsWith(SUBAGENT_REPORT_ACTIVITY_PREFIX)
  );

/** Narrow runtime validation for initialActivities passed over IPC to agent:runTurn. */
export const sanitizeInitialActivities = (rawList) => {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const valid = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.title !== 'string' || !raw.title.trim()) continue;
    const type = raw.type === 'tool' ? 'tool' : null;
    const status = raw.status === 'done' || raw.status === 'error' ? raw.status : null;
    if (!type || !status) continue;
    const key = typeof raw.key === 'string' && raw.key.trim() ? raw.key.slice(0, MAX_INITIAL_KEY_LENGTH) : undefined;
    const kind = raw.kind === 'task' ? 'task' : undefined;
    const output =
      typeof raw.output === 'string' && raw.output.trim()
        ? raw.output.slice(0, MAX_INITIAL_OUTPUT_LENGTH)
        : undefined;
    valid.push({
      ...(key ? { key } : {}),
      type,
      ...(kind ? { kind } : {}),
      title: raw.title.slice(0, MAX_INITIAL_TITLE_LENGTH),
      ...(output ? { output } : {}),
      status,
    });
  }
  if (valid.length <= MAX_INITIAL_ACTIVITIES) return valid;
  // Never silently drop entries past the IPC cap: coalesce the tail into one
  // summary row so every report in the batch stays visible in the work log.
  const kept = valid.slice(0, MAX_INITIAL_ACTIVITIES - 1);
  const overflow = valid.slice(MAX_INITIAL_ACTIVITIES - 1);
  const anyError = overflow.some((entry) => entry.status === 'error');
  const summaryLines = overflow.map((entry) => `- ${entry.title}`).join('\n');
  kept.push({
    key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}overflow`,
    type: 'tool',
    kind: 'task',
    title: `Subagent reports · +${overflow.length} more`,
    output: clampReportOutput(summaryLines),
    status: anyError ? 'error' : 'done',
  });
  return kept;
};

/** Detects a subagent report persisted in thread.queuedMessages before this upgrade. */
export const isLegacySubagentReportText = (text) =>
  typeof text === 'string' && LEGACY_SUBAGENT_REPORT_RE.test(text);

export const legacySubagentReportActivity = (id, text) => ({
  key: `${SUBAGENT_REPORT_ACTIVITY_PREFIX}legacy-${id}`,
  type: 'tool',
  kind: 'task',
  title: 'Subagent report · Background subagent',
  ...(clampReportOutput(text) ? { output: clampReportOutput(text) } : {}),
  status: 'done',
});

/**
 * Formats subagent-report work-log rows from an agent-run message so a fresh
 * provider session (Antigravity session-broken recovery or edit replay) keeps
 * reports that arrived without a preceding user message.
 */
export const formatSubagentReportContext = (activities) => {
  if (!Array.isArray(activities) || activities.length === 0) return '';
  const blocks = [];
  for (const activity of activities) {
    if (!isSubagentReportActivity(activity)) continue;
    const heading = typeof activity.title === 'string' ? activity.title.trim() : 'Subagent report';
    const body = typeof activity.output === 'string' ? activity.output.trim() : '';
    blocks.push(body ? `[${heading}]\n${body}` : `[${heading}]`);
  }
  return blocks.join('\n\n');
};
