// Estimates upload throughput to this Yap server across every browser, including iOS Safari
// (which does not implement navigator.connection). Combines three inputs:
//   1. Real TUS PATCH chunk transfers reported by upload.js (free, zero extra bytes).
//   2. A bounded 192 KB POST to /api/upload-probe when no fresh upload measurement exists.
//   3. navigator.connection hints (saveData, slow-2g, 2g) and hub.js heartbeat RTT.
// Only slow connections (< 3 Mbps) trigger on-device media compression; fast connections upload originals.

import { lastRtt } from './hub.js';

export const SLOW_BPS = 375_000;        // 3 Mbps: below this, a 5 MB photo takes > 13 s
export const VERY_SLOW_BPS = 100_000;   // 0.8 Mbps: below this, use tighter targets
const PROBE_BYTES = 196_608;            // 192 KB: fast on broadband (~80 ms), aborts quickly on 3G
const ESTIMATE_TTL_MS = 5 * 60_000;
const LONG_HIDDEN_MS = 60_000;
const MODE_KEY = 'yap.slowUploadMode';
const VALID_MODES = new Set(['auto', 'force-slow', 'force-very-slow', 'off']);

let estimate = null;     // { bps, tier, source, measuredAt, rttMs }
let inFlight = null;
let probeBody = null;
let hiddenAt = 0;

// Deterministic incompressible payload so proxies or HTTP stacks cannot shrink the probe body.
function getProbeBody() {
  if (probeBody) return probeBody;
  const buf = new Uint8Array(PROBE_BYTES);
  let x = 0x9e3779b9;
  for (let i = 0; i < buf.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buf[i] = x & 0xff;
  }
  probeBody = buf;
  return buf;
}

export function classifyBps(bps) {
  if (bps < VERY_SLOW_BPS) return 'very-slow';
  if (bps < SLOW_BPS) return 'slow';
  return 'fast';
}

export function getMode() {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return VALID_MODES.has(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function setMode(mode) {
  const next = VALID_MODES.has(mode) ? mode : 'auto';
  try {
    if (next === 'auto') localStorage.removeItem(MODE_KEY);
    else localStorage.setItem(MODE_KEY, next);
  } catch { /* private mode */ }
  return next;
}

export function invalidate() {
  estimate = null;
}

// Clears cached speed when the network changes or after a long background pause where the user
// may have moved between Wi-Fi and cellular.
addEventListener('online', invalidate);
navigator.connection?.addEventListener?.('change', invalidate);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > LONG_HIDDEN_MS) invalidate();
  hiddenAt = 0;
});

function overrideEstimate() {
  const mode = getMode();
  if (mode === 'off') return { bps: null, tier: 'fast', source: 'override', measuredAt: Date.now(), rttMs: lastRtt() };
  if (mode === 'force-slow') return { bps: null, tier: 'slow', source: 'override', measuredAt: Date.now(), rttMs: lastRtt() };
  if (mode === 'force-very-slow') return { bps: null, tier: 'very-slow', source: 'override', measuredAt: Date.now(), rttMs: lastRtt() };
  return null;
}

// Records a completed TUS PATCH chunk (upload.js). Real upload bytes are the most accurate signal
// and replace any earlier probe estimate.
export function recordUpload(bytes, durationMs) {
  if (bytes < 65_536 || !Number.isFinite(durationMs) || durationMs <= 0) return;
  const rtt = lastRtt();
  // Subtract at most half of the elapsed time for RTT on smaller chunks so a high-RTT broadband
  // link is not misread as slow from a single 200 KB photo upload.
  const effectiveMs = (rtt && bytes < 524_288)
    ? Math.max(durationMs - Math.min(rtt, durationMs * 0.5), durationMs * 0.4)
    : durationMs;
  const sampleBps = bytes / (Math.max(1, effectiveMs) / 1000);
  const freshUpload = estimate && estimate.source === 'upload' && Date.now() - estimate.measuredAt < ESTIMATE_TTL_MS;
  const bps = freshUpload ? (0.5 * estimate.bps + 0.5 * sampleBps) : sampleBps;
  estimate = { bps, tier: classifyBps(bps), source: 'upload', measuredAt: Date.now(), rttMs: rtt };
}

function hintEstimate() {
  const conn = navigator.connection;
  if (!conn) return null;
  if (conn.saveData === true) return { bps: null, tier: 'slow', source: 'save-data', measuredAt: Date.now(), rttMs: lastRtt() };
  if (conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g') {
    return { bps: null, tier: 'very-slow', source: 'netinfo', measuredAt: Date.now(), rttMs: lastRtt() };
  }
  return null;
}

async function singleProbe(timeoutMs, rtt) {
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const path = `/api/upload-probe?p=${nonce}`;
  const fullUrl = `${location.origin}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: getProbeBody(),
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false };
    const wallMs = Math.max(1, performance.now() - started);
    // Resource Timing excludes DNS, TCP, and TLS setup time (responseStart - requestStart),
    // which prevents a cold TLS handshake from making a fast connection look slow.
    const entries = performance.getEntriesByName(fullUrl, 'resource');
    const entry = entries[entries.length - 1];
    const connectMs = entry ? Math.max(0, entry.connectEnd - entry.connectStart) : 0;
    const txMs = (entry && entry.responseStart > entry.requestStart)
      ? Math.max(1, entry.responseStart - entry.requestStart)
      : wallMs;
    const adjMs = rtt ? Math.max(txMs - Math.min(rtt, txMs * 0.5), txMs * 0.4) : txMs;
    return { ok: true, bps: PROBE_BYTES / (Math.max(1, adjMs) / 1000), connectMs, txMs, wallMs, timedOut: false };
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      const estBps = Math.min(VERY_SLOW_BPS - 1, PROBE_BYTES / (timeoutMs / 1000));
      return { ok: true, bps: estBps, connectMs: 0, txMs: timeoutMs, wallMs: timeoutMs, timedOut: true };
    }
    return { ok: false };
  }
}

async function runProbe() {
  const rtt = lastRtt();
  // Give high-RTT links enough time for cold TCP+TLS setup before aborting, while still cutting off
  // slow cellular links within ~2 seconds.
  const timeoutMs = Math.max(2000, Math.min(4000, (rtt ?? 100) * 3 + 1500));
  let result = await singleProbe(timeoutMs, rtt);
  if (!result.ok) return null;

  // On a cold high-RTT socket, TCP slow start can make 192 KB take 3-4 RTTs even on broadband.
  // The connection is now warm, so one follow-up probe settles ambiguous cases cleanly.
  if (!result.timedOut && result.connectMs > 5 && (rtt ?? 0) >= 80
      && result.bps < SLOW_BPS && result.bps >= VERY_SLOW_BPS * 0.5) {
    const warm = await singleProbe(timeoutMs, rtt);
    if (warm.ok) result = warm;
  }

  estimate = {
    bps: result.bps,
    tier: classifyBps(result.bps),
    source: result.timedOut ? 'probe-timeout' : 'probe',
    measuredAt: Date.now(),
    rttMs: lastRtt(),
  };
  return estimate;
}

// Returns the active speed estimate for an upload decision, running a probe only when no fresh
// measurement or explicit hint exists. Concurrent callers share one in-flight probe.
export async function measureForUpload({ force = false } = {}) {
  const forced = overrideEstimate();
  if (forced && !force) return forced;

  if (!force) {
    if (estimate && Date.now() - estimate.measuredAt < ESTIMATE_TTL_MS) return estimate;
    const hint = hintEstimate();
    if (hint) { estimate = hint; return hint; }
  }

  if (!navigator.onLine) return estimate;
  inFlight ??= runProbe().finally(() => { inFlight = null; });
  const measured = await inFlight;
  return measured ?? estimate;
}

// Fire-and-forget pre-measurement called when large files enter the composer tray so the answer
// is usually ready before the person taps Send.
export function warmEstimate() {
  if (overrideEstimate()) return;
  if (estimate && Date.now() - estimate.measuredAt < ESTIMATE_TTL_MS) return;
  if (hintEstimate() || !navigator.onLine) return;
  measureForUpload().catch(() => {});
}

// Synchronous view of the current estimate for TUS chunk sizing and the Settings debug card.
export function currentEstimate() {
  const forced = overrideEstimate();
  if (forced) return forced;
  if (estimate && Date.now() - estimate.measuredAt < ESTIMATE_TTL_MS) return estimate;
  return hintEstimate();
}

export function isSlow() {
  const tier = currentEstimate()?.tier;
  return tier === 'slow' || tier === 'very-slow';
}

export function debugSnapshot() {
  return {
    mode: getMode(),
    estimate,
    effective: currentEstimate(),
    rttMs: lastRtt(),
    netInfo: navigator.connection ? {
      effectiveType: navigator.connection.effectiveType ?? null,
      downlink: navigator.connection.downlink ?? null,
      rtt: navigator.connection.rtt ?? null,
      saveData: !!navigator.connection.saveData,
    } : null,
  };
}
