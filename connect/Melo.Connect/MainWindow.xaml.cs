using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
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

    public MainWindow()
    {
        InitializeComponent();
        ssh = new(store);
        clients = new(store, ssh);
        LoadPreferences();
        LoadWorkspaces();
        Theme();
        Show("home");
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
            ? new[] { "#F6F4FA", "#EEEBF5", "#FFFFFF", "#FAF8FE", "#D8D0E5", "#221D35", "#5E5870", "#60468F", "#D9C8FF", "#251B38", "#E8DEF7", "#276B59" }
            : new[] { "#111422", "#151829", "#1A1E31", "#131628", "#30344C", "#F3EFFA", "#B0ACC5", "#C8B5FB", "#D4C3FF", "#231A39", "#302A49", "#89D3BA" };
        var names = new[] { "Canvas", "Sidebar", "Panel", "Field", "Line", "Ink", "Muted", "Accent", "AccentFill", "OnAccent", "Highlight", "Good" };
        for (var index = 0; index < names.Length; index++)
            Application.Current.Resources[names[index] + "Brush"] = new SolidColorBrush((Color)ColorConverter.ConvertFromString(colors[index]));
    }

    private void Show(string destination)
    {
        page = destination;
        Navigation.Children.Clear();
        foreach (var row in new[] {
            ("home", "ホーム", "Home", "⌂"), ("join", "参加ウィザード", "Join workspace", "↗"),
            ("workspaces", "ワークスペース", "Workspaces", "▥"), ("ai", "AI 連携", "AI clients", "◈"),
            ("diagnostics", "接続診断", "Diagnostics", "◎"), ("settings", "設定", "Settings", "⚙")
        })
        {
            var button = new Button { Content = row.Item4 + "   " + T(row.Item2, row.Item3), Style = (Style)FindResource("NavButton") };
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
            case "join": Join(); break;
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
        PageContent.Children.Add(Text(title, 29));
        var description = Text(summary, muted: true);
        description.Margin = new Thickness(0, 7, 0, 21);
        PageContent.Children.Add(description);
    }

    private StackPanel Card(Panel parent, string title, string? details = null, bool highlight = false)
    {
        var card = new StackPanel();
        var border = new Border {
            Background = Paint(highlight ? "Highlight" : "Panel"), BorderBrush = Paint("Line"), BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(12), Margin = new Thickness(0, 0, 0, 12), Padding = new Thickness(18, 15, 18, 15), Child = card
        };
        parent.Children.Add(border);
        card.Children.Add(Text(title, 17));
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
        var hero = Card(PageContent, selected?.Profile.Name ?? T("共同開発をはじめる", "Join your development team"),
            selected is null
                ? T("管理者から受け取った接続案内で、専用の鍵を作り、Codex や Claude Code を接続できます。",
                    "Use your administrator’s setup details to create a dedicated key and connect Codex or Claude Code.")
                : T("接続状態を確認し、利用する AI クライアントを選択してください。",
                    "Check this connection, then choose the AI clients you use."), true);
        var actions = Actions(hero);
        Button(actions, selected is null ? T("参加ウィザードを開く", "Start setup") : T("接続を確認", "Verify connection"),
            () => { if (selected is null) Show("join"); else CheckConnection("home"); }, true);
        Button(actions, T("ワークスペースを表示", "View workspaces"), () => Show("workspaces"));
        var cards = new System.Windows.Controls.Primitives.UniformGrid { Columns = 2, Margin = new Thickness(0, 3, 0, 0) };
        PageContent.Children.Add(cards);
        var left = new StackPanel { Margin = new Thickness(0, 0, 7, 0) };
        var right = new StackPanel { Margin = new Thickness(7, 0, 0, 0) };
        cards.Children.Add(left); cards.Children.Add(right);
        Card(left, T("SSH 接続", "SSH connection"), connection == null ? T("未検査", "Not checked") : Describe(connection.Code));
        Card(right, T("登録済みワークスペース", "Saved workspaces"), workspaces.Count.ToString(CultureInfo.CurrentCulture));
        ShowProjects(PageContent);
        if (corrupt)
            Button(PageContent, T("ワークスペース設定を復元", "Restore workspace settings"), () => Show("settings"));
    }

    private void Join()
    {
        Heading(T("参加ウィザード", "Join workspace"),
            T("接続先とホスト鍵指紋を管理者の案内と照合してください。", "Confirm the server details and host fingerprint with your administrator."));
        if (corrupt) { Card(PageContent, Describe("settings_corrupt")); return; }
        var profile = Card(PageContent, T("接続プロファイル", "Connection profile"));
        var fields = new System.Windows.Controls.Primitives.UniformGrid { Columns = 2, Margin = new Thickness(0, 1, -12, 7) };
        profile.Children.Add(fields);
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
        var actions = Actions(profile);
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
        }));
        Button(actions, T("ワークスペースを追加", "Add workspace"), () => Run(() =>
        {
            if (!int.TryParse(port.Text, out var number)) throw new SetupException("profile_invalid");
            var created = Workspace.Create(new InvitationProfile(name.Text.Trim(), server.Text.Trim(), number, user.Text.Trim(),
                fingerprint.Text.Trim(), string.IsNullOrWhiteSpace(project.Text) ? null : project.Text.Trim())
                { InvitationExpiresAt = name.Tag as DateTimeOffset? });
            store.Save(created);
            LoadWorkspaces(created.Id);
            Select(created);
            Show("workspaces");
            return Task.CompletedTask;
        }), true);
        if (selected is not null) Button(actions, T("選択中の設定を続ける", "Continue with selected workspace"), () => Show("workspaces"));
    }

    private void Workspaces()
    {
        Heading(T("ワークスペース", "Workspaces"), T("接続先と専用の SSH 鍵はワークスペースごとに管理します。",
            "Each workspace keeps its own server and SSH key settings."));
        var controls = Actions(PageContent);
        Button(controls, T("ワークスペースを追加", "Add workspace"), () => Show("join"), selected is null);
        foreach (var item in workspaces)
        {
            var tile = Card(PageContent, item.Profile.Name, item.Profile.User + " · " + item.Profile.Server + ":" + item.Profile.Port, item.Id == selected?.Id);
            if (item.Id != selected?.Id) Button(Actions(tile), T("選択", "Select"), () => { Select(item); Show("workspaces"); });
        }
        if (selected is not { } workspace || corrupt) return;
        var key = Card(PageContent, T("利用者専用の SSH 鍵", "Your SSH key"),
            workspace.Identity is null ? T("専用鍵を作るか、既存の鍵を選んでください。", "Generate a dedicated key or select an existing one.")
                : Path.GetFileName(workspace.Identity));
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
        var join = Card(PageContent, T("Discord で参加を申請", "Request access in Discord"),
            T("招待コードを入力して申請をコピーし、Discord の /invite request の submission に貼り付けます。承認とサーバー設定が済んだら接続を確認してください。",
                "Copy your application and paste it into the submission field of /invite request in Discord. Verify the connection after approval and server setup."));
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
            var label = client == AiClient.Codex ? "Codex CLI" : "Claude Code";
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
        Card(PageContent, "Tailscale", Describe(tailscale));
        Card(PageContent, T("SSH と MCP", "SSH and MCP"), connection is null ? Describe("unchecked") : Describe(connection.Code));
        ShowProjects(PageContent);
        var actions = Actions(PageContent);
        Button(actions, T("接続を検査", "Run connection check"), () => CheckConnection("diagnostics"), true);
        Button(actions, T("診断ログを書き出す", "Export diagnostic log"), Export);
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
        var report = new { product = "melo Connect", version = "0.1.0-alpha.4", platform = "Windows",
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
        "server_unreachable" => T("SSH ポートへ到達できません。サーバー名、ポート、LAN または Tailscale を確認してください。",
            "The SSH port is unreachable. Check the host, port and approved network route."),
        "ssh_auth_failed" => T("SSH 認証に失敗しました。専用ユーザー、鍵、管理者の承認、SSH agent を確認してください。",
            "SSH authentication failed. Check the account, key, approval and SSH agent."),
        "host_key_mismatch" => T("ホスト鍵が一致しません。管理者に指紋を再確認してください。",
            "The host key does not match. Reconfirm the expected fingerprint with your administrator."),
        "melo_offline" => T("SSH の先で melo が応答しません。サービスの状態を管理者に確認してください。",
            "melo did not respond through SSH. Ask the administrator to check the service."),
        "ssh_not_ready" => T("ポートに接続できましたが SSH ホスト鍵を取得できません。", "The port is reachable, but no SSH host key was returned."),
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
        "copied" => T("クリップボードにコピーしました。", "Copied to the clipboard."),
        "git_missing" or "git_repository" => T("Git と対象リポジトリを確認してください。", "Check Git and the selected repository."),
        "unchecked" => T("未検査", "Not checked"),
        _ => T("処理を完了できませんでした。接続案内と端末上の設定を確認してください。",
            "The operation did not finish. Check the setup details and local configuration.")
    };
}
