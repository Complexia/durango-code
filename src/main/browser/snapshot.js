// Turns Chromium accessibility trees (CDP Accessibility.getFullAXTree) into the
// compact text outline the browser_snapshot tool returns. Pure: no Electron,
// so the format is unit-tested against fixtures.
//
//   Tab t2 · https://example.com/login · "Sign in"
//   - heading "Sign in" [level=1] [ref=e1]
//   - textbox "Email" [ref=e2] [focused]
//   - button "Continue" [ref=e3]

import { createHash } from 'node:crypto';

export const SNAPSHOT_DEFAULT_MAX_CHARS = 20_000;
export const SNAPSHOT_MIN_MAX_CHARS = 400;
export const SNAPSHOT_MAX_MAX_CHARS = 60_000;
const NAME_MAX = 200;
const TEXT_MAX = 400;
const PLAIN_TEXT_MAX = 8_000;

const TEXT_ROLES = new Set(['StaticText', 'text']);
const SKIPPED_ROLES = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);
// Structural wrappers that only matter when they carry a name.
const TRANSPARENT_ROLES = new Set([
  'generic',
  'none',
  'presentation',
  'GenericContainer',
  'Section',
  'section',
  'paragraph',
  'div',
  'Div',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'RootWebArea',
  'WebArea',
  'Canvas',
  'superscript',
  'subscript',
  'strong',
  'emphasis',
  'mark',
  'time',
  'Abbr',
  'code',
  'label',
  'LabelText',
]);
// Document roots: the header already names the page.
const DOCUMENT_ROLES = new Set(['RootWebArea', 'WebArea']);
const BOOLEAN_PROPS = ['focused', 'disabled', 'required', 'selected', 'readonly', 'modal', 'multiselectable'];
const INVISIBLE_CHARS_RE = /[\u200B-\u200D\uFEFF\u00AD\u2060]/g;

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'dialog',
  'alertdialog',
  'heading',
  'input',
  'select',
  'textarea',
]);

const CONTEXT_ROLES = new Set([
  'dialog',
  'alertdialog',
  'navigation',
  'main',
  'form',
  'region',
  'tablist',
  'toolbar',
  'menu',
  'menubar',
  'listbox',
  'table',
  'list',
  'iframe',
  'article',
  'banner',
  'complementary',
  'sectionheader',
]);

const INTERACTIVE_TEXT_PARENT_ROLES = new Set(['dialog', 'alertdialog', 'heading']);

const EMPTY_STRUCTURAL_ROLES = new Set(['table', 'row', 'rowgroup', 'cell', 'gridcell']);
const CELL_ROLES = new Set(['cell', 'gridcell']);

const SENSITIVE_QUERY_KEY_RE =
  /^(?:code|token|state|sig|signature|key|apikey|secret|auth|authorization|bearer|cookie|cookies|jwt|session|nonce|password|passwd|pwd|credentials?|oauth[_-].+|(?:[a-z0-9_-]+[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|csrf[_-]?token|xsrf[_-]?token|session[_-]?id|secret(?:[_-]?key)?|private[_-]?key|password|passwd|pwd|passphrase|credentials?|bearer|jwt|token|signature))$/i;
const OPAQUE_TOKEN_VALUE_RE = /^[A-Za-z0-9._~+/=-]{60,}$/;

export const clampSnapshotMaxChars = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return SNAPSHOT_DEFAULT_MAX_CHARS;
  return Math.min(SNAPSHOT_MAX_MAX_CHARS, Math.max(SNAPSHOT_MIN_MAX_CHARS, Math.round(number)));
};

export const clean = (value, max = NAME_MAX) => {
  const text = String(value ?? '')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export const sanitizeUrl = (url) => {
  const cleaned = String(url ?? '')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return cleaned || 'about:blank';
};

const mergeText = (items) => {
  const merged = [];
  for (const item of items) {
    const last = merged[merged.length - 1];
    if (item.text !== undefined && last?.text !== undefined) {
      last.text = clean(`${last.text} ${item.text}`, PLAIN_TEXT_MAX);
    } else {
      merged.push(item.text !== undefined ? { text: item.text } : item);
    }
  }
  return merged;
};

const formatOptionsPreview = (options, totalCount = null) => {
  if (!Array.isArray(options) || options.length === 0) return '';
  const cleaned = [];
  const seen = new Set();
  for (const raw of options) {
    const item = clean(raw, 48);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    cleaned.push(item);
  }
  if (cleaned.length === 0) return '';
  const maxShown = 4;
  const shown = cleaned.slice(0, maxShown);
  const total = typeof totalCount === 'number' && totalCount > cleaned.length ? totalCount : cleaned.length;
  const remaining = Math.max(0, total - shown.length);
  const preview = remaining > 0 ? `${shown.join(', ')}, … (+${remaining})` : shown.join(', ');
  return clean(preview, NAME_MAX);
};

const describeShadowProps = (propsObj, rawValue, masked, { includeOptionsPreview = false } = {}) => {
  const parts = [];
  if (propsObj && typeof propsObj === 'object') {
    if (propsObj.level !== undefined && propsObj.level !== null) parts.push(`[level=${propsObj.level}]`);
    const checked = propsObj.checked;
    if (checked === 'true' || checked === true) parts.push('[checked]');
    else if (checked === 'mixed') parts.push('[checked=mixed]');
    const pressed = propsObj.pressed;
    if (pressed === 'true' || pressed === true) parts.push('[pressed]');
    const expanded = propsObj.expanded;
    if (expanded === true || expanded === 'true') parts.push('[expanded]');
    else if (expanded === false || expanded === 'false') parts.push('[collapsed]');
    for (const name of BOOLEAN_PROPS) {
      const value = propsObj[name];
      if (value === true || value === 'true') parts.push(`[${name}]`);
    }
    if (typeof propsObj.placeholder === 'string' && propsObj.placeholder) {
      const ph = clean(propsObj.placeholder, NAME_MAX);
      if (ph) parts.push(`[placeholder=${JSON.stringify(ph)}]`);
    }
  }
  if (rawValue !== undefined && rawValue !== null && rawValue !== '') {
    const value = masked ? '••••••' : clean(rawValue, NAME_MAX);
    if (value) parts.push(`[value=${JSON.stringify(value)}]`);
  }
  if (!masked && propsObj && typeof propsObj === 'object' && typeof propsObj.optionValue === 'string' && propsObj.optionValue) {
    const optVal = clean(propsObj.optionValue, NAME_MAX);
    const dispVal = rawValue !== undefined && rawValue !== null ? clean(rawValue, NAME_MAX) : '';
    if (optVal && optVal !== dispVal) {
      parts.push(`[option_value=${JSON.stringify(optVal)}]`);
    }
  }
  if (!masked && includeOptionsPreview && propsObj && typeof propsObj === 'object' && Array.isArray(propsObj.options) && propsObj.options.length > 0) {
    const preview = formatOptionsPreview(propsObj.options, propsObj.optionCount);
    if (preview) parts.push(`[options=${JSON.stringify(preview)}]`);
  }
  return parts;
};

const propertyMap = (node) => {
  const map = new Map();
  for (const property of node.properties ?? []) {
    if (property && typeof property.name === 'string') map.set(property.name, property.value?.value);
  }
  return map;
};

const describeProps = (node, props, masked) => {
  const parts = [];
  if (props.has('level')) parts.push(`[level=${props.get('level')}]`);
  const checked = props.get('checked');
  if (checked === 'true' || checked === true) parts.push('[checked]');
  else if (checked === 'mixed') parts.push('[checked=mixed]');
  const pressed = props.get('pressed');
  if (pressed === 'true' || pressed === true) parts.push('[pressed]');
  const expanded = props.get('expanded');
  if (expanded === true || expanded === 'true') parts.push('[expanded]');
  else if (expanded === false || expanded === 'false') parts.push('[collapsed]');
  for (const name of BOOLEAN_PROPS) {
    const value = props.get(name);
    if (value === true || value === 'true') parts.push(`[${name}]`);
  }
  const placeholder = props.get('placeholder');
  if (typeof placeholder === 'string' && placeholder) {
    const ph = clean(placeholder, NAME_MAX);
    if (ph) parts.push(`[placeholder=${JSON.stringify(ph)}]`);
  }
  const rawValue = node.value?.value;
  if (rawValue !== undefined && rawValue !== null && rawValue !== '') {
    const value = masked ? '••••••' : clean(rawValue, NAME_MAX);
    if (value) parts.push(`[value=${JSON.stringify(value)}]`);
  }
  return parts;
};

/**
 * Parses a snapshot/action query string into OR-clauses of AND-tokens.
 * `|` separates alternative clauses (OR); whitespace within a clause requires all tokens (AND).
 * Examples:
 * - "Population|Elevation" -> [["population"], ["elevation"]]
 * - "population 2020 | elevation ft" -> [["population", "2020"], ["elevation", "ft"]]
 */
export const parseQueryClauses = (queryRaw) => {
  if (typeof queryRaw !== 'string' || !queryRaw.trim()) return [];
  return queryRaw
    .split('|')
    .map((clause) => clause.trim().toLowerCase().split(/\s+/).filter(Boolean))
    .filter((tokens) => tokens.length > 0);
};

export const matchesQueryClauses = (haystack, clauses) => {
  if (!clauses || clauses.length === 0) return true;
  const lower = String(haystack ?? '').toLowerCase();
  return clauses.some((tokens) => tokens.every((token) => lower.includes(token)));
};

const searchableItem = (item) =>
  item.text !== undefined ? `text ${item.text}` : `${item.role} ${item.name} ${item.props.join(' ')}`;

// A row label and the control it describes are frequently in different cells.
// Match across those cells, but don't promote a nested table/list's hits to
// every ancestor. The unfiltered tree still owns ref allocation and targeting.
const isRecord = (item) => item.role === 'row' || item.role === 'listitem';
const recordMatchesQuery = (record, clauses) => {
  const parts = [searchableItem(record)];
  const visit = (item) => {
    if (isRecord(item)) return;
    parts.push(searchableItem(item));
    item.children?.forEach(visit);
  };
  record.children.forEach(visit);
  return matchesQueryClauses(parts.join(' '), clauses);
};

const markQueryMatched = (item) =>
  item.text !== undefined
    ? { ...item, queryMatched: true }
    : { ...item, queryMatched: true, children: item.children.map(markQueryMatched) };

const filterByQuery = (items, clauses) => {
  const out = [];
  for (const item of items) {
    if (isRecord(item) ? recordMatchesQuery(item, clauses) : matchesQueryClauses(searchableItem(item), clauses)) {
      out.push(markQueryMatched(item));
      continue;
    }
    if (item.children?.length) {
      const matchedChildren = filterByQuery(item.children, clauses);
      if (matchedChildren.length > 0) {
        out.push({ ...item, children: matchedChildren });
      }
    }
  }
  return out;
};

const filterInteractive = (items, parentRole = null) => {
  const out = [];
  for (const item of items) {
    if (item.text !== undefined) {
      if (parentRole && INTERACTIVE_TEXT_PARENT_ROLES.has(parentRole)) {
        out.push(item);
      }
      continue;
    }
    const roleLower = String(item.role || '').toLowerCase();
    const isInteractive = INTERACTIVE_ROLES.has(roleLower);
    const isContext = CONTEXT_ROLES.has(roleLower);
    const nextParentRole = isInteractive ? roleLower : null;
    const filteredChildren = filterInteractive(item.children ?? [], nextParentRole);
    if (isInteractive) {
      out.push({ ...item, children: filteredChildren });
    } else if (isContext) {
      if (filteredChildren.length > 0) {
        out.push({ ...item, children: filteredChildren });
      }
    } else if (filteredChildren.length > 0) {
      out.push(...filteredChildren);
    }
  }
  return out;
};

/**
 * @param {object} input
 * @param {string} input.tabId
 * @param {string} input.url
 * @param {string} input.title
 * @param {Array} input.nodes            AX nodes of the main frame
 * @param {Map<number, Array>} [input.frames]  child-frame AX nodes keyed by the owner <iframe>'s backendDOMNodeId
 * @param {Set<number>} [input.maskedNodeIds]   backendDOMNodeIds whose values must not be shown (password fields)
 * @param {(backendNodeId: number) => string} input.allocateRef
 * @param {string} [input.cursor]     continuation from a truncated snapshot
 * @param {number} [input.maxChars]
 * @param {string[]} [input.notes]       extra lines under the header (e.g. an open dialog)
 * @param {boolean} [input.interactiveOnly] keep only interactive controls and their ancestor context containers
 * @param {string} [input.query]         case-insensitive multi-token search filter
 * @returns {{ text: string, refCount: number, lineCount: number, truncatedLines: number, url: string, title: string, lines: string[], header: string[] }}
 */
export const buildSnapshot = ({
  tabId,
  url,
  title,
  nodes,
  frames = new Map(),
  extraFrames = [],
  maskedNodeIds = new Set(),
  allocateRef,
  semanticContext,
  cursor,
  maxChars = SNAPSHOT_DEFAULT_MAX_CHARS,
  maxLines = null,
  notes = [],
  interactiveOnly = false,
  query = '',
  mode = 'outline',
}) => {
  let refCount = 0;

  const buildTree = (
    treeNodes,
    sessionId = null,
    frameMasked = maskedNodeIds,
    { allowRefs = true, childFramesMap = frames } = {}
  ) => {
    const byId = new Map();
    for (const node of treeNodes ?? []) byId.set(String(node.nodeId), node);
    const roots = (treeNodes ?? []).filter((node) => !node.parentId || !byId.has(String(node.parentId)));
    const visited = new Set();

    // Returns a list of items: { text } or { role, name, ref, props, children }.
    const visit = (node) => {
      if (!node || visited.has(node.nodeId)) return [];
      visited.add(node.nodeId);
      const childItems = () => {
        const items = [];
        for (const childId of node.childIds ?? []) items.push(...visit(byId.get(String(childId))));
        // A child frame's tree (same-process or OOPIF) comes separately;
        // graft it under its <iframe> unless the main tree already inlined it.
        if ((node.role?.value === 'Iframe' || node.role?.value === 'iframe') && items.length === 0) {
          const entry = childFramesMap?.get(node.backendDOMNodeId);
          if (Array.isArray(entry)) {
            items.push(...buildTree(entry, sessionId, frameMasked, { allowRefs, childFramesMap }));
          } else if (entry && Array.isArray(entry.nodes)) {
            items.push(
              ...buildTree(entry.nodes, entry.sessionId ?? sessionId, entry.maskedNodeIds ?? frameMasked, {
                allowRefs: allowRefs && entry.allowRefs !== false,
                childFramesMap: entry.frames ?? null,
              })
            );
          }
        }
        return mergeText(items);
      };
      const role = String(node.role?.value ?? '');
      if (SKIPPED_ROLES.has(role)) return [];
      if (node.ignored) return childItems();
      const name = clean(node.name?.value);
      if (TEXT_ROLES.has(role)) {
        const text = clean(node.name?.value, PLAIN_TEXT_MAX);
        return text ? [{ text }] : [];
      }
      if (DOCUMENT_ROLES.has(role)) return childItems();
      const props = propertyMap(node);
      const masked = frameMasked.has(node.backendDOMNodeId);
      const propParts = describeProps(node, props, masked);
      if (TRANSPARENT_ROLES.has(role) && !name && propParts.length === 0) return childItems();
      const collectAxOptionNames = (axNode) => {
        const r = String(axNode?.role?.value ?? '').toLowerCase();
        if (r !== 'combobox' && r !== 'listbox' && r !== 'select') return [];
        const out = [];
        const seen = new Set();
        const walkOpt = (cur, depth) => {
          if (!cur || depth > 3 || out.length >= 12) return;
          for (const cid of cur.childIds ?? []) {
            const child = byId.get(String(cid));
            if (!child) continue;
            const cr = String(child.role?.value ?? '').toLowerCase();
            if (cr === 'option' || cr === 'menulistoption') {
              const label = clean(child.name?.value, 60);
              if (label && !seen.has(label)) {
                seen.add(label);
                out.push(label);
              }
            } else {
              walkOpt(child, depth + 1);
            }
          }
        };
        walkOpt(axNode, 0);
        return out;
      };

      // Refs in document order: allocate before visiting the children.
      const refPlaceholder = typeof props.get('placeholder') === 'string' ? clean(props.get('placeholder'), NAME_MAX) : '';
      const refValue =
        !masked && node.value?.value !== undefined && node.value?.value !== null
          ? clean(node.value.value, NAME_MAX)
          : '';
      const axOptions = !masked ? collectAxOptionNames(node) : [];
      const axHidden =
        props.get('hidden') === true ||
        props.get('invisible') === true ||
        node.visibleBox === false;
      const ref =
        allowRefs && typeof node.backendDOMNodeId === 'number' && allocateRef
          ? allocateRef(node.backendDOMNodeId, {
              ...(sessionId ? { sessionId } : {}),
              role: role || 'unknown',
              name,
              ...(refPlaceholder ? { placeholder: refPlaceholder } : {}),
              ...(refValue ? { value: refValue } : {}),
              ...(axOptions.length > 0 ? { options: axOptions } : {}),
              disabled: props.get('disabled') === true || props.get('disabled') === 'true',
              checked: props.get('checked'),
              masked,
              ...(axHidden ? { visibleBox: false } : {}),
            })
          : null;
      if (ref) refCount += 1;
      let children = childItems();
      if (!name && axOptions.length > 0 && children.length === 0) {
        const preview = formatOptionsPreview(axOptions);
        if (preview) propParts.push(`[options=${JSON.stringify(preview)}]`);
      }
      const roleLower = (role || 'unknown').toLowerCase();
      let finalName = name;
      // Compact data-table cells: promote single plain-text children into the cell name,
      // clear redundant composite cell names when child elements already render the content,
      // and drop empty unnamed structural table/row/cell wrappers.
      if (CELL_ROLES.has(roleLower)) {
        if (!finalName && children.length > 0 && children.every((item) => item.text !== undefined)) {
          const joined = clean(children.map((item) => item.text).join(' '), NAME_MAX);
          if (joined) {
            finalName = joined;
            children = [];
          }
        } else if (finalName && children.some((item) => item.text === undefined)) {
          finalName = '';
        }
      }
      // A control's text children usually repeat its name: drop them.
      if (finalName && children.length > 0 && children.every((item) => item.text !== undefined)) {
        const joined = clean(children.map((item) => item.text).join(' '), TEXT_MAX);
        if (joined === finalName || finalName.includes(joined) || joined.includes(finalName)) children = [];
      }
      if (EMPTY_STRUCTURAL_ROLES.has(roleLower) && !finalName && propParts.length === 0 && children.length === 0) {
        return [];
      }
      return [{ role: role || 'unknown', name: finalName, ref, props: propParts, children }];
    };

    const items = [];
    for (const root of roots) items.push(...visit(root));
    return mergeText(items);
  };

  // Build the full tree first so refs are allocated in consistent document order
  // and stay registered even when the serialized output is filtered.
  const allItems = [...buildTree(nodes)];
  for (const extra of extraFrames ?? []) {
    if (!extra || !Array.isArray(extra.nodes) || extra.nodes.length === 0) continue;
    const children = buildTree(extra.nodes, extra.sessionId ?? null, extra.maskedNodeIds ?? new Set(), {
      allowRefs: extra.allowRefs === true,
      childFramesMap: extra.frames ?? null,
    });
    if (children.length === 0) continue;
    allItems.push({ role: 'Iframe', name: clean(extra.url || ''), ref: null, props: [], children });
  }

  if (mode === 'text') {
    const bodyText = extractReadableTextFromItems(allItems);
    return formatReadableTextSnapshot({
      tabId,
      url,
      title,
      bodyText,
      notes,
      cursor,
      maxChars,
      maxLines,
      query,
    });
  }

  if (semanticContext) semanticContext.items = allItems;
  return formatSnapshotItems({
    tabId,
    url,
    title,
    allItems,
    refCount,
    cursor,
    maxChars,
    notes,
    interactiveOnly,
    query,
  });
};

/**
 * Formats a structured tree produced by the Shadow Engine (`__durangoShadow.snapshot()`)
 * through the exact same filtering, header/notes formatting, URL sanitization,
 * plain-text budget, truncation, and ref allocation rules as CDP `buildSnapshot`.
 */
export const buildSnapshotFromShadowTree = ({
  tabId,
  url,
  title,
  tree = [],
  allocateRef,
  semanticContext,
  cursor,
  maxChars = SNAPSHOT_DEFAULT_MAX_CHARS,
  maxLines = null,
  notes = [],
  interactiveOnly = false,
  query = '',
  mode = 'outline',
}) => {
  let refCount = 0;

  const visitList = (nodes) => {
    const items = [];
    for (const node of nodes ?? []) {
      if (!node || typeof node !== 'object') continue;
      if (node.t !== undefined || node.text !== undefined) {
        const text = clean(node.t ?? node.text, PLAIN_TEXT_MAX);
        if (text) items.push({ text });
        continue;
      }
      const role = String(node.r ?? node.role ?? '');
      if (SKIPPED_ROLES.has(role)) continue;
      if (DOCUMENT_ROLES.has(role)) {
        items.push(...visitList(node.c ?? node.children));
        continue;
      }
      const name = clean(node.n ?? node.name);
      const masked = Boolean(node.m ?? node.masked);
      const nodeProps = node.p ?? node.props;
      const rawNodeVal = node.v ?? node.value;
      const propParts = describeShadowProps(nodeProps, rawNodeVal, masked, { includeOptionsPreview: !name });
      if (TRANSPARENT_ROLES.has(role) && !name && propParts.length === 0) {
        items.push(...visitList(node.c ?? node.children));
        continue;
      }
      const shadowId = typeof node.id === 'number' ? node.id : typeof node.sid === 'number' ? node.sid : undefined;
      const rawPlaceholder = nodeProps?.placeholder;
      const refPlaceholder = typeof rawPlaceholder === 'string' ? clean(rawPlaceholder, NAME_MAX) : '';
      const refValue = !masked && rawNodeVal !== undefined && rawNodeVal !== null ? clean(rawNodeVal, NAME_MAX) : '';
      const refOptions = [];
      if (!masked && nodeProps && typeof nodeProps === 'object') {
        if (Array.isArray(nodeProps.options)) {
          for (const opt of nodeProps.options) {
            const c = clean(opt, 60);
            if (c) refOptions.push(c);
          }
        }
        if (Array.isArray(nodeProps.optionValues)) {
          for (const optVal of nodeProps.optionValues) {
            const c = clean(optVal, 60);
            if (c && !refOptions.includes(c)) refOptions.push(c);
          }
        }
      }
      const visibleBox = node.vb === false || node.visibleBox === false ? false : true;
      const ref =
        shadowId !== undefined && allocateRef
          ? allocateRef(null, {
              shadowId,
              role: role || 'unknown',
              name,
              ...(refPlaceholder ? { placeholder: refPlaceholder } : {}),
              ...(refValue ? { value: refValue } : {}),
              ...(refOptions.length > 0 ? { options: refOptions } : {}),
              disabled: nodeProps?.disabled === true,
              checked: nodeProps?.checked,
              masked,
              visibleBox,
            })
          : null;
      if (ref) refCount += 1;
      let children = visitList(node.c ?? node.children);
      const roleLower = (role || 'unknown').toLowerCase();
      let finalName = name;
      if (CELL_ROLES.has(roleLower)) {
        if (!finalName && children.length > 0 && children.every((item) => item.text !== undefined)) {
          const joined = clean(children.map((item) => item.text).join(' '), NAME_MAX);
          if (joined) {
            finalName = joined;
            children = [];
          }
        } else if (finalName && children.some((item) => item.text === undefined)) {
          finalName = '';
        }
      }
      if (finalName && children.length > 0 && children.every((item) => item.text !== undefined)) {
        const joined = clean(children.map((item) => item.text).join(' '), TEXT_MAX);
        if (joined === finalName || finalName.includes(joined) || joined.includes(finalName)) children = [];
      }
      if (EMPTY_STRUCTURAL_ROLES.has(roleLower) && !finalName && propParts.length === 0 && children.length === 0) {
        continue;
      }
      items.push({ role: role || 'unknown', name: finalName, ref, props: propParts, children });
    }
    return mergeText(items);
  };

  const allItems = visitList(tree);
  if (mode === 'text') {
    const bodyText = extractReadableTextFromItems(allItems);
    return formatReadableTextSnapshot({
      tabId,
      url,
      title,
      bodyText,
      notes,
      cursor,
      maxChars,
      maxLines,
      query,
    });
  }
  if (semanticContext) semanticContext.items = allItems;
  return formatSnapshotItems({
    tabId,
    url,
    title,
    allItems,
    refCount,
    cursor,
    maxChars,
    notes,
    interactiveOnly,
    query,
  });
};

export const buildReadableTextFromAXTree = ({
  tabId,
  url,
  title,
  nodes,
  frames = new Map(),
  extraFrames = [],
  maskedNodeIds = new Set(),
  cursor,
  maxChars = SNAPSHOT_DEFAULT_MAX_CHARS,
  maxLines = null,
  notes = [],
  query = '',
}) =>
  buildSnapshot({
    tabId,
    url,
    title,
    nodes,
    frames,
    extraFrames,
    maskedNodeIds,
    allocateRef: null,
    cursor,
    maxChars,
    maxLines,
    notes,
    interactiveOnly: false,
    query,
    mode: 'text',
  });

const formatTabHeaderLine = (tabId, resolvedUrl, cleanTitle, suffix = '') =>
  `Tab ${tabId} · ${resolvedUrl}${cleanTitle ? ` · ${JSON.stringify(cleanTitle)}` : ''}${suffix}`;

// On repeated simple rows, inline static values in order and leave controls
// on their own lines (one actionable ref per line for consumers). A focused
// query returning a few rows still exposes the individual cell refs.
const compactRow = (row) => {
  if (row.children.length < 2) return null;
  const cells = [];
  for (const cell of row.children) {
    if (!CELL_ROLES.has(cell.role) || cell.props.length) return null;
    if (cell.children.length) {
      if (cell !== row.children.at(-1) || cell.name || !cells.length) return null;
      return { cells, children: cell.children };
    }
    cells.push(cell.name);
  }
  return { cells, children: [] };
};

const serializeSnapshotItems = (items) => {
  let elementCount = 0;
  let interactiveCount = 0;
  let textNodeCount = 0;
  const countStats = (list) => {
    for (const item of list) {
      if (item.text !== undefined) {
        textNodeCount += 1;
      } else {
        elementCount += 1;
        if (INTERACTIVE_ROLES.has(String(item.role || '').toLowerCase())) {
          interactiveCount += 1;
        }
        if (item.children?.length) countStats(item.children);
      }
    }
  };
  countStats(items);
  const isMostlyPlainText = interactiveCount === 0 && elementCount <= 4 && textNodeCount > 0;
  // Vary the page size, never the underlying lines a cursor refers to.
  const textLimit = isMostlyPlainText ? PLAIN_TEXT_MAX : TEXT_MAX;

  const lines = [];
  const serialize = (list, depth) => {
    const indent = '  '.repeat(depth);
    const manyRows = list.length >= 8 && list.some((item) => item.role === 'row');
    for (const item of list) {
      if (item.text !== undefined) {
        const rendered = item.text.length > textLimit ? `${item.text.slice(0, textLimit - 1)}…` : item.text;
        lines.push(`${indent}- text ${JSON.stringify(rendered)}`);
        continue;
      }
      const parts = [`${indent}- ${item.role}`];
      if (item.name) parts.push(JSON.stringify(item.name));
      if (item.ref) parts.push(`[ref=${item.ref}]`);
      parts.push(...item.props);
      const compact = manyRows && item.role === 'row' ? compactRow(item) : null;
      if (compact) parts.push(`[cells=${JSON.stringify(compact.cells)}]`);
      lines.push(parts.join(' '));
      serialize(compact?.children ?? item.children, depth + 1);
    }
  };
  serialize(items, 0);
  return { lines };
};

// Stateless, content-bound cursors. Only hash truncated or resumed output.
// Re-read the live page on each call; never replay old refs across navigation.
const snapshotPage = ({ lines, scope, cursor, available, lineCap = Infinity }) => {
  // Only fingerprint the prefix already returned. A first-page text read
  // can stop walking the DOM at its normal budget, and later pages can
  // extract a larger prefix without invalidating the cursor.
  const signature = (index, column) => createHash('sha256')
    .update(JSON.stringify([scope, index, column]))
    .update(lines.slice(0, index).join('\n'))
    .update(lines[index].slice(0, column))
    .digest('hex').slice(0, 16);
  let index = 0;
  let column = 0;
  if (cursor !== undefined && cursor !== null) {
    const match = typeof cursor === 'string' && /^(\d{1,9})-(\d{1,9})-([0-9a-f]{16})$/.exec(cursor);
    if (match) {
      index = Number(match[1]);
      column = Number(match[2]);
    }
    if (!match || index >= lines.length || column > lines[index].length || match[3] !== signature(index, column)) {
      throw new Error('Snapshot cursor expired or invalid. Restart browser_snapshot without cursor and keep the same tab, mode and filters while paging.');
    }
  }
  const page = [];
  let remaining = Math.max(80, available);
  for (; index < lines.length && page.length < lineCap; index++) {
    const line = lines[index].slice(column);
    // Avoid separating the compact row label from its action at a page break.
    const next = lines[index + 1];
    if (page.length && next && line.length + 1 + next.length > remaining &&
        line.includes('[cells=') && indentDepth(next) > indentDepth(line)) break;
    if (line.length > remaining) {
      // Prefer complete lines. A single over-budget line must also make progress.
      if (!page.length) {
        if (/[\uD800-\uDBFF]/.test(line[remaining - 1])) remaining--;
        page.push(line.slice(0, remaining));
        column += remaining;
      }
      break;
    }
    page.push(line);
    column = 0;
    remaining -= line.length + 1;
  }
  return {
    page,
    remainingLines: lines.length - index,
    nextCursor: index < lines.length ? `${index}-${column}-${signature(index, column)}` : undefined,
  };
};

const formatSnapshotItems = ({
  tabId,
  url,
  title,
  allItems,
  refCount,
  cursor,
  maxChars = SNAPSHOT_DEFAULT_MAX_CHARS,
  notes = [],
  interactiveOnly = false,
  query = '',
  mode = 'outline',
}) => {
  const queryRaw = typeof query === 'string' ? query : '';
  const queryClauses = parseQueryClauses(queryRaw);
  const isFiltered = queryClauses.length > 0 || interactiveOnly === true;
  let visibleItems = allItems;
  if (queryClauses.length > 0) {
    visibleItems = filterByQuery(visibleItems, queryClauses);
  }
  if (interactiveOnly === true) {
    visibleItems = filterInteractive(visibleItems, null);
  }

  const resolvedUrl = sanitizeUrl(url);
  const cleanTitle = clean(title) || '';
  const header = [formatTabHeaderLine(tabId, resolvedUrl, cleanTitle), ...notes];
  const budget = clampSnapshotMaxChars(maxChars);
  const headerLen = header.join('\n').length;

  // Pages that are mostly plain text (e.g. raw JSON/text API responses wrapped in
  // <pre> with no interactive controls) benefit from showing far more than 400 chars
  // per text node so the caller does not need a follow-up evaluate call to read them.
  const { lines } = serializeSnapshotItems(visibleItems);

  // When returning a filtered view (query / interactive_only), also build a lightweight
  // unfiltered baseline from the same tree so a subsequent click/action can emit a compact
  // diff instead of dumping a full 20 KB page outline.
  let baselineSnapshot = null;
  if (isFiltered) {
    const full = serializeSnapshotItems(allItems);
    if (full.lines.length > 0) {
      baselineSnapshot = {
        url: resolvedUrl,
        title: cleanTitle,
        header,
        lines: full.lines,
      };
    }
  }

  if (lines.length === 0) {
    lines.push(
      queryClauses.length > 0
        ? `- (no elements matched query ${JSON.stringify(queryRaw)})`
        : '- (the page has no accessible content yet)'
    );
  }

  const { page, remainingLines: truncatedLines, nextCursor } = snapshotPage({
    lines,
    scope: [tabId, resolvedUrl, mode, queryRaw, interactiveOnly],
    cursor,
    available: budget - headerLen - 1,
  });
  const output = [...header, ...page];
  if (nextCursor) {
    output.push(`… ${truncatedLines} more lines (browser_snapshot cursor="${nextCursor}" with the same filters, or narrow query)`);
  }
  return {
    text: output.join('\n'),
    ...(nextCursor ? { nextCursor } : {}),
    refCount,
    lineCount: lines.length,
    truncatedLines,
    url: resolvedUrl,
    title: cleanTitle,
    lines,
    header,
    ...(baselineSnapshot ? { baselineSnapshot } : {}),
  };
};

const CHROME_LANDMARK_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary']);
const HEADING_LEVEL_RE = /\[level=(\d+)\]/;

/**
 * Extracts clean readable plain text from an accessibility snapshot item tree
 * (used as the CDP fallback for `browser_snapshot({ mode: "text" })` when the
 * Shadow Engine cannot run, e.g. read-only user Chrome tabs or iframes).
 */
export const extractReadableTextFromItems = (allItems = []) => {
  const renderTree = (items, { skipChrome = false } = {}) => {
    const blocks = [];
    const inlineBuf = [];
    const flushInline = () => {
      if (inlineBuf.length === 0) return;
      const line = inlineBuf.join(' ').replace(/\s+/g, ' ').trim();
      inlineBuf.length = 0;
      if (line) blocks.push(line);
    };

    const visit = (list) => {
      for (const item of list ?? []) {
        if (item.text !== undefined) {
          if (item.text) inlineBuf.push(item.text);
          continue;
        }
        const roleLower = String(item.role || '').toLowerCase();
        if (skipChrome && CHROME_LANDMARK_ROLES.has(roleLower)) continue;
        if (roleLower === 'heading') {
          flushInline();
          const levelProp = (item.props ?? []).find((p) => HEADING_LEVEL_RE.test(p));
          const level = levelProp ? Math.min(6, Math.max(1, Number(HEADING_LEVEL_RE.exec(levelProp)[1]) || 2)) : 2;
          const headingText =
            item.name ||
            (item.children ?? [])
              .map((c) => (c.text !== undefined ? c.text : c.name || ''))
              .filter(Boolean)
              .join(' ');
          if (headingText) blocks.push(`${'#'.repeat(level)} ${clean(headingText, TEXT_MAX)}`);
          continue;
        }
        if (roleLower === 'listitem') {
          flushInline();
          const sub = renderTree(item.children ?? [], { skipChrome });
          if (sub) {
            const firstLine = sub.replace(/\n+/g, ' ');
            blocks.push(`- ${firstLine}`);
          } else if (item.name) {
            blocks.push(`- ${item.name}`);
          }
          continue;
        }
        if (roleLower === 'table') {
          flushInline();
          const tableRows = [];
          const formatRow = (rowItem) => {
            const cells = [];
            for (const child of rowItem.children ?? []) {
              const childRole = String(child.role || '').toLowerCase();
              const cellText = renderTree(
                child.children?.length ? child.children : child.name ? [{ text: child.name }] : [],
                { skipChrome }
              );
              const cleanedCell = cellText ? cellText.replace(/\n+/g, ' ').trim() : '';
              if (cleanedCell) cells.push({ role: childRole, text: cleanedCell });
            }
            if (cells.length === 0) return '';
            if (cells.length === 1) return cells[0].text;
            if (
              cells.length === 2 &&
              (cells[0].role === 'rowheader' || cells[0].role === 'columnheader') &&
              (cells[1].role === 'cell' || cells[1].role === 'gridcell')
            ) {
              const label = cells[0].text;
              return `${label.endsWith(':') ? label : `${label}:`} ${cells[1].text}`;
            }
            return cells.map((c) => c.text).join(' | ');
          };
          const collectRows = (nodes) => {
            for (const n of nodes ?? []) {
              if (n.text !== undefined) continue;
              const nr = String(n.role || '').toLowerCase();
              if (nr === 'row') {
                const formatted = formatRow(n);
                if (formatted) tableRows.push(formatted);
              } else if (nr === 'rowgroup' || nr === 'generic' || nr === 'none' || nr === 'presentation') {
                collectRows(n.children);
              }
            }
          };
          collectRows(item.children ?? []);
          if (tableRows.length > 0) {
            blocks.push(tableRows.join('\n'));
          } else if (item.children?.length) {
            visit(item.children);
            flushInline();
          }
          continue;
        }
        if (roleLower === 'row') {
          flushInline();
          const cells = [];
          for (const child of item.children ?? []) {
            const childRole = String(child.role || '').toLowerCase();
            const cellText = renderTree(
              child.children?.length ? child.children : child.name ? [{ text: child.name }] : [],
              { skipChrome }
            );
            const cleanedCell = cellText ? cellText.replace(/\n+/g, ' ').trim() : '';
            if (cleanedCell) cells.push({ role: childRole, text: cleanedCell });
          }
          if (cells.length === 1) {
            blocks.push(cells[0].text);
          } else if (
            cells.length === 2 &&
            (cells[0].role === 'rowheader' || cells[0].role === 'columnheader') &&
            (cells[1].role === 'cell' || cells[1].role === 'gridcell')
          ) {
            const label = cells[0].text;
            blocks.push(`${label.endsWith(':') ? label : `${label}:`} ${cells[1].text}`);
          } else if (cells.length > 1) {
            blocks.push(cells.map((c) => c.text).join(' | '));
          }
          continue;
        }
        if (roleLower === 'link' || roleLower === 'button') {
          if (item.name) inlineBuf.push(item.name);
          else if (item.children?.length) visit(item.children);
          continue;
        }
        if (roleLower === 'textbox' || roleLower === 'searchbox' || roleLower === 'combobox' || roleLower === 'checkbox' || roleLower === 'radio' || roleLower === 'switch' || roleLower === 'slider' || roleLower === 'img') {
          continue;
        }
        if (roleLower === 'article' || roleLower === 'main' || roleLower === 'region' || roleLower === 'blockquote' || roleLower === 'dialog' || roleLower === 'alertdialog') {
          flushInline();
          if (item.children?.length) visit(item.children);
          else if (item.name) blocks.push(item.name);
          flushInline();
          continue;
        }
        if (item.children?.length) {
          visit(item.children);
        } else if (item.name) {
          inlineBuf.push(item.name);
        }
      }
    };

    visit(items);
    flushInline();
    return blocks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  };

  // Prefer main/article subtree when present and substantial.
  const findLandmarks = (items, targetRole, out = []) => {
    for (const item of items ?? []) {
      if (item.text !== undefined) continue;
      if (String(item.role || '').toLowerCase() === targetRole) {
        out.push(item);
        continue;
      }
      if (item.children?.length) findLandmarks(item.children, targetRole, out);
    }
    return out;
  };
  const mains = findLandmarks(allItems, 'main');
  if (mains.length === 1) {
    const mainText = renderTree(mains[0].children ?? [], { skipChrome: false });
    if (mainText.length >= 120) return mainText;
  }
  const articles = findLandmarks(allItems, 'article');
  if (articles.length === 1) {
    const artText = renderTree(articles[0].children ?? [], { skipChrome: false });
    if (artText.length >= 120) return artText;
  }
  const bodyNoChrome = renderTree(allItems, { skipChrome: true });
  if (bodyNoChrome.length >= 80) return bodyNoChrome;
  return renderTree(allItems, { skipChrome: false });
};

const isLikelySectionOrHeaderLine = (line) => {
  const t = String(line ?? '').trim();
  if (!t || t.length > 120) return false;
  if (/^#{1,6}\s/.test(t)) return true;
  if (t.endsWith(':')) return true;
  if (t.length <= 80 && !t.includes(' | ') && !/:\s+\S/.test(t) && !/[.!?]$/.test(t)) return true;
  return false;
};

const isStructuredSubRowLine = (line) => {
  const t = String(line ?? '').trim();
  if (!t || /^#{1,6}\s/.test(t)) return false;
  return /^[•·▪◦–—*-]\s/.test(t) || /:\s+\S/.test(t) || t.includes(' | ');
};

const PROSE_EXCERPT_THRESHOLD = 260;
const PROSE_SENTENCE_MAX_CHARS = 320;
const PROSE_BLOCK_MAX_CHARS = 420;
const PROSE_ABBREV_RE =
  /(?:^|[\s(["'])(?:e\.g|i\.e|dr|mr|mrs|ms|prof|st|no|vs|lit|etc|ca|al|approx|inc|ltd|co|fig|vol|pp|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|[a-z])\.$/i;

const isStructuredProseExempt = (block) => {
  const t = String(block ?? '').trim();
  if (!t) return true;
  if (/^#{1,6}\s/.test(t)) return true;
  if (/^[•·▪◦–—*-]\s/.test(t)) return true;
  if (t.includes(' | ')) return true;
  const lines = t.split('\n');
  if (lines.length > 1 && lines.some((l) => isStructuredSubRowLine(l))) return true;
  return false;
};

const splitProseSentences = (text) => {
  const src = String(text ?? '').trim();
  if (!src) return [];
  const sentences = [];
  const boundaryRe = /([.!?](?:["')\u201D\u2019\]]+)?(?:\s*\[\s*[0-9a-zA-Z]{1,4}\s*\])*)\s+(?=[A-Z0-9"'(\u201C\u2018\u00C0-\u024F])/g;
  let start = 0;
  let match;
  while ((match = boundaryRe.exec(src)) !== null) {
    const endOfSentence = match.index + match[1].length;
    const prefix = src.slice(start, match.index + 1);
    if (match[1][0] === '.' && PROSE_ABBREV_RE.test(prefix)) {
      continue;
    }
    const piece = src.slice(start, endOfSentence).trim();
    if (piece) sentences.push(piece);
    start = match.index + match[0].length;
  }
  const tail = src.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
};

const excerptWindowAroundMatch = (text, queryClauses, maxLen = PROSE_SENTENCE_MAX_CHARS) => {
  const src = String(text ?? '').trim();
  if (src.length <= maxLen) return src;
  const lower = src.toLowerCase();
  let hitPos = -1;
  for (const tokens of queryClauses ?? []) {
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx !== -1 && (hitPos === -1 || idx < hitPos)) {
        hitPos = idx;
      }
    }
  }
  if (hitPos === -1) {
    const cut = src.slice(0, maxLen - 2).replace(/\s+\S*$/, '').trimEnd();
    return `${cut || src.slice(0, maxLen - 2)} …`;
  }
  const lead = Math.min(120, Math.floor(maxLen * 0.35));
  let start = Math.max(0, hitPos - lead);
  let end = Math.min(src.length, start + maxLen);
  if (end === src.length) {
    start = Math.max(0, end - maxLen);
  }
  if (start > 0) {
    const nextSpace = src.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace < hitPos) start = nextSpace + 1;
  }
  if (end < src.length) {
    const prevSpace = src.lastIndexOf(' ', end);
    if (prevSpace > hitPos + 10) end = prevSpace;
  }
  const core = src.slice(start, end).trim();
  return `${start > 0 ? '… ' : ''}${core}${end < src.length ? ' …' : ''}`;
};

const excerptProseBlock = (block, queryClauses) => {
  const src = String(block ?? '').trim();
  if (src.length <= PROSE_EXCERPT_THRESHOLD || isStructuredProseExempt(src)) return src;
  const sentences = splitProseSentences(src);
  if (sentences.length <= 1) {
    return excerptWindowAroundMatch(src, queryClauses, PROSE_BLOCK_MAX_CHARS);
  }

  let matchedIndices = [];
  for (let i = 0; i < sentences.length; i += 1) {
    if (matchesQueryClauses(sentences[i], queryClauses)) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) {
    // AND tokens of a satisfied clause spanned multiple sentences: keep sentences containing those tokens.
    const satisfiedClause = (queryClauses ?? []).find((tokens) => {
      const lower = src.toLowerCase();
      return tokens.every((t) => lower.includes(t));
    });
    if (satisfiedClause) {
      for (let i = 0; i < sentences.length; i += 1) {
        const lower = sentences[i].toLowerCase();
        if (satisfiedClause.some((t) => lower.includes(t))) {
          matchedIndices.push(i);
          if (matchedIndices.length >= 2) break;
        }
      }
    }
  }

  if (matchedIndices.length === 0) {
    return excerptWindowAroundMatch(src, queryClauses, PROSE_BLOCK_MAX_CHARS);
  }

  const parts = [];
  let totalLen = 0;
  let lastIncluded = -1;
  let clippedTail = false;
  for (let k = 0; k < matchedIndices.length; k += 1) {
    const idx = matchedIndices[k];
    const trimmed = excerptWindowAroundMatch(sentences[idx], queryClauses, PROSE_SENTENCE_MAX_CHARS);
    const sep = parts.length === 0 ? (idx > 0 ? '… ' : '') : idx === lastIncluded + 1 ? ' ' : ' … ';
    if (parts.length > 0 && totalLen + sep.length + trimmed.length > PROSE_BLOCK_MAX_CHARS) {
      clippedTail = true;
      break;
    }
    parts.push(`${sep}${trimmed}`);
    totalLen += sep.length + trimmed.length;
    lastIncluded = idx;
  }
  const hasTrailingOmitted = clippedTail || (lastIncluded !== -1 && lastIncluded < sentences.length - 1);
  let out = parts.join('');
  if (hasTrailingOmitted && !out.endsWith('…')) {
    out = `${out} …`;
  }
  return out;
};

const filterReadableTextByQuery = (text, queryClauses) => {
  const blocks = text.split(/\n{2,}/);
  const includedBlocks = new Map(); // blockIndex -> string
  const maxContextLines = 5;

  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx];
    const lines = block.split('\n');

    // Multi-line structured block (table, infobox, or list separated by single newlines):
    // filter line-by-line while keeping matched header rows attached to their value/sub-rows.
    if (lines.length > 4) {
      const keepLineIndices = new Set();
      let matchedAny = false;
      for (let i = 0; i < lines.length; i += 1) {
        if (!matchesQueryClauses(lines[i], queryClauses)) continue;
        matchedAny = true;
        keepLineIndices.add(i);
        if (isLikelySectionOrHeaderLine(lines[i]) && i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          if (!/^#{1,6}\s/.test(nextLine.trim())) {
            keepLineIndices.add(i + 1);
            if (isStructuredSubRowLine(nextLine)) {
              for (let j = i + 2; j < lines.length && j <= i + maxContextLines; j += 1) {
                if (!isStructuredSubRowLine(lines[j])) break;
                keepLineIndices.add(j);
              }
            }
          }
        }
      }
      if (matchedAny) {
        if (lines[0].includes(' | ') && !keepLineIndices.has(0)) {
          keepLineIndices.add(0);
        }
        const sorted = [...keepLineIndices].sort((a, b) => a - b);
        const groups = [];
        let curGroup = [];
        for (let idx = 0; idx < sorted.length; idx += 1) {
          const lineIdx = sorted[idx];
          if (curGroup.length > 0 && lineIdx !== sorted[idx - 1] + 1) {
            groups.push(curGroup.join('\n'));
            curGroup = [];
          }
          curGroup.push(excerptProseBlock(lines[lineIdx], queryClauses));
        }
        if (curGroup.length > 0) groups.push(curGroup.join('\n'));
        includedBlocks.set(bIdx, groups.join('\n\n'));
      }
      continue;
    }

    if (!matchesQueryClauses(block, queryClauses)) continue;
    includedBlocks.set(bIdx, excerptProseBlock(block, queryClauses));
    // If a matched single-line block looks like a heading or infobox section header,
    // pull in its immediately following value/sub-row block(s).
    if (lines.length === 1 && isLikelySectionOrHeaderLine(lines[0]) && bIdx + 1 < blocks.length) {
      const nextBlock = blocks[bIdx + 1];
      const nextFirst = nextBlock.split('\n')[0] || '';
      if (!/^#{1,6}\s/.test(nextFirst.trim())) {
        includedBlocks.set(
          bIdx + 1,
          nextBlock.length > PROSE_BLOCK_MAX_CHARS && !isStructuredProseExempt(nextBlock)
            ? excerptWindowAroundMatch(nextBlock, queryClauses, PROSE_BLOCK_MAX_CHARS)
            : nextBlock
        );
        if (isStructuredSubRowLine(nextFirst)) {
          for (let k = bIdx + 2; k < blocks.length && k <= bIdx + maxContextLines; k += 1) {
            const candidate = blocks[k];
            const first = candidate.split('\n')[0] || '';
            if (!isStructuredSubRowLine(first)) break;
            includedBlocks.set(k, candidate);
          }
        }
      }
    }
  }

  const ordered = [...includedBlocks.keys()].sort((a, b) => a - b);
  return ordered.map((idx) => includedBlocks.get(idx)).join('\n\n');
};

const SKIP_NAV_PHRASE =
  '(?:(?:skip|jump)(?:\\s+directly)?\\s+to\\s+(?:the\\s+)?(?:main\\s+)?(?:page\\s+)?(?:content|navigation|nav|main|search|footer|header|menu|sidebar|accessibility|top|body)(?:\\s+section)?|skip\\s+(?:main\\s+)?(?:navigation|nav|header|menu|links?))';
const SKIP_NAV_LINE_RE = new RegExp(
  `^(?:[-*•·]\\s+)?${SKIP_NAV_PHRASE}(?:\\s*(?:[|·•/]\\s*|\\s+)${SKIP_NAV_PHRASE})*\\.?$`,
  'i'
);

const queryMentionsSkipOrJump = (queryClauses) =>
  Array.isArray(queryClauses) &&
  queryClauses.some((tokens) =>
    tokens.some((token) => token.includes('skip') || token.includes('jump'))
  );

const stripSkipNavNoise = (text) => {
  if (!text) return '';
  const blocks = text.split(/\n{2,}/);
  const keptBlocks = [];
  for (const block of blocks) {
    const keptLines = block
      .split('\n')
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        return !SKIP_NAV_LINE_RE.test(trimmed);
      });
    if (keptLines.length > 0) {
      keptBlocks.push(keptLines.join('\n'));
    }
  }
  return keptBlocks.join('\n\n');
};

/**
 * Formats readable plain-text page content for `browser_snapshot({ mode: "text" })`,
 * supporting optional `query` filtering (with `|` OR clauses and table/header context)
 * and `maxChars` truncation.
 */
export const formatReadableTextSnapshot = ({
  tabId,
  url,
  title,
  bodyText = '',
  notes = [],
  cursor,
  maxChars = SNAPSHOT_DEFAULT_MAX_CHARS,
  maxLines = null,
  query = '',
}) => {
  const resolvedUrl = sanitizeUrl(url);
  const cleanTitle = clean(title) || '';
  const header = [formatTabHeaderLine(tabId, resolvedUrl, cleanTitle, ' (text)'), ...notes];
  const budget = clampSnapshotMaxChars(maxChars);
  const lineCap =
    Number.isFinite(Number(maxLines)) && Number(maxLines) >= 1
      ? Math.min(500, Math.max(1, Math.round(Number(maxLines))))
      : null;
  const queryRaw = typeof query === 'string' ? query : '';
  const queryClauses = parseQueryClauses(queryRaw);

  let text = String(bodyText ?? '')
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (text && !queryMentionsSkipOrJump(queryClauses)) {
    text = stripSkipNavNoise(text);
  }
  if (queryClauses.length > 0 && text) {
    text = filterReadableTextByQuery(text, queryClauses);
  }

  if (!text) {
    text =
      queryClauses.length > 0
        ? `(no text matched query ${JSON.stringify(queryRaw)})`
        : '(the page has no readable text yet)';
  }

  const headerText = header.join('\n');
  const lines = lineCap ? text.split('\n').filter((line) => line.trim()) : text.split('\n');
  const { page, remainingLines, nextCursor } = snapshotPage({
    lines,
    scope: [tabId, resolvedUrl, 'text', queryRaw, lineCap],
    cursor,
    available: budget - headerText.length - 2,
    lineCap: lineCap ?? Infinity,
  });
  if (nextCursor) {
    const reason = page.length === lineCap ? `${remainingLines} more lines` : `truncated at ${budget} chars`;
    page.push(`… (${reason}, browser_snapshot mode="text" cursor="${nextCursor}" with the same filters)`);
  }
  return {
    text: `${headerText}\n\n${page.join('\n')}`,
    ...(nextCursor ? { nextCursor } : {}),
    refCount: 0,
    lineCount: page.length,
    truncatedLines: remainingLines,
    url: resolvedUrl,
    title: cleanTitle,
    lines: page,
    header,
    mode: 'text',
  };
};

const sameDocumentBase = (u1, u2) => {
  if (u1 === u2) return true;
  if (!u1 || !u2) return false;
  try {
    const a = new URL(String(u1));
    const b = new URL(String(u2));
    return a.protocol === b.protocol && a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return false;
  }
};

const indentDepth = (line) => {
  const match = /^( *)/.exec(line);
  return match ? match[1].length : 0;
};

/**
 * Computes a compact tree-aware diff between two snapshots of the same document.
 * Returns `null` when a full snapshot is clearer or smaller.
 */
export const diffSnapshot = (prev, next, { maxChars } = {}) => {
  if (!prev || !next || !Array.isArray(prev.lines) || !Array.isArray(next.lines)) return null;
  if (!sameDocumentBase(prev.url, next.url)) return null;
  if (prev.lines.length < 15) return null;

  const prevCounts = new Map();
  for (const line of prev.lines) {
    prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
  }

  const addedLines = [];
  for (let i = 0; i < next.lines.length; i += 1) {
    const line = next.lines[i];
    const remaining = prevCounts.get(line) ?? 0;
    if (remaining > 0) {
      prevCounts.set(line, remaining - 1);
    } else {
      addedLines.push({ index: i, line });
    }
  }

  let removedCount = 0;
  for (const count of prevCounts.values()) removedCount += count;

  const nextHeader =
    Array.isArray(next.header) && next.header.length > 0
      ? next.header
      : [
          String(next.text ?? '').split('\n')[0] ||
            `Tab · ${next.url || 'about:blank'}${next.title ? ` · ${JSON.stringify(next.title)}` : ''}`,
        ];

  if (addedLines.length === 0 && removedCount === 0 && (prev.title ?? '') === (next.title ?? '')) {
    return {
      isDiff: true,
      unchanged: true,
      addedCount: 0,
      removedCount: 0,
      text: `${nextHeader.join('\n')}\n(no visible accessibility changes; existing refs stay valid)`,
    };
  }

  if (addedLines.length > 80) return null;

  const addedIndexSet = new Set(addedLines.map((entry) => entry.index));
  const includedIndexSet = new Set(addedIndexSet);
  for (const { index } of addedLines) {
    let targetDepth = indentDepth(next.lines[index]);
    for (let j = index - 1; j >= 0 && targetDepth > 0; j -= 1) {
      const depth = indentDepth(next.lines[j]);
      if (depth < targetDepth) {
        includedIndexSet.add(j);
        targetDepth = depth;
      }
    }
  }

  const sortedIndices = [...includedIndexSet].sort((a, b) => a - b);
  const diffLines = sortedIndices.map((idx) =>
    addedIndexSet.has(idx) ? `+ ${next.lines[idx]}` : `  ${next.lines[idx]}`
  );

  const diffHeader = [
    `${nextHeader[0]} (diff: +${addedLines.length}/-${removedCount} lines; existing refs stay valid)`,
    ...nextHeader.slice(1),
  ];

  const budget = clampSnapshotMaxChars(maxChars);
  let used = diffHeader.join('\n').length;
  let kept = 0;
  for (const line of diffLines) {
    if (used + 1 + line.length > budget) break;
    used += 1 + line.length;
    kept += 1;
  }
  const truncatedDiff = diffLines.length - kept;
  const output = [...diffHeader, ...diffLines.slice(0, kept)];
  if (truncatedDiff > 0) {
    output.push(`… ${truncatedDiff} more diff lines`);
  }
  const diffText = output.join('\n');
  const fullLength = typeof next.text === 'string' ? next.text.length : next.lines.join('\n').length;
  if (diffText.length >= Math.min(budget, fullLength) * 0.7) return null;

  return {
    isDiff: true,
    unchanged: false,
    addedCount: addedLines.length,
    removedCount,
    text: diffText,
  };
};

const shouldRedactQueryEntry = (key, value) =>
  SENSITIVE_QUERY_KEY_RE.test(key) || (value.length > 60 && OPAQUE_TOKEN_VALUE_RE.test(value));

/**
 * Formats a tab URL compactly for `browser_status`, redacting sensitive OAuth/JWT
 * query tokens and bounding total length so huge callback URLs never bloat output.
 */
export const formatCompactTabUrl = (rawUrl, { maxLength = 140 } = {}) => {
  if (!rawUrl) return 'about:blank';
  const raw = String(rawUrl).trim();
  if (!raw) return 'about:blank';
  const limit = Math.max(16, Number(maxLength) || 140);

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return raw.length <= limit ? raw : `${raw.slice(0, limit - 1)}…`;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return raw.length <= limit ? raw : `${raw.slice(0, limit - 1)}…`;
  }

  let redactedAny = false;
  let cleanSearch = parsed.search;
  if (parsed.search) {
    const parts = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (shouldRedactQueryEntry(k, v)) {
        redactedAny = true;
        parts.push(`${encodeURIComponent(k)}=[redacted]`);
      } else {
        parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }
    cleanSearch = parts.length > 0 ? `?${parts.join('&')}` : '';
  }

  let cleanHash = parsed.hash;
  if (parsed.hash && parsed.hash.includes('=')) {
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    let hashRedacted = false;
    const hashParts = [];
    for (const [k, v] of hashParams.entries()) {
      if (shouldRedactQueryEntry(k, v)) {
        hashRedacted = true;
        redactedAny = true;
        hashParts.push(`${encodeURIComponent(k)}=[redacted]`);
      } else {
        hashParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }
    if (hashRedacted) cleanHash = `#${hashParts.join('&')}`;
  }

  if (!redactedAny && raw.length <= limit) return raw;

  const base = `${parsed.origin}${parsed.pathname}`;
  const rest = `${cleanSearch}${cleanHash}`;
  const candidate = `${base}${rest}`;
  if (candidate.length <= limit) return candidate;

  if (base.length >= limit) {
    return `${base.slice(0, limit - 1)}…`;
  }
  const remaining = limit - base.length;
  if (remaining <= 1) return `${base.slice(0, limit - 1)}…`;
  return `${base}${rest.slice(0, remaining - 1)}…`;
};
