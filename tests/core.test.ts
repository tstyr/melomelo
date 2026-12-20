import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { allowsBotAdministrator, parseConfig } from '../src/config.js';
import { Workflows } from '../src/mcp.js';
import { Store, schemaVersion } from '../src/storage.js';
import { alice, bob, channels, fixture, guild, handoff, rawConfig } from './fixtures.js';

const work = { project_id: 'alpha', title: '画面を更新', agent: 'Codex', issue: 18, branch: 'feat/ui', scope: ['src/media/'] };

test('Discord の Administrator は明示的な許可と専用 Bot ID の両方を確認する', () => {
  assert.equal(allowsBotAdministrator(parseConfig(rawConfig()), alice), false);
  assert.throws(() => parseConfig({ ...rawConfig(), discordAllowAdministrator: true }), /専用 Bot の ID/);
  const config = parseConfig({ ...rawConfig(), discordBotId: alice, discordAllowAdministrator: true });
  assert.equal(allowsBotAdministrator(config, alice), true);
  assert.equal(allowsBotAdministrator(config, bob), false);
});

test('設定の重複検出、無効化の履歴保持、既存 ID の差し替え防止', () => {
  const raw = rawConfig();
  raw.projects.push({ ...raw.projects[0]!, id: 'copy', owner: 'TEAM' });
  assert.throws(() => parseConfig(raw), /リポジトリが重複/);
  const f = fixture();
  try {
    const before = f.melo.start(alice, work).work.id;
    const disabled = parseConfig(rawConfig());
    disabled.projects[0]!.enabled = false;
    f.store.configure(disabled);
    assert.equal(f.store.db.prepare('SELECT enabled FROM projects WHERE id=?').get('alpha')?.enabled, 0);
    assert.equal(f.store.db.prepare('SELECT id FROM work').get()?.id, before);
    disabled.projects[0]!.repo = 'new-repo';
    assert.throws(() => f.store.configure(disabled), /保存済み/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM memberships').get()?.total, 3);
  } finally { f.store.db.close(); }
});

test('開始から終了、重複検出、進捗集約、構造化した引き継ぎ', () => {
  const f = fixture();
  try {
    const first = f.melo.start(alice, { ...work, request_id: 'id-start001' });
    const id = first.work.id;
    assert.deepEqual(f.melo.start(alice, { ...work, request_id: 'id-start001' }), first);
    assert.throws(() => f.melo.start(alice, { ...work, title: '違うタイトル', request_id: 'id-start001' }), /同じ request_id/);
    const second = f.melo.start(bob, { ...work, scope: ['src/media/player.ts'] });
    assert.deepEqual(second.warnings, [{ work_id: id, reasons: ['Issue', 'ブランチ', '申告された作業範囲'] }]);
    assert.notEqual(second.work.id, id);
    const report = { work_id: id, summary: '進捗 1' };
    f.melo.report(alice, 'progress', report);
    f.melo.report(alice, 'progress', { ...report, summary: '進捗 2', completed: '完了した項目', remaining: '残り' });
    const entry = f.store.db.prepare('SELECT notices FROM outbox WHERE group_key=?').get('progress:' + id);
    assert.match(String(entry?.notices), /進捗 2/);
    assert.equal(f.melo.report(alice, 'block', report).status, 'blocked');
    assert.equal(f.melo.report(alice, 'pause', report).status, 'paused');
    assert.throws(() => f.melo.report(alice, 'review', report), /現在の状態/);
    f.melo.report(alice, 'progress', report);
    assert.equal(f.melo.report(alice, 'review', {
      ...report, pr_url: 'https://github.com/team/alpha/pull/21',
    }).status, 'review_requested');
    const saved = f.melo.saveHandoff(alice, { work_id: id, structured_handoff: handoff, request_id: 'id-handoff1' });
    assert.equal(f.melo.getHandoff(bob, saved.id).tests_reported, handoff.tests_reported);
    assert.equal(saved.issue, 18);
    assert.equal(saved.pr_url, 'https://github.com/team/alpha/pull/21');
    const finished = f.melo.report(alice, 'finish', { ...report, request_id: 'id-finish01' });
    assert.equal(finished.status, 'finished');
    assert.deepEqual(f.melo.report(alice, 'finish', { ...report, request_id: 'id-finish01' }), finished);
    assert.throws(() => f.melo.report(alice, 'progress', report), /現在の状態/);
    f.clock.advance(7200);
    assert.equal(f.melo.getWork(bob, id).minutes_since_report, 120);
    assert.equal(f.melo.listWork(bob, 'alpha').length, 1);
  } finally { f.store.db.close(); }
});

test('Guild、ユーザー、プロジェクト、直接 ID、秘密情報を認可する', async () => {
  const f = fixture();
  try {
    const flows = new Workflows(f.reader);
    const first = await flows.start(alice, { ...work, project_id: 'beta' });
    assert.throws(() => f.melo.discordActor('other', channels.command, alice), /操作チャンネル/);
    assert.throws(() => f.melo.discordActor(guild, channels.log, alice), /操作チャンネル/);
    assert.throws(() => f.melo.discordActor(guild, channels.command, 'someone'), /許可/);
    await assert.rejects(flows.work(bob, first.work.id), /参照/);
    const saved = await flows.save(alice, { work_id: first.work.id, structured_handoff: handoff });
    await assert.rejects(flows.handoff(bob, saved.id), /参照/);
    await assert.rejects(flows.start(alice, { ...work, actor_id: bob }));
    await assert.rejects(flows.start(alice, { ...work, title: 'DATABASE_SECRET=hunterexample' }));
    await assert.rejects(flows.report(alice, 'review', {
      work_id: first.work.id, summary: 'レビュー希望', pr_url: 'https://github.com/team/alpha/pull/1',
    }), /対象プロジェクト/);
    f.cases.denied.add('bob');
    await assert.rejects(f.reader.require(bob, 'alpha'), /閲覧権限/);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM work').get()?.total, 1);
    assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM outbox').all()), /hunterexample/);
  } finally { f.store.db.close(); }
});

test('同時に届いた MCP 報告の再送で作業 ID が一つだけ採番される', async () => {
  const f = fixture();
  try {
    const app = new Workflows(f.reader);
    const input = { ...work, request_id: 'start-concurrent-1' };
    const reports = await Promise.all(Array.from({ length: 12 }, () => app.start(alice, input)));
    assert.equal(new Set(reports.map(report => report.work.id)).size, 1);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM audit').get()?.total, 1);
    assert.equal(f.cases.requests.filter(item => item.endsWith('/collaborators/alice')).length, 1);
  } finally { f.store.db.close(); }
});

test('WAL 稼働中にオンラインバックアップを作成し、別ファイルで復元する', () => {
  const dir = mkdtempSync(join(tmpdir(), 'melo-restore-'));
  const source = join(dir, 'source.sqlite');
  const backup = join(dir, 'backup.sqlite');
  const f = fixture(source);
  let restore: Store | undefined;
  try {
    const first = f.melo.start(alice, { ...work, request_id: 'persistent-key' });
    const path = fileURLToPath(new URL('../src/admin.js', import.meta.url));
    const run = (command: string) => execFileSync(process.execPath, [path, command, backup],
      { encoding: 'utf8', env: { ...process.env, MELO_DB: source }, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(run('backup'), /作成/);
    assert.match(run('integrity'), /外部キー/);
    assert.throws(() => run('backup'));
    restore = new Store(backup);
    assert.equal(restore.db.prepare('SELECT title FROM work WHERE id=?').get(first.work.id)?.title, work.title);
    assert.equal(restore.db.prepare('PRAGMA user_version').get()?.user_version, schemaVersion);
    assert.equal(restore.pending(), 1);
  } finally {
    f.store.db.close();
    restore?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('通知行を保存できなければ作業と再送記録もロールバックする', () => {
  const f = fixture();
  try {
    f.store.db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'fixture error'); END");
    const input = { ...work, request_id: 'atomic-write-01' };
    assert.throws(() => f.melo.start(alice, input), /fixture error/);
    for (const table of ['work', 'audit', 'requests', 'observed_events', 'outbox']) {
      assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM ' + table).get()?.total, 0, table);
    }
    f.store.db.exec('DROP TRIGGER fail_outbox');
    assert.equal(f.melo.start(alice, input).work.id, 1);
    assert.equal(f.store.pending(), 1);
  } finally { f.store.db.close(); }
});
