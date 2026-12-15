using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats;
using SixLabors.ImageSharp.Formats.Gif;
using SixLabors.ImageSharp.Formats.Png;
using SixLabors.ImageSharp.Formats.Webp;
using SixLabors.ImageSharp.Processing;

namespace Yap.Services.Media;

/// <summary>
/// - Generates WebP thumbnails on upload at three sizes: 360px (fast preview), 800px (gallery), and 1600px (lightbox)
/// - Uses SixLabors.ImageSharp for cross-platform image processing
/// - Smart resampling: Lanczos3 for photos, Box for screenshots and graphics
/// - Resizes every image that exceeds the target dimensions, regardless of input byte size
/// - Auto-orients images based on EXIF data
/// </summary>
public class ImageService
{
    // Available sizes for different use cases
    public const int SizePreview = 360; // Lightweight fast preview (~6-15 KB) for slow links and dense grids
    public const int SizeMedium = 800;  // Gallery and single image preview
    public const int SizeLarge = 1600;  // Lightbox (caps very large uploads)

    // Preview thumbnails (360px) use quality 68 so a slow link paints a clear image quickly;
    // medium thumbnails (800px) use quality 85; large lightbox views (1600px), TIFF conversions, and avatars keep 90.
    private static readonly WebpEncoder PreviewWebpEncoder = new() { Quality = 68 };
    private static readonly WebpEncoder MediumWebpEncoder = new() { Quality = 85 };
    private static readonly WebpEncoder WebpEncoder = new() { Quality = 90 };

    // Cap portrait photo height to 800px on medium (600x800 for 3:4, 450x800 for 9:16), cutting bytes 2x-3x
    // while keeping tall scrolling screenshots (> 2.2:1) width-capped so text remains legible.
    private const double PortraitFitMaxAspect = 2.2;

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
            var (directory, filename, originalExtension) = GetFileInfo(originalPath);
            var thumbPath = Path.Combine(directory, $"{filename}_{size}px.webp");

            if (File.Exists(thumbPath)) return true;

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

                int savedW, savedH;
                string? thumbHash = null;
                string? previewUrl = null;
                try
                {
                    (savedW, savedH, thumbHash, previewUrl) = await SaveThumbnailAsync(
                        image, thumbPath, directory, filename, size, originalExtension);
                }
                catch
                {
                    // An encoder that throws leaves the file it began. That file is no picture, the row shows it as
                    // a broken one, and File.Exists above keeps it for good. Without it the row asks again and gets a 404.
                    try { File.Delete(thumbPath); } catch { }
                    throw;
                }
                if (!File.Exists(thumbPath) || new FileInfo(thumbPath).Length == 0) return false;
                if (size == SizeMedium)
                    _sizes?.Seed($"/uploads/{filename}_{SizeMedium}px.webp", savedW, savedH, thumbHash, previewUrl);
                return true;
            }
            finally { Gate.Release(); }
        }
        catch (Exception ex)
        {
            Console.WriteLine($"Failed to generate {size}px thumbnail for {originalPath}: {ex.Message}");
            return false;
        }
    }

    private static (string Directory, string Filename, string Extension) GetFileInfo(string originalPath)
    {
        var directory = Path.GetDirectoryName(originalPath)!;
        var filename = Path.GetFileNameWithoutExtension(originalPath);
        var extension = Path.GetExtension(originalPath).ToLowerInvariant();
        return (directory, filename, extension);
    }

    /// <summary>The width of a thumbnail: the picture's own when narrow, else <paramref name="size"/>. Medium
    /// portrait photos (aspect ratio up to 2.2:1) also cap height to <see cref="SizeMedium"/> so tall phone shots
    /// stay light in the timeline without shrinking long screenshots. The result stays within
    /// <see cref="MaxThumbnailPixels"/> and <see cref="MaxWebpSide"/>.</summary>
    internal static int ThumbnailWidth(int imageWidth, int imageHeight, int size)
    {
        var width = imageWidth <= size ? imageWidth : size;
        if (size == SizeMedium && imageHeight > imageWidth && (double)imageHeight / imageWidth <= PortraitFitMaxAspect)
            width = Math.Min(width, (int)Math.Round((double)size * imageWidth / imageHeight));
        var pixels = (long)width * width * imageHeight / imageWidth;
        if (pixels > MaxThumbnailPixels) width = (int)(width * Math.Sqrt((double)MaxThumbnailPixels / pixels));
        width = Math.Min(width, MaxWebpSide);                                           // a wide picture
        width = (int)Math.Min(width, (long)MaxWebpSide * imageWidth / imageHeight);     // a tall one: the height follows the width
        return Math.Max(1, width);
    }

    private static async Task<(int Width, int Height, string? ThumbHash, string? PreviewUrl)> SaveThumbnailAsync(
        Image image, string thumbPath, string directory, string filename, int size, string originalExtension)
    {
        var encoder = size == SizeMedium ? MediumWebpEncoder : WebpEncoder;
        var width = ThumbnailWidth(image.Width, image.Height, size);
        // Ultra-tall images (e.g. 1x20000 or 2x40000) clamp width to 1 while height stays above MaxWebpSide (16383),
        // which causes WebpEncoder to throw. Clamp both axes independently to [1, MaxWebpSide].
        Image target = image;
        Image? resized = null;
        try
        {
            if (width != image.Width || image.Height > MaxWebpSide)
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

                resized = image.Clone(x => x.Resize(new ResizeOptions
                {
                    Size = new Size(targetWidth, targetHeight),
                    Mode = ResizeMode.Stretch,
                    Sampler = sampler
                }));
                target = resized;
            }

            await target.SaveAsync(thumbPath, encoder);

            if (size != SizeMedium) return (target.Width, target.Height, null, null);

            // Compute ThumbHash and the lightweight 360px preview right from the already-oriented image (no second decode).
            var thumbHash = ThumbHash.Encode(target);
            string? previewUrl = null;
            if (target.Width > SizePreview || target.Height > SizePreview)
            {
                var previewPath = Path.Combine(directory, $"{filename}_{SizePreview}px.webp");
                try
                {
                    using var preview = target.Clone(x => x.Resize(new ResizeOptions
                    {
                        Size = new Size(SizePreview, SizePreview),
                        Mode = ResizeMode.Max,
                        Sampler = originalExtension is ".png" or ".gif" ? KnownResamplers.Box : KnownResamplers.Lanczos3
                    }));
                    await preview.SaveAsync(previewPath, PreviewWebpEncoder);
                    if (File.Exists(previewPath) && new FileInfo(previewPath).Length > 0)
                        previewUrl = $"/uploads/{filename}_{SizePreview}px.webp";
                }
                catch
                {
                    // Preview failure is non-fatal because the medium 800px WebP is already on disk.
                    try { File.Delete(previewPath); } catch { }
                }
            }

            return (target.Width, target.Height, thumbHash, previewUrl);
        }
        finally
        {
            resized?.Dispose();
        }
    }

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

    /// <summary>The large URL of a medium URL, or null when the URL is not a medium one. For a pin copied before
    /// 2026-11-04, which holds only the medium URL (SH-48): the two differ only in the size of the suffix.</summary>
    public static string? LargeOfMedium(string mediumUrl)
    {
        var suffix = $"_{SizeMedium}px.webp";
        return mediumUrl.EndsWith(suffix, StringComparison.Ordinal) ? $"{mediumUrl[..^suffix.Length]}_{SizeLarge}px.webp" : null;
    }

    // Convenience methods for common sizes
    public static string GetPreviewUrl(string originalUrl) => GetSizedUrl(originalUrl, SizePreview);
    public static string GetMediumUrl(string originalUrl) => GetSizedUrl(originalUrl, SizeMedium);
    public static string GetLargeUrl(string originalUrl) => GetSizedUrl(originalUrl, SizeLarge);

    // Profile picture settings
    private const int ProfilePictureSize = 128;
    private readonly string _profiles;
    private readonly MediaSizes? _sizes;

    public ImageService(UploadPaths uploads, MediaSizes? sizes = null)
    {
        _profiles = uploads.Profiles;
        _sizes = sizes;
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
