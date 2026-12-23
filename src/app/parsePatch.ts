export type PatchRow = {
  kind: 'add' | 'delete' | 'context' | 'gap' | 'note';
  text: string;
  /** Line number in the new file, or in the old one for a removed line. */
  line?: number;
};

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

/** The rows to show for a git patch of one file. */
export const parsePatch = (patch: string): PatchRow[] => {
  const rows: PatchRow[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let oldMode = '';
  for (const raw of patch.replace(/\n$/, '').split('\n')) {
    const text = raw.replace(/\r$/, '');
    if (text.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      // Nothing is left out above a file's first line.
      if (oldLine > 1 || newLine > 1) rows.push({ kind: 'gap', text: hunk[3] });
      continue;
    }
    if (inHunk) {
      if (text.startsWith('+')) rows.push({ kind: 'add', text: text.slice(1), line: newLine++ });
      else if (text.startsWith('-')) rows.push({ kind: 'delete', text: text.slice(1), line: oldLine++ });
      else if (text.startsWith('\\')) rows.push({ kind: 'note', text: 'No line break at the end of the file' });
      else {
        rows.push({ kind: 'context', text: text.slice(1), line: newLine++ });
        oldLine += 1;
      }
    } else if (text.startsWith('rename from ')) rows.push({ kind: 'note', text: `Renamed from ${text.slice(12)}` });
    else if (text.startsWith('copy from ')) rows.push({ kind: 'note', text: `Copied from ${text.slice(10)}` });
    else if (text.startsWith('Binary files ')) rows.push({ kind: 'note', text: 'Binary or very large file, not shown line by line' });
    else if (text.startsWith('old mode ')) oldMode = text.slice(9);
    else if (text.startsWith('new mode ')) rows.push({ kind: 'note', text: `File mode changed from ${oldMode} to ${text.slice(9)}` });
  }
  return rows;
};
