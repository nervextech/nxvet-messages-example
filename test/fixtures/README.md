# Test fixtures

Generated tones only, no recordings of people:

- `tone-*.ogg`, `tone-*.webm`: `ffmpeg -f lavfi -i sine=frequency=440` encoded with libopus (or Vorbis, or Opus 5.1, which the server refuses).
- `chrome-tone.webm`: Chrome's `MediaRecorder` (`audio/webm;codecs=opus`) recording its fake microphone, a test tone, for 2.5 s. Its Segment and Cluster sizes are "unknown" and it has no duration, as every browser recording does.
