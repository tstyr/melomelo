using System.Text;
using System.Text.Json;

namespace Melo.Connect.Core;

public sealed record SyncReply(bool Accepted, long Sequence, bool Refused = false);

/// <summary>Sends the reports of one workspace over a single short connection. It throws when the connection fails.</summary>
public delegate Task<IReadOnlyList<SyncReply>> SendReports(Guid workspace, IReadOnlyList<Dictionary<string, object?>> reports, CancellationToken cancellation);

/// <summary>
/// Reports the sessions that hooks recorded. The latest snapshot of each session is the whole queue: it is built again
/// on every attempt, so a long network outage costs one report per session and never replays history.
/// </summary>
public sealed class SessionAgent(AgentStore store, SendReports send, Func<string, Task<GitSnapshot?>>? git = null,
    Func<DateTimeOffset>? clock = null, Func<int, DateTimeOffset, bool>? gone = null)
{
    private const int MaximumReport = 90_000;
    private static readonly TimeSpan Quiet = TimeSpan.FromMinutes(15);
    private readonly Func<string, Task<GitSnapshot?>> git = git ?? GitSnapshot.Read;
    private readonly Func<DateTimeOffset> clock = clock ?? (() => DateTimeOffset.UtcNow);
    private readonly Func<int, DateTimeOffset, bool> gone = gone ?? ClientProcess.Gone;
    private readonly Dictionary<Guid, Sent> sent = [];
    private readonly Dictionary<Guid, (int Failures, DateTimeOffset Until)> paused = [];
    private readonly Dictionary<string, (DateTimeOffset At, GitSnapshot? Value)> snapshots = [];
    private DateTimeOffset? lastSuccess;
    private string? lastError;

    private sealed class Sent
    {
        public long Sequence;
        public DateTimeOffset At;
        public string? Files;
        public string? State;
        public DateTimeOffset RefusedUntil;
    }

    /// <summary>Returns the number of sessions that still need the agent.</summary>
    public async Task<int> Tick(CancellationToken cancellation)
    {
        var now = clock();
        var sessions = new List<LocalSession>();
        foreach (var session in store.Sessions())
        {
            // Nobody can act on a report this old, and the server has shown the session as disconnected since.
            if (now - session.ActivityAt > TimeSpan.FromDays(3)) { store.Forget(session.Id); sent.Remove(session.Id); continue; }
            var silent = now - session.ActivityAt > (session.Busy ? TimeSpan.FromHours(12) : TimeSpan.FromHours(4));
            var lost = session is { Process: { } process, ProcessStarted: { } started } && gone(process, started);
            sessions.Add(session.Ended || !silent && !lost ? session : session with { Ended = true, Busy = false });
        }
        foreach (var id in sent.Keys.Except(sessions.Select(item => item.Id)).ToArray()) sent.Remove(id);

        var reported = false;
        foreach (var group in sessions.GroupBy(item => item.Binding.Workspace))
        {
            if (paused.TryGetValue(group.Key, out var pause) && pause.Until > now) continue;
            var reports = new List<(LocalSession Session, Dictionary<string, object?> Report, string? Files, string State)>();
            foreach (var session in group)
                if (await Build(session, now) is { } report) reports.Add((session, report.Report, report.Files, report.State));
            if (reports.Count == 0) continue;
            reported = true;
            try
            {
                var replies = await send(group.Key, [.. reports.Select(item => item.Report)], cancellation);
                for (var index = 0; index < replies.Count; index++) Accept(reports[index].Session, reports[index].Files, reports[index].State, replies[index], now);
                paused.Remove(group.Key);
                (lastSuccess, lastError) = (now, null);
            }
            catch (Exception error) when (error is SetupException or MeloToolException or IOException or JsonException or InvalidOperationException
                or KeyNotFoundException or TimeoutException or System.ComponentModel.Win32Exception
                || error is OperationCanceledException && !cancellation.IsCancellationRequested)
            {
                var failures = pause.Failures + 1;
                // Nothing on this device changes a refusal, so it waits the longest. Network errors start at 15 seconds.
                var refused = error is MeloToolException { Retryable: false };
                paused[group.Key] = (failures, now + TimeSpan.FromSeconds(refused ? 900 : Math.Min(900, 15 * Math.Pow(2, Math.Min(failures - 1, 6)))));
                lastError = error switch { SetupException setup => setup.Code, MeloToolException tool => tool.Code,
                    OperationCanceledException or TimeoutException => "mcp_timeout", _ => "melo_offline" };
            }
        }
        foreach (var top in snapshots.Keys.Except(sessions.Select(item => item.Top)).ToArray()) snapshots.Remove(top);
        if (reported) store.WriteStatus(new(now, lastSuccess, lastError, sessions.Count(item => !item.Ended)));
        return sessions.Count;
    }

    private void Accept(LocalSession session, string? files, string state, SyncReply reply, DateTimeOffset now)
    {
        if (!sent.TryGetValue(session.Id, out var previous)) sent[session.Id] = previous = new();
        previous.Sequence = Math.Max(previous.Sequence, reply.Sequence);
        if (reply.Refused) { previous.RefusedUntil = now + Quiet; return; }
        // A device clock that went back produced an old number. The next tick sends the same state above the server's number.
        if (!reply.Accepted) { previous.State = null; return; }
        if (session.Ended) { store.Forget(session.Id); sent.Remove(session.Id); return; }
        (previous.At, previous.State) = (now, state);
        previous.Files = files ?? previous.Files;
    }

    private async Task<(Dictionary<string, object?> Report, string? Files, string State)?> Build(LocalSession session, DateTimeOffset now)
    {
        if (sent.TryGetValue(session.Id, out var previous) && previous.RefusedUntil > now) return null;
        var idle = !session.Busy && now - session.ActivityAt > Quiet;
        var heartbeat = idle ? 600 : 120;
        var state = string.Join('|', session.Ended, session.Busy, idle, string.Join(',', session.Tests.Select(test => test.Run + "@" + test.At.Ticks)));
        var since = previous?.State is null ? TimeSpan.MaxValue : now - previous.At;
        var due = since >= TimeSpan.FromSeconds(heartbeat);
        if (!due && session.Ended) due = true;
        if (!due && state != previous!.State) due = since >= TimeSpan.FromSeconds(20);
        var looked = since >= TimeSpan.FromSeconds(60) && session.ActivityAt > previous?.At;
        if (!due && !looked) return null;

        var snapshot = await Snapshot(session.Top, now);
        var files = snapshot?.Fingerprint();
        if (!due && files == previous?.Files) return null;

        var sequence = Math.Max((previous?.Sequence ?? 0) + 1, now.ToUnixTimeMilliseconds());
        var report = new Dictionary<string, object?> {
            ["project_id"] = session.Binding.Project, ["session_id"] = session.Id, ["sequence"] = sequence, ["client"] = session.Client,
            ["source"] = "local_agent", ["heartbeat_seconds"] = heartbeat, ["started_at"] = session.StartedAt.UtcDateTime,
            ["activity_at"] = session.ActivityAt.UtcDateTime, ["state"] = session.Ended ? "closed" : "running", ["busy"] = session.Busy,
            ["tests"] = session.Tests.Select(test => new { command = test.Run.Command, outcome = test.Run.Outcome, observed = test.Run.Observed,
                at = test.At.UtcDateTime }).ToArray()
        };
        if (snapshot is not null)
        {
            if (snapshot.Branch is { } branch && ValidBranch(branch)) report["branch"] = branch;
            if (snapshot.Head is { } head) report["head"] = head;
            if (snapshot.Base is { } start) report["base"] = start;
            // The server keeps the last file list, so an unchanged one is not sent again.
            if (files != previous?.Files) Attach(report, snapshot);
        }
        return (report, files, state);
    }

    private async Task<GitSnapshot?> Snapshot(string top, DateTimeOffset now)
    {
        if (snapshots.TryGetValue(top, out var cached) && now - cached.At < TimeSpan.FromSeconds(30)) return cached.Value;
        GitSnapshot? value;
        try { value = await git(top); }
        catch (Exception error) when (error is IOException or TimeoutException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        { value = cached.Value; }
        snapshots[top] = (now, value);
        return value;
    }

    /// <summary>Keeps a report inside the server's message limit. Line details go first, then file names, which are counted instead.</summary>
    internal static void Attach(Dictionary<string, object?> report, GitSnapshot snapshot)
    {
        foreach (var (names, details) in new[] { (200, 200), (200, 60), (200, 20), (200, 0), (80, 0), (0, 0) })
        {
            report["files"] = snapshot.Files.Take(names).Select((file, index) => index < details ? file : file with { Ranges = null, Symbols = null }).ToArray();
            report["files_omitted"] = snapshot.Omitted + Math.Max(0, snapshot.Files.Length - names);
            if (Encoding.UTF8.GetByteCount(JsonSerializer.Serialize(report, WorkspaceStore.Wire)) <= MaximumReport) return;
        }
    }

    /// <summary>The server's branch rule. A branch outside it is left out, because it would reject the whole report.</summary>
    internal static bool ValidBranch(string name) => name.Length is > 0 and <= 150 && name is not ("@" or "HEAD") && !name.EndsWith('.') &&
        !name.Contains("..") && !name.Contains("@{") && !name.Any(letter => char.IsControl(letter) || char.IsWhiteSpace(letter) || @"\~^:?*[]".Contains(letter)) &&
        name.Split('/').All(part => part.Length > 0 && part[0] != '.' && !part.EndsWith(".lock", StringComparison.Ordinal));

    /// <summary>The production route: the workspace's own verified SSH profile.</summary>
    public static SendReports Over(WorkspaceStore workspaces, SshSetup ssh) => async (workspace, reports, cancellation) =>
    {
        var target = workspaces.Load().FirstOrDefault(item => item.Id == workspace) ?? throw new SetupException("workspace_missing");
        return await Deliver(ssh.RouteFor(target), reports, cancellation);
    };

    public static async Task<IReadOnlyList<SyncReply>> Deliver(Route route, IReadOnlyList<Dictionary<string, object?>> reports, CancellationToken cancellation)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        limit.CancelAfter(TimeSpan.FromSeconds(45));
        await using var melo = await MeloClient.Connect(route, limit.Token);
        var replies = new List<SyncReply>();
        MeloToolException? refused = null;
        foreach (var report in reports)
        {
            try
            {
                var reply = await melo.Call("sync_session", report, limit.Token);
                replies.Add(new(reply.GetProperty("accepted").GetBoolean(), reply.GetProperty("sequence").GetInt64()));
            }
            // One refused project must not hold back the others on the same server.
            catch (MeloToolException error) when (!error.Retryable) { refused = error; replies.Add(new(false, 0, Refused: true)); }
        }
        return refused is not null && replies.All(reply => reply.Refused) ? throw refused : replies;
    }
}
