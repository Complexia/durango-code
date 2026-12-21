import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  PanelRightOpen,
  RotateCw,
  ShieldAlert,
  Wrench,
  X,
} from 'lucide-react';
import type { AgentActivity, McpAppDescriptor, McpAppToolResult } from '../store';
import type { McpAppToolAnnotations } from '../types';
import { resolveVisualTheme } from './visualDocument';
import { useNearViewport } from './useNearViewport';
import {
  buildMcpAppDocument,
  buildMcpAppHostContextChangedNotification,
  buildMcpAppInitializeResponse,
  buildMcpAppRpcError,
  buildMcpAppRpcResult,
  buildMcpAppStyleVariables,
  buildMcpAppThemeUpdateMessage,
  buildMcpAppToolInputNotification,
  buildMcpAppToolResultNotification,
  clampMcpAppHeight,
  generateMcpAppChannelToken,
  hasExternalMcpAppCsp,
  isAllowedMcpAppMessageOrigin,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_SANDBOX,
  parseMcpAppRpcMessage,
  type JsonRpcId,
  type McpAppDisplayMode,
} from './mcpAppDocument';

// Single shared ref-counted observer for all mounted MCP App cards so N cards
// don't attach 2N MutationObservers (including document.head subtree watches).
const mcpThemeListeners = new Set<() => void>();
let mcpThemeObserverCleanup: (() => void) | null = null;
const subscribeMcpHostThemeChange = (listener: () => void): (() => void) => {
  mcpThemeListeners.add(listener);
  if (!mcpThemeObserverCleanup && typeof document !== 'undefined') {
    const notify = () => {
      for (const cb of mcpThemeListeners) cb();
    };
    const rootObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(notify) : null;
    rootObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-appearance'],
    });
    const headObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(notify) : null;
    if (document.head) {
      headObserver?.observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: light)')
        : null;
    mediaQuery?.addEventListener?.('change', notify);
    mcpThemeObserverCleanup = () => {
      rootObserver?.disconnect();
      headObserver?.disconnect();
      mediaQuery?.removeEventListener?.('change', notify);
    };
  }
  return () => {
    mcpThemeListeners.delete(listener);
    if (mcpThemeListeners.size === 0 && mcpThemeObserverCleanup) {
      mcpThemeObserverCleanup();
      mcpThemeObserverCleanup = null;
    }
  };
};

const readHostTheme = (): { appearance: 'dark' | 'light'; vars: Record<string, string> } => {
  if (typeof document === 'undefined') return { appearance: 'dark', vars: {} };
  const root = document.documentElement;
  const style = getComputedStyle(root);
  let appearance: 'dark' | 'light' = 'dark';
  if (root.classList.contains('theme-light')) {
    appearance = 'light';
  } else if (root.classList.contains('theme-dark')) {
    appearance = 'dark';
  } else {
    const rawAppearance = root.dataset.appearance || root.dataset.theme || style.colorScheme || 'dark';
    appearance = rawAppearance.includes('light') ? 'light' : 'dark';
  }
  return {
    appearance,
    vars: resolveVisualTheme((name) => style.getPropertyValue(name)),
  };
};

const humanToolLabel = (name: string) => {
  const clean = name.replace(/^mcp__[^_]+__/, '').replace(/[_-]+/g, ' ').trim();
  if (!clean) return 'MCP App';
  return `${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
};

const formatFallbackOutput = (rawOutput?: string, toolResult?: McpAppToolResult): string => {
  if (rawOutput?.trim()) return rawOutput.trim();
  if (!toolResult) return '';
  if (typeof toolResult.text === 'string' && toolResult.text.trim()) return toolResult.text.trim();
  if (toolResult.structuredContent) {
    try {
      return JSON.stringify(toolResult.structuredContent, null, 2);
    } catch {}
  }
  if (Array.isArray(toolResult.content)) {
    const text = toolResult.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) return text;
  }
  return '';
};

const formatFallbackInput = (rawInput?: string, toolInput?: Record<string, unknown>): string => {
  if (rawInput?.trim()) return rawInput.trim();
  if (!toolInput || Object.keys(toolInput).length === 0) return '';
  try {
    return JSON.stringify(toolInput, null, 2);
  } catch {
    return '';
  }
};

const formatJsonPreview = (value: Record<string, unknown>): string => {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '{}';
  }
};

const ICON_BTN =
  'inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-white/10 hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/60 disabled:opacity-40';

const IconBtn: React.FC<{
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  testId?: string;
  children: React.ReactNode;
}> = ({ label, onClick, active = false, disabled = false, buttonRef, testId, children }) => (
  <button
    ref={buttonRef}
    type="button"
    onClick={onClick}
    disabled={disabled}
    title={label}
    aria-label={label}
    aria-pressed={active ? true : undefined}
    data-testid={testId}
    className={`${ICON_BTN}${active ? ' bg-white/10 text-[var(--text-primary)]' : ''}`}
  >
    {children}
  </button>
);

type LoadedResource = {
  html: string;
  mimeType: string;
  csp?: McpAppDescriptor['csp'];
  permissions?: McpAppDescriptor['permissions'];
  prefersBorder?: boolean;
  title?: string;
};

type IsolatedFrameHandle = {
  viewToken: string;
  frameUrl: string;
};

type PendingLink = { url: string; id?: JsonRpcId };
type PendingMessage = { text: string; id?: JsonRpcId };
type PendingToolCall = {
  requestId: number;
  id: JsonRpcId;
  resourceHandle: string;
  serverName: string;
  toolName: string;
  title?: string;
  description?: string;
  annotations?: McpAppToolAnnotations;
  arguments: Record<string, unknown>;
  approvalToken: string;
};

type ExpandedDisplayOwner = {
  id: string;
  mode: 'pip' | 'fullscreen';
  collapseToInline: () => void;
};

// Window/module-level coordinator ensuring at most one MCP App card owns
// expanded (`pip` / `fullscreen`) display mode at a time. User actions cleanly
// collapse any previously expanded card; unprompted app `ui/request-display-mode`
// requests from a background card cannot steal focus over an already-expanded card.
let activeExpandedOwner: ExpandedDisplayOwner | null = null;

export type McpAppSendMessageResult = { ok: boolean; error?: string };

export type McpAppVisualProps = {
  mcpApp: McpAppDescriptor;
  rawInput?: string;
  rawOutput?: string;
  status?: AgentActivity['status'];
  /** Optional async callback to send a user-confirmed `ui/message` prompt in the thread. */
  onSendMessage?: (text: string) => Promise<McpAppSendMessageResult>;
  /** Optional pre-loaded resource (used by inline embedded resources or tests). */
  initialResource?: LoadedResource | null;
};

/**
 * Sandboxed renderer for MCP Apps v2 (`SEP-1865` / `io.modelcontextprotocol/ui`).
 * - Zero-network inline apps render via `<iframe sandbox="allow-scripts" srcDoc=…>`.
 * - Apps declaring external HTTPS origins in `_meta.ui.csp` load from the
 *   isolated `durango-mcp-app://view/<token>` origin with exact HTTP CSP
 *   response headers, without weakening the main renderer CSP.
 * - Supports `inline`, docked side-panel (`pip`), and `fullscreen` display
 *   modes without unmounting the iframe, live light/dark theme syncing, and
 *   handle-bound confirmation-gated `tools/call` actions.
 */
export const McpAppVisual: React.FC<McpAppVisualProps> = React.memo(({
  mcpApp,
  rawInput,
  rawOutput,
  status = 'done',
  onSendMessage,
  initialResource = null,
}) => {
  const inlineInitial: LoadedResource | null = useMemo(() => {
    if (initialResource) return initialResource;
    if (mcpApp.inlineHtml) {
      return {
        html: mcpApp.inlineHtml,
        mimeType: mcpApp.mimeType || 'text/html;profile=mcp-app',
        csp: mcpApp.csp,
        permissions: mcpApp.permissions,
        title: mcpApp.title,
      };
    }
    return null;
  }, [initialResource, mcpApp.inlineHtml, mcpApp.mimeType, mcpApp.csp, mcpApp.permissions, mcpApp.title]);

  const [resource, setResource] = useState<LoadedResource | null>(inlineInitial);
  const [loading, setLoading] = useState(!inlineInitial);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [displayMode, setDisplayMode] = useState<McpAppDisplayMode>('inline');
  const [height, setHeight] = useState(MCP_APP_DEFAULT_HEIGHT);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [errors, setErrors] = useState<{ shown: string[]; more: number }>({ shown: [], more: 0 });
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const [confirmingLink, setConfirmingLink] = useState(false);
  const [pendingMessage, setPendingMessage] = useState<PendingMessage | null>(null);
  const [confirmingMessage, setConfirmingMessage] = useState(false);
  const [copiedMessage, setCopiedMessage] = useState(false);
  const [pendingToolCall, setPendingToolCall] = useState<PendingToolCall | null>(null);
  const [confirmingToolCall, setConfirmingToolCall] = useState(false);
  const [isolatedFrame, setIsolatedFrame] = useState<IsolatedFrameHandle | null>(null);
  const [preparingFrame, setPreparingFrame] = useState(false);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [hostAppearance, setHostAppearance] = useState<'dark' | 'light'>(() => readHostTheme().appearance);

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const holderRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  // Defer off-screen MCP App resource fetches until near viewport (SSR /
  // explicit initialResource / no IntersectionObserver mount immediately).
  const nearViewportObserved = useNearViewport(dialogRef, 400, true);
  const nearViewport =
    Boolean(inlineInitial) ||
    typeof IntersectionObserver === 'undefined' ||
    nearViewportObserved;
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const loadsRef = useRef(0);
  const initializedRef = useRef(false);
  const explicitSizeRef = useRef(false);
  const frameEpochRef = useRef(0);
  const toolCallRequestSeqRef = useRef(0);
  const displayModeRef = useRef<McpAppDisplayMode>(displayMode);
  const pendingLinkRef = useRef<PendingLink | null>(null);
  const pendingMessageRef = useRef<PendingMessage | null>(null);
  const pendingToolCallRef = useRef<PendingToolCall | null>(null);
  const lastSentThemeKeyRef = useRef<string>('');
  displayModeRef.current = displayMode;
  pendingLinkRef.current = pendingLink;
  pendingMessageRef.current = pendingMessage;
  pendingToolCallRef.current = pendingToolCall;
  const headingId = useId();
  const instanceId = useId();

  // Per-mount channel token that disambiguates sibling frames and reload
  // lifecycles alongside `event.source === iframe.contentWindow`; internal
  // bootstrap messages (auto-resize, display error text, Escape) remain
  // untrusted UI hints.
  const channelToken = useMemo(
    () => generateMcpAppChannelToken(),
    [reloadNonce, mcpApp.resourceUri, mcpApp.resourceHandle]
  );

  // Reset per-mount load/protocol state whenever a fresh <iframe> DOM node mounts.
  const attachFrameRef = useCallback((node: HTMLIFrameElement | null) => {
    if (node && node !== frameRef.current) {
      loadsRef.current = 0;
      initializedRef.current = false;
      explicitSizeRef.current = false;
    }
    frameRef.current = node;
  }, []);

  // Keep latest toolInput/toolResult and descriptor metadata in refs so
  // shallowly-cloned object props (csp/permissions) never tear down a live iframe.
  const toolInputRef = useRef(mcpApp.toolInput);
  const toolResultRef = useRef(mcpApp.toolResult);
  const descriptorMetaRef = useRef({
    mimeType: mcpApp.mimeType,
    csp: mcpApp.csp,
    permissions: mcpApp.permissions,
    title: mcpApp.title,
  });
  toolInputRef.current = mcpApp.toolInput;
  toolResultRef.current = mcpApp.toolResult;
  descriptorMetaRef.current = {
    mimeType: mcpApp.mimeType,
    csp: mcpApp.csp,
    permissions: mcpApp.permissions,
    title: mcpApp.title,
  };

  const postToApp = useCallback((payload: unknown) => {
    try {
      frameRef.current?.contentWindow?.postMessage(payload, '*');
    } catch {}
  }, []);

  const computeContainerDimensions = useCallback((mode: McpAppDisplayMode) => {
    const winHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
    const winWidth = typeof window !== 'undefined' ? window.innerWidth : undefined;
    const holderWidth = holderRef.current?.clientWidth || undefined;
    const holderHeight = holderRef.current?.clientHeight || undefined;
    if (mode === 'fullscreen') {
      return {
        width: holderWidth ?? winWidth,
        height: holderHeight ?? Math.max(400, winHeight - 48),
        maxHeight: winHeight,
      };
    }
    if (mode === 'pip') {
      return {
        width: holderWidth ?? 460,
        height: holderHeight ?? Math.max(320, winHeight - 120),
        maxHeight: Math.max(320, winHeight - 96),
      };
    }
    return {
      width: holderWidth,
      maxHeight: MCP_APP_MAX_HEIGHT,
    };
  }, []);

  const flushToolDataToApp = useCallback(() => {
    if (toolInputRef.current) {
      postToApp(buildMcpAppToolInputNotification(toolInputRef.current));
    }
    if (toolResultRef.current) {
      postToApp(buildMcpAppToolResultNotification(toolResultRef.current));
    }
  }, [postToApp]);

  const recordError = useCallback((message: string) => {
    setErrors((current) => {
      if (current.shown.includes(message)) return current;
      return current.shown.length < 3
        ? { ...current, shown: [...current.shown, message] }
        : { ...current, more: current.more + 1 };
    });
  }, []);

  const setDisplayModeSafe = useCallback(
    (nextMode: McpAppDisplayMode, source: 'user' | 'app' = 'user'): boolean => {
      if (nextMode === 'inline') {
        if (activeExpandedOwner?.id === instanceId) {
          activeExpandedOwner = null;
        }
        setDisplayMode('inline');
        return true;
      }
      if (activeExpandedOwner && activeExpandedOwner.id !== instanceId) {
        if (source === 'app') {
          // Background card must not steal expanded display mode over an
          // already-expanded MCP App card.
          return false;
        }
        const previous = activeExpandedOwner;
        activeExpandedOwner = null;
        previous.collapseToInline();
      }
      activeExpandedOwner = {
        id: instanceId,
        mode: nextMode,
        collapseToInline: () => setDisplayMode('inline'),
      };
      setCollapsed(false);
      setDisplayMode(nextMode);
      return true;
    },
    [instanceId]
  );

  // Release expanded-mode ownership on unmount.
  useEffect(
    () => () => {
      if (activeExpandedOwner?.id === instanceId) {
        activeExpandedOwner = null;
      }
    },
    [instanceId]
  );

  // Host-window Escape closes BOTH `fullscreen` and `pip` back to `inline`,
  // even when focus is outside the iframe or the iframe doesn't forward Escape.
  useEffect(() => {
    if (displayMode === 'inline' || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (activeExpandedOwner && activeExpandedOwner.id !== instanceId) return;
      event.preventDefault();
      event.stopPropagation();
      setDisplayModeSafe('inline', 'user');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [displayMode, instanceId, setDisplayModeSafe]);

  // Fetch `ui://` HTML resource from main process (or externalized inlineHtml
  // blob) once the card approaches the viewport.
  useEffect(() => {
    if (inlineInitial) {
      setResource(inlineInitial);
      setLoading(false);
      setLoadError(null);
      return undefined;
    }
    if (!nearViewport) {
      setResource(null);
      setLoading(true);
      setLoadError(null);
      return undefined;
    }
    let cancelled = false;
    setResource(null);
    setLoading(true);
    setLoadError(null);

    const loadResource = async () => {
      const meta = descriptorMetaRef.current;
      if (mcpApp.inlineHtmlBlob) {
        const blobReader = window.orion?.readThreadBlob;
        if (blobReader) {
          try {
            const blobRes = await blobReader(mcpApp.inlineHtmlBlob);
            if (cancelled) return;
            if (blobRes?.ok && typeof blobRes.html === 'string' && blobRes.html.trim()) {
              setResource({
                html: blobRes.html,
                mimeType: meta.mimeType || 'text/html;profile=mcp-app',
                csp: meta.csp,
                permissions: meta.permissions,
                title: meta.title,
              });
              setLoadError(null);
              return;
            }
          } catch {}
          if (cancelled) return;
        }
        // If no live handle exists to re-fetch from the MCP server, surface a clean error.
        if (!mcpApp.resourceHandle) {
          setResource(null);
          setLoadError('Could not load this saved MCP App view.');
          return;
        }
      }

      const fetcher = window.orion?.readMcpAppResource;
      if (!fetcher) {
        setResource(null);
        setLoadError('MCP App resource loader is unavailable.');
        return;
      }
      if (!mcpApp.resourceHandle) {
        setResource(null);
        setLoadError('This MCP App session handle is no longer active. Re-run the tool to load the interactive view.');
        return;
      }

      const result = await fetcher({
        resourceHandle: mcpApp.resourceHandle,
        resourceUri: mcpApp.resourceUri,
      });
      if (cancelled) return;
      if (result && result.ok) {
        // Strictly use ONLY the matched resource's own CSP (never fall back
        // to tool/result metadata when the resource omits `_meta.ui.csp`).
        setResource({
          html: result.html,
          mimeType: result.mimeType,
          csp: result.csp,
          permissions: result.permissions ?? meta.permissions,
          prefersBorder: result.prefersBorder,
          title: result.title ?? meta.title,
        });
        setLoadError(null);
      } else {
        setResource(null);
        setLoadError(result && !result.ok && result.error ? result.error : 'Could not load MCP App UI resource.');
      }
    };

    void loadResource()
      .catch((error) => {
        if (cancelled) return;
        setResource(null);
        setLoadError(error instanceof Error ? error.message : 'Could not load MCP App UI resource.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    inlineInitial,
    nearViewport,
    mcpApp.inlineHtmlBlob,
    mcpApp.resourceHandle,
    mcpApp.resourceUri,
    reloadNonce,
  ]);

  // Restrictive zero-network default whenever the loaded resource omits CSP.
  const effectiveCsp = resource?.csp ?? null;
  const initialTheme = useMemo(() => readHostTheme(), [reloadNonce, resource?.html]);

  const requiresIsolatedOrigin = Boolean(resource?.html && hasExternalMcpAppCsp(effectiveCsp));

  // When `_meta.ui.csp` declares external HTTPS domains, register the verified
  // document on the isolated `durango-mcp-app://view/<token>` origin so the
  // frame gets its own HTTP CSP header without loosening the main renderer CSP.
  // Fail closed on error: NEVER fall back to mounting an executable `srcDoc`
  // when isolated frame registration fails or is unavailable.
  useEffect(() => {
    if (!requiresIsolatedOrigin) {
      setIsolatedFrame(null);
      setFrameError(null);
      setPreparingFrame(false);
      return undefined;
    }
    if (!mcpApp.resourceHandle) {
      setIsolatedFrame(null);
      setPreparingFrame(false);
      setFrameError(
        'This MCP App requires an isolated frame, but its session handle is no longer active. Re-run the tool to load the interactive view.'
      );
      return undefined;
    }
    if (typeof window === 'undefined' || typeof window.orion?.createMcpAppFrame !== 'function') {
      setIsolatedFrame(null);
      setPreparingFrame(false);
      setFrameError('Isolated MCP App frame loader is unavailable.');
      return undefined;
    }
    let cancelled = false;
    let activeToken: string | null = null;
    setPreparingFrame(true);
    setIsolatedFrame(null);
    setFrameError(null);

    void window.orion
      .createMcpAppFrame({
        resourceHandle: mcpApp.resourceHandle,
        resourceUri: mcpApp.resourceUri,
        themeVars: initialTheme.vars,
        appearance: initialTheme.appearance,
        channelToken,
      })
      .then((res) => {
        if (cancelled) {
          if (res?.ok && res.viewToken) {
            void window.orion?.revokeMcpAppFrame?.({ viewToken: res.viewToken }).catch(() => {});
          }
          return;
        }
        if (res?.ok && res.frameUrl && res.viewToken) {
          activeToken = res.viewToken;
          setIsolatedFrame({ viewToken: res.viewToken, frameUrl: res.frameUrl });
          setFrameError(null);
        } else {
          // Fail closed: never mount an executable srcDoc fallback for external-CSP apps.
          setIsolatedFrame(null);
          setFrameError(
            (res && !res.ok && res.error) || 'Could not create isolated frame for external-CSP MCP App.'
          );
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setIsolatedFrame(null);
          setFrameError(
            error instanceof Error && error.message
              ? error.message
              : 'Could not create isolated frame for external-CSP MCP App.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setPreparingFrame(false);
      });

    return () => {
      cancelled = true;
      if (activeToken) {
        void window.orion?.revokeMcpAppFrame?.({ viewToken: activeToken }).catch(() => {});
      }
    };
  }, [
    requiresIsolatedOrigin,
    mcpApp.resourceHandle,
    mcpApp.resourceUri,
    initialTheme.vars,
    initialTheme.appearance,
    channelToken,
    reloadNonce,
  ]);

  const srcDoc = useMemo(() => {
    // Reserve executable `srcDoc` strictly for verified zero-network resources.
    if (!resource?.html || requiresIsolatedOrigin || isolatedFrame) return '';
    return buildMcpAppDocument(resource.html, {
      themeVars: initialTheme.vars,
      appearance: initialTheme.appearance,
      csp: null,
      channelToken,
    });
  }, [resource?.html, requiresIsolatedOrigin, isolatedFrame, initialTheme.vars, initialTheme.appearance, channelToken]);

  const effectiveLoadError = loadError || frameError;
  const frameReady = Boolean(
    !effectiveLoadError && (requiresIsolatedOrigin ? isolatedFrame?.frameUrl : !preparingFrame && srcDoc)
  );
  const frameSourceKey = isolatedFrame?.frameUrl || srcDoc;

  const revokeDroppedToolApproval = useCallback((pending: PendingToolCall | null) => {
    if (!pending?.resourceHandle || !pending.approvalToken) return;
    void window.orion
      ?.revokeMcpAppToolApproval?.({
        resourceHandle: pending.resourceHandle,
        approvalToken: pending.approvalToken,
      })
      .catch(() => {});
  }, []);

  // Reset per-frame state and revoke any dropped pending approval token on reload/unmount.
  useEffect(() => {
    frameEpochRef.current += 1;
    loadsRef.current = 0;
    initializedRef.current = false;
    explicitSizeRef.current = false;
    if (pendingToolCallRef.current) {
      revokeDroppedToolApproval(pendingToolCallRef.current);
      pendingToolCallRef.current = null;
    }
    pendingLinkRef.current = null;
    pendingMessageRef.current = null;
    setNavigatedAway(false);
    setPendingLink(null);
    setConfirmingLink(false);
    setPendingMessage(null);
    setConfirmingMessage(false);
    setPendingToolCall(null);
    setConfirmingToolCall(false);
    return () => {
      frameEpochRef.current += 1;
      if (pendingToolCallRef.current) {
        revokeDroppedToolApproval(pendingToolCallRef.current);
        pendingToolCallRef.current = null;
      }
    };
  }, [frameSourceKey, reloadNonce, revokeDroppedToolApproval]);

  // Push live tool-input updates after initialization.
  const toolInputKey = useMemo(() => {
    try {
      return JSON.stringify(mcpApp.toolInput ?? null);
    } catch {
      return '';
    }
  }, [mcpApp.toolInput]);

  useEffect(() => {
    if (!initializedRef.current || !toolInputRef.current) return;
    postToApp(buildMcpAppToolInputNotification(toolInputRef.current));
  }, [toolInputKey, postToApp]);

  // Push live tool-result updates after initialization.
  const toolResultKey = useMemo(() => {
    try {
      return JSON.stringify(mcpApp.toolResult ?? null);
    } catch {
      return '';
    }
  }, [mcpApp.toolResult]);

  useEffect(() => {
    if (!initializedRef.current || !toolResultRef.current) return;
    postToApp(buildMcpAppToolResultNotification(toolResultRef.current));
  }, [toolResultKey, postToApp]);

  // Notify app when displayMode flips between inline, pip, and fullscreen.
  useEffect(() => {
    if (!initializedRef.current) return undefined;
    const emitDims = () => {
      postToApp(
        buildMcpAppHostContextChangedNotification({
          displayMode,
          containerDimensions: computeContainerDimensions(displayMode),
        })
      );
    };
    emitDims();
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(emitDims) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    };
  }, [displayMode, postToApp, computeContainerDimensions]);

  // Live theme syncing: watch Durango Code's active theme class, data attributes,
  // and dynamic theme <style> nodes, and immediately push `host-context-changed`
  // + live CSS variables to the open iframe without reloading it.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const syncTheme = () => {
      timerId = null;
      const next = readHostTheme();
      const styleVars = buildMcpAppStyleVariables(next.vars, next.appearance);
      const fingerprint = JSON.stringify({ appearance: next.appearance, vars: styleVars });
      if (fingerprint === lastSentThemeKeyRef.current) return;
      lastSentThemeKeyRef.current = fingerprint;
      setHostAppearance(next.appearance);
      if (frameRef.current?.contentWindow) {
        postToApp(buildMcpAppThemeUpdateMessage(channelToken, next.appearance, styleVars));
        if (initializedRef.current) {
          postToApp(
            buildMcpAppHostContextChangedNotification({
              theme: next.appearance,
              styles: styleVars,
            })
          );
        }
      }
    };

    const scheduleSync = () => {
      if (timerId !== null) return;
      timerId = setTimeout(syncTheme, 0);
    };

    const seed = readHostTheme();
    const seedVars = buildMcpAppStyleVariables(seed.vars, seed.appearance);
    lastSentThemeKeyRef.current = JSON.stringify({ appearance: seed.appearance, vars: seedVars });
    setHostAppearance(seed.appearance);

    const unsubscribe = subscribeMcpHostThemeChange(scheduleSync);
    return () => {
      if (timerId !== null) clearTimeout(timerId);
      unsubscribe();
    };
  }, [channelToken, postToApp]);

  // Fullscreen <dialog> management (keeps the exact same iframe DOM node alive
  // across inline <-> pip <-> fullscreen transitions).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (displayMode !== 'fullscreen') {
      if (dialog.open) dialog.close();
      return;
    }
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        setDisplayModeSafe('inline', 'user');
        return;
      }
    }
    closeRef.current?.focus();
  }, [displayMode, setDisplayModeSafe]);

  // Handle app-initiated `tools/call` through the handle-bound main-process gate.
  const handleAppToolCall = useCallback(
    async (id: JsonRpcId, toolName: string, toolArgs: Record<string, unknown>) => {
      const caller = window.orion?.callMcpAppTool;
      const handle = mcpApp.resourceHandle;
      if (!caller || !handle) {
        postToApp(
          buildMcpAppRpcError(
            id,
            -32601,
            'App-initiated tool calls are unavailable for this MCP App session.'
          )
        );
        return;
      }
      const epoch = frameEpochRef.current;
      try {
        const outcome = await caller({
          resourceHandle: handle,
          toolName,
          arguments: toolArgs,
        });
        if (frameEpochRef.current !== epoch) {
          if (outcome && !outcome.ok && outcome.needsConfirmation && outcome.approvalToken) {
            void window.orion
              ?.revokeMcpAppToolApproval?.({
                resourceHandle: handle,
                approvalToken: outcome.approvalToken,
              })
              .catch(() => {});
          }
          return;
        }
        if (outcome && outcome.ok) {
          postToApp(buildMcpAppRpcResult(id, outcome.result));
          return;
        }
        if (outcome && !outcome.ok && outcome.needsConfirmation) {
          if (pendingToolCallRef.current) {
            void window.orion
              ?.revokeMcpAppToolApproval?.({
                resourceHandle: handle,
                approvalToken: outcome.approvalToken,
              })
              .catch(() => {});
            postToApp(
              buildMcpAppRpcError(id, -32002, 'Another tool call confirmation is already pending.')
            );
            return;
          }
          const requestId = (toolCallRequestSeqRef.current += 1);
          const next: PendingToolCall = {
            requestId,
            id,
            resourceHandle: handle,
            serverName: outcome.tool.serverName,
            toolName: outcome.tool.toolName,
            title: outcome.tool.title,
            description: outcome.tool.description,
            annotations: outcome.tool.annotations,
            arguments: toolArgs,
            approvalToken: outcome.approvalToken,
          };
          pendingToolCallRef.current = next;
          setPendingToolCall(next);
          return;
        }
        postToApp(
          buildMcpAppRpcError(
            id,
            (outcome && !outcome.ok && outcome.code) || -32000,
            (outcome && !outcome.ok && outcome.error) || 'Tool call failed.'
          )
        );
      } catch (error) {
        if (frameEpochRef.current !== epoch) return;
        postToApp(
          buildMcpAppRpcError(
            id,
            -32000,
            error instanceof Error ? error.message : 'Tool call failed.'
          )
        );
      }
    },
    [mcpApp.resourceHandle, postToApp]
  );

  // SEP-1865 JSON-RPC 2.0 window.postMessage host bridge.
  useEffect(() => {
    if (!frameReady || navigatedAway) return undefined;

    const onMessage = (event: MessageEvent) => {
      // Strictly accept messages ONLY from this iframe's exact contentWindow
      // AND opaque sandbox origin ('null').
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      if (!isAllowedMcpAppMessageOrigin(event.origin)) return;

      const parsed = parseMcpAppRpcMessage(event.data, { expectedChannelToken: channelToken });
      if (!parsed) return;

      switch (parsed.kind) {
        case 'initialize': {
          const currentTheme = readHostTheme();
          const styleVars = buildMcpAppStyleVariables(currentTheme.vars, currentTheme.appearance);
          lastSentThemeKeyRef.current = JSON.stringify({
            appearance: currentTheme.appearance,
            vars: styleVars,
          });
          postToApp(
            buildMcpAppInitializeResponse(parsed.id, {
              theme: currentTheme.appearance,
              styles: styleVars,
              displayMode: displayModeRef.current,
              containerDimensions: computeContainerDimensions(displayModeRef.current),
            })
          );
          initializedRef.current = true;
          flushToolDataToApp();
          break;
        }
        case 'initialized': {
          // SEP-1865: views may finish wiring listeners after `ui/initialize`
          // and before sending `ui/notifications/initialized` — always flush
          // the latest tool-input and tool-result here.
          initializedRef.current = true;
          flushToolDataToApp();
          break;
        }
        case 'size-changed': {
          explicitSizeRef.current = true;
          setHeight(clampMcpAppHeight(parsed.height));
          break;
        }
        case 'internal-auto-resize': {
          if (!explicitSizeRef.current) {
            setHeight(clampMcpAppHeight(parsed.height));
          }
          break;
        }
        case 'request-display-mode': {
          const granted = setDisplayModeSafe(parsed.mode, 'app');
          if (parsed.id !== undefined) {
            if (granted) {
              postToApp(buildMcpAppRpcResult(parsed.id, { mode: parsed.mode }));
            } else {
              postToApp(
                buildMcpAppRpcError(parsed.id, -32002, 'Another MCP App is currently expanded.')
              );
            }
          }
          break;
        }
        case 'invalid-display-mode': {
          if (parsed.id !== undefined) {
            postToApp(
              buildMcpAppRpcError(
                parsed.id,
                -32602,
                'Display mode must be one of "inline", "pip", or "fullscreen".'
              )
            );
          }
          break;
        }
        case 'open-link': {
          // Freeze active link confirmation: never silently overwrite a pending
          // prompt (prevents click-race spoofing).
          if (pendingLinkRef.current) {
            if (parsed.id !== undefined) {
              postToApp(buildMcpAppRpcError(parsed.id, -32002, 'Another link confirmation is already pending.'));
            }
            break;
          }
          const next = { url: parsed.url, id: parsed.id };
          pendingLinkRef.current = next;
          setPendingLink(next);
          break;
        }
        case 'invalid-open-link': {
          if (parsed.id !== undefined) {
            postToApp(buildMcpAppRpcError(parsed.id, -32602, 'Only http and https URLs can be opened.'));
          }
          break;
        }
        case 'message': {
          // Freeze active message confirmation: never silently overwrite a
          // pending prompt while the user is reviewing it.
          if (pendingMessageRef.current) {
            if (parsed.id !== undefined) {
              postToApp(buildMcpAppRpcError(parsed.id, -32002, 'Another message confirmation is already pending.'));
            }
            break;
          }
          const next = { text: parsed.text, id: parsed.id };
          pendingMessageRef.current = next;
          setPendingMessage(next);
          break;
        }
        case 'invalid-message': {
          if (parsed.id !== undefined) {
            postToApp(buildMcpAppRpcError(parsed.id, -32602, 'ui/message requires a non-empty user text message.'));
          }
          break;
        }
        case 'tool-call': {
          void handleAppToolCall(parsed.id, parsed.name, parsed.arguments);
          break;
        }
        case 'invalid-tool-call': {
          if (parsed.id !== undefined) {
            postToApp(
              buildMcpAppRpcError(parsed.id, -32602, 'tools/call requires a valid tool name and JSON object arguments.')
            );
          }
          break;
        }
        case 'unsupported': {
          postToApp(buildMcpAppRpcError(parsed.id, -32601, `Unsupported host method: ${parsed.method}`));
          break;
        }
        case 'internal-error': {
          recordError(parsed.message);
          break;
        }
        case 'internal-escape': {
          if (displayModeRef.current !== 'inline') setDisplayModeSafe('inline', 'user');
          break;
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    frameReady,
    navigatedAway,
    channelToken,
    postToApp,
    flushToolDataToApp,
    recordError,
    computeContainerDimensions,
    setDisplayModeSafe,
    handleAppToolCall,
  ]);

  const handleFrameLoad = useCallback(() => {
    loadsRef.current += 1;
    if (loadsRef.current > 1) {
      setNavigatedAway(true);
      recordError('The MCP App tried to navigate away and was stopped.');
    }
  }, [recordError]);

  const handleReload = useCallback(() => {
    setErrors({ shown: [], more: 0 });
    setNavigatedAway(false);
    setReloadNonce((n) => n + 1);
  }, []);

  const handleConfirmLink = useCallback(async () => {
    const active = pendingLinkRef.current;
    if (!active || confirmingLink) return;
    const epoch = frameEpochRef.current;
    setConfirmingLink(true);
    try {
      const outcome = await window.orion?.openExternalUrl?.(active.url);
      if (frameEpochRef.current !== epoch || pendingLinkRef.current !== active) return;
      const ok = outcome?.ok === true;
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, ok ? {} : { isError: true }));
      }
      if (!ok && outcome?.error) recordError(outcome.error);
    } catch {
      if (frameEpochRef.current !== epoch || pendingLinkRef.current !== active) return;
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
      }
    } finally {
      if (frameEpochRef.current === epoch && pendingLinkRef.current === active) {
        pendingLinkRef.current = null;
        setPendingLink(null);
        setConfirmingLink(false);
      }
    }
  }, [confirmingLink, postToApp, recordError]);

  const handleDismissLink = useCallback(() => {
    const active = pendingLinkRef.current;
    if (confirmingLink) return;
    if (active?.id !== undefined) {
      postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
    }
    pendingLinkRef.current = null;
    setPendingLink(null);
  }, [confirmingLink, postToApp]);

  const handleConfirmMessage = useCallback(async () => {
    const active = pendingMessageRef.current;
    if (!active || confirmingMessage) return;
    const epoch = frameEpochRef.current;
    setConfirmingMessage(true);
    try {
      if (onSendMessage) {
        const outcome = await onSendMessage(active.text);
        if (frameEpochRef.current !== epoch || pendingMessageRef.current !== active) return;
        const ok = outcome?.ok === true;
        if (active.id !== undefined) {
          postToApp(buildMcpAppRpcResult(active.id, ok ? {} : { isError: true }));
        }
        if (!ok && outcome?.error) recordError(outcome.error);
      } else {
        // Copying to clipboard is NOT sending a chat message: never reply
        // JSON-RPC success (`{}`) for a chat send when only copying.
        await navigator.clipboard?.writeText(active.text).catch(() => {});
        if (frameEpochRef.current !== epoch || pendingMessageRef.current !== active) return;
        setCopiedMessage(true);
        window.setTimeout(() => setCopiedMessage(false), 1500);
        if (active.id !== undefined) {
          postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
        }
      }
    } catch {
      if (frameEpochRef.current !== epoch || pendingMessageRef.current !== active) return;
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
      }
    } finally {
      if (frameEpochRef.current === epoch && pendingMessageRef.current === active) {
        pendingMessageRef.current = null;
        setPendingMessage(null);
        setConfirmingMessage(false);
      }
    }
  }, [confirmingMessage, onSendMessage, postToApp, recordError]);

  const handleDismissMessage = useCallback(() => {
    const active = pendingMessageRef.current;
    if (confirmingMessage) return;
    if (active?.id !== undefined) {
      postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
    }
    pendingMessageRef.current = null;
    setPendingMessage(null);
  }, [confirmingMessage, postToApp]);

  const handleApproveToolCall = useCallback(
    async (scope: 'once' | 'card') => {
      const active = pendingToolCallRef.current;
      const handle = active?.resourceHandle ?? mcpApp.resourceHandle;
      const caller = window.orion?.callMcpAppTool;
      if (!active || confirmingToolCall) return;
      const { requestId, approvalToken } = active;
      const epoch = frameEpochRef.current;
      if (!handle || !caller) {
        postToApp(buildMcpAppRpcError(active.id, -32601, 'MCP App tool execution is unavailable.'));
        if (frameEpochRef.current === epoch && pendingToolCallRef.current?.requestId === requestId) {
          pendingToolCallRef.current = null;
          setPendingToolCall(null);
        }
        return;
      }
      setConfirmingToolCall(true);
      try {
        const outcome = await caller({
          resourceHandle: handle,
          toolName: active.toolName,
          arguments: active.arguments,
          approvalToken,
          approvalScope: scope,
        });
        if (frameEpochRef.current !== epoch || pendingToolCallRef.current?.requestId !== requestId) return;
        if (outcome && outcome.ok) {
          postToApp(buildMcpAppRpcResult(active.id, outcome.result));
        } else {
          const errorCode = outcome && !outcome.ok && 'code' in outcome ? outcome.code : undefined;
          const errorMessage = outcome && !outcome.ok && 'error' in outcome ? outcome.error : undefined;
          postToApp(
            buildMcpAppRpcError(
              active.id,
              errorCode || -32000,
              errorMessage || 'Tool call failed.'
            )
          );
        }
      } catch (error) {
        if (frameEpochRef.current !== epoch || pendingToolCallRef.current?.requestId !== requestId) return;
        postToApp(
          buildMcpAppRpcError(
            active.id,
            -32000,
            error instanceof Error ? error.message : 'Tool call failed.'
          )
        );
      } finally {
        if (frameEpochRef.current === epoch && pendingToolCallRef.current?.requestId === requestId) {
          pendingToolCallRef.current = null;
          setPendingToolCall(null);
          setConfirmingToolCall(false);
        }
      }
    },
    [confirmingToolCall, mcpApp.resourceHandle, postToApp]
  );

  const handleDenyToolCall = useCallback(() => {
    const active = pendingToolCallRef.current;
    if (confirmingToolCall) return;
    if (active) {
      revokeDroppedToolApproval(active);
      postToApp(buildMcpAppRpcError(active.id, -32001, 'User denied tool execution.'));
    }
    pendingToolCallRef.current = null;
    setPendingToolCall(null);
  }, [confirmingToolCall, postToApp, revokeDroppedToolApproval]);

  const title = resource?.title || mcpApp.title || humanToolLabel(mcpApp.toolName);
  const fallbackInput = useMemo(
    () => formatFallbackInput(rawInput, mcpApp.toolInput),
    [rawInput, mcpApp.toolInput]
  );
  const fallbackOutput = useMemo(
    () => formatFallbackOutput(rawOutput, mcpApp.toolResult),
    [rawOutput, mcpApp.toolResult]
  );
  const isFullscreen = displayMode === 'fullscreen';
  const isPip = displayMode === 'pip';
  const isExpandedView = isFullscreen || isPip;
  const isBodyHidden = collapsed && !isExpandedView;

  const header = (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-1.5">
      <button
        type="button"
        onClick={() => (isExpandedView ? setDisplayModeSafe('inline', 'user') : setCollapsed((v) => !v))}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        aria-expanded={!isBodyHidden}
        title={
          isExpandedView
            ? 'Return inline'
            : isBodyHidden
              ? 'Expand MCP App'
              : 'Collapse MCP App'
        }
        data-testid="mcp-app-collapse-toggle"
      >
        {!isExpandedView && (
          <span className="shrink-0 text-[var(--text-muted)]">
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </span>
        )}
        <AppWindow size={13} className="shrink-0 text-[var(--accent)]" />
        <span
          id={isFullscreen ? headingId : undefined}
          className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]"
        >
          {title}
        </span>
        <span className="shrink-0 rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-px font-mono text-[10.5px] text-[var(--text-secondary)]">
          {mcpApp.serverName}
        </span>
        {isPip && (
          <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-base)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
            Side panel
          </span>
        )}
        {status === 'running' && (
          <span className="shrink-0 text-[11px] text-[var(--text-muted)]">Running…</span>
        )}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <IconBtn label={rawOpen ? 'Hide raw output' : 'View raw output'} active={rawOpen} onClick={() => setRawOpen((v) => !v)}>
          <Code2 size={13} />
        </IconBtn>
        <IconBtn label="Reload MCP App" onClick={handleReload}>
          <RotateCw size={12} />
        </IconBtn>
        {!isPip && (
          <IconBtn
            label={isFullscreen ? 'Dock to side panel' : 'Open in side panel'}
            onClick={() => setDisplayModeSafe('pip', 'user')}
            testId="mcp-app-pip-btn"
          >
            <PanelRightOpen size={12} />
          </IconBtn>
        )}
        {!isFullscreen && (
          <IconBtn
            label="Fullscreen"
            onClick={() => setDisplayModeSafe('fullscreen', 'user')}
            testId="mcp-app-fullscreen-btn"
          >
            <Maximize2 size={12} />
          </IconBtn>
        )}
        {isExpandedView && (
          <IconBtn
            label={isFullscreen ? 'Exit fullscreen' : 'Return inline'}
            onClick={() => setDisplayModeSafe('inline', 'user')}
            buttonRef={isFullscreen ? closeRef : undefined}
            testId="mcp-app-inline-btn"
          >
            {isFullscreen ? <X size={14} /> : <Minimize2 size={12} />}
          </IconBtn>
        )}
      </div>
    </div>
  );

  const dialogClassName = isFullscreen
    ? 'fixed inset-0 m-0 flex h-screen max-h-none w-screen max-w-none flex-col overflow-hidden border-0 bg-[var(--bg-base)] text-inherit backdrop:bg-black/70'
    : isPip
      ? 'fixed right-4 top-14 bottom-4 z-40 m-0 flex w-[min(460px,calc(100vw-2rem))] max-h-none max-w-none flex-col overflow-hidden rounded-[var(--radius-xl)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-0 text-inherit shadow-2xl'
      : 'm-0 block h-auto max-h-none w-full max-w-none overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-0 text-inherit';

  return (
    <div
      className="mcp-app-visual my-2"
      data-testid="mcp-app-visual"
      data-resource-uri={mcpApp.resourceUri}
      data-display-mode={displayMode}
    >
      {isPip ? (
        <div
          className="flex items-center justify-between gap-2 rounded-[var(--radius-lg)] border border-dashed border-[var(--border-default)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-[12px] text-[var(--text-secondary)]"
          data-testid="mcp-app-pip-placeholder"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AppWindow size={13} className="shrink-0 text-[var(--accent)]" />
            <span className="truncate font-medium text-[var(--text-primary)]">{title}</span>
            <span className="shrink-0 text-[var(--text-muted)]">is open in the side panel</span>
          </span>
          <button
            type="button"
            onClick={() => setDisplayModeSafe('inline', 'user')}
            className="shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] transition hover:bg-white/10"
          >
            Return inline
          </button>
        </div>
      ) : null}

      <dialog
        key="mcp-app-dialog"
        ref={dialogRef}
        role={isFullscreen ? undefined : 'group'}
        aria-modal={isFullscreen ? true : undefined}
        aria-label={isFullscreen ? undefined : `${title} (${mcpApp.serverName})`}
        aria-labelledby={isFullscreen ? headingId : undefined}
        onClose={(event) => {
          if (isFullscreen && !event.currentTarget.open) setDisplayModeSafe('inline', 'user');
        }}
        onKeyDown={(event) => {
          if (isExpandedView && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setDisplayModeSafe('inline', 'user');
          }
        }}
        className={dialogClassName}
      >
        {header}

        {/* Keep the iframe mounted and hidden via CSS while collapsed so
            re-expanding preserves app state and never triggers a bogus second load. */}
        <div
          ref={holderRef}
          aria-hidden={isBodyHidden || undefined}
          className={
            isBodyHidden
              ? 'hidden'
              : isExpandedView
                ? 'relative min-h-0 w-full flex-1 overflow-hidden'
                : 'relative w-full overflow-hidden'
          }
          style={!isExpandedView && !isBodyHidden && !effectiveLoadError && !loading && !preparingFrame ? { height } : undefined}
          data-testid="mcp-app-body"
        >
          {loading || preparingFrame ? (
            <div
              className="flex h-[140px] flex-col items-center justify-center gap-2 px-4 text-[12px] text-[var(--text-muted)]"
              data-testid="mcp-app-loading"
            >
              <div className="h-2 w-32 animate-pulse rounded bg-white/10" />
              <span>Loading {mcpApp.serverName} app…</span>
            </div>
          ) : effectiveLoadError ? (
            <div className="space-y-2 p-3 text-[12px]" data-testid="mcp-app-error">
              <div className="flex items-start gap-2 text-[var(--text-secondary)]">
                <AlertCircle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--text-primary)]">Could not load interactive MCP App</div>
                  <div className="mt-0.5 text-[var(--text-muted)]">{effectiveLoadError}</div>
                </div>
                {(mcpApp.resourceHandle || mcpApp.inlineHtmlBlob) && (
                  <button
                    type="button"
                    onClick={handleReload}
                    className="shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1 text-[11.5px] text-[var(--text-primary)] transition hover:bg-white/10"
                  >
                    Retry
                  </button>
                )}
              </div>
              {fallbackOutput && (
                <pre className="max-h-[260px] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {fallbackOutput}
                </pre>
              )}
            </div>
          ) : navigatedAway ? (
            <div role="note" className="grid h-full min-h-[100px] w-full place-items-center p-4 text-center text-[12px] text-[var(--text-muted)]">
              This MCP App tried to navigate away and was stopped. Use Reload to run it again.
            </div>
          ) : isolatedFrame?.frameUrl ? (
            <iframe
              key={`${reloadNonce}:${mcpApp.resourceUri}:isolated:${isolatedFrame.viewToken}`}
              ref={attachFrameRef}
              title={`${title} (${mcpApp.serverName})`}
              src={isolatedFrame.frameUrl}
              sandbox={MCP_APP_SANDBOX}
              allow=""
              referrerPolicy="no-referrer"
              onLoad={handleFrameLoad}
              className="block h-full w-full border-0 bg-transparent"
              style={{ colorScheme: hostAppearance }}
              data-testid="mcp-app-frame"
              data-frame-mode="isolated"
            />
          ) : !requiresIsolatedOrigin && srcDoc ? (
            <iframe
              key={`${reloadNonce}:${mcpApp.resourceUri}:srcdoc`}
              ref={attachFrameRef}
              title={`${title} (${mcpApp.serverName})`}
              srcDoc={srcDoc}
              sandbox={MCP_APP_SANDBOX}
              allow=""
              referrerPolicy="no-referrer"
              onLoad={handleFrameLoad}
              className="block h-full w-full border-0 bg-transparent"
              style={{ colorScheme: hostAppearance }}
              data-testid="mcp-app-frame"
              data-frame-mode="srcdoc"
            />
          ) : null}
        </div>

        {mcpApp.toolResult?.truncated && (
          <div
            role="status"
            className="flex shrink-0 items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-1.5 text-[11.5px] text-[var(--text-secondary)]"
            data-testid="mcp-app-truncated"
          >
            <AlertCircle size={13} className="shrink-0 text-[var(--warning)]" />
            <span className="min-w-0 flex-1">
              {mcpApp.toolResult.truncationError || 'Tool result exceeded the inline MCP App payload limit.'}
            </span>
            <button
              type="button"
              onClick={() => setRawOpen(true)}
              className="shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-white/10"
            >
              View raw output
            </button>
          </div>
        )}

        {pendingToolCall && (
          <div
            role="alert"
            className="flex shrink-0 flex-col gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-[12px] text-[var(--text-secondary)]"
            data-testid="mcp-app-tool-prompt"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {pendingToolCall.annotations?.destructiveHint ? (
                  <ShieldAlert size={14} className="shrink-0 text-[var(--danger)]" />
                ) : (
                  <Wrench size={13} className="shrink-0 text-[var(--accent)]" />
                )}
                <span className="font-medium text-[var(--text-primary)]">
                  Allow MCP App to run tool?
                </span>
                <span className="rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-px font-mono text-[10.5px] text-[var(--text-secondary)]">
                  {pendingToolCall.serverName}
                </span>
                <code className="rounded bg-[var(--bg-base)] px-1.5 py-px font-mono text-[11px] text-[var(--text-primary)]">
                  {pendingToolCall.toolName}
                </code>
                {pendingToolCall.annotations?.destructiveHint ? (
                  <span className="rounded-full border border-[var(--danger)]/40 bg-[var(--danger)]/15 px-1.5 py-px text-[10px] font-medium text-[var(--danger)]">
                    Destructive
                  </span>
                ) : pendingToolCall.annotations?.readOnlyHint ? (
                  <span
                    className="rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-px text-[10px] text-[var(--text-muted)]"
                    title="Server-declared hint (unverified)"
                    data-testid="mcp-app-tool-readonly-hint"
                  >
                    Read-only hint
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={confirmingToolCall}
                  onClick={() => void handleApproveToolCall('once')}
                  data-testid="mcp-app-tool-allow-once"
                  className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {confirmingToolCall ? 'Running…' : 'Allow Once'}
                </button>
                <button
                  type="button"
                  disabled={confirmingToolCall}
                  onClick={() => void handleApproveToolCall('card')}
                  data-testid="mcp-app-tool-allow-card"
                  className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] text-[var(--text-primary)] transition hover:bg-white/10 disabled:opacity-50"
                >
                  Allow for This App Card
                </button>
                <button
                  type="button"
                  disabled={confirmingToolCall}
                  onClick={handleDenyToolCall}
                  data-testid="mcp-app-tool-deny"
                  className="rounded-md border border-[var(--border-subtle)] bg-transparent px-2 py-1 text-[11.5px] text-[var(--text-secondary)] transition hover:bg-white/10 hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  Deny
                </button>
              </div>
            </div>
            {pendingToolCall.description && (
              <p className="text-[11.5px] text-[var(--text-muted)]">{pendingToolCall.description}</p>
            )}
            <pre
              className="max-h-[140px] overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]"
              data-testid="mcp-app-tool-args"
            >
              {formatJsonPreview(pendingToolCall.arguments)}
            </pre>
          </div>
        )}

        {pendingLink && (
          <div
            role="alert"
            className="flex shrink-0 flex-col gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px] text-[var(--text-secondary)]"
            data-testid="mcp-app-link-prompt"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <ExternalLink size={13} className="shrink-0 text-[var(--text-muted)]" />
                Open external link in your browser?
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={confirmingLink}
                  onClick={() => void handleConfirmLink()}
                  className="rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {confirmingLink ? 'Opening…' : 'Open'}
                </button>
                <IconBtn label="Dismiss link" disabled={confirmingLink} onClick={handleDismissLink}>
                  <X size={13} />
                </IconBtn>
              </div>
            </div>
            <pre className="max-h-[96px] overflow-auto whitespace-pre-wrap break-all rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]">
              {pendingLink.url}
            </pre>
          </div>
        )}

        {pendingMessage && (
          <div
            role="alert"
            className="flex shrink-0 flex-col gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px] text-[var(--text-secondary)]"
            data-testid="mcp-app-message-prompt"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <MessageSquarePlus size={13} className="shrink-0 text-[var(--accent)]" />
                {onSendMessage ? 'Review follow-up message before sending' : 'Suggested message from MCP App'}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={confirmingMessage}
                  onClick={() => void handleConfirmMessage()}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {onSendMessage ? (
                    confirmingMessage ? 'Sending…' : 'Send'
                  ) : copiedMessage ? (
                    <>
                      <Check size={12} /> Copied
                    </>
                  ) : (
                    <>
                      <Copy size={12} /> Copy
                    </>
                  )}
                </button>
                <IconBtn label="Dismiss message" disabled={confirmingMessage} onClick={handleDismissMessage}>
                  <X size={13} />
                </IconBtn>
              </div>
            </div>
            <pre
              className="max-h-[160px] overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 font-sans text-[12px] leading-relaxed text-[var(--text-primary)]"
              data-testid="mcp-app-message-text"
            >
              {pendingMessage.text}
            </pre>
          </div>
        )}

        {errors.shown.length > 0 && (
          <div role="status" className="space-y-0.5 border-t border-[var(--border-subtle)] px-3 py-1.5">
            {errors.shown.map((message) => (
              <p key={message} className="break-words font-mono text-[11px] leading-snug text-[var(--text-muted)]">
                App notice: {message}
              </p>
            ))}
            {errors.more > 0 && <p className="font-mono text-[11px] text-[var(--text-muted)]">+{errors.more} more</p>}
          </div>
        )}

        {rawOpen && (
          <div
            className="space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-base)]/60 p-3 text-[11.5px]"
            data-testid="mcp-app-raw"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[var(--text-muted)]">
              <span>Tool: {mcpApp.serverName}.{mcpApp.toolName}</span>
              <span className="truncate">Resource: {mcpApp.resourceUri}</span>
            </div>
            {fallbackInput && (
              <div>
                <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                  Input
                </div>
                <pre className="max-h-[180px] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  {fallbackInput}
                </pre>
              </div>
            )}
            {fallbackOutput && (
              <div>
                <div className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                  Output
                </div>
                <pre className="max-h-[240px] overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  {fallbackOutput}
                </pre>
              </div>
            )}
          </div>
        )}
      </dialog>
    </div>
  );
});

export default McpAppVisual;
