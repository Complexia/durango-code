import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, Copy, File, FileCode2, FileText, Film, Globe, Image as ImageIcon } from 'lucide-react';
import type { LinkedFilePreview } from '../types';
import { decodeMediaPath, formatAttachmentSize } from './attachments';
import { codeFilePreviewSrc } from './codeFiles';
import { codeStyle, useHighlightedLines } from './codeHighlight';
import { getLanguageFromPath } from './language';
import {
  dismissLinkPreview,
  holdLinkPreview,
  leaveLinkPreview,
  linkPreviewVersion,
  placeLinkPreview,
  readLinkPreview,
  readLinkPreviewState,
  subscribeLinkPreview,
  titleFromPath,
  trackLinkPreviewPointer,
  type LinkPreviewPage,
  type LinkPreviewState,
  type LinkPreviewTarget,
} from './linkPreview';

const CARD_ID = 'link-preview-card';
const WEB_WIDTH = 340;
const FILE_WIDTH = 460;
/** About the tallest a card gets, so it picks a side once and grows in place. */
const FULL_HEIGHT = 320;
/** With less room than this the page's image is left out. */
const IMAGE_MIN_HEIGHT = 290;

const CopyButton: React.FC<{ value: string; label: string }> = ({ value, label }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="link-preview-copy"
      tabIndex={-1}
      title={copied ? 'Copied' : label}
      aria-label={copied ? 'Copied' : label}
      data-copied={copied ? '' : undefined}
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => setCopied(true), () => undefined);
      }}
    >
      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  );
};

const SiteIcon: React.FC<{ src: string | null | undefined }> = ({ src }) => {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <Globe size={14} className="link-preview-glyph" aria-hidden />;
  return <img className="link-preview-favicon" src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(src)} />;
};

const webAddress = (value: string) => {
  try {
    const url = new URL(value);
    const path = decodeMediaPath(url.pathname).replace(/\/$/, '');
    return { host: url.host.replace(/^www\./, ''), path };
  } catch {
    return { host: value, path: '' };
  }
};

const WebPreview: React.FC<{
  target: Extract<LinkPreviewTarget, { kind: 'web' }>;
  page: LinkPreviewPage | undefined;
  showImage: boolean;
}> = ({ target, page, showImage }) => {
  const { host, path } = webAddress(target.url);
  const known = page?.ok ? page : null;
  const picture = known?.picture;
  const ratio = picture ? picture.width / picture.height : 0;
  // Logos and avatars sit beside the title instead of being blown up across the card.
  const wide = !!picture && ratio >= 1.25 && picture.width >= 280;
  const guessed = titleFromPath(path);
  const title = known?.title || guessed || `${host}${path}`;
  const description = known ? known.description || target.hint : target.hint || (guessed ? path : '');
  return (
    <>
      {picture && wide && showImage ? (
        <div className="link-preview-image" style={{ aspectRatio: Math.min(2.4, Math.max(1.7, ratio)) }}>
          <img src={picture.src} alt="" referrerPolicy="no-referrer" />
        </div>
      ) : null}
      <div className="link-preview-body">
        {page === undefined ? (
          <div className="link-preview-loading" aria-label="Loading preview">
            <span />
            <span />
            <span />
          </div>
        ) : (
          <div className="link-preview-text">
            <div>
              <div className="link-preview-title">{title}</div>
              {description ? <div className="link-preview-description">{description}</div> : null}
            </div>
            {picture && !wide ? <img className="link-preview-thumb" src={picture.src} alt="" referrerPolicy="no-referrer" /> : null}
          </div>
        )}
      </div>
      <div className="link-preview-footer">
        <SiteIcon src={page?.icon} />
        <span className="link-preview-source">{host}</span>
        <CopyButton value={target.url} label="Copy link" />
        <ArrowUpRight size={14} className="link-preview-glyph" aria-hidden />
      </div>
    </>
  );
};

const CodeExcerpt: React.FC<{ path: string; excerpt: NonNullable<LinkedFilePreview['excerpt']> }> = ({ path, excerpt }) => {
  const name = path.split(/[\\/]/).pop() ?? path;
  const language = name.lastIndexOf('.') > 0 ? name.split('.').pop()!.toLowerCase() : getLanguageFromPath(name);
  // An excerpt that starts inside a block comment would be colored as code.
  const midComment = /^\s*\*(?:\s|\/|$)/.test(excerpt.lines[0] ?? '') && !/^(?:md|mdx|markdown)$/.test(language);
  const code = excerpt.lines.join('\n');
  const highlighted = useHighlightedLines(midComment ? `/*\n${code}` : code, language, true)?.lines.slice(midComment ? 1 : 0);
  const { startLine, focus } = excerpt;
  return (
    <div className="link-preview-code" style={{ '--link-preview-gutter': `${String(startLine + excerpt.lines.length - 1).length}ch` } as React.CSSProperties}>
      {excerpt.lines.map((line, index) => {
        const number = startLine + index;
        return (
          <div key={number} className="link-preview-line" data-focus={focus && number >= focus.from && number <= focus.to ? '' : undefined}>
            <span aria-hidden>{number}</span>
            <code>
              {highlighted?.[index]
                ? highlighted[index].map((run, runIndex) => <span key={runIndex} style={codeStyle(run.style)}>{run.content}</span>)
                : line}
            </code>
          </div>
        );
      })}
    </div>
  );
};

const fileIcon = (name: string, kind: LinkedFilePreview['kind'] | undefined) => {
  if (kind === 'image') return ImageIcon;
  if (kind === 'video') return Film;
  if (/\.(?:md|mdx|txt|rst|pdf|log)$/i.test(name)) return FileText;
  return kind === 'file' ? File : FileCode2;
};

const FilePreview: React.FC<{
  target: Extract<LinkPreviewTarget, { kind: 'file' }>;
  file: LinkedFilePreview | null | undefined;
  showImage: boolean;
}> = ({ target, file, showImage }) => {
  const [brokenImage, setBrokenImage] = useState(false);
  const written = decodeMediaPath(target.href.replace(/^file:\/\//i, ''));
  const location = /(?:#L|:)(\d+)(?:C\d+|:\d+)?(?:-L?(\d+)(?:C\d+|:\d+)?)?$/i.exec(written);
  const filePath = file?.displayPath ?? (location ? written.slice(0, location.index) : written);
  const name = filePath.split(/[\\/]/).pop() || filePath;
  const folder = filePath.slice(0, filePath.length - name.length).replace(/[\\/]$/, '');
  const focus = file ? file.excerpt?.focus : location ? { from: Number(location[1]), to: Number(location[2] ?? location[1]) } : null;
  const Icon = fileIcon(name, file?.kind);
  const missing = file === null && !target.machineName;
  return (
    <>
      <div className="link-preview-file">
        <Icon size={15} className="link-preview-glyph" aria-hidden />
        <span className="link-preview-title">{name}</span>
        {focus ? <span className="link-preview-lines">{focus.to > focus.from ? `Lines ${focus.from}–${focus.to}` : `Line ${focus.from}`}</span> : null}
      </div>
      {file?.kind === 'image' && showImage && !brokenImage ? (
        <div className="link-preview-image is-file">
          <img src={codeFilePreviewSrc(file.path)} alt="" onError={() => setBrokenImage(true)} />
        </div>
      ) : null}
      {file?.excerpt?.lines.length ? <CodeExcerpt path={file.path} excerpt={file.excerpt} /> : null}
      <div className="link-preview-footer">
        <span className="link-preview-source">
          {missing ? 'Not found on this computer' : (folder || 'Project folder')}
          {target.machineName ? ` · on ${target.machineName}` : ''}
          {file && file.kind !== 'text' ? ` · ${formatAttachmentSize(file.size)}` : ''}
        </span>
        <CopyButton value={file?.path ?? filePath} label="Copy path" />
      </div>
    </>
  );
};

const Card: React.FC<{ state: LinkPreviewState }> = ({ state }) => {
  const { target } = state;
  const data = readLinkPreview(target);
  const cardRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const width = Math.min(target.kind === 'web' ? WEB_WIDTH : FILE_WIDTH, window.innerWidth - 20);
  const place = placeLinkPreview(state, { width, height: FULL_HEIGHT }, { width: window.innerWidth, height: window.innerHeight });

  // The card's height follows its content through a CSS transition, so a title
  // or image arriving late makes it grow instead of jump.
  useLayoutEffect(() => {
    const card = cardRef.current;
    const content = contentRef.current;
    if (!card || !content) return;
    const fit = () => {
      card.style.height = `${content.offsetHeight + 2}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(content);
    return () => observer.disconnect();
  }, [state.id, place.side]);

  const showImage = place.maxHeight >= IMAGE_MIN_HEIGHT;
  return (
    <div
      // Going from over a link to under one starts a new card instead of sliding across the text.
      key={place.side}
      className="link-preview-anchor"
      data-side={place.side}
      style={{ width, transform: `translate3d(${place.left}px, ${place.top}px, 0)` }}
    >
      <div
        ref={cardRef}
        id={CARD_ID}
        role="tooltip"
        className="link-preview"
        data-kind={target.kind}
        data-closing={state.closing ? '' : undefined}
        style={{ maxHeight: place.maxHeight }}
        onPointerEnter={holdLinkPreview}
        onPointerLeave={leaveLinkPreview}
        onClick={() => {
          dismissLinkPreview();
          target.open();
        }}
      >
        <div ref={contentRef} key={state.id} className="link-preview-content">
          {target.kind === 'web' ? (
            <WebPreview target={target} page={data as LinkPreviewPage | undefined} showImage={showImage} />
          ) : (
            <FilePreview target={target} file={data as LinkedFilePreview | null | undefined} showImage={showImage} />
          )}
        </div>
      </div>
    </div>
  );
};

const insideCard = (target: EventTarget | null) => target instanceof Element && !!target.closest('.link-preview');

/** Draws the preview card for whichever link is hovered or focused (./linkPreview.ts). Mounted once. */
export const LinkPreviewHost: React.FC = () => {
  useSyncExternalStore(subscribeLinkPreview, linkPreviewVersion, linkPreviewVersion);
  const state = readLinkPreviewState();
  const anchor = state && !state.closing ? state.anchor : null;

  useEffect(() => {
    window.addEventListener('pointermove', trackLinkPreviewPointer, { capture: true, passive: true });
    // Also stops a card that is about to open.
    const dismissOutside = (event: Event) => {
      if (!insideCard(event.target)) dismissLinkPreview();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!['Shift', 'Control', 'Alt', 'Meta', 'Tab'].includes(event.key)) dismissLinkPreview();
    };
    const options = { capture: true, passive: true };
    window.addEventListener('pointerdown', dismissOutside, options);
    window.addEventListener('wheel', dismissLinkPreview, options);
    window.addEventListener('keydown', onKeyDown, options);
    window.addEventListener('blur', dismissLinkPreview);
    window.addEventListener('resize', dismissLinkPreview);
    return () => {
      window.removeEventListener('pointermove', trackLinkPreviewPointer, options);
      window.removeEventListener('pointerdown', dismissOutside, options);
      window.removeEventListener('wheel', dismissLinkPreview, options);
      window.removeEventListener('keydown', onKeyDown, options);
      window.removeEventListener('blur', dismissLinkPreview);
      window.removeEventListener('resize', dismissLinkPreview);
    };
  }, []);

  useEffect(() => {
    if (!anchor) return;
    anchor.setAttribute('aria-describedby', CARD_ID);
    const { left, top } = anchor.getBoundingClientRect();
    // A streaming reply can move or replace the link without any scroll event.
    const timer = window.setInterval(() => {
      const now = anchor.getBoundingClientRect();
      if (!anchor.isConnected || Math.abs(now.top - top) > 2 || Math.abs(now.left - left) > 2) dismissLinkPreview();
    }, 150);
    return () => {
      window.clearInterval(timer);
      anchor.removeAttribute('aria-describedby');
    };
  }, [anchor]);

  return state ? createPortal(<Card state={state} />, document.body) : null;
};
