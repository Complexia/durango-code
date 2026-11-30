import { confirmDialogThreeWay, type ConfirmDialogOptions, type ConfirmDialogOutcome } from './ConfirmDialog';

export type DirtyFileCandidate = {
  path: string;
  isDirty?: boolean;
};

export type DirtyFileGuardDecision = 'proceed' | 'cancel';

export type DirtyFileGuardOptions = {
  files: readonly DirtyFileCandidate[];
  saveFile: (path: string) => Promise<boolean>;
  requestDecision?: (options: ConfirmDialogOptions) => Promise<ConfirmDialogOutcome>;
  /** Optional context verb shown in multi-file prompts (e.g. "switching workspaces"). */
  actionLabel?: string;
};

const fileNameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() || filePath;

export const buildDirtyFilesPromptOptions = (
  dirtyFiles: readonly DirtyFileCandidate[],
  actionLabel?: string
): ConfirmDialogOptions => {
  if (dirtyFiles.length === 1) {
    const name = fileNameOf(dirtyFiles[0].path);
    return {
      title: `Save changes to "${name}"?`,
      description: actionLabel
        ? `Your unsaved changes will be lost before ${actionLabel} if you don't save them.`
        : 'Your unsaved changes will be lost if you close this tab without saving.',
      confirmLabel: 'Save',
      secondaryLabel: 'Discard',
      secondaryTone: 'danger',
      cancelLabel: 'Cancel',
      testId: 'dirty-file-guard-dialog',
    };
  }
  const names = dirtyFiles.map((file) => fileNameOf(file.path));
  const detail =
    names.length <= 8
      ? names.join('\n')
      : `${names.slice(0, 8).join('\n')}\n…and ${names.length - 8} more`;
  return {
    title: `Save changes to ${dirtyFiles.length} files?`,
    description: actionLabel
      ? `You have unsaved changes before ${actionLabel}.`
      : 'Your unsaved changes will be lost if you close these files without saving.',
    detail,
    confirmLabel: 'Save all',
    secondaryLabel: 'Discard',
    secondaryTone: 'danger',
    cancelLabel: 'Cancel',
    testId: 'dirty-file-guard-dialog',
  };
};

/**
 * Guards closing one or more editor files when any have `isDirty === true`.
 * - No dirty files → `'proceed'` immediately without prompting.
 * - Save → saves every dirty file; returns `'proceed'` only if all saves succeed.
 * - Discard → returns `'proceed'` without saving.
 * - Cancel → returns `'cancel'` so the caller aborts the close/switch.
 */
export const guardDirtyFilesClose = async ({
  files,
  saveFile,
  requestDecision = confirmDialogThreeWay,
  actionLabel,
}: DirtyFileGuardOptions): Promise<DirtyFileGuardDecision> => {
  const dirtyFiles = files.filter((file) => file?.isDirty === true);
  if (dirtyFiles.length === 0) return 'proceed';

  const outcome = await requestDecision(buildDirtyFilesPromptOptions(dirtyFiles, actionLabel));
  if (outcome === 'cancel') return 'cancel';
  if (outcome === 'secondary') return 'proceed';

  for (const file of dirtyFiles) {
    const saved = await saveFile(file.path);
    if (!saved) return 'cancel';
  }
  return 'proceed';
};
