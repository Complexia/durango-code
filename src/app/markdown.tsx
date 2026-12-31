import React, { useContext, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type ExtraProps } from 'react-markdown';
import { fromMarkdown } from 'mdast-util-from-markdown';
import remarkGfm from 'remark-gfm';
import { MessageCircle, MessageSquare } from 'lucide-react';
import { toast } from 'sonner';
import { type Thread, useOrionStore } from '../store';
import {
  decodeMediaPath,
  imageFileNamePattern,
  isLocalFilePath,
  localMediaSrc,
  remoteMediaSrc,
  videoFileNamePattern,
} from './attachments';
import { handleLightboxImageClick } from './imageLightbox';
import { sourceAttachmentSrc, useSourceAttachmentAccount } from './sourceAttachments';
import { resolveThreadReference, threadReferencePattern } from './promptContext';
import { CodeBlock } from './CodeBlock';
import { fenceLanguage } from './codeHighlight';
import { MermaidBlock } from './MermaidBlock';
import { chatIdFromReference, chatReferencePattern, knownDurangoChat, knownDurangoChats, knownDurangoChatUrl } from './durangoChats';
import { BotRefLink, BotRefsContext, parseBotRefHref, remarkBotRefs } from './botRefs';
import { focusLinkPreview, hoverLinkPreview, leaveLinkPreview, type LinkPreviewTarget } from './linkPreview';
import { openRemoteLinkedFileInCode, type RemoteLinkedFileTarget } from './remoteLinkedFiles';
import { measureDesktop, perfStart } from './desktopPerformance';

// Candidate base directories (in priority order) used to resolve relative
// media paths that agents emit in markdown — the thread's project path, plus
// provider-specific output dirs (e.g. the grok CLI's session dir, where Grok
// Imagine saves generated images and references them relatively).
export const MarkdownBaseDirContext = React.createContext<string[]>([]);

// When rendering markdown from a remote thread (or an already-open remote file
// in the Code tab), file links fetch on demand from that paired host first so
// missing files open seamlessly and local checkouts never shadow remote files.
export const MarkdownRemoteContext = React.createContext<RemoteLinkedFileTarget | null>(null);

const bareSourceLocationPattern = /^(?!(?:javascript|data|vbscript|https?|mailto|tel):)(?:[^:/?#]+[\\/])*[^:/?#]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/i;

// react-markdown's default transform strips unknown schemes; let local file
// references through so MarkdownMedia can route them via orion-attachment.
export const markdownUrlTransform = (url: string) =>
  /^(orion-attachment|orion-thread|durango-chat|file):/i.test(url) ||
  /^[a-zA-Z]:(?:[\\/]|%5c)/i.test(url) ||
  bareSourceLocationPattern.test(url)
    ? url
    : defaultUrlTransform(url);

// Scope only agent replies. File previews and bot messages keep their live
// media resolution; agent replies on both local and paired machines snapshot
// images into attachment storage so workspace cleanup never breaks them.
export const MarkdownReplyContext = React.createContext<{ id: string; running: boolean } | null>(null);

const isPreservableReplyImage = (src: string) =>
  imageFileNamePattern.test(src) &&
  !src.startsWith('//') &&
  (!/^[a-z][\w+.-]*:/i.test(src) || isLocalFilePath(src) || /^file:\/\//i.test(src));

const localReplyImage = (src: string, baseDirs: string[], messageId: string) => {
  if (!isPreservableReplyImage(src)) return null;
  const local = localMediaSrc(src, baseDirs);
  // A workspace may have been detached by the time we reopen the thread.
  const url = local === src ? 'orion-attachment://local/media?' : local + '&';
  return url + new URLSearchParams({ message: messageId, source: decodeMediaPath(src) });
};

type RemoteReplyMediaTarget = { machineId: string; threadId?: string; projectId?: string };

const remoteReplyImage = (
  src: string,
  remoteTarget: RemoteReplyMediaTarget,
  baseDirs: string[],
  messageId: string
) => {
  if (!isPreservableReplyImage(src)) return null;
  return remoteMediaSrc(src, remoteTarget, remoteTarget.threadId ? [] : baseDirs, {
    messageId,
    source: decodeMediaPath(src),
  });
};

// A background thread may never mount, and lazy images may never scroll into
// view. Collect its images once at completion using the same Markdown parsing
// and path previews as the transcript, including paths containing spaces.
export const replyImageUrls = (
  content: string,
  baseDirs: string[],
  messageId: string,
  remoteTarget: RemoteReplyMediaTarget | null = null
) => {
  if (!/\.(?:apng|avif|gif|jpe?g|png|svg|webp)\b/i.test(content)) return [];
  const tree = fromMarkdown(normalizeMarkdownLocalTargets(content)) as MarkdownNode;
  remarkMediaPathPreviews()(tree);
  const toReplyUrl = (src: string) =>
    remoteTarget
      ? remoteReplyImage(src, remoteTarget, baseDirs, messageId)
      : localReplyImage(src, baseDirs, messageId);
  const urls = new Set<string>();
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const visit = (node: MarkdownNode) => {
    if (node.type === 'definition' && node.identifier && node.url && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
    if (node.type === 'imageReference' && node.identifier) references.add(node.identifier);
    if (node.type === 'image' && node.url) {
      const url = toReplyUrl(node.url);
      if (url) urls.add(url);
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  for (const id of references) {
    const src = definitions.get(id);
    const url = src && toReplyUrl(src);
    if (url) urls.add(url);
  }
  return [...urls];
};

export const preserveCompletedReplyImages = (
  content: string,
  baseDirs: string[],
  messageId: string,
  remoteTarget: RemoteReplyMediaTarget | null = null
): Promise<void> => {
  try {
    const urls = replyImageUrls(content, baseDirs, messageId, remoteTarget);
    if (urls.length && window.orion?.preserveReplyImages) {
      return window.orion.preserveReplyImages(urls).catch(() => {});
    }
  } catch {
    // Malformed Markdown must never interrupt turn completion.
  }
  return Promise.resolve();
};

const MAX_REMEMBERED_PRESERVED_URLS = 512;
const preservedCompletedReplyUrls = new Set<string>();
const rememberPreservedCompletedUrl = (url: string) => {
  if (preservedCompletedReplyUrls.size >= MAX_REMEMBERED_PRESERVED_URLS) {
    const oldest = preservedCompletedReplyUrls.values().next().value;
    if (oldest !== undefined) preservedCompletedReplyUrls.delete(oldest);
  }
  preservedCompletedReplyUrls.add(url);
};

export const MarkdownMedia: React.FC<{
  src?: string;
  alt?: string;
  title?: string;
  'data-path-preview'?: unknown;
}> = ({ src, alt, title, 'data-path-preview': pathPreview }) => {
  const baseDirs = useContext(MarkdownBaseDirContext);
  const remoteTarget = useContext(MarkdownRemoteContext);
  const sourceAccount = useSourceAttachmentAccount();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const reply = useContext(MarkdownReplyContext);
  const replyUrl =
    reply && src
      ? remoteTarget
        ? remoteReplyImage(src, remoteTarget, baseDirs, reply.id)
        : localReplyImage(src, baseDirs, reply.id)
      : null;
  // Snapshot images both while streaming (a screenshot shown mid-turn can be
  // gone by the time the agent finishes) and when viewing a completed reply
  // whose snapshot was not captured yet (e.g. remote mirrors or older threads)
  // before workspace cleanup runs.
  React.useEffect(() => {
    if (!replyUrl) return;
    if (!reply?.running) {
      if (preservedCompletedReplyUrls.has(replyUrl)) return;
      rememberPreservedCompletedUrl(replyUrl);
    }
    void window.orion?.preserveReplyImages?.([replyUrl]).catch(() => {});
  }, [reply?.running, replyUrl]);
  if (!src) return null;

  // Durango Source description images load through the main process with
  // the device's repository token (./sourceAttachments.ts). Local/relative
  // paths inside a remote thread or remote markdown preview fetch on demand
  // from that paired host via orion-attachment://remote/media.
  const resolvedSrc =
    sourceAttachmentSrc(src, sourceAccount) ??
    (/^(https?|data|blob|orion-attachment|orion-source-attachment):/i.test(src)
      ? src
      : replyUrl ??
        (remoteTarget
          ? remoteMediaSrc(src, remoteTarget, remoteTarget.threadId ? [] : baseDirs)
          : localMediaSrc(src, baseDirs)));

  // A preview of a path the agent only mentioned disappears when the file
  // isn't there; an image the agent embedded keeps its broken-image marker.
  if (failedSrc === resolvedSrc) return null;
  const isPathPreview = pathPreview !== undefined;
  const handleError = isPathPreview ? () => setFailedSrc(resolvedSrc) : undefined;

  if (videoFileNamePattern.test(src)) {
    return (
      <video
        className="markdown-media"
        src={resolvedSrc}
        controls
        preload="metadata"
        title={title ?? alt}
        data-path-preview={isPathPreview ? '' : undefined}
        onError={handleError}
      />
    );
  }
  return (
    <img
      className="markdown-media"
      src={resolvedSrc}
      alt={alt ?? ''}
      title={title}
      loading="lazy"
      data-lightbox=""
      onClick={handleLightboxImageClick}
      data-path-preview={isPathPreview ? '' : undefined}
      onError={handleError}
    />
  );
};

const THREAD_REFERENCE_SCHEME = 'orion-thread:';

const threadReferenceCache = new WeakMap<Thread[], Map<string, Thread | undefined>>();
const resolveThreadReferenceCached = (reference: string, threads: Thread[]) => {
  let resolved = threadReferenceCache.get(threads);
  if (!resolved) {
    resolved = new Map();
    threadReferenceCache.set(threads, resolved);
  }
  if (!resolved.has(reference)) resolved.set(reference, resolveThreadReference(reference, threads));
  return resolved.get(reference);
};

// A clickable reference to another Orion thread, labelled with its current
// title. Cmd/Ctrl-click opens it in a split pane, like dragging it in from the
// sidebar. References to threads this app doesn't have stay inert text.
export const ThreadReferenceLink: React.FC<{ reference: string; children: React.ReactNode }> = ({
  reference,
  children,
}) => {
  // Resolved once per `threads` array (it changes only when a shell does), not
  // on every store update: transcripts stream many updates a second.
  const thread = useOrionStore((state) => resolveThreadReferenceCached(reference, state.threads));
  const threadId = thread?.id;
  const title = thread?.title;
  if (!threadId) {
    return <span title="This thread isn't available in Durango Code">{children}</span>;
  }

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const store = useOrionStore.getState();
    if (event.metaKey || event.ctrlKey) store.openThreadInSplit(threadId);
    else store.selectThread(threadId);
    store.setSettingsOpen(false);
    store.setActiveTab('agents');
  };

  return (
    <button
      type="button"
      className="thread-reference"
      onClick={handleClick}
      title={`Open thread${title ? ` "${title}"` : ''} (⌘/Ctrl-click opens it in a split)`}
    >
      <MessageSquare size={12} aria-hidden />
      <span>{title?.trim() || children}</span>
    </button>
  );
};

const CHAT_REFERENCE_SCHEME = 'durango-chat:';

// A Durango Chat reference (`@chat:<slug>-<chatId>` or `@chat:<chatId>`):
// opens that chat in the browser. Titles come from chats seen in @-mention
// search results; otherwise the token text stays the label.
export const ChatReferenceLink: React.FC<{ reference: string; children: React.ReactNode }> = ({
  reference,
  children,
}) => {
  const chatId = chatIdFromReference(reference, knownDurangoChats());
  if (!chatId) return <>{children}</>;
  const title = knownDurangoChat(chatId)?.title?.trim();

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void (async () => {
      try {
        const result = await window.orion?.durangoOpenChat?.({ chatId, url: knownDurangoChatUrl(chatId) });
        if (result && !result.ok) toast.error(result.error ?? 'Could not open the Durango chat.');
      } catch {
        toast.error('Could not open the Durango chat.');
      }
    })();
  };

  return (
    <button
      type="button"
      className="thread-reference chat-reference"
      onClick={handleClick}
      title={`Open Durango chat${title ? ` "${title}"` : ''} in your browser`}
    >
      <MessageCircle size={12} aria-hidden />
      <span>{title || children}</span>
    </button>
  );
};

type ReferenceMatch = { kind: 'thread' | 'chat'; start: number; text: string; reference: string };

// @thread and @chat references in one pass, in text order. Their prefixes
// differ, so matches never overlap. `threads` false: @chat only (bot replies,
// whose @thread refs remarkBotRefs links).
const findReferences = (text: string, threads = true): ReferenceMatch[] => {
  const matches: ReferenceMatch[] = [];
  if (threads && text.includes('@thread:')) {
    for (const match of text.matchAll(threadReferencePattern)) {
      matches.push({ kind: 'thread', start: match.index ?? 0, text: match[0], reference: match[1] });
    }
  }
  if (text.includes('@chat:')) {
    for (const match of text.matchAll(chatReferencePattern)) {
      matches.push({ kind: 'chat', start: match.index ?? 0, text: match[0], reference: match[1] });
    }
  }
  return matches.sort((a, b) => a.start - b.start);
};

// Plain text (user messages) with its @thread and @chat references made clickable.
export const ThreadReferenceText: React.FC<{ text: string }> = React.memo(({ text }) => {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of findReferences(text)) {
    const { start } = match;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      match.kind === 'thread' ? (
        <ThreadReferenceLink key={start} reference={match.reference}>
          {match.text}
        </ThreadReferenceLink>
      ) : (
        <ChatReferenceLink key={start} reference={match.reference}>
          {match.text}
        </ChatReferenceLink>
      )
    );
    last = start + match.text.length;
  }
  if (last === 0) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
});

type MarkdownNode = {
  type: string;
  identifier?: string;
  value?: string;
  url?: string;
  alt?: string;
  data?: { hProperties?: Record<string, unknown> };
  children?: MarkdownNode[];
};

const referenceLinkNode = (match: Pick<ReferenceMatch, 'kind' | 'reference'>, children: MarkdownNode[]): MarkdownNode => ({
  type: 'link',
  url: `${match.kind === 'thread' ? THREAD_REFERENCE_SCHEME : CHAT_REFERENCE_SCHEME}${match.reference}`,
  children,
});

const splitThreadReferences = (value: string, threads: boolean): MarkdownNode[] | null => {
  const nodes: MarkdownNode[] = [];
  let last = 0;
  for (const match of findReferences(value, threads)) {
    const { start } = match;
    if (start > last) nodes.push({ type: 'text', value: value.slice(last, start) });
    nodes.push(referenceLinkNode(match, [{ type: 'text', value: match.text }]));
    last = start + match.text.length;
  }
  if (last === 0) return null;
  if (last < value.length) nodes.push({ type: 'text', value: value.slice(last) });
  return nodes;
};

const linkThreadReferences = (node: MarkdownNode, threads: boolean) => {
  // Text already inside a link keeps that link's target.
  if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text' && child.value) return splitThreadReferences(child.value, threads) ?? [child];
    if (child.type === 'inlineCode' && child.value) {
      // Only a code span that is exactly one reference, e.g. `@thread:<id>`
      // or `@chat:<id>`.
      const match = findReferences(child.value.trim(), threads);
      if (match.length === 1 && match[0].text === child.value.trim()) {
        return [referenceLinkNode(match[0], [child])];
      }
      return [child];
    }
    linkThreadReferences(child, threads);
    return [child];
  });
};

// Remark plugin: turn `@thread:<id or mention token>` and `@chat:<…>` in prose
// into links the `a` renderer below opens as threads / Durango chats.
export const remarkThreadReferences = () => (tree: MarkdownNode) => linkThreadReferences(tree, true);
// Bot replies: `@chat:<…>` only; their thread refs have one matcher, remarkBotRefs (./botRefs.tsx).
const remarkChatReferences = () => (tree: MarkdownNode) => linkThreadReferences(tree, false);

export const MarkdownLink: React.FC<React.ComponentPropsWithoutRef<'a'> & ExtraProps> = ({
  href,
  children,
  node: _node,
  title,
  ...props
}) => {
  const baseDirs = useContext(MarkdownBaseDirContext);
  const remoteTarget = useContext(MarkdownRemoteContext);
  const botReply = useContext(BotRefsContext);
  const inFlightRef = useRef(false);

  // A change or thread a bot reply names (remarkBotRefs), and @thread links there.
  const botRef = parseBotRefHref(href);
  if (botRef) return <BotRefLink kind={botRef.kind} id={botRef.id}>{children}</BotRefLink>;
  if (botReply && href?.startsWith(THREAD_REFERENCE_SCHEME)) {
    return <BotRefLink kind="thread" id={href.slice(THREAD_REFERENCE_SCHEME.length)}>{children}</BotRefLink>;
  }
  if (href?.startsWith(THREAD_REFERENCE_SCHEME)) {
    return (
      <ThreadReferenceLink reference={href.slice(THREAD_REFERENCE_SCHEME.length)}>
        {children}
      </ThreadReferenceLink>
    );
  }
  if (href?.startsWith(CHAT_REFERENCE_SCHEME)) {
    return (
      <ChatReferenceLink reference={href.slice(CHAT_REFERENCE_SCHEME.length)}>{children}</ChatReferenceLink>
    );
  }

  const open = () => {
    if (!href || href.startsWith('#') || !window.orion) return;

    void (async () => {
      try {
        const webHref = href.startsWith('//') ? `https:${href}` : href;
        if (/^https?:\/\//i.test(webHref)) {
          const result = await window.orion.openExternalUrl(webHref);
          if (!result.ok) toast.error(result.error ?? 'Could not open the link.');
          return;
        }

        if (remoteTarget) {
          if (inFlightRef.current) return;
          inFlightRef.current = true;
          try {
            // For remote threads, let the host resolve relative paths against
            // its own workspace/project dirs instead of passing this machine's
            // local paths. For links inside an already-open remote file in Code
            // (no threadId), baseDirs already holds host directories.
            await openRemoteLinkedFileInCode({
              target: remoteTarget,
              href,
              baseDirs: remoteTarget.threadId ? [] : baseDirs,
            });
          } finally {
            inFlightRef.current = false;
          }
          return;
        }

        const result = await window.orion.openLinkedFile({ href, baseDirs });
        if (!result.ok || !result.path || result.content === undefined) {
          toast.error(result.error ?? 'Could not open the linked file.');
          return;
        }
        const store = useOrionStore.getState();
        store.openFile(result.path, result.content, { preview: result.preview });
        store.setSettingsOpen(false);
        store.setActiveTab('code');
      } catch {
        toast.error('Could not open the link.');
      }
    })();
  };

  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    event.stopPropagation();
    open();
  };

  if (!href || href.startsWith('#') || /^(?:mailto|tel):/i.test(href)) {
    return (
      <a {...props} href={href} title={title} onClick={handleClick}>
        {children}
      </a>
    );
  }

  // The card (LinkPreviewHost) shows the link's own title, so no native tooltip on top of it.
  const previewTarget = (): LinkPreviewTarget =>
    /^(?:https?:)?\/\//i.test(href)
      ? { kind: 'web', url: href.startsWith('//') ? `https:${href}` : href, hint: title, open }
      : { kind: 'file', href, baseDirs, machineName: remoteTarget?.machineName, hint: title, open };
  const handleHover = (event: React.PointerEvent<HTMLAnchorElement>) => hoverLinkPreview(event, previewTarget);

  return (
    <a
      {...props}
      href={href}
      onClick={handleClick}
      onPointerEnter={handleHover}
      onPointerMove={handleHover}
      onPointerLeave={leaveLinkPreview}
      onFocus={(event) => focusLinkPreview(event.currentTarget, previewTarget)}
      onBlur={leaveLinkPreview}
    >
      {children}
    </a>
  );
};

// An absolute local path to an image or video, as agents write it when they
// report a screenshot or recording (`/tmp/shots/home.png`, `~/out.mp4`,
// `file:///…`, `C:\…`). Relative paths stay text: they're usually source
// files under discussion, not something to show.
const isMediaPath = (value: string) =>
  (isLocalFilePath(value) || /^file:\/\//i.test(value)) &&
  (imageFileNamePattern.test(value) || videoFileNamePattern.test(value));

// The same paths inside prose, where they end at whitespace or punctuation.
const proseMediaPathPattern =
  /(?<=^|[\s(])(?:file:\/\/|~\/|\/)[^\s`'"<>()[\]]*\.(?:apng|avif|gif|jpe?g|png|svg|webp|mp4|webm|mov|m4v|ogv|mkv|avi)(?=$|[\s,;:!?)\]]|\.(?:\s|$))/gi;

const collectMediaPaths = (node: MarkdownNode, paths: string[]) => {
  for (const child of node.children ?? []) {
    if (child.type === 'inlineCode' && child.value && isMediaPath(child.value.trim())) {
      paths.push(child.value.trim());
    } else if (child.type === 'text' && child.value?.includes('/')) {
      for (const match of child.value.matchAll(proseMediaPathPattern)) paths.push(match[0]);
    } else if (child.type === 'link') {
      // The link's target, not its label.
      if (child.url && isMediaPath(child.url)) paths.push(child.url);
    } else if (child.type !== 'image') {
      collectMediaPaths(child, paths);
    }
  }
};

const mediaPathKey = (value: string) => decodeMediaPath(value);

const collectImageUrls = (node: MarkdownNode, urls: Set<string>) => {
  if (node.type === 'image' && node.url) urls.add(mediaPathKey(node.url));
  for (const child of node.children ?? []) collectImageUrls(child, urls);
};

const previewMediaPaths = (node: MarkdownNode, shown: Set<string>) => {
  for (const child of node.children ?? []) {
    if (child.type !== 'paragraph') {
      previewMediaPaths(child, shown);
      continue;
    }
    const paths: string[] = [];
    collectMediaPaths(child, paths);
    for (const path of paths) {
      const key = mediaPathKey(path);
      if (shown.has(key)) continue;
      shown.add(key);
      child.children?.push({
        type: 'image',
        url: path,
        alt: path.split(/[\\/]/).pop(),
        data: { hProperties: { dataPathPreview: '' } },
      });
    }
  }
};

// Remark plugin: show the image or video behind a local path an agent
// mentions (`/tmp/shot.png` in a code span, a link, or plain prose) below the
// paragraph that mentions it, once per path, unless the message already
// embeds it as an image.
export const remarkMediaPathPreviews = () => (tree: MarkdownNode) => {
  const shown = new Set<string>();
  collectImageUrls(tree, shown);
  previewMediaPaths(tree, shown);
};

/** Raw markdown of the document being rendered, to tell an open code fence from a closed one. */
const MarkdownSourceContext = React.createContext('');

/** Line endings in `text` between `from` and `to`: LF, CR and CRLF (one each), as the parser counts them. */
const countLineEndings = (text: string, from = 0, to = text.length) => {
  let count = 0;
  for (let index = from; index < to; index += 1) {
    const char = text.charCodeAt(index);
    if (char === 10) count += 1;
    else if (char === 13) {
      count += 1;
      if (text.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return count;
};

/**
 * Whether a fenced code block has its closing fence yet, from the parser's
 * own output: `source.slice(start, end)` is the block's raw markdown and
 * `contentText` its code text as rendered (the parser's value plus a newline).
 * A closed block spans one more line ending than its content (opener,
 * content, closer), and its last line is a fence. Indented code has no fence
 * and is always complete. Runs on every streamed chunk, so it only counts
 * line endings and never builds per-line strings.
 */
export const isFencedCodeClosed = (source: string, start: number, end: number, contentText: string): boolean => {
  let first = start;
  while (first < end && (source[first] === ' ' || source[first] === '\t' || source[first] === '>')) first += 1;
  const fenceChar = source[first];
  if ((fenceChar !== '`' && fenceChar !== '~') || source[first + 1] !== fenceChar || source[first + 2] !== fenceChar) {
    return true;
  }
  if (countLineEndings(source, start, end) <= countLineEndings(contentText)) return false;
  const lastLineStart = Math.max(source.lastIndexOf('\n', end - 1), source.lastIndexOf('\r', end - 1)) + 1;
  const lastLine = source.slice(lastLineStart, end).replace(/[ \t>]/g, '');
  return lastLine.length >= 3 && [...lastLine].every((char) => char === fenceChar);
};

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown; [key: string]: unknown };
  children?: HastNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

const hastText = (node: HastNode): string =>
  node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(hastText).join('');

// Fenced and indented code: highlighted blocks, and Mermaid fences as diagrams.
// Inline code never reaches here (react-markdown only wraps blocks in <pre>).
export const MarkdownPre: React.FC<React.ComponentPropsWithoutRef<'pre'> & ExtraProps> = ({ node, children }) => {
  const source = useContext(MarkdownSourceContext);
  const hast = node as HastNode | undefined;
  const codeNode = hast?.children?.find((child) => child.type === 'element' && child.tagName === 'code');
  if (!hast || !codeNode) return <pre>{children}</pre>;
  const className = codeNode.properties?.className;
  const language = fenceLanguage(Array.isArray(className) ? className.join(' ') : String(className ?? ''));
  let code = hastText(codeNode);
  const start = hast.position?.start.offset;
  const end = hast.position?.end.offset;
  const closed = start === undefined || end === undefined || !source ? true : isFencedCodeClosed(source, start, end, code);
  // An open fence runs to the end of the text, and the code text always ends
  // in a newline, even when the last line is still being written. Drop that
  // newline so the unfinished line reads as unfinished.
  const lastChar = source.charCodeAt(source.length - 1);
  if (!closed && lastChar !== 10 && lastChar !== 13) code = code.replace(/\n$/, '');
  if (language === 'mermaid') return <MermaidBlock code={code} closed={closed} />;
  return <CodeBlock code={code} language={language} final={closed} />;
};

/** Columns whose longest cell is at least this many characters read as prose. */
const PROSE_COLUMN_CHARS = 40;

/**
 * Cells of the prose columns of a table: they keep a readable width (index.css)
 * instead of being squeezed to one word per line by a neighbour that can't
 * wrap (a long path in a code span); the table scrolls sideways instead.
 */
export const proseTableCells = (table: HastNode): Set<HastNode> => {
  const rows: HastNode[][] = [];
  const collect = (node: HastNode) => {
    for (const child of node.children ?? []) {
      if (child.type !== 'element') continue;
      if (child.tagName === 'tr') {
        rows.push((child.children ?? []).filter((cell) => cell.tagName === 'td' || cell.tagName === 'th'));
      } else collect(child);
    }
  };
  collect(table);
  const longest: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => {
      longest[column] = Math.max(longest[column] ?? 0, hastTextLength(cell));
    });
  }
  const cells = new Set<HastNode>();
  for (const row of rows) {
    row.forEach((cell, column) => {
      if ((longest[column] ?? 0) >= PROSE_COLUMN_CHARS) cells.add(cell);
    });
  }
  return cells;
};

/** Text length of a hast subtree, without building the string. */
const hastTextLength = (node: HastNode): number =>
  node.type === 'text' ? (node.value ?? '').length : (node.children ?? []).reduce((sum, child) => sum + hastTextLength(child), 0);

/**
 * Rehype plugin for tables, done once while parsing instead of by a React
 * component per table and per cell: each table goes in a scrolling wrapper
 * (`.markdown-table`, so a wide table scrolls inside the message instead of
 * squeezing its columns), and the cells of its prose columns get
 * `data-prose` (a readable minimum width in index.css).
 */
export const rehypeMarkdownTables = () => (tree: HastNode) => {
  const visit = (node: HastNode) => {
    const children = node.children;
    if (!children) return;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (child.type !== 'element') continue;
      if (child.tagName !== 'table') {
        visit(child);
        continue;
      }
      for (const cell of proseTableCells(child)) {
        cell.properties = { ...cell.properties, dataProse: '' };
      }
      children[index] = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['markdown-table'] },
        children: [child],
        position: child.position,
      };
    }
  };
  visit(tree);
};

export const markdownComponents = { img: MarkdownMedia, a: MarkdownLink, pre: MarkdownPre };
const markdownRemarkPlugins = [remarkGfm, remarkThreadReferences, remarkMediaPathPreviews];
// For a message that shows its files itself (a bot reply's attachments): paths it names stay text.
const markdownRemarkPluginsNoPathPreviews = [remarkGfm, remarkThreadReferences];
// Bot replies and agents' messages: the changes and threads they name show as
// links with their titles (./botRefs.tsx).
const botReplyRemarkPlugins = [remarkGfm, remarkBotRefs, remarkChatReferences, remarkMediaPathPreviews];
const botReplyRemarkPluginsNoPathPreviews = [remarkGfm, remarkBotRefs, remarkChatReferences];
const markdownRehypePlugins = [rehypeMarkdownTables];

const localLinkExtensionPattern =
  /\.[A-Za-z0-9]{1,10}(?:#[^\s]*|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)?$/;
const explicitLocalPathPattern = /^(?:\/|~\/|file:\/\/|[a-zA-Z]:[\\/])/i;
const relativePathPattern = /^\.\.?[\\/]/;
const nonFileSchemePattern = /^(?:https?|mailto|tel|javascript|vbscript|data|blob):/i;
const optionalTitlePattern =
  /^(.*?\S)[ \t]+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')$/;

const maybeWrapLocalDestination = (inner: string, isImage: boolean): string => {
  const trimmed = inner.trim();
  if (!trimmed || trimmed.startsWith('<')) return inner;
  const leadingLen = inner.length - inner.trimStart().length;
  const trailingLen = inner.length - inner.trimEnd().length;
  const leading = inner.slice(0, leadingLen);
  const trailing = trailingLen > 0 ? inner.slice(inner.length - trailingLen) : '';

  const titleMatch = optionalTitlePattern.exec(trimmed);
  const rawDest = titleMatch ? titleMatch[1] : trimmed;
  const titlePart = titleMatch ? ` ${titleMatch[2]}` : '';

  const hasAsciiSpace = /[ \t]/.test(rawDest);
  const isWindowsBackslash = /^[a-zA-Z]:\\/.test(rawDest);
  if (!hasAsciiSpace && !isWindowsBackslash) return inner;
  if (/[<>\r\n]/.test(rawDest) || nonFileSchemePattern.test(rawDest)) return inner;

  const isExplicitLocal = explicitLocalPathPattern.test(rawDest);
  const isRelative = relativePathPattern.test(rawDest);
  const isMedia = imageFileNamePattern.test(rawDest) || videoFileNamePattern.test(rawDest);

  const shouldWrap = isImage
    ? isExplicitLocal || isRelative || isMedia
    : /^file:\/\//i.test(rawDest) ||
      ((isExplicitLocal || isRelative) && localLinkExtensionPattern.test(rawDest));
  if (!shouldWrap) return inner;

  const normalizedDest = isWindowsBackslash ? rawDest.replace(/\\/g, '/') : rawDest;
  return `${leading}<${normalizedDest}>${titlePart}${trailing}`;
};

const scanDestinationCloseParen = (text: string, start: number): number => {
  const isWinPath = /^[ \t]*[a-zA-Z]:\\/.test(text.slice(start, start + 16));
  let parenDepth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (!isWinPath && ch === '\\' && i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      i += 1;
      continue;
    }
    if ((ch === '"' || ch === "'") && i > start && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
      let j = i + 1;
      while (j < text.length && text[j] !== '\n' && text[j] !== '\r') {
        if (text[j] === '\\' && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          let k = j + 1;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k += 1;
          if (text[k] === ')') return k;
          break;
        }
        j += 1;
      }
    }
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth === 0) return i;
      parenDepth -= 1;
    }
  }
  return -1;
};

const findInlineCodeClose = (text: string, start: number, tickLen: number): number => {
  let i = start;
  while (i < text.length) {
    if (text[i] === '\n' || text[i] === '\r') {
      let j = i + (text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1);
      while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '>')) j += 1;
      if (text[j] === '\n' || text[j] === '\r') return -1;
      i = j;
      continue;
    }
    if (text[i] === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
};

const rewriteNonFencedSegment = (text: string): string => {
  if (!text.includes('](')) return text;
  let out = '';
  let copyFrom = 0;
  const brackets: boolean[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      const step = ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      let j = i + step;
      while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '>')) j += 1;
      if (text[j] === '\n' || text[j] === '\r') brackets.length = 0;
      i += step;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let tickLen = 1;
      while (text[i + tickLen] === '`') tickLen += 1;
      const closeAt = findInlineCodeClose(text, i + tickLen, tickLen);
      i = closeAt >= 0 ? closeAt + tickLen : i + tickLen;
      continue;
    }
    if (ch === '!' && text[i + 1] === '[') {
      brackets.push(true);
      i += 2;
      continue;
    }
    if (ch === '[') {
      brackets.push(false);
      i += 1;
      continue;
    }
    if (ch === ']' && brackets.length > 0) {
      const isImage = brackets.pop()!;
      if (text[i + 1] === '(') {
        const closeParen = scanDestinationCloseParen(text, i + 2);
        if (closeParen >= 0) {
          const inner = text.slice(i + 2, closeParen);
          const replaced = maybeWrapLocalDestination(inner, isImage);
          if (replaced !== inner) {
            out += text.slice(copyFrom, i + 2) + replaced;
            copyFrom = closeParen;
          }
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  return copyFrom === 0 ? text : out + text.slice(copyFrom);
};

const quoteInfoOf = (line: string) => {
  let depth = 0;
  let index = 0;
  while (index < line.length) {
    let spaces = 0;
    while (spaces < 3 && line[index + spaces] === ' ') spaces += 1;
    if (line[index + spaces] !== '>') break;
    depth += 1;
    index += spaces + 1;
    if (line[index] === ' ') index += 1;
  }
  return { depth, rest: line.slice(index) };
};

/**
 * CommonMark rejects bare link/image destinations containing ASCII spaces
 * unless wrapped in `<…>`, so local paths like
 * `/Users/me/Library/Application Support/Orion/devices/screenshots/…png`
 * emitted by agents would render as raw `![alt](path)` text. Wrap those local
 * targets in `<…>` outside fenced code blocks and inline code spans before
 * ReactMarkdown parses them.
 */
export const normalizeMarkdownLocalTargets = (content: string): string => {
  if (!content.includes('](')) return content;
  const lines = content.split(/(\r\n|\n|\r)/);
  let fence: { depth: number; char: '`' | '~'; len: number } | null = null;
  let result = '';
  let nonFenced = '';
  let changed = false;

  const flushNonFenced = () => {
    if (!nonFenced) return;
    const rewritten = rewriteNonFencedSegment(nonFenced);
    if (rewritten !== nonFenced) changed = true;
    result += rewritten;
    nonFenced = '';
  };

  for (let idx = 0; idx < lines.length; idx += 2) {
    const line = lines[idx];
    const eol = lines[idx + 1] ?? '';
    const { depth, rest } = quoteInfoOf(line);

    if (fence) {
      if (depth < fence.depth) {
        fence = null;
      } else {
        result += line + eol;
        if (depth === fence.depth && isFenceClosingLine(rest, fence.char, fence.len)) {
          fence = null;
        }
        continue;
      }
    }

    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      flushNonFenced();
      fence = { depth, char: openMatch[1][0] as '`' | '~', len: openMatch[1].length };
      result += line + eol;
      continue;
    }

    nonFenced += line + eol;
  }

  flushNonFenced();
  return changed ? result : content;
};

const MarkdownParseMeasureEnd: React.FC<{ start: number }> = ({ start }) => {
  measureDesktop('markdown-parse', start);
  return null;
};

// The rendered blocks of one markdown document, without a container, so the
// segments of a streaming message can share one `.markdown-content`.
const MarkdownBlocks: React.FC<{ content: string; pathPreviews?: boolean; refLinks?: boolean }> = React.memo(({ content, pathPreviews = true, refLinks = false }) => {
  const parseStart = perfStart();
  const normalized = normalizeMarkdownLocalTargets(content);
  return (
    <MarkdownSourceContext.Provider value={normalized}>
      <ReactMarkdown
        remarkPlugins={
          refLinks
            ? pathPreviews
              ? botReplyRemarkPlugins
              : botReplyRemarkPluginsNoPathPreviews
            : pathPreviews
              ? markdownRemarkPlugins
              : markdownRemarkPluginsNoPathPreviews
        }
        rehypePlugins={markdownRehypePlugins}
        urlTransform={markdownUrlTransform}
        components={markdownComponents}
      >
        {normalized}
      </ReactMarkdown>
      {parseStart >= 0 ? <MarkdownParseMeasureEnd start={parseStart} /> : null}
    </MarkdownSourceContext.Provider>
  );
});

/**
 * `refLinks`: a bot reply or an agent's message, whose change and thread ids
 * show as links with their titles (./botRefs.tsx).
 */
export const MarkdownContent: React.FC<{ content: string; pathPreviews?: boolean; refLinks?: boolean }> = React.memo(({ content, pathPreviews, refLinks = false }) => {
  const blocks = <MarkdownBlocks content={content} pathPreviews={pathPreviews} refLinks={refLinks} />;
  return <div className="markdown-content">{refLinks ? <BotRefsContext.Provider value>{blocks}</BotRefsContext.Provider> : blocks}</div>;
});

// How large the live (re-parsed every render) tail of a streaming message may
// grow before its stable prefix is frozen into a memoized segment.
const STREAMING_FREEZE_THRESHOLD = 3000;
// After a failed cut scan (e.g. a long list or unclosed block with no safe
// split point), wait until at least this many more characters arrive before
// re-scanning the tail.
const STREAMING_RETRY_STEP = 512;

// A boundary where `text` can be split into two independently rendered
// markdown documents without changing what they render: after a blank line,
// outside any code fence, where the next line opens a fresh top-level block —
// not a list item, indented code, table row, or blockquote, all of which could
// belong to the block above the blank line (splitting a loose list, for
// example, would restart its numbering). Returns the index the second document
// starts at, or -1 when the text holds no such point.
const findStreamingCut = (text: string): number => {
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let offset = 0;
  let cut = -1;
  let lastNonBlankWasList = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
    const trimmed = line.trim();
    if (!inFence) {
      const opener = line.match(/^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/);
      if (opener && !(opener[2][0] === '`' && opener[3].includes('`'))) {
        inFence = true;
        fenceChar = opener[2][0];
        fenceLen = opener[2].length;
        // Preserve list context across 1-3 space indented fences nested in a list item.
        if (opener[1].length === 0) lastNonBlankWasList = false;
      } else if (trimmed !== '') {
        // Track whether the preceding non-blank block could be an active list
        // (bullet/ordered item or indented continuation inside a list).
        if (/^\s*([-*+]\s|\d{1,9}[.)]\s)/.test(line)) {
          lastNonBlankWasList = true;
        } else if (!/^(?: {2,}|\t)/.test(line)) {
          lastNonBlankWasList = false;
        }
      }
    } else {
      const closer = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closer && closer[1][0] === fenceChar && closer[1].length >= fenceLen) {
        inFence = false;
      }
    }
    if (!inFence && i > 0 && trimmed === '') {
      let next = i + 1;
      while (next < lines.length && lines[next].trim() === '') next += 1;
      // The final line may still be mid-stream; never cut directly before it.
      if (next < lines.length - 1) {
        const opener = lines[next];
        // A blank line always terminates a preceding GFM table (`|`) or
        // blockquote (`>`), and a new list after a non-list block starts fresh.
        // Preserve 2+ space/tab list continuations, nested list items, ordered
        // list auto-numbering, and short loose unordered lists (< 4 KiB).
        const isIndentedContinuation =
          /^(\s{4,}|\s+([-*+]\s|\d{1,9}[.)]\s))/.test(opener) ||
          (lastNonBlankWasList && /^(?: {2,}|\t)/.test(opener));
        const isCol0Unordered = /^[-*+]\s/.test(opener);
        const isCol0Ordered = /^\d{1,9}[.)]\s/.test(opener);
        const continuesPriorBlock =
          isIndentedContinuation ||
          (lastNonBlankWasList && isCol0Ordered) ||
          (lastNonBlankWasList && isCol0Unordered && offset < 4096);
        if (!continuesPriorBlock) {
          let start = offset + lines[i].length + 1;
          for (let j = i + 1; j < next; j += 1) start += lines[j].length + 1;
          cut = start;
        }
      }
    }
    offset += lines[i].length + 1;
  }
  return cut;
};

type OpenTrailingFence = {
  /** Offset of the opening fence line within `tail`. */
  fenceStart: number;
  /** Offset where the code body starts within `tail` (past the opening line's newline). */
  codeStart: number;
  fenceChar: '`' | '~';
  fenceLen: number;
  /** Leading spaces (0..3) on the opening fence line (stripped per CommonMark §4.5). */
  fenceIndent: number;
  language: string;
  /** Length of `tail` the last time we confirmed the fence was still open. */
  checkedLen: number;
};

const isFenceClosingLine = (line: string, fenceChar: '`' | '~', fenceLen: number): boolean => {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
  const match = clean.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  return Boolean(match && match[1][0] === fenceChar && match[1].length >= fenceLen);
};

/**
 * Checks whether `tail` ends inside a top-level (0..3 leading spaces, not
 * nested inside a list/blockquote) unclosed fenced code block.
 */
const detectOpenTrailingFence = (tail: string): OpenTrailingFence | null => {
  if (!tail.includes('```') && !tail.includes('~~~')) return null;
  // Normalize lone CRs only when scanning offsets by walking raw line endings.
  let inFence = false;
  let fenceChar: '`' | '~' = '`';
  let fenceLen = 0;
  let fenceStart = -1;
  let codeStart = -1;
  let fenceInfo = '';
  let fenceIndent = 0;
  let prevLineBlank = true;
  let prevNonBlankWasList = false;
  let fenceFollowsList = false;
  let pos = 0;
  const len = tail.length;

  while (pos < len) {
    let lineEnd = pos;
    while (lineEnd < len && tail.charCodeAt(lineEnd) !== 10 && tail.charCodeAt(lineEnd) !== 13) {
      lineEnd += 1;
    }
    const line = tail.slice(pos, lineEnd);
    let nextPos = lineEnd;
    if (nextPos < len) {
      if (tail.charCodeAt(nextPos) === 13 && tail.charCodeAt(nextPos + 1) === 10) nextPos += 2;
      else nextPos += 1;
    }

    if (!inFence) {
      const opener = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
      if (opener && !(opener[2][0] === '`' && opener[3].includes('`'))) {
        inFence = true;
        fenceIndent = opener[1].length;
        fenceChar = opener[2][0] as '`' | '~';
        fenceLen = opener[2].length;
        fenceStart = pos;
        codeStart = nextPos;
        fenceInfo = opener[3];
        fenceFollowsList = prevNonBlankWasList;
      } else {
        const trimmed = line.trim();
        prevLineBlank = trimmed.length === 0;
        if (!prevLineBlank) {
          if (/^\s*([-*+]\s|\d{1,9}[.)]\s)/.test(line)) {
            prevNonBlankWasList = true;
          } else if (!/^(?: {2,}|\t)/.test(line)) {
            prevNonBlankWasList = false;
          }
        }
      }
    } else if (isFenceClosingLine(line, fenceChar, fenceLen)) {
      inFence = false;
      prevLineBlank = false;
      // Preserve list context after closing an indented fence inside a list.
      if (fenceIndent === 0) prevNonBlankWasList = false;
    }
    pos = nextPos;
  }

  if (!inFence || fenceIndent > 3) return null;
  if (fenceStart > 0 && !prevLineBlank) return null;
  // Indented fences after a list item belong inside that list item, not top-level.
  if (fenceIndent > 0 && fenceFollowsList) return null;
  // Wait until at least the opening fence line has ended so a partial fence header isn't split mid-word.
  if (codeStart <= fenceStart || codeStart > len) return null;
  const infoWord = fenceInfo.trim().split(/\s+/, 1)[0] ?? '';
  const language = fenceLanguage(infoWord ? `language-${infoWord}` : '');
  return {
    fenceStart,
    codeStart,
    fenceChar,
    fenceLen,
    fenceIndent,
    language,
    checkedLen: len,
  };
};

/** Checks only the newly appended lines of `tail` to see if an open trailing fence has closed. */
const openFenceClosedByAppend = (tail: string, fence: OpenTrailingFence): boolean => {
  if (tail.length <= fence.checkedLen) return false;
  let scanFrom = fence.checkedLen;
  while (
    scanFrom > fence.codeStart &&
    tail.charCodeAt(scanFrom - 1) !== 10 &&
    tail.charCodeAt(scanFrom - 1) !== 13
  ) {
    scanFrom -= 1;
  }
  let pos = scanFrom;
  const len = tail.length;
  while (pos < len) {
    let lineEnd = pos;
    while (lineEnd < len && tail.charCodeAt(lineEnd) !== 10 && tail.charCodeAt(lineEnd) !== 13) {
      lineEnd += 1;
    }
    if (isFenceClosingLine(tail.slice(pos, lineEnd), fence.fenceChar, fence.fenceLen)) {
      return true;
    }
    if (lineEnd < len) {
      if (tail.charCodeAt(lineEnd) === 13 && tail.charCodeAt(lineEnd + 1) === 10) pos = lineEnd + 2;
      else pos = lineEnd + 1;
    } else {
      pos = len;
    }
  }
  return false;
};

type FrozenMarkdown = {
  segments: string[];
  joined: string;
  lastFailedTailLen: number;
  openFence: OpenTrailingFence | null;
};

/**
 * Markdown for content that is still being appended to. Re-rendering a plain
 * MarkdownContent re-parses the entire text on every streamed chunk — an
 * O(transcript²) churn that grinds long turns and balloons the renderer's
 * native memory (the cause of the runaway-memory crashes on long threads).
 * This wrapper freezes the already-streamed prefix into memoized segments at
 * safe block boundaries, and isolates open trailing fenced code blocks so each
 * update re-parses only a small live tail. `refLinks` as on MarkdownContent.
 */
export const StreamingMarkdownContent: React.FC<{ content: string; refLinks?: boolean }> = React.memo(({ content, refLinks = false }) => {
  const frozenRef = useRef<FrozenMarkdown>({
    segments: [],
    joined: '',
    lastFailedTailLen: 0,
    openFence: null,
  });
  let frozen = frozenRef.current;
  // Anything but a pure append (a different message's text after a key reuse,
  // a segment re-split by a new activity anchor) invalidates the frozen
  // prefix: start over from the new text.
  if (frozen.joined && !content.startsWith(frozen.joined)) {
    frozen = { segments: [], joined: '', lastFailedTailLen: 0, openFence: null };
    frozenRef.current = frozen;
  }
  let tail = content.slice(frozen.joined.length);

  // Fast path while streaming inside an already-detected open trailing code
  // fence: check only the newly appended bytes for a closing fence instead of
  // re-scanning the entire tail or re-running ReactMarkdown over prose + code.
  let openFence = frozen.openFence;
  if (openFence) {
    if (tail.length < openFence.checkedLen || openFenceClosedByAppend(tail, openFence)) {
      openFence = null;
      frozen.openFence = null;
      frozen.lastFailedTailLen = 0;
    } else {
      openFence.checkedLen = tail.length;
    }
  }

  // Adaptively back off retry scans when a single long uncuttable block
  // (such as a giant tight GFM table or numbered list) is streaming.
  const retryStep = Math.max(STREAMING_RETRY_STEP, Math.min(8_192, tail.length >> 2));
  if (
    !openFence &&
    tail.length > STREAMING_FREEZE_THRESHOLD &&
    tail.length - frozen.lastFailedTailLen >= retryStep
  ) {
    const cut = findStreamingCut(tail);
    if (cut > 0) {
      frozen = {
        segments: [...frozen.segments, tail.slice(0, cut)],
        joined: frozen.joined + tail.slice(0, cut),
        lastFailedTailLen: 0,
        openFence: null,
      };
      frozenRef.current = frozen;
      tail = content.slice(frozen.joined.length);
    } else {
      frozen.lastFailedTailLen = tail.length;
    }
  }

  if (!openFence) {
    openFence = detectOpenTrailingFence(tail);
    frozen.openFence = openFence;
  }

  // One container for every segment: the blocks are siblings exactly as if the
  // text had been parsed whole, so a heading that opens a segment keeps its top
  // margin (`.markdown-content > :first-child` would zero it in a container of
  // its own) and margins between segments collapse as usual.
  if (!frozen.segments.length && !tail.trim()) return null;

  let tailNode: React.ReactNode = null;
  if (openFence) {
    const prefix = openFence.fenceStart > 0 ? tail.slice(0, openFence.fenceStart) : '';
    const rawCode = tail.slice(openFence.codeStart);
    let normalizedCode = rawCode.includes('\r') ? rawCode.replace(/\r\n?/g, '\n') : rawCode;
    if (openFence.fenceIndent > 0) {
      const stripRe = new RegExp(`^ {1,${openFence.fenceIndent}}`, 'gm');
      normalizedCode = normalizedCode.replace(stripRe, '');
    }
    tailNode = (
      <>
        {prefix.trim() ? <MarkdownBlocks content={prefix} refLinks={refLinks} /> : null}
        {openFence.language === 'mermaid' ? (
          <MermaidBlock code={normalizedCode} closed={false} />
        ) : (
          <CodeBlock code={normalizedCode} language={openFence.language} final={false} />
        )}
      </>
    );
  } else if (tail.trim()) {
    tailNode = <MarkdownBlocks content={tail} refLinks={refLinks} />;
  }

  const blocks = (
    <>
      {frozen.segments.map((segment, index) => (
        <MarkdownBlocks key={index} content={segment} refLinks={refLinks} />
      ))}
      {tailNode}
    </>
  );
  return <div className="markdown-content">{refLinks ? <BotRefsContext.Provider value>{blocks}</BotRefsContext.Provider> : blocks}</div>;
});
