import fs from 'node:fs/promises';
import path from 'node:path';

export const NO_PROJECT_ID = 'orion:no-project';

export const missingAgentWorkspaceError = (projectPath) =>
  `This thread's workspace no longer exists: ${projectPath}. If it was a Durango workspace, it has been removed; start a new thread in the project.`;

const inaccessibleAgentWorkspaceError = (projectPath, error) =>
  `Durango Code could not access this thread's workspace: ${projectPath}. ${error instanceof Error ? error.message : String(error)}`;

const normalizeForComparison = (dirPath, platform = process.platform) => {
  const resolved = path.resolve(String(dirPath || ''));
  if (platform === 'darwin' && resolved.startsWith('/private/')) {
    const unprefixed = resolved.slice('/private'.length);
    if (
      unprefixed === '/var' ||
      unprefixed.startsWith('/var/') ||
      unprefixed === '/tmp' ||
      unprefixed.startsWith('/tmp/')
    ) {
      return unprefixed.toLowerCase();
    }
  }
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved;
};

export const isNoProjectPath = (projectPath, noProjectDir, platform = process.platform) => {
  if (typeof projectPath !== 'string' || !projectPath.trim()) return false;
  if (typeof noProjectDir !== 'string' || !noProjectDir.trim()) return false;
  return normalizeForComparison(projectPath, platform) === normalizeForComparison(noProjectDir, platform);
};

export const validateAgentWorkspace = async (projectPath, stat = fs.stat) => {
  try {
    const result = await stat(projectPath);
    return result?.isDirectory?.() ? null : missingAgentWorkspaceError(projectPath);
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
      ? missingAgentWorkspaceError(projectPath)
      : inaccessibleAgentWorkspaceError(projectPath, error);
  }
};

/**
 * Prepares and validates the directory a turn will run in.
 *
 * "No project" threads always resolve to this machine's live scratch directory
 * (even if the renderer still held a stale persisted path or hit a startup
 * race before `getNoProjectDir()` resolved) and recreate it on demand.
 */
export const prepareAgentWorkspace = async ({
  projectId,
  projectPath,
  noProjectDir,
  mkdir = fs.mkdir,
  stat = fs.stat,
  platform = process.platform,
}) => {
  const isNoProject =
    projectId === NO_PROJECT_ID || isNoProjectPath(projectPath, noProjectDir, platform);
  const resolvedPath = isNoProject
    ? path.resolve(noProjectDir)
    : typeof projectPath === 'string'
      ? projectPath
      : '';
  if (!resolvedPath) {
    return { ok: false, error: 'Missing projectPath.' };
  }
  if (isNoProject) {
    try {
      await mkdir(resolvedPath, { recursive: true });
    } catch (error) {
      return { ok: false, error: inaccessibleAgentWorkspaceError(resolvedPath, error) };
    }
  }
  const workspaceError = await validateAgentWorkspace(resolvedPath, stat);
  if (workspaceError) {
    return { ok: false, error: workspaceError };
  }
  return { ok: true, projectPath: resolvedPath };
};
