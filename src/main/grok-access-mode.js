export const grokSessionModeForAccessMode = (accessMode) => {
  if (accessMode === 'read-only' || accessMode === 'workspace-write') return 'default';
  return null;
};

// Both read-only and workspace-write run with `--permission-mode default` so
// Grok routes every mutating tool call through ACP `session/request_permission`.
// Using `acceptEdits` would let the CLI auto-approve edits before Durango Code's
// workspace-boundary and symlink checks run.
export const grokPermissionModeForAccessMode = (accessMode) => {
  if (accessMode === 'read-only' || accessMode === 'workspace-write') return 'default';
  return null;
};
