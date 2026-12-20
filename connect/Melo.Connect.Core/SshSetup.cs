using System.Diagnostics;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record Route(Tool Command, string[] Arguments);
public sealed record ProjectAccess(string Id, string Name);
public sealed record ConnectionReport(string Code, ProjectAccess[] Projects)
{
    public bool Connected => Code is "connected" or "project_denied";
}

public sealed class SshSetup(WorkspaceStore store)
{
    private static Tool Require(string name) => Processes.Find(name) ?? throw new SetupException("openssh_missing");

    public async Task<Workspace> GenerateKey(Workspace workspace)
    {
        await WorkspaceStore.ProtectDirectory(store.Folder(workspace));
        var identity = store.PrivateKey(workspace);
        if (!File.Exists(identity))
        {
            var result = await Processes.Run(Require("ssh-keygen"), ["-q", "-t", "ed25519", "-N", "", "-f", identity]);
            if (result.ExitCode != 0) throw new SetupException("key_generation_failed");
        }
        if (!File.Exists(identity + ".pub"))
        {
            var derived = await Processes.Run(Require("ssh-keygen"), ["-y", "-P", "", "-f", identity]);
            if (derived.ExitCode != 0 || string.IsNullOrWhiteSpace(derived.Output)) throw new SetupException("key_generation_failed");
            WorkspaceStore.AtomicWrite(identity + ".pub", derived.Output);
        }
        var selected = workspace with { Identity = identity };
        PublicKey(selected);
        store.Save(selected);
        return selected;
    }

    public Workspace SelectKey(Workspace workspace, string identity)
    {
        var chosen = workspace with { Identity = Path.GetFullPath(identity) };
        PublicKey(chosen);
        store.Save(chosen);
        return chosen;
    }

    public static string PublicKey(Workspace workspace)
    {
        var identity = workspace.Identity;
        if (identity == null || identity.EndsWith(".pub", StringComparison.OrdinalIgnoreCase) ||
            !File.Exists(identity) || !File.Exists(identity + ".pub")) throw new SetupException("key_missing");
        var publicFile = new FileInfo(identity + ".pub");
        if (publicFile.Length > 4096) throw new SetupException("key_format");
        var parts = File.ReadAllText(publicFile.FullName).Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 2 || !ValidAlgorithm(parts[0]) || Fingerprint(parts[1]) == null) throw new SetupException("key_format");
        return parts[0] + " " + parts[1];
    }

    public static string Submission(Workspace workspace, string code)
    {
        if (workspace.Profile.InvitationExpiresAt is { } expiry && expiry <= DateTimeOffset.UtcNow)
            throw new SetupException("invite_expired");
        var token = code.Trim();
        if (!Regex.IsMatch(token, @"\A[a-zA-Z0-9_-]{43}\z")) throw new SetupException("invite_format");
        return "melo1." + token + "." + PublicKey(workspace).Replace(' ', '.');
    }

    internal static string? Fingerprint(string key)
    {
        try
        {
            var data = Convert.FromBase64String(key);
            return data.Length >= 16 ? "SHA256:" + Convert.ToBase64String(SHA256.HashData(data)).TrimEnd('=') : null;
        }
        catch (FormatException) { return null; }
    }

    private static bool ValidAlgorithm(string value) =>
        Regex.IsMatch(value, @"\A(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))\z");

    internal static string? FindHostPin(string result, string fingerprint, string alias, out bool sawKey)
    {
        sawKey = false;
        string? pin = null;
        foreach (var line in result.Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.StartsWith('#')) continue;
            var columns = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            var revoked = columns[0] == "@revoked";
            if (!revoked && columns[0].StartsWith('@')) continue;
            var algorithm = revoked ? 2 : 1;
            if (columns.Length <= algorithm + 1 || !ValidAlgorithm(columns[algorithm])) continue;
            var key = columns[algorithm + 1];
            if (Fingerprint(key) is not { } observed) continue;
            sawKey = true;
            if (!string.Equals(observed, fingerprint, StringComparison.Ordinal)) continue;
            if (revoked) throw new SetupException("host_key_revoked");
            pin ??= alias + " " + columns[algorithm] + " " + key + "\n";
        }
        return pin;
    }

    private static string Quoted(string path)
    {
        if (path.Any(char.IsControl) || path.Contains('"') || path.Contains('%')) throw new SetupException("path_invalid");
        return "\"" + path.Replace('\\', '/') + "\"";
    }

    private static string RenderProfile(Workspace workspace, string knownHosts) => string.Join('\n', new[] {
        "Host " + workspace.Alias,
        "  HostName " + workspace.Profile.Server,
        "  User " + workspace.Profile.User,
        "  Port " + workspace.Profile.Port,
        "  IdentityFile " + Quoted(workspace.Identity!),
        "  HostKeyAlias " + workspace.Alias,
        "  UserKnownHostsFile " + Quoted(knownHosts),
        "  GlobalKnownHostsFile " + (OperatingSystem.IsWindows() ? "NUL" : "/dev/null"),
        "  StrictHostKeyChecking yes",
        "  UpdateHostKeys no",
        "  IdentitiesOnly yes",
        "  BatchMode yes",
        "  PasswordAuthentication no",
        "  KbdInteractiveAuthentication no",
        "  ClearAllForwardings yes",
        "  ForwardAgent no",
        "  RequestTTY no",
        "  ConnectTimeout 8", ""
    });

    public Route RouteFor(Workspace workspace, bool requireProfile = true)
    {
        if (requireProfile && !File.Exists(store.ProfileFile(workspace)))
            throw new SetupException("profile_unverified");
        return new Route(Require("ssh"), ["-T", "-F", store.ProfileFile(workspace), workspace.Alias]);
    }

    public async Task VerifyAndConfigure(Workspace workspace)
    {
        workspace.Profile.Validate();
        PublicKey(workspace);
        await VerifyPort(workspace);
        var pin = await ResolveHostPin(workspace);
        await WorkspaceStore.ProtectDirectory(store.Folder(workspace));
        // A changed pin gets its own file, so an interrupted change leaves the
        // previous ssh.conf pointing at the previous verified host key.
        var hostFile = store.KnownHosts(workspace);
        if (File.Exists(hostFile) && File.ReadAllText(hostFile) != pin)
            hostFile += "." + Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(pin))).ToLowerInvariant();
        var profile = RenderProfile(workspace, hostFile);
        if (!File.Exists(hostFile)) WorkspaceStore.AtomicWrite(hostFile, pin);
        else if (File.ReadAllText(hostFile) != pin) throw new SetupException("host_key_mismatch");
        var destination = store.ProfileFile(workspace);
        if (!File.Exists(destination) || File.ReadAllText(destination) != profile)
            WorkspaceStore.AtomicWrite(destination, profile);
    }

    private async Task<string> ResolveHostPin(Workspace workspace)
    {
        var profile = workspace.Profile;
        var keygen = Processes.Find("ssh-keygen");
        var knownHosts = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh", "known_hosts");
        if (keygen is not null && File.Exists(knownHosts))
        {
            var host = profile.Port == 22 ? profile.Server : $"[{profile.Server}]:{profile.Port}";
            try
            {
                var known = await Processes.Run(keygen, ["-F", host, "-f", knownHosts], 5);
                if (known.ExitCode == 0 && FindHostPin(known.Output, profile.Fingerprint, workspace.Alias, out _) is { } pin)
                    return pin;
            }
            catch (Exception error) when (error is IOException or TimeoutException or System.ComponentModel.Win32Exception) { }
        }

        var observed = false;
        var primary = Processes.Find("ssh-keyscan");
        var alternate = Processes.GitForWindowsKeyScanner();
        if (primary is null && alternate is null) throw new SetupException("openssh_missing");
        foreach (var scanner in new[] { primary, alternate }.OfType<Tool>().DistinctBy(tool => tool.Path, StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                var scan = await Processes.Run(scanner,
                    ["-T", "5", "-p", profile.Port.ToString(), "-t", "ed25519,ecdsa,rsa", profile.Server], 10);
                if (FindHostPin(scan.Output, profile.Fingerprint, workspace.Alias, out var sawKey) is { } pin) return pin;
                observed |= sawKey;
            }
            catch (Exception error) when (error is IOException or TimeoutException or System.ComponentModel.Win32Exception) { }
        }
        throw new SetupException(observed ? "host_key_mismatch" : "ssh_not_ready");
    }

    public static async Task VerifyPort(Workspace workspace)
    {
        workspace.Profile.Validate();
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var socket = new TcpClient();
            await socket.ConnectAsync(workspace.Profile.Server, workspace.Profile.Port, timeout.Token);
        }
        catch (Exception error) when (error is SocketException or OperationCanceledException)
        {
            throw new SetupException("server_unreachable");
        }
    }

    public async Task<string> Tailscale()
    {
        var tool = Processes.Find("tailscale");
        if (tool == null) return "tailscale_missing";
        try
        {
            var result = await Processes.Run(tool, ["status", "--json"], 6);
            using var state = JsonDocument.Parse(result.Output);
            return state.RootElement.GetProperty("BackendState").GetString() == "Running"
                ? "tailscale_running" : "tailscale_offline";
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or TimeoutException)
        { return "tailscale_offline"; }
    }

    public async Task<ConnectionReport> Probe(Workspace workspace)
    {
        Process? process = null;
        try
        {
            await VerifyPort(workspace);
            var route = RouteFor(workspace);
            process = Process.Start(route.Command.StartInfo(route.Arguments)) ?? throw new SetupException("process_start");
            var errorOutput = process.StandardError.ReadToEndAsync();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(22));

            async Task Send(object value)
            {
                await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(value).AsMemory(), deadline.Token);
                await process.StandardInput.FlushAsync(deadline.Token);
            }

            async Task<JsonElement> Read(int id)
            {
                while (await process.StandardOutput.ReadLineAsync(deadline.Token) is { } line)
                {
                    if (line.Length > 1_000_000) throw new SetupException("mcp_protocol");
                    using var frame = JsonDocument.Parse(line);
                    if (!frame.RootElement.TryGetProperty("id", out var found) || !found.TryGetInt32(out var sequence) || sequence != id) continue;
                    if (!frame.RootElement.TryGetProperty("result", out var result)) throw new SetupException("mcp_protocol");
                    return result.Clone();
                }
                throw new SetupException(IdentifySshError(await errorOutput.WaitAsync(deadline.Token)));
            }

            await Send(new { jsonrpc = "2.0", id = 1, method = "initialize",
                @params = new { protocolVersion = "2025-11-25", capabilities = new { }, clientInfo = new { name = "melo-connect", version = MeloClient.ClientVersion } } });
            var server = await Read(1);
            if (server.GetProperty("serverInfo").GetProperty("name").GetString() != "melo") throw new SetupException("mcp_protocol");
            await Send(new { jsonrpc = "2.0", method = "notifications/initialized" });
            await Send(new { jsonrpc = "2.0", id = 2, method = "tools/call", @params = new { name = "list_projects", arguments = new { } } });
            var response = await Read(2);
            if (response.TryGetProperty("isError", out var failure) && failure.GetBoolean()) return new("project_denied", []);
            var allowed = response.GetProperty("structuredContent").GetProperty("data").EnumerateArray()
                .Select(project => new ProjectAccess(project.GetProperty("id").GetString() ?? "", project.GetProperty("name").GetString() ?? ""))
                .ToArray();
            var expected = workspace.Profile.Project;
            return new ConnectionReport(allowed.Length == 0 || (expected != null && !allowed.Any(project => project.Id == expected))
                ? "project_denied" : "connected", allowed);
        }
        catch (SetupException error) { return new(error.Code, []); }
        catch (OperationCanceledException) { return new("mcp_timeout", []); }
        catch (IOException) { return new("melo_offline", []); }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException)
        { return new("mcp_protocol", []); }
        finally
        {
            if (process != null)
            {
                process.StandardInput.Close();
                if (!process.WaitForExit(450)) Processes.Stop(process);
                process.Dispose();
            }
        }
    }

    internal static string IdentifySshError(string error)
    {
        if (error.Contains("host key", StringComparison.OrdinalIgnoreCase) ||
            error.Contains("IDENTIFICATION HAS CHANGED", StringComparison.OrdinalIgnoreCase))
            return "host_key_mismatch";
        if (error.Contains("Permission denied", StringComparison.OrdinalIgnoreCase)) return "ssh_auth_failed";
        if (error.Contains("Connection refused", StringComparison.OrdinalIgnoreCase) ||
            error.Contains("Could not resolve", StringComparison.OrdinalIgnoreCase)) return "server_unreachable";
        return "melo_offline";
    }
}
