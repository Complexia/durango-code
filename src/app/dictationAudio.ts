export type Engine = 'apple' | 'nano' | 'cloud';
export type Engines = { apple: boolean; nano: boolean; downloaded: boolean };

// Older installs stored one device-wide preference. Never migrate a paid opt-in.
const engineKey = 'durango.dictation.engine';
export const preferenceKey = (userId?: string) => userId ? engineKey + ':' + userId : engineKey;
export function enginePreference(storage: Pick<Storage, 'getItem'>, userId?: string) {
  const own = userId && storage.getItem(preferenceKey(userId));
  if (own) return own;
  const legacy = storage.getItem(engineKey);
  return legacy === 'cloud' ? null : legacy;
}

type Draft = Pick<import('./composerDraft').ComposerDraftSnapshot, 'key' | 'text' | 'starting'>;
export function sameDictationDraft(before: Draft, after: Draft) {
  return before.key === after.key && before.text === after.text &&
    (before.key === null || before.starting.has(before.key) === after.starting.has(before.key));
}

export function selectedEngine(preference: string | null, supported: Engines): Engine | 'off' | null {
  if (preference === 'off' || preference === 'cloud') return preference;
  if (preference === 'nano' && supported.nano) return 'nano';
  return supported.apple ? 'apple' : null;
}

export function insertTranscript(text: string, start: number, end: number, transcript: string) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const prefix = before && !/\s$/.test(before) && !/^[.,?!]/.test(transcript) ? ' ' : '';
  const suffix = after && !/^[\s.,?!]/.test(after) ? ' ' : '';
  const inserted = prefix + transcript.trim() + suffix;
  return { text: before + inserted + after, caret: start + inserted.length };
}

// Keep audio in memory. Decode only when the user finishes, downsample once,
// and bound both engines to the same three minutes of mono 16 kHz audio.
export async function recordMic(signal: AbortSignal, failed: () => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  const release = () => stream.getTracks().forEach(track => track.stop());
  try {
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = e => chunks.push(e.data);
    recorder.onerror = failed;
    stream.getAudioTracks()[0].onended = failed;
    signal.addEventListener('abort', release, { once: true });
    recorder.start();
    return async () => {
      await new Promise<void>((resolve, reject) => {
        recorder.onstop = () => resolve();
        recorder.onerror = () => reject(new Error('Recording failed'));
        recorder.stop();
        release();
      });
      signal.throwIfAborted();
      const context = new OfflineAudioContext(1, 1, 16000);
      const buffer = await context.decodeAudioData(await new Blob(chunks).arrayBuffer());
      const samples = buffer.getChannelData(0).subarray(0, 180 * 16000);
      if (!samples.some(sample => Math.abs(sample) > 0.002)) throw new Error('No speech detected.');
      return Int16Array.from(samples, x => Math.max(-32768, Math.min(32767, x * 32768))).buffer;
    };
  } catch (error) {
    release();
    throw error;
  }
}

// Correct spelling locally, never sending the project name to a provider.
// Match complete terms only, preserving punctuation and unrelated words.
export function formatTerms(text: string, projectName?: string) {
  const terms = ['Durango Code', 'GitHub', 'TypeScript', 'JavaScript', 'PostgreSQL', 'pnpm', 'Next.js'];
  if (projectName && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,63}$/.test(projectName)) terms.push(projectName);
  for (const term of terms) {
    const words = term.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[ ._-]+/).filter(Boolean);
    const pattern = new RegExp('(?<![\\w.-])' + words.join('[ ._-]?') + '(?![\\w-])', 'gi');
    text = text.replace(pattern, term);
  }
  return text;
}
