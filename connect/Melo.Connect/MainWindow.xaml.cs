using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Interop;
using System.Diagnostics;
using Melo.Connect.Core;
using Microsoft.Win32;

namespace Melo.Connect;

public partial class MainWindow : Window
{
    private readonly WorkspaceStore store = new(Environment.GetEnvironmentVariable("MELO_CONNECT_DATA_DIR")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "melo-connect"));
    private readonly SshSetup ssh;
    private readonly AiClients clients;
    private IReadOnlyList<Workspace> workspaces = [];
    private Workspace? selected;
    private ConnectionReport? connection;
    private string tailscale = "unchecked";
    private string page = "home";
    private bool japanese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ja";
    private bool light;
    private bool busy;
    private bool corrupt;
    private string? lastCode;
    private readonly Dictionary<AiClient, Registration> registrations = [];
    private string Preferences => Path.Combine(store.Root, "preferences.json");

    public MainWindow(string? invitationPath = null)
    {
        InitializeComponent();
        ssh = new(store);
        clients = new(store, ssh);
        LoadPreferences();
        LoadWorkspaces();
        Theme();
        VersionText.Text = "v" + MeloClient.ClientVersion;
        SystemParameters.StaticPropertyChanged += ContrastChanged;
        Closed += (_, _) => SystemParameters.StaticPropertyChanged -= ContrastChanged;
        StartDashboard();
        SourceInitialized += (_, _) => UpdateTitleBar();
        Show("home");
        DragOver += InvitationDragOver;
        Drop += InvitationDrop;
        if (invitationPath is not null) Loaded += (_, _) => OpenInvitation(invitationPath);
        Closing += (_, args) =>
        {
            if (!busy) return;
            args.Cancel = true;
            SetStatus(T("処理が終わってから閉じてください。", "Close the app after the current step finishes."));
        };
    }

    private string T(string ja, string en) => japanese ? ja : en;
    private Brush Paint(string name) => (Brush)FindResource(name + "Brush");

    private void LoadPreferences()
    {
        try
        {
            if (!File.Exists(Preferences)) return;
            var data = JsonSerializer.Deserialize<PreferencesData>(File.ReadAllText(Preferences), WorkspaceStore.Json);
            if (data is not null) { japanese = data.Japanese; light = data.Light; }
        }
        catch (Exception error) when (error is IOException or JsonException) { }
    }

    private record PreferencesData(bool Japanese, bool Light);

    private void SavePreferences()
    {
        Directory.CreateDirectory(store.Root);
        WorkspaceStore.AtomicWrite(Preferences, JsonSerializer.Serialize(new PreferencesData(japanese, light), WorkspaceStore.Json));
    }

    private void LoadWorkspaces(Guid? prefer = null)
    {
        try
        {
            workspaces = store.Load();
            selected = workspaces.FirstOrDefault(item => item.Id == prefer) ?? workspaces.FirstOrDefault();
            corrupt = false;
        }
        catch (SetupException error) { corrupt = true; lastCode = error.Code; }
    }

    private void Select(Workspace workspace)
    {
        selected = workspace;
        connection = null;
        registrations.Clear();
    }

    private void Theme()
    {
        var colors = light
            ? new[] { "#F6F4FA", "#EEEBF5", "#FFFFFF", "#FAF8FE", "#D8D0E5", "#221D35", "#5E5870", "#60468F", "#D9C8FF", "#251B38", "#E8DEF7", "#276B59", "#825000", "#B3263A" }
            : new[] { "#111422", "#151829", "#1A1E31", "#131628", "#30344C", "#F3EFFA", "#B0ACC5", "#C8B5FB", "#D4C3FF", "#231A39", "#302A49", "#89D3BA", "#F2C27B", "#FF9FA8" };
        var names = new[] { "Canvas", "Sidebar", "Panel", "Field", "Line", "Ink", "Muted", "Accent", "AccentFill", "OnAccent", "Highlight", "Good", "Warn", "Danger" };
        // In a Windows contrast theme, every color comes from the user's own palette.
        var contrast = SystemParameters.HighContrast ? new[] { SystemColors.WindowColor, SystemColors.WindowColor, SystemColors.WindowColor, SystemColors.WindowColor,
            SystemColors.WindowTextColor, SystemColors.WindowTextColor, SystemColors.WindowTextColor, SystemColors.HotTrackColor, SystemColors.HighlightColor, SystemColors.HighlightTextColor,
            SystemColors.WindowColor, SystemColors.WindowTextColor, SystemColors.WindowTextColor, SystemColors.WindowTextColor } : null;
        for (var index = 0; index < names.Length; index++)
            Application.Current.Resources[names[index] + "Brush"] = new SolidColorBrush(contrast?[index] ?? (Color)ColorConverter.ConvertFromString(colors[index]));
        UpdateTitleBar();
    }

    private void ContrastChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs change)
    {
        if (change.PropertyName != nameof(SystemParameters.HighContrast)) return;
        Theme();
        if (!busy) Show(page);
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint window, int attribute, ref int value, int size);

    private void UpdateTitleBar()
    {
        var handle = new WindowInteropHelper(this).Handle;
        if (handle == 0 || SystemParameters.HighContrast || !OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        var dark = light ? 0 : 1;
        _ = DwmSetWindowAttribute(handle, 20, ref dark, sizeof(int));
    }

    private void Show(string destination)
    {
        if (destination == "home" && selected is null) destination = "welcome";
        page = destination;
        var setup = destination is "welcome" or "join" or "existing" or "administrator";
        Sidebar.Visibility = setup || selected is null ? Visibility.Collapsed : Visibility.Visible;
        SidebarColumn.Width = new GridLength(Sidebar.Visibility == Visibility.Visible ? 174 : 0);
        PageContent.MaxWidth = setup ? 600 : destination == "dashboard" ? 1180 : 760;
        Navigation.Children.Clear();
        foreach (var row in new[] {
            ("home", "ホーム", "Home", "M2,8 L9,2 L16,8 L16,16 L2,16 Z"),
            ("dashboard", "チームの状況", "Overview", "M2,16 V9 M7,16 V3 M12,16 V11 M17,16 V6"),
            ("workspaces", "チーム", "Team", "M2,2 H8 V8 H2 Z M10,2 H16 V8 H10 Z M2,10 H8 V16 H2 Z M10,10 H16 V16 H10 Z"),
            ("ai", "AI 連携", "AI clients", "M9,1 L17,9 L9,17 L1,9 Z M9,5 L5,9 L9,13 L13,9 Z"),
            ("sharing", "作業の共有", "Sharing", "M9,11 V2 M5,6 L9,2 L13,6 M2,10 V16 H16 V10"),
            ("settings", "設定", "Settings", "M2,4 H16 M2,9 H16 M2,14 H16 M6,2 V6 M12,7 V11 M8,12 V16")
        })
        {
            var label = new StackPanel { Orientation = Orientation.Horizontal };
            label.Children.Add(new System.Windows.Shapes.Path { Data = Geometry.Parse(row.Item4), Stroke = Paint("Accent"),
                StrokeThickness = 1.35, Width = 15, Height = 15, Stretch = Stretch.Uniform, Margin = new Thickness(0, 0, 9, 0) });
            label.Children.Add(Text(T(row.Item2, row.Item3), 13));
            var button = new Button { Content = label, Tag = "vector", Style = (Style)FindResource("NavButton") };
            AutomationProperties.SetName(button, T(row.Item2, row.Item3));
            if (page == row.Item1) { button.Background = Paint("Highlight"); button.Foreground = Paint("Accent"); }
            button.Click += (_, _) => Show(row.Item1);
            Navigation.Children.Add(button);
        }
        SidebarWorkspace.Text = selected?.Profile.Name ?? T("ワークスペース未選択", "No workspace selected");
        PageContent.Children.Clear();
        Scroller.ScrollToTop();
        SetStatus(lastCode is null ? T("準備完了", "Ready") : Describe(lastCode));
        switch (destination)
        {
            case "welcome": Welcome(); break;
            case "join": JoinWizard(); break;
            case "existing": Existing(); break;
            case "administrator": Administrator(); break;
            case "dashboard": Team(); break;
            case "sharing": Sharing(); break;
            case "workspaces": Workspaces(); break;
            case "ai": Ai(); break;
            case "diagnostics": Diagnostics(); break;
            case "settings": Settings(); break;
            default: Home(); break;
        }
    }

    private void SetStatus(string message) => StatusText.Text = message;

    private async void Run(Func<Task> task)
    {
        if (busy) return;
        busy = true;
        PageContent.IsEnabled = Navigation.IsEnabled = false;
        SetStatus(T("処理中…", "Working…"));
        try { lastCode = null; await task(); }
        catch (SetupException error) { lastCode = error.Code; }
        catch (TimeoutException) { lastCode = "mcp_timeout"; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or
            System.ComponentModel.Win32Exception or ArgumentException or System.Runtime.InteropServices.COMException)
        { lastCode = "operation_failed"; }
        finally
        {
            busy = false;
            PageContent.IsEnabled = Navigation.IsEnabled = true;
            SetStatus(lastCode is null ? T("準備完了", "Ready") : Describe(lastCode));
        }
    }

    private TextBlock Text(string content, double size = 14, bool muted = false)
    {
        var text = new TextBlock { Text = content, FontSize = size };
        if (muted) text.Style = (Style)FindResource("MutedText");
        else if (size >= 16) text.FontWeight = FontWeights.SemiBold;
        return text;
    }

    private void Heading(string title, string summary)
    {
        var heading = Text(title, 24);
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level1);
        PageContent.Children.Add(heading);
        var description = Text(summary, muted: true);
        description.Margin = new Thickness(0, 6, 0, 15);
        PageContent.Children.Add(description);
    }

    private StackPanel Card(Panel parent, string title, string? details = null, bool highlight = false)
    {
        var card = new StackPanel();
        var border = new Border {
            Background = Paint(highlight ? "Highlight" : "Panel"), BorderBrush = Paint("Line"), BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(9), Margin = new Thickness(0, 0, 0, 9), Padding = new Thickness(15, 12, 15, 12), Child = card
        };
        parent.Children.Add(border);
        var heading = Text(title, 17);
        AutomationProperties.SetHeadingLevel(heading, AutomationHeadingLevel.Level2);
        card.Children.Add(heading);
        if (details is not null)
        {
            var description = Text(details, muted: true);
            description.Margin = new Thickness(0, 5, 0, 8);
            card.Children.Add(description);
        }
        return card;
    }

    private void Button(Panel parent, string title, Action action, bool primary = false)
    {
        var button = new Button { Content = title, HorizontalAlignment = HorizontalAlignment.Left };
        if (primary) button.Style = (Style)FindResource("PrimaryButton");
        button.Click += (_, _) => action();
        parent.Children.Add(button);
    }

    private static WrapPanel Actions(Panel parent)
    {
        var bar = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
        parent.Children.Add(bar);
        return bar;
    }

    private TextBox Input(Panel parent, string title, string? value = null)
    {
        var box = new TextBox { Text = value ?? "" };
        Row(parent, title, box);
        return box;
    }

    private void Row(Panel parent, string title, Control field)
    {
        var label = Text(title, 12, muted: true);
        label.Margin = new Thickness(0, 8, 0, 4);
        parent.Children.Add(label);
        AutomationProperties.SetName(field, title);
        parent.Children.Add(field);
    }

    private void Home()
    {
        Heading(T("ホーム", "Home"), T("共同開発の接続をひとつの場所で管理します。", "Manage your team connections from one place."));
        if (selected is not { } workspace) return;
        var hero = Card(PageContent, workspace.Profile.Name,
            T("接続ユーザー · ", "Connection account · ") + workspace.Profile.User, true);
        var actions = Actions(hero);
        Button(actions, T("チームの状況を見る", "Open team overview"), () => Show("dashboard"), true);
        Button(actions, T("接続を確認", "Verify connection"), () => CheckConnection("home"));
        Button(actions, T("接続診断", "Connection diagnostics"), () => Show("diagnostics"));
        var cards = new System.Windows.Controls.Primitives.UniformGrid { Columns = 2, Margin = new Thickness(0, 3, 0, 0) };
        PageContent.Children.Add(cards);
        var left = new StackPanel { Margin = new Thickness(0, 0, 7, 0) };
        var right = new StackPanel { Margin = new Thickness(7, 0, 0, 0) };
        cards.Children.Add(left); cards.Children.Add(right);
        Card(left, T("サーバー接続", "Server connection"), connection == null ? T("このセッションでは未確認", "Not checked this session") : Describe(connection.Code));
        var registered = registrations.Where(entry => entry.Value == Registration.Registered).Select(entry => ClientName(entry.Key));
        Card(right, T("接続先を登録済みの AI", "Registered AI clients"), registrations.Count == 0 ? T("未確認", "Not checked")
            : registered.Any() ? string.Join(" · ", registered) : T("登録なし", "None registered"));
        if (connection is null && workspace.Profile.Project is { } pendingProject)
            Card(PageContent, T("案内されたプロジェクト", "Expected project"), pendingProject);
        ShowProjects(PageContent);
        if (corrupt)
            Button(PageContent, T("ワークスペース設定を復元", "Restore workspace settings"), () => Show("settings"));
    }

    private void Existing()
    {
        Heading(T("既存サーバーへ接続", "Connect to an existing server"),
            T("登録済みのアカウントに使います。接続案内は信頼できる管理者から受け取り、ホスト鍵の指紋を別経路で確認してください。",
                "Use this for a provisioned account. Get the connection details from a trusted administrator and verify the host fingerprint separately."));
        if (corrupt) { Card(PageContent, Describe("settings_corrupt")); return; }
        var profile = Card(PageContent, T("管理者からの接続案内", "Connection profile from your administrator"));
        var actions = Actions(profile);
        var manual = Details(profile, T("詳細設定 · 接続先を手動で入力", "Advanced · Enter connection details manually"));
        var fields = new System.Windows.Controls.Primitives.UniformGrid { Columns = 2, Margin = new Thickness(0, 1, -12, 7) };
        manual.Children.Add(fields);
        TextBox Field(string name, string? value = null) {
            var column = new StackPanel { Margin = new Thickness(0, 0, 12, 3) };
            fields.Children.Add(column);
            return Input(column, name, value);
        }
        var name = Field(T("ワークスペース名", "Workspace name"));
        var server = Field(T("サーバー名または IP", "Server name or IP"));
        var port = Field(T("SSH ポート", "SSH port"), "22");
        var user = Field(T("専用 SSH 利用者名", "Dedicated SSH account"));
        var fingerprint = Field(T("ホスト鍵指紋（SHA256）", "Host key fingerprint (SHA256)"));
        var project = Field(T("プロジェクト ID（任意）", "Project ID (optional)"));
        var profileStatus = Text(T("接続案内が未選択です", "No profile selected"), muted: true);
        Button(actions, T("接続案内 JSON を読み込む", "Load profile JSON"), () => Run(async () =>
        {
            var dialog = new OpenFileDialog { Filter = "melo profile (*.json)|*.json" };
            if (dialog.ShowDialog(this) != true) return;
            if (new FileInfo(dialog.FileName).Length > 16 * 1024) throw new SetupException("profile_invalid");
            var input = JsonSerializer.Deserialize<InvitationProfile>(await File.ReadAllTextAsync(dialog.FileName), WorkspaceStore.Json)?.Validate()
                ?? throw new SetupException("profile_invalid");
            name.Text = input.Name; server.Text = input.Server; port.Text = input.Port.ToString(CultureInfo.InvariantCulture);
            user.Text = input.User; fingerprint.Text = input.Fingerprint; project.Text = input.Project ?? "";
            name.Tag = input.InvitationExpiresAt;
            profileStatus.Text = input.Name;
        }));
        profile.Children.Add(profileStatus);
        var trusted = new CheckBox { Foreground = Paint("Ink"), Margin = new Thickness(0, 8, 0, 8),
            Content = T("管理者とホスト鍵の指紋を照合しました", "I verified the host fingerprint with the administrator") };
        profile.Children.Add(trusted);
        Button(Actions(profile), T("接続設定を続ける", "Continue setup"), () => Run(() =>
        {
            if (trusted.IsChecked != true) throw new SetupException("confirm_host_fingerprint");
            if (!int.TryParse(port.Text, out var number)) throw new SetupException("profile_invalid");
            var details = new InvitationProfile(name.Text.Trim(), server.Text.Trim(), number, user.Text.Trim(),
                fingerprint.Text.Trim(), string.IsNullOrWhiteSpace(project.Text) ? null : project.Text.Trim())
                { InvitationExpiresAt = name.Tag as DateTimeOffset? };
            StartSetup(details, null);
            return Task.CompletedTask;
        }), true);
        SetupBack();
    }

    private void Workspaces()
    {
        Heading(T("チーム", "Team"), T("参加しているチームを切り替えたり、新しい招待を開いたりできます。",
            "Switch between teams or open a new invitation."));
        var controls = Actions(PageContent);
        Button(controls, T("チームに参加する", "Join a team"), BeginInvitation, true);
        Button(controls, T("既存サーバーへ接続", "Connect to an existing server"), () => Show("existing"));
        Button(controls, T("管理者の操作", "Administrator tasks"), () => Show("administrator"));
        foreach (var item in workspaces)
        {
            var tile = Card(PageContent, item.Profile.Name, item.Profile.Project ?? item.Profile.User, item.Id == selected?.Id);
            if (item.Id != selected?.Id) Button(Actions(tile), T("選択", "Select"), () => { Select(item); Show("workspaces"); });
        }
        if (selected is not { } workspace || corrupt) return;
        var key = Details(PageContent, T("接続設定の詳細", "Advanced connection settings"));
        key.Children.Add(Text(workspace.Profile.Server + ":" + workspace.Profile.Port, muted: true));
        key.Children.Add(Text(
            workspace.Identity is null ? T("専用鍵を作るか、既存の鍵を選んでください。", "Generate a dedicated key or select an existing one.")
                : Path.GetFileName(workspace.Identity), muted: true));
        var keyActions = Actions(key);
        Button(keyActions, T("専用鍵を作成", "Generate key"), () => Run(async () =>
        {
            var result = await ssh.GenerateKey(workspace);
            LoadWorkspaces(result.Id); Select(result); Show("workspaces");
        }), workspace.Identity is null);
        Button(keyActions, T("既存の鍵を選ぶ", "Select existing key"), () =>
        {
            var dialog = new OpenFileDialog();
            if (dialog.ShowDialog(this) != true) return;
            Run(() =>
            {
                var result = ssh.SelectKey(workspace, dialog.FileName);
                LoadWorkspaces(result.Id); Select(result); Show("workspaces"); return Task.CompletedTask;
            });
        });
        if (workspace.Identity is not null)
            Button(keyActions, T("公開鍵をコピー", "Copy public key"), () => Run(() =>
            {
                Clipboard.SetText(SshSetup.PublicKey(workspace)); lastCode = "copied"; return Task.CompletedTask;
            }));
        var join = Details(PageContent, T("旧形式の招待コードで申請", "Apply with a legacy invitation code"));
        join.Children.Add(Text(
            T("招待コードを入力して申請をコピーし、Discord の /invite request の submission に貼り付けます。承認とサーバー設定が済んだら接続を確認してください。",
                "Copy your application and paste it into the submission field of /invite request in Discord. Verify the connection after approval and server setup."), muted: true));
        var code = new PasswordBox();
        Row(join, T("招待コード", "Invitation code"), code);
        var joinActions = Actions(join);
        Button(joinActions, T("参加申請をコピー", "Copy application"), () => Run(() =>
        {
            Clipboard.SetText(SshSetup.Submission(workspace, code.Password));
            code.Clear();
            lastCode = "copied";
            return Task.CompletedTask;
        }));
        Button(joinActions, T("接続を確認", "Verify connection"), () => CheckConnection("diagnostics"), true);
    }

    private void ShowProjects(Panel parent)
    {
        if (connection?.Projects is not { Length: > 0 } projects) return;
        var group = Card(parent, T("利用可能なプロジェクト", "Accessible projects"));
        foreach (var project in projects) group.Children.Add(Text(project.Name + "  ·  " + project.Id, muted: true));
    }

    private void CheckConnection(string destination)
    {
        if (selected is not { } workspace) { Show("join"); return; }
        Run(async () =>
        {
            tailscale = await ssh.Tailscale();
            try { await ssh.VerifyAndConfigure(workspace); connection = await ssh.Probe(workspace); }
            catch (SetupException error) { connection = new(error.Code, []); }
            if (connection.Code == "connected") await DetectClients(workspace);
            Show(destination);
            lastCode = connection.Code;
        });
    }

    private void Ai()
    {
        Heading(T("AI 連携", "AI clients"), T("ローカルの Codex CLI・Claude Code に、このワークスペースを登録します。",
            "Register this workspace with your local Codex CLI or Claude Code."));
        if (selected is not { } workspace) { Button(PageContent, T("ワークスペースを追加", "Add workspace"), () => Show("join"), true); return; }
        foreach (var client in Enum.GetValues<AiClient>())
        {
            var label = ClientName(client);
            var status = registrations.TryGetValue(client, out var registered) ? RegistrationLabel(registered) : T("登録状況を確認してください", "Check registration status");
            var tile = Card(PageContent, label, status);
            var actions = Actions(tile);
            Button(actions, T("登録", "Register"), () => Configure(client, workspace, "register"), true);
            Button(actions, T("修復", "Repair"), () => Configure(client, workspace, "repair"));
            Button(actions, T("解除", "Remove"), () => Configure(client, workspace, "remove"));
        }
        Button(PageContent, T("登録状況を確認", "Check registrations"), () => Run(async () =>
        {
            foreach (var target in Enum.GetValues<AiClient>()) registrations[target] = await clients.Inspect(target, workspace);
            Show("ai");
        }));
    }

    private string RegistrationLabel(Registration state) => state switch {
        Registration.NotInstalled => T("未インストール", "Not installed"),
        Registration.Unregistered => T("未登録", "Not registered"),
        Registration.Registered => T("登録済み", "Registered"),
        Registration.NameTaken => T("同名の既存設定があります", "An existing entry has this name"),
        _ => Describe("client_corrupt")
    };

    private void Configure(AiClient client, Workspace workspace, string operation)
    {
        if (operation == "remove" && MessageBox.Show(this, T("このワークスペースの MCP 登録を解除しますか？",
                "Remove this workspace’s MCP registration?"), "melo Connect", MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
        Run(async () =>
        {
            await clients.Change(client, workspace, operation);
            registrations[client] = await clients.Inspect(client, workspace);
            Show("ai");
        });
    }

    private void Diagnostics()
    {
        Heading(T("接続診断", "Connection diagnostics"), T("SSH の到達性、サーバー認証、MCP の権限を順番に確認します。",
            "Check SSH reachability, server identity and MCP access."));
        Card(PageContent, T("接続の状態", "Connection status"), connection is null ? Describe("unchecked") : Describe(connection.Code));
        var technical = Details(PageContent, T("診断の詳細", "Technical details"));
        technical.Children.Add(Text("Tailscale · " + Describe(tailscale), muted: true));
        technical.Children.Add(Text("SSH / MCP · " + (connection?.Code ?? "unchecked"), muted: true));
        ShowProjects(PageContent);
        var actions = Actions(PageContent);
        Button(actions, T("接続を検査", "Run connection check"), () => CheckConnection("diagnostics"), true);
        Button(Actions(technical), T("診断ログを書き出す", "Export diagnostic log"), Export);
        var git = Card(PageContent, T("Git 作者情報", "Git identity"), T("対象リポジトリを選び、設定と最新コミットの関連付けを確認します。",
            "Select a repository to inspect its configuration and latest commit attribution."));
        Button(Actions(git), T("リポジトリを診断", "Inspect repository"), () => Run(async () =>
        {
            var dialog = new OpenFolderDialog();
            if (dialog.ShowDialog(this) != true) return;
            var result = await GitDiagnosis.Read(dialog.FolderName);
            Show("diagnostics");
            Card(PageContent, T("Git 設定の結果", "Git configuration"), string.Join("\n",
                "user.name  " + result.Name, "user.email  " + result.Email,
                T("環境変数の上書き", "Environment overrides") + "  " + string.Join(", ", result.Overrides),
                "GitHub author  " + (result.Author ?? T("未確認", "Unverified")),
                "GitHub committer  " + (result.Committer ?? T("未確認", "Unverified"))));
        }));
    }

    private void Export() => Run(async () =>
    {
        var dialog = new SaveFileDialog { FileName = "melo-connect-diagnostics.json", Filter = "JSON (*.json)|*.json" };
        if (dialog.ShowDialog(this) != true) return;
        var report = new { product = "melo Connect", version = MeloClient.ClientVersion, platform = "Windows",
            recordedAt = DateTimeOffset.UtcNow, tailscale, connection = connection?.Code ?? "unchecked",
            clients = registrations.ToDictionary(entry => entry.Key.ToString(), entry => entry.Value.ToString()), settings = corrupt ? "corrupt" : "ok" };
        await File.WriteAllTextAsync(dialog.FileName, JsonSerializer.Serialize(report, WorkspaceStore.Json));
    });

    private void Settings()
    {
        Heading(T("設定", "Settings"), T("このアプリで使用する表示と、保存済みの接続設定を管理します。",
            "Manage this app’s appearance and saved connection settings."));
        var appearance = Card(PageContent, T("外観", "Appearance"), light ? T("ライト", "Light") : T("ダーク", "Dark"));
        Button(Actions(appearance), light ? T("ダークに変更", "Switch to dark") : T("ライトに変更", "Switch to light"),
            () => Run(() => { light = !light; SavePreferences(); Theme(); Show("settings"); return Task.CompletedTask; }));
        var language = Card(PageContent, T("言語", "Language"), japanese ? "日本語" : "English");
        Button(Actions(language), japanese ? "Switch to English" : "日本語に変更",
            () => Run(() => { japanese = !japanese; SavePreferences(); Show("settings"); return Task.CompletedTask; }));
        var updates = Card(PageContent, T("更新", "Updates"), T("使用中の版 ", "Installed version ") + MeloClient.ClientVersion + "\n" +
            T("ボタンを押したときだけ GitHub の公開版を確認します。自動では更新しません。", "GitHub releases are checked only when you press the button. Nothing is installed automatically."));
        Button(Actions(updates), T("更新を確認", "Check for updates"), () => Run(async () =>
        {
            var release = await Updates.Newer(MeloClient.ClientVersion);
            Show("settings");
            lastCode = release is null ? "update_current" : "update_found";
            if (release is null) return;
            var found = Card(PageContent, T("新しい版 ", "New version ") + release.Version, T("ページで変更点と SHA-256 を確認し、ZIP を別のフォルダーに展開してください。設定と鍵はそのまま使えます。",
                "Read the changes and the SHA-256 on the release page, then extract the ZIP to a new folder. Your settings and keys stay in place."), true);
            Button(Actions(found), T("公開ページを開く", "Open release page"), () => Process.Start(new ProcessStartInfo(release.Page.AbsoluteUri) { UseShellExecute = true })?.Dispose(), true);
            found.BringIntoView();
        }));
        var invitations = Card(PageContent, T("招待ファイル", "Invitation files"),
            T("Windows にこのアプリを登録して、招待ファイルをダブルクリックで開けるようにします。", "Register this app to open invitation files from Windows."));
        Button(Actions(invitations), T("招待ファイルの関連付け", "Associate invitation files"), RegisterFileAssociation);
        var recovery = Card(PageContent, T("設定の復旧", "Configuration recovery"),
            T("直前のワークスペース設定を復元します。現在の設定の控えを保存します。",
                "Restore the previous workspace settings and keep a copy of the current file."));
        Button(Actions(recovery), T("前の設定を復元", "Restore previous settings"), () =>
        {
            if (MessageBox.Show(this, T("バックアップから復元しますか？", "Restore from the backup?"), "melo Connect",
                    MessageBoxButton.YesNo) != MessageBoxResult.Yes) return;
            Run(() => { store.Restore(); LoadWorkspaces(); connection = null; registrations.Clear(); Show("home"); return Task.CompletedTask; });
        });
    }

    private string Describe(string code) => code switch {
        "connected" => T("melo に接続し、プロジェクトを取得しました。", "Connected to melo and loaded projects."),
        "project_denied" => T("melo に接続しました。対象プロジェクトの認可を管理者に確認してください。",
            "Connected to melo. Ask your administrator to verify access to the requested project."),
        "server_unreachable" => T("サーバーに届きません。チームで指定されたネットワークに接続し、続く場合は管理者に接続許可を確認してください。",
            "The server is unreachable. Join the network your team uses, then ask your administrator to check access if it persists."),
        "ssh_auth_failed" => T("SSH 認証に失敗しました。専用ユーザー、鍵、管理者の承認、SSH agent を確認してください。",
            "SSH authentication failed. Check the account, key, approval and SSH agent."),
        "host_key_mismatch" => T("ホスト鍵が一致しません。管理者に指紋を再確認してください。",
            "The host key does not match. Reconfirm the expected fingerprint with your administrator."),
        "host_key_revoked" => T("このサーバーの鍵は失効済みです。管理者に新しい接続案内を依頼してください。",
            "This server key is revoked. Ask your administrator for an updated connection profile."),
        "melo_offline" => T("SSH の先で melo が応答しません。サービスの状態を管理者に確認してください。",
            "melo did not respond through SSH. Ask the administrator to check the service."),
        "ssh_not_ready" => T("サーバーに届きましたが、本人確認に使う鍵を取得できません。管理者に SSH の状態と接続案内を確認してください。",
            "The server is reachable, but its identity key could not be retrieved. Ask your administrator to check SSH and the connection profile."),
        "mcp_timeout" or "mcp_protocol" => T("melo が有効な応答を返しませんでした。", "melo did not return a valid MCP response."),
        "openssh_missing" => T("Windows の OpenSSH クライアントが見つかりません。", "OpenSSH Client was not found."),
        "tailscale_missing" => T("未インストールです。既存の LAN または許可された接続経路も使用できます。",
            "Tailscale is not installed. An approved LAN or SSH route can also be used."),
        "tailscale_offline" => T("Tailscale は未接続です。必要な場合はアプリでログインしてください。",
            "Tailscale is offline. Sign in to Tailscale if your server requires it."),
        "tailscale_running" => T("Tailscale は稼働中です。サーバーへの接続は下で確認してください。",
            "Tailscale is running. Run the connection check to verify access to your server."),
        "key_missing" => T("秘密鍵ファイルと対応する .pub ファイルを確認してください。",
            "Select the private key file with its matching .pub file beside it."),
        "invite_format" => T("招待コードは管理者から受け取った43文字のコードを入力してください。", "Enter the 43-character invitation code from your administrator."),
        "invite_expired" => T("招待の期限が切れました。管理者に新しい招待を依頼してください。",
            "The invitation has expired. Ask your administrator for a new code."),
        "invite_file_invalid" => T("この招待ファイルを読み込めません。管理者に新しいファイルを依頼してください。", "This invitation cannot be opened. Ask your administrator for a new file."),
        "invite_verification_failed" => T("確認コードが一致しません。ファイルを使わず、管理者に確認してください。", "The verification code does not match. Check the file with your administrator."),
        "confirm_host_fingerprint" => T("接続先の指紋を管理者と別経路で照合してください。", "Confirm the host fingerprint with the administrator through a separate channel."),
        "association_exists" => T("すでに別のアプリが登録されています。Windows の『プログラムから開く』で melo Connect を選んでください。", "Another app is already assigned. Choose melo Connect in Windows Open with."),
        "association_ready" => T("招待ファイルを開くアプリとして登録しました。", "melo Connect was registered for invitation files."),
        "profile_invalid" => T("接続案内の名前、サーバー、ポート、専用アカウント、SHA256 指紋を確認してください。",
            "Check the workspace name, server, port, account and SHA256 fingerprint."),
        "profile_unverified" => T("MCP 登録の前に、接続を検査してホスト鍵を確認してください。", "Verify the connection and host key before registering MCP."),
        "settings_corrupt" => T("ワークスペース設定を読み込めません。設定画面からバックアップを復元できます。",
            "Workspace settings could not be loaded. Restore a backup in Settings."),
        "backup_missing" => T("復元できるバックアップはありません。", "There is no backup to restore."),
        "client_missing" => T("選択した AI クライアントが見つかりません。", "The selected AI client was not found."),
        "client_corrupt" => T("AI クライアントの設定を読み込めません。設定を確認してください。", "The AI client configuration could not be read."),
        "client_collision" => T("同名の既存登録があるため、変更を中止しました。", "An unrelated entry has the same name. Its configuration was preserved."),
        "client_registration_failed" => T("AI クライアントへの登録に失敗しました。登録状況と設定バックアップを確認してください。",
            "Registration failed. Check the current registration and the configuration backup."),
        "update_current" => T("新しい公開版はありません。", "No newer release is published."),
        "update_found" => T("新しい版が公開されています。", "A newer version is available."),
        "update_unavailable" => T("公開版を確認できませんでした。時間をおいて再試行してください。", "Releases could not be checked. Try again later."),
        "agent_settings_corrupt" => T("共有の設定ファイルが壊れています。リポジトリの追加をやり直してください。", "The sharing settings file is damaged. Add the repositories again."),
        "agent_missing" => T("melo-agent.exe が見つかりません。ZIP を展開したフォルダーから起動してください。", "melo-agent.exe was not found. Start the app from the extracted ZIP folder."),
        "hook_link_outside" => T("設定ファイルがリポジトリの外を指すリンクになっています。リンクを確認してください。", "The settings file is a link that leads outside the repository. Check the link."),
        "agent_path_spaces" => T("Codex のフックは、空白を含むフォルダーから起動できません。空白のないフォルダーに移してください。", "Codex hooks cannot start from a folder with spaces in its path. Move the app to a folder without spaces."),
        "copied" => T("クリップボードにコピーしました。", "Copied to the clipboard."),
        "git_missing" or "git_repository" => T("Git と対象リポジトリを確認してください。", "Check Git and the selected repository."),
        "unchecked" => T("未検査", "Not checked"),
        _ => T("処理を完了できませんでした。接続案内と端末上の設定を確認してください。",
            "The operation did not finish. Check the setup details and local configuration.")
    };
}
