// The client, the event stream, the feed, the assistant and the command line against a stand-in
// server (mock-server.mjs) over real HTTP: retries, resume, reset, limits, and what must never happen twice.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { ApiError, NxVetClient } from '../src/client.mjs';
import { EventStream } from '../src/stream.mjs';
import { MessageFeed } from '../src/feed.mjs';
import { Assistant } from '../src/assistant.mjs';
import { run } from '../src/cli.mjs';
import { DEVICE, GROUP, KEY, MARIA, ME, ORG, startMockServer, tinyWav, until } from './mock-server.mjs';

let server;
const opened = [];
const noSleep = () => Promise.resolve();
const client = (over = {}) => new NxVetClient({ apiKey: KEY, baseUrl: server.url, sleep: noSleep, ...over });
const fastStream = { minDelayMs: 5, maxDelayMs: 40 };

before(async () => { server = await startMockServer(); });
after(async () => { for (const s of opened) s.stop(); await server.close(); });
beforeEach(() => {
  for (const s of opened.splice(0)) s.stop();
  server.closeStreams();
  Object.assign(server.state, { requests: [], messages: [], events: [], streamRequests: [], failNext: [], streamStatus: null,
    sendLimit: Infinity, sends: 0, resumable: true, presence: null, checkIns: {}, seq: 100 });
  server.state.byClientId.clear();
});

function feedOf(c, options = {}) {
  const feed = new MessageFeed({ client: c, streamOptions: fastStream, ...options });
  opened.push(feed);
  const got = [];
  feed.on('message', (m) => got.push(m));
  feed.on('error', () => {});
  return { feed, got };
}

// ── client ──────────────────────────────────────────────────────────────────

test('client: who the key is, fetched once', async () => {
  const c = client();
  assert.deepEqual(await c.me(), { userId: ME, organizationId: ORG, organizationName: 'Example Vet', email: 'alex@example.com' });
  await c.me();
  assert.equal(server.calls('GET', '/api/auth/me').length, 1);
});

test('client: the key travels as a bearer header and never shows when the client is printed', async () => {
  const c = client();
  await c.me();
  assert.equal(server.state.requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.ok(!JSON.stringify(c).includes(KEY));
  assert.ok(!(await import('node:util')).inspect(c).includes(KEY));
});

test('client: a read is retried through a 503, a dropped connection and a 429', async () => {
  const c = client();
  await c.me();
  server.state.failNext = [503, 'drop', 429];
  assert.equal((await c.directory()).people.length, 4);
  assert.equal(server.calls('GET', '/staff-groups').length, 4);
});

test('client: it gives up after the retries and says why', async () => {
  const c = client({ maxRetries: 2 });
  await c.me();
  server.state.failNext = [503, 503, 503, 503, 503];
  await assert.rejects(c.unreadCount(), (e) => e instanceof ApiError && e.status === 503 && /injected 503/.test(e.message));
  assert.equal(server.calls('GET', '/unread-count').length, 3);
});

test('client: errors a retry cannot fix are not retried', async () => {
  for (const [status, text] of [[401, /not accepted/], [402, /no plan/], [403, /injected 403/]]) {
    const c = client();
    await c.me();
    server.state.requests = [];
    server.state.failNext = [status];
    await assert.rejects(c.unreadCount(), (e) => e.status === status && text.test(e.message));
    assert.equal(server.state.requests.length, 1, 'one attempt');
  }
  await assert.rejects(new NxVetClient({ apiKey: 'nxvet_sk_wrong_key_000', baseUrl: server.url }).me(), /not accepted/);
});

test('client: a request that hangs is cut off at the timeout', async () => {
  const hang = () => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('x'), { name: 'TimeoutError' })), 20));
  await assert.rejects(new NxVetClient({ apiKey: KEY, baseUrl: server.url, fetch: hang, maxRetries: 1, sleep: noSleep }).me(), /timed out/);
});

test('client: a send that fails midway is retried with the same id and delivered once', async () => {
  const c = client();
  await c.me();
  server.state.failNext = ['drop', 503];
  const result = await c.send({ toUserId: MARIA, text: 'Room 2 is ready' });
  assert.equal(result.summary, 'Message sent to Maria Lopez.');
  const sends = server.calls('POST', '/staff-messages').filter((r) => !r.path.endsWith('/read'));
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map((r) => r.body.clientMessageId)).size, 1, 'every attempt carries the same id');
  assert.equal(server.state.sends, 1);
  const again = await c.send({ toUserId: MARIA, text: 'Room 2 is ready', clientMessageId: result.clientMessageId });
  assert.equal(again.duplicate, true);
  assert.equal(server.state.sends, 1, 'the badge rings once');
});

test('client: while another request is sending the same id, it waits and gets that message', async () => {
  const c = client();
  await c.me();
  server.state.failNext = [409, 409];
  const result = await c.send({ toUserId: MARIA, text: 'Once', clientMessageId: 'overlap-1' });
  assert.equal(result.summary, 'Message sent to Maria Lopez.');
  assert.equal(server.state.sends, 1);
  server.state.failNext = [409];
  await assert.rejects(c.unreadCount(), (e) => e.status === 409, 'a conflict on anything else is not retried');
});

test('client: a recording goes up as raw bytes, a message comes back with its audio', async () => {
  const c = client();
  const wav = tinyWav({ seconds: 1 });
  const sent = await c.send({ toName: 'Sam Patel', wav, clientMessageId: 'rec-1' });
  const stored = server.state.messages.at(-1);
  assert.equal(stored.audioBytes, wav.length);
  assert.equal(stored.text, null);
  const request = server.calls('POST', '/staff-messages/audio').at(-1);
  assert.equal(request.headers['content-type'], 'audio/wav');
  assert.equal(request.rawBytes, wav.length, 'the body is the file itself, not base64');
  assert.match(request.path, /toName=Sam\+Patel/);
  assert.match(request.path, /clientMessageId=rec-1/);
  const message = await c.message(sent.messageId);
  assert.equal(message.sentByMe, true);
  assert.equal(await c.message('99999999-9999-4999-8999-999999999999'), null, 'not mine or not there: null, not an error');
  const audio = await c.audio(sent.messageId);
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF');
});

test('client: a recording that fails midway is sent again whole, with the same id, and delivered once', async () => {
  const c = client();
  await c.me();
  const wav = tinyWav({ seconds: 2 });
  server.state.failNext = ['drop', 503];
  await c.send({ toUserId: MARIA, wav, clientMessageId: 'rec-retry' });
  const attempts = server.calls('POST', '/staff-messages/audio');
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every((r) => r.path.includes('clientMessageId=rec-retry') && r.rawBytes === wav.length));
  assert.equal(server.state.sends, 1);
});

test('client: Opus in Ogg or WebM goes up as it is, with its own content type', async () => {
  const c = client();
  for (const [name, type] of [['tone-1_5s.ogg', 'audio/ogg'], ['chrome-tone.webm', 'audio/webm']]) {
    const bytes = fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
    await c.send({ toUserId: MARIA, wav: bytes });
    const request = server.calls('POST', '/staff-messages/audio').at(-1);
    assert.equal(request.headers['content-type'], type, name);
    assert.equal(request.rawBytes, bytes.length, name);
  }
});

test('client: the server refusing a send says so in its own words', async () => {
  await assert.rejects(client().send({ toName: 'Nobody', text: 'hi' }), (e) => e.status === 400 && /not on the staff list/.test(e.message));
});

test('client: inbox, unread, read, check-in and presence', async () => {
  const c = client();
  const first = server.addMessage();
  server.addMessage({ text: 'Second' });
  assert.equal(await c.unreadCount(), 2);
  assert.deepEqual((await c.messages({ unreadOnly: true })).messages.map((m) => m.text), ['Second', 'Hey Alex, room 2 please']);
  assert.equal((await c.markRead([first.id])).unreadCount, 1);
  assert.equal((await c.markRead('all')).unreadCount, 0);

  assert.deepEqual(await c.devices(), [{ id: DEVICE, serial: 'extero-AB12', name: 'Room 1' }]);
  assert.equal(await c.getCheckIn(DEVICE), null);
  const checkIn = await c.checkIn(DEVICE, { userId: ME });
  assert.equal(checkIn.displayName, 'Alex Rivera');
  assert.equal(checkIn.userId, ME);
  assert.equal((await c.getCheckIn(DEVICE)).displayName, 'Alex Rivera');
  await c.checkOut(DEVICE);
  assert.equal(await c.getCheckIn(DEVICE), null);
  // The device / check-in names of public API 3.0.0, and only those.
  assert.deepEqual(server.calls('PUT', `/api/nxhub/devices/${DEVICE}/check-in`).map((r) => r.body), [{ userId: ME }]);
  assert.equal(server.calls('GET', `/api/nxhub/devices/${DEVICE}/check-in`).length, 3);
  assert.equal(server.calls('DELETE', `/api/nxhub/devices/${DEVICE}/check-in`).length, 1);
  assert.equal(server.state.requests.filter((r) => /wearer/.test(r.path)).length, 0, 'no call to the old /wearer route');

  assert.equal((await c.listening()).listening, false);
  assert.equal((await c.startListening({ minutes: 30 })).listening, true);
  assert.equal(server.state.presence.minutes, 30);
  await c.stopListening();
  assert.equal((await c.listening()).listening, false);
});

test('client: the staff list is reused for a minute, and refetched after a check-in', async () => {
  const c = client();
  await c.directory();
  await c.directory();
  assert.equal(server.calls('GET', '/staff-groups').length, 1);
  await c.checkIn(DEVICE, { userId: ME });
  await c.directory();
  assert.equal(server.calls('GET', '/staff-groups').length, 2);
});

// ── event stream ────────────────────────────────────────────────────────────

function streamOf(options = {}) {
  const stream = new EventStream({ client: client(), organizationId: ORG, ...fastStream, ...options });
  opened.push(stream);
  const log = { events: [], syncs: [], fatal: null, closes: [] };
  stream.on('event', (e) => log.events.push(e));
  stream.on('sync', (r) => log.syncs.push(r));
  stream.on('fatal', (e) => { log.fatal = e; });
  stream.on('close', (r) => log.closes.push(r));
  stream.start();
  return { stream, log };
}

test('stream: events arrive, and a fresh stream asks for a sync once', async () => {
  const { log } = streamOf();
  await until(() => server.state.streams.size === 1);
  server.publish('staff_message', { id: 'a', kind: 'sent' });
  await until(() => log.events.length === 1);
  assert.deepEqual(log.events[0], { id: '101-0', type: 'staff_message', data: { id: 'a', kind: 'sent' } });
  assert.deepEqual(log.syncs, ['start']);
  assert.equal(server.state.streamRequests[0].accept, 'text/event-stream');
  assert.equal(server.state.streamRequests[0]['last-event-id'], undefined);
});

test('stream: after the server ends it, it resumes from the last id and misses nothing', async () => {
  const { log } = streamOf();
  await until(() => server.state.streams.size === 1);
  server.publish('staff_message', { id: 'a', kind: 'sent' });
  await until(() => log.events.length === 1);
  server.closeStreams();
  server.publish('staff_message', { id: 'while-away', kind: 'sent' }); // nobody connected
  await until(() => log.events.length === 2);
  assert.equal(log.events[1].data.id, 'while-away');
  assert.equal(server.state.streamRequests.at(-1)['last-event-id'], '101-0');
  assert.deepEqual(log.syncs, ['start'], 'an accepted resume needs no sync');
});

test('stream: a dropped connection is resumed the same way', async () => {
  const { log } = streamOf();
  await until(() => server.state.streams.size === 1);
  server.publish('task_created', { taskId: 't' });
  await until(() => log.events.length === 1);
  server.dropStreams();
  server.publish('staff_message', { id: 'b', kind: 'sent' });
  await until(() => log.events.length === 2);
  assert.deepEqual(log.events.map((e) => e.type), ['task_created', 'staff_message']);
});

test('stream: a reset means "read the current state again"', async () => {
  const { log } = streamOf();
  await until(() => server.state.streams.size === 1);
  server.publish('staff_message', { id: 'a', kind: 'sent' });
  await until(() => log.events.length === 1);
  server.state.resumable = false;
  server.closeStreams();
  await until(() => log.syncs.length === 2);
  assert.deepEqual(log.syncs, ['start', 'reset']);
  server.state.resumable = true;
  server.publish('staff_message', { id: 'after', kind: 'sent' });
  await until(() => log.events.length === 2);
  server.closeStreams();
  await until(() => server.state.streamRequests.length >= 3 && server.state.streams.size === 1);
  assert.equal(server.state.streamRequests.at(-1)['last-event-id'], log.events[1].id, 'it resumes from the first id after the reset');
});

test('stream: a refused key stops it for good', async () => {
  for (const status of [401, 402, 403]) {
    server.state.streamRequests = [];
    server.state.streamStatus = status;
    const { stream, log } = streamOf();
    await until(() => log.fatal);
    assert.equal(log.fatal.status, status);
    await stream.start();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(server.state.streamRequests.length, 1, `no second knock after a ${status}`);
  }
});

test('stream: 429 and 5xx back off and recover', async () => {
  server.state.streamStatus = 503;
  const { log } = streamOf();
  await until(() => server.state.streamRequests.length >= 3);
  assert.equal(log.fatal, null);
  server.state.streamStatus = null;
  await until(() => server.state.streams.size === 1);
  server.publish('staff_message', { id: 'ok', kind: 'sent' });
  await until(() => log.events.length === 1);
});

test('stream: repeated failures wait longer each time, up to the ceiling', () => {
  const stream = new EventStream({ client: client(), organizationId: ORG, minDelayMs: 1000, maxDelayMs: 60_000, random: () => 1 });
  const delays = [0, 1, 2, 3, 6, 20].map((failures) => { stream._failures = failures; return stream._delay(); });
  assert.deepEqual(delays, [2000, 2000, 4000, 8000, 60_000, 60_000]);
  stream._serverRetryMs = 2000;
  stream._failures = 0;
  assert.equal(stream._delay(), 4000, 'the server\'s own retry hint is the base');
});

test('stream: a silent connection is replaced', async () => {
  const { log } = streamOf({ silenceMs: 60 });
  await until(() => server.state.streamRequests.length >= 2, 2000, 'a reconnect after silence');
  assert.ok(log.closes.some((c) => /no heartbeat/.test(c)), log.closes.join(' | '));
});

test('stream: stop() ends it and nothing reconnects', async () => {
  const { stream } = streamOf();
  await until(() => server.state.streams.size === 1);
  stream.stop();
  await stream.start();
  const count = server.state.streamRequests.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(server.state.streamRequests.length, count);
});

// ── feed ────────────────────────────────────────────────────────────────────

test('feed: unread messages at start-up, then new ones as they are sent, each once', async () => {
  const waiting = server.addMessage({ text: 'Sent while you were away' });
  const { feed, got } = feedOf(client());
  await feed.start();
  await until(() => got.length === 1);
  assert.equal(got[0].id, waiting.id);

  const live = server.addMessage({ text: 'Live one' });
  await until(() => got.length === 2);
  assert.equal(got[1].text, 'Live one');

  // The same notice again (events may repeat around a reconnect) and a reconnect: nothing twice.
  server.publish('staff_message', { id: live.id, kind: 'sent' });
  server.closeStreams();
  await until(() => server.state.streamRequests.length >= 2 && server.state.streams.size === 1);
  await feed.idle();
  assert.equal(got.length, 2);
  assert.equal(server.calls('GET', `/staff-messages/${live.id}`).length, 1, 'one fetch per message');
});

test('feed: every reconnect lists the unread ones once, so a message no notice announced still arrives', async () => {
  const { feed, got } = feedOf(client());
  await feed.start();
  await until(() => server.state.streams.size === 1);
  await feed.idle();
  const lists = () => server.calls('GET', 'unreadOnly=true').length;
  assert.equal(lists(), 1, 'once at start-up');
  // A message whose notice never comes (published by a server on an older version during a deploy).
  server.state.messages.push({ id: '77777777-7777-4777-8777-777777777777', createdAt: new Date().toISOString(), source: 'device',
    fromUserId: MARIA, fromName: 'Maria Lopez', fromDeviceName: 'Room 1', toKind: 'person', toUserId: ME, toGroupId: null, toName: 'Alex Rivera',
    text: 'No notice for this one', durationMs: 900, recipients: [{ userId: ME, name: 'Alex Rivera', state: 'inbox' }], readByMe: false });
  server.closeStreams();
  await until(() => got.length === 1);
  assert.equal(got[0].text, 'No notice for this one');
  assert.equal(lists(), 2, 'once more on the reconnect');
});

test('feed: only messages for me from someone else are messages; the rest is activity', async () => {
  const { feed, got } = feedOf(client());
  const activity = [];
  feed.on('activity', (a) => activity.push(a));
  await feed.start();
  await until(() => server.state.streams.size === 1);
  const mine = server.addMessage({ fromUserId: ME, toUserId: MARIA, recipients: [{ userId: MARIA, name: 'Maria Lopez', state: 'sending' }] });
  const others = server.addMessage({ fromUserId: MARIA, toUserId: 'x', recipients: [{ userId: 'x', name: 'Someone', state: 'inbox' }] });
  server.publish('staff_message', { id: mine.id, kind: 'delivery' });
  server.publish('task_created', { taskId: 't' });
  const forMe = server.addMessage();
  await until(() => got.length === 1);
  await feed.idle();
  assert.equal(got[0].id, forMe.id);
  assert.deepEqual(activity.map((a) => a.kind).sort(), ['delivery', 'sent']);
  assert.ok(activity.every((a) => a.id === mine.id));
  assert.equal(server.calls('GET', `/staff-messages/${others.id}`).length, 1, 'a 404 for someone else\'s is the end of it');
});

test('feed: after a reset it lists the unread ones again and still emits nothing twice', async () => {
  const { feed, got } = feedOf(client());
  await feed.start();
  await until(() => server.state.streams.size === 1);
  server.addMessage();
  await until(() => got.length === 1);
  server.state.resumable = false;
  server.closeStreams();
  server.addMessage({ text: 'Missed during the gap' });
  await until(() => got.length === 2);
  await feed.idle();
  assert.deepEqual(got.map((m) => m.text), ['Hey Alex, room 2 please', 'Missed during the gap']);
});

test('feed: a failing request is reported and the feed carries on', async () => {
  const c = client({ maxRetries: 0 });
  const { feed, got } = feedOf(c);
  const errors = [];
  feed.on('error', (e) => errors.push(e));
  await feed.start();
  await until(() => server.state.streams.size === 1);
  await feed.idle();
  server.state.failNext = [500];
  server.addMessage({ text: 'lost to a 500' });
  await until(() => errors.length === 1);
  server.addMessage({ text: 'fine' });
  await until(() => got.length === 1);
  assert.equal(got[0].text, 'fine');
});

test('feed: presence is renewed each time the stream connects, when asked', async () => {
  const { feed } = feedOf(client(), { presenceMinutes: 45 });
  await feed.start();
  await until(() => server.calls('PUT', '/presence').length === 1);
  assert.equal(server.state.presence.minutes, 45);
  server.closeStreams();
  await until(() => server.calls('PUT', '/presence').length === 2);
  const { feed: quiet } = feedOf(client());
  await quiet.start();
  await until(() => server.state.streams.size >= 1);
  await quiet.idle();
  assert.equal(server.calls('PUT', '/presence').length, 2, 'not unless asked');
});

// ── assistant ───────────────────────────────────────────────────────────────

function assistantOf({ respond = async (m) => `Answer to: ${m.text}`, options = {}, c = client() } = {}) {
  const { feed } = feedOf(c);
  const log = [];
  const bot = new Assistant({ client: c, feed, respond, options, log: (kind, text) => log.push(`${kind}: ${text}`), sleep: noSleep });
  return { bot, log, c };
}
const replies = () => server.state.messages.filter((m) => m.source === 'api' && m.fromUserId === ME);

test('assistant: a question from a colleague is answered back to them, once, and marked read', async () => {
  const { bot, log } = assistantOf();
  await bot.start();
  await until(() => server.state.streams.size === 1);
  const question = server.addMessage({ text: 'What does NPO mean?' });
  await until(() => replies().length === 1);
  await bot.idle();
  const reply = replies()[0];
  assert.equal(reply.text, 'Answer to: What does NPO mean?');
  assert.equal(reply.toUserId, MARIA);
  const sent = server.calls('POST', '/staff-messages').find((r) => r.body?.text);
  assert.equal(sent.body.clientMessageId, `reply-${question.id}`);
  assert.equal(server.state.messages.find((m) => m.id === question.id).readByMe, true);
  assert.match(log.join('\n'), /reply: Maria Lopez: "What does NPO mean\?" → "Answer to/);
  assert.deepEqual(bot.stats, { answered: 1, skipped: 0, failed: 0 });
});

test('assistant: its own reply, and any message from a program, is never answered', async () => {
  let calls = 0;
  const { bot } = assistantOf({ respond: async () => { calls++; return 'ok'; } });
  await bot.start();
  await until(() => server.state.streams.size === 1);
  server.addMessage({ source: 'api', fromUserId: MARIA, fromName: 'Another assistant', text: 'Beep?' });
  server.addMessage({ text: 'A real question' });
  await until(() => replies().length === 1);
  await new Promise((r) => setTimeout(r, 80));
  await bot.idle();
  assert.equal(calls, 1);
  assert.equal(replies().length, 1, 'the reply it sent did not come back as a question');
});

test('assistant: after a restart the same message is not answered twice, even if the model runs again', async () => {
  const question = server.addMessage({ text: 'Is room 3 free?' });
  const first = assistantOf({ options: { markRead: false } });
  await first.bot.start();
  await until(() => replies().length === 1);
  await first.bot.idle();
  first.bot.stop();

  const second = assistantOf({ options: { markRead: false } }); // a new process: no memory of the first
  await second.bot.start();
  await until(() => second.bot.stats.answered === 1);
  assert.equal(replies().length, 1, 'the server refused the second reply-<id>');
  assert.match(second.log.join('\n'), /\(already sent\)/);
  assert.equal(server.state.byClientId.has(`reply-${question.id}`), true);
});

test('assistant: stale, group, audio-only messages are left unread for the person', async () => {
  let calls = 0;
  const { bot, log } = assistantOf({ respond: async () => { calls++; return 'ok'; } });
  const old = server.addMessage({ createdAt: new Date(Date.now() - 11 * 60_000).toISOString() });
  server.addMessage({ toKind: 'group', toGroupId: GROUP, toName: 'DVMs' });
  server.addMessage({ text: null });
  await bot.start();
  await until(() => bot.stats.skipped === 3);
  await bot.idle();
  assert.equal(calls, 0, 'the model is never run for them');
  assert.equal(replies().length, 0);
  assert.equal(server.state.messages.find((m) => m.id === old.id).readByMe, false);
  assert.match(log.join('\n'), /too old[\s\S]*a group message[\s\S]*no text/);
});

test('assistant: one model call at a time, in order', async () => {
  let running = 0;
  let most = 0;
  const order = [];
  const { bot } = assistantOf({ respond: async (m) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 15));
    running--;
    order.push(m.text);
    return 'ok';
  } });
  await bot.start();
  await until(() => server.state.streams.size === 1);
  for (const text of ['one', 'two', 'three', 'four']) server.addMessage({ text });
  await until(() => replies().length === 4);
  assert.equal(most, 1);
  assert.deepEqual(order, ['one', 'two', 'three', 'four']);
});

test('assistant: a flood is cut off by the per-person budget and the queue limit', async () => {
  let calls = 0;
  const { bot, log } = assistantOf({ respond: async () => { calls++; return 'ok'; }, options: { perSenderPerHour: 3, maxQueue: 5 } });
  await bot.start();
  await until(() => server.state.streams.size === 1);
  for (let i = 0; i < 12; i++) server.addMessage({ text: `again ${i}` });
  await until(() => bot.stats.answered + bot.stats.skipped === 12);
  await bot.idle();
  assert.equal(replies().length, 3);
  assert.equal(calls, 3, 'the model is not run for what will not be sent');
  assert.match(log.join('\n'), /limit for this person reached|too busy/);
});

test('assistant: a model that fails, hangs or says nothing sends nothing and does not stop the next one', async () => {
  const answers = [() => { throw new Error('model down'); }, () => '   ', () => 'Third time lucky'];
  const { bot, log } = assistantOf({ respond: async () => answers.shift()() });
  await bot.start();
  await until(() => server.state.streams.size === 1);
  for (const text of ['a', 'b', 'c']) server.addMessage({ text });
  await until(() => replies().length === 1);
  await bot.idle();
  assert.equal(replies()[0].text, 'Third time lucky');
  assert.deepEqual(bot.stats, { answered: 1, skipped: 1, failed: 1 });
  assert.match(log.join('\n'), /error: Maria Lopez: model down/);
});

test('assistant: the server\'s send limit is waited out, not hammered', async () => {
  const { bot } = assistantOf();
  await bot.start();
  await until(() => server.state.streams.size === 1);
  server.state.sendLimit = 0;
  server.addMessage({ text: 'limited' });
  await until(() => server.calls('POST', '/staff-messages').filter((r) => r.body?.text).length >= 2, 3000, 'attempts against the limit');
  await bot.idle();
  const attempts = server.calls('POST', '/staff-messages').filter((r) => r.body?.text).length;
  assert.ok(attempts <= 8, `gave up after ${attempts} attempts`);
  assert.equal(bot.stats.failed, 1);
  server.state.sendLimit = Infinity;
  server.addMessage({ text: 'after the limit' });
  await until(() => replies().length === 1);
});

test('assistant: a long, formatted answer is sent short and plain', async () => {
  const { bot } = assistantOf({ respond: async () => `**Sure!**\n\n${'This is a sentence. '.repeat(40)}` });
  await bot.start();
  await until(() => server.state.streams.size === 1);
  server.addMessage();
  await until(() => replies().length === 1);
  const text = replies()[0].text;
  assert.ok(text.length <= 280 && !text.includes('*') && !text.includes('\n'), text);
});

test('assistant: someone with no account is answered by their check-in name', async () => {
  const { bot } = assistantOf();
  await bot.start();
  await until(() => server.state.streams.size === 1);
  server.addMessage({ fromUserId: null, fromName: 'Sam Patel' });
  await until(() => replies().length === 1);
  assert.equal(replies()[0].toName, 'Sam Patel');
  assert.equal(replies()[0].toUserId, null);
});

// ── command line ────────────────────────────────────────────────────────────

async function cli(...argv) {
  let out = '';
  let err = '';
  const controller = new AbortController();
  const promise = run(argv, { client: client(), stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } }, signal: controller.signal });
  return { code: await Promise.race([promise, new Promise((r) => setTimeout(() => { controller.abort(); r(promise); }, 1500))]), out, err };
}

test('cli: whoami, people, devices', async () => {
  assert.equal((await cli('whoami')).out, 'Alex Rivera at Example Vet\n');
  const people = (await cli('people')).out;
  assert.match(people, /Alex Rivera \(you\)\n/);
  assert.match(people, /Maria Lopez \(DVM\) · on a badge\n {2}Sam Patel \(Technician\) · check-in name[\s\S]*Groups\n {2}DVMs: Maria Lopez/);
  assert.match((await cli('devices')).out, /Room 1 {2}· nobody checked in/);
  assert.deepEqual(JSON.parse((await cli('devices', '--json')).out), [{ id: DEVICE, serial: 'extero-AB12', name: 'Room 1', checkIn: null }]);
  assert.match((await cli('badges')).err, /Unknown command/, 'the old command name is gone');
  assert.equal(JSON.parse((await cli('whoami', '--json')).out).organizationId, ORG);
});

test('cli: send text to a person, a group and a check-in name', async () => {
  assert.equal((await cli('send', '--to', 'lopez', '--text', 'Room 2 is ready')).out, 'Message sent to Maria Lopez.\n');
  assert.equal(server.state.messages.at(-1).toUserId, MARIA);
  await cli('send', '--to', 'dvms', '--text', 'Huddle in 5');
  assert.equal(server.state.messages.at(-1).toGroupId, GROUP);
  await cli('send', '--to', 'sam', '--text', 'Lunch?');
  assert.equal(server.state.messages.at(-1).toName, 'Sam Patel');
  const again = JSON.parse((await cli('send', '--to', 'sam', '--text', 'Lunch?', '--id', 'fixed-1', '--json')).out);
  assert.equal(JSON.parse((await cli('send', '--to', 'sam', '--text', 'Lunch?', '--id', 'fixed-1', '--json')).out).messageId, again.messageId);
});

test('cli: send an Opus recording made by a browser or a tool', async () => {
  const before = server.state.sends;
  for (const name of ['tone-1_5s.ogg', 'tone-1_5s.webm', 'chrome-tone.webm']) {
    const file = new URL(`./fixtures/${name}`, import.meta.url).pathname;
    assert.equal((await cli('send', '--to', 'lopez', '--audio', file)).code, 0, name);
  }
  assert.equal(server.state.sends, before + 3);
  const vorbis = await cli('send', '--to', 'lopez', '--audio', new URL('./fixtures/tone-vorbis.ogg', import.meta.url).pathname);
  assert.equal(vorbis.code, 1);
  assert.match(vorbis.err, /Vorbis/);
});

test('cli: send a recording, checked before it leaves', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nxmsg-'));
  const good = path.join(dir, 'ok.wav');
  const stereo = path.join(dir, 'stereo.wav');
  fs.writeFileSync(good, tinyWav({ seconds: 2 }));
  fs.writeFileSync(stereo, tinyWav({ format: 7, bits: 8 }));
  assert.equal((await cli('send', '--to', 'lopez', '--audio', good)).code, 0);
  assert.ok(server.state.messages.at(-1).audioBytes > 60_000);
  const before = server.state.sends;
  const bad = await cli('send', '--to', 'lopez', '--audio', stereo);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /μ-law/);
  assert.match((await cli('send', '--to', 'lopez', '--audio', path.join(dir, 'none.wav'))).err, /File not found/);
  assert.equal(server.state.sends, before, 'nothing was uploaded');
});

test('cli: mistakes are explained and exit non-zero without a stack trace', async () => {
  for (const [argv, text, code] of [
    [['send', '--text', 'hi'], /Say who it is for/, 2],
    [['send', '--to', 'lopez'], /Give --text/, 2],
    [['send', '--to', 'lopez', '--text', 'a', '--audio', 'b.wav'], /one of them/, 2],
    [['send', '--to', 'maria', '--text', 'hi'], /More than one person/, 1],
    [['send', '--to', 'lopez', '--text', 'x'.repeat(301)], /300 at most/, 2],
    [['read'], /Give message ids, or --all/, 2],
    [['audio'], /Give the message id/, 2],
    [['check-in'], /Say which device: --device <name>/, 2],
    [['check-in', '--device', 'lobby'], /No device called "lobby"\. Devices: Room 1/, 1],
    [['presence', 'maybe'], /on or off/, 2],
    [['dance'], /Unknown command/, 2],
  ]) {
    const result = await cli(...argv);
    assert.equal(result.code, code, argv.join(' '));
    assert.match(result.err, text);
    assert.ok(!/\n\s+at /.test(result.err));
  }
  assert.match((await cli('help')).out, /nxmsg send --to/);
  assert.match((await cli()).out, /nxmsg assistant/);
});

test('cli: inbox, read, audio', async () => {
  assert.equal((await cli('inbox')).out, 'No messages yet.\n');
  const m = server.addMessage();
  const inbox = (await cli('inbox')).out;
  assert.match(inbox, /● .*Maria Lopez → you {2}on Room 1\n {4}Hey Alex, room 2 please\n {4}id /);
  assert.match(inbox, /1 unread/);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nxmsg-')), 'a.wav');
  assert.match((await cli('audio', m.id, '-o', file)).out, /Saved .*a\.wav/);
  assert.equal(fs.readFileSync(file).toString('ascii', 8, 12), 'WAVE');
  assert.equal((await cli('read', m.id)).out, 'Nothing unread.\n');
  assert.equal((await cli('inbox', '--unread')).out, 'Nothing unread.\n');
});

test('cli: check in yourself or someone else, and out', async () => {
  assert.equal((await cli('check-in', '--device', 'room 1')).out, 'Alex Rivera is checked in on Room 1.\n');
  assert.deepEqual(server.state.checkIns[DEVICE].userId, ME);
  await cli('check-in', '--device', 'extero-ab12', '--as', 'sam');
  assert.equal(server.calls('PUT', `/api/nxhub/devices/${DEVICE}/check-in`).at(-1).body.name, 'Sam Patel');
  const json = JSON.parse((await cli('check-in', '--device', 'room 1', '--json')).out);
  assert.equal(json.device, 'Room 1');
  assert.equal(json.checkIn.displayName, 'Alex Rivera');
  assert.equal((await cli('check-out', '--device', 'Room 1')).out, 'Nobody is checked in on Room 1 now.\n');
  assert.deepEqual(JSON.parse((await cli('check-out', '--device', 'Room 1', '--json')).out), { device: 'Room 1', checkIn: null });
  assert.match((await cli('check-in', '--device', 'room 1', '--as', 'dvms')).err, /A group cannot check in/);
  assert.match((await cli('check-in', '--badge', 'room 1')).err, /Say which device/, 'the old flag is gone');
});

test('cli: presence on, off and shown', async () => {
  assert.match((await cli('presence')).out, /only while you are checked in/);
  assert.match((await cli('presence', 'on', '--minutes', '90')).out, /without a badge until/);
  assert.equal(server.state.presence.minutes, 90);
  assert.match((await cli('presence', 'off')).out, /only while you are checked in/);
});

test('cli: wait returns the unread messages at once, marks them read, and takes messages without a badge meanwhile', async () => {
  const m = server.addMessage({ text: 'Already waiting' });
  const result = await cli('wait', '--timeout', '5', '--json');
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out).map((x) => x.text), ['Already waiting']);
  assert.equal(server.state.messages.find((x) => x.id === m.id).readByMe, true);
  assert.equal(server.state.presence.minutes, 16, 'the wait plus a margin, so it lapses when the loop stops');
});

test('cli: wait blocks until a message arrives; --peek leaves it unread; a timeout is not an error', async () => {
  setTimeout(() => server.addMessage({ text: 'Arrived later' }), 150);
  const result = await cli('wait', '--timeout', '5', '--peek', '--no-presence');
  assert.match(result.out, /Arrived later/);
  assert.equal(server.state.messages.at(-1).readByMe, false);
  assert.equal(server.state.presence, null);
  assert.match((await cli('wait', '--timeout', '1', '--peek', '--no-presence')).out, /Arrived later/, 'peeked: still there for the next wait');
  await cli('read', '--all');
  const empty = await cli('wait', '--timeout', '1', '--json', '--no-presence');
  assert.equal(empty.code, 0);
  assert.deepEqual(JSON.parse(empty.out), []);
});

test('cli: listen prints messages as they arrive, saves their audio, and removes presence on the way out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nxmsg-'));
  setTimeout(() => server.addMessage({ text: 'While listening' }), 150);
  const result = await cli('listen', '--save-audio', dir); // stopped by the helper after 1.5 s
  assert.match(result.out, /While listening[\s\S]*audio .*\.wav/);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.equal(server.calls('PUT', '/presence').length >= 1, true);
  assert.equal(server.state.presence, null);
});

test('cli: listen and wait leave presence on when something else had already switched it on', async () => {
  server.state.presence = { minutes: 60 }; // the assistant is running
  await cli('listen'); // stopped by the helper after 1.5 s
  assert.deepEqual(Boolean(server.state.presence), true, 'the assistant still gets badge messages');
  await cli('wait', '--timeout', '1', '--json');
  assert.equal(Boolean(server.state.presence), true);
});

test('cli: a refused key ends listen with the reason instead of retrying forever', async () => {
  server.state.streamStatus = 402;
  const result = await cli('listen', '--no-presence');
  assert.equal(result.code, 1);
  assert.match(result.err, /402/);
  assert.equal(server.state.streamRequests.length, 1);
});
