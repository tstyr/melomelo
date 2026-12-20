import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { health } from '../src/health.js';
import { rehearse } from '../src/rehearse.js';
import { Store, migrations, schemaVersion } from '../src/storage.js';
import { alice, baseline, bob, fixture, handoff } from './fixtures.js';

/** A release as it was published: it applies its own migrations and refuses a newer database. */
const release = (version: number) => class {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    const current = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
    if (current > version) { this.db.close(); throw new Error('newer schema'); }
    for (const sql of migrations.slice(current, version)) this.db.exec(sql);
    this.db.exec('PRAGMA user_version=' + version);
  }
};

function legacyDatabase(path: string, version: number) {
  const { db } = new (release(version))(path);
  db.exec('PRAGMA foreign_keys=ON; BEGIN');
  for (const [id, login] of [[alice, 'alice'], [bob, 'bob']] as const) db.prepare('INSERT INTO people VALUES (?,?,0)').run(id, login);
  db.prepare("INSERT INTO projects VALUES ('alpha','team/alpha',1,'{}')").run();
  db.prepare("INSERT INTO memberships VALUES ('alpha',?)").run(alice);
  for (let id = 1; id <= 40; id++) {
    db.prepare(`INSERT INTO work(id,project_id,actor_id,title,agent,scope,status,started_at,updated_at,summary) VALUES (?,'alpha',?,?,'Codex','["src"]',?,?,?,?)`)
      .run(id, id % 2 ? alice : bob, '作業 ' + id, id % 3 ? 'active' : 'finished', baseline, baseline, '進捗 ' + id);
    db.prepare('INSERT INTO handoffs VALUES (?,?,?,?,?)').run(id, id, alice, JSON.stringify(handoff), baseline);
    db.prepare("INSERT INTO audit(actor_id,project_id,action,object_id,created_at) VALUES (?,'alpha','start',?,?)").run(alice, id, baseline);
    if (version < 2) continue;
    db.prepare("INSERT INTO memory_entries VALUES (?,'alpha','design_decision','current',1,?,?)").run(id, baseline, baseline);
    db.prepare(`INSERT INTO memory_revisions(memory_id,revision,actor_id,recorded_at,status,title,summary,body,rationale,tags,work_id,github_refs)
      VALUES (?,1,?,?,'current',?,'概要','本文','理由','["移行"]',?,'[]')`).run(id, alice, baseline, '判断 ' + id, id);
    db.prepare('INSERT INTO memory_fts(rowid,text) VALUES (?,?)').run(id, '判断 ' + id + ' 移行の記録');
  }
  if (version >= 3) db.prepare(`INSERT INTO invitations VALUES ('i1','h','alpha',?,'bob','contributor','active','key',?,?,?,?)`).run(bob, alice, alice, baseline, baseline);
  db.exec('COMMIT');
  db.close();
}

test('公開済みの各スキーマから最新へ移行し、既存の行をすべて保つ。旧版は新しい DB を拒否する', () => {
  const folder = mkdtempSync(join(tmpdir(), 'melo-upgrade-'));
  try {
    for (const version of [1, 2, 3]) {
      const path = join(folder, version + '.sqlite');
      legacyDatabase(path, version);
      const result = rehearse(release(version), path);
      assert.deepEqual([result.before, result.migrated, result.rollback], [version, schemaVersion, version]);
      assert.ok(result.retained_rows >= (version === 1 ? 124 : 204), String(result.retained_rows));
      // The rehearsal leaves the backup alone.
      const untouched = new DatabaseSync(path, { readOnly: true });
      assert.equal(untouched.prepare('PRAGMA user_version').get()?.user_version, version);
      untouched.close();
      const store = new Store(path);
      if (version === 3) {
        assert.equal(store.db.prepare("SELECT count(*) AS n FROM memory_fts WHERE memory_fts MATCH '\"移行の記録\"'").get()?.n, 40);
        assert.deepEqual({ ...store.db.prepare('SELECT importance,source,files FROM memory_revisions WHERE memory_id=7').get() }, { importance: 2, source: null, files: '[]' });
        assert.equal(store.invitationPermission('alpha', bob), 'contributor');
      }
      store.db.close();
      assert.throws(() => new (release(version))(path), /newer schema/);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('行を失う移行と、壊れた外部キーを予行で止める', () => {
  const folder = mkdtempSync(join(tmpdir(), 'melo-upgrade-'));
  try {
    const path = join(folder, 'backup.sqlite');
    legacyDatabase(path, 3);
    const Careless = class extends release(3) {
      constructor(file: string) { super(file); this.db.exec('DELETE FROM audit WHERE id=1'); }
    };
    assert.throws(() => rehearse(Careless, path), /既存の行が変わります: audit/);
    const broken = new DatabaseSync(path);
    broken.exec("PRAGMA foreign_keys=OFF; UPDATE handoffs SET work_id=999 WHERE id=1;");
    broken.close();
    assert.throws(() => rehearse(release(3), path), /外部キー/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('稼働確認は応答停止だけを再起動の対象とし、外部の障害と区別する', () => {
  const folder = mkdtempSync(join(tmpdir(), 'melo-health-'));
  const path = join(folder, 'melo.sqlite');
  const f = fixture();
  try {
    const store = new Store(path);
    store.configure(f.config);
    assert.equal(health(path).status, 'not_responding');
    const beat = (at: string, discord = 'ready') => store.setSetting('heartbeat', { at, started_at: at, version: 'test', discord, memory_mb: 80, loops: {} });
    const now = new Date();
    const at = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();
    beat(at(30));
    for (const id of ['alpha', 'beta']) store.saveSync(id, { cursor: null, baseline_at: at(60), synced_at: at(60), error: null, failures: 0, next_at: null });
    const good = health(path, now.toISOString());
    assert.deepEqual(good.problems.filter(item => item !== 'disk'), []);
    store.saveSync('beta', { cursor: null, baseline_at: at(60), synced_at: at(60), error: 'network', failures: 3, next_at: null });
    beat(at(30), 'connecting');
    store.enqueue('alpha', 'ai', 'old', { title: 't', text: 'x' }, at(7200));
    const degraded = health(path, now.toISOString());
    assert.equal(degraded.status, 'degraded');
    assert.deepEqual(degraded.problems.filter(item => item !== 'disk'), ['discord', 'github', 'delivery']);
    beat(at(600));
    assert.equal(health(path, now.toISOString()).status, 'not_responding');
    store.db.close();
    const admin = fileURLToPath(new URL('../src/admin.js', import.meta.url));
    const run = spawnSync(process.execPath, [admin, 'health', path], { encoding: 'utf8' });
    assert.equal(run.status, 3);
    assert.equal((JSON.parse(run.stdout) as { status: string }).status, 'not_responding');
  } finally {
    f.store.db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('予行コマンドは失敗を終了コードで知らせる', () => {
  const script = fileURLToPath(new URL('../src/rehearse.js', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [script], { stdio: 'pipe' }), /使い方/);
});
