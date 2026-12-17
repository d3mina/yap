// Forward dialog. Pick people or writable rooms and queue a normal copy of the message.
// Media links to the existing server upload or GIF entry, so no files upload again.

import { state, on, displayName, isReadOnly, visiblePeople } from '../store.js';
import { clone, el, replace } from '../render/dom.js';
import { inline } from '../render/text.js';
import { avatar } from '../render/avatar.js';
import { formatTime } from './voice.js';
import * as overlays from './overlays.js';
import * as sender from '../sender.js';

const RECENT_LIMIT = 5;
const PEOPLE_LIMIT = 50;

const liveGifs = m => (m.gifs ?? []).filter(g => g.src && g.entryId);
const fold = text => (text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const live = rowNode => document.getElementById(rowNode.id) ?? rowNode;

// Return true if the user can forward this sent message.
export function canForward(m) {
  if (!m || m.pending || m.kind) return false;
  return !!(m.text || m.images?.length || m.videos?.length || m.voice || liveGifs(m).length);
}

// Build a normal message payload for sender.queueMessage with no reply quote and no new upload.
function forwardPayload(m) {
  if (m.voice) {
    return {
      text: '',
      images: [],
      videos: [],
      gifs: [],
      voice: { url: m.voice.src, durationMs: m.voice.durationMs, peaks: m.voice.peaks },
    };
  }
  return {
    text: m.text ?? '',
    images: (m.images ?? []).map(i => ({
      original: i.original, medium: i.medium, large: i.large, width: i.width, height: i.height,
      preview: i.preview ?? null, thumbHash: i.thumbHash ?? null,
    })),
    videos: (m.videos ?? []).map(v => ({ poster: v.poster, src: v.src, width: v.width, height: v.height })),
    gifs: liveGifs(m).map(g => ({ entryId: g.entryId, src: g.src, isImage: g.isImage, width: g.width, height: g.height, uploader: g.uploader })),
    voice: null,
  };
}

function mediaSummary(m) {
  if (m.voice) return `Voice message (${formatTime(m.voice.durationMs)})`;
  const parts = [];
  if (m.images?.length) parts.push(plural(m.images.length, 'photo', 'photos'));
  if (m.videos?.length) parts.push(plural(m.videos.length, 'video', 'videos'));
  const gifs = liveGifs(m).length;
  if (gifs) parts.push(plural(gifs, 'GIF', 'GIFs'));
  return parts.join(', ');
}

function fillPreview(overlay, m) {
  const thumb = overlay.querySelector('.forward-preview-thumb');
  const textNode = overlay.querySelector('.forward-preview-text');
  const mediaNode = overlay.querySelector('.forward-preview-media');
  const firstGifImage = liveGifs(m).find(g => g.isImage);
  const firstImg = m.images?.[0];
  const thumbSrc = sender.localImage(firstImg?.original) ?? firstImg?.preview ?? firstImg?.medium ?? m.videos?.[0]?.poster ?? firstGifImage?.src ?? null;
  if (thumbSrc) { thumb.hidden = false; thumb.src = thumbSrc; } else thumb.remove();
  if (m.text) replace(textNode, inline(m.text)); else textNode.remove();
  const summary = mediaSummary(m);
  if (summary) { mediaNode.hidden = false; mediaNode.textContent = summary; } else mediaNode.remove();
}

function buildTargets() {
  const me = state.user?.username;
  const openChannel = state.open?.channelId ?? null;
  const openPartner = state.open?.partner ?? null;
  const dmOf = Object.fromEntries(state.dms.map(d => [d.partner, d]));

  const rooms = state.rooms
    .filter(r => !isReadOnly(r))
    .map(r => ({
      kind: 'room',
      key: r.id,
      channelId: r.id,
      partner: null,
      name: r.name,
      search: fold(r.name),
      current: openChannel === r.id,
    }));

  const people = visiblePeople()
    .map(username => state.users[username])
    .filter(u => u.username !== me && !u.isBot)
    .map(u => {
      const dm = dmOf[u.username];
      const name = displayName(u.username);
      return {
        kind: 'dm',
        key: `dm:${u.username}`,
        channelId: dm?.channelId ?? null,
        partner: u.username,
        name,
        username: u.username,
        avatarUrl: u.avatarUrl,
        status: state.presence[u.username] ?? 'invisible',
        lastMessageAt: dm?.lastMessageAt ?? '',
        search: fold(`${name} ${u.username}`),
        current: openPartner === u.username || (!!dm && openChannel === dm.channelId),
      };
    });

  return { rooms, people };
}

function comparePeople(a, b, demoteCurrent) {
  if (demoteCurrent && a.current !== b.current) return a.current ? 1 : -1;
  const aHasDm = !!a.lastMessageAt, bHasDm = !!b.lastMessageAt;
  if (aHasDm !== bHasDm) return aHasDm ? -1 : 1;
  if (aHasDm && a.lastMessageAt !== b.lastMessageAt) return a.lastMessageAt < b.lastMessageAt ? 1 : -1;
  const aOnline = a.status !== 'invisible', bOnline = b.status !== 'invisible';
  if (aOnline !== bOnline) return aOnline ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

export function openForward(rowNode, m, { onForwarded } = {}) {
  if (!canForward(m)) return;

  const overlay = clone('t-forward-dialog');
  const dialog = overlay.querySelector('.forward-dialog');
  const input = overlay.querySelector('.forward-search-input');
  const clearBtn = overlay.querySelector('.forward-search-clear');
  const list = overlay.querySelector('.forward-list');
  const sendBtn = overlay.querySelector('.forward-send');

  fillPreview(overlay, m);

  const selected = new Map();   // target.key -> target
  let currentTargets = buildTargets();

  function updateSendButton() {
    sendBtn.disabled = selected.size === 0;
    sendBtn.textContent = selected.size > 1 ? `Send (${selected.size})` : 'Send';
  }

  function makeRow(target) {
    const row = clone('t-forward-target');
    const isSelected = selected.has(target.key);
    row.dataset.key = target.key;
    row.classList.toggle('selected', isSelected);
    row.setAttribute('aria-selected', String(isSelected));

    const iconHost = row.querySelector('.forward-target-icon');
    if (target.kind === 'room') {
      iconHost.classList.add('forward-room-icon');
      iconHost.textContent = '#';
    } else {
      iconHost.append(
        avatar(target.username, target.avatarUrl, 'small', target.name),
        el('span', { class: `user-status-dot ${target.status}` })
      );
    }

    replace(row.querySelector('.forward-target-name'), inline(target.name));
    const sub = row.querySelector('.forward-target-sub');
    if (target.kind === 'dm' && target.name.toLowerCase() !== target.username.toLowerCase()) {
      sub.hidden = false;
      sub.textContent = `@${target.username}`;
    } else sub.remove();

    const badge = row.querySelector('.forward-target-badge');
    if (target.current) { badge.hidden = false; badge.textContent = 'Current'; } else badge.remove();

    row.addEventListener('click', () => toggleTarget(target, row));
    return row;
  }

  function toggleTarget(target, row) {
    const next = !selected.has(target.key);
    if (next) selected.set(target.key, target); else selected.delete(target.key);
    row.classList.toggle('selected', next);
    row.setAttribute('aria-selected', String(next));
    updateSendButton();
  }

  function appendSection(nodes, heading, items, overflow = 0) {
    if (!items.length) return;
    nodes.push(el('div', { class: 'forward-section' }, heading));
    for (const item of items) nodes.push(makeRow(item));
    if (overflow > 0) nodes.push(el('div', { class: 'forward-more' }, `Type to search ${overflow} more people`));
  }

  function renderList() {
    const query = input.value.trim();
    clearBtn.hidden = !query;
    const { rooms, people } = currentTargets;

    // Remove selections that left the available list while the dialog stayed open.
    const valid = new Map([...rooms, ...people].map(t => [t.key, t]));
    for (const key of [...selected.keys()]) {
      if (valid.has(key)) selected.set(key, valid.get(key));
      else selected.delete(key);
    }
    updateSendButton();

    const nodes = [];
    if (!rooms.length && !people.length) {
      nodes.push(el('div', { class: 'forward-empty' }, 'No conversations available'));
      replace(list, nodes);
      return;
    }

    if (query) {
      const terms = fold(query).split(/\s+/).filter(Boolean);
      const matches = item => terms.every(term => item.search.includes(term));
      const matchedPeople = people.filter(matches).sort((a, b) => comparePeople(a, b, false));
      const matchedRooms = rooms.filter(matches);
      appendSection(nodes, 'PEOPLE', matchedPeople.slice(0, PEOPLE_LIMIT), matchedPeople.length - PEOPLE_LIMIT);
      appendSection(nodes, 'ROOMS', matchedRooms);
      if (!nodes.length) nodes.push(el('div', { class: 'forward-empty' }, 'No matching people or rooms'));
      replace(list, nodes);
      return;
    }

    const recent = people
      .filter(p => p.lastMessageAt && !p.current)
      .sort((a, b) => (a.lastMessageAt < b.lastMessageAt ? 1 : -1))
      .slice(0, RECENT_LIMIT);
    const recentKeys = new Set(recent.map(p => p.key));
    const restPeople = people.filter(p => !recentKeys.has(p.key)).sort((a, b) => comparePeople(a, b, true));

    appendSection(nodes, 'RECENT', recent);
    appendSection(nodes, 'ROOMS', rooms);
    appendSection(nodes, 'PEOPLE', restPeople.slice(0, PEOPLE_LIMIT), restPeople.length - PEOPLE_LIMIT);
    replace(list, nodes);
  }

  function refresh() {
    currentTargets = buildTargets();
    renderList();
  }

  function submit() {
    if (!selected.size || !state.user) return;
    const targets = [...selected.values()];
    for (const target of targets) {
      sender.queueMessage({
        channelId: target.kind === 'room' ? target.channelId : null,
        partner: target.kind === 'dm' ? target.partner : null,
        ...forwardPayload(m),
      });
    }
    close();
    onForwarded?.();
    const verb = navigator.onLine ? 'Forwarded to' : 'Queued for';
    const dest = targets.length === 1
      ? (targets[0].kind === 'room' ? `#${targets[0].name}` : targets[0].name)
      : `${targets.length} chats`;
    overlays.reason(live(rowNode), `${verb} ${dest}`);
  }

  input.addEventListener('input', renderList);
  clearBtn.addEventListener('click', () => { input.value = ''; renderList(); input.focus(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') {
      const first = list.querySelector('.forward-target');
      if (first) { e.preventDefault(); first.focus(); }
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (selected.size > 0) { submit(); return; }
      const visible = list.querySelectorAll('.forward-target');
      if (visible.length === 1) { visible[0].click(); sendBtn.focus(); }
    }
  });
  list.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...list.querySelectorAll('.forward-target')];
    const index = items.indexOf(document.activeElement);
    if (index < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowDown' && index + 1 < items.length) items[index + 1].focus();
    else if (e.key === 'ArrowUp') { if (index > 0) items[index - 1].focus(); else input.focus(); }
  });
  dialog.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && selected.size > 0) { e.preventDefault(); submit(); }
  });

  overlay.querySelector('.forward-close').addEventListener('click', () => close());
  overlay.querySelector('.forward-cancel').addEventListener('click', () => close());
  sendBtn.addEventListener('click', submit);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  const offs = [
    on('users', refresh),
    on('presence', refresh),
    on('rooms', refresh),
    on('dms', refresh),
    on('messages', d => { if (d?.type === 'remove' && d.id === m.id) close(); }),
  ];

  document.body.append(overlay);
  rowNode.classList.add('menu-open');   // Keep row tint and highlight visible while the dialog stays open.
  const close = overlays.open({
    element: dialog,
    outsideCloses: false,
    onClose: () => {
      offs.forEach(off => off());
      overlay.remove();
      live(rowNode).classList.remove('menu-open');
    },
  });

  renderList();
  // On touch screens, do not auto-focus search so the soft keyboard does not cover the target list.
  if (!overlays.isTouch()) input.focus();
}
