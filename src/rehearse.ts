import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from './storage.js';

type Contents = { schema: number; tables: Map<string, { columns: string[]; rows: number; digest: string }> };
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

function inspect(file: string, reference?: Contents): Contents {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare('PRAGMA integrity_check').all().every(row => row.integrity_check === 'ok')) throw new Error('整合性検査に失敗しました');
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('外部キーの検査に失敗しました');
    // The full text index keeps its rows in shadow tables whose layout belongs to SQLite.
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts_*' ORDER BY name")
      .all().map(row => String(row.name));
    const tables: Contents['tables'] = new Map();
    for (const name of names) {
      const known = reference?.tables.get(name);
      if (reference && !known) continue;
      const columns = known?.columns ?? db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(row => String(row.name));
      const list = columns.map(quote).join(',');
      const digest = createHash('sha256');
      let rows = 0;
      for (const row of db.prepare(`SELECT ${list} FROM ${quote(name)} ORDER BY ${columns.map((_column, index) => index + 1).join(',')}`).iterate()) {
        digest.update(JSON.stringify(Object.values(row)) + '\n');
        rows++;
      }
      tables.set(name, { columns, rows, digest: digest.digest('hex') });
    }
    return { schema: Number(db.prepare('PRAGMA user_version').get()?.user_version), tables };
  } finally { db.close(); }
}

function same(before: Contents, after: Contents) {
  for (const [name, table] of before.tables) {
    const kept = after.tables.get(name);
    if (kept?.rows !== table.rows || kept.digest !== table.digest) throw new Error('既存の行が変わります: ' + name);
  }
}

type Opened = { db: DatabaseSync };
/**
 * Tries the schema change of this release on copies of a backup, and opens an untouched copy with the previous release.
 * The backup itself is only read.
 */
export function rehearse(Previous: new (path: string) => Opened, backup: string) {
  const folder = mkdtempSync(join(tmpdir(), 'melo-rehearsal-'));
  const [migrated, restored] = [join(folder, 'candidate.sqlite'), join(folder, 'rollback.sqlite')];
  try {
    const before = inspect(backup);
    copyFileSync(backup, migrated);
    copyFileSync(backup, restored);
    new Store(migrated).db.close();
    const after = inspect(migrated, before);
    if (after.schema < before.schema) throw new Error('新しい版のスキーマが現在より古いです');
    same(before, after);
    new Previous(restored).db.close();
    same(before, inspect(restored, before));
    if (after.schema !== before.schema) {
      let refused = false;
      try { new Previous(migrated).db.close(); } catch { refused = true; }
      if (!refused) throw new Error('現在の版が新しいスキーマを拒否しません');
    }
    return { before: before.schema, migrated: after.schema, rollback: before.schema, retained_tables: before.tables.size,
      retained_rows: [...before.tables.values()].reduce((sum, table) => sum + table.rows, 0), integrity: 'ok', foreign_keys: 'ok' };
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [previous, backup, ...extra] = process.argv.slice(2);
  try {
    if (!previous || !backup || extra.length) throw new Error('使い方: node CANDIDATE/dist/src/rehearse.js PREVIOUS_RELEASE BACKUP');
    const release = await import(pathToFileURL(join(previous, 'dist/src/storage.js')).href) as { Store: new (path: string) => Opened };
    console.log(JSON.stringify(rehearse(release.Store, backup)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : '移行の予行に失敗しました');
    process.exitCode = 1;
  }
}
