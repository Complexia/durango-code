// Only the local subscription variants are selectable. No gateway aliases.
export const companionModels = [
  { id: 'codex:gpt-6-luna', provider: 'codex', label: 'GPT-6 Luna', client: 'Codex' },
  { id: 'claude:claude-haiku-5-5', provider: 'claude', label: 'Claude Haiku 5.5', client: 'Claude Code' },
  { id: 'antigravity:gemini-helium', provider: 'antigravity', label: 'Gemini Helium', client: 'Antigravity' },
] as const;
export type CompanionModel = (typeof companionModels)[number];
export type CompanionSettings = {
  model: CompanionModel['id'];
  screen: boolean;
  audio: boolean;
  mic: boolean;
  proactive: boolean;
  hideFromCapture: boolean;
};

const retiredCompanionModels: Record<string, CompanionModel['id']> = {
  'antigravity:gemini-4-hydrogen': 'antigravity:gemini-helium',
};

export const companionSettings = (raw?: Partial<CompanionSettings> | null): CompanionSettings => {
  const requested = typeof raw?.model === 'string' ? (retiredCompanionModels[raw.model] ?? raw.model) : undefined;
  return {
    model: companionModels.find((model) => model.id === requested)?.id ?? companionModels[0].id,
    screen: raw?.screen !== false,
    audio: raw?.audio !== false,
    mic: raw?.mic === true,
    proactive: raw?.proactive !== false,
    hideFromCapture: raw?.hideFromCapture !== false,
  };
};

export type CompanionSource = { id: string; name: string; kind: 'display' | 'window' };
export type CompanionStatus = {
  visible: boolean;
  shortcut: boolean;
  assistShortcut: boolean;
  phase: 'off' | 'starting' | 'live' | 'paused';
  hideFromCapture: boolean;
};
export type CompanionLine = { source: 'system' | 'mic'; at: number; text: string; final: boolean };
export type CompanionAnswer = { id: number; kind: 'ask' | 'suggestion' | 'assist'; question: string; text: string };
export type CompanionState = CompanionStatus & {
  generation: number;
  settings: CompanionSettings;
  source: CompanionSource;
  elapsed: number;
  startedAt: number | null;
  preparing: string;
  error: string | null;
  permission: 'screen' | 'microphone' | null;
  hasFrame: boolean;
  transcript: CompanionLine[];
  answers: CompanionAnswer[];
  pending: CompanionAnswer | null;
  suggestion: number | null;
  collapsed: boolean;
  speechSupported: boolean;
};

export type CompanionCommand = 'start' | 'stop' | 'pause' | 'cancel' | 'clear' | 'dismiss' | 'collapse' | 'expand' | 'hide' | 'assist';
export type CompanionAction =
  | { type: CompanionCommand }
  | { type: 'permission'; name: 'screen' | 'microphone' }
  | { type: 'settings'; value: Partial<CompanionSettings> }
  | { type: 'source'; id: string }
  | { type: 'ask'; question: string }
  | { type: 'copy'; id: number };

export type CompanionLayout =
  | { type: 'size'; width: number; height: number }
  | { type: 'ignore'; value: boolean }
  | { type: 'dragStart' | 'dragMove' | 'dragEnd' };

export type CompanionBridge = {
  action: (action: CompanionAction) => void;
  layout: (layout: CompanionLayout) => void;
  get: () => Promise<CompanionState>;
  sources: () => Promise<CompanionSource[]>;
  onState: (callback: (state: CompanionState) => void) => () => void;
  onFocus: (callback: () => void) => () => void;
};
