using Yap.Services.Gifs;

namespace Yap.Services.Media;

/// <summary>
/// FFmpeg wrapper for video processing: the poster, and the MP4 that every browser plays. A video that already
/// meets the rules of that MP4 is copied into a new container (seconds); every other video is encoded (minutes).
/// Singleton, as ImageService. The ffmpeg probe and the process runner are the ones of <see cref="GifFfmpegHelper"/>,
/// as in VoiceService.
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

    // Two encodes at one time: with every upload at once, ten videos of one pick ran ten encoders on four cores,
    // and the box starved until the time limit. Separate from GifFfmpegHelper's semaphore, so a long video
    // never blocks a 3-second voice note or a GIF import, and separate from the quick gate below, so a 1-second
    // poster or a copy of a few seconds never waits behind two 10-minute encodes.
    private static readonly SemaphoreSlim FfmpegGate = new(2, 2);
    private static readonly SemaphoreSlim QuickGate = new(2, 2);
    private const int ProbeTimeoutMs = 10_000;
    private const int CopyTimeoutMs = 2 * 60 * 1000;   // a copy reads and writes the file once: seconds, also for 100 MB
    // The limit of the copy path, in pixels and in bits per second. The encode makes 1280 px at CRF 23, which is
    // about 2 to 4 Mbps for a phone clip, so a source under 6 Mbps gains nothing from it. A 50 Mbps screen
    // recording at 1280 px still goes to the encode and shrinks.
    private const int CopyMaxWidth = 1280;
    private const long CopyMaxBitsPerSecond = 6_000_000;
    // 15 min from the moment the job asks for the gate; the client wait stays above it (WORK_MS in upload.js) and
    // runs from the end of the upload, so a wait in the queue has to count. Otherwise the client gives up, and the
    // video that ffmpeg finishes later lands in uploads with no message to show it.
    private const int CompressTimeoutMs = 15 * 60 * 1000;
    private const int MinCompressMs = 60 * 1000;   // less than this left after the wait: refuse, do not start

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
            var videoMap = (await ProbeAsync(videoPath))?.BestVideoMap ?? "-map 0:V:0";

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
    /// Writes the MP4 that every browser plays: 8-bit 4:2:0 H.264 at 1280 px or less, AAC with two channels or
    /// less, the index at the front. A video that already is this (a phone clip, a clip from an earlier Yap) is
    /// copied into a new container in seconds; every other video is encoded, which takes minutes.
    /// Returns the file path, the duration in ms, and whether the run timed out or waited too long for a slot.
    /// Deletes the original after success. A failure leaves the original as it was and no .mp4 beside it.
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

            // ffmpeg never writes to the final name, also not for a .mov, where that name is free. A run that fails
            // or that the time limit stops leaves half a file, and at the final name that half looks like a finished
            // video to every check for the file (TusEndpoints, VideoPosterBackfill).
            var outputPath = Path.Combine(directory, $"{filename}_compressed.mp4");
            var isInPlace = string.Equals(videoPath, compressedPath, StringComparison.OrdinalIgnoreCase);

            // One probe serves the stream pick and the copy decision. The pick wants the video stream with the
            // motion packets, not a cover picture (attached_pic, or the one-frame cover of a Matroska file); an
            // audio-only clip gets the optional 0:V:0? and keeps its sound.
            var probe = await ProbeAsync(videoPath);
            var videoMap = probe?.BestVideoMap ?? "-map 0:V:0?";
            var copy = probe is { BestVideo: { } video } && MeetsCopyRules(probe, video, extension, fileSize);

            // The copy keeps the streams as they are and only writes the MP4 container with the index at the front.
            // -map_metadata -1 drops the container tags (GPS, device) in both paths.
            // The encode: -pix_fmt yuv420p turns 10-bit HDR, 4:2:2 and 4:4:4 sources into what browsers decode;
            // trunc(.../2)*2 keeps an odd width divisible by two, which H.264 needs; -ac 2 mixes a 5.1 or 7.1 track
            // down to stereo. No thread cap on x264: the gate bounds the load to two encoders, and a cap of two
            // threads made one encode about two times slower under the same 15-minute limit (a 9-minute phone video
            // would time out alone).
            var args = copy
                ? $"-hide_banner -nostats -y -i \"{videoPath}\" {videoMap} -map 0:a:0? -c copy -movflags +faststart -map_metadata -1 \"{outputPath}\""
                : $"-hide_banner -nostats -y -i \"{videoPath}\" {videoMap} -map 0:a:0? " +
                  $"-c:v libx264 -pix_fmt yuv420p -crf 23 -preset medium " +
                  $"-vf \"scale='trunc(min({CopyMaxWidth},iw)/2)*2':-2\" " +
                  $"-c:a aac -ac 2 -b:a 128k -movflags +faststart -map_metadata -1 \"{outputPath}\"";
            int exitCode;
            string stderr;
            if (copy)
            {
                (exitCode, _, stderr) = await RunQuickAsync(args, CopyTimeoutMs);
            }
            else
            {
                var deadline = Environment.TickCount64 + CompressTimeoutMs;
                await FfmpegGate.WaitAsync();
                try
                {
                    var left = (int)Math.Min(int.MaxValue, deadline - Environment.TickCount64);
                    if (left < MinCompressMs)
                    {
                        logger.LogWarning("Video compression of {VideoPath} waited {WaitMin} min for a slot: refused as busy", videoPath, (CompressTimeoutMs - left) / 60_000);
                        return (null, 0, true);
                    }
                    (exitCode, _, stderr) = await ffmpeg.RunProcessAsync("ffmpeg", args, left, CancellationToken.None);
                }
                finally { FfmpegGate.Release(); }
            }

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
                logger.LogInformation("Video {How}: {CompressedPath} ({OriginalSize}KB to {NewSize}KB) in {Duration}ms",
                    copy ? "copied" : "compressed",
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
                logger.LogWarning("Video {How} timed out after {TimeoutMin} min for {VideoPath}", copy ? "copy" : "compression", (copy ? CopyTimeoutMs : CompressTimeoutMs) / 60_000, videoPath);
            else
                logger.LogWarning("Failed to {How} video {VideoPath} (exit code: {ExitCode}): {Stderr}", copy ? "copy" : "compress", videoPath, exitCode, GifFfmpegHelper.TruncateTail(stderr));
            return (null, 0, timedOut);
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Error compressing video {VideoPath}", videoPath);
            return (null, 0, false);
        }
    }

    // Whether the copy gives the same MP4 the encode would give. The rules are the encode's own output, and not
    // more: with a rule too many a good file waits minutes for nothing, with a rule too few a browser gets a file
    // it cannot play. A rotated phone video reports its coded size here (1920 x 1080 for a portrait clip), so it goes
    // to the encode as before. The container rule stays with the ISO family: a Matroska or WebM file holds H.264 in
    // another byte stream form, and that remux has its own failure modes.
    // The copy does not read the pictures, so a file with a good header and destroyed picture data passes it; the
    // encode refused such a file. That is the trade for the seconds.
    private static bool MeetsCopyRules(ProbeInfo probe, StreamInfo video, string extension, long fileSize)
    {
        if (extension is not (".mp4" or ".m4v" or ".mov")) return false;
        // Browser WebCodecs H.264 encoders (Chromium and Apple VideoToolbox) emit full-range 8-bit 4:2:0
        // (yuvj420p). Every browser decodes yuvj420p the same as yuv420p, so it takes the fast copy path too.
        if (video.Codec != "h264" || video.PixFmt is not ("yuv420p" or "yuvj420p")) return false;
        if (video.Width is <= 0 or > CopyMaxWidth || video.Height <= 0 || video.Width % 2 != 0 || video.Height % 2 != 0) return false;
        var audio = probe.Streams.FirstOrDefault(s => s.Type == "audio");   // what -map 0:a:0? takes
        if (audio != null && (audio.Codec != "aac" || audio.Channels is < 1 or > 2)) return false;
        if (probe.DurationSeconds <= 0) return false;
        return fileSize * 8 / probe.DurationSeconds <= CopyMaxBitsPerSecond;
    }

    private sealed record StreamInfo(int Index, string Type, string? Codec, string? PixFmt, int Width, int Height, int Channels, long Packets, bool AttachedPic);

    private sealed record ProbeInfo(double DurationSeconds, List<StreamInfo> Streams)
    {
        // The video stream with the most packets, a cover picture only when there is nothing else.
        public StreamInfo? BestVideo
        {
            get
            {
                var candidates = Streams.Where(s => s.Type == "video" && s.Packets > 0).ToList();
                var motion = candidates.Where(c => !c.AttachedPic).ToList();
                return (motion.Count > 0 ? motion : candidates).MaxBy(c => c.Packets);
            }
        }
        public string? BestVideoMap => BestVideo is { } v ? $"-map 0:{v.Index}" : null;
    }

    // The container and every stream, with the packet count of each stream. The count reads the whole file, up to the
    // probe time limit; a timeout gives null, and the callers then fall back to ffmpeg's own stream choice.
    private async Task<ProbeInfo?> ProbeAsync(string videoPath)
    {
        var (exit, json, _) = await ffmpeg.RunProcessAsync(
            "ffprobe",
            $"-v error -count_packets -show_entries format=duration:stream=index,codec_type,codec_name,pix_fmt,width,height,channels,nb_read_packets,disposition -of json \"{videoPath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        if (exit != 0 || string.IsNullOrWhiteSpace(json)) return null;
        try
        {
            using var doc = System.Text.Json.JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("streams", out var streams) || streams.ValueKind != System.Text.Json.JsonValueKind.Array)
                return null;
            var duration = 0d;
            if (doc.RootElement.TryGetProperty("format", out var format) && format.TryGetProperty("duration", out var durProp))
                double.TryParse(durProp.GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out duration);
            var list = new List<StreamInfo>();
            foreach (var s in streams.EnumerateArray())
            {
                if (!s.TryGetProperty("index", out var idxProp) || !idxProp.TryGetInt32(out var idx)) continue;
                var type = s.TryGetProperty("codec_type", out var tProp) ? tProp.GetString() ?? "" : "";
                var pktsStr = s.TryGetProperty("nb_read_packets", out var pProp) ? pProp.GetString() : null;
                long.TryParse(pktsStr, out var pkts);
                var attached = s.TryGetProperty("disposition", out var d)
                               && d.TryGetProperty("attached_pic", out var ap)
                               && ap.ValueKind == System.Text.Json.JsonValueKind.Number
                               && ap.GetInt32() == 1;
                list.Add(new StreamInfo(idx, type,
                    s.TryGetProperty("codec_name", out var c) ? c.GetString() : null,
                    s.TryGetProperty("pix_fmt", out var pf) ? pf.GetString() : null,
                    s.TryGetProperty("width", out var w) && w.TryGetInt32(out var wi) ? wi : 0,
                    s.TryGetProperty("height", out var h) && h.TryGetInt32(out var hi) ? hi : 0,
                    s.TryGetProperty("channels", out var ch) && ch.TryGetInt32(out var chi) ? chi : 0,
                    pkts, attached));
            }
            return new ProbeInfo(duration, list);
        }
        catch
        {
            return null;
        }
    }

    // A corrupt MP4 with an intact moov header and a destroyed mdat payload can exit 0 in ffmpeg with 0 video frames
    // written. The frame count comes from the output's own header (nb_frames), which ffmpeg writes for MP4:
    // a read of every packet took its full 10 s on a long video while two other encodes ran, and a timeout then
    // threw a good 15-minute encode away. A probe that gives no answer (a timeout, exit -1) keeps the file.
    private async Task<bool> HasPlayableOutputAsync(string sourcePath, string outputPath)
    {
        var (_, srcStreams, _) = await ffmpeg.RunProcessAsync(
            "ffprobe", $"-v error -select_streams V:0 -show_entries stream=codec_type -of csv=p=0 \"{sourcePath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        var selector = !string.IsNullOrWhiteSpace(srcStreams) ? "v:0" : "a:0";
        var (exit, frames, _) = await ffmpeg.RunProcessAsync(
            "ffprobe", $"-v error -select_streams {selector} -show_entries stream=nb_frames -of csv=p=0 \"{outputPath}\"",
            ProbeTimeoutMs, CancellationToken.None);
        if (exit == -1) return true;
        return exit == 0 && long.TryParse(frames.Trim(), out var count) && count > 0;
    }

    // The short ffmpeg runs (a poster, a copy) behind their own gate, so they never wait behind the long encodes of
    // FfmpegGate. The exit code is -1 when the time limit stopped ffmpeg.
    private async Task<(int ExitCode, string Stdout, string Stderr)> RunQuickAsync(string args, int timeoutMs)
    {
        await QuickGate.WaitAsync();
        try { return await ffmpeg.RunProcessAsync("ffmpeg", args, timeoutMs, CancellationToken.None); }
        finally { QuickGate.Release(); }
    }

    private async Task<int> RunFfmpegAsync(string args, int timeoutMs = 30_000) => (await RunQuickAsync(args, timeoutMs)).ExitCode;
}
