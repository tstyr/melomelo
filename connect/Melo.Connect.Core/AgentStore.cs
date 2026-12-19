using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Melo.Connect.Core;

/// <summary>A repository folder whose sessions the developer chose to share, and the melo project that receives them.</summary>
public sealed record RepositoryBinding(string Root, Guid Workspace, string Project);

public sealed record TestRun(string Command, string Outcome, bool Observed);

/// <summary>The latest observation of one kind for one session. It holds no prompt, command line, output or transcript path.</summary>
public sealed record SessionMark(string Client, string Top, RepositoryBinding Binding, DateTimeOffset At,
    int? Process = null, DateTimeOffset? ProcessStarted = null, TestRun? Test = null);

public sealed record LocalTest(TestRun Run, DateTimeOffset At);

public sealed record LocalSession(Guid Id, string Client, string Top, RepositoryBinding Binding, DateTimeOffset StartedAt,
    DateTimeOffset ActivityAt, bool Busy, bool Ended, int? Process, DateTimeOffset? ProcessStarted, LocalTest[] Tests);

public sealed record AgentStatus(DateTimeOffset At, DateTimeOffset? LastSuccess, string? Error, int Sessions);

public sealed class AgentStore(WorkspaceStore workspaces)
{
    private static readonly StringComparison PathRule = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
    public WorkspaceStore Workspaces { get; } = workspaces;
    public string Root { get; } = Path.Combine(workspaces.Root, "agent");
    public string Backups => Path.Combine(Root, "backups");
    private string Settings => Path.Combine(Root, "repositories.json");
    private string Marks => Path.Combine(Root, "sessions");
    private string Status => Path.Combine(Root, "status.json");
    public string RunLock => Path.Combine(Root, "run.lock");

    public IReadOnlyList<RepositoryBinding> Bindings()
    {
        if (!File.Exists(Settings)) return [];
        try
        {
            if (new FileInfo(Settings).Length > 256 * 1024) throw new SetupException("agent_settings_corrupt");
            return JsonSerializer.Deserialize<RepositoryBinding[]>(File.ReadAllText(Settings), WorkspaceStore.Json) is { } items &&
                items.All(item => item is { Root.Length: > 0, Project.Length: > 0 })
                ? items : throw new SetupException("agent_settings_corrupt");
        }
        catch (JsonException) { throw new SetupException("agent_settings_corrupt"); }
    }

    public RepositoryBinding? For(string main) => Bindings().FirstOrDefault(item => string.Equals(item.Root, main, PathRule));

    public async Task<RepositoryBinding> Bind(string folder, Workspace workspace, string project)
    {
        var repository = Repositories.Find(folder) ?? throw new SetupException("git_repository");
        await WorkspaceStore.ProtectDirectory(Root);
        var binding = new RepositoryBinding(repository.Main, workspace.Id, project);
        Save([.. Bindings().Where(item => !string.Equals(item.Root, binding.Root, PathRule)), binding]);
        return binding;
    }

    public void Unbind(string main)
    {
        Save([.. Bindings().Where(item => !string.Equals(item.Root, main, PathRule))]);
        foreach (var session in Sessions().Where(item => string.Equals(item.Binding.Root, main, PathRule))) Forget(session.Id);
    }

    private void Save(RepositoryBinding[] bindings)
    {
        Directory.CreateDirectory(Root);
        WorkspaceStore.AtomicWrite(Settings, JsonSerializer.Serialize(bindings, WorkspaceStore.Json));
    }

    /// <summary>The client's own session identifier stays on this device. The shared one is derived from it.</summary>
    public static Guid SessionId(string client, string session, string project)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(string.Join('\n', "melo-session", client, session, project))).AsSpan(0, 16);
        // RFC 9562 version 8: the server accepts well-formed UUIDs only.
        bytes[6] = (byte)(bytes[6] & 0x0F | 0x80);
        bytes[8] = (byte)(bytes[8] & 0x3F | 0x80);
        return new(bytes, bigEndian: true);
    }

    // One small file per session and kind. Hooks may run at the same time, so each replaces only its own observation.
    internal void Mark(Guid session, string kind, SessionMark mark, bool keepFirst = false)
    {
        Directory.CreateDirectory(Marks);
        var destination = Path.Combine(Marks, $"{session:N}.{kind}.json");
        if (keepFirst && File.Exists(destination)) return;
        var temporary = destination + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(mark, WorkspaceStore.Wire), new UTF8Encoding(false));
        for (var attempt = 0; ; attempt++)
        {
            try { File.Move(temporary, destination, overwrite: true); return; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Another hook or the agent has the file open for a moment. The next hook repeats the observation.
                if (attempt == 4) { File.Delete(temporary); return; }
                Thread.Sleep(5 << attempt);
            }
        }
    }

    public IReadOnlyList<LocalSession> Sessions()
    {
        if (!Directory.Exists(Marks)) return [];
        var found = new Dictionary<Guid, List<(string Kind, SessionMark Mark)>>();
        foreach (var file in Directory.EnumerateFiles(Marks, "*.json"))
        {
            var parts = Path.GetFileName(file).Split('.');
            if (parts.Length != 3 || !Guid.TryParseExact(parts[0], "N", out var id)) continue;
            try
            {
                if (JsonSerializer.Deserialize<SessionMark>(File.ReadAllText(file), WorkspaceStore.Wire) is not { Binding: not null } mark) continue;
                if (!found.TryGetValue(id, out var marks)) found[id] = marks = [];
                marks.Add((parts[1], mark));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { }
        }
        return [.. found.Select(pair => Combine(pair.Key, pair.Value))];
    }

    private static LocalSession Combine(Guid id, List<(string Kind, SessionMark Mark)> marks)
    {
        DateTimeOffset? Last(params string[] kinds) => marks.Where(item => kinds.Contains(item.Kind)).Select(item => (DateTimeOffset?)item.Mark.At).Max();
        var latest = marks.MaxBy(item => item.Mark.At).Mark;
        var ended = Last("end");
        var resumed = Last("start", "active", "stop");
        var active = Last("active");
        var closed = ended is not null && (resumed is null || ended >= resumed);
        return new(id, latest.Client, latest.Top, latest.Binding, marks.Min(item => item.Mark.At), latest.At,
            !closed && active is not null && (Last("stop") is not { } stopped || active > stopped), closed,
            latest.Process, latest.ProcessStarted,
            [.. marks.Where(item => item.Mark.Test is not null).OrderByDescending(item => item.Mark.At).Take(5)
                .Select(item => new LocalTest(item.Mark.Test!, item.Mark.At))]);
    }

    public void Forget(Guid session)
    {
        if (!Directory.Exists(Marks)) return;
        foreach (var file in Directory.EnumerateFiles(Marks, $"{session:N}.*"))
            try { File.Delete(file); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    public AgentStatus? ReadStatus()
    {
        try { return File.Exists(Status) ? JsonSerializer.Deserialize<AgentStatus>(File.ReadAllText(Status), WorkspaceStore.Json) : null; }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    internal void WriteStatus(AgentStatus status)
    {
        try { WorkspaceStore.AtomicWrite(Status, JsonSerializer.Serialize(status, WorkspaceStore.Json), backup: false); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Held by the one running agent. Null means that another process already has it.</summary>
    public FileStream? TryLock()
    {
        Directory.CreateDirectory(Root);
        try { return File.Open(RunLock, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return null; }
    }
}

/// <summary>Locates a repository from its files alone, because hooks must not wait for a Git process.</summary>
public static class Repositories
{
    /// <summary>Top is the checkout that contains the folder. Main is the primary checkout, shared by every worktree.</summary>
    public static (string Top, string Main)? Find(string folder)
    {
        try
        {
            for (var current = new DirectoryInfo(Path.GetFullPath(folder)); current is not null; current = current.Parent)
            {
                var marker = Path.Combine(current.FullName, ".git");
                if (Directory.Exists(marker)) return (current.FullName, current.FullName);
                if (!File.Exists(marker)) continue;
                var text = File.ReadAllText(marker).Trim();
                if (!text.StartsWith("gitdir:", StringComparison.Ordinal)) return null;
                var directory = Path.GetFullPath(text[7..].Trim(), current.FullName);
                if (Elsewhere(directory, current)) return null;
                var shared = Path.Combine(directory, "commondir");
                // A submodule has no commondir and counts as a repository of its own.
                if (!File.Exists(shared)) return (current.FullName, current.FullName);
                var common = Path.TrimEndingDirectorySeparator(Path.GetFullPath(File.ReadAllText(shared).Trim(), directory));
                if (Elsewhere(common, current)) return null;
                return (current.FullName, Path.GetFileName(common) == ".git" ? Path.GetDirectoryName(common)! : common);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { }
        return null;
    }

    /// <summary>A crafted .git file could name a network share, and looking there would send the user's Windows sign-in to it.</summary>
    private static bool Elsewhere(string path, DirectoryInfo from) => path.StartsWith(@"\\", StringComparison.Ordinal) &&
        !string.Equals(Path.GetPathRoot(path), Path.GetPathRoot(from.FullName), StringComparison.OrdinalIgnoreCase);
}
