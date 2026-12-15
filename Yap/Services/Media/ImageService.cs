using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats;
using SixLabors.ImageSharp.Formats.Gif;
using SixLabors.ImageSharp.Formats.Jpeg;
using SixLabors.ImageSharp.Formats.Png;
using SixLabors.ImageSharp.Formats.Webp;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;
using Yap.Services.Gifs;

namespace Yap.Services.Media;

/// <summary>
/// - Generates WebP thumbnails on upload at two sizes: 800px (gallery) and 1600px (lightbox)
/// - Experimental: for JPEG photo uploads (.jpg/.jpeg), also encodes progressive JPEG XL (.jxl) thumbnails via ffmpeg
///   when libjxl is available, while PNG and other formats stay WebP
/// - Uses SixLabors.ImageSharp for cross-platform image processing
/// - Smart resampling: Lanczos3 for photos, Box for screenshots/graphics
/// - A small file (<500KB) keeps its size and is only converted to WebP, within the limits of ThumbnailWidth
/// - Auto-orients images based on EXIF data
/// </summary>
public class ImageService
{
    // Available sizes for different use cases
    public const int SizeMedium = 800;  // Gallery and single image preview
    public const int SizeLarge = 1600;  // Lightbox (caps very large uploads)

    // Medium thumbnails (800px) use quality 85 for faster timeline loads on slow links;
    // large lightbox views (1600px), TIFF conversions, and avatars keep quality 90.
    private static readonly WebpEncoder MediumWebpEncoder = new() { Quality = 85 };
    private static readonly WebpEncoder WebpEncoder = new() { Quality = 90 };

    // Experimental JPEG XL settings for photo (.jpg/.jpeg) thumbnails via ffmpeg libjxl:
    // Butteraugli distance 1.25 (medium) balances crispness and smaller downloads; 1.0 (large) is near visually
    // lossless. Effort 5 keeps encoding fast (~20-70ms for 800px) so upload completion stays responsive.
    private const double JxlMediumDistance = 1.25;
    private const double JxlLargeDistance = 1.0;
    private const int JxlEffort = 5;

    // Skip processing for small files (already optimized)
    private const int SmallFileThreshold = 500 * 1024; // 500 KB

    // One decode at a time. A message with several pictures completes its uploads together, and four
    // concurrent decodes of 1500 px images took the process down on a Windows dev machine (2026-10-15)
    // while the same files passed one after another. The wait is a few hundred ms per picture.
    private static readonly SemaphoreSlim Gate = new(1, 1);

    // A picture that a person uploads is decoded whole for its thumbnails and for a profile picture, at 4 bytes a
    // pixel or more, and the size of the file says nothing about the pixels: a PNG of one colour, 10000 x 10000, is
    // 300 KB on disk and took 2 GB of memory (measured 2026-11-11). 50 MP lets the full photo of a 50 MP phone
    // camera through (8160 x 6120). An upload is refused by the pixels of one frame (OverMaxPixelsAsync). A decode
    // counts all frames of an animation together and reads the ones that fit (WithinMaxPixels).
    public const long MaxPixels = 50_000_000;
    // A thumbnail keeps the size of a small file and the height of a tall picture (SaveThumbnailAsync), and the WebP
    // encoder needs several times the memory of the decode. Far above every real case: a screenshot of 1080 x 10000
    // has 11 MP, a 4K screenshot 8 MP.
    private const long MaxThumbnailPixels = 16_000_000;
    // The longest side that the WebP format can hold. The encoder throws above it, and the picture then has no
    // thumbnail at all: a screenshot of 1080 x 20000 is within every pixel limit here and lost its thumbnails this way.
    private const int MaxWebpSide = 16383;

    // Link card pictures (SaveWebpFitAsync): small and many, so a lower quality than the uploads' thumbnails.
    private static readonly WebpEncoder FitEncoder = new() { Quality = 80 };
    // The pictures come from any page a person links to. 16 MP is far above what a 640 px result needs and keeps one
    // decode in the tens of MB.
    private const long MaxFitPixels = 16_000_000;

    /// <summary>
    /// A picture from the network as a WebP no larger than <paramref name="maxSide"/> on either side, or false when
    /// the bytes are no picture or too many pixels. Behind the same gate as the uploads: a room open after a deploy
    /// can queue hundreds of link cards at once, and parallel decodes are what took the process down. One frame
    /// only, and a large picture is scaled down while it is decoded (a JPEG skips the full-size decode), so an
    /// animation or a huge photo costs little. A small picture keeps its size. <paramref name="source"/> must be
    /// seekable.
    /// </summary>
    public async Task<bool> SaveWebpFitAsync(Stream source, string path, int maxSide)
    {
        await Gate.WaitAsync();
        try
        {
            var info = await Image.IdentifyAsync(source);
            if ((long)info.Width * info.Height > MaxFitPixels) return false;
            source.Position = 0;
            var box = new Size(maxSide, maxSide);
            var tooLarge = info.Width > maxSide || info.Height > maxSide;
            // TargetSize is only a decode hint that saves memory, never the limit. ImageSharp enlarges a small picture
            // to it (a 1x1 tracking pixel became 640x640) and does nothing when one side already equals it (640x2000
            // stayed 640x2000). So it is set only for a picture that must shrink, and the Resize below is the limit.
            var options = new DecoderOptions { MaxFrames = 1, TargetSize = tooLarge ? box : null };
            using var image = await Image.LoadAsync(options, source);
            // A square box, so the limit still holds after AutoOrient swaps width and height.
            if (image.Width > maxSide || image.Height > maxSide) image.Mutate(x => x.Resize(new ResizeOptions { Size = box, Mode = ResizeMode.Max }));
            image.Mutate(x => x.AutoOrient());
            await image.SaveAsync(path, FitEncoder);
            return true;
        }
        catch (ImageFormatException)
        {
            return false;   // not a picture, or a broken one
        }
        finally { Gate.Release(); }
    }

    /// <summary>The size of a picture with more than <see cref="MaxPixels"/> in one frame, or null. Reads the header
    /// only, so the upload endpoint can refuse such a picture with the reason before anything decodes it. Null also
    /// for bytes that are no picture: the endpoint asks before it knows what the file is (a GIF upload can be a video),
    /// and "is it a picture" has its own check and its own refusal there.</summary>
    public static async Task<Size?> OverMaxPixelsAsync(string path)
    {
        try
        {
            var info = await Image.IdentifyAsync(path);
            return (long)info.Width * info.Height > MaxPixels ? info.Size : null;
        }
        catch (ImageFormatException) { return null; }
    }

    /// <summary>
    /// How a picture from a person is decoded: within <see cref="MaxPixels"/>, or not at all (null) when one frame
    /// alone has more. Of an animation, the frames that fit are read: a very long one gets a shorter loop (a profile
    /// picture, an APNG's thumbnail; an animated WebP is its own thumbnail then, see GenerateSingleThumbnailAsync),
    /// and the file itself stays as it came. EVERY full decode of such a picture goes through here. The
    /// plain Image.LoadAsync(path) takes whatever the header says.
    /// </summary>
    private static DecoderOptions? WithinMaxPixels(ImageInfo info)
    {
        var frame = Math.Max(1, (long)info.Width * info.Height);
        if (frame > MaxPixels) return null;
        // More than one frame only for the formats that hold an animation: there each frame is drawn on the one
        // canvas whose size the header gives, so "frames x canvas" is the true cost. A TIFF holds pages, each with a
        // size of its own, and the header gives the first: with a page of 10 x 10 in front, a second page of
        // 20000 x 20000 was within this budget, and the decoder reads every page it is allowed before it compares
        // their sizes. One frame is all a thumbnail of such a file needs.
        var animation = info.Metadata.DecodedImageFormat is GifFormat or WebpFormat or PngFormat;
        return new DecoderOptions { MaxFrames = animation ? (uint)(MaxPixels / frame) : 1 };
    }

    /// <summary>
    /// The picture at <paramref name="sourcePath"/> as a WebP at <paramref name="webpPath"/>, oriented, one frame,
    /// or false when the bytes do not decode or encode. For an upload in a format that browsers do not show (TIFF):
    /// the file a person opens from the row must be a picture every browser shows. The copy is at most
    /// <see cref="MaxThumbnailPixels"/>, for the reason given there: the encoder needs several times the memory of
    /// the decode, and this is the one encode of a full picture. The device makes the same 16 MP of a picture it
    /// has to redraw (upload.js).
    /// </summary>
    public async Task<bool> SaveAsWebpAsync(string sourcePath, string webpPath)
    {
        await Gate.WaitAsync();
        try
        {
            var info = await Image.IdentifyAsync(sourcePath);
            if (WithinMaxPixels(info) is not { } options) return false;   // the upload endpoint refuses these; this is the guard at the decode itself
            using var image = await Image.LoadAsync(options, sourcePath);
            image.Mutate(x => x.AutoOrient());
            var scale = Math.Min(1, Math.Sqrt((double)MaxThumbnailPixels / Math.Max(1L, (long)image.Width * image.Height)));
            var width = Math.Min(MaxWebpSide, (int)(image.Width * scale));
            var height = Math.Min(MaxWebpSide, (int)(image.Height * scale));
            if (width < image.Width || height < image.Height)
                image.Mutate(x => x.Resize(new ResizeOptions { Size = new Size(width, height), Mode = ResizeMode.Max, Sampler = KnownResamplers.Lanczos3 }));
            await image.SaveAsync(webpPath, WebpEncoder);
            return new FileInfo(webpPath).Length > 0;
        }
        catch (Exception ex)
        {
            try { File.Delete(webpPath); } catch { }   // a half file at the final name would be served as the picture
            Console.WriteLine($"Failed to convert {sourcePath} to WebP: {ex.Message}");
            return false;
        }
        finally { Gate.Release(); }
    }

    /// <summary>
    /// Generates only the medium (800px) thumbnail for fast initial display.
    /// Returns false when the file cannot be decoded or encoded, so the upload endpoint never posts a 404 image.
    /// </summary>
    public Task<bool> GenerateMediumThumbnailAsync(string originalPath) =>
        GenerateSingleThumbnailAsync(originalPath, SizeMedium);

    /// <summary>
    /// Generates only the large (1600px) thumbnail for lightbox.
    /// </summary>
    public Task<bool> GenerateLargeThumbnailAsync(string originalPath) =>
        GenerateSingleThumbnailAsync(originalPath, SizeLarge);

    private async Task<bool> GenerateSingleThumbnailAsync(string originalPath, int size)
    {
        try
        {
            var (directory, filename, originalExtension, skipResizing) = GetFileInfo(originalPath);
            var thumbPath = Path.Combine(directory, $"{filename}_{size}px.webp");
            var wantJxl = UsesJxl(originalPath) && GifFfmpegHelper.HasLibJxl;
            var jxlPath = Path.Combine(directory, $"{filename}_{size}px.jxl");

            if (File.Exists(thumbPath) && (!wantJxl || File.Exists(jxlPath))) return true;

            byte[]? jxlRgb = null;
            int jxlWidth = 0, jxlHeight = 0;

            await Gate.WaitAsync();
            try
            {
                var info = await Image.IdentifyAsync(originalPath);
                if (WithinMaxPixels(info) is not { } options) return false;   // the upload endpoint refuses these; this is the guard at the decode itself
                // An animation with more frames than the decode may read would loop over its first seconds only
                // (54 frames at 1280 x 720), and the row and the viewer show nothing but the thumbnails. An animated
                // WebP is already what a thumbnail is, a WebP that a browser plays frame by frame, so it stands in
                // for both of its thumbnails as it came, the way a GIF is stored. The cost is disk: each thumbnail
                // has the size of the original. Other animated formats (APNG) keep the shorter loop: their bytes
                // are not WebP, and the thumbnail's name says WebP.
                if (info.Metadata.DecodedImageFormat is WebpFormat && info.FrameMetadataCollection.Count > options.MaxFrames)
                {
                    File.Copy(originalPath, thumbPath, overwrite: true);
                    return true;
                }
                using var image = await Image.LoadAsync(options, originalPath);
                image.Mutate(x => x.AutoOrient());

                // Only encode RGB24 JXL for true JPEG bytes (never a misnamed PNG/WebP with alpha saved as .jpg).
                var captureRgb = wantJxl && !File.Exists(jxlPath) && info.Metadata.DecodedImageFormat is JpegFormat;
                try
                {
                    (jxlRgb, jxlWidth, jxlHeight) = await SaveThumbnailAsync(image, thumbPath, size, originalExtension, skipResizing, captureRgb);
                }
                catch
                {
                    // An encoder that throws leaves the file it began. That file is no picture, the row shows it as
                    // a broken one, and File.Exists above keeps it for good. Without it the row asks again and gets a 404.
                    try { File.Delete(thumbPath); } catch { }
                    throw;
                }
                if (!File.Exists(thumbPath) || new FileInfo(thumbPath).Length == 0) return false;
            }
            finally { Gate.Release(); }

            // Run ffmpeg outside Gate so ImageSharp decodes of other uploads do not wait behind JXL encoding.
            // A failed JXL encode is non-fatal because the WebP fallback thumbnail is already on disk.
            if (jxlRgb is not null)
            {
                var distance = size == SizeMedium ? JxlMediumDistance : JxlLargeDistance;
                var ok = await _ffmpeg.EncodeJxlFromRgb24Async(jxlRgb, jxlWidth, jxlHeight, jxlPath, distance, JxlEffort);
                if (!ok)
                    _logger.LogWarning("JXL {Size}px thumbnail failed for {OriginalPath}; keeping WebP fallback", size, originalPath);
            }

            return true;
        }
        catch (Exception ex)
        {
            Console.WriteLine($"Failed to generate {size}px thumbnail for {originalPath}: {ex.Message}");
            return false;
        }
    }

    private static (string Directory, string Filename, string Extension, bool SkipResizing) GetFileInfo(string originalPath)
    {
        var directory = Path.GetDirectoryName(originalPath)!;
        var filename = Path.GetFileNameWithoutExtension(originalPath);
        var extension = Path.GetExtension(originalPath).ToLowerInvariant();
        var skipResizing = new FileInfo(originalPath).Length < SmallFileThreshold;
        return (directory, filename, extension, skipResizing);
    }

    /// <summary>The width of a thumbnail: the picture's own for a small file and for a narrow picture, else
    /// <paramref name="size"/>. Neither rule looks at the height, and a small file can hold any number of pixels (one
    /// colour compresses to almost nothing), so the result also stays within <see cref="MaxThumbnailPixels"/>, and
    /// neither side of the thumbnail is longer than <see cref="MaxWebpSide"/>.</summary>
    internal static int ThumbnailWidth(int imageWidth, int imageHeight, int size, bool smallFile)
    {
        var width = smallFile || imageWidth <= size ? imageWidth : size;
        var pixels = (long)width * width * imageHeight / imageWidth;
        if (pixels > MaxThumbnailPixels) width = (int)(width * Math.Sqrt((double)MaxThumbnailPixels / pixels));
        width = Math.Min(width, MaxWebpSide);                                           // a wide picture
        width = (int)Math.Min(width, (long)MaxWebpSide * imageWidth / imageHeight);     // a tall one: the height follows the width
        return Math.Max(1, width);
    }

    private static async Task<(byte[]? Rgb24, int Width, int Height)> SaveThumbnailAsync(
        Image image, string thumbPath, int size, string originalExtension, bool skipResizing, bool captureRgb)
    {
        var encoder = size == SizeMedium ? MediumWebpEncoder : WebpEncoder;
        var width = ThumbnailWidth(image.Width, image.Height, size, skipResizing);
        // Ultra-tall images (e.g. 1x20000 or 2x40000) clamp width to 1 while height stays above MaxWebpSide (16383),
        // which causes WebpEncoder to throw. Clamp both axes independently to [1, MaxWebpSide].
        if (width == image.Width && image.Height <= MaxWebpSide)
        {
            if (!File.Exists(thumbPath)) await image.SaveAsync(thumbPath, encoder);
            return captureRgb ? ExtractRgb24(image) : (null, 0, 0);
        }
        else
        {
            var scale = Math.Min((double)width / image.Width, (double)MaxWebpSide / image.Height);
            var targetWidth = Math.Clamp((int)Math.Round(image.Width * scale), 1, MaxWebpSide);
            var targetHeight = Math.Clamp((int)Math.Round(image.Height * scale), 1, MaxWebpSide);

            // Use different resamplers based on original format:
            // - Lanczos3 for photos (jpg/webp) - smooth gradients
            // - Box for screenshots/graphics (png/gif) - preserves sharp edges
            var sampler = originalExtension is ".png" or ".gif"
                ? KnownResamplers.Box
                : KnownResamplers.Lanczos3;

            using var resized = image.Clone(x => x.Resize(new ResizeOptions
            {
                Size = new Size(targetWidth, targetHeight),
                Mode = ResizeMode.Stretch,
                Sampler = sampler
            }));

            if (!File.Exists(thumbPath)) await resized.SaveAsync(thumbPath, encoder);
            return captureRgb ? ExtractRgb24(resized) : (null, 0, 0);
        }
    }

    private static (byte[] Rgb24, int Width, int Height) ExtractRgb24(Image image)
    {
        using var rgb = image.CloneAs<Rgb24>();
        var bytes = new byte[rgb.Width * rgb.Height * 3];
        rgb.CopyPixelDataTo(bytes);
        return (bytes, rgb.Width, rgb.Height);
    }

    /// <summary>Whether an upload path or URL uses experimental JPEG XL photo thumbnails (.jpg and .jpeg only; PNG stays WebP).</summary>
    public static bool UsesJxl(string urlOrPath) =>
        Path.GetExtension(urlOrPath).ToLowerInvariant() is ".jpg" or ".jpeg";

    /// <summary>
    /// Gets the URL for a specific size variant (always WebP).
    /// Convention: /uploads/image.jpg -> /uploads/image_800px.webp
    /// </summary>
    public static string GetSizedUrl(string originalUrl, int size)
    {
        var lastDot = originalUrl.LastIndexOf('.');
        if (lastDot < 0) return originalUrl;

        return $"{originalUrl[..lastDot]}_{size}px.webp";
    }

    /// <summary>
    /// Gets the JPEG XL URL for a specific size variant.
    /// Convention: /uploads/image.jpg -> /uploads/image_800px.jxl
    /// </summary>
    public static string GetSizedJxlUrl(string originalUrl, int size)
    {
        var lastDot = originalUrl.LastIndexOf('.');
        if (lastDot < 0) return originalUrl;

        return $"{originalUrl[..lastDot]}_{size}px.jxl";
    }

    /// <summary>The large URL of a medium URL, or null when the URL is not a medium one. For a pin copied before
    /// 2026-11-04, which holds only the medium URL (SH-48): the two differ only in the size of the suffix.</summary>
    public static string? LargeOfMedium(string mediumUrl)
    {
        var suffix = $"_{SizeMedium}px.webp";
        return mediumUrl.EndsWith(suffix, StringComparison.Ordinal) ? $"{mediumUrl[..^suffix.Length]}_{SizeLarge}px.webp" : null;
    }

    // Convenience methods for common sizes
    public static string GetMediumUrl(string originalUrl) => GetSizedUrl(originalUrl, SizeMedium);
    public static string GetLargeUrl(string originalUrl) => GetSizedUrl(originalUrl, SizeLarge);
    public static string GetMediumJxlUrl(string originalUrl) => GetSizedJxlUrl(originalUrl, SizeMedium);
    public static string GetLargeJxlUrl(string originalUrl) => GetSizedJxlUrl(originalUrl, SizeLarge);

    // Profile picture settings
    private const int ProfilePictureSize = 128;
    private readonly string _profiles;
    private readonly GifFfmpegHelper _ffmpeg;
    private readonly ILogger<ImageService> _logger;

    public ImageService(UploadPaths uploads, GifFfmpegHelper ffmpeg, ILogger<ImageService> logger)
    {
        _profiles = uploads.Profiles;
        _ffmpeg = ffmpeg;
        _logger = logger;
    }

    /// <summary>
    /// Generates a profile picture thumbnail (128px square WebP).
    /// Returns the URL path to the generated image, or an actionable error message on refusal.
    /// Deletes any existing profile picture for this user only after validation passes.
    /// </summary>
    public async Task<(string? Url, string? Error)> GenerateProfilePictureAsync(Stream imageStream, Guid userId)
    {
        // Behind the gate of the uploads, for the same reason: this decodes up to MaxPixels whole (about 200 MB) for a
        // result of 128 px, and a person can send many pictures at once. Without the gate ten such requests held
        // ten decodes at the same time.
        await Gate.WaitAsync();
        try
        {
            Directory.CreateDirectory(_profiles);

            ImageInfo info;
            try { info = await Image.IdentifyAsync(imageStream); }
            catch (ImageFormatException) { return (null, "This file is not a picture, or it is damaged"); }

            // Before the old picture goes: a file that is refused here leaves the person's picture as it is.
            // The stream of a form file can be read twice.
            if (WithinMaxPixels(info) is not { } options)
                return (null, $"This picture is too large ({info.Width} x {info.Height} pixels). The limit is {MaxPixels / 1_000_000} megapixels");
            imageStream.Position = 0;

            using var image = await Image.LoadAsync(options, imageStream);
            image.Mutate(x => x
                .AutoOrient()
                .Resize(new ResizeOptions
                {
                    Size = new Size(ProfilePictureSize, ProfilePictureSize),
                    Mode = ResizeMode.Crop,
                    Position = AnchorPositionMode.Center
                }));

            // Delete existing profile picture only after the new one decoded cleanly.
            var existingFiles = Directory.GetFiles(_profiles, $"{userId}.*");
            foreach (var file in existingFiles)
            {
                try { File.Delete(file); } catch { }
            }

            var outputPath = Path.Combine(_profiles, $"{userId}.webp");
            // The file keeps one name per user and is overwritten in place. A browser keys its image cache on the
            // whole URL, so the upload time in the query is what makes every open client fetch the new picture.
            var urlPath = $"/uploads/profiles/{userId}.webp?v={DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}";

            await image.SaveAsync(outputPath, WebpEncoder);

            return (urlPath, null);
        }
        catch (Exception ex)
        {
            Console.WriteLine($"Failed to generate profile picture for user {userId}: {ex.Message}");
            return (null, "Could not process this image");
        }
        finally { Gate.Release(); }
    }

    /// <summary>
    /// Deletes a user's profile picture.
    /// </summary>
    public void DeleteProfilePicture(Guid userId)
    {
        try
        {
            var filePath = Path.Combine(_profiles, $"{userId}.webp");
            if (File.Exists(filePath))
            {
                File.Delete(filePath);
            }
        }
        catch (Exception ex)
        {
            Console.WriteLine($"Failed to delete profile picture for user {userId}: {ex.Message}");
        }
    }
}
