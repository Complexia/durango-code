// Search only model-visible tools in an explicitly requested app. Never send
// the query to the server. Exact names also work for fetching several schemas.
const searchTools = (tools, query) => {
  const terms = [...new Set(query.toLowerCase().split(/[\s,]+/).filter(Boolean))].slice(0, 16);
  const exact = tools.filter((tool) => terms.includes(tool.name.toLowerCase()));
  if (exact.length === terms.length) return exact;
  return tools.map((tool) => {
    const name = tool.name.toLowerCase();
    const description = (tool.description ?? '').toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (name === term) score += 100;
      else if (name.includes(term)) score += 3;
      else if (description.includes(term)) score++;
    }
    return { tool, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ tool }) => tool);
};

// Keep small apps a single lookup. For large apps return a name index unless
// the caller narrowed the search. Never truncate an individual input schema.
export const discoverAppTools = (app, visible, query) => {
  const matches = query ? searchTools(visible, query) : visible;
  const index = () => ({ app, tools: [], available: visible.map((tool) => tool.name) });
  if (query && !matches.length) return { ...index(), noMatches: true };
  if (!query && matches.length > 12) return index();
  const tools = [];
  let remaining = 8000;
  for (const tool of matches) {
    const definition = {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: tool.inputSchema ?? { type: 'object' },
    };
    remaining -= JSON.stringify(definition).length;
    if (remaining < 0) {
      if (!query) return index();
      if (tools.length || query.toLowerCase() !== tool.name.toLowerCase()) break;
    }
    tools.push(definition);
    if (query && tools.length === 2) break;
  }
  return {
    app, tools,
    ...(tools.length < matches.length ? { moreMatches: matches.slice(tools.length).map((tool) => tool.name) } : {}),
  };
};

// Providers that defer MCP tool descriptions (Codex, Antigravity) never see
// `load_tools`'s description before calling it. Surface only this run's app
// identifiers before browser instructions, without connecting any servers.
export const appDiscoveryNote = (
  names,
  accessMode,
  { loaderTool = 'mcp__orion__load_tools', serverName = '' } = {}
) => {
  if (!names?.length || accessMode === 'read-only' || accessMode === 'plan') return '';
  const shown = [];
  let remaining = 96;
  for (const name of names) {
    if (typeof name !== 'string' || name.length > remaining || !/^[a-z0-9_-]+$/i.test(name)) continue;
    shown.push(name);
    remaining -= name.length + 2;
  }
  const more = shown.length < names.length ? ' (load_tools({}) lists all)' : '';
  const server = serverName ? ` on the ${serverName} MCP server` : '';
  return `On-demand MCP apps [${shown.join(', ')}]${more}. For matching tasks try ${loaderTool}({apps:[app], query:"keywords"})${server} before browsing, even if the app's tools aren't listed. Use call_app_tool to run them.`;
};
