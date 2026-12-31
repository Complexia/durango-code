import type { LinkedFilePreview, WebLinkPreview } from '../types';

// Which link's preview card is on screen, and when it comes and goes. Links
// (MarkdownLink) report hovers here; one LinkPreviewHost draws the card, so a
// transcript full of links costs nothing until the pointer rests on one.

export type LinkPreviewTarget = {
  /** Opens the link, exactly like clicking it. */
  open: () => void;
  /** The title the markdown gave the link. */
  hint?: string;
} & (
  | { kind: 'web'; url: string }
  | { kind: 'file'; href: string; baseDirs: string[]; /** Lives on another computer: not read just for a hover. */ machineName?: string }
);

export type LinkPreviewPage =
  | (WebLinkPreview & { picture?: { src: string; width: number; height: number } })
  /** Nothing known beyond the address (private, local, or the site wouldn't say). */
  | { ok: false; icon?: string | null };
/** Undefined while loading, null for a file that isn't there. */
export type LinkPreviewData = LinkPreviewPage | LinkedFilePreview | null | undefined;

export type LinkPreviewState = {
  id: number;
  anchor: HTMLElement;
  /** The line of the link the pointer is on (links wrap). */
  rect: { left: number; right: number; top: number; bottom: number };
  pointerX: number;
  target: LinkPreviewTarget;
  closing: boolean;
};

export const linkPreviewTiming = {
  /** Asking starts before the card opens, so most cards open already filled in. */
  loadDelayMs: 70,
  openDelayMs: 300,
  /** With a card already open: long enough to cross another link on the way to the card. */
  switchDelayMs: 110,
  /** A card that would open empty waits this much longer for its content. */
  contentWaitMs: 260,
  closeDelayMs: 160,
  /** Matches link-preview-out in markdown.css. */
  exitMs: 120,
  foundTtlMs: 30 * 60_000,
  missingTtlMs: 2 * 60_000,
  fileTtlMs: 2_000,
};

// ---- What links point at

const ENTRIES_MAX = 200;
type Entry = { data: LinkPreviewData; expiresAt: number; loaded: Promise<void> };
const entries = new Map<string, Entry>();

const keyOf = (target: LinkPreviewTarget) =>
  target.kind === 'web' ? target.url : JSON.stringify([target.href, target.baseDirs]);

/** The page's image, once it can be painted; a broken one never leaves a hole in the card. */
const loadImage = async (src: string) => {
  const image = new Image();
  image.referrerPolicy = 'no-referrer';
  image.src = src;
  await image.decode();
  return { src, width: image.naturalWidth, height: image.naturalHeight };
};

const load = (target: LinkPreviewTarget) => {
  if (target.kind === 'file' && target.machineName) return;
  const key = keyOf(target);
  const known = entries.get(key);
  if (known && known.expiresAt > Date.now()) return;
  // Files change while agents work: what was shown stays until the new read is in.
  const entry: Entry = { data: target.kind === 'file' ? known?.data : undefined, expiresAt: Infinity, loaded: Promise.resolve() };
  const settle = (data: LinkPreviewData) => {
    entry.data = data;
    notify();
  };
  entry.loaded = (async () => {
    try {
      if (target.kind === 'file') {
        const file = await window.orion?.previewLinkedFile?.({ href: target.href, baseDirs: target.baseDirs });
        settle(file?.ok ? file : null);
        entry.expiresAt = Date.now() + linkPreviewTiming.fileTtlMs;
        return;
      }
      const page = await window.orion?.previewWebLink?.(target.url);
      if (!page?.ok) {
        settle(page ?? { ok: false });
        entry.expiresAt = Date.now() + linkPreviewTiming.missingTtlMs;
        return;
      }
      entry.expiresAt = Date.now() + linkPreviewTiming.foundTtlMs;
      if (page.image) {
        // The text doesn't wait for the image: it grows in above.
        const image = loadImage(page.image).catch(() => undefined);
        const first = await Promise.race([image, new Promise<null>((resolve) => setTimeout(resolve, 150, null))]);
        settle({ ...page, picture: first ?? undefined });
        if (first === null) {
          const picture = await image;
          if (picture) settle({ ...page, picture });
        }
        return;
      }
      settle(page);
    } catch {
      settle(target.kind === 'web' ? { ok: false } : null);
      entry.expiresAt = Date.now() + linkPreviewTiming.missingTtlMs;
    }
  })();
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > ENTRIES_MAX) entries.delete(entries.keys().next().value!);
};

export const readLinkPreview = (target: LinkPreviewTarget): LinkPreviewData =>
  target.kind === 'file' && target.machineName ? null : entries.get(keyOf(target))?.data;

/** A readable name from an address alone: `/docs/address-lookup-tables` → "Address lookup tables". */
export const titleFromPath = (path: string) => {
  const slug = path.split('/').pop()?.replace(/\.(?:html?|md|php|aspx?)$/i, '') ?? '';
  const words = slug.split(/[-_]+/).filter(Boolean);
  if (words.length < 2 || !words.every((word) => /^[a-z]+$/i.test(word) || /^\d{1,4}$/.test(word))) return '';
  const title = words.join(' ');
  return title[0].toUpperCase() + title.slice(1);
};

// ---- The card

let state: LinkPreviewState | null = null;
let nextId = 1;
/** The link the pointer or keyboard focus is on, whether or not its card is open yet. */
let armed: HTMLElement | null = null;
let loadTimer: number | undefined;
let openTimer: number | undefined;
let closeTimer: number | undefined;
let exitTimer: number | undefined;
const listeners = new Set<() => void>();
let version = 0;

const notify = () => {
  version += 1;
  for (const listener of listeners) listener();
};

export const subscribeLinkPreview = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const linkPreviewVersion = () => version;
export const readLinkPreviewState = () => state;

const disarm = () => {
  armed = null;
  window.clearTimeout(loadTimer);
  window.clearTimeout(openTimer);
};

const close = () => {
  window.clearTimeout(closeTimer);
  if (!state || state.closing) return;
  state = { ...state, closing: true };
  notify();
  exitTimer = window.setTimeout(() => {
    state = null;
    notify();
  }, linkPreviewTiming.exitMs);
};

/** Puts the card away now (scrolling, typing, a click, Escape). */
export const dismissLinkPreview = () => {
  disarm();
  close();
};

/** The pointer reached the card: it stays. */
export const holdLinkPreview = () => {
  window.clearTimeout(closeTimer);
  disarm();
};

export const leaveLinkPreview = () => {
  disarm();
  window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(close, linkPreviewTiming.closeDelayMs);
};

const lineRect = (anchor: HTMLElement, point: { x: number; y: number } | null) => {
  const rects = [...anchor.getClientRects()];
  return (
    (point && rects.find((rect) => point.y >= rect.top - 2 && point.y <= rect.bottom + 2 && point.x >= rect.left - 2 && point.x <= rect.right + 2)) ||
    rects[0]
  );
};

const show = (anchor: HTMLElement, target: LinkPreviewTarget, point: { x: number; y: number } | null) => {
  const rect = anchor.isConnected ? lineRect(anchor, point) : undefined;
  if (!rect || armed !== anchor) return;
  window.clearTimeout(exitTimer);
  window.clearTimeout(closeTimer);
  state = {
    id: nextId++,
    anchor,
    rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    pointerX: point?.x ?? rect.left,
    target,
    closing: false,
  };
  notify();
};

const arm = (anchor: HTMLElement, target: LinkPreviewTarget, point: () => { x: number; y: number } | null) => {
  if (armed === anchor || !listeners.size) return;
  disarm();
  armed = anchor;
  const open = state && !state.closing;
  if (open && state!.anchor === anchor) {
    // Back from the card or a gap between the link's lines.
    window.clearTimeout(closeTimer);
    return;
  }
  loadTimer = window.setTimeout(load, linkPreviewTiming.loadDelayMs, target);
  openTimer = window.setTimeout(async () => {
    load(target);
    if (readLinkPreview(target) === undefined) {
      const loaded = entries.get(keyOf(target))?.loaded;
      await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, linkPreviewTiming.contentWaitMs))]);
    }
    show(anchor, target, point());
  }, state ? linkPreviewTiming.switchDelayMs : linkPreviewTiming.openDelayMs);
};

// Chromium also reports the pointer entering whatever scrolls or streams in
// under it. Only a pointer that moved is somebody pointing at a link.
let lastPoint = { x: -1, y: -1 };
export const trackLinkPreviewPointer = (event: PointerEvent) => {
  lastPoint = { x: event.clientX, y: event.clientY };
};

/** For a link's pointerenter and pointermove. */
export const hoverLinkPreview = (
  event: { currentTarget: HTMLElement; clientX: number; clientY: number; buttons: number; pointerType: string },
  target: () => LinkPreviewTarget
) => {
  if (armed === event.currentTarget || event.buttons || event.pointerType === 'touch') return;
  if (event.clientX === lastPoint.x && event.clientY === lastPoint.y) return;
  lastPoint = { x: event.clientX, y: event.clientY };
  arm(event.currentTarget, target(), () => lastPoint);
};

/** For a link's focus: keyboard focus shows the card too, a click's focus doesn't. */
export const focusLinkPreview = (anchor: HTMLElement, target: () => LinkPreviewTarget) => {
  if (anchor.matches(':focus-visible')) arm(anchor, target(), () => null);
};

/** Where a card goes: over the link when it fits there, so it covers what was already read. */
export const placeLinkPreview = (
  { rect, pointerX }: Pick<LinkPreviewState, 'rect' | 'pointerX'>,
  { width, height }: { width: number; height: number },
  viewport: { width: number; height: number }
) => {
  const gap = 8;
  const margin = 10;
  const above = rect.top - gap - margin;
  const below = viewport.height - rect.bottom - gap - margin;
  const side: 'above' | 'below' = above >= height || above >= below ? 'above' : 'below';
  // A short link's card lines up with it; along a long one it follows the pointer.
  const start = rect.left - 14;
  const left = Math.max(start, Math.min(pointerX - width / 2, rect.right + 14 - width));
  return {
    side,
    left: Math.round(Math.max(margin, Math.min(left, viewport.width - width - margin))),
    top: Math.round(side === 'above' ? rect.top - gap : rect.bottom + gap),
    maxHeight: Math.max(80, Math.round(side === 'above' ? above : below)),
  };
};
