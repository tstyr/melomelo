using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Melo.Connect.Core;

public sealed record Tool(string Path, string[] Prefix)
{
    public ProcessStartInfo StartInfo(IEnumerable<string> arguments)
    {
        var start = new ProcessStartInfo(Path) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        foreach (var argument in Prefix.Concat(arguments)) start.ArgumentList.Add(argument);
        return start;
    }
}

public sealed record ProcessResult(int ExitCode, string Output, string Error);

public static class Processes
{
    internal static Tool? GitForWindowsKeyScanner()
    {
        if (!OperatingSystem.IsWindows() || Find("git") is not { } git) return null;
        if (Path.GetDirectoryName(Path.GetDirectoryName(git.Path)) is not { } root) return null;
        var scanner = Path.Combine(root, "usr", "bin", "ssh-keyscan.exe");
        return File.Exists(scanner) ? new Tool(scanner, []) : null;
    }

    public static Tool? Find(string name)
    {
        var directories = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)
            .Select(path => path.Trim('"')).Where(path => Path.IsPathFullyQualified(path)).ToArray();
        if (OperatingSystem.IsWindows() && name is ("ssh" or "ssh-keygen" or "ssh-keyscan"))
            directories = [Path.Combine(Environment.SystemDirectory, "OpenSSH"), .. directories];
        if (OperatingSystem.IsWindows() && name is ("claude" or "tailscale"))
            directories = [.. directories, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "bin"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale")];

        foreach (var directory in directories)
        {
            var executable = Path.Combine(directory, name + (OperatingSystem.IsWindows() ? ".exe" : ""));
            if (File.Exists(executable)) return new Tool(executable, []);
            if (!OperatingSystem.IsWindows() || name is not ("claude" or "codex") ||
                !File.Exists(Path.Combine(directory, name + ".cmd"))) continue;
            var package = Path.Combine(directory, "node_modules", name == "codex" ? "@openai/codex" : "@anthropic-ai/claude-code");
            var node = Find("node");
            try
            {
                using var json = JsonDocument.Parse(File.ReadAllText(Path.Combine(package, "package.json")));
                var bin = json.RootElement.GetProperty("bin");
                var entry = bin.ValueKind == JsonValueKind.String ? bin.GetString() : bin.GetProperty(name).GetString();
                var script = Path.GetFullPath(Path.Combine(package, entry ?? ""));
                if (node is not null && script.StartsWith(Path.GetFullPath(package) + Path.DirectorySeparatorChar,
                        StringComparison.OrdinalIgnoreCase) && File.Exists(script))
                    return new Tool(node.Path, [script]);
            }
            catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or KeyNotFoundException) { }
        }
        return null;
    }

    public static async Task<ProcessResult> Run(Tool tool, IEnumerable<string> arguments, int seconds = 15)
    {
        using var process = Process.Start(tool.StartInfo(arguments)) ?? throw new IOException("process_start");
        process.StandardInput.Close();
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(seconds));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException)
        {
            Stop(process);
            throw new TimeoutException("process_timeout");
        }
        return new ProcessResult(process.ExitCode, await output, await error);
    }

    internal static void Stop(Process process)
    {
        if (!process.HasExited)
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { }
        }
    }
}

public sealed class SetupException(string code) : Exception(code)
{
    public string Code { get; } = code;
}
