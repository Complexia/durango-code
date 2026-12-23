import React, { useContext, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { ChangedFileSummary, Message } from '../store';
import { OpenFileInCodeContext } from './activity';
import { changedFilePaths, summarizeRunFiles } from './changedFilesSummary';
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

const ChangedFileRow: React.FC<{ file: ChangedFileSummary; onOpen: ((file: ChangedFileSummary) => void) | null }> = ({
  file,
  onOpen,
}) => {
  const slash = file.path.lastIndexOf('/');
  const status = STATUS[file.status] ?? STATUS.modified;
  const openable = !!onOpen && file.status !== 'deleted';
  return (
    <li>
      <button
        type="button"
        className="changed-file"
        disabled={!openable}
        onClick={openable ? () => onOpen(file) : undefined}
        title={openable ? `Open ${file.path} in Code` : file.path}
      >
        <span className={`changed-file-status ${file.status}`} aria-label={status.label}>
          {status.letter}
        </span>
        <span className="changed-file-path">
          <span className="changed-file-dir">{file.path.slice(0, slash + 1)}</span>
          <span className="changed-file-name">{file.path.slice(slash + 1)}</span>
        </span>
        <Counts additions={file.additions} deletions={file.deletions} />
      </button>
    </li>
  );
};

/** One line under a finished turn: how many files it changed. Opens into the list. */
export const ChangedFiles: React.FC<{ parts: Message[] }> = ({ parts }) => {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const openInCode = useContext(OpenFileInCodeContext);
  const onOtherMachine = !!useContext(MarkdownRemoteContext);
  const { count, additions, deletions, groups } = summarizeRunFiles(parts);
  if (count === 0) return null;

  const openFile = openInCode
    ? async (file: ChangedFileSummary) => {
        const [changedIn, landedIn] = changedFilePaths(file);
        // A landed workspace is usually gone: open the file where it landed.
        const gone =
          !!landedIn && !onOtherMachine && !(await window.orion?.readFileResult(changedIn).catch(() => null))?.ok;
        openInCode(gone ? landedIn : changedIn);
      }
    : null;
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
                  <ChangedFileRow key={`${file.root}/${file.path}`} file={file} onOpen={openFile} />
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
