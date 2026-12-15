using System.Collections.Concurrent;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats;

namespace Yap.Services.Media;

/// <summary>
/// The pixel size, preview existence, and inline ThumbHash placeholder of an uploaded picture or video poster,
/// read from the file once and kept in memory. The row needs the size and placeholder before the file loads:
/// a picture without a box is 0 px tall until it arrives (causing layout shift), and a slow connection shows a
/// blank box until bytes arrive unless an inline ThumbHash paints first. One read never changes: uploads are immutable.
/// </summary>
public sealed class MediaSizes(UploadPaths uploads)
{
    private readonly ConcurrentDictionary<string, (int Width, int Height)?> _sizes = new();
    private readonly ConcurrentDictionary<string, bool> _exists = new();
    private readonly ConcurrentDictionary<string, string?> _thumbHashes = new();

    /// <summary>The size of the file behind an <c>/uploads/</c> URL, or null when there is no such file (the upload
    /// is gone, ffmpeg made no poster) or it is not a picture. A null is kept too: the file does not come back, except
    /// through <see cref="VideoPosterBackfill"/>, which calls <see cref="Forget"/>.</summary>
    public (int Width, int Height)? Of(string url) => _sizes.GetOrAdd(url, Read);

    /// <summary>Whether the file behind an <c>/uploads/</c> URL exists on disk, cached once. Used to decide whether an
    /// upload has a lightweight 360px preview (older uploads only have 800px/1600px).</summary>
    public bool HasFile(string url) => _exists.GetOrAdd(url, u => uploads.PathOf(u) is { } path && File.Exists(path));

    /// <summary>
    /// Base64 ThumbHash for an <c>/uploads/</c> medium image URL, or null when the file cannot be read.
    /// New uploads seed this directly from the already-decoded thumbnail in ImageService; older uploads compute it
    /// lazily once from disk (preferring the small 360px file when present) and cache it for the process lifetime.
    /// </summary>
    public string? ThumbHashOf(string mediumUrl, string? previewUrl = null) =>
        _thumbHashes.GetOrAdd(mediumUrl, _ => ComputeThumbHash(previewUrl ?? mediumUrl) ?? (previewUrl is not null ? ComputeThumbHash(mediumUrl) : null));

    /// <summary>Seeds size, preview availability, and ThumbHash right after upload so MessageMapper needs zero disk reads.</summary>
    public void Seed(string mediumUrl, int width, int height, string? thumbHash, string? previewUrl = null)
    {
        if (width > 0 && height > 0) _sizes[mediumUrl] = (width, height);
        if (thumbHash is not null) _thumbHashes[mediumUrl] = thumbHash;
        if (previewUrl is not null) _exists[previewUrl] = true;
    }

    /// <summary>Drops a kept answer, so the next <see cref="Of"/> reads the file again.</summary>
    public void Forget(string url)
    {
        _sizes.TryRemove(url, out _);
        _exists.TryRemove(url, out _);
        _thumbHashes.TryRemove(url, out _);
    }

    private (int Width, int Height)? Read(string url)
    {
        if (uploads.PathOf(url) is not { } path || !File.Exists(path)) return null;
        try
        {
            var info = Image.Identify(path);
            return info.Width > 0 && info.Height > 0 ? (info.Width, info.Height) : null;
        }
        catch (Exception)
        {
            return null;   // not a picture, or a damaged file: the row keeps its fallback box
        }
    }

    private string? ComputeThumbHash(string url)
    {
        if (uploads.PathOf(url) is not { } path || !File.Exists(path)) return null;
        try
        {
            // One frame only so animated WebP/GIF uploads compute their placeholder quickly and with minimal memory.
            using var image = Image.Load(new DecoderOptions { MaxFrames = 1 }, path);
            return ThumbHash.Encode(image);
        }
        catch (Exception)
        {
            return null;
        }
    }
}
