// The service worker: the shell from the device, the emoji, media, and avatar caches, push and notification taps
// (offline.md, offline-design-notes.md). It never serves the API from a cache and never reloads a page.
//
// The server writes this file out with the build stamp, the list of shell files and the client routes
// (ShellEndpoints, ShellAssets): a new build is a new worker, which precaches the new shell into its own cache and
// deletes the old ones at activate. The shell and its files are cache-first (OF-18): a page runs the build its
// worker installed, with no round trip before the paint, and the new-version strip asks for a reload when the server
// has a newer build (SH-20). Every shell file uses a per-file content hash (?v=). The install handler copies
// unchanged entries from prior shell caches and fetches only changed files. Emoji images, versioned profile pictures,
// and content-addressed media are cache-first too: their URLs never change meaning. The browser fetches this file on
// registration and installs it when a byte changes.

const BUILD = '{{build}}';
const SHELL_CACHE = `yap-shell-${BUILD}`;
// One emoji cache, cache-first, for every emoji image: the rows', the names', the reactions' and the picker's grid.
// The emoji set bounds it (a few thousand small files), it is never pruned, and it is what lets the picker work
// without a network. One URL, one cache, one path: a cache of its own for the picker, and the picker bypassing the
// worker, both gave a picked emoji a path of its own, and the row drew an empty box until the CDN answered
// (performance-notes.md, "Media"). The caches of earlier builds (yap-emoji-v1, yap-emoji-picker-v1) go at activate.
const EMOJI_CACHE = 'yap-emoji-v2';
const MEDIA_CACHE = 'yap-media-v1';
// Keep profile pictures in their own small cache so cold opens on WebKit do not open the large media cache
// just to paint avatars, and so version pruning scans only avatar keys.
const AVATAR_CACHE = 'yap-avatars-v1';

// Widen and auto-clear the resource timing buffer so install precaching (~80 files) does not drop page fetch entries.
self.performance?.setResourceTimingBufferSize?.(1000);
if (self.performance?.clearResourceTimings) {
    self.performance.onresourcetimingbufferfull = () => self.performance.clearResourceTimings();
}

// The server generates SHELL_URLS from wwwroot at startup. /login stores the HTML shell because it never redirects.
const SHELL_URLS = {{shell}};
// PLAIN_URLS lists plain assets (font, icons, audio) under hashed keys so deploys reuse unchanged files and invalidate changed files.
const PLAIN_URLS = {{plain}};
const SHELL_SET = new Set([...SHELL_URLS, ...PLAIN_URLS]);
// Client routes and the installed app launch URL. Auth routes always ask the server first because the server logs
// visits (AD-20). Plain '/' uses the cached shell when signed in (C3-02) and asks the server when signed out
// (welcome page, AD-36) or when a query string such as ?fresh=1 forces a server load (update.js reloadForNewBuild).
const ROUTES = new RegExp('^(?:{{routes}}|/pwa-launch)$');
const SERVER_FIRST = /^\/(?:login|verify\/[^/]+|invite\/[^/]+)$/;   // update.js has a copy for reloadForNewBuild; keep the two the same
const EMOJI_HOSTS = ['cdn.jsdelivr.net'];
const EMOJI_PATHS = ['/emoji-fallback/', '/emoji-packs/', '/custom-emojis/'];
const MEDIA_PATHS = ['/uploads/', '/gif-cache/', '/media-cache/'];
const ORIGIN_PREFIX = `${self.location.origin}/`;

// Track network fetches per client window so Admin Diagnostics reports real cache hits and wire bytes (AD-41).
const CLIENT_FETCH_MAX_CLIENTS = 20;
const CLIENT_FETCH_MAX_ENTRIES = 500;
const clientFetches = new Map();   // clientId -> Array<{ url, at, cl, nav }>

self.addEventListener('install', event => {
    event.waitUntil(precache());
    self.skipWaiting();
});

async function precache() {
    // Read cache names before opening SHELL_CACHE so coldInstall stays accurate.
    const existingNames = await caches.keys();
    const coldInstall = !existingNames.some(n => n.startsWith('yap-shell-'));
    // Open only prior shell caches. Global caches.match opens yap-emoji-v2 and yap-media-v1, which stalls WebKit.
    const prevCaches = await Promise.all(
        existingNames.filter(n => n.startsWith('yap-shell-') && n !== SHELL_CACHE).map(n => caches.open(n)));
    const cache = await open(SHELL_CACHE);

    async function cacheLogin() {
        // Always fetch /login fresh because it carries the new data-build stamp.
        const res = await fetch('/login', { cache: 'no-cache' });
        if (res.status !== 200 || res.type === 'opaque') throw new Error(`precache /login: ${res.status}`);
        await cache.put('/login', res);
    }

    async function cacheAsset(url, isPlain) {
        const current = await cache.match(url);
        if (current && current.status === 200 && current.type !== 'opaque') return;

        for (const prev of prevCaches) {
            try {
                const hit = await prev.match(url);
                if (hit && hit.status === 200 && hit.type !== 'opaque') {
                    await cache.put(url, hit);
                    return;
                }
            } catch { /* fall back to the next cache or a network fetch */ }
        }

        // On a cold install, fetch the immutable font bare to hit HTTP cache instead of downloading 344 KB twice.
        // Keep hashed URLs for non-font plain assets so a bare HTTP cache entry cannot bind stale bytes to a new hash.
        const fetchUrl = isPlain && coldInstall && url.startsWith('/fonts/') ? url.split('?')[0] : url;
        const res = await fetch(fetchUrl);
        // Reject the install if any fetch fails so activate never deletes a working offline shell.
        if (res.status !== 200 || res.type === 'opaque') throw new Error(`precache ${url}: ${res.status}`);
        await cache.put(url, res);
    }

    // Settle all fetches before throwing so completed writes persist in SHELL_CACHE for a later retry.
    const outcomes = await Promise.allSettled([
        cacheLogin(),
        ...SHELL_URLS.filter(u => u !== '/login').map(u => cacheAsset(u, false)),
        ...PLAIN_URLS.map(u => cacheAsset(u, true)),
    ]);
    const failed = outcomes.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
}

self.addEventListener('activate', event => {
    event.waitUntil(caches.keys()
        .then(names => Promise.all(names.filter(n => ![SHELL_CACHE, EMOJI_CACHE, MEDIA_CACHE, AVATAR_CACHE].includes(n)).map(n => caches.delete(n))))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
        // The emoji's CDN also serves the admin's chart script and the install guide (admin.js, pwa.js): script and
        // link tags with an integrity hash, which the browser checks on the answer it gets from here, cached or
        // not. Only images are remembered in the worker's memory.
        if (EMOJI_HOSTS.includes(url.host)) {
            event.respondWith(request.destination === 'image' ? rememberedFirst(request) : cacheFirst(request, EMOJI_CACHE));
        }
        return;
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/hub')) return;   // live data, never cached

    // A navigation to a client route: the stored shell, whatever the path. The installed app launches at
    // /pwa-launch: the shell answers it too, and the page finishes the sign-in hand-off itself (main.js). Any
    // other navigation (an upload opened in a new tab, an unknown path) goes to the server.
    if (request.mode === 'navigate') {
        const navClientId = event.resultingClientId || event.clientId;
        if (SERVER_FIRST.test(url.pathname) || (url.pathname === '/' && url.search)) {
            event.respondWith(trackedFetch(navClientId, request, true).catch(() => shell()));
        } else if (url.pathname === '/') {
            event.respondWith(rootNavigation(request, navClientId));
        } else if (ROUTES.test(url.pathname)) {
            event.respondWith(shell(request, navClientId));
        }
        return;
    }
    if (isShellAsset(url.pathname)) { event.respondWith(cacheFirst(request, SHELL_CACHE, event.clientId)); return; }
    if (EMOJI_PATHS.some(p => url.pathname.startsWith(p))) { event.respondWith(rememberedFirst(request, event.clientId)); return; }
    // Profile pictures carry ?v=<upload ms> on each upload (ImageService). Serve them cache-first from
    // AVATAR_CACHE with worker memory reuse, and delete older versions for the same user file on a miss.
    if (url.pathname.startsWith('/uploads/profiles/') && !request.headers.has('range')) {
        event.respondWith(avatarFirst(request, event.clientId, p => event.waitUntil(p)));
        return;
    }
    // Content-addressed media; range requests cannot be served from the Cache API.
    if (MEDIA_PATHS.some(p => url.pathname.startsWith(p)) && !request.headers.has('range')) {
        event.respondWith(cacheFirst(request, MEDIA_CACHE, event.clientId));
    }
});

// Answer build, load-stats, cache-clear, avatar-warmup, and activation messages from client pages.
self.addEventListener('message', event => {
    const type = event.data?.type;
    if (type === 'GET_BUILD') event.ports?.[0]?.postMessage(BUILD);
    else if (type === 'LOAD_STATS') event.ports?.[0]?.postMessage(buildLoadStats(event.source?.id));
    else if (type === 'SKIP_WAITING') self.skipWaiting();
    else if (type === 'CLEAR_CACHE') clearWorkerCaches(event.data?.prefixes);
    else if (type === 'CACHE_AVATARS') event.waitUntil(warmAvatars(event.data?.urls));
});

async function trackedFetch(clientId, request, nav = false) {
    const at = self.performance?.now?.() ?? 0;
    const response = await fetch(request);
    // Record only same-origin fetches after fetch resolves so CDN misses do not fill the cap and offline shell() counts as cached.
    if (clientId && request.url.startsWith(ORIGIN_PREFIX)) {
        let list = clientFetches.get(clientId);
        if (!list) {
            if (clientFetches.size >= CLIENT_FETCH_MAX_CLIENTS) clientFetches.delete(clientFetches.keys().next().value);
            list = [];
            clientFetches.set(clientId, list);
        }
        if (list.length < CLIENT_FETCH_MAX_ENTRIES) {
            const parsed = Number(response.headers.get('content-length'));
            const cl = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
            list.push({ url: request.url, at, cl, nav });
        }
    }
    return response;
}

function buildLoadStats(clientId) {
    const raw = (clientId && clientFetches.get(clientId)) || [];
    const entries = self.performance?.getEntriesByType?.('resource') || [];
    const used = new Set();
    let navProtocol = null;
    let anyProtocol = null;

    const fetches = raw.map(f => {
        let match = null;
        for (let i = 0; i < entries.length; i++) {
            if (used.has(i)) continue;
            const r = entries[i];
            if (r.name === f.url && r.startTime >= f.at - 10) {
                used.add(i);
                match = r;
                break;
            }
        }
        // Keep protocol same-origin so CDN emoji fetches do not overwrite this server's protocol.
        if (match?.nextHopProtocol && f.url.startsWith(ORIGIN_PREFIX)) {
            if (f.nav && !navProtocol) navProtocol = match.nextHopProtocol;
            if (!anyProtocol) anyProtocol = match.nextHopProtocol;
        }
        // Accept transferSize === 0 only when deliveryType or body sizes confirm real timing data (Safari/WebKit guard).
        const hasTiming = match && typeof match.transferSize === 'number'
            && (match.transferSize > 0 || match.deliveryType === 'cache'
                || match.encodedBodySize > 0 || match.decodedBodySize > 0);
        const transferSize = hasTiming ? match.transferSize : null;
        return { url: f.url, transferSize, cl: f.cl, nav: f.nav };
    });

    return { build: BUILD, protocol: navProtocol || anyProtocol, fetches };
}

function isShellAsset(pathname) {
    return /\.(js|css|woff2|svg|png|webp|mp3)$/.test(pathname) && !MEDIA_PATHS.some(p => pathname.startsWith(p)) && !EMOJI_PATHS.some(p => pathname.startsWith(p));
}

const IDB_CHECK_TIMEOUT_MS = 400;

// Check the stored bootstrap in IndexedDB without creating or upgrading the database, bounded by a short timeout
// because WebKit service workers can stall indexedDB.open() after suspension.
function hasSignedInBootstrap() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(false);
    return new Promise(resolve => {
        let settled = false;
        let timer = 0;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        timer = setTimeout(() => finish(false), IDB_CHECK_TIMEOUT_MS);

        const openAndRead = () => {
            if (settled) return;
            try {
                const req = indexedDB.open('yap');
                req.onupgradeneeded = () => {
                    // Abort so a signed-out first visit never creates an empty database before db.js creates its stores.
                    try { req.transaction.abort(); } catch { /* ignore */ }
                    finish(false);
                };
                req.onerror = e => { e?.preventDefault?.(); finish(false); };
                req.onblocked = () => finish(false);
                req.onsuccess = () => {
                    const db = req.result;
                    if (settled) { try { db.close(); } catch { /* ignore */ } return; }
                    db.onversionchange = () => { try { db.close(); } catch { /* ignore */ } };
                    try {
                        if (!db.objectStoreNames.contains('snapshots')) { db.close(); finish(false); return; }
                        const tx = db.transaction('snapshots', 'readonly');
                        const get = tx.objectStore('snapshots').get('bootstrap');
                        tx.oncomplete = () => { db.close(); finish(!!get.result?.doc?.user); };
                        tx.onerror = e => { e?.preventDefault?.(); db.close(); finish(false); };
                        tx.onabort = () => { db.close(); finish(false); };
                    } catch {
                        try { db.close(); } catch { /* ignore */ }
                        finish(false);
                    }
                };
            } catch {
                finish(false);
            }
        };

        // Check database existence first when supported so signed-out visits skip opening and aborting a new DB.
        if (typeof indexedDB.databases === 'function') {
            indexedDB.databases()
                .then(list => {
                    if (settled) return;
                    if (Array.isArray(list) && !list.some(d => d?.name === 'yap')) { finish(false); return; }
                    openAndRead();
                })
                .catch(() => openAndRead());
        } else {
            openAndRead();
        }
    });
}

// Serve '/' from cache for signed-in users so bookmarks and legacy PWA installs paint without a network wait.
// Signed-out visitors still hit the server so welcome pages and login redirects stay fresh.
async function rootNavigation(request, clientId) {
    const [signedIn, cached] = await Promise.all([
        hasSignedInBootstrap(),
        open(SHELL_CACHE).then(c => c.match('/login')).catch(() => null),
    ]);
    if (signedIn && cached) return cached;
    return trackedFetch(clientId, request, true).catch(() => cached || Response.error());
}

// The stored page, or the server's when the install has not stored one yet (a first visit). The install is the only
// writer of the /login entry: a navigation's own answer is never stored, because the server answers some paths with
// something else (the welcome page at the root).
async function shell(request = null, clientId = '') {
    const cached = await (await open(SHELL_CACHE)).match('/login');
    if (cached) return cached;
    return request ? trackedFetch(clientId, request, true).catch(() => Response.error()) : Response.error();
}

// The cache, and the network for a miss, with a copy into the cache for later. An opaque entry (a script tag's
// no-cors fetch) is no answer for a CORS request such as an emoji <img crossorigin>: the browser would show a
// broken picture. Such a pair fetches again and the real answer wins.
async function cacheFirst(request, cacheName, clientId = '') {
    const url = new URL(request.url);
    const cache = await open(cacheName);
    // Bare shell URLs match hashed entries via ignoreSearch. Versioned ?v= requests require an exact hash match.
    const matchOptions = cacheName === SHELL_CACHE && !url.search ? { ignoreSearch: true } : undefined;
    const cached = await cache.match(request, matchOptions);
    if (cached && !(cached.type === 'opaque' && request.mode === 'cors')) return cached;
    try {
        const response = await trackedFetch(clientId, request);
        // Skip 206 range responses, and skip foreign ?v= URLs in SHELL_CACHE to prevent cache poisoning on reverts.
        const skipShellPut = cacheName === SHELL_CACHE && url.search && !SHELL_SET.has(url.pathname + url.search);
        if (!skipShellPut && (response.status === 200 || response.type === 'opaque')) cache.put(request, response.clone()).catch(() => {});
        return response;
    } catch {
        return Response.error();
    }
}

// One open per cache for the life of the worker: the emoji of a cold open all ask in the same moment, and each
// caches.open is a round trip to the storage process.
const opened = new Map();
function open(name) {
    if (!opened.has(name)) opened.set(name, caches.open(name));
    return opened.get(name);
}

// Every emoji image, from the worker's own memory after its first request. On the iPhone every <img> element is a
// request of its own, the same emoji four times within a millisecond, and the storage answered a cold open's
// hundreds of them one after another, seconds in all (performance-notes.md, "Media"). The first request of a URL
// reads the storage, or the network, once; the requests that follow, concurrent or later, share its answer for the
// life of the worker. A failed answer is not kept: the next request tries again. The picker's grid fills the memory
// as the person scrolls; when it is full it starts over, and the rows read the storage once more.
const remembered = new Map();   // url -> Promise<{ status, headers, body } | null>
const REMEMBER_MAX = 1000;      // a few kilobytes each
function rememberedFirst(request, clientId = '') {
    if (!remembered.has(request.url)) {
        if (remembered.size >= REMEMBER_MAX) remembered.clear();
        remembered.set(request.url, cacheFirst(request, EMOJI_CACHE, clientId)
            .then(async response => response.ok && response.type !== 'opaque' ? { status: response.status, headers: [...response.headers], body: await response.arrayBuffer() } : null)
            .catch(() => null));
    }
    return remembered.get(request.url).then(answer => {
        if (answer) return new Response(answer.body, { status: answer.status, headers: answer.headers });
        remembered.delete(request.url);
        return Response.error();
    });
}

// Keep profile pictures in worker memory for the life of the worker so repeated timeline rows read Cache Storage once.
// Bump avatarGeneration on sign-out or cache clear so an in-flight fetch from before the clear never repopulates the cache.
const rememberedAvatars = new Map();   // url -> Promise<{ status, headers, body } | null>
const REMEMBER_AVATARS_MAX = 200;
let avatarGeneration = 0;

function clearWorkerCaches(prefixes) {
    const list = Array.isArray(prefixes) ? prefixes.filter(p => typeof p === 'string' && p.length > 0) : [];
    for (const name of [...opened.keys()]) {
        if (list.some(p => name.startsWith(p))) opened.delete(name);
    }
    if (list.some(p => AVATAR_CACHE.startsWith(p))) {
        avatarGeneration++;
        rememberedAvatars.clear();
    }
}

function avatarFirst(request, clientId = '', waitUntil = null) {
    if (!rememberedAvatars.has(request.url)) {
        if (rememberedAvatars.size >= REMEMBER_AVATARS_MAX) rememberedAvatars.clear();
        rememberedAvatars.set(request.url, loadAvatar(request, clientId, waitUntil));
    }
    const entry = rememberedAvatars.get(request.url);
    return entry.then(answer => {
        if (answer) return new Response(answer.body, { status: answer.status, headers: answer.headers });
        // Only remove this exact entry so a cancelled fetch from an earlier generation never deletes a newer one.
        if (rememberedAvatars.get(request.url) === entry) rememberedAvatars.delete(request.url);
        return Response.error();
    });
}

async function loadAvatar(request, clientId, waitUntil) {
    const gen = avatarGeneration;
    const url = new URL(request.url);
    let cache = null;
    let cached = null;
    try {
        cache = await open(AVATAR_CACHE);
        cached = await cache.match(request.url);
    } catch {
        // Recover if Cache Storage was cleared externally or is unavailable in this browsing mode.
        opened.delete(AVATAR_CACHE);
        try { cache = await open(AVATAR_CACHE); } catch { cache = null; }
    }
    if (cached && cached.ok && cached.type !== 'opaque') {
        const body = await cached.arrayBuffer();
        return gen === avatarGeneration ? { status: cached.status, headers: [...cached.headers], body } : null;
    }
    try {
        const response = await trackedFetch(clientId, request);
        if (response.status !== 200 || response.type === 'opaque') return null;
        const copy = cache ? response.clone() : null;
        const body = await response.arrayBuffer();
        if (gen !== avatarGeneration) return null;
        if (cache && copy) {
            const persist = cache.put(request.url, copy)
                .then(() => pruneOldAvatarVersions(cache, url, gen))
                .catch(() => {});
            waitUntil?.(persist);
        }
        for (const key of rememberedAvatars.keys()) {
            if (key !== request.url && new URL(key).pathname === url.pathname) rememberedAvatars.delete(key);
        }
        return { status: response.status, headers: [...response.headers], body };
    } catch {
        return null;
    }
}

async function pruneOldAvatarVersions(cache, currentUrl, gen) {
    if (gen !== avatarGeneration) return;
    const keys = await cache.keys();
    if (gen !== avatarGeneration) return;
    await Promise.all(keys
        .filter(req => {
            const u = new URL(req.url);
            return u.pathname === currentUrl.pathname && req.url !== currentUrl.href;
        })
        .map(req => cache.delete(req)));
}

// Seed AVATAR_CACHE with a bounded set of profile picture URLs after first worker activation so an offline
// reload on the next visit shows avatars already painted during the initial uncontrolled load.
async function warmAvatars(urls) {
    if (!Array.isArray(urls) || !urls.length) return;
    const unique = [];
    const seen = new Set();
    for (const raw of urls) {
        if (unique.length >= 50 || typeof raw !== 'string') continue;
        try {
            const u = new URL(raw, self.location.origin);
            if (u.origin === self.location.origin && u.pathname.startsWith('/uploads/profiles/') && !seen.has(u.href)) {
                seen.add(u.href);
                unique.push(u.href);
            }
        } catch { /* ignore invalid URL */ }
    }
    const pending = [];
    await Promise.allSettled(unique.map(href => avatarFirst(new Request(href), '', p => pending.push(p))));
    await Promise.allSettled(pending);
}

// ---- push (NT-23 to NT-29) ----

self.addEventListener('push', event => {
    let data = { title: 'New Message', body: 'You have a new message', icon: '/icon-192.png', badge: '/icon-192.png', tag: 'chat-message', url: '/', unreadCount: 0 };
    if (event.data) {
        try { data = { ...data, ...event.data.json() }; }
        catch { data.body = event.data.text(); }
    }
    const work = [];
    // The badge: the server already left out the muted conversations (NT-11).
    if ('setAppBadge' in self.navigator && data.unreadCount > 0) work.push(self.navigator.setAppBadge(data.unreadCount).catch(() => {}));
    // A new notification of a conversation replaces the previous one and alerts again (NT-27).
    work.push(self.registration.showNotification(data.title, {
        body: data.body, icon: data.icon, badge: data.badge, tag: data.tag, renotify: true, requireInteraction: false, data: { url: data.url },
    }));
    // A delivery receipt, best effort: Settings shows the last confirmed delivery per device.
    work.push(self.registration.pushManager.getSubscription()
        .then(sub => sub && fetch('/api/push/delivered', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint, tag: data.tag, shown: true }) }))
        .catch(() => {}));
    event.waitUntil(Promise.all(work));
});

// A tap opens the conversation in an open window, or in a new one (NT-28).
self.addEventListener('notificationclick', event => {
    event.notification.close();
    const url = event.notification.data?.url || '/';
    event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
        for (const client of windows) {
            if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                client.postMessage({ type: 'NOTIFICATION_CLICK', url });
                return client.focus();
            }
        }
        return clients.openWindow(url);
    }));
});

// Browsers rotate push subscriptions (iOS often, and after the server prunes a dead one). The worker
// subscribes again and tells the server, so notifications keep working without a new permission prompt.
self.addEventListener('pushsubscriptionchange', event => { event.waitUntil(resubscribe()); });

async function resubscribe() {
    try {
        const keyResponse = await fetch('/api/push/vapid-public-key', { credentials: 'include' });
        if (!keyResponse.ok) return;
        const { publicKey } = await keyResponse.json();
        if (!publicKey) return;
        const subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) });
        const sub = subscription.toJSON();
        await fetch('/api/push/subscribe', {   // the cookie names the account
            method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: sub.endpoint, p256dh: sub.keys?.p256dh, auth: sub.keys?.auth }),
        });
    } catch { /* best effort */ }
}

// The same as keyBytes in js/push.js. The worker is a classic script and cannot import a module, so it keeps a copy.
function base64UrlToBytes(value) {
    const padded = value + '='.repeat((4 - value.length % 4) % 4);
    const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
}
