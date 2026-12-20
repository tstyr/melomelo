using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Shapes;
using System.Windows.Threading;
using Melo.Connect.Core;

namespace Melo.Connect;

/// <summary>The team dashboard. It only reads, and it keeps the last result on screen while it loads the next one.</summary>
public partial class MainWindow
{
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(60) };
    private DashboardData? dashboard;
    private (Guid Workspace, string Project)? dashboardOwner;
    private string? dashboardProject;
    private string? dashboardError;
    private CancellationTokenSource? loading;
    private StackPanel? board, rightBoard, toolbar;
    private Grid? lists;

    private void StartDashboard()
    {
        refresh.Tick += (_, _) =>
        {
            // A refresh rebuilds the lists, so it waits while the keyboard is inside them.
            if (page == "dashboard" && WindowState != WindowState.Minimized && !busy && board is { IsKeyboardFocusWithin: false } && rightBoard is { IsKeyboardFocusWithin: false })
                LoadDashboard();
        };
        refresh.Start();
        Closed += (_, _) => { refresh.Stop(); loading?.Cancel(); };
        InputBindings.Add(new KeyBinding(new Refresh(this), Key.F5, ModifierKeys.None));
    }

    private sealed class Refresh(MainWindow window) : ICommand
    {
        public event EventHandler? CanExecuteChanged { add { } remove { } }
        public bool CanExecute(object? parameter) => window.page == "dashboard";
        public void Execute(object? parameter) => window.LoadDashboard();
    }

    private ProjectAccess[] KnownProjects(Workspace workspace) => connection?.Projects is { Length: > 0 } projects ? projects
        : workspace.Profile.Project is { } id ? [new ProjectAccess(id, id)] : [];

    private void Team()
    {
        Heading(T("チームの状況", "Team overview"), T("だれが、どのブランチで、何を進めているかを確認します。表示だけを行い、変更は加えません。",
            "See who is working on what, and where. This page only reads."));
        if (selected is not { } workspace) return;
        var projects = KnownProjects(workspace);
        if (!projects.Any(item => item.Id == dashboardProject)) dashboardProject = projects.FirstOrDefault()?.Id;
        toolbar = new StackPanel();
        PageContent.Children.Add(toolbar);
        var columns = lists = new Grid();
        columns.ColumnDefinitions.Add(new ColumnDefinition());
        columns.ColumnDefinitions.Add(new ColumnDefinition());
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        board = new StackPanel();
        var right = new StackPanel();
        rightBoard = new StackPanel();
        right.Children.Add(rightBoard);
        columns.Children.Add(board);
        columns.Children.Add(right);
        void Arrange(double width)
        {
            var wide = width >= 700;
            columns.ColumnDefinitions[1].Width = wide ? new GridLength(1, GridUnitType.Star) : new GridLength(0);
            board.Margin = new Thickness(0, 0, wide ? 7 : 0, 0);
            right.Margin = new Thickness(wide ? 7 : 0, 0, 0, 0);
            Grid.SetColumn(right, wide ? 1 : 0);
            Grid.SetRow(right, wide ? 0 : 1);
        }
        columns.SizeChanged += (_, size) => { if (size.WidthChanged) Arrange(size.NewSize.Width); };
        Arrange(PageContent.ActualWidth);
        PageContent.Children.Add(columns);
        if (dashboardProject is not null) MemorySearch(right, workspace, dashboardProject);
        FillDashboard();
        if (dashboardProject is not null && Current is null) LoadDashboard();
    }

    private DashboardData? Current => selected is { } workspace && dashboardProject is { } project && dashboardOwner == (workspace.Id, project) ? dashboard : null;

    private async void LoadDashboard()
    {
        if (selected is not { } workspace || dashboardProject is not { } project) return;
        loading?.Cancel();
        var stop = loading = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        FillDashboard();
        string? failure = null;
        DashboardData? loaded = null;
        try
        {
            var route = ssh.RouteFor(workspace);
            loaded = await Task.Run(() => Dashboard.Load(route, project, stop.Token));
        }
        catch (SetupException error) { failure = error.Code; }
        catch (MeloToolException error) { failure = error.Code == "not_available" ? "project_denied" : "mcp_protocol"; }
        catch (OperationCanceledException) { failure = "mcp_timeout"; }
        catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception or InvalidOperationException or KeyNotFoundException) { failure = "mcp_protocol"; }
        // A newer load, another workspace or a closed window has replaced this one.
        if (loading != stop) return;
        loading = null;
        stop.Dispose();
        dashboardError = failure;
        if (loaded is not null) (dashboard, dashboardOwner) = (loaded, (workspace.Id, project));
        // After a failure, ask less often. A success returns to the normal pace.
        refresh.Interval = failure is null ? TimeSpan.FromSeconds(60) : TimeSpan.FromSeconds(Math.Min(refresh.Interval.TotalSeconds * 2, 600));
        if (page != "dashboard") return;
        FillDashboard();
        SetStatus(failure is null ? T("最新の状況を表示しています。", "Showing the latest state.") : Describe(failure));
    }

    private void FillDashboard()
    {
        if (toolbar is null || board is null || rightBoard is null || selected is not { } workspace) return;
        toolbar.Children.Clear(); board.Children.Clear(); rightBoard.Children.Clear();
        var bar = Actions(toolbar);
        bar.Margin = new Thickness(0, 0, 0, 6);
        var projects = KnownProjects(workspace);
        if (projects.Length > 1)
            foreach (var project in projects)
            {
                var choice = new RadioButton { Content = project.Name, IsChecked = project.Id == dashboardProject, GroupName = "project", Style = (Style)FindResource("ChoiceButton") };
                choice.Checked += (_, _) => { dashboardProject = project.Id; Show("dashboard"); };
                bar.Children.Add(choice);
            }
        if (dashboardProject is null)
        {
            var missing = Card(toolbar, T("プロジェクトを確認できていません", "No project yet"), T("接続を確認すると、参加しているプロジェクトが表示されます。", "Verify the connection to load your projects."));
            Button(Actions(missing), T("接続を確認", "Verify connection"), () => CheckConnection("dashboard"), true);
            return;
        }
        Button(bar, T("更新", "Refresh"), LoadDashboard);
        var data = Current;
        var note = Text(loading is not null ? T("読み込み中…", "Loading…") : data is null ? "" : T("取得 ", "Loaded ") + data.LoadedAt.ToLocalTime().ToString("t", Culture), 12, muted: true);
        note.LineHeight = 16;
        note.VerticalAlignment = VerticalAlignment.Center;
        note.Margin = new Thickness(4, 0, 0, 6);
        AutomationProperties.SetLiveSetting(note, AutomationLiveSetting.Polite);
        bar.Children.Add(note);
        if (loading is not null)
            toolbar.Children.Add(new ProgressBar { IsIndeterminate = SystemParameters.ClientAreaAnimation, Height = 3, BorderThickness = new Thickness(0), Background = Paint("Line"),
                Foreground = Paint("Accent"), Margin = new Thickness(0, 0, 0, 10) });
        else if (dashboardError is { } code)
        {
            var failed = Card(toolbar, data is null ? T("状況を取得できませんでした", "The state could not be loaded") : T("更新できませんでした。前回の内容を表示しています", "Refresh failed. Showing the previous state"), Describe(code));
            var actions = Actions(failed);
            Button(actions, T("もう一度取得", "Try again"), LoadDashboard, true);
            Button(actions, T("接続を確認", "Verify connection"), () => CheckConnection("dashboard"));
        }
        if (lists is not null) lists.Visibility = data is null ? Visibility.Collapsed : Visibility.Visible;
        if (data is null) return;
        if (data.Server.Stale)
            Card(toolbar, T("GitHub の情報が古い可能性があります", "GitHub data may be out of date"), data.Server.SyncedAt is { } synced
                ? T("melo が最後に GitHub と同期したのは ", "melo last synchronized with GitHub ") + Ago(synced) + T("です。", ".") : T("melo はまだ GitHub と同期していません。", "melo has not synchronized with GitHub yet."));
        Numbers(toolbar, data);
        ConflictCard(toolbar, data);
        RequestCard(toolbar, data);

        List(board, T("セッション", "Sessions"), data.Sessions, T("共有中のセッションはありません。「作業の共有」で設定できます。", "No shared sessions. Set this up under Sharing."), (panel, item) =>
        {
            var (mark, label) = SessionLabel(item);
            Line(panel, item.Developer + " · " + item.Client, Join(item.Branch, item.Issue is { } issue ? "Issue #" + issue : null, item.PullRequest is { } pull ? "PR #" + pull : null,
                item.ChangedFiles > 0 ? T($"{item.ChangedFiles} ファイル変更", $"{item.ChangedFiles} files changed") : null,
                item.Test is null ? null : item.Test + " " + Outcome(item.TestOutcome), item.BlockedReason, Ago(item.LastActivity)), mark, label);
        });
        List(board, T("進行中の作業", "Work in progress"), data.Work, T("進行中の作業はありません。", "No work in progress."), (panel, item) =>
            Line(panel, item.Title, Join(item.Developer, item.Branch, item.Issue is { } issue ? "Issue #" + issue : null, Ago(item.Updated)), item.Status == "blocked" ? "Danger" : "Accent", Status(item.Status)));
        List(board, T("タスク", "Tasks"), data.Tasks, T("終わっていないタスクはありません。", "No open tasks."), (panel, item) =>
            Line(panel, item.Title, Join(item.Assignee ?? T("担当なし", "Unassigned"), Priority(item.Priority), item.Issue is { } issue ? "Issue #" + issue : null,
                item.WaitingFor.Count > 0 ? T("依存の完了待ち ", "Waiting for ") + string.Join(", ", item.WaitingFor.Select(id => "#" + id)) : null),
                item.Status == "blocked" ? "Danger" : item.WaitingFor.Count > 0 ? "Muted" : "Accent", Status(item.Status)));
        List(board, T("最近の動き", "Recent activity"), data.Activity, T("記録はまだありません。", "Nothing recorded yet."), (panel, item) =>
            Line(panel, item.Developer + " · " + Happened(item.Action), Join(item.Title, Ago(item.At))));

        List(rightBoard, "Pull Request", data.PullRequests, T("開いている PR はありません。", "No open pull requests."), (panel, item) => GitHubLine(panel, item, "PR"));
        List(rightBoard, "Issue", data.Issues, T("開いている Issue はありません。", "No open issues."), (panel, item) => GitHubLine(panel, item, "Issue"));
        List(rightBoard, "CI", data.Builds, T("実行結果はありません。", "No builds."), (panel, item) =>
        {
            var (mark, label) = BuildLabel(item);
            Line(panel, item.Name, Join(item.Ref, Ago(item.Updated)), mark, label, item.Url);
        }, 5);
        List(rightBoard, T("引き継ぎ", "Handoffs"), data.Handoffs, T("引き継ぎはまだありません。", "No handoffs yet."), (panel, item) =>
            Line(panel, item.Summary, Join("#" + item.Id, item.Author, T("作業 #", "Work #") + item.Work, Ago(item.Created))), 3);
        var server = Details(rightBoard, T("接続先の melo", "Connected melo"));
        server.Children.Add(Text(data.Server.Version is { } version ? "melo " + version + T($" · データ形式 {data.Server.Schema}", $" · schema {data.Server.Schema}")
            : T("0.1.0-alpha.4 以前の melo です。更新すると、セッション、タスク、重なりも表示されます。", "This melo is 0.1.0-alpha.4 or older. Update it to see sessions, tasks and overlaps."), muted: true));
    }

    private void Numbers(Panel parent, DashboardData data)
    {
        var grid = new UniformGrid { Columns = PageContent.ActualWidth is > 0 and < 560 ? 2 : 4 };
        grid.SizeChanged += (_, size) => { if (size.WidthChanged) grid.Columns = size.NewSize.Width < 520 ? 2 : 4; };
        parent.Children.Add(new Border { Background = Paint("Panel"), BorderBrush = Paint("Line"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(9),
            Padding = new Thickness(15, 10, 15, 11), Margin = new Thickness(0, 0, 0, 9), Child = grid });
        void Number(string name, string value, string brush = "Ink")
        {
            var cell = new StackPanel { Margin = new Thickness(0, 3, 10, 3) };
            cell.Children.Add(Text(name, 12, muted: true));
            var amount = Text(value, 20);
            amount.Foreground = Paint(brush);
            cell.Children.Add(amount);
            grid.Children.Add(cell);
        }
        var live = data.Sessions.Items.Count(item => item.State is "active" or "idle" or "blocked");
        var known = data.Sessions.State == SectionState.Ready;
        Number(T("オンライン", "Online"), known ? data.Members.Count(item => item.Online) + " / " + data.Members.Count : "—");
        Number(T("AI セッション", "AI sessions"), known ? live.ToString(Culture) : "—");
        Number(T("変更の重なり", "Overlaps"), data.Conflicts.State == SectionState.Ready ? data.Conflicts.Items.Count.ToString(Culture) : "—",
            data.Conflicts.Items.Any(item => item.Severity == "critical") ? "Danger" : data.Conflicts.Items.Count > 0 ? "Warn" : "Ink");
        var build = data.Builds.Items.FirstOrDefault();
        var (mark, label) = build is null ? ("Ink", "—") : BuildLabel(build);
        Number(T("最新の CI", "Latest CI"), label, mark);
    }

    private void ConflictCard(Panel parent, DashboardData data)
    {
        if (data.Conflicts.State != SectionState.Ready || data.Conflicts.Items.Count == 0) return;
        var card = Card(parent, T("変更の重なり", "Overlapping changes"), T("マージで衝突する可能性がある組です。担当者同士で順番や分担を確認してください。", "These pairs may conflict when merged. Agree on order or ownership with the other developer."));
        foreach (var item in data.Conflicts.Items.Take(6))
            Line(card, item.First + "  ↔  " + item.Second, Join(string.Join(T("、", ", "), item.Kinds.Select(Kind)), string.Join(T("、", ", "), item.Files) +
                (item.FilesTotal > item.Files.Count ? T($" ほか {item.FilesTotal - item.Files.Count} 件", $" and {item.FilesTotal - item.Files.Count} more") : "")),
                item.Severity == "critical" ? "Danger" : "Warn", item.Severity == "critical" ? T("重大", "Critical") : T("注意", "Warning"));
        if (data.Conflicts.Items.Count > 6) card.Children.Add(Text(T($"ほか {data.Conflicts.Items.Count - 6} 組", $"{data.Conflicts.Items.Count - 6} more pairs"), 12, muted: true));
    }

    private void RequestCard(Panel parent, DashboardData data)
    {
        if (data.Requests.State != SectionState.Ready || data.Requests.Items.Count == 0) return;
        var card = Card(parent, T("あなたへの依頼", "Requests for you"), T("返答は Codex か Claude Code に「melo の依頼を確認して」と伝えると行えます。", "To answer, ask Codex or Claude Code to check your melo requests."));
        foreach (var item in data.Requests.Items.Take(5))
            Line(card, item.Body.Length > 160 ? item.Body[..160] + "…" : item.Body, Join(item.From, item.Task is { } task ? T("タスク #", "Task #") + task : null, Ago(item.Created)),
                "Accent", RequestKind(item.Kind));
    }

    private void GitHubLine(Panel panel, TeamIssue item, string kind) => Line(panel, "#" + item.Number + " " + item.Title, Join(string.Join(", ", item.People), Ago(item.Updated)),
        item.Waiting ? "Warn" : "Muted", item.Draft ? T("下書き", "Draft") : item.Waiting ? T("レビュー待ち", "Review requested") : null, item.Url, kind);

    private void List<TItem>(Panel parent, string title, Section<TItem> section, string empty, Action<Panel, TItem> row, int limit = 8)
    {
        var card = Card(parent, title);
        if (section.State == SectionState.Unsupported) { card.Children.Add(Text(T("サーバーの melo を更新すると表示されます。", "Available after the melo server is updated."), muted: true)); return; }
        if (section.State == SectionState.Failed) { card.Children.Add(Text(T("この項目だけ取得できませんでした。更新で再試行できます。", "Only this part failed to load. Refresh to try again."), muted: true)); return; }
        if (section.Stale)
            card.Children.Add(Text(section.FetchedAt is { } time ? T("GitHub に接続できないため、", "GitHub is unreachable. Showing data from ") + Ago(time) + T("の情報です。", ".")
                : T("GitHub から取得できませんでした。", "GitHub could not be reached."), 12, muted: true));
        else if (section.Items.Count == 0) card.Children.Add(Text(empty, muted: true));
        foreach (var item in section.Items.Take(limit)) row(card, item);
        if (section.Items.Count > limit) card.Children.Add(Text(T($"ほか {section.Items.Count - limit} 件", $"{section.Items.Count - limit} more"), 12, muted: true));
    }

    /// <summary>One entry. Its state is written out, so the color of the mark never carries meaning alone.</summary>
    private void Line(Panel parent, string title, string details, string? mark = null, string? state = null, string? url = null, string? kind = null)
    {
        var row = new StackPanel { Margin = new Thickness(0, 7, 0, 3) };
        var top = new DockPanel();
        if (state is not null)
        {
            var label = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(10, 1, 0, 0) };
            label.Children.Add(new Ellipse { Width = 7, Height = 7, Fill = Paint(mark ?? "Muted"), Margin = new Thickness(0, 1, 5, 0), VerticalAlignment = VerticalAlignment.Center });
            label.Children.Add(Text(state, 12));
            DockPanel.SetDock(label, Dock.Right);
            top.Children.Add(label);
        }
        if (url is not null && GitHubLink(url) is { } link)
        {
            var open = new Button { Content = title, Style = (Style)FindResource("LinkButton") };
            AutomationProperties.SetName(open, (kind is null ? "" : kind + " ") + title + T(" を GitHub で開く", ", open on GitHub"));
            open.Click += (_, _) => Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true })?.Dispose();
            top.Children.Add(open);
        }
        else top.Children.Add(Text(title, 13.5));
        row.Children.Add(top);
        if (details.Length > 0)
        {
            var more = Text(details, 12, muted: true);
            more.LineHeight = 18;
            row.Children.Add(more);
        }
        parent.Children.Add(row);
    }

    /// <summary>Addresses come from a server, so only ordinary GitHub pages are opened.</summary>
    internal static Uri? GitHubLink(string url) => Uri.TryCreate(url, UriKind.Absolute, out var link) && link is { Scheme: "https", Host: "github.com", IsDefaultPort: true, UserInfo: "" } ? link : null;

    private void MemorySearch(Panel parent, Workspace workspace, string project)
    {
        var card = Card(parent, T("共有メモリを検索", "Search shared memory"));
        var query = Input(card, T("検索する言葉（3文字以上）", "Words to find (3 characters or more)"));
        query.MaxLength = 128;
        var actions = Actions(card);
        var results = new StackPanel();
        card.Children.Add(results);
        async void Find()
        {
            var words = query.Text.Trim();
            if (words.Length < 3) { results.Children.Clear(); results.Children.Add(Text(T("3文字以上入力してください。", "Enter at least 3 characters."), muted: true)); return; }
            actions.IsEnabled = false;
            results.Children.Clear();
            results.Children.Add(Text(T("検索中…", "Searching…"), muted: true));
            var found = await Reading(route => Dashboard.Search(route, project, words, new CancellationTokenSource(TimeSpan.FromSeconds(30)).Token));
            actions.IsEnabled = true;
            results.Children.Clear();
            if (found.Error is { } code) { results.Children.Add(Text(Describe(code), muted: true)); return; }
            if (found.Value is not { Count: > 0 } hits) { results.Children.Add(Text(T("一致する記録はありません。", "No matching entries."), muted: true)); return; }
            foreach (var hit in hits.Take(10))
            {
                Line(results, hit.Title, Join(Category(hit.Category), hit.Summary, Ago(hit.Updated)), hit.Certainty == "disputed" ? "Warn" : hit.Certainty == "verified" ? "Good" : "Muted",
                    hit.Certainty switch { "verified" => T("確認済み", "Verified"), "disputed" => T("要確認", "Disputed"), _ => T("未確認", "Unverified") });
                var full = new Expander { Header = T("全文", "Full text"), Margin = new Thickness(0, 0, 0, 4) };
                AutomationProperties.SetName(full, hit.Title + T(" の全文", ", full text"));
                var body = Text(T("読み込み中…", "Loading…"), 13, muted: true);
                full.Content = body;
                var opened = false;
                full.Expanded += async (_, _) =>
                {
                    if (opened) return;
                    opened = true;
                    var text = await Reading(route => Dashboard.Memory(route, project, hit.Id, new CancellationTokenSource(TimeSpan.FromSeconds(30)).Token));
                    body.Text = text.Value ?? Describe(text.Error ?? "mcp_protocol");
                    if (text.Value is null) opened = false;
                };
                results.Children.Add(full);
            }
        }
        Button(actions, T("検索", "Search"), Find);
        query.KeyDown += (_, key) => { if (key.Key == Key.Enter && actions.IsEnabled) { key.Handled = true; Find(); } };

        async Task<(TValue? Value, string? Error)> Reading<TValue>(Func<Route, Task<TValue>> read) where TValue : class
        {
            try
            {
                var route = ssh.RouteFor(workspace);
                return (await Task.Run(() => read(route)), null);
            }
            catch (SetupException error) { return (null, error.Code); }
            catch (MeloToolException error) { return (null, error.Code == "not_available" ? "project_denied" : "mcp_protocol"); }
            catch (OperationCanceledException) { return (null, "mcp_timeout"); }
            catch (Exception error) when (error is IOException or System.ComponentModel.Win32Exception or InvalidOperationException or KeyNotFoundException) { return (null, "mcp_protocol"); }
        }
    }

    private CultureInfo Culture => CultureInfo.GetCultureInfo(japanese ? "ja-JP" : "en-US");
    private static string Join(params string?[] parts) => string.Join(" · ", parts.Where(part => !string.IsNullOrWhiteSpace(part)));

    private string Ago(DateTimeOffset time)
    {
        var passed = DateTimeOffset.UtcNow - time;
        return passed.TotalMinutes < 1 ? T("たった今", "just now") : passed.TotalHours < 1 ? T($"{(int)passed.TotalMinutes}分前", $"{(int)passed.TotalMinutes} min ago")
            : passed.TotalDays < 1 ? T($"{(int)passed.TotalHours}時間前", $"{(int)passed.TotalHours} h ago") : time.ToLocalTime().ToString(T("M月d日 H:mm", "MMM d, HH:mm"), Culture);
    }

    private (string, string) SessionLabel(TeamSession item) => item.State switch {
        "blocked" => ("Danger", T("停止中", "Blocked")),
        "active" => ("Good", item.Busy ? T("AI が作業中", "AI working") : T("作業中", "Active")),
        "idle" => ("Muted", T("待機", "Idle")),
        "completed" => ("Muted", T("完了", "Completed")),
        _ => ("Muted", T("接続なし", "Not connected"))
    };

    private (string, string) BuildLabel(TeamBuild item) => item.Status != "completed" ? ("Warn", T("実行中", "Running")) : item.Conclusion switch {
        "success" => ("Good", T("成功", "Passed")),
        "failure" or "timed_out" or "startup_failure" => ("Danger", T("失敗", "Failed")),
        // A skipped run proved nothing, so it must not look like a pass.
        "skipped" => ("Muted", T("スキップ", "Skipped")),
        "cancelled" => ("Muted", T("取り消し", "Cancelled")),
        _ => ("Warn", T("要確認", "Check"))
    };

    private string Outcome(string? outcome) => outcome switch { "passed" => T("成功", "passed"), "failed" => T("失敗", "failed"), _ => T("結果不明", "unknown") };

    private string Status(string status) => status switch {
        "active" or "in_progress" => T("進行中", "In progress"), "blocked" => T("停止中", "Blocked"), "review" or "review_requested" => T("レビュー待ち", "In review"),
        "paused" => T("一時停止", "Paused"), "open" => T("未着手", "Open"), "done" or "finished" => T("完了", "Done"), "cancelled" => T("中止", "Cancelled"), _ => status
    };

    private string Priority(string priority) => priority switch { "urgent" => T("最優先", "Urgent"), "high" => T("優先度 高", "High priority"), "low" => T("優先度 低", "Low priority"), _ => "" };
    private string RequestKind(string kind) => kind switch { "question" => T("質問", "Question"), "review" => T("レビュー", "Review"), "handover" => T("引き渡し", "Handover"), _ => T("作業", "Action") };

    private string Kind(string kind) => kind switch {
        "issue" => T("同じ Issue", "same issue"), "branch" => T("同じブランチ", "same branch"), "lines" => T("同じ行", "same lines"), "symbol" => T("同じ関数・クラス", "same declaration"),
        "same_file" => T("同じファイル", "same file"), "both_added" => T("同名ファイルの追加", "same new file"), "deleted_and_changed" => T("片方が削除", "deleted on one side"),
        "dependencies" => T("依存関係", "dependencies"), "migration" => T("DB の移行", "migrations"), "shared_config" => T("共有設定", "shared settings"), _ => kind
    };

    private string Category(string category) => category switch {
        "specification" => T("仕様", "Specification"), "design_policy" => T("設計方針", "Design policy"), "design_decision" => T("設計判断", "Design decision"),
        "session_summary" => T("作業の要約", "Session summary"), "known_issue" => T("既知の問題", "Known issue"), "checkpoint" => T("節目", "Checkpoint"),
        "open_item" => T("未解決", "Open item"), "github_context" => "GitHub", _ => category
    };

    private string Happened(string action) => action switch {
        "start" => T("作業を開始", "started work"), "progress" => T("進捗を報告", "reported progress"), "block" => T("停止要因を報告", "reported a blocker"), "review" => T("レビューを依頼", "asked for review"),
        "pause" => T("作業を一時停止", "paused work"), "finish" => T("作業を終了", "finished work"), "handoff" => T("引き継ぎを保存", "saved a handoff"), "memory-save" => T("メモリを追加", "added to memory"),
        "memory-revise" => T("メモリを更新", "revised memory"), "memory-archive" => T("メモリを保管", "archived memory"), "memory-verify" => T("メモリを照合", "checked memory"),
        "memory-link" => T("メモリを関連付け", "linked memory"), "task-create" => T("タスクを作成", "created a task"), "task-update" => T("タスクを更新", "updated a task"),
        "session-running" => T("セッションを再開または開始", "session running"), "session-blocked" => T("セッションが停止中", "session blocked"), "session-completed" => T("セッションが完了", "session completed"),
        "session-closed" => T("セッションを終了", "session closed"), _ => action
    };
}
