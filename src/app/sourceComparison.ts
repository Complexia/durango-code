import type { SourceBranch } from '../types';

// Selecting the opposite side swaps the pair. After a refresh, never move
// a deleted branch into the other picker. With just one head, keep browsing it.
export function pickComparisonBranch(
  branches: SourceBranch[],
  source: string,
  target: string | undefined,
  side: 'source' | 'target',
  name: string
): [string, string?] {
  const [first, second] = side === 'source' ? [target, source] : [source, target];
  const other = [first, second].find((candidate) =>
    candidate && candidate !== name && branches.some((item) => item.name === candidate)
  );
  return side === 'target' && other ? [other, name] : [name, other];
}
