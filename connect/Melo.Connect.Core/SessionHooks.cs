using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

/// <summary>
/// Turns one Codex or Claude Code hook call into a small local observation. The hook input also carries prompts, command
/// lines, tool output and a transcript path. None of those are stored or sent.
/// </summary>
public static partial class SessionHooks
{
    public static string ClientName(AiClient client) => client == AiClient.Codex ? "Codex" : "Claude Code";

    /// <summary>Returns true when the session belongs to a shared repository.</summary>
    public static bool Record(AgentStore store, AiClient client, JsonElement input, DateTimeOffset now, (int Id, DateTimeOffset Started)? process = null)
    {
        string? Read(string name) => input.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
        if (input.ValueKind != JsonValueKind.Object || Read("session_id") is not { Length: > 0 and <= 200 } session ||
            Read("cwd") is not { Length: > 0 } folder || Read("hook_event_name") is not { } name) return false;
        if (Repositories.Find(folder) is not { } repository || store.For(repository.Main) is not { } binding) return false;

        var label = ClientName(client);
        var id = AgentStore.SessionId(label, session, binding.Project);
        var mark = new SessionMark(label, repository.Top, binding, now, process?.Id, process?.Started);
        switch (name)
        {
            case "SessionStart":
                store.Mark(id, "start", mark, keepFirst: true);
                // Compaction happens inside a turn. Every other source leaves the client waiting for its user.
                if (Read("source") != "compact") store.Mark(id, "stop", mark);
                break;
            case "UserPromptSubmit": store.Mark(id, "active", mark); break;
            case "PostToolUse" or "PostToolUseFailure":
                store.Mark(id, "active", mark);
                if (Test(client, name, input) is { } test)
                    store.Mark(id, "test-" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(test.Command)).AsSpan(0, 6)), mark with { Test = test });
                break;
            case "Stop": store.Mark(id, "stop", mark); break;
            case "SessionEnd": store.Mark(id, "end", mark); break;
            default: return false;
        }
        return true;
    }

    /// <summary>
    /// Recognizes a test run by a fixed label. A result counts only when the command is nothing but the test runner:
    /// behind a pipe or another command, a successful exit says nothing about the tests.
    /// </summary>
    internal static TestRun? Test(AiClient client, string name, JsonElement input)
    {
        if (!input.TryGetProperty("tool_name", out var tool) || tool.ValueKind != JsonValueKind.String || tool.GetString() != "Bash" ||
            !input.TryGetProperty("tool_input", out var arguments) || arguments.ValueKind != JsonValueKind.Object ||
            !arguments.TryGetProperty("command", out var value) || value.ValueKind != JsonValueKind.String) return null;
        var command = value.GetString()!;
        if (command.Length > 4000 || Runner().Match(command) is not { Success: true } match) return null;
        var label = Spaces().Replace(match.Groups["runner"].Value, " ");
        // Codex does not document an exit status in the hook input, so its results stay unknown.
        var exact = client == AiClient.Claude && Alone().IsMatch(command) &&
            !(arguments.TryGetProperty("run_in_background", out var background) && background.ValueKind == JsonValueKind.True);
        return exact ? new(label, name == "PostToolUse" ? "passed" : "failed", true) : new(label, "unknown", false);
    }

    private const string Runners = @"(?<runner>(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|(?:npx\s+)?(?:vitest|jest)|node\s+--test|pytest|python3?\s+-m\s+(?:pytest|unittest)|" +
        @"dotnet\s+test|cargo\s+test|go\s+test|mvn\s+test|(?:\./)?gradlew?\s+test|make\s+test|ctest|flutter\s+test|swift\s+test)";
    [GeneratedRegex(@"(?:^|[;&|(\n]\s*|\s&&\s+)" + Runners + @"(?=$|[\s;&|)])")] private static partial Regex Runner();
    [GeneratedRegex(@"\A\s*(?:cd\s+(?:""[^""$`]*""|'[^']*'|[^\s;&|<>$`""']+)\s+&&\s+)?" + Runners + @"(?:\s+[^;&|<>$`\r\n()]*)?\s*\z")] private static partial Regex Alone();
    [GeneratedRegex(@"\s+")] private static partial Regex Spaces();
}

/// <summary>Finds the AI client above a hook process, so a crashed client can be told from a quiet one.</summary>
public static partial class ClientProcess
{
    public static (int Id, DateTimeOffset Started)? Ancestor()
    {
        try
        {
            var current = Process.GetCurrentProcess();
            for (var depth = 0; depth < 8; depth++)
            {
                if (Parent(current) is not { } id) return null;
                var parent = Process.GetProcessById(id);
                // A recycled identifier belongs to a process that started later than its supposed child.
                if (parent.StartTime > current.StartTime) return null;
                if (parent.ProcessName.ToLowerInvariant() is "claude" or "codex" or "node") return (id, parent.StartTime);
                current = parent;
            }
        }
        catch (Exception error) when (error is InvalidOperationException or ArgumentException or System.ComponentModel.Win32Exception
            or IOException or NotSupportedException or UnauthorizedAccessException) { }
        return null;
    }

    public static bool Gone(int id, DateTimeOffset started)
    {
        try
        {
            using var process = Process.GetProcessById(id);
            return process.HasExited || Math.Abs((process.StartTime - started.LocalDateTime).TotalSeconds) > 2;
        }
        catch (ArgumentException) { return true; }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException) { return false; }
    }

    private static int? Parent(Process process)
    {
        if (OperatingSystem.IsWindows())
            return NtQueryInformationProcess(process.Handle, 0, out var information, Marshal.SizeOf<BasicInformation>(), out _) == 0
                ? (int)information.Parent : null;
        if (!OperatingSystem.IsLinux()) return null;
        // The command name is in parentheses and may contain spaces. The parent is the second field after it.
        var text = File.ReadAllText($"/proc/{process.Id}/stat");
        return int.TryParse(text[(text.LastIndexOf(')') + 2)..].Split(' ')[1], NumberStyles.None, CultureInfo.InvariantCulture, out var parent) && parent > 1
            ? parent : null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicInformation
    {
        public nint ExitStatus, Environment, Affinity, Priority, Id, Parent;
    }

    [LibraryImport("ntdll.dll")]
    private static partial int NtQueryInformationProcess(nint process, int kind, out BasicInformation information, int size, out int written);
}
