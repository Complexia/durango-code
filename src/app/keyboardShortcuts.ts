/**
 * Platform-aware keyboard shortcut helpers and focus/IME guards shared across
 * the renderer (global dispatcher, Command Palette, Composer, Model Picker,
 * BrowserPanel, and CodeWorkspace).
 */

export const isMacPlatform = (platformOverride?: string): boolean => {
  if (typeof platformOverride === 'string') {
    return /mac|iphone|ipad|ipod/i.test(platformOverride);
  }
  if (typeof navigator === 'undefined') return true;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    '';
  return /mac|iphone|ipad|ipod/i.test(platform);
};

export const formatShortcut = (
  key: string,
  options?: { shift?: boolean; alt?: boolean; mac?: boolean }
): string => {
  const mac = options?.mac ?? isMacPlatform();
  if (mac) {
    return `${options?.alt ? '⌥' : ''}${options?.shift ? '⇧' : ''}⌘${key}`;
  }
  const parts = ['Ctrl'];
  if (options?.alt) parts.push('Alt');
  if (options?.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
};

/** Adapts macOS-style badge strings like "⌘1" to "Ctrl+1" on Windows/Linux. */
export const formatPlatformShortcutBadge = (
  shortcut: string | undefined,
  mac = isMacPlatform()
): string | undefined => {
  if (!shortcut) return undefined;
  if (mac) return shortcut;
  return shortcut
    .replace(/⌘/g, 'Ctrl+')
    .replace(/⇧/g, 'Shift+')
    .replace(/⌥/g, 'Alt+');
};

export type KeyModifierEvent = {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
};

/**
 * Primary command modifier: Cmd on macOS, Ctrl on Windows/Linux.
 * Rejects Alt-modified combos (AltGr / option-character typing).
 */
export const isPrimaryMod = (
  event: KeyModifierEvent,
  mac = isMacPlatform()
): boolean => {
  if (event.altKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
};

export type ImeLikeEvent = {
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
  keyCode?: number;
};

/**
 * Returns true while an IME composition session is active (CJK, dead-key
 * accent entry, etc.). Key handlers must bail early so Enter/Arrow/Escape
 * confirm or cancel the IME candidate rather than submitting or closing UI.
 */
export const isImeComposingEvent = (event: ImeLikeEvent): boolean =>
  Boolean(event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229);

/**
 * True when keyboard focus is inside a text input, editor, or terminal where
 * letter/digit shortcuts (e.g. Ctrl+N / Ctrl+B / Ctrl+1) would collide with
 * editing or shell bindings.
 */
export const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!target || typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
    return true;
  }
  if (target.closest('.monaco-editor, .xterm')) {
    return true;
  }
  return false;
};

const NESTED_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '.modal-backdrop',
  '.model-picker-popover',
  '.image-lightbox',
  '.project-picker-backdrop',
  '.command-palette-backdrop',
].join(',');

/**
 * Returns true when any modal, alertdialog, menu, or popover is currently
 * mounted in the document. Used so Escape in Settings only closes Settings
 * once nested overlays have dismissed themselves.
 */
export const hasOpenModalOrPopover = (root: ParentNode | null = typeof document !== 'undefined' ? document : null): boolean => {
  if (!root || typeof root.querySelector !== 'function') return false;
  return root.querySelector(NESTED_OVERLAY_SELECTOR) !== null;
};

export const shouldCloseSettingsOnEscape = ({
  settingsOpen,
  commandPaletteOpen,
  defaultPrevented,
  isComposing,
  nestedOverlayOpen,
}: {
  settingsOpen: boolean;
  commandPaletteOpen: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  nestedOverlayOpen: boolean;
}): boolean =>
  settingsOpen && !commandPaletteOpen && !defaultPrevented && !isComposing && !nestedOverlayOpen;
