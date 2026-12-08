// A Server-Sent Events parser: feed it text as it arrives, get whole events out.
// Follows the WHATWG rules the API relies on: fields `id`, `event`, `data`, `retry`; a line starting
// with ":" is a comment (the server's heartbeat); a blank line ends an event; lines end in LF, CRLF or CR.

export function createSseParser({ onEvent, onComment = () => {}, onRetry = () => {} }) {
  let buffer = '';
  let id = null;
  let event = '';
  let data = [];

  function line(text) {
    if (text === '') {
      if (data.length > 0 || event) onEvent({ id, event: event || 'message', data: data.join('\n') });
      id = null;
      event = '';
      data = [];
      return;
    }
    if (text.startsWith(':')) return onComment(text.slice(1).trim());
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id' && !value.includes('\0')) id = value;
    else if (field === 'retry' && /^\d+$/.test(value)) onRetry(Number(value));
  }

  return {
    feed(chunk) {
      buffer += chunk;
      // A CR at the very end may be half of a CRLF: wait for the next chunk before deciding.
      for (;;) {
        const match = /\r\n|\n|\r(?!$)/.exec(buffer);
        if (!match) break;
        line(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    },
  };
}
