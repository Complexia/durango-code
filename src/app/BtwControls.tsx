import React, { useState } from 'react';
import { ArrowUp, ArrowUpRight } from 'lucide-react';

export type ContinueBtw = (threadId: string, exchangeId: string, question?: string) => Promise<boolean>;

export const BtwControls = ({ threadId, exchangeId, onContinue, canBranch, running }: {
  threadId: string;
  exchangeId: string;
  onContinue: ContinueBtw;
  canBranch: boolean;
  running: boolean;
}) => {
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const question = draft.trim();
  const busy = pending || running;
  const submit = async (branch: boolean) => {
    if (busy || (branch ? !canBranch : !question)) return;
    setPending(true);
    try {
      const ok = await onContinue(threadId, exchangeId, branch ? undefined : question);
      if (ok && !branch) setDraft('');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="btw-controls">
      <div className="btw-reply">
        <textarea
          rows={1}
          value={draft}
          readOnly={pending}
          onChange={event => setDraft(event.target.value)}
          aria-label="Reply to this BTW"
          placeholder="Ask a follow-up…"
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit(false);
            }
          }}
        />
        <button type="button" disabled={busy || !question} onClick={() => void submit(false)}
          aria-label="Send follow-up" title="Send follow-up (Enter)">
          <ArrowUp size={15} strokeWidth={2.4} />
        </button>
      </div>
      {canBranch && (
        <button type="button" className="btw-branch" disabled={busy} onClick={() => void submit(true)}>
          Continue in new thread <ArrowUpRight size={14} />
        </button>
      )}
    </div>
  );
};
