// Recording a message in the browser, and turning it into what the API takes: a 16 kHz, 16-bit,
// mono WAV file. The browser records in its own format; it is decoded and resampled here.
import { MAX_RECORD_MS, MIN_RECORD_MS, encodeWav, isSilent } from './logic.js';

export const canRecord = () => Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && (window.AudioContext || window.webkitAudioContext));

export class RecordingError extends Error {}

/**
 * Starts recording. Returns { stop(), cancel(), done } where `done` resolves to
 * { wav: Uint8Array, durationMs } or rejects with a RecordingError whose message can be shown.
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
  const recorder = new MediaRecorder(media);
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
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx();
        const decoded = await ctx.decodeAudioData(await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer());
        ctx.close();
        const frames = Math.max(1, Math.round(decoded.duration * 16000));
        const offline = new OfflineAudioContext(1, frames, 16000);
        const source = offline.createBufferSource();
        source.buffer = decoded;
        source.connect(offline.destination);
        source.start();
        const samples = (await offline.startRendering()).getChannelData(0);
        if (isSilent(samples)) throw new RecordingError('Nothing was heard. Check the microphone and try again.');
        resolve({ wav: encodeWav(samples, 16000), durationMs: Math.round((samples.length / 16000) * 1000) });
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
