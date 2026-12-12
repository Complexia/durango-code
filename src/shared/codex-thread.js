// Only the local Codex session ID is accepted, never a Durango thread ID,
// prompt, workspace path, URL, or transcript.
export const codexThreadUrl = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? `codex://threads/${id}`
    : null;

export const localCodexSessionId = (thread) => {
  if (!thread || thread.remote || thread.status === 'running') return null;
  const id = thread.agentSessionIds?.codex;
  return codexThreadUrl(id) ? id : null;
};
