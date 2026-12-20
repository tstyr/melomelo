using System.IO;
using System.Windows;
using System.Windows.Controls;
using Melo.Connect.Core;
using Microsoft.Win32;

namespace Melo.Connect;

/// <summary>Sets up session sharing for the repositories and clients that the user picks, and nothing else.</summary>
public partial class MainWindow
{
    private static string AgentProgram => Path.Combine(AppContext.BaseDirectory, "melo-agent.exe");
    private AgentStore Agent => new(store);
    private HookInstaller Hooks => new(Agent, AgentProgram);

    private void Sharing()
    {
        Heading(T("作業の共有", "Sharing"), T("Codex と Claude Code の作業状況を、選んだリポジトリだけチームと共有します。", "Share Codex and Claude Code activity with your team, only for repositories you pick."));
        if (selected is not { } workspace) return;
        var contents = Card(PageContent, T("共有する内容", "What is shared"),
            T("送る: クライアント名、ブランチ、コミット、変更したファイルの名前・行番号・関数名、テストの種類と結果、時刻。",
                "Sent: client name, branch, commit, changed file names with line numbers and declaration names, test kind and result, times."));
        contents.Children.Add(Text(T("送らない: 会話、入力したコマンド、出力、ファイルの中身、環境変数。", "Never sent: conversations, command lines, output, file contents, environment variables."), muted: true));
        if (!File.Exists(AgentProgram))
        {
            Card(PageContent, T("melo-agent.exe がありません", "melo-agent.exe is missing"), T("ZIP を展開し、melo-connect.exe と melo-agent.exe を同じフォルダーに置いて起動してください。",
                "Extract the ZIP and keep melo-connect.exe and melo-agent.exe in the same folder."));
            return;
        }
        IReadOnlyList<RepositoryBinding> bindings;
        try { bindings = Agent.Bindings(); }
        catch (SetupException error) { Card(PageContent, T("共有の設定を読み込めません", "Sharing settings could not be loaded"), Describe(error.Code)); return; }

        var mine = bindings.Where(item => item.Workspace == workspace.Id).ToArray();
        if (mine.Length > 0) AgentState();
        foreach (var binding in mine) Repository(binding);

        var add = Card(PageContent, T("リポジトリを追加", "Add a repository"), mine.Length == 0
            ? T("このチームと共有しているリポジトリはまだありません。", "No repository is shared with this team yet.") : null);
        var projects = KnownProjects(workspace);
        if (projects.Length == 0)
        {
            add.Children.Add(Text(T("共有先を選ぶため、先に接続を確認してください。", "Verify the connection first, so you can pick where to share."), muted: true));
            Button(Actions(add), T("接続を確認", "Verify connection"), () => CheckConnection("sharing"), true);
        }
        else
        {
            var target = projects.FirstOrDefault(item => item.Id == dashboardProject) ?? projects[0];
            if (projects.Length == 1) add.Children.Add(Text(T("共有先 · ", "Share with · ") + workspace.Profile.Name + " / " + target.Name, muted: true));
            else
            {
                add.Children.Add(Text(T("共有先のプロジェクト", "Project to share with"), 12, muted: true));
                var choices = Actions(add);
                foreach (var project in projects)
                {
                    var choice = new RadioButton { Content = project.Name, IsChecked = project == target, GroupName = "share", Style = (Style)FindResource("ChoiceButton") };
                    choice.Checked += (_, _) => target = project;
                    choices.Children.Add(choice);
                }
            }
            Button(Actions(add), T("フォルダーを選ぶ", "Choose folder"), () =>
            {
                var dialog = new OpenFolderDialog();
                if (dialog.ShowDialog(this) != true) return;
                Run(async () => { await Agent.Bind(dialog.FolderName, workspace, target.Id); Show("sharing"); });
            }, true);
        }

        var everywhere = Details(PageContent, T("この Windows ユーザーのすべてのリポジトリで使う", "Use in every repository of this Windows user"));
        everywhere.Children.Add(Text(T("フックをユーザー全体の設定に追加します。送信するのは、上で追加したリポジトリの状況だけです。",
            "Adds the hook to your user-wide settings. Only the repositories added above are ever sent."), muted: true));
        foreach (var client in Enum.GetValues<AiClient>()) Hook(everywhere, client, HookScope.User, null);
    }

    private void AgentState()
    {
        var running = true;
        try { using var free = Agent.TryLock(); running = free is null; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        var status = Agent.ReadStatus();
        var card = Card(PageContent, T("送信の状態", "Delivery"), Join(running ? T("動作中", "Running") : T("停止中。AI クライアントを使い始めると自動で動きます", "Stopped. It starts when you use an AI client"),
            status?.LastSuccess is { } time ? T("最後に届いた報告 ", "Last delivered ") + Ago(time) : T("まだ届いた報告はありません", "Nothing delivered yet")));
        if (status?.Error is { } code) card.Children.Add(Text(T("直近の失敗 · ", "Latest failure · ") + Describe(code), muted: true));
        Button(Actions(card), T("状態を更新", "Refresh"), () => Show("sharing"));
    }

    private void Repository(RepositoryBinding binding)
    {
        var card = Card(PageContent, Path.GetFileName(binding.Root.TrimEnd('\\', '/')), binding.Root + "\n" + T("共有先 · ", "Shared with · ") + binding.Project);
        if (!Directory.Exists(binding.Root)) card.Children.Add(Text(T("フォルダーが見つかりません。", "The folder was not found."), muted: true));
        else foreach (var client in Enum.GetValues<AiClient>()) Hook(card, client, HookScope.Project, binding.Root);
        Button(Actions(card), T("共有をやめる", "Stop sharing"), () =>
        {
            if (MessageBox.Show(this, T("このリポジトリの共有をやめ、追加したフックを取り除きますか？", "Stop sharing this repository and remove its hooks?"), "melo Connect",
                    MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
            Run(async () =>
            {
                // Sharing ends first, so a settings file that cannot be read never keeps it alive.
                Agent.Unbind(binding.Root);
                if (Directory.Exists(binding.Root))
                    foreach (var client in Enum.GetValues<AiClient>()) await Hooks.Remove(client, HookScope.Project, binding.Root);
                Show("sharing");
            });
        });
    }

    private void Hook(Panel parent, AiClient client, HookScope scope, string? repository)
    {
        HookState state;
        try { state = Hooks.Inspect(client, scope, repository); }
        catch (SetupException error) { parent.Children.Add(Text(ClientName(client) + " · " + Describe(error.Code), muted: true)); return; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { state = HookState.Invalid; }
        Line(parent, ClientName(client), state == HookState.Installed && client == AiClient.Codex
            ? T("Codex を開いて /hooks を実行し、melo-agent を信頼すると動き始めます。", "Open Codex, run /hooks and trust melo-agent to start it.") : "",
            state switch { HookState.Installed => "Good", HookState.Missing => "Muted", _ => "Warn" }, state switch {
                HookState.Installed => T("設定済み", "Installed"), HookState.Missing => T("未設定", "Not installed"),
                HookState.Outdated => T("修復が必要", "Needs repair"), _ => T("設定ファイルを読み込めません", "Settings file cannot be read") });
        if (state == HookState.Invalid) return;
        var actions = Actions(parent);
        actions.Margin = new Thickness(0, 2, 0, 4);
        void Change(string ja, string en, Func<Task> change, bool primary = false)
        {
            Button(actions, T(ja, en), () => Run(async () => { await change(); Show("sharing"); }), primary);
            System.Windows.Automation.AutomationProperties.SetName(actions.Children[^1], ClientName(client) + " · " + T(ja, en));
        }
        if (state != HookState.Installed)
            Change(state == HookState.Missing ? "フックを追加" : "修復", state == HookState.Missing ? "Add hook" : "Repair", () => Hooks.Install(client, scope, repository), true);
        if (state != HookState.Missing) Change("取り除く", "Remove", () => Hooks.Remove(client, scope, repository));
    }
}
