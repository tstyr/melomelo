import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { configFromFile, environment } from './config.js';
import { Delivery, DiscordPort } from './delivery.js';
import { commands } from './discord-commands.js';
import { DiscordUI } from './discord-ui.js';
import { GitHub, GitHubReader } from './github.js';
import { listenMcp, version } from './mcp.js';
import { hash } from './model.js';
import { MeloService } from './service.js';
import { Store } from './storage.js';
import { GitHubSync } from './sync.js';

const log = (event: string, data: Record<string, string | number> = {}) =>
  process.stderr.write(JSON.stringify({ time: new Date().toISOString(), event, ...data }) + '\n');

function credential(name: 'discord' | 'github') {
  const envName = 'MELO_' + name.toUpperCase() + '_TOKEN';
  const path = process.env[envName + '_FILE'] ?? (process.env.CREDENTIALS_DIRECTORY
    ? join(process.env.CREDENTIALS_DIRECTORY, name + '.token') : undefined);
  const token = (path ? readFileSync(path, 'utf8') : process.env[envName])?.trim();
  if (!token || token.length < 20 || token.length > 512 || /\s/.test(token)) throw new Error('credential');
  return token;
}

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
  try { discordToken = credential('discord'); githubToken = credential('github'); }
  catch {
    log('credential_unavailable', { reason: 'Discord と GitHub の資格情報ファイルを確認してください' });
    process.exitCode = 1;
    return;
  }
  const abort = new AbortController();
  const store = new Store(paths.dbPath);
  const melo = new MeloService(config, store);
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

  const stopping = () => abort.signal.aborted;
  const stop = () => abort.abort();
  const wait = async (delay: number) => { await sleep(delay, undefined, { signal: abort.signal }).catch(() => {}); };
  async function repeat(event: string, delay: number, task: () => void | Promise<void>) {
    while (!stopping()) {
      try { await task(); }
      catch { if (!stopping()) log(event); }
      await wait(delay);
    }
  }

  try {
    // Bind before applying config so a second daemon cannot change the live instance's data.
    bridge = await listenMcp(paths.socketPath, reader, () => log('mcp_request_failed'));
    store.configure(config);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    discord.on(Events.Error, () => log('discord_gateway_error'));
    discord.on(Events.ShardDisconnect, () => log('discord_gateway_disconnected'));
    discord.on(Events.ShardResume, () => log('discord_gateway_resumed'));
    discord.on(Events.ClientReady, () => log('discord_gateway_ready'));
    discord.on(Events.InteractionCreate, interaction => { void ui.onInteraction(interaction).catch(() => log('discord_response_failed')); });

    let loggedIn = false;
    let loginAfter = 0;
    let loginFailures = 0;
    let registered = false;
    let registerAfter = 0;
    const register = async () => {
      if (registered || !discord.isReady() || registerAfter > Date.now()) return;
      registerAfter = Date.now() + 60_000;
      const guild = await discord.guilds.fetch(config.guildId);
      const bot = await guild.members.fetchMe({ force: true });
      if (bot.permissions.has('Administrator')) {
        log('discord_setup_failed', { reason: 'melo の管理者権限を解除してください' });
        return;
      }
      const current = await guild.commands.fetch();
      const key = hash(JSON.stringify(commands));
      const settings = 'guild-commands:' + guild.id + ':' + discord.user.id;
      if (store.getSetting(settings) !== key || commands.some(command =>
        !current.some(remote => remote.name === command.name))) {
        await guild.commands.set(commands);
        store.setSetting(settings, key);
      }
      registered = true;
      log('discord_commands_ready');
    };

    log('melo_started', { version });
    const run = Promise.all([
      repeat('discord_login_or_registration_failed', 5000, async () => {
        if (!loggedIn && loginAfter <= Date.now()) {
          try { await discord.login(discordToken); loggedIn = true; }
          catch {
            const delay = Math.min(900_000, 30_000 * 2 ** Math.min(loginFailures++, 5));
            loginAfter = Date.now() + delay;
            log('discord_login_retry', { retry_ms: delay });
          }
        }
        await register();
      }),
      repeat('github_sync_loop_failed', 15_000, async () => await sync.tick(stopping)),
      repeat('discord_delivery_loop_failed', 5000, async () => {
        if (!registered || !discord.isReady()) return;
        await delivery.outbox(stopping);
        if (!stopping()) await delivery.dashboard();
      }),
      repeat('sqlite_retention_failed', 3_600_000, () => store.prune(melo.now(), config.retentionDays)),
    ]);
    const shutdown = new Promise<void>(resolve => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    await shutdown;
    await bridge.close();
    bridge = undefined;
    await discord.destroy();
    await run;
    log('melo_stopped');
  } finally {
    stop();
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
