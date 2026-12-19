using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Melo.Connect.Core;

var japanese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ja" ||
    (Environment.GetEnvironmentVariable("LANG") ?? "").StartsWith("ja", StringComparison.Ordinal);
string T(string ja, string en) => japanese ? ja : en;
var workspaces = new WorkspaceStore(Environment.GetEnvironmentVariable("MELO_CONNECT_DATA_DIR")
    ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "melo-connect"));
var store = new AgentStore(workspaces);
var program = Environment.ProcessPath ?? "";

if (args is ["hook", var name]) return Hook(name);
Console.OutputEncoding = new UTF8Encoding(false);
try
{
    return args switch
    {
        ["run"] => await RunAgent(),
        ["status"] => Status(),
        ["share", .. var options] => await Share(Options(options, "repo", "workspace", "project")),
        ["unshare", .. var options] => Unshare(Options(options, "repo")),
        ["hooks", "install", .. var options] => await Install(Options(options, "client", "scope", "repo")),
        ["hooks", "remove", .. var options] => await Remove(Options(options, "client", "scope", "repo")),
        _ => Usage()
    };
}
catch (SetupException error)
{
    Console.Error.WriteLine(Explain(error.Code));
    return 1;
}

// A hook must never disturb its client: it prints nothing a model could read, reports no failure and returns at once.
int Hook(string name)
{
    try
    {
        var client = name switch { "claude" => AiClient.Claude, "codex" => AiClient.Codex, _ => (AiClient?)null };
        if (client is null) return 0;
        if (client == AiClient.Codex) Console.Out.Write("{}");
        using var input = new MemoryStream();
        using var standard = Console.OpenStandardInput();
        var buffer = new byte[64 * 1024];
        // Tool output can be large. Read everything, so the client never writes into a closed pipe, but keep only a usable size.
        for (int count; (count = standard.Read(buffer)) > 0;) if (input.Length <= 16 * 1024 * 1024) input.Write(buffer, 0, count);
        if (input.Length > 16 * 1024 * 1024) return 0;
        using var document = JsonDocument.Parse(input.ToArray());
        if (SessionHooks.Record(store, client.Value, document.RootElement, DateTimeOffset.UtcNow, ClientProcess.Ancestor())) Launch();
    }
    catch (Exception error)
    {
        try { File.WriteAllText(Path.Combine(store.Root, "hook-error.txt"), DateTimeOffset.UtcNow.ToString("O") + " " + error.GetType().Name + "\n"); }
        catch (Exception nested) when (nested is IOException or UnauthorizedAccessException) { }
    }
    return 0;
}

void Launch()
{
    using (var free = store.TryLock()) if (free is null) return;
    // The agent outlives this hook, so it must not inherit the pipes that the client waits on.
    var start = OperatingSystem.IsWindows()
        ? new ProcessStartInfo(program) { UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden }
        : new ProcessStartInfo(program) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
    start.WorkingDirectory = store.Root;
    start.ArgumentList.Add("run");
    Process.Start(start)?.Dispose();
}

async Task<int> RunAgent()
{
    using var held = store.TryLock();
    if (held is null) return 0;
    // A client started from a Git hook passes these on. They would point every Git command at one repository.
    foreach (var variable in new[] { "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX" })
        Environment.SetEnvironmentVariable(variable, null);
    using var stop = new CancellationTokenSource();
    Console.CancelKeyPress += (_, args) => { args.Cancel = true; stop.Cancel(); };
    AppDomain.CurrentDomain.ProcessExit += (_, _) => stop.Cancel();
    var agent = new SessionAgent(store, SessionAgent.Over(workspaces, new SshSetup(workspaces)));
    var empty = 0;
    try
    {
        while (empty < 6)
        {
            empty = await agent.Tick(stop.Token) == 0 ? empty + 1 : 0;
            await Task.Delay(TimeSpan.FromSeconds(10), stop.Token);
        }
    }
    catch (OperationCanceledException) { }
    return 0;
}

int Status()
{
    var bindings = store.Bindings();
    var known = workspaces.Load();
    Console.WriteLine(T("共有するリポジトリ: ", "Shared repositories: ") + bindings.Count);
    foreach (var binding in bindings)
    {
        Console.WriteLine($"  {binding.Root} → {known.FirstOrDefault(item => item.Id == binding.Workspace)?.Profile.Name ?? "?"} / {binding.Project}");
        foreach (var client in Enum.GetValues<AiClient>())
            Console.WriteLine($"    {SessionHooks.ClientName(client)}: " + string.Join(" · ", Enum.GetValues<HookScope>()
                .Select(scope => (scope == HookScope.Project ? T("このリポジトリ ", "repository ") : T("ユーザー全体 ", "user ")) +
                    Installer().Inspect(client, scope, binding.Root))));
    }
    foreach (var session in store.Sessions())
        Console.WriteLine($"  {session.Client} {session.Id:D} " + (session.Ended ? T("終了", "closed") : session.Busy ? T("処理中", "busy") : T("待機", "waiting")));
    var status = store.ReadStatus();
    using (var free = store.TryLock())
        Console.WriteLine(T("エージェント: ", "Agent: ") + (free is null ? T("動作中", "running") : T("停止中", "stopped")));
    Console.WriteLine(T("最後に届いた報告: ", "Last delivered report: ") + (status?.LastSuccess?.ToLocalTime().ToString("g", CultureInfo.CurrentCulture) ?? T("なし", "none")));
    if (status?.Error is { } code) Console.WriteLine(T("直近の失敗: ", "Latest failure: ") + Explain(code));
    return 0;
}

async Task<int> Share(Dictionary<string, string> options)
{
    var wanted = options.GetValueOrDefault("workspace");
    var matches = workspaces.Load().Where(item => wanted is null || item.Id.ToString() == wanted || item.Profile.Name == wanted).ToArray();
    if (matches.Length != 1) throw new SetupException(matches.Length == 0 ? "workspace_missing" : "workspace_ambiguous");
    var project = options.GetValueOrDefault("project") ?? matches[0].Profile.Project ?? throw new SetupException("project_missing");
    var binding = await store.Bind(options.GetValueOrDefault("repo") ?? Environment.CurrentDirectory, matches[0], project);
    Console.WriteLine(T($"{binding.Root} の作業状況を {matches[0].Profile.Name} / {project} と共有します。", $"Sharing session activity of {binding.Root} with {matches[0].Profile.Name} / {project}."));
    Console.WriteLine(T("送る内容: クライアント名、ブランチ、コミット、変更ファイルのパスと行番号と関数名、テストの種類と結果、時刻。",
        "Sent: client name, branch, commit, changed paths with line numbers and declaration names, test kind and result, times."));
    Console.WriteLine(T("送らない内容: 会話、入力したコマンド、出力、ファイルの中身、環境変数。", "Never sent: conversations, command lines, output, file contents, environment variables."));
    return 0;
}

int Unshare(Dictionary<string, string> options)
{
    var repository = Repositories.Find(options.GetValueOrDefault("repo") ?? Environment.CurrentDirectory) ?? throw new SetupException("git_repository");
    store.Unbind(repository.Main);
    Console.WriteLine(T("共有を止めました。", "Stopped sharing."));
    return 0;
}

(AiClient, HookScope, string) Target(Dictionary<string, string> options) => (
    options.GetValueOrDefault("client") switch { "claude" => AiClient.Claude, "codex" => AiClient.Codex, _ => throw new SetupException("option_client") },
    options.GetValueOrDefault("scope") switch { "project" => HookScope.Project, "user" => HookScope.User, _ => throw new SetupException("option_scope") },
    options.GetValueOrDefault("repo") ?? Environment.CurrentDirectory);

async Task<int> Install(Dictionary<string, string> options)
{
    var (client, scope, repository) = Target(options);
    var file = await Installer().Install(client, scope, repository);
    Console.WriteLine(T("フックを登録しました: ", "Hooks installed: ") + file);
    if (client == AiClient.Codex) Console.WriteLine(T("Codex で /hooks を開き、内容を確認して信頼すると有効になります。", "Open /hooks in Codex, review the entries and trust them to enable them."));
    return 0;
}

async Task<int> Remove(Dictionary<string, string> options)
{
    var (client, scope, repository) = Target(options);
    Console.WriteLine(await Installer().Remove(client, scope, repository) ? T("フックを取り除きました。", "Hooks removed.") : T("melo のフックはありません。", "No melo hooks found."));
    return 0;
}

HookInstaller Installer() => new(store, program);

Dictionary<string, string> Options(string[] rest, params string[] allowed)
{
    var result = new Dictionary<string, string>();
    for (var index = 0; index < rest.Length; index += 2)
    {
        if (!rest[index].StartsWith("--", StringComparison.Ordinal) || !allowed.Contains(rest[index][2..]) || index + 1 == rest.Length)
            throw new SetupException("option_unknown");
        result[rest[index][2..]] = rest[index + 1];
    }
    return result;
}

int Usage()
{
    // An AI client that starts the program without arguments would read standard output.
    Console.Error.WriteLine("""
        melo-agent share   [--repo <folder>] [--workspace <name|id>] [--project <id>]
        melo-agent unshare [--repo <folder>]
        melo-agent hooks install --client <claude|codex> --scope <project|user> [--repo <folder>]
        melo-agent hooks remove  --client <claude|codex> --scope <project|user> [--repo <folder>]
        melo-agent status
        """);
    return 1;
}

string Explain(string code) => code switch
{
    "git_repository" => T("Git リポジトリの中で実行するか、--repo で指定してください。", "Run this inside a Git repository or pass --repo."),
    "workspace_missing" => T("接続先が見つかりません。melo Connect で接続を設定してください。", "No matching workspace. Set up the connection in melo Connect."),
    "workspace_ambiguous" => T("接続先が複数あります。--workspace で指定してください。", "Several workspaces match. Choose one with --workspace."),
    "project_missing" => T("--project でプロジェクト ID を指定してください。", "Pass the project ID with --project."),
    "option_client" => T("--client に claude か codex を指定してください。", "Pass --client claude or --client codex."),
    "option_scope" => T("--scope に project か user を指定してください。自動では選びません。", "Pass --scope project or --scope user. melo does not choose for you."),
    "option_unknown" => T("オプションを確認してください。", "Check the options."),
    "client_corrupt" => T("設定ファイルを読み取れません。内容を変更せずに終了しました。", "The settings file could not be read. It was left unchanged."),
    "agent_path_spaces" => T("Codex のフックには空白を含まない場所が必要です。melo-agent を移してから登録してください。",
        "Codex hooks need a path without spaces. Move melo-agent and install again."),
    "hook_link_outside" => T("設定ファイルがリポジトリの外を指すリンクです。変更せずに終了しました。", "The settings file is a link that leads outside the repository. It was left unchanged."),
    "agent_settings_corrupt" => T("共有設定を読み取れません。", "The sharing settings could not be read."),
    "unsupported" => T("サーバーの melo がセッション共有に対応していません。", "The melo server does not support session sharing."),
    "not_available" => T("プロジェクトを利用できないか、読み取り専用です。", "The project is unavailable or read-only."),
    _ => code
};
