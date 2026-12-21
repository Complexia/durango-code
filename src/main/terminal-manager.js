import { boundedInteger } from './desktop-performance.js';
import { ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { watch as watchFsPath } from 'node:fs';
import os from 'node:os';
import { withClaudeEnv } from './claude-env.js';
import { checkCommandAvailable, shellQuote, spawnSpecForArgv, withLoginShellEnv } from './shell-env.js';
import { sendToAllWindows } from './events.js';

export function registerTerminalManager({
  appShutdownError,
  isAppShutdownRequested,
}) {
  // -------------------- Claude Code CLI terminal sessions --------------------
  // One PTY per thread hosting the interactive `claude` TUI. The PTY lives in
  // main and survives view remounts/thread switches; the renderer reattaches by
  // replaying the scrollback snapshot, then applying data events whose seq is
  // newer than the snapshot's (invoke replies and pushed events aren't strictly
  // ordered, so the per-session seq disambiguates).

  const terminalSessions = new Map(); // threadId -> { pty, scrollbackChunks, scrollbackLength, pendingDataChunks, pendingDataChars, dataFlushTimer, seq, exited, exitCode, ... }
  const terminatingTerminalSessions = new Map(); // threadId -> Set<session>
  // Explicit teardown (model switch/thread deletion) can race an async
  // terminal:ensure before it has installed a session. Monotonic epochs let
  // teardown invalidate pending starts while cleanly deleting map entries on
  // disposal without risking epoch reuse.
  const terminalSessionEpochs = new Map();
  let nextTerminalSessionEpoch = 0;
  const TERMINAL_SCROLLBACK_LIMIT = boundedInteger(process.env.DURANGO_TERMINAL_REPLAY_CHARS, 400_000, 32_000, 4_000_000); // chars kept for reattach replay
  const TERMINAL_DATA_FLUSH_MS = 16;
  const TERMINAL_DATA_MAX_BUFFERED_CHARS = 64 * 1024;
  const TERMINAL_SESSION_WATCHER_PREFIX_BYTES = 64 * 1024;
  const TERMINAL_SESSION_WATCHER_TTL_MS = 10 * 60 * 1000;
  const TERMINAL_KILL_ESCALATION_MS = 2_000;
  const TERMINAL_EXITED_SCROLLBACK_TTL_MS = 60_000;

  const appendTerminalScrollback = (session, data) => {
    if (!data) return;
    if (data.length >= TERMINAL_SCROLLBACK_LIMIT) {
      session.scrollbackChunks = [data.slice(-TERMINAL_SCROLLBACK_LIMIT)];
      session.scrollbackLength = session.scrollbackChunks[0].length;
      return;
    }
    session.scrollbackChunks.push(data);
    session.scrollbackLength += data.length;
    while (session.scrollbackLength > TERMINAL_SCROLLBACK_LIMIT && session.scrollbackChunks.length > 0) {
      const excess = session.scrollbackLength - TERMINAL_SCROLLBACK_LIMIT;
      const head = session.scrollbackChunks[0];
      if (head.length <= excess) {
        session.scrollbackChunks.shift();
        session.scrollbackLength -= head.length;
      } else {
        session.scrollbackChunks[0] = head.slice(excess);
        session.scrollbackLength -= excess;
      }
    }
  };

  const readTerminalScrollback = (session) => {
    if (session.scrollbackChunks.length === 0) return '';
    if (session.scrollbackChunks.length === 1) return session.scrollbackChunks[0];
    const joined = session.scrollbackChunks.join('');
    session.scrollbackChunks = [joined];
    session.scrollbackLength = joined.length;
    return joined;
  };

  const clearTerminalScrollback = (session) => {
    session.scrollbackChunks = [];
    session.scrollbackLength = 0;
  };

  // Single manager-level destroyed tracker (at most one listener per
  // WebContents) so opening many terminals never leaks disposed session
  // closures or trips MaxListenersExceededWarning.
  const watchedSenders = new Set();
  const subscribeTerminalClient = (session, sender, rawClientId) => {
    if (!session || !sender || typeof sender.send !== 'function') return;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return;
    if (!session.subscribers) session.subscribers = new Map();
    session.hasTrackedSubscribers = true;
    const clientId =
      typeof rawClientId === 'string' && rawClientId.trim()
        ? rawClientId.trim().slice(0, 128)
        : `wc:${sender.id ?? 'default'}`;
    session.subscribers.set(clientId, sender);
    if (!watchedSenders.has(sender) && typeof sender.once === 'function') {
      watchedSenders.add(sender);
      sender.once('destroyed', () => {
        watchedSenders.delete(sender);
        for (const active of terminalSessions.values()) {
          if (!active?.subscribers) continue;
          for (const [id, wc] of active.subscribers) {
            if (wc === sender) active.subscribers.delete(id);
          }
        }
      });
    }
  };

  const unsubscribeTerminalClient = (session, sender, rawClientId) => {
    if (!session?.subscribers) return;
    const clientId = typeof rawClientId === 'string' && rawClientId.trim() ? rawClientId.trim().slice(0, 128) : '';
    if (clientId) {
      session.subscribers.delete(clientId);
      return;
    }
    if (!sender) return;
    for (const [id, wc] of session.subscribers) {
      if (wc === sender) session.subscribers.delete(id);
    }
  };

  const sendToTerminalSubscribers = (session, channel, payload) => {
    if (!session?.hasTrackedSubscribers) {
      sendToAllWindows(channel, payload);
      return;
    }
    if (!session.subscribers || session.subscribers.size === 0) return;
    const targets = new Set();
    for (const [id, wc] of session.subscribers) {
      if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
        session.subscribers.delete(id);
        continue;
      }
      targets.add(wc);
    }
    for (const wc of targets) {
      try {
        wc.send(channel, payload);
      } catch {}
    }
  };

  const flushPendingTerminalData = (threadId, session) => {
    if (session.dataFlushTimer) {
      clearTimeout(session.dataFlushTimer);
      session.dataFlushTimer = null;
    }
    if (session.pendingDataChunks.length === 0) return;
    const data =
      session.pendingDataChunks.length === 1
        ? session.pendingDataChunks[0]
        : session.pendingDataChunks.join('');
    session.pendingDataChunks = [];
    session.pendingDataChars = 0;
    if (terminalSessions.get(threadId) !== session) return;
    session.seq += 1;
    sendToTerminalSubscribers(session, 'terminal:data', { threadId, data, seq: session.seq });
  };

  const queueTerminalData = (threadId, session, data) => {
    if (!data) return;
    session.pendingDataChunks.push(data);
    session.pendingDataChars += data.length;
    if (session.pendingDataChars >= TERMINAL_DATA_MAX_BUFFERED_CHARS) {
      flushPendingTerminalData(threadId, session);
      return;
    }
    if (!session.dataFlushTimer) {
      session.dataFlushTimer = setTimeout(() => {
        session.dataFlushTimer = null;
        flushPendingTerminalData(threadId, session);
      }, TERMINAL_DATA_FLUSH_MS);
      session.dataFlushTimer.unref?.();
    }
  };

  const invalidateTerminalSession = (threadId) => {
    terminalSessionEpochs.delete(threadId);
  };

  const disposeTerminalSession = (threadId) => {
    const session = terminalSessions.get(threadId);
    if (!session) return false;
    terminalSessions.delete(threadId);
    if (terminalSessionEpochs.get(threadId) === session.epoch) {
      terminalSessionEpochs.delete(threadId);
    }
    if (session.dataFlushTimer) {
      clearTimeout(session.dataFlushTimer);
      session.dataFlushTimer = null;
    }
    session.pendingDataChunks = [];
    session.pendingDataChars = 0;
    if (session.exitedScrollbackTimer) {
      clearTimeout(session.exitedScrollbackTimer);
      session.exitedScrollbackTimer = null;
    }
    clearTerminalScrollback(session);
    session.subscribers?.clear();
    if (!session.exited) {
      let terminating = terminatingTerminalSessions.get(threadId);
      if (!terminating) {
        terminating = new Set();
        terminatingTerminalSessions.set(threadId, terminating);
      }
      terminating.add(session);
    }
    if (session.sessionWatcher) {
      clearInterval(session.sessionWatcher);
      session.sessionWatcher = null;
    }
    disposeTerminalHookSignals(session);
    try {
      if (!session.exited) {
        session.pty.kill();
        if (!session.killEscalationTimer) {
          session.killEscalationTimer = setTimeout(() => {
            session.killEscalationTimer = null;
            if (session.exited) return;
            try {
              session.pty.kill('SIGKILL');
            } catch {}
            if (process.platform !== 'win32' && Number.isInteger(session.pty?.pid) && session.pty.pid > 0) {
              try {
                process.kill(session.pty.pid, 'SIGKILL');
              } catch {}
            }
          }, TERMINAL_KILL_ESCALATION_MS);
          session.killEscalationTimer.unref?.();
        }
      }
    } catch {
      // already gone
    }
    return true;
  };

  const disposeTerminalSessionAndWait = async (threadId, timeoutMs = 3000) => {
    const sessions = new Set(terminatingTerminalSessions.get(threadId) ?? []);
    const activeSession = terminalSessions.get(threadId);
    if (activeSession) {
      disposeTerminalSession(threadId);
      sessions.add(activeSession);
    }
    if (sessions.size === 0) return false;
    if ([...sessions].every((session) => session.exited)) return true;

    let timeoutId;
    const exited = await Promise.race([
      Promise.all([...sessions].map((session) => session.exitPromise)).then(() => true),
      new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    if (!exited) {
      throw new Error(`Claude terminal for thread ${threadId} did not stop in time.`);
    }
    return true;
  };

  // claude's per-project session store (~/.claude/projects/<encoded-cwd>).
  // The encoding is the realpath'd cwd with every non-alphanumeric replaced by
  // '-'; realpath matters because claude records its own resolved cwd (e.g.
  // /tmp -> /private/tmp on macOS).
  const claudeProjectDirFor = async (projectPath) => {
    let realProjectPath = projectPath;
    try {
      realProjectPath = await fs.realpath(projectPath);
    } catch {
      // keep the raw path
    }
    return path.join(
      os.homedir(),
      '.claude',
      'projects',
      realProjectPath.replace(/[^a-zA-Z0-9]/g, '-')
    );
  };

  // A distinctive plain-text slice of a prompt that will appear verbatim inside
  // the session's JSONL (JSON string escaping mangles quotes/newlines/etc., so
  // pick the longest run of unescaped characters).
  const terminalPromptMarker = (text) => {
    const segments = String(text)
      .split(/[\\"\n\r\t\u0000-\u001f]+/)
      .map((segment) => segment.trim())
      .filter((segment) => segment.length >= 12);
    segments.sort((a, b) => b.length - a.length);
    return segments[0]?.slice(0, 120) ?? null;
  };

  const rememberTerminalPrompt = (session, text) => {
    const marker = terminalPromptMarker(text);
    if (!marker) return;
    session.sentPrompts.push(marker);
    if (session.sentPrompts.length > 5) session.sentPrompts.shift();
  };

  // xterm's onData stream is usually one character at a time, but paste and
  // IME input can arrive in larger chunks. Keep a lightweight approximation of
  // the current prompt so pressing Enter through the terminal itself records the
  // same transcript marker as the GUI composer. Exact cursor editing is not
  // required for attribution: a distinctive unchanged slice is enough to match
  // the prompt in Claude's JSONL session file.
  const csiPattern = /\x1b\[[0-?]*[ -/]*[@-~]/y;
  const trackTerminalPromptInput = (session, rawData) => {
    const data = String(rawData ?? '');
    let submittedPrompt = false;
    for (let index = 0; index < data.length; index += 1) {
      const char = data[index];

      if (char === '\x1b') {
        // Ignore terminal control sequences (arrows, bracketed-paste markers,
        // function keys). A bare Meta prefix leaves the following character to
        // be processed normally.
        csiPattern.lastIndex = index;
        const csi = csiPattern.exec(data);
        if (csi) {
          index += csi[0].length - 1;
          continue;
        }
        if (data[index + 1] === 'O' && data[index + 2]) {
          index += 2;
          continue;
        }
        continue;
      }

      if (char === '\r' || char === '\n') {
        submittedPrompt ||= Boolean(session.inputBuffer.trim());
        rememberTerminalPrompt(session, session.inputBuffer);
        session.inputBuffer = '';
        continue;
      }
      if (char === '\x7f' || char === '\b') {
        const buf = session.inputBuffer;
        if (buf.length > 0) {
          const last = buf.charCodeAt(buf.length - 1);
          const trimCount = last >= 0xdc00 && last <= 0xdfff && buf.length >= 2 ? 2 : 1;
          session.inputBuffer = buf.slice(0, buf.length - trimCount);
        }
        continue;
      }
      if (char === '\x03' || char === '\x15') {
        // Ctrl+C / Ctrl+U clear the pending line.
        session.inputBuffer = '';
        continue;
      }
      if (char === '\x17') {
        // Ctrl+W deletes the previous word.
        session.inputBuffer = session.inputBuffer.replace(/\S+\s*$/u, '');
        continue;
      }
      if (char === '\t') {
        session.inputBuffer += '\t';
        continue;
      }
      if (char < ' ') continue;

      session.inputBuffer += char;
      if (session.inputBuffer.length > 8000) {
        session.inputBuffer = session.inputBuffer.slice(-8000);
      }
    }
    return submittedPrompt;
  };

  // The interactive claude TUI ignores --session-id (verified: conversations
  // persist under their own fresh id), so the thread's resumable session id has
  // to be discovered from claude's session store: a
  // ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl written after this PTY
  // spawned. Other writers share that directory (SDK threads, other terminals,
  // the user's own claude runs — and claude can flush transcripts minutes
  // late), so a candidate only counts when it contains a prompt this terminal
  // actually submitted. Markers come from both the GUI composer and raw xterm
  // input, avoiding an unsafe "newest transcript wins" guess.
  const readFilePrefixUtf8 = async (filePath, maxBytes) => {
    let handle = null;
    try {
      handle = await fs.open(filePath, 'r');
      const buffer = Buffer.allocUnsafe(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
      return bytesRead > 0 ? buffer.toString('utf-8', 0, bytesRead) : '';
    } catch {
      return '';
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  };

  const startTerminalSessionWatcher = (threadId, session, projectPath) => {
    const spawnedAt = Date.now();
    const projectDirPromise = claudeProjectDirFor(projectPath);
    let scanning = false;
    const stopWatcher = () => {
      if (session.sessionWatcher) {
        clearInterval(session.sessionWatcher);
        session.sessionWatcher = null;
      }
    };
    session.sessionWatcher = setInterval(() => {
      if (scanning) return;
      if (session.exited || session.claudeSessionId || Date.now() - spawnedAt > TERMINAL_SESSION_WATCHER_TTL_MS) {
        stopWatcher();
        return;
      }
      // Never guess from the newest project transcript. Multiple Orion and
      // external Claude processes can write this directory concurrently.
      if (session.sentPrompts.length === 0) return;
      scanning = true;
      void (async () => {
        try {
          const dir = await projectDirPromise;
          const entries = await fs.readdir(dir).catch(() => []);
          const candidates = [];
          for (const entry of entries) {
            if (!entry.endsWith('.jsonl')) continue;
            const stats = await fs.stat(path.join(dir, entry)).catch(() => null);
            if (!stats || stats.mtimeMs < spawnedAt) continue;
            candidates.push({ id: entry.slice(0, -'.jsonl'.length), mtimeMs: stats.mtimeMs });
          }
          candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const candidate of candidates) {
            if (session.exited || session.claudeSessionId) {
              stopWatcher();
              break;
            }
            const content = await readFilePrefixUtf8(
              path.join(dir, `${candidate.id}.jsonl`),
              TERMINAL_SESSION_WATCHER_PREFIX_BYTES
            );
            if (!session.sentPrompts.some((marker) => content.includes(marker))) continue;
            session.claudeSessionId = candidate.id;
            sendToAllWindows('terminal:session', { threadId, sessionId: candidate.id });
            stopWatcher();
            break;
          }
        } catch {
          // transient fs error; retry next tick
        } finally {
          scanning = false;
        }
      })();
    }, 2500);
    session.sessionWatcher.unref?.();
  };

  // The PTY stays alive between turns, so process exit says nothing about turn
  // completion — the reliable lifecycle signal is Claude Code's own hooks. Each
  // session gets a private settings file (passed via --settings, which layers on
  // top of the user's settings so their own hooks still run) whose
  // UserPromptSubmit/Stop hooks append one line to a per-session signal file.
  // Main watches that file and forwards the lines as terminal:activity events,
  // letting the renderer flip the thread between running and done while the TUI
  // keeps running. Stop does not fire on a user interrupt (esc) — an interrupted
  // thread stays "running" until its next completed turn or PTY exit.
  const TERMINAL_HOOK_DIR = path.join(os.tmpdir(), 'orion-claude-hooks');

  const createTerminalHookFiles = async (threadId, epoch) => {
    const base = `${threadId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${epoch}`;
    const signalPath = path.join(TERMINAL_HOOK_DIR, `${base}.signals`);
    const settingsPath = path.join(TERMINAL_HOOK_DIR, `${base}.settings.json`);
    const appendSignal = (kind) => `printf '${kind}\\n' >> ${shellQuote(signalPath)}`;
    await fs.mkdir(TERMINAL_HOOK_DIR, { recursive: true });
    await fs.writeFile(signalPath, '');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: appendSignal('prompt') }] }],
          Stop: [{ hooks: [{ type: 'command', command: appendSignal('stop') }] }],
        },
      })
    );
    return { signalPath, settingsPath };
  };

  const startTerminalSignalWatcher = (threadId, session) => {
    let draining = false;
    let queued = false;
    const drain = async () => {
      if (draining) {
        queued = true;
        return;
      }
      draining = true;
      try {
        do {
          queued = false;
          if (terminalSessions.get(threadId) !== session) return;
          const content = await fs.readFile(session.signalPath, 'utf-8').catch(() => '');
          // The hooks only ever append; replay lines past the last read offset.
          const fresh = content.slice(session.signalReadOffset);
          session.signalReadOffset = content.length;
          for (const line of fresh.split('\n')) {
            const kind = line.trim();
            if (!kind) continue;
            if (terminalSessions.get(threadId) !== session) return;
            if (kind === 'prompt') {
              sendToAllWindows('terminal:activity', { threadId, kind: 'prompt' });
            } else if (kind === 'stop') {
              sendToAllWindows('terminal:activity', { threadId, kind: 'turn-complete' });
            }
          }
        } while (queued);
      } finally {
        draining = false;
      }
    };
    try {
      session.signalWatcher = watchFsPath(session.signalPath, () => void drain());
    } catch (error) {
      console.warn('terminal hook signal watch failed, polling instead', error);
      const timer = setInterval(() => void drain(), 1000);
      session.signalWatcher = { close: () => clearInterval(timer) };
    }
  };

  const disposeTerminalHookSignals = (session) => {
    if (session.signalWatcher) {
      try {
        session.signalWatcher.close();
      } catch {
        // already closed
      }
      session.signalWatcher = null;
    }
    if (session.signalPath) void fs.unlink(session.signalPath).catch(() => {});
    if (session.settingsPath) void fs.unlink(session.settingsPath).catch(() => {});
  };

  const disposeAllTerminalSessions = () => {
    terminalSessionEpochs.clear();
    for (const threadId of [...terminalSessions.keys()]) {
      disposeTerminalSession(threadId);
    }
  };

  // Spawn (or reattach to) the thread's claude TUI. Composer-sent prompts let
  // the watcher discover the CLI's persisted session id for restart/resume.
  ipcMain.handle('terminal:ensure', async (event, input) => {
    let hookFiles = null;
    let hookFilesOwnedBySession = false;
    try {
      if (isAppShutdownRequested()) {
        return { ok: false, error: appShutdownError() };
      }
      const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
      const projectPath = typeof input?.projectPath === 'string' ? input.projectPath : '';
      const accessMode =
        input?.accessMode === 'read-only' ||
        input?.accessMode === 'workspace-write' ||
        input?.accessMode === 'full-access'
          ? input.accessMode
          : 'workspace-write';
      if (!threadId || !projectPath) {
        return { ok: false, error: 'threadId and projectPath are required' };
      }
      // A newer ensure supersedes any older pending start for the same thread
      // (for example, when access mode changes while node-pty is still loading).
      const ensureEpoch = ++nextTerminalSessionEpoch;
      terminalSessionEpochs.set(threadId, ensureEpoch);

      let session = terminalSessions.get(threadId);
      if (
        session &&
        (input?.fresh ||
          input?.restart ||
          session.accessMode !== accessMode ||
          session.projectPath !== projectPath)
      ) {
        disposeTerminalSession(threadId);
        session = null;
      }
      if (session) {
        subscribeTerminalClient(session, event?.sender, input?.clientId);
        flushPendingTerminalData(threadId, session);
        if (!session.exited) {
          sendToAllWindows('terminal:activity', { threadId, kind: 'started' });
        }
        return {
          ok: true,
          reattached: true,
          claudeSessionId: session.claudeSessionId,
          snapshot: readTerminalScrollback(session),
          seq: session.seq,
          ...(session.exited
            ? { exited: true, exitCode: session.exitCode ?? null }
            : {}),
        };
      }

      if (!(await checkCommandAvailable('claude'))) {
        return { ok: false, error: 'claude is not installed or not on PATH.' };
      }

      let ptyModule;
      try {
        ptyModule = await import('node-pty');
      } catch (error) {
        console.error('terminal:ensure node-pty load failed', error);
        return {
          ok: false,
          error: `Terminal support unavailable (node-pty failed to load): ${error?.message ?? error}`,
        };
      }

      const isUuid = (value) =>
        typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

      const accessArgs =
        accessMode === 'full-access'
          ? ['--dangerously-skip-permissions']
          : ['--permission-mode', accessMode === 'read-only' ? 'plan' : 'acceptEdits'];
      const args = ['claude', ...accessArgs];
      // Orion's general instructions bind this session like a global CLAUDE.md,
      // but only when claude is launched from Orion — appending to the system
      // prompt leaves the project's real CLAUDE.md untouched for outside runs.
      const generalInstructions =
        typeof input?.generalInstructions === 'string' ? input.generalInstructions.trim() : '';
      if (generalInstructions) args.push('--append-system-prompt', generalInstructions);
      let claudeSessionId = null;
      if (!input?.fresh && isUuid(input?.resumeSessionId)) {
        // Only resume when claude actually persisted that conversation: it
        // buffers transcripts in memory and can flush minutes late (or never,
        // for sessions killed early), and --resume on a missing id exits(1).
        const transcriptPath = path.join(
          await claudeProjectDirFor(projectPath),
          `${input.resumeSessionId}.jsonl`
        );
        const transcriptExists = await fs
          .stat(transcriptPath)
          .then((stats) => stats.isFile())
          .catch(() => false);
        if (transcriptExists) {
          const forkSession = input?.forkSession === true;
          // A branch resumes the inherited transcript only as the source for a
          // new conversation. Keep the id unknown until the watcher discovers
          // Claude's newly-created fork and reports it to the renderer.
          claudeSessionId = forkSession ? null : input.resumeSessionId;
          args.push('--resume', input.resumeSessionId);
          if (forkSession) args.push('--fork-session');
        }
      }

      hookFiles = await createTerminalHookFiles(threadId, ensureEpoch).catch((error) => {
        // Turn-lifecycle signals are an enhancement; a temp-dir failure should
        // not block the terminal itself.
        console.warn('terminal hook settings unavailable', error);
        return null;
      });
      if (hookFiles) args.push('--settings', hookFiles.settingsPath);

      if ((terminalSessionEpochs.get(threadId) ?? 0) !== ensureEpoch) {
        return { ok: false, error: 'Terminal start was cancelled.' };
      }

      const ptyEnv = withClaudeEnv(
        withLoginShellEnv(process.env, { overrides: { TERM: 'xterm-256color', COLORTERM: 'truecolor' } })
      );
      const ptySpec = spawnSpecForArgv(args, { env: ptyEnv });
      const cols = Math.max(20, Math.floor(Number(input?.cols)) || 120);
      const rows = Math.max(5, Math.floor(Number(input?.rows)) || 30);
      const ptyProcess = ptyModule.spawn(ptySpec.command, ptySpec.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: projectPath,
        env: ptyEnv,
      });

      let resolveExit;
      const exitPromise = new Promise((resolve) => {
        resolveExit = resolve;
      });
      session = {
        pty: ptyProcess,
        epoch: ensureEpoch,
        scrollbackChunks: [],
        scrollbackLength: 0,
        pendingDataChunks: [],
        pendingDataChars: 0,
        dataFlushTimer: null,
        killEscalationTimer: null,
        exitedScrollbackTimer: null,
        seq: 0,
        exited: false,
        exitCode: null,
        accessMode,
        projectPath,
        claudeSessionId,
        sessionWatcher: null,
        // Markers from composer- and xterm-submitted prompts, used by the
        // session watcher to attribute an on-disk transcript to this terminal.
        sentPrompts: [],
        // Best-effort current input line for prompts typed directly into xterm.
        inputBuffer: '',
        // Turn-lifecycle signal file appended to by the injected Claude hooks.
        signalPath: hookFiles?.signalPath ?? null,
        settingsPath: hookFiles?.settingsPath ?? null,
        signalReadOffset: 0,
        signalWatcher: null,
        subscribers: new Map(),
        hasTrackedSubscribers: false,
        exitPromise,
        resolveExit,
      };
      subscribeTerminalClient(session, event?.sender, input?.clientId);
      hookFilesOwnedBySession = true;
      terminalSessions.set(threadId, session);
      startTerminalSessionWatcher(threadId, session, projectPath);
      if (session.signalPath) startTerminalSignalWatcher(threadId, session);
      sendToAllWindows('terminal:activity', { threadId, kind: 'started' });

      ptyProcess.onData((data) => {
        // A fresh start/access-mode/project change can replace this PTY before its
        // final callbacks drain. Never let the superseded process write into
        // the replacement terminal's renderer stream.
        if (terminalSessions.get(threadId) !== session) return;
        appendTerminalScrollback(session, data);
        queueTerminalData(threadId, session, data);
      });
      ptyProcess.onExit(({ exitCode }) => {
        if (session.killEscalationTimer) {
          clearTimeout(session.killEscalationTimer);
          session.killEscalationTimer = null;
        }
        if (terminalSessions.get(threadId) === session) {
          flushPendingTerminalData(threadId, session);
        } else if (session.dataFlushTimer) {
          clearTimeout(session.dataFlushTimer);
          session.dataFlushTimer = null;
          session.pendingDataChunks = [];
          session.pendingDataChars = 0;
        }
        session.exited = true;
        session.exitCode = exitCode ?? null;
        session.resolveExit?.();
        const terminating = terminatingTerminalSessions.get(threadId);
        if (terminating) {
          terminating.delete(session);
          if (terminating.size === 0) terminatingTerminalSessions.delete(threadId);
        }
        // disposeTerminalSession removes the old session before killing it. If
        // another PTY now owns this thread id, its view must not receive the
        // old process's delayed exit event.
        if (terminalSessions.get(threadId) !== session) {
          clearTerminalScrollback(session);
          return;
        }
        if (session.sessionWatcher) {
          clearInterval(session.sessionWatcher);
          session.sessionWatcher = null;
        }
        // Exit is itself the terminal status signal; hook signals are moot now.
        disposeTerminalHookSignals(session);
        // Shrink exited PTY session to a lightweight bounded stub after the
        // grace window: drops PTY/buffers/watchers while preserving exited
        // status + claudeSessionId so revisiting an old terminal thread shows
        // the exited overlay instead of silently auto-respawning a PTY.
        session.exitedScrollbackTimer = setTimeout(() => {
          session.exitedScrollbackTimer = null;
          clearTerminalScrollback(session);
          if (terminalSessions.get(threadId) === session && session.exited) {
            terminalSessions.delete(threadId);
            terminalSessions.set(threadId, {
              exited: true,
              exitCode: session.exitCode ?? null,
              claudeSessionId: session.claudeSessionId ?? null,
              accessMode: session.accessMode,
              projectPath: session.projectPath,
              seq: session.seq,
              scrollbackChunks: [],
              scrollbackChars: 0,
              pendingDataChunks: [],
              pendingDataChars: 0,
            });
            // Cap retained exited stubs so multi-day sessions stay bounded.
            let exitedCount = 0;
            for (const [id, entry] of terminalSessions) {
              if (!entry.exited) continue;
              exitedCount += 1;
              if (exitedCount > 64) {
                terminalSessions.delete(id);
                terminalSessionEpochs.delete(id);
              }
            }
          }
        }, TERMINAL_EXITED_SCROLLBACK_TTL_MS);
        session.exitedScrollbackTimer.unref?.();
        // Broadcast terminal:exit to all windows: App.tsx updates thread status
        // and completion notifications even when the terminal pane is unmounted.
        sendToAllWindows('terminal:exit', { threadId, exitCode: exitCode ?? null });
      });

      return {
        ok: true,
        reattached: false,
        claudeSessionId,
        snapshot: readTerminalScrollback(session),
        seq: session.seq,
      };
    } catch (error) {
      console.error('terminal:ensure error', error);
      return { ok: false, error: error?.message ?? String(error) };
    } finally {
      if (hookFiles && !hookFilesOwnedBySession) {
        if (hookFiles.signalPath) void fs.unlink(hookFiles.signalPath).catch(() => {});
        if (hookFiles.settingsPath) void fs.unlink(hookFiles.settingsPath).catch(() => {});
      }
    }
  });

  // Renderer unmount detaches this mount's subscription so unmounted terminals
  // stop shipping terminal:data over IPC while scrollback still records in main.
  ipcMain.on('terminal:detach', (event, input) => {
    const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
    if (!threadId) return;
    const session = terminalSessions.get(threadId);
    if (!session) return;
    unsubscribeTerminalClient(session, event?.sender, input?.clientId);
  });

  // Raw keystrokes from the embedded xterm.
  ipcMain.handle('terminal:input', (_event, input) => {
    const session = terminalSessions.get(input?.threadId);
    if (!session || session.exited) return false;
    const data = String(input?.data ?? '');
    const submittedPrompt = trackTerminalPromptInput(session, data);
    session.pty.write(data);
    if (submittedPrompt) {
      sendToAllWindows('terminal:activity', { threadId: input.threadId, kind: 'prompt' });
    }
    return true;
  });

  ipcMain.handle('terminal:resize', (_event, input) => {
    const session = terminalSessions.get(input?.threadId);
    if (!session || session.exited) return false;
    const cols = Math.floor(Number(input?.cols));
    const rows = Math.floor(Number(input?.rows));
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return false;
    try {
      session.pty.resize(cols, rows);
    } catch {
      return false;
    }
    return true;
  });

  // GUI composer → TUI: deliver the draft as a bracketed paste (so multi-line
  // prompts land as one input) and press Enter once the TUI has ingested it —
  // exactly as if the user had typed it in the terminal.
  ipcMain.handle('terminal:sendPrompt', async (_event, input) => {
    const session = terminalSessions.get(input?.threadId);
    if (!session || session.exited) {
      return { ok: false, error: 'The Claude Code terminal is not running.' };
    }
    const text = String(input?.text ?? '').replace(/\r\n/g, '\n');
    if (!text.trim()) return { ok: false, error: 'Nothing to send' };
    rememberTerminalPrompt(session, text);
    session.inputBuffer = '';
    session.pty.write(`\x1b[200~${text}\x1b[201~`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (session.exited) return { ok: false, error: 'The Claude Code terminal exited.' };
    session.pty.write('\r');
    sendToAllWindows('terminal:activity', { threadId: input.threadId, kind: 'prompt' });
    return { ok: true };
  });

  ipcMain.handle('terminal:kill', (_event, threadId) => {
    if (typeof threadId !== 'string' || !threadId) return false;
    invalidateTerminalSession(threadId);
    return disposeTerminalSession(threadId);
  });


  return {
    disposeAllTerminalSessions,
    disposeTerminalSessionAndWait,
    invalidateTerminalSession,
    terminalSessions,
  };
}
