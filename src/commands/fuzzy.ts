/**
 * How well `term` matches `text`: a substring beats a scattered subsequence, and
 * matches at the start of a word score higher. Undefined when it doesn't match.
 */
export function fuzzyScore(term: string, text: string): number | undefined {
  const t = text.toLowerCase();
  const q = term.toLowerCase();

  if (!q) {
    return 0;
  }

  const wordStart = (i: number) => i === 0 || /[^a-z0-9]/.test(t[i - 1]!);
  const at        = t.indexOf(q);

  if (at >= 0) {
    return 100 + q.length * 10 - at + (wordStart(at) ? 50 : 0);
  }

  let score = 0;
  let from  = 0;
  let prev  = -2;

  for (const ch of q) {
    const i = t.indexOf(ch, from);

    if (i < 0) {
      return undefined;
    }

    score += (i === prev + 1 ? 5 : 1) + (wordStart(i) ? 3 : 0);
    prev = i;
    from = i + 1;
  }

  return score;
}

/** Items matching every word of the query, best match first (stable among equals). Without a query: all of them. */
export function fuzzyFilter<T>(items: T[], query: string, texts: (item: T) => Array<[string, number]>): T[] {
  const terms = query.trim().split(/\s+/).filter(Boolean);

  if (!terms.length) {
    return items;
  }

  const scored: Array<{ item: T; score: number }> = [];

  for (const item of items) {
    let score = 0;

    for (const term of terms) {
      const best = Math.max(...texts(item).map(([text, weight]) => (fuzzyScore(term, text) ?? -1) * weight));

      if (best < 0) {
        score = -1;
        break;
      }

      score += best;
    }

    if (score >= 0) {
      scored.push({ item, score });
    }
  }

  return scored.sort((a, b) => b.score - a.score).map((s) => s.item);
}
