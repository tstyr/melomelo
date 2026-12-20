import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseConfig } from '../src/config.js';
import { ConditionalFetch, nextPage } from '../src/github-cache.js';
import { GitHub, GitHubReader, collect, verifyRepositoryRenames } from '../src/github.js';
import { SharedMemory } from '../src/memory.js';
import { mcpFor } from '../src/mcp.js';
import { externalBody } from '../src/model.js';
import { GitHubSync } from '../src/sync.js';
import { acceptDelivery, listenWebhook, validSignature, webhookPath } from '../src/webhook.js';
import { alice, bob, fixture, makeIssue, rawConfig } from './fixtures.js';

const quiet = () => {};
const at = '2026-12-17T02:00:00Z';
const secret = 'webhook-fixture-secret-value';
const suspicious = 'token' + '=' + 'fixture-value-to-hide';

/** Serves GitHub detail endpoints with ETag, Link and quota headers. */
function detailServer() {
  const state = { calls: [] as Array<{ path: string; etag: string | null }>, down: false, version: 1, remaining: 4000 };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const etag = new Headers(init?.headers).get('if-none-match');
    state.calls.push({ path: url.pathname + url.search, etag });
    if (state.down) return Response.json({ message: 'down' }, { status: 500 });
    if (url.pathname.includes('/collaborators/')) return new Response(null, { status: 204 });
    const path = url.pathname.replace('/repos/team/alpha', '');
    const page = Number(url.searchParams.get('page') ?? 1);
    const user = { login: 'bob' };
    const body = `説明 ${state.version}\n${suspicious}\n続き`;
    const file = { filename: 'src/a.ts', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' };
    const routes: Record<string, unknown> = {
      '/issues/1': { ...makeIssue(1), body, user, labels: [{ name: 'bug' }, 'area'], comments: 21 },
      '/issues/1/comments': [{ id: page, user, body: 'コメント ' + page, created_at: at, updated_at: at }],
      '/pulls/2': { number: 2, title: 'pull', state: 'open', user, body, head: { sha: 'a'.repeat(40), ref: 'feature/x' }, base: { ref: 'main' },
        created_at: at, updated_at: at, additions: 2, deletions: 1, changed_files: 1, commits: 1, labels: [], mergeable_state: 'clean' },
      '/pulls/2/reviews': [{ id: 5, user, state: 'APPROVED', body: '良い', commit_id: 'a'.repeat(40), submitted_at: at },
        { id: 6, user, state: 'PENDING', body: '下書き' }],
      '/pulls/2/files': [file], '/pulls/2/comments': [{ id: 9, user, path: 'src/a.ts', line: null, original_line: 4, body: '確認', created_at: at }],
      '/issues/2/comments': [], '/pulls/2/commits': [{ sha: 'b'.repeat(40), author: user, commit: { message: '変更' } }],
      ['/commits/' + 'b'.repeat(40)]: { sha: 'b'.repeat(40), author: user, committer: null, parents: [{ sha: 'a'.repeat(40) }], files: [file],
        stats: { additions: 2, deletions: 1 }, commit: { message: '変更', author: { email: 'person@example.org' }, committer: { date: at } } },
    };
    if (!(path in routes)) return Response.json({}, { status: 404 });
    const tag = `"${path}-${page}-${state.version}"`;
    const headers: Record<string, string> = { etag: tag, 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(state.remaining),
      'x-ratelimit-reset': String(Date.parse('2026-12-17T03:30:00Z') / 1000) };
    if (path === '/issues/1/comments' && page === 1) {
      headers.link = '<https://api.github.com/x?per_page=20&page=2>; rel="next", <https://api.github.com/x?page=2>; rel="last"';
    }
    return etag === tag ? new Response(null, { status: 304, headers }) : Response.json(routes[path], { headers });
  };
  return { state, fetcher };
}

function details() {
  const f = fixture();
  const server = detailServer();
  const github = new GitHub('fixture-read-only-token', server.fetcher, undefined, () => Date.parse(f.clock.now()));
  return { ...f, ...server, github, reader: new GitHubReader(f.melo, github) };
}

test('同じ GitHub リポジトリの名前変更だけを許可し、プロジェクト ID と既存の記録を保つ', async () => {
  const f = fixture();
  try {
    const memory = await new SharedMemory(f.reader).save(alice, {
      project_id: 'alpha', category: 'specification',
      entry: { title: '検索仕様', summary: '検索結果の表示', body: '既存の仕様を保持する。' },
    });
    const raw = rawConfig();
    raw.projects[0]!.repo = 'renamed';
    const candidate = parseConfig(raw);
    let location = 'https://other.example/repositories/451';
    const paths: string[] = [];
    const github = new GitHub('fixture-token', async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api.github.com');
      paths.push(url.pathname);
      if (url.pathname === '/repos/team/renamed') return Response.json({ id: 451, full_name: 'Team/Renamed' });
      assert.equal(url.pathname, '/repos/team/alpha');
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 301, headers: { location } });
    });
    assert.throws(() => f.store.configure(candidate), /リポジトリ ID/);
    await assert.rejects(verifyRepositoryRenames(candidate, f.store, github), /名前変更/);
    location = 'https://api.github.com/repositories/452';
    await assert.rejects(verifyRepositoryRenames(candidate, f.store, github), /名前変更/);
    assert.equal(f.store.projectRepositoryKey('alpha'), 'team/alpha');
    location = 'https://api.github.com/repositories/451';
    f.store.configure(candidate, await verifyRepositoryRenames(candidate, f.store, github));
    assert.equal(f.store.projectRepositoryKey('alpha'), 'team/renamed');
    assert.equal(f.store.projectRepositoryKey('beta'), 'team/beta');
    assert.equal((await new SharedMemory(f.reader).get(bob, { project_id: 'alpha', memory_id: memory.memory_id })).revision, 1);
    f.store.configure(candidate, await verifyRepositoryRenames(candidate, f.store, github));
    assert.deepEqual(paths, Array.from({ length: 3 }, () => ['/repos/team/renamed', '/repos/team/alpha']).flat());
  } finally { f.store.db.close(); }
});

test('Issue・PR・コミットの詳細を取得し、機密らしい行だけを伏せてメールアドレスを含めない', async () => {
  const f = details();
  try {
    const issue = await f.reader.issueDetail(f.project, 1, 1);
    assert.equal(issue.data?.body.text, '説明 1\n［機密情報の可能性があるため非表示］\n続き');
    assert.equal(issue.data?.body.redacted, true);
    assert.deepEqual(issue.data?.labels, ['bug', 'area']);
    assert.equal(issue.data?.comments?.next_page, 2);
    assert.equal((await f.reader.issueDetail(f.project, 1, 2)).data?.comments?.next_page, null);
    const pull = await f.reader.pullDetail(f.project, 2, ['reviews', 'comments', 'review_comments', 'files', 'commits'], 1, true);
    const data = pull.data as unknown as { reviews: { items: unknown[] }; files: { items: Array<{ patch: { text: string } }> };
      review_comments: { items: Array<{ line: number; outdated: boolean }> }; base: string };
    assert.equal(data.reviews.items.length, 1);
    assert.match(data.files.items[0]!.patch.text, /\+b/);
    assert.deepEqual(data.review_comments.items.map(item => [item.line, item.outdated]), [[4, true]]);
    const commit = await f.reader.commit(f.project, 'b'.repeat(40));
    assert.equal(commit.data?.files.items[0]?.patch, undefined);
    assert.doesNotMatch(JSON.stringify([issue, pull, commit]), /fixture-value-to-hide|person@example/);
    await assert.rejects(f.reader.commit(f.project, 'c'.repeat(40)), /参照できません/);
  } finally { f.store.db.close(); }
});

test('条件付きリクエストで 304 を再利用し、障害時は取得時刻付きの古いデータと区別する', async () => {
  const f = details();
  try {
    const first = await f.reader.issueDetail(f.project, 1);
    f.clock.advance(30);
    const second = await f.reader.issueDetail(f.project, 1);
    assert.match(f.state.calls.at(-1)!.etag!, /issues\/1/);
    assert.deepEqual(second.data, first.data);
    assert.equal(second.stale, false);
    assert.notEqual(second.fetched_at, first.fetched_at);
    const usage = f.github.usage();
    assert.equal(usage.not_modified, 1);
    assert.deepEqual([usage.rate_limit?.limit, usage.rate_limit?.remaining], [5000, 4000]);
    f.state.version = 2;
    assert.match((await f.reader.issueDetail(f.project, 1)).data!.body.text, /説明 2/);
    const current = f.clock.now();
    f.state.down = true;
    f.clock.advance(60);
    const old = await f.reader.issueDetail(f.project, 1);
    assert.deepEqual([old.source, old.stale, old.fetched_at], ['cache', true, current]);
    const missing = await f.reader.pullDetail(f.project, 2);
    assert.deepEqual([missing.source, missing.stale, missing.fetched_at, missing.data], ['unavailable', true, null, null]);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM snapshots WHERE data LIKE '%説明%'").get()?.n, 0);
  } finally { f.store.db.close(); }
});

test('キャッシュは容量を守り、一時エラーを一度だけ再試行し、次ページを Link から決める', async () => {
  let calls = 0;
  let failures = 1;
  const limits = { entries: 2, bytes: 100, entry: 60, retryMs: 1 };
  const cache = new ConditionalFetch(async (input, init) => {
    calls++;
    if (failures-- > 0) return new Response(null, { status: 503 });
    const url = String(input);
    return new Headers(init?.headers).has('if-none-match') ? new Response(null, { status: 304 })
      : new Response('x'.repeat(url.endsWith('big') ? 80 : 45), { headers: { etag: '"1"' } });
  }, Date.now, limits);
  const size = async (url: string) => (await (await cache.fetch('https://api.github.com/' + url)).text()).length;
  assert.equal(await size('a'), 45);
  assert.deepEqual([calls, cache.usage.retried], [2, 1]);
  for (const url of ['a', 'b', 'c', 'big']) await size(url);
  assert.equal(cache.usage.not_modified, 1);
  await size('a');
  await size('big');
  assert.equal(cache.usage.not_modified, 1);
  failures = 5;
  assert.equal((await cache.fetch('https://api.github.com/a')).status, 503);
  const before = calls;
  await assert.rejects(new ConditionalFetch(async () => { calls++; throw new TypeError('network'); }, Date.now, limits)
    .fetch('https://api.github.com/a'));
  assert.equal(calls, before + 2);
  assert.equal(nextPage('<https://api.github.com/x?page=1>; rel="prev", <https://api.github.com/x?page=3&per_page=5>; rel="next"'), 3);
  assert.equal(nextPage('<https://api.github.com/x?page=1>; rel="first"'), null);
  // A short page that still announces a successor must not end the collection.
  assert.deepEqual(await collect(async page => ({ rows: [page], next: page < 3 ? page + 1 : null })), [1, 2, 3]);
  const block = externalBody('a\n-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END ' + 'PRIVATE KEY-----\nb', 100);
  assert.deepEqual([block.text, block.redacted], ['a\n［機密情報の可能性があるため非表示］\nb', true]);
});

test('利用枠が残り少ない間は次の定期同期をリセット時刻まで待つ', async () => {
  const f = fixture();
  try {
    const github = new GitHub('fixture-read-only-token', async (input, init) => {
      const response = await f.fetcher(input, init);
      const headers = new Headers(response.headers);
      for (const [name, value] of [['limit', '5000'], ['remaining', '100'], ['reset', String(Date.parse(f.clock.now()) / 1000 + 900)]] as const) {
        headers.set('x-ratelimit-' + name, value);
      }
      return new Response(response.status === 204 ? null : await response.text(), { status: response.status, headers });
    }, undefined, () => Date.parse(f.clock.now()));
    await new GitHubSync(f.melo, github, quiet).sync(f.project);
    assert.equal(f.store.getSync('alpha').next_at, '2026-12-17T03:15:01.000Z');
  } finally { f.store.db.close(); }
});

function delivery(body: object, event = 'issues', id: string = randomUUID(), key = secret) {
  const raw = Buffer.from(JSON.stringify(body));
  return { raw, headers: { 'x-github-event': event, 'x-github-delivery': id,
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(raw).digest('hex') } };
}

test('Webhook は署名を検証し、配信 ID と本文の両方で再送とリプレイを排除する', () => {
  const f = fixture();
  try {
    const triggered: string[] = [];
    const options = { config: f.config, store: f.store, secret, now: f.clock.now, trigger: (id: string) => { triggered.push(id); }, log: quiet };
    const send = (item: ReturnType<typeof delivery>) => acceptDelivery(options, item.headers, item.raw);
    const payload = { action: 'opened', repository: { full_name: 'Team/Alpha' }, n: 1 };
    const original = delivery(payload);
    assert.equal(send(original), 202);
    assert.equal(send(original), 200);
    assert.equal(send(delivery(payload)), 200);
    assert.equal(send(delivery({ ...payload, n: 2 })), 202);
    assert.equal(send(delivery({ ...payload, n: 3 }, 'issues', randomUUID(), 'another-secret')), 401);
    assert.equal(acceptDelivery(options, { ...original.headers, 'x-hub-signature-256': undefined }, original.raw), 401);
    assert.equal(send({ ...original, raw: Buffer.concat([original.raw, Buffer.from(' ')]) }), 401);
    assert.equal(send(delivery({ ...payload, n: 4 }, 'issues', 'not-a-delivery')), 400);
    assert.equal(send(delivery({ repository: { full_name: 'team/unknown' } })), 204);
    assert.equal(send(delivery(payload, 'ping')), 204);
    assert.equal(send(delivery(payload, 'star')), 204);
    assert.deepEqual(triggered, ['alpha', 'alpha']);
    assert.equal(validSignature(secret, original.raw, 'sha1=' + 'a'.repeat(40)), false);
  } finally { f.store.db.close(); }
});

test('Webhook は同期を早め、障害中のバックオフを守り、再起動後も未処理の配信を同期する', async () => {
  const f = fixture();
  try {
    const sync = new GitHubSync(f.melo, f.github, quiet);
    const options = { config: f.config, store: f.store, secret, now: f.clock.now, trigger: (id: string) => sync.request(id), log: quiet };
    let n = 0;
    const deliver = () => {
      const item = delivery({ repository: { full_name: 'team/alpha' }, n: n++ });
      return acceptDelivery(options, item.headers, item.raw);
    };
    const pending = () => Number(f.store.db.prepare('SELECT count(*) AS n FROM webhook_deliveries WHERE handled_at IS NULL').get()?.n);
    await sync.sync(f.project);
    const scheduled = f.store.getSync('alpha').next_at!;
    f.clock.advance(20);
    assert.equal(deliver(), 202);
    assert.ok(f.store.getSync('alpha').next_at! < scheduled);
    f.cases.failure = { status: 503 };
    await sync.sync(f.project);
    const backoff = f.store.getSync('alpha').next_at;
    assert.equal(pending(), 1);
    assert.equal(deliver(), 202);
    assert.equal(f.store.getSync('alpha').next_at, backoff);
    f.cases.failure = null;
    f.clock.advance(181);
    await sync.sync(f.project);
    assert.equal(pending(), 0);
    f.clock.advance(20);
    f.store.db.prepare("INSERT INTO webhook_deliveries(id,body_hash,project_id,event,created_at) VALUES ('x','y','alpha','push',?)").run(f.clock.now());
    const restarted = new GitHubSync(f.melo, f.github, quiet);
    restarted.resume();
    await Promise.all([restarted.sync(f.project), restarted.sync(f.project)]);
    assert.equal(pending(), 0);
  } finally { f.store.db.close(); }
});

test('Webhook の受信口はループバックの指定経路だけを扱い、外部公開の設定を拒否する', async () => {
  const f = fixture();
  f.config.webhook = { host: '127.0.0.1', port: 0 };
  const server = await listenWebhook({ config: f.config, store: f.store, secret, now: f.clock.now, trigger: quiet, log: quiet });
  try {
    const base = 'http://127.0.0.1:' + server.port;
    const item = delivery({ repository: { full_name: 'team/alpha' } });
    const post = (path: string, body: Buffer, headers: Record<string, string>) =>
      fetch(base + path, { method: 'POST', body: new Uint8Array(body), headers }).then(response => response.status);
    assert.equal(await post(webhookPath, item.raw, item.headers), 202);
    assert.equal(await post(webhookPath, item.raw, { ...item.headers, 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }), 401);
    assert.equal(await post('/other', item.raw, item.headers), 404);
    assert.equal((await fetch(base + webhookPath)).status, 405);
    assert.equal(await post(webhookPath, Buffer.alloc(2 * 1024 * 1024 + 1), item.headers).catch(() => 413), 413);
    assert.throws(() => parseConfig({ ...rawConfig(), webhook: { host: '0.0.0.0', port: 9000 } }), /webhook/);
    assert.equal(parseConfig({ ...rawConfig(), webhook: { port: 9000 } }).webhook?.host, '127.0.0.1');
  } finally { await server.close(); f.store.db.close(); }
});

test('MCP はエラーを構造化し、期限を守り、接続状態を権限の範囲で返す', async () => {
  const f = details();
  async function connect(actor: string, reader = f.reader, deadline?: number) {
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'fixture', version: '1' });
    await Promise.all([mcpFor(actor, reader, quiet, deadline).connect(left), client.connect(right)]);
    return client;
  }
  const failure = async (client: Client, name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, true);
    const error = (response.structuredContent as { error: { code: string; message: string; retryable: boolean;
      fields?: Array<{ path: string; message: string }> } }).error;
    assert.equal((response.content as Array<{ text: string }>)[0]!.text, error.message);
    return error;
  };
  const a = await connect(alice);
  const b = await connect(bob);
  try {
    const status = async (client: Client) => ((await client.callTool({ name: 'get_connection_status', arguments: {} })).structuredContent as {
      data: { server: { schema_version: number; features: string[] }; projects: Array<{ id: string }>; webhook_enabled: boolean } }).data;
    assert.deepEqual((await status(a)).projects.map(row => row.id), ['alpha', 'beta']);
    const second = await status(b);
    assert.deepEqual(second.projects.map(row => row.id), ['alpha']);
    assert.ok(second.server.features.includes('structured_errors'));
    assert.equal(second.webhook_enabled, false);
    assert.equal((await failure(b, 'get_project_status', { project_id: 'beta' })).code, 'not_available');
    assert.equal((await failure(b, 'get_pull_request', { project_id: 'beta', number: 2 })).code, 'not_available');
    const rejected = await failure(a, 'start_work', { project_id: 'alpha', agent: 'Codex', title: suspicious });
    assert.deepEqual([rejected.code, rejected.fields?.map(field => field.path)], ['invalid_input', ['title']]);
    assert.match(rejected.message, /title 秘密情報/);
    const forged = await failure(a, 'start_work', { project_id: 'alpha', agent: 'Codex', title: 'x', private_key_name: 1 });
    assert.doesNotMatch(JSON.stringify(forged), /private_key_name/);
    assert.equal((await failure(a, 'future_tool', {})).code, 'not_available');
    assert.doesNotMatch(JSON.stringify(rejected), /fixture-value/);
    await a.callTool({ name: 'start_work', arguments: { project_id: 'alpha', agent: 'Codex', title: 'A', request_id: 'conflict-1' } });
    assert.equal((await failure(a, 'start_work', { project_id: 'alpha', agent: 'Codex', title: 'B', request_id: 'conflict-1' })).code, 'conflict');
    const body = await a.callTool({ name: 'get_issue', arguments: { project_id: 'alpha', number: 1, detail: true } });
    assert.match(JSON.stringify(body.structuredContent), /説明 1/);
    const slow = new GitHubReader(f.melo, new GitHub('fixture-read-only-token', () => new Promise(() => {})));
    const c = await connect(alice, slow, 50);
    const late = await failure(c, 'start_work', { project_id: 'alpha', agent: 'Codex', title: 'C' });
    assert.deepEqual([late.code, late.retryable], ['timeout', true]);
    await c.close();
  } finally {
    await a.close();
    await b.close();
    f.store.db.close();
  }
});
