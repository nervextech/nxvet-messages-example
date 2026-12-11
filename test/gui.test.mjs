// The browser app: its logic as the browser runs it, and its local server over real HTTP against
// the stand-in NxVET server. What must hold: the key never leaves the server, other sites cannot
// use it, one NxVET stream serves every tab, and a retried send is one message.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { NxVetClient } from '../src/client.mjs';
import { createGuiServer } from '../gui/server.mjs';
import { inspectWav } from '../src/wav.mjs';
import * as logic from '../gui/public/logic.js';
import { DEVICE, GROUP, KEY, MARIA, ME, startMockServer, tinyWav, until } from './mock-server.mjs';

// ── logic ───────────────────────────────────────────────────────────────────

const msg = (over = {}) => ({
  id: over.id || `m-${Math.random().toString(36).slice(2)}`, createdAt: '2026-12-08T15:00:00Z', source: 'device',
  fromUserId: MARIA, fromName: 'Maria Lopez', fromDeviceName: 'Room 1', toKind: 'person', toUserId: ME, toGroupId: null, toName: 'Alex Rivera',
  text: 'Room 2 please', durationMs: 1800, sentByMe: false, toMe: true, unread: false, recipients: [], ...over,
});

test('logic: messages become conversations, newest first, each message once', () => {
  const list = logic.buildConversations([
    msg({ id: 'a', createdAt: '2026-12-08T10:00:00Z', unread: true }),
    msg({ id: 'b', createdAt: '2026-12-08T11:00:00Z', sentByMe: true, toMe: false, fromUserId: ME, toUserId: MARIA, toName: 'Maria Lopez' }),
    msg({ id: 'c', createdAt: '2026-12-08T12:00:00Z', toKind: 'group', toGroupId: GROUP, toName: 'DVMs', unread: true }),
    msg({ id: 'd', createdAt: '2026-12-08T09:00:00Z', fromUserId: null, fromName: 'Sam Patel', fromDeviceName: 'Treatment' }),
    msg({ id: 'a', createdAt: '2026-12-08T10:00:00Z', unread: true }), // the same message again (a page overlap)
  ]);
  assert.deepEqual(list.map((c) => [c.kind, c.title, c.messages.map((m) => m.id).join(''), c.unread]),
    [['group', 'DVMs', 'c', 1], ['person', 'Maria Lopez', 'ab', 1], ['person', 'Sam Patel', 'd', 0]]);
  assert.deepEqual(list[0].target, { toGroupId: GROUP });
  assert.deepEqual(list[1].target, { toUserId: MARIA }, 'what I sent her and what she sent me are one conversation');
  assert.deepEqual(list[2].target, { toName: 'Sam Patel' }, 'someone with no account is answered by name');
});

test('logic: a badge nobody was checked in on is nobody to answer', () => {
  const [c] = logic.buildConversations([msg({ fromUserId: null, fromName: null, fromDeviceName: 'Room 4' })]);
  assert.equal(c.title, 'Room 4');
  assert.equal(c.target, null);
});

test('logic: a newer copy of a message replaces the old one', () => {
  const merged = logic.mergeMessages([msg({ id: 'a', unread: true }), msg({ id: 'b' })], [msg({ id: 'a', unread: false }), msg({ id: 'c' })]);
  assert.deepEqual(merged.map((m) => [m.id, m.unread]), [['a', false], ['b', false], ['c', false]]);
});

test('logic: who a new message can go to, and why not', () => {
  const people = [{ userId: ME, name: 'Alex Rivera' }, { userId: MARIA, name: 'Maria Lopez', role: 'DVM', checkedIn: true },
    { userId: null, name: 'Sam Patel', role: 'Technician', checkedIn: false }, { userId: 'u-3', name: 'Maria Santos', checkedIn: false }];
  const groups = [{ id: GROUP, name: 'DVMs', members: [{ userId: MARIA, name: 'Maria Lopez' }, { userId: ME, name: 'Alex Rivera' }] }, { id: 'g-2', name: 'Just me', members: [{ userId: ME, name: 'Alex Rivera' }] }];
  const all = logic.recipients(people, groups, ME);
  assert.deepEqual(all.map((o) => `${o.name}${o.disabled ? ' (no)' : ''}`), ['DVMs', 'Just me (no)', 'Maria Lopez', 'Sam Patel (no)', 'Maria Santos']);
  assert.match(all[2].detail, /DVM · on a badge now/);
  assert.match(all[3].detail, /not on a badge and has no account/);
  assert.match(all[4].detail, /wait in their Messages/);
  assert.deepEqual(logic.recipients(people, groups, ME, 'san').map((o) => o.name), ['Maria Santos']);
  assert.deepEqual(logic.conversationFor(all[0]).target, { toGroupId: GROUP });
  assert.deepEqual(logic.conversationFor(all[2]).key, logic.buildConversations([msg()])[0].key, 'picking her opens the conversation that already exists');
});

test('logic: how far a sent message got, in words', () => {
  assert.equal(logic.deliverySummary(msg({ recipients: [{ state: 'heard' }] })), 'Heard on their badge');
  assert.equal(logic.deliverySummary(msg({ recipients: [{ state: 'missed' }] })), 'Missed on their badge');
  assert.equal(logic.deliverySummary(msg({ recipients: [{ state: 'heard' }, { state: 'heard' }, { state: 'inbox' }, { state: 'missed' }] })), '2 heard it, 1 not yet, 1 missed it');
  assert.equal(logic.deliverySummary(msg({ recipients: [] })), '');
  assert.equal(logic.origin(msg({ source: 'api' })), 'from an app');
  assert.equal(logic.origin(msg({ source: 'portal' })), 'from the Messages page');
  assert.equal(logic.origin(msg({ fromDeviceName: ' ' })), 'on a badge');
  assert.equal(logic.origin(msg({ source: 'device', fromDeviceName: 'Room 3' })), 'on Room 3');
});

test('logic: times, days, initials and previews', () => {
  const now = new Date(2026, 11, 8, 15, 0);
  assert.equal(logic.dayLabel(new Date(2026, 11, 8, 9, 0).toISOString(), now), 'Today');
  assert.equal(logic.dayLabel(new Date(2026, 11, 7, 23, 0).toISOString(), now), 'Yesterday');
  assert.match(logic.dayLabel(new Date(2026, 10, 30, 9, 0).toISOString(), now, 'en-GB'), /Monday.*30 November/);
  assert.match(logic.dayLabel(new Date(2025, 0, 2, 9, 0).toISOString(), now, 'en-GB'), /2025/);
  assert.equal(logic.duration(7200), '0:07');
  assert.equal(logic.duration(61_000), '1:01');
  assert.equal(logic.duration(0), '0:01');
  assert.equal(logic.initials('maria lopez'), 'ML');
  assert.equal(logic.initials('DVMs'), 'D');
  assert.equal(logic.initials(''), '?');
  assert.equal(logic.preview(msg({ text: null, durationMs: 7200 })), 'Voice message, 0:07');
  assert.equal(logic.preview(null), 'No messages yet');
});

test('logic: a recording becomes a WAV the API takes', () => {
  const samples = new Float32Array(16000).map((_, i) => Math.sin(i / 10) * 0.5);
  samples[0] = 2; samples[1] = -2; // out of range is clipped, not wrapped
  const wav = logic.encodeWav(samples, 16000);
  assert.deepEqual(inspectWav(Buffer.from(wav)), { sampleRate: 16000, channels: 1, bitsPerSample: 16, float: false, durationMs: 1000 });
  const view = new DataView(wav.buffer);
  assert.deepEqual([view.getInt16(44, true), view.getInt16(46, true)], [32767, -32768]);
  assert.equal(Buffer.from(logic.toBase64(new Uint8Array(100_000).map((_, i) => i % 251)), 'base64').length, 100_000);
  assert.equal(logic.isSilent(new Float32Array(16000)), true);
  assert.equal(logic.isSilent(samples), false);
  assert.match(logic.newClientMessageId(), /^[\w-]{8,64}$/);
  assert.match(logic.newClientMessageId(null), /^[\w-]{8,64}$/);
});

// ── the local server ────────────────────────────────────────────────────────

let mock;
let gui;
let cookie;
before(async () => { mock = await startMockServer(); });
after(async () => { await gui?.close(); await mock.close(); });
beforeEach(async () => {
  await gui?.close();
  mock.closeStreams();
  Object.assign(mock.state, { requests: [], messages: [], events: [], streamRequests: [], failNext: [], streamStatus: null, sendLimit: Infinity, sends: 0, resumable: true, presence: null, checkIns: {}, seq: 100 });
  mock.state.byClientId.clear();
  gui = await createGuiServer({ client: new NxVetClient({ apiKey: KEY, baseUrl: mock.url, sleep: () => Promise.resolve() }), streamOptions: { minDelayMs: 5, maxDelayMs: 40 }, idleMs: 60 });
  const page = await fetch(gui.url);
  cookie = page.headers.getSetCookie()[0].split(';')[0];
});

const call = (method, path, body, headers = {}) => fetch(gui.url + path, {
  method, body: body === undefined ? undefined : JSON.stringify(body),
  headers: { cookie, ...(method === 'GET' ? {} : { origin: gui.url, 'content-type': 'application/json' }), ...headers },
});

/** Opens the page's event feed and collects what it sends. */
async function tab() {
  const controller = new AbortController();
  const response = await fetch(`${gui.url}/api/events`, { headers: { cookie }, signal: controller.signal });
  const events = [];
  (async () => {
    let buffer = '';
    try {
      for await (const chunk of response.body) {
        buffer += Buffer.from(chunk).toString();
        for (let i; (i = buffer.indexOf('\n\n')) >= 0; buffer = buffer.slice(i + 2)) {
          const frame = buffer.slice(0, i);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (event) events.push({ event, data: JSON.parse(data) });
        }
      }
    } catch { /* closed */ }
  })();
  return { events, close: () => controller.abort(), of: (name) => events.filter((e) => e.event === name).map((e) => e.data) };
}

test('server: the page is served with a strict policy, a session cookie, and no key in it', async () => {
  const page = await fetch(gui.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/);
  assert.match(page.headers.getSetCookie()[0], /^nxmsg_session=[\w-]{20,}; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  for (const file of ['/', '/app.js', '/logic.js', '/audio.js', '/app.css', '/favicon.svg']) {
    const res = await fetch(gui.url + file);
    assert.equal(res.status, 200, file);
    assert.ok(!(await res.text()).includes(KEY), `${file} must not hold the API key`);
  }
  assert.equal((await fetch(`${gui.url}/server.mjs`)).status, 404);
  assert.equal((await fetch(`${gui.url}/../package.json`)).status, 404);
  assert.equal((await fetch(`${gui.url}/app.js`, { method: 'POST' })).status, 404);
});

test('server: the page has no inline script or style for the policy to block', () => {
  const html = fs.readFileSync(new URL('../gui/public/index.html', import.meta.url), 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'no inline script');
  assert.ok(!/<style|\sstyle=|\son[a-z]+=/.test(html), 'no inline style or handler');
  const js = fs.readFileSync(new URL('../gui/public/app.js', import.meta.url), 'utf8');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js), 'other people\'s words go in as text, never as HTML');
});

test('server: another site cannot use it', async () => {
  const state = () => fetch(`${gui.url}/api/state`, { headers: { cookie } });
  assert.equal((await state()).status, 200);
  assert.equal((await fetch(`${gui.url}/api/state`)).status, 401, 'no session cookie');
  assert.equal((await fetch(`${gui.url}/api/state`, { headers: { cookie: 'nxmsg_session=guess' } })).status, 401);
  // A web page on another site that points its own domain name at 127.0.0.1 (DNS rebinding) arrives
  // with that name as the Host. fetch() will not fake a Host header, so this one is a raw request.
  const rebound = await new Promise((resolve, reject) => {
    const { hostname, port } = new URL(gui.url);
    http.get({ hostname, port, path: '/api/state', headers: { host: 'evil.example', cookie } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(rebound, 421, 'a name pointed at 127.0.0.1');
  assert.equal((await fetch(`${gui.url}/api/state`, { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);
  const send = (headers) => fetch(`${gui.url}/api/messages`, { method: 'POST', body: JSON.stringify({ toUserId: MARIA, text: 'hi' }), headers: { cookie, 'content-type': 'application/json', ...headers } });
  assert.equal((await send({})).status, 403, 'a change with no origin');
  assert.equal((await send({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await send({ origin: gui.url })).status, 200);
  assert.equal(mock.state.sends, 1);
});

test('server: state names you, the people, the groups and presence', async () => {
  const state = await (await call('GET', '/api/state')).json();
  assert.deepEqual(state.me, { userId: ME, name: 'Alex Rivera', organizationName: 'Example Vet' });
  assert.equal(state.people.length, 4);
  assert.equal(state.groups[0].name, 'DVMs');
  assert.equal(state.presence.listening, false);
});

test('server: send text, a recording, and the same message twice', async () => {
  const first = await (await call('POST', '/api/messages', { toUserId: MARIA, text: '  Room 2 is ready  ', clientMessageId: 'draft-0001' })).json();
  assert.equal(first.summary, 'Message sent to Maria Lopez.');
  assert.equal(mock.state.messages.at(-1).text, 'Room 2 is ready');
  const again = await (await call('POST', '/api/messages', { toUserId: MARIA, text: 'Room 2 is ready', clientMessageId: 'draft-0001' })).json();
  assert.equal(again.duplicate, true);
  assert.equal(mock.state.sends, 1, 'a retry from the page is one message');

  const wav = Buffer.from(tinyWav({ seconds: 2 })).toString('base64');
  assert.equal((await call('POST', '/api/messages', { toGroupId: GROUP, audioBase64: wav })).status, 200);
  assert.ok(mock.state.messages.at(-1).audioBytes > 60_000);
  assert.equal(mock.calls('POST', '/staff-messages/audio').at(-1).rawBytes, Buffer.from(wav, 'base64').length, 'passed on to NxVET as raw bytes');
  const stereo = Buffer.from(tinyWav({ seconds: 1, channels: 2, format: 3, bits: 32, sampleRate: 48000 })).toString('base64');
  assert.equal((await call('POST', '/api/messages', { toGroupId: GROUP, audioBase64: stereo })).status, 200, 'stereo float is fine now');
  const browser = fs.readFileSync(new URL('./fixtures/chrome-tone.webm', import.meta.url));
  assert.equal((await call('POST', '/api/messages', { toUserId: MARIA, audioBase64: browser.toString('base64') })).status, 200, 'what Chrome records');
  const passed = mock.calls('POST', '/staff-messages/audio').at(-1);
  assert.equal(passed.headers['content-type'], 'audio/webm', 'passed on as WebM, not converted');
  assert.equal(passed.rawBytes, browser.length);
  assert.equal((await call('POST', '/api/messages', { toName: 'Sam Patel', text: 'By name' })).status, 200);
  assert.equal(mock.state.messages.at(-1).toName, 'Sam Patel');
});

test('server: what cannot be sent is refused here, with the reason', async () => {
  const refuse = async (body, pattern, status = 400) => {
    const res = await call('POST', '/api/messages', body);
    assert.equal(res.status, status, JSON.stringify(body).slice(0, 60));
    assert.match((await res.json()).error, pattern);
  };
  const before = mock.state.sends;
  await refuse({ text: 'hi' }, /Choose who/);
  await refuse({ toUserId: 'not-an-id', text: 'hi' }, /not a person id/);
  await refuse({ toUserId: MARIA, text: '   ' }, /Type a message or record one/);
  await refuse({ toUserId: MARIA, text: 'x'.repeat(301) }, /300 characters/);
  await refuse({ toUserId: MARIA, audioBase64: 'not base64!' }, /could not be read/);
  await refuse({ toUserId: MARIA, audioBase64: Buffer.from(tinyWav({ format: 7, bits: 8 })).toString('base64') }, /μ-law/);
  await refuse({ toUserId: MARIA, audioBase64: Buffer.from(tinyWav({ seconds: 0.1 })).toString('base64') }, /too short/);
  assert.equal(mock.state.sends, before, 'nothing reached NxVET');
  assert.equal((await fetch(`${gui.url}/api/messages`, { method: 'POST', body: '{"toUserId":', headers: { cookie, origin: gui.url, 'content-type': 'application/json' } })).status, 400);
  assert.equal((await fetch(`${gui.url}/api/messages`, { method: 'POST', body: 'a=b', headers: { cookie, origin: gui.url, 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await call('GET', '/api/nothing')).status, 404);
});

test('server: NxVET\'s own refusals come through in its words, with how long to wait', async () => {
  const refused = await call('POST', '/api/messages', { toName: 'Nobody', text: 'hi' });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /not on the staff list/);
  mock.state.sendLimit = 0;
  const limited = await call('POST', '/api/messages', { toUserId: MARIA, text: 'hi' });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).retryAfterSeconds, 0);
});

test('server: messages, their audio, and marking read', async () => {
  const m = mock.addMessage();
  const page = await (await call('GET', '/api/messages')).json();
  assert.equal(page.messages[0].id, m.id);
  assert.equal(page.unreadCount, 1);
  const audio = await call('GET', `/api/messages/${m.id}/audio`);
  assert.equal(audio.headers.get('content-type'), 'audio/wav');
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString('ascii', 0, 4), 'RIFF');
  assert.equal((await call('GET', '/api/messages/..%2F..%2Fauth%2Fme/audio')).status, 400, 'an id is an id, not a path');
  assert.equal((await call('GET', '/api/messages?before=tomorrow')).status, 400);
  assert.equal((await (await call('POST', '/api/read', { ids: [m.id] })).json()).unreadCount, 0);
  assert.equal((await call('POST', '/api/read', { ids: [] })).status, 400);
});

test('server: presence and device check-in', async () => {
  assert.equal((await (await call('PUT', '/api/presence')).json()).listening, true);
  assert.equal(mock.state.presence.minutes, 60);
  assert.equal((await (await call('DELETE', '/api/presence')).json()).listening, false);
  assert.equal(mock.state.presence, null);

  assert.deepEqual((await (await call('GET', '/api/devices')).json()).devices, [{ id: DEVICE, serial: 'extero-AB12', name: 'Room 1', checkIn: null }]);
  assert.equal((await (await call('PUT', `/api/devices/${DEVICE}/check-in`, { userId: ME })).json()).checkIn.displayName, 'Alex Rivera');
  assert.equal((await (await call('PUT', `/api/devices/${DEVICE}/check-in`, { name: ' Sam Patel ' })).json()).checkIn.displayName, 'Sam Patel');
  assert.equal((await call('PUT', `/api/devices/${DEVICE}/check-in`, {})).status, 400);
  assert.equal((await (await call('DELETE', `/api/devices/${DEVICE}/check-in`)).json()).checkIn, null);
  // What reached NxVET: the device / check-in names of public API 3.0.0.
  assert.deepEqual(mock.calls('PUT', `/api/nxhub/devices/${DEVICE}/check-in`).map((r) => r.body), [{ userId: ME }, { name: 'Sam Patel' }]);
  assert.equal(mock.calls('DELETE', `/api/nxhub/devices/${DEVICE}/check-in`).length, 1);
  assert.equal(mock.state.requests.filter((r) => /wearer/.test(r.path)).length, 0, 'no call to the old /wearer route');
  // The app's own old routes are gone too.
  assert.equal((await call('GET', '/api/badges')).status, 404);
  assert.equal((await call('PUT', `/api/badges/${DEVICE}/wearer`, { userId: ME })).status, 404);
});

test('server: one NxVET stream for every tab; a new message reaches them all, fetched once', async () => {
  const [a, b] = [await tab(), await tab()];
  await until(() => a.of('status').some((s) => s.state === 'live') && b.of('status').some((s) => s.state === 'live'));
  assert.equal(mock.state.streamRequests.length, 1, 'two tabs, one stream to NxVET');
  assert.ok(a.of('refresh').length >= 1, 'on connect the tabs read the list again');

  const m = mock.addMessage({ text: 'Live one' });
  mock.publish('staff_message', { id: m.id, kind: 'delivery' }); // a burst about the same message
  await until(() => a.of('message').length === 1 && b.of('message').length === 1);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(a.of('message')[0].text, 'Live one');
  assert.equal(a.of('message').length, 1);
  assert.equal(mock.calls('GET', `/staff-messages/${m.id}`).length, 1, 'two notices, two tabs, one fetch');

  mock.publish('staff_message', { id: '00000000-0000-0000-0000-000000000000', kind: 'read' });
  mock.publish('badge_wearer_changed', { deviceId: DEVICE }); // the old event name means nothing now
  mock.publish('device_check_in_changed', { deviceId: DEVICE, deviceSerial: 'extero-AB12', userId: ME, displayName: 'Alex Rivera', source: 'portal' });
  mock.publish('task_created', { taskId: 't' });
  await until(() => a.of('devices').length === 1 && a.of('refresh').length >= 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(a.of('devices').length, 1, 'only device_check_in_changed tells the tabs to reload the devices');
  a.close(); b.close();
});

test('server: the stream closes soon after the last tab and opens again for the next', async () => {
  const first = await tab();
  await until(() => gui.streaming && mock.state.streams.size === 1);
  first.close();
  await until(() => !gui.streaming && mock.state.streams.size === 0, 2000, 'the NxVET stream to close');
  const second = await tab();
  await until(() => second.of('status').some((s) => s.state === 'live'));
  assert.equal(mock.state.streamRequests.length, 2);
  second.close();
});

test('server: a dropped NxVET stream shows as reconnecting, then live, and the tabs catch up', async () => {
  const t = await tab();
  await until(() => t.of('status').some((s) => s.state === 'live'));
  const refreshes = t.of('refresh').length;
  mock.dropStreams();
  await until(() => t.of('status').some((s) => s.state === 'reconnecting'));
  await until(() => t.of('status').at(-1).state === 'live' && t.of('refresh').length > refreshes);
  t.close();
});

test('server: a refused key shows as stopped instead of retrying forever', async () => {
  mock.state.streamStatus = 402;
  const t = await tab();
  await until(() => t.of('status').some((s) => s.state === 'stopped'));
  assert.match(t.of('status').find((s) => s.state === 'stopped').detail, /402/);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mock.state.streamRequests.length, 1);
  t.close();
});

test('server: presence switched on in the page is renewed when the stream reconnects, and removed on close', async () => {
  await call('PUT', '/api/presence');
  const t = await tab();
  await until(() => mock.calls('PUT', '/presence').length >= 2, 2000, 'a renewal on connect');
  t.close();
  await gui.close();
  assert.equal(mock.state.presence, null);
  gui = null;
});

test('server: presence that was already on (the assistant is using it) is shown, renewed if asked, and never removed by closing', async () => {
  mock.state.presence = { minutes: 60 }; // switched on by something else before this server started
  assert.equal((await (await call('GET', '/api/state')).json()).presence.listening, true);
  const t = await tab();
  await until(() => t.of('status').some((s) => s.state === 'live'));
  assert.equal((await (await call('PUT', '/api/presence')).json()).listening, true); // the switch pressed while already on
  // Its owner stops and removes it. At the next reconnect this server brings it back.
  mock.state.presence = null;
  mock.closeStreams();
  await until(() => mock.state.presence !== null, 2000, 'presence to come back on reconnect');
  t.close();
  await gui.close();
  gui = null;
  assert.deepEqual(mock.state.presence, { minutes: 60 }, 'still on: the assistant keeps getting badge messages');
});

test('server: switching presence off in the page is the person\'s own choice and is honoured', async () => {
  mock.state.presence = { minutes: 60 };
  assert.equal((await (await call('DELETE', '/api/presence')).json()).listening, false);
  assert.equal(mock.state.presence, null);
});

test('cli: gui starts the server, says where, and stops cleanly', async () => {
  const { run } = await import('../src/cli.mjs');
  let out = '';
  const controller = new AbortController();
  const done = run(['gui', '--port', '0', '--no-open'], { client: new NxVetClient({ apiKey: KEY, baseUrl: mock.url }), stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} }, signal: controller.signal });
  await until(() => /http:\/\/127\.0\.0\.1:\d+/.test(out));
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)[0];
  assert.equal((await fetch(url)).status, 200);
  assert.match(out, /Messages for Example Vet/);
  controller.abort();
  assert.equal(await done, 0);
  await assert.rejects(fetch(url), 'the port is closed');
  const bad = await run(['gui', '--port', 'eighty'], { client: new NxVetClient({ apiKey: KEY, baseUrl: mock.url }), stdout: { write: () => {} }, stderr: { write: (s) => { out += s; } } });
  assert.equal(bad, 2);
});
