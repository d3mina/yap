// Decodes server ThumbHash strings into cached PNG data URLs at 0 ms with zero network requests.
// Tracks decoded URLs so redraws keep the sharpest loaded image.
// Upgrades visible 360px timeline previews to 800px one at a time, newest first.

const MAX_THUMBHASH_CACHE = 400;
const MAX_LOADED_URLS = 500;
const UPGRADE_BATCH_MS = 120;

const thumbCache = new Map();    // base64 -> data:image/png;base64,...
const loadedUrls = new Set();    // server URLs already decoded in this tab
let decodeCanvas = null;

export function markLoaded(url) {
  if (!url || loadedUrls.has(url)) return;
  loadedUrls.add(url);
  if (loadedUrls.size > MAX_LOADED_URLS) loadedUrls.delete(loadedUrls.values().next().value);
}

export function isLoaded(url) { return Boolean(url) && loadedUrls.has(url); }

// Decodes a base64 ThumbHash string (matching ThumbHash.cs) to a PNG data URL, cached by hash string.
export function thumbHashUrl(base64) {
  if (!base64) return null;
  if (thumbCache.has(base64)) return thumbCache.get(base64);
  try {
    const raw = atob(base64);
    const hash = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) hash[i] = raw.charCodeAt(i);
    if (hash.length < 5) return null;

    const header24 = hash[0] | (hash[1] << 8) | (hash[2] << 16);
    const header16 = hash[3] | (hash[4] << 8);
    const lDc = (header24 & 63) / 63;
    const pDc = ((header24 >> 6) & 63) / 31.5 - 1;
    const qDc = ((header24 >> 12) & 63) / 31.5 - 1;
    const lScale = ((header24 >> 18) & 31) / 31;
    const hasAlpha = (header24 >> 23) !== 0;
    const pScale = ((header16 >> 3) & 63) / 63 * 1.25;
    const qScale = ((header16 >> 9) & 63) / 63 * 1.25;
    const isLandscape = (header16 >> 15) !== 0;
    const lMax = hasAlpha ? 5 : 7;
    const lx = Math.max(1, isLandscape ? lMax : header16 & 7);
    const ly = Math.max(1, isLandscape ? header16 & 7 : lMax);
    const aDc = hasAlpha ? (hash[5] & 15) / 15 : 1;
    const aScale = hasAlpha ? (hash[5] >> 4) / 15 : 0;

    let acStart = hasAlpha ? 6 : 5;
    let acIndex = 0;
    const decodeChannel = (nx, ny, scale) => {
      const ac = [];
      for (let cy = 0; cy < ny; cy++) {
        for (let cx = cy ? 0 : 1; cx * ny < nx * (ny - cy); cx++) {
          const byte = hash[acStart + (acIndex >> 1)] ?? 0;
          const nibble = (byte >> ((acIndex & 1) * 4)) & 15;
          ac.push((nibble / 7.5 - 1) * scale);
          acIndex++;
        }
      }
      return ac;
    };

    const lAc = decodeChannel(lx, ly, lScale);
    const pAc = decodeChannel(3, 3, pScale);
    const qAc = decodeChannel(3, 3, qScale);
    const aAc = hasAlpha ? decodeChannel(5, 5, aScale) : null;

    const ratio = lx / ly;
    const w = Math.max(1, Math.round(ratio > 1 ? 32 : 32 * ratio));
    const h = Math.max(1, Math.round(ratio > 1 ? 32 / ratio : 32));
    const rgba = new Uint8ClampedArray(w * h * 4);

    const fx = new Float32Array(7);
    const fy = new Float32Array(7);
    for (let y = 0, i = 0; y < h; y++) {
      for (let cy = 0; cy < 7; cy++) fy[cy] = Math.cos(Math.PI / h * cy * (y + 0.5));
      for (let x = 0; x < w; x++, i += 4) {
        let l = lDc, p = pDc, q = qDc, a = aDc;
        for (let cx = 0; cx < 7; cx++) fx[cx] = Math.cos(Math.PI / w * cx * (x + 0.5));

        for (let cy = 0, j = 0; cy < ly; cy++) {
          const fy2 = fy[cy];
          for (let cx = cy ? 0 : 1; cx * ly < lx * (ly - cy); cx++, j++) l += lAc[j] * fx[cx] * fy2;
        }
        for (let cy = 0, j = 0; cy < 3; cy++) {
          const fy2 = fy[cy];
          for (let cx = cy ? 0 : 1; cx * 3 < 3 * (3 - cy); cx++, j++) {
            const f = fx[cx] * fy2;
            p += pAc[j] * f;
            q += qAc[j] * f;
          }
        }
        if (hasAlpha) {
          for (let cy = 0, j = 0; cy < 5; cy++) {
            const fy2 = fy[cy];
            for (let cx = cy ? 0 : 1; cx * 5 < 5 * (5 - cy); cx++, j++) a += aAc[j] * fx[cx] * fy2;
          }
        }

        const b = l - 2 / 3 * p;
        const r = (3 * l - b + q) / 2;
        const g = r - q;
        rgba[i] = Math.max(0, Math.min(255, Math.round(r * 255)));
        rgba[i + 1] = Math.max(0, Math.min(255, Math.round(g * 255)));
        rgba[i + 2] = Math.max(0, Math.min(255, Math.round(b * 255)));
        rgba[i + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
      }
    }

    const canvas = decodeCanvas ??= document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
    const url = canvas.toDataURL('image/png');
    thumbCache.set(base64, url);
    if (thumbCache.size > MAX_THUMBHASH_CACHE) thumbCache.delete(thumbCache.keys().next().value);
    return url;
  } catch {
    return null;
  }
}

// Background upgrade queue for timeline photos (360px preview to 800px medium).
// Runs one upgrade at a time, newest first (LIFO), after a short batch delay so fresh 360px previews finish first.
// Pauses while the fullscreen gallery is open so 1600px lightbox loads get the full link.
const upgradeStack = [];
let upgrading = false;
let batchTimer = 0;
let paused = 0;

export function pauseUpgrades() { paused++; }

export function resumeUpgrades() {
  paused = Math.max(0, paused - 1);
  if (!paused && !upgrading && !batchTimer && upgradeStack.length) runNextUpgrade();
}

function runNextUpgrade() {
  if (upgrading || paused) return;
  while (upgradeStack.length) {
    const job = upgradeStack.pop();
    if (!job.img.isConnected) continue;
    if (isLoaded(job.url)) {
      job.img.src = job.url;
      continue;
    }
    upgrading = true;
    const hi = new Image();
    const finish = () => { upgrading = false; runNextUpgrade(); };
    hi.onload = () => {
      const ready = hi.decode ? hi.decode().catch(() => {}) : Promise.resolve();
      ready.then(() => {
        markLoaded(job.url);
        if (job.img.isConnected) job.img.src = job.url;
        finish();
      });
    };
    hi.onerror = finish;
    hi.src = job.url;
    return;
  }
}

export function queueMediumUpgrade(img, mediumUrl) {
  if (!mediumUrl || navigator.connection?.saveData) return;
  if (isLoaded(mediumUrl)) {
    if (img.isConnected) img.src = mediumUrl;
    return;
  }
  upgradeStack.push({ img, url: mediumUrl });
  if (upgrading || batchTimer) return;
  batchTimer = setTimeout(() => { batchTimer = 0; runNextUpgrade(); }, UPGRADE_BATCH_MS);
}
