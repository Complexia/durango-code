import dns from 'node:dns';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isPreviewFilePath, isRasterImageFilePath, isVideoFilePath } from '../app/codeFiles.ts';
import { readEditorFile } from './editor-files.js';
import { loadUndici } from './lib/mcp-sdk.js';
import { externalWebUrl, linkedFileCandidates } from './linked-navigation.js';

// What a link in a reply points at, for the card shown while hovering it.
//
// Web pages: the title, description and image a page publishes for previews.
// Hovering is not clicking, and an agent chose the address, so the request
// carries no cookies, only reaches public addresses (checked on every redirect
// and on the resolved IP it connects to), and is never made for a link that
// could do something when loaded (one-time codes, signed URLs, unsubscribe…).

const TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (compatible; DurangoCodeBot/1.0; link preview)';

// ---- Which addresses may be asked

const privateAddresses = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateAddresses.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  // 64:ff9b::/96 (NAT64) and 2002::/16 (6to4) can wrap a private IPv4 address.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) privateAddresses.addSubnet(address, prefix, 'ipv6');

export const isPublicAddress = (address) => {
  const family = net.isIP(address);
  return family !== 0 && !privateAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
};

const isPublicHost = (hostname) => {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(host)) return isPublicAddress(host);
  return host.includes('.') && !/\.(?:localhost|local|internal|lan|home|corp|test|invalid|example|onion|home\.arpa)$/.test(host);
};

const SENSITIVE_PARAM = /(?:^|[_.-])(?:access|api|auth|code|credential|jwt|key|magic|otp|password|pwd|secret|session|sig|signature|state|ticket|token)s?$|(?:token|signature|secret|apikey)$/i;
// `/verify/8f3a…`: a one-time code in the path.
const ACTION_PATH = /\/(?:activate|confirm|invites?|join|magic(?:-?link)?|reset(?:-?password)?|unsubscribe|verify)\/(?=[^/]*\d)[^/]{12,}/i;

/** The address to ask for a preview, or null when hovering must not load it. */
export const previewableUrl = (value) => {
  const safe = externalWebUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  url.hash = '';
  if (url.username || url.password || !isPublicHost(url.hostname)) return null;
  if ([...url.searchParams.keys()].some((name) => SENSITIVE_PARAM.test(name))) return null;
  if (ACTION_PATH.test(url.pathname)) return null;
  return url;
};

/** dns.lookup for the connection itself, so a name can't resolve to a private address after a check. */
export const publicLookup = (hostname, options, callback, lookup = dns.lookup) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(Object.assign(new Error('Not a public address.'), { code: 'EPRIVATE' }));
    }
    if (options?.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

let publicFetchPromise = null;
const loadPublicFetch = () => {
  publicFetchPromise ??= loadUndici()
    .then(({ Agent, fetch }) => {
      const dispatcher = new Agent({
        connect: { lookup: (hostname, options, callback) => publicLookup(hostname, options, callback), timeout: TIMEOUT_MS },
        keepAliveTimeout: 5_000,
      });
      return (url, options) => fetch(url, { ...options, dispatcher });
    })
    .catch((error) => {
      publicFetchPromise = null;
      throw error;
    });
  return publicFetchPromise;
};

// ---- Reading a page's head

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', middot: '·', bull: '•',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', times: '×', rarr: '→',
};
const decodeEntities = (text) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (whole, decimal, hex, name) => {
    if (name) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : whole;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
  });

const cleanText = (value, max) => {
  // Bidi controls could make text next to the domain read as something else.
  const text = decodeEntities(value ?? '').replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const isSpace = (char) => char === ' ' || char === '\n' || char === '\t' || char === '\r' || char === '\f';

/**
 * Every <meta>, <link> and the <title> up to the end of <head>. One pass that
 * never looks back, so a hostile page costs no more than its size.
 */
export const readHead = (html) => {
  const metas = [];
  const links = [];
  const lower = html.toLowerCase();
  let title = null;
  let at = 0;
  while ((at = html.indexOf('<', at)) !== -1) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end === -1) break;
      at = end + 3;
      continue;
    }
    if (lower.startsWith('</head', at)) break;
    let index = at + 1;
    while (index < html.length && /[a-z0-9/!-]/.test(lower[index])) index += 1;
    const name = lower.slice(at + 1, index);
    if (name === 'body') break;
    const attributes = {};
    while (index < html.length && html[index] !== '>') {
      if (isSpace(html[index]) || html[index] === '/') {
        index += 1;
        continue;
      }
      const start = index;
      while (index < html.length && !isSpace(html[index]) && html[index] !== '=' && html[index] !== '>') index += 1;
      const key = lower.slice(start, index);
      while (index < html.length && isSpace(html[index])) index += 1;
      let value = '';
      if (html[index] === '=') {
        index += 1;
        while (index < html.length && isSpace(html[index])) index += 1;
        const quote = html[index] === '"' || html[index] === "'" ? html[index] : null;
        const from = quote ? index + 1 : index;
        if (quote) {
          index = html.indexOf(quote, from);
          if (index === -1) index = html.length;
        } else {
          while (index < html.length && !isSpace(html[index]) && html[index] !== '>') index += 1;
        }
        value = html.slice(from, index);
        if (quote) index += 1;
      }
      if (key && !Object.hasOwn(attributes, key)) attributes[key] = value;
    }
    at = index + 1;
    if (name === 'meta') metas.push(attributes);
    else if (name === 'link') links.push(attributes);
    else if (name === 'title' || name === 'script' || name === 'style' || name === 'noscript') {
      const end = lower.indexOf(`</${name}`, at);
      if (end === -1) break;
      if (name === 'title') title ??= html.slice(at, end);
      at = end;
    }
  }
  return { metas, links, title };
};

const publicImageUrl = (value, base) => {
  if (!value) return null;
  try {
    const url = new URL(decodeEntities(value.trim()), base);
    // The app only loads images over https.
    return url.protocol === 'https:' && !url.username && isPublicHost(url.hostname) && url.href.length <= 4096 ? url.href : null;
  } catch {
    return null;
  }
};

const iconScore = (link) => {
  const rel = (link.rel ?? '').toLowerCase().split(/\s+/);
  const touch = rel.includes('apple-touch-icon');
  if (!rel.includes('icon') && !touch) return 0;
  if (/svg/i.test(link.type ?? '') || /\.svg(?:$|\?)/i.test(link.href ?? '')) return 4;
  const size = Number.parseInt(link.sizes ?? '', 10) || 0;
  if (touch) return 2;
  return size >= 32 ? 3 : 1;
};

/** The preview a page's HTML describes. `url` is where it was finally served from. */
export const parsePagePreview = (html, url) => {
  const { metas, links, title: documentTitle } = readHead(html);
  const meta = (...names) => {
    for (const name of names) {
      const found = metas.find((entry) => (entry.property ?? entry.name ?? '').toLowerCase() === name && entry.content?.trim());
      if (found) return found.content;
    }
    return '';
  };
  let title = cleanText(meta('og:title', 'twitter:title') || documentTitle, 200);
  const siteName = cleanText(meta('og:site_name', 'application-name'), 60);
  // "Address lookup tables | Solana", "GitHub - owner/repo": the card already shows whose page it is.
  if (siteName && title.toLowerCase().endsWith(siteName.toLowerCase())) {
    const page = title.slice(0, -siteName.length);
    if (/\S\s+[|·•–—-]\s+$/.test(page)) title = page.replace(/\s+[|·•–—-]\s+$/, '');
  } else if (siteName && title.toLowerCase().startsWith(siteName.toLowerCase())) {
    title = title.slice(siteName.length).match(/^\s+[|·•–—-]\s+(\S.*)$/)?.[1] ?? title;
  }
  const description = cleanText(meta('og:description', 'twitter:description', 'description'), 320);
  const icon = links
    .map((link) => ({ link, score: iconScore(link) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ link }) => publicImageUrl(link.href, url))
    .find(Boolean);
  return {
    title,
    description: description === title ? '' : description,
    image: publicImageUrl(meta('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'), url),
    icon: icon ?? publicImageUrl('/favicon.ico', url),
  };
};

const decodeHtml = (bytes, contentType) => {
  const declared =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1];
  try {
    return new TextDecoder(declared || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
};

const readHtmlHead = async (response) => {
  const chunks = [];
  let size = 0;
  let tail = '';
  for await (const chunk of response.body ?? []) {
    const bytes = Buffer.from(chunk);
    chunks.push(bytes);
    size += bytes.length;
    const text = bytes.toString('latin1');
    // Everything a card needs is in <head>; the rest of the page isn't downloaded.
    if (size >= MAX_HTML_BYTES || /<\/head/i.test(tail + text)) break;
    tail = text.slice(-8);
  }
  return Buffer.concat(chunks).subarray(0, MAX_HTML_BYTES);
};

// A private page that sends visitors to its login would preview as "Sign in".
const isLoginRedirect = (from, to) =>
  from.href !== to.href &&
  (/^(?:accounts?|auth|login|signin|sso|id)\./i.test(to.hostname) ||
    /\/(?:log-?in|sign-?in|sso|servicelogin|authorize)(?:\/|$)/i.test(to.pathname));

/** `{ ok: true, title, description, image, icon }`, else `{ ok: false }`, with the site's icon when it is a public page that wouldn't say more. */
export const previewWebLink = async (value, { fetchImpl } = {}) => {
  let url = previewableUrl(value);
  if (!url) return { ok: false };
  const asked = url;
  const nothing = { ok: false, icon: publicImageUrl('/favicon.ico', asked) };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const request = fetchImpl ?? (await loadPublicFetch());
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await request(url.href, {
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5', 'accept-language': 'en;q=0.9,*;q=0.5' },
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location) {
        url = previewableUrl(new URL(location, url).href);
        if (!url || isLoginRedirect(asked, url)) return nothing;
        continue;
      }
      if (!response.ok) return nothing;
      const contentType = response.headers.get('content-type') ?? '';
      if (/^image\//i.test(contentType)) {
        const name = decodeURIComponent(url.pathname.split('/').pop() || '');
        return { ok: true, title: cleanText(name, 200), description: '', image: publicImageUrl(url.href), icon: publicImageUrl('/favicon.ico', url) };
      }
      if (!/^(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) return nothing;
      const preview = parsePagePreview(decodeHtml(await readHtmlHead(response), contentType), url);
      return preview.title ? { ok: true, ...preview } : nothing;
    }
    return nothing;
  } catch {
    return nothing;
  } finally {
    clearTimeout(timer);
    // Also stops the rest of a page whose head has been read, and unread redirect bodies.
    controller.abort();
  }
};

// ---- Local files

const EXCERPT_LINES = 9;
const EXCERPT_LINE_CHARS = 160;

/** The lines a file link points at (`app.ts:42`, `app.ts:42:7-48`, `app.ts#L42-L48`), else null. */
export const linkedLines = (href) => {
  const match =
    /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(href) ?? /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(href);
  if (!match) return null;
  const from = Number(match[1]);
  const to = Number(match[2] ?? match[1]);
  return from > 0 ? { from, to: Math.max(from, to), suffix: match[0] } : null;
};

/** A few lines of `content` around `focus`, without the indentation they share. */
export const fileExcerpt = (content, focus) => {
  const lines = content.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const inFile = focus && focus.from <= lines.length ? { from: focus.from, to: Math.min(focus.to, lines.length) } : null;
  // The linked lines sit in the middle; a range longer than the card starts near its top.
  const room = inFile ? Math.max(1, Math.floor((EXCERPT_LINES - (inFile.to - inFile.from + 1)) / 2)) : 0;
  const start = inFile ? Math.max(0, Math.min(inFile.from - 1 - room, lines.length - EXCERPT_LINES)) : 0;
  const shown = lines.slice(start, start + EXCERPT_LINES).map((line) => line.replace(/\t/g, '  '));
  const indents = shown.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length);
  const indent = indents.length ? Math.min(...indents) : 0;
  return {
    startLine: start + 1,
    lines: shown.map((line) => line.slice(indent, indent + EXCERPT_LINE_CHARS)),
    focus: inFile,
  };
};

const shortPath = (filePath, baseDirs, homeDir) => {
  for (const base of [...baseDirs.filter((dir) => typeof dir === 'string' && path.isAbsolute(dir)), homeDir]) {
    const relative = base ? path.relative(base, filePath) : '';
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    return base === homeDir ? path.join('~', relative) : relative;
  }
  return filePath;
};

/** The file a link in a reply opens, resolved exactly like opening it. */
export const previewLinkedFile = async ({ href, baseDirs = [], homeDir = '' }) => {
  for (const candidate of linkedFileCandidates(href, baseDirs, homeDir)) {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) continue;
      const file = { ok: true, path: candidate, displayPath: shortPath(candidate, baseDirs, homeDir), size: stat.size };
      if (isRasterImageFilePath(candidate) || /\.svg$/i.test(candidate)) return { ...file, kind: 'image' };
      if (isVideoFilePath(candidate)) return { ...file, kind: 'video' };
      if (isPreviewFilePath(candidate)) return { ...file, kind: 'file' };
      const { content, preview } = await readEditorFile(candidate);
      if (preview === 'binary') return { ...file, kind: 'file' };
      const lines = linkedLines(String(href));
      // A file really named `notes:42` has no line to point at.
      return { ...file, kind: 'text', excerpt: fileExcerpt(content, lines && !candidate.endsWith(lines.suffix) ? lines : null) };
    } catch {
      // Try the next base directory or the path with its source location removed.
    }
  }
  return { ok: false };
};
