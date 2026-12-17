using System.Text.Json;

namespace Melo.Connect.Core;

public enum AiClient { Codex, Claude }
public enum Registration { NotInstalled, Unregistered, Registered, NameTaken, InvalidSettings }

public sealed class AiClients(WorkspaceStore store, SshSetup ssh)
{
    private static Tool? Find(AiClient client) => Processes.Find(client == AiClient.Codex ? "codex" : "claude");

    private static string ConfigFile(AiClient client)
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var chosen = Environment.GetEnvironmentVariable(client == AiClient.Codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR");
        return client == AiClient.Codex ? Path.Combine(chosen ?? Path.Combine(home, ".codex"), "config.toml")
            : Path.Combine(chosen ?? home, ".claude.json");
    }

    public async Task<Registration> Inspect(AiClient client, Workspace workspace)
    {
        var tool = Find(client);
        if (tool is null) return Registration.NotInstalled;
        try
        {
            if (client == AiClient.Codex)
            {
                var result = await Processes.Run(tool, ["mcp", "list", "--json"]);
                if (result.ExitCode != 0) return Registration.InvalidSettings;
                using var document = JsonDocument.Parse(result.Output);
                foreach (var entry in document.RootElement.EnumerateArray())
                    if (entry.GetProperty("name").GetString() == workspace.Alias)
                        return Match(entry.GetProperty("transport"), workspace);
                return Registration.Unregistered;
            }

            var file = ConfigFile(client);
            if (!File.Exists(file)) return Registration.Unregistered;
            using var config = JsonDocument.Parse(await File.ReadAllTextAsync(file));
            if (!config.RootElement.TryGetProperty("mcpServers", out var servers) ||
                !servers.TryGetProperty(workspace.Alias, out var server)) return Registration.Unregistered;
            return Match(server, workspace);
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or KeyNotFoundException)
        { return Registration.InvalidSettings; }
    }

    private Registration Match(JsonElement actual, Workspace workspace)
    {
        if (!actual.TryGetProperty("command", out var command) || !actual.TryGetProperty("args", out var args) ||
            args.ValueKind != JsonValueKind.Array) return Registration.NameTaken;
        Route route;
        try { route = ssh.RouteFor(workspace); }
        catch (SetupException) { return Registration.NameTaken; }
        return string.Equals(command.GetString(), route.Command.Path, OperatingSystem.IsWindows()
                   ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal) &&
               args.EnumerateArray().Select(argument => argument.GetString()).SequenceEqual(route.Arguments)
            ? Registration.Registered : Registration.NameTaken;
    }

    public async Task Change(AiClient client, Workspace workspace, string operation)
    {
        var tool = Find(client) ?? throw new SetupException("client_missing");
        var status = await Inspect(client, workspace);
        if (status == Registration.NameTaken) throw new SetupException("client_collision");
        if (status == Registration.InvalidSettings) throw new SetupException("client_corrupt");
        if (operation == "register" && status == Registration.Registered ||
            operation == "remove" && status == Registration.Unregistered) return;
        if (operation is not ("register" or "remove" or "repair")) throw new ArgumentException(nameof(operation));

        await Backup(client, workspace);
        string[] remove = client == AiClient.Codex ? ["mcp", "remove", workspace.Alias]
            : ["mcp", "remove", "--scope", "user", workspace.Alias];
        if (operation == "remove")
        {
            if ((await Processes.Run(tool, remove)).ExitCode != 0) throw new SetupException("client_registration_failed");
            return;
        }

        var report = await ssh.Probe(workspace);
        if (report.Code != "connected") throw new SetupException(report.Code);
        var route = ssh.RouteFor(workspace);
        string[] add = client == AiClient.Codex
            ? ["mcp", "add", workspace.Alias, "--", route.Command.Path, .. route.Arguments]
            : ["mcp", "add-json", "--scope", "user", workspace.Alias, JsonSerializer.Serialize(
                new { type = "stdio", command = route.Command.Path, args = route.Arguments })];
        var replacing = status == Registration.Registered;
        if (replacing && (await Processes.Run(tool, remove)).ExitCode != 0) throw new SetupException("client_registration_failed");
        try
        {
            if ((await Processes.Run(tool, add)).ExitCode != 0 ||
                await Inspect(client, workspace) != Registration.Registered) throw new SetupException("client_registration_failed");
        }
        catch
        {
            if (replacing && await Inspect(client, workspace) == Registration.Unregistered) await Processes.Run(tool, add);
            throw;
        }
    }

    private async Task Backup(AiClient client, Workspace workspace)
    {
        var file = ConfigFile(client);
        if (!File.Exists(file)) return;
        if (new FileInfo(file).Length > 10 * 1024 * 1024) throw new SetupException("client_backup_failed");
        var backups = Path.Combine(store.Folder(workspace), "backups");
        await WorkspaceStore.ProtectDirectory(backups);
        var backup = Path.Combine(backups,
            client + "-" + DateTime.UtcNow.ToString("yyyyMMddTHHmmssfff") + "-" + Guid.NewGuid().ToString("N") + ".backup");
        // Create a new local file in the restricted folder, without carrying the source ACL.
        await File.WriteAllBytesAsync(backup, await File.ReadAllBytesAsync(file));
    }
}
