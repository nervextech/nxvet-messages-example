// The page. It talks only to the small server on this computer (same origin), never to NxVET
// directly, and it writes other people's words into the page as text, never as HTML.
import {
  MAX_TEXT, buildConversations, conversationFor, dayLabel, deliverySummary, duration, initials, listTime, mergeMessages,
  newClientMessageId, origin, preview, recipients, senderName, timeLabel, toBase64,
} from './logic.js';
import { RecordingError, canRecord, startRecording } from './audio.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of children) if (child) node.append(child);
  return node;
};

const state = {
  me: null, people: [], groups: [], messages: [], nextBefore: null,
  openKey: null, extra: null,          // extra: a conversation opened from "New message" with no messages yet
  fresh: new Set(),                    // messages that arrived unread while their conversation is open: shown as "New"
  filter: '', sending: false, clip: null, recorder: null,
  draftId: null,                       // the clientMessageId of the message being composed: reused if a send is retried
  waitUntil: 0,
};

class RequestError extends Error {
  constructor(status, message, retryAfterSeconds = null) { super(message); this.status = status; this.retryAfterSeconds = retryAfterSeconds; }
}

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  } catch {
    throw new RequestError(0, 'The program on this computer did not answer. Is it still running?');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new RequestError(response.status, data.error || 'That did not work. Try again.', data.retryAfterSeconds ?? null);
  return data;
}

// ── small helpers ───────────────────────────────────────────────────────────

let toastTimer = null;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 6000);
}
function banner(text, retry = null) {
  $('banner').hidden = !text;
  $('banner-text').textContent = text || '';
  $('banner-retry').hidden = !retry;
  $('banner-retry').onclick = retry;
}
const STATUS = { connecting: 'Connecting', live: 'Live', reconnecting: 'Reconnecting', stopped: 'Not connected', lost: 'Not connected', idle: 'Connecting' };
function setStatus(stateName) {
  $('status').dataset.state = stateName;
  $('status-text').textContent = STATUS[stateName] || 'Connecting';
}
const conversations = () => {
  const list = buildConversations(state.messages);
  if (state.extra && !list.some((c) => c.key === state.extra.key)) list.unshift(state.extra);
  return list;
};
const openConversation = () => conversations().find((c) => c.key === state.openKey) || null;
const personFor = (c) => (c?.kind === 'person' ? state.people.find((p) => (c.target?.toUserId ? p.userId === c.target.toUserId : !p.userId && p.name === c.target?.toName)) : null);

// ── the list ────────────────────────────────────────────────────────────────

function renderList() {
  const q = state.filter.trim().toLowerCase();
  const all = conversations();
  const shown = q ? all.filter((c) => c.title.toLowerCase().includes(q) || c.messages.some((m) => (m.text || '').toLowerCase().includes(q))) : all;
  const list = $('conversations');
  const focused = document.activeElement?.dataset?.key;
  list.replaceChildren(...shown.map((c) => {
    const button = el('button', { class: `conversation${c.unread ? ' unread' : ''}`, type: 'button', 'data-key': c.key, 'aria-current': c.key === state.openKey ? 'true' : false,
      onclick: () => open(c.key) },
      el('span', { class: `avatar${c.kind === 'group' ? ' group' : ''}`, 'aria-hidden': 'true', text: initials(c.title) }),
      el('span', { class: 'name', text: c.kind === 'group' ? `${c.title} (group)` : c.title }),
      el('span', { class: 'when', text: c.last ? listTime(c.last.createdAt) : '' }),
      el('span', { class: 'preview', text: `${c.last?.sentByMe ? 'You: ' : ''}${preview(c.last)}` }),
      c.unread ? el('span', { class: 'pill', text: String(c.unread), 'aria-label': `${c.unread} unread` }) : null);
    return el('li', {}, button);
  }));
  if (focused) list.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  $('list-empty').hidden = shown.length > 0;
  $('list-empty').textContent = q ? 'Nothing fits that search.' : 'No messages yet. Start with New message.';
  $('older').hidden = !state.nextBefore;
  const unread = all.reduce((n, c) => n + c.unread, 0);
  document.title = `${unread ? `(${unread}) ` : ''}Messages · NxVET`;
}

// ── the open conversation ───────────────────────────────────────────────────

const rendered = new Map(); // message id -> its element, kept so a playing recording is not replaced

function messageNode(m) {
  const node = el('li', { class: `message${m.sentByMe ? ' mine' : ''}`, 'data-id': m.id });
  const from = el('p', { class: 'from' }, el('span', { class: 'who-name' }), el('span', { class: 'new-tag', text: 'New', hidden: true }));
  const bubble = el('div', { class: 'bubble' });
  const words = el('p', { class: 'words' });
  const listen = el('button', { class: 'button quiet listen', type: 'button' });
  listen.addEventListener('click', () => {
    // The recording is fetched only when someone asks to hear it.
    const audio = el('audio', { controls: true, autoplay: true, preload: 'auto', src: `/api/messages/${encodeURIComponent(m.id)}/audio` });
    audio.setAttribute('aria-label', listen.getAttribute('aria-label'));
    audio.addEventListener('error', () => { audio.replaceWith(el('p', { class: 'meta', text: 'The recording is not available.' })); });
    listen.replaceWith(audio);
    audio.focus();
  });
  bubble.append(words, listen);
  node.append(from, bubble, el('p', { class: 'meta' }));
  return node;
}

function updateMessageNode(node, m) {
  const name = m.sentByMe ? 'You' : senderName(m);
  node.querySelector('.who-name').textContent = name;
  node.querySelector('.new-tag').hidden = !state.fresh.has(m.id);
  const words = node.querySelector('.words');
  words.hidden = !m.text;
  words.textContent = m.text || '';
  const listen = node.querySelector('.listen');
  if (listen) {
    listen.textContent = m.text ? `Listen (${duration(m.durationMs)})` : `Play voice message (${duration(m.durationMs)})`;
    listen.setAttribute('aria-label', `Play the message from ${name}, ${duration(m.durationMs)}`);
  }
  const meta = node.querySelector('.meta');
  const summary = m.sentByMe ? deliverySummary(m) : '';
  meta.replaceChildren(el('time', { datetime: m.createdAt, text: timeLabel(m.createdAt) }), ` · ${origin(m)}`,
    summary ? ' · ' : '', summary ? el('span', { class: /issed/.test(summary) ? 'missed' : '', text: summary }) : '');
}

function renderThread({ scroll = false } = {}) {
  const c = openConversation();
  $('nothing-open').hidden = Boolean(c);
  $('open-thread').hidden = !c;
  $('layout').dataset.view = c ? 'thread' : 'list';
  if (!c) { rendered.clear(); $('messages').replaceChildren(); return; }

  const person = personFor(c);
  $('thread-title').textContent = c.kind === 'group' ? `${c.title} (group)` : c.title;
  $('thread-sub').textContent = c.kind === 'group'
    ? 'Everyone in the group gets it. Those on a badge hear it there.'
    : person ? (person.checkedIn ? 'On a badge now: your message plays there.' : person.userId ? 'Not on a badge: your message waits in their Messages.' : 'Not on a badge, and has no account to read it in.') : '';

  const log = $('messages');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const wanted = new Set(c.messages.map((m) => m.id));
  for (const [id, node] of rendered) if (!wanted.has(id)) { node.remove(); rendered.delete(id); }
  log.querySelectorAll('.day').forEach((d) => d.remove());
  let day = null;
  let previous = null;
  for (const m of c.messages) {
    let node = rendered.get(m.id);
    if (!node) { node = messageNode(m); rendered.set(m.id, node); }
    updateMessageNode(node, m);
    const label = dayLabel(m.createdAt);
    const anchor = previous ? previous.nextSibling : log.firstChild;
    if (label !== day) {
      day = label;
      const heading = el('li', { class: 'day', text: label });
      log.insertBefore(heading, anchor);
      previous = heading;
    }
    if (previous ? previous.nextSibling !== node : log.firstChild !== node) log.insertBefore(node, previous ? previous.nextSibling : log.firstChild);
    previous = node;
  }
  if (c.messages.length === 0 && !log.querySelector('.empty')) log.append(el('li', { class: 'empty', text: 'No messages with them yet.' }));
  if (c.messages.length > 0) log.querySelector('.empty')?.remove();
  if (scroll || nearBottom) log.scrollTop = log.scrollHeight;
  renderComposer(c, person);
  markRead(c);
}

function renderComposer(c, person) {
  const cannot = !c.target ? 'This came from a badge nobody was checked in on, so there is nobody to answer.'
    : person && !person.checkedIn && !person.userId ? `${c.title} is not on a badge and has no account, so a message would not reach them.` : '';
  $('composer-note').hidden = !cannot;
  $('composer-note').textContent = cannot;
  const recording = Boolean(state.recorder);
  $('recording').hidden = !recording;
  $('clip').hidden = recording || !state.clip;
  $('typing').hidden = recording || Boolean(state.clip) || Boolean(cannot);
  const text = $('text').value;
  const waiting = Date.now() < state.waitUntil;
  $('send').disabled = state.sending || waiting || !text.trim();
  $('send').textContent = state.sending ? 'Sending' : 'Send';
  $('clip-send').disabled = state.sending || waiting;
  $('record').hidden = !canRecord();
  $('record').disabled = state.sending;
  $('count').textContent = `${text.length} of ${MAX_TEXT}`;
  $('count').classList.toggle('near', text.length > MAX_TEXT - 30);
}

function showSendError(text) {
  $('composer-error').hidden = !text;
  $('composer-error').textContent = text || '';
}

let reading = false;
async function markRead(c) {
  // Only when someone is looking: a conversation open in a background tab stays unread.
  if (reading || document.visibilityState !== 'visible' || !document.hasFocus()) return;
  const ids = c.messages.filter((m) => m.unread).map((m) => m.id);
  if (ids.length === 0) return;
  reading = true;
  for (const id of ids) state.fresh.add(id);
  try {
    await api('POST', '/api/read', { ids });
    state.messages = state.messages.map((m) => (ids.includes(m.id) ? { ...m, unread: false } : m));
    renderList();
    renderThread();
  } catch { /* it stays unread and is tried again on the next change */ } finally { reading = false; }
}

function open(key, { focus = true } = {}) {
  if (state.openKey !== key) {
    stopRecording(true);
    discardClip();
    state.fresh.clear();
    rendered.clear();
    $('messages').replaceChildren();
    $('text').value = '';
    state.draftId = null;
    showSendError('');
  }
  state.openKey = key;
  // The address remembers which conversation is open, so a reload comes back to it.
  history.replaceState(null, '', `#${encodeURIComponent(key)}`);
  renderList();
  renderThread({ scroll: true });
  if (focus) $('thread-title').focus();
}

function close() {
  const key = state.openKey;
  stopRecording(true);
  state.openKey = null;
  history.replaceState(null, '', location.pathname);
  renderList();
  renderThread();
  (document.querySelector(`.conversation[data-key="${CSS.escape(key || '')}"]`) || $('new')).focus();
}

// ── sending ─────────────────────────────────────────────────────────────────

async function send(content) {
  const c = openConversation();
  if (!c?.target || state.sending) return;
  state.sending = true;
  state.draftId ||= newClientMessageId(); // the same id on a retry: the badge rings once
  showSendError('');
  renderComposer(c, personFor(c));
  try {
    const result = await api('POST', '/api/messages', { ...c.target, ...content, clientMessageId: state.draftId });
    state.draftId = null;
    $('text').value = '';
    discardClip();
    toast(result.summary || 'Message sent.');
    await load({ quiet: true });
    if (state.extra?.key === c.key) state.extra = null;
    renderThread({ scroll: true });
    $('text').focus();
  } catch (error) {
    if (error.status === 429) {
      const seconds = Math.min(error.retryAfterSeconds || 30, 120);
      state.waitUntil = Date.now() + seconds * 1000;
      showSendError(`Too many messages in a short time. You can send again in ${seconds} seconds. Your message is kept.`);
      setTimeout(() => { showSendError(''); const now = openConversation(); if (now) renderComposer(now, personFor(now)); }, seconds * 1000);
    } else {
      showSendError(`${error.message} Your message is kept: you can send it again.`);
    }
  } finally {
    state.sending = false;
    const now = openConversation();
    if (now) renderComposer(now, personFor(now));
  }
}

function discardClip() {
  if (state.clip) URL.revokeObjectURL(state.clip.url);
  state.clip = null;
  $('clip-audio').removeAttribute('src');
}

function stopRecording(cancel = false) {
  if (!state.recorder) return;
  if (cancel) state.recorder.cancel(); else state.recorder.stop();
}

async function record() {
  showSendError('');
  try {
    const recorder = await startRecording({ onTick: (ms) => { $('recording-time').textContent = duration(ms); } });
    state.recorder = recorder;
    state.draftId = null;
    $('recording-time').textContent = '0:00';
    renderComposer(openConversation(), personFor(openConversation()));
    $('recording-stop').focus();
    const { bytes, type } = await recorder.done;
    state.clip = { bytes, url: URL.createObjectURL(new Blob([bytes], { type })) };
    $('clip-audio').src = state.clip.url;
  } catch (error) {
    if (error instanceof RecordingError && error.message) showSendError(error.message);
  } finally {
    state.recorder = null;
    const c = openConversation();
    if (c) {
      renderComposer(c, personFor(c));
      (state.clip ? $('clip-send') : $('text')).focus();
    }
  }
}

// ── loading and live updates ────────────────────────────────────────────────

async function load({ quiet = false } = {}) {
  try {
    const page = await api('GET', '/api/messages');
    state.messages = mergeMessages(state.messages, page.messages || []);
    if (state.nextBefore === null || !quiet) state.nextBefore = page.nextBefore || null;
    banner('');
    renderList();
    renderThread();
  } catch (error) {
    if (!quiet) banner(error.message, () => start());
  }
}

async function loadOlder() {
  if (!state.nextBefore) return;
  $('older').disabled = true;
  try {
    const page = await api('GET', `/api/messages?before=${encodeURIComponent(state.nextBefore)}`);
    state.messages = mergeMessages(state.messages, page.messages || []);
    state.nextBefore = page.nextBefore || null;
    renderList();
    renderThread();
  } catch (error) { toast(error.message); } finally { $('older').disabled = false; }
}

async function loadState() {
  const s = await api('GET', '/api/state');
  state.me = s.me; state.people = s.people; state.groups = s.groups;
  $('who').textContent = `${s.me.name} at ${s.me.organizationName}`;
  $('presence').disabled = false;
  $('presence').setAttribute('aria-checked', String(Boolean(s.presence?.listening)));
}

let refreshTimer = null;
function listen() {
  const source = new EventSource('/api/events');
  source.addEventListener('status', (e) => setStatus(JSON.parse(e.data).state));
  source.addEventListener('message', (e) => {
    const message = JSON.parse(e.data);
    state.messages = mergeMessages(state.messages, [message]);
    renderList();
    renderThread();
  });
  source.addEventListener('refresh', () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { load({ quiet: true }); loadState().then(() => renderThread()).catch(() => {}); }, 200);
  });
  source.addEventListener('devices', () => { loadState().then(() => { renderThread(); if ($('devices').open) loadDevices(); }).catch(() => {}); });
  source.onerror = () => setStatus('lost'); // the browser reconnects by itself
}

// ── dialogs ─────────────────────────────────────────────────────────────────

function renderPicker() {
  const options = recipients(state.people, state.groups, state.me?.userId, $('picker-filter').value);
  $('picker-list').replaceChildren(...options.map((o) => el('li', {}, el('button', { class: 'choice', type: 'button', disabled: o.disabled,
    onclick: () => {
      const c = conversationFor(o);
      state.extra = c;
      $('picker').close();
      open(c.key);
      $('text').focus();
    } },
    el('span', { class: `avatar${o.kind === 'group' ? ' group' : ''}`, 'aria-hidden': 'true', text: initials(o.name) }),
    el('span', { class: 'name', text: o.kind === 'group' ? `${o.name} (group)` : o.name }),
    el('span', { class: 'detail', text: o.detail })))));
  $('picker-empty').hidden = options.length > 0;
}

async function loadDevices() {
  $('devices-error').hidden = true;
  try {
    const { devices } = await api('GET', '/api/devices');
    $('devices-empty').hidden = devices.length > 0;
    $('devices-empty').textContent = 'This clinic has no devices yet.';
    $('devices-list').replaceChildren(...devices.map((d) => {
      const mine = d.checkIn?.userId && d.checkIn.userId === state.me?.userId;
      const act = async (method, body) => {
        try {
          await api(method, `/api/devices/${encodeURIComponent(d.id)}/check-in`, body);
          toast(method === 'PUT' ? `You are checked in on ${d.name}.` : `Nobody is checked in on ${d.name} now.`);
          await loadDevices();
          await loadState();
          renderThread();
        } catch (error) { $('devices-error').hidden = false; $('devices-error').textContent = error.message; }
      };
      return el('li', { class: 'device-row' },
        el('div', { class: 'info' }, el('p', { class: 'name', text: d.name }), el('p', { class: 'sub', text: d.checkIn ? `${d.checkIn.displayName} is checked in` : 'Nobody checked in' })),
        mine ? null : el('button', { class: 'button', type: 'button', text: 'Check me in', 'aria-label': `Check me in on ${d.name}`, onclick: () => act('PUT', { userId: state.me.userId }) }),
        d.checkIn ? el('button', { class: 'button quiet', type: 'button', text: 'Check out', 'aria-label': `Check ${d.checkIn.displayName} out of ${d.name}`, onclick: () => act('DELETE') }) : null);
    }));
  } catch (error) { $('devices-error').hidden = false; $('devices-error').textContent = error.message; }
}

// ── wiring ──────────────────────────────────────────────────────────────────

$('filter').addEventListener('input', (e) => { state.filter = e.target.value; renderList(); });
$('older').addEventListener('click', loadOlder);
$('back').addEventListener('click', close);
$('new').addEventListener('click', () => { $('picker-filter').value = ''; renderPicker(); $('picker').showModal(); $('picker-filter').focus(); });
$('picker-filter').addEventListener('input', renderPicker);
$('open-devices').addEventListener('click', () => { $('devices').showModal(); loadDevices(); });
$('presence').addEventListener('click', async () => {
  const on = $('presence').getAttribute('aria-checked') !== 'true';
  $('presence').disabled = true;
  try {
    await api(on ? 'PUT' : 'DELETE', '/api/presence');
    $('presence').setAttribute('aria-checked', String(on));
    toast(on ? 'Messages said for you on a badge now reach your Messages.' : 'You get badge messages only while you are checked in on a badge.');
  } catch (error) { toast(error.message); } finally { $('presence').disabled = false; }
});
$('text').addEventListener('input', () => { state.draftId = null; const c = openConversation(); if (c) renderComposer(c, personFor(c)); });
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (text && !$('send').disabled) send({ text });
});
$('record').addEventListener('click', record);
$('recording-stop').addEventListener('click', () => stopRecording(false));
$('recording-cancel').addEventListener('click', () => stopRecording(true));
$('clip-send').addEventListener('click', () => { if (state.clip) send({ audioBase64: toBase64(state.clip.bytes) }); });
$('clip-discard').addEventListener('click', () => { discardClip(); state.draftId = null; const c = openConversation(); if (c) { renderComposer(c, personFor(c)); $('text').focus(); } });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.openKey && !document.querySelector('dialog[open]') && window.matchMedia('(max-width: 47.5rem)').matches) close();
});
for (const event of ['visibilitychange', 'focus']) {
  (event === 'focus' ? window : document).addEventListener(event, () => { const c = openConversation(); if (c) markRead(c); });
}

async function start() {
  banner('');
  try {
    await loadState();
    await load();
  } catch (error) {
    banner(error.message, () => start());
    return;
  }
  const wanted = decodeURIComponent(location.hash.slice(1));
  if (wanted && !state.openKey && conversations().some((c) => c.key === wanted)) open(wanted, { focus: false });
  if (!start.listening) { start.listening = true; listen(); }
}
start();
