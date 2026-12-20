import {
  SlashCommandBuilder, SlashCommandSubcommandBuilder, SlashCommandStringOption, SlashCommandIntegerOption,
} from 'discord.js';
import type { SlashCommandOptionsOnlyBuilder } from 'discord.js';
import { memoryLabels } from './memory.js';

const slash = (name: string, description: string) => new SlashCommandBuilder().setName(name).setDescription(description);
const project = (option: SlashCommandStringOption, required = true) => option.setName('project').setDescription('対象プロジェクト')
  .setMaxLength(32).setRequired(required).setAutocomplete(true);
const number = (option: SlashCommandIntegerOption, name: string, description: string, required = true) =>
  option.setName(name).setDescription(description).setMinValue(1).setRequired(required);
const text = (option: SlashCommandStringOption, name: string, description: string, max: number, required = false) =>
  option.setName(name).setDescription(description).setMaxLength(max).setRequired(required);
const page = (option: SlashCommandIntegerOption) => number(option, 'page', 'ページ番号', false).setMaxValue(1000);
const workId = (option: SlashCommandIntegerOption) => number(option, 'id', '作業 ID');
const report = (sub: SlashCommandSubcommandBuilder, name: string, description: string) => sub
  .setName(name).setDescription(description).addIntegerOption(workId)
  .addStringOption(option => text(option, 'summary', '報告内容', 1000, true));
const issueList = (command: SlashCommandOptionsOnlyBuilder) => command
  .addBooleanOption(option => option.setName('mine').setDescription('自分の担当だけを表示'))
  .addStringOption(option => text(option, 'assignee', 'GitHub ログイン名で絞り込み', 39)).addIntegerOption(page);

export const commands = [
  slash('help', 'melo の操作案内'),
  slash('invite', 'melo Connect の招待と参加申請')
    .addSubcommand(sub => sub.setName('create').setDescription('管理者が招待コードを発行')
      .addUserOption(option => option.setName('member').setDescription('参加を許可する Discord 利用者').setRequired(true))
      .addStringOption(option => text(option, 'github', '対象者の GitHub ログイン名', 39, true))
      .addStringOption(option => text(option, 'project', '対象プロジェクトの ID', 32, true))
      .addStringOption(option => text(option, 'permission', '参加後の melo 権限', 20, true)
        .addChoices({ name: '読み取り', value: 'reader' }, { name: '共同作業', value: 'contributor' }))
      .addIntegerOption(option => option.setName('minutes').setDescription('招待の有効時間（分、既定120）').setMinValue(5).setMaxValue(1440)))
    .addSubcommand(sub => sub.setName('request').setDescription('melo Connect から参加申請を貼り付け')
      .addStringOption(option => text(option, 'submission', 'melo Connect でコピーした申請', 1800, true)))
    .addSubcommand(sub => sub.setName('approve').setDescription('管理者が参加申請を承認')
      .addStringOption(option => text(option, 'id', '参加申請 ID', 36, true)))
    .addSubcommand(sub => sub.setName('status').setDescription('自身の参加申請の状態を照会')
      .addStringOption(option => text(option, 'id', '参加申請 ID', 36, true))),
  slash('members', '管理者がプロジェクトの招待一覧を照会')
    .addStringOption(option => text(option, 'project', '対象プロジェクトの ID', 32, true)),
  slash('revoke', '管理者が招待または参加権限を失効させる')
    .addStringOption(option => text(option, 'id', '招待または参加申請 ID', 36, true)),
  slash('status', 'melo の稼働状況'),
  slash('project', '登録プロジェクト')
    .addSubcommand(sub => sub.setName('list').setDescription('利用できるプロジェクト'))
    .addSubcommand(sub => sub.setName('info').setDescription('プロジェクトの概要').addStringOption(projectOption => project(projectOption))),
  issueList(slash('issues', 'Open Issue を表示').addStringOption(option => project(option))),
  slash('prs', 'Open PR とレビュー状況').addStringOption(option => project(option))
    .addBooleanOption(option => option.setName('waiting').setDescription('レビュー依頼がある PR だけを表示')).addIntegerOption(page),
  slash('build', 'GitHub Actions の実行結果').addStringOption(option => project(option))
    .addStringOption(option => text(option, 'ref', 'ブランチまたはコミット SHA', 150)),
  slash('work', '作業を報告する')
    .addSubcommand(sub => sub.setName('start').setDescription('作業を開始')
      .addStringOption(option => project(option))
      .addStringOption(option => text(option, 'title', '作業名', 160, true))
      .addStringOption(option => text(option, 'agent', 'エージェント', 20, true)
        .addChoices(...['Codex', 'Claude Code', '手動', 'その他'].map(name => ({ name, value: name }))))
      .addIntegerOption(option => number(option, 'issue', '関連 Issue 番号', false))
      .addStringOption(option => text(option, 'branch', '作業ブランチ', 150))
      .addStringOption(option => text(option, 'scope', '相対パスまたは作業範囲。複数はカンマ区切り', 1000))
      .addStringOption(option => text(option, 'category', '作業区分', 40)))
    .addSubcommand(sub => sub.setName('list').setDescription('終了していない作業')
      .addStringOption(option => project(option, false)).addIntegerOption(page))
    .addSubcommand(sub => sub.setName('show').setDescription('作業の詳細').addIntegerOption(workId))
    .addSubcommand(sub => report(sub, 'progress', '進捗を報告し進行中にする'))
    .addSubcommand(sub => report(sub, 'block', 'ブロッカーを共有'))
    .addSubcommand(sub => report(sub, 'review', 'melo にレビュー依頼を記録')
      .addStringOption(option => text(option, 'pr', '対象プロジェクトの PR URL', 250)))
    .addSubcommand(sub => report(sub, 'pause', '作業を一時停止'))
    .addSubcommand(sub => report(sub, 'done', '作業を終了')),
  slash('handoff', '作業の引き継ぎ')
    .addSubcommand(sub => sub.setName('save').setDescription('引き継ぎを登録')
      .addIntegerOption(workId).addStringOption(option => text(option, 'summary', '概要', 1000, true))
      .addStringOption(option => text(option, 'next', '次に着手する内容', 1200, true))
      .addStringOption(option => text(option, 'branch', '変更ブランチ', 150))
      .addStringOption(option => text(option, 'commit', 'コミット SHA', 40))
      .addIntegerOption(option => number(option, 'issue', '関連 Issue 番号', false))
      .addStringOption(option => text(option, 'pr', '関連 PR URL', 250)))
    .addSubcommand(sub => sub.setName('show').setDescription('引き継ぎの全文')
      .addIntegerOption(option => number(option, 'id', '引き継ぎ ID')))
    .addSubcommand(sub => sub.setName('list').setDescription('引き継ぎ一覧')
      .addStringOption(option => project(option)).addIntegerOption(page)),
  slash('memory', 'プロジェクトの共有メモリ')
    .addSubcommand(sub => sub.setName('context').setDescription('有効な共有メモリ、作業、引き継ぎを確認')
      .addStringOption(option => project(option)))
    .addSubcommand(sub => sub.setName('search').setDescription('共有メモリを検索')
      .addStringOption(option => project(option))
      .addStringOption(option => text(option, 'query', '検索語（空欄は最新順）', 128))
      .addStringOption(option => option.setName('category').setDescription('分類')
        .addChoices(...Object.entries(memoryLabels).map(([value, name]) => ({ name, value }))))
      .addIntegerOption(option => page(option).setMaxValue(100)))
    .addSubcommand(sub => sub.setName('show').setDescription('共有メモリ本文を表示')
      .addStringOption(option => project(option))
      .addIntegerOption(option => number(option, 'id', '共有メモリ ID'))
      .addIntegerOption(option => number(option, 'revision', '参照する版番号', false)))
    .addSubcommand(sub => sub.setName('save').setDescription('共有メモリを保存')
      .addStringOption(option => project(option))
      .addStringOption(option => option.setName('category').setDescription('分類').setRequired(true)
        .addChoices(...Object.entries(memoryLabels).map(([value, name]) => ({ name, value }))))
      .addIntegerOption(option => number(option, 'work', '関連作業 ID', false))
      .addIntegerOption(option => number(option, 'handoff', '引き継ぎ ID', false))
      .addIntegerOption(option => number(option, 'issue', '関連 Issue 番号', false))
      .addIntegerOption(option => number(option, 'pr', '関連 PR 番号', false))),
].map(command => command.toJSON());
