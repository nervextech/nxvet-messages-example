// The organization event stream: one long-lived request on which the server pushes a small notice
// whenever something changes, so nothing has to be polled.
//
// This class keeps exactly one connection open and looks after it:
//   - it resumes with Last-Event-ID after every disconnect, so no event is missed;
//   - the server ends every stream after about 30 minutes and on each deploy: that is normal, and
//     it reconnects after a short, jittered pause;
//   - a dead connection (no bytes for 60 seconds; the server sends a heartbeat every 15) is replaced;
//   - failures back off exponentially up to a minute, and a 429 waits for its Retry-After;
//   - a key that is refused (401/402/403/404) stops the stream for good instead of knocking forever.
//
// Events:
//   'event'  ({ id, type, data })   one notice
//   'sync'   (reason)               events may have been missed ('start', 'reset'): read the
//                                   current state through the REST API, then carry on
//   'open' / 'close' (reason)       connection state, for logs
//   'fatal'  (ApiError)             stopped for good
import { EventEmitter } from 'node:events';
import { ApiError, retryAfterMs } from './client.mjs';
import { createSseParser } from './sse.mjs';

const FATAL = new Set([400, 401, 402, 403, 404]);

export class EventStream extends EventEmitter {
  constructor({ client, organizationId, fetch = globalThis.fetch, silenceMs = 60_000, minDelayMs = 1_000, maxDelayMs = 60_000,
    random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout }) {
    super();
    this.client = client;
    this.organizationId = organizationId;
    this.lastEventId = null;
    this._fetch = fetch;
    this._silenceMs = silenceMs;
    this._minDelayMs = minDelayMs;
    this._maxDelayMs = maxDelayMs;
    this._random = random;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._failures = 0;
    this._serverRetryMs = null;
    this._abort = null;
    this._running = null;
    this._stopped = false;
    this._wake = null;
  }

  /** Starts the loop. Resolves when the stream has stopped (stop() or a fatal error). */
  start() {
    if (!this._running) this._running = this._run();
    return this._running;
  }

  stop() {
    this._stopped = true;
    this._abort?.abort();
    this._wake?.();
  }

  async _run() {
    while (!this._stopped) {
      const startedAt = Date.now();
      let wait = null;
      try {
        await this._connectOnce();
        // The server closed it (lifetime cap, deploy): expected. A connection that lasted counts as healthy.
        if (Date.now() - startedAt > 10_000) this._failures = 0;
        else this._failures++;
      } catch (error) {
        if (this._stopped) break;
        if (error instanceof ApiError && FATAL.has(error.status)) {
          this.emit('fatal', error);
          break;
        }
        this._failures++;
        if (error instanceof ApiError && error.retryAfterMs !== null) wait = error.retryAfterMs;
        this.emit('close', error.message);
      }
      if (this._stopped) break;
      await this._pause(wait ?? this._delay());
    }
    this.emit('close', 'stopped');
  }

  /** How long to wait before the next connection: short after a healthy one, growing after failures. */
  _delay() {
    const base = this._serverRetryMs ?? this._minDelayMs;
    if (this._failures === 0) return base + Math.floor(this._random() * base);
    const ceiling = Math.min(this._maxDelayMs, base * 2 ** Math.min(this._failures, 10));
    return Math.floor(ceiling / 2 + this._random() * (ceiling / 2));
  }

  _pause(ms) {
    return new Promise((resolve) => {
      const timer = this._setTimer(() => { this._wake = null; resolve(); }, ms);
      this._wake = () => { this._clearTimer(timer); this._wake = null; resolve(); };
    });
  }

  async _connectOnce() {
    const abort = new AbortController();
    this._abort = abort;
    let silence = null;
    const heard = () => {
      this._clearTimer(silence);
      silence = this._setTimer(() => abort.abort(new Error('no heartbeat')), this._silenceMs);
    };
    const resuming = this.lastEventId;
    // A resume must be answered with `resumed` (nothing lost) or `reset`. Until then it is unknown.
    let answered = !resuming;
    const settle = (ok) => {
      if (answered) return;
      answered = true;
      if (!ok) this.emit('sync', 'reset');
    };

    try {
      heard();
      const headers = { ...this.client.authHeaders(), accept: 'text/event-stream', 'cache-control': 'no-cache' };
      if (resuming) headers['last-event-id'] = resuming;
      const url = `${this.client.baseUrl}/api/organizations/${this.organizationId}/stream`;
      let response;
      try {
        response = await this._fetch(url, { headers, signal: abort.signal });
      } catch (error) {
        throw new ApiError(0, `event stream: ${abort.signal.reason?.message || error.message}`);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const wait = retryAfterMs(response.headers.get('retry-after'));
        throw new ApiError(response.status, `event stream: the server answered ${response.status}`,
          { retryAfterMs: response.status === 429 ? wait ?? 30_000 : null });
      }
      this.emit('open', { resumed: Boolean(resuming) });
      if (!resuming) this.emit('sync', 'start');

      const parser = createSseParser({
        onRetry: (ms) => { this._serverRetryMs = Math.min(Math.max(ms, 250), this._maxDelayMs); },
        onComment: (text) => { if (text === 'heartbeat') settle(false); },
        onEvent: ({ id, event, data }) => {
          if (event === 'resumed') return settle(true);
          if (event === 'reset') {
            answered = true;
            this.lastEventId = null;
            return this.emit('sync', 'reset');
          }
          settle(false);
          if (id) this.lastEventId = id;
          let payload = null;
          try {
            payload = JSON.parse(data);
          } catch {
            return; // not for us
          }
          this.emit('event', { id, type: event, data: payload?.data ?? {} });
        },
      });
      const decoder = new TextDecoder();
      try {
        for await (const chunk of response.body) {
          heard();
          parser.feed(decoder.decode(chunk, { stream: true }));
        }
      } catch (error) {
        if (this._stopped) return;
        throw new ApiError(0, `event stream: ${abort.signal.reason?.message || error.message}`);
      }
      this.emit('close', 'ended by the server');
    } finally {
      this._clearTimer(silence);
      this._abort = null;
    }
  }
}
