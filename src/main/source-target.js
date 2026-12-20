// Only short Source branch names travel through the workspace bridge. The
// server and CLI remain authoritative for repository-specific restrictions.
export const isSourceBranch = (name) =>
  typeof name === 'string' && name.length > 0 &&
  name !== 'HEAD' && !name.startsWith('-') &&
  !/[\x00-\x20\x7f\ud800-\udfff~^:?*[\\]|\.\.|@\{|\.$/u.test(name) &&
  name.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));

export const isCommitOid = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

// Older builds can accept and ignore an unfamiliar flag. Require positive,
// offline feature detection on the very same runner used for the command.
export const sourceCapabilities = async (runner, options) => {
  const result = await runner(['branch', 'capabilities', '--json'], { ...options, timeout: 10_000 }).catch(() => null);
  return result?.code === 0 && result.json?.ok === true ? result.json : {};
};

export const targetCliError = 'Update Durango Code to use a CLI that supports Source branch targets.';

export const checkedTarget = (...branches) => {
  const targets = new Set(branches.filter((branch) => branch != null));
  if (targets.size > 1 || [...targets].some((branch) => !isSourceBranch(branch))) {
    throw new Error('The workspace and change targets disagree. Check the workspace in Durango Source and retry.');
  }
  return targets.values().next().value;
};
