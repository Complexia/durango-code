export const isPdfFilePath = (filePath: string | null | undefined) =>
  Boolean(filePath && /\.pdf$/i.test(filePath));

export const isVideoFilePath = (filePath: string | null | undefined) =>
  Boolean(filePath && /\.(mp4|webm|mov|m4v|ogv|mkv|avi)$/i.test(filePath));

export const isPreviewFilePath = (filePath: string | null | undefined) =>
  isPdfFilePath(filePath) || isVideoFilePath(filePath);

// Explorer paths are literal filesystem paths, not encoded Markdown URLs.
export const codeFilePreviewSrc = (filePath: string, revision = 0) =>
  `orion-attachment://local/media?path=${encodeURIComponent(filePath)}&revision=${revision}`;

type OpenFileMeta = { path: string; isDirty: boolean };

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

let cachedOpenFilesForSignatures: readonly OpenFileMeta[] | null = null;
let cachedOpenFileShellSignatures: string[] = [];

/** Cached by `state.openFiles` identity so unrelated streaming updates allocate nothing. */
export const selectOpenFileShellSignatures = (state: { openFiles: readonly OpenFileMeta[] }): string[] => {
  if (state.openFiles !== cachedOpenFilesForSignatures) {
    cachedOpenFilesForSignatures = state.openFiles;
    cachedOpenFileShellSignatures = state.openFiles.map(
      (file) => `${file.path}\u0000${file.isDirty ? '1' : '0'}`
    );
  }
  return cachedOpenFileShellSignatures;
};
