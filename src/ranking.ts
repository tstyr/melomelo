const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

export type Certainty = 'verified' | 'disputed' | 'unverified';
export type Candidate = {
  id: number; category: string; title: string; summary: string; tags: string[]; files: string[]; importance: number;
  certainty: Certainty; updated_at: string; work_id: number | null; issues: number[]; pulls: number[]; commits: string[];
};
export type Hints = {
  query?: string; issues: Set<number>; pulls: Set<number>; works: Set<number>; files: string[];
  /** Position in the text and vector results, starting at zero. A missing entry did not match. */
  text: Map<number, number>; vector: Map<number, number>;
};
export type Reason = 'issue' | 'pull_request' | 'work' | 'file' | 'directory' | 'title' | 'tag' | 'text' | 'meaning' | 'importance';
export type Ranked = { id: number; score: number; reasons: Reason[] };

const categoryWeight: Record<string, number> = {
  specification: 8, design_policy: 8, design_decision: 5, known_issue: 6, open_item: 6, checkpoint: 4, session_summary: 2, github_context: 1,
};
export const terms = (value: string) => [...new Set(normalize(value).match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [])];
const directory = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

/**
 * Orders candidates by facts first: the same issue, pull request, work or file says more than similar wording. Text and
 * meaning count by position, because their raw scores have no common scale. Every point has a reason the caller can show.
 */
export function rank(candidates: Candidate[], hints: Hints, now: string): Ranked[] {
  const wanted = hints.query ? terms(hints.query) : [];
  const files = new Set(hints.files);
  const folders = new Set(hints.files.map(directory).filter(Boolean));
  return candidates.map(item => {
    const reasons: Reason[] = [];
    let score = categoryWeight[item.category] ?? 0;
    const add = (points: number, reason: Reason) => { score += points; reasons.push(reason); };
    if (item.issues.some(number => hints.issues.has(number))) add(40, 'issue');
    if (item.pulls.some(number => hints.pulls.has(number))) add(40, 'pull_request');
    if (item.work_id !== null && hints.works.has(item.work_id)) add(30, 'work');
    if (item.files.some(path => files.has(path) || path.endsWith('/') && hints.files.some(file => file.startsWith(path)))) add(35, 'file');
    else if (item.files.some(path => folders.has(directory(path)))) add(12, 'directory');
    const text = hints.text.get(item.id);
    if (text !== undefined) add(30 * 10 / (10 + text), 'text');
    const meaning = hints.vector.get(item.id);
    if (meaning !== undefined) add(30 * 10 / (10 + meaning), 'meaning');
    if (wanted.length) {
      const title = normalize(item.title);
      const found = wanted.filter(term => title.includes(term)).length;
      if (found) add(15 * found / wanted.length, 'title');
      if (item.tags.some(tag => wanted.includes(tag))) add(8, 'tag');
    }
    if (item.importance > 2) add(item.importance === 4 ? 25 : 10, 'importance');
    else if (item.importance === 1) score -= 10;
    score += item.certainty === 'verified' ? 5 : item.certainty === 'disputed' ? -10 : 0;
    const days = Math.max(0, Date.parse(now) - Date.parse(item.updated_at)) / 86_400_000;
    score += 10 * 0.5 ** (days / 60);
    return { id: item.id, score: Math.round(score * 10) / 10, reasons };
  }).sort((a, b) => b.score - a.score || b.id - a.id);
}

/** A rough size for budgeting. Japanese text uses about one token per character, other text about one per four. */
export function estimateTokens(value: unknown): number {
  let wide = 0;
  let narrow = 0;
  for (const character of typeof value === 'string' ? value : JSON.stringify(value) ?? '') {
    if (character.codePointAt(0)! > 0x2E7F) wide++; else narrow++;
  }
  return wide + Math.ceil(narrow / 4);
}

/** Overlap of three-letter pieces, from 0 to 1. It finds reworded copies in Japanese and English without a model. */
export function similarity(first: string, second: string): number {
  const pieces = (value: string) => {
    const text = [...normalize(value).replace(/[^\p{L}\p{N}]+/gu, '')];
    return new Set(text.length < 3 ? [text.join('')] : text.slice(2).map((_, index) => text.slice(index, index + 3).join('')));
  };
  const [a, b] = [pieces(first), pieces(second)];
  let shared = 0;
  for (const piece of a) if (b.has(piece)) shared++;
  return shared / (a.size + b.size - shared);
}
