import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Interaction } from 'discord.js';
import { DiscordUI } from '../src/discord-ui.js';
import { GitHubReader } from '../src/github.js';
import { SharedMemory } from '../src/memory.js';
import { MeloService } from '../src/service.js';
import { Store, schemaV1, schemaVersion } from '../src/storage.js';
import { alice, baseline, bob, channels, fixture, guild, handoff } from './fixtures.js';

const baseEntry = {
  title: '画像表示の確定仕様', summary: '一覧を表示する',
  body: '画像読込方式の変更では失敗時に再読込します。Thumbnail Worker を使用。',
  tags: ['ＵＩ', '画像'],
  github_refs: [{ kind: 'issue', number: 18 }],
};
const alpha = { project_id: 'alpha' };
const beta = { project_id: 'beta' };
const create = { ...alpha, category: 'specification', entry: baseEntry };

test('全文検索は日本語・短い語・英字を扱い、分類とタグで取得範囲を制限する', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const saved = await app.save(alice, create);
    await app.save(alice, { ...alpha, category: 'known_issue',
      entry: { ...baseEntry, title: '別記録' } });
    const lookup = { ...alpha, category: 'specification', tag: 'UI' };
    for (const query of ['画像読込', '画像', '読込 WORKER', 'Thumbnail Worker', 'issue #18']) {
      const result = await app.search(bob, { ...lookup, query });
      assert.deepEqual(result.items.map(row => row.memory_id), [saved.memory_id]);
      assert.equal('body' in result.items[0]!, false);
    }
    assert.deepEqual((await app.search(bob, { ...lookup, query: '"WORKER" OR unknown' })).items, []);
    await assert.rejects(app.search(bob, { ...lookup, query: '!!!' }));
    await assert.rejects(app.search(bob, { ...lookup, limit: 16 }));
    const first = await app.search(bob, { ...alpha, limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.next_page, 2);
    const next = await app.search(bob, { ...alpha, limit: 1, page: first.next_page });
    assert.equal(next.items[0]?.memory_id, saved.memory_id);
    assert.equal(next.next_page, null);
    const full = await app.get(bob, { ...alpha, memory_id: saved.memory_id });
    assert.equal(full.github_refs[0]?.url, 'https://github.com/team/alpha/issues/18');
    assert.deepEqual(full.tags, ['ui', '画像']);
  } finally { f.store.db.close(); }
});

test('複数利用者の版競合と再送を処理し、旧版と保管済み記録を区別する', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const input = { ...alpha, category: 'design_decision', entry: { ...baseEntry, rationale: '表示時間を安定させるため' },
      request_id: 'memory-save-retry' };
    const [first, replay] = await Promise.all([app.save(alice, input), app.save(alice, input)]);
    assert.deepEqual(first, replay);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM memory_entries').get()?.total, 1);
    const edit = { ...alpha, memory_id: first.memory_id, expected_revision: 1,
      entry: { title: '一覧を変更', body: 'キャッシュ方式は置き換え済み', summary: '変更案', rationale: 'データ欠落を避けるため' },
      request_id: 'memory-edit-retry' };
    const updates = await Promise.allSettled([app.revise(bob, edit), app.revise(alice, edit)]);
    assert.equal(updates.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(updates.filter(item => item.status === 'rejected').length, 1);
    const latest = await app.get(alice, { ...alpha, memory_id: first.memory_id });
    assert.equal(latest.latest_revision, 2);
    assert.equal(latest.is_latest, true);
    assert.equal((await app.search(alice, { ...alpha, query: '画像読込' })).items.length, 0);
    const previous = await app.get(bob, { ...alpha, memory_id: first.memory_id, revision: 1 });
    assert.equal(previous.is_latest, false);
    assert.equal(previous.rationale, input.entry.rationale);
    const archiveInput = { ...alpha, memory_id: first.memory_id, expected_revision: 2, reason: '仕様が確定し直したため', request_id: 'memory-archive-retry' };
    const archived = await app.archive(alice, archiveInput);
    assert.deepEqual(await app.archive(alice, archiveInput), archived);
    assert.equal(archived.revision, 3);
    assert.equal((await app.search(bob, alpha)).items.length, 0);
    assert.equal((await app.search(bob, { ...alpha, status: 'archived', query: 'キャッシュ' })).items[0]?.memory_id, first.memory_id);
    const full = await app.get(bob, { ...alpha, memory_id: first.memory_id });
    assert.equal(full.archive_reason, archiveInput.reason);
    assert.equal(full.rationale, edit.entry.rationale);
    assert.equal(full.status, 'archived');
    const history = await app.history(bob, { ...alpha, memory_id: first.memory_id, limit: 2 });
    assert.equal(history.next_before_revision, 2);
    const older = await app.history(bob, { ...alpha, memory_id: first.memory_id, before_revision: history.next_before_revision });
    assert.deepEqual(older.items.map(row => row.revision), [1]);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM audit WHERE action LIKE ?').get('memory-%')?.total, 3);
  } finally { f.store.db.close(); }
});

test('プロジェクト境界、作業と引き継ぎの関連づけ、秘密情報の拒否を検証する', async () => {
  const f = fixture();
  try {
    const app = new SharedMemory(f.reader);
    const alphaWork = f.melo.start(alice, { ...alpha, title: '作業 A', agent: 'Codex' }).work.id;
    const betaWork = f.melo.start(alice, { ...beta, title: '作業 B', agent: 'Codex' }).work.id;
    const savedHandoff = f.melo.saveHandoff(alice, { work_id: alphaWork, structured_handoff: handoff });
    const privateRecord = await app.save(alice, { ...beta, category: 'checkpoint', entry: { ...baseEntry, work_id: betaWork } });
    await assert.rejects(app.get(bob, { ...beta, memory_id: privateRecord.memory_id }), /参照できません/);
    await assert.rejects(app.get(bob, { ...alpha, memory_id: privateRecord.memory_id }), /参照または更新/);
    await assert.rejects(app.history(bob, { ...alpha, memory_id: privateRecord.memory_id }), /参照または更新/);
    await assert.rejects(app.search(bob, beta), /参照できません/);
    await assert.rejects(app.archive(bob, {
      ...alpha, memory_id: privateRecord.memory_id, expected_revision: 1, reason: '誤った操作',
    }), /参照または更新/);
    await assert.rejects(app.save(bob, { ...create, entry: { ...baseEntry, work_id: betaWork, handoff_id: savedHandoff.id } }), /同じプロジェクト/);
    await assert.rejects(app.save(bob, { ...create, entry: { ...baseEntry, body: 'DATABASE_SECRET=never-persist' } }));
    await assert.rejects(app.save(bob, { ...create, category: 'design_decision' }), /判断理由/);
    await assert.rejects(app.save(bob, { ...create, entry: { ...baseEntry,
      github_refs: [{ kind: 'issue', number: 18, repo: 'elsewhere' }] } }));
    const linked = await app.save(bob, { ...create, entry: { ...baseEntry, handoff_id: savedHandoff.id } });
    const context = await app.context(bob, alpha);
    assert.deepEqual(context.memory.map(row => row.memory_id), [linked.memory_id]);
    assert.equal(context.memory[0]?.work_id, alphaWork);
    assert.equal(context.active_work[0]?.id, alphaWork);
    assert.equal(context.recent_handoffs[0]?.id, savedHandoff.id);
    assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM memory_revisions').get()?.total, 2);
    assert.equal(f.store.db.prepare("SELECT count(*) AS total FROM memory_fts WHERE instr(text,'never-persist')>0").get()?.total, 0);
  } finally { f.store.db.close(); }
});

test('alpha.1 の SQLite を移行して既存作業と引き継ぎを読み、FTS ごとバックアップを復元する', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'melo-memory-'));
  const path = join(temp, 'legacy.sqlite');
  const copied = join(temp, 'backup.sqlite');
  const f = fixture();
  let migrated: Store | undefined;
  let restored: Store | undefined;
  try {
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(schemaV1 + 'PRAGMA user_version=1;');
      legacy.prepare('INSERT INTO people VALUES (?,?,1)').run(alice, 'alice');
      legacy.prepare('INSERT INTO projects VALUES (?,?,1,?)').run('alpha', 'team/alpha', '{}');
      legacy.prepare(`INSERT INTO work(id,project_id,actor_id,title,agent,scope,status,started_at,updated_at)
        VALUES (42,'alpha',?,?,?,'[]','active',?,?)`).run(alice, 'alpha.1 の作業', 'Codex', baseline, baseline);
      legacy.prepare('INSERT INTO handoffs VALUES (9,42,?,?,?)').run(alice, JSON.stringify(handoff), baseline);
    } finally { legacy.close(); }
    migrated = new Store(path);
    migrated.configure(f.config);
    assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, schemaVersion);
    const service = new MeloService(f.config, migrated, f.clock.now);
    const memory = new SharedMemory(new GitHubReader(service, f.github));
    assert.equal((await memory.context(alice, alpha)).recent_handoffs[0]?.id, 9);
    assert.equal(service.getWork(alice, 42).title, 'alpha.1 の作業');
    assert.ok((await memory.save(alice, { ...create, entry: { ...baseEntry, handoff_id: 9 } })).memory_id);
    await backup(migrated.db, copied);
    restored = new Store(copied);
    assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(), []);
    const restoredMemory = new SharedMemory(new GitHubReader(new MeloService(f.config, restored, f.clock.now), f.github));
    const results = await restoredMemory.search(alice, { ...alpha, query: '画像読込' });
    assert.ok(results.items[0]?.memory_id);
    assert.equal(results.items[0]?.work_id, 42);
    assert.equal(results.items[0]?.handoff_id, 9);
  } finally {
    restored?.db.close();
    migrated?.db.close();
    f.store.db.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Discord の保存フォームと検索は実行者に応答し、異なる利用者のフォーム送信を拒否する', async () => {
  const f = fixture();
  try {
    const ui = new DiscordUI(f.reader, () => true, Date.now(), () => {});
    let formId = '';
    const replied: unknown[] = [];
    const shared = {
      id: '700000000000000001', user: { id: alice }, guildId: guild, channelId: channels.command,
      isAutocomplete: () => false,
      deferred: false,
      deferReply: async function (this: { deferred: boolean }, payload: unknown) {
        this.deferred = true;
        replied.push(payload);
      },
      editReply: async (payload: unknown) => { replied.push(payload); },
      reply: async (payload: unknown) => { replied.push(payload); },
    };
    const slash = {
      ...shared, isChatInputCommand: () => true, isModalSubmit: () => false, commandName: 'memory',
      options: { getSubcommand: () => 'save', getInteger: () => null,
        getString: (name: string) => name === 'project' ? 'alpha' : 'specification' },
      showModal: async (modal: { toJSON(): { custom_id: string } }) => { formId = modal.toJSON().custom_id; },
    };
    await ui.onInteraction(slash as unknown as Interaction);
    assert.match(formId, /^melo:memory:/);
    const modal = {
      ...shared, id: '700000000000000002', customId: formId, isChatInputCommand: () => false, isModalSubmit: () => true,
      fields: { getTextInputValue: (field: string) => ({ ...baseEntry, tags: '画像、UI' })[field as 'title' | 'summary' | 'body' | 'tags'] ?? '' },
    };
    await ui.onInteraction({ ...modal, user: { id: bob } } as unknown as Interaction);
    assert.match(JSON.stringify(replied), /フォームを確認できません/);
    await ui.onInteraction(modal as unknown as Interaction);
    assert.match(JSON.stringify(replied), /共有メモリ #1/);
    await ui.onInteraction({ ...slash, user: { id: bob }, options: {
      getSubcommand: () => 'search', getInteger: () => null,
      getString: (name: string) => ({ project: 'alpha', query: '画像読込' })[name as 'project' | 'query'] ?? null,
    } } as unknown as Interaction);
    assert.match(JSON.stringify(replied), /画像表示の確定仕様/);
    assert.equal(replied.filter(x => (x as { flags?: number }).flags === 64).length, 3);
  } finally { f.store.db.close(); }
});
