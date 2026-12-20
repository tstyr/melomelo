using System.Globalization;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record ChangedFile(string Path, string Status, int? Additions, int? Deletions, int[][]? Ranges, string[]? Symbols);

/// <summary>Names, line numbers and declaration names only. File contents and diff text never leave this class.</summary>
public sealed partial record GitSnapshot(string Root, string? Repository, string? Branch, string? Head, string? Base,
    ChangedFile[] Files, int Omitted)
{
    private const int MaximumFiles = 200;
    private const int MaximumRanges = 40;
    // Every developer who shares sessions has these local files, so they say nothing about the work.
    private static readonly string[] Settings = [".claude/settings.local.json", ".codex/hooks.json"];

    public string Fingerprint() => string.Join('\n', [Branch ?? "", Head ?? "", Base ?? "", Omitted.ToString(CultureInfo.InvariantCulture),
        .. Files.Select(file => string.Join('|', file.Path, file.Status, file.Additions, file.Deletions,
            string.Join(',', (file.Ranges ?? []).Select(range => range[0] + "-" + range[1])), string.Join(',', file.Symbols ?? [])))]);

    public static async Task<GitSnapshot?> Read(string folder)
    {
        if (Processes.Find("git") is not { } git) return null;
        // Optional locks would make a background reader compete with the developer's own Git commands.
        async Task<string?> Git(params string[] arguments)
        {
            var result = await Processes.Run(git, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=off",
                "-C", folder, .. arguments], 20);
            return result.ExitCode == 0 ? result.Output : null;
        }

        if ((await Git("rev-parse", "--show-toplevel"))?.Trim() is not { Length: > 0 } root) return null;
        var branch = (await Git("symbolic-ref", "--short", "-q", "HEAD"))?.Trim();
        var head = Sha(await Git("rev-parse", "--verify", "-q", "HEAD"));
        var origin = (await Git("remote", "get-url", "origin"))?.Trim();
        string? mergeBase = null;
        if (head is not null)
            foreach (var candidate in new[] { "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master" })
                if ((mergeBase = Sha(await Git("merge-base", "HEAD", candidate))) is not null) break;
        mergeBase ??= head;

        var files = new List<ChangedFile>();
        var omitted = 0;
        if (mergeBase is not null)
        {
            var counted = Numstat(await Git("diff", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv", mergeBase, "--") ?? "");
            var usable = counted.Where(file => Safe(file.Path)).Take(MaximumFiles).ToArray();
            omitted += counted.Count - usable.Length;
            // Very large edits are reported by path. Their line lists would cost more than they explain.
            var detailed = usable.Where(file => (file.Additions ?? 0) + (file.Deletions ?? 0) is > 0 and <= 5000).Take(100).ToArray();
            var hunks = detailed.Length == 0 ? [] : Hunks(await Git(["diff", "--unified=0", "-M", "--no-color", "--no-ext-diff", "--no-textconv",
                mergeBase, "--", .. detailed.SelectMany(file => new[] { file.Previous, file.Path }).OfType<string>().Distinct()
                    .Select(path => ":(top,literal)" + path)]) ?? "");
            foreach (var file in usable)
            {
                hunks.TryGetValue(file.Path, out var changes);
                files.Add(new(file.Path, file.Previous is not null ? "renamed" : changes?.Status ?? "modified", file.Additions, file.Deletions,
                    changes?.Before.Take(MaximumRanges).Select(range => new[] { range.Start, range.End }).ToArray(),
                    changes is null || changes.Status == "deleted" ? null : Symbols(root, file.Path, changes.After)));
            }
        }
        var untracked = (await Git("ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/") ?? "")
            .Split('\0', StringSplitOptions.RemoveEmptyEntries);
        foreach (var path in untracked.Where(path => !Settings.Contains(path)))
            if (files.Count < MaximumFiles && Safe(path)) files.Add(new(path, "untracked", null, null, null, null));
            else omitted++;
        return new(Path.GetFullPath(root), Repo(origin), string.IsNullOrEmpty(branch) ? null : branch, head, mergeBase, [.. files], omitted);
    }

    private static string? Sha(string? value) => value?.Trim() is { } text && ShaPattern().IsMatch(text) ? text : null;

    public static string? Repo(string? origin)
    {
        var match = Remote().Match(origin ?? "");
        if (!match.Success) return null;
        var name = match.Groups[1].Value;
        return (name.EndsWith(".git", StringComparison.OrdinalIgnoreCase) ? name[..^4] : name).ToLowerInvariant();
    }

    /// <summary>Mirrors the server's path rules, so one unusual file name cannot reject a whole report.</summary>
    internal static bool Safe(string path) => path.Length is > 0 and <= 260 && !path.Any(char.IsControl) && !path.Contains('\\') &&
        !path.Contains('=') && path[0] is not ('/' or '~') && !DriveOrColon().IsMatch(path) &&
        path.Split('/').All(part => part is not ("" or "." or ".."));

    private sealed record Counted(string Path, string? Previous, int? Additions, int? Deletions);

    private static List<Counted> Numstat(string output)
    {
        var result = new List<Counted>();
        var fields = output.Split('\0');
        for (var index = 0; index < fields.Length; index++)
        {
            var columns = fields[index].TrimStart('\n').Split('\t', 3);
            if (columns.Length != 3) continue;
            int? Number(string value) => int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
            // A rename leaves the third column empty and puts both names into the next two fields.
            if (columns[2].Length > 0) result.Add(new(columns[2], null, Number(columns[0]), Number(columns[1])));
            else if (index + 2 < fields.Length) result.Add(new(fields[index + 2], fields[(index += 2) - 1], Number(columns[0]), Number(columns[1])));
        }
        return result;
    }

    internal sealed class Changes
    {
        public string Status = "modified";
        public List<(int Start, int End)> Before { get; } = [];
        public List<(int Start, int End)> After { get; } = [];
    }

    internal static Dictionary<string, Changes> Hunks(string diff)
    {
        var result = new Dictionary<string, Changes>(StringComparer.Ordinal);
        Changes? current = null;
        string? removed = null;
        var status = "modified";
        var remaining = 0;
        foreach (var raw in diff.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            // Skip changed lines by count, so content that looks like a header is never parsed as one.
            if (remaining > 0 && line.Length > 0 && line[0] is '+' or '-' && remaining-- > 0) continue;
            if (line.StartsWith("diff --git ", StringComparison.Ordinal)) { current = null; removed = null; status = "modified"; }
            else if (line.StartsWith("new file", StringComparison.Ordinal)) status = "added";
            else if (line.StartsWith("deleted file", StringComparison.Ordinal)) status = "deleted";
            else if (line.StartsWith("--- ", StringComparison.Ordinal)) removed = Name(line[4..], "a/");
            else if (line.StartsWith("+++ ", StringComparison.Ordinal))
            {
                if ((Name(line[4..], "b/") ?? removed) is { } name) result[name] = current = new Changes { Status = status };
            }
            else if (current is not null && Hunk().Match(line) is { Success: true } match)
            {
                int Value(int group, int fallback) => match.Groups[group].Success
                    ? int.Parse(match.Groups[group].Value, CultureInfo.InvariantCulture) : fallback;
                int before = Value(1, 0), beforeCount = Value(2, 1), after = Value(3, 0), afterCount = Value(4, 1);
                remaining = beforeCount + afterCount;
                current.Before.Add((before, before + Math.Max(beforeCount, 1) - 1));
                current.After.Add((after, after + Math.Max(afterCount, 1) - 1));
            }
        }
        return result;
    }

    private static string? Name(string value, string prefix)
    {
        var text = value.TrimEnd('\t');
        if (text == "/dev/null") return null;
        return text.StartsWith(prefix, StringComparison.Ordinal) ? text[prefix.Length..] : null;
    }

    private static string[]? Symbols(string root, string path, List<(int, int)> ranges)
    {
        try
        {
            var full = Path.GetFullPath(Path.Combine(root, path));
            if (!full.StartsWith(Path.GetFullPath(root) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return null;
            var info = new FileInfo(full);
            if (!info.Exists || info.Length > 512 * 1024 || info.LinkTarget is not null) return null;
            var names = CodeOutline.Parse(path, File.ReadAllText(full)) is { } outline ? CodeOutline.Enclosing(outline, ranges) : null;
            return names?.Where(name => name.Length <= 160).ToArray();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return null; }
    }

    [GeneratedRegex(@"\A[a-f0-9]{40}\z")] private static partial Regex ShaPattern();
    [GeneratedRegex(@"\A(?:https://(?:[^@/]+@)?github\.com/|git@github\.com:|ssh://git@github\.com/)([a-z0-9_.-]+/[a-z0-9_.-]+?)/?\z", RegexOptions.IgnoreCase)]
    private static partial Regex Remote();
    [GeneratedRegex(@"^[A-Za-z]:")] private static partial Regex DriveOrColon();
    [GeneratedRegex(@"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")] private static partial Regex Hunk();
}
