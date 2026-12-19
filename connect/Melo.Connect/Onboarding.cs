using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using Melo.Connect.Core;
using Microsoft.Win32;

namespace Melo.Connect;

public partial class MainWindow
{
    private enum Step { Invitation, Network, Key, Request, Approval, Clients, Complete }
    private Step step;
    private InvitationFile? invitationFile;
    private ConnectInvitation? invitation;
    private string? networkResult;

    private static string ClientName(AiClient client) => client == AiClient.Codex ? "Codex CLI" : "Claude Code";

    private async Task DetectClients(Workspace workspace)
    {
        foreach (var client in Enum.GetValues<AiClient>()) registrations[client] = await clients.Inspect(client, workspace);
    }

    private StackPanel Details(Panel parent, string label)
    {
        var content = new StackPanel { Margin = new Thickness(15, 8, 0, 2) };
        parent.Children.Add(new Expander { Header = label, Content = content });
        return content;
    }

    private void Branding()
    {
        var brand = Text("melo Connect", 15);
        brand.Foreground = Paint("Accent");
        brand.FontWeight = FontWeights.SemiBold;
        brand.Margin = new Thickness(0, 0, 0, 10);
        PageContent.Children.Add(brand);
    }

    private void Welcome()
    {
        Branding();
        Heading(T("共同開発をはじめる", "Get started with your team"),
            T("チームから招待を受け取った方は、参加から始めてください。", "If your team sent you an invitation, start by joining."));
        if (corrupt)
        {
            Card(PageContent, T("設定を開けませんでした", "Your settings could not be loaded"), Describe("settings_corrupt"));
            Button(PageContent, T("設定の復旧を開く", "Open recovery settings"), () => Show("settings"), true);
            return;
        }
        var join = Card(PageContent, T("招待を受け取った方", "I have an invitation"),
            T("管理者から届いた招待ファイルを開きます。この画面にドラッグしても開けます。", "Open the invitation file from your administrator, or drop it here."));
        Button(Actions(join), T("チームに参加する", "Join a team"), BeginInvitation, true);
        var existing = Card(PageContent, T("アカウントをお持ちの方", "I already have an account"),
            T("登録済みの鍵と、管理者から届いた接続案内を使います。", "Use your existing key and the connection profile from your administrator."));
        Button(Actions(existing), T("既存サーバーへ接続する", "Connect to an existing server"), () => Show("existing"));
        var admin = Card(PageContent, T("管理者向け", "For administrators"));
        Button(Actions(admin), T("新しく melo サーバーを構築する", "Set up a new melo server"), () => Show("administrator"));
        var options = Actions(PageContent);
        Button(options, japanese ? "English" : "日本語", () => Run(() =>
        { japanese = !japanese; SavePreferences(); Show("welcome"); return Task.CompletedTask; }));
        Button(options, light ? T("ダークテーマ", "Dark theme") : T("ライトテーマ", "Light theme"), () => Run(() =>
        { light = !light; Theme(); SavePreferences(); Show("welcome"); return Task.CompletedTask; }));
        Button(options, T("招待ファイルの関連付け", "Associate invitation files"), RegisterFileAssociation);
    }

    private void BeginInvitation()
    {
        invitation = null;
        invitationFile = null;
        Go(Step.Invitation);
    }

    private void Go(Step next)
    {
        step = next;
        Show("join");
    }

    private void SetupBack()
    {
        Button(PageContent, selected is null ? T("最初に戻る", "Back to setup options") : T("チームへ戻る", "Back to team"), () =>
        {
            invitationFile = null;
            invitation = null;
            Show(selected is null ? "welcome" : "workspaces");
        });
    }

    private static bool InviteExtension(string path) => Path.GetExtension(path).Equals(".melo-invite", StringComparison.OrdinalIgnoreCase);

    private void InvitationDragOver(object sender, DragEventArgs args)
    {
        args.Effects = !busy && !corrupt && args.Data.GetData(DataFormats.FileDrop) is string[] { Length: 1 } paths && InviteExtension(paths[0])
            ? DragDropEffects.Copy : DragDropEffects.None;
        args.Handled = true;
    }

    private void InvitationDrop(object sender, DragEventArgs args)
    {
        if (!busy && !corrupt && args.Data.GetData(DataFormats.FileDrop) is string[] { Length: 1 } paths && InviteExtension(paths[0]))
            OpenInvitation(paths[0]);
        args.Handled = true;
    }

    private void ChooseInvitation()
    {
        var dialog = new OpenFileDialog { Filter = "melo invitation (*.melo-invite)|*.melo-invite" };
        if (dialog.ShowDialog(this) == true) OpenInvitation(dialog.FileName);
    }

    private void OpenInvitation(string path) => Run(async () =>
    {
        if (corrupt) throw new SetupException("settings_corrupt");
        invitation = null;
        invitationFile = null;
        Go(Step.Invitation);
        if (!InviteExtension(path)) throw new SetupException("invite_file_invalid");
        invitationFile = await InvitationFile.Load(path);
        Go(Step.Invitation);
    });

    private void StartSetup(InvitationProfile profile, ConnectInvitation? request)
    {
        profile.Validate();
        var current = workspaces.FirstOrDefault(item => SameConnection(item.Profile, profile));
        var workspace = current ?? Workspace.Create(request is null ? profile : profile with { InvitationExpiresAt = null });
        if (current is null)
        {
            store.Save(workspace);
            LoadWorkspaces(workspace.Id);
        }
        Select(workspace);
        invitationFile = null;
        invitation = request;
        networkResult = null;
        Go(Step.Network);
    }

    private static bool SameConnection(InvitationProfile first, InvitationProfile second) =>
        string.Equals(first.Server, second.Server, StringComparison.OrdinalIgnoreCase) && first.Port == second.Port &&
        first.User == second.User && first.Fingerprint == second.Fingerprint && first.Project == second.Project;

    private void JoinWizard()
    {
        Branding();
        var labels = new[] { T("招待", "Invitation"), T("ネットワーク", "Network"), T("専用鍵", "Key"),
            T("申請", "Request"), T("承認と接続", "Approval and connection"), T("AI 連携", "AI clients"), T("完了", "Done") };
        var flow = invitation is null && step != Step.Invitation ? new[] { Step.Network, Step.Key, Step.Approval, Step.Clients, Step.Complete }
            : new[] { Step.Invitation, Step.Network, Step.Key, Step.Request, Step.Approval, Step.Clients, Step.Complete };
        if (step != Step.Invitation) PageContent.Children.Add(Text(string.Join("  ›  ", flow.Select(stage =>
            stage == step ? "[" + labels[(int)stage] + "]" : labels[(int)stage])), 12, muted: true));
        if (step == Step.Invitation) ReviewInvitation();
        else if (selected is { } workspace)
        {
            switch (step)
            {
                case Step.Network: NetworkStep(workspace); break;
                case Step.Key: KeyStep(workspace); break;
                case Step.Request: RequestStep(workspace); break;
                case Step.Approval: ApprovalStep(workspace); break;
                case Step.Clients: ClientsStep(workspace); break;
                case Step.Complete:
                    Heading(T("セットアップ完了", "Setup complete"), workspace.Profile.Name);
                    ShowProjects(PageContent);
                    Button(PageContent, T("ホームを開く", "Open Home"), () => { invitation = null; Show("home"); }, true);
                    return;
            }
        }
        SetupBack();
    }

    private void ReviewInvitation()
    {
        Heading(T("チームに参加する", "Join a team"), T("管理者から受け取った招待を開いてください。", "Open the invitation your administrator sent you."));
        if (invitationFile is not { } file)
        {
            var drop = Card(PageContent, T("招待ファイル", "Invitation file"), T(".melo-invite をここにドロップするか、ファイルを選んでください。",
                "Drop a .melo-invite here or choose the file."));
            Button(Actions(drop), T("招待ファイルを選ぶ", "Choose invitation file"), ChooseInvitation, true);
            Button(PageContent, T("接続案内 JSON・旧形式の招待を使う", "Use a profile JSON or a legacy invitation"), () => Show("existing"));
            return;
        }
        var details = file.Details;
        var team = Card(PageContent, details.Profile.Name, details.Profile.Project + " · " +
            (details.Permission == "reader" ? T("読み取り", "Read only") : T("共同開発", "Contributor")));
        team.Children.Add(Text(T("有効期限 ", "Expires ") + details.ExpiresAt.ToLocalTime().ToString("g"), muted: true));
        var advanced = Details(team, T("招待の詳細（照合前）", "Invitation details (unverified)"));
        advanced.Children.Add(Text(details.Profile.Server + ":" + details.Profile.Port + " · " + details.Profile.User, muted: true));
        advanced.Children.Add(Text(details.Profile.Fingerprint, muted: true));
        advanced.Children.Add(Text("Discord ID · " + details.RecipientDiscordId, muted: true));
        var verify = Card(PageContent, T("管理者の確認コード", "Administrator verification code"),
            T("管理者から通話など別の経路で受け取った確認コードを貼り付けます。", "Paste the verification code you received from the administrator through a separate channel."));
        var code = Input(verify, T("確認コード", "Verification code"));
        code.MaxLength = 80;
        Button(Actions(verify), T("照合して続ける", "Verify and continue"), () => Run(() =>
        {
            var checkedInvite = file.Verify(code.Text, DateTimeOffset.UtcNow);
            StartSetup(checkedInvite.Profile, checkedInvite);
            return Task.CompletedTask;
        }), true);
        Button(PageContent, T("別のファイルを開く", "Open another file"), ChooseInvitation);
    }

    private void NetworkStep(Workspace workspace)
    {
        Heading(T("チームのネットワーク", "Team network"),
            T("管理者から指定されたネットワークに接続してください。Tailscale を使うチームでは、端末共有の受諾も必要です。",
              "Connect to your team’s network. If your team uses Tailscale, accept any device-sharing invitation from your administrator."));
        var network = Card(PageContent, workspace.Profile.Name, networkResult is null ? T("サーバーに届くか確認します。", "Check whether the server is reachable.") : Describe(networkResult));
        if (networkResult is not null)
            Details(network, T("ネットワークの詳細", "Network details")).Children.Add(Text("Tailscale · " + Describe(tailscale), muted: true));
        var actions = Actions(network);
        Button(actions, T("ネットワークを確認", "Check network"), () => Run(async () =>
        {
            tailscale = await ssh.Tailscale();
            try { await SshSetup.VerifyPort(workspace); Go(Step.Key); }
            catch (SetupException error) { networkResult = error.Code; Go(Step.Network); lastCode = error.Code; }
        }), true);
        if (networkResult is not null) Button(actions, T("鍵の準備を先に進める", "Prepare a key while offline"), () => Go(Step.Key));
    }

    private void KeyStep(Workspace workspace)
    {
        bool hasKey;
        try { _ = SshSetup.PublicKey(workspace); hasKey = true; }
        catch (SetupException) { hasKey = false; }
        Heading(T("この端末を識別する鍵", "Identify this device"),
            T("チームへの接続に使う専用の鍵を準備します。秘密鍵はこの端末に残ります。",
              "Prepare a dedicated key for your team. The private key stays on this device."));
        var actions = Actions(Card(PageContent, workspace.Profile.Name, hasKey
            ? T("登録済みの鍵を利用できます。", "You can reuse the saved key.")
            : T("既存のアカウントなら、以前使った鍵を選んでください。", "For an existing account, choose the key you previously used.")));
        var next = invitation is null ? Step.Approval : Step.Request;
        if (hasKey)
        {
            Button(actions, T("保存済みの鍵を使う", "Use saved key"), () => Go(next), true);
            if (invitation is not null)
                Button(actions, T("申請済みなので接続へ", "Already applied? Check access"), () => Go(Step.Approval));
        }
        else if (invitation is not null) Button(actions, T("この端末用の鍵を作る", "Create a key for this device"), () => Run(async () =>
        {
            Select(await ssh.GenerateKey(workspace)); LoadWorkspaces(workspace.Id); Go(next);
        }), true);
        Button(actions, T("既存の鍵を選ぶ", "Choose existing key"), () =>
        {
            var dialog = new OpenFileDialog();
            if (dialog.ShowDialog(this) != true) return;
            Run(() => { Select(ssh.SelectKey(workspace, dialog.FileName)); LoadWorkspaces(workspace.Id); Go(next); return Task.CompletedTask; });
        }, invitation is null && !hasKey);
        if (invitation is null)
            Button(PageContent, T("旧形式の招待コードを使う", "Use a legacy invitation code"), () => Show("workspaces"));
    }

    private void RequestStep(Workspace workspace)
    {
        if (invitation is not { } request) return;
        Heading(T("Discord で参加を申請", "Request access in Discord"),
            T("招待された本人の Discord アカウントで申請する必要があります。", "Submit from the Discord account the administrator invited."));
        var card = Card(PageContent, T("申請の手順", "How to apply"),
            T("申請をコピーして Discord を開きます。/invite request の submission 欄に貼り付けて送信し、返ってきた申請 ID を管理者に伝えます。",
              "Copy the request and open Discord. Paste it into the submission field of /invite request, send it, then give the returned request ID to your administrator."));
        var actions = Actions(card);
        Button(actions, T("申請をコピーして Discord を開く", "Copy request and open Discord"), () => Run(() =>
        {
            Clipboard.SetText(SshSetup.Submission(workspace with { Profile = workspace.Profile with { InvitationExpiresAt = request.ExpiresAt } }, request.Code));
            OpenLink(request.DiscordChannel);
            lastCode = "copied";
            return Task.CompletedTask;
        }), true);
        Button(actions, T("申請を送りました", "I submitted my request"), () => Go(Step.Approval));
        Details(card, T("申請状況を Discord で確認する", "Check request status in Discord")).Children.Add(Text("/invite status id:" + request.Id));
    }

    private void ApprovalStep(Workspace workspace)
    {
        Heading(invitation is null ? T("接続を確認する", "Verify connection") : T("管理者の承認待ち", "Waiting for administrator"),
            invitation is null ? T("この端末の鍵で接続できるか確認します。", "Check that your saved key can connect.")
            : T("管理者が承認し、サーバー側の準備ができたと連絡してから接続を確認してください。",
                "Check your connection after the administrator approves your request and confirms that the server is ready."));
        var box = Card(PageContent, workspace.Profile.Name, connection is null
            ? T("サーバーの本人確認と、利用可能なプロジェクトを順に確認します。", "We check the server identity, then load your accessible projects.")
            : invitation is not null && connection.Code == "ssh_auth_failed"
                ? T("この鍵はまだ接続できません。管理者に承認とサーバーの登録状況を確認してください。", "This key cannot connect yet. Ask your administrator to check approval and account provisioning.")
                : Describe(connection.Code));
        if (connection is not null) Details(box, T("接続の詳細", "Connection details"))
            .Children.Add(Text(connection.Code, muted: true));
        Button(Actions(box), T("接続を確認", "Verify connection"), () => Run(async () =>
        {
            SetStatus(T("サーバーを確認しています…", "Checking the server…"));
            try
            {
                await ssh.VerifyAndConfigure(workspace);
                SetStatus(T("プロジェクトの利用権限を確認しています…", "Checking your project access…"));
                connection = await ssh.Probe(workspace);
            }
            catch (SetupException error) { connection = new(error.Code, []); }
            if (connection.Code == "connected") { await DetectClients(workspace); Go(Step.Clients); }
            else { Go(Step.Approval); lastCode = connection.Code; }
        }), true);
        if (invitation is { } request)
            Button(Actions(box), T("Discord で申請状況を確認", "Check status in Discord"), () => Run(() =>
            { Clipboard.SetText("/invite status id:" + request.Id); OpenLink(request.DiscordChannel); lastCode = "copied"; return Task.CompletedTask; }));
    }

    private void ClientsStep(Workspace workspace)
    {
        Heading(T("使う AI を選ぶ", "Choose your AI clients"),
            T("この端末にある AI クライアントへチームの接続を登録できます。", "Add your team connection to the AI clients installed on this device."));
        foreach (var (client, state) in registrations)
        {
            var tile = Card(PageContent, ClientName(client), RegistrationLabel(state));
            if (state == Registration.Unregistered)
                Button(Actions(tile), T("この AI に接続を登録", "Register this connection"), () => Run(async () =>
                {
                    await clients.Change(client, workspace, "register");
                    await DetectClients(workspace);
                    Go(Step.Clients);
                }), true);
            if (state == Registration.NotInstalled)
                tile.Children.Add(Text(T("あとから AI 連携画面で追加できます。", "You can add it later from AI clients."), muted: true));
        }
        ShowProjects(PageContent);
        var ready = registrations.Values.Any(value => value == Registration.Registered);
        Button(PageContent, ready ? T("セットアップを完了", "Finish setup") : T("今は登録せずに完了", "Finish without registering an AI"),
            () => Go(Step.Complete), true);
    }

    private void Administrator()
    {
        Branding();
        Heading(T("管理者の操作", "Administrator setup"), T("サーバーの構築とメンバー管理は管理者の端末と Discord で行います。",
            "Set up the server on the administrator’s machine and manage invitations in Discord."));
        var install = Card(PageContent, T("新規サーバー", "New server"), T("Linux で melo を設定し、Bot と GitHub の資格情報はサーバー内で管理します。",
            "Install melo on Linux and keep the Bot and GitHub credentials on the server."));
        Button(Actions(install), T("Linux 導入手順を開く", "Open Linux deployment guide"), () => Run(() =>
        { OpenLink("https://github.com/tstyr/melomelo/blob/feat/melo-connect-onboarding/docs/deployment.md"); return Task.CompletedTask; }), true);
        Card(PageContent, T("Discord でメンバーを管理", "Manage members in Discord"), T(
            "招待と権限は /invite create、申請の承認は /invite approve、参加状況は /invite status と /members、失効は /revoke を使います。",
            "Use /invite create for invitations and roles, /invite approve for approval, /invite status and /members for status, and /revoke to revoke access."));
        SetupBack();
    }

    private static void OpenLink(string url) => Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });

    private void RegisterFileAssociation() => Run(() =>
    {
        const string extension = @"Software\Classes\.melo-invite";
        const string handler = "Melo.Connect.Invitation";
        using var current = Registry.ClassesRoot.OpenSubKey(".melo-invite");
        if (current?.GetValue(null) is string existing && existing.Length != 0 && existing != handler)
            throw new SetupException("association_exists");
        var executable = Environment.ProcessPath ?? throw new SetupException("operation_failed");
        using var command = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + handler + @"\shell\open\command");
        command.SetValue(null, "\"" + executable + "\" \"%1\"");
        using var key = Registry.CurrentUser.CreateSubKey(extension);
        key.SetValue(null, handler);
        lastCode = "association_ready";
        return Task.CompletedTask;
    });
}
