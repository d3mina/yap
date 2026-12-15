// The gallery viewer (TL-22 to TL-29): the images of one message on a black layer, with previous and next,
// fit and fill, the counter, swipe, drag to close. It opens from the message's row or from its pin (SH-48). No
// videos: they play in the row or in the pin entry (TL-29).

import { clone, el } from '../render/dom.js';
import * as overlays from './overlays.js';
import { on } from '../store.js';
import { localImage } from '../sender.js';
import { thumbHashUrl, markLoaded, isLoaded, pauseUpgrades, resumeUpgrades } from '../render/thumbhash.js';

const DOUBLE_TAP_MS = 300, DOUBLE_TAP_PX = 25, DRAG_CLOSE_PX = 120, DRAG_FADE_PX = 300, HINT_MS = 4000, COPIED_MS = 2000;
const LARGE_RETRY_DELAYS = [1500, 3000];   // _1600px.webp encodes asynchronously right after upload

// The installed app on iOS: navigator.standalone is WebKit's own flag for it (web.dev advises it over the user agent).
// Only there Download goes through the share sheet; see the handler below.
const SHARE_FILES = navigator.standalone === true && typeof navigator.canShare === 'function';

// Clipboard image writes require a secure context and ClipboardItem support for PNG, the universal clipboard image type.
const CAN_COPY = typeof navigator.clipboard?.write === 'function'
  && typeof window.ClipboardItem === 'function'
  && (typeof ClipboardItem.supports !== 'function' || ClipboardItem.supports('image/png'));

let current = null;   // { modal, close, messageId }

// images: [{ medium, large, original }] of one message. ownerId: that message, for the close on a delete (TL-29).
// onClose runs on every close route. Returns the close function: the pins panel closes the viewer it opened when the
// pin goes. That rule stays in the panel; here it would also close a viewer opened from the row when someone unpins
// the message.
export function openGallery(images, startIndex = 0, { ownerId = null, onClose = null } = {}) {
  current?.close();
  if (!images.length) return;
  let currentIndex = Math.max(0, Math.min(startIndex, images.length - 1));
  const modal = clone('t-gallery');
  const strip = modal.querySelector('.gallery-strip');
  const counter = modal.querySelector('.modal-counter-index');
  const download = modal.querySelector('.modal-download');
  const copy = modal.querySelector('.modal-copy');
  if (!CAN_COPY) copy.remove();
  const prev = modal.querySelector('.modal-nav.prev'), next = modal.querySelector('.modal-nav.next');
  let closed = false;
  const stages = [];
  const pendingLarge = new Map();   // index -> offscreen Image fetching large/medium; aborted on close
  const retryTimers = new Set();    // delayed retry timers for freshly uploaded large images; cleared on close
  const upgraded = new Set();       // indices whose upgrade has already started or is not needed
  const largeFailed = new Set();    // indices where large failed after retries; Download falls back to medium
  const downloadUrl = index => (!largeFailed.has(index) && images[index].large) || images[index].medium;

  // Shows the sharpest already-cached tier right away (local blob, large, medium, or 360px preview) and upgrades to
  // large offscreen so slow links never stare at a black screen. Retries briefly if _1600px.webp is still encoding.
  function upgrade(index) {
    if (closed || upgraded.has(index)) return;
    const image = images[index];
    const stage = stages[index];
    const img = stage?.querySelector('img');
    if (!image || !img) return;
    const targetLarge = image.large ?? image.medium;
    if (localImage(image.original) || !targetLarge || img.getAttribute('src') === targetLarge) {
      upgraded.add(index);
      stage.classList.remove('upgrading');
      return;
    }
    upgraded.add(index);
    stage.classList.add('upgrading');

    const loadUrl = (url, attempt, fallbackMedium) => {
      if (closed || !url) { stage.classList.remove('upgrading'); return; }
      const hi = new Image();
      pendingLarge.set(index, hi);
      const finish = () => { if (pendingLarge.get(index) === hi) pendingLarge.delete(index); };
      hi.onload = () => {
        finish();
        const decoded = hi.decode ? hi.decode().catch(() => {}) : Promise.resolve();
        decoded.then(() => {
          if (closed) return;
          markLoaded(url);
          img.src = url;
          stage.classList.remove('loading', 'upgrading');
        });
      };
      hi.onerror = () => {
        finish();
        const delay = LARGE_RETRY_DELAYS[attempt];
        if (!closed && delay && navigator.onLine && url === image.large) {
          const timer = setTimeout(() => { retryTimers.delete(timer); loadUrl(url, attempt + 1, fallbackMedium); }, delay);
          retryTimers.add(timer);
          return;
        }
        if (url === image.large) {
          largeFailed.add(index);
          if (currentIndex === index && image.medium) download.href = image.medium;
        }
        // If large stayed unavailable while showing the 360px preview, upgrade to 800px medium instead.
        if (!closed && fallbackMedium && img.getAttribute('src') !== fallbackMedium) {
          loadUrl(fallbackMedium, LARGE_RETRY_DELAYS.length, null);
          return;
        }
        stage.classList.remove('upgrading');
        if (img.dataset.initialFailed) stage.classList.remove('loading');
      };
      hi.src = url;
    };

    const fallbackMedium = image.medium && image.medium !== targetLarge ? image.medium : null;
    loadUrl(targetLarge, 0, fallbackMedium);
  }

  strip.append(...images.map((image, i) => {
    const stage = el('div', { class: 'modal-stage' });
    const local = localImage(image.original);
    const initialSrc = local
      ?? (isLoaded(image.large) ? image.large
        : isLoaded(image.medium) ? image.medium
        : image.preview ?? image.medium ?? image.large);
    if (image.width && image.height) {
      stage.classList.add('sized');
      const fitScale = Math.max(image.width, image.height) >= 800 ? 2 : 1;
      stage.style.setProperty('--w', String(image.width));
      stage.style.setProperty('--h', String(image.height));
      stage.style.setProperty('--fit-scale', String(fitScale));
    }
    if (!local && image.thumbHash) {
      const placeholder = thumbHashUrl(image.thumbHash);
      if (placeholder) {
        stage.classList.add('has-thumbhash');
        stage.style.setProperty('--thumbhash', `url("${placeholder}")`);
      }
    }
    const img = el('img', { src: initialSrc, alt: 'Full size image', draggable: 'false', loading: i === currentIndex ? 'eager' : 'lazy' });
    if (!(img.complete && img.naturalWidth)) stage.classList.add('loading');
    else if (initialSrc === image.medium || initialSrc === image.large) markLoaded(initialSrc);
    if (!local && image.large && initialSrc !== image.large) stage.classList.add('upgrading');
    img.addEventListener('load', () => {
      stage.classList.remove('loading');
      const current = img.getAttribute('src');
      if (current === image.medium || current === image.large) markLoaded(current);
    });
    img.addEventListener('error', () => {
      if (img.src.startsWith('blob:')) {
        img.src = image.preview ?? image.medium ?? image.large;
        upgraded.delete(i);
        upgrade(i);
        return;
      }
      if (image.preview && img.getAttribute('src') === image.preview && image.medium) {
        img.src = image.medium;
        return;
      }
      if (image.large && img.getAttribute('src') !== image.large) {
        img.dataset.initialFailed = '1';
        upgrade(i);
        if (!pendingLarge.has(i)) stage.classList.remove('loading');
        return;
      }
      stage.classList.remove('loading', 'upgrading');
    });
    stage.append(img);
    stages.push(stage);
    return stage;
  }));
  if (images.length === 1) { prev.remove(); next.remove(); modal.querySelector('.modal-counter').remove(); }   // TL-24
  else modal.querySelector('.modal-counter-total').textContent = String(images.length);

  const step = dir => strip.scrollBy({ left: dir * strip.clientWidth, behavior: 'smooth' });
  const visible = () => strip.children[Math.round(strip.scrollLeft / strip.clientWidth)];

  const hint = modal.querySelector('.modal-hint');
  let hintTimer = null, copyTimer = null, copyToken = 0, native = false;
  const showHint = (text, ms = HINT_MS) => {
    hint.textContent = text;
    hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hint.hidden = true; }, ms);
  };
  const clearCopyState = () => {
    clearTimeout(copyTimer);
    if (CAN_COPY) copy.classList.remove('copied');
  };

  modal.addEventListener('click', e => {
    if (e.target.closest('.modal-nav.prev')) step(-1);
    else if (e.target.closest('.modal-nav.next')) step(1);
    else if (e.target.closest('.modal-fill')) toggleFill(visible());
    else if (e.target.closest('.modal-copy')) copyCurrent();
    else if (!e.target.closest('img, video, .modal-download')) close();   // the backdrop, the counter or × (TL-27); Download and Copy keep the viewer open
  });
  // A long press or a right click on the picture opens no browser menu, on a phone or on a PC: the Download and Copy
  // controls replace it (TL-24). The row's pictures do the same (MR-53).
  modal.addEventListener('contextmenu', e => { if (e.target.closest('img')) e.preventDefault(); });

  // The installed app on iOS has no download manager: the download attribute shows the Quick Look page there, a file
  // icon with "Open in Preview" and "More…", which nobody reads as a save (2026-10-23). The share sheet with the file
  // is the way: "Save Image" puts it in Photos. Safari allows share() only inside the tap, and a fetch keeps the tap
  // alive for a short time only (WebKit bug 197779), so a slow file ends in NotAllowedError. The file is kept, a hint
  // asks for a second tap, and that tap shares the ready file at once. Everywhere else the link downloads as is.
  const ready = new Map();   // index -> File, once fetched
  const fallback = () => { native = true; download.click(); native = false; };   // no file sharing on this WebKit: the Quick Look page beats nothing
  const share = file => navigator.share({ files: [file] }).catch(err => {
    if (err.name === 'NotAllowedError') showHint('Ready. Tap again to save.');   // the tap expired during the fetch
    else if (err.name !== 'AbortError') fallback();   // AbortError: the sheet was dismissed
  });
  download.addEventListener('click', e => {
    if (!SHARE_FILES || native) return;
    e.preventDefault();
    hint.hidden = true;
    const index = currentIndex;
    if (ready.has(index)) { share(ready.get(index)); return; }
    if (download.classList.contains('busy')) return;   // a tap during the fetch
    download.classList.add('busy');
    fetchImageFile(images[index]).then(file => {
      ready.set(index, file);
      if (currentIndex === index) return share(file);   // the user may have swiped on meanwhile
    }).catch(() => {}).finally(() => download.classList.remove('busy'));
  });

  function copyCurrent() {
    if (!CAN_COPY || copy.classList.contains('busy')) return;
    const index = currentIndex;
    const image = images[index];
    const stageImg = stages[index]?.querySelector('img');
    const mine = ++copyToken;
    clearCopyState();
    hint.hidden = true;
    copy.classList.add('busy');

    // Call clipboard.write synchronously inside the click handler with a Promise<Blob>: Safari on macOS and iOS rejects
    // with NotAllowedError if any await runs before clipboard.write(). Convert the large WebP to image/png because
    // browsers and OS clipboards reject image/webp in ClipboardItem.
    const pngPromise = imageToPngForCopy(image, stageImg);
    let write;
    try {
      write = navigator.clipboard.write([new ClipboardItem({ 'image/png': pngPromise })]);
    } catch (err) {
      pngPromise.catch(() => {});   // avoid an unhandled rejection if ClipboardItem threw synchronously
      write = Promise.reject(err);
    }
    write.then(() => {
      if (closed || mine !== copyToken || currentIndex !== index) return;
      copy.classList.add('copied');
      showHint('Copied', COPIED_MS);
      copyTimer = setTimeout(() => copy.classList.remove('copied'), COPIED_MS);
    }, () => {
      if (closed || mine !== copyToken) return;
      showHint('Could not copy', COPIED_MS);
    }).finally(() => {
      if (mine === copyToken) copy.classList.remove('busy');
    });
  }
  const keys = e => {
    if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  };
  document.addEventListener('keydown', keys);

  // fit and fill (TL-26)
  function toggleFill(stage, rx = 0.5, ry = 0.5) {
    const img = stage?.querySelector('img');
    if (!img?.naturalWidth) return;
    if (stage.classList.contains('fill')) { stage.classList.remove('fill', 'fill-w'); return; }
    const narrower = img.naturalWidth / img.naturalHeight < stage.clientWidth / stage.clientHeight;
    stage.classList.toggle('fill-w', narrower);
    stage.classList.add('fill');
    stage.scrollLeft = rx * img.clientWidth - stage.clientWidth / 2;
    stage.scrollTop = ry * img.clientHeight - stage.clientHeight / 2;
  }
  let lastTap = null;
  modal.addEventListener('pointerup', e => {
    const img = e.target.closest('.modal-stage > img');
    if (!img) { lastTap = null; return; }
    const r = img.getBoundingClientRect();
    const tap = { t: e.timeStamp, x: e.clientX, y: e.clientY, rx: (e.clientX - r.left) / r.width, ry: (e.clientY - r.top) / r.height };
    const isDouble = lastTap && tap.t - lastTap.t < DOUBLE_TAP_MS && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < DOUBLE_TAP_PX;
    lastTap = isDouble ? null : tap;
    if (isDouble) toggleFill(img.parentElement, tap.rx, tap.ry);
  });

  // drag down to close, fit mode on touch (TL-27)
  let drag = null;
  modal.addEventListener('pointerdown', e => {
    const stage = e.target.closest('.modal-stage:not(.fill)');
    if (!stage || e.pointerType !== 'touch' || !e.isPrimary) return;
    drag = { y: e.clientY, stage };
    stage.classList.add('dragging');
  });
  modal.addEventListener('pointermove', e => {
    if (!drag) return;
    const dy = Math.max(0, e.clientY - drag.y);
    drag.stage.style.transform = `translateY(${dy}px)`;
    modal.style.setProperty('--drag', String(Math.min(1, dy / DRAG_FADE_PX)));
  });
  const endDrag = e => {
    if (!drag) return;
    const { y, stage } = drag; drag = null;
    stage.classList.remove('dragging');
    if (e.type === 'pointerup' && e.clientY - y > DRAG_CLOSE_PX) { close(); return; }
    stage.style.transform = '';
    modal.style.removeProperty('--drag');
  };
  modal.addEventListener('pointerup', endDrag);
  modal.addEventListener('pointercancel', endDrag);

  function syncStage(index) {
    const switched = index !== currentIndex;
    currentIndex = index;
    if (counter) counter.textContent = String(index + 1);
    download.href = downloadUrl(index);   // the large WebP, with medium fallback if large is unavailable (TL-24)
    if (prev.isConnected) prev.hidden = index === 0;
    if (next.isConnected) next.hidden = index === stages.length - 1;
    if (switched) {
      copyToken++;
      clearCopyState();
      if (CAN_COPY) copy.classList.remove('busy');
      hint.hidden = true;
    }
  }

  // the counter and the end controls follow the stage in view (TL-25): no loop, so the control that would
  // lead past an end is hidden rather than shown as a button that does nothing
  const watcher = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const index = stages.indexOf(entry.target);
        syncStage(index);
        upgrade(index);
      }
      else entry.target.classList.remove('fill', 'fill-w');   // a swipe lands on fit, like every native viewer
    }
  }, { root: strip, threshold: 0.6 });

  syncStage(currentIndex);
  const active = document.activeElement;   // the viewer never moves the focus (TL-28)
  pauseUpgrades();
  document.body.append(modal);
  strip.scrollLeft = currentIndex * strip.clientWidth;
  upgrade(currentIndex);
  stages.forEach(s => watcher.observe(s));

  const closeLayer = overlays.open({ element: modal, outsideCloses: false, onClose: () => teardown() });
  function teardown() {
    if (closed) return; closed = true;
    clearTimeout(hintTimer);
    clearTimeout(copyTimer);
    resumeUpgrades();
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    for (const hi of pendingLarge.values()) { hi.onload = hi.onerror = null; hi.src = ''; }
    pendingLarge.clear();
    document.removeEventListener('keydown', keys);
    watcher.disconnect();
    modal.classList.add('closing');            // fades out over 0.15 s (TL-27)
    setTimeout(() => modal.remove(), 160);
    if (active instanceof HTMLElement && document.activeElement !== active) active.focus?.({ preventScroll: true });
    if (current?.modal === modal) current = null;
    onClose?.();
  }
  function close() { closeLayer(); }
  current = { modal, close, messageId: ownerId };
  return close;
}

async function tryFetch(url) {
  try {
    const r = await fetch(url);
    return r.ok ? r : null;
  } catch {
    return null;
  }
}

async function fetchImageFile(image) {
  let target = image.large || image.medium;
  let r = target ? await tryFetch(target) : null;
  if (!r && image.medium && target !== image.medium) {
    // The large file may still be generating on the server or uncached while offline; fall back to medium.
    target = image.medium;
    r = await tryFetch(target);
  }
  if (!r) throw new Error('Image unavailable');   // a 404 page or network error is no picture to share or copy
  const blob = await r.blob();
  const name = new URL(target, location.href).pathname.split('/').pop() || 'image.webp';
  return new File([blob], name, { type: blob.type || 'image/webp' });
}

function drawImageToPngBlob(img) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('No 2d context'));
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      // Release the backing store immediately; iOS WebKit caps total canvas memory across a page.
      canvas.width = 0;
      canvas.height = 0;
      if (!blob) { reject(new Error('Canvas encode failed')); return; }
      resolve(blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' }));
    }, 'image/png');
  });
}

async function imageToPngForCopy(image, stageImg) {
  const target = image.large || image.medium;
  // Fast path: reuse the stage image when it already displays the large WebP, avoiding another fetch or decode.
  if (stageImg && target && stageImg.getAttribute('src') === target && stageImg.complete && stageImg.naturalWidth > 0) {
    return drawImageToPngBlob(stageImg);
  }
  try {
    const file = await fetchImageFile(image);
    const objectUrl = URL.createObjectURL(file);
    try {
      const fresh = new Image();
      fresh.src = objectUrl;
      await new Promise((resolve, reject) => {
        fresh.addEventListener('load', resolve, { once: true });
        fresh.addEventListener('error', () => reject(new Error('Image decode failed')), { once: true });
      });
      return await drawImageToPngBlob(fresh);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch (err) {
    // Offline fallback when neither server variant is cached, e.g. a freshly uploaded local Blob URL.
    if (stageImg?.complete && stageImg.naturalWidth > 0) return drawImageToPngBlob(stageImg);
    throw err;
  }
}

// A deleted message, a switch or a jump that replaces the rows closes the viewer (TL-29, TL-41).
on('messages', detail => {
  if (!current) return;
  if (detail?.type === 'reset' || detail?.type === 'window' || (detail?.type === 'remove' && detail.id === current.messageId)) current.close();
});
