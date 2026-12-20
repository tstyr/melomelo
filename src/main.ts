import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Events, GatewayIntentBits, Routes } from 'discord.js';
import { allowsBotAdministrator, configFromFile, environment, readCredential } from './config.js';
import { Delivery, DiscordPort } from './delivery.js';
import { commands } from './discord-commands.js';
import { DiscordUI } from './discord-ui.js';
import { MemoryIndex } from './embedding.js';
import { GitHub, GitHubReader, verifyRepositoryRenames } from './github.js';
import { listenMcp, version } from './mcp.js';
import type { Heartbeat } from './health.js';
import { hash } from './model.js';
import { MeloService } from './service.js';
import { Store } from './storage.js';
import { GitHubSync } from './sync.js';
import { listenWebhook } from './webhook.js';

const log = (event: string, data: Record<string, string | number> = {}) =>
  process.stderr.write(JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');

async function main() {
  const paths = environment();
  let config: ReturnType<typeof configFromFile>;
  try { config = configFromFile(paths.configPath); }
  catch (error) {
    if (error instanceof Error) log('config_invalid', { reason: error.message });
    process.exitCode = 1;
    return;
  }
  let discordToken: string;
  let githubToken: string;
  try { discordToken = readCredential('discord'); githubToken = readCredential('github'); }
  catch {
    log('credential_unavailable', { reason: 'Discord と GitHub の資格情報ファイルを確認してください' });
    process.exitCode = 1;
    return;
  }
  const abort = new AbortController();
  const store = new Store(paths.dbPath);
  const melo = new MeloService(config, store);
  if (config.embedding) melo.memoryIndex = new MemoryIndex(store, config.embedding, log);
  const github = new GitHub(githubToken, fetch, abort.signal);
  const reader = new GitHubReader(melo, github);
  const discord = new Client({
    intents: [GatewayIntentBits.Guilds],
    allowedMentions: { parse: [], repliedUser: false },
    rest: { timeout: 10_000, retries: 1 },
  });
  const ui = new DiscordUI(reader, () => discord.isReady(), Date.now(), () => log('discord_interaction_failed'));
  const delivery = new Delivery(reader, new DiscordPort(discord, reader), log);
  const sync = new GitHubSync(melo, github, log);
  let bridge: Awaited<ReturnType<typeof listenMcp>> | undefined;
  let webhook: Awaited<ReturnType<typeof listenWebhook>> | undefined;

  const stopping = () => abort.signal.aborted;
  const stop = () => abort.abort();
  const wait = async (delay: number) => { await sleep(delay, undefined, { signal: abort.signal }).catch(() => {}); };
  const started = melo.now();
  const loops: Record<string, string> = {};
  async function repeat(event: string, delay: number, task: () => void | Promise<void>) {
    while (!stopping()) {
      try { await task(); loops[event.replace('_failed', '')] = melo.now(); }
      catch { if (!stopping()) log(event); }
      await wait(delay);
    }
  }

  try {
    const renames = await verifyRepositoryRenames(config, store, github).catch(() => {
      log('github_repository_rename_unverified');
      throw new Error('GitHub repository identity check failed');
    });
    // Bind before applying config so a second daemon cannot change the live instance's data.
    bridge = await listenMcp(paths.socketPath, reader, () => log('mcp_request_failed'));
    store.configure(config, renames);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    discord.on(Events.Error, () => log('discord_gateway_error'));
    discord.on(Events.ShardDisconnect, () => log('discord_gateway_disconnected'));
    discord.on(Events.ShardResume, () => log('discord_gateway_resumed'));
    discord.on(Events.ClientReady, () => log('discord_gateway_ready'));
    let loggedIn = false;
    let loginAfter = 0;
    let loginFailures = 0;
    let registered = false;
    let registerAfter = 0;
    discord.on(Events.InteractionCreate, interaction => {
      if (registered) void ui.onInteraction(interaction).catch(() => log('discord_response_failed'));
    });
    const register = async () => {
      if (registered || !discord.isReady() || registerAfter > Date.now()) return;
      registerAfter = Date.now() + 60_000;
      const guild = await discord.guilds.fetch(config.guildId);
      const bot = await guild.members.fetchMe({ force: true });
      if (bot.permissions.has('Administrator') && !allowsBotAdministrator(config, bot.id)) {
        log('discord_setup_failed', { reason: 'melo の管理者権限を解除するか、専用 Bot の設定で明示的に許可してください' });
        return;
      }
      const current = await guild.commands.fetch();
      const key = hash(JSON.stringify(commands));
      const settings = 'guild-commands:' + guild.id + ':' + discord.user.id;
      if (store.getSetting(settings) !== key || current.size !== commands.length || commands.some(command =>
        !current.some(remote => remote.name === command.name))) {
        await guild.commands.set(commands);
        store.setSetting(settings, key);
      }
      registered = true;
      log('discord_commands_ready');
    };

    if (config.webhook) {
      // Polling continues with or without the receiver, so a setup error does not stop melo.
      try {
        webhook = await listenWebhook({ config, store, now: melo.now, secret: readCredential('webhook'),
          trigger: id => sync.request(id), log });
        log('webhook_ready', { port: webhook.port });
      } catch { log('webhook_unavailable', { reason: 'Webhook の資格情報ファイルとポートを確認してください。定期同期を継続します' }); }
    }
    sync.resume();
    log('melo_started', { version });
    const run = Promise.all([
      repeat('discord_login_or_registration_failed', 5000, async () => {
        if (!loggedIn && loginAfter <= Date.now()) {
          try {
            if (config.discordBotId) {
              const user = await discord.rest.setToken(discordToken).get(Routes.user()) as { id?: string; bot?: boolean };
              if (!user.bot || user.id !== config.discordBotId) {
                log('discord_setup_failed', { reason: 'discordBotId と資格情報の Bot ID が一致しません' });
                throw new Error('discord bot identity');
              }
            }
            await discord.login(discordToken);
            loggedIn = true;
          }
          catch {
            const delay = Math.min(900_000, 30_000 * 2 ** Math.min(loginFailures++, 5));
            loginAfter = Date.now() + delay;
            log('discord_login_retry', { retry_ms: delay });
          }
        }
        await register();
      }),
      repeat('github_sync_loop_failed', 5000, async () => await sync.tick(stopping)),
      repeat('discord_delivery_loop_failed', 5000, async () => {
        if (!config.discordDeliveryEnabled || !registered || !discord.isReady()) return;
        await delivery.outbox(stopping);
        if (!stopping()) await delivery.dashboard();
      }),
      repeat('embedding_loop_failed', 5000, async () => {
        while (!stopping() && await melo.memoryIndex?.tick()) await wait(200);
      }),
      repeat('heartbeat_failed', 60_000, () => store.setSetting('heartbeat', { at: melo.now(), started_at: started, version,
        discord: registered && discord.isReady() ? 'ready' : 'connecting', memory_mb: Math.round(process.memoryUsage.rss() / 2 ** 20), loops } satisfies Heartbeat)),
      repeat('sqlite_retention_failed', 3_600_000, () => store.prune(melo.now(), config.retentionDays)),
    ]);
    const shutdown = new Promise<void>(resolve => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    await shutdown;
    await webhook?.close();
    webhook = undefined;
    await bridge.close();
    bridge = undefined;
    await discord.destroy();
    await run;
    log('melo_stopped');
  } finally {
    stop();
    if (webhook) await webhook.close();
    if (bridge) await bridge.close();
    await discord.destroy();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    store.db.close();
  }
}

main().catch(() => {
  log('melo_start_failed', { reason: 'SQLite、設定の対応、MCP ソケットのパスと既存プロセスを確認してください' });
  process.exitCode = 1;
});
