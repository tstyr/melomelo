using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Melo.Connect.Core;

static void Check(bool condition, string description)
{
    if (!condition) throw new InvalidOperationException(description);
    Console.WriteLine("PASS " + description);
}

static bool Rejects(Action action, string expected)
{
    try { action(); return false; }
    catch (SetupException error) { return error.Code == expected; }
}

var temporary = Path.Combine(Path.GetTempPath(), "melo-connect-test-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temporary);
try
{
    var profile = new InvitationProfile("Local team", "127.0.0.1", 22, "melo-example", "SHA256:" + new string('A', 43), "alpha");
    Check(profile.Validate().Port == 22, "valid profile");
    Check(Rejects(() => (profile with { Server = "example.org\nProxyCommand arbitrary" }).Validate(), "profile_invalid"), "reject host configuration injection");
    Check(Rejects(() => (profile with { Fingerprint = "SHA256:invalid" }).Validate(), "profile_invalid"), "require administrator fingerprint");
    Check(Rejects(() => (profile with { Port = 65536 }).Validate(), "profile_invalid"), "invalid port");

    var store = new WorkspaceStore(temporary);
    var first = Workspace.Create(profile);
    var second = Workspace.Create(profile with { Name = "Another team", Server = "test.example" });
    store.Save(first);
    store.Save(second);
    Check(store.Load().Count == 2 && store.ProfileFile(first) != store.ProfileFile(second) && first.Alias != second.Alias, "workspace isolation");
    File.WriteAllText(Path.Combine(temporary, "workspaces.json"), "{");
    Check(Rejects(() => store.Load(), "settings_corrupt"), "detect corrupt settings");
    store.Restore();
    Check(store.Load().Count == 1 && store.Load()[0].Id == first.Id, "recover previous workspace settings");

    var version = new SshSetup(store);
    if (Processes.Find("ssh-keygen") is not null)
    {
        var withKey = await version.GenerateKey(first);
        Check(File.Exists(withKey.Identity) && File.Exists(withKey.Identity + ".pub"), "create private and public files locally");
        var code = new string('x', 43);
        Check(SshSetup.Submission(withKey, code).StartsWith("melo1." + code + ".ssh-ed25519."), "application contains public key and code only");
        Check(!File.ReadAllText(Path.Combine(temporary, "workspaces.json")).Contains(code), "invitation code is not persisted");
        Check(Rejects(() => SshSetup.Submission(withKey with {
            Profile = profile with { InvitationExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1) }
        }, code), "invite_expired"), "expired local invitation details");
        var originalKey = SshSetup.PublicKey(withKey);
        File.Delete(withKey.Identity + ".pub");
        var recovered = await version.GenerateKey(first);
        Check(SshSetup.PublicKey(recovered) == originalKey, "recreate missing public key without replacing private key");
    }
    var listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    var unused = ((IPEndPoint)listener.LocalEndpoint).Port;
    listener.Stop();
    var offline = await version.Probe(first with { Profile = profile with { Port = unused } });
    Check(offline.Code == "server_unreachable", "unreachable server fails without registering MCP");

    if (args is ["--ssh-fixture", var fixturePath, var outputDirectory])
    {
        using var fixture = JsonDocument.Parse(File.ReadAllText(fixturePath));
        var labProfile = JsonSerializer.Deserialize<InvitationProfile>(fixture.RootElement.GetProperty("profile"), WorkspaceStore.Json)!;
        var authorized = fixture.RootElement.GetProperty("authorizedPublicKey").GetString()!;
        var labStore = new WorkspaceStore(outputDirectory);
        var labSsh = new SshSetup(labStore);
        var workspace = await labSsh.GenerateKey(Workspace.Create(labProfile));
        File.Copy(workspace.Identity + ".pub", authorized, overwrite: true);
        await labSsh.VerifyAndConfigure(workspace);
        var pinned = File.ReadAllText(labStore.KnownHosts(workspace));
        try
        {
            await labSsh.VerifyAndConfigure(workspace with { Profile = labProfile with { Fingerprint = "SHA256:" + new string('0', 43) } });
            throw new InvalidOperationException("Incorrect host key accepted.");
        }
        catch (SetupException mismatch) when (mismatch.Code == "host_key_mismatch") { }
        Check(File.ReadAllText(labStore.KnownHosts(workspace)) == pinned, "host key mismatch preserves the known host");
        var live = await labSsh.Probe(workspace);
        Check(live.Code == "connected" && live.Projects.Any(project => project.Id == "alpha"), "Windows OpenSSH and MCP fixture connect");
        var unauthorized = await labSsh.Probe(workspace with { Profile = labProfile with { Project = "outside" } });
        Check(unauthorized.Code == "project_denied", "unavailable project is distinguished from transport failure");
        var another = Workspace.Create(labProfile);
        var unknown = await labSsh.GenerateKey(another);
        await labSsh.VerifyAndConfigure(unknown);
        Check((await labSsh.Probe(unknown)).Code == "ssh_auth_failed", "unregistered SSH key is refused");
        var ai = new AiClients(labStore, labSsh);
        foreach (var client in Enum.GetValues<AiClient>())
        {
            if (await ai.Inspect(client, workspace) == Registration.NotInstalled) continue;
            try
            {
                Check(await ai.Inspect(client, workspace) == Registration.Unregistered, $"{client} starts unregistered");
                await ai.Change(client, workspace, "register");
                await ai.Change(client, workspace, "register");
                Check(await ai.Inspect(client, workspace) == Registration.Registered, $"{client} registers without duplication");
                File.Delete(labStore.ProfileFile(workspace));
                await ai.Change(client, workspace, "repair");
                Check(File.Exists(labStore.ProfileFile(workspace)) && await ai.Inspect(client, workspace) == Registration.Registered,
                    $"{client} repairs its profile in place");
            }
            finally { await ai.Change(client, workspace, "remove"); }
            Check(await ai.Inspect(client, workspace) == Registration.Unregistered, $"{client} removes only its binding");
        }
    }
}
finally { Directory.Delete(temporary, recursive: true); }
