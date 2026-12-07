// Finds blaster fire in a soundtrack. A blaster shot is a short, bright burst: a sharp attack, most of its energy
// between 2 and 8 kHz, and a pitch that sweeps down over the next 100-300 ms (the "pew"). This runs a short-
// time FFT over mono samples, builds an onset curve from the high band, picks the peaks, and scores each one on
// those three traits. Shared by the page's worker and the server (Auto mode). Out: { cues: [{ t, score, dur, attack, brightness, sweep }], frames }.
const N = 1024, HOP = 256;

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let j = 0; j < len / 2; j++) { const a = i + j, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr; re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti; const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } }
  }
}

/** samples: mono Float32Array; returns { cues, frames }. onProgress(0..1) is called now and then. */
export function detectBlasters(samples, sr, { sensitivity = 1, minGap = 0.12 } = {}, onProgress = () => {}) {
  const frames = Math.max(0, Math.floor((samples.length - N) / HOP));
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float32Array(N), im = new Float32Array(N), binHz = sr / N;
  const b = (f) => Math.min(N / 2 - 1, Math.max(1, Math.round(f / binHz)));
  const LO = b(300), MID = b(2000), HI = b(8000), TOP = b(Math.min(16000, sr / 2 - 100));
  const total = new Float32Array(frames), high = new Float32Array(frames), cent = new Float32Array(frames), flux = new Float32Array(frames);
  let prev = new Float32Array(N / 2);
  const mag = new Float32Array(N / 2);
  for (let f = 0; f < frames; f++) {
    const s = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = samples[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let tot = 0, hi = 0, cw = 0, fl = 0;
    for (let k = 1; k < N / 2; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]); mag[k] = m;
      tot += m; cw += m * k;
      if (k >= MID && k < HI) { hi += m; const d = m - prev[k]; if (d > 0) fl += d; }
    }
    total[f] = tot; high[f] = hi; cent[f] = tot > 0 ? (cw / tot) * binHz : 0; flux[f] = fl;
    prev.set(mag);
    if (f % 2000 === 0) onProgress(f / frames);
  }
  // normalise the onset curve and pick peaks over a moving threshold
  let mx = 0; for (let f = 0; f < frames; f++) if (flux[f] > mx) mx = flux[f];
  const on = new Float32Array(frames); for (let f = 0; f < frames; f++) on[f] = mx > 0 ? flux[f] / mx : 0;
  const W = 40, cues = [], gapF = Math.round((minGap * sr) / HOP);
  let lastPick = -1e9;
  for (let f = 3; f < frames - 16; f++) {
    let isMax = true; for (let k = -4; k <= 4; k++) if (k && on[f + k] >= on[f]) { isMax = false; break; }
    if (!isMax) continue;
    let m = 0, c = 0; for (let k = Math.max(0, f - W); k < Math.min(frames, f + W); k++) { m += on[k]; c++; } m /= c;
    const thr = (m * 2.2 + 0.035) / sensitivity;
    if (on[f] < thr || f - lastPick < gapF) continue;
    // traits
    let before = 0; for (let k = 1; k <= 8; k++) before += high[f - Math.min(f, k)]; before /= 8;
    const attack = Math.min(1, high[f] / (before * 3 + 1e-6));                              // how much louder than the moment before
    const brightness = total[f] > 0 ? Math.min(1, (high[f] / total[f]) * 2.2) : 0;           // share of energy in 2-8 kHz
    const c0 = (cent[f] + cent[f + 1] + cent[f + 2]) / 3, c1 = (cent[f + 10] + cent[f + 11] + cent[f + 12]) / 3;
    const sweep = c0 > 0 ? Math.min(1, Math.max(0, (c0 - c1) / c0) * 2.5) : 0;             // the pitch falling over ~130 ms
    let decayF = 0; for (let k = 1; k < 40 && f + k < frames; k++) { decayF = k; if (high[f + k] < high[f] * 0.35) break; }
    const dur = Math.min(0.45, Math.max(0.18, (decayF * HOP) / sr + 0.12));
    const score = Math.min(1, 0.32 * Math.min(1, on[f] / (thr * 2)) + 0.28 * attack + 0.22 * brightness + 0.18 * sweep);
    if (score < 0.3) continue;
    cues.push({ t: Math.round(((f * HOP) / sr) * 1000) / 1000, score: Math.round(score * 100) / 100, dur: Math.round(dur * 100) / 100, attack: Math.round(attack * 100) / 100, brightness: Math.round(brightness * 100) / 100, sweep: Math.round(sweep * 100) / 100 });
    lastPick = f;
  }
  return { cues, frames };
}
