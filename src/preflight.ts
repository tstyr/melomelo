import { ChannelType, DiscordAPIError, PermissionFlagsBits, REST, Routes } from 'discord.js';
import type { APIGuild, APIGuildMember, APIGuildTextChannel, APIRole, APIUser } from 'discord.js';
import { allowsBotAdministrator, configFromFile, environment, readCredential, repoKey } from './config.js';
import { DeliveryError, channelPermissions, destinationAudience, notificationPermissions } from './delivery.js';
import { GitHub, githubError } from './github.js';

async function preflight() {
  const config = configFromFile(process.argv[2] ?? environment().configPath);
  let failures = 0;
  function check(name: string, ok: boolean, reason?: string) {
    if (!ok) failures++;
    console.log(JSON.stringify({ check: name, ok, reason }));
  }

  const readers = new Map<string, Set<string>>();
  try {
    const github = new GitHub(readCredential('github'));
    for (const project of config.projects.filter(p => p.enabled)) {
      const repo = repoKey(project);
      const allowed = new Set<string>();
      readers.set(project.id, allowed);
      for (const member of config.people.filter(p => project.members.includes(p.discordId))) {
        try {
          const hasAccess = await github.collaborator(project, member.githubLogin);
          if (hasAccess) allowed.add(member.discordId);
          check(repo + '/collaborator/' + member.githubLogin, hasAccess);
        } catch (error) { check(repo + '/collaborator/' + member.githubLogin, false, githubError(error).kind); }
      }
      const probes = [
        ['issues', () => github.issues(project, { limit: 1 })],
        ['pulls', () => github.pulls(project, { limit: 1 })],
        ['actions', () => github.runs(project)],
        ['releases', () => github.releases(project)],
      ] as const;
      for (const [name, get] of probes) {
        try { await get(); check(repo + '/' + name, true); }
        catch (error) { check(repo + '/' + name, false, githubError(error).kind); }
      }
    }
  } catch { check('github/credential', false, 'GitHub の資格情報ファイルを確認してください'); }

  try {
    if (!config.discordBotId) throw new Error('melo 専用アプリの Bot ID を discordBotId に設定してください');
    let token: string;
    try { token = readCredential('discord'); }
    catch { throw new Error('Discord の資格情報ファイルを確認してください'); }
    const rest = new REST({ timeout: 10_000, retries: 1 }).setToken(token);
    const user = await rest.get(Routes.user()) as APIUser;
    if (user.id !== config.discordBotId || !user.bot) throw new Error('Discord の資格情報が melo の Bot ID と一致しません');
    check('discord/identity', true);
    const guild = await rest.get(Routes.guild(config.guildId)) as APIGuild;
    const member = await rest.get(Routes.guildMember(guild.id, user.id)) as APIGuildMember;
    const roles = await rest.get(Routes.guildRoles(guild.id)) as APIRole[];
    const admin = roles.filter(role => (BigInt(role.permissions) & PermissionFlagsBits.Administrator) !== 0n);
    const botAdmin = admin.some(role => role.id === guild.id || member.roles.includes(role.id));
    const allowAdmin = allowsBotAdministrator(config, user.id);
    check('discord/guild-member', !botAdmin || allowAdmin, botAdmin
      ? (allowAdmin ? '専用 Bot の管理者権限を設定で許可しています' : '専用 Bot の管理者権限が設定で許可されていません') : undefined);
    const projects = config.projects.filter(project => project.enabled && project.discordDeliveryEnabled);
    const ids = new Set(config.commandChannelIds);
    if (config.discordDeliveryEnabled) {
      ids.add(config.dashboardChannelId);
      for (const project of projects) {
        ids.add(project.githubChannelId);
        ids.add(project.aiLogChannelId ?? config.aiLogChannelId);
      }
    } else {
      check('discord/delivery-disabled', true, '自動投稿を停止しています。通知先の閲覧権限は検証対象外です');
    }
    for (const id of ids) {
      const key = 'discord/channel/' + id;
      try {
        const channel = await rest.get(Routes.channel(id)) as APIGuildTextChannel<ChannelType.GuildText>;
        if (channel.guild_id !== guild.id || channel.type !== ChannelType.GuildText) {
          check(key, false, 'Guild またはテキストチャンネルの ID を確認してください');
          continue;
        }
        const overwrites = channel.permission_overwrites ?? [];
        const view = PermissionFlagsBits.ViewChannel;
        const available = channelPermissions(guild.id, user.id, member.roles, roles, overwrites);
        if (config.commandChannelIds.includes(id)) {
          check(key, available.has(view), available.has(view) ? undefined : 'melo に操作チャンネルの閲覧権限を付与してください');
          continue;
        }
        if (!available.has(notificationPermissions)) {
          check(key, false, 'melo に閲覧・投稿・埋め込み・履歴の権限を付与してください');
          continue;
        }
        const everyone = overwrites.find(entry => entry.id === guild.id && entry.type === 0);
        const audience = destinationAudience({
          ownerId: guild.owner_id,
          everyoneDenied: !!everyone && (BigInt(everyone.deny) & view) !== 0n && (BigInt(everyone.allow) & view) === 0n
            && !admin.some(role => role.id === guild.id),
          roleAllowsView: overwrites.some(entry => entry.type === 0 && (BigInt(entry.allow) & view) !== 0n),
          explicitViewers: overwrites.filter(entry => entry.type === 1 && entry.id !== user.id
            && (BigInt(entry.allow) & view) !== 0n).map(entry => entry.id),
          administratorRoles: admin.filter(role => !(role.managed && role.tags?.bot_id === user.id)).map(role => role.id),
          trustedAdminRoles: config.trustedDiscordAdminRoleIds,
        });
        const mapped = projects.filter(p => id === config.dashboardChannelId
          || p.githubChannelId === id || (p.aiLogChannelId ?? config.aiLogChannelId) === id);
        const permitted = mapped.map(p => audience.viewers.every(viewer => readers.get(p.id)?.has(viewer)));
        const ok = id === config.dashboardChannelId ? permitted.some(Boolean) : permitted.every(Boolean);
        check(key, ok, ok ? undefined : '通知先閲覧者と GitHub リポジトリの権限を照合してください');
      } catch (error) {
        const reason = error instanceof DiscordAPIError ? 'Discord HTTP ' + error.status
          : error instanceof DeliveryError ? error.message : 'チャンネルを確認できません';
        check(key, false, reason);
      }
    }
  } catch (error) {
    check('discord/auth-or-guild', false, error instanceof DiscordAPIError ? 'Discord HTTP ' + error.status
      : error instanceof Error && ['melo 専用アプリの Bot ID を discordBotId に設定してください',
        'Discord の資格情報ファイルを確認してください', 'Discord の資格情報が melo の Bot ID と一致しません'].includes(error.message)
        ? error.message : 'Discord の認証と Guild への参加状況を確認してください');
  }
  if (failures) process.exitCode = 1;
}

preflight().catch(() => {
  console.error('設定ファイルを確認してください。npm run config:check で入力エラーを表示できます。');
  process.exitCode = 1;
});
