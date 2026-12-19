// Measures melo on this computer with a generated project. Run after `npm run build`: node --expose-gc scripts/benchmark.mjs [memories] [sessions]
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const [memories, live] = [Number(process.argv[2] ?? 5000), Number(process.argv[3] ?? 30)];
const load = name => import(new URL('../dist/src/' + name + '.js', import.meta.url));
const started = performance.now();
const [{ parseConfig }, { GitHub, GitHubReader }, { MeloService }, { Store }, { SharedMemory }, { Sessions }, { Conflicts }, { Activity }] =
  await Promise.all(['config', 'github', 'service', 'storage', 'memory', 'sessions', 'conflicts', 'activity'].map(load));
const loaded = performance.now() - started;

const folder = mkdtempSync(join(tmpdir(), 'melo-benchmark-'));
const people = ['100000000000000001', '100000000000000002'];
const channel = n => '30000000000000000' + n;
const config = parseConfig({
  guildId: '200000000000000001', commandChannelIds: [channel(1)], dashboardChannelId: channel(2), aiLogChannelId: channel(3),
  people: people.map((discordId, n) => ({ discordId, githubLogin: 'user' + n, admin: n === 0 })),
  projects: [{ id: 'bench', name: 'Bench', owner: 'team', repo: 'bench', members: people, githubChannelId: channel(4) }],
});
// Only the permission check reaches GitHub here, and it gets an immediate answer.
const reader = store => new GitHubReader(new MeloService(config, store), new GitHub('benchmark-token', async () => new Response(null, { status: 204 })));

async function measure(name, runs, task) {
  for (let n = 0; n < 3; n++) await task(n);
  const times = [];
  for (let n = 0; n < runs; n++) { const from = performance.now(); await task(n); times.push(performance.now() - from); }
  times.sort((a, b) => a - b);
  const at = part => times[Math.min(times.length - 1, Math.floor(times.length * part))].toFixed(2);
  console.log(name.padEnd(34) + `median ${at(0.5)} ms   p95 ${at(0.95)} ms   max ${times.at(-1).toFixed(2)} ms   (${runs} runs)`);
}

try {
  const path = join(folder, 'melo.sqlite');
  const store = new Store(path);
  store.configure(config);
  const app = reader(store);
  const words = ['再接続', '同期', '通知', '権限', '移行', '検索', '差分', '招待', '設定', '監査', '画面', '応答', '引き継ぎ', '依存関係', 'セッション', 'キャッシュ'];
  const word = n => words[n % words.length];
  const now = app.melo.now();
  const entry = store.db.prepare("INSERT INTO memory_entries(project_id,category,status,latest_revision,created_at,updated_at) VALUES ('bench',?,'current',1,?,?)");
  const revision = store.db.prepare(`INSERT INTO memory_revisions(memory_id,revision,actor_id,recorded_at,status,title,summary,body,rationale,tags,github_refs,importance,files)
    VALUES (?,1,?,?,'current',?,?,?,?,?,'[]',?,?)`);
  const text = store.db.prepare('INSERT INTO memory_fts(rowid,text) VALUES (?,?)');
  const kinds = ['specification', 'design_policy', 'design_decision', 'known_issue', 'open_item'];
  store.transaction(() => {
    for (let n = 0; n < memories; n++) {
      const title = `${word(n)}の${word(n * 7 + 3)}に関する記録 ${n}`;
      const summary = `${word(n * 3)}と${word(n * 5 + 1)}を確認し、${word(n * 11 + 2)}の扱いを決めた`;
      const body = Array.from({ length: 12 }, (_, line) => `${word(n + line)}の処理では${word(n * 13 + line)}を先に確認する。`).join('\n');
      const id = Number(entry.run(kinds[n % kinds.length], now, now).lastInsertRowid);
      revision.run(id, people[n % 2], now, title, summary, body, '負荷を抑えるため', JSON.stringify([word(n)]), n % 4 + 1, JSON.stringify([`src/module${n % 200}.ts`]));
      text.run(id, [title, summary, body, '負荷を抑えるため', word(n)].join('\n'));
    }
  });
  const sessions = new Sessions(app);
  const files = offset => Array.from({ length: 60 }, (_, n) => ({ path: `src/module${(n * 3 + offset) % 200}.ts`, status: 'modified', additions: 9, deletions: 2,
    ranges: [[n + 1, n + 9], [n + 40, n + 44]], symbols: ['load', 'save'] }));
  const ids = Array.from({ length: live }, () => randomUUID());
  let sequence = 0;
  const sync = n => sessions.sync(people[n % 2], { project_id: 'bench', session_id: ids[n % live], sequence: ++sequence, client: 'Codex', source: 'local_agent', state: 'running',
    branch: 'feat/' + n % live, base: 'b'.repeat(40), started_at: now, activity_at: app.melo.now(), files: files(n % live) });
  for (let n = 0; n < live; n++) await sync(n);

  console.log(`Node.js ${process.version}, ${process.platform} ${process.arch}, ${cpus().length} × ${cpus()[0]?.model.trim()}, ${(totalmem() / 2 ** 30).toFixed(0)} GB memory`);
  console.log(`${memories} memories, ${live} live sessions with 60 files each, database ${(statSync(path).size / 2 ** 20).toFixed(1)} MB\n`);
  const memory = new SharedMemory(app);
  const conflicts = new Conflicts(app);
  const activity = new Activity(app);
  const project = { project_id: 'bench' };
  await measure('search_memory', 60, n => memory.search(people[0], { ...project, query: `${word(n)} ${word(n * 7 + 3)}` }));
  await measure('get_shared_context (task, files)', 40, n => memory.context(people[0], { ...project, task: `${word(n)}の${word(n + 5)}を直す`, files: [`src/module${n}.ts`], max_tokens: 4000 }));
  await measure('get_shared_context (defaults)', 40, () => memory.context(people[0], project));
  await measure('check_conflicts (all sessions)', 40, () => conflicts.check(people[0], project));
  await measure('sync_session', 40, n => sync(n));
  await measure('overlaps after one sync', 40, n => conflicts.announce(config.projects[0], ids[n % live]));
  await measure('list_activity', 40, () => activity.list(people[0], project));
  store.db.close();
  await measure('open the database', 10, () => new Store(path).db.close());
  globalThis.gc?.();
  const { rss, heapUsed } = process.memoryUsage();
  console.log(`\nmodule load ${loaded.toFixed(0)} ms, resident memory ${(rss / 2 ** 20).toFixed(0)} MB, heap in use ${(heapUsed / 2 ** 20).toFixed(0)} MB`);
} finally { rmSync(folder, { recursive: true, force: true }); }
