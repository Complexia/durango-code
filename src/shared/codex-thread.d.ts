import type { Thread } from '../store/types';

export function codexThreadUrl(id: unknown): string | null;
export function localCodexSessionId(thread: Pick<Thread, 'remote' | 'status' | 'agentSessionIds'> | null | undefined): string | null;
