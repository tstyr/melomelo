using System.Net;
using System.Text;
using Melo.Connect.Core;

internal static class DashboardTests
{
    private static void check(bool condition, string description)
    {
        if (!condition) throw new InvalidOperationException(description);
        Console.WriteLine("PASS " + description);
    }

    public static async Task Run()
    {
        await Releases();
        await Team();
    }

    private sealed class Reply(HttpStatusCode status, string body) : HttpMessageHandler
    {
        public HttpRequestMessage? Seen;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
        {
            Seen = request;
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    private static async Task Releases()
    {
        string[] order = ["0.1.0-alpha.4", "0.1.0-alpha.5", "0.1.0-alpha.10", "0.1.0-beta", "0.1.0", "0.1.1-alpha", "0.2.0", "1.0.0"];
        check(Enumerable.Range(0, order.Length - 1).All(index => Updates.Compare(order[index], order[index + 1]) < 0 && Updates.Compare(order[index + 1], "v" + order[index]) > 0),
            "versions compare in release order, including prereleases");
        static string Row(string tag, bool draft = false, string page = "https://github.com/tstyr/melomelo/releases/tag/") =>
            $$"""{"tag_name":"{{tag}}","draft":{{(draft ? "true" : "false")}},"html_url":"{{page + tag}}"}""";
        var feed = new Reply(HttpStatusCode.OK, "[" + string.Join(",", Row("v0.1.0-alpha.6"), Row("v0.1.0-alpha.10"), Row("v9.0.0", draft: true), Row("nightly"),
            Row("v8.0.0", page: "https://example.org/")) + "]");
        var newer = await Updates.Newer("0.1.0-alpha.5", feed);
        check(newer is { Version: "0.1.0-alpha.10", Page.Host: "github.com" }, "the newest published release wins; drafts, other names and foreign pages are ignored");
        check(feed.Seen is { RequestUri.Host: "api.github.com" } && feed.Seen.Headers.UserAgent.ToString() == "melo-connect" && feed.Seen.Headers.Authorization is null,
            "the update check sends no version, account or credential");
        check(await Updates.Newer("0.1.0-alpha.10", new Reply(HttpStatusCode.OK, "[" + Row("v0.1.0-alpha.10") + "]")) is null, "the installed release is not offered again");
        foreach (var reply in new[] { new Reply(HttpStatusCode.Forbidden, "{}"), new Reply(HttpStatusCode.OK, "{\"message\":1}"), new Reply(HttpStatusCode.OK, "<html>") })
        {
            string? code = null;
            try { await Updates.Newer("0.1.0", reply); }
            catch (SetupException error) { code = error.Code; }
            check(code == "update_unavailable", "an unusable update answer is reported, not treated as up to date");
        }
    }

    private static async Task Team()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "package.json"))) directory = directory.Parent;
        if (directory is null || Processes.Find("node") is not { } node || !File.Exists(Path.Combine(directory.FullName, "dist", "src", "activity.js")))
        {
            Console.WriteLine("SKIP dashboard against the melo server (build the Node project first)");
            return;
        }
        var route = new Route(node, [Path.Combine(directory.FullName, "connect", "Melo.Connect.Tests", "fixture", "mcp-team.mjs")]);
        var data = await Dashboard.Load(route, "alpha", CancellationToken.None);
        check(data.Server is { Version.Length: > 0, Schema: >= 7 }, "the server's version and schema are shown");
        check(data.Members.Select(member => (member.Name, member.Online)).Order().SequenceEqual([("alice", true), ("bob", true)]), "members come from their sessions and work");
        check(data.Sessions.Items.FirstOrDefault(item => item.Developer == "alice") is { Busy: true, State: "active", ChangedFiles: 2, Test: "npm test", TestOutcome: "passed" }, "sessions carry their latest test result");
        check(data.Work.Items is [{ Developer: "bob", Issue: 1, Status: "active" }], "unfinished work names its developer");
        check(data.Tasks.Items is [{ Priority: "high", Assignee: "bob" }, { WaitingFor.Count: 1 }], "tasks are listed by priority with what they wait for");
        check(data.Conflicts.Items is [{ Severity: "critical", FilesTotal: >= 1 } conflict] && conflict.Files.Contains("src/media.ts"), "overlapping changes are shown with their files");
        check(data.Requests.Items is [{ Kind: "review", From: "bob", Status: "pending" }], "requests waiting for the user are shown");
        check(data.Issues.Items is [{ Number: 1 }] && data.PullRequests.Items is [{ Number: 2, Draft: true }] && data.Builds.Items is [{ Conclusion: "success" }] && !data.Issues.Stale, "issues, pull requests and builds come from GitHub through melo");
        check(data.Handoffs.Items is [{ Author: "bob" }] && data.Activity.Items.Count >= 5, "the latest handoff and recent activity are listed");
        var hits = await Dashboard.Search(route, "alpha", "再接続の間隔", CancellationToken.None);
        check(hits is [{ Category: "design_decision" }] && (await Dashboard.Memory(route, "alpha", hits[0].Id, CancellationToken.None)).Contains("失敗ごとに倍"), "memory search returns entries whose text can be opened");
        string? denied = null;
        try { await Dashboard.Load(route, "outside", CancellationToken.None); }
        catch (MeloToolException error) { denied = error.Code; }
        check(denied == "not_available", "a project without access shows no partial data");

        // melo before structured errors: the tools it has still answer, and newer parts say that they need an update.
        var old = new Route(node, [Path.Combine(directory.FullName, "connect", "Melo.Connect.Tests", "fixture", "mcp-old.mjs")]);
        var basic = await Dashboard.Load(old, "alpha", CancellationToken.None);
        check(basic is { Sessions.State: SectionState.Unsupported, Tasks.State: SectionState.Unsupported, Conflicts.State: SectionState.Unsupported, Activity.State: SectionState.Unsupported,
            Issues.State: SectionState.Ready, Handoffs.State: SectionState.Ready, Builds: { State: SectionState.Failed } } && basic.Server.Version is null, "an older server shows what it has, and one failing part leaves the others");
    }
}
