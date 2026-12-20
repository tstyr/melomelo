import { setTimeout as sleep } from 'node:timers/promises';

export type RateLimit = { limit: number; remaining: number; reset_at: string; observed_at: string };
type Entry = { etag: string; body: string; headers: [string, string][]; size: number };

const kept = ['content-type', 'link', 'etag', 'last-modified'];
const transient = new Set([502, 503, 504]);

/**
 * Conditional GitHub reads. Responses stay in memory only, so private repository text is not written to SQLite.
 * One instance belongs to one credential. Project authorization happens before a request reaches this class.
 */
export class ConditionalFetch {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  readonly usage = { requests: 0, not_modified: 0, retried: 0 };
  rate: RateLimit | null = null;

  constructor(private readonly fetcher: typeof fetch, private readonly time: () => number,
    private readonly limits = { entries: 300, bytes: 8 * 1024 * 1024, entry: 1024 * 1024, retryMs: 300 }) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const readable = (init?.method ?? 'GET').toUpperCase() === 'GET';
    const cached = readable ? this.entries.get(url) : undefined;
    const headers = new Headers(init?.headers);
    if (cached) headers.set('if-none-match', cached.etag);
    const response = await this.attempt(url, { ...init, headers }, readable);
    this.observe(response.headers);
    if (response.status === 304 && cached) {
      this.usage.not_modified++;
      this.entries.delete(url);
      this.entries.set(url, cached);
      return new Response(cached.body, { status: 200, headers: cached.headers });
    }
    const etag = response.headers.get('etag');
    if (!readable || response.status !== 200 || !etag) {
      if (cached && (response.status === 404 || response.status === 410)) this.remove(url);
      return response;
    }
    const body = await response.text();
    const entry = { etag, body, size: Buffer.byteLength(body), headers: kept.flatMap(name => {
      const value = response.headers.get(name);
      return value === null ? [] : [[name, value] as [string, string]];
    }) };
    this.remove(url);
    if (entry.size <= this.limits.entry) {
      this.entries.set(url, entry);
      this.bytes += entry.size;
      for (const oldest of this.entries.keys()) {
        if (this.entries.size <= this.limits.entries && this.bytes <= this.limits.bytes) break;
        this.remove(oldest);
      }
    }
    return new Response(body, { status: 200, headers: response.headers });
  };

  private async attempt(url: string, init: RequestInit, readable: boolean) {
    this.usage.requests++;
    const again = async () => {
      this.usage.retried++;
      this.usage.requests++;
      await sleep(this.limits.retryMs + Math.random() * this.limits.retryMs, undefined, { signal: init.signal ?? undefined });
      return await this.fetcher(url, init);
    };
    let response: Response;
    try { response = await this.fetcher(url, init); }
    catch (error) {
      if (!readable || init.signal?.aborted) throw error;
      return await again();
    }
    if (!readable || !transient.has(response.status) || response.headers.has('retry-after')) return response;
    await response.body?.cancel();
    return await again();
  }

  private remove(url: string) {
    const entry = this.entries.get(url);
    if (entry && this.entries.delete(url)) this.bytes -= entry.size;
  }

  private observe(headers: Headers) {
    const limit = Number(headers.get('x-ratelimit-limit') ?? NaN);
    const remaining = Number(headers.get('x-ratelimit-remaining') ?? NaN);
    const reset = Number(headers.get('x-ratelimit-reset') ?? NaN);
    if (![limit, remaining, reset].every(Number.isSafeInteger) || limit <= 0) return;
    this.rate = { limit, remaining, reset_at: new Date(reset * 1000).toISOString(), observed_at: new Date(this.time()).toISOString() };
  }
}

/** Page number of the next page, taken from the Link header instead of the number of returned rows. */
export function nextPage(link: string | undefined | null): number | null {
  for (const part of (link ?? '').split(',')) {
    const match = /<([^>]+)>\s*;.*\brel="next"/.exec(part);
    const page = match && Number(new URL(match[1]!).searchParams.get('page'));
    if (page && Number.isSafeInteger(page)) return page;
  }
  return null;
}
