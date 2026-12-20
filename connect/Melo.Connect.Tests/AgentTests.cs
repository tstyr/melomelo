using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Melo.Connect.Core;

static class AgentTests
{
    private static Action<bool, string> check = null!;

    public static async Task Run(string temporary, Action<bool, string> report)
    {
        check = report;
        Outline();
        HookEvents(Path.Combine(temporary, "hooks"));
        await Installer(Path.Combine(temporary, "installer"));
        await Delivery(Path.Combine(temporary, "delivery"));
        if (Processes.Find("git") is { } git) await Git(git, Path.Combine(temporary, "git"));
        await Server(Path.Combine(temporary, "server"));
    }

    private static void Outline()
    {
        string[] At(string path, string text, params (int, int)[] ranges) => CodeOutline.Enclosing(CodeOutline.Parse(path, text)!, ranges);
        const string typescript = """
            import { a } from 'a';
            export class Store {
              private text = '} class Fake {';
              // function ignored() {
              async save(input: { id: string }) {
                if (input) {
                  return `${input.id} {`;
                }
              }
              get size(): number { return 1; }
            }
            export const build = (x: number) => {
              return x;
            };
            export function plain() {
              return 2;
            }
            """;
        check(At("a.ts", typescript, (7, 7)).SequenceEqual(["Store.save"]) && At("a.ts", typescript, (10, 10)).SequenceEqual(["Store.size"]) &&
            At("a.ts", typescript, (13, 13), (16, 16)).SequenceEqual(["build", "plain"]), "outline names the innermost TypeScript declarations");
        check(At("a.ts", typescript, (1, 1)).Length == 0 && At("a.ts", typescript, (3, 3)).SequenceEqual(["Store"]), "outline ignores braces and names inside strings and comments");
        const string csharp = """"
            namespace Demo;
            public sealed class Reader(int x)
            {
                private const string Raw = """
                    class Wrong { void No() {
                    """;
                public int Count { get; set; }
                public async Task<int> Load<T>(string path) where T : new()
                {
                    foreach (var line in File.ReadLines(path)) { Use(line); }
                    return 0;
                }
            }
            """";
        check(At("b.cs", csharp, (10, 10)).SequenceEqual(["Reader.Load"]), "outline follows C# raw strings, generics and constraints");
        const string python = "import os\n\nclass A:\n    def one(self):\n        return '''\nclass B:\n'''\n\n    def two(self):\n        pass\n\ndef three():\n    pass\n";
        check(At("c.py", python, (5, 5)).SequenceEqual(["A.one"]) && At("c.py", python, (10, 10)).SequenceEqual(["A.two"]) &&
            At("c.py", python, (13, 13)).SequenceEqual(["three"]), "outline follows Python indentation and multi-line strings");
        check(CodeOutline.Parse("notes.md", "# title") is null, "unsupported files fall back to lines");
    }

    private static JsonElement Input(string name, string folder, string session = "0a1b", string? extra = null) => JsonDocument.Parse(
        $"{{\"session_id\":\"{session}\",\"transcript_path\":\"/secret/transcript.jsonl\",\"hook_event_name\":\"{name}\",\"cwd\":{JsonSerializer.Serialize(folder)},\"prompt\":\"private words\"{(extra is null ? "" : "," + extra)}}}").RootElement;

    private static string Bash(string command, bool background = false) =>
        $"\"tool_name\":\"Bash\",\"tool_input\":{{\"command\":{JsonSerializer.Serialize(command)},\"run_in_background\":{(background ? "true" : "false")}}},\"tool_response\":{{\"stdout\":\"token=private\"}}";

    private static (AgentStore Store, string Repository, Workspace Workspace) Prepare(string root)
    {
        var repository = Path.Combine(root, "repository");
        Directory.CreateDirectory(Path.Combine(repository, ".git"));
        Directory.CreateDirectory(Path.Combine(repository, "src"));
        var workspaces = new WorkspaceStore(Path.Combine(root, "data"));
        var workspace = Workspace.Create(new("Team", "127.0.0.1", 22, "melo-example", "SHA256:" + new string('A', 43), "alpha"));
        workspaces.Save(workspace);
        return (new AgentStore(workspaces), repository, workspace);
    }

    private static void HookEvents(string root)
    {
        var (store, repository, workspace) = Prepare(root);
        var now = DateTimeOffset.Parse("2026-12-20T00:00:00Z");
        check(!SessionHooks.Record(store, AiClient.Claude, Input("SessionStart", repository), now) && store.Sessions().Count == 0,
            "a repository nobody shared records nothing");
        store.Bind(repository, workspace, "alpha").GetAwaiter().GetResult();
        var inside = Path.Combine(repository, "src");
        LocalSession One() => store.Sessions().Single();
        check(SessionHooks.Record(store, AiClient.Claude, Input("SessionStart", inside, extra: "\"source\":\"startup\""), now) && One() is { Busy: false, Ended: false },
            "a new session waits for its user");
        SessionHooks.Record(store, AiClient.Claude, Input("UserPromptSubmit", inside), now.AddMinutes(1));
        check(One() is { Busy: true, Ended: false }, "a prompt makes the session busy");
        SessionHooks.Record(store, AiClient.Claude, Input("SessionStart", inside, extra: "\"source\":\"compact\""), now.AddMinutes(2));
        check(One().Busy && One().StartedAt == now, "compaction neither restarts nor stops a session");
        SessionHooks.Record(store, AiClient.Claude, Input("PostToolUse", inside, extra: Bash("cd src && npm test -- --silent")), now.AddMinutes(3));
        SessionHooks.Record(store, AiClient.Claude, Input("Stop", inside), now.AddMinutes(4));
        check(One() is { Busy: false, Ended: false, Tests: [{ Run: { Command: "npm test", Outcome: "passed", Observed: true } }] }, "a finished turn is idle, never completed");
        SessionHooks.Record(store, AiClient.Claude, Input("SessionEnd", inside, extra: "\"reason\":\"other\""), now.AddMinutes(5));
        check(One().Ended, "a closed client ends the local session");
        SessionHooks.Record(store, AiClient.Claude, Input("SessionStart", inside, extra: "\"source\":\"resume\""), now.AddMinutes(6));
        check(One() is { Ended: false } && One().StartedAt == now, "resuming reopens the same session");

        var written = string.Concat(Directory.GetFiles(store.Root, "*", SearchOption.AllDirectories).Select(File.ReadAllText));
        check(!written.Contains("private") && !written.Contains("transcript") && !written.Contains("--silent") && !written.Contains("0a1b"),
            "prompts, command lines, output, transcript paths and client session IDs are not stored");

        TestRun? Seen(string command, string name = "PostToolUse", AiClient client = AiClient.Claude, bool background = false) =>
            SessionHooks.Test(client, name, Input(name, inside, extra: Bash(command, background)));
        check(Seen("dotnet  test Project.sln", "PostToolUseFailure") is { Command: "dotnet test", Outcome: "failed", Observed: true }, "a failing test run is recorded as failed");
        check(new[] { "npm test | tail -5", "npm test; echo done", "npm test || true", "npm test > log.txt", "npm test &" }
            .All(command => Seen(command) is { Outcome: "unknown", Observed: false }), "a masked exit status is never reported as passed");
        check(Seen("npm test", background: true) is { Outcome: "unknown" } && Seen("npm test", client: AiClient.Codex) is { Outcome: "unknown" },
            "background runs and clients without an exit status stay unknown");
        check(Seen("echo npm testing") is null && Seen("git commit -m 'npm test'") is null && Seen("cat pytest.ini") is null, "other commands are not test runs");

        var worktree = Path.Combine(root, "elsewhere");
        var metadata = Path.Combine(repository, ".git", "worktrees", "elsewhere");
        Directory.CreateDirectory(worktree);
        Directory.CreateDirectory(metadata);
        File.WriteAllText(Path.Combine(worktree, ".git"), "gitdir: " + metadata.Replace('\\', '/') + "\n");
        File.WriteAllText(Path.Combine(metadata, "commondir"), "../..\n");
        check(Repositories.Find(worktree) is { } found && found.Top == worktree && found.Main == repository, "a worktree belongs to its shared repository");
        if (OperatingSystem.IsWindows())
        {
            // The address belongs to a documentation range. A lookup there would take seconds and end in "found".
            var crafted = Path.Combine(root, "crafted");
            Directory.CreateDirectory(crafted);
            File.WriteAllText(Path.Combine(crafted, ".git"), "gitdir: //192.0.2.1/share/repository\n");
            var started = System.Diagnostics.Stopwatch.StartNew();
            check(Repositories.Find(crafted) is null && started.ElapsedMilliseconds < 1000, "a crafted .git file cannot send a hook to a network share");
        }
        check(AgentStore.SessionId("Codex", "x", "alpha") != AgentStore.SessionId("Claude Code", "x", "alpha") &&
            AgentStore.SessionId("Codex", "x", "alpha") != AgentStore.SessionId("Codex", "x", "beta"), "shared session IDs differ by client and project");
        check(Enumerable.Range(0, 200).All(index => System.Text.RegularExpressions.Regex.IsMatch(AgentStore.SessionId("Codex", index.ToString(), "alpha").ToString(),
            "^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")), "shared session IDs are well-formed UUIDs");
        store.Unbind(repository);
        check(store.Sessions().Count == 0 && !SessionHooks.Record(store, AiClient.Claude, Input("UserPromptSubmit", inside), now), "unsharing removes the local records");
    }

    private static async Task Installer(string root)
    {
        var (store, repository, _) = Prepare(root);
        var agent = Path.Combine(root, OperatingSystem.IsWindows() ? "melo-agent.exe" : "melo-agent");
        File.WriteAllText(agent, "");
        var home = Path.Combine(root, "home");
        var hooks = new HookInstaller(store, agent, home);
        var variables = new[] { "CLAUDE_CONFIG_DIR", "CODEX_HOME" }.ToDictionary(name => name, Environment.GetEnvironmentVariable);
        foreach (var name in variables.Keys) Environment.SetEnvironmentVariable(name, null);
        try
        {
            var file = await hooks.Install(AiClient.Claude, HookScope.Project, repository);
            check(file == Path.Combine(repository, ".claude", "settings.local.json") && !Directory.Exists(home), "the project scope leaves user settings alone");
            check(hooks.Inspect(AiClient.Claude, HookScope.Project, repository) == HookState.Installed &&
                hooks.Inspect(AiClient.Claude, HookScope.User, repository) == HookState.Missing, "installation is reported per scope");
            check(await hooks.Remove(AiClient.Claude, HookScope.Project, repository) && !File.Exists(file), "removal deletes a file that held only melo entries");

            // A link needs a right that not every Windows account has.
            var outside = Path.Combine(root, "outside");
            Directory.CreateDirectory(outside);
            var linked = Path.Combine(repository, ".claude");
            Directory.Delete(linked);
            try { Directory.CreateSymbolicLink(linked, outside); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { Directory.CreateDirectory(linked); Console.WriteLine("SKIP links are not available"); }
            if (new DirectoryInfo(linked).LinkTarget is not null)
            {
                string? stopped = null;
                try { await hooks.Install(AiClient.Claude, HookScope.Project, repository); } catch (SetupException error) { stopped = error.Code; }
                check(stopped == "hook_link_outside" && Directory.GetFileSystemEntries(outside).Length == 0, "a link in the repository cannot move the hooks elsewhere");
            }
            Directory.Delete(linked);

            var user = hooks.SettingsFile(AiClient.Claude, HookScope.User, null);
            Directory.CreateDirectory(Path.GetDirectoryName(user)!);
            const string original = """{"model":"日本語","limit":1.50,"hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"notify"}]}],"Empty":[]},"z":null}""";
            File.WriteAllText(user, original);
            await hooks.Install(AiClient.Claude, HookScope.User, null);
            await hooks.Install(AiClient.Claude, HookScope.User, null);
            var installed = JsonNode.Parse(File.ReadAllText(user))!;
            check(installed["hooks"]!["Stop"]!.AsArray().Count == 2 && installed["hooks"]!["PostToolUse"]!.AsArray().Count == 1 && File.ReadAllText(user).Contains("日本語"),
                "installing twice adds one entry and keeps existing hooks");
            var moved = new HookInstaller(store, Path.Combine(root, "next", Path.GetFileName(agent)), home);
            Directory.CreateDirectory(Path.Combine(root, "next"));
            File.WriteAllText(Path.Combine(root, "next", Path.GetFileName(agent)), "");
            check(moved.Inspect(AiClient.Claude, HookScope.User, null) == HookState.Outdated, "a moved agent is detected");
            await moved.Install(AiClient.Claude, HookScope.User, null);
            check(moved.Inspect(AiClient.Claude, HookScope.User, null) == HookState.Installed, "reinstalling replaces the old path");
            await moved.Remove(AiClient.Claude, HookScope.User, null);
            check(JsonNode.DeepEquals(JsonNode.Parse(File.ReadAllText(user)), JsonNode.Parse(original)), "removal restores the other settings exactly");
            check(Directory.GetFiles(store.Backups).Any(backup => File.ReadAllText(backup) == original), "the previous settings are backed up");

            File.WriteAllText(user, "{ // comment\n}");
            string? refused = null;
            try { await hooks.Install(AiClient.Claude, HookScope.User, null); } catch (SetupException error) { refused = error.Code; }
            check(refused == "client_corrupt" && File.ReadAllText(user) == "{ // comment\n}", "settings that cannot be read are left unchanged");

            if (!agent.Any(char.IsWhiteSpace))
            {
                var codex = await hooks.Install(AiClient.Codex, HookScope.User, null);
                var handler = JsonNode.Parse(File.ReadAllText(codex))!["hooks"]!["Stop"]![0]!["hooks"]![0]!;
                check(codex == Path.Combine(home, ".codex", "hooks.json") && handler["command"]!.GetValue<string>() == agent + " hook codex" && handler["async"] is null,
                    "Codex entries use a shell command and a synchronous Stop");
            }
        }
        finally { foreach (var (name, value) in variables) Environment.SetEnvironmentVariable(name, value); }
    }

    private static async Task Delivery(string root)
    {
        var (store, repository, workspace) = Prepare(root);
        await store.Bind(repository, workspace, "alpha");
        var now = DateTimeOffset.Parse("2026-12-20T00:00:00Z");
        var batches = new List<IReadOnlyList<Dictionary<string, object?>>>();
        Exception? failure = null;
        var running = true;
        var line = 1;
        Func<IReadOnlyList<Dictionary<string, object?>>, IReadOnlyList<SyncReply>> answer = reports => [.. reports.Select(item => new SyncReply(true, (long)item["sequence"]!))];
        var agent = new SessionAgent(store, (_, reports, _) =>
        {
            if (failure is not null) throw failure;
            batches.Add(reports);
            return Task.FromResult(answer(reports));
        }, _ => Task.FromResult<GitSnapshot?>(new(repository, "owner/repo", "feat/agent", new string('a', 40), new string('b', 40),
            [new("src/a.ts", "modified", 1, 1, [[line, line]], ["a"])], 0)), () => now, (_, _) => !running);
        void Hook(string name, string session = "s1") => SessionHooks.Record(store, AiClient.Codex, Input(name, repository, session), now, (1, now));
        Task<int> Tick() => agent.Tick(CancellationToken.None);

        check(await Tick() == 0 && batches.Count == 0, "nothing is sent without a session");
        Hook("SessionStart");
        Hook("SessionStart", "s2");
        check(await Tick() == 2 && batches.Count == 1 && batches[0].Count == 2, "sessions of one workspace share a connection");
        now = now.AddSeconds(10);
        await Tick();
        check(batches.Count == 1, "an unchanged session waits for its heartbeat");
        now = now.AddSeconds(115);
        await Tick();
        check(batches.Count == 2 && batches[1].All(item => !item.ContainsKey("files") && item["state"] is "running"), "a heartbeat omits the unchanged file list");
        now = now.AddSeconds(30);
        Hook("UserPromptSubmit");
        await Tick();
        check(batches.Count == 3 && batches[2].Count == 1 && batches[2][0]["busy"] is true, "a state change is reported early and alone");
        now = now.AddSeconds(61);
        line = 9;
        Hook("PostToolUse");
        await Tick();
        check(batches.Count == 4 && batches[3][0].ContainsKey("files"), "new edits are reported with their lines");

        failure = new SetupException("server_unreachable");
        for (var minute = 0; minute < 40; minute++) { now = now.AddMinutes(1); Hook("PostToolUse"); await Tick(); }
        check(store.ReadStatus() is { Error: "server_unreachable", LastSuccess: not null }, "an outage is visible in the status");
        Hook("SessionEnd");
        await Tick();
        check(store.Sessions().Count == 2, "an end that could not be delivered stays queued");
        failure = null;
        var restarted = batches.Count;
        now = now.AddMinutes(16);
        await Tick();
        check(batches.Count == restarted + 1 && batches[^1].Single(item => item["state"] is "closed") is { } closed && closed["busy"] is false && store.Sessions().Count == 1,
            "reconnecting sends one current report per session");

        var ahead = now.AddDays(1).ToUnixTimeMilliseconds();
        answer = reports => [.. reports.Select(_ => new SyncReply(false, ahead))];
        now = now.AddMinutes(11);
        await Tick();
        answer = reports => [.. reports.Select(item => new SyncReply(true, (long)item["sequence"]!))];
        now = now.AddSeconds(10);
        await Tick();
        check((long)batches[^1][0]["sequence"]! == ahead + 1, "a device clock that went back catches up with the server");

        Hook("UserPromptSubmit", "s2");
        now = now.AddHours(3);
        await Tick();
        check(batches[^1][0] is { } quiet && quiet["state"] is "running" && quiet["busy"] is true, "a long silent command stays open");
        running = false;
        now = now.AddSeconds(30);
        check(await Tick() == 1 && batches[^1][0]["state"] is "closed" && store.Sessions().Count == 0, "a crashed client is closed, not completed");

        var big = new GitSnapshot(repository, null, "main", null, null, [.. Enumerable.Range(0, 200).Select(index => new ChangedFile(
            new string('p', 200) + index, "modified", 1, 1, [.. Enumerable.Range(0, 40).Select(item => new[] { item * 100000, item * 100000 + 9 })],
            [.. Enumerable.Range(0, 40).Select(item => new string('s', 100) + item)]))], 3);
        var report = new Dictionary<string, object?>();
        SessionAgent.Attach(report, big);
        check(JsonSerializer.SerializeToUtf8Bytes(report, WorkspaceStore.Wire).Length <= 90_000 && ((ChangedFile[])report["files"]!).Length > 0, "a huge change fits the message limit");
        check(SessionAgent.ValidBranch("feat/日本語") && !SessionAgent.ValidBranch("a..b") && !SessionAgent.ValidBranch("x.lock") && !SessionAgent.ValidBranch("a b"), "branches follow the server's rule");
    }

    private static async Task Git(Tool git, string root)
    {
        var repository = Path.Combine(root, "work");
        Directory.CreateDirectory(repository);
        async Task Run(params string[] arguments)
        {
            var result = await Processes.Run(git, ["-C", repository, "-c", "user.name=melo", "-c", "user.email=melo@example.invalid", "-c", "commit.gpgsign=false",
                "-c", "core.autocrlf=false", "-c", "core.hooksPath=" + root, .. arguments]);
            if (result.ExitCode != 0) throw new InvalidOperationException(string.Join(' ', arguments) + ": " + result.Error);
        }
        void Write(string name, string text)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(repository, name))!);
            File.WriteAllText(Path.Combine(repository, name), text);
        }
        await Run("init", "-q", "-b", "main");
        check(await GitSnapshot.Read(repository) is { Head: null, Branch: "main", Files: [] }, "a repository without commits is readable");
        Write("src/a.ts", "export function one() {\n  return 1;\n}\nexport function two() {\n  return 2;\n}\n");
        Write("src/old name.ts", string.Concat(Enumerable.Range(0, 30).Select(line => "const v" + line + " = 1;\n")));
        Write("gone.txt", "--- a/fake\n+++ b/fake\n");
        Write("日本語.md", "a\n");
        Write("image.bin", "\0\u0001\u0002");
        await Run("add", "-A");
        await Run("commit", "-qm", "base");
        await Run("remote", "add", "origin", "https://user:secret@github.com/Example/Repo.git");
        await Run("update-ref", "refs/remotes/origin/main", "HEAD");
        await Run("switch", "-qc", "feat/change");
        Write("src/a.ts", "export function one() {\n  return 1;\n}\nexport function two() {\n  return 3;\n}\n");
        await Run("commit", "-qam", "edit");
        await Run("mv", "src/old name.ts", "src/new name.ts");
        File.Delete(Path.Combine(repository, "gone.txt"));
        Write("日本語.md", "a\nb\n");
        Write("image.bin", "\0\u0001\u0003");
        Write("src/fresh.ts", "one\n");
        Write(".claude/settings.local.json", "{}");
        var snapshot = await GitSnapshot.Read(Path.Combine(repository, "src")) ?? throw new InvalidOperationException("No snapshot.");
        ChangedFile? Find(string path) => snapshot.Files.FirstOrDefault(file => file.Path == path);
        check(snapshot is { Branch: "feat/change", Repository: "example/repo" } && snapshot.Base != snapshot.Head, "changes are measured from the shared base without credentials in the remote");
        check(Find("src/a.ts") is { Status: "modified", Ranges: [[5, 5]], Symbols: ["two"] }, "committed and uncommitted edits carry base lines and declarations");
        check(Find("src/new name.ts") is { Status: "renamed" } && Find("gone.txt") is { Status: "deleted", Symbols: null } && Find("src/fresh.ts") is { Status: "untracked" } && Find(".claude/settings.local.json") is null,
            "renamed, deleted and untracked files are told apart");
        check(Find("日本語.md") is { Status: "modified", Additions: 1 } && Find("image.bin") is { Additions: null }, "Japanese names and binary files are handled");
        // Git writes its objects read-only, which would stop the cleanup of the temporary folder on Windows.
        foreach (var file in Directory.EnumerateFiles(repository, "*", SearchOption.AllDirectories)) File.SetAttributes(file, FileAttributes.Normal);
        check(!GitSnapshot.Safe("a/../b") && !GitSnapshot.Safe("C:/x") && !GitSnapshot.Safe("token=abc") && GitSnapshot.Safe("src/[id]/page.tsx"), "paths the server refuses are left out");
    }

    // The real melo MCP server from this repository, over standard input and output instead of SSH.
    private static async Task Server(string root)
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "package.json"))) directory = directory.Parent;
        if (directory is null || Processes.Find("node") is not { } node || !File.Exists(Path.Combine(directory.FullName, "dist", "src", "sessions.js")))
        {
            Console.WriteLine("SKIP agent against the melo server (build the Node project first)");
            return;
        }
        var route = new Route(node, [Path.Combine(directory.FullName, "connect", "Melo.Connect.Tests", "fixture", "mcp.mjs")]);
        var (store, repository, workspace) = Prepare(root);
        await store.Bind(repository, workspace, "alpha");
        SessionHooks.Record(store, AiClient.Claude, Input("SessionStart", repository), DateTimeOffset.UtcNow.AddMinutes(-1));
        SessionHooks.Record(store, AiClient.Claude, Input("PostToolUse", repository, extra: Bash("npm test")), DateTimeOffset.UtcNow);
        IReadOnlyList<SyncReply> replies = [];
        var agent = new SessionAgent(store, async (_, reports, cancellation) => replies = await SessionAgent.Deliver(route, reports, cancellation),
            _ => Task.FromResult<GitSnapshot?>(new(repository, "example/alpha", "feat/agent", new string('a', 40), new string('b', 40),
                [new("src/a.ts", "modified", 1, 1, [[3, 4]], ["Store.save"]), new("新規.md", "untracked", null, null, null, null)], 0)));
        var timer = Stopwatch.StartNew();
        await agent.Tick(CancellationToken.None);
        check(replies is [{ Accepted: true, Refused: false }] && store.ReadStatus() is { Error: null }, $"the melo server accepts the agent's report ({timer.ElapsedMilliseconds} ms)");
        string? code = null;
        try
        {
            await SessionAgent.Deliver(route, [new() { ["project_id"] = "outside", ["session_id"] = Guid.NewGuid(), ["sequence"] = 1, ["client"] = "Codex", ["source"] = "local_agent",
                ["started_at"] = DateTime.UtcNow, ["activity_at"] = DateTime.UtcNow, ["state"] = "running" }], CancellationToken.None);
        }
        catch (MeloToolException error) { code = error.Code; }
        check(code == "not_available", "a refused project is told apart from a lost connection");
    }
}
