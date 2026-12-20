using System.Text.Json;

namespace Melo.Connect.Core;

public enum SectionState { Ready, Unsupported, Failed }

/// <summary>One part of the dashboard. A part that fails or that the server lacks never hides the others.</summary>
public sealed record Section<T>(SectionState State, IReadOnlyList<T> Items, string? Error = null, bool Stale = false, DateTimeOffset? FetchedAt = null);

public sealed record TeamMember(string Name, bool Online, int Sessions, DateTimeOffset? LastSeen);
public sealed record TeamSession(string Id, string Developer, string Client, string State, bool Busy, string? Branch, int? Issue, int? PullRequest,
    int ChangedFiles, string? BlockedReason, DateTimeOffset LastActivity, string? Test, string? TestOutcome);
public sealed record TeamWork(int Id, string Developer, string Title, string Status, string? Branch, int? Issue, DateTimeOffset Updated);
public sealed record TeamTask(int Id, string Title, string Status, string Priority, string? Assignee, int? Issue, IReadOnlyList<int> WaitingFor);
public sealed record TeamConflict(string Severity, string First, string Second, IReadOnlyList<string> Kinds, IReadOnlyList<string> Files, int FilesTotal);
public sealed record TeamRequest(int Id, string Kind, string Status, string From, string Body, int? Task, DateTimeOffset Created);
public sealed record TeamIssue(int Number, string Title, IReadOnlyList<string> People, string Url, bool Waiting, bool Draft, DateTimeOffset Updated);
public sealed record TeamBuild(string Name, string Status, string? Conclusion, string? Ref, string Url, DateTimeOffset Updated);
public sealed record TeamHandoff(int Id, int Work, string Author, string Summary, DateTimeOffset Created);
public sealed record TeamActivity(DateTimeOffset At, string Developer, string Action, string Title);
public sealed record MemoryHit(int Id, string Title, string Summary, string Category, DateTimeOffset Updated, string Certainty);
public sealed record ServerState(string? Version, int? Schema, bool Stale, string? GitHubError, DateTimeOffset? SyncedAt);

public sealed record DashboardData(string Project, DateTimeOffset LoadedAt, ServerState Server, IReadOnlyList<TeamMember> Members,
    Section<TeamSession> Sessions, Section<TeamWork> Work, Section<TeamTask> Tasks, Section<TeamConflict> Conflicts, Section<TeamRequest> Requests,
    Section<TeamIssue> Issues, Section<TeamIssue> PullRequests, Section<TeamBuild> Builds, Section<TeamHandoff> Handoffs, Section<TeamActivity> Activity);

/// <summary>Reads the team's state over one connection. Every call only reads.</summary>
public static class Dashboard
{
    private delegate Task<JsonElement> Call(string tool, object arguments);

    public static async Task<DashboardData> Load(Route route, string project, CancellationToken cancellation)
    {
        await using var client = await MeloClient.Connect(route, cancellation);
        Task<JsonElement> call(string tool, object arguments) => client.Call(tool, arguments, cancellation);
        var features = new HashSet<string>();
        string? version = null;
        int? schema = null;
        try
        {
            var server = (await call("get_connection_status", new { })).GetProperty("server");
            version = Text(server, "version");
            schema = Number(server, "schema_version");
            foreach (var feature in server.GetProperty("features").EnumerateArray()) features.Add(feature.GetString() ?? "");
        }
        // Servers before 0.1.0-alpha.5 do not have this tool. Their older sections still load.
        catch (MeloToolException) { }

        var target = new { project_id = project };
        // Without access to the project nothing below can succeed, so this failure ends the load.
        var status = await call("get_project_status", target);
        var sessions = await Read(call, features, "sessions", "list_sessions", target, Session);
        // People look for who is working now, so live sessions come before ended ones.
        sessions = sessions with { Items = [.. sessions.Items.OrderBy(item => item.State switch { "blocked" => 0, "active" => 1, "idle" => 2, _ => 3 }).ThenByDescending(item => item.LastActivity)] };
        var work = await Read(call, features, null, "list_active_work", target, Work);
        var data = new DashboardData(project, DateTimeOffset.UtcNow,
            new(version, schema, Flag(status, "stale"), Text(status, "error"), Time(status, "fetched_at")), Members(sessions.Items, work.Items),
            sessions, work,
            await Read(call, features, "tasks", "list_tasks", target, TaskRow),
            await Read(call, features, "conflicts", "check_conflicts", new { project_id = project, min_severity = "warning" }, Conflict),
            await Read(call, features, "tasks", "list_requests", target, Request),
            await Read(call, features, null, "list_issues", target, Issue),
            await Read(call, features, null, "list_pull_requests", target, Issue),
            await Read(call, features, null, "get_build_status", target, Build),
            await Read(call, features, null, "list_handoffs", new { project_id = project, limit = 5 }, Handoff),
            await Read(call, features, "activity", "list_activity", target, Activity));
        return data;
    }

    public static async Task<IReadOnlyList<MemoryHit>> Search(Route route, string project, string query, CancellationToken cancellation)
    {
        await using var client = await MeloClient.Connect(route, cancellation);
        return Items(await client.Call("search_memory", new { project_id = project, query }, cancellation)).Select(row =>
            new MemoryHit(Number(row, "memory_id") ?? 0, Text(row, "title") ?? "", Text(row, "summary") ?? "", Text(row, "category") ?? "",
                Time(row, "updated_at") ?? default, Text(row, "certainty") ?? "")).ToArray();
    }

    public static async Task<string> Memory(Route route, string project, int id, CancellationToken cancellation)
    {
        await using var client = await MeloClient.Connect(route, cancellation);
        var entry = await client.Call("get_memory", new { project_id = project, memory_id = id }, cancellation);
        return string.Join("\n\n", new[] { Text(entry, "body"), Text(entry, "rationale") }.Where(text => !string.IsNullOrWhiteSpace(text)));
    }

    private static async Task<Section<T>> Read<T>(Call call, HashSet<string> features, string? feature, string tool, object arguments, Func<JsonElement, T> convert)
    {
        if (feature is not null && !features.Contains(feature)) return new(SectionState.Unsupported, []);
        try
        {
            var data = await call(tool, arguments);
            return new(SectionState.Ready, Items(data).Select(convert).ToArray(), data.ValueKind == JsonValueKind.Object ? Text(data, "error") : null,
                data.ValueKind == JsonValueKind.Object && Flag(data, "stale"), data.ValueKind == JsonValueKind.Object ? Time(data, "fetched_at") : null);
        }
        catch (MeloToolException error) { return new(SectionState.Failed, [], error.Code); }
        // An answer in an unknown shape costs this section only.
        catch (Exception error) when (error is KeyNotFoundException or InvalidOperationException or FormatException) { return new(SectionState.Failed, [], "mcp_protocol"); }
    }

    /// <summary>Lists arrive bare, under "items", or under "data" with their GitHub freshness.</summary>
    private static IEnumerable<JsonElement> Items(JsonElement data)
    {
        if (data.ValueKind == JsonValueKind.Object) data = data.TryGetProperty("items", out var items) ? items : data.GetProperty("data");
        if (data.ValueKind == JsonValueKind.Object) data = data.GetProperty("items");
        return data.EnumerateArray();
    }

    private static TeamMember[] Members(IReadOnlyList<TeamSession> sessions, IReadOnlyList<TeamWork> work) => [.. sessions
        .Select(item => (item.Developer, Live: item.State is "active" or "idle" or "blocked", Seen: (DateTimeOffset?)item.LastActivity, Session: 1))
        .Concat(work.Select(item => (item.Developer, Live: false, Seen: (DateTimeOffset?)item.Updated, Session: 0)))
        .Where(item => item.Developer.Length > 0).GroupBy(item => item.Developer)
        .Select(group => new TeamMember(group.Key, group.Any(item => item.Live), group.Count(item => item.Live), group.Max(item => item.Seen)))
        .OrderByDescending(member => member.Online).ThenByDescending(member => member.LastSeen)];

    private static TeamSession Session(JsonElement row)
    {
        var test = row.TryGetProperty("tests", out var tests) && tests.ValueKind == JsonValueKind.Array
            ? tests.EnumerateArray().OrderByDescending(item => Time(item, "at") ?? default).FirstOrDefault() : default;
        return new(Text(row, "session_id") ?? "", Text(row, "developer") ?? "", Text(row, "client") ?? "", Text(row, "state") ?? "", Flag(row, "busy"), Text(row, "branch"),
            Number(row, "issue"), Number(row, "pull_request"), Number(row, "changed_files") ?? 0, Text(row, "blocked_reason"), Time(row, "last_activity_at") ?? default,
            test.ValueKind == JsonValueKind.Object ? Text(test, "command") : null, test.ValueKind == JsonValueKind.Object ? Text(test, "outcome") : null);
    }

    private static TeamWork Work(JsonElement row) => new(Number(row, "id") ?? 0, Text(row, "developer") ?? "", Text(row, "title") ?? "", Text(row, "status") ?? "",
        Text(row, "branch"), Number(row, "issue"), Time(row, "updated_at") ?? default);

    private static TeamTask TaskRow(JsonElement row) => new(Number(row, "task_id") ?? 0, Text(row, "title") ?? "", Text(row, "status") ?? "", Text(row, "priority") ?? "",
        Text(row, "assignee"), Number(row, "issue"), [.. row.GetProperty("waiting_for").EnumerateArray().Select(item => item.GetInt32())]);

    private static TeamConflict Conflict(JsonElement row)
    {
        var sides = row.GetProperty("sessions").EnumerateArray().Select(side => Text(side, "developer") + " · " + (Text(side, "branch") ?? Text(side, "client"))).ToArray();
        return new(Text(row, "severity") ?? "", sides[0], sides[1], Strings(row, "kinds"),
            [.. row.GetProperty("files").EnumerateArray().Select(file => Text(file, "path") ?? "").Take(5)], Number(row, "files_total") ?? 0);
    }

    private static TeamRequest Request(JsonElement row) => new(Number(row, "collaboration_request_id") ?? 0, Text(row, "kind") ?? "", Text(row, "status") ?? "",
        Text(row, "from") ?? "", Text(row, "body") ?? "", Number(row, "task_id"), Time(row, "created_at") ?? default);

    private static TeamIssue Issue(JsonElement row)
    {
        var people = Strings(row, "assignees");
        return new(Number(row, "number") ?? 0, Text(row, "title") ?? "", people.Count > 0 ? people : Text(row, "author") is { } author ? [author] : [],
            Text(row, "url") ?? "", Flag(row, "review_waiting"), Flag(row, "draft"), Time(row, "updated_at") ?? default);
    }

    private static TeamBuild Build(JsonElement row) => new(Text(row, "name") ?? "", Text(row, "status") ?? "", Text(row, "conclusion"), Text(row, "ref"),
        Text(row, "url") ?? "", Time(row, "updated_at") ?? default);

    private static TeamHandoff Handoff(JsonElement row) => new(Number(row, "id") ?? 0, Number(row, "work_id") ?? 0, Text(row, "author") ?? "", Text(row, "summary") ?? "",
        Time(row, "created_at") ?? default);

    private static TeamActivity Activity(JsonElement row) => new(Time(row, "at") ?? default, Text(row, "developer") ?? "", Text(row, "action") ?? "", Text(row, "title") ?? "");

    private static string? Text(JsonElement row, string name) =>
        row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    private static int? Number(JsonElement row, string name) =>
        row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) ? number : null;
    private static bool Flag(JsonElement row, string name) => row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.True;
    private static DateTimeOffset? Time(JsonElement row, string name) =>
        row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String && value.TryGetDateTimeOffset(out var time) ? time : null;
    private static IReadOnlyList<string> Strings(JsonElement row, string name) => row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Array
        ? [.. value.EnumerateArray().Select(item => item.GetString() ?? "")] : [];
}
