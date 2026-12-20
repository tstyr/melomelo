import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { githubLogin, projectId, snowflake } from './config.js';
import { hash, UserError } from './model.js';
import type { MeloService } from './service.js';

export const invitationPermission = z.enum(['reader', 'contributor']);
type Permission = z.infer<typeof invitationPermission>;
const requestId = z.uuid();
const invitationWindowMs = 10 * 60_000;
const maxInvitationAttempts = 5;
const sshAccount = (discord: string) => 'melo-i' + hash(discord).slice(0, 16);
const createInput = z.strictObject({
  discord: snowflake, github: githubLogin, project: projectId, permission: invitationPermission,
  minutes: z.number().int().min(5).max(1440),
});
type State = 'issued' | 'requested' | 'approved' | 'active' | 'revoked';
type Invitation = {
  id: string; project_id: string; discord_id: string; github_login: string; permission: Permission;
  state: State; public_key: string | null; expires_at: string;
};

function parseSubmission(raw: string) {
  if (raw.length > 1800) throw new UserError('参加申請の形式を確認してください');
  const match = /^melo1\.([a-zA-Z0-9_-]{43})\.(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))\.([A-Za-z0-9+/]+={0,2})$/.exec(raw.trim());
  if (!match) throw new UserError('melo Connect が作成した参加申請を貼り付けてください');
  const [, code, algorithm, blob] = match;
  const bytes = Buffer.from(blob!, 'base64');
  const typeLength = Buffer.byteLength(algorithm!);
  if (bytes.length <= 4 + typeLength || bytes.readUInt32BE(0) !== typeLength ||
      bytes.subarray(4, 4 + typeLength).toString('ascii') !== algorithm || bytes.toString('base64') !== blob) {
    throw new UserError('SSH 公開鍵の形式を確認してください');
  }
  return { code: code!, key: algorithm + ' ' + blob };
}

export class Invitations {
  constructor(private readonly melo: MeloService) {}
  private get db() { return this.melo.store.db; }

  private admin(actor: string) {
    if (!this.melo.actor(actor).admin) throw new UserError('melo の管理者のみ実行できます');
  }

  private get(id: string): Invitation {
    const row = this.db.prepare('SELECT * FROM invitations WHERE id=?').get(requestId.parse(id));
    if (!row) throw new UserError('参加申請が見つかりません');
    return row as Invitation;
  }

  private valid(row: Invitation, state: State) {
    if (row.expires_at <= this.melo.now() && row.state !== 'active') throw new UserError('招待の有効期限が切れています');
    if (row.state !== state) throw new UserError('この状態では操作できません');
    return row;
  }

  create(actor: string, raw: unknown) {
    this.admin(actor);
    const input = createInput.parse(raw);
    const project = this.melo.config.projects.find(row => row.enabled && row.id === input.project);
    if (!project) throw new UserError('対象プロジェクトを確認してください');
    const existing = this.melo.config.people.find(person => person.discordId === input.discord);
    if (existing && existing.githubLogin.toLowerCase() !== input.github.toLowerCase() ||
        this.melo.config.people.some(person => person.githubLogin.toLowerCase() === input.github.toLowerCase()
          && person.discordId !== input.discord)) throw new UserError('既存の Discord と GitHub の対応を確認してください');
    if (project.members.includes(input.discord) && !project.invitationMembers.includes(input.discord)) {
      throw new UserError('既存の直接登録は管理者設定で管理してください');
    }
    const time = this.melo.now();
    const expires = new Date(Date.parse(time) + input.minutes * 60_000).toISOString();
    const id = randomUUID();
    const code = randomBytes(32).toString('base64url');
    this.melo.store.transaction(() => {
      if (this.melo.store.invitationPermission(input.project, input.discord)) throw new UserError('有効な参加権限がすでにあります');
      if (this.db.prepare("SELECT 1 FROM invitations WHERE project_id=? AND discord_id=? AND expires_at>? AND state IN ('issued','requested','approved')")
        .get(input.project, input.discord, time)) throw new UserError('処理中の招待があります。その招待を完了または失効してください');
      this.db.prepare("INSERT INTO invitations(id,code_hash,project_id,discord_id,github_login,permission,state,created_by,created_at,expires_at) VALUES(?,?,?,?,?,?,'issued',?,?,?)")
        .run(id, hash(code), input.project, input.discord, input.github.toLowerCase(), input.permission, actor, time, expires);
    });
    return { id, code, expires, account: sshAccount(input.discord), project: input.project };
  }

  request(actor: string, submission: string) {
    const applicant = snowflake.parse(actor);
    const attemptKey = 'invite-attempt:' + hash(applicant);
    const store = this.melo.store;
    const now = this.melo.now();
    // Commit attempts independently so rejected and malformed submissions count.
    store.transaction(() => {
      const existing = store.getSetting<{ until: string; count: number }>(attemptKey);
      if (existing && existing.until > now) {
        if (existing.count >= maxInvitationAttempts) {
          throw new UserError('参加申請の試行回数に達しました。時間をおいて再試行してください');
        }
        store.setSetting(attemptKey, { until: existing.until, count: existing.count + 1 });
      } else {
        store.setSetting(attemptKey, { until: new Date(Date.parse(now) + invitationWindowMs).toISOString(), count: 1 });
      }
    });

    const {code, key} = parseSubmission(submission);
    const row = store.transaction(() => {
      const found = this.db.prepare('SELECT * FROM invitations WHERE code_hash=? AND discord_id=?')
        .get(hash(code), applicant);
      if (!found) throw new UserError('招待コードまたは Discord アカウントを確認してください');
      const invitation = this.valid(found as Invitation, 'issued');
      this.db.prepare("UPDATE invitations SET state='requested', public_key=? WHERE id=?").run(key, invitation.id);
      return invitation;
    });
    return { id: row.id, expires: row.expires_at };
  }

  // Only the operator who bound a Discord member to a GitHub identity can approve access.
  requested(actor: string, id: string) {
    this.admin(actor);
    return this.valid(this.get(id), 'requested');
  }

  approve(actor: string, id: string) {
    this.melo.store.transaction(() => {
      const row = this.requested(actor, id);
      this.db.prepare("UPDATE invitations SET state='approved', approved_by=? WHERE id=?").run(actor, row.id);
    });
  }

  status(actor: string, id: string) {
    const row = this.get(id);
    if (row.discord_id !== actor) this.admin(actor);
    return { state: this.displayState(row), expires: row.expires_at };
  }

  private displayState(row: Invitation): State | 'expired' {
    return row.state !== 'active' && row.state !== 'revoked' && row.expires_at <= this.melo.now() ? 'expired' : row.state;
  }

  members(actor: string, project: string) {
    this.admin(actor);
    return (this.db.prepare('SELECT * FROM invitations WHERE project_id=? ORDER BY created_at DESC LIMIT 15')
      .all(projectId.parse(project)) as Invitation[]).map(row => ({
      id: row.id, github: row.github_login, permission: row.permission, state: this.displayState(row),
    }));
  }

  revoke(actor: string, id: string) {
    this.admin(actor);
    this.melo.store.transaction(() => {
      const row = this.get(id);
      this.db.prepare("UPDATE invitations SET state='revoked', public_key=NULL WHERE id=?").run(row.id);
    });
  }

  // Local operator CLI only. Discord never calls the provisioning commands.
  provisioningPlan(id: string) {
    const row = this.valid(this.get(id), 'approved');
    if (!row.public_key) throw new UserError('承認済みの公開鍵がありません');
    const project = this.melo.config.projects.find(project => project.enabled && project.id === row.project_id);
    if (!project) throw new UserError('プロジェクトが有効ではありません');
    return {
      account: sshAccount(row.discord_id), project: row.project_id,
      discord: row.discord_id, github: row.github_login, permission: row.permission, publicKey: row.public_key,
    };
  }

  activate(id: string) {
    this.melo.store.transaction(() => {
      if (this.get(id).state === 'active') return;
      const plan = this.provisioningPlan(id);
      const project = this.melo.config.projects.find(project => project.id === plan.project)!;
      const person = this.melo.config.people.find(person => person.discordId === plan.discord);
      if (!project.invitationMembers.includes(plan.discord) || !person?.mcpTokenHash ||
          person.githubLogin.toLowerCase() !== plan.github) throw new UserError('MCP アカウントの設定を先に完了してください');
      if (this.melo.store.invitationPermission(plan.project, plan.discord)) throw new UserError('有効な参加権限がすでにあります');
      this.db.prepare("UPDATE invitations SET state='active' WHERE id=?").run(id);
    });
  }
}
