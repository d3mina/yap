using System.Diagnostics;
using System.Globalization;
using System.Text.Json;

namespace Yap.Services.Gifs;

/// <summary>
/// ffprobe + ffmpeg subprocess wrappers tailored for the GIF pipeline.
/// Mirrors the patterns in MediaCacheService: timeouts, async process management,
/// SemaphoreSlim(2) concurrency, metadata stripping (-map_metadata -1), audio stripping (-an).
/// VoiceService and VideoService use the probe and the process runner of this class too. The name is from the time
/// when only the GIF pipeline did.
/// </summary>
public class GifFfmpegHelper
{
    private readonly ILogger<GifFfmpegHelper> _logger;
    private readonly SemaphoreSlim _transcodeSemaphore = new(2);

    private const int ProbeTimeoutMs = 10_000;
    private const int TranscodeTimeoutMs = 120_000;

    /// <summary>Whether ffmpeg+ffprobe are available on this system.</summary>
    public static bool IsAvailable { get; private set; }

    /// <summary>Whether the detected ffmpeg build includes the libjxl encoder for JPEG XL photo thumbnails.</summary>
    public static bool HasLibJxl { get; private set; }

    // This probe is the only one on the server: VideoService and VoiceService read IsAvailable and write no warning
    // of their own. So the text names each feature that needs ffmpeg, not only the GIFs.
    private const string NotFoundWarning =
        "ffmpeg not found: GIF transcoding, video posters, video compression and voice messages will be unavailable";

    public GifFfmpegHelper(ILogger<GifFfmpegHelper> logger)
    {
        _logger = logger;
        DetectFfmpeg();
    }

    private void DetectFfmpeg()
    {
        try
        {
            var psi = new ProcessStartInfo("ffmpeg", "-version")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var process = Process.Start(psi);
            if (process == null)
            {
                IsAvailable = false;
                _logger.LogWarning(NotFoundWarning);
                return;
            }
            // Drain both pipes asynchronously so a large `-version` banner can't fill the OS pipe
            // buffer and deadlock WaitForExit (the classic redirect-without-read hang).
            process.OutputDataReceived += static (_, _) => { };
            process.ErrorDataReceived += static (_, _) => { };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            var exited = process.WaitForExit(3000);
            if (!exited) { try { process.Kill(entireProcessTree: true); } catch { } }
            IsAvailable = exited && process.ExitCode == 0;
            HasLibJxl = IsAvailable && DetectEncoder("libjxl");
            if (IsAvailable) _logger.LogInformation("ffmpeg detected and available (libjxl: {HasLibJxl})", HasLibJxl);
            else _logger.LogWarning(NotFoundWarning);
        }
        catch
        {
            IsAvailable = false;
            HasLibJxl = false;
            _logger.LogWarning(NotFoundWarning);
        }
    }

    private static bool DetectEncoder(string encoderName)
    {
        try
        {
            var psi = new ProcessStartInfo("ffmpeg", "-hide_banner -encoders")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            using var process = Process.Start(psi);
            if (process == null) return false;
            var stdoutTask = process.StandardOutput.ReadToEndAsync();
            process.ErrorDataReceived += static (_, _) => { };
            process.BeginErrorReadLine();
            var exited = process.WaitForExit(3000);
            if (!exited) { try { process.Kill(entireProcessTree: true); } catch { } return false; }
            if (process.ExitCode != 0) return false;
            return stdoutTask.GetAwaiter().GetResult().Contains($" {encoderName} ", StringComparison.Ordinal);
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Probes a media file with ffprobe. Returns null on failure.
    /// </summary>
    public async Task<MediaProbeResult?> ProbeAsync(string filePath, CancellationToken ct = default)
    {
        if (!IsAvailable || !File.Exists(filePath)) return null;

        // We request both video and audio stream info plus format duration in one ffprobe call.
        // Use JSON instead of flat key=value output: ffprobe prints codec_name before codec_type
        // regardless of the -show_entries order, so a flat parser misses the video codec on a
        // video-only file (no audio stream after the video stream).
        var args = $"-v error -show_entries " +
                   $"stream=codec_type,codec_name,width,height,disposition:format=duration " +
                   $"-of json \"{filePath}\"";

        var (exitCode, stdout, _) = await RunProcessAsync("ffprobe", args, ProbeTimeoutMs, ct);
        if (exitCode != 0) return null;

        try
        {
            using var doc = JsonDocument.Parse(stdout);
            var root = doc.RootElement;

            string? videoCodec = null;
            int width = 0, height = 0;
            bool hasAudio = false;
            double duration = 0;

            if (root.TryGetProperty("streams", out var streams) && streams.ValueKind == JsonValueKind.Array)
            {
                foreach (var stream in streams.EnumerateArray())
                {
                    var codecType = stream.TryGetProperty("codec_type", out var ctEl) && ctEl.ValueKind == JsonValueKind.String
                        ? ctEl.GetString()
                        : null;

                    if (codecType == "audio")
                    {
                        hasAudio = true;
                    }
                    else if (codecType == "video")
                    {
                        var attachedPic = stream.TryGetProperty("disposition", out var disp)
                                          && disp.TryGetProperty("attached_pic", out var ap)
                                          && ap.ValueKind == JsonValueKind.Number
                                          && ap.GetInt32() == 1;
                        if (attachedPic) continue;

                        if (videoCodec == null && stream.TryGetProperty("codec_name", out var cnEl) && cnEl.ValueKind == JsonValueKind.String)
                            videoCodec = cnEl.GetString();
                        if (width == 0 && stream.TryGetProperty("width", out var wEl) && wEl.TryGetInt32(out var w))
                            width = w;
                        if (height == 0 && stream.TryGetProperty("height", out var hEl) && hEl.TryGetInt32(out var h))
                            height = h;
                    }
                }
            }

            if (root.TryGetProperty("format", out var format) && format.ValueKind == JsonValueKind.Object
                && format.TryGetProperty("duration", out var durEl))
            {
                if (durEl.ValueKind == JsonValueKind.String)
                    double.TryParse(durEl.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out duration);
                else if (durEl.ValueKind == JsonValueKind.Number)
                    durEl.TryGetDouble(out duration);
            }

            return new MediaProbeResult(videoCodec, width, height, hasAudio, duration);
        }
        catch (JsonException ex)
        {
            _logger.LogWarning(ex, "Failed to parse ffprobe JSON output for {Path}", filePath);
            return null;
        }
    }

    /// <summary>
    /// Transcodes a source media file into an animated WebP. Animated WebP plays in an
    /// &lt;img&gt; tag (no autoplay policy to work around) and is ~2× smaller than
    /// the equivalent GIF for the same content. Caps at 15fps and max-width 480px.
    /// </summary>
    public Task<bool> TranscodeToAnimatedWebpAsync(string srcPath, string dstPath, CancellationToken ct = default)
        => TranscodeToWebpCoreAsync(srcPath, dstPath, fps: 15, maxWidth: 480, quality: 75, ct);

    /// <summary>
    /// Cuts the small picker/management-grid preview: 12fps, max-width 320px, q60 — measured
    /// 6–57× lighter than the full files it stands in for, at ~0.5s per file. Works from any
    /// source ffmpeg can decode; animated-WebP inputs decode only on ffmpeg ≥ 9.0 (no 7.x/8.x
    /// release has the decoder) — older builds fail cleanly here (non-zero exit) and the caller
    /// treats that as "no preview".
    /// </summary>
    public Task<bool> TranscodeToPreviewWebpAsync(string srcPath, string dstPath, CancellationToken ct = default)
        => TranscodeToWebpCoreAsync(srcPath, dstPath, fps: 12, maxWidth: 320, quality: 60, ct);

    private Task<bool> TranscodeToWebpCoreAsync(string srcPath, string dstPath, int fps, int maxWidth, int quality, CancellationToken ct)
    {
        if (!IsAvailable) return Task.FromResult(false);
        return LimitedAsync(async () =>
        {
            // -map 0:n              → the stream with the animation, only for a file with more than one (AnimationStreamAsync)
            // -vcodec libwebp + multi-frame input → animated webp.
            // -loop 0               → infinite loop
            // -lossless 0 -q:v n -compression_level 4 → balanced quality/size
            // -an                   → strip audio
            // -fps_mode passthrough → preserve frame timing (successor of the deprecated -vsync 0)
            // -map_metadata -1      → strip metadata
            // -hide_banner -nostats → stderr carries only warnings/errors, so failure logs show the cause
            var map = await AnimationStreamAsync(srcPath, ct) is { } stream ? $"-map 0:{stream} " : "";
            var args = $"-hide_banner -nostats -y -i \"{srcPath}\" {map}" +
                       $"-vf \"fps={fps},scale='min({maxWidth},iw)':-1:flags=lanczos\" " +
                       $"-vcodec libwebp -loop 0 -lossless 0 -q:v {quality} -compression_level 4 " +
                       $"-an -fps_mode passthrough -map_metadata -1 \"{dstPath}\"";

            var (exit, _, stderr) = await RunProcessAsync("ffmpeg", args, TranscodeTimeoutMs, ct);
            if (exit != 0)
            {
                _logger.LogWarning("ffmpeg webp transcode failed for {Src} (exit={Exit}): {Stderr}", srcPath, exit, TruncateTail(stderr));
                TryDelete(dstPath);
                return false;
            }
            return File.Exists(dstPath) && new FileInfo(dstPath).Length > 0;
        }, ct);
    }

    /// <summary>
    /// The index of the video stream with the most frames, for a file that holds more than one video stream.
    /// Null for every other file, and ffmpeg then makes its own choice. An animated AVIF holds its still picture
    /// as stream 0 and the animation as stream 1, both with the same size: ffmpeg takes the first, and the
    /// result was one frame (measured with ffmpeg 8.0.1). The cover picture of an MP4 is a stream of one frame too.
    /// </summary>
    private async Task<int?> AnimationStreamAsync(string filePath, CancellationToken ct)
    {
        var args = $"-v error -select_streams v -show_entries stream=index,nb_frames -of csv=p=0 \"{filePath}\"";
        var (exitCode, stdout, _) = await RunProcessAsync("ffprobe", args, ProbeTimeoutMs, ct);
        if (exitCode != 0) return null;

        // One line per video stream: "index,frames". A container that does not count its frames (WebM, GIF)
        // gives "N/A", and such a line does not take part.
        var streams = new List<(int Index, long Frames)>();
        foreach (var line in stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var fields = line.Split(',');
            if (fields.Length >= 2 && int.TryParse(fields[0], out var index) && long.TryParse(fields[1], out var frames))
                streams.Add((index, frames));
        }
        return streams.Count > 1 ? streams.MaxBy(s => s.Frames).Index : null;
    }

    /// <summary>Runs one ffmpeg pass inside the limit of two at a time. The GIF previews and the voice messages
    /// (VoiceService) share it: a burst of either must not start more encoders than the box has cores.</summary>
    internal async Task<T> LimitedAsync<T>(Func<Task<T>> transcode, CancellationToken ct)
    {
        await _transcodeSemaphore.WaitAsync(ct);
        try { return await transcode(); }
        finally { _transcodeSemaphore.Release(); }
    }

    /// <summary>
    /// Encodes an uncompressed RGB24 frame into a JPEG XL file via ffmpeg's libjxl encoder.
    /// Pipes pixels over stdin so ImageService reuses its already-oriented, Lanczos3-resized image without a second
    /// JPEG decode or lossy WebP intermediate, and writes to a temp file before moving so partial JXL files are never served.
    /// </summary>
    internal async Task<bool> EncodeJxlFromRgb24Async(
        byte[] rgb24, int width, int height, string dstPath, double distance, int effort, CancellationToken ct = default)
    {
        if (!HasLibJxl || width <= 0 || height <= 0) return false;

        return await LimitedAsync(async () =>
        {
            var tmpPath = $"{dstPath}.{Guid.NewGuid():N}.tmp.jxl";
            // Explicit sRGB primaries/transfer silence libjxl warnings and keep colors consistent across browsers.
            var dist = distance.ToString("0.##", CultureInfo.InvariantCulture);
            var args = $"-hide_banner -nostats -y -f rawvideo -pix_fmt rgb24 -s {width}x{height} " +
                       $"-color_primaries bt709 -color_trc iec61966-2-1 -color_range pc -i pipe:0 " +
                       $"-frames:v 1 -c:v libjxl -distance {dist} -effort {effort} -f image2 -update 1 \"{tmpPath}\"";
            try
            {
                var (exit, stderr) = await RunWithStdinAsync("ffmpeg", args, rgb24, 30_000, ct);
                if (exit != 0 || !File.Exists(tmpPath) || new FileInfo(tmpPath).Length == 0)
                {
                    _logger.LogWarning("ffmpeg libjxl encode failed for {Dst} (exit={Exit}): {Stderr}", dstPath, exit, TruncateTail(stderr));
                    TryDelete(tmpPath);
                    return false;
                }
                File.Move(tmpPath, dstPath, overwrite: true);
                return true;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogWarning(ex, "ffmpeg libjxl encode failed for {Dst}", dstPath);
                TryDelete(tmpPath);
                return false;
            }
        }, ct);
    }

    private async Task<(int ExitCode, string Stderr)> RunWithStdinAsync(
        string fileName, string args, byte[] stdinBytes, int timeoutMs, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(fileName, args)
        {
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };

        using var process = Process.Start(psi);
        if (process == null) return (-1, "Failed to start process");

        // Drain both output pipes concurrently with stdin writes so OS pipe buffers cannot fill and deadlock.
        var stdoutTask = process.StandardOutput.ReadToEndAsync(ct);
        var stderrTask = process.StandardError.ReadToEndAsync(ct);

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeoutMs);
        try
        {
            try
            {
                await process.StandardInput.BaseStream.WriteAsync(stdinBytes, timeoutCts.Token);
                await process.StandardInput.BaseStream.FlushAsync(timeoutCts.Token);
            }
            catch (IOException)
            {
                // ffmpeg may exit early on invalid args or error before reading all of stdin; read its exit code below.
            }
            finally
            {
                try { process.StandardInput.Close(); } catch { }
            }

            await process.WaitForExitAsync(timeoutCts.Token);
            _ = await stdoutTask;
            return (process.ExitCode, await stderrTask);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            if (ct.IsCancellationRequested) throw;
            _logger.LogWarning("{Cmd} timed out after {TimeoutMs}ms", fileName, timeoutMs);
            return (-1, "Timeout");
        }
    }

    // Internal, not private: VoiceService and VideoService run ffmpeg through here instead of a process runner of their own.
    internal async Task<(int ExitCode, string Stdout, string Stderr)> RunProcessAsync(
        string fileName, string args, int timeoutMs, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(fileName, args)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };

        using var process = Process.Start(psi);
        if (process == null) return (-1, "", "Failed to start process");

        var stdoutTask = process.StandardOutput.ReadToEndAsync(ct);
        var stderrTask = process.StandardError.ReadToEndAsync(ct);

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeoutMs);
        try
        {
            await process.WaitForExitAsync(timeoutCts.Token);
            return (process.ExitCode, await stdoutTask, await stderrTask);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch { }
            if (ct.IsCancellationRequested) throw;
            _logger.LogWarning("{Cmd} timed out after {TimeoutMs}ms", fileName, timeoutMs);
            return (-1, "", "Timeout");
        }
    }

    // Internal, not private: VoiceService and VideoService share the helpers below instead of carrying copies.
    internal static void TryDelete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }

    // ffmpeg puts the actionable error at the END of stderr — the head is banner/config/input-dump
    // noise (a full banner alone once ate the whole 400-char budget and hid a prod failure's cause).
    internal static string TruncateTail(string s, int max = 600)
        => s.Length <= max ? s : "…" + s[^max..];
}

public record MediaProbeResult(
    string? VideoCodec,
    int Width,
    int Height,
    bool HasAudio,
    double DurationSeconds
);
