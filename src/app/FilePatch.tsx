import React, { useEffect, useMemo, useState } from 'react';
import { Code2 } from 'lucide-react';
import { CopyBlockButton } from './activity';
import { parsePatch, type PatchRow } from './parsePatch';

/** More rows than this stay behind "Show all". */
const FIRST_ROWS = 400;
/** A minified line can be as long as the whole file. */
const MAX_LINE_CHARS = 2000;
const SIGN: Record<PatchRow['kind'], string> = { add: '+', delete: '−', context: '', gap: '', note: '' };

/** What finished turns changed in one file, read when it is opened. */
export const FilePatch: React.FC<{ load: () => Promise<TurnDiffResult>; onOpenFile: (() => void) | null }> = ({
  load,
  onOpenFile,
}) => {
  const [result, setResult] = useState<TurnDiffResult | null>(null);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    let current = true;
    load()
      .catch((): TurnDiffResult => ({ ok: false, error: 'Could not read the changes to this file.' }))
      .then((loaded) => {
        if (current) setResult(loaded);
      });
    return () => {
      current = false;
    };
    // Loaded once: a finished turn's changes stay the same.
  }, []);
  const patches = result?.ok ? result.patches : null;
  const rows = useMemo(() => patches?.flatMap(({ patch }) => parsePatch(patch)) ?? [], [patches]);
  if (!result) return null;

  return (
    <div className="file-patch">
      <div className="file-patch-bar">
        {onOpenFile && (
          <button type="button" className="agent-tool-copy-btn" onClick={onOpenFile}>
            <Code2 size={12} />
            Open in Code
          </button>
        )}
        {patches && <CopyBlockButton text={patches.map(({ patch }) => patch).join('')} label="Copy diff" />}
      </div>
      {!result.ok && <div className="file-patch-message">{result.error}</div>}
      {rows.length > 0 && (
        <div className="file-patch-lines" tabIndex={0} role="group" aria-label="Changed lines">
          <div className="file-patch-rows">
            {(showAll ? rows : rows.slice(0, FIRST_ROWS)).map((row, index) => (
              <div key={index} className={`file-patch-row ${row.kind}`}>
                <span className="file-patch-number">{row.line ?? (row.kind === 'gap' ? '⋯' : '')}</span>
                <span className="file-patch-sign">{SIGN[row.kind]}</span>
                <span className="file-patch-text">
                  {row.text.length > MAX_LINE_CHARS ? `${row.text.slice(0, MAX_LINE_CHARS)}…` : row.text}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      {!showAll && rows.length > FIRST_ROWS && (
        <button type="button" className="changed-files-toggle" onClick={() => setShowAll(true)}>
          Show all {rows.length} lines
        </button>
      )}
      {patches?.some(({ cut }) => cut) && (
        <div className="file-patch-message">This change is too long to show in full. Open the file to see the rest.</div>
      )}
    </div>
  );
};
