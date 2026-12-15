// On-device photo and video compression for slow connections, with metadata preservation and
// safe fallback to regular upload on any unsupported browser or runtime error.
// - Photos: canvas resize + WebP (Chrome/Firefox/Android) or JPEG (Safari/iOS), re-inserting
//   patched EXIF (camera, GPS, capture date, Orientation=1).
// - Videos: lazy-loaded Mediabunny + WebCodecs H.264 with audio passthrough (works on iOS Safari
//   16.4-18.7 even without AudioEncoder) and MP4 udta/meta/creationTime preservation.

import { build } from './update.js';
import {
  extractImageExif,
  readExifOrientation,
  patchExifForCanvas,
  injectJpegExif,
  injectWebpExif,
  isAnimatedImage,
  pngMayHaveAlpha,
  extractMp4MetaBoxes,
  spliceMp4MetaBoxes,
} from './media-meta.js';

const MAX_WEBP_SIDE = 16383;
const MAX_CANVAS_PIXELS = 16_000_000;      // stays under iOS Safari's 16.7 MP canvas memory ceiling
const PORTRAIT_FIT_MAX_ASPECT = 2.2;       // tall scrolling screenshots cap width so text stays sharp
const MIN_SAVINGS_RATIO = 0.85;            // require at least 15% byte savings to keep a compressed copy

// Video safety limits keep mobile memory and CPU bounded.
const VIDEO_MIN_BYTES = 2 * 1024 * 1024;
const VIDEO_MAX_DURATION_S = 300;
const VIDEO_MAX_EST_BYTES = 45 * 1024 * 1024;
const VIDEO_MAX_ENCODE_MS = 90_000;
const VIDEO_DEMUX_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const MP4_META_EXTS = new Set(['.mp4', '.m4v', '.mov']);

let webpSupportPromise = null;
let mediabunnyPromise = null;

// Feature-detect canvas WebP encoding once (iOS Safari silently returns image/png for image/webp).
export function canEncodeWebp() {
  webpSupportPromise ??= new Promise(resolve => {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      c.toBlob(blob => {
        c.width = c.height = 0;
        resolve(blob?.type === 'image/webp');
      }, 'image/webp', 0.8);
    } catch {
      resolve(false);
    }
  });
  return webpSupportPromise;
}

export function canCompressVideo() {
  return typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function';
}

// Lazy-loads the tree-shaken Mediabunny ESM bundle only when a slow-connection video actually
// needs compression. Failed imports reset the cache so a later retry after reconnect can succeed.
function loadMediabunny() {
  if (!mediabunnyPromise) {
    const url = build ? `/lib/lazy/mediabunny.min.js?v=${encodeURIComponent(build)}` : '/lib/lazy/mediabunny.min.js';
    mediabunnyPromise = import(url).catch(err => {
      mediabunnyPromise = null;
      throw err;
    });
  }
  return mediabunnyPromise;
}

// Decodes an image with EXIF auto-orientation, falling back to HTMLImageElement on older browsers
// where createImageBitmap options are unsupported.
async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { /* fall through to Image element */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function closeDecoded(img) {
  if (img && typeof img.close === 'function') img.close();
}

// Checks whether the drawn canvas actually contains any non-opaque pixel so opaque PNG screenshots
// can compress as JPEG on Safari instead of staying uncompressed PNG.
function canvasHasTransparency(ctx, w, h) {
  // Sample at <= 256 px so the scan costs under 1 ms even for large screenshots.
  const scale = Math.min(1, 256 / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * scale));
  const sh = Math.max(1, Math.round(h * scale));
  const probe = document.createElement('canvas');
  probe.width = sw;
  probe.height = sh;
  try {
    const pctx = probe.getContext('2d');
    pctx.drawImage(ctx.canvas, 0, 0, sw, sh);
    const data = pctx.getImageData(0, 0, sw, sh).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    probe.width = probe.height = 0;
  }
}

function imageTargetSize(w, h, maxLong, isScreenshot) {
  let scale = 1;
  if (isScreenshot && h > w && (h / w) > PORTRAIT_FIT_MAX_ASPECT) {
    // Tall scrolling screenshot: cap width so text remains readable.
    scale = Math.min(1, maxLong / Math.max(1, w));
  } else {
    scale = Math.min(1, maxLong / Math.max(1, w, h));
  }
  scale = Math.min(scale, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, w * h)), MAX_WEBP_SIDE / Math.max(1, w), MAX_WEBP_SIDE / Math.max(1, h));
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

// Re-injects patched EXIF into a newly encoded JPEG or WebP buffer. Returns null when EXIF existed
// on the source but could not be preserved safely, letting the caller fall back to the original.
export async function attachExifToBlob(blob, rawExif, width, height, resetOrientation = true) {
  if (!rawExif) return blob;
  const patched = patchExifForCanvas(rawExif, width, height, { resetOrientation });
  if (!patched) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const merged = blob.type === 'image/webp'
    ? injectWebpExif(bytes, patched, width, height)
    : blob.type === 'image/jpeg'
      ? injectJpegExif(bytes, patched)
      : null;
  if (!merged) return null;
  return new Blob([merged], { type: blob.type });
}

// Compresses a photo or large screenshot on a slow connection while preserving EXIF metadata.
// Always resolves to { file, compressed }; on any failure or small savings it returns the original.
export async function compressImageForSlow(file, sniff, tier, { signal } = {}) {
  if (!sniff || (tier !== 'slow' && tier !== 'very-slow')) return { file, compressed: false };
  const minBytes = tier === 'very-slow' ? 200_000 : 350_000;
  if (file.size <= minBytes) return { file, compressed: false };
  if (sniff.format === 'gif') return { file, compressed: false };

  let decoded = null;
  const canvas = document.createElement('canvas');
  try {
    if (await isAnimatedImage(file, sniff.format)) return { file, compressed: false };
    if (signal?.aborted) return { file, compressed: false, aborted: true };

    const rawExif = await extractImageExif(file, sniff.format);
    if (signal?.aborted) return { file, compressed: false, aborted: true };

    decoded = await decodeImage(file);
    if (signal?.aborted) return { file, compressed: false, aborted: true };

    const srcW = decoded.width || decoded.naturalWidth;
    const srcH = decoded.height || decoded.naturalHeight;
    if (!srcW || !srcH) return { file, compressed: false };

    // Verify whether the browser baked 90/270-degree EXIF rotation into the bitmap pixels.
    let resetOrientation = true;
    if (rawExif && sniff.width && sniff.height && sniff.width !== sniff.height) {
      const orient = readExifOrientation(rawExif);
      if (orient >= 5 && orient <= 8 && (srcW > srcH) === (sniff.width > sniff.height)) {
        resetOrientation = false;
      }
    }

    const isScreenshot = sniff.format === 'png';
    const maxLong = tier === 'very-slow' ? 1600 : 2048;
    const { width, height } = imageTargetSize(srcW, srcH, maxLong, isScreenshot);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { file, compressed: false };
    ctx.drawImage(decoded, 0, 0, width, height);
    closeDecoded(decoded);
    decoded = null;

    let hasAlpha = false;
    if (sniff.format === 'png') {
      hasAlpha = (await pngMayHaveAlpha(file)) && canvasHasTransparency(ctx, width, height);
    } else if (sniff.format === 'webp' || sniff.format === 'bmff-image') {
      hasAlpha = canvasHasTransparency(ctx, width, height);
    }

    const webpOk = await canEncodeWebp();
    if (!webpOk && hasAlpha) return { file, compressed: false }; // Safari cannot encode WebP; keep original alpha PNG

    const targetMime = webpOk ? 'image/webp' : 'image/jpeg';
    const quality = isScreenshot
      ? (webpOk ? (tier === 'very-slow' ? 0.80 : 0.84) : (tier === 'very-slow' ? 0.82 : 0.86))
      : (tier === 'very-slow' ? 0.76 : 0.82);

    let blob = await new Promise(r => canvas.toBlob(r, targetMime, quality));
    if (!blob || blob.type !== targetMime) {
      if (hasAlpha) return { file, compressed: false };
      blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', quality));
    }
    if (!blob || (blob.type !== 'image/webp' && blob.type !== 'image/jpeg')) return { file, compressed: false };

    const withMeta = await attachExifToBlob(blob, rawExif, width, height, resetOrientation);
    if (!withMeta) return { file, compressed: false };
    if (withMeta.size <= 0 || withMeta.size >= file.size * MIN_SAVINGS_RATIO) return { file, compressed: false };

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
    const outExt = withMeta.type === 'image/webp' ? '.webp' : '.jpg';
    return {
      file: new File([withMeta], baseName + outExt, { type: withMeta.type, lastModified: file.lastModified }),
      compressed: true,
    };
  } catch {
    return { file, compressed: false };
  } finally {
    closeDecoded(decoded);
    canvas.width = canvas.height = 0; // release Safari canvas memory budget immediately
  }
}

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

// Compresses a large video on a slow connection using WebCodecs + Mediabunny, preserving container
// metadata (creationTime, GPS, device tags) and keeping audio via passthrough when possible.
// Always falls back to the original file on unsupported codecs, missing audio encoder, timeout, or error.
export async function compressVideoForSlow(file, tier, { signal, onProgress = () => {} } = {}) {
  if (tier !== 'slow' && tier !== 'very-slow') return { file, compressed: false };
  if (!canCompressVideo() || file.size <= VIDEO_MIN_BYTES) return { file, compressed: false };
  const ext = extOf(file.name);
  if (!VIDEO_DEMUX_EXTS.has(ext)) return { file, compressed: false };
  if (signal?.aborted) return { file, compressed: false, aborted: true };

  let input = null;
  let conversion = null;
  let watchdog = 0;
  let onAbort = null;
  try {
    const mb = await loadMediabunny();
    if (signal?.aborted) return { file, compressed: false, aborted: true };

    const rawMetaBoxes = MP4_META_EXTS.has(ext) ? await extractMp4MetaBoxes(file) : [];
    input = new mb.Input({
      formats: [mb.MP4, mb.QTFF, mb.WEBM, mb.MATROSKA],
      source: new mb.BlobSource(file),
    });

    const [duration, vTrack, aTrack, srcTags] = await Promise.all([
      input.computeDuration(),
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
      input.getMetadataTags().catch(() => null),
    ]);
    if (signal?.aborted) return { file, compressed: false, aborted: true };
    if (!vTrack || !Number.isFinite(duration) || duration <= 0 || duration > VIDEO_MAX_DURATION_S) {
      return { file, compressed: false };
    }

    const dw = vTrack.displayWidth, dh = vTrack.displayHeight;
    if (!dw || !dh) return { file, compressed: false };

    const maxLong = tier === 'very-slow' ? 854 : 1280;
    const targetBitrate = tier === 'very-slow' ? 750_000 : 1_500_000;
    const scale = Math.min(1, maxLong / Math.max(dw, dh));
    // Even dimensions are required by H.264 4:2:0 and by the server's VideoService.MeetsCopyRules.
    const targetW = Math.max(2, Math.floor((dw * scale) / 2) * 2);
    const targetH = Math.max(2, Math.floor((dh * scale) / 2) * 2);

    const origBitrate = (file.size * 8) / duration;
    if (origBitrate <= targetBitrate * 1.35 && dw <= targetW && dh <= targetH && vTrack.rotation === 0) {
      return { file, compressed: false };
    }
    const estBytes = ((targetBitrate + 128_000) / 8) * duration;
    if (estBytes > VIDEO_MAX_EST_BYTES) return { file, compressed: false };

    let capFps = false;
    try {
      const stats = await vTrack.computePacketStats(120);
      if (stats?.averagePacketRate > 35) capFps = true;
    } catch { /* keep original frame rate */ }

    const canEncode = await mb.canEncodeVideo('avc', { width: targetW, height: targetH, bitrate: targetBitrate });
    if (!canEncode || signal?.aborted) return { file, compressed: false, aborted: !!signal?.aborted };

    const target = new mb.BufferTarget();
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });

    // When raw udta/meta boxes will be spliced back from the source MP4/MOV, pass only creationTime
    // to Mediabunny so mvhd/tkhd/mdhd hold the original recording timestamp without duplicate tags.
    // Guard against pre-1904 dates that IsobmffMuxer rejects.
    const validCreationTime = srcTags?.creationTime instanceof Date && srcTags.creationTime.getTime() > Date.UTC(1904, 0, 2)
      ? srcTags.creationTime
      : null;
    const tags = rawMetaBoxes.length
      ? { creationTime: validCreationTime }
      : (srcTags ? { ...srcTags, creationTime: validCreationTime } : { creationTime: null });

    conversion = await mb.Conversion.init({
      input,
      output,
      tracks: 'primary',
      tags,
      video: {
        codec: 'avc',
        width: targetW,
        height: targetH,
        fit: 'fill',
        allowTransformationMetadata: false, // bake rotation into pixels so server takes fast-copy path
        bitrate: targetBitrate,
        forceTranscode: true,
        ...(capFps ? { frameRate: 30 } : {}),
      },
      // Leave audio options empty so compatible AAC copies directly without AudioEncoder (iOS 16.4-18.7).
      audio: aTrack ? {} : { discard: true },
      showWarnings: false,
    });

    const videoDiscarded = conversion.discardedTracks.some(d => d.track.type === 'video');
    const audioDiscarded = Boolean(aTrack) && conversion.discardedTracks.some(d => d.track.type === 'audio');
    if (!conversion.isValid || videoDiscarded || audioDiscarded) {
      // Never silently drop sound when a browser lacks AudioEncoder for a non-AAC audio track.
      return { file, compressed: false };
    }

    let timedOut = false;
    const startedAt = performance.now();
    const cancelSlow = () => {
      timedOut = true;
      conversion?.cancel().catch(() => {});
    };
    watchdog = setTimeout(cancelSlow, VIDEO_MAX_ENCODE_MS);
    if (signal) {
      onAbort = () => { conversion?.cancel().catch(() => {}); };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    conversion.onProgress = p => {
      onProgress(p);
      const elapsed = performance.now() - startedAt;
      // Abort and upload original if software encoding on a weak device would exceed the time budget.
      if (elapsed > 6000 && p > 0.02 && (elapsed / p) > VIDEO_MAX_ENCODE_MS) cancelSlow();
    };

    await conversion.execute();
    if (signal?.aborted) return { file, compressed: false, aborted: true };
    if (timedOut || !target.buffer) return { file, compressed: false };

    let outBytes = new Uint8Array(target.buffer);
    if (rawMetaBoxes.length) outBytes = spliceMp4MetaBoxes(outBytes, rawMetaBoxes);
    if (outBytes.byteLength <= 0 || outBytes.byteLength >= file.size * MIN_SAVINGS_RATIO) {
      return { file, compressed: false };
    }

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'video';
    return {
      file: new File([outBytes], baseName + '.mp4', { type: 'video/mp4', lastModified: file.lastModified }),
      compressed: true,
    };
  } catch {
    if (signal?.aborted) return { file, compressed: false, aborted: true };
    return { file, compressed: false };
  } finally {
    if (watchdog) clearTimeout(watchdog);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { input?.dispose(); } catch { /* ignore */ }
  }
}
