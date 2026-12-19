import { createHash } from 'node:crypto';
import type { Config } from './config.js';

export function connectInvitation(profile: NonNullable<Config['connect']>, invitation: {
  id: string; code: string; expires: string; account: string; project: string;
}, target: { guildId: string; channelId: string; recipientDiscordId: string; permission: string }) {
  const attachment = Buffer.from(JSON.stringify({
    format: 'melo-invite', version: 1, ...target,
    id: invitation.id, code: invitation.code, expiresAt: invitation.expires,
    profile: { name: profile.name, server: profile.server, port: profile.port, fingerprint: profile.fingerprint,
      user: invitation.account, project: invitation.project },
  }, null, 2) + '\n');
  const verification = createHash('sha256').update(attachment).digest('hex').slice(0, 32).toUpperCase().match(/.{4}/g)!.join('-');
  return { attachment, verification };
}
