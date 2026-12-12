import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Pause, Play, RotateCw } from 'lucide-react';
import { findThread, useOrionStore, type QueuedMessage } from '../store';

// Read the current queue on click. Dispatch and remote receipts can both
// change its head between render and the user picking an action.
export function FollowUpControls({ threadId, queued, index, paused, queue }: {
  threadId: string;
  queued: QueuedMessage;
  index: number;
  paused: boolean;
  queue: QueuedMessage[];
}) {
  const [confirm, setConfirm] = useState(false);
  const act = (action: 'pause' | 'retry' | 'up' | 'down') => {
    const state = useOrionStore.getState();
    const thread = findThread(state.threads, threadId);
    const items = [...(thread?.queuedMessages ?? [])];
    const at = items.findIndex((item) => item.id === queued.id);
    if (!thread || at === -1) return;
    if (action === 'pause') {
      state.updateThread(threadId, { queuePaused: !thread.queuePaused });
    } else if (action === 'retry') {
      if (!items[at].deliveryUnconfirmed) return;
      if (state.transcripts[threadId]?.messages.some((msg) => msg.steerClientId === queued.id)) {
        state.removeQueuedThreadMessage(threadId, queued.id);
        return;
      }
      items[at] = { ...items[at], deliveryUnconfirmed: false };
      state.updateThread(threadId, { queuedMessages: items });
    } else {
      const to = action === 'up' ? at - 1 : at + 1;
      if (!items[to] || items[to].deliveryUnconfirmed || items[to].continuation) return;
      [items[at], items[to]] = [items[to], items[at]];
      state.updateThread(threadId, { queuedMessages: items });
    }
  };
  if (queued.deliveryUnconfirmed) {
    return (
      <>
        <span className="queued-message-badge">Delivery unconfirmed</span>
        {confirm ? (
          <>
            <span className="text-xs">This could send twice.</span>
            <button type="button" className="queued-message-action" onClick={() => act('retry')}>Send again</button>
            <button type="button" className="queued-message-action" onClick={() => setConfirm(false)}>Cancel</button>
          </>
        ) : (
          <button type="button" className="queued-message-action" onClick={() => setConfirm(true)}>
            <RotateCw size={11} /> Retry
          </button>
        )}
      </>
    );
  }
  return (
    <>
      <span className="queued-message-badge">{paused ? 'Paused' : 'Queued'}</span>
      {index === 0 && (
        <button type="button" className="queued-message-action" onClick={() => act('pause')}>
          {paused ? <><Play size={11} /> Resume queue</> : <><Pause size={11} /> Pause queue</>}
        </button>
      )}
      {!queued.continuation && queue.length > 1 && (['up', 'down'] as const).map((direction) => {
        const neighbor = queue[index + (direction === 'up' ? -1 : 1)];
        return (
          <button key={direction} type="button" className="queued-message-action"
            title={`Move queued message ${direction}`} aria-label={`Move queued message ${direction}`}
            disabled={!neighbor || neighbor.deliveryUnconfirmed || neighbor.continuation}
            onClick={() => act(direction)}>
            {direction === 'up' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        );
      })}
    </>
  );
}
