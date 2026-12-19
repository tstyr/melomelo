import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { connectInvitation } from '../src/connect-invite.js';

test('招待ファイルに参加情報をまとめ、添付の確認コードを発行する', () => {
  const profile = { name: 'Fixture', server: 'localhost', port: 22, fingerprint: 'SHA256:' + 'A'.repeat(43) };
  const invitation = { id: '21707832-d92f-4f78-bf9a-06850981af52', code: 'x'.repeat(43),
    expires: '2030-01-01T00:00:00Z', account: 'melo-fixture', project: 'fixture' };
  const target = { guildId: '100000000000000001', channelId: '100000000000000002',
    recipientDiscordId: '100000000000000003', permission: 'reader' };
  const { attachment, verification } = connectInvitation(profile, invitation, target);
  assert.deepEqual(JSON.parse(attachment.toString('utf8')), {
    format: 'melo-invite', version: 1, ...target, id: invitation.id, code: invitation.code,
    expiresAt: invitation.expires, profile: { ...profile, user: invitation.account, project: invitation.project },
  });
  assert.match(verification, /^[A-F0-9]{4}(?:-[A-F0-9]{4}){7}$/);
  assert.equal(verification.replaceAll('-', ''), createHash('sha256').update(attachment).digest('hex').slice(0, 32).toUpperCase());
  assert.notEqual(verification, connectInvitation({ ...profile, port: 2222 }, invitation, target).verification);
});
