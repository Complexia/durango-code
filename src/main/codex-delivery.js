import { withCodexClient } from './codex-mcp-runtime.js';

// A client message ID is a receipt, not an idempotency key. Neither an
// empty page nor a timeout proves it is safe to submit the message again.
export const codexDeliveryError = async ({ threadId, clientUserMessageId }, request) => {
  if (threadId && clientUserMessageId && request) {
    try {
      const page = await request('thread/turns/list', {
        threadId, sortDirection: 'desc', limit: 1, itemsView: 'summary', deferImages: true,
      });
      const turn = page?.data?.[0];
      if (turn?.items?.some(item => item.type === 'userMessage' && item.clientId === clientUserMessageId)) {
        const status = turn.status === 'completed' ? 'completed the turn'
          : turn.status === 'inProgress' ? 'may still be working' : 'recorded your message';
        return `Codex received your message and ${status}. Durango did not receive the response. Check the conversation before sending again.`;
      }
    } catch {
      // History is unavailable on older servers and during process loss.
    }
  }
  return 'Codex could not confirm delivery. The request may have started. Check the conversation before sending again.';
};

// Only inspect an already-running shared server. In particular, never resume
// a thread, acquire its writer or launch a replacement just to look for a receipt.
export const checkDisconnectedCodexTurn = async (manager, endpoint, delivery, version) => {
  let lease;
  try {
    if (delivery.clientUserMessageId && endpoint && manager.snapshot().endpoint === endpoint) {
      lease = await manager.acquire();
      if (lease.persistent && lease.endpoint === endpoint) {
        return await withCodexClient(lease, { version, requestMs: 1500 },
          ({ request }) => codexDeliveryError(delivery, request));
      }
    }
  } catch {
    // A server can exit between the original socket closing and this read.
  } finally {
    lease?.release();
  }
  return codexDeliveryError(delivery);
};
