import type { CompanionModel } from '../../shared/companion';
import { companionInstructions } from './context';

type Input = { prompt: string; jpeg?: string };
type Progress = (partial: { text: string }) => void;
export type Result = { ok: boolean; text?: string; errorCode?: string; isQuota?: boolean; isAuthOrUnavailable?: boolean };
export type LocalRunner = (options: {
  provider: CompanionModel['provider'];
  modelId: CompanionModel['id'];
  messages: { role: string; content: string }[];
  signal: AbortSignal;
  input: Promise<Input | null>;
  onProgress: Progress;
}) => Promise<Result>;

// Each process handles exactly one prompt. During a live session we can
// overlap startup and subscription checks with listening. An idle process
// never receives observations or starts an inference turn.
export function prepareTurn(model: CompanionModel, run: LocalRunner) {
  const controller = new AbortController();
  let publish: Progress | undefined;
  let release!: (input: Input | null) => void;
  const input = new Promise<Input | null>((resolve) => { release = resolve; });
  const result = run({
    provider: model.provider, modelId: model.id, input,
    messages: [{ role: 'system', content: companionInstructions }],
    signal: controller.signal, onProgress: (partial) => publish?.(partial),
  }).catch((): Result => ({ ok: false }));
  return {
    result,
    abort() {
      publish = undefined;
      controller.abort();
      release(null);
    },
    submit(value: Input, onProgress: Progress) {
      publish = onProgress;
      release(value);
      return result;
    },
  };
}
