import { randomBytes, randomUUID } from 'node:crypto';
import { linkSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { configFromFile, environment } from './config.js';
import { exitCodes, health } from './health.js';
import { hash } from './model.js';
import { Invitations } from './invitations.js';
import { schemaVersion, Store } from './storage.js';
import { MeloService } from './service.js';

async function run() {
  const [action, argument, ...extra] = process.argv.slice(2);
  const { configPath, dbPath } = environment();
  if (extra.length) throw new Error();
  if (action === 'check') {
    try {
      const config = configFromFile(argument ?? configPath);
      console.log('プロジェクト ' + config.projects.length + ' 件、利用者 ' + config.people.length + ' 人の設定を確認しました');
    } catch (error) {
      console.error(error instanceof Error ? error.message : '設定を確認できません');
      process.exitCode = 1;
    }
    return;
  }
  if (action === 'credential' && argument) {
    const credential = randomBytes(32).toString('hex');
    writeFileSync(argument, credential + '\n', { flag: 'wx', mode: 0o600 });
    console.log(hash(credential));
    return;
  }
  if ((action === 'invite-plan' || action === 'invite-activate') && argument) {
    const config = configFromFile(configPath);
    const store = new Store(dbPath);
    try {
      const invitations = new Invitations(new MeloService(config, store));
      if (action === 'invite-plan') console.log(JSON.stringify(invitations.provisioningPlan(argument)));
      else { invitations.activate(argument); console.log('参加権限を有効にしました'); }
    } finally { store.db.close(); }
    return;
  }
  if (action === 'integrity') {
    const file = argument ?? dbPath;
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    try {
      const valid = db.prepare('PRAGMA integrity_check').all().every(row => row.integrity_check === 'ok')
        && db.prepare('PRAGMA foreign_key_check').all().length === 0;
      if (!valid) throw new Error();
      console.log('SQLite の整合性と外部キーを確認しました');
    } finally { db.close(); }
    return;
  }
  if (action === 'health') {
    const report = health(argument ?? dbPath);
    console.log(JSON.stringify(report));
    process.exitCode = exitCodes[report.status];
    return;
  }
  if (action === 'upgrade-mode') {
    const db = new DatabaseSync(argument ?? dbPath, { readOnly: true, timeout: 5000 });
    try {
      const existing = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      console.log(existing === schemaVersion ? 'compatible' : 'maintenance');
    } finally { db.close(); }
    return;
  }
  if (action === 'backup' && argument) {
    const target = resolve(argument);
    const temporary = target + '.' + randomUUID() + '.tmp';
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
      try {
        await backup(db, temporary);
        linkSync(temporary, target);
      } finally { rmSync(temporary, { force: true }); }
      console.log('SQLite バックアップを作成しました');
    } finally { db.close(); }
    return;
  }
  throw new Error();
}

run().catch(() => {
  console.error('処理できませんでした。check | credential | integrity | health | backup | invite-plan | invite-activate の引数と権限を確認してください。');
  process.exitCode = 1;
});
