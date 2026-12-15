namespace Yap.Models.Chat;

/// <summary>
/// A message as the client receives it, in the hub's <c>message</c> event, in a conversation tail and in the
/// answer to a send. Text is plain text: the client renders links and emoji (sketch, principle 6). Display
/// names and avatars are not here; the client resolves <see cref="Username"/> in its users directory.
/// <see cref="Kind"/> is null for a message and "pin" for a stored system line (MR-80), so the client's test of
/// <c>m.kind</c> alone tells a system row; a string, not the enum, so a reader without the enum converter parses it.
/// </summary>
public sealed record MessageDto(
    Guid Id,
    Guid ChannelId,
    Guid? ClientId,
    string Username,
    string Text,
    DateTime Timestamp,
    bool Edited,
    string? Kind,
    ReplyToDto? ReplyTo,
    IReadOnlyList<ImageDto> Images,
    IReadOnlyList<VideoDto> Videos,
    IReadOnlyList<GifDto> Gifs,
    VoiceDto? Voice,
    IReadOnlyList<ReactionGroupDto> Reactions,
    IReadOnlyList<PreviewDto> Previews);

/// <summary>The quoted original of a reply (MR-32). <see cref="Unavailable"/> when the original was deleted (MR-35).
/// <see cref="Voice"/> names a voice message, which the quote says in words instead of "attachment".</summary>
public sealed record ReplyToDto(Guid Id, string? Username, string? Text, bool HasMedia, bool Voice, bool Unavailable);

/// <summary>A voice message (MR-76): the file, its length, and the bars of its waveform as the recorder measured them
/// (one base-36 digit per bar, see <see cref="VoiceAttachment"/>).</summary>
public sealed record VoiceDto(string Src, int DurationMs, string Peaks);

/// <summary>One uploaded image in three files: Original is the file as uploaded, in its own format and size, which the
/// viewer's Download control saves (TL-24); the row shows Medium and the viewer shows Large (MR-24, TL-22).
/// MediumJxl and LargeJxl are optional progressive JPEG XL variants generated for JPEG photo uploads so supporting
/// browsers load them via &lt;picture&gt; while other browsers fall back to the WebP Medium/Large URLs.
/// Width and Height are the medium picture's pixels, so the row has its box before the file loads and nothing moves
/// when it arrives; null when the file is gone, and the row then uses its fallback box.</summary>
public sealed record ImageDto(string Original, string Medium, string Large, int? Width, int? Height, string? MediumJxl = null, string? LargeJxl = null);

/// <summary>Width and Height are the poster's pixels, the shape the row shows before and after play; null without a
/// poster (no ffmpeg), and the row then takes the shape of whatever loads.</summary>
public sealed record VideoDto(string Poster, string Src, int? Width, int? Height);

/// <summary>One GIF in a message. <see cref="IsImage"/> says whether <see cref="Src"/> is an image or a video file.
/// <see cref="Uploader"/> is the username for "via {name}" (MR-31); null for provider GIFs. Null <see cref="Src"/>
/// means the GIF no longer exists (MR-28, "GIF unavailable").</summary>
public sealed record GifDto(Guid EntryId, string? Src, bool IsImage, int Width, int Height, string? Uploader);

/// <summary>One emoji and everyone who reacted with it, in reaction order (MR-38, MR-39).</summary>
public sealed record ReactionGroupDto(string Emoji, IReadOnlyList<string> Users);

/// <summary>A link card (MR-20), or a player when the server cached the page's media (MR-23).</summary>
public sealed record PreviewDto(string Url, string? SiteName, string? Title, string? Description, string? ImageUrl, PreviewMediaDto? Media);

public sealed record PreviewMediaDto(string Type, string Src, string? Poster, int? Width, int? Height, int? DurationSeconds);
