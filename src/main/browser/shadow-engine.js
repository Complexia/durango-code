// Persistent isolated-world "Shadow Engine" for Durango Code's browser backend.
// Pure Node ESM (no Electron imports) so unit tests can load it directly.
//
// Security invariant:
// - Injected ONLY into a dedicated CDP isolated world created with
//   `Page.createIsolatedWorld({ frameId, worldName: 'durango_shadow_v1', grantUniveralAccess: false })`.
// - ZERO globals exposed to main-world `window`, ZERO custom properties attached
//   to DOM elements (uses WeakMap/WeakRef), ZERO bridge back to page JavaScript.

export const SHADOW_WORLD_NAME = 'durango_shadow_v1';
export const SHADOW_NOTIFY_BINDING = '__durangoShadowNotify';

const SHADOW_PUSH_CACHE_TTL_MS = 2_500;

const SHADOW_CONTEXT_ERROR_RE =
  /execution context was destroyed|cannot find context|inspected target navigated|frame was detached|no frame for given id|unique context id not found|context with specified id/i;

export const isShadowContextError = (err) =>
  SHADOW_CONTEXT_ERROR_RE.test(String(err?.message ?? err ?? ''));

// Self-contained isolated-world runtime installed as `globalThis.__durangoShadow`.
export const SHADOW_RUNTIME_SOURCE = `(() => {
  if (globalThis.__durangoShadow && globalThis.__durangoShadow.version === 8) {
    if (typeof globalThis.__durangoShadow.onReuse === 'function') {
      globalThis.__durangoShadow.onReuse();
    }
    return {
      ok: true,
      version: 8,
      reused: true,
      pushSupported: typeof globalThis.__durangoShadowNotify === 'function',
    };
  }

  const PLAIN_TEXT_MAX = 8000;
  const NAME_MAX = 220;
  const MAX_WALK_NODES = 15000;
  const MAX_PRUNE_SIZE = 4000;
  const MAX_TRACKED_FORM_CONTROLS = 500;

  const protoGetAttr =
    typeof Element === 'function' && Element.prototype && typeof Element.prototype.getAttribute === 'function'
      ? Element.prototype.getAttribute
      : null;
  const protoHasAttr =
    typeof Element === 'function' && Element.prototype && typeof Element.prototype.hasAttribute === 'function'
      ? Element.prototype.hasAttribute
      : null;
  const protoTagNameGetter =
    typeof Element === 'function' && Element.prototype
      ? Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get || null
      : null;
  const protoChildNodesGetter =
    typeof Node === 'function' && Node.prototype
      ? Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes')?.get || null
      : null;

  const safeGetAttr = (el, name) => {
    if (!el) return null;
    if (protoGetAttr) {
      try { return protoGetAttr.call(el, name); } catch {}
    }
    return typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
  };
  const safeHasAttr = (el, name) => {
    if (!el) return false;
    if (protoHasAttr) {
      try { return protoHasAttr.call(el, name); } catch {}
    }
    return typeof el.hasAttribute === 'function' ? el.hasAttribute(name) : false;
  };
  const safeTagName = (el) => {
    if (!el) return '';
    if (protoTagNameGetter) {
      try {
        const t = protoTagNameGetter.call(el);
        if (typeof t === 'string') return t;
      } catch {}
    }
    return typeof el.tagName === 'string' ? el.tagName : '';
  };
  const safeChildNodes = (node) => {
    if (!node) return [];
    if (protoChildNodesGetter) {
      try { return protoChildNodesGetter.call(node); } catch {}
    }
    return node.childNodes && typeof node.childNodes.length === 'number' ? node.childNodes : [];
  };
  const safeTitle = (el) => {
    if (!el) return '';
    if (typeof el.title === 'string') return el.title;
    const attr = safeGetAttr(el, 'title');
    return typeof attr === 'string' ? attr : '';
  };

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BASE',
    'BR', 'WBR', 'PARAM', 'SOURCE', 'TRACK', 'MAP',
  ]);
  const SVG_SHAPE_TAGS = new Set([
    'DEFS', 'CLIPPATH', 'LINEARGRADIENT', 'RADIALGRADIENT', 'SYMBOL', 'PATH', 'CIRCLE',
    'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'ELLIPSE', 'G', 'USE', 'MASK', 'PATTERN',
    'FILTER', 'FEGAUSSIANBLUR', 'FEOFFSET', 'FEBLEND', 'FECOLORMATRIX', 'DESC',
  ]);
  const TRANSPARENT_ROLES = new Set([
    'generic', 'none', 'presentation', 'paragraph', 'div', 'section', 'label',
    'strong', 'emphasis', 'mark', 'time', 'code', 'superscript', 'subscript',
    'LayoutTable', 'LayoutTableRow', 'LayoutTableCell',
  ]);
  const NAME_FROM_CONTENT_ROLES = new Set([
    'button', 'link', 'heading', 'option', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'treeitem', 'checkbox', 'radio', 'switch', 'columnheader',
    'rowheader', 'legend',
  ]);
  const LANDMARK_SECTION_ANCESTORS = new Set(['ARTICLE', 'ASIDE', 'MAIN', 'NAV', 'SECTION']);
  const BLOCKED_TEXT_INPUT_TYPES = new Set([
    'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'color', 'range', 'hidden',
  ]);
  const VALID_ROLES = new Set([
    'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button',
    'caption', 'cell', 'checkbox', 'code', 'columnheader', 'combobox', 'complementary',
    'contentinfo', 'definition', 'deletion', 'dialog', 'directory', 'document', 'emphasis',
    'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
    'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee',
    'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'meter',
    'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar',
    'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search',
    'searchbox', 'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript',
    'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term', 'textbox',
    'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
  ]);

  let nextSid = 1;
  const elToSid = new WeakMap();
  const sidToRef = new Map();
  const detachedSids = new Set();
  const taintedSids = new Set();

  let mutationSeq = 0;
  let lastMutationAt = 0;
  let dirty = true;
  // Text waits do not consume the cached tree. While dirty, request just one
  // additional notification per failed check, even for a second SPA render.
  let notifyNextChange = false;
  let snapshotVersion = 0;
  let lastSnapshotCache = null;
  let lastActiveEl = null;
  let trackedFormControls = [];
  let formFingerprintOverflow = false;
  let pageHidden = false;
  let observedRoot = null;
  let observer = null;
  let observedShadowRoots = new WeakSet();
  const settleListeners = new Set();

  const OBSERVER_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      'aria-busy', 'aria-expanded', 'aria-checked', 'aria-selected',
      'aria-disabled', 'aria-hidden', 'aria-label', 'aria-labelledby',
      'aria-pressed', 'aria-readonly', 'aria-required', 'aria-modal',
      'aria-valuetext', 'aria-valuenow', 'aria-level', 'aria-multiselectable',
      'class', 'style', 'disabled', 'open', 'checked', 'value', 'hidden',
      'readonly', 'required', 'placeholder', 'alt', 'href', 'inert',
      'contenteditable', 'data-state', 'role', 'type', 'title', 'scope', 'list',
    ],
  };

  const pruneRefsIfNeeded = () => {
    if (sidToRef.size <= MAX_PRUNE_SIZE) return;
    for (const [sid, weak] of sidToRef.entries()) {
      const el = weak.deref();
      if (!el || !el.isConnected) {
        sidToRef.delete(sid);
        detachedSids.add(sid);
        taintedSids.delete(sid);
      }
    }
    if (detachedSids.size > MAX_PRUNE_SIZE * 2) {
      let drop = detachedSids.size - MAX_PRUNE_SIZE;
      for (const oldSid of detachedSids) {
        detachedSids.delete(oldSid);
        if (--drop <= 0) break;
      }
    }
  };

  const sidFor = (el) => {
    let sid = elToSid.get(el);
    if (sid !== undefined) {
      if (!sidToRef.has(sid)) sidToRef.set(sid, new WeakRef(el));
      detachedSids.delete(sid);
      return sid;
    }
    sid = nextSid++;
    elToSid.set(el, sid);
    sidToRef.set(sid, new WeakRef(el));
    if (sidToRef.size > MAX_PRUNE_SIZE) pruneRefsIfNeeded();
    return sid;
  };

  const getElement = (sid) => {
    const id = Number(sid);
    if (!Number.isFinite(id)) return null;
    const weak = sidToRef.get(id);
    if (!weak) return null;
    const el = weak.deref();
    if (!el || !el.isConnected) {
      sidToRef.delete(id);
      detachedSids.add(id);
      return null;
    }
    return el;
  };

  const isOurOverlayNode = (node) =>
    Boolean(node && node.nodeType === 1 && typeof node.id === 'string' && node.id.startsWith('__durango_'));

  const nextFrame = (cb) => {
    let fired = false;
    let rafId = null;
    const finish = () => {
      if (fired) return;
      fired = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(rafId); } catch {}
      }
      clearTimeout(timerId);
      cb();
    };
    const timerId = setTimeout(finish, 16);
    if (typeof requestAnimationFrame === 'function') {
      try { rafId = requestAnimationFrame(finish); } catch {}
    }
    return () => {
      fired = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(rafId); } catch {}
      }
      clearTimeout(timerId);
    };
  };

  const markDirtyInternal = () => {
    const notify = !dirty || notifyNextChange;
    dirty = true;
    notifyNextChange = false;
    if (notify && typeof globalThis.__durangoShadowNotify === 'function') {
      try {
        globalThis.__durangoShadowNotify(String(snapshotVersion));
      } catch {}
    }
  };

  const notifyMutation = () => {
    mutationSeq += 1;
    lastMutationAt = Date.now();
    markDirtyInternal();
    for (const fn of settleListeners) {
      try { fn('mutation'); } catch {}
    }
  };

  const observeShadowRoot = (sr) => {
    if (!sr || !observer || observedShadowRoots.has(sr)) return;
    observedShadowRoots.add(sr);
    try {
      observer.observe(sr, OBSERVER_OPTS);
    } catch {}
  };

  const ensureObserver = () => {
    const root = document.documentElement || document.body;
    if (!root || typeof MutationObserver !== 'function') return;
    if (observedRoot === root && observer) return;
    if (observer) {
      try { observer.disconnect(); } catch {}
    }
    observedRoot = root;
    observedShadowRoots = new WeakSet();
    observer = new MutationObserver((records) => {
      let relevant = false;
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i];
        if (isOurOverlayNode(rec.target)) continue;
        if (rec.type === 'childList') {
          let nonOverlay = false;
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            if (!isOurOverlayNode(rec.addedNodes[j])) { nonOverlay = true; break; }
          }
          if (!nonOverlay) {
            for (let j = 0; j < rec.removedNodes.length; j += 1) {
              if (!isOurOverlayNode(rec.removedNodes[j])) { nonOverlay = true; break; }
            }
          }
          if (!nonOverlay) continue;
        }
        relevant = true;
        break;
      }
      if (relevant) notifyMutation();
    });
    try {
      observer.observe(root, OBSERVER_OPTS);
    } catch {}
  };

  ensureObserver();

  try {
    const markInteractiveChange = () => { mutationSeq += 1; lastMutationAt = Date.now(); markDirtyInternal(); };
    document.addEventListener('input', markInteractiveChange, { capture: true, passive: true });
    document.addEventListener('change', markInteractiveChange, { capture: true, passive: true });
    document.addEventListener('reset', markInteractiveChange, { capture: true, passive: true });
    document.addEventListener('focusin', markDirtyInternal, { capture: true, passive: true });
    document.addEventListener('focusout', markDirtyInternal, { capture: true, passive: true });
    document.addEventListener('scroll', markDirtyInternal, { capture: true, passive: true });
    window.addEventListener('scroll', markDirtyInternal, { capture: true, passive: true });
    window.addEventListener('resize', markDirtyInternal, { passive: true });
    window.addEventListener('hashchange', markDirtyInternal, { passive: true });
    window.addEventListener('popstate', markDirtyInternal, { passive: true });
    window.addEventListener('pagehide', () => {
      pageHidden = true;
      markDirtyInternal();
      for (const fn of settleListeners) {
        try { fn('pagehide'); } catch {}
      }
    }, { capture: true });
    window.addEventListener('pageshow', () => {
      pageHidden = false;
      markDirtyInternal();
    }, { capture: true });
  } catch {}

  const cleanText = (str, max = NAME_MAX) => {
    const s = String(str ?? '').replace(/[\\u200B-\\u200D\\uFEFF\\u00AD\\u2060]/g, '').replace(/\\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };

  const getDeepActiveElement = () => {
    let active = document.activeElement;
    const seen = new Set();
    while (active && active.shadowRoot && active.shadowRoot.activeElement && !seen.has(active.shadowRoot)) {
      seen.add(active.shadowRoot);
      active = active.shadowRoot.activeElement;
    }
    return active || null;
  };

  const getElementByIdInRoot = (el, id) => {
    if (!id) return null;
    try {
      const root = el.getRootNode ? el.getRootNode() : document;
      if (root && typeof root.getElementById === 'function') {
        const found = root.getElementById(id);
        if (found) return found;
      }
    } catch {}
    return document.getElementById(id);
  };

  const extractVisibleText = (node, skipEl = null, depth = 0) => {
    if (!node || node === skipEl || depth > 12) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = safeTagName(node);
    if (SKIP_TAGS.has(tag)) return '';
    if (safeHasAttr(node, 'hidden') || safeGetAttr(node, 'aria-hidden') === 'true') return '';
    if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') {
      if (skipEl && node !== skipEl) return '';
      return '';
    }
    let out = '';
    if (node.shadowRoot) observeShadowRoot(node.shadowRoot);
    const children = node.shadowRoot ? safeChildNodes(node.shadowRoot) : safeChildNodes(node);
    for (let i = 0; i < children.length; i += 1) {
      const part = extractVisibleText(children[i], skipEl, depth + 1);
      if (part) out += (out ? ' ' : '') + part;
      if (out.length > NAME_MAX * 2) break;
    }
    return out;
  };

  const hasSectioningAncestor = (el) => {
    let cur = el.parentElement;
    while (cur) {
      if (LANDMARK_SECTION_ANCESTORS.has(safeTagName(cur))) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const isLayoutTable = (tableEl, cache) => {
    if (!tableEl || safeTagName(tableEl) !== 'TABLE') return false;
    if (cache && cache.has(tableEl)) return cache.get(tableEl);
    const rawRole = (safeGetAttr(tableEl, 'role') || '').trim().toLowerCase();
    let layout = true;
    if (rawRole === 'presentation' || rawRole === 'none') {
      layout = true;
    } else if (rawRole === 'table' || rawRole === 'grid' || rawRole === 'treegrid') {
      layout = false;
    } else if (
      safeHasAttr(tableEl, 'aria-label') ||
      safeHasAttr(tableEl, 'aria-labelledby') ||
      safeHasAttr(tableEl, 'summary') ||
      tableEl.caption ||
      tableEl.tHead ||
      tableEl.tFoot
    ) {
      layout = false;
    } else {
      const borderAttr = safeGetAttr(tableEl, 'border');
      const borderNum = borderAttr !== null && borderAttr !== '' ? Number(borderAttr) : NaN;
      if (Number.isFinite(borderNum) && borderNum > 0) {
        layout = false;
      } else if (typeof tableEl.querySelector === 'function') {
        try {
          if (tableEl.querySelector(':scope > tbody > tr > th, :scope > tr > th, :scope > colgroup, :scope > tbody > tr > [scope], :scope > tbody > tr > [headers], :scope > tr > [scope], :scope > tr > [headers]')) {
            layout = false;
          }
        } catch {
          if (tableEl.querySelector('th, [scope], [headers]')) layout = false;
        }
      }
    }
    // Headerless dashboards often repeat an action in the same column.
    // Keep these rows targetable, without expanding presentation tables or
    // sampling every row in long lists. Exclude nested layout controls.
    if (layout && !rawRole && tableEl.rows?.length >= 3) {
      const rows = tableEl.rows;
      const width = rows[0].cells.length;
      if (width >= 2 && rows[1].cells.length === width && rows[2].cells.length === width) {
        const actionColumn = (row) => {
          const action = row.querySelector('button, input, [role="button"]');
          return action?.closest('table') === tableEl ? action.closest('td')?.cellIndex : undefined;
        };
        const column = actionColumn(rows[0]);
        if (column != null && actionColumn(rows[1]) === column && actionColumn(rows[2]) === column) layout = false;
      }
    }
    if (cache) cache.set(tableEl, layout);
    return layout;
  };

  const closestAncestorTable = (el) => {
    let cur = el ? el.parentElement : null;
    while (cur) {
      const t = safeTagName(cur);
      if (t === 'TABLE') return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  const computeRole = (el, layoutTableCache = null) => {
    const rawRole = safeGetAttr(el, 'role');
    if (rawRole) {
      const tokens = rawRole.trim().toLowerCase().split(/\\s+/);
      for (let i = 0; i < tokens.length; i += 1) {
        if (VALID_ROLES.has(tokens[i])) return tokens[i];
      }
    }
    const tag = safeTagName(el);
    switch (tag) {
      case 'A': return safeHasAttr(el, 'href') ? 'link' : 'generic';
      case 'AREA': return safeHasAttr(el, 'href') ? 'link' : '';
      case 'BUTTON': return 'button';
      case 'SUMMARY': return 'button';
      case 'INPUT': {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'hidden') return '';
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image' || t === 'file') return 'button';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return 'searchbox';
        return safeHasAttr(el, 'list') ? 'combobox' : 'textbox';
      }
      case 'TEXTAREA': return 'textbox';
      case 'SELECT': return (el.multiple || (el.size && el.size > 1)) ? 'listbox' : 'combobox';
      case 'OPTION': return 'option';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return hasSectioningAncestor(el) ? 'generic' : 'banner';
      case 'FOOTER': return hasSectioningAncestor(el) ? 'generic' : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'FORM': return 'form';
      case 'ARTICLE': return 'article';
      case 'SECTION': return (safeHasAttr(el, 'aria-label') || safeHasAttr(el, 'aria-labelledby')) ? 'region' : 'generic';
      case 'DIALOG': return el.open ? 'dialog' : '';
      case 'UL': case 'OL': case 'MENU': return 'list';
      case 'LI': return 'listitem';
      case 'TABLE': return isLayoutTable(el, layoutTableCache) ? 'LayoutTable' : 'table';
      case 'TR': {
        const tbl = closestAncestorTable(el);
        return tbl && isLayoutTable(tbl, layoutTableCache) ? 'LayoutTableRow' : 'row';
      }
      case 'TH': return safeGetAttr(el, 'scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'TD': {
        const tbl = closestAncestorTable(el);
        return tbl && isLayoutTable(tbl, layoutTableCache) ? 'LayoutTableCell' : 'cell';
      }
      case 'IMG': return safeGetAttr(el, 'alt') === '' ? 'none' : 'img';
      case 'PROGRESS': return 'progressbar';
      case 'METER': return 'meter';
      case 'HR': return 'separator';
      case 'PRE': return 'pre';
      case 'DETAILS': return 'group';
      case 'FIELDSET': return 'group';
      case 'LEGEND': return 'legend';
      case 'OUTPUT': return 'status';
      case 'SVG': return (safeHasAttr(el, 'aria-label') || safeHasAttr(el, 'aria-labelledby')) ? 'img' : '';
      default:
        if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) {
          return 'textbox';
        }
        return 'generic';
    }
  };

  const computeName = (el, role) => {
    const labelledBy = safeGetAttr(el, 'aria-labelledby');
    if (labelledBy) {
      const ids = labelledBy.trim().split(/\\s+/);
      const parts = [];
      for (let i = 0; i < ids.length; i += 1) {
        const refEl = getElementByIdInRoot(el, ids[i]);
        if (refEl) {
          const t = cleanText(extractVisibleText(refEl, null, 0));
          if (t) parts.push(t);
        }
      }
      if (parts.length > 0) return cleanText(parts.join(' '));
    }
    const ariaLabel = safeGetAttr(el, 'aria-label');
    if (ariaLabel) {
      const cleaned = cleanText(ariaLabel);
      if (cleaned) return cleaned;
    }
    const tag = safeTagName(el);
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'METER' || tag === 'PROGRESS' || tag === 'OUTPUT') {
      if (el.labels && el.labels.length > 0) {
        const parts = [];
        for (let i = 0; i < el.labels.length; i += 1) {
          const t = cleanText(extractVisibleText(el.labels[i], el, 0));
          if (t) parts.push(t);
        }
        if (parts.length > 0) return cleanText(parts.join(' '));
      }
      if (tag === 'INPUT') {
        const type = (el.type || 'text').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'reset') {
          const val = cleanText(el.value || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : ''));
          if (val) return val;
        }
        if (type === 'image') {
          const alt = cleanText(el.alt || safeTitle(el) || 'Submit');
          if (alt) return alt;
        }
      }
      if (typeof el.placeholder === 'string' && el.placeholder) {
        const ph = cleanText(el.placeholder);
        if (ph) return ph;
      }
      const tiVal = safeTitle(el);
      if (tiVal) {
        const ti = cleanText(tiVal);
        if (ti) return ti;
      }
      const trySiblingLabel = (sib) => {
        if (!sib || sib.nodeType !== 1 || safeTagName(sib) !== 'LABEL') return '';
        if (safeHasAttr(sib, 'for') && safeGetAttr(sib, 'for')) return '';
        if (typeof sib.querySelector === 'function' && sib.querySelector('input, select, textarea')) return '';
        return cleanText(extractVisibleText(sib, el, 0));
      };
      if (tag === 'INPUT') {
        const type = (el.type || '').toLowerCase();
        if (type === 'file') {
          return 'Choose File';
        }
        // Fallback for checkboxes/radios paired with an unassociated adjacent <label>
        // (e.g. TodoMVC: <input class="toggle" type="checkbox"><label>beta</label>).
        if (type === 'checkbox' || type === 'radio') {
          const sibText = trySiblingLabel(el.nextElementSibling) || trySiblingLabel(el.previousElementSibling);
          if (sibText) return sibText;
        } else {
          const prevLabel = trySiblingLabel(el.previousElementSibling);
          if (prevLabel) return prevLabel;
        }
      } else if (tag === 'SELECT' || tag === 'TEXTAREA') {
        const prevLabel = trySiblingLabel(el.previousElementSibling);
        if (prevLabel) return prevLabel;
      }
      return '';
    }
    if (tag === 'IMG') return cleanText(el.alt || safeTitle(el) || '');
    if (tag === 'FIELDSET' && typeof el.querySelector === 'function') {
      const leg = el.querySelector(':scope > legend');
      if (leg) return cleanText(extractVisibleText(leg, null, 0));
    }
    if (tag === 'TABLE' && typeof el.querySelector === 'function') {
      const cap = el.querySelector(':scope > caption');
      if (cap) return cleanText(extractVisibleText(cap, null, 0));
    }
    if (NAME_FROM_CONTENT_ROLES.has(role) || tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') {
      const content = cleanText(extractVisibleText(el, null, 0));
      if (content) return content;
      const img = typeof el.querySelector === 'function' ? el.querySelector('img[alt]') : null;
      if (img && img.alt) return cleanText(img.alt);
    }
    const fallbackTitle = safeTitle(el);
    if (fallbackTitle) return cleanText(fallbackTitle);
    return '';
  };

  const isVisibleIframe = (el) => {
    if (safeHasAttr(el, 'hidden') || safeGetAttr(el, 'aria-hidden') === 'true') return false;
    const wAttr = safeGetAttr(el, 'width');
    const hAttr = safeGetAttr(el, 'height');
    if (wAttr === '0' || hAttr === '0') return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) return false;
      // 0px and 1px frames are tracking / messaging helpers nobody can see.
      if (st && (parseFloat(st.width) <= 1 || parseFloat(st.height) <= 1)) return false;
    } catch {}
    return true;
  };

  // Frames a person could see, through open shadow roots. Lets the caller skip
  // the frame-aware accessibility path when every embedded frame is hidden.
  const countVisibleIframes = () => {
    let count = 0;
    const visit = (root) => {
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        if (el.shadowRoot) visit(el.shadowRoot);
        const tag = el.tagName;
        if (tag !== 'IFRAME' && tag !== 'FRAME') continue;
        if (isVisibleIframe(el) && el.getClientRects().length > 0) count += 1;
      }
    };
    visit(document);
    return count;
  };

  const readControlFingerprint = (el, tag) => {
    if (tag === 'INPUT') {
      return {
        val: typeof el.value === 'string' ? el.value : '',
        checked: Boolean(el.checked),
        indeterminate: Boolean(el.indeterminate),
        disabled: Boolean(el.disabled),
        readOnly: Boolean(el.readOnly),
      };
    }
    if (tag === 'TEXTAREA') {
      return {
        val: typeof el.value === 'string' ? el.value : '',
        disabled: Boolean(el.disabled),
        readOnly: Boolean(el.readOnly),
      };
    }
    if (tag === 'SELECT') {
      const selOpts = el.selectedOptions || [];
      let sig = String(el.selectedIndex ?? -1);
      for (let i = 0; i < selOpts.length; i += 1) {
        const o = selOpts[i];
        sig += '\\u0001' + String(o.value ?? '') + '\\u0002' + String(o.label ?? o.textContent ?? '');
      }
      return { val: sig, disabled: Boolean(el.disabled) };
    }
    return { val: String(el.textContent || '') };
  };

  const hasTrackedFormStateChanged = () => {
    if (formFingerprintOverflow) return true;
    for (let i = 0; i < trackedFormControls.length; i += 1) {
      const entry = trackedFormControls[i];
      const el = entry.ref.deref();
      if (!el || !el.isConnected) return true;
      const cur = readControlFingerprint(el, entry.tag);
      if (
        cur.val !== entry.fp.val ||
        cur.checked !== entry.fp.checked ||
        cur.indeterminate !== entry.fp.indeterminate ||
        cur.disabled !== entry.fp.disabled ||
        cur.readOnly !== entry.fp.readOnly
      ) {
        return true;
      }
    }
    return false;
  };

  const snapshot = (opts = {}) => {
    ensureObserver();
    if (opts.force) dirty = true;
    if (Array.isArray(opts.secretTaintedSids)) {
      for (let i = 0; i < opts.secretTaintedSids.length; i += 1) {
        const id = Number(opts.secretTaintedSids[i]);
        if (Number.isFinite(id)) {
          if (!taintedSids.has(id)) {
            taintedSids.add(id);
            dirty = true;
          }
        }
      }
    }
    const curUrl = location.href || 'about:blank';
    const curTitle = document.title || '';
    const activeEl = getDeepActiveElement();
    if (
      lastSnapshotCache &&
      (lastSnapshotCache.url !== curUrl ||
        lastSnapshotCache.title !== curTitle ||
        lastActiveEl !== activeEl ||
        (!dirty && hasTrackedFormStateChanged()))
    ) {
      dirty = true;
    }
    if (!dirty && lastSnapshotCache) {
      if (opts.knownVersion && opts.knownVersion === lastSnapshotCache.version) {
        return {
          unchanged: true,
          version: lastSnapshotCache.version,
          mutationSeq,
          url: lastSnapshotCache.url,
          title: lastSnapshotCache.title,
          readyState: document.readyState || '',
          iframeCount: lastSnapshotCache.iframeCount,
          hasCanvas: Boolean(lastSnapshotCache.hasCanvas),
          hasPasswordValue: Boolean(lastSnapshotCache.hasPasswordValue),
          hasFormControls: Boolean(lastSnapshotCache.hasFormControls),
        };
      }
      return {
        unchanged: false,
        version: lastSnapshotCache.version,
        mutationSeq,
        url: lastSnapshotCache.url,
        title: lastSnapshotCache.title,
        readyState: document.readyState || '',
        iframeCount: lastSnapshotCache.iframeCount,
        hasCanvas: Boolean(lastSnapshotCache.hasCanvas),
        hasPasswordValue: Boolean(lastSnapshotCache.hasPasswordValue),
        hasFormControls: Boolean(lastSnapshotCache.hasFormControls),
        tree: lastSnapshotCache.tree,
      };
    }

    const visited = new Set();
    const layoutTableCache = new WeakMap();
    let walked = 0;
    let iframeCount = 0;
    let hasCanvas = false;
    let hasPasswordValue = false;
    const nextTrackedFormControls = [];
    let nextFormOverflow = false;

    const walkChildren = (parent, insideClosedDetails = false) => {
      const out = [];
      let list = null;
      if (parent.shadowRoot) {
        observeShadowRoot(parent.shadowRoot);
        list = safeChildNodes(parent.shadowRoot);
      } else if (safeTagName(parent) === 'SLOT' && typeof parent.assignedNodes === 'function') {
        const assigned = parent.assignedNodes({ flatten: true });
        list = assigned && assigned.length > 0 ? assigned : safeChildNodes(parent);
      } else {
        list = safeChildNodes(parent);
      }
      let sawSummary = false;
      for (let i = 0; i < list.length; i += 1) {
        if (walked >= MAX_WALK_NODES) break;
        const child = list[i];
        if (insideClosedDetails) {
          if (child.nodeType === 1 && safeTagName(child) === 'SUMMARY' && !sawSummary) {
            sawSummary = true;
          } else {
            continue;
          }
        }
        walkNode(child, out);
      }
      return out;
    };

    const walkNode = (node, out) => {
      if (!node || visited.has(node) || walked >= MAX_WALK_NODES) return;
      visited.add(node);
      walked += 1;

      if (node.nodeType === 3) {
        const raw = node.nodeValue;
        if (raw && /\\S/.test(raw)) {
          const txt = cleanText(raw, PLAIN_TEXT_MAX);
          if (txt) out.push({ t: txt });
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (isOurOverlayNode(el)) return;
      const tag = safeTagName(el);
      if (SKIP_TAGS.has(tag)) return;
      if (SVG_SHAPE_TAGS.has(tag) && !safeHasAttr(el, 'role') && !safeHasAttr(el, 'aria-label')) return;
      if (safeHasAttr(el, 'hidden') || el.inert === true || safeHasAttr(el, 'inert')) return;
      if (safeGetAttr(el, 'aria-hidden') === 'true') return;

      if (tag === 'IFRAME' || tag === 'FRAME') {
        if (isVisibleIframe(el)) iframeCount += 1;
        return;
      }
      if (tag === 'CANVAS') {
        hasCanvas = true;
      }

      let style = null;
      try { style = window.getComputedStyle(el); } catch {}
      if (style) {
        if (style.display === 'none') return;
        if (style.visibility === 'hidden' || style.visibility === 'collapse') {
          // Descendants may explicitly override visibility: visible; skip this node itself.
          const desc = walkChildren(el, false);
          for (let i = 0; i < desc.length; i += 1) out.push(desc[i]);
          return;
        }
      }

      const role = computeRole(el, layoutTableCache);
      if (!role) return;

      const name = computeName(el, role);
      const props = {};
      let hasProps = false;

      if (role === 'heading') {
        const ariaLevel = Number(safeGetAttr(el, 'aria-level'));
        const tagLevel = tag.length === 2 && tag[0] === 'H' ? Number(tag[1]) : NaN;
        props.level = Number.isFinite(ariaLevel) && ariaLevel > 0 ? ariaLevel : (Number.isFinite(tagLevel) ? tagLevel : 2);
        hasProps = true;
      }
      if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
        const isNativeCheck = tag === 'INPUT' && ((el.type || '').toLowerCase() === 'checkbox' || (el.type || '').toLowerCase() === 'radio');
        if (isNativeCheck) {
          if (el.indeterminate) { props.checked = 'mixed'; hasProps = true; }
          else if (el.checked) { props.checked = true; hasProps = true; }
        } else {
          const ac = safeGetAttr(el, 'aria-checked');
          if (ac === 'true') { props.checked = true; hasProps = true; }
          else if (ac === 'mixed') { props.checked = 'mixed'; hasProps = true; }
        }
      }
      const ariaPressed = safeGetAttr(el, 'aria-pressed');
      if (ariaPressed === 'true') { props.pressed = true; hasProps = true; }

      const ariaExpanded = safeGetAttr(el, 'aria-expanded');
      if (ariaExpanded === 'true') { props.expanded = true; hasProps = true; }
      else if (ariaExpanded === 'false') { props.expanded = false; hasProps = true; }
      else if (tag === 'SUMMARY' && el.parentElement && safeTagName(el.parentElement) === 'DETAILS') {
        props.expanded = Boolean(el.parentElement.open);
        hasProps = true;
      }

      if (el === activeEl) { props.focused = true; hasProps = true; }
      if (el.disabled === true || safeGetAttr(el, 'aria-disabled') === 'true') { props.disabled = true; hasProps = true; }
      if (el.required === true || safeGetAttr(el, 'aria-required') === 'true') { props.required = true; hasProps = true; }
      if (safeGetAttr(el, 'aria-selected') === 'true' || (tag === 'OPTION' && el.selected)) { props.selected = true; hasProps = true; }
      if (el.readOnly === true || safeGetAttr(el, 'aria-readonly') === 'true') { props.readonly = true; hasProps = true; }
      if (safeGetAttr(el, 'aria-modal') === 'true') { props.modal = true; hasProps = true; }
      if (safeGetAttr(el, 'aria-multiselectable') === 'true' || (tag === 'SELECT' && el.multiple)) {
        props.multiselectable = true;
        hasProps = true;
      }
      if ((tag === 'INPUT' || tag === 'TEXTAREA') && typeof el.placeholder === 'string' && el.placeholder) {
        const ph = cleanText(el.placeholder);
        if (ph && ph.toLowerCase() !== name.toLowerCase()) {
          props.placeholder = ph;
          hasProps = true;
        }
      }

      let value;
      let masked = false;
      const existingSid = elToSid.get(el);
      const isTainted = existingSid !== undefined && taintedSids.has(existingSid);

      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable))) {
        if (nextTrackedFormControls.length < MAX_TRACKED_FORM_CONTROLS) {
          nextTrackedFormControls.push({ ref: new WeakRef(el), tag, fp: readControlFingerprint(el, tag) });
        } else {
          nextFormOverflow = true;
        }
      }

      if (tag === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        if (!BLOCKED_TEXT_INPUT_TYPES.has(t)) {
          const rawVal = typeof el.value === 'string' ? el.value : '';
          if (rawVal.length > 0) {
            if (t === 'password') hasPasswordValue = true;
            if (t === 'password' || isTainted) { value = '••••••'; masked = true; }
            else value = cleanText(rawVal, NAME_MAX);
          }
        } else if (t === 'range') {
          value = safeGetAttr(el, 'aria-valuetext') || safeGetAttr(el, 'aria-valuenow') || el.value || '';
        }
      } else if (tag === 'TEXTAREA') {
        const rawVal = typeof el.value === 'string' ? el.value : '';
        if (rawVal.length > 0) {
          if (isTainted) { value = '••••••'; masked = true; }
          else value = cleanText(rawVal, NAME_MAX);
        }
      } else if (tag === 'SELECT') {
        const sel = [];
        const rawVals = [];
        let hasDistinctOptionValue = false;
        for (let i = 0; i < el.selectedOptions.length; i += 1) {
          const opt = el.selectedOptions[i];
          const lbl = cleanText(opt.label || opt.textContent || opt.value);
          const rawOptVal = typeof opt.value === 'string' ? cleanText(opt.value) : '';
          if (lbl) sel.push(lbl);
          if (rawOptVal) rawVals.push(rawOptVal);
          if (rawOptVal && rawOptVal !== lbl) hasDistinctOptionValue = true;
        }
        if (sel.length > 0) value = cleanText(sel.join(', '), NAME_MAX);
        if (hasDistinctOptionValue && rawVals.length > 0) {
          props.optionValue = cleanText(rawVals.join(', '), NAME_MAX);
          hasProps = true;
        }
        if (el.options && el.options.length > 0) {
          const optLabels = [];
          const seenLabels = new Set();
          const optValues = [];
          const seenValues = new Set();
          for (let i = 0; i < el.options.length && optLabels.length < 12; i += 1) {
            const opt = el.options[i];
            const lbl = cleanText(opt.label || opt.textContent || opt.value, 60);
            if (lbl && !seenLabels.has(lbl)) {
              seenLabels.add(lbl);
              optLabels.push(lbl);
            }
            const rawOptVal = typeof opt.value === 'string' ? cleanText(opt.value, 60) : '';
            if (rawOptVal && rawOptVal !== lbl && !seenValues.has(rawOptVal) && optValues.length < 12) {
              seenValues.add(rawOptVal);
              optValues.push(rawOptVal);
            }
          }
          if (optLabels.length > 0) {
            props.options = optLabels;
            if (el.options.length > optLabels.length) {
              props.optionCount = el.options.length;
            }
            hasProps = true;
          }
          if (optValues.length > 0) {
            props.optionValues = optValues;
            hasProps = true;
          }
        }
      } else if (el.isContentEditable && isTainted) {
        if ((el.textContent || '').length > 0) {
          value = '••••••';
          masked = true;
        }
      } else if (role === 'slider' || role === 'spinbutton' || role === 'progressbar') {
        const vt = safeGetAttr(el, 'aria-valuetext') || safeGetAttr(el, 'aria-valuenow');
        if (vt) value = cleanText(vt, NAME_MAX);
      }

      const isTransparent = TRANSPARENT_ROLES.has(role) && !name && !hasProps && value === undefined;
      if (isTransparent) {
        const desc = walkChildren(el, false);
        for (let i = 0; i < desc.length; i += 1) out.push(desc[i]);
        return;
      }

      const sid = sidFor(el);
      let hasVisibleBox;
      if (typeof el.getBoundingClientRect === 'function') {
        try {
          const rect = el.getBoundingClientRect();
          if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height)) {
            if (rect.width < 1 || rect.height < 1) {
              hasVisibleBox = false;
            } else if (
              rect.width <= 1 &&
              rect.height <= 1 &&
              style &&
              (style.overflow === 'hidden' ||
                style.clip === 'rect(0px, 0px, 0px, 0px)' ||
                style.clipPath === 'inset(50%)')
            ) {
              hasVisibleBox = false;
            } else {
              hasVisibleBox = true;
            }
          }
        } catch {}
      }
      let children = [];
      // Skip child traversal for native inputs/textareas, tainted contentEditable (never leak secrets!),
      // and collapsed single-select dropdowns (options already summarized in value).
      const skipChildren =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        (el.isContentEditable && taintedSids.has(sid)) ||
        (tag === 'SELECT' && !el.multiple && !(el.size && el.size > 1));
      if (!skipChildren) {
        const closedDetails = tag === 'DETAILS' && !el.open;
        children = walkChildren(el, closedDetails);
      }

      const item = { r: role, id: sid };
      if (name) item.n = name;
      if (hasProps) item.p = props;
      if (value !== undefined && value !== '') item.v = value;
      if (masked) item.m = true;
      if (hasVisibleBox === false) item.vb = false;
      if (children.length > 0) item.c = children;
      out.push(item);
    };

    const rootEl = document.body || document.documentElement;
    const tree = [];
    if (rootEl) {
      const children = walkChildren(rootEl, false);
      for (let i = 0; i < children.length; i += 1) tree.push(children[i]);
    }

    if (!hasCanvas && typeof document.querySelector === 'function') {
      try {
        hasCanvas = Boolean(document.querySelector('canvas'));
      } catch {}
    }
    if (!hasPasswordValue) {
      const pwdSet = new Set();
      collectPasswordInputs(document.documentElement || document.body, pwdSet, new Set());
      for (const pwdEl of pwdSet) {
        if (pwdEl && pwdEl.isConnected && typeof pwdEl.value === 'string' && pwdEl.value.length > 0) {
          hasPasswordValue = true;
          break;
        }
      }
    }
    const hasFormControls = nextTrackedFormControls.length > 0 || nextFormOverflow;

    snapshotVersion += 1;
    dirty = false;
    lastActiveEl = activeEl;
    trackedFormControls = nextTrackedFormControls;
    formFingerprintOverflow = nextFormOverflow;
    lastSnapshotCache = {
      version: snapshotVersion,
      url: curUrl,
      title: curTitle,
      iframeCount,
      hasCanvas,
      hasPasswordValue,
      hasFormControls,
      tree,
    };

    return {
      unchanged: false,
      version: snapshotVersion,
      mutationSeq,
      url: curUrl,
      title: curTitle,
      readyState: document.readyState || '',
      iframeCount,
      hasCanvas,
      hasPasswordValue,
      hasFormControls,
      tree,
    };
  };

  const isNodeHiddenByStyleOrAttr = (node) => {
    if (!node || !node.isConnected) return true;
    if (safeHasAttr(node, 'hidden') || safeGetAttr(node, 'aria-hidden') === 'true') return true;
    const style = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(node) : null;
    if (style && (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || style.opacity === '0')) {
      return true;
    }
    return false;
  };

  const isBusy = () => {
    try {
      const busyNodes = document.querySelectorAll('[aria-busy="true"], [role="progressbar"]');
      for (let i = 0; i < busyNodes.length; i += 1) {
        const node = busyNodes[i];
        if (isNodeHiddenByStyleOrAttr(node)) continue;
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
        if (!rect) continue;
        if (safeGetAttr(node, 'aria-busy') === 'true') {
          // Empty live regions/containers (e.g. <div id="host" aria-busy="true"></div>) have
          // width > 0 and height === 0 while loading; display:none ancestors yield 0x0.
          if (rect.width > 0 || rect.height > 0) return true;
          continue;
        }
        if (
          safeGetAttr(node, 'role') === 'progressbar' &&
          !safeHasAttr(node, 'aria-valuenow') &&
          rect.width > 0 &&
          rect.height > 0
        ) {
          return true;
        }
      }
    } catch {}
    return false;
  };

  const settle = (opts = {}) => new Promise((resolve) => {
    ensureObserver();
    const resultObj = (status) => ({
      status,
      mutationSeq,
      url: location.href || 'about:blank',
      title: document.title || '',
    });
    if (pageHidden) { resolve(resultObj('navigating')); return; }
    // The page was already loading (a slow image, say) before this action, so
    // that is not a sign the action navigated.
    const stillLoading = () =>
      opts.allowLoading !== true && Boolean(document.readyState) && document.readyState !== 'complete';
    if (stillLoading()) {
      resolve(resultObj('loading'));
      return;
    }

    const beforeSeq = typeof opts.beforeMutationSeq === 'number' ? opts.beforeMutationSeq : null;
    const beforeHref = typeof opts.beforeHref === 'string' ? opts.beforeHref : '';
    const initialWaitMs = Math.max(0, Number.isFinite(opts.initialWaitMs) ? opts.initialWaitMs : 20);
    const quietMs = Math.max(4, Number.isFinite(opts.quietMs) ? opts.quietMs : 15);
    const maxWaitMs = Math.max(20, Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : 500);

    let settled = false;
    const routeChanged = Boolean(beforeHref) && location.href !== beforeHref;
    const alreadyMutated = beforeSeq !== null && mutationSeq > beforeSeq;
    let mutated = alreadyMutated || routeChanged || isBusy();
    let initialTimer = null;
    let quietTimer = null;
    let busyPoll = null;
    let maxTimer = null;
    let cancelFrame = null;

    const done = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(initialTimer);
      clearTimeout(quietTimer);
      clearTimeout(maxTimer);
      clearInterval(busyPoll);
      if (cancelFrame) cancelFrame();
      settleListeners.delete(onEvent);
      resolve(resultObj(status));
    };

    const scheduleQuiet = () => {
      // Only the batch executor can request this handoff. The first real
      // mutation wakes its assertion loop, which still checks the complete
      // expected state before the next step. Keep loading/busy safeguards.
      if (opts.expectDomChange === true && beforeSeq !== null && mutationSeq > beforeSeq &&
          !pageHidden && !stillLoading() && !isBusy()) {
        done('mutated');
        return;
      }
      clearTimeout(quietTimer);
      if (cancelFrame) { cancelFrame(); cancelFrame = null; }
      if (busyPoll) { clearInterval(busyPoll); busyPoll = null; }
      cancelFrame = nextFrame(() => {
        cancelFrame = null;
        if (settled) return;
        const elapsedSinceMut = lastMutationAt > 0 ? (Date.now() - lastMutationAt) : quietMs;
        const waitMore = Math.max(0, quietMs - elapsedSinceMut);
        const checkDone = () => {
          if (settled) return;
          if (pageHidden) { done('navigating'); return; }
          if (stillLoading()) { done('loading'); return; }
          if (!isBusy()) {
            done('mutated');
          } else {
            busyPoll = setInterval(() => {
              if (pageHidden) { done('navigating'); return; }
              if (stillLoading()) { done('loading'); return; }
              if (!isBusy()) {
                clearInterval(busyPoll);
                busyPoll = null;
                scheduleQuiet();
              }
            }, 30);
          }
        };
        if (waitMore === 0) checkDone();
        else quietTimer = setTimeout(checkDone, waitMore);
      });
    };

    const onEvent = (kind) => {
      if (kind === 'pagehide') { done('navigating'); return; }
      mutated = true;
      clearTimeout(initialTimer);
      scheduleQuiet();
    };
    settleListeners.add(onEvent);

    maxTimer = setTimeout(() => done(mutated ? 'mutated' : 'none'), maxWaitMs);

    if (routeChanged && !alreadyMutated) {
      // Chromium can deliver the first animation frame before hashchange.
      // Wait for an actual render, bounded for anchor-only URL changes.
      // onEvent cancels this timer as soon as the DOM changes.
      initialTimer = setTimeout(scheduleQuiet, Math.min(75, maxWaitMs));
    } else if (mutated) {
      scheduleQuiet();
    } else {
      initialTimer = setTimeout(() => {
        if (pageHidden) { done('navigating'); return; }
        if (stillLoading()) { done('loading'); return; }
        if (!mutated && !isBusy() && (!beforeHref || location.href === beforeHref)) {
          done('none');
        } else {
          mutated = true;
          scheduleQuiet();
        }
      }, initialWaitMs);
    }
  });

  const describeHit = (hit) => {
    let desc = (safeTagName(hit) || 'element').toLowerCase();
    if (typeof hit.id === 'string' && hit.id) desc += '#' + hit.id;
    if (typeof hit.className === 'string' && hit.className.trim()) {
      desc += '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.');
    }
    const text = (hit.innerText || safeGetAttr(hit, 'aria-label') || '')
      .trim()
      .replace(/\\s+/g, ' ')
      .slice(0, 60);
    return text ? desc + ' "' + text + '"' : desc;
  };

  const prepareClick = (sid, opts = {}) => {
    const el = getElement(sid);
    if (!el || !el.isConnected) return { ok: false, detached: true, reason: 'detached' };
    if (el.nodeType !== 1 || typeof el.getBoundingClientRect !== 'function') {
      return { ok: false, empty: true, reason: 'empty' };
    }
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    let rect = el.getBoundingClientRect();
    if (vw > 0 && vh > 0 && (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw)) {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
      rect = el.getBoundingClientRect();
    }
    if (rect.width < 1 || rect.height < 1) return { ok: false, empty: true, reason: 'empty' };
    const visLeft = vw > 0 ? Math.max(0, rect.left) : rect.left;
    const visRight = vw > 0 ? Math.min(vw, rect.right) : rect.right;
    const visTop = vh > 0 ? Math.max(0, rect.top) : rect.top;
    const visBottom = vh > 0 ? Math.min(vh, rect.bottom) : rect.bottom;
    const cx = visRight - visLeft >= 1 ? (visLeft + visRight) / 2 : (rect.left + rect.right) / 2;
    const cy = visBottom - visTop >= 1 ? (visTop + visBottom) / 2 : (rect.top + rect.bottom) / 2;
    const x = Math.round(cx);
    const y = Math.round(cy);

    if (opts.checkOcclusion) {
      let hit = document.elementFromPoint(cx, cy);
      const seenRoots = new Set();
      while (hit && hit.shadowRoot && !seenRoots.has(hit.shadowRoot)) {
        seenRoots.add(hit.shadowRoot);
        const inner = hit.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && hit !== document.documentElement && hit !== document.body && hit.nodeType === 1) {
        let covered = true;
        let node = hit;
        while (node) {
          if (node === el) { covered = false; break; }
          node = node.parentNode || node.host || null;
        }
        if (covered) {
          const label = hit.closest ? hit.closest('label') : null;
          if (label && (label.control === el || label.contains(el))) covered = false;
        }
        if (covered) {
          return { ok: false, covered: true, covering: describeHit(hit), x, y, reason: 'covered' };
        }
      }
    }
    return { ok: true, x, y, mutationSeq };
  };

  const scrollIntoView = (sid) => {
    const el = getElement(sid);
    if (!el || !el.isConnected) return { ok: false, detached: true };
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    return { ok: true };
  };

  const isDirectlyEditable = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.isContentEditable) return true;
    if (node.tagName === 'TEXTAREA') return true;
    if (node.tagName === 'INPUT') {
      return !BLOCKED_TEXT_INPUT_TYPES.has((node.type || '').toLowerCase());
    }
    return false;
  };

  const isCodeEditorElement = (node) => {
    if (!node || node.nodeType !== 1) return false;
    try {
      if (typeof node.closest === 'function') {
        return Boolean(node.closest('.monaco-editor, .CodeMirror, .cm-editor, [data-codemirror], [data-monaco]'));
      }
    } catch {}
    return false;
  };

  const resolveEditableElement = (root) => {
    if (!root || root.nodeType !== 1) return null;
    if (isDirectlyEditable(root)) return root;
    const searchRoots = [root];
    if (root.shadowRoot) searchRoots.push(root.shadowRoot);
    // Prefer known code-editor inner surfaces first (CodeMirror 6, Monaco, CodeMirror 5).
    const editorSelectors = [
      '.cm-content[contenteditable="true"]',
      '.cm-content[contenteditable=""]',
      'textarea.inputarea',
      '.CodeMirror textarea',
      '[role="textbox"][contenteditable="true"]',
      '[role="textbox"][contenteditable=""]',
    ];
    for (const sr of searchRoots) {
      if (typeof sr.querySelector !== 'function') continue;
      for (const sel of editorSelectors) {
        try {
          const hit = sr.querySelector(sel);
          if (hit && isDirectlyEditable(hit) && !hit.disabled && !hit.readOnly) return hit;
        } catch {}
      }
    }
    const candidates = [];
    for (const sr of searchRoots) {
      if (typeof sr.querySelectorAll !== 'function') continue;
      let nodes;
      try {
        nodes = sr.querySelectorAll('textarea, input, [contenteditable="true"], [contenteditable=""]');
      } catch {
        continue;
      }
      for (let i = 0; i < nodes.length; i += 1) {
        const c = nodes[i];
        if (!isDirectlyEditable(c)) continue;
        if (c.isContentEditable && c.parentElement && c.parentElement.isContentEditable) continue;
        candidates.push(c);
      }
    }
    if (candidates.length === 0) return null;
    const enabled = candidates.filter((c) => !c.disabled && !c.readOnly);
    const pool = enabled.length > 0 ? enabled : candidates;
    const visible = pool.filter((c) => {
      try {
        const r = c.getBoundingClientRect ? c.getBoundingClientRect() : null;
        return Boolean(r && (r.width > 0 || r.height > 0));
      } catch {
        return true;
      }
    });
    if (visible.length === 1) return visible[0];
    if (pool.length === 1) return pool[0];
    return visible[0] || pool[0] || null;
  };

  const prepareTextInput = (sid, opts = {}) => {
    const rawEl = getElement(sid);
    if (!rawEl || !rawEl.isConnected) return { ok: false, detached: true };
    const el = resolveEditableElement(rawEl) || rawEl;
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    const rect = rawEl.getBoundingClientRect ? rawEl.getBoundingClientRect() : null;
    if (rect && vw > 0 && vh > 0 && (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw)) {
      try { rawEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    }
    const tag = (el.tagName || '').toLowerCase();
    const type = (el.type || '').toLowerCase();
    const editable = isDirectlyEditable(el);
    if (!editable) return { ok: false, tag, type };
    if (el.disabled || el.readOnly) return { ok: false, disabled: true, tag };
    try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
    const isCodeEditor = isCodeEditorElement(el) || isCodeEditorElement(rawEl);
    if (opts.clear) {
      if (!isCodeEditor && typeof el.select === 'function' && 'value' in el) {
        try { el.select(); } catch {}
        if (typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(0, String(el.value ?? '').length); } catch {}
        }
      } else if (!isCodeEditor && el.isContentEditable) {
        try {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } catch {}
      }
    } else if (!isCodeEditor && 'value' in el && typeof el.setSelectionRange === 'function') {
      try { el.setSelectionRange(el.value.length, el.value.length); } catch {}
    }
    if (opts.isSecret) {
      taintedSids.add(Number(sid));
      markDirtyInternal();
    }
    const isPassword = el.tagName === 'INPUT' && type === 'password';
    return {
      ok: true,
      isPassword,
      isContentEditable: Boolean(el.isContentEditable),
      isCodeEditor,
      tag,
      mutationSeq,
    };
  };

  const selectOption = (sid, values) => {
    const el = getElement(sid);
    if (!el || !el.isConnected) return { ok: false, detached: true };
    if (el.tagName !== 'SELECT') {
      const tag = (el.tagName || '').toLowerCase();
      const role = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
      const haspopup = (el.getAttribute && el.getAttribute('aria-haspopup') || '').trim().toLowerCase();
      const ariaExpanded = el.getAttribute ? el.getAttribute('aria-expanded') : null;
      const ariaControls = (el.getAttribute && el.getAttribute('aria-controls') || '').trim();
      const ariaOwns = (el.getAttribute && el.getAttribute('aria-owns') || '').trim();
      const isCustomDropdown =
        role === 'combobox' ||
        role === 'listbox' ||
        haspopup === 'listbox' ||
        haspopup === 'menu' ||
        haspopup === 'true' ||
        (Boolean(ariaControls) && ariaExpanded !== null) ||
        ((tag === 'button' || tag === 'div' || tag === 'input') && ariaExpanded !== null);
      if (isCustomDropdown) {
        const disabled = Boolean(el.disabled) || (el.getAttribute && el.getAttribute('aria-disabled') === 'true');
        if (disabled) return { ok: false, disabled: true, isCustomDropdown: true, tag, role };
        const controlIds = (ariaControls + ' ' + ariaOwns).trim().split(/\\s+/).filter(Boolean);
        const isEditableTrigger =
          Boolean(el.isContentEditable) ||
          tag === 'textarea' ||
          (tag === 'input' && !BLOCKED_TEXT_INPUT_TYPES.has((el.type || '').toLowerCase()));
        const multiselectable =
          (el.getAttribute && el.getAttribute('aria-multiselectable') === 'true') ||
          controlIds.some((id) => {
            const target = document.getElementById(id);
            return Boolean(target && target.getAttribute('aria-multiselectable') === 'true');
          });
        return {
          ok: false,
          isCustomDropdown: true,
          tag,
          role,
          expanded: ariaExpanded === 'true' || (role === 'listbox' && ariaExpanded !== 'false'),
          controlIds,
          isEditableTrigger,
          multiselectable,
        };
      }
      return { ok: false, tag, role };
    }
    if (el.disabled) return { ok: false, disabled: true };
    const wanted = (Array.isArray(values) ? values : [values]).map((v) => String(v).trim());
    const matched = [];
    const matchedValues = [];
    for (let i = 0; i < el.options.length; i += 1) {
      const option = el.options[i];
      const hit =
        wanted.includes(option.value) ||
        wanted.includes(option.label.trim()) ||
        wanted.includes(option.textContent.trim());
      const take = hit && (el.multiple || matched.length === 0);
      option.selected = take;
      if (take) {
        matched.push(option.label.trim() || option.value);
        matchedValues.push(String(option.value ?? ''));
      }
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    markDirtyInternal();
    mutationSeq += 1;
    return {
      ok: true,
      matched,
      matchedValues,
      available: Array.from(el.options).slice(0, 50).map((o) => o.label.trim() || o.value),
      mutationSeq,
    };
  };

  const nativeInputSetter = (() => {
    try {
      return Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set || null;
    } catch { return null; }
  })();
  const nativeTextareaSetter = (() => {
    try {
      return Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set || null;
    } catch { return null; }
  })();

  const setNativeControlValue = (el, nextVal) => {
    const prevVal = String(el.value ?? '');
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    let setter = null;
    try {
      const proto =
        el.tagName === 'TEXTAREA'
          ? (view.HTMLTextAreaElement ? view.HTMLTextAreaElement.prototype : HTMLTextAreaElement.prototype)
          : (view.HTMLInputElement ? view.HTMLInputElement.prototype : HTMLInputElement.prototype);
      setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set || null;
    } catch {
      setter = el.tagName === 'TEXTAREA' ? nativeTextareaSetter : nativeInputSetter;
    }
    let applied = false;
    if (setter) {
      try {
        setter.call(el, nextVal);
        applied = true;
      } catch {
        applied = false;
      }
    }
    if (!applied) {
      el.value = nextVal;
    }
    // Notify React's internal _valueTracker so controlled inputs always observe programmatic updates.
    try {
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prevVal);
      }
    } catch {}
  };

  const dispatchInputChange = (el, { inputType = 'insertText', data = null } = {}) => {
    try {
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType,
          ...(typeof data === 'string' && !data.includes('\\n') ? { data } : {}),
        })
      );
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  };

  const fillBatch = (ops) => {
    const results = [];
    const list = Array.isArray(ops) ? ops : [];
    for (let i = 0; i < list.length; i += 1) {
      const op = list[i];
      const rawEl = getElement(op.sid);
      if (!rawEl || !rawEl.isConnected) {
        results.push({ ref: op.ref, ok: false, detached: true });
        break;
      }
      if (op.kind === 'text') {
        const el = resolveEditableElement(rawEl) || rawEl;
        if (el.isContentEditable) {
          results.push({ ref: op.ref, ok: false, fallback: true, reason: 'contenteditable' });
          break;
        }
        if (isCodeEditorElement(el) || isCodeEditorElement(rawEl)) {
          results.push({ ref: op.ref, ok: false, fallback: true, reason: 'code_editor' });
          break;
        }
        const tag = el.tagName;
        const type = (el.type || '').toLowerCase();
        const editable = tag === 'TEXTAREA' || (tag === 'INPUT' && !BLOCKED_TEXT_INPUT_TYPES.has(type));
        if (!editable) {
          results.push({ ref: op.ref, ok: false, error: 'not_editable', tag: tag.toLowerCase(), type });
          break;
        }
        if (el.disabled || el.readOnly) {
          results.push({ ref: op.ref, ok: false, disabled: true, tag: tag.toLowerCase() });
          break;
        }
        try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
        const nextVal = op.clear === false
          ? String(el.value ?? '') + String(op.value ?? '')
          : String(op.value ?? '');
        setNativeControlValue(el, nextVal);
        dispatchInputChange(el, {
          inputType: op.clear === false ? 'insertText' : 'insertReplacementText',
          data: typeof op.value === 'string' ? op.value : null,
        });
        if (op.isSecret) taintedSids.add(Number(op.sid));
        markDirtyInternal();
        mutationSeq += 1;
        lastMutationAt = Date.now();
        results.push({ ref: op.ref, ok: true, isPassword: tag === 'INPUT' && type === 'password' });
      } else if (op.kind === 'select') {
        const el = rawEl;
        if (el.tagName !== 'SELECT') {
          results.push({ ref: op.ref, ok: false, fallback: true, reason: 'custom_select' });
          break;
        }
        const res = selectOption(op.sid, op.values);
        if (!res.ok) {
          results.push({ ref: op.ref, ...res });
          break;
        }
        if (!res.matched || res.matched.length === 0) {
          results.push({ ref: op.ref, ok: false, error: 'no_match', available: res.available || [] });
          break;
        }
        results.push({ ref: op.ref, ok: true, matched: res.matched });
      } else if (op.kind === 'toggle') {
        const el = rawEl;
        const tag = (el.tagName || '').toLowerCase();
        const type = (el.type || '').toLowerCase();
        const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
        const isNative = tag === 'input' && (type === 'checkbox' || type === 'radio');
        const isAria = role === 'checkbox' || role === 'switch' || role === 'radio';
        if (!isNative && !isAria) {
          results.push({ ref: op.ref, ok: false, error: 'not_toggle', tag, type, role });
          break;
        }
        if (el.disabled || (el.getAttribute && el.getAttribute('aria-disabled') === 'true')) {
          results.push({ ref: op.ref, ok: false, disabled: true, tag });
          break;
        }
        const current = isNative ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
        const want = Boolean(op.checked);
        if (current !== want) {
          const vw = window.innerWidth || 0;
          const vh = window.innerHeight || 0;
          const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (rect && vw > 0 && vh > 0 && (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw)) {
            try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
          }
          el.click();
          markDirtyInternal();
          mutationSeq += 1;
          lastMutationAt = Date.now();
        }
        results.push({ ref: op.ref, ok: true, toggled: current !== want });
      } else {
        results.push({ ref: op.ref, ok: false, fallback: true, reason: 'unknown_kind' });
        break;
      }
    }
    return { results, mutationSeq };
  };

  const collectPasswordInputs = (root, out, seenRoots) => {
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    try {
      const inputs = root.querySelectorAll ? root.querySelectorAll('input[type="password" i]') : [];
      for (let i = 0; i < inputs.length; i += 1) out.add(inputs[i]);
    } catch {}
    try {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let cur = walker.nextNode();
      while (cur) {
        if (cur.shadowRoot) collectPasswordInputs(cur.shadowRoot, out, seenRoots);
        cur = walker.nextNode();
      }
    } catch {}
  };

  const renderOverlays = (opts = {}) => {
    const overlayId = typeof opts.overlayId === 'string' && opts.overlayId ? opts.overlayId : '__durango_overlay__';
    if (Array.isArray(opts.secretTaintedSids)) {
      for (let i = 0; i < opts.secretTaintedSids.length; i += 1) {
        const id = Number(opts.secretTaintedSids[i]);
        if (Number.isFinite(id)) taintedSids.add(id);
      }
    }
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    const dpr = Math.min(4, Math.max(1, Number(window.devicePixelRatio) || 1));
    const scrollX = window.scrollX || window.pageXOffset || 0;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const viewport = { width: vw, height: vh, dpr, scrollX, scrollY };

    const maskBoxes = [];
    const maskedEls = new Set();
    let unmaskedRisk = false;

    // 1. Secret-tainted elements (non-password or password) with non-empty values
    for (const sid of [...taintedSids]) {
      const hadKnownRef = sidToRef.has(sid);
      const wasDetached = detachedSids.has(sid);
      const el = getElement(sid);
      if (!el || !el.isConnected) {
        if (hadKnownRef || wasDetached) {
          taintedSids.delete(sid);
          continue;
        }
        // Unknown sid (e.g. stale sid from a previous isolated world): fail CLOSED!
        unmaskedRisk = true;
        continue;
      }
      const hasValue =
        ('value' in el && typeof el.value === 'string' && el.value.length > 0) ||
        (el.isContentEditable && (el.textContent || '').length > 0);
      if (!hasValue) continue;
      maskedEls.add(el);
      try {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width >= 1 && rect.height >= 1) {
          maskBoxes.push({
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          });
        }
      } catch {
        const isPwd = safeTagName(el) === 'INPUT' && (el.type || '').toLowerCase() === 'password';
        if (!isPwd) unmaskedRisk = true;
      }
    }

    // 2. Any non-empty password inputs across document & open shadow roots
    const pwdSet = new Set();
    collectPasswordInputs(document.documentElement || document.body, pwdSet, new Set());
    for (const el of pwdSet) {
      if (maskedEls.has(el)) continue;
      if (!el.isConnected || !el.value || el.value.length === 0) continue;
      maskedEls.add(el);
      try {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width >= 1 && rect.height >= 1) {
          maskBoxes.push({
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          });
        }
      } catch {}
    }

    if (unmaskedRisk) {
      return { ok: false, unmaskedRisk: true, overlayId: null, maskedCount: 0, annotatedCount: 0, viewport };
    }

    // 3. Annotation boxes for shadow refs + any pre-computed OOPIF boxes
    const annBoxes = [];
    const entries = Array.isArray(opts.annotateEntries) ? opts.annotateEntries : [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      const el = getElement(entry.sid);
      if (!el || !el.isConnected) continue;
      try {
        const rect = el.getBoundingClientRect();
        if (!rect || rect.width < 1 || rect.height < 1) continue;
        const x = Math.round(rect.left);
        const y = Math.round(rect.top);
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        if (x + w < 0 || y + h < 0 || (vw > 0 && x > vw) || (vh > 0 && y > vh)) continue;
        annBoxes.push({ ref: entry.ref, x, y, w, h });
      } catch {}
    }
    const extraBoxes = Array.isArray(opts.extraAnnotateBoxes) ? opts.extraAnnotateBoxes : [];
    for (let i = 0; i < extraBoxes.length; i += 1) {
      const b = extraBoxes[i];
      if (!b || !b.ref) continue;
      if (b.x + b.w < 0 || b.y + b.h < 0 || (vw > 0 && b.x > vw) || (vh > 0 && b.y > vh)) continue;
      annBoxes.push(b);
    }

    if (maskBoxes.length === 0 && annBoxes.length === 0) {
      return { ok: true, overlayId: null, maskedCount: 0, annotatedCount: 0, viewport };
    }

    const existing = document.getElementById(overlayId);
    if (existing) existing.remove();
    const root = document.createElement('div');
    root.id = overlayId;
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';

    for (let i = 0; i < annBoxes.length; i += 1) {
      const b = annBoxes[i];
      const outline = document.createElement('div');
      outline.style.cssText =
        'position:fixed;box-sizing:border-box;border:1.5px solid rgba(59,130,246,0.85);border-radius:3px;pointer-events:none;left:' +
        b.x + 'px;top:' + b.y + 'px;width:' + Math.max(4, b.w) + 'px;height:' + Math.max(4, b.h) + 'px;';
      const badge = document.createElement('div');
      badge.textContent = '[' + b.ref + ']';
      badge.style.cssText =
        'position:fixed;left:' + Math.max(0, b.x) + 'px;top:' + Math.max(0, b.y - 16) +
        'px;background:#2563eb;color:#fff;font:600 10px/14px ui-monospace,SFMono-Regular,Menlo,monospace;padding:0 4px;border-radius:3px;pointer-events:none;box-shadow:0 1px 2px rgba(0,0,0,0.4);';
      root.appendChild(outline);
      root.appendChild(badge);
    }

    for (let i = 0; i < maskBoxes.length; i += 1) {
      const b = maskBoxes[i];
      const mask = document.createElement('div');
      mask.textContent = '[secret]';
      mask.style.cssText =
        'position:fixed;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#111827;color:#f9fafb;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none;left:' +
        (b.x - 2) + 'px;top:' + (b.y - 2) + 'px;width:' + Math.max(24, b.w + 4) + 'px;height:' + Math.max(16, b.h + 4) + 'px;border-radius:3px;';
      root.appendChild(mask);
    }

    (document.documentElement || document.body).appendChild(root);
    return {
      ok: true,
      overlayId,
      maskedCount: maskBoxes.length,
      annotatedCount: annBoxes.length,
      viewport,
    };
  };

  const removeOverlay = (overlayId) => {
    if (!overlayId) return false;
    const el = document.getElementById(overlayId);
    if (el) {
      el.remove();
      return true;
    }
    return false;
  };

  const markSecretTainted = (sid) => {
    const id = Number(sid);
    if (!Number.isFinite(id)) return false;
    taintedSids.add(id);
    markDirtyInternal();
    return true;
  };

  const markDirty = () => {
    markDirtyInternal();
    return true;
  };

  const onReuse = () => {
    pageHidden = false;
    markDirtyInternal();
    ensureObserver();
  };

  const extractText = (opts = {}) => {
    ensureObserver();
    if (Array.isArray(opts.secretTaintedSids)) {
      for (let i = 0; i < opts.secretTaintedSids.length; i += 1) {
        const id = Number(opts.secretTaintedSids[i]);
        if (Number.isFinite(id)) taintedSids.add(id);
      }
    }
    const maxChars = Math.max(500, Math.min(80000, Number(opts.maxChars) || 24000));
    const CHROME_TAGS = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE']);
    const CHROME_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY',
      'TABLE', 'TR', 'UL',
    ]);
    const TEXT_SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BASE',
      'SVG', 'CANVAS', 'IFRAME', 'PARAM', 'SOURCE', 'TRACK', 'MAP',
    ]);

    const isHiddenEl = (el) => {
      if (!el || el.nodeType !== 1) return true;
      if (isOurOverlayNode(el)) return true;
      if (safeHasAttr(el, 'hidden') || el.inert === true || safeHasAttr(el, 'inert')) return true;
      if (safeGetAttr(el, 'aria-hidden') === 'true') return true;
      const tag = safeTagName(el);
      if (tag === 'DIALOG' && !el.open) return true;
      try {
        const st = window.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) return true;
      } catch {}
      return false;
    };

    const collectReadableText = (root, { skipChrome = false } = {}) => {
      if (!root) return '';
      const chunks = [];
      let totalChars = 0;
      let walked = 0;
      const visited = new Set();
      const budget = maxChars + 2000;

      const pushBreak = (doubleBreak = false) => {
        if (chunks.length === 0) return;
        const last = chunks[chunks.length - 1];
        if (last === '\\n\\n') return;
        if (doubleBreak) {
          if (last === '\\n') chunks[chunks.length - 1] = '\\n\\n';
          else chunks.push('\\n\\n');
        } else if (last !== '\\n') {
          chunks.push('\\n');
        }
      };

      const pushText = (str) => {
        if (!str || totalChars >= budget) return;
        const prev = chunks.length > 0 ? chunks[chunks.length - 1] : '';
        if (
          prev &&
          prev !== '\\n' &&
          prev !== '\\n\\n' &&
          !/[\\s([{"'/-]$/.test(prev) &&
          !/^[\\s.,;:!?\\])}"'/-]/.test(str)
        ) {
          chunks.push(' ');
          totalChars += 1;
        }
        chunks.push(str);
        totalChars += str.length;
      };

      const walk = (node, insidePre = false) => {
        if (!node || visited.has(node) || walked >= MAX_WALK_NODES || totalChars >= budget) return;
        visited.add(node);
        walked += 1;

        if (node.nodeType === 3) {
          const raw = node.nodeValue || '';
          if (insidePre) {
            const cleaned = raw.replace(/[\\u200B-\\u200D\\uFEFF\\u00AD\\u2060]/g, '');
            if (cleaned) {
              chunks.push(cleaned);
              totalChars += cleaned.length;
            }
          } else if (/\\S/.test(raw)) {
            const collapsed = raw
              .replace(/[\\u200B-\\u200D\\uFEFF\\u00AD\\u2060]/g, '')
              .replace(/\\s+/g, ' ')
              .trim();
            if (collapsed) pushText(collapsed);
          }
          return;
        }
        if (node.nodeType !== 1) return;
        const el = node;
        if (isOurOverlayNode(el)) return;
        const tag = safeTagName(el);
        if (TEXT_SKIP_TAGS.has(tag)) return;
        if (safeHasAttr(el, 'hidden') || el.inert === true || safeHasAttr(el, 'inert')) return;
        if (safeGetAttr(el, 'aria-hidden') === 'true') return;
        if (tag === 'DIALOG' && !el.open) return;

        let style = null;
        try { style = window.getComputedStyle(el); } catch {}
        if (style) {
          if (style.display === 'none') return;
          if (style.visibility === 'hidden' || style.visibility === 'collapse') return;
        }

        if (skipChrome && el !== root) {
          const roleAttr = (safeGetAttr(el, 'role') || '').trim().toLowerCase();
          if (CHROME_TAGS.has(tag) || CHROME_ROLES.has(roleAttr)) return;
        }

        // Never read password inputs or secret-tainted inputs/editable elements.
        const sid = elToSid.get(el);
        const isTainted = sid !== undefined && taintedSids.has(sid);
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (el.isContentEditable && isTainted) return;

        if (tag === 'BR') {
          pushBreak(false);
          return;
        }
        if (tag === 'PRE') {
          pushBreak(true);
          walkChildren(el, true, false);
          pushBreak(true);
          return;
        }
        if (tag === 'TABLE') {
          pushBreak(true);
          walkChildren(el, insidePre, false);
          pushBreak(true);
          return;
        }
        if (tag === 'TR') {
          const directChildren = safeChildNodes(el);
          const cellEls = [];
          let hasNestedTable = false;
          for (let i = 0; i < directChildren.length; i += 1) {
            const c = directChildren[i];
            if (!c || c.nodeType !== 1) continue;
            const ct = safeTagName(c);
            if (ct !== 'TH' && ct !== 'TD') continue;
            if (isHiddenEl(c)) continue;
            if (typeof c.querySelector === 'function') {
              try {
                if (c.querySelector('table')) {
                  hasNestedTable = true;
                  break;
                }
              } catch {}
            } else {
              // Synthetic DOM fallback without querySelector: inspect shallow subtree for nested TABLE
              const stack = [c];
              let checked = 0;
              while (stack.length > 0 && checked < 64) {
                const cur = stack.pop();
                checked += 1;
                const kids = safeChildNodes(cur);
                for (let k = 0; k < kids.length; k += 1) {
                  const kid = kids[k];
                  if (kid && kid.nodeType === 1) {
                    if (safeTagName(kid) === 'TABLE') {
                      hasNestedTable = true;
                      break;
                    }
                    stack.push(kid);
                  }
                }
                if (hasNestedTable) break;
              }
              if (hasNestedTable) break;
            }
            cellEls.push({ el: c, tag: ct });
          }
          if (!hasNestedTable && cellEls.length > 0) {
            const collectCellInline = (cellRoot) => {
              const parts = [];
              const walkCell = (n) => {
                if (!n || visited.has(n) || walked >= MAX_WALK_NODES) return;
                visited.add(n);
                walked += 1;
                if (n.nodeType === 3) {
                  const raw = n.nodeValue || '';
                  if (/\\S/.test(raw)) {
                    const cleaned = raw
                      .replace(/[\\u200B-\\u200D\\uFEFF\\u00AD\\u2060]/g, '')
                      .replace(/\\s+/g, ' ')
                      .trim();
                    if (cleaned) parts.push(cleaned);
                  }
                  return;
                }
                if (n.nodeType !== 1) return;
                if (isOurOverlayNode(n)) return;
                const nt = safeTagName(n);
                if (TEXT_SKIP_TAGS.has(nt)) return;
                if (isHiddenEl(n)) return;
                if (nt === 'INPUT' || nt === 'TEXTAREA' || nt === 'SELECT') return;
                const nsid = elToSid.get(n);
                if (n.isContentEditable && nsid !== undefined && taintedSids.has(nsid)) return;
                if (nt === 'BR') {
                  parts.push(' ');
                  return;
                }
                const kids = n.shadowRoot ? safeChildNodes(n.shadowRoot) : safeChildNodes(n);
                for (let k = 0; k < kids.length; k += 1) walkCell(kids[k]);
              };
              const rootKids = cellRoot.shadowRoot ? safeChildNodes(cellRoot.shadowRoot) : safeChildNodes(cellRoot);
              for (let k = 0; k < rootKids.length; k += 1) walkCell(rootKids[k]);
              return parts.join(' ').replace(/\\s+/g, ' ').replace(/\\s+([.,;:!?])/g, '$1').trim();
            };
            const renderedCells = [];
            for (let i = 0; i < cellEls.length; i += 1) {
              const text = collectCellInline(cellEls[i].el);
              if (text) renderedCells.push({ tag: cellEls[i].tag, text });
            }
            if (renderedCells.length > 0) {
              pushBreak(false);
              if (renderedCells.length === 1) {
                pushText(renderedCells[0].text);
              } else if (
                renderedCells.length === 2 &&
                renderedCells[0].tag === 'TH' &&
                renderedCells[1].tag === 'TD'
              ) {
                const lbl = renderedCells[0].text;
                pushText((lbl.endsWith(':') ? lbl : lbl + ':') + ' ' + renderedCells[1].text);
              } else {
                pushText(renderedCells.map((c) => c.text).join(' | '));
              }
              pushBreak(false);
            }
            return;
          }
        }

        const isHeading = tag.length === 2 && tag[0] === 'H' && tag[1] >= '1' && tag[1] <= '6';
        const isBlock = BLOCK_TAGS.has(tag);
        if (isHeading) {
          pushBreak(true);
          const level = Number(tag[1]);
          chunks.push('#'.repeat(level) + ' ');
          totalChars += level + 1;
        } else if (tag === 'LI') {
          pushBreak(false);
          chunks.push('- ');
          totalChars += 2;
        } else if (isBlock) {
          pushBreak(tag === 'P' || tag === 'BLOCKQUOTE' || tag === 'ARTICLE' || tag === 'SECTION');
        }

        const closedDetails = tag === 'DETAILS' && !el.open;
        walkChildren(el, insidePre, closedDetails);

        if (isHeading) {
          pushBreak(true);
        } else if (tag === 'TD' || tag === 'TH') {
          pushText(' ');
        } else if (isBlock) {
          pushBreak(tag === 'P' || tag === 'BLOCKQUOTE' || tag === 'ARTICLE' || tag === 'SECTION');
        }
      };

      const walkChildren = (parent, insidePre, closedDetails) => {
        let list = null;
        if (parent.shadowRoot) {
          list = safeChildNodes(parent.shadowRoot);
        } else if (safeTagName(parent) === 'SLOT' && typeof parent.assignedNodes === 'function') {
          const assigned = parent.assignedNodes({ flatten: true });
          list = assigned && assigned.length > 0 ? assigned : safeChildNodes(parent);
        } else {
          list = safeChildNodes(parent);
        }
        let sawSummary = false;
        for (let i = 0; i < list.length; i += 1) {
          if (walked >= MAX_WALK_NODES || totalChars >= budget) break;
          const child = list[i];
          if (closedDetails) {
            if (child.nodeType === 1 && safeTagName(child) === 'SUMMARY' && !sawSummary) {
              sawSummary = true;
            } else {
              continue;
            }
          }
          walk(child, insidePre);
        }
      };

      walk(root, false);
      return chunks
        .join('')
        .replace(/[ \\t]+\\n/g, '\\n')
        .replace(/\\n{3,}/g, '\\n\\n')
        .trim();
    };

    const pickPrimaryRoot = () => {
      const body = document.body || document.documentElement;
      if (!body) return { el: null, source: 'body', skipChrome: false };
      if (typeof document.querySelectorAll === 'function') {
        const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter((el) => !isHiddenEl(el));
        if (mains.length === 1) {
          const t = collectReadableText(mains[0], { skipChrome: false });
          if (t.length >= 120) return { el: mains[0], source: 'main', text: t };
        }
        const articles = Array.from(document.querySelectorAll('article')).filter((el) => !isHiddenEl(el));
        if (articles.length === 1) {
          const t = collectReadableText(articles[0], { skipChrome: false });
          if (t.length >= 120) return { el: articles[0], source: 'article', text: t };
        }
      }
      const noChrome = collectReadableText(body, { skipChrome: true });
      if (noChrome.length >= 80) return { el: body, source: 'body', text: noChrome };
      const fullBody = collectReadableText(body, { skipChrome: false });
      return { el: body, source: 'body', text: fullBody };
    };

    // Frameset documents have no readable body of their own. Use the frame-aware
    // accessibility path, also for an otherwise empty page embedding an iframe.
    if (safeTagName(document.body) === 'FRAMESET') return null;
    const picked = pickPrimaryRoot();
    if (!picked.text && window.frames?.length) return null;
    return {
      url: location.href || 'about:blank',
      title: document.title || '',
      source: picked.source,
      text: picked.text || '',
    };
  };

  globalThis.__durangoShadow = {
    version: 8,
    getElement,
    snapshot,
    extractText,
    settle,
    countVisibleIframes,
    prepareClick,
    scrollIntoView,
    prepareTextInput,
    selectOption,
    fillBatch,
    renderOverlays,
    removeOverlay,
    markSecretTainted,
    markDirty,
    onReuse,
    getMutationSeq: () => mutationSeq,
    checkText(text, gone) {
      ensureObserver();
      const body = document.body;
      const visible = body?.innerText || '';
      const matches = Boolean(body) && (!text || visible.includes(text)) && (!gone || !visible.includes(gone));
      notifyNextChange = !matches;
      return matches;
    },
  };

  return {
    ok: true,
    version: 8,
    reused: false,
    pushSupported: typeof globalThis.__durangoShadowNotify === 'function',
  };
})()`;

// Deduplicates concurrent isolated-world creation per tab.
const pendingInits = new WeakMap();
let nextShadowWorldEpoch = 1;

const currentTabUrl = (tab) => {
  if (typeof tab?.getUrl === 'function') return tab.getUrl() || '';
  if (typeof tab?.url === 'string') return tab.url;
  try {
    return tab?.view?.webContents?.getURL?.() || '';
  } catch {
    return '';
  }
};

const currentTabTitle = (tab) => {
  if (typeof tab?.getTitle === 'function') return tab.getTitle() || '';
  if (typeof tab?.title === 'string') return tab.title;
  try {
    return tab?.view?.webContents?.getTitle?.() || '';
  } catch {
    return '';
  }
};

const isCurrentTabLoading = (tab) => {
  if (typeof tab?.loading === 'boolean') return tab.loading;
  if (typeof tab?.isLoading === 'function') return Boolean(tab.isLoading());
  try {
    return Boolean(tab?.view?.webContents?.isLoading?.());
  } catch {
    return false;
  }
};

export const isShadowEngineAttached = (tab) => {
  const sw = tab?.shadowWorld;
  if (!sw || typeof sw.contextId !== 'number') return false;
  if (sw.navEpoch !== (tab.navEpoch ?? 0)) return false;
  if (tab.mainFrameId && sw.mainFrameId && sw.mainFrameId !== tab.mainFrameId) return false;
  return true;
};

export const matchesShadowContext = (tab, params) =>
  !tab?.shadowWorld?.contextId ||
  !params?.executionContextId ||
  params.executionContextId === tab.shadowWorld.contextId;

export const markShadowEngineDirty = (tab) => {
  if (!tab) return;
  tab.shadowDirty = true;
  tab.shadowDirtySeq = (tab.shadowDirtySeq || 0) + 1;
  if (tab.shadowWaiters) for (const wake of tab.shadowWaiters) wake();
};

// Share the existing isolated-world push binding. Capture the sequence before
// inspection, so even changes between the snapshot and subscription wake us.
// The timer also covers non-DOM property updates and tabs without push support.
export const waitForShadowChange = (tab, observedSeq, maxMs, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted || (tab.shadowDirtySeq || 0) !== observedSeq) return resolve();
    const waiters = (tab.shadowWaiters ??= new Set());
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', wake);
      waiters.delete(wake);
      if (!waiters.size) delete tab.shadowWaiters;
      resolve();
    };
    const timer = setTimeout(wake, maxMs);
    waiters.add(wake);
    signal?.addEventListener('abort', wake, { once: true });
  });

// Chromium emits frameStartedLoading even for hash changes. We bump navEpoch
// there to catch late document loads, but a confirmed in-page commit retains
// the isolated world, its mutation observer, and the existing reference ids.
export const noteSameDocumentNavigation = (tab) => {
  tab.sameDocumentNav = { navEpoch: tab.navEpoch ?? 0 };
  if (tab.shadowWorld) tab.shadowWorld.navEpoch = tab.sameDocumentNav.navEpoch;
  markShadowEngineDirty(tab);
};

export const invalidateShadowEngine = (tab) => {
  if (!tab) return;
  tab.sameDocumentNav = null;
  tab.shadowWorld = null;
  tab.shadowLastTree = null;
  markShadowEngineDirty(tab);
  tab.shadowPushEnabled = false;
  tab.shadowHasFormControls = false;
  tab.hasCanvas = false;
  tab.hasPasswordValue = false;
  tab.shadowLastTreeAt = 0;
  tab.shadowLastTreeUrl = '';
  tab.shadowLastTaintedKey = '';
};

/**
 * Ensures the persistent isolated-world Shadow Engine is installed on `tab`.
 * Returns `{ contextId, navEpoch, mainFrameId }` or `null` when unavailable
 * (e.g. modal JS dialog open, non-HTML page, or mock CDP in unit tests).
 */
export const ensureShadowEngine = async (tab, { timeoutMs = 2_000 } = {}) => {
  if (!tab?.cdp?.send || tab.dialog) return null;
  if (isShadowEngineAttached(tab)) return tab.shadowWorld;

  const targetEpoch = tab.navEpoch ?? 0;
  const inflight = pendingInits.get(tab);
  if (inflight && inflight.navEpoch === targetEpoch) {
    return inflight.promise;
  }

  const promise = (async () => {
    try {
      let frameId = tab.mainFrameId || null;
      if (!frameId) {
        const treeRes = await tab.cdp.send('Page.getFrameTree', {}, timeoutMs).catch(() => null);
        frameId = treeRes?.frameTree?.frame?.id || null;
        if (frameId && !tab.mainFrameId) tab.mainFrameId = frameId;
      }
      if (!frameId) return null;
      if (tab.dialog || (tab.navEpoch ?? 0) !== targetEpoch) return null;

      const world = await tab.cdp
        .send(
          'Page.createIsolatedWorld',
          {
            frameId,
            worldName: SHADOW_WORLD_NAME,
            grantUniveralAccess: false,
          },
          timeoutMs
        )
        .catch(() => null);

      const contextId = world?.executionContextId;
      if (typeof contextId !== 'number') return null;
      if (tab.dialog || (tab.navEpoch ?? 0) !== targetEpoch) return null;

      let addBindingOk = false;
      try {
        await tab.cdp.send(
          'Runtime.addBinding',
          {
            name: SHADOW_NOTIFY_BINDING,
            executionContextName: SHADOW_WORLD_NAME,
          },
          Math.min(1_500, timeoutMs)
        );
        addBindingOk = true;
      } catch {}

      const install = await tab.cdp
        .send(
          'Runtime.evaluate',
          {
            contextId,
            expression: SHADOW_RUNTIME_SOURCE,
            returnByValue: true,
            timeout: timeoutMs,
          },
          timeoutMs + 500
        )
        .catch(() => null);

      if (!install?.result?.value?.ok) return null;
      if (tab.dialog || (tab.navEpoch ?? 0) !== targetEpoch) return null;

      const epoch = nextShadowWorldEpoch++;
      const shadowWorld = { contextId, navEpoch: targetEpoch, mainFrameId: frameId, epoch };
      tab.shadowWorld = shadowWorld;
      tab.shadowLastTree = null;
      tab.shadowLastTreeAt = 0;
      tab.shadowLastTreeUrl = '';
      tab.shadowLastTaintedKey = '';
      markShadowEngineDirty(tab);
      tab.shadowPushEnabled = Boolean(
        addBindingOk &&
          install.result.value.pushSupported === true &&
          tab.cdp?.hasShadowDirtyListener === true
      );
      return shadowWorld;
    } catch {
      return null;
    } finally {
      if (pendingInits.get(tab)?.promise === promise) {
        pendingInits.delete(tab);
      }
    }
  })();

  pendingInits.set(tab, { navEpoch: targetEpoch, promise });
  return promise;
};

/**
 * Evaluates an expression inside the tab's isolated Shadow Engine world.
 * Automatically invalidates stale contexts on context-destroyed errors.
 */
export const evalInShadowWorld = async (
  tab,
  expression,
  { awaitPromise = false, returnByValue = true, timeoutMs = 3_000, retryOnce = true, autoAttach = false } = {}
) => {
  if (!tab?.cdp?.send || tab.dialog) return { ok: false, unavailable: true };
  let world = isShadowEngineAttached(tab)
    ? tab.shadowWorld
    : autoAttach
      ? await ensureShadowEngine(tab, { timeoutMs: Math.min(2_000, timeoutMs) })
      : null;
  if (!world) return { ok: false, unavailable: true };

  const attempt = async (ctxId) => {
    const res = await tab.cdp.send(
      'Runtime.evaluate',
      {
        contextId: ctxId,
        expression,
        awaitPromise,
        returnByValue,
        timeout: timeoutMs,
      },
      timeoutMs + 500
    );
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Shadow eval failed';
      return { ok: false, error: msg };
    }
    return { ok: true, value: res?.result?.value, result: res?.result };
  };

  try {
    return await attempt(world.contextId);
  } catch (err) {
    if (isShadowContextError(err)) {
      invalidateShadowEngine(tab);
      if (retryOnce && !tab.dialog) {
        world = await ensureShadowEngine(tab, { timeoutMs: Math.min(2_000, timeoutMs) });
        if (world) {
          try {
            return await attempt(world.contextId);
          } catch (retryErr) {
            if (isShadowContextError(retryErr)) {
              invalidateShadowEngine(tab);
              return { ok: false, navInterrupted: true, error: String(retryErr?.message ?? retryErr) };
            }
            return { ok: false, error: String(retryErr?.message ?? retryErr) };
          }
        }
      }
      return { ok: false, navInterrupted: true, error: String(err?.message ?? err) };
    }
    return { ok: false, error: String(err?.message ?? err) };
  }
};

const FORM_CONTROL_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'spinbutton',
  'slider',
]);

const treeHasFormControls = (nodes) => {
  if (!Array.isArray(nodes)) return false;
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (typeof node.r === 'string' && FORM_CONTROL_ROLES.has(node.r)) return true;
    if (Array.isArray(node.c)) {
      for (let i = 0; i < node.c.length; i += 1) stack.push(node.c[i]);
    }
  }
  return false;
};

export const shadowSnapshot = async (
  tab,
  { knownVersion = 0, secretTaintedSids = [], force = false, forceFresh = false, timeoutMs = 3_000 } = {}
) => {
  const taintedList = Array.isArray(secretTaintedSids) ? secretTaintedSids : [];
  const taintedKey =
    taintedList.length > 0
      ? taintedList
          .map(Number)
          .filter(Number.isFinite)
          .sort((a, b) => a - b)
          .join(',')
      : '';
  const tabUrl = currentTabUrl(tab);
  const loading = isCurrentTabLoading(tab);
  const curEpoch = tab?.navEpoch ?? 0;

  if (
    forceFresh !== true &&
    force !== true &&
    tab?.shadowPushEnabled === true &&
    tab.shadowDirty === false &&
    tab.shadowHasFormControls !== true &&
    tab.shadowLastTree &&
    !loading &&
    !tab.dialog &&
    tab.shadowLastTreeUrl === tabUrl &&
    (tab.shadowLastTaintedKey ?? '') === taintedKey &&
    Date.now() - (tab.shadowLastTreeAt || 0) < SHADOW_PUSH_CACHE_TTL_MS
  ) {
    const cached = tab.shadowLastTree;
    const isWrapped = Boolean(cached && !Array.isArray(cached) && Array.isArray(cached.tree));
    const epochMatches = !isWrapped || cached.navEpoch === undefined || cached.navEpoch === curEpoch;
    if (epochMatches) {
      const tree = isWrapped ? cached.tree : cached;
      const version =
        isWrapped && typeof cached.version === 'number' ? cached.version : Number(knownVersion) || 0;
      return {
        unchanged: Boolean(knownVersion && version && Number(knownVersion) === version),
        version,
        url: (isWrapped && cached.url) || tabUrl,
        title: isWrapped && cached.title !== undefined ? cached.title : currentTabTitle(tab),
        iframeCount: 0,
        hasCanvas: Boolean(tab.hasCanvas),
        hasPasswordValue: Boolean(tab.hasPasswordValue),
        hasFormControls: false,
        tree,
        cached: true,
        zeroRpc: true,
      };
    }
  }

  const world = await ensureShadowEngine(tab, { timeoutMs: Math.min(2_000, timeoutMs) });
  if (!world) return null;
  const payload = JSON.stringify({
    knownVersion: Number(knownVersion) || 0,
    secretTaintedSids: taintedList,
    force: Boolean(force || forceFresh),
  });
  const preEvalEpoch = tab.navEpoch ?? 0;
  const seqBefore = tab.shadowDirtySeq || 0;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.snapshot(${payload}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: true, autoAttach: true }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  tab.hasCanvas = Boolean(res.value.hasCanvas);
  tab.hasPasswordValue = Boolean(res.value.hasPasswordValue);
  tab.shadowHasFormControls =
    typeof res.value.hasFormControls === 'boolean'
      ? res.value.hasFormControls
      : Array.isArray(res.value.tree)
        ? treeHasFormControls(res.value.tree)
        : Boolean(tab.shadowHasFormControls);
  if (res.value.iframeCount === 0) {
    const postEpoch = tab.navEpoch ?? 0;
    const concurrentMutation = (tab.shadowDirtySeq || 0) !== seqBefore || postEpoch !== preEvalEpoch;
    if (!concurrentMutation) {
      if (Array.isArray(res.value.tree)) {
        tab.shadowLastTree = {
          version: res.value.version,
          navEpoch: postEpoch,
          tree: res.value.tree,
          url: res.value.url,
          title: res.value.title,
        };
      }
      if (Array.isArray(res.value.tree) || (res.value.unchanged && tab.shadowLastTree)) {
        tab.shadowLastTreeAt = Date.now();
        tab.shadowLastTreeUrl = currentTabUrl(tab);
        tab.shadowLastTaintedKey = taintedKey;
        tab.shadowDirty = false;
      }
    }
  }
  return res.value;
};

export const shadowExtractText = async (
  tab,
  { maxChars = 24_000, secretTaintedSids = [], timeoutMs = 4_000 } = {}
) => {
  const world = await ensureShadowEngine(tab, { timeoutMs: Math.min(2_000, timeoutMs) });
  if (!world) return null;
  const payload = JSON.stringify({
    maxChars: Number(maxChars) || 24_000,
    secretTaintedSids: Array.isArray(secretTaintedSids) ? secretTaintedSids : [],
  });
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow && typeof globalThis.__durangoShadow.extractText === 'function' ? globalThis.__durangoShadow.extractText(${payload}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: true, autoAttach: true }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

/** How many frames a person could see on the page, or null when unknown. */
export const shadowCountVisibleIframes = async (tab, { timeoutMs = 1_000 } = {}) => {
  const res = await evalInShadowWorld(tab, 'globalThis.__durangoShadow.countVisibleIframes()', {
    returnByValue: true,
    timeoutMs,
    retryOnce: true,
    autoAttach: true,
  });
  return res.ok && Number.isInteger(res.value) ? res.value : null;
};

export const shadowSettle = async (
  tab,
  { beforeMutationSeq = null, beforeHref = '', initialWaitMs = 20, quietMs = 15, maxWaitMs = 500, expectDomChange = false, allowLoading = false } = {}
) => {
  if (!isShadowEngineAttached(tab)) return null;
  const payload = JSON.stringify({
    beforeMutationSeq: typeof beforeMutationSeq === 'number' ? beforeMutationSeq : null,
    expectDomChange,
    allowLoading,
    beforeHref: String(beforeHref || ''),
    initialWaitMs: Math.round(initialWaitMs),
    quietMs: Math.round(quietMs),
    maxWaitMs: Math.round(maxWaitMs),
  });
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.settle(${payload}) : null`,
    { awaitPromise: true, returnByValue: true, timeoutMs: maxWaitMs + 300, retryOnce: false, autoAttach: false }
  );
  if (res.navInterrupted) {
    return { status: 'navigating', navInterrupted: true };
  }
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowPrepareClick = async (tab, shadowId, { checkOcclusion = true, timeoutMs = 2_000 } = {}) => {
  if (!isShadowEngineAttached(tab)) return null;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.prepareClick(${Number(shadowId)}, ${JSON.stringify({ checkOcclusion: Boolean(checkOcclusion) })}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowScrollIntoView = async (tab, shadowId, { timeoutMs = 2_000 } = {}) => {
  if (!isShadowEngineAttached(tab)) return null;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.scrollIntoView(${Number(shadowId)}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowPrepareTextInput = async (
  tab,
  shadowId,
  { clear = false, isSecret = false, timeoutMs = 2_000 } = {}
) => {
  if (!isShadowEngineAttached(tab)) return null;
  const opts = JSON.stringify({ clear: Boolean(clear), isSecret: Boolean(isSecret) });
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.prepareTextInput(${Number(shadowId)}, ${opts}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowSelectOption = async (tab, shadowId, values, { timeoutMs = 2_000 } = {}) => {
  if (!isShadowEngineAttached(tab)) return null;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.selectOption(${Number(shadowId)}, ${JSON.stringify(values)}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowFillBatch = async (tab, ops, { timeoutMs = 5_000 } = {}) => {
  if (!isShadowEngineAttached(tab)) return null;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.fillBatch(${JSON.stringify(ops)}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowRenderOverlays = async (
  tab,
  { overlayId, annotateEntries = [], secretTaintedSids = [], extraAnnotateBoxes = [], timeoutMs = 2_500 } = {}
) => {
  if (!isShadowEngineAttached(tab)) return null;
  const payload = JSON.stringify({
    overlayId,
    annotateEntries,
    secretTaintedSids,
    extraAnnotateBoxes,
  });
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.renderOverlays(${payload}) : null`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  if (!res.ok || !res.value || typeof res.value !== 'object') return null;
  return res.value;
};

export const shadowRemoveOverlay = async (tab, overlayId, { timeoutMs = 2_000 } = {}) => {
  if (!overlayId || !isShadowEngineAttached(tab)) return false;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.removeOverlay(${JSON.stringify(overlayId)}) : false`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  return Boolean(res.ok && res.value);
};

export const shadowMarkSecretTainted = async (tab, shadowId, { timeoutMs = 1_500 } = {}) => {
  if (!isShadowEngineAttached(tab)) return false;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.markSecretTainted(${Number(shadowId)}) : false`,
    { returnByValue: true, timeoutMs, retryOnce: false, autoAttach: false }
  );
  return Boolean(res.ok && res.value);
};

/**
 * Resolves a Shadow Engine element ID to a CDP RemoteObject `objectId` in the
 * isolated world. Caller is responsible for calling `Runtime.releaseObject` when done.
 */
export const resolveShadowObjectId = async (tab, shadowId, { timeoutMs = 2_000 } = {}) => {
  if (!isShadowEngineAttached(tab)) return null;
  const res = await evalInShadowWorld(
    tab,
    `globalThis.__durangoShadow ? globalThis.__durangoShadow.getElement(${Number(shadowId)}) : null`,
    { returnByValue: false, timeoutMs, retryOnce: false, autoAttach: false }
  );
  const remote = res.ok ? res.result : null;
  if (!remote?.objectId || remote.subtype === 'null' || remote.type === 'undefined') return null;
  return { objectId: remote.objectId, contextId: tab.shadowWorld?.contextId };
};

/**
 * On-demand CDP backendNodeId resolution for a Shadow Engine element ID (e.g.
 * for `DOM.setFileInputFiles` in `browser_upload` or CDP fallback paths).
 */
export const resolveShadowBackendNodeId = async (tab, shadowId, { timeoutMs = 2_000 } = {}) => {
  const resolved = await resolveShadowObjectId(tab, shadowId, { timeoutMs });
  if (!resolved?.objectId) return null;
  try {
    const described = await tab.cdp.send('DOM.describeNode', { objectId: resolved.objectId }, timeoutMs);
    return typeof described?.node?.backendNodeId === 'number' ? described.node.backendNodeId : null;
  } catch {
    return null;
  } finally {
    await tab.cdp.send('Runtime.releaseObject', { objectId: resolved.objectId }, 1_000).catch(() => {});
  }
};
