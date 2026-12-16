// The SignalR connection: keeps it alive, writes every hub message into the store, and offers invoke and
// send to the components. The components never see SignalR. The file also holds what goes with the connection:
// the device id (AU-19), the IPv4 beacon after a bootstrap, the heartbeat with the waits the client measured
// (PR-10, AD-25, AD-26), the boot report (AD-41), and looking(), which says whether the person reads the open
// conversation (NT-07). The heartbeat lives here because it is the one message the client sends on its own clock.
//
// lib/signalr.min.js is a classic script loaded by index.html before this module; it defines `signalR`.

import * as store from './store.js';
import { api } from './api.js';
import { saveBootstrap } from './offline/snapshot.js';
import { installed } from './push.js';
import { retryFailedImages } from './render/text.js';

const DEVICE_KEY = 'yap.deviceId';

// A random id per browser, kept in localStorage: the tabs of one device share one row in Settings (AU-19).
export function deviceId() {
  let id = null;
  try { id = localStorage.getItem(DEVICE_KEY); } catch { /* private mode: a new id per load */ }
  if (!id) {
    id = crypto.randomUUID();
    try { localStorage.setItem(DEVICE_KEY, id); } catch { /* same */ }
  }
  return id;
}

// A direct WebSocket, without the negotiate round trip (one less per connect, docs/performance-notes.md 5.4). SignalR
// has no fallback then: when the direct socket does not open, connect() builds the connection again with negotiation
// and every transport, and keeps that while the negotiated connection opens. When both fail, the next retry goes
// direct again (see the catch in connect()). The admin's Sessions table shows the transport in use (AD-25).
let negotiate = false;
let connection = build();

function recordLive(c, fn) {
  if (c === connection && liveBuffer) liveBuffer.push(fn);
}

function touchDocDm(d, channelId, timestamp) {
  if (!channelId || !timestamp) return;
  const dm = d.dms.find(x => x.channelId === channelId);
  if (dm && (dm.lastMessageAt ?? '') < timestamp) {
    d.dms = d.dms.map(x => x.channelId === channelId ? { ...x, lastMessageAt: timestamp } : x);
  }
}

function applyDocUser(d, u) {
  const i = d.users.findIndex(x => x.username === u.username);
  if (i >= 0) d.users[i] = u; else d.users.push(u);
  if (u.username === d.user.username) {
    Object.assign(d.user, { displayName: u.displayName, avatarUrl: u.avatarUrl, bio: u.bio, location: u.location });
  }
}

function removeDocUser(d, username) {
  const dm = d.dms.find(x => x.partner === username);
  d.users = d.users.filter(x => x.username !== username);
  delete d.presence[username];
  d.dms = d.dms.filter(x => x !== dm);
  if (dm) delete d.unread[dm.channelId];
}

function mergeDocMe(d, partial) {
  const { mutes, emoji, ...account } = partial;
  if (mutes) d.mutes = mutes;
  if (emoji) d.emoji = { ...d.emoji, ...emoji };
  if (Object.keys(account).length) Object.assign(d.user, account);
}

function mergeLiveEvents(doc, captured) {
  const d = {
    ...doc,
    user: { ...doc.user },
    rooms: [...doc.rooms],
    users: [...doc.users],
    presence: { ...doc.presence },
    dms: [...doc.dms],
    unread: { ...doc.unread },
    mutes: doc.mutes ? { ...doc.mutes, channels: { ...doc.mutes.channels } } : doc.mutes,
    emoji: doc.emoji ? { ...doc.emoji } : doc.emoji,
    favoriteGifIds: [...doc.favoriteGifIds],
  };
  if (d.user.status !== 'invisible' && !d.presence[d.user.username]) {
    d.presence[d.user.username] = d.user.status === 'away' ? 'away' : 'online';
  }
  for (const apply of captured) apply(d);
  return d;
}

function build() {
  const c = new signalR.HubConnectionBuilder()
    .withUrl(`/hub?device=${deviceId()}${installed() ? '&pwa=1' : ''}`,   // pwa: the admin's Installed badge (AD-05)
      negotiate ? {} : { skipNegotiation: true, transport: signalR.HttpTransportType.WebSockets })
    .configureLogging(signalR.LogLevel.Warning)
    .build();
  c.on('message', m => {
    if (!m.kind) { recordLive(c, d => touchDocDm(d, m.channelId, m.timestamp)); store.touchDm(m.channelId, m.timestamp); }
    store.changed('incoming', m);
    store.addMessage(m);
  });   // 'incoming' feeds the sound (NT-13); the title reads the unread counts (notify.js)
  c.on('messageEdited', m => store.replaceMessage(m));
  c.on('messageDeleted', (channelId, id) => store.removeMessage(channelId, id));
  c.on('reactions', (id, reactions) => store.setReactions(id, reactions));
  c.on('previews', (id, previews) => store.setPreviews(id, previews));
  c.on('typing', (channelId, username, on) => store.setTyping(channelId, username, on));
  c.on('unread', (channelId, count) => {
    recordLive(c, d => { if (count > 0) d.unread[channelId] = count; else delete d.unread[channelId]; });
    store.setUnread(channelId, count);
  });
  c.on('presences', list => {
    recordLive(c, d => { for (const { username, status } of list) { if (status === 'offline') delete d.presence[username]; else d.presence[username] = status; } });
    store.setPresences(list);
  });   // one tick of changes, in order
  c.on('profile', u => { recordLive(c, d => applyDocUser(d, u)); store.setUser(u); });
  c.on('accountDeleted', username => { recordLive(c, d => removeDocUser(d, username)); store.removeUser(username); });   // AD-40
  c.on('rooms', rooms => { recordLive(c, d => { d.rooms = [...rooms]; }); store.setRooms(rooms); });
  c.on('pins', (channelId, pins) => store.setPins(channelId, pins));
  c.on('dm', dm => { recordLive(c, d => { d.dms = [dm, ...d.dms.filter(x => x.channelId !== dm.channelId)]; }); store.addDm(dm); });
  c.on('me', partial => { recordLive(c, d => mergeDocMe(d, partial)); store.mergeMe(partial); });
  c.on('gifFavorites', ids => { recordLive(c, d => { d.favoriteGifIds = [...ids]; }); store.setFavoriteGifs(ids); });
  c.on('pending', list => store.setRegistrations(list));
  c.on('gifImport', progress => store.changed('gifImport', progress));   // the library manager shows it (ST-22)
  c.on('signedOut', () => signedOut());
  c.onclose(() => onClose(c));
  return c;
}

// ---- the connection loop ----
// Our own retry instead of withAutomaticReconnect: SignalR's list of delays ends, and it has no "try now".
// The spec wants a retry forever, at once on `online`, on a visible tab, and on a tap of the dot (OF-13, SH-18).

let stopped = false;          // after a sign-out nothing reconnects
let attempts = 0;
let retryTimer = 0;
let everConnected = false;
let runs = 0;                 // counts the runs of connect(), so that a run knows when a later one replaced it
let lostAt = 0;        // the start of the reconnect wait (AD-26), see noteLost
let visibleAt = 0;     // the tab's last return to visible
let hiddenAt = 0;      // Date.now() when the tab went hidden: a wall clock, because performance.now() may stand still through a sleep
let lastAliveAt = 0;   // Date.now() of the last server reply on this connection, to detect live background desktop tabs
let lastBeatAt = 0;    // Date.now() when the last heartbeat started, so 1-minute throttled background ticks always send a beat
let lastTickAt = 0;    // Date.now() of the last 10 s timer callback, to detect a frozen page between 30 s and 90 s hidden
let hiddenMaxGapMs = 0;
let probes = 0;        // cancels stale live-socket probes after a hide, close, or restart
let probing = false;
let needsVerify = false;
let liveBuffer = null;   // ordered doc transforms for hub events received while GET /api/bootstrap downloads
const SERVER_TIMEOUT_MS = 30_000;   // SignalR's default on both sides; nothing overrides it (Program.cs, the builder above)
const ALIVE_WINDOW_MS = 90_000;     // matches PresenceService.HeartbeatStale (90 s): 60 s aligned background tick plus RTT slack
const HIDDEN_BEAT_MS = 55_000;      // under 60 s so 1-minute aligned background wake-ups never miss by a few milliseconds
const FREEZE_GAP_MS = 25_000;       // a 10 s timer gap this wide without a post-hide beat reply means the page froze
const connectedHooks = new Set();
// The first connect of this load has applied its bootstrap, or the first try failed: the boot report waits for it
// (AD-41), and the chat page waits for it before it calls a route unknown (the stored copy may not know a new room).
let settleFirst, firstDone = false;
const firstSettled = new Promise(r => { settleFirst = () => { firstDone = true; r(); }; });
export const firstSync = () => firstSettled;
export const synced = () => firstDone;
let signedOutHandler = () => {};

export function onSignedOut(fn) { signedOutHandler = fn; }

// The bootstrap request names the emoji image rules the device holds, by their stamp. The server leaves them out of
// its answer when they are current (wire contract, "Bootstrap"): the custom packs are the largest part of the document
// and change only with a deploy, while this request goes out after every connect, on a phone many times a day.
function bootstrapUrl() {
  const stamp = store.state.emojiImages?.stamp;
  return stamp ? `/api/bootstrap?emojiStamp=${encodeURIComponent(stamp)}` : '/api/bootstrap';
}

const fetchBootstrap = () => api.get(bootstrapUrl()).then(
  value => ({ status: 'fulfilled', value }),
  reason => ({ status: 'rejected', reason }),
);

// A hook runs after every connect, in parallel with the bootstrap request: the chat page re-opens its
// conversation here, the sender posts the outbox (wire contract, "Bootstrap").
export function onConnected(fn) { connectedHooks.add(fn); return () => connectedHooks.delete(fn); }

export async function connect() {
  if (stopped || connection.state !== signalR.HubConnectionState.Disconnected) return;
  // A run waits twice: for the start, then for the bootstrap and the hooks. Meanwhile restart() may put a new connection
  // in place and start a run for it, the socket may drop and a retry may start, or the person may sign out (stop()
  // counts as a run for this). Only the newest run goes on after a wait. A run that went on after restart() landed in
  // the catch below (restart() stops the old connection) and built a third connection next to restart()'s: two live
  // sockets for the life of the page, and every event that the server sends to the person arrived twice. A run that
  // went on after a sign-out applied the account's bootstrap again and stored it on the device.
  const run = ++runs;
  const superseded = () => run !== runs;
  clearTimeout(retryTimer);
  if (!navigator.onLine) { store.setConnection('offline'); scheduleRetry(); return; }   // the online event tries at once
  store.setConnection(everConnected ? 'reconnecting' : 'connecting');

  // Arm liveBuffer before c.start() so events that arrive with the handshake response are captured too.
  // Request GET /api/bootstrap after c.start() registers the hub session (wire-contract.md), so no broadcast occurs before registration.
  const c = connection;
  const captured = [];
  liveBuffer = captured;
  const clearBuffer = () => { if (liveBuffer === captured) liveBuffer = null; };
  try { await c.start(); }
  catch (e) {
    clearBuffer();
    if (superseded() || c !== connection) return;
    if (/401|Unauthorized/.test(String(e?.message ?? e))) { signedOut(); return; }   // the cookie is dead: the login page, not a loop (AU-21)
    // The direct socket did not open: a dead cookie shows as a plain socket error here, and so does a proxy that
    // blocks WebSockets. The negotiated connection tells the two apart (a 401 above) or finds another transport.
    if (!negotiate) { negotiate = true; connection = build(); connect(); return; }
    // Both attempts failed: the server or network is down, which says nothing about the transport.
    // Reset the flag so the next retry goes direct again instead of paying negotiate on every later reconnect (E10).
    negotiate = false; connection = build();
    if (!everConnected) settleFirst();   // the first try failed: whoever waits for the first sync goes on without it
    store.setConnectionFailed(true);   // the catching-up pill stops spinning (TL-39)
    store.setConnection(navigator.onLine ? (everConnected ? 'reconnecting' : 'connecting') : 'offline'); scheduleRetry(); return;
  }
  if (superseded() || c !== connection) { clearBuffer(); return; }
  const wasReconnect = everConnected;
  everConnected = true;
  attempts = 0;
  const connectedAt = Date.now();
  lastAliveAt = connectedAt;
  lastBeatAt = connectedAt;
  needsVerify = false;
  store.setConnection('connected');
  store.setConnectionFailed(false);
  if (!wasReconnect) performance.mark('socket');   // the boot report (AD-41): the first connect of the load
  retryFailedImages();   // emoji pictures that the CDN did not deliver while the network was poor (MR-15)

  // Start GET /api/bootstrap and connectedHooks in parallel once the hub session is registered.
  const bootstrapPromise = fetchBootstrap();
  const hooks = Promise.allSettled([...connectedHooks].map(fn => fn()));
  const bootstrap = await bootstrapPromise;
  if (superseded()) { clearBuffer(); return; }
  clearBuffer();
  if (bootstrap.status === 'fulfilled') {
    if (bootstrap.value.user) {
      const doc = mergeLiveEvents(bootstrap.value, captured);
      store.applyBootstrap(doc);
      saveBootstrap({ ...doc, emojiImages: store.state.emojiImages });   // the answer left the rules out when they matched (bootstrapUrl); the stored copy needs them
      beacon(doc.config);
      if (!wasReconnect && !performance.getEntriesByName('bootstrap', 'mark').length) performance.mark('bootstrap');   // the server's bootstrap of this load (AD-41); a first load marked it in main.js
    }
    else { signedOut(); return; }   // the cookie died while we were away; signedOut() settles firstSync
  }
  await hooks;
  if (superseded()) return;   // the newest run settles the first sync and reports its own reconnect wait
  if (!firstDone) settleFirst();   // not `!wasReconnect`: the first run may have been superseded after it connected
  // Back in sync: the room is re-opened and the bootstrap applied. A reconnect nobody watched is nobody's wait.
  if (wasReconnect && lostAt && document.visibilityState === 'visible') report('reconnect', performance.now() - lostAt);
  lostAt = 0;
}

function onClose(c) {
  if (c !== connection || stopped) return;   // a connection that restart() replaced: its late close is not ours
  const wasProbing = probing;
  probes++;
  probing = false;
  needsVerify = false;
  lastAliveAt = 0;
  lastBeatAt = 0;
  noteLost();
  store.setConnection(navigator.onLine ? 'reconnecting' : 'offline');
  // A dead socket discovered during a visibility probe reconnects at once instead of waiting 1 s for scheduleRetry.
  if (wasProbing && document.visibilityState === 'visible' && navigator.onLine) { attempts = 0; connect(); }
  else scheduleRetry();
}

// The reconnect wait (AD-26) starts when the person could notice the loss. After a short sleep the socket may be
// dead, and the client learns it only when its first call fails, up to SignalR's 30 s server timeout (a long sleep
// is handled at once, see the visibility handler): a loss noticed within 35 s of the tab's return counts from the
// return. The visibility handler restarts a wait noticed while hidden.
function noteLost() {
  if (lostAt) return;
  const now = performance.now();
  lostAt = visibleAt && now - visibleAt < 35_000 ? visibleAt : now;
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  attempts++;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts - 1, 5));   // 1, 2, 4, 8, 16, 30, 30 ... seconds
  retryTimer = setTimeout(() => connect(), delay);
}

// DNS forces the request over IPv4, so the server learns the v4 address of a client that connected over v6.
// no-cors: the request only has to arrive. The nonce is single-use and bound to this connection; the hub mints
// it, because a client that skipped the negotiate step does not know its connection id.
async function beacon(config) {
  if (!config?.beaconUrl) return;
  const nonce = await invoke('beaconNonce');
  if (typeof nonce !== 'string') return;   // no session for this connection, or a refusal
  try { fetch(`${config.beaconUrl.replace(/\/+$/, '')}/api/ipv4-beacon?n=${encodeURIComponent(nonce)}`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {}); }
  catch { /* best effort */ }
}

export function reconnectNow() {
  if (connection.state === signalR.HubConnectionState.Disconnected) { attempts = 0; connect(); }
}

addEventListener('online', reconnectNow);
// The browser knows before SignalR does: an open WebSocket stays open until the 30 s server timeout.
// Closing it now shows the grey ring at once (SH-17) and lets the retry loop wait for `online`.
addEventListener('offline', () => {
  if (stopped) return;
  probes++;
  probing = false;
  noteLost();
  store.setConnection('offline');
  if (connection.state !== signalR.HubConnectionState.Disconnected) connection.stop().catch(() => {});
});

// Check a background socket with a fast heartbeat instead of dropping live desktop sockets blindly.
// Fall back to restart() when the heartbeat fails or exceeds the short probe window.
function probeConnection() {
  const c = connection;
  const p = ++probes;
  probing = true;
  const timeoutMs = Math.min(4000, Math.max(1500, (lastVisibleRttMs ?? 500) * 4));
  let timer = 0;
  const finish = alive => {
    clearTimeout(timer);
    if (p !== probes) return;
    probing = false;
    if (alive) { needsVerify = false; return; }
    if (stopped || c !== connection) return;
    if (document.visibilityState === 'visible') restart();
    else needsVerify = true;
  };
  timer = setTimeout(() => finish(false), timeoutMs);
  beat().then(ok => finish(ok));
}

// One visibility handler coordinates reconnect checks and heartbeats so return sends at most one beat (PR-13, NT-07).
document.addEventListener('visibilitychange', () => {
  const now = Date.now();
  if (document.visibilityState !== 'visible') {
    hiddenAt = now;
    lastTickAt = now;
    hiddenMaxGapMs = 0;
    // If the user leaves before a probe settles, verify again on the next return instead of reconnecting while hidden.
    if (probing) { probes++; probing = false; needsVerify = true; }
    beat();
    return;
  }
  visibleAt = performance.now();
  lastInputAt = now;   // return to the tab counts as input (PR-13)
  if (lostAt) lostAt = visibleAt;   // a loss noticed while hidden: the wait starts now (AD-26)
  const wasHiddenAt = hiddenAt;
  const maxGap = wasHiddenAt > 0 && lastTickAt > 0 ? Math.max(hiddenMaxGapMs, now - lastTickAt) : 0;
  const longBackground = (wasHiddenAt > 0 && now - wasHiddenAt > SERVER_TIMEOUT_MS) || needsVerify;
  hiddenAt = 0;
  hiddenMaxGapMs = 0;
  lastTickAt = now;
  if (longBackground && !stopped && connection.state !== signalR.HubConnectionState.Disconnected) {
    // Awake desktop tabs either tick without a 25 s gap or finish a hidden beat at least 10 s after hide.
    // Frozen phone apps miss both checks, so hub.js skips the probe wait and restarts at once.
    const recentBeat = lastAliveAt > 0 && now - lastAliveAt < ALIVE_WINDOW_MS;
    const stayedAwake = recentBeat && (wasHiddenAt === 0 || maxGap < FREEZE_GAP_MS || lastAliveAt >= wasHiddenAt + 10_000);
    if (navigator.onLine && connection.state === signalR.HubConnectionState.Connected && stayedAwake) {
      probeConnection();
    } else {
      restart();
    }
    return;
  }
  reconnectNow();
  beat();
});

// The connect at once, without the 30 s timeout and without the 1 s retry delay, on a fresh connection object. Not
// stop() on the old one first: stop() clears the old connection's own timeout and then waits for a close handshake
// that a socket nobody answers never completes, up to the browser's closing timeout (measured: 3 s more, not less).
// The old connection closes in the background, and onClose ignores it. Not the exported stop() either: that one is
// the sign-out and blocks every later connect.
function restart() {
  if (stopped) return;
  probes++;
  probing = false;
  needsVerify = false;
  lastAliveAt = 0;
  lastBeatAt = 0;
  clearTimeout(retryTimer);
  noteLost();   // the reconnect wait counts from this return (AD-26)
  const old = connection;
  connection = build();
  old.stop().catch(() => {});
  attempts = 0;
  connect();
}

// The server said signedOut: stop, then tell the page.
function signedOut() {
  if (stopped) return;
  stop();
  signedOutHandler();
}

// The page signs out: stop only. The page already knows.
export function stop() {
  stopped = true;
  runs++;   // a run of connect() that waits now must not go on, not even after resume()
  probes++;
  probing = false;
  needsVerify = false;
  lastAliveAt = 0;
  lastBeatAt = 0;
  lastTickAt = 0;
  hiddenMaxGapMs = 0;
  liveBuffer = null;
  clearTimeout(retryTimer);
  if (!firstDone) settleFirst();
  store.setConnection('signedOut');
  connection.stop().catch(() => {});
}

// A new sign-in on the same page: the loop may run again.
export function resume() {
  stopped = false;
  everConnected = false;
  attempts = 0;
  lastAliveAt = 0;
  lastBeatAt = 0;
  lastTickAt = 0;
  hiddenMaxGapMs = 0;
  needsVerify = false;
}

// ---- calls ----

export const connected = () => connection.state === signalR.HubConnectionState.Connected;

// A refusal comes back as { error }; a success as the method's result or null (wire contract, conventions).
export async function invoke(method, ...args) {
  if (!connected()) return { error: 'Needs a connection' };
  try { return await connection.invoke(method, ...args); }
  catch (e) {
    console.warn(method, e);
    // A connection that closed under the call is no refusal: the caller treats it as no connection, and the connected
    // hook runs the call again. The chat page would otherwise read it as an unknown room and leave for the lobby.
    if (/connection being closed|'Connected' State/i.test(String(e?.message ?? e))) return { error: 'Needs a connection' };
    return { error: 'Something went wrong' };
  }
}

// Fire and forget, for typing, markRead, leave and reportLoad. Silently dropped without a connection.
// The emoji uses do not go this way: recent-emoji.js needs the result, so it calls invoke('emojisUsed').
export function send(method, ...args) {
  if (connected()) connection.send(method, ...args).catch(() => {});
}

// ---- the heartbeat (PR-10, PR-13, AD-25, AD-26) ----
// Every 10 s while visible, every 60 s while hidden. Carries the idle time, the last round trip, and the waits
// the client measured since the last beat: send, open, older, start, reconnect, jump (AD-26).

let lastInputAt = Date.now();
let lastRttMs = null;
let lastVisibleRttMs = null;   // survives hidden heartbeats so probe timeouts still match a slow link's real RTT
let samples = [];

// Exposes the latest visible heartbeat round-trip time in ms for upload speed estimation (network.js).
export const lastRtt = () => lastRttMs;

// A wait the person felt, by name, for the admin's latency table (AD-26). Capped: the beat does not run without
// a connection, and a tab offline for an hour must not queue an hour of samples.
export function report(name, ms) {
  if (samples.length >= 50) samples.shift();
  samples.push({ name, ms: Math.round(ms) });
}

// The boot report (AD-41): the phases of this page load in ms from the navigation start, and what the network did.
// The marks: scripts and bootstrap in main.js, socket above, paint and rows in the chat page, which sends the report
// once, when the server's rows of the first conversation are on screen. Same-origin files only: a cross-origin file
// without Timing-Allow-Origin reports transferSize 0 and would count as cached. The page itself counts as a file.
// A hidden tab still measures (Navigation Timing is not throttled) and says so, so the admin can set it aside.
let hiddenDuringLoad = document.visibilityState !== 'visible';
document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') hiddenDuringLoad = true; });

// Read ?v= from scriptURL when an older worker does not answer LOAD_STATS.
function workerStamp(sw) {
  const url = sw?.scriptURL;
  if (!url) return null;
  try { return new URL(url).searchParams.get('v') || 'unstamped'; }
  catch { return 'unstamped'; }
}

function queryWorker(sw, timeoutMs = 500) {
  if (!sw) return Promise.resolve(null);
  return new Promise(resolve => {
    const ch = new MessageChannel();
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ch.port1.onmessage = null;
      ch.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    ch.port1.onmessage = e => finish(e.data && typeof e.data === 'object' ? e.data : null);
    try { sw.postMessage({ type: 'LOAD_STATS' }, [ch.port2]); }
    catch { finish(null); }
  });
}

// Save the boot controller before main.js registers a newer worker. Query it now so a mid-boot
// clients.claim() does not drop its build stamp or early network misses (AD-41).
const bootController = navigator.serviceWorker?.controller ?? null;
const earlySwStats = bootController ? queryWorker(bootController, 1500) : null;

async function collectSwStats() {
  if (!bootController) return null;
  const early = await earlySwStats;
  const current = navigator.serviceWorker?.controller ?? null;
  if (current === bootController) {
    // Skip a retry only for a legacy ?v= worker that already timed out at boot.
    if (!early && workerStamp(bootController) !== 'unstamped') return null;
    return (await queryWorker(bootController, 1000)) ?? early;
  }
  const late = current ? await queryWorker(current, 1000) : null;
  if (!early && !late) return null;
  return {
    build: early?.build ?? workerStamp(bootController),
    protocol: early?.protocol || late?.protocol || null,
    fetches: [...(early?.fetches ?? []), ...(late?.fetches ?? [])],
  };
}

export async function reportLoad() {
  await firstSettled;   // the server's bootstrap may land a moment after the rows: the report carries both
  const phase = name => { const [m] = performance.getEntriesByName(name, 'mark'); return m ? Math.round(m.startTime) : null; };
  const [nav] = performance.getEntriesByType('navigation');
  const files = performance.getEntriesByType('resource').filter(r => r.name.startsWith(location.origin));
  if (nav) files.push(nav);

  // Read files before the worker query so every entry already has its SW fetch record.
  const sw = await collectSwStats();
  const swByUrl = new Map();
  for (const f of sw?.fetches ?? []) {
    if (typeof f?.url !== 'string' || !f.url.startsWith(location.origin)) continue;
    const key = f.url.split('#')[0];
    let list = swByUrl.get(key);
    if (!list) swByUrl.set(key, list = []);
    list.push(f);
  }
  let cached = 0, bytes = 0;
  for (const r of files) {
    const f = swByUrl.get(r.name.split('#')[0])?.shift();
    if (f) {
      if (f.transferSize === 0) cached++;
      else bytes += f.transferSize ?? (r.transferSize || f.cl || r.encodedBodySize || 0);
    } else {
      if (r.transferSize === 0) cached++;
      else bytes += r.transferSize || 0;
    }
  }

  send('reportLoad', {
    html: nav ? Math.round(nav.responseEnd) : null,
    scripts: phase('scripts'), bootstrap: phase('bootstrap'), paint: phase('paint'), socket: phase('socket'), rows: phase('rows'),
    protocol: nav?.nextHopProtocol || sw?.protocol || files.find(r => r.nextHopProtocol)?.nextHopProtocol || null,
    requests: files.length,
    cached,
    bytes: Math.round(bytes),
    hidden: hiddenDuringLoad,
    build: document.documentElement.dataset.build ?? null,   // the build this page runs: a device left behind after a deploy shows here
    worker: sw?.build ?? workerStamp(bootController),
  });
}

const idleSeconds = () => Math.round((Date.now() - lastInputAt) / 1000);

async function beat() {
  if (!connected()) return false;
  const c = connection;
  const visible = document.visibilityState === 'visible';
  const batch = samples; samples = [];
  const started = performance.now();
  lastBeatAt = Date.now();
  try {
    await c.invoke('heartbeat', visible, idleSeconds(), lastRttMs, batch.length ? batch : null);
    if (c !== connection) return false;
    lastAliveAt = Date.now();
    // A hidden tab's timers are throttled, so its round trip measures the throttle, not the wire: no sample.
    const rtt = visible ? Math.round(performance.now() - started) : null;
    lastRttMs = rtt;
    if (rtt !== null) lastVisibleRttMs = rtt;
    return true;
  } catch {
    if (c === connection) lastBeatAt = 0;
    // Keep unsent latency samples if the socket died before the heartbeat left.
    if (batch.length && samples.length < 50) samples.unshift(...batch.slice(0, 50 - samples.length));
    return false;
  }
}

setInterval(() => {
  const now = Date.now();
  if (hiddenAt > 0 && lastTickAt > 0) hiddenMaxGapMs = Math.max(hiddenMaxGapMs, now - lastTickAt);
  lastTickAt = now;
  // Check wall-clock elapsed time so 1-minute throttled background wake-ups still send a beat every minute.
  if (document.visibilityState === 'visible' || now - lastBeatAt >= HIDDEN_BEAT_MS) beat();
}, 10_000);

// Input ends an idle away at once (PR-13): a beat goes out when input follows a long pause, instead of
// waiting for the next tick.
function noteInput() {
  const wasIdle = Date.now() - lastInputAt > 60_000;
  lastInputAt = Date.now();
  if (wasIdle) beat();
}
for (const type of ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel']) document.addEventListener(type, noteInput, { capture: true, passive: true });

// The person is looking at the open conversation (NT-07): the page is visible, the account is not away (chosen or
// automatic, PR-24), and this device saw input within five minutes (PR-10). The server learns of this device's
// idle time with the next heartbeat only, and a device nobody touches must not read for the person.
export const looking = () => !!store.state.open?.channelId && document.visibilityState === 'visible' && !store.isAway() && idleSeconds() < 300;
