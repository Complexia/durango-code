// Durango owns editing and dispatch until preflight has finished. queue/add
// can *immediately* start a turn, so handing off a draft earlier would let it
// run after Stop or before the right MCP configuration and access mode exist.
export const codexQueueHandoff = async ({
  params, request, stopped, accepted, hasStarted, onPending, onSettled,
}) => {
  const { threadId, clientUserMessageId, input, model, effort, serviceTier } = params;
  const cancelled = { error: { message: 'Codex turn cancelled.' } };
  const unconfirmed = { error: { message: 'Codex could not confirm the queued message. Check the conversation before sending again.' } };
  const list = await request('thread/queue/list', { threadId, limit: 1 }, 1500);
  if (stopped()) return cancelled;
  // Return null only when it is safe to use the normal turn/start path.
  if (!Array.isArray(list.result?.data)) return null;
  if (list.result.data.length || list.result.nextCursor) {
    return { error: { message: 'Codex already has queued work in this thread. Finish or remove it in Codex before retrying.' } };
  }
  const settings = await request('thread/settings/update', { threadId, model, effort, serviceTier }, 1500);
  if (stopped()) return cancelled;
  if (settings.error) return null;

  // Disable transport-level replay before the write. A timeout here may mean
  // the server has already consumed the queued item.
  accepted();
  const pending = new Promise((resolve) => onPending(resolve));
  const result = await request('thread/queue/add', { threadId, clientUserMessageId, input }, 5000);
  const submissionId = result.result?.queuedSubmission?.id;
  if (result.error && !result.uncertain && !hasStarted()) {
    onSettled();
    // Older builds may have only the read side of the queue API.
    if (result.error.code === -32601 ||
        (result.error.code === -32600 && /unknown variant/i.test(result.error.message))) return null;
    return result;
  }

  if (!stopped() && !hasStarted() && submissionId) {
    let timer;
    await Promise.race([pending, new Promise((resolve) => {
      timer = setTimeout(resolve, 1200);
      timer.unref?.();
    })]);
    clearTimeout(timer);
  }
  if (hasStarted()) {
    onSettled();
    return result.error ? { result: {} } : result;
  }

  // A paused queue or an old server may have accepted but not consumed the
  // submission. Delete only our entry before falling back to an explicit
  // start. A miss can mean the server won the race; never submit it twice.
  let id = submissionId;
  if (!id) {
    const current = await request('thread/queue/list', { threadId }, 500);
    id = current.result?.data?.find((item) => item.clientUserMessageId === clientUserMessageId)?.id;
  }
  if (id) {
    const removed = await request('thread/queue/delete', { threadId, queuedSubmissionId: id }, 750);
    if (removed.result?.deleted && !hasStarted()) {
      onSettled();
      return stopped() ? cancelled : null;
    }
  }
  onSettled();
  return hasStarted() ? { result: {} } : unconfirmed;
};
