using Yap.Services.Gifs;

namespace Yap.Services.Media;

/// <summary>
/// Turns a recorded voice message into the one file every browser plays. Browsers record different
/// containers (Chrome and Firefox Opus in WebM or Ogg, Safari AAC in MP4), and Chrome's WebM carries no
/// duration header, so the raw recording is never served. One ffmpeg pass writes mono AAC in an .m4a with the
/// index at the front (faststart), and ffprobe reads the true duration from the result.
/// </summary>
public sealed class VoiceService(ILogger<VoiceService> logger, GifFfmpegHelper ffmpeg)
{
    /// <summary>The longest voice message. The recorder stops at this length (IB-69); the server allows a little
    /// over it for the recorder's own imprecision.</summary>
    public const int MaxSeconds = 300;
    private const int ToleranceSeconds = 10;

    /// <summary>What a send may claim (ChatService.Send) and what the transcode accepts: the cap plus the tolerance.</summary>
    public const int MaxDurationMs = (MaxSeconds + ToleranceSeconds) * 1000;
    private const int TranscodeTimeoutMs = 60_000;

    /// <summary>ffmpeg is one binary for the GIF pipeline, the video pipeline and this: the GIF helper's detection serves.</summary>
    public static bool IsAvailable => GifFfmpegHelper.IsAvailable;

    public sealed record Result(string Path, int DurationMs);

    /// <summary>
    /// Writes <paramref name="outputPath"/> (an .m4a) from any recording and returns its duration. Null when
    /// ffmpeg fails, when the file has no audio, or when it is longer than <see cref="MaxSeconds"/>; the output
    /// is removed in every failed case. The source is left to the caller.
    /// </summary>
    public async Task<(Result? Voice, string? Error)> TranscodeAsync(string sourcePath, string outputPath, CancellationToken ct = default)
    {
        if (!IsAvailable) return (null, "Voice messages are unavailable on this server (ffmpeg missing)");
        if (!File.Exists(sourcePath) || new FileInfo(sourcePath).Length == 0)
            return (null, "Voice recording is empty");

        // -vn drops a video track a browser may have added; 48 kbps mono AAC is plenty for speech and makes a
        // minute about 360 KB. -t MaxSeconds trims recordings whose mobile JS timer drifted past 5:00 while
        // backgrounded instead of deleting the whole note (#6). -map_metadata -1 strips container tags.
        var args = $"-hide_banner -nostats -y -i \"{sourcePath}\" -t {MaxSeconds} -vn -map_metadata -1 " +
                   $"-ac 1 -ar 48000 -c:a aac -b:a 48k -movflags +faststart \"{outputPath}\"";
        var (exit, _, stderr) = await ffmpeg.LimitedAsync(() => ffmpeg.RunProcessAsync("ffmpeg", args, TranscodeTimeoutMs, ct), ct);
        if (exit != 0 || !File.Exists(outputPath))
        {
            logger.LogWarning("Voice transcode failed for {Source} (exit={Exit}): {Stderr}", sourcePath, exit, GifFfmpegHelper.TruncateTail(stderr));
            GifFfmpegHelper.TryDelete(outputPath);
            return (null, "Voice recording contains no playable audio");
        }

        var probe = await ffmpeg.ProbeAsync(outputPath, ct);
        var seconds = probe?.DurationSeconds ?? 0;
        if (probe is not { HasAudio: true } || seconds <= 0)
        {
            logger.LogWarning("Voice message has no audio after transcode: {Source}, {Seconds}s", sourcePath, seconds);
            GifFfmpegHelper.TryDelete(outputPath);
            return (null, "Voice recording contains no audio");
        }
        if (seconds * 1000 > MaxDurationMs)
        {
            logger.LogWarning("Voice message exceeded duration limit after transcode: {Source}, {Seconds}s", sourcePath, seconds);
            GifFfmpegHelper.TryDelete(outputPath);
            return (null, $"Voice message exceeds the {MaxSeconds / 60}-minute limit");
        }
        return (new Result(outputPath, (int)Math.Round(seconds * 1000)), null);
    }

    /// <summary>"0:07", "1:42": the length as the row and the notification show it.</summary>
    public static string FormatDuration(int durationMs)
    {
        var seconds = (durationMs + 500) / 1000;
        return $"{seconds / 60}:{seconds % 60:00}";
    }
}
