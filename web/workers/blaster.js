// The blaster detector as a module worker (the detector itself lives in ../lib/blaster-core.js, shared with the server).
// Message in: { samples: Float32Array, sampleRate, sensitivity (0.3..1.5), minGap (s) }. Message out: { cues, frames }.
import { detectBlasters } from '../lib/blaster-core.js';

self.onmessage = (e) => {
  const { samples, sampleRate, sensitivity, minGap } = e.data;
  self.postMessage(detectBlasters(samples, sampleRate, { sensitivity, minGap }, (p) => self.postMessage({ progress: p })));
};
