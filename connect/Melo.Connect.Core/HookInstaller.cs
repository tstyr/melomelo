using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Melo.Connect.Core;

public enum HookScope { Project, User }
public enum HookState { Missing, Installed, Outdated, Invalid }

/// <summary>Adds and removes melo's own entries in the hook settings of one client, in the one scope the user picked.</summary>
public sealed class HookInstaller(AgentStore store, string agent, string? home = null)
{
    private static readonly JsonSerializerOptions Format = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly string home = home ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    // Both clients document these events. Newer ones, such as Interrupt, are left out because an older client may not know them.
    private static string[] Events(AiClient client) => client == AiClient.Claude
        ? ["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"]
        : ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];

    public string SettingsFile(AiClient client, HookScope scope, string? repository)
    {
        if (scope == HookScope.Project)
        {
            var root = Repositories.Find(repository ?? throw new SetupException("git_repository"))?.Top ?? throw new SetupException("git_repository");
            return client == AiClient.Claude ? Path.Combine(root, ".claude", "settings.local.json") : Path.Combine(root, ".codex", "hooks.json");
        }
        return client == AiClient.Claude
            ? Path.Combine(Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") ?? Path.Combine(home, ".claude"), "settings.json")
            : Path.Combine(Environment.GetEnvironmentVariable("CODEX_HOME") ?? Path.Combine(home, ".codex"), "hooks.json");
    }

    public HookState Inspect(AiClient client, HookScope scope, string? repository)
    {
        try
        {
            if (Read(SettingsFile(client, scope, repository)) is not { } settings || settings["hooks"] is not JsonObject hooks) return HookState.Missing;
            var mine = hooks.SelectMany(pair => Handlers(pair.Value).Where(Ours).Select(handler => (pair.Key, Handler: handler))).ToArray();
            if (mine.Length == 0) return HookState.Missing;
            var expected = Events(client);
            return mine.Length == expected.Length && expected.All(name => mine.Any(item => item.Key == name &&
                JsonNode.DeepEquals(item.Handler, Handler(client, name)))) ? HookState.Installed : HookState.Outdated;
        }
        catch (SetupException error) when (error.Code == "client_corrupt") { return HookState.Invalid; }
    }

    /// <summary>Returns the changed file. Other hooks and settings keep their values and order.</summary>
    public async Task<string> Install(AiClient client, HookScope scope, string? repository)
    {
        if (!File.Exists(agent)) throw new SetupException("agent_missing");
        if (client == AiClient.Codex && agent.Any(char.IsWhiteSpace)) throw new SetupException("agent_path_spaces");
        var file = SettingsFile(client, scope, repository);
        if (Inspect(client, scope, repository) == HookState.Installed) return file;
        var settings = Read(file) ?? [];
        if (settings["hooks"] is not (null or JsonObject)) throw new SetupException("client_corrupt");
        RemoveOurs(settings);
        if (settings["hooks"] is not JsonObject hooks) settings["hooks"] = hooks = [];
        foreach (var name in Events(client))
        {
            if (hooks[name] is null) hooks[name] = new JsonArray();
            if (hooks[name] is not JsonArray groups) throw new SetupException("client_corrupt");
            groups.Add(new JsonObject { ["hooks"] = new JsonArray(Handler(client, name)) });
        }
        await Write(client, scope, file, settings);
        return file;
    }

    public async Task<bool> Remove(AiClient client, HookScope scope, string? repository)
    {
        var file = SettingsFile(client, scope, repository);
        if (Read(file) is not { } settings || !RemoveOurs(settings)) return false;
        await Write(client, scope, file, settings);
        return true;
    }

    private JsonObject Handler(AiClient client, string name)
    {
        // Codex reads the Stop result, and neither client waits for background hooks while it closes.
        var background = name is not ("SessionEnd" or "Stop");
        var handler = new JsonObject { ["type"] = "command" };
        if (client == AiClient.Claude)
        {
            handler["command"] = agent;
            handler["args"] = new JsonArray("hook", "claude");
        }
        else handler["command"] = agent + " hook codex";
        handler["timeout"] = name == "SessionEnd" ? 3 : 10;
        if (background) handler["async"] = true;
        return handler;
    }

    private static IEnumerable<JsonObject> Handlers(JsonNode? groups) => (groups as JsonArray ?? []).OfType<JsonObject>()
        .SelectMany(group => group["hooks"] as JsonArray ?? []).OfType<JsonObject>();

    private static bool Ours(JsonObject handler)
    {
        static string? Text(JsonNode? node) => node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        if (Text(handler["command"]) is not { } command) return false;
        var claude = handler["args"] is JsonArray { Count: 2 } args && Text(args[0]) == "hook" && Text(args[1]) == "claude";
        var program = claude ? command : command.EndsWith(" hook codex", StringComparison.Ordinal) ? command[..^11] : null;
        return program is not null && Path.GetFileNameWithoutExtension(program.Replace('\\', '/').Split('/')[^1]) == "melo-agent";
    }

    private static bool RemoveOurs(JsonObject settings)
    {
        if (settings["hooks"] is not JsonObject hooks) return false;
        var changed = false;
        foreach (var (name, value) in hooks.ToArray())
        {
            if (value is not JsonArray groups) continue;
            var found = false;
            foreach (var group in groups.OfType<JsonObject>().ToArray())
            {
                if (group["hooks"] is not JsonArray handlers) continue;
                var mine = handlers.OfType<JsonObject>().Where(Ours).ToArray();
                foreach (var handler in mine) handlers.Remove(handler);
                if (mine.Length == 0) continue;
                changed = found = true;
                if (handlers.Count == 0) groups.Remove(group);
            }
            if (found && groups.Count == 0) hooks.Remove(name);
        }
        if (changed && hooks.Count == 0) settings.Remove("hooks");
        return changed;
    }

    private static string Target(string file) => File.Exists(file) && File.ResolveLinkTarget(file, returnFinalTarget: true) is { } link ? link.FullName : file;

    private static JsonObject? Read(string file)
    {
        if (!File.Exists(file)) return null;
        try
        {
            var text = File.ReadAllText(file);
            if (string.IsNullOrWhiteSpace(text)) return [];
            var settings = JsonNode.Parse(text) as JsonObject ?? throw new SetupException("client_corrupt");
            // Repeated names surface only on access. Refuse them, because saving would drop one of the values.
            _ = settings.ToArray();
            if (settings["hooks"] is JsonObject hooks) _ = hooks.ToArray();
            return settings;
        }
        catch (Exception error) when (error is JsonException or ArgumentException or InvalidOperationException) { throw new SetupException("client_corrupt"); }
    }

    private async Task Write(AiClient client, HookScope scope, string file, JsonObject settings)
    {
        var target = Target(file);
        if (scope == HookScope.Project)
        {
            // A cloned repository can carry links. One that leads outside would turn this choice into a change of other settings.
            var folder = new DirectoryInfo(Path.GetDirectoryName(file)!);
            var root = folder.Parent!.FullName + Path.DirectorySeparatorChar;
            var real = folder.Exists ? folder.ResolveLinkTarget(returnFinalTarget: true)?.FullName : null;
            if (new[] { target, real }.OfType<string>().Any(path => !path.StartsWith(root, OperatingSystem.IsWindows()
                    ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))) throw new SetupException("hook_link_outside");
        }
        if (File.Exists(target))
        {
            await WorkspaceStore.ProtectDirectory(store.Backups);
            var backup = Path.Combine(store.Backups, $"{client}-hooks-{DateTime.UtcNow:yyyyMMddTHHmmssfff}-{Guid.NewGuid():N}.backup");
            await File.WriteAllBytesAsync(backup, await File.ReadAllBytesAsync(target));
        }
        // A file that held nothing but melo's entries goes away with them.
        if (settings.Count == 0) { File.Delete(target); return; }
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        WorkspaceStore.AtomicWrite(target, settings.ToJsonString(Format) + "\n", backup: false);
    }
}
