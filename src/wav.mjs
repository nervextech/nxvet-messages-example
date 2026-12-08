// Checks a recording before it is uploaded, so a file the server would refuse never leaves the
// computer: it must be a PCM 16-bit mono WAV of 0.5 to 60 seconds, 6 MB at most.

export class WavError extends Error {}

export const MIN_MS = 500;
export const MAX_MS = 60_000;
export const MAX_BYTES = 6 * 1024 * 1024;

/** Reads a WAV header: `{ sampleRate, channels, bitsPerSample, durationMs }`. Throws a WavError. */
export function inspectWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavError('That is not a WAV file.');
  }
  let offset = 12;
  let format = null;
  let dataBytes = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 24 <= buffer.length) {
      format = {
        tag: buffer.readUInt16LE(offset + 8),
        channels: buffer.readUInt16LE(offset + 10),
        sampleRate: buffer.readUInt32LE(offset + 12),
        bitsPerSample: buffer.readUInt16LE(offset + 22),
      };
    } else if (id === 'data') {
      dataBytes = Math.min(size, buffer.length - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!format || dataBytes === null) throw new WavError('That WAV file has no audio in it.');
  // 0xFFFE is "extensible", which wraps plain PCM in most recorders.
  if ((format.tag !== 1 && format.tag !== 0xfffe) || format.bitsPerSample !== 16) {
    throw new WavError('The recording must be 16-bit PCM. Convert it with: ffmpeg -i in.m4a -ac 1 -ar 16000 -c:a pcm_s16le out.wav');
  }
  if (format.channels !== 1) throw new WavError('The recording must be mono. Convert it with: ffmpeg -i in.wav -ac 1 out.wav');
  if (!format.sampleRate) throw new WavError('That WAV file has no sample rate.');
  const durationMs = Math.round((dataBytes / 2 / format.sampleRate) * 1000);
  return { sampleRate: format.sampleRate, channels: 1, bitsPerSample: 16, durationMs };
}

/** Throws a WavError with what to do when the server would refuse this recording. */
export function checkRecording(buffer) {
  if (buffer.length > MAX_BYTES) throw new WavError('The recording is too large (6 MB at most). Use 16 kHz mono.');
  const info = inspectWav(buffer);
  if (info.durationMs < MIN_MS) throw new WavError('The recording is too short (half a second at least).');
  if (info.durationMs > MAX_MS) throw new WavError('The recording is too long (60 seconds at most).');
  return info;
}
