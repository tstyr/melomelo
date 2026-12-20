import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { parseConfig } from '../src/config.js';
import { MemoryIndex } from '../src/embedding.js';
import { SharedMemory } from '../src/memory.js';
import { estimateTokens, rank, similarity } from '../src/ranking.js';
import type { Candidate, Hints } from '../src/ranking.js';
import { Sessions } from '../src/sessions.js';
import { alice, bob, fixture, rawConfig } from './fixtures.js';

const alpha = { project_id: 'alpha' };
const entry = (title: string, extra: Record<string, unknown> = {}) => ({ title, summary: title + 'の概要', body: title + 'の本文', ...extra });
type Fixture = ReturnType<typeof fixture>;
const saver = (f: Fixture, app = new SharedMemory(f.reader)) => async (title: string, extra: Record<string, unknown> = {}, category = 'specification') =>
  (await app.save(alice, { ...alpha, category, entry: entry(title, extra) })).memory_id;

test('作業に合わせたコンテキストは Issue・ファイル・作業の一致を優先し、理由とトークン上限を示す', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const work = f.melo.start(alice, { ...alpha, title: '再接続', agent: 'Codex', issue: 18, branch: 'feat/reconnect' }).work.id;
    const byIssue = await save('接続の復旧手順', { github_refs: [{ kind: 'issue', number: 18 }] });
    const byFile = await save('ソケットの扱い', { files: ['src/net/'] });
    const byWork = await save('再接続の途中経過', { work_id: work }, 'checkpoint');
    const byText = await save('指数バックオフで再試行する間隔');
    for (let index = 0; index < 30; index++) await save('無関係な記録 ' + index, { body: 'x'.repeat(400) }, 'session_summary');
    const result = await app.context(bob, { ...alpha, task: 'バックオフの再試行間隔を直す', issue: 18, branch: 'feat/reconnect', files: ['src/net/socket.ts'], max_tokens: 1500 });
    assert.ok('budget' in result);
    assert.deepEqual(new Set(result.memory.slice(0, 4).map(item => item.memory_id)), new Set([byIssue, byFile, byWork, byText]));
    const reasons = (id: number) => result.memory.find(item => item.memory_id === id)?.reasons;
    assert.ok(reasons(byIssue)?.includes('issue'));
    assert.ok(reasons(byFile)?.includes('file'));
    assert.ok(reasons(byWork)?.includes('work'));
    assert.ok(reasons(byText)?.includes('text'));
    assert.equal(result.memory.find(item => item.memory_id === byIssue)?.body, '接続の復旧手順の本文');
    assert.ok(result.budget.estimated_tokens <= 1500 && result.budget.omitted_memory > 0);
    assert.ok(estimateTokens({ memory: result.memory, work: result.active_work, handoffs: result.recent_handoffs }) <= 1500);
    assert.equal(result.focus.meaning_search, false);
    const small = await app.context(bob, { ...alpha, max_tokens: 300 });
    assert.ok(estimateTokens(small) < estimateTokens(result) && 'budget' in small && small.budget.estimated_tokens <= 300);
    // Calls without the new inputs keep the earlier result: one record per category.
    const plain = await app.context(bob, alpha);
    assert.deepEqual(plain.memory.map(item => item.category), ['specification', 'session_summary', 'checkpoint']);
    assert.equal('budget' in plain, false);
  } finally { f.store.db.close(); }
});

test('ブランチだけを渡すと、自分のセッションの変更ファイルから関連する記録を選ぶ', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const target = await save('描画の制約', { files: ['src/view.ts'] });
    await save('新しい別件');
    const sync = (actor: string, id: string) => new Sessions(f.reader).sync(actor, { ...alpha, session_id: id, sequence: 1, client: 'Codex',
      source: 'local_agent', started_at: f.clock.now(), activity_at: f.clock.now(), state: 'running', branch: 'feat/view', files: [{ path: 'src/view.ts', status: 'modified' }] });
    await sync(bob, '11111111-1111-4111-8111-111111111111');
    const other = await app.context(alice, { ...alpha, branch: 'feat/view' });
    assert.ok('focus' in other && other.focus.files === 0);
    const own = await app.context(bob, { ...alpha, branch: 'feat/view' });
    assert.ok('focus' in own && own.focus.files === 1 && own.memory[0]?.memory_id === target);
  } finally { f.store.db.close(); }
});

test('検索は関連度順に理由と確度を返し、Issue・ファイル・重要度・検証状態で絞り込む', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const named = await save('キャッシュの失効規則', { importance: 'high', files: ['src/cache.ts', 'docs/'] });
    f.clock.advance(60);
    const mentioned = await save('通信の概要', { body: 'ここではキャッシュにも触れる', github_refs: [{ kind: 'pull_request', number: 7 }] });
    const search = async (input: object) => (await app.search(bob, { ...alpha, ...input })).items.map(item => item.memory_id);
    assert.deepEqual(await search({ query: 'キャッシュ' }), [named, mentioned]);
    assert.deepEqual(await search({ query: 'キャッシュ', sort: 'updated' }), [mentioned, named]);
    assert.deepEqual(await search({ pull_request: 7 }), [mentioned]);
    assert.deepEqual(await search({ file: 'docs/guide.md' }), [named]);
    assert.deepEqual(await search({ file: 'src/cache.tsx' }), []);
    assert.deepEqual(await search({ min_importance: 'high' }), [named]);
    assert.deepEqual(await search({ verified_only: true }), []);
    await app.verify(bob, { ...alpha, memory_id: mentioned, revision: 1, outcome: 'confirmed', evidence_commit: 'A'.repeat(40) });
    const [hit] = (await app.search(bob, { ...alpha, verified_only: true })).items;
    assert.equal(hit?.memory_id, mentioned);
    assert.equal(hit?.certainty, 'verified');
    assert.equal(hit?.last_verified_at, f.clock.now());
    const page = await app.search(bob, { ...alpha, query: 'キャッシュ', limit: 1 });
    assert.equal(page.next_page, 2);
    assert.deepEqual((await app.search(bob, { ...alpha, query: 'キャッシュ', limit: 1, page: 2 })).items.map(item => item.memory_id), [mentioned]);
  } finally { f.store.db.close(); }
});

test('検証は特定の版に付き、改訂で未検証に戻る。矛盾と置き換えを記録し、古い仕様も取得できる', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const old = await save('認証は週次で更新', { importance: 'critical', files: ['src/auth.ts'], source: { kind: 'human', detail: '定例で合意' }, evidence_commit: 'b'.repeat(40) });
    const next = await save('認証は日次で更新');
    const verify = { ...alpha, memory_id: old, revision: 1, outcome: 'confirmed', note: '設定を確認', request_id: 'verify-retry-1' };
    assert.deepEqual(await app.verify(bob, verify), await app.verify(bob, verify));
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_checks').get()?.n, 1);
    const revised = { ...alpha, memory_id: old, expected_revision: 1, entry: entry('認証は週次で更新', { body: '条件を追記' }) };
    await app.revise(alice, revised);
    let detail = await app.get(bob, { ...alpha, memory_id: old });
    assert.equal(detail.certainty, 'unverified');
    // A client that does not know these fields must not reset them.
    assert.equal(detail.importance, 'critical');
    assert.deepEqual(detail.files, ['src/auth.ts']);
    assert.equal(detail.source, null);
    assert.equal((await app.get(bob, { ...alpha, memory_id: old, revision: 1 })).checks.length, 1);
    await assert.rejects(app.verify(bob, { ...verify, request_id: 'verify-retry-2' }), /版が更新/);

    await app.link(bob, { ...alpha, memory_id: next, target_id: old, kind: 'contradicts' });
    await app.link(bob, { ...alpha, memory_id: old, target_id: next, kind: 'contradicts' });
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_links').get()?.n, 1);
    const context = await app.context(bob, { ...alpha, task: '認証の更新頻度' });
    assert.deepEqual(context.memory.map(item => item.certainty), ['disputed', 'disputed']);
    assert.ok(context.memory.every(item => 'contradicts' in item));
    await app.archive(alice, { ...alpha, memory_id: old, expected_revision: 2, reason: '日次へ変更', superseded_by: next });
    detail = await app.get(bob, { ...alpha, memory_id: old });
    assert.equal(detail.body, '条件を追記');
    assert.ok(detail.links.some(link => link.kind === 'superseded_by' && link.memory_id === next));
    const replacement = await app.get(bob, { ...alpha, memory_id: next });
    assert.ok(replacement.links.some(link => link.kind === 'supersedes' && link.status === 'archived'));
    assert.equal(replacement.certainty, 'unverified');
    assert.deepEqual((await app.search(bob, { ...alpha, query: '週次', status: 'archived' })).items.map(item => item.memory_id), [old]);
    await assert.rejects(app.archive(alice, { ...alpha, memory_id: next, expected_revision: 1, reason: '誤り', superseded_by: old }), /有効な別の記録/);
  } finally { f.store.db.close(); }
});

test('同じ記録の保存を拒否し、よく似た記録は保存して知らせる。別プロジェクトの記録は関連づけない', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const first = await save('画像の読み込みに失敗したら再試行する');
    await assert.rejects(save('画像の読み込みに失敗したら再試行する'), /共有メモリ #1/);
    const near = await app.save(alice, { ...alpha, category: 'specification', entry: entry('画像の読み込みに失敗した場合は再試行する') });
    assert.deepEqual(near.similar.map(item => item.memory_id), [first]);
    const distinct = await app.save(alice, { ...alpha, category: 'specification', entry: entry('配信の間隔') });
    assert.deepEqual(distinct.similar, []);
    const secret = await app.save(alice, { project_id: 'beta', category: 'specification', entry: entry('画像の読み込みに失敗したら再試行する') });
    assert.deepEqual(secret.similar, []);
    await assert.rejects(app.link(alice, { ...alpha, memory_id: first, target_id: secret.memory_id, kind: 'related' }), /参照または更新/);
    await assert.rejects(app.archive(alice, { ...alpha, memory_id: first, expected_revision: 1, reason: 'x', superseded_by: secret.memory_id }), /参照または更新/);
    for (const files of [['../x'], ['/etc/passwd'], ['C:/x'], ['a//b']]) await assert.rejects(save('パス', { files }));
  } finally { f.store.db.close(); }
});

/** Three topics stand in for meaning. Real model quality is outside this test. */
async function modelServer() {
  const topics = [/接続|通信|ネットワーク|offline/i, /画像|写真|サムネイル/, /課金|支払/];
  const state = { calls: [] as string[][], failing: false, delay: 0 };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; }).on('end', () => void (async () => {
      const input = (JSON.parse(body) as { input: string[] }).input;
      state.calls.push(input);
      if (state.delay) await new Promise(resolve => setTimeout(resolve, state.delay));
      response.writeHead(state.failing ? 500 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: input.map((text, index) => ({ index, embedding: [...topics.map(topic => Number(topic.test(text))), 0.01] })) }));
    })());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/embeddings`, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

test('ローカル埋め込みは保存を待たせず、言い換えを補い、停止中は全文検索で継続する', async () => {
  const f = fixture();
  const model = await modelServer();
  try {
    let now = 0;
    const settings = { url: model.url, model: 'fixture', queryPrefix: 'query: ', passagePrefix: 'passage: ', minSimilarity: 0.5, queryTimeoutMs: 200 };
    const events: string[] = [];
    const index = new MemoryIndex(f.store, settings, event => events.push(event), fetch, () => now);
    f.melo.memoryIndex = index;
    const app = new SharedMemory(f.reader);
    const save = saver(f, app);
    const network = await save('ネットワークの復旧');
    const image = await save('画像の読み込み');
    await app.save(alice, { project_id: 'beta', category: 'specification', entry: entry('通信の秘密') });
    assert.equal(model.state.calls.length, 0);
    assert.equal(index.pending(), 3);
    assert.equal(await index.tick(), 3);
    assert.equal(await index.tick(), 0);
    assert.ok(model.state.calls[0]!.every(text => text.startsWith('passage: ')));

    const found = await app.search(bob, { ...alpha, query: '接続' });
    assert.equal(found.meaning_search, true);
    assert.deepEqual(found.items.map(item => [item.memory_id, 'reasons' in item && item.reasons]), [[network, ['meaning']]]);
    assert.deepEqual(model.state.calls.at(-1), ['query: 接続']);
    const context = await app.context(bob, { ...alpha, task: '写真が出ない' });
    assert.equal(context.memory[0]?.memory_id, image);

    await app.revise(alice, { ...alpha, memory_id: image, expected_revision: 1, entry: entry('支払いの表示') });
    assert.deepEqual((await app.search(bob, { ...alpha, query: '写真' })).items, []);
    await index.tick();
    assert.deepEqual((await app.search(bob, { ...alpha, query: '課金' })).items.map(item => item.memory_id), [image]);

    model.state.delay = 1000;
    const started = performance.now();
    const slow = await app.search(bob, { ...alpha, query: 'ネットワーク' });
    assert.ok(performance.now() - started < 900);
    assert.equal(slow.meaning_search, false);
    assert.deepEqual(slow.items.map(item => item.memory_id), [network]);
    model.state.delay = 0;
    model.state.failing = true;
    const before = model.state.calls.length;
    assert.ok(await save('停止中の保存'));
    assert.equal((await app.search(bob, { ...alpha, query: '停止中' })).items.length, 1);
    assert.equal(await index.tick(), 0);
    assert.equal(model.state.calls.length, before, 'the index waits before it tries again');
    now += 20_000;
    assert.equal(await index.tick(), 0);
    model.state.failing = false;
    now += 60_000;
    assert.equal(await index.tick(), 1);
    assert.deepEqual(events, ['embedding_unavailable', 'embedding_recovered']);
    assert.equal(new MemoryIndex(f.store, { ...settings, model: 'next' }).pending(), 4);
  } finally { await model.close(); f.store.db.close(); }
});

test('埋め込みの接続先は同じ端末に限り、順位付けは重要度と確度を反映する', () => {
  const embedding = (url: string) => parseConfig({ ...rawConfig(), embedding: { url, model: 'm' } });
  assert.equal(embedding('http://127.0.0.1:8080/v1/embeddings').embedding?.minSimilarity, 0.3);
  for (const url of ['https://api.example.com/v1/embeddings', 'http://127.0.0.1.example.com/', 'http://10.0.0.5/v1', 'http://user:pass@127.0.0.1/', 'file:///etc/passwd']) {
    assert.throws(() => embedding(url));
  }
  const base: Candidate = { id: 1, category: 'specification', title: 'a', summary: '', tags: [], files: [], importance: 2, certainty: 'unverified',
    updated_at: '2026-12-01T00:00:00.000Z', work_id: null, issues: [], pulls: [], commits: [] };
  const hints: Hints = { issues: new Set(), pulls: new Set(), works: new Set(), files: [], text: new Map(), vector: new Map() };
  const order = rank([{ ...base, id: 1, importance: 1 }, { ...base, id: 2, certainty: 'disputed' }, { ...base, id: 3 }, { ...base, id: 4, certainty: 'verified' },
    { ...base, id: 5, importance: 4 }], hints, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(order.map(item => item.id).slice(0, 3), [5, 4, 3]);
  assert.ok(similarity('画像の読み込み', '画像の読込み') > similarity('画像の読み込み', '配信の間隔'));
});
