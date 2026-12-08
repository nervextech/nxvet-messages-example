// New messages for you, as they arrive, without polling.
//
// It listens to the event stream and, for each `staff_message` notice, fetches that one message.
// Each time the stream connects (start-up, and about every 30 minutes after) and when the stream
// says events may have been missed (a reset), it lists the unread ones once: one cheap request that
// catches anything a notice did not announce, for example during a server deploy.
// Each message is emitted once.
//
// Events:
//   'message' (message)        a message for you that you did not send
//   'activity' ({ id, kind })  something else happened to a message you can see (read, delivery, sent by you)
//   'error' (Error)            a request failed; the feed carries on
//   'fatal' (Error)            the stream stopped for good
import { EventEmitter } from 'node:events';
import { EventStream } from './stream.mjs';

const REMEMBER = 2000;

export class MessageFeed extends EventEmitter {
  /**
   * @param {number|null} [presenceMinutes] Take messages without a badge for this long, renewed each
   *   time the stream connects (about every 30 minutes). null leaves it alone.
   */
  constructor({ client, stream = null, streamOptions = {}, presenceMinutes = null }) {
    super();
    this.client = client;
    this._presenceMinutes = presenceMinutes;
    this._stream = stream;
    this._streamOptions = streamOptions;
    this._seen = new Set();
    this._queue = Promise.resolve();
  }

  async start() {
    const me = await this.client.me();
    this._stream ??= new EventStream({ client: this.client, organizationId: me.organizationId, ...this._streamOptions });
    this._stream.on('sync', (reason) => { if (reason === 'reset') this._enqueue(() => this._sync()); });
    this._stream.on('event', (event) => {
      if (event.type !== 'staff_message' || !event.data?.id) return;
      if (event.data.kind === 'sent') this._enqueue(() => this._fetch(event.data.id));
      else this.emit('activity', { id: event.data.id, kind: event.data.kind });
    });
    this._stream.on('fatal', (error) => this.emit('fatal', error));
    this._stream.on('open', (info) => {
      this.emit('open', info);
      this._enqueue(() => this._sync());
      if (this._presenceMinutes) this._enqueue(() => this.client.startListening({ minutes: this._presenceMinutes }));
    });
    this._stream.on('close', (reason) => this.emit('close', reason));
    this._stream.start();
    return me;
  }

  stop() {
    this._stream?.stop();
  }

  /** One request at a time, in order: a burst of notices never becomes a burst of requests. */
  _enqueue(job) {
    this._queue = this._queue.then(job).catch((error) => this.emit('error', error));
    return this._queue;
  }

  /** Waits until everything received so far has been handled (for tests and a clean exit). */
  idle() {
    return this._queue;
  }

  _deliver(message) {
    if (!message || this._seen.has(message.id)) return;
    this._seen.add(message.id);
    if (this._seen.size > REMEMBER) this._seen.delete(this._seen.values().next().value);
    if (message.toMe && !message.sentByMe) this.emit('message', message);
    else this.emit('activity', { id: message.id, kind: 'sent' });
  }

  async _fetch(id) {
    if (this._seen.has(id)) return;
    this._deliver(await this.client.message(id));
  }

  async _sync() {
    const page = await this.client.messages({ unreadOnly: true, limit: 50 });
    for (const message of [...(page?.messages || [])].reverse()) this._deliver(message); // oldest first
  }
}
