// The local server behind the browser interface.
//
// It runs on your own computer and does three jobs:
//   1. serves the page (plain files, no build step);
//   2. holds the NxVET API key and makes the API calls, so the key never reaches the browser;
//   3. keeps ONE event stream open to NxVET and passes its news to every open tab.
//
// What keeps a local server like this safe:
//   - it listens on 127.0.0.1 only;
//   - every request must carry this server's own Host (a web page on another site that points a
//     domain name at 127.0.0.1 is refused: DNS rebinding);
//   - every /api request must carry the session cookie this server set (SameSite=Strict, so another
//     site cannot send it), and every request that changes something must also come from this
//     page's own origin;
//   - the page is served with a strict Content-Security-Policy and can load nothing from elsewhere
//     but the two fonts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from '../src/client.mjs';
import { EventStream } from '../src/stream.mjs';
import { WavError, checkRecording } from '../src/wav.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/logic.js': ['logic.js', 'text/javascript; charset=utf-8'],
  '/audio.js': ['audio.js', 'text/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com', "connect-src 'self'", "media-src 'self' blob:", "img-src 'self' data:",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
const MAX_BODY = 17 * 1024 * 1024; // a 12 MB recording as base64, and room for the rest
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COOKIE = 'nxmsg_session';

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

/**
 * @param {object} options
 * @param {import('../src/client.mjs').NxVetClient} options.client
 * @param {number} [options.port] 0 picks a free one.
 * @param {number} [options.idleMs] How long the NxVET stream stays open after the last tab closes.
 */
export async function createGuiServer({ client, port = 0, host = '127.0.0.1', streamOptions = {}, idleMs = 30_000, log = () => {} }) {
  const token = crypto.randomBytes(24).toString('base64url');
  const tabs = new Set();
  let stream = null;
  let idleTimer = null;
  let streamState = 'idle'; // idle | connecting | live | reconnecting | stopped
  // Presence this server switched on itself: renewed on each connect, and removed when it closes.
  // Presence that was already on (the assistant, or another window, is using it) is shown and can be
  // switched off by the person, but is never removed just because this server stops.
  let presenceMinutes = null;
  // Presence someone else switched on. It is renewed on connect too, so that if its owner stops
  // (and removes it), it comes back at the next reconnect instead of staying off.
  let presenceShared = false;
  const pending = new Map(); // message id -> timer: a burst of notices about one message is one fetch
  let queue = Promise.resolve();

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of tabs) res.write(frame);
  };
  const setState = (state, detail = null) => {
    streamState = state;
    broadcast('status', { state, detail });
  };
  const enqueue = (job) => { queue = queue.then(job).catch((error) => log(`stream: ${error.message}`)); };

  async function startStream() {
    clearTimeout(idleTimer);
    if (stream) return;
    const me = await client.me();
    stream = new EventStream({ client, organizationId: me.organizationId, ...streamOptions });
    setState('connecting');
    stream.on('open', () => {
      setState('live');
      // The tabs read the list again: cheap, and it catches anything no notice announced.
      broadcast('refresh', {});
      if (presenceMinutes || presenceShared) enqueue(() => client.startListening({ minutes: presenceMinutes || 60 }));
    });
    stream.on('close', (reason) => { if (reason !== 'stopped' && streamState === 'live') setState('reconnecting', reason); });
    stream.on('fatal', (error) => setState('stopped', error.message));
    stream.on('event', ({ type, data }) => {
      if (type === 'device_check_in_changed') return broadcast('devices', {});
      if (type !== 'staff_message') return undefined;
      if (!data?.id || !UUID.test(data.id) || /^0{8}-/.test(data.id)) return broadcast('refresh', {}); // "all read"
      clearTimeout(pending.get(data.id));
      pending.set(data.id, setTimeout(() => {
        pending.delete(data.id);
        enqueue(async () => {
          const message = await client.message(data.id);
          if (message) broadcast('message', message);
        });
      }, 150));
      return undefined;
    });
    stream.start();
  }

  function stopStreamSoon() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (tabs.size > 0 || !stream) return;
      stream.stop();
      stream = null;
      streamState = 'idle';
    }, idleMs);
    idleTimer.unref?.();
  }

  // ── requests ──────────────────────────────────────────────────────────────

  const origins = () => {
    const p = server.address().port;
    return [`http://127.0.0.1:${p}`, `http://localhost:${p}`];
  };

  function guard(req, url) {
    const hosts = origins().map((o) => o.slice('http://'.length));
    if (!hosts.includes(req.headers.host)) throw new HttpError(421, 'This server answers only as 127.0.0.1 or localhost.');
    if (!url.pathname.startsWith('/api/')) return;
    const cookie = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
    const given = Buffer.from(cookie ? cookie.slice(COOKIE.length + 1) : '');
    const wanted = Buffer.from(token);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
      throw new HttpError(401, 'Open the page again from the address this program printed.');
    }
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Requests from other sites are refused.');
    if (req.method !== 'GET' && !origins().includes(req.headers.origin)) {
      throw new HttpError(403, 'Changes are accepted from this page only.');
    }
  }

  async function body(req) {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send JSON.');
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, 'That is too large.');
      chunks.push(chunk);
    }
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed;
    } catch {
      throw new HttpError(400, 'The request could not be read.');
    }
  }

  const id = (value, what) => { if (!UUID.test(String(value))) throw new HttpError(400, `That is not a ${what} id.`); return String(value); };

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    let match;

    if (route === 'GET /api/state') {
      const me = await client.me();
      const [directory, presence] = await Promise.all([client.directory({ maxAgeMs: 0 }), client.listening().catch(() => ({ listening: false }))]);
      const name = (directory.people || []).find((p) => p.userId === me.userId)?.name || me.email;
      if (presenceMinutes === null) presenceShared = Boolean(presence.listening);
      return json(200, { me: { userId: me.userId, name, organizationName: me.organizationName }, people: directory.people || [], groups: directory.groups || [], presence, stream: streamState });
    }
    if (route === 'GET /api/messages') {
      const before = url.searchParams.get('before');
      if (before && Number.isNaN(Date.parse(before))) throw new HttpError(400, 'That is not a time.');
      return json(200, await client.messages({ limit: 100, before: before || undefined }));
    }
    if ((match = /^GET \/api\/messages\/([^/]+)\/audio$/.exec(route))) {
      const wav = await client.audio(id(match[1], 'message'));
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'cache-control': 'private, max-age=3600' });
      return res.end(wav);
    }
    if (route === 'POST /api/messages') {
      const b = await body(req);
      const target = {};
      if (b.toUserId) target.toUserId = id(b.toUserId, 'person');
      else if (b.toGroupId) target.toGroupId = id(b.toGroupId, 'group');
      else if (typeof b.toName === 'string' && b.toName.trim()) target.toName = b.toName.trim().slice(0, 120);
      else throw new HttpError(400, 'Choose who the message is for.');
      const clientMessageId = typeof b.clientMessageId === 'string' && /^[\w-]{8,64}$/.test(b.clientMessageId) ? b.clientMessageId : crypto.randomUUID();
      const message = { ...target, clientMessageId };
      if (typeof b.audioBase64 === 'string' && b.audioBase64) {
        if (!/^[A-Za-z0-9+/]+=*$/.test(b.audioBase64)) throw new HttpError(400, 'The recording could not be read.');
        message.wav = Buffer.from(b.audioBase64, 'base64');
        checkRecording(message.wav);
      } else {
        message.text = String(b.text ?? '').trim();
        if (!message.text) throw new HttpError(400, 'Type a message or record one.');
        if (message.text.length > 300) throw new HttpError(400, 'The message is too long (300 characters at most).');
      }
      return json(200, await client.send(message));
    }
    if (route === 'POST /api/read') {
      const b = await body(req);
      const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200).map((x) => id(x, 'message')) : [];
      if (ids.length === 0) throw new HttpError(400, 'Say which messages.');
      return json(200, await client.markRead(ids));
    }
    if (route === 'PUT /api/presence') {
      const already = presenceMinutes === null && (await client.listening().catch(() => ({ listening: false }))).listening;
      const result = await client.startListening({ minutes: 60 });
      if (!already) presenceMinutes = 60; // ours to renew and to remove
      else presenceShared = true;
      return json(200, result);
    }
    if (route === 'DELETE /api/presence') {
      presenceMinutes = null;
      presenceShared = false;
      await client.stopListening();
      return json(200, { listening: false, expiresAtIso: null });
    }
    if (route === 'GET /api/devices') {
      const devices = await client.devices();
      const rows = [];
      for (const device of devices.slice(0, 100)) rows.push({ ...device, checkIn: await client.getCheckIn(device.id).catch(() => null) });
      return json(200, { devices: rows });
    }
    if ((match = /^(PUT|DELETE) \/api\/devices\/([^/]+)\/check-in$/.exec(route))) {
      const device = id(match[2], 'device');
      if (match[1] === 'DELETE') { await client.checkOut(device); return json(200, { checkIn: null }); }
      const b = await body(req);
      const who = b.userId ? { userId: id(b.userId, 'person') } : typeof b.name === 'string' && b.name.trim() ? { name: b.name.trim().slice(0, 120) } : null;
      if (!who) throw new HttpError(400, 'Say who is checking in.');
      return json(200, { checkIn: await client.checkIn(device, who) });
    }
    if (route === 'GET /api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify({ state: streamState === 'idle' ? 'connecting' : streamState })}\n\n`);
      tabs.add(res);
      const beat = setInterval(() => res.write(': beat\n\n'), 20_000);
      res.on('close', () => { clearInterval(beat); tabs.delete(res); if (tabs.size === 0) stopStreamSoon(); });
      await startStream();
      return undefined;
    }
    throw new HttpError(404, 'Not found.');
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://local');
      guard(req, url);
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = req.method === 'GET' ? FILES[url.pathname] : null;
      if (!file) throw new HttpError(404, 'Not found.');
      const headers = { 'content-type': file[1], 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-frame-options': 'DENY' };
      if (url.pathname === '/') headers['set-cookie'] = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`;
      res.writeHead(200, headers);
      return res.end(fs.readFileSync(path.join(PUBLIC, file[0])));
    } catch (error) {
      if (res.headersSent) return res.end();
      let status = 500;
      let payload = { error: 'Something went wrong on this computer. Try again.' };
      if (error instanceof HttpError) { status = error.status; payload = { error: error.message, ...error.extra }; }
      else if (error instanceof WavError) { status = 400; payload = { error: error.message }; }
      else if (error instanceof ApiError) {
        // NxVET's own answer, in its own words (a 400 says why; a 429 says how long to wait).
        status = error.status >= 400 && error.status < 600 ? error.status : 502;
        payload = { error: error.message, retryAfterSeconds: error.retryAfterMs === null ? null : Math.ceil(error.retryAfterMs / 1000) };
      } else log(`error: ${error?.stack || error}`);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(payload));
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return {
    server,
    token,
    url: `http://127.0.0.1:${server.address().port}`,
    get tabs() { return tabs.size; },
    get streaming() { return Boolean(stream); },
    async close() {
      clearTimeout(idleTimer);
      for (const timer of pending.values()) clearTimeout(timer);
      stream?.stop();
      for (const res of tabs) res.end();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      if (presenceMinutes) await client.stopListening().catch(() => {});
    },
  };
}
