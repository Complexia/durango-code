// Only structured inputs resolved by this app-server are sent to Codex.
// A skill name supplied by the renderer must never be treated as a file path.
const skillName = /^[\p{L}\p{N}_.:-]+$/u;
const scopePriority = { repo: 0, user: 1, admin: 2, system: 3 };

export const codexSkills = (result) => {
  if (!Array.isArray(result?.data?.[0]?.skills)) return null;
  const skills = new Map();
  for (const item of result.data[0].skills) {
    if (!item?.enabled || typeof item.name !== 'string' || !skillName.test(item.name) ||
        typeof item.path !== 'string' || !item.path) continue;
    const key = item.name.toLowerCase();
    const current = skills.get(key);
    if (!current || (scopePriority[item.scope] ?? 4) < (scopePriority[current.scope] ?? 4)) {
      skills.set(key, item);
    }
  }
  return skills;
};

export const codexSkillCommands = (result) => {
  const skills = codexSkills(result);
  if (!skills) return null;
  return [...skills.values()].map(({ name, description, shortDescription, interface: ui }) => ({
    name,
    description: String(ui?.shortDescription || shortDescription || description || '').trim().slice(0, 512),
    argumentHint: '',
  })).sort((a, b) => a.name.localeCompare(b.name));
};

// Return null on ordinary prose: no extra await or app-server round trip.
// Keep the user's actual text even if this server doesn't support discovery.
export const resolveCodexInputs = (text, cwd, threadId, request) => {
  if (typeof text !== 'string') return null;
  const slash = /^\s*\/([^\s]+)(?:\s|$)/u.exec(text)?.[1];
  const names = new Set();
  if (slash && skillName.test(slash)) names.add(slash.toLowerCase());
  for (const match of text.matchAll(/(?:^|\s)\$([\p{L}_.][\p{L}\p{N}_.:-]*)(?=\s|$|[!,?])/gu)) {
    names.add(match[1].toLowerCase());
  }

  // Only explicit native links qualify. In particular, Durango @thread,
  // @chat and @server references have their own independent resolution.
  const appIds = new Set();
  const pluginIds = new Set();
  for (const match of text.matchAll(/\[[$@][^\]\n]{1,150}\]\((app|plugin):\/\/([\w.@:-]{1,240})\)/g)) {
    (match[1] === 'app' ? appIds : pluginIds).add(match[2]);
  }
  if (!names.size && !appIds.size && !pluginIds.size) return null;
  const query = async (method, params) => (await request(method, params, 2500))?.result;
  const lookups = [];
  if (names.size) {
    lookups.push(query('skills/list', { cwds: [cwd] }).then((result) => {
      const skills = codexSkills(result);
      return [...names].flatMap((key) => {
        const skill = skills?.get(key);
        return skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : [];
      });
    }));
  }
  if (appIds.size) {
    lookups.push(query('app/installed', { threadId }).then((result) =>
      (result?.apps ?? []).filter((app) => app.enabled && app.callable && appIds.has(app.id))
        .map((app) => ({ type: 'mention', name: app.runtimeName || app.id, path: 'app://' + app.id }))));
  }
  if (pluginIds.size) {
    lookups.push(query('plugin/installed', { cwds: [cwd] }).then((result) =>
      (result?.marketplaces ?? []).flatMap((market) => market.plugins ?? [])
        .filter((plugin) => plugin.installed && plugin.enabled && pluginIds.has(plugin.id))
        .map((plugin) => ({ type: 'mention', name: plugin.name, path: 'plugin://' + plugin.id }))));
  }
  return Promise.all(lookups.map((lookup) => lookup.catch(() => []))).then((items) => items.flat());
};
