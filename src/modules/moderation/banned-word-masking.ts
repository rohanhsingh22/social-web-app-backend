export function maskBannedWords<T extends { word: string }>(body: string, rules: T[]) {
  const matches: T[] = [];
  const ranges: Array<{ start: number; end: number }> = [];

  for (const rule of rules) {
    const word = rule.word.trim();
    if (!word) continue;
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?<!\\w)(?=(${escaped})(?!\\w))`, 'gi');
    const hits = Array.from(body.matchAll(pattern));
    if (!hits.length) continue;
    matches.push(rule);
    for (const hit of hits) {
      ranges.push({ start: hit.index, end: hit.index + hit[1].length });
    }
  }

  // Resolve overlapping terms against the original text before replacing.
  // A shorter rule must not hide part of a longer phrase from the matcher.
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start < previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push(range);
    }
  }

  let maskedText = '';
  let end = 0;
  for (const range of merged) {
    const letters = body.slice(range.start, range.end).match(/\p{L}/gu)?.length ?? 0;
    maskedText += body.slice(end, range.start) + '*'.repeat(Math.max(1, letters));
    end = range.end;
  }
  return { matches, maskedText: maskedText + body.slice(end) };
}
