export const MAX_WATCHED_EDITOR_FILES = 250;

export const isPdfFilePath = (filePath: string | null | undefined) =>
  Boolean(filePath && /\.pdf$/i.test(filePath));

export const isRasterImageFilePath = (filePath: string | null | undefined) =>
  Boolean(filePath && /\.(apng|avif|bmp|cur|gif|ico|jfif|jpe?g|jpe|pjp|pjpeg|png|webp)$/i.test(filePath));

export const isVideoFilePath = (filePath: string | null | undefined) =>
  Boolean(filePath && /\.(mp4|webm|mov|m4v|ogv|mkv|avi)$/i.test(filePath));

// Text previews still use the regular editor buffer for edits, saves and recovery.
export function textPreviewFormat(filePath: string | null | undefined) {
  if (filePath && /\.html?$/i.test(filePath)) return 'HTML';
  if (filePath && /\.md$/i.test(filePath)) return 'Markdown';
  if (filePath && /\.svg$/i.test(filePath)) return 'SVG';
  return null;
}

export const isPreviewFilePath = (filePath: string | null | undefined) =>
  isPdfFilePath(filePath) || isVideoFilePath(filePath) || isRasterImageFilePath(filePath);

// Explorer paths are literal filesystem paths, not encoded Markdown URLs.
export const codeFilePreviewSrc = (filePath: string, revision = 0) =>
  `orion-attachment://local/media?path=${encodeURIComponent(filePath)}&revision=${revision}`;

type OpenFileMeta = { path: string; isDirty: boolean; remote?: { machineName: string } };

let cachedOpenFilesForPaths: readonly OpenFileMeta[] | null = null;
let cachedOpenFilePaths: string[] = [];

/** Cached by `state.openFiles` identity so unrelated streaming updates allocate nothing. */
export const selectOpenFilePaths = (state: { openFiles: readonly OpenFileMeta[] }): string[] => {
  if (state.openFiles !== cachedOpenFilesForPaths) {
    cachedOpenFilesForPaths = state.openFiles;
    cachedOpenFilePaths = state.openFiles.map((file) => file.path);
  }
  return cachedOpenFilePaths;
};

let cachedOpenFilesForWatchedLocalPaths: readonly OpenFileMeta[] | null = null;
let cachedWatchedLocalFilePaths: string[] = [];

/** Cached local-only open file paths for `fs:setWatchedFiles` (skips remote tabs). */
export const selectWatchedLocalFilePaths = (state: { openFiles: readonly OpenFileMeta[] }): string[] => {
  if (state.openFiles !== cachedOpenFilesForWatchedLocalPaths) {
    cachedOpenFilesForWatchedLocalPaths = state.openFiles;
    cachedWatchedLocalFilePaths = state.openFiles
      .filter((file) => !file.remote)
      .map((file) => file.path);
  }
  return cachedWatchedLocalFilePaths;
};

let cachedOpenFilesForSignatures: readonly OpenFileMeta[] | null = null;
let cachedOpenFileShellSignatures: string[] = [];

/** Cached by `state.openFiles` identity so unrelated streaming updates allocate nothing. */
export const selectOpenFileShellSignatures = (state: { openFiles: readonly OpenFileMeta[] }): string[] => {
  if (state.openFiles !== cachedOpenFilesForSignatures) {
    cachedOpenFilesForSignatures = state.openFiles;
    cachedOpenFileShellSignatures = state.openFiles.map(
      (file) => `${file.path}\u0000${file.isDirty ? '1' : '0'}\u0000${file.remote?.machineName ?? ''}`
    );
  }
  return cachedOpenFileShellSignatures;
};

export function prioritizedWatchPaths(paths: readonly string[], active: string | null) {
  const watched = paths.slice(0, MAX_WATCHED_EDITOR_FILES);
  if (active && !watched.includes(active) && paths.includes(active)) {
    watched[watched.length - 1] = active;
  }
  return watched;
}

// Namespaced tab key for files fetched from a paired remote machine, keeping
// the filename and extension intact while preventing collisions with local paths.
export const remoteFileTabKey = (machineId: string, hostPath: string) => {
  const normalized = hostPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `remote://${encodeURIComponent(machineId)}/${normalized}`;
};
