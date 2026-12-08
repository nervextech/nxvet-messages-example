// Checks a recording before it is uploaded, so a file the server would refuse never leaves the
// computer. It accepts exactly what the server accepts: a WAV file of integer PCM (8, 16, 24 or 32
// bits) or float (32 or 64 bits), with the plain or the "extensible" header, 1 to 8 channels
// (the server mixes them to one), 8 to 48 kHz, 0.5 to 60 seconds, 12 MB at most.

export class WavError extends Error {}

export const MIN_MS = 500;
export const MAX_MS = 60_000;
export const MAX_BYTES = 12 * 1024 * 1024;

const PCM = 1;
const FLOAT = 3;
const EXTENSIBLE = 0xfffe;
const CONVERT = 'Convert it with: ffmpeg -i in.m4a -ac 1 -ar 16000 -c:a pcm_s16le out.wav';
const COMPRESSED = { 2: 'ADPCM', 0x11: 'ADPCM', 6: 'A-law', 7: 'μ-law', 0x50: 'MP3', 0x55: 'MP3' };

/** What kind of audio file this is, by its first bytes, when it is a common one. */
function sniff(b) {
  const ascii = (at, text) => b.length >= at + text.length && b.toString('latin1', at, at + text.length) === text;
  if (ascii(0, 'ID3') || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'an MP3 file';
  if (ascii(4, 'ftyp')) return 'an M4A or MP4 file (AAC)';
  if (ascii(0, 'OggS')) return 'an Ogg file';
  if (ascii(0, 'fLaC')) return 'a FLAC file';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'a WebM file';
  if (ascii(0, 'RF64')) return 'an RF64 file (a WAV over 4 GB)';
  return null;
}

/** Reads a WAV header: `{ sampleRate, channels, bitsPerSample, float, durationMs }`. Throws a WavError. */
export function inspectWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    const kind = Buffer.isBuffer(buffer) ? sniff(buffer) : null;
    throw new WavError(`That is ${kind ? `${kind}, not a WAV file` : 'not a WAV file'}. ${CONVERT}`);
  }
  let offset = 12;
  let format = null;
  let dataBytes = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || start + size > buffer.length) throw new WavError('That WAV file is damaged.');
      let tag = buffer.readUInt16LE(start);
      if (tag === EXTENSIBLE) {
        if (size < 40) throw new WavError('That WAV file is damaged.');
        tag = buffer.readUInt16LE(start + 24);
      }
      format = {
        tag,
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        blockAlign: buffer.readUInt16LE(start + 12),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      // A streaming writer may stamp 0 or a size past the end: the rest of the file is the audio.
      const available = buffer.length - start;
      dataBytes = size === 0 || size > available ? available : size;
      break;
    }
    if (size > buffer.length - start) throw new WavError('That WAV file is cut short or damaged.');
    offset = start + size + (size % 2);
  }
  if (!format) throw new WavError('That WAV file has no format header.');
  const { tag, channels, sampleRate, blockAlign, bitsPerSample } = format;
  if (tag !== PCM && tag !== FLOAT) {
    throw new WavError(COMPRESSED[tag] ? `That WAV file holds ${COMPRESSED[tag]} audio, which is compressed. ${CONVERT}` : `That WAV file is compressed or in an unknown encoding. ${CONVERT}`);
  }
  if (tag === PCM && ![8, 16, 24, 32].includes(bitsPerSample)) throw new WavError(`${bitsPerSample}-bit audio is not supported. ${CONVERT}`);
  if (tag === FLOAT && ![32, 64].includes(bitsPerSample)) throw new WavError(`${bitsPerSample}-bit float audio is not supported. ${CONVERT}`);
  if (channels < 1 || channels > 8) throw new WavError(`The recording has ${channels} channels; 1 to 8 are accepted.`);
  if (sampleRate < 8000 || sampleRate > 48000) throw new WavError(`A sample rate of ${sampleRate} Hz is not supported (8 to 48 kHz). ${CONVERT}`);
  const frameBytes = (bitsPerSample / 8) * channels;
  if (blockAlign !== frameBytes) throw new WavError('That WAV file is damaged.');
  if (dataBytes === null || Math.floor(dataBytes / frameBytes) === 0) throw new WavError('That WAV file has no audio in it.');
  const durationMs = Math.floor((Math.floor(dataBytes / frameBytes) * 1000) / sampleRate);
  return { sampleRate, channels, bitsPerSample, float: tag === FLOAT, durationMs };
}

/** Throws a WavError with what to do when the server would refuse this recording. */
export function checkRecording(buffer) {
  if (buffer.length > MAX_BYTES) throw new WavError('The recording is too large (12 MB at most). Send at most one minute, mono if you can.');
  const info = inspectWav(buffer);
  if (info.durationMs < MIN_MS) throw new WavError('The recording is too short (half a second at least).');
  if (info.durationMs > MAX_MS) throw new WavError('The recording is too long (60 seconds at most).');
  return info;
}
