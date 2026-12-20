import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);
export const projectId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
export const githubLogin = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38})$/i);
export const repositoryName = z.string().min(1).max(100).regex(/^[a-z0-9_.-]+$/i)
  .refine(name => name !== '.' && name !== '..' && !name.toLowerCase().endsWith('.git'));
export const digest = z.string().regex(/^[a-f0-9]{64}$/);

const notifications = ['issue', 'pr', 'review', 'ci', 'release'] as const;
export type NotificationKind = typeof notifications[number];
const person = z.strictObject({
  discordId: snowflake,
  githubLogin,
  admin: z.boolean().default(false),
  mcpTokenHash: digest.optional(),
});
const project = z.strictObject({
  id: projectId,
  name: z.string().trim().min(1).max(48),
  owner: githubLogin,
  repo: repositoryName,
  enabled: z.boolean().default(true),
  discordDeliveryEnabled: z.boolean().default(true),
  members: z.array(snowflake).min(1).max(20),
  invitationMembers: z.array(snowflake).max(20).default([]),
  githubChannelId: snowflake,
  aiLogChannelId: snowflake.optional(),
  notifyUpdates: z.boolean().default(false),
  notifySuccessfulRuns: z.boolean().default(false),
  notifyConflicts: z.boolean().default(false),
  notifications: z.array(z.enum(notifications)).default([...notifications]),
});
export type Project = z.infer<typeof project>;
export type Person = z.infer<typeof person>;

const configSchema = z.strictObject({
  guildId: snowflake,
  connect: z.strictObject({
    name: z.string().trim().min(1).max(64),
    server: z.string().min(1).max(253).regex(/^[a-z0-9][a-z0-9.:-]*$/i),
    port: z.number().int().min(1).max(65535).default(22),
    fingerprint: z.string().regex(/^SHA256:[a-zA-Z0-9+/]{43}$/),
  }).optional(),
  // Loopback only. Publishing the receiver requires a tunnel or proxy that the administrator sets up.
  webhook: z.strictObject({
    host: z.enum(['127.0.0.1', '::1']).default('127.0.0.1'),
    port: z.number().int().min(1024).max(65535),
  }).optional(),
  // A model server on this machine. Memory text is never sent to another host.
  embedding: z.strictObject({
    url: z.url({ protocol: /^http$/ }).refine(value => {
      try { const url = new URL(value); return ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) && !url.username && !url.search; }
      catch { return false; }
    }),
    model: z.string().trim().min(1).max(120),
    queryPrefix: z.string().max(200).default(''),
    passagePrefix: z.string().max(200).default(''),
    minSimilarity: z.number().min(-1).max(1).default(0.3),
    queryTimeoutMs: z.number().int().min(100).max(5000).default(1500),
  }).optional(),
  discordBotId: snowflake.optional(),
  discordAllowAdministrator: z.boolean().default(false),
  discordDeliveryEnabled: z.boolean().default(true),
  commandChannelIds: z.array(snowflake).min(1).max(10),
  dashboardChannelId: snowflake,
  aiLogChannelId: snowflake,
  trustedDiscordAdminRoleIds: z.array(snowflake).max(20).default([]),
  timeZone: z.string().max(64).default('Asia/Tokyo').refine(zone => {
    try { new Intl.DateTimeFormat('ja', { timeZone: zone }); return true; } catch { return false; }
  }),
  pollSeconds: z.number().int().min(60).max(3600).default(180),
  retentionDays: z.number().int().min(7).max(365).default(90),
  people: z.array(person).min(1).max(20),
  projects: z.array(project).min(1).max(20),
}).superRefine((config, context) => {
  const check = (condition: boolean, path: Array<string | number>, message: string) => {
    if (!condition) context.addIssue({ code: 'custom', path, message });
  };
  const unique = (values: string[]) => new Set(values).size === values.length;
  const ids = config.people.map(p => p.discordId);
  check(unique(ids), ['people'], 'Discord ID が重複しています');
  check(unique(config.people.map(p => p.githubLogin.toLowerCase())), ['people'], 'GitHub アカウントが重複しています');
  check(unique(config.people.flatMap(p => p.mcpTokenHash ? [p.mcpTokenHash] : [])), ['people'], 'MCP 資格情報が重複しています');
  check(config.people.some(p => p.admin), ['people'], '設定管理者が必要です');
  check(!config.discordAllowAdministrator || !!config.discordBotId, ['discordBotId'], 'Administrator を許可するには専用 Bot の ID が必要です');
  check(unique(config.projects.map(p => p.id)), ['projects'], 'プロジェクト ID が重複しています');
  check(unique(config.projects.map(p => repoKey(p))), ['projects'], 'リポジトリが重複しています');
  const shared = [config.dashboardChannelId, config.aiLogChannelId, ...config.commandChannelIds];
  const distinct = [...shared, ...config.projects.map(p => p.githubChannelId)];
  check(unique(distinct), ['projects'], 'ダッシュボード、操作、通知のチャンネル ID が重複しています');
  for (const [i, p] of config.projects.entries()) {
    check(unique(p.members) && p.members.every(id => ids.includes(id)), ['projects', i, 'members'], '利用者 ID の登録を確認してください');
    check(unique(p.invitationMembers) && p.invitationMembers.every(id => p.members.includes(id)),
      ['projects', i, 'invitationMembers'], '招待利用者は members に含めてください');
    check(unique(p.notifications), ['projects', i, 'notifications'], '通知種別が重複しています');
    check(!p.aiLogChannelId || p.aiLogChannelId === config.aiLogChannelId || !distinct.includes(p.aiLogChannelId),
      ['projects', i, 'aiLogChannelId'], '作業ログは専用のチャンネルを指定してください');
  }
});
export type Config = z.infer<typeof configSchema>;

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw);
  if (result.success) return result.data;
  throw new Error(result.error.issues.map(issue => {
    const path = issue.path.join('.') || 'config';
    return path + (issue.code === 'custom' ? ' ' + issue.message : ' の値または型を確認してください');
  }).join('\n'));
}

export function configFromFile(path: string): Config {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('設定 JSON を読み込めません。パス、権限、JSON の形式を確認してください'); }
  return parseConfig(raw);
}

export function repoKey(p: Pick<Project, 'owner' | 'repo'>): string {
  return (p.owner + '/' + p.repo).toLowerCase();
}

export function allowsBotAdministrator(config: Pick<Config, 'discordAllowAdministrator' | 'discordBotId'>, botId: string) {
  return config.discordAllowAdministrator && config.discordBotId === botId;
}

export function repositoryUrl(p: Project): string {
  return 'https://github.com/' + p.owner + '/' + p.repo;
}

export function environment() {
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  return {
    configPath: process.env.MELO_CONFIG ?? (credentials ? join(credentials, 'projects.json') : 'config/projects.json'),
    dbPath: process.env.MELO_DB ?? 'data/melo.sqlite',
    socketPath: process.env.MELO_SOCKET ?? (process.platform === 'win32' ? '\\\\.\\pipe\\melo' : 'data/melo.sock'),
  };
}

export function readCredential(name: 'discord' | 'github' | 'webhook') {
  const envName = 'MELO_' + name.toUpperCase() + '_TOKEN';
  const path = process.env[envName + '_FILE'] ?? (process.env.CREDENTIALS_DIRECTORY
    ? join(process.env.CREDENTIALS_DIRECTORY, name + '.token') : undefined);
  const token = (path ? readFileSync(path, 'utf8') : process.env[envName])?.trim();
  if (!token || token.length < 20 || token.length > 512 || /\s/.test(token)) throw new Error('credential');
  return token;
}
