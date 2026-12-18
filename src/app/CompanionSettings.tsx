import { useEffect, useState } from 'react';
import { AudioLines, EyeOff, Keyboard, ShieldCheck, Zap } from 'lucide-react';
import { Pet } from '../companion/Pet';
import type { CompanionStatus } from '../shared/companion';

export function CompanionSettingsPanel() {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  useEffect(() => {
    const off = window.orion.companion.onStatus(setStatus);
    void window.orion.companion.status().then((initial) => setStatus((current) => current ?? initial));
    return off;
  }, []);
  const live = status?.phase === 'live';
  return (
    <>
      <div className="settings-group">
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><Pet size={64} live={live} paused={status?.phase === 'paused'} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Show Companion</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              {live ? 'Live session in progress. Turning Companion off will end the session and clear its chat.'
                : 'Keep a floating assistant above other apps, even with this window closed. Click the pet to chat or start a live session.'}
            </div>
          </div>
          <label className="provider-toggle">
            <input type="checkbox" aria-label="Show Companion" disabled={!status} checked={status?.visible ?? false}
              onChange={(event) => void window.orion.companion.setVisible(event.target.checked).then(setStatus)} />
            <span />
          </label>
        </div>
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><EyeOff size={19} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Hide from screen shares</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              Keep the pet and its bubbles invisible to Zoom, Meet, screenshots and other macOS screen capture tools.
            </div>
          </div>
          <label className="provider-toggle">
            <input type="checkbox" aria-label="Hide from screen shares" disabled={!status} checked={status?.hideFromCapture ?? true}
              onChange={(event) => void window.orion.companion.setHideFromCapture(event.target.checked).then(setStatus)} />
            <span />
          </label>
        </div>
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><Keyboard size={19} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Open the chat bubble</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              {status?.visible && !status.shortcut
                ? 'Shortcut unavailable. Click the pet to chat.'
                : 'Use the shortcut in any app while Companion is on. Drag the pet to move it.'}
            </div>
          </div>
          <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs">⌥ ⇧ Space</kbd>
        </div>
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><Zap size={19} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Answer now</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              {status?.visible && !status.assistShortcut
                ? 'Shortcut unavailable. Use Help me answer in the bubble.'
                : 'Get a clear answer and quick context from the live session without typing or switching apps.'}
            </div>
          </div>
          <kbd className="shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs">⌥ ⇧ ↩</kbd>
        </div>
      </div>
      <div className="settings-group-label">Live sessions</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><AudioLines size={19} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Screen and audio</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              Choose a display or window and the audio you want to include. English transcription runs on this Mac
              with macOS 26 or later. Apple may download a speech model on first use.
              Pause anytime to switch inputs or windows without losing your transcript.
            </div>
          </div>
        </div>
        <div className="setting-row">
          <div className="grid w-16 shrink-0 place-items-center"><ShieldCheck size={19} /></div>
          <div className="setting-label flex-1">
            <div className="setting-label-title">Your local subscription</div>
            <div className="setting-label-desc !text-[var(--text-secondary)] !leading-relaxed">
              Sign in under Providers to use GPT-6 Luna, Claude Haiku 5.5 or Gemini Helium.
              Each reply sends recent text to your chosen provider and counts toward your usage.
              Direct questions include an image when screen context is on. Pause stops capture. End clears the session from Companion.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
