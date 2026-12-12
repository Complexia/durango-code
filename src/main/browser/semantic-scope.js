// The snapshot formatter exposes its complete, pre-filtered tree only to the
// current action. Build the parent index lazily for scoped or ambiguous lookups.
// No page round trips, per-ref copies of a whole row, or stale-ref history.
const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

export const normalizeWithin = (raw) => {
  if (raw === undefined) return undefined;
  if (
    !raw || typeof raw.role !== 'string' || !raw.role.trim() ||
    Object.keys(raw).some((key) =>
      !['role', 'text', 'name'].includes(key) || typeof raw[key] !== 'string' || !raw[key].trim()
    )
  ) {
    throw new Error('within needs { role, text?, name? } with non-empty strings, e.g. { role: "row", text: "Beta" }.');
  }
  return {
    role: normalize(raw.role),
    ...(raw.text ? { text: normalize(raw.text) } : {}),
    ...(raw.name ? { name: normalize(raw.name) } : {}),
  };
};

const containerRoles = new Set(['row', 'listitem', 'treeitem', 'dialog', 'form', 'article', 'group', 'region', 'toolbar']);
const findAncestor = (context, ref, role) => {
  if (!context?.items) return null;
  if (context.indexedItems !== context.items) {
    const parents = new Map();
    const visit = (items, parent) => {
      for (const item of items) {
        if (item.ref) parents.set(item.ref, parent);
        if (item.children?.length) {
          visit(item.children, { item, role: item.role.toLowerCase(), parent });
        }
      }
    };
    visit(context.items, null);
    context.parents = parents;
    context.indexedItems = context.items;
  }
  // The closest row/listitem wins. An outer row must not include controls
  // belonging to a nested row just because the outer row matches the text.
  for (let node = context.parents.get(ref); node; node = node.parent) {
    if (role ? node.role === role : containerRoles.has(node.role)) return node;
  }
  return null;
};

// Only use rendered names/text, never the property list or input values.
const containerText = (node) => {
  if (node.text !== undefined) return node.text;
  const parts = [];
  const visit = (item) => {
    if (item.text || item.name) parts.push(item.text || item.name);
    for (const child of item.children ?? []) {
      if (child.role?.toLowerCase() !== node.role) visit(child);
    }
  };
  visit(node.item);
  node.text = parts.join(' ');
  return node.text;
};

export const matchesWithin = (context, ref, within) => {
  if (!within) return true;
  const node = findAncestor(context, ref, within.role);
  if (!node || (within.name && normalize(node.item.name) !== within.name)) return false;
  if (!within.text) return true;
  node.normalizedText ??= normalize(containerText(node));
  return node.normalizedText.includes(within.text);
};

export const describeAncestor = (context, ref, within) => {
  const node = findAncestor(context, ref, within?.role);
  if (!node) return '';
  const text = containerText(node).slice(0, 100);
  return ` in ${node.role}${text ? ' ' + JSON.stringify(text) : ''}`;
};
