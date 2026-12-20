using System.Text.RegularExpressions;

namespace Melo.Connect.Core;

public sealed record CodeSymbol(string Name, int Start, int End);

/// <summary>
/// Finds the declarations around changed lines. This is a lightweight outline, not a compiler: it skips strings and
/// comments and follows braces or indentation. Unsupported languages return null and callers compare lines instead.
/// </summary>
public static partial class CodeOutline
{
    private static readonly HashSet<string> Braces = new(StringComparer.OrdinalIgnoreCase)
        { ".cs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".java", ".kt", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".swift", ".php" };
    private static readonly HashSet<string> Control = ["if", "for", "foreach", "while", "switch", "catch", "using", "lock", "return", "else", "do",
        "try", "finally", "when", "await", "new", "fixed", "match", "loop", "unsafe", "checked", "in", "of", "super", "this", "async"];

    public static IReadOnlyList<CodeSymbol>? Parse(string path, string text)
    {
        var extension = Path.GetExtension(path);
        if (extension.Equals(".py", StringComparison.OrdinalIgnoreCase)) return Python(text);
        return Braces.Contains(extension) ? Braced(text, extension) : null;
    }

    /// <summary>Innermost declarations that contain the given one-based line ranges, as dotted names.</summary>
    public static string[] Enclosing(IReadOnlyList<CodeSymbol> symbols, IEnumerable<(int Start, int End)> ranges) =>
        ranges.SelectMany(range =>
        {
            var touched = symbols.Where(symbol => symbol.Start <= range.End && symbol.End >= range.Start).ToArray();
            return touched.Where(symbol => !touched.Any(inner => inner != symbol && inner.Start >= symbol.Start && inner.End <= symbol.End &&
                inner.Name.StartsWith(symbol.Name + ".", StringComparison.Ordinal) && inner.Start <= range.Start && inner.End >= range.End));
        }).Select(symbol => symbol.Name).Distinct().Take(40).ToArray();

    private static List<CodeSymbol> Python(string text)
    {
        var lines = text.Split('\n');
        var found = new List<CodeSymbol>();
        var open = new Stack<(string Name, int Indent, int Start)>();
        var last = 0;
        string? quote = null;
        for (var index = 0; index < lines.Length; index++)
        {
            var line = lines[index].TrimEnd('\r');
            if (quote is not null)
            {
                if (line.Contains(quote)) quote = null;
                last = index + 1;
                continue;
            }
            var content = line.TrimStart();
            if (content.Length == 0 || content[0] == '#') continue;
            var indent = line.Length - content.Length;
            while (open.Count > 0 && indent <= open.Peek().Indent)
            {
                var closed = open.Pop();
                found.Add(new(closed.Name, closed.Start, last));
            }
            if (PythonDeclaration().Match(content) is { Success: true } match)
                open.Push(((open.Count > 0 ? open.Peek().Name + "." : "") + match.Groups[1].Value, indent, index + 1));
            foreach (var marker in new[] { "\"\"\"", "'''" })
                if (quote is null && line.Split(marker).Length % 2 == 0) quote = marker;
            last = index + 1;
        }
        while (open.Count > 0) { var closed = open.Pop(); found.Add(new(closed.Name, closed.Start, last)); }
        return found;
    }

    private static List<CodeSymbol> Braced(string text, string extension)
    {
        var found = new List<CodeSymbol>();
        var open = new Stack<(string? Name, int Start, string? Outer, int Parentheses)>();
        var header = new System.Text.StringBuilder();
        int line = 1, headerLine = 1, parentheses = 0;
        var rust = extension.Equals(".rs", StringComparison.OrdinalIgnoreCase);
        void Reset() { header.Clear(); headerLine = line; parentheses = 0; }
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            var next = i + 1 < text.Length ? text[i + 1] : '\0';
            if (c == '\n') { line++; if (header.Length > 0) header.Append(' '); continue; }
            if (c == '/' && next == '/') { while (i + 1 < text.Length && text[i + 1] != '\n') i++; continue; }
            if (c == '/' && next == '*')
            {
                for (i += 2; i < text.Length && !(text[i] == '*' && i + 1 < text.Length && text[i + 1] == '/'); i++) if (text[i] == '\n') line++;
                i++;
                continue;
            }
            if (c is '"' or '`' || c == '\'' && !rust)
            {
                // Verbatim and raw C# strings, template literals and normal strings end at their own delimiter.
                var raw = c == '"' && next == '"' && i + 2 < text.Length && text[i + 2] == '"';
                var verbatim = !raw && c == '"' && i > 0 && (text[i - 1] == '@' || i > 1 && text[i - 1] == '$' && text[i - 2] == '@');
                for (i += raw ? 3 : 1; i < text.Length; i++)
                {
                    if (text[i] == '\n') { line++; if (!raw && !verbatim && c != '`') break; }
                    else if (raw) { if (text.AsSpan(i).StartsWith("\"\"\"")) { i += 2; break; } }
                    else if (verbatim && text[i] == '"') { if (i + 1 < text.Length && text[i + 1] == '"') i++; else break; }
                    else if (!verbatim && text[i] == '\\') i++;
                    else if (text[i] == c) break;
                }
                header.Append('"');
                continue;
            }
            switch (c)
            {
                case '{':
                    var before = header.ToString();
                    // A brace inside a parameter list or a type annotation belongs to the declaration around it.
                    var nested = parentheses > 0 || before.TrimEnd() is { Length: > 0 } ending && ending[^1] is ':' or '|' or '&' or '<';
                    var name = nested ? null : Declared(before, open.Select(item => item.Name).FirstOrDefault(item => item is not null));
                    var opened = headerLine;
                    open.Push((name, opened, nested ? before : null, parentheses));
                    Reset();
                    break;
                case '}':
                    Reset();
                    if (open.Count == 0) break;
                    var closing = open.Pop();
                    if (closing.Name is not null) found.Add(new(closing.Name, closing.Start, line));
                    if (closing.Outer is null) break;
                    header.Append(closing.Outer).Append("{}");
                    (headerLine, parentheses) = (closing.Start, closing.Parentheses);
                    break;
                case ';' when parentheses == 0: Reset(); break;
                default:
                    if (header.Length == 0 && char.IsWhiteSpace(c)) { headerLine = line; break; }
                    if (header.Length == 0) headerLine = line;
                    if (c == '(') parentheses++;
                    else if (c == ')' && parentheses > 0) parentheses--;
                    if (header.Length > 2000) header.Remove(0, 1000);
                    header.Append(c);
                    break;
            }
        }
        return found;
    }

    private static string? Declared(string header, string? parent)
    {
        var text = header.Trim();
        string? name = null;
        if (TypeDeclaration().Match(text) is { Success: true } type) name = type.Groups[1].Value;
        else if (FunctionKeyword().Match(text) is { Success: true } function) name = function.Groups[1].Value;
        else if (Assigned().Match(text) is { Success: true } assigned) name = assigned.Groups[1].Value;
        else if (Method().Match(text) is { Success: true } method && !Control.Contains(method.Groups[1].Value) && !ControlStart().IsMatch(text))
            name = method.Groups[1].Value;
        if (name is null) return null;
        return parent is null ? name : parent + "." + name;
    }

    [GeneratedRegex(@"^(?:async\s+)?(?:def|class)\s+([\p{L}_][\p{L}\p{N}_]*)")] private static partial Regex PythonDeclaration();
    [GeneratedRegex(@"(?:^|\s)(?:class|interface|struct|enum|trait|record(?:\s+(?:class|struct))?|impl(?:<[^>]*>)?(?:\s+[\w:<>]+\s+for)?)\s+([\p{L}_$][\p{L}\p{N}_$]*)")]
    private static partial Regex TypeDeclaration();
    [GeneratedRegex(@"(?:^|\s)(?:function\s*\*?|fn|fun|func(?:\s*\([^)]*\))?)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*[<(]")] private static partial Regex FunctionKeyword();
    [GeneratedRegex(@"(?:^|\s)(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\b.*=>\s*$")] private static partial Regex Assigned();
    [GeneratedRegex(@"(?:^|[\s*&~])([\p{L}_$#][\p{L}\p{N}_$]*)\s*(?:<[^()<>]*(?:<[^()<>]*>[^()<>]*)*>)?\s*\((?:[^()]|\([^()]*\))*\)\s*(?:[:\w\s<>,.?\[\]|&'""=-]|\([^()]*\))*$")] private static partial Regex Method();
    [GeneratedRegex(@"^(?:\}?\s*)(?:if|for|foreach|while|switch|catch|else|using|lock|return|await|match|loop|do|try|throw|yield)\b")] private static partial Regex ControlStart();
}
