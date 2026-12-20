import type { Config } from './config.js';
import type { Store } from './storage.js';

type Settings = NonNullable<Config['embedding']>;
type Log = (event: string, data?: Record<string, string | number>) => void;
type Kind = 'query' | 'passage';

/** Calls an embedding server on this machine. The request shape is the one llama.cpp and Ollama both accept. */
async function embed(settings: Settings, texts: string[], kind: Kind, timeout: number, fetcher: typeof fetch): Promise<Float32Array[]> {
  const prefix = kind === 'query' ? settings.queryPrefix : settings.passagePrefix;
  const response = await fetcher(settings.url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: settings.model, input: texts.map(text => prefix + text) }),
  });
  if (!response.ok) throw new Error('embedding status');
  const body = await response.json() as { data?: Array<{ index?: number; embedding?: unknown }> };
  if (!Array.isArray(body.data) || body.data.length !== texts.length) throw new Error('embedding shape');
  const result: Float32Array[] = new Array(texts.length);
  for (const [position, row] of body.data.entries()) {
    const values = row.embedding;
    const index = row.index ?? position;
    if (!Array.isArray(values) || values.length < 2 || values.length > 4096 || !values.every(Number.isFinite) || index < 0 || index >= texts.length) {
      throw new Error('embedding shape');
    }
    const vector = Float32Array.from(values as number[]);
    const length = Math.hypot(...vector);
    if (!length) throw new Error('embedding shape');
    result[index] = vector.map(value => value / length);
  }
  if (result.some(vector => !vector) || Object.keys(result).length !== texts.length) throw new Error('embedding shape');
  return result;
}

const batch = 8;
const decode = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

/**
 * Optional meaning search. Writes never wait for it: saved records are picked up afterwards, and while the model is
 * missing, busy or broken every search uses the full text index alone.
 */
export class MemoryIndex {
  private failures = 0;
  private retryAt = 0;
  private running = false;
  constructor(readonly store: Store, readonly settings: Settings, readonly log: Log = () => {}, readonly fetcher: typeof fetch = fetch,
    readonly clock = Date.now) {}

  get available() { return this.failures === 0; }

  pending(): number {
    return Number(this.store.db.prepare(`SELECT count(*) AS n FROM memory_entries AS e LEFT JOIN memory_vectors AS v ON v.memory_id=e.id
      WHERE v.memory_id IS NULL OR v.revision<>e.latest_revision OR v.model<>?`).get(this.settings.model)?.n);
  }

  /** Embeds one small batch. The caller repeats it, so a large backlog never blocks the process for long. */
  async tick(): Promise<number> {
    if (this.running || this.clock() < this.retryAt) return 0;
    this.running = true;
    try {
      const rows = this.store.db.prepare(`SELECT e.id,r.revision,r.title,r.summary,r.body FROM memory_entries AS e
        JOIN memory_revisions AS r ON r.memory_id=e.id AND r.revision=e.latest_revision LEFT JOIN memory_vectors AS v ON v.memory_id=e.id
        WHERE v.memory_id IS NULL OR v.revision<>e.latest_revision OR v.model<>? ORDER BY e.id DESC LIMIT ?`)
        .all(this.settings.model, batch) as Array<{ id: number; revision: number; title: string; summary: string; body: string }>;
      if (!rows.length) return 0;
      const vectors = await embed(this.settings, rows.map(row => [row.title, row.summary, row.body].join('\n').slice(0, 2000)), 'passage', 60_000, this.fetcher);
      this.store.transaction(() => {
        for (const [index, row] of rows.entries()) {
          this.store.db.prepare(`INSERT INTO memory_vectors VALUES (?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET
            revision=excluded.revision,model=excluded.model,vector=excluded.vector`)
            .run(row.id, row.revision, this.settings.model, new Uint8Array(vectors[index]!.buffer));
        }
      });
      if (this.failures) this.log('embedding_recovered');
      this.failures = 0;
      return rows.length;
    } catch {
      this.fail();
      return 0;
    } finally { this.running = false; }
  }

  private fail() {
    if (!this.failures) this.log('embedding_unavailable', { reason: '全文検索だけで継続します' });
    this.retryAt = this.clock() + Math.min(900_000, 15_000 * 2 ** Math.min(this.failures++, 6));
  }

  /** The closest current records, best first. Null means that the caller continues with text alone. */
  async nearest(projectId: string, text: string, status: string, limit: number): Promise<number[] | null> {
    if (this.clock() < this.retryAt) return null;
    let query: Float32Array;
    try { query = (await embed(this.settings, [text.slice(0, 2000)], 'query', this.settings.queryTimeoutMs, this.fetcher))[0]!; }
    catch { this.fail(); return null; }
    const found: Array<{ id: number; score: number }> = [];
    for (const row of this.store.db.prepare(`SELECT v.memory_id AS id,v.vector FROM memory_vectors AS v
      JOIN memory_entries AS e ON e.id=v.memory_id AND e.latest_revision=v.revision WHERE e.project_id=? AND e.status=? AND v.model=?`)
      .iterate(projectId, status, this.settings.model) as Iterable<{ id: number; vector: Uint8Array }>) {
      const vector = decode(row.vector);
      if (vector.length !== query.length) continue;
      let score = 0;
      for (let index = 0; index < query.length; index++) score += query[index]! * vector[index]!;
      if (score >= this.settings.minSimilarity) found.push({ id: row.id, score });
    }
    return found.sort((a, b) => b.score - a.score || b.id - a.id).slice(0, limit).map(item => item.id);
  }
}
