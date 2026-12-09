// Sandboxed per-tab clipboard capture for SPA "Copy JSON" / "Copy CSV" buttons.
// Captures text written by a page via `navigator.clipboard.writeText`,
// `navigator.clipboard.write`, `document.execCommand('copy')`, or `copy` events
// into a per-tab memory buffer without ever reading the user's OS clipboard or
// polluting enumerable `window` globals. Pure Node ESM (no Electron imports).

import { extractJsonPath, parseAndScrubResponseBody, scrubCapturedText } from './network-capture.js';

export const CLIPBOARD_BINDING_NAME = '__durangoClipboardCapture';
export const CLIPBOARD_MAX_BYTES = 256 * 1024;
export const CLIPBOARD_IN_PAGE_MAX_CHARS = 300_000;
export const CLIPBOARD_CAPTURE_WAIT_MS = 450;
export const CLIPBOARD_POLL_INTERVAL_MS = 25;
const CLIPBOARD_MAX_DISPLAY_CHARS = 16_000;

const CLIPBOARD_STATE_SYMBOL_KEY = 'durango.sandboxClipboard';

/**
 * Main-world sandboxed clipboard capture installer.
 * - Uses a non-enumerable `Symbol.for(...)` state slot (zero enumerable `window` globals).
 * - Immediately captures and deletes the transient CDP binding global so page scripts cannot see it.
 * - Wraps `navigator.clipboard.writeText`, `navigator.clipboard.write`, `document.execCommand('copy')`,
 *   and capture-phase `copy` events (`clipboardData.setData`).
 * - Resolves cleanly even when the tab is unfocused/in a background window so SPAs do not fail with
 *   `NotAllowedError: Document is not focused`.
 * - Never calls `navigator.clipboard.readText()` or reads the OS clipboard.
 */
export const CLIPBOARD_INSTALL_SOURCE = `(() => {
  const STATE_SYM = Symbol.for(${JSON.stringify(CLIPBOARD_STATE_SYMBOL_KEY)});
  const BINDING = ${JSON.stringify(CLIPBOARD_BINDING_NAME)};
  const MAX_CHARS = ${CLIPBOARD_IN_PAGE_MAX_CHARS};
  let bindingFn = null;
  try {
    if (typeof globalThis[BINDING] === 'function') {
      bindingFn = globalThis[BINDING];
      try { delete globalThis[BINDING]; } catch {}
    }
  } catch {}

  let state = globalThis[STATE_SYM];
  if (state && state.installed) {
    if (bindingFn) state.notify = bindingFn;
    return { ok: true, installed: true, seq: state.seq || 0 };
  }

  state = {
    installed: true,
    seq: 0,
    last: null,
    notify: bindingFn,
  };
  try {
    Object.defineProperty(globalThis, STATE_SYM, {
      value: state,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch {
    globalThis[STATE_SYM] = state;
  }

  const record = (rawText, source, mimeType) => {
    const full = String(rawText ?? '');
    const truncated = full.length > MAX_CHARS;
    const text = truncated ? full.slice(0, MAX_CHARS) : full;
    state.seq += 1;
    const entry = {
      seq: state.seq,
      text,
      mimeType: String(mimeType || 'text/plain'),
      source: String(source || 'sandbox'),
      ts: Date.now(),
      truncated,
    };
    state.last = entry;
    if (typeof state.notify === 'function') {
      try {
        state.notify(JSON.stringify(entry));
      } catch {}
    }
    return entry;
  };

  const wrapMethod = (target, prop, makeWrapper) => {
    if (!target || typeof target[prop] !== 'function') return false;
    const orig = target[prop];
    const wrapped = makeWrapper(orig);
    try {
      Object.defineProperty(target, prop, {
        value: wrapped,
        writable: true,
        enumerable: false,
        configurable: true,
      });
      return true;
    } catch {
      try {
        target[prop] = wrapped;
        return true;
      } catch {
        return false;
      }
    }
  };

  try {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
    if (clip) {
      wrapMethod(clip, 'writeText', (orig) => function writeText(text) {
        record(text, 'clipboard.writeText', 'text/plain');
        try {
          const res = orig.call(this, text);
          if (res && typeof res.then === 'function') {
            return res.catch(() => undefined);
          }
          return Promise.resolve(res);
        } catch {
          return Promise.resolve();
        }
      });

      wrapMethod(clip, 'write', (orig) => function write(items) {
        const list = items && typeof items[Symbol.iterator] === 'function' ? Array.from(items) : [];
        const extractPromise = (async () => {
          const preferredTypes = ['text/plain', 'application/json', 'text/csv', 'text/html'];
          for (const item of list) {
            if (!item || typeof item.getType !== 'function') continue;
            const types = Array.isArray(item.types) ? item.types : [];
            const chosen = preferredTypes.find((t) => types.includes(t)) || types.find((t) => /^text\\//i.test(t));
            if (!chosen) continue;
            try {
              const blob = await item.getType(chosen);
              if (blob && typeof blob.text === 'function') {
                const txt = await blob.text();
                record(txt, 'clipboard.write', chosen);
                return;
              }
            } catch {}
          }
        })();
        return extractPromise.then(() => {
          try {
            const res = orig.call(this, items);
            if (res && typeof res.then === 'function') {
              return res.catch(() => undefined);
            }
            return undefined;
          } catch {
            return undefined;
          }
        });
      });
    }
  } catch {}

  try {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener(
        'copy',
        (event) => {
          const dt = event && event.clipboardData;
          if (!dt || typeof dt.setData !== 'function') return;
          const origSetData = dt.setData.bind(dt);
          try {
            dt.setData = function setData(format, data) {
              const fmt = String(format || 'text/plain');
              if (fmt === 'text/plain' || fmt === 'Text' || fmt === 'application/json' || fmt === 'text/csv' || !state.last || state.last.source !== 'copy-event') {
                record(data, 'copy-event', fmt === 'Text' ? 'text/plain' : fmt);
              }
              try {
                return origSetData(format, data);
              } catch {
                return undefined;
              }
            };
          } catch {}
        },
        true
      );
    }
  } catch {}

  try {
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const readSelection = () => {
        try {
          const active = document.activeElement;
          if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && typeof active.value === 'string') {
            const start = typeof active.selectionStart === 'number' ? active.selectionStart : 0;
            const end = typeof active.selectionEnd === 'number' ? active.selectionEnd : active.value.length;
            if (end > start) return active.value.slice(start, end);
            if (active.value) return active.value;
          }
        } catch {}
        try {
          const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
          if (sel) {
            const s = sel.toString();
            if (s) return s;
          }
        } catch {}
        return '';
      };

      wrapMethod(document, 'execCommand', (orig) => function execCommand(commandId, showUI, value) {
        const isCopy = String(commandId || '').toLowerCase() === 'copy';
        const seqBefore = state.seq;
        const selectedBefore = isCopy ? readSelection() : '';
        let ok = false;
        try {
          ok = Boolean(orig.apply(this, arguments));
        } catch {
          ok = false;
        }
        if (isCopy && state.seq === seqBefore && selectedBefore) {
          record(selectedBefore, 'execCommand.copy', 'text/plain');
        }
        return isCopy ? (ok || state.seq > seqBefore) : ok;
      });
    }
  } catch {}

  return { ok: true, installed: true, seq: state.seq || 0 };
})()`;

const CLIPBOARD_READ_SOURCE = (clear) => `(() => {
  const state = globalThis[Symbol.for(${JSON.stringify(CLIPBOARD_STATE_SYMBOL_KEY)})];
  if (!state) return { installed: false, seq: 0, last: null };
  const last = state.last ? Object.assign({}, state.last) : null;
  if (${clear ? 'true' : 'false'}) {
    state.last = null;
  }
  return { installed: true, seq: state.seq || 0, last };
})()`;

const CLIPBOARD_CLEAR_SOURCE = `(() => {
  const state = globalThis[Symbol.for(${JSON.stringify(CLIPBOARD_STATE_SYMBOL_KEY)})];
  if (state) state.last = null;
  return { ok: true };
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const truncateUtf8 = (text, maxBytes) => {
  const str = String(text ?? '');
  const totalBytes = Buffer.byteLength(str, 'utf8');
  if (totalBytes <= maxBytes) return { text: str, byteLength: totalBytes, truncated: false };
  const buf = Buffer.from(str, 'utf8');
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return { text: sliced, byteLength: Buffer.byteLength(sliced, 'utf8'), truncated: true };
};

export const normalizeCapturedClipboard = (raw, { redactString } = {}) => {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') {
    return null;
  }
  // Scrub secrets BEFORE truncating so a truncated secret prefix cannot escape redaction.
  const scrubbedFull = scrubCapturedText(raw.text, redactString);
  const { text, byteLength, truncated: hostTruncated } = truncateUtf8(scrubbedFull, CLIPBOARD_MAX_BYTES);
  const truncated = Boolean(raw.truncated) || hostTruncated;
  const seq = Number.isFinite(Number(raw.seq)) ? Number(raw.seq) : 0;
  const ts = Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : Date.now();
  const mimeType = typeof raw.mimeType === 'string' && raw.mimeType.trim() ? raw.mimeType.trim().slice(0, 120) : 'text/plain';
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 64) : 'sandbox';

  const parsedJson = parseAndScrubResponseBody(text, {
    redactString,
    maxBodyBytes: CLIPBOARD_MAX_BYTES,
  });

  if (parsedJson.ok) {
    return {
      captured: true,
      seq,
      text: parsedJson.jsonText,
      mimeType,
      source,
      ts,
      byteLength: parsedJson.byteLength,
      truncated,
      isJson: true,
      json: parsedJson.parsed,
      jsonShape: parsedJson.shape,
    };
  }

  return {
    captured: true,
    seq,
    text,
    mimeType,
    source,
    ts,
    byteLength,
    truncated,
    isJson: false,
  };
};

export const parseClipboardBindingPayload = (payload, { redactString } = {}) => {
  if (typeof payload !== 'string' || !payload) return null;
  try {
    const parsed = JSON.parse(payload);
    return normalizeCapturedClipboard(parsed, { redactString });
  } catch {
    return null;
  }
};

export const armTabClipboardCapture = async (tab) => {
  if (!tab?.cdp?.send) {
    throw new Error('Clipboard capture requires an attached tab debugger.');
  }
  await tab.cdp.attach?.();
  await tab.cdp.send('Runtime.addBinding', { name: CLIPBOARD_BINDING_NAME }, 2_000).catch(() => {});
  const evalRes = await tab.cdp.send(
    'Runtime.evaluate',
    {
      expression: CLIPBOARD_INSTALL_SOURCE,
      returnByValue: true,
      awaitPromise: false,
    },
    3_000
  );
  const val = evalRes?.result?.value;
  const seq = Number.isFinite(Number(val?.seq)) ? Number(val.seq) : (tab.lastClipboard?.seq ?? 0);
  return { ok: true, seq };
};

export const clearTabClipboardCapture = async (tab) => {
  if (tab) tab.lastClipboard = null;
  if (tab?.cdp?.send && (tab.cdp.isAttached?.() ?? true)) {
    await tab.cdp
      .send(
        'Runtime.evaluate',
        {
          expression: CLIPBOARD_CLEAR_SOURCE,
          returnByValue: true,
          awaitPromise: false,
        },
        1_500
      )
      .catch(() => {});
  }
  return { ok: true };
};

export const readTabClipboardCapture = async (
  tab,
  { clear = false, waitMs = 0, sinceSeq = null, redactString, allowEvaluate = true } = {}
) => {
  const isFresh = (entry) =>
    Boolean(entry && entry.captured && (sinceSeq === null || (Number(entry.seq) || 0) > sinceSeq));

  const pollOnce = async () => {
    if (isFresh(tab?.lastClipboard)) {
      const entry = normalizeCapturedClipboard(tab.lastClipboard, { redactString });
      if (entry && clear) {
        await clearTabClipboardCapture(tab);
      } else if (entry) {
        tab.lastClipboard = entry;
      }
      return entry;
    }
    if (!allowEvaluate || !tab?.cdp?.send) return null;
    try {
      const evalRes = await tab.cdp.send(
        'Runtime.evaluate',
        {
          expression: CLIPBOARD_READ_SOURCE(false),
          returnByValue: true,
          awaitPromise: false,
        },
        2_000
      );
      const val = evalRes?.result?.value;
      if (val?.last && (sinceSeq === null || (Number(val.last.seq) || 0) > sinceSeq)) {
        const entry = normalizeCapturedClipboard(val.last, { redactString });
        if (entry) {
          if (clear) {
            await clearTabClipboardCapture(tab);
          } else {
            tab.lastClipboard = entry;
          }
          return entry;
        }
      }
    } catch {
      // Tab may be navigating or detached; fall back to tab.lastClipboard below.
    }
    return null;
  };

  const first = await pollOnce();
  if (first) return first;

  const deadline = waitMs > 0 ? Date.now() + Math.min(2_000, Math.max(0, Number(waitMs) || 0)) : 0;
  while (deadline > 0 && Date.now() < deadline) {
    await sleep(CLIPBOARD_POLL_INTERVAL_MS);
    const hit = await pollOnce();
    if (hit) return hit;
  }

  if (clear) {
    await clearTabClipboardCapture(tab);
  }
  return {
    captured: false,
    seq: tab?.lastClipboard?.seq ?? 0,
    text: '',
    mimeType: null,
    source: null,
    ts: null,
    byteLength: 0,
    truncated: false,
    isJson: false,
  };
};

const formatByteSize = (bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
};

const formatClipboardShapeBadge = (entry) => {
  if (!entry?.isJson || !entry.jsonShape) return '';
  const shape = entry.jsonShape;
  if (typeof shape.rowCount === 'number') {
    const unit = shape.rowCount === 1 ? 'row' : 'rows';
    const pathPart = shape.arrayPath ? `${shape.arrayPath}: ` : '';
    return ` [JSON ${pathPart}${shape.rowCount} ${unit}]`;
  }
  if (shape.kind === 'object' && Array.isArray(shape.keys) && shape.keys.length > 0) {
    return ` [JSON {${shape.keys.slice(0, 6).join(', ')}}]`;
  }
  return ' [JSON]';
};

export const formatClipboardResult = (
  entry,
  { tabId = '', path = '', offset = 0, limit = null, redactString } = {}
) => {
  const prefix = tabId ? `Tab ${tabId} · ` : '';
  if (!entry || !entry.captured) {
    return {
      text: `${prefix}No sandboxed clipboard capture recorded yet. Pass \`capture_clipboard: true\` on browser_click (e.g. clicking a "Copy JSON" or "Copy CSV" button) or call browser_clipboard({ action: "arm" }) before triggering a copy.`,
      data: entry || {
        captured: false,
        text: '',
        mimeType: null,
        source: null,
        ts: null,
        byteLength: 0,
        truncated: false,
        isJson: false,
      },
    };
  }

  const normPath = typeof path === 'string' ? path.trim() : '';
  const normOffset = Number.isInteger(Number(offset)) && Number(offset) > 0 ? Number(offset) : 0;
  const normLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : null;

  let rendered = entry.text;
  let extractedJson = entry.isJson ? entry.json : undefined;
  let sliceMeta = null;

  if (entry.isJson) {
    let val = entry.json;
    if (normPath) {
      const hit = extractJsonPath(val, normPath);
      if (hit === undefined) {
        const header = `${prefix}Captured clipboard (${entry.source}, ${formatByteSize(entry.byteLength)}${formatClipboardShapeBadge(entry)})`;
        return {
          text: `${header}\n(path "${normPath}" not found in captured JSON clipboard)`,
          data: { ...entry, pathFound: false },
        };
      }
      val = hit;
    }
    if (Array.isArray(val) && (normOffset > 0 || normLimit !== null)) {
      const total = val.length;
      const end = normLimit !== null ? normOffset + normLimit : total;
      val = val.slice(normOffset, end);
      sliceMeta = { total, offset: normOffset, returned: val.length, hasMore: normOffset + val.length < total };
    }
    extractedJson = val;
    rendered = JSON.stringify(val, null, 2);
  } else if (normPath) {
    const header = `${prefix}Captured clipboard (${entry.source}, ${formatByteSize(entry.byteLength)})`;
    return {
      text: `${header}\n(path "${normPath}" cannot be extracted from non-JSON clipboard text)\n${rendered.slice(0, CLIPBOARD_MAX_DISPLAY_CHARS)}`,
      data: { ...entry, pathFound: false },
    };
  }

  if (typeof redactString === 'function') {
    rendered = String(redactString(rendered));
  }
  let displayTruncated = false;
  if (rendered.length > CLIPBOARD_MAX_DISPLAY_CHARS) {
    rendered = `${rendered.slice(0, CLIPBOARD_MAX_DISPLAY_CHARS)}\n… (truncated at ${CLIPBOARD_MAX_DISPLAY_CHARS} chars; use \`path\` / \`offset\` / \`limit\` or \`browser_repl\` to inspect slices)`;
    displayTruncated = true;
  }

  const sliceNote = sliceMeta
    ? ` · showing ${sliceMeta.offset}..${sliceMeta.offset + sliceMeta.returned} of ${sliceMeta.total}`
    : '';
  const header = `${prefix}Captured clipboard (${entry.source}, ${formatByteSize(entry.byteLength)}${entry.truncated || displayTruncated ? ', truncated' : ''}${formatClipboardShapeBadge(entry)}${sliceNote}):`;
  return {
    text: `${header}\n${rendered}`,
    data: {
      ...entry,
      ...(extractedJson !== undefined ? { json: extractedJson } : {}),
      ...(sliceMeta ? { slice: sliceMeta } : {}),
      ...(normPath ? { pathFound: true } : {}),
    },
  };
};
