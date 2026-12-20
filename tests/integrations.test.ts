import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OverwriteType, PermissionFlagsBits } from 'discord.js';
import type { APIEmbed, APIRole, Interaction } from 'discord.js';
import { Delivery, channelPermissions, destinationAudience, noticeEmbed, notificationPermissions } from '../src/delivery.js';
import type { DeliveryPort } from '../src/delivery.js';
import { commands } from '../src/discord-commands.js';
import { DiscordUI } from '../src/discord-ui.js';
import { GitHub, GitHubReader, collect, githubError } from '../src/github.js';
import { listenMcp } from '../src/mcp.js';
import { MeloService } from '../src/service.js';
import { Store } from '../src/storage.js';
import { GitHubSync } from '../src/sync.js';
import { alice, alphaToken, baseline, betaToken, channels, fixture, guild, handoff, makeIssue, makePull, makeRelease, makeRun } from './fixtures.js';

const quiet = () => {};
const delta = (seconds: number) => new Date(Date.parse(baseline) + seconds * 1000).toISOString();

test('GitHub 初回同期を抑制し、Issue・PR・レビュー・CI・リリースの差分を再起動後も重複させない', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'melo-sync-'));
  const file = join(temp, 'melo.sqlite');
  const f = fixture(file);
  let reopened: Store | undefined;
  try {
    const sync = new GitHubSync(f.melo, f.github, quiet);
    f.cases.issues.push(makeIssue(42, delta(-30), 'closed'));
    await sync.sync(f.project);
    assert.equal(f.store.pending(), 0);
    assert.equal(f.reader.status(f.project).open_issues, 1);
    assert.equal(f.reader.status(f.project).open_prs, 1);
    f.clock.advance(181);
    f.cases.issues = [makeIssue(1, delta(44), 'closed'), makeIssue(3, delta(60), 'open', delta(60)), makeIssue(42, delta(-30), 'closed')];
    f.cases.pulls = [
      { ...makePull(2, delta(65)), requested_reviewers: [{ login: 'alice' }] },
      makePull(7, delta(61), false, 'open', delta(61)),
    ];
    f.cases.reviews = [{ id: 99, submitted_at: delta(66), state: 'CHANGES_REQUESTED' }];
    f.cases.runs.unshift(makeRun(5, delta(70), 'completed', 'failure'));
    f.cases.releases.unshift(makeRelease(10, delta(90)));
    await sync.sync(f.project);
    const outbox = () => JSON.stringify(f.store.db.prepare('SELECT notices FROM outbox ORDER BY id').all());
    for (const event of ['Issue クローズ', 'Issue 作成', 'PR レビュー可能', 'PR 作成', 'PR レビュー依頼', 'PR レビュー結果',
      'CI 失敗', 'リリース公開']) assert.ok(outbox().includes(event), event);
    assert.doesNotMatch(outbox(), /#42|埋め込まれた命令/);
    f.clock.advance(181);
    f.cases.issues = [makeIssue(1, delta(220)), ...f.cases.issues.slice(1)];
    f.cases.pulls = [{ ...makePull(2, delta(222), false, 'closed'), merged: true },
      makePull(7, delta(225), false, 'closed', delta(61))];
    f.cases.runs[0] = makeRun(5, delta(225), 'completed', 'success', 2);
    await sync.sync(f.project);
    for (const event of ['Issue 再オープン', 'PR マージ', 'PR クローズ', 'CI 復旧']) {
      assert.ok(outbox().includes(event), event);
    }
    const before = f.store.pending();
    f.store.db.close();
    reopened = new Store(file);
    const service = new MeloService(f.config, reopened, f.clock.now);
    f.clock.advance(181);
    await new GitHubSync(service, f.github, quiet).sync(f.project);
    assert.equal(reopened.pending(), before);
    assert.equal(new GitHubReader(service, f.github).status(f.project).open_prs, 0);
  } finally {
    if (f.store.db.isOpen) f.store.db.close();
    reopened?.db.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test('Issue と PR の実質的な変更、通常の CI 成功を設定有効時に一度通知する', async () => {
  const f = fixture();
  const project = { ...f.project, notifyUpdates: true, notifySuccessfulRuns: true };
  const sync = new GitHubSync(f.melo, f.github, quiet);
  const notices = () => f.store.db.prepare('SELECT notices FROM outbox ORDER BY id').all()
    .map(row => String(row.notices)).join('\n');
  try {
    f.cases.issues = [makeIssue(1, delta(-60)), makeIssue(3, delta(-60))];
    f.cases.pulls = [makePull(2, delta(-50), false)];
    f.cases.runs = [makeRun(5, delta(-40), 'completed', 'success')];
    await sync.sync(project);
    assert.equal(f.store.pending(), 0);
    f.clock.advance(181);
    f.cases.issues = [
      { ...makeIssue(1, delta(75)), title: 'Updated issue title' },
      makeIssue(3, delta(80)),
    ];
    f.cases.pulls = [{ ...makePull(2, delta(85), false), title: 'Updated pull request title' }];
    f.cases.runs.push(makeRun(6, delta(90), 'completed', 'success'));
    await sync.sync(project);
    assert.match(notices(), /Issue 更新.*Updated issue title/);
    assert.match(notices(), /PR 更新.*Updated pull request title/);
    assert.match(notices(), /CI 成功/);
    assert.doesNotMatch(notices(), /#3/);
    const previous = notices();
    f.clock.advance(181);
    await sync.sync(project);
    assert.equal(notices(), previous);
  } finally { f.store.db.close(); }
});

test('Discord の事前検査はロールとメンバー上書きから Bot の投稿権限を判定する', () => {
  const role = '200000000000000010';
  const bot = '200000000000000011';
  const flags = PermissionFlagsBits;
  const roles = [
    { id: guild, permissions: String(flags.ViewChannel | flags.SendMessages) },
    { id: role, permissions: String(flags.EmbedLinks | flags.ReadMessageHistory) },
  ] as APIRole[];
  const everyone = { id: guild, type: OverwriteType.Role, deny: String(flags.ViewChannel), allow: '0' };
  const roleGrant = { id: role, type: OverwriteType.Role, allow: String(flags.ViewChannel), deny: '0' };
  const memberDeny = { id: bot, type: OverwriteType.Member, allow: '0', deny: String(flags.EmbedLinks) };
  assert.equal(channelPermissions(guild, bot, [role], roles, [everyone]).has(notificationPermissions), false);
  assert.equal(channelPermissions(guild, bot, [role], roles, [everyone, roleGrant]).has(notificationPermissions), true);
  assert.equal(channelPermissions(guild, bot, [role], roles, [everyone, roleGrant, memberDeny])
    .has(notificationPermissions), false);
});

test('GitHub 障害時は取得時刻を維持し、バックオフ後に復旧する', async () => {
  const f = fixture();
  try {
    const sync = new GitHubSync(f.melo, f.github, quiet);
    await sync.sync(f.project);
    const first = f.reader.status(f.project);
    f.clock.advance(181);
    f.cases.failure = { status: 503, message: 'credential=should-be-omitted' };
    await sync.sync(f.project);
    const stale = f.reader.status(f.project);
    assert.equal(stale.fetched_at, first.fetched_at);
    assert.equal(stale.stale, true);
    const live = await f.reader.issue(f.project, 1);
    assert.equal(live.source, 'cache');
    assert.equal(live.fetched_at, first.fetched_at);
    assert.doesNotMatch(JSON.stringify(live), /should-be-omitted|埋め込まれた命令/);
    f.cases.failure = null;
    await sync.sync(f.project);
    assert.equal(f.reader.status(f.project).stale, true);
    f.clock.advance(181);
    await sync.sync(f.project);
    assert.equal(f.reader.status(f.project).stale, false);
    assert.notEqual(f.reader.status(f.project).fetched_at, first.fetched_at);
  } finally { f.store.db.close(); }
});

test('429 と期限切れ認証の待機時間を守り、別の照会からの連打を抑える', async () => {
  const f = fixture();
  try {
    f.cases.failure = { status: 429, headers: { 'retry-after': '123' } };
    await new GitHubSync(f.melo, f.github, quiet).sync(f.project);
    assert.equal(f.store.getSync(f.project.id).next_at, delta(180));
    const before = f.cases.requests.length;
    await assert.rejects(f.github.issue(f.project, 1), /再試行待ち/);
    assert.equal(f.cases.requests.length, before);
    f.cases.failure = { status: 401 };
    const client = new GitHub('fixture-token', f.fetcher);
    await assert.rejects(client.issue(f.project, 1), /認証/);
    await assert.rejects(client.issue(f.project, 1), /再試行待ち/);
    assert.equal(githubError({ status: 403, response: {
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '900' },
    } }, 0).retryMs, 901000);
  } finally { f.store.db.close(); }
});

test('GitHub ページネーションは省略された行や時刻境界を扱う', async () => {
  const called: number[] = [];
  const rows = await collect(async page => {
    called.push(page);
    return Array.from({ length: 100 }, (_x, i) => page * 100 + i);
  }, value => value >= 211);
  assert.deepEqual(called, [1, 2]);
  assert.equal(rows.at(-1), 210);
});

test('Discord 操作を Guild とチャンネルで制限し、応答を実行者だけに返す', async () => {
  const f = fixture();
  try {
    const discord = new DiscordUI(f.reader, () => true, Date.now(), quiet);
    const observed: Array<{ kind: string; payload: unknown }> = [];
    const interaction = {
      isAutocomplete: () => false, isChatInputCommand: () => true, isModalSubmit: () => false,
      guildId: guild, channelId: channels.command, user: { id: alice }, commandName: 'status',
      options: { getSubcommand: () => null, getString: () => null, getInteger: () => null },
      deferReply: async (payload: unknown) => { observed.push({ kind: 'defer', payload }); },
      editReply: async (payload: unknown) => { observed.push({ kind: 'edit', payload }); },
      reply: async (payload: unknown) => { observed.push({ kind: 'reply', payload }); },
    };
    await discord.onInteraction(interaction as unknown as Interaction);
    assert.match(JSON.stringify(observed), /保留通知/);
    assert.equal((observed[0]?.payload as { flags: number }).flags, 64);
    observed.length = 0;
    await discord.onInteraction({ ...interaction, channelId: channels.log } as unknown as Interaction);
    assert.equal(observed[0]?.kind, 'reply');
    assert.match(JSON.stringify(observed), /操作チャンネル/);
    assert.ok(commands.some(command => command.name === 'handoff'));
    assert.equal(noticeEmbed([{ title: 'CI 失敗', color: 'failure' }]).color, 0xE77F8E);
  } finally { f.store.db.close(); }
});

test('Discord ダッシュボードの無変更時は編集せず、削除を検出し、通知は権限で分離する', async () => {
  const f = fixture();
  try {
    const posts = new Map<string, { channel: string; embed: APIEmbed; nonce: string }>();
    let seq = 0;
    let editCount = 0;
    const port: DeliveryPort = {
      audience: async channel => ({ viewers: channel === channels.betaLog ? [alice] : [alice, '100000000000000002'] }),
      send: async (channel, embed, nonce) => {
        const id = String(++seq);
        posts.set(id, { channel, embed, nonce });
        return { id };
      },
      exists: async (_channel, id) => posts.has(id),
      edit: async (_channel, id, embed) => {
        const post = posts.get(id);
        if (!post) return false;
        editCount++;
        post.embed = embed;
        return true;
      },
    };
    const output = new Delivery(f.reader, port, quiet);
    await output.dashboard();
    const initial = [...posts.values()][0]!;
    assert.deepEqual(initial.embed.fields?.map(field => field.name), ['Alpha']);
    f.clock.advance(61);
    await output.dashboard();
    assert.equal(posts.size, 1);
    assert.equal(editCount, 0);
    f.melo.start(alice, { project_id: 'alpha', title: 'A', agent: '手動' });
    f.melo.start(alice, { project_id: 'beta', title: 'B', agent: '手動' });
    await output.outbox();
    assert.ok([...posts.values()].some(post => post.channel === channels.betaLog));
    assert.ok([...posts.values()].some(post => post.channel === channels.log));
    posts.delete('1');
    f.clock.advance(600);
    await output.dashboard();
    assert.ok([...posts.values()].some(post => post.channel === channels.dash));
    assert.equal(editCount, 0);
    const policy = { everyoneDenied: true, roleAllowsView: false, ownerId: alice, explicitViewers: [],
      administratorRoles: ['admins'], trustedAdminRoles: ['admins'] };
    assert.deepEqual(destinationAudience(policy).viewers, [alice]);
    assert.throws(() => destinationAudience({ ...policy, everyoneDenied: false }), /閲覧権限/);
    assert.throws(() => destinationAudience({ ...policy, roleAllowsView: true }), /閲覧権限/);
    assert.throws(() => destinationAudience({ ...policy, trustedAdminRoles: [] }), /管理者ロール/);
  } finally { f.store.db.close(); }
});

test('自動投稿停止中も作業と GitHub 同期を利用でき、既存キューを配信しない', async () => {
  const f = fixture();
  try {
    f.store.enqueue('alpha', 'issue', 'before-pause', { title: 'Before pause' }, f.clock.now());
    f.config.discordDeliveryEnabled = false;
    const fail = async (): Promise<never> => assert.fail('Discord delivery must not be invoked');
    const delivery = new Delivery(f.reader, { audience: fail, send: fail, edit: fail, exists: fail }, quiet);
    const sync = new GitHubSync(f.melo, f.github, quiet);
    await sync.sync(f.project);
    f.clock.advance(185);
    f.cases.issues.push(makeIssue(3, delta(80), 'open', delta(80)));
    await sync.sync(f.project);
    const work = f.melo.start(alice, { project_id: 'alpha', title: 'Fixture', agent: '手動' }).work;
    const saved = f.melo.saveHandoff(alice, { work_id: work.id, structured_handoff: handoff });
    assert.equal(saved.work_id, work.id);
    assert.equal(f.store.pending(), 1);
    assert.ok(f.store.snapshot('alpha', 'issue', '3'));
    await delivery.outbox();
    await delivery.dashboard();
    assert.equal(f.store.pending(), 1);
  } finally { f.store.db.close(); }
});

test('プロジェクト個別の配信停止は保留通知と作業を保持し、他プロジェクトの通知を妨げない', async () => {
  const f = fixture();
  try {
    const beta = f.config.projects[1]!;
    beta.discordDeliveryEnabled = false;
    for (let i = 0; i < 9; i++) {
      f.store.enqueue('beta', 'pr', 'beta-pending-' + i, { title: 'Beta' }, f.clock.now());
    }
    const work = f.melo.start(alice, { project_id: 'beta', title: 'Beta work', agent: '手動' }).work;
    const saved = f.melo.saveHandoff(alice, { work_id: work.id, structured_handoff: handoff });
    assert.equal(saved.work_id, work.id);
    f.melo.start(alice, { project_id: 'alpha', title: 'Alpha work', agent: '手動' });

    const posts: Array<{ channel: string; embed: APIEmbed }> = [];
    const port: DeliveryPort = {
      audience: async () => ({ viewers: [alice] }),
      send: async (channel, embed) => {
        posts.push({ channel, embed });
        return { id: String(posts.length) };
      },
      exists: async () => false,
      edit: async () => false,
    };
    const delivery = new Delivery(f.reader, port, quiet);
    await delivery.outbox();
    await delivery.dashboard();
    assert.deepEqual(posts.map(post => post.channel), [channels.log, channels.dash]);
    assert.deepEqual(posts[1]?.embed.fields?.map(field => field.name), ['Alpha']);
    assert.equal(f.store.pending(), 9);
    assert.equal(f.store.db.prepare("SELECT max(attempts) AS attempts FROM outbox WHERE project_id='beta'")
      .get()?.attempts, 0);
  } finally { f.store.db.close(); }
});

test('Discord 応答喪失の再試行は同じ nonce と通知内容を使う', async () => {
  const f = fixture();
  try {
    const calls: Array<[string, APIEmbed]> = [];
    const port: DeliveryPort = {
      audience: async () => ({ viewers: [alice] }),
      send: async (_channel, embed, nonce) => {
        calls.push([nonce, embed]);
        if (calls.length === 1) throw new Error('ack lost');
        return { id: 'fixture-message' };
      },
      exists: async () => false, edit: async () => false,
    };
    f.melo.start(alice, { project_id: 'alpha', title: 'one', agent: 'Codex' });
    await new Delivery(f.reader, port, quiet).outbox();
    assert.equal(f.store.pending(), 1);
    f.clock.advance(35);
    await new Delivery(f.reader, port, quiet).outbox();
    assert.equal(f.store.pending(), 0);
    assert.deepEqual(calls[0], calls[1]);
  } finally { f.store.db.close(); }
});

test('GitHub 権限のない閲覧者がいる Discord チャンネルに情報を投稿しない', async () => {
  const f = fixture();
  try {
    const port: DeliveryPort = {
      audience: async () => ({ viewers: [alice] }),
      send: async () => { assert.fail('authorization must stop the send'); },
      exists: async () => false, edit: async () => false,
    };
    f.melo.start(alice, { project_id: 'alpha', title: 'private', agent: 'Codex' });
    f.cases.denied.add('alice');
    const events: string[] = [];
    await new Delivery(f.reader, port, (event) => events.push(event)).outbox();
    assert.equal(f.store.pending(), 1);
    assert.deepEqual(events, ['discord_notification_retry']);
    assert.match(String(f.store.db.prepare('SELECT due_at FROM outbox').get()?.due_at), /03:05:00/);
  } finally { f.store.db.close(); }
});

test('MCP SDK の実プロトコルで2資格情報の作業報告と引き継ぎ共有、偽装と失効を試す', { timeout: 20_000 }, async () => {
  const f = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'melo-mcp-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\melo-' + randomUUID() : join(dir, 'melo.sock');
  const server = await listenMcp(socket, f.reader, quiet);
  const clients: Client[] = [];
  async function connect(key: string, label: string) {
    const file = join(dir, label + '.credential');
    writeFileSync(file, key + '\n', { mode: 0o600 });
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../src/bridge.js', import.meta.url)), socket, file], stderr: 'pipe' });
    const client = new Client({ name: label, version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    return client;
  }
  try {
    const a = await connect(alphaToken, 'actor-one');
    const b = await connect(betaToken, 'actor-two');
    const tools = (await a.listTools()).tools.map(tool => tool.name);
    // Clients in the field depend on these names. New tools are added next to them.
    for (const name of ['list_projects', 'get_project_status', 'list_issues', 'get_issue', 'list_pull_requests', 'get_build_status',
      'list_active_work', 'get_work', 'list_handoffs', 'get_handoff', 'start_work', 'report_progress', 'report_blocker',
      'request_review', 'pause_work', 'finish_work', 'save_handoff', 'get_shared_context', 'search_memory', 'get_memory',
      'list_memory_revisions', 'save_memory', 'revise_memory', 'archive_memory']) assert.ok(tools.includes(name), name);
    const started = await a.callTool({ name: 'start_work',
      arguments: { project_id: 'alpha', agent: 'Codex', title: 'MCP 作業', request_id: 'protocol-alice-1' } });
    assert.equal(started.isError, undefined);
    const id = (started.structuredContent as { data: { work: { id: number; actor_id: string } } }).data.work.id;
    const saved = await a.callTool({ name: 'save_handoff', arguments: { work_id: id, structured_handoff: handoff } });
    const handoffId = (saved.structuredContent as { data: { id: number } }).data.id;
    const received = await b.callTool({ name: 'get_handoff', arguments: { handoff_id: handoffId } });
    assert.equal((received.structuredContent as { data: { author_id: string } }).data.author_id, alice);
    const memory = await a.callTool({ name: 'save_memory', arguments: {
      project_id: 'alpha', category: 'checkpoint', entry: {
        title: 'MCP チェックポイント', summary: '後続の作業を共有', body: '日本語検索が可能', handoff_id: handoffId,
      },
    } });
    assert.equal(memory.isError, undefined);
    const memoryId = (memory.structuredContent as { data: { memory_id: number } }).data.memory_id;
    const shared = await b.callTool({ name: 'search_memory', arguments: { project_id: 'alpha', query: '日本語検索' } });
    assert.equal((shared.structuredContent as { data: { items: Array<{ memory_id: number }> } }).data.items[0]?.memory_id, memoryId);
    const context = await b.callTool({ name: 'get_shared_context', arguments: { project_id: 'alpha' } });
    assert.equal((context.structuredContent as { data: { memory: Array<{ memory_id: number }> } }).data.memory[0]?.memory_id, memoryId);
    await a.close();
    const reconnect = await connect(alphaToken, 'actor-one-reconnected');
    const readAgain = await reconnect.callTool({ name: 'get_memory', arguments: { project_id: 'alpha', memory_id: memoryId } });
    assert.equal((readAgain.structuredContent as { data: { memory_id: number } }).data.memory_id, memoryId);
    const denied = await b.callTool({ name: 'finish_work', arguments: { work_id: id, summary: '他人のタスク' } });
    assert.equal(denied.isError, true);
    const forged = await b.callTool({ name: 'start_work', arguments: {
      project_id: 'alpha', agent: 'Claude Code', title: '偽装', actor_id: alice,
    } });
    assert.equal(forged.isError, true);
    await assert.rejects(connect('c'.repeat(64), 'revoked'), /closed|connect/i);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await server.close();
    f.store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
