import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MessageFlags } from 'discord.js';
import type { Interaction } from 'discord.js';
import { DiscordUI } from '../src/discord-ui.js';
import { Invitations } from '../src/invitations.js';
import { SharedMemory } from '../src/memory.js';
import { MeloService } from '../src/service.js';
import { Store } from '../src/storage.js';
import { alice, bob, channels, fixture, guild } from './fixtures.js';

const input = { discord: bob, github: 'bob', project: 'beta', permission: 'reader', minutes: 10 };
const other = '100000000000000003';
function publicBlob() {
  const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'),
    Buffer.from([0, 0, 0, 32]), Buffer.from(jwk.x!, 'base64url')]).toString('base64');
}
const submission = (code: string, key = publicBlob()) => 'melo1.' + code + '.ssh-ed25519.' + key;

test('招待の試行制限は無効入力も数え、SQLite の再起動とアカウント分離を維持する', () => {
  const directory = mkdtempSync(join(tmpdir(), 'melo-invite-attempts-'));
  const path = join(directory, 'melo.sqlite');
  const f = fixture(path);
  let restarted: Store | undefined;
  try {
    const invites = new Invitations(f.melo);
    const invite = invites.create(alice, { ...input, minutes: 30 });
    for (let count = 0; count < 5; count++) assert.throws(() => invites.request(bob, 'invalid'), /参加申請/);
    assert.throws(() => invites.request(bob, submission(invite.code)), /試行回数/);
    assert.throws(() => invites.request(other, submission(invite.code)), /アカウント/);
    f.store.db.close();
    restarted = new Store(path);
    const afterRestart = new Invitations(new MeloService(f.config, restarted, f.clock.now));
    assert.throws(() => afterRestart.request(bob, submission(invite.code)), /試行回数/);
    f.clock.advance(600);
    restarted.setSetting('unrelated-setting', 1);
    restarted.prune(f.clock.now(), 90);
    assert.equal(restarted.db.prepare("SELECT count(*) AS count FROM settings WHERE name GLOB 'invite-attempt:*'").get()?.count, 0);
    assert.equal(restarted.getSetting('unrelated-setting'), 1);
    assert.equal(afterRestart.request(bob, submission(invite.code)).id, invite.id);
  } finally {
    if (f.store.db.isOpen) f.store.db.close();
    restarted?.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('招待コードはハッシュ保存され、対象者、期限、単回利用、承認順序を強制する', () => {
  const f = fixture();
  try {
    const invites = new Invitations(f.melo);
    assert.throws(() => invites.create(bob, input), /管理者/);
    const first = invites.create(alice, input);
    assert.match(first.code, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(f.store.db.prepare('SELECT code_hash FROM invitations').get()?.code_hash, first.code);
    assert.throws(() => invites.request(other, submission(first.code)), /アカウント/);
    assert.throws(() => invites.approve(alice, first.id), /状態/);
    assert.throws(() => invites.provisioningPlan(first.id), /状態/);
    f.clock.advance(601);
    assert.throws(() => invites.request(bob, submission(first.code)), /期限/);
    const next = invites.create(alice, input);
    assert.notEqual(next.code, first.code);
    const key = publicBlob();
    assert.equal(invites.request(bob, submission(next.code, key)).id, next.id);
    assert.throws(() => invites.request(bob, submission(next.code)), /状態/);
    assert.throws(() => invites.approve(bob, next.id), /管理者/);
    invites.approve(alice, next.id);
    assert.match(invites.provisioningPlan(next.id).publicKey, /^ssh-ed25519 /);
    f.clock.advance(601);
    assert.throws(() => invites.activate(next.id), /期限/);
    assert.doesNotMatch(JSON.stringify(invites.members(alice, 'beta')), /ssh-ed25519/);
  } finally { f.store.db.close(); }
});

test('承認と設定が両方揃うまで非公開、読み取り権限と即時失効を既存 MCP 経路で強制する', async () => {
  const f = fixture();
  try {
    const invites = new Invitations(f.melo);
    const beta = f.config.projects.find(project => project.id === 'beta')!;
    const invite = invites.create(alice, input);
    invites.request(bob, submission(invite.code));
    invites.approve(alice, invite.id);
    assert.throws(() => invites.activate(invite.id), /アカウントの設定/);
    beta.members.push(bob);
    beta.invitationMembers.push(bob);
    f.store.configure(f.config);
    assert.equal(await f.reader.allowed(bob, beta), false);
    invites.activate(invite.id);
    invites.activate(invite.id);
    assert.throws(() => invites.provisioningPlan(invite.id), /状態/);
    assert.equal(await f.reader.allowed(bob, beta), true);
    assert.throws(() => f.melo.start(bob, { project_id: 'beta', title: 'Test task', agent: 'Codex' }), /読み取り専用/);
    const memory = new SharedMemory(f.reader);
    assert.equal((await memory.context(bob, { project_id: 'beta' })).project_id, 'beta');
    await assert.rejects(memory.save(bob, { project_id: 'beta', category: 'specification',
      entry: { title: 'Test', summary: 'Fixture only', body: 'Fixture details' } }), /読み取り専用/);
    invites.revoke(alice, invite.id);
    assert.equal(await f.reader.allowed(bob, beta), false);
    assert.throws(() => invites.provisioningPlan(invite.id), /状態|公開鍵/);
    await assert.rejects(memory.context(bob, { project_id: 'beta' }), /参照できません/);
    assert.equal(await f.reader.allowed(bob, f.project), true);
  } finally { f.store.db.close(); }
});

test('Discord の招待は操作チャンネルに制限し、未登録者にも本人の申請だけを許可する', async () => {
  const f = fixture();
  try {
    const invites = new Invitations(f.melo);
    const request = invites.create(alice, { ...input, discord: other, github: 'candidate' });
    const ui = new DiscordUI(f.reader, () => true, 0, () => assert.fail('Unexpected Discord handler failure'));
    function interaction(user: string, channel: string, team: string) {
      let deferred = false;
      const replies: Array<{content?: string; flags?: number}> = [];
      const value = {
        get deferred() { return deferred; }, replied: false, guildId: team, channelId: channel,
        isAutocomplete: () => false, isChatInputCommand: () => true, isModalSubmit: () => false,
        user: { id: user }, commandName: 'invite',
        options: { getSubcommand: () => 'request', getString: () => submission(request.code) },
        deferReply: async (args: {flags: number}) => { replies.push(args); deferred = true; },
        editReply: async (args: {content: string}) => { replies.push(args); },
        reply: async (args: {content: string; flags: number}) => { replies.push(args); },
      };
      return { value: value as unknown as Interaction, replies };
    }
    for (const denied of [interaction(other, channels.log, guild), interaction(other, channels.command, other)]) {
      await ui.onInteraction(denied.value);
      assert.match(denied.replies[0]!.content!, /操作チャンネル/);
    }
    const allowed = interaction(other, channels.command, guild);
    await ui.onInteraction(allowed.value);
    assert.equal(allowed.replies[0]!.flags, MessageFlags.Ephemeral);
    assert.match(allowed.replies[1]!.content!, new RegExp(request.id));
    assert.doesNotMatch(allowed.replies[1]!.content!, new RegExp(request.code));
    assert.equal(invites.status(other, request.id).state, 'requested');
  } finally { f.store.db.close(); }
});
