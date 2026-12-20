import { DiscordAPIError, OverwriteType, ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import type { APIEmbed, APIOverwrite, APIRole, Client, Message, TextChannel } from 'discord.js';
import { allowsBotAdministrator } from './config.js';
import type { Project } from './config.js';
import { md, palette, runLabel } from './discord-ui.js';
import type { GitHubReader } from './github.js';
import { hash } from './model.js';
import type { Notice } from './model.js';
import type { OutboxRow } from './storage.js';

type Audience = { viewers: string[] };
type Sent = { id: string };
export interface DeliveryPort {
  audience(channelId: string): Promise<Audience>;
  send(channelId: string, embed: APIEmbed, nonce: string): Promise<Sent>;
  edit(channelId: string, messageId: string, embed: APIEmbed): Promise<boolean>;
  exists(channelId: string, messageId: string): Promise<boolean>;
}
export class DeliveryError extends Error {}
export const notificationPermissions = [
  PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory,
];

export function channelPermissions(guildId: string, memberId: string, roleIds: readonly string[],
  roles: readonly APIRole[], overwrites: readonly APIOverwrite[]) {
  const assigned = new Set(roleIds);
  const permissions = new PermissionsBitField(roles.filter(role => role.id === guildId || assigned.has(role.id))
    .map(role => BigInt(role.permissions)));
  if (permissions.has(PermissionFlagsBits.Administrator)) return permissions;
  const everyone = overwrites.find(overwrite => overwrite.type === OverwriteType.Role && overwrite.id === guildId);
  if (everyone) permissions.remove(BigInt(everyone.deny)).add(BigInt(everyone.allow));
  const roleOverrides = overwrites.filter(overwrite => overwrite.type === OverwriteType.Role && assigned.has(overwrite.id));
  permissions.remove(roleOverrides.map(overwrite => BigInt(overwrite.deny)));
  permissions.add(roleOverrides.map(overwrite => BigInt(overwrite.allow)));
  const member = overwrites.find(overwrite => overwrite.type === OverwriteType.Member && overwrite.id === memberId);
  if (member) permissions.remove(BigInt(member.deny)).add(BigInt(member.allow));
  return permissions;
}

function safeFailure(error: unknown) {
  if (error instanceof DeliveryError) return error.message;
  if (error instanceof DiscordAPIError) return 'Discord HTTP ' + error.status + ' · API ' + String(error.code);
  return '通知の送信または保存に失敗しました';
}

function missing(error: unknown) {
  return error instanceof DiscordAPIError && error.code === 10008;
}

type DestinationPolicy = {
  everyoneDenied: boolean;
  roleAllowsView: boolean;
  ownerId: string;
  explicitViewers: string[];
  administratorRoles: string[];
  trustedAdminRoles: string[];
};
export function destinationAudience(policy: DestinationPolicy): Audience {
  if (!policy.everyoneDenied || policy.roleAllowsView) throw new DeliveryError('通知チャンネルの閲覧権限を利用者 ID に制限してください');
  if (policy.administratorRoles.some(id => !policy.trustedAdminRoles.includes(id))) {
    throw new DeliveryError('通知先を閲覧できる管理者ロールの確認が必要です');
  }
  return { viewers: [...new Set([policy.ownerId, ...policy.explicitViewers])] };
}

export class DiscordPort implements DeliveryPort {
  constructor(readonly client: Client, readonly reader: GitHubReader) {}

  private async channel(id: string): Promise<TextChannel> {
    const channel = await this.client.channels.fetch(id, { force: true });
    if (!channel || channel.type !== ChannelType.GuildText || channel.guildId !== this.reader.melo.config.guildId) {
      throw new DeliveryError('通知先の Guild ID またはテキストチャンネル ID を確認してください');
    }
    return channel;
  }

  async audience(channelId: string): Promise<Audience> {
    const channel = await this.channel(channelId);
    const roles = await channel.guild.roles.fetch();
    const config = this.reader.melo.config;
    const bot = await channel.guild.members.fetchMe({ force: true });
    const view = PermissionFlagsBits.ViewChannel;
    const everyone = channel.permissionOverwrites.cache.get(config.guildId);
    if (bot.permissions.has(PermissionFlagsBits.Administrator) && !allowsBotAdministrator(config, bot.id)) {
      throw new DeliveryError('melo の管理者権限が設定で許可されていません');
    }
    if (!channel.permissionsFor(bot).has(notificationPermissions)) {
      throw new DeliveryError('melo に閲覧・投稿・埋め込み・履歴の権限を付与してください');
    }
    const overrides = channel.permissionOverwrites.cache;
    return destinationAudience({
      everyoneDenied: !!everyone?.deny.has(view) && !everyone.allow.has(view)
        && !roles.get(config.guildId)?.permissions.has(PermissionFlagsBits.Administrator),
      roleAllowsView: overrides.some(override => override.type === OverwriteType.Role && override.allow.has(view)),
      ownerId: channel.guild.ownerId,
      explicitViewers: overrides.filter(override => override.type === OverwriteType.Member && override.allow.has(view)
        && override.id !== bot.id).map(override => override.id),
      administratorRoles: roles.filter(role => role.permissions.has(PermissionFlagsBits.Administrator)
        && !(role.managed && role.tags?.botId === bot.id)).map(role => role.id),
      trustedAdminRoles: config.trustedDiscordAdminRoleIds,
    });
  }

  async send(channelId: string, embed: APIEmbed, nonce: string) {
    return await (await this.channel(channelId)).send({ embeds: [embed], nonce, enforceNonce: true });
  }

  private async message(channelId: string, id: string): Promise<Message | null> {
    try {
      const message = await (await this.channel(channelId)).messages.fetch({ message: id, force: true });
      if (message.author.id !== this.client.user?.id) throw new DeliveryError('保存済みダッシュボードの投稿者が一致しません');
      return message;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  async exists(channelId: string, id: string) {
    return !!await this.message(channelId, id);
  }

  async edit(channelId: string, id: string, embed: APIEmbed) {
    const message = await this.message(channelId, id);
    if (!message) return false;
    try { await message.edit({ embeds: [embed] }); return true; }
    catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }
}

export function noticeEmbed(items: Notice[]): APIEmbed {
  const first = items[0] ?? { title: 'melo' };
  const color = items.some(item => item.color === 'failure') ? 'failure' : first.color ?? 'default';
  if (items.length <= 1) return { title: md(first.title, 250), description: first.text && md(first.text, 1000), url: first.url,
    color: palette[color] };
  const recent = items.slice(0, 8);
  const sections = recent.map(item => '**' + md(item.title, 140) + '**\n' + md(item.text ?? '', 270)
    + (item.url ? '\n' + item.url : ''));
  if (items.length > recent.length) sections.push('ほか ' + (items.length - recent.length) + ' 件');
  return { title: 'melo · 関連する更新 ' + items.length + ' 件', description: sections.join('\n\n').slice(0, 4000),
    color: palette[color] };
}

type DashboardState = { id: string; key: string };

export class Delivery {
  private dashboardNext = 0;
  private verifyAfter = 0;
  private dashboardFailures = 0;

  constructor(readonly reader: GitHubReader, readonly port: DeliveryPort,
    readonly log: (event: string, fields: Record<string, string | number>) => void) {}

  private async canPost(audience: Audience, project: Project) {
    return (await Promise.all(audience.viewers.map(id => this.reader.allowed(id, project)))).every(Boolean);
  }

  async outbox(shouldStop = () => false) {
    const { store, config, now } = this.reader.melo;
    if (!config.discordDeliveryEnabled) return;
    const pausedProjects = config.projects.filter(project => project.enabled && !project.discordDeliveryEnabled)
      .map(project => project.id);
    for (const row of store.due(now(), 8, pausedProjects)) {
      if (shouldStop()) break;
      const project = config.projects.find(item => row.project_id === item.id && item.enabled);
      if (!project || row.route !== 'ai' && !project.notifications.includes(row.route)) {
        this.sent(row);
        continue;
      }
      const channel = row.route === 'ai' ? project.aiLogChannelId ?? config.aiLogChannelId : project.githubChannelId;
      const attempts = row.attempts + 1;
      const delay = Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts - 1, 7));
      const retry = (ms: number) => new Date(Date.parse(now()) + ms).toISOString();
      const postpone = store.db.prepare('UPDATE outbox SET attempts=?,due_at=? WHERE id=?');
      postpone.run(attempts, retry(delay), row.id);
      try {
        if (!await this.canPost(await this.port.audience(channel), project)) {
          throw new DeliveryError('通知先の全閲覧者についてリポジトリの閲覧権限を確認できません');
        }
        await this.port.send(channel, noticeEmbed(row.notices), row.event_key.slice(0, 24));
        this.sent(row);
      } catch (error) {
        const minimum = error instanceof DeliveryError ? 300_000 : 0;
        postpone.run(attempts, retry(Math.max(delay, minimum)), row.id);
        this.log('discord_notification_retry', { project: row.project_id, reason: safeFailure(error), attempt: attempts });
      }
    }
  }

  private sent(row: OutboxRow) {
    const { store, now } = this.reader.melo;
    store.db.prepare('UPDATE outbox SET sent_at=? WHERE id=?').run(now(), row.id);
  }

  async dashboard() {
    const { config, store, now } = this.reader.melo;
    if (!config.discordDeliveryEnabled) return;
    const time = Date.parse(now());
    if (time < this.dashboardNext) return;
    const channel = config.dashboardChannelId;
    const setting = 'dashboard:' + config.guildId + ':' + channel;
    try {
      const audience = await this.port.audience(channel);
      const projects: Project[] = [];
      for (const project of config.projects) {
        if (project.enabled && project.discordDeliveryEnabled && await this.canPost(audience, project)) projects.push(project);
      }
      const status = projects.map(project => this.reader.status(project));
      const fields = status.map((state, index) => {
        const project = projects[index]!;
        const blocked = store.db.prepare("SELECT id,summary FROM work WHERE project_id=? AND status='blocked' ORDER BY updated_at DESC LIMIT 1")
          .get(project.id);
        return {
          name: md(state.name, 80),
          value: ['[GitHub](' + state.url + ') · Issue ' + (state.open_issues ?? '未取得') + ' · PR ' + (state.open_prs ?? '未取得'),
            '作業 ' + state.total + ' · ブロッカー ' + state.blocked,
            blocked ? '#' + String(blocked.id) + ' ' + md(String(blocked.summary ?? ''), 60) : '',
            state.ci ? 'CI ' + runLabel(state.ci) + ' · ' + md(state.ci.name, 52) : 'CI 未取得',
            state.error ?? (state.stale ? '同期データ未更新' : '')].filter(Boolean).join('\n'),
        };
      });
      const key = hash(JSON.stringify(fields));
      const previous = store.getSetting<DashboardState>(setting);
      const check = time >= this.verifyAfter;
      if (!previous || previous.key !== key || check && !await this.port.exists(channel, previous.id)) {
        const format = new Intl.DateTimeFormat('ja-JP', { timeZone: config.timeZone, dateStyle: 'short', timeStyle: 'short' });
        const finalFields = fields.map((field, i) => ({
          ...field, value: field.value + '\n最終同期 ' + (status[i]?.fetched_at ? format.format(new Date(status[i]!.fetched_at!)) : '未取得'),
        }));
        // Discord applies an aggregate 6000-character limit to all text in a message.
        let budget = 5650;
        const shown = finalFields.filter(field => {
          if (field.name.length + field.value.length > budget) return false;
          budget -= field.name.length + field.value.length;
          return true;
        });
        const omitted = finalFields.length - shown.length;
        const embed: APIEmbed = {
          title: 'melo · 開発状況', color: palette.default, fields: shown,
          description: shown.length ? undefined : '表示できるプロジェクトがありません',
          footer: { text: config.timeZone + ' · 最終同期は表示更新時点 · 現在の状態は /status'
            + (omitted ? ' · ほか ' + omitted + ' 件は /project list' : '') },
        };
        const edited = previous && await this.port.edit(channel, previous.id, embed);
        const record = edited ? { id: previous.id } : await this.port.send(channel, embed,
          hash(setting + ':' + (previous?.id ?? 'initial')).slice(0, 24));
        store.setSetting(setting, { id: record.id, key } satisfies DashboardState);
      }
      this.dashboardFailures = 0;
      this.dashboardNext = time + 60_000;
      if (check) this.verifyAfter = time + 600_000;
    } catch (error) {
      this.dashboardFailures++;
      this.dashboardNext = time + Math.min(3_600_000, 60_000 * 2 ** Math.min(this.dashboardFailures, 6));
      this.log('discord_dashboard_retry', { reason: safeFailure(error), attempt: this.dashboardFailures });
    }
  }
}
