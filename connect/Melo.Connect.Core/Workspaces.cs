using System.Net;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record InvitationProfile(string Name, string Server, int Port, string User, string Fingerprint, string? Project)
{
    public DateTimeOffset? InvitationExpiresAt { get; init; }

    public InvitationProfile Validate()
    {
        if (string.IsNullOrWhiteSpace(Name) || Name.Length > 64 || Name.Any(char.IsControl) ||
            string.IsNullOrWhiteSpace(Server) || Server.Length > 253 ||
            // .NET accepts any text after the % of an IPv6 address, including line breaks that would add lines to ssh.conf.
            !(Regex.IsMatch(Server, @"\A[0-9a-fA-F:.]+\z") && IPAddress.TryParse(Server, out _) || Regex.IsMatch(Server, @"\A[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\z", RegexOptions.IgnoreCase)) ||
            !Regex.IsMatch(User ?? "", @"\A[a-z_][a-z0-9_-]{0,31}\z") || Port is < 1 or > 65535 ||
            !Regex.IsMatch(Fingerprint ?? "", @"\ASHA256:[a-zA-Z0-9+/]{43}\z") ||
            (Project is not null && !Regex.IsMatch(Project, @"\A[a-z0-9][a-z0-9-]{0,31}\z")))
            throw new SetupException("profile_invalid");
        return this;
    }
}

public sealed record Workspace(Guid Id, InvitationProfile Profile, string? Identity)
{
    public string Alias => "melo-" + Id.ToString("N");
    public static Workspace Create(InvitationProfile profile) => new(Guid.NewGuid(), profile.Validate(), null);
}

public sealed class WorkspaceStore(string root)
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    /// <summary>One-line messages. The server treats an absent value and a null differently, so nulls are left out.</summary>
    internal static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
        { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull };
    public string Root { get; } = Path.GetFullPath(root);
    public string Folder(Workspace workspace) => Path.Combine(Root, "profiles", workspace.Id.ToString("N"));
    public string ProfileFile(Workspace workspace) => Path.Combine(Folder(workspace), "ssh.conf");
    public string KnownHosts(Workspace workspace) => Path.Combine(Folder(workspace), "known_hosts");
    public string PrivateKey(Workspace workspace) => Path.Combine(Folder(workspace), "id_ed25519");
    private string Settings => Path.Combine(Root, "workspaces.json");

    public IReadOnlyList<Workspace> Load() => Read(Settings);

    private static List<Workspace> Read(string file)
    {
        if (!File.Exists(file)) return [];
        try
        {
            if (new FileInfo(file).Length > 128 * 1024) throw new SetupException("settings_corrupt");
            var document = JsonSerializer.Deserialize<List<Workspace>>(File.ReadAllText(file), Json)
                ?? throw new SetupException("settings_corrupt");
            if (document.Count > 50 || document.Any(item => item is null || item.Id == Guid.Empty || item.Profile is null) ||
                document.Select(item => item.Id).Distinct().Count() != document.Count)
                throw new SetupException("settings_corrupt");
            foreach (var item in document) item.Profile.Validate();
            return document;
        }
        catch (Exception error) when (error is JsonException or SetupException) { throw new SetupException("settings_corrupt"); }
    }

    public void Save(Workspace workspace)
    {
        workspace.Profile.Validate();
        Directory.CreateDirectory(Root);
        using var locked = File.Open(Path.Combine(Root, ".lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
        var items = Read(Settings);
        var index = items.FindIndex(item => item.Id == workspace.Id);
        if (index >= 0) items[index] = workspace;
        else if (items.Count < 50) items.Add(workspace);
        else throw new SetupException("workspace_limit");
        AtomicWrite(Settings, JsonSerializer.Serialize(items, Json));
    }

    public void Restore()
    {
        if (!File.Exists(Settings + ".bak")) throw new SetupException("backup_missing");
        using var locked = File.Open(Path.Combine(Root, ".lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
        var items = Read(Settings + ".bak");
        if (File.Exists(Settings)) File.Copy(Settings, Settings + ".before-restore-" + Guid.NewGuid().ToString("N"));
        AtomicWrite(Settings, JsonSerializer.Serialize(items, Json), backup: false);
    }

    public static void AtomicWrite(string destination, string contents, bool backup = true)
    {
        var temporary = destination + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, contents, new UTF8Encoding(false));
            if (File.Exists(destination)) File.Replace(temporary, destination, backup ? destination + ".bak" : null);
            else File.Move(temporary, destination);
        }
        finally { File.Delete(temporary); }
    }

    public static async Task ProtectDirectory(string folder)
    {
        Directory.CreateDirectory(folder);
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            return;
        }
        var owner = WindowsIdentity.GetCurrent().User?.Value ?? throw new SetupException("directory_permissions");
        var permissions = new Tool(Path.Combine(Environment.SystemDirectory, "icacls.exe"), []);
        var result = await Processes.Run(permissions,
            [folder, "/inheritance:r", "/grant:r", "*" + owner + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"]);
        if (result.ExitCode != 0) throw new SetupException("directory_permissions");
    }
}
