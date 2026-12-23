import React, { useContext, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { ChangedFileSummary, Message } from '../store';
import { OpenFileInCodeContext } from './activity';
import { changedFilePaths, summarizeRunFiles, type RunFile } from './changedFilesSummary';
import { FilePatch } from './FilePatch';
import { MarkdownRemoteContext } from './markdown';

const STATUS: Record<ChangedFileSummary['status'], { letter: string; label: string }> = {
  added: { letter: 'A', label: 'Added' },
  untracked: { letter: 'A', label: 'Added' },
  copied: { letter: 'C', label: 'Copied' },
  conflicted: { letter: '!', label: 'Has conflicts' },
  deleted: { letter: 'D', label: 'Deleted' },
  modified: { letter: 'M', label: 'Changed' },
  renamed: { letter: 'R', label: 'Renamed' },
};
/** More files than this stay behind "Show all". */
const FIRST_FILES = 50;

const Counts: React.FC<{ additions: number; deletions: number }> = ({ additions, deletions }) =>
  additions || deletions ? (
    <span className="work-row-diff">
      {additions > 0 && <span className="diff-add">+{additions}</span>}
      {deletions > 0 && <span className="diff-delete">−{deletions}</span>}
    </span>
  ) : null;

/** Opens into the file's changes. A turn from before they were saved opens the file instead. */
const ChangedFileRow: React.FC<{
  file: RunFile;
  onOpen: ((file: RunFile) => void) | null;
  loadPatch: (file: RunFile) => Promise<TurnDiffResult>;
}> = ({ file, onOpen, loadPatch }) => {
  const [open, setOpen] = useState(false);
  const slash = file.path.lastIndexOf('/');
  const status = STATUS[file.status] ?? STATUS.modified;
  const openFile = onOpen && file.status !== 'deleted' ? () => onOpen(file) : null;
  const hasPatch = file.diffs.length > 0;
  return (
    <li>
      <button
        type="button"
        className="changed-file"
        disabled={!hasPatch && !openFile}
        aria-expanded={hasPatch ? open : undefined}
        onClick={hasPatch ? () => setOpen(!open) : (openFile ?? undefined)}
        title={hasPatch || !openFile ? file.path : `Open ${file.path} in Code`}
      >
        <span className={`changed-file-status ${file.status}`} aria-label={status.label}>
          {status.letter}
        </span>
        <span className="changed-file-path">
          <span className="changed-file-dir">{file.path.slice(0, slash + 1)}</span>
          <span className="changed-file-name">{file.path.slice(slash + 1)}</span>
        </span>
        <Counts additions={file.additions} deletions={file.deletions} />
        {hasPatch && <ChevronRight size={14} className={`agent-run-header-chevron${open ? ' open' : ''}`} />}
      </button>
      {open && <FilePatch load={() => loadPatch(file)} onOpenFile={openFile} />}
    </li>
  );
};

/** One line under a finished turn: how many files it changed. Opens into the list. */
export const ChangedFiles: React.FC<{ parts: Message[] }> = ({ parts }) => {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const openInCode = useContext(OpenFileInCodeContext);
  const otherMachine = useContext(MarkdownRemoteContext);
  const { count, additions, deletions, groups } = summarizeRunFiles(parts);
  if (count === 0) return null;

  const openFile = openInCode
    ? async (file: RunFile) => {
        const [changedIn, landedIn] = changedFilePaths(file);
        // A landed workspace is usually gone: open the file where it landed.
        const gone =
          !!landedIn && !otherMachine && !(await window.orion?.readFileResult(changedIn).catch(() => null))?.ok;
        openInCode(gone ? landedIn : changedIn);
      }
    : null;
  const loadPatch = (file: RunFile) => {
    const request = { ids: file.diffs, root: file.root ?? '', path: file.path };
    return otherMachine
      ? window.orion.remoteTurnDiff({ ...request, machineId: otherMachine.machineId })
      : window.orion.readTurnDiff(request);
  };
  let left = showAll ? Number.POSITIVE_INFINITY : FIRST_FILES;

  return (
    <div className="changed-files">
      <button type="button" className="changed-files-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {count === 1 ? '1 file changed' : `${count} files changed`}
        <Counts additions={additions} deletions={deletions} />
        <ChevronRight size={14} className={`agent-run-header-chevron${open ? ' open' : ''}`} />
      </button>
      {open &&
        groups.map((group) => {
          const files = group.files.slice(0, Math.max(0, left));
          left -= files.length;
          return files.length ? (
            <div key={group.workspace ?? ''}>
              {group.workspace && <div className="changed-files-workspace">{group.workspace}</div>}
              <ul>
                {files.map((file) => (
                  <ChangedFileRow key={`${file.root}/${file.path}`} file={file} onOpen={openFile} loadPatch={loadPatch} />
                ))}
              </ul>
            </div>
          ) : null;
        })}
      {open && !showAll && count > FIRST_FILES && (
        <button type="button" className="changed-files-toggle" onClick={() => setShowAll(true)}>
          Show all {count} files
        </button>
      )}
    </div>
  );
};
