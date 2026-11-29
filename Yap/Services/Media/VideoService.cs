using Yap.Services.Gifs;

namespace Yap.Services.Media;

/// <summary>
/// FFmpeg wrapper for video processing: poster extraction and compression.
/// Mirrors ImageService pattern — singleton, fire-and-forget background work.
/// The ffmpeg probe and the process runner are the ones of <see cref="GifFfmpegHelper"/>, as in VoiceService.
/// </summary>
public class VideoService(ILogger<VideoService> logger, GifFfmpegHelper ffmpeg)
{
    /// <summary>Whether FFmpeg is available on this system. The helper's constructor runs the probe, and the
    /// helper is a constructor parameter here, so the value is set before a VideoService exists.</summary>
    public static bool IsAvailable => GifFfmpegHelper.IsAvailable;

    private static readonly HashSet<string> VideoExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".mp4", ".m4v", ".webm", ".mov", ".avi", ".mkv", ".3gp", ".3g2"
    };

    // Caps concurrent video ffmpeg processes (poster + transcode) at two so multi-file or multi-user uploads
    // cannot OOM-kill the server or starve CPU past the 15-minute timeout (#7). Kept separate from GifFfmpegHelper's
    // semaphore so long video transcodes never block 3-second voice notes or GIF imports.
    private static readonly SemaphoreSlim FfmpegGate = new(2, 2);
    private const int ProbeTimeoutMs = 10_000;
    // 15 min timeout; the client wait stays above it (WORK_MS in upload.js).
    private const int CompressTimeoutMs = 15 * 60 * 1000;

    /// <summary>
    /// Checks if a file extension is a supported video type.
    /// </summary>
    public static bool IsVideoFile(string extension) => VideoExtensions.Contains(extension);

    /// <summary>
    /// URL convention: /uploads/{guid}.mov → /uploads/{guid}_poster.webp
    /// </summary>
    public static string GetPosterUrl(string originalUrl)
    {
        var lastDot = originalUrl.LastIndexOf('.');
        if (lastDot < 0) return originalUrl;
        return $"{originalUrl[..lastDot]}_poster.webp";
    }

    /// <summary>
    /// URL convention: /uploads/{guid}.mov → /uploads/{guid}.mp4
    /// </summary>
    public static string GetCompressedUrl(string originalUrl)
    {
        var lastDot = originalUrl.LastIndexOf('.');
        if (lastDot < 0) return originalUrl;
        return $"{originalUrl[..lastDot]}.mp4";
    }

    /// <summary>
    /// Extracts a poster frame from the video (~1s, blocking).
    /// Returns the poster file path, or null on failure.
    /// </summary>
    public async Task<string?> GeneratePosterAsync(string videoPath)
    {
        if (!IsAvailable) return null;

        try
        {
            var directory = Path.GetDirectoryName(videoPath)!;
            var filename = Path.GetFileNameWithoutExtension(videoPath);
            var posterPath = Path.Combine(directory, $"{filename}_poster.webp");
            var videoMap = await BestVideoStreamMapAsync(videoPath) ?? "-map 0:V:0";

            // Extract frame at 1 second from the primary video stream (skipping attached_pic / single-frame cover art)
            var args = $"-hide_banner -nostats -i \"{videoPath}\" {videoMap} -ss 00:00:01 -frames:v 1 -vf \"scale=800:-2\" -y \"{posterPath}\"";
            var exitCode = await RunFfmpegAsync(args);

            // If 1s seek failed (video shorter than 1s), try at 0s
            if (exitCode != 0 || !File.Exists(posterPath))
            {
                args = $"-hide_banner -nostats -i \"{videoPath}\" {videoMap} -ss 00:00:00 -frames:v 1 -vf \"scale=800:-2\" -y \"{posterPath}\"";
                exitCode = await RunFfmpegAsync(args);
            }

            if (exitCode == 0 && File.Exists(posterPath))
            {
                logger.LogDebug("Poster generated: {PosterPath}", posterPath);
                return posterPath;
            }

            logger.LogWarning("Failed to generate poster for {VideoPath}", videoPath);
            return null;
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error generating poster for {VideoPath}", videoPath);
            return null;
        }
    }

    /// <summary>
    /// Compresses video to MP4 H.264 (background, slow).
    /// Returns the compressed file path, duration in ms, and whether the run timed out.
    /// Deletes the original file after successful compression. A failure leaves the original as it was
    /// and no .mp4 beside it.
    /// </summary>
    public async Task<(string? Path, long DurationMs, bool TimedOut)> CompressVideoAsync(string videoPath)
    {
        if (!IsAvailable) return (null, 0, false);

        try
        {
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var directory = Path.GetDirectoryName(videoPath)!;
            var filename = Path.GetFileNameWithoutExtension(videoPath);
            var compressedPath = Path.Combine(directory, $"{filename}.mp4");
            var extension = Path.GetExtension(videoPath).ToLowerInvariant();

            var fileSize = new FileInfo(videoPath).Length;

            // Every video runs through ffmpeg — including <= 8 MB .mp4 clips (chosen over an ffprobe codec fast-path
            // for simplicity, #10): guarantees 8-bit yuv420p H.264, stereo AAC, even dimensions, +faststart, and rejects
            // corrupt payloads instead of serving unplayable HEVC/AV1/10-bit streams raw.
            // ffmpeg never writes to the final name, also not for a .mov, where that name is free. A run that fails
            // or that the time limit stops leaves half a file, and at the final name that half looks like a finished
            // video to every check for the file (TusEndpoints, VideoPosterBackfill).
            var outputPath = Path.Combine(directory, $"{filename}_compressed.mp4");
            var isInPlace = string.Equals(videoPath, compressedPath, StringComparison.OrdinalIgnoreCase);

            // Pick the video stream with actual motion packets (skipping attached_pic and 1-frame Matroska cover art, #11);
            // fall back to optional 0:V:0? for audio-only clips.
            var videoMap = await BestVideoStreamMapAsync(videoPath) ?? "-map 0:V:0?";
            // -pix_fmt yuv420p prevents 10-bit HDR / 4:2:2 / 4:4:4 H.264 profiles (#9);
            // trunc(.../2)*2 keeps odd-width inputs (< 1280px) divisible by 2 (#2); -ac 2 downmixes >7.1 layouts (#3).
            var args = $"-hide_banner -nostats -y -i \"{videoPath}\" {videoMap} -map 0:a:0? " +
                       $"-c:v libx264 -pix_fmt yuv420p -crf 23 -preset medium -threads 2 " +
                       $"-vf \"scale='trunc(min(1280,iw)/2)*2':-2\" " +
                       $"-c:a aac -ac 2 -b:a 128k -movflags +faststart -map_metadata -1 \"{outputPath}\"";
            int exitCode;
            string stderr;
            await FfmpegGate.WaitAsync();
            try
            {
                (exitCode, _, stderr) = await ffmpeg.RunProcessAsync("ffmpeg", args, CompressTimeoutMs, CancellationToken.None);
            }
            finally { FfmpegGate.Release(); }

            if (exitCode == 0 && File.Exists(outputPath) && new FileInfo(outputPath).Length > 0 && await HasPlayableOutputAsync(videoPath, outputPath))
            {
                // For an .mp4 upload the move replaces the original. This changes the bytes at a public URL that
                // browsers keep for a year (Program.cs), so the caller must not give the URL to anyone before
                // this method returns (TusEndpoints).
                File.Move(outputPath, compressedPath, overwrite: true);
                if (!isInPlace)
                {
                    // Delete original (different extension, e.g., .mov)
                    GifFfmpegHelper.TryDelete(videoPath);
                }

                sw.Stop();
                logger.LogInformation("Video compressed: {CompressedPath} ({OriginalSize}KB → {NewSize}KB) in {Duration}ms",
                    compressedPath,
                    fileSize / 1024,
                    new FileInfo(compressedPath).Length / 1024,
                    sw.ElapsedMilliseconds);
                return (compressedPath, sw.ElapsedMilliseconds, false);
            }

            // Cleanup temp file on failure
            GifFfmpegHelper.TryDelete(outputPath);

            var timedOut = exitCode == -1 && stderr == "Timeout";
            if (timedOut)
                logger.LogWarning("Video compression timed out after {TimeoutMin} min for {VideoPath}", CompressTimeoutMs / 60_000, videoPath);
            else
                logger.LogWarning("Failed to compress video {VideoPath} (exit code: {ExitCode}): {Stderr}", videoPath, exitCode, GifFfmpegHelper.TruncateTail(stderr));
            return (null, 0, timedOut);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error compressing video {VideoPath}", videoPath);
            return (null, 0, false);
        }
    }

    // Selects the primary non-cover-art video stream by counting stream packets via ffprobe (#11).
    private async Task<string?> BestVideoStreamMapAsync(string videoPath)
    {
        var (exit, json, _) = await ffmpeg.RunProcessAsync(
            "ffprobe",
            $"-v error -select_streams v -count_packets -show_entries stream=index,nb_read_packets,disposition -of json \"{videoPath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        if (exit != 0 || string.IsNullOrWhiteSpace(json)) return null;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("streams", out var streams) || streams.ValueKind != System.Text.Json.JsonValueKind.Array)
                return null;
            var candidates = new List<(int Index, long Packets, bool AttachedPic)>();
            foreach (var s in streams.EnumerateArray())
            {
                if (!s.TryGetProperty("index", out var idxProp) || !idxProp.TryGetInt32(out var idx)) continue;
                var pktsStr = s.TryGetProperty("nb_read_packets", out var pProp) ? pProp.GetString() : null;
                if (!long.TryParse(pktsStr, out var pkts) || pkts <= 0) continue;
                var attached = s.TryGetProperty("disposition", out var d)
                               && d.TryGetProperty("attached_pic", out var ap)
                               && ap.ValueKind == System.Text.Json.JsonValueKind.Number
                               && ap.GetInt32() == 1;
                candidates.Add((idx, pkts, attached));
            }
            if (candidates.Count == 0) return null;
            var nonCover = candidates.Where(c => !c.AttachedPic).ToList();
            var pool = nonCover.Count > 0 ? nonCover : candidates;
            return $"-map 0:{pool.MaxBy(c => c.Packets).Index}";
        }
        catch
        {
            return null;
        }
    }

    // Corrupt MP4s with intact moov headers but destroyed mdat payloads can exit 0 in ffmpeg while writing 0 video packets (#10).
    private async Task<bool> HasPlayableOutputAsync(string sourcePath, string outputPath)
    {
        var (_, srcStreams, _) = await ffmpeg.RunProcessAsync(
            "ffprobe", $"-v error -select_streams V:0 -show_entries stream=codec_type -of csv=p=0 \"{sourcePath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        var selector = !string.IsNullOrWhiteSpace(srcStreams) ? "v:0" : "a:0";
        var (exit, outPackets, _) = await ffmpeg.RunProcessAsync(
            "ffprobe", $"-v error -select_streams {selector} -count_packets -show_entries stream=nb_read_packets -of csv=p=0 \"{outputPath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        return exit == 0 && long.TryParse(outPackets.Trim(), out var packets) && packets > 0;
    }

    // The exit code, or -1 when the time limit stopped ffmpeg. Gated by FfmpegGate (separate from GifFfmpegHelper's
    // LimitedAsync so multi-minute video encodes never block voice messages or GIF previews).
    private async Task<int> RunFfmpegAsync(string args, int timeoutMs = 30_000)
    {
        await FfmpegGate.WaitAsync();
        try { return (await ffmpeg.RunProcessAsync("ffmpeg", args, timeoutMs, CancellationToken.None)).ExitCode; }
        finally { FfmpegGate.Release(); }
    }
}
