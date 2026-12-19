import {
  ActionRowBuilder, escapeMarkdown, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import type {
  AutocompleteInteraction, ChatInputCommandInteraction, Interaction, ModalSubmitInteraction,
} from 'discord.js';
import { z } from 'zod';
import { repositoryUrl } from './config.js';
import { connectInvitation } from './connect-invite.js';
import type { GitHubReader, Run } from './github.js';
import { Invitations } from './invitations.js';
import { SharedMemory, memoryCategoryKey, memoryLabels } from './memory.js';
import { Workflows, version } from './mcp.js';
import { UserError, stateLabel } from './model.js';
import type { Handoff } from './model.js';

export const palette = { default: 0xBFA6EB, success: 0x78C6A3, warning: 0xE9C477, failure: 0xE77F8E, progress: 0x8FA8E8 };
/** escapeMarkdown keeps [text](address), which would let an outside issue title show one address and open another. */
export const md = (input: string, limit = 1000) => escapeMarkdown(input, { heading: true }).replace(/\](?=\()/g, '\\]').slice(0, limit);
const ephemeral = MessageFlags.Ephemeral;
type ReplyTarget = ChatInputCommandInteraction | ModalSubmitInteraction;

const help = [
  '/project list と /project info で登録状況を確認できます。',
  '/issues、/prs、/build で GitHub を照会できます。',
  '/work start で作業 ID を発行し、progress、block、review、pause、done で報告します。',
  '/handoff save で引き継ぎ、/handoff show で全文を確認できます。',
  '/memory context、/memory search、/memory show で共有メモリを取得し、/memory save で登録します。',
  '/status で接続と同期の状態を確認できます。',
].join('\n');

export function runLabel(run: Run) {
  if (run.conclusion === 'success') return '成功';
  if (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'startup_failure') return '失敗 · ' + run.conclusion;
  return run.conclusion ?? run.status ?? '不明';
}

function chunks(text: string, length = 1850) {
  const remaining = [...text];
  const result = [];
  while (remaining.length) {
    let cut = 0;
    let line = -1;
    let units = 0;
    while (cut < remaining.length && units + remaining[cut]!.length <= length) {
      const part = remaining[cut++]!;
      units += part.length;
      if (part === '\n') line = cut;
    }
    result.push(remaining.splice(0, cut === remaining.length || line < cut / 2 ? cut : line).join(''));
  }
  return result;
}

async function respond(target: ReplyTarget, text: string) {
  const [first, ...extra] = chunks(text || '該当する項目がありません');
  await target.editReply({ content: first, flags: MessageFlags.SuppressEmbeds });
  for (const content of extra) await target.followUp({ content, flags: ephemeral | MessageFlags.SuppressEmbeds });
}

const handoffFields = [
  ['changed', '変更箇所'], ['completed', '完了事項'], ['remaining', '未完了事項'],
  ['tests_reported', 'テスト結果（実行者の報告）'], ['known_issues', '既知の問題'],
] as const;
const memoryFields = [
  { key: 'title', label: '表題', max: 160, required: true, style: TextInputStyle.Short },
  { key: 'summary', label: '概要', max: 280, required: true, style: TextInputStyle.Paragraph },
  { key: 'body', label: '本文', max: 3000, required: true, style: TextInputStyle.Paragraph },
  { key: 'rationale', label: '理由（設計判断では必須）', max: 800, required: false, style: TextInputStyle.Paragraph },
  { key: 'tags', label: 'タグ（カンマ区切り）', max: 280, required: false, style: TextInputStyle.Short },
] as const;
type Form = {
  kind: 'handoff'; work_id: number;
  handoff: Pick<Handoff, 'summary' | 'next' | 'branch' | 'commit' | 'issue' | 'pr_url'>;
} | {
  kind: 'memory'; project_id: string; category: string;
  work_id?: number; handoff_id?: number; issue: number | null; pr: number | null;
};
type ModalData = { actor: string; expires: number; form: Form };

export class DiscordUI {
  private readonly invitations: Invitations;
  private readonly work: Workflows;
  private readonly memory: SharedMemory;
  private readonly formatter: Intl.DateTimeFormat;
  private readonly modals = new Map<string, ModalData>();

  constructor(readonly reader: GitHubReader, readonly connected: () => boolean, readonly started: number,
    readonly onFailure: () => void) {
    this.work = new Workflows(reader);
    this.memory = new SharedMemory(reader);
    this.invitations = new Invitations(reader.melo);
    this.formatter = new Intl.DateTimeFormat('ja-JP', {
      timeZone: reader.melo.config.timeZone, dateStyle: 'short', timeStyle: 'medium',
    });
  }

  format(time: string | null) {
    return time ? this.formatter.format(new Date(time)) + ' ' + this.reader.melo.config.timeZone : '未取得';
  }

  async onInteraction(interaction: Interaction) {
    if (interaction.isAutocomplete()) { await this.autocomplete(interaction); return; }
    if (!interaction.isChatInputCommand() && !interaction.isModalSubmit()) return;
    try {
      if (interaction.isChatInputCommand() && ['invite', 'members', 'revoke'].includes(interaction.commandName)) {
        const config = this.reader.melo.config;
        if (interaction.guildId !== config.guildId || !config.commandChannelIds.includes(interaction.channelId ?? '')) {
          throw new UserError('melo 用の操作チャンネルで実行してください');
        }
        await interaction.deferReply({ flags: ephemeral });
        const reply = await this.invitationCommand(interaction);
        if (reply !== null) await respond(interaction, reply);
        return;
      }
      const user = this.reader.melo.discordActor(interaction.guildId, interaction.channelId ?? '', interaction.user.id);
      if (interaction.isChatInputCommand() && interaction.commandName === 'handoff' && interaction.options.getSubcommand() === 'save') {
        await this.openHandoff(interaction, user.discordId);
        return;
      }
      if (interaction.isChatInputCommand() && interaction.commandName === 'memory' && interaction.options.getSubcommand() === 'save') {
        await this.openMemory(interaction, user.discordId);
        return;
      }
      await interaction.deferReply({ flags: ephemeral });
      const text = interaction.isModalSubmit() ? await this.submitForm(interaction, user.discordId)
        : await this.execute(interaction, user.discordId);
      await respond(interaction, text);
    } catch (error) {
      const validation = error instanceof z.ZodError;
      if (!validation && !(error instanceof UserError)) this.onFailure();
      const content = validation ? '入力形式、文字数、秘密情報の混入を確認してください'
        : error instanceof UserError ? error.message : 'melo で操作を処理できませんでした';
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
      else await interaction.reply({ content, flags: ephemeral });
    }
  }

  private async invitationCommand(target: ChatInputCommandInteraction) {
    const actor = target.user.id;
    const options = target.options;
    if (target.commandName === 'members') {
      return this.invitations.members(actor, options.getString('project', true))
        .map(row => '`' + row.id + '` · ' + md(row.github) + ' · ' + row.permission + ' · ' + row.state).join('\n');
    }
    if (target.commandName === 'revoke') {
      this.invitations.revoke(actor, options.getString('id', true));
      return '招待または参加権限を失効しました。専用 SSH 鍵の整理は管理者が行ってください。';
    }
    const action = options.getSubcommand();
    if (action === 'create') {
      const member = options.getUser('member', true);
      if (member.bot) throw new UserError('参加する本人の Discord アカウントを指定してください');
      const permission = options.getString('permission', true);
      const invite = this.invitations.create(actor, {
        discord: member.id, github: options.getString('github', true), project: options.getString('project', true),
        permission, minutes: options.getInteger('minutes') ?? 120,
      });
      const config = this.reader.melo.config;
      const connect = config.connect;
      if (connect) {
        const { attachment, verification } = connectInvitation(connect, invite, {
          guildId: config.guildId, channelId: target.channelId, recipientDiscordId: member.id, permission,
        });
        await target.editReply({
          content: '招待 ID `' + invite.id + '`\n期限 ' + this.format(invite.expires) +
            '\n本人に `.melo-invite` を個別に渡し、ファイルの確認コードは通話など別の信頼できる経路で伝えてください。\n確認コード `' + verification + '`',
          flags: MessageFlags.SuppressEmbeds, files: [{ attachment, name: 'team.melo-invite' }],
        });
        return null;
      }
      return '招待 ID `' + invite.id + '`\n招待コード `' + invite.code + '`\n期限 ' + this.format(invite.expires) +
        '\n専用 SSH ユーザー `' + invite.account + '`\n招待した本人にだけ、管理者が確認した接続案内と一緒にコードを渡してください。';
    }
    if (action === 'request') {
      const request = this.invitations.request(actor, options.getString('submission', true));
      return '本人確認済みの申請 ID `' + request.id + '`\n有効期限 ' + this.format(request.expires) +
        '\n管理者にこの ID を渡し、承認とサーバー設定を依頼してください。';
    }
    const id = options.getString('id', true);
    if (action === 'approve') {
      const request = this.invitations.requested(actor, id);
      const project = this.reader.melo.config.projects.find(project => project.id === request.project_id && project.enabled);
      if (!project || !await this.reader.github.collaborator(project, request.github_login).catch(() => false)) {
        throw new UserError('対象者の GitHub リポジトリ閲覧権限を確認できません');
      }
      this.invitations.approve(actor, id);
      return '承認しました。Linux 管理者が `melo-onboard.sh` に申請 ID `' + request.id + '` を渡すと登録できます。';
    }
    const status = this.invitations.status(actor, id);
    const labels = { issued: '申請待ち', requested: '管理者の承認待ち', approved: 'サーバー設定待ち',
      active: '参加可能', expired: '期限切れ', revoked: '失効済み' };
    return labels[status.state] + (status.state === 'active' ? '' : ' · 招待期限 ' + this.format(status.expires));
  }

  private async autocomplete(interaction: AutocompleteInteraction) {
    try {
      const actor = this.reader.melo.discordActor(interaction.guildId, interaction.channelId, interaction.user.id);
      const filter = interaction.options.getFocused().toLowerCase();
      const available = await new Promise<Awaited<ReturnType<GitHubReader['projects']>>>(resolve => {
        const timer = setTimeout(() => resolve([]), 1400);
        void this.reader.projects(actor.discordId).then(resolve, () => resolve([])).finally(() => clearTimeout(timer));
      });
      const configured = available.filter(p => p.id.includes(filter)).slice(0, 25)
        .map(p => ({ name: p.name + ' · ' + p.id, value: p.id }));
      await interaction.respond(configured);
    } catch {
      if (!interaction.responded) await interaction.respond([]);
    }
  }

  private async showForm(target: ChatInputCommandInteraction, actor: string, form: Form, modal: ModalBuilder) {
    const now = Date.now();
    for (const [id, pending] of this.modals) if (pending.expires < now) this.modals.delete(id);
    if (this.modals.size >= 50) throw new UserError('入力フォームが混み合っています。時間をおいて実行してください');
    const id = 'melo:' + form.kind + ':' + target.id;
    this.modals.set(id, { actor, expires: now + 900_000, form });
    try { await target.showModal(modal.setCustomId(id)); }
    catch (error) { this.modals.delete(id); throw error; }
  }

  private async openHandoff(target: ChatInputCommandInteraction, actor: string) {
    const opts = target.options;
    const modal = new ModalBuilder().setTitle('melo · 引き継ぎ');
    for (const [key, label] of handoffFields) {
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId(key).setLabel(label).setMaxLength(1200).setRequired(true).setStyle(TextInputStyle.Paragraph)));
    }
    await this.showForm(target, actor, {
      kind: 'handoff', work_id: opts.getInteger('id', true),
      handoff: {
        summary: opts.getString('summary', true), next: opts.getString('next', true),
        branch: opts.getString('branch') ?? undefined, commit: opts.getString('commit') ?? undefined,
        issue: opts.getInteger('issue') ?? undefined, pr_url: opts.getString('pr') ?? undefined,
      },
    }, modal);
  }

  private async openMemory(target: ChatInputCommandInteraction, actor: string) {
    const opts = target.options;
    const project = this.reader.melo.project(actor, opts.getString('project', true));
    const category = memoryCategoryKey.parse(opts.getString('category', true));
    const modal = new ModalBuilder().setTitle('melo · ' + memoryLabels[category]);
    for (const field of memoryFields) {
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
        .setCustomId(field.key).setLabel(field.label).setMaxLength(field.max).setRequired(field.required).setStyle(field.style)));
    }
    await this.showForm(target, actor, {
      kind: 'memory', project_id: project.id, category, work_id: opts.getInteger('work') ?? undefined,
      handoff_id: opts.getInteger('handoff') ?? undefined, issue: opts.getInteger('issue'), pr: opts.getInteger('pr'),
    }, modal);
  }

  private async submitForm(target: ModalSubmitInteraction, actor: string) {
    const pending = this.modals.get(target.customId);
    if (!pending || pending.actor !== actor || pending.expires < Date.now()) {
      throw new UserError('フォームを確認できません。保存コマンドを再実行してください');
    }
    const form = pending.form;
    if (form.kind === 'memory') {
      const fields = target.fields;
      const result = await this.memory.save(actor, {
        project_id: form.project_id, category: form.category, request_id: target.id,
        entry: {
          title: fields.getTextInputValue('title'), summary: fields.getTextInputValue('summary'), body: fields.getTextInputValue('body'),
          rationale: fields.getTextInputValue('rationale').trim() || undefined,
          tags: fields.getTextInputValue('tags').split(/[,、]/u).map(value => value.trim()).filter(Boolean),
          work_id: form.work_id, handoff_id: form.handoff_id,
          github_refs: [
            ...(form.issue === null ? [] : [{ kind: 'issue', number: form.issue }]),
            ...(form.pr === null ? [] : [{ kind: 'pull_request', number: form.pr }]),
          ],
        },
      });
      this.modals.delete(target.customId);
      return '共有メモリ #' + result.memory_id + ' · 版 ' + result.revision + ' を保存しました';
    }
    const fields = Object.fromEntries(handoffFields.map(([key]) => [key, target.fields.getTextInputValue(key)]));
    const handoff = await this.work.save(actor, { work_id: form.work_id, request_id: target.id,
      structured_handoff: { ...form.handoff, ...fields } });
    this.modals.delete(target.customId);
    return '引き継ぎ #' + handoff.id + ' を保存しました';
  }

  private async execute(command: ChatInputCommandInteraction, actor: string): Promise<string> {
    const opts = command.options;
    const sub = opts.getSubcommand(false);
    const optionalProject = opts.getString('project') ?? undefined;
    const project = () => this.reader.require(actor, opts.getString('project', true));
    const page = opts.getInteger('page') ?? 1;
    const id = () => opts.getInteger('id', true);
    const melo = this.reader.melo;
    switch (command.commandName) {
      case 'help': return help;
      case 'status': {
        const projects = await this.reader.projects(actor);
        const pending = melo.store.db.prepare('SELECT count(*) AS total FROM outbox WHERE project_id=? AND sent_at IS NULL');
        const noticeCount = projects.reduce((total, p) => total + Number(pending.get(p.id)?.total), 0);
        const synced = projects.map(p => {
          const state = melo.store.getSync(p.id);
          return md(p.name) + ' · ' + this.format(state.synced_at) + (state.error ? ' · ' + state.error : '');
        });
        return ['melo v' + version + ' · Discord ' + (this.connected() ? '接続中' : '再接続待ち'),
          '稼働 ' + Math.floor((Date.now() - this.started) / 60_000) + ' 分 · 保留通知 ' + noticeCount + ' 件',
          ...(this.reader.melo.config.discordDeliveryEnabled ? [] : ['ダッシュボードと自動通知は停止中です。']), ...synced].join('\n');
      }
      case 'project':
        if (sub === 'list') {
          return (await this.reader.projects(actor)).map(p => md(p.name) + ' · ' + p.id + ' · <' + repositoryUrl(p) + '>').join('\n');
        } else {
          const state = this.reader.status(await project());
          return [md(state.name) + ' · <' + state.url + '>',
            'Open Issue ' + (state.open_issues ?? '未取得') + ' · Open PR ' + (state.open_prs ?? '未取得'),
            '進行中 ' + state.total + ' · ブロッカー ' + state.blocked,
            'CI ' + (state.ci ? runLabel(state.ci) : '未取得'),
            '最終同期 ' + this.format(state.fetched_at) + (state.stale ? ' · 更新停止中' : ''),
            state.error].filter(Boolean).join('\n');
        }
      case 'issues': {
        const data = await this.reader.issues(actor, await project(), { mine: opts.getBoolean('mine') ?? undefined,
          assignee: opts.getString('assignee') ?? undefined, limit: 15, page });
        return this.queryText(data, data.data.map(issue => '#' + issue.number + ' ' + md(issue.title, 170)
          + (issue.assignees.length ? ' · ' + issue.assignees.join(', ') : '') + ' · <' + issue.url + '>'), page);
      }
      case 'prs': {
        const data = await this.reader.pulls(await project(), { review_waiting: opts.getBoolean('waiting') ?? undefined, limit: 15, page });
        return this.queryText(data, data.data.map(pr => '#' + pr.number + ' ' + md(pr.title, 170) + ' · '
          + (pr.draft ? '下書き' : pr.review_waiting ? 'レビュー待ち ' + pr.reviewers.join(', ') : 'オープン')
          + ' · <' + pr.url + '>'), page);
      }
      case 'build': {
        const data = await this.reader.builds(await project(), opts.getString('ref') ?? undefined);
        return this.queryText(data, data.data.map(run => runLabel(run) + ' · ' + md(run.name, 120)
          + ' · ' + md(run.ref ?? '', 80) + ' · <' + run.url + '>'));
      }
      case 'work': {
        if (sub === 'list') return (await this.work.list(actor, optionalProject, page)).map(item =>
          '#' + item.id + ' · ' + item.project_id + ' · ' + md(item.title, 160) + ' · ' + stateLabel[item.status]
          + ' · ' + melo.actorLabel(item.actor_id) + ' / ' + item.agent
          + ' · 最終報告から ' + Math.floor(item.minutes_since_report / 60) + ' 時間').join('\n');
        if (sub === 'show') {
          const item = await this.work.work(actor, id());
          return ['作業 #' + item.id + ' · ' + stateLabel[item.status] + ' · ' + md(item.title),
            melo.actorLabel(item.actor_id) + ' / ' + item.agent, item.issue ? 'Issue #' + item.issue : '',
            item.branch && md(item.branch), item.category && md(item.category), item.scope.map(path => md(path, 200)).join(', '),
            '最終報告 ' + this.format(item.updated_at), item.summary && md(item.summary), item.completed && '完了 ' + md(item.completed),
            item.remaining && '残り ' + md(item.remaining)].filter(Boolean).join('\n');
        }
        if (sub === 'start') {
          const created = await this.work.start(actor, {
            project_id: optionalProject, title: opts.getString('title', true), agent: opts.getString('agent', true),
            issue: opts.getInteger('issue') ?? undefined, branch: opts.getString('branch') ?? undefined,
            scope: opts.getString('scope')?.split(',').map(item => item.trim()), category: opts.getString('category') ?? undefined,
            request_id: command.id,
          });
          return ['作業 #' + created.work.id + ' を開始しました', ...created.warnings.map(item =>
            '注意 · 作業 #' + item.work_id + ' と ' + item.reasons.join('・') + ' が重複しています'), created.overlap_limit].join('\n');
        }
        const input = { work_id: id(), summary: opts.getString('summary', true), request_id: command.id };
        const changed = sub === 'review'
          ? await this.work.report(actor, 'review', { ...input, pr_url: opts.getString('pr') ?? undefined })
          : await this.work.report(actor, sub === 'progress' ? 'progress' : sub === 'block' ? 'block' : sub === 'pause' ? 'pause' : 'finish', input);
        return '作業 #' + changed.id + ' · ' + stateLabel[changed.status] + ' · ' + md(changed.summary ?? '');
      }
      case 'handoff':
        if (sub === 'list') return melo.listHandoffs(actor, (await project()).id, 10, page)
          .map(item => '#' + String(item.id) + ' · ' + md(item.summary, 180) + ' · ' + this.format(String(item.created_at))).join('\n');
        return this.handoffText(await this.work.handoff(actor, id()));
      case 'memory':
        return await this.memoryText(command, actor);
      default: throw new UserError('melo のコマンドを確認してください');
    }
  }

  private async memoryText(command: ChatInputCommandInteraction, actor: string) {
    const opts = command.options;
    const project_id = opts.getString('project', true);
    const summary = (item: { memory_id: number; latest_revision: number; title: string; summary: string;
      category: keyof typeof memoryLabels }) =>
      '#' + item.memory_id + ' · 版 ' + item.latest_revision + ' · ' + memoryLabels[item.category]
        + ' · ' + md(item.title, 160) + '\n' + md(item.summary, 200);
    switch (opts.getSubcommand()) {
      case 'context': {
        const data = await this.memory.context(actor, { project_id });
        return [
          '現在有効な共有メモリ · ' + project_id,
          ...(data.memory.length ? data.memory.map(summary) : ['共有メモリはありません']),
          '進行中の作業 ' + data.active_work_total + ' 件',
          ...data.active_work.map(item => '#' + item.id + ' · ' + stateLabel[item.status] + ' · ' + md(item.title, 100)),
          ...data.recent_handoffs.map(item => '引き継ぎ #' + item.id + ' · ' + md(item.summary, 120)),
        ].join('\n');
      }
      case 'search': {
        const data = await this.memory.search(actor, {
          project_id, query: opts.getString('query') ?? undefined,
          category: opts.getString('category') ?? undefined, page: opts.getInteger('page') ?? undefined,
        });
        return [...data.items.map(summary), data.next_page ? '次のページ ' + data.next_page : ''].filter(Boolean).join('\n');
      }
      default: {
        const item = await this.memory.get(actor, {
          project_id, memory_id: opts.getInteger('id', true), revision: opts.getInteger('revision') ?? undefined,
        });
        return [
          '共有メモリ #' + item.memory_id + ' · ' + memoryLabels[item.category],
          '版 ' + item.revision + ' / 最新 ' + item.latest_revision + ' · '
            + (item.latest_status === 'archived' ? '保管済み' : item.is_latest ? '有効' : '旧版'),
          md(item.title), md(item.summary), md(item.body, 6000), item.rationale && '理由\n' + md(item.rationale),
          item.archive_reason && '保管理由\n' + md(item.archive_reason),
          item.tags.length ? 'タグ ' + item.tags.map(value => md(value)).join(', ') : '',
          item.work_id && '作業 #' + item.work_id, item.handoff_id && '引き継ぎ #' + item.handoff_id,
          ...item.github_refs.map(ref => '<' + ref.url + '>'),
        ].filter(Boolean).join('\n\n');
      }
    }
  }

  private queryText(result: { source: string; fetched_at: string | null; error?: string }, lines: string[], page?: number) {
    const heading = result.source === 'github' ? 'GitHub 最新取得' : result.source === 'cache' ? '保存済みスナップショット' : '取得できません';
    return [heading + ' · ' + this.format(result.fetched_at), result.error, ...(lines.length ? lines : ['このページに該当する項目がありません']),
      page ? 'ページ ' + page : ''].filter(Boolean).join('\n');
  }

  private handoffText(data: Handoff) {
    const fields = [['概要', data.summary], ...handoffFields.map(([key, label]) => [label, data[key]]),
      ['次に着手する内容', data.next]];
    return ['引き継ぎ #' + data.id + ' · 作業 #' + data.work_id + ' · ' + this.format(data.created_at),
      data.issue ? 'Issue #' + data.issue : '', data.branch && 'ブランチ ' + md(data.branch),
      data.commit && 'コミット ' + data.commit, data.pr_url && '<' + data.pr_url + '>',
      ...fields.map(([label, body]) => label + '\n' + md(body ?? '', 2400))].filter(Boolean).join('\n\n');
  }
}
