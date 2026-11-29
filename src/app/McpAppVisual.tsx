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
  RotateCw,
  X,
} from 'lucide-react';
import type { AgentActivity, McpAppDescriptor, McpAppToolResult } from '../store';
import { resolveVisualTheme } from './visualDocument';
import {
  buildMcpAppDocument,
  buildMcpAppHostContextChangedNotification,
  buildMcpAppInitializeResponse,
  buildMcpAppRpcError,
  buildMcpAppRpcResult,
  buildMcpAppStyleVariables,
  buildMcpAppToolInputNotification,
  buildMcpAppToolResultNotification,
  clampMcpAppHeight,
  MCP_APP_DEFAULT_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  MCP_APP_SANDBOX,
  parseMcpAppRpcMessage,
  type JsonRpcId,
} from './mcpAppDocument';

const readHostTheme = (): { appearance: 'dark' | 'light'; vars: Record<string, string> } => {
  if (typeof document === 'undefined') return { appearance: 'dark', vars: {} };
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const rawAppearance = root.dataset.appearance || root.dataset.theme || style.colorScheme || 'dark';
  const appearance: 'dark' | 'light' = rawAppearance.includes('light') ? 'light' : 'dark';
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

const ICON_BTN =
  'inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-white/10 hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/60 disabled:opacity-40';

const IconBtn: React.FC<{
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  children: React.ReactNode;
}> = ({ label, onClick, active = false, disabled = false, buttonRef, children }) => (
  <button
    ref={buttonRef}
    type="button"
    onClick={onClick}
    disabled={disabled}
    title={label}
    aria-label={label}
    aria-pressed={active ? true : undefined}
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

type PendingLink = { url: string; id?: JsonRpcId };
type PendingMessage = { text: string; id?: JsonRpcId };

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
 * Sandboxed inline renderer for MCP Apps (`SEP-1865` / `io.modelcontextprotocol/ui`).
 * Fetches `ui://` HTML resources via `window.orion.readMcpAppResource` using
 * the main-owned `resourceHandle` (or uses embedded inline HTML), renders
 * inside `<iframe sandbox="allow-scripts">` (opaque origin, strict CSP meta),
 * and speaks JSON-RPC 2.0 `postMessage`.
 */
export const McpAppVisual: React.FC<McpAppVisualProps> = ({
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
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(MCP_APP_DEFAULT_HEIGHT);
  const [navigatedAway, setNavigatedAway] = useState(false);
  const [errors, setErrors] = useState<{ shown: string[]; more: number }>({ shown: [], more: 0 });
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const [confirmingLink, setConfirmingLink] = useState(false);
  const [pendingMessage, setPendingMessage] = useState<PendingMessage | null>(null);
  const [confirmingMessage, setConfirmingMessage] = useState(false);
  const [copiedMessage, setCopiedMessage] = useState(false);

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const holderRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const loadsRef = useRef(0);
  const initializedRef = useRef(false);
  const explicitSizeRef = useRef(false);
  const pendingLinkRef = useRef<PendingLink | null>(null);
  const pendingMessageRef = useRef<PendingMessage | null>(null);
  pendingLinkRef.current = pendingLink;
  pendingMessageRef.current = pendingMessage;
  const headingId = useId();

  // Reset per-mount load/protocol state whenever a fresh <iframe> DOM node mounts.
  const attachFrameRef = useCallback((node: HTMLIFrameElement | null) => {
    if (node && node !== frameRef.current) {
      loadsRef.current = 0;
      initializedRef.current = false;
      explicitSizeRef.current = false;
    }
    frameRef.current = node;
  }, []);

  // Keep latest toolInput/toolResult in refs so handshake flushes always see fresh values.
  const toolInputRef = useRef(mcpApp.toolInput);
  const toolResultRef = useRef(mcpApp.toolResult);
  toolInputRef.current = mcpApp.toolInput;
  toolResultRef.current = mcpApp.toolResult;

  const postToApp = useCallback((payload: unknown) => {
    try {
      frameRef.current?.contentWindow?.postMessage(payload, '*');
    } catch {}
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

  // Fetch `ui://` HTML resource from main process strictly via the bound handle.
  useEffect(() => {
    if (inlineInitial) {
      setResource(inlineInitial);
      setLoading(false);
      setLoadError(null);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    const fetcher = window.orion?.readMcpAppResource;
    if (!fetcher) {
      setLoading(false);
      setLoadError('MCP App resource loader is unavailable.');
      return undefined;
    }
    if (!mcpApp.resourceHandle) {
      setLoading(false);
      setLoadError('This MCP App session handle is no longer active. Re-run the tool to load the interactive view.');
      return undefined;
    }

    void fetcher({
      resourceHandle: mcpApp.resourceHandle,
      resourceUri: mcpApp.resourceUri,
    })
      .then((result) => {
        if (cancelled) return;
        if (result && result.ok) {
          // Strictly use ONLY the matched resource's own CSP (never fall back
          // to tool/result metadata when the resource omits `_meta.ui.csp`).
          setResource({
            html: result.html,
            mimeType: result.mimeType,
            csp: result.csp,
            permissions: result.permissions ?? mcpApp.permissions,
            prefersBorder: result.prefersBorder,
            title: result.title ?? mcpApp.title,
          });
          setLoadError(null);
        } else {
          setResource(null);
          setLoadError(result && !result.ok && result.error ? result.error : 'Could not load MCP App UI resource.');
        }
      })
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
  }, [inlineInitial, mcpApp.resourceHandle, mcpApp.resourceUri, mcpApp.permissions, mcpApp.title, reloadNonce]);

  // Restrictive zero-network default whenever the loaded resource omits CSP.
  const effectiveCsp = resource?.csp ?? null;
  const hostTheme = useMemo(() => readHostTheme(), [reloadNonce]);

  const srcDoc = useMemo(() => {
    if (!resource?.html) return '';
    return buildMcpAppDocument(resource.html, {
      themeVars: hostTheme.vars,
      appearance: hostTheme.appearance,
      csp: effectiveCsp,
    });
  }, [resource?.html, hostTheme.vars, hostTheme.appearance, effectiveCsp]);

  // Reset per-frame state whenever srcDoc or reloadNonce changes.
  useEffect(() => {
    loadsRef.current = 0;
    initializedRef.current = false;
    explicitSizeRef.current = false;
    setNavigatedAway(false);
    setPendingLink(null);
    setConfirmingLink(false);
    setPendingMessage(null);
    setConfirmingMessage(false);
  }, [srcDoc, reloadNonce]);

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

  // Notify app when displayMode flips between inline and fullscreen.
  useEffect(() => {
    if (!initializedRef.current) return;
    postToApp(
      buildMcpAppHostContextChangedNotification({
        displayMode: expanded ? 'fullscreen' : 'inline',
        containerDimensions: {
          width: holderRef.current?.clientWidth || undefined,
          maxHeight: expanded ? window.innerHeight : MCP_APP_MAX_HEIGHT,
        },
      })
    );
  }, [expanded, postToApp]);

  // Fullscreen <dialog> management (keeps the same iframe DOM node alive).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!expanded) {
      if (dialog.open) dialog.close();
      return;
    }
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        setExpanded(false);
        return;
      }
    }
    closeRef.current?.focus();
  }, [expanded]);

  // SEP-1865 JSON-RPC 2.0 window.postMessage host bridge.
  useEffect(() => {
    if (!srcDoc || navigatedAway) return undefined;

    const onMessage = (event: MessageEvent) => {
      // Strictly accept messages ONLY from this iframe's contentWindow.
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;

      const parsed = parseMcpAppRpcMessage(event.data);
      if (!parsed) return;

      switch (parsed.kind) {
        case 'initialize': {
          const currentTheme = readHostTheme();
          const styleVars = buildMcpAppStyleVariables(currentTheme.vars, currentTheme.appearance);
          postToApp(
            buildMcpAppInitializeResponse(parsed.id, {
              theme: currentTheme.appearance,
              styles: styleVars,
              displayMode: expanded ? 'fullscreen' : 'inline',
              containerDimensions: {
                width: holderRef.current?.clientWidth || undefined,
                maxHeight: expanded ? window.innerHeight : MCP_APP_MAX_HEIGHT,
              },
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
        case 'forbidden-tool-call': {
          if (parsed.id !== undefined) {
            postToApp(
              buildMcpAppRpcError(parsed.id, -32601, 'Direct tool execution from MCP Apps is disabled for security.')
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
          if (expanded) setExpanded(false);
          break;
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [srcDoc, navigatedAway, expanded, postToApp, flushToolDataToApp, recordError]);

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
    setConfirmingLink(true);
    try {
      const outcome = await window.orion?.openExternalUrl?.(active.url);
      const ok = outcome?.ok === true;
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, ok ? {} : { isError: true }));
      }
      if (!ok && outcome?.error) recordError(outcome.error);
    } catch {
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
      }
    } finally {
      pendingLinkRef.current = null;
      setPendingLink(null);
      setConfirmingLink(false);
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
    setConfirmingMessage(true);
    try {
      if (onSendMessage) {
        const outcome = await onSendMessage(active.text);
        const ok = outcome?.ok === true;
        if (active.id !== undefined) {
          postToApp(buildMcpAppRpcResult(active.id, ok ? {} : { isError: true }));
        }
        if (!ok && outcome?.error) recordError(outcome.error);
      } else {
        // Copying to clipboard is NOT sending a chat message: never reply
        // JSON-RPC success (`{}`) for a chat send when only copying.
        await navigator.clipboard?.writeText(active.text).catch(() => {});
        setCopiedMessage(true);
        window.setTimeout(() => setCopiedMessage(false), 1500);
        if (active.id !== undefined) {
          postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
        }
      }
    } catch {
      if (active.id !== undefined) {
        postToApp(buildMcpAppRpcResult(active.id, { isError: true }));
      }
    } finally {
      pendingMessageRef.current = null;
      setPendingMessage(null);
      setConfirmingMessage(false);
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

  const title = resource?.title || mcpApp.title || humanToolLabel(mcpApp.toolName);
  const fallbackInput = useMemo(
    () => formatFallbackInput(rawInput, mcpApp.toolInput),
    [rawInput, mcpApp.toolInput]
  );
  const fallbackOutput = useMemo(
    () => formatFallbackOutput(rawOutput, mcpApp.toolResult),
    [rawOutput, mcpApp.toolResult]
  );
  const isBodyHidden = collapsed && !expanded;

  const header = (
    <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-1.5">
      <button
        type="button"
        onClick={() => (expanded ? setExpanded(false) : setCollapsed((v) => !v))}
        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        aria-expanded={!isBodyHidden}
        title={isBodyHidden ? 'Expand MCP App' : 'Collapse MCP App'}
        data-testid="mcp-app-collapse-toggle"
      >
        {!expanded && (
          <span className="shrink-0 text-[var(--text-muted)]">
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </span>
        )}
        <AppWindow size={13} className="shrink-0 text-[var(--accent)]" />
        <span
          id={expanded ? headingId : undefined}
          className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]"
        >
          {title}
        </span>
        <span className="shrink-0 rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-px font-mono text-[10.5px] text-[var(--text-secondary)]">
          {mcpApp.serverName}
        </span>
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
        {expanded ? (
          <IconBtn label="Exit fullscreen" onClick={() => setExpanded(false)} buttonRef={closeRef}>
            <X size={14} />
          </IconBtn>
        ) : (
          <IconBtn label="Fullscreen" onClick={() => { setCollapsed(false); setExpanded(true); }}>
            <Maximize2 size={12} />
          </IconBtn>
        )}
      </div>
    </div>
  );

  return (
    <div className="mcp-app-visual my-2" data-testid="mcp-app-visual" data-resource-uri={mcpApp.resourceUri}>
      <dialog
        ref={dialogRef}
        role={expanded ? undefined : 'group'}
        aria-modal={expanded ? true : undefined}
        aria-label={expanded ? undefined : `${title} (${mcpApp.serverName})`}
        aria-labelledby={expanded ? headingId : undefined}
        onClose={(event) => {
          if (expanded && !event.currentTarget.open) setExpanded(false);
        }}
        onKeyDown={(event) => {
          if (expanded && event.key === 'Escape') event.stopPropagation();
        }}
        className={
          expanded
            ? 'fixed inset-0 m-0 flex h-screen max-h-none w-screen max-w-none flex-col overflow-hidden border-0 bg-[var(--bg-base)] text-inherit backdrop:bg-black/70'
            : 'm-0 block h-auto max-h-none w-full max-w-none overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-0 text-inherit'
        }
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
              : expanded
                ? 'relative min-h-0 w-full flex-1 overflow-hidden'
                : 'relative w-full overflow-hidden'
          }
          style={!expanded && !isBodyHidden && !loadError && !loading ? { height } : undefined}
          data-testid="mcp-app-body"
        >
          {loading ? (
            <div
              className="flex h-[140px] flex-col items-center justify-center gap-2 px-4 text-[12px] text-[var(--text-muted)]"
              data-testid="mcp-app-loading"
            >
              <div className="h-2 w-32 animate-pulse rounded bg-white/10" />
              <span>Loading {mcpApp.serverName} app…</span>
            </div>
          ) : loadError ? (
            <div className="space-y-2 p-3 text-[12px]" data-testid="mcp-app-error">
              <div className="flex items-start gap-2 text-[var(--text-secondary)]">
                <AlertCircle size={14} className="mt-0.5 shrink-0 text-[var(--warning)]" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--text-primary)]">Could not load interactive MCP App</div>
                  <div className="mt-0.5 text-[var(--text-muted)]">{loadError}</div>
                </div>
                {mcpApp.resourceHandle && (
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
          ) : srcDoc ? (
            <iframe
              key={`${reloadNonce}:${mcpApp.resourceUri}`}
              ref={attachFrameRef}
              title={`${title} (${mcpApp.serverName})`}
              srcDoc={srcDoc}
              sandbox={MCP_APP_SANDBOX}
              allow=""
              referrerPolicy="no-referrer"
              onLoad={handleFrameLoad}
              className="block h-full w-full border-0 bg-transparent"
              style={{ colorScheme: hostTheme.appearance }}
              data-testid="mcp-app-frame"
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
};

export default McpAppVisual;
