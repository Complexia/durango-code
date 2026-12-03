// Policy, access-mode gating, app allowlist scoping, and takeover state machine
// for native Desktop Control (Computer Use). Pure: no Electron or OS calls.

export const DESKTOP_CONTROL_SCOPE_MODES = Object.freeze(['all', 'allowed-apps']);
export const DESKTOP_CONTROL_TOOL_LOADING = Object.freeze(['auto', 'on-demand']);
export const TAKEOVER_STATES = Object.freeze(['idle', 'active', 'paused_by_user']);

export const DEFAULT_DESKTOP_CONTROL_SETTINGS = Object.freeze({
  enabled: false,
  scopeMode: 'all',
  allowedApps: Object.freeze([]),
  showHud: true,
  pauseOnTakeover: true,
  toolLoading: 'auto',
});

/** Sanitizes persisted or user-supplied Desktop Control settings. */
export const normalizeDesktopControlSettings = (raw) => {
  const input = raw && typeof raw === 'object' ? raw : {};
  const scopeMode = DESKTOP_CONTROL_SCOPE_MODES.includes(input.scopeMode) ? input.scopeMode : 'all';
  const toolLoading = DESKTOP_CONTROL_TOOL_LOADING.includes(input.toolLoading) ? input.toolLoading : 'auto';
  const seen = new Set();
  const allowedApps = [];
  if (Array.isArray(input.allowedApps)) {
    for (const item of input.allowedApps) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      allowedApps.push(trimmed);
    }
  }
  return {
    enabled: input.enabled === true,
    scopeMode,
    allowedApps,
    showHud: input.showHud !== false,
    pauseOnTakeover: input.pauseOnTakeover !== false,
    toolLoading,
  };
};

/**
 * Checks whether a Computer Use tool call is permitted given the thread's
 * access mode (`read-only` | `workspace-write` | `full-access`) and Settings.
 * - Disabled in Settings → refused for all tools.
 * - `read-only` → read-only tools only.
 * - `workspace-write` → read-only tools only; mutating desktop actions require `full-access`.
 * - `full-access` → all tools allowed when enabled in Settings.
 */
export const checkToolPolicy = ({
  toolName = 'computer_action',
  isReadOnly = false,
  accessMode = 'full-access',
  settings = DEFAULT_DESKTOP_CONTROL_SETTINGS,
} = {}) => {
  const normalized = normalizeDesktopControlSettings(settings);
  if (!normalized.enabled) {
    return {
      allowed: false,
      code: 'disabled',
      reason: 'Desktop Control is off. Enable "Allow agents to control your Mac" in Settings → Computer Use → Desktop Control.',
    };
  }
  if (isReadOnly) {
    return { allowed: true };
  }
  if (accessMode === 'read-only') {
    return {
      allowed: false,
      code: 'read_only',
      reason: `${toolName} cannot act on desktop apps in Read only mode. Only computer_state and computer_snapshot are available.`,
    };
  }
  if (accessMode !== 'full-access') {
    return {
      allowed: false,
      code: 'requires_full_access',
      reason: `${toolName} requires Full access mode to control desktop apps (current mode: ${accessMode}). Switch this thread to Full access, or use read-only computer_state / computer_snapshot.`,
    };
  }
  return { allowed: true };
};

export const canMutateDesktop = ({ accessMode = 'full-access', settings = DEFAULT_DESKTOP_CONTROL_SETTINGS } = {}) =>
  checkToolPolicy({ isReadOnly: false, accessMode, settings }).allowed;

const normalizeAppToken = (value) =>
  String(value ?? '')
    .trim()
    .replace(/\.app$/i, '')
    .toLowerCase();

/**
 * Returns true if `target` (an app name, bundleId, or window/app descriptor
 * `{ app?, appName?, name?, bundleId? }`) matches any entry in `allowedApps`.
 */
export const matchesAllowedApp = (target, allowedApps = []) => {
  if (!Array.isArray(allowedApps) || allowedApps.length === 0) return false;
  const candidates = [];
  if (typeof target === 'string') {
    candidates.push(target);
  } else if (target && typeof target === 'object') {
    if (target.app) candidates.push(target.app);
    if (target.appName) candidates.push(target.appName);
    if (target.name) candidates.push(target.name);
    if (target.bundleId) candidates.push(target.bundleId);
  }
  const normalizedCandidates = candidates.map(normalizeAppToken).filter(Boolean);
  if (normalizedCandidates.length === 0) return false;

  const allowedSet = new Set(allowedApps.map(normalizeAppToken).filter(Boolean));
  return normalizedCandidates.some((candidate) => allowedSet.has(candidate));
};

/**
 * Verifies a mutating action against the Allowed Apps setting.
 * When `scopeMode === 'all'`, every app is allowed.
 * When `scopeMode === 'allowed-apps'`, the target window/app must match an entry
 * by app name or bundleId.
 */
export const checkAppScope = (target, settings = DEFAULT_DESKTOP_CONTROL_SETTINGS) => {
  const normalized = normalizeDesktopControlSettings(settings);
  if (normalized.scopeMode !== 'allowed-apps') {
    return { allowed: true };
  }
  if (normalized.allowedApps.length === 0) {
    return {
      allowed: false,
      code: 'app_not_allowed',
      reason:
        'Desktop Control is restricted to Allowed apps only, but no apps are listed. Add allowed apps in Settings → Computer Use → Desktop Control.',
    };
  }
  const appLabel =
    typeof target === 'string'
      ? target.trim()
      : String(target?.app || target?.appName || target?.name || target?.bundleId || '').trim();
  if (!appLabel) {
    return {
      allowed: false,
      code: 'unknown_target_app',
      reason:
        'Desktop Control is restricted to Allowed apps only, and the target app could not be identified. Target a specific window or app in your allowlist.',
    };
  }
  if (!matchesAllowedApp(target, normalized.allowedApps)) {
    return {
      allowed: false,
      code: 'app_not_allowed',
      reason: `Desktop Control is restricted to Allowed apps only (${normalized.allowedApps.join(', ')}). "${appLabel}" is not allowed.`,
    };
  }
  return { allowed: true };
};

/**
 * Takeover state machine (`idle | active | paused_by_user`).
 * Supports instant abort callbacks when the user presses Esc, moves the mouse,
 * or clicks "Take Over" in the floating HUD.
 */
export const createTakeoverController = ({ onStateChange } = {}) => {
  let state = 'idle';
  let reason = null;
  let pausedAt = null;
  let activeThreadId = null;
  let activeMode = 'background'; // 'background' | 'screen'
  let lastAction = '';
  let updatedAt = Date.now();
  const takeoverListeners = new Set();

  const snapshot = () => ({
    state,
    reason,
    pausedAt,
    activeThreadId,
    activeMode,
    lastAction,
    updatedAt,
  });

  const emit = () => {
    updatedAt = Date.now();
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(snapshot());
      } catch {
        // listener errors must not disrupt CUA control flow
      }
    }
  };

  const assertCanAct = ({ signal } = {}) => {
    if (signal?.aborted) {
      const error = new Error('Computer Use action was cancelled.');
      error.code = 'ABORTED';
      throw error;
    }
    if (state === 'paused_by_user') {
      const why =
        reason === 'escape'
          ? 'you pressed Escape'
          : reason === 'mouse'
            ? 'you moved the mouse'
            : reason === 'hud'
              ? 'you clicked Take Over'
              : 'the user took over';
      const error = new Error(`Paused because ${why}. Wait for the user to resume Desktop Control before acting again.`);
      error.code = 'TAKEOVER_PAUSED';
      error.reason = reason;
      throw error;
    }
  };

  const beginSession = ({ threadId = null, mode = 'background', action = '' } = {}) => {
    assertCanAct();
    state = 'active';
    activeThreadId = threadId;
    activeMode = mode === 'screen' ? 'screen' : 'background';
    lastAction = String(action || '');
    emit();
    return snapshot();
  };

  const updateActivity = ({ mode, action } = {}) => {
    if (state !== 'active') return snapshot();
    if (mode === 'background' || mode === 'screen') activeMode = mode;
    if (typeof action === 'string') lastAction = action;
    emit();
    return snapshot();
  };

  const endSession = ({ threadId } = {}) => {
    if (state !== 'active') return snapshot();
    if (threadId && activeThreadId && activeThreadId !== threadId) return snapshot();
    state = 'idle';
    activeThreadId = null;
    activeMode = 'background';
    lastAction = '';
    emit();
    return snapshot();
  };

  const triggerTakeover = (takeoverReason = 'user') => {
    const alreadyPaused = state === 'paused_by_user';
    state = 'paused_by_user';
    reason = String(takeoverReason || 'user');
    pausedAt = Date.now();
    activeMode = 'background';
    emit();
    if (!alreadyPaused) {
      for (const listener of [...takeoverListeners]) {
        try {
          listener(reason, snapshot());
        } catch {
          // isolate listeners
        }
      }
    }
    return snapshot();
  };

  const resume = () => {
    if (state !== 'paused_by_user') return snapshot();
    state = 'idle';
    reason = null;
    pausedAt = null;
    activeThreadId = null;
    lastAction = '';
    emit();
    return snapshot();
  };

  const reset = () => {
    state = 'idle';
    reason = null;
    pausedAt = null;
    activeThreadId = null;
    activeMode = 'background';
    lastAction = '';
    emit();
    return snapshot();
  };

  const onTakeover = (listener) => {
    if (typeof listener !== 'function') return () => {};
    takeoverListeners.add(listener);
    return () => {
      takeoverListeners.delete(listener);
    };
  };

  return {
    getState: snapshot,
    assertCanAct,
    beginSession,
    updateActivity,
    endSession,
    triggerTakeover,
    resume,
    reset,
    onTakeover,
    get isPaused() {
      return state === 'paused_by_user';
    },
    get isActive() {
      return state === 'active';
    },
  };
};
