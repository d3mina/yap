// Compare the server build with this page build, show the reload strip (SH-20, OF-04), and run a fresh load
// for the new build (OF-18). main.js triggers fresh loads for unloaded pages (SH-50), and Settings has a
// manual reload button (ST-28).
import { state, on, setUpdateAvailable, clearUpdateAvailable } from './store.js';
import * as router from './router.js';

// The server writes this page build into data-build in ShellEndpoints.
export const build = document.documentElement.dataset.build;

// Keep this regex identical to SERVER_FIRST in service-worker.js.
const SERVER_FIRST = /^\/(?:login|verify\/[^/]+|invite\/[^/]+)$/;
const UPDATE_TEXT = 'You are awesome and so is the new version of this app. Please refresh.';

let reloading = false;
let checkingReload = false;
let preparingFor = null;
let updateRequestedFor = null;
let newWorkerReady = false;
let configSeq = 0;
let offlineTimer = 0;
let registrationPromise = null;

// Bound every service worker promise because navigator.serviceWorker promises can hang on iOS Safari.
const within = (promise, ms) => Promise.race([promise, new Promise(r => setTimeout(r, ms))]);

function stampFromUrl(sw) {
  const url = sw?.scriptURL;
  if (!url) return null;
  try { return new URL(url).searchParams.get('v') || 'unstamped'; }
  catch { return 'unstamped'; }
}

// Query the active worker for its BUILD value. Read ?v= when an older worker ignores GET_BUILD.
export async function workerBuild(timeoutMs = 500) {
  const ctrl = 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null;
  if (!ctrl) return null;
  const answer = await new Promise(resolve => {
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
    ch.port1.onmessage = e => finish(typeof e.data === 'string' && e.data ? e.data : null);
    try { ctrl.postMessage({ type: 'GET_BUILD' }, [ch.port2]); }
    catch { finish(null); }
  });
  return answer ?? stampFromUrl(ctrl);
}

// Register one stable URL without ?v= so deploys do not trigger a second worker install on boot.
export function registerWorker() {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  registrationPromise ??= navigator.serviceWorker
    .register('/service-worker.js', { updateViaCache: 'none' })
    .catch(() => { registrationPromise = null; return null; });
  return registrationPromise;
}

export const isBehindServer = () => !!build && !!state.config?.buildStamp && state.config.buildStamp !== build;
export const isReloading = () => reloading || checkingReload;
export const isNewWorkerReady = () => newWorkerReady;

function getRegistration() {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  return within(navigator.serviceWorker.getRegistration().catch(() => null), 3000).then(reg => reg ?? null);
}

// Wait until the installing or waiting worker activates, turns redundant, or controls the page.
function waitForWorkerDone(reg, timeoutMs) {
  const worker = reg.installing || reg.waiting;
  if (!worker) return Promise.resolve();
  if (worker.state === 'activated' || worker.state === 'redundant') return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener('controllerchange', done);
      worker.removeEventListener('statechange', onState);
      resolve();
    };
    const onState = () => {
      if (worker.state === 'installed') {
        try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch { /* ignore */ }
      } else if (worker.state === 'activated' || worker.state === 'redundant') {
        done();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    navigator.serviceWorker.addEventListener('controllerchange', done);
    worker.addEventListener('statechange', onState);
    // Check state at once in case the worker already reached installed, activated, or redundant.
    onState();
  });
}

async function checkForWorkerUpdate(reg, server, force = false) {
  // Skip reg.update() only when this exact server build is already installing or waiting.
  if (!force && (reg.installing || reg.waiting) && updateRequestedFor === server) return;
  updateRequestedFor = server ?? null;
  let ok = false;
  await within(reg.update().then(() => { ok = true; }, () => {}), 10_000);
  if (!ok && updateRequestedFor === server) updateRequestedFor = null;
}

// Keep newWorkerReady accurate when a slow install or another tab activates the target build later.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    const server = state.config?.buildStamp;
    if (!server || !build || server === build) return;
    if ((await workerBuild()) === server) newWorkerReady = true;
  });
}

// Install the new worker in the background before the reload strip appears (OF-18).
// Show the strip at once when the worker is ready, missing, redundant, or unchanged.
async function prepareUpdate(server) {
  if (preparingFor === server) return;
  preparingFor = server;
  const seq = ++configSeq;
  try {
    if ((await workerBuild()) === server) {
      if (reloading || seq !== configSeq || state.config?.buildStamp !== server) return;
      newWorkerReady = true;
      showUpdateBanner();
      return;
    }
    // Reset readiness across back-to-back deploys so an older ready worker does not match a newer build.
    newWorkerReady = false;
    const reg = await getRegistration();
    if (reloading || seq !== configSeq || state.config?.buildStamp !== server) return;
    if (reg) {
      await checkForWorkerUpdate(reg, server);
      if (reloading || seq !== configSeq || state.config?.buildStamp !== server) return;
      await waitForWorkerDone(reg, 30_000);
    }
    if (reloading || seq !== configSeq || state.config?.buildStamp !== server) return;
    newWorkerReady = (await workerBuild()) === server;
    if (reloading || seq !== configSeq || state.config?.buildStamp !== server) return;
    showUpdateBanner();
  } finally {
    if (seq === configSeq) preparingFor = null;
  }
}

// Read the server build stamp from hub bootstrap responses. Never reload automatically (SH-20, OF-04).
// main.js drops buildStamp from stored snapshots so only a live server response triggers this handler.
on('config', () => {
  if (reloading) return;   // Lock the strip so reconnects do not overwrite the updating state.
  const server = state.config?.buildStamp;
  if (!server || !build) return;
  if (server !== build) {
    prepareUpdate(server);
  } else {
    configSeq++;
    preparingFor = null;
    updateRequestedFor = null;
    newWorkerReady = false;
    clearTimeout(offlineTimer);
    offlineTimer = 0;
    document.getElementById('notice').hidden = true;
    clearUpdateAvailable();
  }
});

// Load the new build. Reload directly when the active worker matches the server build.
// Use '/' on non-SERVER_FIRST routes when the worker keeps an older build (2026-10-30 iOS Safari safeguard).
export async function reloadForNewBuild({ forceServer = false } = {}) {
  if (reloading || checkingReload) return true;
  const server = state.config?.buildStamp;
  const serverFirst = SERVER_FIRST.test(router.current.path);
  let ready = false;
  if (!forceServer && server && build && server !== build) {
    checkingReload = true;
    try { ready = (await workerBuild()) === server; }
    finally { checkingReload = false; }
  }

  if (ready) {
    newWorkerReady = true;
    reloading = true;
    showUpdating();
    location.reload();
    return true;
  }

  if (!navigator.onLine) {
    flashOffline();
    return false;
  }

  reloading = true;
  showUpdating();
  const reg = await getRegistration();
  if (reg) {
    await checkForWorkerUpdate(reg, server, forceServer);
    await waitForWorkerDone(reg, 15_000);
  }
  const updated = !forceServer && !!server && !!build && server !== build && (await workerBuild()) === server;
  if (updated) newWorkerReady = true;
  if (updated || serverFirst) {
    // location.reload() uses the cache for an updated worker, uses the server for SERVER_FIRST, and keeps #hash.
    location.reload();
    return true;
  }
  const route = router.current.path + (router.current.hash ? `#${router.current.hash}` : '');
  router.keepForFreshLoad(route);
  // Use ?fresh=1 so both new workers (which cache plain '/' when signed in) and older workers bypass the cache.
  location.replace('/?fresh=1');
  return true;
}

function showUpdateBanner() {
  if (reloading) return;
  clearTimeout(offlineTimer);
  offlineTimer = 0;
  notice(UPDATE_TEXT, 'Reload', () => reloadForNewBuild());
  setUpdateAvailable();
}

function showUpdating() {
  clearTimeout(offlineTimer);
  offlineTimer = 0;
  notice('Getting the new version…', 'Updating…', null, { disabled: true });
  const versionBtn = document.querySelector('.version-reload');
  if (versionBtn) versionBtn.disabled = true;
}

function flashOffline() {
  clearTimeout(offlineTimer);
  notice('Needs a connection');
  offlineTimer = setTimeout(() => {
    offlineTimer = 0;
    if (reloading) return;
    if (state.updateAvailable) showUpdateBanner();
    else document.getElementById('notice').hidden = true;
  }, 2000);
}

function notice(text, action, onAction, { disabled = false } = {}) {
  const strip = document.getElementById('notice');
  strip.querySelector('.notice-text').textContent = text;
  const button = strip.querySelector('.notice-action');
  button.textContent = action ?? '';
  button.onclick = onAction ?? null;
  button.disabled = disabled;
  strip.hidden = false;
}
