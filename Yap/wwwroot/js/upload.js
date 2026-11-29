// Files to the TUS endpoint: one file of a message, with its progress, which can go on from where an earlier try
// stopped (IB-29 to IB-37), and one file with metadata for the GIF library (PK-38, ST-22). lib/tus.min.js defines `tus`.

import { away } from './api.js';

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif'];
const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.webm', '.mov', '.avi', '.mkv', '.3gp', '.3g2'];
const EXTENSIONS = [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS];   // IB-31 + ecosystem formats (#22)
const MAX_FILES = 10;                                            // IB-32
const MAX_PIXELS = 50_000_000;                                   // matches ImageService.MaxPixels
const DOWNSCALE_TARGET_PIXELS = 48_000_000;                      // headroom under 50 MP after rounding
const MAX_WEBP_SIDE = 16383;                                     // WebP format side ceiling

// Pasted/dropped files may arrive without an extension (or with dots inside the title, e.g. "Screenshot 2026.11.27").
// Append an extension from the browser's reported MIME whenever the name does not already end with a known one (#23).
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
  // Windows Chrome/Edge frequently saves JPEGs as .jfif (#22); normalize to .jpg so server extension rules stay lean.
  if (ext === '.jfif') {
    name = name.slice(0, -5) + '.jpg';
    type = type || 'image/jpeg';
    ext = '.jpg';
  }
  // Browsers often report file.type === "" for .mkv/.avi/.mov on drop or paste (#21).
  if (VIDEO_MIMES[ext] && !type.startsWith('video/')) type = VIDEO_MIMES[ext];
  return name === picked.name && type === picked.type
    ? picked
    : new File([picked], name, { type, lastModified: picked.lastModified });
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

async function encodeScaledWebp(bitmap, maxPixels, maxSide, baseName) {
  const w = bitmap.width, h = bitmap.height;
  const scale = Math.min(1, Math.sqrt(maxPixels / Math.max(1, w * h)), maxSide / Math.max(1, w), maxSide / Math.max(1, h));
  const targetW = Math.max(1, Math.floor(w * scale));
  const targetH = Math.max(1, Math.floor(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  bitmap.close?.();
  let blob = await new Promise(r => canvas.toBlob(r, 'image/webp', 0.90));
  if (!blob || blob.type !== 'image/webp') blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.90));
  if (!blob) return null;
  const outExt = blob.type === 'image/webp' ? '.webp' : '.jpg';
  return new File([blob], baseName + outExt, { type: blob.type });
}

// Option B image preparation (#1, #4, #22 — chosen over Option A reject-only so phone panoramas, 108/200 MP shots,
// and AVIF/HEIC images work seamlessly):
// - Valid <= 50 MP server-native images (JPEG/PNG/GIF/WebP/BMP/TIFF) pass through untouched (preserving animations and originals).
// - > 50 MP images are downscaled client-side onto canvas <= 48 MP before uploading.
// - AVIF/HEIC containers (including AVIF/HEIC files saved with a .jpg/.png extension) are decoded and converted to WebP.
// - Corrupt/non-image bytes fail immediately before any TUS request is sent.
async function prepareChatImage(file) {
  const head = await file.slice(0, 65536).arrayBuffer();
  const sniff = sniffImageHeader(head);
  if (!sniff) return { error: 'Could not process this file' };

  const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
  const ext = extOf(file.name);
  const needsFormatConvert = sniff.format === 'bmff-image' || ['.avif', '.heic', '.heif'].includes(ext);

  if (!needsFormatConvert) {
    let { width, height } = sniff;
    if (sniff.format === 'jpeg' && (!width || !height)) {
      try {
        const bmp = await createImageBitmap(file);
        width = bmp.width; height = bmp.height;
        if (width * height <= MAX_PIXELS) { bmp.close?.(); return { file }; }
        const scaled = await encodeScaledWebp(bmp, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE, baseName);
        return scaled ? { file: scaled } : { error: `Picture has too many pixels (${width} x ${height}, max 50 megapixels)` };
      } catch {
        return { error: 'Could not process this file' };
      }
    }
    if (width * height <= MAX_PIXELS) return { file };
    try {
      const bmp = await createImageBitmap(file);
      const scaled = await encodeScaledWebp(bmp, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE, baseName);
      return scaled ? { file: scaled } : { error: `Picture has too many pixels (${width} x ${height}, max 50 megapixels)` };
    } catch {
      return { error: `Picture has too many pixels (${width} x ${height}, max 50 megapixels)` };
    }
  }

  try {
    const bmp = await createImageBitmap(file);
    const converted = await encodeScaledWebp(bmp, DOWNSCALE_TARGET_PIXELS, MAX_WEBP_SIDE, baseName);
    return converted ? { file: converted } : { error: 'Unsupported or corrupted image format' };
  } catch {
    return { error: 'Unsupported image format' };
  }
}

// Prepares a profile picture pick client-side (#5): rejects empty/SVG/corrupt files with clear reasons and resizes
// large or AVIF/HEIC photos to <= 512px WebP so >50 MP panoramas and modern formats work as avatars.
export async function prepareAvatarFile(file) {
  if (!file || file.size === 0) return { error: 'File is empty' };
  if (file.type === 'image/svg+xml' || extOf(file.name) === '.svg') return { error: 'SVG images are not supported for profile pictures' };
  if (file.size > 10 * 1024 * 1024) return { error: 'Image is too large (max 10 MB)' };

  const head = await file.slice(0, 65536).arrayBuffer();
  const sniff = sniffImageHeader(head);
  if (!sniff) return { error: 'Unsupported or corrupted image format' };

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
    const scaled = await encodeScaledWebp(bmp, 1024 * 1024, 512, baseName);
    return scaled ? { file: scaled } : { error: 'Could not process this image' };
  } catch {
    if (sniff.format === 'tiff') return { file };
    return { error: 'Unsupported or corrupted image format' };
  }
}

// The server stops video compression after 15 minutes (VideoService.cs). WORK_MS stays above that.
const WORK_MS = 17 * 60 * 1000;
function isCrossOrigin(targetUrl) {
  try { return new URL(targetUrl, location.origin).origin !== location.origin; }
  catch { return false; }
}
const transientStatus = status => away(status) || status === 408 || status === 429;

// Polls GET /api/tus/info/{id} until 200 (done) or 404 (unknown). Once the server answers 202 (still processing),
// transient network/proxy outages do not burn the 30-attempt ceiling (#16), and if the loop finally exits while the
// network/proxy is still unreachable (`!lastReached`), `reached: false` keeps the upload resumable instead of refusing.
async function info(uploadUrl, attempts = 30, tick = () => {}, uploadToken = null) {
  const base = uploadUrl.slice(0, uploadUrl.lastIndexOf('/'));
  const id = uploadUrl.split('/').pop();
  const cross = isCrossOrigin(base);
  const headers = cross && uploadToken ? { 'X-Upload-Auth': uploadToken } : undefined;
  const workEnd = Date.now() + WORK_MS;
  let saw202 = false, outageAllowance = 45, lastReached = false;
  for (let attempt = 0; attempt < attempts;) {
    let atWork = false;
    lastReached = false;
    try {
      const res = await fetch(`${base}/info/${id}`, { credentials: cross ? 'include' : 'same-origin', headers });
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

function tusReady() {
  if (window.tus) return Promise.resolve();
  const script = document.getElementById('tus-script');
  if ('failed' in script.dataset) return Promise.reject(new Error('The upload library did not load'));
  return new Promise((resolve, reject) => {
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', () => reject(new Error('The upload library did not load')), { once: true });
  });
}

function readableRefusal(response, fallback) {
  const status = response?.getStatus?.() ?? 0;
  if (status === 413) return 'File chunk is larger than the reverse proxy allows (HTTP 413)';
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

const urlGone = status => status === 404 || status === 409 || status === 423;

// One-shot upload for interactive surfaces (GIF picker & GIF library, #24) built on top of uploadFile so it gets
// full resumability across multi-second network drops, proper 202 polling, and exact OnBeforeCreate refusal text.
export async function uploadOne(file, endpoint, metadata = {}, { uploadToken = null } = {}) {
  let resumeUrl = null;
  const deadline = Date.now() + 30_000;
  for (let backoff = 1000; ; backoff = Math.min(backoff * 2, 5000)) {
    const { promise } = uploadFile(file, endpoint, {
      metadata, url: resumeUrl, uploadToken, rawError: true,
      onUrl: next => { resumeUrl = next; },
    });
    const outcome = await promise;
    if (outcome.info) return outcome.info;
    if (outcome.error) return { type: 'error', error: outcome.error };
    if (!outcome.retry || Date.now() + backoff > deadline)
      return { type: 'error', error: 'Connection lost during upload — try again' };
    await new Promise(r => setTimeout(r, backoff));
  }
}

// One file to the TUS endpoint. Returns { promise, abort }.
export function uploadFile(file, endpoint, { metadata = {}, url = null, uploadToken = null, rawError = false, onUrl = () => {}, onProgress = () => {} } = {}) {
  let over = false, settle = null, current = null;
  let fresh = false;   // one upload from zero after an unusable URL; a second unusable URL is a wait, never a loop
  let sendFile = file;
  const promise = new Promise(resolve => { settle = resolve; });
  const finish = outcome => { if (!over) { over = true; settle(outcome); } };
  const refusal = reason => ({ error: rawError ? reason : `"${file.name}" — ${reason}` });

  const result = async at => {
    const { info: got, reached } = await info(at, 30, () => { if (!over) onProgress(null); }, uploadToken);
    if (got?.type === 'error') return refusal(got.error ?? 'Upload failed');
    if (got) return { info: got };
    return reached ? null : { retry: true };
  };

  const fromZero = () => {
    if (fresh) { finish({ retry: true }); return; }
    fresh = true;
    onUrl(null);
    attempt(null);
  };

  const attempt = from => {
    const target = from || endpoint;
    const cross = isCrossOrigin(target);
    const headers = cross && uploadToken ? { 'X-Upload-Auth': uploadToken } : {};
    const u = current = new tus.Upload(sendFile, {
      endpoint: from ? null : endpoint, uploadUrl: from,
      chunkSize: 5 * 1024 * 1024, retryDelays: [0, 1000, 3000, 5000],
      headers,
      storeFingerprintForResuming: false,
      metadata: { filename: sendFile.name, filetype: sendFile.type, ...metadata },
      // Post-Cloudflare-test cleanup: cross-origin withCredentials + X-Upload-Auth can be removed with ServerConfig.UploadUrl (#19).
      onBeforeRequest: req => {
        if (cross) {
          const xhr = req.getUnderlyingObject?.();
          if (xhr) xhr.withCredentials = true;
        }
      },
      // Retry transient 408 (timeout) and 429 (rate-limit) alongside 409/423 and 5xx (#15).
      onShouldRetry: err => {
        const status = err?.originalResponse ? err.originalResponse.getStatus() : 0;
        if (status === 408 || status === 409 || status === 423 || status === 429) return true;
        return !status || (status >= 500 && status < 600);
      },
      onUploadUrlAvailable: () => {
        u.options.endpoint = null;
        onUrl(u.url);
      },
      onProgress: bytes => { if (!over) onProgress(bytes); },
      onError: async error => {
        if (over) return;
        const response = error?.originalResponse;
        const status = response?.getStatus?.() ?? 0;
        if (!response || transientStatus(status)) { finish({ retry: true }); return; }
        if (!urlGone(status)) {
          finish(refusal(readableRefusal(response, error?.message || 'Upload failed')));
          return;
        }
        // Any 404/409/423 on an existing upload URL may mean the server already received the final chunk and is
        // finishing (or finished) post-processing (#18): check /api/tus/info/{id} before restarting from 0 bytes.
        if (u.url) {
          const done = await result(u.url);
          if (over) return;
          if (done) { finish(done); return; }
        }
        fromZero();
      },
      onSuccess: async () => {
        if (over) return;
        onProgress(sendFile.size);
        finish(await result(u.url) ?? refusal('server processing timeout'));
      },
    });
    u.start();
  };

  (async () => {
    try { await tusReady(); }
    catch { finish({ retry: true }); return; }
    if (over) return;
    if (!url && !metadata.kind && IMAGE_EXTENSIONS.includes(extOf(file.name))) {
      const prep = await prepareChatImage(file);
      if (over) return;
      if (prep.error) { finish(refusal(prep.error)); return; }
      sendFile = prep.file;
    }
    if (!over) attempt(url);
  })();

  return {
    promise,
    abort: discard => { current?.abort(discard).catch(() => {}); finish({ aborted: true }); },
  };
}
