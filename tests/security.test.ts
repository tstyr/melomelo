import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { noticeEmbed } from '../src/delivery.js';
import { HandoffDrafts } from '../src/handoff-draft.js';
import { listenMcp } from '../src/mcp.js';
import { externalBody, secretFree } from '../src/model.js';
import { Tasks } from '../src/tasks.js';
import { alice, alphaToken, betaToken, bob, fixture } from './fixtures.js';

const alpha = { project_id: 'alpha' };
const carol = '100000000000000003';
function team() {
  const f = fixture();
  f.config.people.push({ discordId: carol, githubLogin: 'carol', admin: false });
  f.config.projects[0]!.members.push(carol);
  f.store.configure(f.config);
  return f;
}

test('二者間の依頼は、同じタスクの引き継ぎ候補を作るほかのメンバーに見せない', async () => {
  const f = team();
  try {
    const tasks = new Tasks(f.reader);
    const task = await tasks.create(alice, { ...alpha, title: '移行' });
    const { work } = f.melo.start(alice, { ...alpha, title: '移行を進める', agent: 'Codex', task_id: task.task_id });
    await tasks.send(bob, { ...alpha, to: 'alice', kind: 'question', body: '二人だけの話', task_id: task.task_id });
    const draft = async (actor: string) => (await new HandoffDrafts(f.reader).draft(actor, { ...alpha, work_id: work.id })).open_requests;
    assert.equal((await draft(alice))?.[0]?.body, '二人だけの話');
    assert.equal((await draft(bob))?.length, 1);
    assert.deepEqual(await draft(carol), []);
  } finally { f.store.db.close(); }
});

test('古い引き渡しの承諾で、その後に決まった担当者からタスクを取り上げない', async () => {
  const f = team();
  try {
    const tasks = new Tasks(f.reader);
    // Bob created the task, so he may still change it after Carol took over.
    const task = await tasks.create(bob, { ...alpha, title: '画面', assignee: 'bob' });
    const offer = () => tasks.send(bob, { ...alpha, to: 'alice', kind: 'handover', body: 'お願いします', task_id: task.task_id });
    const accept = (id: number) => tasks.respond(alice, { ...alpha, collaboration_request_id: id, action: 'accept' });
    const assign = async (assignee: string) => tasks.update(bob, { ...alpha, task_id: task.task_id, assignee,
      expected_version: (await tasks.get(bob, { ...alpha, task_id: task.task_id })).version });
    const old = await offer();
    await assign('carol');
    await assert.rejects(accept(old.collaboration_request_id), /担当または状態が変わっています/);
    assert.equal((await tasks.get(bob, { ...alpha, task_id: task.task_id })).assignee, 'carol');
    // An offer made while Carol has the task names the current state, and one that returned to Bob is his to give.
    const fresh = await offer();
    await assign('bob');
    await accept(fresh.collaboration_request_id);
    assert.equal((await tasks.get(bob, { ...alpha, task_id: task.task_id })).assignee, 'alice');
  } finally { f.store.db.close(); }
});

test('通知の文章に書かれたリンクや見出しを、Discord の装飾として表示しない', () => {
  const text = '[GitHub にログイン](https://evil.example/a) [a](b) [c](<https://evil.example/b>)\n# 重要';
  for (const items of [[{ title: text, text }], [{ title: text, text }, { title: 'b' }]]) {
    const embed = noticeEmbed(items);
    assert.doesNotMatch(embed.title + '\n' + embed.description, /(?<!\\)\]\(|^#/m);
  }
  assert.equal(noticeEmbed([{ title: 't', text: 'src/a[0].ts を修正 (確認済み)' }]).description, 'src/a[0].ts を修正 (確認済み)');
});

test('秘密情報の形を拒否し、通常の文章と長い1行をすぐに処理する', () => {
  // Assembled here, so that no file of this repository contains anything that looks like a real credential.
  const fill = (length: number, letters = 'aB3dE5gH7jK9mN2pQ4') => letters.repeat(20).slice(0, length);
  const secrets = [
    ['eyJ' + fill(33), 'eyJ' + fill(40), fill(43)].join('.'), 'AKI' + 'A' + fill(16, 'ABCD2345'), 'AIz' + 'a' + fill(35), 'npm' + '_' + fill(36),
    'xap' + 'p-1-' + fill(50), 'sk' + '_live_' + fill(24), 'glp' + 'at-' + fill(20), 'ghp' + '_' + fill(36), 'postgres://melo:' + fill(12) + '@db.example/melo',
    'https://discord.com/api/webhooks/' + '1'.repeat(18) + '/' + fill(68), 'https://hooks.slack.com/services/' + fill(40),
    '{"db_password": "' + fill(12) + '"}', "'api-key': '" + fill(12) + "'", 'password: ' + fill(12), '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----',
  ];
  for (const [index, secret] of secrets.entries()) {
    assert.equal(secretFree('前の文 ' + secret + ' 後の文'), false, 'pattern ' + index);
    assert.equal(externalBody('見出し\n' + secret + '\n続き', 2000).text.includes(secret), false, 'body ' + index);
  }
  for (const text of ['パスワードの扱いを決める。token の期限は 30 日', 'https://github.com/team/alpha/pull/7#discussion_r1', 'http://127.0.0.1:8080/v1 へ接続',
    'npm_config_cache_directory を設定', 'team@example.com に連絡', '{"tokens": 400, "secret": true}', 'git@github.com:team/alpha.git', 'src/auth/token-store.ts',
    'asia-northeast1 と asiapacific を比較', 'sk_test を除く']) assert.equal(secretFree(text), true, text);
  const started = performance.now();
  for (const piece of ['eyJ-', 'a', 'a:', 'http://a', '"token"', 'a.b-', ' ', 'x:/']) secretFree(piece.repeat(Math.ceil(65_536 / piece.length)));
  assert.ok(performance.now() - started < 2000, 'took ' + Math.round(performance.now() - started) + ' ms');
});

test('1人の接続が上限に達しても、ほかの利用者は接続できる', async () => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'melo-limit-'));
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\melo-' + randomUUID() : join(dir, 'melo.sock');
  const server = await listenMcp(path, f.reader, () => {});
  const sockets: Socket[] = [];
  const hello = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  const open = (token: string) => new Promise<'ready' | 'closed'>(resolve => {
    const socket = connect(path, () => socket.write(token + '\n' + hello + '\n'));
    sockets.push(socket);
    socket.once('data', () => resolve('ready')).once('close', () => resolve('closed')).on('error', () => {});
  });
  try {
    const first = [];
    for (let index = 0; index < 13; index++) first.push(await open(alphaToken));
    assert.deepEqual(first, [...Array<string>(12).fill('ready'), 'closed']);
    assert.equal(await open(betaToken), 'ready');
    const ended = new Promise(resolve => sockets[0]!.once('close', resolve));
    sockets[0]!.destroy();
    await ended;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(await open(alphaToken), 'ready');
  } finally {
    for (const socket of sockets) socket.destroy();
    await server.close();
    f.store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
