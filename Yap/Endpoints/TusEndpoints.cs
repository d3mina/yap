using System.Buffers;
using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Core.Features;
using tusdotnet;
using tusdotnet.Models;
using tusdotnet.Models.Configuration;
using tusdotnet.Models.Expiration;
using tusdotnet.Parsers;
using tusdotnet.Stores;
using Yap.Services;
using Yap.Services.Gifs;
using Yap.Services.Accounts;
using Yap.Services.Media;

using Yap.Models.Accounts;

namespace Yap.Endpoints;

public static class TusEndpoints
{
    private static readonly HashSet<string> _imageExtensions = new(StringComparer.OrdinalIgnoreCase)
        { ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".tif" };
    private static readonly HashSet<string> _videoExtensionsForGifProbe = new(StringComparer.OrdinalIgnoreCase)
        { ".mp4", ".m4v", ".webm", ".mov", ".mkv" };
    // How Upload-Metadata is read. One value for tus and for GetMaxUploadBytes, so both see the same kind.
    private const MetadataParsingStrategy MetadataStrategy = MetadataParsingStrategy.AllowEmptyValues;

    // One Upload-Metadata value as text, or null when the client sent no such key.
    private static string? Meta(Dictionary<string, Metadata> metadata, string key) =>
        metadata.TryGetValue(key, out var value) ? value.GetString(Encoding.UTF8) : null;

    public static void MapTusEndpoints(this WebApplication app)
    {
        var uploads = app.Services.GetRequiredService<UploadPaths>();
        var tusStorePath = uploads.TusTemp;
        Directory.CreateDirectory(uploads.TusResults);   // under the tus folder, which this creates too

        // An empty result file means "the server still works on the file" (OnFileCompleteAsync). No work runs at
        // start, so an empty file here is from work that a restart stopped: the compression of a video takes minutes,
        // and a deploy can come in that time. Its uploader's client would poll a 202 until its own limit (WORK_MS,
        // upload.js). With a refusal the person sees a failed file at once and can send it again.
        foreach (var result in Directory.EnumerateFiles(uploads.TusResults))
            if (new FileInfo(result).Length == 0)
            {
                WriteResultAtomically(result, new { type = "error", error = "The server restarted before this file was ready" });
                // The upload behind the marker is complete, and the hourly sweep (TusCleanupService) removes only
                // incomplete uploads: without this the bytes of every upload a deploy interrupted stay for ever.
                var fileId = Path.GetFileNameWithoutExtension(result);
                try { foreach (var path in Directory.GetFiles(uploads.TusTemp, fileId + "*")) File.Delete(path); } catch { }
            }

        app.MapTus("/api/tus", async httpContext =>
        {
            var userService = httpContext.RequestServices.GetRequiredService<UserService>();
            var authedUser = ResolveUser(httpContext, userService);

            // Kestrel's floor is 240 B/s after a grace of 5 s, and a phone's hand-over between cellular and Wi-Fi
            // stalls a chunk for longer: the PATCH died with a 500 (PR 19). A signed-in client gets a floor of 1 B/s
            // with a grace of two minutes, which ends only a connection that sends nothing at all. The rate is an
            // average over the whole body, so a stall after the first bytes never trips it. A stranger keeps the
            // default: an anonymous request gets no way to hold a connection open.
            if (authedUser is not null && httpContext.Features.Get<IHttpMinRequestBodyDataRateFeature>() is { } minRate)
                minRate.MinDataRate = new MinDataRate(bytesPerSecond: 1, gracePeriod: TimeSpan.FromMinutes(2));

            return new()
            {
                // The id of an upload names its owner (UploadIds). An anonymous request never creates one: OnAuthorize refuses it first.
                Store = new TusDiskStore(tusStorePath, false, TusDiskBufferSize.Default,
                    new UploadIds(authedUser?.Id ?? Guid.Empty)),
                MaxAllowedUploadSizeInBytesLong = GetMaxUploadBytes(httpContext),
                MetadataParsingStrategy = MetadataStrategy,
                // The length of an upload is fixed at its create, where tus checks it against the cap above. With
                // "creation-defer-length" a client names the length later, on a PATCH, and tusdotnet 2.11 checks no cap
                // there: a deferred chat upload took 300 MB under a cap of 100 MB (tested 2026-11-11). Yap's client
                // never defers the length.
                AllowedExtensions = TusExtensions.All.Except(TusExtensions.CreationDeferLength),
                Expiration = new SlidingExpiration(TimeSpan.FromHours(24)),   // an abandoned upload expires; TusCleanupService removes it
                Events = new()
                {
                    OnAuthorizeAsync = eventContext =>
                    {
                        if (eventContext.HttpContext.Request.Method == "OPTIONS")
                            return Task.CompletedTask;

                        if (authedUser is null)
                        {
                            eventContext.FailRequest(HttpStatusCode.Unauthorized, "Authentication required");
                            return Task.CompletedTask;
                        }
                        // An upload in progress belongs to the person who created it. Anyone else's PATCH, HEAD or
                        // DELETE on its id gets 404. The owner is read from the id, so this holds after a restart too,
                        // and the person's client goes on with the upload.
                        if (eventContext.Intent is not (IntentType.CreateFile or IntentType.GetOptions)
                            && (eventContext.FileId is not { } fileId || !UploadIds.Owns(authedUser.Id, fileId)))
                            eventContext.FailRequest(HttpStatusCode.NotFound, "File not found");
                        return Task.CompletedTask;
                    },

                    // Rejects doomed creates before gigabytes flow: empty files, unsupported extensions, missing ffmpeg,
                    // and GIF-library quota/role checks. Advisory on metadata — OnFileComplete re-checks authoritatively.
                    OnBeforeCreateAsync = eventContext =>
                    {
                        if (eventContext.UploadLength <= 0)
                        {
                            eventContext.FailRequest("File is empty");
                            return Task.CompletedTask;
                        }

                        var kind = Meta(eventContext.Metadata, "kind");
                        var target = Meta(eventContext.Metadata, "target");
                        var extension = Path.GetExtension(Meta(eventContext.Metadata, "filename") ?? "").ToLowerInvariant();
                        if (!NameIsAccepted(kind, extension))
                        {
                            eventContext.FailRequest("Unsupported file type");
                            return Task.CompletedTask;
                        }
                        if (kind == "voice")
                        {
                            // The recording cannot be served as it is (VoiceService), so without ffmpeg the upload is doomed.
                            if (!VoiceService.IsAvailable) eventContext.FailRequest("Voice messages are not available on this server");
                            return Task.CompletedTask;
                        }
                        if (kind is not ("gif" or "gif-pack") && target == null)
                            return Task.CompletedTask; // plain chat upload

                        // Without ffmpeg, .gif/.webp still import (copied as-is), only the video conversion is off.
                        // Packs pass too; the video entries inside are skipped.
                        if (!GifFfmpegHelper.IsAvailable && kind == "gif" && extension is not (".gif" or ".webp"))
                        {
                            eventContext.FailRequest("This server can import only GIF and WebP files");
                            return Task.CompletedTask;
                        }

                        if (target != null)
                        {
                            if (authedUser == null)
                            {
                                eventContext.FailRequest("Authentication required");
                            }
                            else if (target == "server" && !userService.IsAdmin(authedUser.Id))
                            {
                                eventContext.FailRequest("Only admins can add to the server library");
                            }
                            else if (target == "user" && !userService.IsAdmin(authedUser.Id))
                            {
                                var gifService = eventContext.HttpContext.RequestServices.GetRequiredService<GifService>();
                                if (eventContext.UploadLength + gifService.GetUserLibraryBytes(authedUser.Id) > gifService.UserQuotaBytes)
                                    eventContext.FailRequest("GIF storage quota exceeded");
                            }
                        }
                        return Task.CompletedTask;
                    },

                    OnFileCompleteAsync = async eventContext =>
                    {
                        var services = eventContext.HttpContext.RequestServices;
                        var logger = services.GetRequiredService<ILoggerFactory>().CreateLogger("TusUpload");
                        var imageService = services.GetRequiredService<ImageService>();
                        var videoService = services.GetRequiredService<VideoService>();
                        var voiceService = services.GetRequiredService<VoiceService>();
                        var mediaLog = services.GetRequiredService<MediaUploadLogService>();
                        var gifService = services.GetRequiredService<GifService>();
                        var gifFfmpeg = services.GetRequiredService<GifFfmpegHelper>();
                        var user = authedUser;

                        var file = await eventContext.GetFileAsync();
                        var fileId = file.Id;
                        var metadata = await file.GetMetadataAsync(eventContext.CancellationToken);

                        var uploadedFileName = Meta(metadata, "filename");
                        var originalFileName = uploadedFileName ?? "unknown";
                        var extension = Path.GetExtension(originalFileName).ToLowerInvariant();
                        var kind = Meta(metadata, "kind");
                        var target = Meta(metadata, "target");
                        var folder = Meta(metadata, "folder");

                        // Write the empty result marker BEFORE returning from OnFileCompleteAsync so the client's first
                        // GET /api/tus/info/{id} poll immediately sees 202 Accepted (never 404).
                        var resultPath = Path.Combine(uploads.TusResults, fileId + ".json");
                        File.WriteAllText(resultPath, "");

                        // Run EVERY post-upload step outside the final PATCH request (#18): tusdotnet releases its lock
                        // and returns 204 immediately, preventing reverse-proxy 504/524 timeouts and 423 duplicate re-uploads.
                        _ = Task.Run(async () =>
                        {
                            var tusFilePath = Path.Combine(tusStorePath, fileId);
                            void Done(object result) => WriteResultAtomically(resultPath, result);
                            void DropTusFiles()
                            {
                                try
                                {
                                    foreach (var path in Directory.GetFiles(tusStorePath, fileId + "*"))   // top folder only: the result file is one folder down
                                        try { File.Delete(path); } catch { }
                                }
                                catch { }   // the result must still be written
                            }
                            void Refuse(string error)
                            {
                                DropTusFiles();
                                Done(new { type = "error", error });
                            }

                            try
                            {
                                if (kind == "gif-pack")
                                {
                                    var serverTarget = target == "server";
                                    if (user == null || (serverTarget && !userService.IsAdmin(user.Id)))
                                    {
                                        logger.LogWarning("Rejected gif-pack upload ({Reason})",
                                            user == null ? "unauthenticated" : "server target without admin");
                                        Refuse("Not allowed");
                                        return;
                                    }

                                    var zipPath = Path.Combine(Path.GetTempPath(), $"gif-pack-{fileId}.zip");
                                    File.Move(tusFilePath, zipPath, overwrite: true);
                                    DropTusFiles();

                                    // The id goes to the client before the import starts: the import of a corrupt zip
                                    // ends in milliseconds, and its progress event names an id the client has to know.
                                    // The length is read before the import too, which deletes the zip when it fails.
                                    var importId = Guid.NewGuid();
                                    mediaLog.Log(user.Id, user.Username, originalFileName, $"gif-pack/{importId}",
                                        new FileInfo(zipPath).Length, "gif-pack", ".zip");
                                    logger.LogInformation("GIF pack accepted from {User} → import {ImportId} (server: {Server})",
                                        user.Username, importId, serverTarget);
                                    Done(new { type = "gif-pack", importId });
                                    gifService.StartPackImport(importId, zipPath, user.Id, serverTarget);
                                    return;
                                }

                                if (kind == "voice")
                                {
                                    var voiceName = $"{Guid.NewGuid()}.m4a";
                                    var voicePath = Path.Combine(uploads.Root, voiceName);
                                    var rawSize = File.Exists(tusFilePath) ? new FileInfo(tusFilePath).Length : 0;
                                    var (voice, voiceError) = await voiceService.TranscodeAsync(tusFilePath, voicePath);
                                    DropTusFiles();
                                    if (voice is null)
                                    {
                                        logger.LogWarning("Voice message rejected: {FileName} ({Size}KB): {Reason}", originalFileName, rawSize / 1024, voiceError);
                                        Done(new { type = "error", error = voiceError ?? "Could not process this voice message" });
                                        return;
                                    }
                                    if (user != null)
                                        mediaLog.Log(user.Id, user.Username, originalFileName, voiceName, new FileInfo(voicePath).Length, "voice", ".m4a");
                                    logger.LogDebug("Voice message accepted: {FileName} ({Duration}ms, {RawSize}KB recorded)", voiceName, voice.DurationMs, rawSize / 1024);
                                    Done(new { type = "voice", url = $"/uploads/{voiceName}", durationMs = voice.DurationMs });
                                    return;
                                }

                                if (!NameIsAccepted(kind, extension))
                                {
                                    logger.LogWarning("Unsupported file type uploaded via tus: {Extension}", extension);
                                    Refuse("Unsupported file type");
                                    return;
                                }
                                var type = _imageExtensions.Contains(extension) ? "image"   // re-classified to gif below if applicable
                                    : VideoService.IsVideoFile(extension) ? "video" : null;
                                var fileSize = new FileInfo(tusFilePath).Length;
                                if (fileSize <= 0)
                                {
                                    Refuse("File is empty");
                                    return;
                                }

                                // Pixel limit check BEFORE GIF routing so oversized .gif uploads are refused too (IB-32).
                                if (await ImageService.OverMaxPixelsAsync(tusFilePath) is { } size)
                                {
                                    logger.LogWarning("Upload refused, {Width} x {Height} pixels: {FileName}", size.Width, size.Height, originalFileName);
                                    Refuse($"This picture is too large ({size.Width} x {size.Height} pixels). The limit is {ImageService.MaxPixels / 1_000_000} megapixels");
                                    return;
                                }

                                var isExplicitGif = kind == "gif" || extension == ".gif";
                                var probeForGif = isExplicitGif || _videoExtensionsForGifProbe.Contains(extension);
                                var isLibraryUpload = target is "user" or "server";
                                if (probeForGif)
                                {
                                    if (isLibraryUpload)
                                    {
                                        var isAdmin = user != null && userService.IsAdmin(user.Id);
                                        var overQuota = user != null && !isAdmin && target == "user"
                                            && fileSize + gifService.GetUserLibraryBytes(user.Id) > gifService.UserQuotaBytes;
                                        if (user == null || (target == "server" && !isAdmin) || overQuota)
                                        {
                                            Refuse(overQuota ? "GIF storage quota exceeded" : "Not allowed");
                                            return;
                                        }
                                    }

                                    var gifAttachment = await gifService.TryAcceptAsGifAsync(
                                        tusFilePath, extension, MimeFromExtension(extension), isExplicitGif, user?.Id, uploadedFileName);
                                    if (gifAttachment != null)
                                    {
                                        DropTusFiles();
                                        logger.LogDebug("Tus upload classified as GIF: {FileName} ({EntryId})",
                                            originalFileName, gifAttachment.GifEntryId);
                                        if (user != null)
                                        {
                                            mediaLog.Log(user.Id, user.Username, originalFileName,
                                                $"gif/{gifAttachment.GifEntryId}", fileSize, "gif", extension);
                                        }

                                        if (isLibraryUpload && user != null)
                                        {
                                            if (target == "server")
                                                gifService.SetServerGif(gifAttachment.GifEntryId, isServer: true, folder);
                                            else
                                                gifService.SetFavorite(user.Id, gifAttachment.GifEntryId, favorite: true, folder);
                                        }

                                        Done(new
                                        {
                                            type = "gif",
                                            gifEntryId = gifAttachment.GifEntryId,
                                            width = gifAttachment.Width,
                                            height = gifAttachment.Height
                                        });
                                        return;
                                    }
                                    if (isLibraryUpload || type == null)
                                    {
                                        Refuse("Could not process this file as a GIF");
                                        return;
                                    }
                                    if (isExplicitGif)
                                    {
                                        logger.LogWarning("Explicit kind=gif upload rejected: {FileName}", originalFileName);
                                    }
                                }

                                // Without ffmpeg, a video that is not an .mp4 has no .mp4 at the URL MessageMapper serves.
                                if (type == "video" && !VideoService.IsAvailable && extension != ".mp4")
                                {
                                    logger.LogWarning("Upload refused, no ffmpeg for a {Extension} video: {FileName}", extension, originalFileName);
                                    Refuse("This server can take only MP4 videos");
                                    return;
                                }

                                if (type == null || !await HoldsMediaAsync(tusFilePath, type, gifFfmpeg))
                                {
                                    logger.LogWarning("Upload refused, its bytes are not {Type}: {FileName}", type, originalFileName);
                                    Refuse("Could not process this file");
                                    return;
                                }

                                var uploadsFolder = uploads.Root;
                                Directory.CreateDirectory(uploadsFolder);
                                // A TIFF is stored as a WebP. The row and the viewer open the original, and Chrome and Firefox
                                // show no TIFF; a raw TIFF at a public URL was a broken picture for most people (IB-31).
                                var fromTiff = type == "image" && extension is ".tiff" or ".tif";
                                if (fromTiff) extension = ".webp";
                                var uniqueFileName = $"{Guid.NewGuid()}{extension}";
                                var filePath = Path.Combine(uploadsFolder, uniqueFileName);

                                if (fromTiff)
                                {
                                    if (!await imageService.SaveAsWebpAsync(tusFilePath, filePath))
                                    {
                                        logger.LogWarning("Upload refused, the TIFF did not convert: {FileName}", originalFileName);
                                        Refuse("Could not process this image");
                                        return;
                                    }
                                    fileSize = new FileInfo(filePath).Length;
                                }
                                else File.Move(tusFilePath, filePath);
                                DropTusFiles();

                                logger.LogDebug("Tus upload complete: {FileName} ({Type}, {Size}KB)", uniqueFileName, type, fileSize / 1024);

                                if (type == "image")
                                {
                                    var sw = System.Diagnostics.Stopwatch.StartNew();
                                    // Chat renders _800px.webp directly: if thumbnail encoding fails (e.g. corrupt zlib stream),
                                    // delete the public original and refuse the upload instead of posting a 404 image (#12).
                                    if (!await imageService.GenerateMediumThumbnailAsync(filePath))
                                    {
                                        try { File.Delete(filePath); } catch { }
                                        logger.LogWarning("Upload refused, medium thumbnail failed: {FileName}", originalFileName);
                                        Refuse("Could not process this image");
                                        return;
                                    }
                                    var mediumMs = sw.ElapsedMilliseconds;

                                    if (user != null)
                                        mediaLog.Log(user.Id, user.Username, originalFileName, uniqueFileName, fileSize, type, extension);

                                    _ = Task.Run(async () =>
                                    {
                                        try
                                        {
                                            var swLarge = System.Diagnostics.Stopwatch.StartNew();
                                            await imageService.GenerateLargeThumbnailAsync(filePath);
                                            swLarge.Stop();
                                            mediaLog.SetCompressDuration(uniqueFileName, mediumMs + swLarge.ElapsedMilliseconds);
                                        }
                                        catch (Exception ex)
                                        {
                                            logger.LogError(ex, "Error generating large thumbnail for {FileName}", uniqueFileName);
                                        }
                                    });

                                    Done(new { url = $"/uploads/{uniqueFileName}", type });
                                    return;
                                }

                                // Video pipeline
                                if (VideoService.IsAvailable)
                                {
                                    await videoService.GeneratePosterAsync(filePath);

                                    var reason = "Could not process this video";
                                    try
                                    {
                                        var (compressedPath, durationMs, timedOut) = await videoService.CompressVideoAsync(filePath);
                                        // Check CompressVideoAsync's return value, NOT File.Exists(*.mp4), which matched
                                        // the uncompressed/corrupt input whenever the upload already ended in .mp4 (#10).
                                        if (compressedPath != null)
                                        {
                                            if (user != null)
                                                mediaLog.Log(user.Id, user.Username, originalFileName, uniqueFileName, fileSize, type, extension);
                                            if (durationMs > 0)
                                                mediaLog.SetCompressDuration(uniqueFileName, durationMs);
                                            Done(new { url = $"/uploads/{uniqueFileName}", type });
                                            return;
                                        }
                                        if (timedOut) reason = "Could not process this video in time";
                                        logger.LogWarning("Upload refused, the video did not compress ({Reason}): {FileName}",
                                            timedOut ? "timeout" : "ffmpeg error", originalFileName);
                                    }
                                    catch (Exception ex)
                                    {
                                        logger.LogError(ex, "Error compressing video {FileName}", uniqueFileName);
                                    }
                                    try
                                    {
                                        File.Delete(filePath);
                                        File.Delete(Path.Combine(uploadsFolder, Path.GetFileNameWithoutExtension(uniqueFileName) + "_poster.webp"));
                                    }
                                    catch { }
                                    Refuse(reason);
                                    return;
                                }

                                // ffmpeg unavailable + .mp4 upload: serve as-is.
                                if (user != null)
                                    mediaLog.Log(user.Id, user.Username, originalFileName, uniqueFileName, fileSize, type, extension);
                                Done(new { url = $"/uploads/{uniqueFileName}", type });
                            }
                            catch (Exception ex)
                            {
                                logger.LogError(ex, "The work on the finished upload {FileId} failed", fileId);
                                try { Refuse("Could not process this file"); }
                                catch (Exception refusal)
                                {
                                    // The refusal itself failed (a full disk). An empty marker would hold the client at
                                    // 202 for its whole wait; without the marker /info answers 404 and the client sends
                                    // the file again.
                                    logger.LogError(refusal, "The refusal of upload {FileId} could not be written", fileId);
                                    try { File.Delete(resultPath); } catch { }
                                }
                            }
                        });
                    }
                }
            };
        });

        app.MapGet("/api/tus/info/{fileId}", async (string fileId, HttpContext httpContext, UserService userService) =>
        {
            var me = ResolveUser(httpContext, userService);
            if (me is null) return Results.StatusCode(StatusCodes.Status401Unauthorized);
            if (!UploadIds.Owns(me.Id, fileId)) return Results.NotFound(new { error = "File not found" });   // also the check that makes the id safe as a file name
            try
            {
                await using var stream = new FileStream(Path.Combine(uploads.TusResults, fileId + ".json"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var reader = new StreamReader(stream);
                var result = await reader.ReadToEndAsync();
                return result.Length == 0 ? Results.StatusCode(StatusCodes.Status202Accepted) : Results.Text(result, "application/json");
            }
            catch (IOException) { return Results.NotFound(new { error = "File not found" }); }
        });

        // Short upload speed check for clients without a recent TUS transfer. Signed-in clients only,
        // bounded to 512 KB, and drained into a pooled buffer so no probe bytes touch disk.
        const int maxProbeBytes = 512 * 1024;
        app.MapPost("/api/upload-probe", async (HttpContext httpContext, UserService userService) =>
        {
            if (ResolveUser(httpContext, userService) is null)
                return Results.StatusCode(StatusCodes.Status401Unauthorized);
            if (httpContext.Request.ContentLength > maxProbeBytes)
                return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

            var buffer = ArrayPool<byte>.Shared.Rent(16_384);
            try
            {
                long total = 0;
                int read;
                while ((read = await httpContext.Request.Body.ReadAsync(buffer, httpContext.RequestAborted)) > 0)
                {
                    total += read;
                    if (total > maxProbeBytes)
                        return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
                }
            }
            catch (OperationCanceledException)
            {
                // The client aborts slow probes early once the speed is clearly below the slow threshold.
                return Results.Empty;
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }

            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.NoContent();
        });
    }

    private static void WriteResultAtomically(string resultPath, object payload)
    {
        var json = JsonSerializer.Serialize(payload, JsonSerializerOptions.Web);
        var tmpPath = $"{resultPath}.{Guid.NewGuid():N}.tmp";
        File.WriteAllText(tmpPath, json);
        File.Move(tmpPath, resultPath, overwrite: true);
    }

    // The uploads and the info route come from the page's own origin, so the cookie is the only credential. The
    // 5 MB chunks of the client pass a proxy's body limit (Cloudflare: 100 MB per request), verified in production
    // on 2026-11-30 with a 150 MB file. Before that test the server also had a cross-origin upload host with its
    // own token header; the git history before 2026-11-30 has it.
    private static User? ResolveUser(HttpContext http, UserService users)
        => http.User.IsSignedIn() ? users.GetById(http.User.Id()) : null;

    private static long GetMaxUploadBytes(HttpContext httpContext)
    {
        var config = httpContext.RequestServices.GetRequiredService<IConfiguration>();
        // Parsed as tus parses it, and the key must be "kind". A search for the text "kind Z2lmLXBhY2s=" (gif-pack in
        // base64) anywhere in the header also found it in another key, such as "xkind": tus then saw no kind, so
        // the file was a plain chat upload for the rest of this class, and here it got the cap of a pack.
        var isGifPack = httpContext.Request.Headers.TryGetValue("Upload-Metadata", out var header)
                        && MetadataParser.ParseAndValidate(MetadataStrategy, header.ToString()) is { Success: true } parsed
                        && Meta(parsed.Metadata, "kind") == "gif-pack";
        var mb = isGifPack
            ? config.GetValue("ChatSettings:GifSettings:MaxPackSizeMB", 1024)
            : config.GetValue("ChatSettings:MaxUploadSizeMB", 100);
        return (long)mb * 1024 * 1024;
    }

    /// <summary>
    /// The rule of the file name, for the create and again for the finished file: the name comes from the client both
    /// times. A plain upload is served under the extension of its name, so that must be the extension of a picture
    /// or a video. The other kinds can have any name, because the server reads their bytes and writes files of its
    /// own: a GIF goes through GifService, a pack through the pack import, a voice message through VoiceService.
    /// </summary>
    private static bool NameIsAccepted(string? kind, string extension) =>
        kind is "gif" or "gif-pack" or "voice" || _imageExtensions.Contains(extension) || VideoService.IsVideoFile(extension);

    /// <summary>
    /// Whether the bytes are a picture or a video at all. ImageSharp reads the header of a picture, ffprobe looks
    /// for a stream to play. It is not a check that the bytes agree with the extension: a PNG named x.jpg passes, and
    /// that is harmless, because the /uploads handler serves only media types and tells the browser not to guess
    /// (Program.cs). Without ffmpeg nothing on this server can read a video, and a video then passes unread.
    /// </summary>
    private static async Task<bool> HoldsMediaAsync(string path, string type, GifFfmpegHelper ffmpeg)
    {
        if (type == "image")
        {
            try { await SixLabors.ImageSharp.Image.IdentifyAsync(path); return true; }
            catch { return false; }   // not a format ImageSharp knows, or a broken header
        }
        if (!GifFfmpegHelper.IsAvailable) return true;
        // Sound alone passes too: a recording with no picture (a .webm of a voice recorder) plays in the video player.
        return await ffmpeg.ProbeAsync(path) is { } probe && (probe.VideoCodec != null || probe.HasAudio);
    }

    private static string MimeFromExtension(string ext) => ext switch
    {
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".apng" => "image/apng",
        ".avif" => "image/avif",
        ".webm" => "video/webm",
        ".mp4" => "video/mp4",
        ".m4v" => "video/x-m4v",
        ".mov" => "video/quicktime",
        ".mkv" => "video/x-matroska",
        _ => "application/octet-stream"
    };
}
