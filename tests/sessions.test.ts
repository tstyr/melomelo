import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Sessions, sessionState } from '../src/sessions.js';
import { alice, baseline, bob, fixture } from './fixtures.js';

const snapshot = (session_id: string, sequence: number, extra: object = {}) => ({
  project_id: 'alpha', session_id, sequence, client: 'Claude Code', source: 'local_agent', heartbeat_seconds: 120,
  started_at: baseline, activity_at: baseline, state: 'running', ...extra,
});

test('セッションは連番の再送と順序の逆転を無視し、変更ファイルとテスト結果を保持する', async () => {
  const f = fixture();
  try {
    const sessions = new Sessions(f.reader);
    const id = randomUUID();
    const files = [{ path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, ranges: [[4, 9]], symbols: ['A.run'] }];
    const tests = [{ command: 'npm test', outcome: 'failed', at: baseline, observed: true }];
    const first = await sessions.sync(alice, snapshot(id, 1, { branch: 'feature/a', head: 'a'.repeat(40), files, files_omitted: 2, tests }));
    assert.deepEqual([first.accepted, first.state, first.changed_files], [true, 'active', 3]);
    assert.equal((await sessions.sync(alice, snapshot(id, 1, { branch: 'feature/other' }))).accepted, false);
    assert.equal((await sessions.sync(alice, snapshot(id, 5))).accepted, true);
    assert.equal((await sessions.sync(alice, snapshot(id, 3, { state: 'closed' }))).accepted, false);
    const detail = await sessions.get(bob, { project_id: 'alpha', session_id: id.toUpperCase() });
    assert.deepEqual([detail.branch, detail.sequence, detail.files, detail.tests, detail.developer, detail.history.length],
      ['feature/a', 5, files, tests, 'alice', 1]);
  } finally { f.store.db.close(); }
});

test('通信断、終了、長時間の処理を作業完了と区別する', async () => {
  const f = fixture();
  try {
    const sessions = new Sessions(f.reader);
    const id = randomUUID();
    const state = async () => (await sessions.get(alice, { project_id: 'alpha', session_id: id })).state;
    let sequence = 0;
    const beat = (extra: object = {}) => sessions.sync(alice, snapshot(id, ++sequence, extra));
    await beat({ busy: true });
    f.clock.advance(50 * 60);
    assert.equal(await state(), 'disconnected');
    // A build that has been running for 50 minutes is still work in progress.
    assert.equal((await beat({ busy: true })).state, 'active');
    assert.equal((await beat()).state, 'idle');
    assert.equal((await beat({ activity_at: f.clock.now() })).state, 'active');
    assert.equal((await beat({ state: 'blocked', blocked_reason: '確認待ち', activity_at: f.clock.now() })).state, 'blocked');
    await assert.rejects(beat({ state: 'blocked' }), /停止要因/);
    const work = f.melo.start(alice, { project_id: 'alpha', title: 'A', agent: 'Claude Code', branch: 'feature/a' }).work;
    const linked = await beat({ branch: 'feature/a', activity_at: f.clock.now() });
    assert.deepEqual([linked.work_id, linked.work_link], [work.id, 'inferred']);
    f.melo.report(alice, 'block', { work_id: work.id, summary: '依存待ち' });
    const blocked = await sessions.get(alice, { project_id: 'alpha', session_id: id });
    assert.deepEqual([blocked.state, blocked.blocked_reason], ['blocked', '依存待ち']);
    const closed = await beat({ state: 'closed' });
    assert.deepEqual([closed.state, closed.ended_at !== null], ['disconnected', true]);
    f.melo.report(alice, 'finish', { work_id: work.id, summary: '完了' });
    assert.equal(await state(), 'completed');
    const resumed = await beat({ activity_at: f.clock.now() });
    assert.deepEqual([resumed.state, resumed.ended_at], ['active', null]);
    const base = { reported: 'running', busy: 0, heartbeat_seconds: 600, activity_at: baseline, seen_at: baseline, work_status: null } as const;
    assert.equal(sessionState(base, '2026-12-17T03:29:00.000Z'), 'idle');
    assert.equal(sessionState(base, '2026-12-17T03:31:00.000Z'), 'disconnected');
  } finally { f.store.db.close(); }
});

test('セッションの所有者、プロジェクト、作業、パスの境界を守る', async () => {
  const f = fixture();
  try {
    const sessions = new Sessions(f.reader);
    const id = randomUUID();
    await sessions.sync(alice, snapshot(id, 1));
    await assert.rejects(sessions.sync(bob, snapshot(id, 2)), /参照または更新できません/);
    await assert.rejects(sessions.sync(alice, { ...snapshot(id, 2), project_id: 'beta' }), /参照または更新できません/);
    await assert.rejects(sessions.sync(bob, { ...snapshot(randomUUID(), 1), project_id: 'beta' }), /プロジェクト/);
    await assert.rejects(sessions.list(bob, { project_id: 'beta' }), /プロジェクト/);
    await assert.rejects(sessions.get(alice, { project_id: 'beta', session_id: id }), /参照または更新できません/);
    const theirs = f.melo.start(bob, { project_id: 'alpha', title: 'B', agent: 'Codex' }).work;
    await assert.rejects(sessions.sync(alice, snapshot(id, 2, { work_id: theirs.id })), /自分が担当/);
    for (const path of ['../secret', '/etc/passwd', 'C:/x', 'a\\b', 'a//b', '~/x', 'token' + '=' + 'fixture-hidden']) {
      await assert.rejects(sessions.sync(alice, snapshot(id, 2, { files: [{ path, status: 'modified' }] })), path);
    }
    await assert.rejects(sessions.sync(alice, snapshot(id, 2, { transcript: '会話' })), /transcript/);
    const ahead = await sessions.sync(alice, snapshot(id, 2, { activity_at: '2027-01-01T00:00:00Z' }));
    assert.equal(ahead.last_activity_at, f.clock.now());
    f.config.projects[0]!.invitationMembers.push(bob);
    f.store.db.prepare(`INSERT INTO invitations(id,code_hash,project_id,discord_id,github_login,permission,state,created_by,created_at,expires_at)
      VALUES ('i','h','alpha',?,'bob','reader','active',?,?,?)`).run(bob, alice, baseline, baseline);
    assert.equal((await sessions.list(bob, { project_id: 'alpha' })).items.length, 1);
    await assert.rejects(sessions.sync(bob, snapshot(randomUUID(), 1)), /読み取り専用/);
  } finally { f.store.db.close(); }
});

test('同時セッションの一覧、上限、保持期限を扱う', async () => {
  const f = fixture();
  try {
    const sessions = new Sessions(f.reader);
    const ids = Array.from({ length: 30 }, () => randomUUID());
    await Promise.all(ids.map(id => sessions.sync(alice, snapshot(id, 1))));
    await assert.rejects(sessions.sync(alice, snapshot(randomUUID(), 1)), /上限/);
    await sessions.sync(bob, snapshot(randomUUID(), 1));
    const first = await sessions.list(alice, { project_id: 'alpha' });
    const second = await sessions.list(alice, { project_id: 'alpha', page: first.next_page! });
    assert.equal(new Set([...first.items, ...second.items].map(item => item.session_id)).size, 31);
    assert.equal(second.next_page, null);
    await sessions.sync(alice, snapshot(ids[0]!, 2, { state: 'completed' }));
    assert.equal(sessions.live(f.project, f.clock.now()).length, 30);
    f.clock.advance(91 * 86_400);
    f.store.prune(f.clock.now(), 90);
    assert.equal(f.store.db.prepare('SELECT (SELECT count(*) FROM sessions)+(SELECT count(*) FROM session_events) AS n').get()?.n, 0);
  } finally { f.store.db.close(); }
});
