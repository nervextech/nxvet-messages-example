// The thinking behind the page, with no page in it: how a flat list of messages becomes
// conversations, how states and times are worded, and how a recording becomes a WAV file.
// Kept free of the DOM so it runs in the tests exactly as it runs in the browser.

export const MAX_TEXT = 300;
export const MIN_RECORD_MS = 500;
export const MAX_RECORD_MS = 60_000;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** One identity for a person across messages: the account when there is one, else the name. */
export const partyKey = (userId, name) => (userId ? `u:${userId}` : `n:${clean(name).toLowerCase()}`);

export const senderName = (m) => clean(m.fromName) || clean(m.fromDeviceName) || 'A badge';

/** Which conversation a message belongs to, seen from the person the key acts as. */
export function conversationOf(m) {
  if (m.toKind === 'group') {
    const name = clean(m.toName) || 'Group';
    return { key: `g:${m.toGroupId || name.toLowerCase()}`, kind: 'group', title: name, target: m.toGroupId ? { toGroupId: m.toGroupId } : null };
  }
  if (m.sentByMe) {
    const name = clean(m.toName) || 'Someone';
    return { key: `p:${partyKey(m.toUserId, name)}`, kind: 'person', title: name, target: m.toUserId ? { toUserId: m.toUserId } : { toName: name } };
  }
  const name = senderName(m);
  // A badge nobody is checked in on has a name but is nobody to answer.
  const answerable = Boolean(m.fromUserId) || Boolean(clean(m.fromName));
  return { key: `p:${partyKey(m.fromUserId, name)}`, kind: 'person', title: name,
    target: !answerable ? null : m.fromUserId ? { toUserId: m.fromUserId } : { toName: name } };
}

/** Conversations, the most recent first. Messages may come in any order and with repeats. */
export function buildConversations(messages) {
  const byKey = new Map();
  const seen = new Set();
  const ordered = [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  for (const m of ordered) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const where = conversationOf(m);
    let c = byKey.get(where.key);
    if (!c) byKey.set(where.key, (c = { ...where, messages: [], unread: 0, last: m }));
    c.messages.push(m);
    c.last = m;
    c.title = where.title; // the latest name wins (a person or a group can be renamed)
    if (where.target) c.target = where.target;
    if (m.unread) c.unread++;
  }
  return [...byKey.values()].sort((a, b) => b.last.createdAt.localeCompare(a.last.createdAt));
}

/** Puts newer copies of messages into a list, by id. Returns a new list. */
export function mergeMessages(existing, incoming) {
  const byId = new Map(existing.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()];
}

/** The conversation for someone picked in "New message", before any message exists. */
export function conversationFor(target) {
  if (target.kind === 'group') return { key: `g:${target.id}`, kind: 'group', title: target.name, target: { toGroupId: target.id }, messages: [], unread: 0, last: null };
  return { key: `p:${partyKey(target.userId, target.name)}`, kind: 'person', title: target.name,
    target: target.userId ? { toUserId: target.userId } : { toName: target.name }, messages: [], unread: 0, last: null };
}

/** Who a new message can go to: groups first, then people, never yourself. */
export function recipients(people, groups, selfUserId, query = '') {
  const q = clean(query).toLowerCase();
  const fits = (name) => !q || name.toLowerCase().split(' ').some((w) => w.startsWith(q)) || name.toLowerCase().includes(q);
  const out = [];
  for (const g of groups || []) {
    const others = (g.members || []).filter((p) => !p.userId || p.userId !== selfUserId);
    if (fits(g.name)) out.push({ kind: 'group', id: g.id, name: g.name, detail: others.length ? others.map((p) => p.name).join(', ') : 'Nobody else in it yet', disabled: others.length === 0 });
  }
  for (const p of people || []) {
    if (p.userId && p.userId === selfUserId) continue;
    if (!fits(p.name)) continue;
    // A check-in name has no Messages inbox: it can only be reached on a badge.
    const reachable = p.checkedIn || Boolean(p.userId);
    out.push({ kind: 'person', userId: p.userId || null, name: p.name,
      detail: [p.role, p.checkedIn ? 'on a badge now' : reachable ? 'not on a badge: it will wait in their Messages' : 'not on a badge and has no account'].filter(Boolean).join(' · '),
      disabled: !reachable });
  }
  return out;
}

const STATES = {
  heard: 'Heard on their badge', read: 'Read', waiting: 'On their badge, not played yet', sending: 'On its way to their badge',
  missed: 'Missed on their badge', inbox: 'In their Messages',
};
export const stateLabel = (state) => STATES[state] || '';

/** How far a message you sent got, in a few words. */
export function deliverySummary(m) {
  const r = m.recipients || [];
  if (r.length === 0) return '';
  if (r.length === 1) return stateLabel(r[0].state);
  const count = (s) => r.filter((x) => x.state === s).length;
  const parts = [];
  if (count('heard')) parts.push(`${count('heard')} heard it`);
  if (count('read')) parts.push(`${count('read')} read it`);
  const waiting = count('waiting') + count('sending') + count('inbox');
  if (waiting) parts.push(`${waiting} not yet`);
  if (count('missed')) parts.push(`${count('missed')} missed it`);
  return parts.join(', ');
}

export function origin(m) {
  if (m.source === 'portal') return 'from the Messages page';
  if (m.source === 'api') return 'from an app';
  return clean(m.fromDeviceName) ? `on ${clean(m.fromDeviceName)}` : 'on a badge';
}

export function duration(ms) {
  const s = Math.max(1, Math.round((ms || 0) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const preview = (m) => (!m ? 'No messages yet' : clean(m.text) || `Voice message, ${duration(m.durationMs)}`);

export function initials(name) {
  const words = clean(name).split(' ').filter(Boolean);
  return ((words[0]?.[0] || '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "Today", "Yesterday" or the date: the heading between days in a thread. */
export function dayLabel(iso, now = new Date(), locale = undefined) {
  const d = new Date(iso);
  if (sameDay(d, now)) return 'Today';
  if (sameDay(d, new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return 'Yesterday';
  return d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

export const timeLabel = (iso, locale = undefined) => new Date(iso).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });

/** In the list: the time today, else the short date. */
export function listTime(iso, now = new Date(), locale = undefined) {
  const d = new Date(iso);
  return sameDay(d, now) ? timeLabel(iso, locale) : d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

/** A new id for a send. The same id is reused when that send is tried again. */
export function newClientMessageId(random = globalThis.crypto) {
  return random?.randomUUID ? random.randomUUID() : `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Sound as a WAV file: 16-bit, mono. `samples` is a Float32Array of values from -1 to 1. */
export function encodeWav(samples, sampleRate = 16000) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

/** Bytes as base64, in pieces so a long recording does not overflow the call stack. */
export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** True when nearly every sample is silence: the microphone gave nothing. */
export function isSilent(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 16) peak = Math.max(peak, Math.abs(samples[i]));
  return peak < 0.004;
}
