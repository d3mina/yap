using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Yap.Endpoints;

/// <summary>
/// ShellAssets scans wwwroot and Data/branding overrides to compute an 8-character SHA-256 hash per shell file.
/// It produces the import map, startup modulepreload links, HTML hash stamping, and service worker precache lists.
/// One scan keeps all outputs in sync with no manual file list.
/// </summary>
public sealed class ShellAssets
{
    private static readonly Regex HashPlaceholder = new(
        @"(?<=(?:href|src|content)="")(?<path>[^""?]+)\?v=\{\{hash\}\}(?="")",
        RegexOptions.Compiled);

    // Match quoted strings before comments so strings like 'image/*' and // comments with /* stay safe.
    private static readonly Regex Comments = new(
        @"(?<str>'(?:\\.|[^'\\])*'|""(?:\\.|[^""\\])*"")|//[^\r\n]*|/\*[\s\S]*?\*/",
        RegexOptions.Compiled);

    private static readonly Regex StaticImports = new(
        @"^\s*(?:import\s+(?:[^'""();]*?\bfrom\s+)?|export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+)['""](\.[^'""]+)['""]",
        RegexOptions.Compiled | RegexOptions.Multiline);

    private readonly Dictionary<string, string> _hashes = new(StringComparer.Ordinal);
    private readonly string _fallback;

    public string ImportMap { get; }
    public string ModulePreloads { get; }
    public string ShellList { get; }
    public string PlainList { get; }

    public ShellAssets(string webRoot, string brandingRoot, string build)
    {
        _fallback = Uri.EscapeDataString(build);

        var modules = Files(webRoot, "js", "*.js", recurse: true);
        var versioned = modules
            .Concat(Files(webRoot, "lib", "*.js"))
            .Concat(Files(webRoot, ".", "*.css"))
            .Concat(Files(webRoot, "css", "*.css"))
            .Concat(Files(webRoot, "themes", "*.css"))
            .ToList();

        // Hash the regular font only: italic text is rare, so the worker caches it on first use.
        // Theme backgrounds (images/themes, 1.5 MB) stay out of precache for the same reason.
        var plain = Files(webRoot, "fonts", "*.woff2").Where(f => !f.Contains("Italic"))
            .Concat(Files(webRoot, ".", "*.svg")).Concat(Files(webRoot, ".", "*.png")).Concat(Files(webRoot, ".", "*.mp3"))
            .Concat(Files(webRoot, "images", "*.png")).Concat(Files(webRoot, "images", "*.svg"))
            .ToList();

        foreach (var path in versioned)
            _hashes[path] = HashFile(Path.Combine(webRoot, path.TrimStart('/')));

        foreach (var path in plain)
            _hashes[path] = HashFile(ResolvePlain(webRoot, brandingRoot, path));

        string Url(string path) => $"{path}?v={_hashes[path]}";

        ImportMap = JsonSerializer.Serialize(new { imports = modules.ToDictionary(p => p, Url) });

        // Preload only modules reachable by static imports from main.js and pages/chat.js.
        // All modules stay in ImportMap and ShellList so lazy pages still resolve with hashes and work offline.
        var startup = StartupModules(webRoot, modules, "/js/main.js", "/js/pages/chat.js");
        ModulePreloads = string.Join("\n    ", startup.Select(p => $"""<link rel="modulepreload" href="{Url(p)}" />"""));

        ShellList = JsonSerializer.Serialize(new[] { "/login" }.Concat(versioned.Select(Url)));
        PlainList = JsonSerializer.Serialize(plain.Select(Url));
    }

    public static string HashFile(string fullPath)
    {
        using var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        return Convert.ToHexStringLower(SHA256.HashData(stream))[..8];
    }

    // Rewrite href, src, and content attributes that end in ?v={{hash}} using the per-file hash table.
    public string StampHtml(string html) =>
        HashPlaceholder.Replace(html, m =>
        {
            var raw = m.Groups["path"].Value;
            var key = raw.StartsWith('/') ? raw : "/" + raw;
            var hash = _hashes.GetValueOrDefault(key) ?? _fallback;
            return $"{raw}?v={hash}";
        });

    public bool MatchesHash(PathString path, string version)
    {
        if (!path.HasValue || string.IsNullOrEmpty(version)) return false;
        var key = path.Value!.Replace('\\', '/');
        if (!key.StartsWith('/')) key = "/" + key;
        return _hashes.TryGetValue(key, out var hash) && string.Equals(hash, version, StringComparison.Ordinal);
    }

    // Check Data/branding before wwwroot so branding overrides get their own hash in PlainList.
    private static string ResolvePlain(string webRoot, string brandingRoot, string path)
    {
        var rel = path.TrimStart('/');
        if (!string.IsNullOrEmpty(brandingRoot))
        {
            var branded = Path.Combine(brandingRoot, rel);
            if (File.Exists(branded)) return branded;
        }
        return Path.Combine(webRoot, rel);
    }

    // Walk relative static import and export-from edges from the given entry modules.
    // Strip comments first so commented-out imports do not enter the startup set.
    private static List<string> StartupModules(string webRoot, List<string> allModules, params string[] entries)
    {
        var known = allModules.ToHashSet(StringComparer.Ordinal);
        var root = Path.GetFullPath(webRoot);
        var visited = new HashSet<string>(StringComparer.Ordinal);
        var queue = new Queue<string>(entries.Where(known.Contains));

        while (queue.TryDequeue(out var module))
        {
            if (!visited.Add(module)) continue;
            var fullPath = Path.GetFullPath(Path.Combine(root, module.TrimStart('/')));
            var source = Comments.Replace(File.ReadAllText(fullPath), m => m.Groups["str"].Success ? m.Value : "");
            var dir = Path.GetDirectoryName(fullPath)!;
            foreach (Match m in StaticImports.Matches(source))
            {
                var resolved = Path.GetFullPath(Path.Combine(dir, m.Groups[1].Value));
                var rel = "/" + Path.GetRelativePath(root, resolved).Replace('\\', '/');
                if (known.Contains(rel) && !visited.Contains(rel)) queue.Enqueue(rel);
            }
        }

        return allModules.Where(visited.Contains).ToList();
    }

    // Paths as the page requests them: from the root, forward slashes, sorted so the output is stable.
    private static List<string> Files(string webRoot, string dir, string pattern, bool recurse = false)
    {
        var root = Path.GetFullPath(Path.Combine(webRoot, dir));
        if (!Directory.Exists(root)) return [];
        return Directory.EnumerateFiles(root, pattern, recurse ? SearchOption.AllDirectories : SearchOption.TopDirectoryOnly)
            .Select(f => "/" + Path.GetRelativePath(webRoot, f).Replace('\\', '/'))
            .Order(StringComparer.Ordinal).ToList();
    }
}
