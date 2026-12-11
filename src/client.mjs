// A small client for the NxVET staff messages API. One instance per process.
//
// What it takes care of, so the rest of the app does not have to:
//   - a timeout on every request;
//   - retries with backoff and jitter on network errors, 502/503/504 and 429 (honouring Retry-After),
//     for requests that are safe to repeat. A send is made safe to repeat by its clientMessageId:
//     the server returns the first message instead of ringing a badge twice;
//   - the caller's identity and the staff list are fetched once and reused.
import crypto from 'node:crypto';
import { contentTypeOf } from './wav.mjs';

export class ApiError extends Error {
  constructor(status, message, { retryAfterMs = null, body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.body = body;
  }
}

const RETRYABLE = new Set([429, 502, 503, 504]);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After as milliseconds (seconds or an HTTP date), or null. */
export function retryAfterMs(header, now = Date.now()) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** Exponential backoff with full jitter: somewhere between 0 and min(cap, base * 2^attempt). */
export function backoffMs(attempt, { base = 500, cap = 8000, random = Math.random } = {}) {
  return Math.floor(random() * Math.min(cap, base * 2 ** attempt));
}

function explain(status, text) {
  let detail = '';
  try {
    const json = JSON.parse(text);
    detail = json.message || json.error || json.title || json.detail || '';
  } catch {
    detail = (text || '').trim();
  }
  detail = String(detail).slice(0, 300);
  if (status === 401) return 'The API key was not accepted (wrong, revoked or expired).';
  if (status === 402) return 'This organization has no plan, so the API is closed to it.';
  if (status === 403) return detail || 'This API key is not allowed to do that.';
  if (status === 429) return detail || 'Too many requests. Slow down and try again.';
  return detail || `The server answered ${status}.`;
}

export class NxVetClient {
  /**
   * @param {object} options
   * @param {string} options.apiKey
   * @param {string} [options.baseUrl]
   * @param {typeof fetch} [options.fetch] For tests.
   * @param {number} [options.timeoutMs] Per attempt.
   * @param {number} [options.maxRetries] Extra attempts after the first.
   */
  constructor({ apiKey, baseUrl = 'https://app.nx.vet', fetch = globalThis.fetch, timeoutMs = 20_000, maxRetries = 3,
    sleep = defaultSleep, random = Math.random, userAgent = 'nxvet-messages-example' }) {
    if (!apiKey) throw new Error('apiKey is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.userAgent = userAgent;
    this._fetch = fetch;
    this._sleep = sleep;
    this._random = random;
    this._me = null;
    this._directory = null;
    // Not enumerable: a stray console.log(client) or JSON.stringify never shows the key.
    Object.defineProperty(this, '_apiKey', { value: apiKey, enumerable: false });
  }

  authHeaders() {
    return { authorization: `Bearer ${this._apiKey}`, 'user-agent': this.userAgent };
  }

  /**
   * One API call. `retry` says the request may be sent again after a failure whose outcome is
   * unknown (a timeout, a dropped connection, a 5xx): true for reads, and for writes that the
   * server treats as the same request.
   */
  async request(method, path, { query, body, raw = null, binary = false, retry = method === 'GET', retryConflict = false, signal } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const headers = { ...this.authHeaders(), accept: binary ? 'audio/wav' : 'application/json' };
    let payload;
    if (raw) {
      // Bytes as they are (a recording): no JSON, no base64.
      headers['content-type'] = raw.contentType;
      payload = raw.bytes;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      let response;
      try {
        response = await this._fetch(url, { method, headers, body: payload, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!retry || attempt >= this.maxRetries) {
          throw new ApiError(0, `Could not reach ${url.host}: ${error.name === 'TimeoutError' ? 'timed out' : error.message}`);
        }
        await this._sleep(backoffMs(attempt, { random: this._random }));
        continue;
      }
      if (response.ok) {
        if (response.status === 204) return null;
        if (binary) return Buffer.from(await response.arrayBuffer());
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      }
      const text = await response.text().catch(() => '');
      const wait = retryAfterMs(response.headers.get('retry-after'));
      // A 429 was refused before anything happened, so it is always safe to send again.
      // 409 on a send: another request with the same clientMessageId is still running. Asking again
      // returns that request's message once it has finished.
      const retryable = RETRYABLE.has(response.status) || (retryConflict && response.status === 409);
      const mayRetry = retryable && (retry || response.status === 429) && attempt < this.maxRetries;
      // Never sit on a long Retry-After inside a request: hand it to the caller to decide.
      if (!mayRetry || (wait !== null && wait > 15_000)) {
        throw new ApiError(response.status, explain(response.status, text), { retryAfterMs: wait, body: text });
      }
      await this._sleep(wait ?? backoffMs(attempt, { random: this._random }));
    }
  }

  /** Who the key acts as: `{ userId, organizationId, organizationName, email }`. Fetched once. */
  async me() {
    if (!this._me) {
      const me = await this.request('GET', '/api/auth/me');
      const organizationId = me?.apiKey?.organizationId || me?.organizationId;
      if (!me?.userId || !organizationId) throw new ApiError(0, 'The server did not say who this key belongs to.');
      this._me = { userId: me.userId, organizationId, organizationName: me.organizationName || '', email: me.email || '' };
    }
    return this._me;
  }

  async _org() {
    return `/api/nxhub/organizations/${(await this.me()).organizationId}`;
  }

  /** Who can be sent to: `{ people: [{ userId, name, role, checkedIn }], groups: [{ id, name, members }] }`. */
  async directory({ maxAgeMs = 60_000 } = {}) {
    const fresh = this._directory && Date.now() - this._directory.at < maxAgeMs;
    if (!fresh) this._directory = { at: Date.now(), value: await this.request('GET', `${await this._org()}/staff-groups`) };
    return this._directory.value;
  }

  /** Your messages, newest first: `{ messages, unreadCount, nextBefore }`. */
  async messages({ unreadOnly = false, limit, before, everyone = false } = {}) {
    return this.request('GET', `${await this._org()}/staff-messages`, {
      query: { unreadOnly: unreadOnly || undefined, limit, before, scope: everyone ? 'all' : undefined },
    });
  }

  /** One message, or null when it does not exist or is not yours to see. */
  async message(id) {
    try {
      return await this.request('GET', `${await this._org()}/staff-messages/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** A message's audio as a WAV file (16 kHz mono). */
  async audio(id) {
    return this.request('GET', `${await this._org()}/staff-messages/${encodeURIComponent(id)}/audio`, { binary: true });
  }

  async unreadCount() {
    return (await this.request('GET', `${await this._org()}/staff-messages/unread-count`)).unreadCount;
  }

  /** Mark messages for you as opened: an array of ids, or 'all'. */
  async markRead(ids) {
    const body = ids === 'all' ? { all: true } : { ids: [...ids] };
    return this.request('POST', `${await this._org()}/staff-messages/read`, { body, retry: true });
  }

  /**
   * Send typed text (spoken on the badge) or a recording (a WAV file, or Opus in Ogg or WebM, as a Buffer) to one
   * person (`toUserId`, or `toName` for a check-in name) or one group (`toGroupId`).
   * Always carries a clientMessageId, so a retry can never deliver it twice. Pass your own to
   * retry safely across calls (after a crash, say): the same id always means the same message.
   */
  async send({ toUserId, toName, toGroupId, text, wav, clientMessageId = crypto.randomUUID() }) {
    const target = { toUserId, toName, toGroupId, clientMessageId };
    const path = `${await this._org()}/staff-messages`;
    // A recording goes as the request body itself: a quarter smaller than base64 in JSON.
    const result = wav
      ? await this.request('POST', `${path}/audio`, { query: target, raw: { bytes: Buffer.from(wav), contentType: contentTypeOf(Buffer.from(wav)) }, retry: true, retryConflict: true })
      : await this.request('POST', path, { body: { ...target, text }, retry: true, retryConflict: true });
    return { ...result, clientMessageId };
  }

  /**
   * "I take my messages without a badge": until it lapses or stopListening() is called, a message
   * a colleague says for you on a badge goes to your Messages instead of being refused because you
   * are not checked in. Call it again to extend. Returns `{ listening, expiresAtIso }`.
   */
  async startListening({ minutes } = {}) {
    return this.request('PUT', `${await this._org()}/staff-messages/presence`, { body: { minutes }, retry: true });
  }

  async stopListening() {
    await this.request('DELETE', `${await this._org()}/staff-messages/presence`, { retry: true });
  }

  async listening() {
    return this.request('GET', `${await this._org()}/staff-messages/presence`);
  }

  /** The clinic's devices (Extero badges, NxHUBs, Clips): `[{ id, serial, name }]`. */
  async devices() {
    const devices = await this.request('GET', '/api/devices');
    return (devices || []).map((d) => ({ id: d.id, serial: d.serial, name: d.friendlyName || d.serial }));
  }

  /** Who is checked in on a device: `{ userId, displayName, email, sinceIso, expiresAtIso }`, or null. */
  async getCheckIn(deviceId) {
    return (await this.request('GET', `/api/nxhub/devices/${encodeURIComponent(deviceId)}/check-in`)).checkIn;
  }

  /** Check a member (`userId`) or a check-in name (`name`) in on a device, replacing whoever was on it. */
  async checkIn(deviceId, who) {
    this._directory = null;
    return (await this.request('PUT', `/api/nxhub/devices/${encodeURIComponent(deviceId)}/check-in`, { body: who, retry: true })).checkIn;
  }

  /** Check whoever is on a device out. Safe to repeat. */
  async checkOut(deviceId) {
    this._directory = null;
    await this.request('DELETE', `/api/nxhub/devices/${encodeURIComponent(deviceId)}/check-in`, { retry: true });
  }
}
