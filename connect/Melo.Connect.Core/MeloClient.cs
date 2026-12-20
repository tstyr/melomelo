using System.Diagnostics;
using System.Text.Json;

namespace Melo.Connect.Core;

public sealed class MeloToolException(string code, string message, bool retryable) : Exception(message)
{
    public string Code { get; } = code;
    public bool Retryable { get; } = retryable;
}

/// <summary>A short-lived MCP connection over the workspace's verified route. Callers batch their requests and dispose it.</summary>
public sealed class MeloClient : IAsyncDisposable
{
    public const string ClientVersion = "0.1.0-alpha.5";
    private const int MaximumLine = 4_000_000;
    private readonly Process process;
    private readonly Task<string> errors;
    private int sequence;

    private MeloClient(Process process)
    {
        this.process = process;
        errors = process.StandardError.ReadToEndAsync();
    }

    public static async Task<MeloClient> Connect(Route route, CancellationToken cancellation)
    {
        var process = Process.Start(route.Command.StartInfo(route.Arguments)) ?? throw new SetupException("process_start");
        var client = new MeloClient(process);
        try
        {
            var server = await client.Request("initialize", new { protocolVersion = "2025-11-25", capabilities = new { },
                clientInfo = new { name = "melo-connect", version = ClientVersion } }, cancellation);
            if (server.GetProperty("serverInfo").GetProperty("name").GetString() != "melo") throw new SetupException("mcp_protocol");
            await client.Write(new { jsonrpc = "2.0", method = "notifications/initialized" }, cancellation);
            return client;
        }
        catch
        {
            await client.DisposeAsync();
            throw;
        }
    }

    public async Task<JsonElement> Call(string tool, object arguments, CancellationToken cancellation)
    {
        var response = await Request("tools/call", new { name = tool, arguments }, cancellation);
        var structured = response.TryGetProperty("structuredContent", out var content) ? content : default;
        if (!response.TryGetProperty("isError", out var failed) || !failed.GetBoolean())
            return structured.ValueKind == JsonValueKind.Object ? structured.GetProperty("data") : throw new SetupException("mcp_protocol");
        if (structured.ValueKind == JsonValueKind.Object && structured.TryGetProperty("error", out var error))
            throw new MeloToolException(error.GetProperty("code").GetString() ?? "internal", error.GetProperty("message").GetString() ?? "",
                error.GetProperty("retryable").GetBoolean());
        // Servers before structured errors, including their answer for a tool they do not have.
        throw new MeloToolException("unsupported", "", false);
    }

    private async Task<JsonElement> Request(string method, object parameters, CancellationToken cancellation)
    {
        var id = ++sequence;
        try
        {
            await Write(new { jsonrpc = "2.0", id, method, @params = parameters }, cancellation);
            while (await process.StandardOutput.ReadLineAsync(cancellation) is { } line)
            {
                if (line.Length > MaximumLine) throw new SetupException("mcp_protocol");
                using var frame = JsonDocument.Parse(line);
                if (!frame.RootElement.TryGetProperty("id", out var found) || !found.TryGetInt32(out var answered) || answered != id) continue;
                return frame.RootElement.TryGetProperty("result", out var result) ? result.Clone() : throw new SetupException("mcp_protocol");
            }
        }
        catch (IOException) { }
        catch (JsonException) { throw new SetupException("mcp_protocol"); }
        throw new SetupException(SshSetup.IdentifySshError(await errors.WaitAsync(cancellation)));
    }

    private async Task Write(object message, CancellationToken cancellation)
    {
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(message, WorkspaceStore.Wire).AsMemory(), cancellation);
        await process.StandardInput.FlushAsync(cancellation);
    }

    public async ValueTask DisposeAsync()
    {
        try { process.StandardInput.Close(); }
        catch (IOException) { }
        using var limit = new CancellationTokenSource(600);
        try { await process.WaitForExitAsync(limit.Token); }
        catch (OperationCanceledException) { Processes.Stop(process); }
        process.Dispose();
    }
}
