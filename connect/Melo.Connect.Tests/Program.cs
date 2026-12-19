using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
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
    // Without --part, everything runs. The parts share nothing, so they can also run side by side.
    if (args is ["--part", "agent"]) { await AgentTests.Run(temporary, Check); return; }
    if (args is ["--part", "dashboard"]) { await DashboardTests.Run(); return; }
    var profile = new InvitationProfile("Local team", "127.0.0.1", 22, "melo-example", "SHA256:" + new string('A', 43), "alpha");
    Check(profile.Validate().Port == 22, "valid profile");
    Check(Rejects(() => (profile with { Server = "example.org\nProxyCommand arbitrary" }).Validate(), "profile_invalid"), "reject host configuration injection");
    Check(new[] { "2001:db8::1%x\n  ProxyCommand arbitrary", "fe80::1%a b", "[::1]" }.All(server => Rejects(() => (profile with { Server = server }).Validate(), "profile_invalid")) &&
        (profile with { Server = "2001:db8::1" }).Validate().Port == 22, "an IPv6 address cannot carry configuration lines in its scope");
    Check(Rejects(() => (profile with { Fingerprint = "SHA256:invalid" }).Validate(), "profile_invalid"), "require administrator fingerprint");
    Check(Rejects(() => (profile with { Port = 65536 }).Validate(), "profile_invalid"), "invalid port");

    var now = DateTimeOffset.Parse("2026-12-19T00:00:00Z");
    var invitation = new ConnectInvitation("melo-invite", 1, "100000000000000001", "100000000000000002",
        "100000000000000003", "contributor", Guid.NewGuid(), new string('x', 43), now.AddHours(1), profile);
    byte[] document = JsonSerializer.SerializeToUtf8Bytes(invitation, WorkspaceStore.Json);
    var digest = Convert.ToHexString(SHA256.HashData(document)[..16]);
    var parsed = InvitationFile.Parse(document, now);
    Check(parsed.Verify(digest.ToLowerInvariant(), now).Profile == profile &&
          parsed.Details.DiscordChannel == "https://discord.com/channels/100000000000000001/100000000000000002",
        "invite packet uses an independently delivered verification code");
    var editedDocument = Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(document).Replace("Local team", "Another team"));
    Check(Rejects(() => InvitationFile.Parse(editedDocument, now).Verify(digest, now), "invite_verification_failed"),
        "reject modified invitation metadata");
    Check(Rejects(() => parsed.Verify(digest, now.AddHours(1)), "invite_expired"), "reject an expired invite at confirmation");
    Check(Rejects(() => InvitationFile.Parse(Encoding.UTF8.GetBytes(Encoding.UTF8.GetString(document).Insert(1, "\"code\":\"duplicate\",")), now),
        "invite_file_invalid"), "reject duplicate invitation properties");
    Check(Rejects(() => InvitationFile.Parse(JsonSerializer.SerializeToUtf8Bytes(invitation with { RecipientDiscordId = "@everyone" }, WorkspaceStore.Json), now),
        "invite_file_invalid"), "reject malformed recipient identities");
    Check(!invitation.ToString().Contains(invitation.Code), "invite record cannot leak its code through ToString");

    var publicMaterial = Convert.ToBase64String(Enumerable.Range(1, 32).Select(value => (byte)value).ToArray());
    var hostFingerprint = SshSetup.Fingerprint(publicMaterial)!;
    var knownHost = $"# ssh-keygen comment\n|1|host|hash\tssh-ed25519\t{publicMaterial} cached host label\n";
    Check(SshSetup.FindHostPin(knownHost, hostFingerprint, "melo-fixture", out var sawKey) ==
        $"melo-fixture ssh-ed25519 {publicMaterial}\n" && sawKey, "reuse a matching cached host key with a hashed host or comment");
    Check(SshSetup.FindHostPin(knownHost, profile.Fingerprint, "melo-fixture", out sawKey) is null && sawKey,
        "cached keys cannot override the expected host fingerprint");
    Check(Rejects(() => SshSetup.FindHostPin(knownHost + $"@revoked example ssh-ed25519 {publicMaterial}\n",
        hostFingerprint, "melo-fixture", out _), "host_key_revoked"), "an explicitly revoked host key cannot be reused");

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

    if (args is not ["--part", ..])
    {
        await AgentTests.Run(temporary, Check);
        await DashboardTests.Run();
    }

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
