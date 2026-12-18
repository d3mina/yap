// Start-up (client.md, "Start-up"): the stored bootstrap, or the fetched one on a first load, then the router, the
// frame and the page; the hub connects at once and requests the bootstrap. The pages inside the frame share one
// mounted frame (SH-01). The rule IDs in the comments of the client, such as SH-01, are defined in docs/spec; the
// prefix table is in docs/spec/README.md.

import { state, on, applyBootstrap, applyAnonymous, lobby } from './store.js';
import { registerWorker, isBehindServer, isReloading, isNewWorkerReady, reloadForNewBuild } from './update.js';
import { api, onSignedOut } from './api.js';
import * as hub from './hub.js';
import * as router from './router.js';
import * as frame from './ui/frame.js';
import * as overlays from './ui/overlays.js';
import * as session from './session.js';
import * as text from './render/text.js';
import * as time from './render/time.js';
import { clone } from './render/dom.js';
import './sender.js';   // the outbox listens to the hub
import './notify.js';   // the sound, the title and the badge listen to the store
import { syncScene } from './scene.js';
import * as snapshot from './offline/snapshot.js';
import { prefetchPendingEmojis, restorePendingEmojis } from './recent-emoji.js';

performance.mark('scripts');   // the boot report's second phase (AD-41): every static module above has loaded and run when this line runs
// The browser keeps the timing of 250 loaded files by default, and the shell alone is sixty: the Settings debug card
// reads the emoji images' timings of this page load (settings-debug.js), so the buffer is widened before they load.
performance.setResourceTimingBufferSize(1000);

// The installed app launches at /pwa-launch?lt=<token>, the server's hand-off that signs the app in on its first
// launch (OF-03). The worker answers that navigation with the stored shell, so the launch paints with no round
// trip; this page does the hand-off itself when it is signed out (start, below), and the address becomes '/'.
const launchToken = location.pathname === '/pwa-launch' ? new URLSearchParams(location.search).get('lt') : null;
if (location.pathname === '/pwa-launch') history.replaceState(null, '', '/' + location.hash);

const app = document.getElementById('app');
const framed = new Set(['chat', 'settings', 'channel-settings', 'message-link']);
const anonymous = new Set(['login', 'verify', 'invite']);
const anonymousOnly = new Set(['login', 'verify']);   // the link page answers a signed-in viewer too (AU-10, AU-17)
const pages = {
  chat: () => import('./pages/chat.js'),
  login: () => import('./pages/login.js'),
  verify: () => import('./pages/verify.js'),
  invite: () => import('./pages/invite.js'),
  'channel-settings': () => import('./pages/channel-settings.js'),
  settings: () => import('./pages/settings.js'),
  admin: () => import('./pages/admin.js'),
  'message-link': () => import('./pages/message-link.js'),
};

let unmountPage = () => {};
let standalone = false;   // the current page is outside the frame

// The shell loads with the document; a page loads the first time the route opens. Between the two the server may
// have moved to a new build, and the page would then bring new code into an old shell: on 2026-10-18 a new
// composer recorded a voice message that the old sender in memory did not know, and it went up as a video.
// So while the server runs a newer build (SH-20's notice), a page this document has not loaded yet opens as a
// fresh load of the new build instead (SH-50). Pages already loaded keep running, as SH-20 asks. One fresh load
// per build and tab: the stamp comes only from the server's answer (start(), OF-04), and the fresh load goes through
// '/', which the worker passes to the server, so it normally lands on the new build. The breaker stays for any fresh
// load that still ends on an older page (a cache between the device and the server): without it that page would
// reload in a loop, which is worse than a mixed build.
const loadedPages = new Set();
let routeSeq = 0;
function needsFreshLoad(page) {
  // Check isBehindServer() as well as updateAvailable so unopened pages do not mix builds during prepareUpdate().
  if (!(state.updateAvailable || isBehindServer()) || loadedPages.has(page)) return null;
  // While offline, skip the fresh load unless the new service worker is active.
  if (!navigator.onLine && !isNewWorkerReady()) return null;
  const stamp = state.config?.buildStamp ?? '';
  try {
    if (sessionStorage.getItem('yap.freshLoadFor') === stamp) return null;
    sessionStorage.setItem('yap.freshLoadFor', stamp);
  } catch { return null; }   // no storage, no loop breaker: the mix is the lesser risk
  return stamp;
}

// A 401 or the server's signedOut: the cookie died while this device was signed in, so the login page says so (AU-21).
onSignedOut(() => session.signedOut({ elsewhere: true }));
hub.onSignedOut(() => session.signedOut({ elsewhere: true }));

// The account's look, applied on every bootstrap and `me` message (ST-08, ST-10), and cached for the next
// start so the inline script in index.html paints it before the first frame.
on('user', () => {
  const u = state.user;
  if (!u) return;
  const root = document.documentElement;
  root.dataset.theme = u.theme || 'discord-dark';
  root.style.fontSize = u.fontSize ? `${u.fontSize}px` : '';
  try { localStorage.setItem('yap.theme', root.dataset.theme); localStorage.setItem('yap.fontSize', String(u.fontSize ?? '')); } catch { /* private mode */ }
  window.syncThemeColorMeta?.();
  syncScene();   // the place for the Tea House sun, once per device and zone
  time.usePreferences(u);
});

on('emojiImages', () => text.useImages(state.emojiImages));   // registered before start(): the rules are in place when the stored copy paints

// The new-version strip and the fresh load of a new build live in update.js (SH-20, OF-18).

// Keep the notification tap listener ready at boot so startup taps still route (NT-28).
// Service worker registration runs after boot finishes so install fetches do not delay bootstrap.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    if (e.data?.type === 'NOTIFICATION_CLICK' && typeof e.data.url === 'string') router.navigate(e.data.url);   // NT-28
  });
  navigator.serviceWorker.addEventListener('controllerchange', warmRenderedAvatars);
}

// Seed AVATAR_CACHE with avatars already on screen and the signed-in user's own avatar after the worker
// takes control, so an immediate offline reload after first install still shows them.
function warmRenderedAvatars() {
  if (!navigator.onLine || !state.user || !navigator.serviceWorker?.controller) return;
  const urls = new Set();
  const add = raw => {
    if (!raw || urls.size >= 50) return;
    try {
      const u = new URL(raw, location.origin);
      if (u.origin === location.origin && u.pathname.startsWith('/uploads/profiles/')) urls.add(u.href);
    } catch { /* ignore invalid URL */ }
  };
  add(state.user.avatarUrl);
  for (const img of document.querySelectorAll('img.avatar-image[src]')) add(img.getAttribute('src'));
  if (urls.size) navigator.serviceWorker.controller.postMessage({ type: 'CACHE_AVATARS', urls: [...urls] });
}

router.onRoute(async route => {
  const seq = ++routeSeq;
  overlays.closeAll();
  if (!state.user && !anonymous.has(route.page)) {
    if (route.page !== 'not-found') session.rememberReturnTo(route.path);   // the link opens after the sign-in (SH-42)
    router.navigate('/login', { replace: true });
    return;
  }
  if (state.user && anonymousOnly.has(route.page)) { router.navigate('/', { replace: true }); return; }

  // Keep the active page mounted during a reload wait, and block new route loads.
  if (isReloading()) return;
  const loader = pages[route.page];
  const freshStamp = loader ? needsFreshLoad(route.page) : null;
  if (freshStamp !== null) {
    const started = await reloadForNewBuild();
    if (started) return;
    // Offline without an active new worker: clear the loop breaker and continue mounting the requested page.
    try { if (sessionStorage.getItem('yap.freshLoadFor') === freshStamp) sessionStorage.removeItem('yap.freshLoadFor'); } catch { /* private mode */ }
    if (seq !== routeSeq || isReloading()) return;
  }

  unmountPage(); unmountPage = () => {};
  let root;
  if (framed.has(route.page)) {
    if (standalone) { app.replaceChildren(); standalone = false; }
    root = frame.mount(app);
  } else {
    frame.unmount();
    standalone = true;
    root = app;
  }
  if (!loader) {
    frame.setTitle('page', { text: 'Not Found' });
    root.replaceChildren(clone('t-not-found'));
    document.title = 'Not Found';
    return;
  }
  const page = await loader();
  if (seq !== routeSeq || isReloading()) return;
  loadedPages.add(route.page);
  performance.mark('page-mount');   // the chat page counts the app start only when it is the first page (AD-26)
  try { unmountPage = page.mount(root, route) ?? (() => {}); }
  catch (e) { console.error('page failed', e); showPageError(root, route); }
});

// SH-41: the conversation column shows the error; the header and the sidebar stay. Drafts and the outbox are untouched.
function showPageError(root, route) {
  const screen = clone('t-error');
  screen.querySelector('.error-detail').textContent = '';
  screen.querySelector('.error-retry-button').addEventListener('click', () => router.navigate(route.path, { replace: true }));
  screen.querySelector('.error-reload-button').addEventListener('click', () => location.reload());
  root.replaceChildren(screen);
}

// The stored bootstrap paints the frame and the conversation before any network answer (TL-02, OF-06), and the hub
// connects at once; its bootstrap request then replaces the stored copy, so a load with a stored copy makes one
// bootstrap request, not two. Without a stored copy (a first load, or after a sign-out) the fetch comes first: the
// page has nothing to paint with, and the answer decides between the frame and the login page.
async function start() {
  // Start independent IndexedDB reads and chat module evaluation in parallel before the first await (C1-52).
  const peek = router.peekRoute();
  const bootstrapRead = snapshot.loadBootstrap();
  const draftsRead = snapshot.loadDrafts();
  const pendingEmojiRead = prefetchPendingEmojis();
  if (peek.page === 'chat') pages.chat().catch(() => {});
  const earlyTailKey = peek.page === 'chat' ? (peek.dmUser ? `dm:${peek.dmUser}` : peek.roomId ?? null) : null;
  if (earlyTailKey) snapshot.prefetchTail(earlyTailKey);

  let doc = await bootstrapRead;
  // The stored copy's build stamp is the server's build at this device's last connection, not the server's build
  // now. Only the server's answer may say that a new build exists (update.js, SH-20). After a deploy, a start
  // through '/' gets the new page from the server while the stored copy still names the old build: with the stamp
  // the page showed the strip and loaded itself a second time (OF-04, reproduced 2026-11-07). Without a stamp,
  // update.js waits for the hub's bootstrap.
  if (doc?.config) doc = { ...doc, config: { ...doc.config, buildStamp: undefined } };
  if (!doc) {
    doc = await fetchBootstrap();
    if (!doc?.user && launchToken) { await handoff(launchToken); doc = await fetchBootstrap(); }   // the first launch of the installed app (OF-03)
    if (doc?.user) { performance.mark('bootstrap'); snapshot.saveBootstrap(doc); }   // AD-41: the server's answer; with a stored copy hub.js marks it
  }
  if (doc?.user) {
    applyBootstrap(doc);
    // Lobby id comes from doc.rooms; start its tail read now so it overlaps with drafts and frame mount.
    if (!earlyTailKey && peek.page === 'chat' && peek.lobby) snapshot.prefetchTail(lobby()?.id);
    hub.connect();
    // Wait until the first sync finishes so worker install fetches do not delay bootstrap or openRoom.
    hub.firstSync().then(registerWorker).then(warmRenderedAvatars);
    // Written without a store function, the one such write in the client: no page is mounted yet, and changed('drafts')
    // would only make snapshot.js store the same drafts again. Guard with state.user in case hub.connect() signed out
    // while the reads ran.
    const [, drafts] = await Promise.all([restorePendingEmojis(pendingEmojiRead), draftsRead]);
    if (state.user) state.drafts = drafts;
  } else {
    if (doc) applyAnonymous(doc);                            // the login texts, without an account
    snapshot.clearAll();                                     // nothing of a previous account stays for the next one (GEN-05)
  }
  document.getElementById('start-loading')?.remove();   // the first page paints next: the spinner of a start with nothing stored goes (SH-51). Optional: an old page under a new script (SH-50) has no spinner
  router.start();
  if (!doc?.user) registerWorker();
}

// The server's answer, or null when it cannot be had; start() has read the stored copy before it gets here.
async function fetchBootstrap() {
  try { return await api.get('/api/bootstrap'); }
  catch { return null; }
}

// The server's /pwa-launch plants the cookie and redirects. 'manual' keeps the fetch from following the redirect
// into a second page load; the browser stores the cookie of the redirect answer all the same.
const handoff = token => fetch(`/pwa-launch?lt=${encodeURIComponent(token)}`, { redirect: 'manual', credentials: 'same-origin' }).catch(() => {});

start().catch(e => { console.error('Yap could not start', e); document.getElementById('start-loading')?.remove(); document.getElementById('start-error').classList.add('show'); });   // SH-41
