import { companionModels, companionSettings } from '../../shared/companion';
import type {
  CompanionAnswer, CompanionLine, CompanionSettings, CompanionSource, CompanionStatus,
} from '../../shared/companion';
import { buildCompanionPrompt, followUp, meetingCue, sameCue, suggestionText } from './context';
import { prepareTurn, type LocalRunner, type Result } from './inference';

export type CaptureEvent =
  | { event: 'ready' | 'blank' }
  | { event: 'error'; message: string; permission?: 'screen' | 'microphone' }
  | { event: 'preparing'; message: string }
  | { event: 'frame'; text: string; jpeg?: string }
  | { event: 'speech'; source: 'mic' | 'system'; text: string; final: boolean; start: number; end: number };

export type CaptureHandle = {
  snapshot?: () => Promise<string | undefined>;
};

type CaptureOptions = {
  settings: CompanionSettings;
  source: CompanionSource;
  signal: AbortSignal;
  send: (data: CaptureEvent) => void;
};
type SessionOptions = {
  startCapture: (options: CaptureOptions) => Promise<CaptureHandle | void>;
  runTurn: LocalRunner;
  changed: () => void;
  settings: CompanionSettings;
  source: CompanionSource;
};
type Line = CompanionLine & { start: number; end: number };
type Timer = ReturnType<typeof setTimeout>;

const clean = (text: string) => text.replace(/\s+/g, ' ').trim().slice(-1500);
const MAX_ANSWERS = 12;
const MAX_SUGGESTIONS_PER_MINUTE = 6;

// The renderer only ever receives state(), never image data or provider
// diagnostics. An abort signal owns each capture and each model turn, across
// native permission prompts, partial results, provider handshakes and retries.
export class CompanionSession {
  private options: SessionOptions;
  private capture: AbortController | null = null;
  private captureHandle: CaptureHandle | null = null;
  private turn: ReturnType<typeof prepareTurn> | null = null;
  private standby: ReturnType<typeof prepareTurn> | null = null;
  private generation = 0;
  private cueTimer?: Timer;
  private expiry?: Timer;
  private deadline?: Timer;
  private recentCalls: number[] = [];
  private lastCue: { text: string; at: number; id: number; line: Line | null } | null = null;
  private quietUntil = 0;
  private sequence = 0;
  private lines: Line[] = [];
  private screens: string[] = [];
  private screenCue: string | null = null;
  private frameReady = false;
  private jpeg?: string;
  private answers: CompanionAnswer[] = [];
  private pending: CompanionAnswer | null = null;
  private suggestion: number | null = null;
  private startedAt: number | null = null;
  private elapsed = 0;
  private preparing = '';
  private error: string | null = null;
  private permission: 'screen' | 'microphone' | null = null;
  phase: CompanionStatus['phase'] = 'off';
  settings: CompanionSettings;
  source: CompanionSource;

  constructor(options: SessionOptions) {
    this.options = options;
    this.source = options.source;
    this.settings = companionSettings(options.settings);
  }

  get model() {
    return companionModels.find((item) => item.id === this.settings.model)!;
  }

  private prepare() {
    if (this.phase === 'live' && !this.turn && !this.standby) {
      const slot = prepareTurn(this.model, this.options.runTurn);
      this.standby = slot;
      // Surface unavailable subscriptions or quota limits immediately rather
      // than waiting for a question, while letting a transient idle crash
      // recover silently on the next turn.
      void slot.result.then((result) => {
        if (this.standby !== slot) return;
        this.standby = null;
        if (!result.ok && (result.isAuthOrUnavailable || result.isQuota)) {
          this.reportFailure(result, true);
        }
      });
    }
  }

  private reportFailure(result: Result, auto: boolean) {
    const { client, label } = this.model;
    this.quietUntil = Date.now() + 60_000;
    this.error = result.isQuota ? client + ' reached its usage limit.'
      : result.isAuthOrUnavailable ? 'Check your ' + client + ' subscription in Settings → Providers.'
      : result.errorCode === 'machine_timeout' ? client + ' timed out. Try again.'
      : label + ' could not answer. Check ' + client + ' in Settings → Providers.';
    if (auto) this.settings = { ...this.settings, proactive: false };
    this.options.changed();
  }

  state() {
    return {
      generation: this.generation, settings: this.settings, phase: this.phase, source: this.source,
      startedAt: this.startedAt, elapsed: this.elapsed, preparing: this.preparing,
      permission: this.permission, error: this.error, hasFrame: this.frameReady || Boolean(this.jpeg),
      transcript: this.lines.slice(-32), answers: this.answers,
      pending: this.pending, suggestion: this.suggestion,
    };
  }

  configure(value: Partial<CompanionSettings>) {
    const next = companionSettings({ ...this.settings, ...value });
    if (this.phase === 'live' || this.phase === 'starting') {
      // Do not redirect a live capture stream or provider while running.
      this.settings = { ...this.settings, proactive: next.proactive, hideFromCapture: next.hideFromCapture };
    } else if (this.phase === 'paused') {
      // While paused, allow adjusting capture inputs without clearing history,
      // while keeping the session on the same provider.
      this.settings = { ...next, model: this.settings.model };
    } else {
      if (this.settings.model !== next.model) this.clear();
      this.settings = next;
    }
    if (!this.settings.proactive) this.dismiss();
    this.options.changed();
  }

  selectSource(source: CompanionSource) {
    if (this.phase !== 'off' && this.phase !== 'paused') return;
    this.source = source;
    this.error = this.permission = null;
    this.options.changed();
  }

  start() {
    if (this.capture || (!this.settings.screen && !this.settings.audio && !this.settings.mic)) return;
    const fresh = this.phase === 'off';
    this.cancel();
    this.error = this.permission = null;
    const controller = new AbortController();
    this.capture = controller;
    this.phase = 'starting';
    this.preparing = 'Preparing capture…';
    this.options.changed();
    // The first frame of a static window can arrive before startCapture()
    // resolves. ScreenCaptureKit may not repeat it until the window changes.
    let firstFrame: Extract<CaptureEvent, { event: 'frame' }> | undefined;
    const send = (data: CaptureEvent) => {
      if (controller.signal.aborted) return;
      if (this.phase === 'starting' && (data.event === 'frame' || data.event === 'blank')) {
        firstFrame = data.event === 'frame' && this.settings.screen ? data : undefined;
        return;
      }
      if (data.event === 'error') {
        this.pause();
        if (!this.elapsed) this.phase = 'off';
        this.error = data.message;
        this.permission = data.permission ?? null;
        this.options.changed();
      } else if (data.event === 'preparing') {
        this.preparing = data.message;
        this.options.changed();
      } else if (data.event === 'ready' && this.phase === 'starting') {
        // Keep a private, capture-free conversation out of a new meeting.
        // A failed startup leaves that conversation recoverable.
        if (fresh && this.answers.length) this.clear();
        this.startedAt = Date.now();
        this.phase = 'live';
        this.preparing = '';
        this.prepare();
        if (firstFrame) {
          send(firstFrame);
          firstFrame = undefined;
        }
        this.options.changed();
      } else if (this.phase === 'live') {
        if (data.event === 'speech') this.hear(data);
        if (data.event === 'frame' && this.settings.screen) {
          const first = !this.frameReady && !this.jpeg;
          this.frameReady = true;
          this.jpeg = data.jpeg;
          const text = data.text.trim().slice(0, 3500);
          if (text !== this.screens.at(-1)) {
            this.screens = [...this.screens, text].slice(-2);
            if (!this.settings.audio) {
              const cue = meetingCue(text, true);
              // A live clock or changing sidebar does not make the same
              // slide a new question.
              if (cue !== this.screenCue) {
                this.screenCue = cue;
                this.consider(cue, null);
              }
            }
          }
          if (first) this.options.changed();
        }
        if (data.event === 'blank') {
          this.screens = [];
          this.screenCue = null;
          this.frameReady = false;
          this.jpeg = undefined;
          if (!this.settings.audio) this.dismiss();
          this.options.changed();
        }
      }
    };
    this.captureHandle = null;
    void this.options.startCapture({ settings: this.settings, source: this.source, signal: controller.signal, send })
      .then((handle) => {
        if (this.capture === controller && handle) this.captureHandle = handle;
      })
      .catch(() => send({ event: 'error', message: 'Could not start the macOS capture helper. Try again.' }));
  }

  pause() {
    this.capture?.abort();
    this.capture = null;
    this.captureHandle = null;
    if (this.startedAt !== null) this.elapsed += Date.now() - this.startedAt;
    this.startedAt = null;
    this.phase = this.elapsed || this.phase === 'live' || this.phase === 'paused' ? 'paused' : 'off';
    this.preparing = '';
    this.standby?.abort();
    this.standby = null;
    this.cancel();
    this.dismiss();
    this.lines = this.lines.map((line) => ({ ...line, final: true }));
    this.frameReady = false;
    this.jpeg = undefined;
    this.screens = [];
    this.screenCue = null;
    this.lastCue = null;
    this.options.changed();
  }

  stop() {
    this.pause();
    this.phase = 'off';
    this.elapsed = 0;
    this.clear();
  }

  clear() {
    this.generation++;
    this.cancel();
    this.dismiss();
    this.error = this.permission = null;
    this.answers = [];
    this.lines = [];
    this.screens = [];
    this.screenCue = null;
    this.frameReady = false;
    this.jpeg = undefined;
    this.lastCue = null;
    this.quietUntil = 0;
    this.options.changed();
  }

  private hear(event: Extract<CaptureEvent, { event: 'speech' }>) {
    if (!(event.source === 'mic' ? this.settings.mic : this.settings.audio)) return;
    const text = clean(event.text);
    // Apple's partial time ranges can grow and then shrink at finalization.
    // Keep one volatile line per source. The other source can interleave.
    let row = this.lines.find((item) => item.source === event.source && !item.final);
    if (!row) {
      if (!text) return;
      row = { source: event.source, text, at: Date.now(), start: event.start, end: event.end, final: event.final };
      this.lines = [...this.lines, row].slice(-80);
    } else {
      Object.assign(row, { text, start: event.start, end: event.end, final: event.final });
      if (!text) this.lines = this.lines.filter((line) => line !== row);
    }
    if (event.source === 'system') this.consider(meetingCue(text), row);
    this.options.changed();
  }

  private consider(cue: string | null, line: Line | null) {
    clearTimeout(this.cueTimer);
    if (!this.settings.proactive || (this.pending && this.pending.kind !== 'suggestion') || Date.now() < this.quietUntil) return;
    let last = this.lastCue;
    if (last && last.line === line && line && (!cue || !sameCue(last.text, cue))) {
      // A second question appended to the same utterance often just asks
      // for a reaction to the first one, with no change to the substance.
      if (cue && followUp.test(cue) && line.text.length > cue.length) return;
      // A correction invalidates both an in-flight and an already drawn tip.
      const id = last.id;
      if (this.suggestion === id || this.pending?.id === id) this.dismiss();
      this.answers = this.answers.filter((answer) => answer.id !== id);
      this.lastCue = null;
      last = null;
    }
    if (!cue) return;
    const age = last ? Date.now() - last.at : Infinity;
    if (last && (followUp.test(cue) ? age < 7000 : age < 35_000 && sameCue(last.text, cue))) return;
    const suggest = () => {
      const now = Date.now();
      this.recentCalls = this.recentCalls.filter((at) => now - at < 60_000);
      if (this.phase !== 'live' || !this.settings.proactive || (this.pending && this.pending.kind !== 'suggestion') ||
          now < this.quietUntil || this.recentCalls.length >= MAX_SUGGESTIONS_PER_MINUTE) return;
      if (this.lastCue && now - this.lastCue.at < 2800 && !cue.endsWith('?')) return;
      this.recentCalls.push(now);
      this.lastCue = { text: cue, at: now, id: this.sequence + 1, line };
      void this.request('suggestion', cue);
    };
    // Apple can deliver the final and the next partial back-to-back. An
    // unrelated fragment must not disarm an already completed question.
    if (line?.final) suggest();
    else this.cueTimer = setTimeout(suggest, !line ? 500 : /[?!.]$/.test(cue) || followUp.test(cue) ? 210 : 1250);
  }

  dismiss() {
    clearTimeout(this.cueTimer);
    clearTimeout(this.expiry);
    if (this.pending?.kind === 'suggestion' || this.pending?.kind === 'assist') this.cancel();
    this.suggestion = null;
    this.options.changed();
  }

  cancel() {
    clearTimeout(this.cueTimer);
    clearTimeout(this.deadline);
    if (this.pending && this.suggestion === this.pending.id) this.suggestion = null;
    this.turn?.abort();
    this.turn = null;
    this.pending = null;
    this.options.changed();
  }

  ask(question: string) {
    if (typeof question !== 'string' || !question.trim() || this.phase === 'starting') return;
    this.quietUntil = Date.now() + 8_000;
    void this.request('ask', question.trim().slice(0, 2000));
  }

  assist() {
    if (this.phase !== 'live' && this.phase !== 'paused') return;
    this.quietUntil = Date.now() + 8_000;
    void this.request('assist', 'Instant answer');
  }

  private async request(kind: CompanionAnswer['kind'], question: string) {
    this.dismiss();
    this.cancel();
    const model = this.model;
    const auto = kind === 'suggestion';
    const assist = kind === 'assist';
    const usedStandby = Boolean(this.standby);
    this.turn = this.standby ?? prepareTurn(model, this.options.runTurn);
    this.standby = null;
    this.error = this.permission = null;
    const answer: CompanionAnswer = { id: ++this.sequence, question, kind, text: '' };
    this.pending = answer;
    if (assist) this.suggestion = answer.id;
    this.options.changed();
    this.deadline = setTimeout(() => {
      this.cancel();
      this.error = model.client + ' took too long. Try again.';
      this.quietUntil = Date.now() + 30_000;
      this.options.changed();
    }, auto ? 15_000 : 45_000);
    const prompt = buildCompanionPrompt({
      transcript: this.lines.slice(-24), screens: this.screens, answers: this.answers,
    }, answer);
    // Automatic suggestions use on-device OCR. Direct questions and hotkey
    // assists fetch an on-demand screen image when screen context is enabled.
    let jpeg: string | undefined;
    if (!auto && this.phase === 'live' && this.settings.screen && (this.frameReady || this.jpeg)) {
      jpeg = this.jpeg ?? (this.captureHandle?.snapshot ? await this.captureHandle.snapshot().catch(() => undefined) : undefined);
      if (this.pending !== answer) return;
    }
    const onProgress = ({ text }: { text: string }) => {
      if (this.pending !== answer || !text) return;
      const partial = auto ? suggestionText(text) : text.trim();
      const lower = partial.toLowerCase();
      if (!partial || (auto && ('skip'.startsWith(lower) || 'suggested reply:'.startsWith(lower)))) return;
      answer.text = partial.slice(0, 6000);
      if (auto || assist) this.suggestion = answer.id;
      this.options.changed();
    };
    let result = await this.turn.submit({ prompt, jpeg }, onProgress);
    if (this.pending === answer && usedStandby && !result.ok && !answer.text &&
        !result.isAuthOrUnavailable && !result.isQuota && result.errorCode !== 'machine_timeout') {
      // If a warm standby process died while idle, retry once with a fresh client.
      this.turn = prepareTurn(model, this.options.runTurn);
      result = await this.turn.submit({ prompt, jpeg }, onProgress);
    }
    if (this.pending !== answer) return;
    clearTimeout(this.deadline);
    this.turn = null;
    this.pending = null;
    if (result.ok) this.prepare();
    const completed = result.text || answer.text;
    const text = (auto ? suggestionText(completed) : completed.trim()).slice(0, 6000);
    if (!result.ok || !text) {
      this.suggestion = null;
      this.reportFailure(result, auto);
    } else if (auto && /^SKIP\b/i.test(text)) {
      this.suggestion = null;
    } else {
      answer.text = text;
      this.answers = [...this.answers, answer].slice(-MAX_ANSWERS);
      if (auto || assist) {
        this.suggestion = answer.id;
        this.expiry = setTimeout(() => {
          if (this.suggestion === answer.id) this.suggestion = null;
          this.options.changed();
        }, assist ? 60_000 : 25_000);
      }
    }
    this.options.changed();
  }
}
