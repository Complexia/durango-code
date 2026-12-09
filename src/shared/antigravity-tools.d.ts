export type UnwrappedAntigravityMcpCall = {
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown> | null;
  label: string;
  summary: string;
};

export function formatMcpToolLabel(serverName?: string | null, toolName?: string | null): string;

export function summarizeMcpArguments(args: unknown, maxLength?: number): string;

export function looksLikeJsonPayload(text?: string | null): boolean;

export function unwrapAntigravityMcpCall(options?: {
  toolName?: string | null;
  rawInput?: unknown;
  meta?: unknown;
}): UnwrappedAntigravityMcpCall | null;

export function parseLegacyAntigravityMcpInput(
  inputText?: string | null,
  options?: { allowPartial?: boolean }
): UnwrappedAntigravityMcpCall | null;

export function meaningfulCommandLine(commandText?: string | null): string;

export function extractCommandFromJsonInput(
  inputText?: string | null
): { command: string; summary: string } | null;

export function summarizeAntigravityMetaTool(toolName?: string | null, rawInput?: unknown): string;
