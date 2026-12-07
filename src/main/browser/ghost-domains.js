// Parallel Ghost Tabs Opt-In Domain Store:
// - Atomic JSON persistence (`browser-ghost-domains.json`)
// - Exact hostnames (`dashboard.stripe.com`, `github.com`) and wildcard
//   subdomains (`*.cloudflare.com`) with strict dot-boundary matching
// - Pure Node ESM with zero Electron dependency so unit tests run offline.
import fs from 'node:fs/promises';
import { writeFileAtomic } from '../atomic-write.js';

export const GHOST_DOMAIN_STORE_VERSION = 1;

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const HAS_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const NON_PORT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;

// Two-label public/multi-tenant suffixes where a leading wildcard (`*.co.uk`,
// `*.vercel.app`, etc.) would grant broad access across unrelated tenants.
const WILDCARD_BLOCKED_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'co.nz',
  'com.br',
  'github.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'herokuapp.com',
  'amazonaws.com',
]);

/**
 * Normalizes and validates a Ghost Tab domain pattern.
 * - Strips protocol (`http://`, `https://`), path, query, hash, port, and whitespace.
 * - Lowercases the domain.
 * - Allows exact multi-label hostnames (`dashboard.stripe.com`, `github.com`)
 *   and single leading wildcard subdomains (`*.cloudflare.com`).
 * - Rejects invalid hostnames, bare TLDs/wildcards (`*`, `*.com`), raw IPs / junk,
 *   non-HTTP(S) schemes, or whitespace.
 */
export const normalizeGhostDomain = (raw) => {
  if (typeof raw !== 'string') return null;
  let input = raw.trim().toLowerCase();
  if (!input || /\s/.test(input)) return null;

  if (HAS_SCHEME_RE.test(input)) {
    if (!HTTP_SCHEME_RE.test(input)) return null;
    input = input.replace(HTTP_SCHEME_RE, '');
  } else if (NON_PORT_SCHEME_RE.test(input)) {
    return null;
  }

  // Strip path, query, and fragment.
  input = input.split(/[/?#]/)[0];
  if (!input || input.includes('@')) return null;

  // Strip optional trailing port.
  const portMatch = /:(\d+)$/.exec(input);
  if (portMatch) {
    const portNum = Number(portMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    input = input.slice(0, portMatch.index);
  }
  if (!input || input.includes(':')) return null;

  // Strip a single trailing DNS root dot (reject double dots).
  if (input.endsWith('.') && !input.endsWith('..')) {
    input = input.slice(0, -1);
  }

  let wildcard = false;
  if (input.startsWith('*.')) {
    wildcard = true;
    input = input.slice(2);
  }
  if (!input || input.includes('*') || input.length > 253) return null;

  const labels = input.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  const tld = labels[labels.length - 1];
  if (!DNS_TLD_RE.test(tld)) return null;
  if (wildcard && labels.length === 2 && WILDCARD_BLOCKED_PUBLIC_SUFFIXES.has(input)) {
    return null;
  }

  return wildcard ? `*.${input}` : input;
};

/**
 * Checks whether a concrete `hostname` matches a Ghost Tab domain `pattern`.
 * - Exact lowercase match for non-wildcard patterns.
 * - For `*.example.com`, matches `foo.example.com`, `a.b.example.com`, and
 *   `example.com` with strict dot-boundary matching (never `evil-example.com`).
 */
export const matchesGhostDomain = (hostname, pattern) => {
  const host = String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host || /\s/.test(host) || host.includes('*')) return false;

  const normalizedPattern = normalizeGhostDomain(pattern);
  if (!normalizedPattern) return false;

  if (normalizedPattern.startsWith('*.')) {
    const base = normalizedPattern.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === normalizedPattern;
};

const extractHostname = (hostnameOrUrl) => {
  if (typeof hostnameOrUrl !== 'string') return '';
  const raw = hostnameOrUrl.trim();
  if (!raw || /\s/.test(raw)) return '';

  if (HAS_SCHEME_RE.test(raw)) {
    if (!HTTP_SCHEME_RE.test(raw)) return '';
    try {
      const parsed = new URL(raw);
      return parsed.hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      return '';
    }
  }
  if (NON_PORT_SCHEME_RE.test(raw)) return '';

  try {
    const parsed = new URL(`https://${raw}`);
    return parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
};

// ---- Persistent Atomic Store ------------------------------------------------

let defaultGhostDomainStorePath = null;
const storeWriteQueues = new Map();

export const setGhostDomainStorePath = (filePath) => {
  if (filePath === null) {
    defaultGhostDomainStorePath = null;
    return;
  }
  if (typeof filePath === 'string' && filePath.trim()) {
    defaultGhostDomainStorePath = filePath.trim();
  }
};

export const getGhostDomainStorePath = () => defaultGhostDomainStorePath;

const serializeStoreWrite = (filePath, op) => {
  const prev = storeWriteQueues.get(filePath) ?? Promise.resolve();
  const next = prev.then(op, op);
  storeWriteQueues.set(filePath, next.catch(() => {}));
  return next;
};

const sortDomainEntries = (entries) =>
  [...entries].sort((a, b) => a.domain.localeCompare(b.domain));

const readStoreFile = async (filePath) => {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const byDomain = new Map();
    const rawItems = Array.isArray(parsed?.domains)
      ? parsed.domains
      : parsed?.domains && typeof parsed.domains === 'object'
        ? Object.values(parsed.domains)
        : [];
    for (const item of rawItems) {
      const domain = normalizeGhostDomain(typeof item === 'string' ? item : item?.domain);
      if (!domain || byDomain.has(domain)) continue;
      const addedAt =
        typeof item === 'object' && item !== null && typeof item.addedAt === 'string' && item.addedAt
          ? item.addedAt
          : '';
      byDomain.set(domain, { domain, addedAt });
    }
    return {
      version: GHOST_DOMAIN_STORE_VERSION,
      domains: sortDomainEntries(byDomain.values()),
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // Corrupt JSON shouldn't crash callers; treat as empty.
    }
  }
  return { version: GHOST_DOMAIN_STORE_VERSION, domains: [] };
};

const writeStoreFile = async (filePath, storeData) => {
  await writeFileAtomic(filePath, `${JSON.stringify(storeData, null, 2)}\n`, { mode: 0o600 });
};

export const createGhostDomainStore = ({ filePath = null } = {}) => {
  const resolvePath = () => filePath || defaultGhostDomainStorePath;

  const list = async () => {
    const targetPath = resolvePath();
    if (!targetPath) return [];
    const data = await readStoreFile(targetPath);
    return data.domains;
  };

  const add = async (rawDomain) => {
    const domain = normalizeGhostDomain(rawDomain);
    if (!domain) {
      const domains = await list();
      return {
        ok: false,
        domain: null,
        domains,
        error: 'Enter a valid domain (for example, dashboard.stripe.com or *.railway.com).',
      };
    }
    const targetPath = resolvePath();
    if (!targetPath) {
      return {
        ok: false,
        domain: null,
        domains: [],
        error: 'Ghost domain store path is not configured.',
      };
    }
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      const exists = data.domains.some((entry) => entry.domain === domain);
      const nextDomains = exists
        ? data.domains
        : sortDomainEntries([...data.domains, { domain, addedAt: new Date().toISOString() }]);
      if (!exists) {
        await writeStoreFile(targetPath, {
          version: GHOST_DOMAIN_STORE_VERSION,
          domains: nextDomains,
        });
      }
      return { ok: true, domain, domains: nextDomains };
    });
  };

  const remove = async (rawDomain) => {
    const normalized = normalizeGhostDomain(rawDomain);
    const fallback = typeof rawDomain === 'string' ? rawDomain.trim().toLowerCase() : '';
    const needle = normalized || fallback;
    const targetPath = resolvePath();
    if (!targetPath) {
      return {
        ok: false,
        removed: false,
        domain: null,
        domains: [],
        error: 'Ghost domain store path is not configured.',
      };
    }
    return serializeStoreWrite(targetPath, async () => {
      const data = await readStoreFile(targetPath);
      if (!needle) {
        return { ok: true, removed: false, domain: null, domains: data.domains };
      }
      const nextDomains = data.domains.filter((entry) => entry.domain !== needle);
      const removed = nextDomains.length !== data.domains.length;
      if (removed) {
        await writeStoreFile(targetPath, {
          version: GHOST_DOMAIN_STORE_VERSION,
          domains: nextDomains,
        });
      }
      return { ok: true, removed, domain: needle, domains: nextDomains };
    });
  };

  const isAllowed = async (hostnameOrUrl) => {
    const hostname = extractHostname(hostnameOrUrl);
    if (!hostname) return false;
    const domains = await list();
    return domains.some((entry) => matchesGhostDomain(hostname, entry.domain));
  };

  return { list, add, remove, isAllowed, getPath: resolvePath };
};

const defaultStore = createGhostDomainStore();

export const listGhostDomains = () => defaultStore.list();
export const addGhostDomain = (rawDomain) => defaultStore.add(rawDomain);
export const removeGhostDomain = (rawDomain) => defaultStore.remove(rawDomain);
export const isGhostDomainAllowed = (hostnameOrUrl) => defaultStore.isAllowed(hostnameOrUrl);
