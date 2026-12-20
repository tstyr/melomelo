using System.Text.Json;
using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record Release(string Version, Uri Page);

/// <summary>Asks GitHub for a newer published release. It never downloads or starts anything.</summary>
public static partial class Updates
{
    public static readonly Uri Feed = new("https://api.github.com/repos/tstyr/melomelo/releases?per_page=20");
    private const string Pages = "https://github.com/tstyr/melomelo/releases/";

    [GeneratedRegex(@"^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,40}))?(?:\+[0-9A-Za-z.-]{1,40})?$")]
    private static partial Regex Form();

    public static async Task<Release?> Newer(string current, HttpMessageHandler? handler = null, CancellationToken cancellation = default)
    {
        using var http = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(15), MaxResponseContentBufferSize = 2_000_000 };
        using var request = new HttpRequestMessage(HttpMethod.Get, Feed);
        request.Headers.Add("User-Agent", "melo-connect");
        request.Headers.Add("Accept", "application/vnd.github+json");
        try
        {
            using var response = await http.SendAsync(request, cancellation);
            if (!response.IsSuccessStatusCode) throw new SetupException("update_unavailable");
            using var releases = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellation));
            Release? best = null;
            foreach (var row in releases.RootElement.EnumerateArray())
            {
                if (row.GetProperty("draft").GetBoolean()) continue;
                var version = row.GetProperty("tag_name").GetString() ?? "";
                var page = row.GetProperty("html_url").GetString() ?? "";
                if (!Form().IsMatch(version) || !page.StartsWith(Pages, StringComparison.Ordinal)) continue;
                if (Compare(version, best?.Version ?? current) > 0) best = new(version.TrimStart('v'), new Uri(page));
            }
            return best;
        }
        catch (Exception error) when (error is HttpRequestException or JsonException or InvalidOperationException or KeyNotFoundException ||
            error is OperationCanceledException && !cancellation.IsCancellationRequested) { throw new SetupException("update_unavailable"); }
    }

    /// <summary>Semantic version order, where 1.0.0-alpha.10 follows 1.0.0-alpha.9 and 1.0.0 follows both.</summary>
    public static int Compare(string left, string right)
    {
        var (a, b) = (Form().Match(left), Form().Match(right));
        if (!a.Success || !b.Success) throw new ArgumentException("Not a version.");
        for (var part = 1; part <= 3; part++)
            if (int.Parse(a.Groups[part].Value).CompareTo(int.Parse(b.Groups[part].Value)) is var order and not 0) return order;
        var (first, second) = (a.Groups[4].Value, b.Groups[4].Value);
        if (first.Length == 0 || second.Length == 0) return second.Length.CompareTo(first.Length);
        var (x, y) = (first.Split('.'), second.Split('.'));
        for (var index = 0; index < Math.Min(x.Length, y.Length); index++)
        {
            var numbers = (Left: long.TryParse(x[index], out var m), Right: long.TryParse(y[index], out var n));
            var order = numbers switch { (true, true) => m.CompareTo(n), (true, false) => -1, (false, true) => 1, _ => string.CompareOrdinal(x[index], y[index]) };
            if (order != 0) return order;
        }
        return x.Length.CompareTo(y.Length);
    }
}
