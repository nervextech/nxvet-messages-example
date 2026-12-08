// Recording a message in the browser. Chrome, Edge and Firefox record Opus (in WebM or Ogg), which
// the API takes as it is: about 4 KB a second at 32 kbit/s. A browser that records anything else
// (older Safari: AAC) gets its recording turned into a 16 kHz, 16-bit mono WAV file here, which the
// API also takes.
// Either way the recording is decoded once here, to refuse silence before anything is uploaded.
import { MAX_RECORD_MS, MIN_RECORD_MS, encodeWav, isSilent } from './logic.js';

export const canRecord = () => Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && (window.AudioContext || window.webkitAudioContext));

export class RecordingError extends Error {}

/**
 * Starts recording. Returns { stop(), cancel(), done } where `done` resolves to
 * { bytes: Uint8Array, type, durationMs } (Opus as recorded, or a WAV file) or rejects with a
 * RecordingError whose message can be shown.
 * It stops by itself at 60 seconds. `onTick(elapsedMs)` is called about four times a second.
 */
export async function startRecording({ onTick = () => {} } = {}) {
  let media;
  try {
    media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (error) {
    throw new RecordingError(error?.name === 'NotAllowedError'
      ? 'The browser was not allowed to use the microphone. Allow it in the address bar, or type the message.'
      : 'No microphone was found. Type the message instead.');
  }
  // Opus where the browser can record it: the server takes it as it is. 32 kbit/s is clear speech
  // (the badge plays 16 kHz); left to itself Chrome records at about 128 kbit/s, four times the size.
  const opus = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus'].find((t) => window.MediaRecorder.isTypeSupported?.(t));
  const recorder = opus ? new MediaRecorder(media, { mimeType: opus, audioBitsPerSecond: 32_000 }) : new MediaRecorder(media);
  const chunks = [];
  const started = performance.now();
  let cancelled = false;
  const release = () => media.getTracks().forEach((t) => t.stop());
  const ticker = setInterval(() => {
    const elapsed = performance.now() - started;
    onTick(elapsed);
    if (elapsed >= MAX_RECORD_MS && recorder.state === 'recording') recorder.stop();
  }, 250);

  const done = new Promise((resolve, reject) => {
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = () => { clearInterval(ticker); release(); reject(new RecordingError('The recording failed. Try again.')); };
    recorder.onstop = async () => {
      clearInterval(ticker);
      release();
      if (cancelled) return reject(new RecordingError(''));
      try {
        const elapsed = performance.now() - started;
        if (elapsed < MIN_RECORD_MS) throw new RecordingError('That was too short. Hold on a little longer.');
        const recorded = new Blob(chunks, { type: recorder.mimeType });
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx();
        const decoded = await ctx.decodeAudioData(await recorded.arrayBuffer());
        ctx.close();
        const frames = Math.max(1, Math.round(decoded.duration * 16000));
        const offline = new OfflineAudioContext(1, frames, 16000);
        const source = offline.createBufferSource();
        source.buffer = decoded;
        source.connect(offline.destination);
        source.start();
        const samples = (await offline.startRendering()).getChannelData(0);
        if (isSilent(samples)) throw new RecordingError('Nothing was heard. Check the microphone and try again.');
        const durationMs = Math.round((samples.length / 16000) * 1000);
        if (/opus/.test(recorder.mimeType)) {
          resolve({ bytes: new Uint8Array(await recorded.arrayBuffer()), type: recorder.mimeType.split(';')[0], durationMs });
        } else {
          resolve({ bytes: encodeWav(samples, 16000), type: 'audio/wav', durationMs });
        }
      } catch (error) {
        reject(error instanceof RecordingError ? error : new RecordingError('The recording could not be read. Try again, or type the message.'));
      }
    };
  });
  recorder.start();
  return {
    done,
    stop: () => { if (recorder.state === 'recording') recorder.stop(); },
    cancel: () => { cancelled = true; if (recorder.state === 'recording') recorder.stop(); },
  };
}
