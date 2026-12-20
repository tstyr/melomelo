using System.Text.Json;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record GitIdentity(string Name, string Email, string[] Overrides, string? Author, string? Committer);

public static partial class GitDiagnosis
{
    public static async Task<GitIdentity> Read(string folder)
    {
        var git = Processes.Find("git") ?? throw new SetupException("git_missing");
        async Task<string> Git(params string[] arguments)
        {
            var result = await Processes.Run(git, ["-C", folder, .. arguments]);
            return result.ExitCode == 0 ? result.Output.Trim() : "";
        }

        if (await Git("rev-parse", "--is-inside-work-tree") != "true") throw new SetupException("git_repository");
        var name = await Git("config", "--get", "user.name");
        var email = await Git("config", "--get", "user.email");
        string[] environment = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];
        var active = environment.Where(name => !string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name))).ToArray();
        var origin = await Git("remote", "get-url", "origin");
        var commit = await Git("rev-parse", "HEAD");
        var match = GitHubRemote().Match(origin);
        string? author = null, committer = null;
        if (match.Success && Regex.IsMatch(commit, "^[a-f0-9]{40}$") && Processes.Find("gh") is { } cli)
        {
            var repository = match.Groups[1].Value;
            if (repository.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) repository = repository[..^4];
            var response = await Processes.Run(cli, ["api", $"repos/{repository}/commits/{commit}", "--jq",
                "{author: .author.login, committer: .committer.login}"]);
            if (response.ExitCode == 0)
            {
                using var result = JsonDocument.Parse(response.Output);
                author = result.RootElement.GetProperty("author").GetString();
                committer = result.RootElement.GetProperty("committer").GetString();
            }
        }
        return new GitIdentity(name, email, active, author, committer);
    }

    [GeneratedRegex(@"\A(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([a-z0-9_.-]+/[a-z0-9_.-]+)\z", RegexOptions.IgnoreCase)]
    private static partial Regex GitHubRemote();
}
