// A stand-in for the NxVET API, for the tests: the staff messages routes and the event stream,
// with switches to make it fail the ways a real network does.
import http from 'node:http';
import crypto from 'node:crypto';

export const KEY = 'nxvet_sk_test_0123456789abcdef';
export const ORG = '11111111-1111-4111-8111-111111111111';
export const ME = '22222222-2222-4222-8222-222222222222';
export const MARIA = '33333333-3333-4333-8333-333333333333';
export const GROUP = '44444444-4444-4444-8444-444444444444';
export const DEVICE = '55555555-5555-4555-8555-555555555555';

/** A silent WAV file. `format` 1 is integer PCM, 3 float, 7 μ-law; `extensible` writes the 40-byte header. */
export function tinyWav({ seconds = 1, sampleRate = 16000, channels = 1, bits = 16, format = 1, extensible = false, blockAlign = null } = {}) {
  const frameBytes = channels * Math.max(1, Math.floor(bits / 8));
  const dataBytes = Math.floor(seconds * sampleRate) * frameBytes;
  const fmtSize = extensible ? 40 : 16;
  const b = Buffer.alloc(12 + 8 + fmtSize + 8 + dataBytes);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(fmtSize, 16); b.writeUInt16LE(extensible ? 0xfffe : format, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * frameBytes, 28);
  b.writeUInt16LE(blockAlign ?? frameBytes, 32); b.writeUInt16LE(bits, 34);
  if (extensible) { b.writeUInt16LE(22, 36); b.writeUInt16LE(bits, 38); b.writeUInt16LE(format, 44); }
  const data = 20 + fmtSize;
  b.write('data', data); b.writeUInt32LE(dataBytes, data + 4);
  return b;
}

export async function startMockServer() {
  const state = {
    requests: [],          // { method, path, headers }
    messages: [],          // newest last
    events: [],            // { id, type, data, audience }
    streams: new Set(),    // open responses
    streamRequests: [],    // headers of each stream request
    failNext: [],          // statuses to answer the next non-stream requests with
    streamStatus: null,    // answer stream requests with this status (and Retry-After: 1 for 429)
    sendLimit: Infinity,   // sends allowed before 429
    sends: 0,
    resumable: true,       // false: a Last-Event-ID gets `reset`
    presence: null,
    checkIns: {},          // deviceId -> who is checked in on it
    byClientId: new Map(),
    seq: 100,
  };

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

  function view(m) {
    const mine = m.recipients.find((r) => r.userId === ME);
    return { ...m, sentByMe: m.fromUserId === ME, toMe: Boolean(mine), unread: Boolean(mine) && !m.readByMe, readByMe: undefined };
  }

  /** Adds a message and publishes its `staff_message` event to the open streams. */
  function addMessage(partial = {}) {
    const m = {
      id: crypto.randomUUID(), createdAt: new Date().toISOString(), source: 'device',
      fromUserId: MARIA, fromName: 'Maria Lopez', fromDeviceName: 'Room 1',
      toKind: 'person', toUserId: ME, toGroupId: null, toName: 'Alex Rivera',
      text: 'Hey Alex, room 2 please', durationMs: 1800,
      recipients: [{ userId: ME, name: 'Alex Rivera', state: 'inbox' }], readByMe: false, ...partial,
    };
    state.messages.push(m);
    publish('staff_message', { id: m.id, kind: 'sent' });
    return m;
  }

  function frame(e) {
    return `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify({ id: e.id, type: e.type, data: e.data })}\n\n`;
  }

  function publish(type, data) {
    const event = { id: `${++state.seq}-0`, type, data };
    state.events.push(event);
    for (const res of state.streams) res.write(frame(event));
    return event;
  }

  function handleSend(res, body) {
      if (body.clientMessageId && state.byClientId.has(body.clientMessageId)) {
        return json(res, 200, { ...state.byClientId.get(body.clientMessageId), duplicate: true });
      }
      if (state.sends >= state.sendLimit) return json(res, 429, undefined, { 'retry-after': '0' });
      if (body.toName === 'Nobody') { res.writeHead(400); return res.end('That person is not on the staff list any more. Reload and try again.'); }
      state.sends++;
      const m = addMessage({
        source: 'api', fromUserId: ME, fromName: 'Alex Rivera', fromDeviceName: null,
        toKind: body.toGroupId ? 'group' : 'person', toUserId: body.toUserId ?? null, toGroupId: body.toGroupId ?? null,
        toName: body.toName ?? (body.toGroupId ? 'DVMs' : 'Maria Lopez'), text: body.text ?? null,
        durationMs: body.audioBytes || body.audioBase64 ? 1000 : 1500, audioBytes: body.audioBytes ?? (body.audioBase64 ? Buffer.from(body.audioBase64, 'base64').length : 0),
        recipients: [{ userId: body.toUserId ?? null, name: body.toName ?? 'Maria Lopez', state: 'sending' }],
      });
      const result = { messageId: m.id, summary: `Message sent to ${m.toName}.`, reached: 1, total: 1, duplicate: false };
      if (body.clientMessageId) state.byClientId.set(body.clientMessageId, result);
      return json(res, 200, result);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const body = /json/.test(req.headers['content-type'] || '') && rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null;
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(res, 401, { error: 'Invalid or revoked API key' });

    if (path === `/api/organizations/${ORG}/stream`) {
      state.streamRequests.push(req.headers);
      if (state.streamStatus) {
        return json(res, state.streamStatus, { error: 'no' }, state.streamStatus === 429 ? { 'retry-after': '1' } : {});
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('retry: 50\n: connected\n\n');
      const last = req.headers['last-event-id'];
      if (last) {
        const index = state.events.findIndex((e) => e.id === last);
        if (!state.resumable || index === -1) {
          res.write('event: reset\ndata: {"type":"reset","data":{"reason":"history_unavailable"}}\n\n');
        } else {
          res.write(`event: resumed\ndata: {"type":"resumed","data":{"from":"${last}"}}\n\n`);
          for (const e of state.events.slice(index + 1)) res.write(frame(e));
        }
      }
      state.streams.add(res);
      res.on('close', () => state.streams.delete(res)); // the response's close: the request's has already fired once its body was read
      return undefined;
    }

    state.requests.push({ method: req.method, path: path + url.search, headers: req.headers, body, rawBytes: rawBody.length });
    if (state.failNext.length) {
      const status = state.failNext.shift();
      if (status === 'drop') return req.socket.destroy();
      return json(res, status, { message: `injected ${status}` }, status === 429 ? { 'retry-after': '0' } : {});
    }

    const base = `/api/nxhub/organizations/${ORG}`;
    if (path === '/api/auth/me') {
      return json(res, 200, { userId: ME, email: 'alex@example.com', organizationName: 'Example Vet', apiKey: { organizationId: ORG } });
    }
    if (path === `${base}/staff-groups`) {
      return json(res, 200, {
        people: [
          { userId: ME, name: 'Alex Rivera', role: null, checkedIn: false },
          { userId: MARIA, name: 'Maria Lopez', role: 'DVM', checkedIn: true },
          { userId: null, name: 'Sam Patel', role: 'Technician', checkedIn: false },
          { userId: '66666666-6666-4666-8666-666666666666', name: 'Maria Santos', role: null, checkedIn: false },
        ],
        groups: [{ id: GROUP, name: 'DVMs', members: [{ userId: MARIA, name: 'Maria Lopez' }] }],
      });
    }
    if (path === `${base}/staff-messages` && req.method === 'GET') {
      let list = [...state.messages].reverse().map(view);
      if (url.searchParams.get('unreadOnly') === 'true') list = list.filter((m) => m.unread);
      const limit = Number(url.searchParams.get('limit')) || 50;
      return json(res, 200, { messages: list.slice(0, limit), unreadCount: state.messages.map(view).filter((m) => m.unread).length, nextBefore: null });
    }
    if (path === `${base}/staff-messages/audio` && req.method === 'POST') {
      // The raw route: the recording is the body, the rest is in the query string.
      if (!/^audio\/(wav|x-wav|wave|ogg|opus|webm)|^application\/(octet-stream|ogg)/.test(req.headers['content-type'] || '')) return json(res, 415, { message: 'Send audio/wav, audio/ogg or audio/webm.' });
      const q = Object.fromEntries(url.searchParams);
      return handleSend(res, { toUserId: q.toUserId, toName: q.toName, toGroupId: q.toGroupId, clientMessageId: q.clientMessageId, audioBytes: rawBody.length, rawContentType: req.headers['content-type'] });
    }
    if (path === `${base}/staff-messages` && req.method === 'POST') {
      return handleSend(res, body);
    }
    if (path === `${base}/staff-messages/unread-count`) {
      return json(res, 200, { unreadCount: state.messages.map(view).filter((m) => m.unread).length });
    }
    if (path === `${base}/staff-messages/read`) {
      for (const m of state.messages) if (body.all || body.ids?.includes(m.id)) m.readByMe = true;
      return json(res, 200, { unreadCount: state.messages.map(view).filter((m) => m.unread).length });
    }
    if (path === `${base}/staff-messages/presence`) {
      if (req.method === 'PUT') state.presence = { minutes: body?.minutes ?? 720 };
      if (req.method === 'DELETE') { state.presence = null; res.writeHead(204); return res.end(); }
      return json(res, 200, { listening: Boolean(state.presence), expiresAtIso: state.presence ? new Date(Date.now() + state.presence.minutes * 60_000).toISOString() : null });
    }
    const one = new RegExp(`^${base}/staff-messages/([0-9a-f-]{36})(/audio)?$`).exec(path);
    if (one) {
      const m = state.messages.find((x) => x.id === one[1]);
      const visible = m && (m.fromUserId === ME || m.recipients.some((r) => r.userId === ME));
      if (!visible) { res.writeHead(404); return res.end('Message not found.'); }
      if (one[2]) { res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(tinyWav()); }
      return json(res, 200, view(m));
    }
    if (path === '/api/devices') return json(res, 200, [{ id: DEVICE, serial: 'extero-AB12', friendlyName: 'Room 1' }]);
    // Check-in, public API 3.0.0: only /check-in and the body field checkIn (the old /wearer is gone).
    if (path === `/api/nxhub/devices/${DEVICE}/check-in`) {
      if (req.method === 'PUT') {
        state.checkIns[DEVICE] = {
          userId: body.userId ?? null, displayName: body.userId === ME ? 'Alex Rivera' : body.name ?? 'Maria Lopez',
          email: body.userId === ME ? 'alex@example.com' : null, sinceIso: new Date().toISOString(), expiresAtIso: null,
        };
      }
      if (req.method === 'DELETE') { delete state.checkIns[DEVICE]; res.writeHead(204); return res.end(); }
      return json(res, 200, { checkIn: state.checkIns[DEVICE] ?? null });
    }
    res.writeHead(404);
    return res.end('Not found.');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    addMessage,
    publish,
    /** Ends every open stream, as the server does at its lifetime cap or on a deploy. */
    closeStreams() { for (const res of state.streams) res.end(); state.streams.clear(); },
    /** Kills the connections without a clean end. */
    dropStreams() { for (const res of state.streams) res.socket.destroy(); state.streams.clear(); },
    calls(method, fragment) { return state.requests.filter((r) => r.method === method && r.path.includes(fragment)); },
    async close() { for (const res of state.streams) res.socket.destroy(); server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}

/** Resolves when `check()` is truthy, or fails after `ms`. */
export async function until(check, ms = 3000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
