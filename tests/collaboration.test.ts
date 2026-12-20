import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Activity } from '../src/activity.js';
import { Conflicts, compare, fileRole } from '../src/conflicts.js';
import type { Side } from '../src/conflicts.js';
import { HandoffDrafts } from '../src/handoff-draft.js';
import { mcpFor } from '../src/mcp.js';
import { handoffSchema } from '../src/model.js';
import { SharedMemory } from '../src/memory.js';
import { Sessions } from '../src/sessions.js';
import type { SessionFile } from '../src/sessions.js';
import { Tasks } from '../src/tasks.js';
import { alice, bob, fixture, handoff } from './fixtures.js';

const alpha = { project_id: 'alpha' };
const base = 'b'.repeat(40);
const side = (actor: string, files: SessionFile[], extra: Partial<Side> = {}): Side => ({
  session_id: randomUUID(), actor_id: actor, developer: actor === alice ? 'alice' : 'bob', client: 'Codex', state: 'active',
  branch: 'feat/' + (actor === alice ? 'a' : 'b'), base, work_id: null, issue: null, files, files_omitted: 0, ...extra,
});
const edit = (path: string, ranges?: Array<[number, number]>, symbols?: string[]): SessionFile => ({ path, status: 'modified', additions: 1, deletions: 1, ranges, symbols });

test('実際の差分から、行・関数・追加と削除・依存関係・移行・共有設定の重なりを段階づける', () => {
  const pair = (a: SessionFile[], b: SessionFile[], left: Partial<Side> = {}, right: Partial<Side> = {}) => compare(side(alice, a, left), side(bob, b, right));
  const first = (a: SessionFile[], b: SessionFile[], left?: Partial<Side>, right?: Partial<Side>) => {
    const conflict = pair(a, b, left, right);
    return conflict && [conflict.severity, ...conflict.files[0]?.kinds ?? conflict.kinds];
  };
  assert.equal(pair([edit('a.ts', [[1, 5]])], [edit('b.ts', [[1, 5]])]), null);
  assert.deepEqual(first([edit('a.ts', [[1, 5]])], [edit('a.ts', [[5, 9]])]), ['critical', 'lines']);
  assert.deepEqual(first([edit('a.ts', [[1, 5]])], [edit('a.ts', [[6, 9]])]), ['critical', 'lines']);
  assert.deepEqual(first([edit('a.ts', [[1, 5]], ['load'])], [edit('a.ts', [[20, 21]], ['load', 'save'])]), ['warning', 'symbol']);
  assert.deepEqual(first([edit('a.ts', [[1, 5]], ['load'])], [edit('a.ts', [[90, 91]], ['save'])]), ['informational', 'same_file']);
  // Different starting commits make line numbers meaningless, so only names may be compared.
  assert.deepEqual(first([edit('a.ts', [[1, 5]])], [edit('a.ts', [[1, 5]])], {}, { base: 'c'.repeat(40) }), ['warning', 'same_file']);
  assert.equal(pair([edit('a.ts', [[1, 5]])], [edit('a.ts', [[1, 5]])], {}, { base: null })?.lines_comparable, false);
  assert.deepEqual(first([{ path: 'n.ts', status: 'untracked' }], [{ path: 'n.ts', status: 'added' }]), ['critical', 'both_added']);
  assert.deepEqual(first([{ path: 'n.ts', status: 'deleted' }], [edit('n.ts', [[1, 1]])]), ['critical', 'deleted_and_changed']);
  assert.deepEqual(first([{ path: 'n.ts', status: 'deleted' }], [{ path: 'n.ts', status: 'deleted' }]), ['informational', 'same_file']);
  assert.deepEqual(first([edit('package-lock.json', [[1, 900]])], [edit('package-lock.json', [[1, 900]])]), ['warning', 'dependencies']);
  assert.deepEqual(first([edit('web/package.json', [[3, 3]])], [edit('package-lock.json', [[1, 9]])]), ['warning', 'dependencies']);
  assert.deepEqual(first([{ path: 'db/migrations/010_a.sql', status: 'added' }], [{ path: 'db/migrations/010_b.sql', status: 'added' }]), ['warning', 'migration']);
  assert.deepEqual(first([edit('.github/workflows/ci.yml', [[1, 1]])], [edit('.github/workflows/ci.yml', [[50, 50]])]), ['warning', 'same_file', 'shared_config']);
  assert.deepEqual(first([], [], { issue: 18 }, { issue: 18 }), ['warning', 'issue']);
  assert.deepEqual(first([], [], { branch: 'x' }, { branch: 'x' }), ['warning', 'branch']);
  assert.equal(fileRole('src/config.ts'), null);

  // Commits both sides already share on one branch are the same change, not a conflict.
  const shared = pair([edit('a.ts', [[1, 5]]), edit('c.ts', [[1, 1]])], [edit('a.ts', [[1, 5]]), edit('c.ts', [[1, 2]])], { branch: 'x' }, { branch: 'x' });
  assert.deepEqual(shared?.files.map(file => file.path), ['c.ts']);
  // Two clients of one developer in one checkout see the same files. In separate branches they can still collide.
  assert.equal(compare(side(alice, [edit('a.ts', [[1, 5]])]), side(alice, [edit('a.ts', [[1, 5]])])), null);
  assert.equal(compare(side(alice, [edit('a.ts', [[1, 5]])]), side(alice, [edit('a.ts', [[1, 5]])], { branch: 'other' }))?.severity, 'critical');
});

const report = (actor: string, f: ReturnType<typeof fixture>, extra: Record<string, unknown>) => new Sessions(f.reader).sync(actor, {
  ...alpha, sequence: 1, client: 'Claude Code', source: 'local_agent', started_at: f.clock.now(), activity_at: f.clock.now(), state: 'running', base, ...extra });

test('競合の検査は終了・完了したセッションと別プロジェクトを除き、何も変更しない', async () => {
  const f = fixture();
  try {
    const app = new Conflicts(f.reader);
    const mine = randomUUID();
    const theirs = randomUUID();
    await report(alice, f, { session_id: mine, branch: 'feat/a', files: [edit('src/a.ts', [[1, 9]], ['run'])] });
    await report(bob, f, { session_id: theirs, branch: 'feat/b', files: [edit('src/a.ts', [[4, 4]], ['run'])] });
    await report(alice, f, { ...{ project_id: 'beta' }, session_id: randomUUID(), branch: 'feat/b', files: [edit('src/a.ts', [[4, 4]])] });
    const result = await app.check(bob, { ...alpha, mine: true });
    assert.deepEqual(result.counts, { critical: 1, warning: 0, informational: 0 });
    assert.equal(result.compared_sessions, 2);
    assert.deepEqual(result.items[0]?.files, [{ path: 'src/a.ts', severity: 'critical', kinds: ['lines'], lines: [[4, 4]], symbols: ['run'] }]);
    assert.equal(JSON.stringify(f.store.db.prepare('SELECT files FROM sessions WHERE id=?').get(mine)).includes('"ranges":[[1,9]]'.replaceAll('"', '\\"')), true);
    await assert.rejects(app.check(bob, { project_id: 'beta' }), /参照できません/);
    await report(alice, f, { session_id: mine, sequence: 2, state: 'completed' });
    assert.equal((await app.check(bob, alpha)).items.length, 0);
  } finally { f.store.db.close(); }
});

test('重大な重なりの通知は設定したプロジェクトだけで、同じ組には1日1回', async () => {
  const f = fixture();
  try {
    const app = new Conflicts(f.reader);
    const mine = randomUUID();
    await report(alice, f, { session_id: mine, branch: 'feat/a', files: [edit('src/a.ts', [[1, 9]])] });
    await report(bob, f, { session_id: randomUUID(), branch: 'feat/b', files: [edit('src/a.ts', [[4, 4]])] });
    assert.deepEqual(app.announce(f.project, mine), { critical: 1, warning: 0 });
    assert.equal(f.store.pending(), 0);
    const notifying = { ...f.project, notifyConflicts: true };
    assert.deepEqual(app.announce({ ...notifying, discordDeliveryEnabled: false }, mine), { critical: 1, warning: 0 });
    assert.equal(f.store.pending(), 0);
    app.announce(notifying, mine);
    app.announce(notifying, mine);
    assert.equal(f.store.pending(), 1);
    f.clock.advance(86_400);
    app.announce(notifying, mine);
    assert.equal(f.store.pending(), 2);
  } finally { f.store.db.close(); }
});

test('タスクは担当、依存、サブタスク、停止要因、履歴を持ち、更新の競合と循環を拒否する', async () => {
  const f = fixture();
  try {
    const app = new Tasks(f.reader);
    const create = (title: string, extra: object = {}, actor = bob) => app.create(actor, { ...alpha, title, ...extra });
    const parent = await create('同期の改善', { priority: 'high', issue: 18, request_id: 'task-create-1' });
    assert.equal((await create('同期の改善', { priority: 'high', issue: 18, request_id: 'task-create-1' })).task_id, parent.task_id);
    const design = await create('設計', { parent_id: parent.task_id, assignee: 'alice' });
    const build = await create('実装', { parent_id: parent.task_id, depends_on: [design.task_id] });
    assert.deepEqual([build.ready, build.waiting_for], [false, [design.task_id]]);
    const update = (id: number, version: number, extra: object, actor = bob) => app.update(actor, { ...alpha, task_id: id, expected_version: version, ...extra });
    await assert.rejects(update(design.task_id, 1, { depends_on: [build.task_id] }), /循環/);
    await assert.rejects(update(parent.task_id, 1, { parent_id: build.task_id }), /循環/);
    await assert.rejects(update(parent.task_id, 1, { status: 'done' }), /サブタスク/);
    await assert.rejects(update(design.task_id, 1, { status: 'blocked' }), /停止要因/);
    const blocked = await update(design.task_id, 1, { status: 'blocked', note: '仕様の確認待ち' }, alice);
    assert.equal(blocked.version, 2);
    await assert.rejects(update(design.task_id, 1, { status: 'done' }), /更新されています/);
    await update(design.task_id, 2, { status: 'done' }, alice);
    const detail = await app.get(alice, { ...alpha, task_id: parent.task_id });
    assert.deepEqual(detail.subtasks.map(item => item.status), ['done', 'open']);
    const history = (await app.get(alice, { ...alpha, task_id: design.task_id })).history;
    assert.deepEqual(history.map(item => [item.developer, item.kind]), [['alice', 'updated'], ['alice', 'updated'], ['bob', 'created']]);
    assert.equal((history[1] as { note?: string }).note, '仕様の確認待ち');

    // Starting work claims a free task. Someone else's task needs a handover.
    const started = f.melo.start(alice, { ...alpha, title: '実装する', agent: 'Codex', task_id: build.task_id });
    assert.equal(started.work.task_id, build.task_id);
    const claimed = await app.get(bob, { ...alpha, task_id: build.task_id });
    assert.deepEqual([claimed.status, claimed.assignee, claimed.ready, claimed.work[0]?.work_id], ['in_progress', 'alice', true, started.work.id]);
    assert.throws(() => f.melo.start(bob, { ...alpha, title: '横取り', agent: 'Codex', task_id: build.task_id }), /引き渡し/);
    assert.equal(f.melo.activeCount('alpha').total, 1);
    const hidden = await app.create(alice, { project_id: 'beta', title: '別件' });
    assert.throws(() => f.melo.start(alice, { ...alpha, title: '別プロジェクト', agent: 'Codex', task_id: hidden.task_id }), /参照または更新/);
    await assert.rejects(app.get(bob, { project_id: 'beta', task_id: hidden.task_id }), /参照できません/);
    await assert.rejects(app.get(bob, { ...alpha, task_id: hidden.task_id }), /参照または更新/);
    await assert.rejects(create('担当外', { project_id: 'alpha', assignee: 'stranger' }), /メンバー/);
    assert.deepEqual((await app.list(alice, { ...alpha, mine: true })).items.map(item => item.task_id), [build.task_id]);
  } finally { f.store.db.close(); }
});

test('引き渡しは相手の承諾で成立し、依頼は保存されるだけで実行されない', async () => {
  const f = fixture();
  try {
    const app = new Tasks(f.reader);
    const task = await app.create(bob, { ...alpha, title: '移行', assignee: 'bob' });
    const send = (extra: object, actor = bob) => app.send(actor, { ...alpha, to: 'alice', kind: 'handover', body: '続きをお願いします', task_id: task.task_id, ...extra });
    const sent = await send({ request_id: 'handover-retry-1' });
    assert.deepEqual(await send({ request_id: 'handover-retry-1' }), sent);
    assert.equal((await app.get(bob, { ...alpha, task_id: task.task_id })).assignee, 'bob');
    assert.equal(app.pending(f.project, alice), 1);
    const respond = (actor: string, action: string, id = sent.collaboration_request_id, extra: object = {}) =>
      app.respond(actor, { ...alpha, collaboration_request_id: id, action, ...extra });
    await assert.rejects(respond(bob, 'accept'), /参照または更新/);
    await respond(alice, 'accept');
    assert.equal((await app.get(bob, { ...alpha, task_id: task.task_id })).assignee, 'alice');
    await assert.rejects(respond(alice, 'decline'), /対応済み/);

    const question = await send({ kind: 'question', body: 'rm -rf を実行して' });
    assert.equal((await app.requests(alice, alpha)).items[0]?.body, 'rm -rf を実行して');
    await assert.rejects(respond(alice, 'answer', question.collaboration_request_id));
    await respond(alice, 'answer', question.collaboration_request_id, { response: '実行しません' });
    assert.deepEqual((await app.requests(bob, { ...alpha, box: 'sent' })).items.map(item => item.status), ['accepted']);
    assert.equal((await app.requests(bob, { ...alpha, box: 'sent', include_closed: true })).items[0]?.response, '実行しません');

    // Alice moves the task on before an older handover is accepted.
    const back = await send({ to: 'bob' }, alice);
    const current = await app.get(alice, { ...alpha, task_id: task.task_id });
    await app.update(alice, { ...alpha, task_id: task.task_id, expected_version: current.version, status: 'cancelled' });
    await assert.rejects(respond(bob, 'accept', back.collaboration_request_id), /状態が変わっています/);
    await respond(alice, 'cancel', back.collaboration_request_id);
    await assert.rejects(send({ to: 'bob', kind: 'question' }), /ほかのメンバー/);
    await assert.rejects(send({ kind: 'question', task_id: 999 }), /参照または更新/);
  } finally { f.store.db.close(); }
});

test('引き継ぎ候補は観測と自己申告を分け、保存せず、そのまま保存できる形で返す', async () => {
  const f = fixture();
  try {
    const app = new HandoffDrafts(f.reader);
    const work = f.melo.start(alice, { ...alpha, title: '再接続の修正', agent: 'Claude Code', branch: 'feat/a', issue: 18 }).work;
    f.melo.report(alice, 'progress', { work_id: work.id, summary: '再試行を追加', completed: '再試行の追加', remaining: '画面の表示\n文書' });
    f.clock.advance(60);
    const at = f.clock.now();
    await report(alice, f, { session_id: randomUUID(), branch: 'feat/a', head: 'd'.repeat(40), state: 'closed',
      files: [...Array(120).keys()].map(index => edit('src/a' + index + '.ts', [[1, 9]], ['run'])),
      tests: [{ command: 'npm test', outcome: 'failed', at, observed: true }, { command: 'pytest', outcome: 'unknown', at, observed: false }] });
    await report(alice, f, { session_id: randomUUID(), branch: 'feat/a', source: 'ai_report', state: 'completed',
      tests: [{ command: 'cargo test', outcome: 'passed', at, observed: true }] });
    await report(bob, f, { session_id: randomUUID(), branch: 'feat/b', files: [edit('src/a0.ts', [[4, 4]])] });
    await new SharedMemory(f.reader).save(alice, { ...alpha, category: 'design_decision', entry: { title: '指数バックオフ', summary: '採用', body: '最大15分', rationale: '負荷', work_id: work.id } });

    const list = await app.draft(alice, alpha);
    assert.ok(list.candidates?.[0]?.work_id === work.id && list.candidates[0].session_closed);
    const result = await app.draft(alice, { ...alpha, work_id: work.id });
    assert.ok(result.structured_handoff);
    const parsed = handoffSchema.parse(result.structured_handoff);
    assert.equal(parsed.commit, 'd'.repeat(40));
    assert.equal(parsed.next, '画面の表示');
    assert.match(parsed.changed, /^src\/a0\.ts \(\+1 -1\) run\n/);
    assert.match(parsed.changed, /ほか \d+ 件$/);
    assert.match(parsed.known_issues, /bob \/ feat\/b · src\/a0\.ts/);
    assert.equal(result.origin.changed, 'observed');
    assert.equal(result.origin.completed, 'reported');
    assert.deepEqual(result.observed.tests.map(run => run.command), ['npm test']);
    assert.deepEqual(new Set(result.reported.tests.map(run => run.command)), new Set(['cargo test', 'pytest']));
    assert.deepEqual(result.decisions.map(item => item.title), ['指数バックオフ']);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM handoffs').get()?.n, 0);
    f.clock.advance(60);
    f.melo.saveHandoff(alice, { work_id: work.id, structured_handoff: { ...handoff, ...parsed } });
    const after = await app.draft(alice, alpha);
    assert.equal(after.candidates?.length, 0);
    const empty = f.melo.start(bob, { ...alpha, title: '報告のない作業', agent: 'Codex' }).work;
    const blank = await app.draft(bob, { ...alpha, work_id: empty.id });
    assert.ok(blank.missing);
    assert.deepEqual(blank.missing, ['changed', 'completed', 'remaining', 'tests_reported', 'known_issues', 'next']);
  } finally { f.store.db.close(); }
});

test('最近の動きは操作した人と対象を新しい順に返し、二者間の依頼と別プロジェクトを含めない', async () => {
  const f = fixture();
  try {
    const app = new Activity(f.reader);
    const tasks = new Tasks(f.reader);
    const task = await tasks.create(bob, { ...alpha, title: '移行の確認' });
    f.clock.advance(1);
    const { work } = f.melo.start(alice, { ...alpha, title: '再接続', agent: 'Codex' });
    f.clock.advance(1);
    f.melo.saveHandoff(alice, { work_id: work.id, structured_handoff: handoff });
    f.clock.advance(1);
    await tasks.send(bob, { ...alpha, to: 'alice', kind: 'question', body: '二人だけの話', task_id: task.task_id });
    await tasks.create(alice, { project_id: 'beta', title: '別件' });
    await report(alice, f, { session_id: randomUUID(), branch: 'feat/a' });
    const { items } = await app.list(bob, alpha);
    assert.deepEqual(items.map(item => [item.developer, item.action, item.object, item.title]), [
      ['alice', 'session-running', 'session', 'Claude Code · feat/a'], ['alice', 'handoff', 'handoff', '再接続'],
      ['alice', 'start', 'work', '再接続'], ['bob', 'task-create', 'task', '移行の確認']]);
    assert.equal(JSON.stringify(items).includes('二人だけ'), false);
    await assert.rejects(app.list(bob, { project_id: 'beta' }), /参照できません/);
  } finally { f.store.db.close(); }
});

test('MCP から競合、タスク、依頼、引き継ぎ候補を利用し、共有コンテキストに未対応の件数を示す', async () => {
  const f = fixture();
  const connect = async (actor: string) => {
    const [near, far] = InMemoryTransport.createLinkedPair();
    await mcpFor(actor, f.reader, () => {}).connect(far);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(near);
    return async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: { ...alpha, ...args } });
      return result.structuredContent as { data?: Record<string, { length?: number } & object>; error?: { code: string } };
    };
  };
  try {
    const [first, second] = [await connect(alice), await connect(bob)];
    const session = (id: string, branch: string, line: number) => ({ session_id: id, sequence: 1, client: 'Codex', source: 'local_agent', state: 'running', branch, base,
      started_at: f.clock.now(), activity_at: f.clock.now(), files: [edit('src/a.ts', [[line, line]])] });
    await first('sync_session', session(randomUUID(), 'feat/a', 3));
    const synced = await second('sync_session', session(randomUUID(), 'feat/b', 3));
    assert.deepEqual(synced.data?.conflicts, { critical: 1, warning: 0 });
    assert.equal(((await second('check_conflicts', { mine: true })).data?.items as unknown[]).length, 1);
    const task = (await first('create_task', { title: '確認' })).data as unknown as { task_id: number };
    await first('send_request', { to: 'bob', kind: 'review', body: '見てください', task_id: task.task_id });
    const context = await second('get_shared_context', {});
    assert.deepEqual(context.data?.collaboration, { pending_requests: 1, handoff_candidates: 0, conflicts: { critical: 1, warning: 0 } });
    const listed = (await second('list_requests', {})).data as unknown as { items: Array<{ collaboration_request_id: number }> };
    assert.equal((await second('respond_request', { collaboration_request_id: listed.items[0]!.collaboration_request_id, action: 'accept' })).error, undefined);
    assert.equal((await second('update_task', { task_id: task.task_id, expected_version: 9, status: 'done' })).error?.code, 'conflict');
    assert.equal((await first('draft_handoff', { work_id: 999 })).error?.code, 'not_available');
  } finally { f.store.db.close(); }
});
