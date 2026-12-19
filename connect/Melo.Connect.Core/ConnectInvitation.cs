using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record ConnectInvitation(string Format, int Version, string GuildId, string ChannelId,
    string RecipientDiscordId, string Permission, Guid Id, string Code, DateTimeOffset ExpiresAt, InvitationProfile Profile)
{
    [JsonIgnore]
    public string DiscordChannel => $"https://discord.com/channels/{GuildId}/{ChannelId}";

    public override string ToString() => $"melo-invite {Id}";
}

public sealed class InvitationFile
{
    private const int MaximumBytes = 16 * 1024;
    private static readonly JsonSerializerOptions Format = new(JsonSerializerDefaults.Web) {
        PropertyNameCaseInsensitive = false, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false, MaxDepth = 6,
    };
    private readonly byte[] digest;
    public ConnectInvitation Details { get; }

    private InvitationFile(ConnectInvitation details, byte[] digest)
    {
        Details = details;
        this.digest = digest;
    }

    public static async Task<InvitationFile> Load(string path)
    {
        await using var stream = File.OpenRead(path);
        var bytes = new byte[MaximumBytes + 1];
        var length = await stream.ReadAtLeastAsync(bytes, bytes.Length, throwOnEndOfStream: false);
        return Parse(bytes.AsSpan(0, length), DateTimeOffset.UtcNow);
    }

    public static InvitationFile Parse(ReadOnlySpan<byte> bytes, DateTimeOffset now)
    {
        if (bytes.IsEmpty || bytes.Length > MaximumBytes) throw new SetupException("invite_file_invalid");
        ConnectInvitation? data;
        try { data = JsonSerializer.Deserialize<ConnectInvitation>(bytes, Format); }
        catch (JsonException) { throw new SetupException("invite_file_invalid"); }
        if (data is null || data.Format != "melo-invite" || data.Version != 1 || data.Id == Guid.Empty ||
            !Snowflake(data.GuildId) || !Snowflake(data.ChannelId) || !Snowflake(data.RecipientDiscordId) ||
            data.Permission is not ("reader" or "contributor") ||
            !Regex.IsMatch(data.Code ?? "", @"\A[A-Za-z0-9_-]{43}\z") || data.Profile?.Project is null ||
            data.Profile.InvitationExpiresAt is not null || data.ExpiresAt == default)
            throw new SetupException("invite_file_invalid");
        try { data.Profile.Validate(); }
        catch (SetupException) { throw new SetupException("invite_file_invalid"); }
        if (data.ExpiresAt <= now) throw new SetupException("invite_expired");
        return new(data, SHA256.HashData(bytes)[..16]);
    }

    public ConnectInvitation Verify(string administratorCode, DateTimeOffset now)
    {
        if (Details.ExpiresAt <= now) throw new SetupException("invite_expired");
        var normalized = administratorCode.Replace("-", "").Replace(" ", "").Trim();
        if (!Regex.IsMatch(normalized, @"\A[0-9a-fA-F]{32}\z") ||
            !CryptographicOperations.FixedTimeEquals(Convert.FromHexString(normalized), digest))
            throw new SetupException("invite_verification_failed");
        return Details;
    }

    private static bool Snowflake(string? value) => Regex.IsMatch(value ?? "", @"\A[1-9][0-9]{16,19}\z");
}
