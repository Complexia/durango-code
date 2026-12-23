import type { ChangedFileSummary, Message } from '../store';

/** `diffs`: the saved diffs of every part that changed the file, oldest first. */
export type RunFile = ChangedFileSummary & { diffs: string[] };
export type ChangedFilesGroup = { workspace?: string; files: RunFile[] };

/** Every file a run changed, over all its parts, grouped by the workspace it was changed in. */
export const summarizeRunFiles = (parts: Pick<Message, 'changedFiles'>[]) => {
  const files = new Map<string, RunFile>();
  for (const part of parts) {
    for (const file of part.changedFiles ?? []) {
      const key = `${file.root ?? ''}\0${file.path}`;
      const earlier = files.get(key);
      const diffs = [...(earlier?.diffs ?? []), ...(file.diff ? [file.diff] : [])];
      files.set(
        key,
        earlier
          ? {
              ...file,
              status: earlier.status === 'added' && file.status !== 'deleted' ? 'added' : file.status,
              additions: earlier.additions + file.additions,
              deletions: earlier.deletions + file.deletions,
              diffs,
            }
          : { ...file, diffs }
      );
    }
  }
  const groups = new Map<string, ChangedFilesGroup>();
  let additions = 0;
  let deletions = 0;
  for (const file of files.values()) {
    additions += file.additions;
    deletions += file.deletions;
    const key = file.workspace ?? '';
    if (!groups.has(key)) groups.set(key, { workspace: file.workspace, files: [] });
    groups.get(key)!.files.push(file);
  }
  return { count: files.size, additions, deletions, groups: [...groups.values()] };
};

/** Where to look for a file: where it was changed, then the repository a removed workspace landed in. */
export const changedFilePaths = (file: ChangedFileSummary): string[] => {
  const join = (root: string) => {
    const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${separator}${separator === '\\' ? file.path.replaceAll('/', '\\') : file.path}`;
  };
  if (!file.root) return [file.path];
  return file.repo && file.repo !== file.root ? [join(file.root), join(file.repo)] : [join(file.root)];
};
