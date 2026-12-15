// Files to the TUS endpoint: one file of a message, with its progress, which can go on from where an earlier try
// stopped (IB-29 to IB-37), and one file with metadata for the GIF library (PK-38, ST-22). lib/tus.min.js defines `tus`.

import { away } from './api.js';
import { measureForUpload, recordUpload, isSlow } from './network.js';
import { extractImageExif } from './media-meta.js';
import { attachExifToBlob, compressImageForSlow, compressVideoForSlow, canCompressVideo } from './media-compress.js';

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif'];
const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.webm', '.mov', '.avi', '.mkv', '.3gp', '.3g2'];
const EXTENSIONS = [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS];   // IB-31: the kinds, plus what phones and Windows write (.heic, .jfif, .3gp)
const MAX_FILES = 10;                                            // IB-32
const MAX_PIXELS = 50_000_000;                                   // the server refuses more (ImageService.MaxPixels, IB-32)
// A picture the browser has to redraw lands on one canvas. iOS caps a canvas at 16,777,216 px and refuses a larger
// one without an error: toBlob gives null. 16 MP fits every device, so a picture over 50 MP goes down to 16 MP.
const DOWNSCALE_TARGET_PIXELS = 16_000_000;
const MAX_WEBP_SIDE = 16383;                                     // WebP format side ceiling

// A pasted or dropped file can come with a name that has no extension, or with dots inside the title and no
// extension at the end ("Screenshot 2026.11.27"). The server decides by the extension of the name alone
// (TusEndpoints.cs) and refuses such a file, so the client gives the file its extension, from the type the browser
// reports, whenever the name does not end with a known one.
const PASTED = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/pjpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/bmp': '.bmp', 'image/x-ms-bmp': '.bmp', 'image/tiff': '.tiff',
  'image/avif': '.avif', 'image/heic': '.heic', 'image/heif': '.heif',
  'video/mp4': '.mp4', 'video/x-m4v': '.m4v', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'video/x-msvideo': '.avi', 'video/avi': '.avi', 'video/x-matroska': '.mkv', 'video/matroska': '.mkv',
  'video/3gpp': '.3gp', 'video/3gpp2': '.3g2',
};
const VIDEO_MIMES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp', '.3g2': 'video/3gpp2',
};

function extOf(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function normalizeFile(picked) {
  let name = picked.name || 'file';
  let type = picked.type || '';
  let ext = extOf(name);
  if (!EXTENSIONS.includes(ext) && PASTED[type]) {
    name += PASTED[type];
    ext = extOf(name);
  }
  // Chrome and Edge on Windows save a JPEG from the web as .jfif. The name becomes .jpg here, so the server's list
  // of kinds needs no entry for a habit of one browser.
  if (ext === '.jfif') {
    name = name.slice(0, -5) + '.jpg';
    type = type || 'image/jpeg';
    ext = '.jpg';
  }
  // A dropped or pasted .mkv, .avi or .mov often comes with an empty type: the browser knows no MIME type for it.
  // The tray's video thumbnail and the upload metadata read the type, so it comes from the extension.
  if (VIDEO_MIMES[ext] && !type.startsWith('video/')) type = VIDEO_MIMES[ext];
  return name === picked.name && type === picked.type
    ? picked
    : new File([picked], name, { type, lastModified: picked.lastModified });
}

// The accept list of a file input is read by the phone's browser, and two phones need two different lists.
// Android: Chromium builds the chooser from the list. A list of MIME types only (image/*, video/*) opens the photo
// picker, and the gallery is in it. One file extension in the list (.mkv, .jfif) makes the chooser generic: camera,
// video camera and the document picker, and the gallery is gone (tablet reports, 2026-11-29). So on Android the
// input keeps the MIME entries only.
// iOS: WebKit converts a HEIC photo to JPEG only when the list does not allow HEIC. With .heic in the list the
// photo arrives as HEIC, and the browser-side conversion below draws it on a canvas, which iOS caps at 16.7 MP.
// A 24 MP photo of a current iPhone is over that cap. So on iOS the HEIC entries go, and WebKit gives a JPEG.
// The extensions stay on the desktop: a Windows dialog hides .mkv or .heic behind the video/* filter when Windows
// does not know the type.
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export function fitAcceptToDevice(input) {
  let entries = input.accept.split(',').map(e => e.trim()).filter(Boolean);
  if (/Android/i.test(navigator.userAgent)) entries = entries.filter(e => e.includes('/'));
  else if (isIOS) entries = entries.filter(e => !/hei[cf]$/i.test(e));
  input.accept = entries.join(',');
}

// Whether the pick, drop or paste has a kind the box takes (IB-15, IB-31). A dropped or pasted file of another
// kind is ignored, not refused with a dialog; the picker's own dialog cannot offer another kind.
export const isSupported = file => EXTENSIONS.includes(extOf(normalizeFile(file).name));

// Formats that not every browser decodes: HEIC and TIFF only on Safari, AVIF not on old browsers. A file the
// browser cannot decode would show a broken square in the tray and fail after Send; the pick dialog refuses it
// instead (IB-35). The test is a decode, so it runs only for these formats.
const UNCERTAIN_DECODE = ['.heic', '.heif', '.avif', '.tiff', '.tif'];
export function needsDecodeTest(file) { return UNCERTAIN_DECODE.includes(extOf(file.name)); }
export function canDecode(file) {
  return createImageBitmap(file).then(bmp => { bmp.close?.(); return true; }, () => false);
}

// Splits a pick into the files that go to the tray and the lines of the refusal dialog (IB-35). `inTray` is
// what waits there already: the limit is per message, not per pick (IB-32).
export function check(files, maxMB, inTray = 0) {
  const accepted = [], refused = [];
  if (inTray + files.length > MAX_FILES) return { accepted: [], refused: ['Choose at most 10 files.'] };
  for (const picked of files) {
    const f = normalizeFile(picked);
    const ext = extOf(f.name);
    if (!EXTENSIONS.includes(ext)) refused.push(`"${picked.name}" — unsupported file type`);
    else if (f.size === 0) refused.push(`"${picked.name}" — file is empty`);
    else if (f.size > maxMB * 1024 * 1024) refused.push(`"${picked.name}" — too large (${(f.size / 1024 / 1024).toFixed(0)} MB, max ${maxMB} MB)`);
    else accepted.push(f);
  }
  return { accepted, refused };
}

// Inspects the leading bytes of an image to identify its real container and header dimensions without full decode.
function sniffImageHeader(bytes) {
  const u8 = new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length >= 24 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47)
    return { format: 'png', width: dv.getUint32(16), height: dv.getUint32(20) };
  if (u8.length >= 10 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38)
    return { format: 'gif', width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  if (u8.length >= 30 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46
      && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) {
    const chunk = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (chunk === 'VP8X' && u8.length >= 30) {
      const w = 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16));
      const h = 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16));
      return { format: 'webp', width: w, height: h };
    }
    if (chunk === 'VP8L' && u8.length >= 25) {
      const bits = dv.getUint32(21, true);
      return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ' && u8.length >= 30)
      return { format: 'webp', width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    return { format: 'webp', width: 0, height: 0 };
  }
  if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    let off = 2;
    while (off + 9 < u8.length) {
      if (u8[off] !== 0xff) { off++; continue; }
      const marker = u8[off + 1];
      if (marker === 0xff) { off++; continue; }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
      const segLen = dv.getUint16(off + 2);
      if (segLen < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
          || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf))
        return { format: 'jpeg', width: dv.getUint16(off + 7), height: dv.getUint16(off + 5) };
      off += 2 + segLen;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }
  if (u8.length >= 26 && u8[0] === 0x42 && u8[1] === 0x4d)
    return { format: 'bmp', width: Math.abs(dv.getInt32(18, true)), height: Math.abs(dv.getInt32(22, true)) };
  if (u8.length >= 8 && ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2a && u8[3] === 0x00)
      || (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0x00 && u8[3] === 0x2a)))
    return { format: 'tiff', width: 0, height: 0 };
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
    if (['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(brand))
      return { format: 'bmff-image', width: 0, height: 0 };
  }
  return null;
}

const scaleFor = (w, h, maxPixels, maxSide) => Math.min(1, Math.sqrt(maxPixels / Math.max(1, w * h)), maxSide / Math.max(1, w), maxSide / Math.max(1, h));

// Draws the bitmap at the target size and encodes it. WebP first; a browser without a WebP encoder (Safari) answers
// toBlob with a PNG, and then the fallback keeps the PNG when the source can hold transparency, else a JPEG.
// Re-attaches EXIF metadata when provided so mandatory conversions (HEIC, > 50 MP) keep camera and GPS tags.
async function encodeScaled(bitmap, maxPixels, maxSide, baseName, mayHaveAlpha, rawExif = null) {
  const w = bitmap.width, h = bitmap.height;
  const scale = scaleFor(w, h, maxPixels, maxSide);
  const targetW = Math.max(1, Math.floor(w * scale));
  const targetH = Math.max(1, Math.floor(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  bitmap.close?.();
  let blob = await new Promise(r => canvas.toBlob(r, 'image/webp', 0.90));
  if (blob && blob.type !== 'image/webp' && !mayHaveAlpha) blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.90));
  canvas.width = canvas.height = 0;   // iOS counts the canvases of a page against one memory limit: this one is free again
  if (!blob) return null;
  if (rawExif && (blob.type === 'image/webp' || blob.type === 'image/jpeg')) {
    const withMeta = await attachExifToBlob(blob, rawExif, targetW, targetH, true).catch(() => null);
    if (withMeta) blob = withMeta;
  }
  const outExt = { 'image/webp': '.webp', 'image/png': '.png' }[blob.type] ?? '.jpg';
  return new File([blob], baseName + outExt, { type: blob.type });
}

// Decodes for a redraw. A format without EXIF orientation is decoded at the target size, so a 60 MP PNG never
// holds 240 MB of pixels. A JPEG, HEIC or AVIF can carry a rotation: the oriented width and height are not known
// before the decode, and a resize to the sniffed sides would distort a rotated photo, so these decode in full.
function decodeFor(file, sniff, maxPixels, maxSide) {
  const options = { imageOrientation: 'from-image' };
  if (['png', 'gif', 'webp', 'bmp'].includes(sniff.format) && sniff.width && sniff.height) {
    const scale = scaleFor(sniff.width, sniff.height, maxPixels, maxSide);
    if (scale < 1) Object.assign(options, { resizeWidth: Math.floor(sniff.width * scale), resizeHeight: Math.floor(sniff.height * scale), resizeQuality: 'high' });
  }
  return createImageBitmap(file, options);
}

const TOO_LARGE_HERE = 'This picture is too large to send from this device';

// The picture of a message, as the server takes it, or a smaller copy:
// - a JPEG, PNG, GIF, WebP, BMP or TIFF of 50 MP or less goes as it is, so animations and originals stay intact
//   (the server stores a TIFF as a WebP, because Chrome and Firefox show no TIFF);
// - a picture over 50 MP goes down to 16 MP, because the server refuses more (IB-32) and phone panoramas and
//   108 MP shots are over it;
// - an AVIF or HEIC (also one saved as .jpg) becomes a WebP, because the server does not decode these;
// - a file that is not a picture, or that the browser cannot decode, is refused here, before any upload.
// An animated GIF or WebP over 50 MP and an animated AVIF would come out as one still frame, so they are refused.
async function prepareImage(file, { slowTier = null, signal, onPhase = () => {} } = {}) {
  const head = await file.slice(0, 65536).arrayBuffer();
  const sniff = sniffImageHeader(head);
  if (!sniff) return { error: 'Could not process this file' };

  const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
  const ext = extOf(file.name);
  const brand = sniff.format === 'bmff-image' ? String.fromCharCode(...new Uint8Array(head, 8, 4)) : '';
  if (brand === 'avis') return { error: 'Animated AVIF is not supported' };
  const needsFormatConvert = sniff.format === 'bmff-image' || ['.avif', '.heic', '.heif'].includes(ext);
  const mayHaveAlpha = ['png', 'gif', 'webp', 'bmff-image'].includes(sniff.format);

  if (!needsFormatConvert) {
    let { width, height } = sniff;
    if (width && height && width * height <= MAX_PIXELS) {
      if (slowTier && sniff.format !== 'gif') {
        onPhase('compressing');
        const res = await compressImageForSlow(file, sniff, slowTier, { signal });
        if (res.aborted) return { aborted: true };
        return { file: res.file, compressed: res.compressed };
      }
      return { file };
    }
    if (width && height && ['gif', 'webp'].includes(sniff.format)) return { error: `This animation is too large to send (${width} x ${height} pixels). The limit is 50 megapixels` };
    try {
      const rawExif = await extractImageExif(file, sniff.format);
      const bmp = await decodeFor(file, sniff, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE);
      // a JPEG whose size the header did not give (the SOF is past 64 KB): the decode tells it
      if (!width || !height) {
        width = bmp.width; height = bmp.height;
        if (width * height <= MAX_PIXELS) {
          bmp.close?.();
          if (slowTier && sniff.format !== 'gif') {
            onPhase('compressing');
            const res = await compressImageForSlow(file, { ...sniff, width, height }, slowTier, { signal });
            if (res.aborted) return { aborted: true };
            return { file: res.file, compressed: res.compressed };
          }
          return { file };
        }
      }
      const maxPixels = slowTier ? (slowTier === 'very-slow' ? 1600 * 1600 : 2048 * 2048) : DOWNSCALE_TARGET_PIXELS;
      const maxSide = slowTier ? (slowTier === 'very-slow' ? 1600 : 2048) : MAX_WEBP_SIDE;
      if (slowTier) onPhase('compressing');
      const scaled = await encodeScaled(bmp, maxPixels, maxSide, baseName, mayHaveAlpha, rawExif);
      return scaled ? { file: scaled, compressed: !!slowTier } : { error: TOO_LARGE_HERE };
    } catch {
      return { error: width && height ? TOO_LARGE_HERE : 'Could not process this file' };
    }
  }

  try {
    if (slowTier) {
      onPhase('compressing');
      const res = await compressImageForSlow(file, sniff, slowTier, { signal });
      if (res.aborted) return { aborted: true };
      if (res.compressed) return { file: res.file, compressed: true };
    }
    const rawExif = await extractImageExif(file, sniff.format);
    const bmp = await decodeFor(file, sniff, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE);
    const converted = await encodeScaled(bmp, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE, baseName, mayHaveAlpha, rawExif);
    return converted ? { file: converted } : { error: TOO_LARGE_HERE };
  } catch {
    return { error: 'This browser cannot open this picture format' };
  }
}

// The sender calls this before the first upload of a file and keeps the answer in the row, so that a resume after
// a stall or a reload sends the same bytes the server already holds (a converted copy has another length than the
// original). One picture or video at a time: a decode holds full frames, and parallel work killed the tab on a phone.
// A file that was prepared before passes the sniff and comes back as it is, so a second call costs 64 KB.
let prepChain = Promise.resolve();

export async function prepareChatMedia(file, { allowSlowCompress = true, isVoice = false, signal, onPhase = () => {}, onProgress = () => {} } = {}) {
  const ext = extOf(file.name);
  const isImage = IMAGE_EXTENSIONS.includes(ext);
  const isVideo = !isVoice && VIDEO_EXTENSIONS.includes(ext);
  if (!isImage && !isVideo) return { file };

  // Measure speed before joining the serial prep queue so the probe runs once and does not wait
  // behind another file's compression. Skip probing for small files and fast-path GIFs.
  let slowTier = null;
  if (allowSlowCompress && !signal?.aborted) {
    const worthChecking = (isImage && ext !== '.gif' && file.size > 200_000)
      || (isVideo && file.size > 2 * 1024 * 1024 && canCompressVideo());
    if (worthChecking) {
      const est = await measureForUpload().catch(() => null);
      if (est?.tier === 'slow' || est?.tier === 'very-slow') slowTier = est.tier;
    }
  }
  if (signal?.aborted) return { aborted: true };

  // Videos on fast connections need no client-side prep and skip the serial queue completely.
  if (isVideo && !slowTier) return { file };

  const run = prepChain.then(async () => {
    if (signal?.aborted) return { aborted: true };
    if (isImage) return prepareImage(file, { slowTier, signal, onPhase });
    onPhase('compressing');
    const res = await compressVideoForSlow(file, slowTier, { signal, onProgress });
    if (res.aborted) return { aborted: true };
    return { file: res.file, compressed: res.compressed };
  });
  prepChain = run.catch(() => {});
  return run;
}

export function prepareChatImage(file) {
  return prepareChatMedia(file, { allowSlowCompress: false });
}

// A profile picture before its upload: an empty, SVG or broken file is refused with the reason, and a large photo,
// an AVIF or a HEIC becomes a WebP of 512 px or less. The server does not read AVIF or HEIC, and a 108 MP panorama
// is over its pixel limit; as 512 px both work as a profile picture.
export async function prepareAvatarFile(file) {
  if (!file || file.size === 0) return { error: 'File is empty' };
  if (file.type === 'image/svg+xml' || extOf(file.name) === '.svg') return { error: 'SVG images are not supported for profile pictures' };
  if (file.size > 10 * 1024 * 1024) return { error: 'Image is too large (max 10 MB)' };

  const head = await file.slice(0, 65536).arrayBuffer();
  const sniff = sniffImageHeader(head);
  if (!sniff) return { error: 'This file is not a picture, or it is damaged' };

  if ((sniff.format === 'gif' || sniff.format === 'webp') && sniff.width * sniff.height > 0 && sniff.width * sniff.height <= MAX_PIXELS)
    return { file };

  try {
    const bmp = await createImageBitmap(file);
    if (sniff.format !== 'bmff-image' && !['.avif', '.heic', '.heif'].includes(extOf(file.name))
        && bmp.width <= 1024 && bmp.height <= 1024) {
      bmp.close?.();
      return { file };
    }
    const baseName = file.name.replace(/\.[^.]+$/, '') || 'avatar';
    const scaled = await encodeScaled(bmp, 1024 * 1024, 512, baseName, ['png', 'gif', 'webp', 'bmff-image'].includes(sniff.format));
    return scaled ? { file: scaled } : { error: 'Could not process this image' };
  } catch {
    if (sniff.format === 'tiff') return { file };   // Chrome cannot decode a TIFF; the server can, and makes the 128 px picture
    return { error: 'This file is not a picture, or it is damaged' };
  }
}

// The result of a video comes after its compression (TusEndpoints.cs), and a long video takes minutes: with a count
// of 30 polls the client refused a file that the server was about to finish. The server stops the compression after
// 15 minutes (VideoService.cs). WORK_MS is above that, as the end for a server that answers 202 and never finishes.
const WORK_MS = 17 * 60 * 1000;
// Answers that mean "try again later", not "refused": the answers of a proxy for a server that is away (`away`), a
// 408 (the proxy closed a slow request) and a 429 (rate limit).
const transientStatus = status => away(status) || status === 408 || status === 429;

// The server processes a file after its last chunk; its info appears when it is done. The server answers 200 with
// the info, 202 while it still works on the file, and 404 for an upload it does not know (TusEndpoints.cs): a 404
// ends the polls at once, with no info. `reached` tells whether the server answered the last poll (a proxy's answer
// for it does not count, `transientStatus`): no answer means the network or the server went away, not that the server
// is slow, and the caller keeps the upload for a resume instead of a refusal. `tick` runs on every poll, a sign of
// life for the stall check of sender.js.
// A 202 does not use up an attempt. After a 202, a poll that nobody answers does not use one up either, 45 times
// over: a proxy that restarts in the middle of a 10-minute encode made the client refuse a video the server then
// finished. The allowance comes back with every 202.
async function info(uploadUrl, attempts = 30, tick = () => {}) {
  const base = uploadUrl.slice(0, uploadUrl.lastIndexOf('/'));
  const id = uploadUrl.split('/').pop();
  const workEnd = Date.now() + WORK_MS;
  let saw202 = false, outageAllowance = 45, lastReached = false;
  for (let attempt = 0; attempt < attempts;) {
    let atWork = false;
    lastReached = false;
    try {
      const res = await fetch(`${base}/info/${id}`, { credentials: 'same-origin' });
      if (!transientStatus(res.status)) lastReached = true;
      if (res.status === 200) return { info: await res.json(), reached: true };
      if (res.status === 404) return { info: null, reached: true };
      if (res.status === 202) { saw202 = true; outageAllowance = 45; atWork = Date.now() < workEnd; }
      else if (saw202 && !lastReached && outageAllowance > 0 && Date.now() < workEnd) { outageAllowance--; atWork = true; }
    } catch {
      if (saw202 && outageAllowance > 0 && Date.now() < workEnd) { outageAllowance--; atWork = true; }
    }
    if (!atWork) attempt++;
    tick();
    await new Promise(r => setTimeout(r, 1000));
  }
  return { info: null, reached: lastReached };
}

let tusLoading = null;

// Load lib/tus.min.js on the first upload instead of at startup. Concurrent uploads share one pending load.
// On failure, clear the cached promise and remove the script tag so a later online retry succeeds without reload.
function tusReady() {
  if (window.tus) return Promise.resolve();
  if (tusLoading) return tusLoading;
  const src = document.querySelector('meta[name="tus-src"]')?.content || 'lib/tus.min.js';
  tusLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    const fail = () => {
      tusLoading = null;
      script.remove();
      reject(new Error('The upload library did not load'));
    };
    script.addEventListener('load', () => {
      if (window.tus) { tusLoading = null; resolve(); }
      else fail();
    }, { once: true });
    script.addEventListener('error', fail, { once: true });
    document.head.append(script);
  });
  return tusLoading;
}

// The reason for the person out of a refused request. The server's own refusal is the plain body (tus FailRequest),
// a refusal of the framework is a ProblemDetails JSON, and a 413 from a proxy in front of the server has a body in
// the proxy's words: a 5 MB chunk over the proxy's limit is the admin's problem, and the person needs a text that
// says what to do (send a smaller file).
function readableRefusal(response, fallback) {
  const status = response?.getStatus?.() ?? 0;
  if (status === 413) return 'The file is too large for this server';
  const raw = response?.getBody?.()?.trim();
  if (!raw) return fallback;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.detail || parsed?.title || parsed?.error) return parsed.detail || parsed.title || parsed.error;
    } catch { /* plain text starting with brace */ }
  }
  return raw;
}

// Which answers on an upload URL mean "this URL cannot be used", not "this file is refused": 404, the server does
// not have the upload (it removed it after a day without a chunk, or it has finished it); 409 and 423, it still
// holds the lock of a request that died with the network. tus has retried 409 and 423 for nine seconds by then.
const urlGone = status => status === 404 || status === 409 || status === 423;

// One file with metadata for the GIF picker and the GIF library (kind, target, folder). Resolves to the server's
// info object, or to an error object with the server's reason. Built on uploadFile, so a drop of the network for a
// few seconds goes on from the server's bytes, and the wait for the result is the same 202 poll as in the chat.
export async function uploadOne(file, endpoint, metadata = {}) {
  let resumeUrl = null;
  // 30 s without a byte ends the tries. The deadline moves with the progress: a 300 MB pack on a slow up-link
  // takes minutes, and a fixed deadline from the start gave up on it after the first drop (review of PR 19).
  let deadline = Date.now() + 30_000;
  for (let backoff = 1000; ; backoff = Math.min(backoff * 2, 5000)) {
    const { promise } = uploadFile(file, endpoint, {
      metadata, url: resumeUrl, rawError: true,
      onUrl: next => { resumeUrl = next; },
      onProgress: () => { deadline = Date.now() + 30_000; },
    });
    const outcome = await promise;
    if (outcome.info) return outcome.info;
    if (outcome.error) return { type: 'error', error: outcome.error };
    if (!outcome.retry || Date.now() + backoff > deadline)
      return { type: 'error', error: 'Connection lost during upload — try again' };
    await new Promise(r => setTimeout(r, backoff));
  }
}

// One file to the TUS endpoint. Returns { promise, abort }. The promise resolves to one of
//   { info }     the server's result for the processed file;
//   { error }    the server refused the file: the line for the person (`rawError`: the server's text alone, for
//                the GIF library's own strip; else with the file name in front, for the failed row);
//   { retry }    nobody answered (the network, or the server, is away): not a failure, the sender keeps the file
//                for the next wake-up (OF-08);
//   { aborted }  abort() was called.
// `url` is the upload URL of an earlier try, kept by the sender: the upload goes on from the bytes the server has.
// onUrl(url) tells the sender the URL to keep, and onUrl(null) that the kept one is of no use. onProgress(bytes)
// is the progress and also the sign of life for the sender's stall check; the polls for the result call it with
// null: no new byte, but somebody is still at work.
// abort(true) deletes the upload on the server (Cancel, IB-34); abort(false) keeps it for the next try.
export function uploadFile(file, endpoint, { metadata = {}, url = null, rawError = false, onUrl = () => {}, onProgress = () => {} } = {}) {
  let over = false, settle = null, current = null;
  let fresh = false;   // one upload from zero after an unusable URL; a second unusable URL is a wait, never a loop
  const promise = new Promise(resolve => { settle = resolve; });
  const finish = outcome => { if (!over) { over = true; settle(outcome); } };
  const refusal = reason => ({ error: rawError ? reason : `"${file.name}" — ${reason}` });

  // The server processes the file after its last byte; the result appears when it is done.
  const result = async at => {
    const { info: got, reached } = await info(at, 30, () => { if (!over) onProgress(null); });
    if (got?.type === 'error') return refusal(got.error ?? 'Upload failed');   // the server took the file and refused it (a voice message it could not transcode)
    if (got) return { info: got };
    return reached ? null : { retry: true };   // null: the server answers and has no result (it does not know the upload, or it never finished the file)
  };

  const fromZero = () => {
    if (fresh) { finish({ retry: true }); return; }
    fresh = true;
    onUrl(null);
    attempt(null);
  };

  const attempt = from => {
    let patchStartedAt = 0;
    // Use 1 MB chunks on slow links so a single PATCH never hits a reverse-proxy 100 s timeout and
    // a connection drop loses at most 1 MB; fast links keep 5 MB chunks for low request overhead.
    const chunkSize = isSlow() ? 1 * 1024 * 1024 : 5 * 1024 * 1024;
    const u = current = new tus.Upload(file, {
      endpoint: from ? null : endpoint, uploadUrl: from,
      chunkSize, retryDelays: [0, 1000, 3000, 5000],
      storeFingerprintForResuming: false,   // the sender keeps the URL with the outbox row; tus's own copy in localStorage was never read or removed
      metadata: { filename: file.name, filetype: file.type, ...metadata },
      onBeforeRequest: req => {
        if (req?.getMethod?.() === 'PATCH') patchStartedAt = performance.now();
      },
      onChunkComplete: chunkBytes => {
        if (patchStartedAt && chunkBytes >= 65_536) {
          recordUpload(chunkBytes, performance.now() - patchStartedAt);
        }
        patchStartedAt = 0;
      },
      // tus retries a 409, a 423 and a 5xx by itself. A 408 (the proxy closed a slow chunk) and a 429 (rate limit)
      // pass as fast: a retry within seconds here, not a wait for the next wake-up of the sender (transientStatus).
      onShouldRetry: err => {
        const status = err?.originalResponse ? err.originalResponse.getStatus() : 0;
        if (status === 408 || status === 409 || status === 423 || status === 429) return true;
        return !status || (status >= 500 && status < 600);
      },
      onUploadUrlAvailable: () => {
        // From here tus has no endpoint. With one, it answers a 404 on the HEAD of a retry by creating a new upload
        // by itself, and a 404 there can also mean "finished": the server moves a finished file out of the tus
        // store (TusEndpoints.cs). A last chunk whose answer was lost would go again from zero, as a second copy.
        // Without an endpoint the 404 comes to onError, which asks for the result first.
        u.options.endpoint = null;
        onUrl(u.url);
      },
      onProgress: bytes => { if (!over) onProgress(bytes); },
      // tus gives up after its own retries (about nine seconds). No response at all means nobody was reached, and
      // so does the answer of a proxy for a server that restarts (`transientStatus`): the file waits with its URL,
      // and goes on from the server's bytes when the server is back. An answer's body is the server's reason (a
      // voice message on a server without ffmpeg, IB-71); tus's own message wraps it in a paragraph of request details.
      onError: async error => {
        if (over) return;
        const response = error?.originalResponse;
        const status = response?.getStatus?.() ?? 0;
        if (!response || transientStatus(status)) { finish({ retry: true }); return; }
        if (!urlGone(status)) {
          finish(refusal(readableRefusal(response, error?.message || 'Upload failed')));
          return;
        }
        // A 404, 409 or 423 on an upload URL can mean that the server has the last chunk and works on the file, or
        // has finished it (the HEAD of a retry after a lost answer). The result endpoint tells which: the result,
        // "still at work", or at once "unknown". Only then does the upload start again from zero.
        if (u.url) {
          const done = await result(u.url);
          if (over) return;
          if (done) { finish(done); return; }
        }
        fromZero();
      },
      onSuccess: async () => {
        if (over) return;
        onProgress(file.size);
        finish(await result(u.url) ?? refusal('The server did not finish this file in time'));
      },
    });
    u.start();
  };

  // tus may still be loading (tusReady). An abort during that wait starts nothing. A failed load is a wait: the
  // file goes again at the next wake-up (OF-08).
  tusReady().then(() => { if (!over) attempt(url); }, () => finish({ retry: true }));

  return {
    promise,
    // tus calls neither onSuccess nor onError after abort(), so the promise settles here.
    abort: discard => { current?.abort(discard).catch(() => {}); finish({ aborted: true }); },
  };
}
