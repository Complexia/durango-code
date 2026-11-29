import type { AgentActivity } from './store';

export type BackgroundSubagentReport = {
  spawnId: string;
  childThreadId: string;
  title: string;
  model: string;
  ok: boolean;
  result: string;
  stopped?: boolean;
  childMessageCount?: number;
};

export type SubagentReportRef = {
  spawnId: string;
  childThreadId: string;
  title: string;
  model: string;
  ok: boolean;
  childMessageCount?: number;
};

export type InitialAgentActivity = {
  key?: string;
  type: 'tool';
  kind?: 'task';
  title: string;
  output?: string;
  status: 'done' | 'error';
};

export const SUBAGENT_REPORT_ACTIVITY_PREFIX: string;
export const SUBAGENT_REPORT_OUTPUT_LIMIT: number;

export function describeSubagentReport(entry: Pick<BackgroundSubagentReport, 'title' | 'model'>): string;
export function subagentReportBlock(entry: Pick<BackgroundSubagentReport, 'title' | 'model' | 'ok' | 'stopped' | 'result'>): string;
export function subagentReportsMessage(entries: Array<Pick<BackgroundSubagentReport, 'title' | 'model' | 'ok' | 'stopped' | 'result'>>): string;
export function toSubagentReportRef(entry: Pick<BackgroundSubagentReport, 'spawnId' | 'childThreadId' | 'title' | 'model' | 'ok' | 'childMessageCount'>): SubagentReportRef;
export function subagentReportActivity(entry: Pick<BackgroundSubagentReport, 'spawnId' | 'title' | 'model' | 'ok' | 'result'>): InitialAgentActivity;
export function subagentReportActivities(entries: Array<Pick<BackgroundSubagentReport, 'spawnId' | 'title' | 'model' | 'ok' | 'result'>>): InitialAgentActivity[];
export function isSubagentReportActivity(activity: Pick<AgentActivity, 'key'> | null | undefined): boolean;
export function sanitizeInitialActivities(rawList: unknown): InitialAgentActivity[];
export function isLegacySubagentReportText(text: unknown): boolean;
export function legacySubagentReportActivity(id: string, text: string): InitialAgentActivity;
export function formatSubagentReportContext(activities: AgentActivity[] | undefined): string;
