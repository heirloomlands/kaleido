// The shared audio engine for every sound tool in the suite: one AudioContext, the library, decoding and
// analysis (waveform peaks, tempo, key, loudness), the DSP worklet, and the knob widget the gear is built from.
import { h } from './ui.js';
import { api } from './api.js';

// ---------------------------------------------------------------------------------------------------- context
let ctx = null;
let workletReady = null;
export function getCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    document.addEventListener('pointerdown', wake, true);
    document.addEventListener('keydown', wake, true);
  }
  return ctx;
}
export function wake() { const c = getCtx(); if (c.state !== 'running') return c.resume().catch(() => {}); return Promise.resolve(); }
/** Register the suite's AudioWorklet processors once (saturator, redux, limiter, gate, recorder). */
export function loadWorklet() {
  const c = getCtx();
  if (!workletReady) {
    workletReady = c.audioWorklet ? c.audioWorklet.addModule('/worklets/kaleido-dsp.js').then(() => true).catch((e) => { console.warn('worklet failed', e); return false; }) : Promise.resolve(false);
  }
  return workletReady;
}

// ---------------------------------------------------------------------------------------------------- maths
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -120);
export const fmtTime = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
export const fmtTimeMs = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}.${String(Math.floor((s % 1) * 10))}`; };
export const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz` : `${Math.round(f)} Hz`);
const NOTES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export function noteName(f) {
  if (!(f > 0)) return '';
  const n = Math.round(12 * Math.log2(f / 440)) + 69;
  const cents = Math.round(1200 * Math.log2(f / (440 * Math.pow(2, (n - 69) / 12))));
  return `${NOTES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}${cents ? (cents > 0 ? ' +' : ' ') + cents + '¢' : ''}`;
}
/** A log-spaced frequency axis helper: x in 0..1 ↔ frequency between lo and hi. */
export const logX = (f, lo = 20, hi = 20000) => Math.log(f / lo) / Math.log(hi / lo);
export const logF = (x, lo = 20, hi = 20000) => lo * Math.pow(hi / lo, clamp(x, 0, 1));

// ---------------------------------------------------------------------------------------------------- library
let libCache = null;
export async function library(rescan = false) {
  if (libCache && !rescan) return libCache;
  libCache = await api.get('/api/library' + (rescan ? '?rescan=1' : ''));
  return libCache;
}
export const streamUrl = (id) => `/api/library/stream/${id}`;

// ---------------------------------------------------------------------------------------------------- decoding + analysis
const decoded = new Map();
/** Decode a URL (or a File) into an AudioBuffer, cached by key. */
export async function decode(src, key) {
  const k = key || (typeof src === 'string' ? src : src.name + ':' + src.size);
  if (decoded.has(k)) return decoded.get(k);
  const p = (async () => {
    const ab = typeof src === 'string' ? await fetch(src).then((r) => { if (!r.ok) throw new Error('could not fetch ' + src); return r.arrayBuffer(); }) : await src.arrayBuffer();
    return getCtx().decodeAudioData(ab);
  })();
  decoded.set(k, p);
  p.catch(() => decoded.delete(k));
  if (decoded.size > 12) decoded.delete(decoded.keys().next().value);
  return p;
}

/** Loudness peaks at PPS readings per second, for drawing waveforms (max of |sample| in the slice, mono-summed). */
export function peaksOf(buf, pps = 100) {
  const ch = buf.numberOfChannels, step = Math.floor(buf.sampleRate / pps), N = Math.floor(buf.length / step);
  const out = new Float32Array(N);
  const data = Array.from({ length: ch }, (_, c) => buf.getChannelData(c));
  for (let i = 0; i < N; i++) {
    let m = 0;
    const s = i * step, e = s + step;
    for (let j = s; j < e; j += 2) { let v = 0; for (let c = 0; c < ch; c++) v += data[c][j]; v = Math.abs(v / ch); if (v > m) m = v; }
    out[i] = m;
  }
  return out;
}

/** Tempo and the position of beat one, from onset autocorrelation. Good on dance music; a guess on anything loose. */
export function findBpm(buf, { lo = 70, hi = 190 } = {}) {
  const sr = buf.sampleRate, d = buf.getChannelData(0), hop = Math.round(sr / 200), n = Math.min(Math.floor(d.length / hop), 200 * 180);
  if (n < 800) return null;
  const e = new Float32Array(n), on = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * hop, len = j + hop; j < len; j += 4) s += d[j] * d[j]; e[i] = Math.sqrt(s); }
  for (let i = 1; i < n; i++) on[i] = Math.max(0, e[i] - e[i - 1]);
  const maxLag = Math.ceil(12000 / lo) + 2, ac = new Float32Array(maxLag + 1);
  for (let lag = Math.floor(12000 / hi) - 1; lag <= maxLag; lag++) { let a = 0; for (let i = 0; i < n - lag; i += 2) a += on[i] * on[i + lag]; ac[lag] = a / (n - lag); }
  let best = 0, bestBpm = 0;
  for (let bpm = lo; bpm < hi; bpm += 0.25) {
    const p = 12000 / bpm; let sc = 0;
    for (const k of [1, 2, 4]) { const x = p * k; if (x < maxLag) { const f = Math.floor(x); sc += ac[f] + (ac[f + 1] - ac[f]) * (x - f); } }
    if (sc > best) { best = sc; bestBpm = bpm; }
  }
  if (!bestBpm) return null;
  if (Math.abs(bestBpm - Math.round(bestBpm)) <= 0.3) bestBpm = Math.round(bestBpm);
  const per = 12000 / bestBpm; let bestPh = 0, bestS = -1;
  for (let ph = 0; ph < per; ph++) { let t = 0; for (let x = ph; x < n; x += per) t += on[Math.round(x)] || 0; if (t > bestS) { bestS = t; bestPh = ph; } }
  // Beat one of the bar: of the four phases of the beat, the one with the strongest downbeat energy.
  const bar = per * 4; let barPh = bestPh, barS = -1;
  for (let k = 0; k < 4; k++) { const ph = bestPh + k * per; let t = 0; for (let x = ph; x < n; x += bar) t += (e[Math.round(x)] || 0); if (t > barS) { barS = t; barPh = ph; } }
  return { bpm: bestBpm, grid: barPh / 200, beat: bestPh / 200, confidence: Math.min(1, best / (ac.reduce((a, b) => a + b, 0) / ac.length + 1e-9) / 6) };
}

// Key detection: a chromagram (energy per pitch class) correlated with the Krumhansl key profiles.
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const CAMELOT = { major: { C: '8B', 'C♯': '3B', D: '10B', 'D♯': '5B', E: '12B', F: '7B', 'F♯': '2B', G: '9B', 'G♯': '4B', A: '11B', 'A♯': '6B', B: '1B' },
  minor: { C: '5A', 'C♯': '12A', D: '7A', 'D♯': '2A', E: '9A', F: '4A', 'F♯': '11A', G: '6A', 'G♯': '1A', A: '8A', 'A♯': '3A', B: '10A' } };
export function findKey(buf) {
  const sr = buf.sampleRate, d = buf.getChannelData(0), N = 4096;
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float32Array(N), im = new Float32Array(N), chroma = new Float32Array(12);
  const start = Math.floor(d.length * 0.1), end = Math.floor(d.length * 0.9), hop = N * 8;   // every 8th frame of the middle 80%
  let frames = 0;
  for (let s = start; s + N < end && frames < 400; s += hop, frames++) {
    for (let i = 0; i < N; i++) { re[i] = d[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 2; k < N / 2; k++) {
      const f = (k * sr) / N; if (f < 55 || f > 4200) continue;
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const pc = ((Math.round(12 * Math.log2(f / 440)) % 12) + 12 + 9) % 12;
      chroma[pc] += mag * mag;
    }
  }
  let best = { score: -2 };
  for (let r = 0; r < 12; r++) {
    for (const [name, prof] of [['major', MAJ], ['minor', MIN]]) {
      let sc = corr(chroma, prof, r);
      if (sc > best.score) best = { score: sc, root: r, mode: name };
    }
  }
  if (!(best.score > -2)) return null;
  const root = NOTES[best.root];
  return { key: `${root} ${best.mode}`, root, mode: best.mode, camelot: CAMELOT[best.mode][root], confidence: clamp((best.score - 0.5) / 0.45, 0, 1) };
}
function corr(ch, prof, rot) {
  let mx = 0, my = 0; for (let i = 0; i < 12; i++) { mx += ch[i]; my += prof[i]; } mx /= 12; my /= 12;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < 12; i++) { const x = ch[(i + rot) % 12] - mx, y = prof[i] - my; sxy += x * y; sxx += x * x; syy += y * y; }
  return sxy / (Math.sqrt(sxx * syy) + 1e-9);
}
/** In-place radix-2 FFT (re, im of length 2^k). */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
/** Average loudness in dBFS (RMS over the whole track), used to auto-match two tracks. */
export function loudness(buf) {
  const d = buf.getChannelData(0); let s = 0, n = 0;
  for (let i = 0; i < d.length; i += 8) { s += d[i] * d[i]; n++; }
  return gainToDb(Math.sqrt(s / Math.max(1, n)));
}
/** Everything the Decks want to know about a track, cached in localStorage by id. */
export async function analyse(buf, id) {
  const key = 'kaleido:analysis:' + id;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(key) || 'null'); } catch { /* none */ }
  const peaks = peaksOf(buf, 100);
  if (saved && saved.v === 2) return { ...saved, peaks };
  const t = findBpm(buf), k = findKey(buf), l = loudness(buf);
  const out = { v: 2, bpm: t ? t.bpm : 0, grid: t ? t.grid : 0, beatConf: t ? t.confidence : 0, key: k ? k.key : '', camelot: k ? k.camelot : '', keyConf: k ? k.confidence : 0, loud: l, duration: buf.duration };
  try { localStorage.setItem(key, JSON.stringify(out)); } catch { /* full */ }
  return { ...out, peaks };
}
/** Are two Camelot codes mixable (same, ±1 on the wheel, or the relative key)? */
export function compatibleKeys(a, b) {
  if (!a || !b) return false;
  const pa = /^(\d+)([AB])$/.exec(a), pb = /^(\d+)([AB])$/.exec(b);
  if (!pa || !pb) return false;
  const na = +pa[1], nb = +pb[1];
  if (pa[2] === pb[2]) { const d = Math.abs(na - nb); return d === 0 || d === 1 || d === 11; }
  return na === nb;
}

// ---------------------------------------------------------------------------------------------------- the knob
/**
 * A rotary control. opts: { label, short, min (-1 or 0), max (1), value (rest), step, fmt(v) → text, on(v), fine }
 * Drag up/down, scroll, arrow keys, double-click to reset. Values are in the knob's own range (default -1..1).
 */
export function knob(opts) {
  const min = opts.min ?? -1, max = opts.max ?? 1, rest = opts.value ?? (min < 0 ? 0 : min);
  let v = rest, startY = 0, startV = 0, dragging = false;
  const el = h('div.knob', { tabindex: 0, role: 'slider', 'aria-label': opts.label, title: `${opts.label}: drag up or down, scroll, or use the arrow keys. Double-click to reset.` },
    h('i'), h('b.kval'), h('span', opts.short || opts.label));
  const val = el.querySelector('.kval');
  const set = (n, quiet) => {
    n = clamp(n, min, max);
    if (opts.detent !== false && min < 0 && Math.abs(n - rest) < (max - min) * 0.02) n = rest;    // a centre click
    v = n;
    const t = (v - min) / (max - min);
    el.style.setProperty('--rot', ((t * 2 - 1) * 135).toFixed(1) + 'deg');
    el.style.setProperty('--t', t.toFixed(3));
    el.setAttribute('aria-valuenow', v.toFixed(3));
    el.classList.toggle('moved', Math.abs(v - rest) > 1e-6);
    val.textContent = opts.fmt ? opts.fmt(v) : (min < 0 ? (v > 0 ? '+' : '') + v.toFixed(2) : v.toFixed(2));
    if (!quiet && opts.on) opts.on(v);
  };
  el.addEventListener('pointerdown', (e) => { if (el.classList.contains('dead') || e.button) return; dragging = true; startY = e.clientY; startV = v; el.setPointerCapture(e.pointerId); el.classList.add('held'); e.preventDefault(); });
  el.addEventListener('pointermove', (e) => { if (!dragging) return; const px = (e.shiftKey ? 600 : 150); set(startV + ((startY - e.clientY) / px) * (max - min)); });
  const up = () => { dragging = false; el.classList.remove('held'); };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  el.addEventListener('dblclick', () => set(rest));
  el.addEventListener('wheel', (e) => { if (el.classList.contains('dead')) return; e.preventDefault(); set(v + (e.deltaY < 0 ? 1 : -1) * (max - min) * (e.shiftKey ? 0.005 : 0.03)); }, { passive: false });
  el.addEventListener('keydown', (e) => {
    const s = (max - min) * (e.shiftKey ? 0.01 : 0.04);
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { set(v + s); e.preventDefault(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { set(v - s); e.preventDefault(); }
    else if (e.key === 'Home' || e.key === '0') { set(rest); e.preventDefault(); }
  });
  set(v, true);
  return { el, set, get: () => v, reset: () => set(rest), dead: (d) => el.classList.toggle('dead', !!d) };
}

/** A vertical fader (an input[type=range] rotated), 0..1 with a VU strip next to it. */
export function fader({ label, value = 0.85, on, vu = true, klass = '' }) {
  const input = h('input', { type: 'range', min: 0, max: 1000, step: 1, value: Math.round(value * 1000), 'aria-label': label, title: `${label}. Double-click to reset.` });
  input.addEventListener('input', () => on && on(input.value / 1000));
  input.addEventListener('dblclick', () => { input.value = Math.round(value * 1000); on && on(value); });
  const meter = vu ? h('i.vu') : null;
  const el = h('div', { class: `fader ${klass}` }, input, meter);
  return { el, input, meter, get: () => input.value / 1000, set: (v) => { input.value = Math.round(clamp(v, 0, 1) * 1000); on && on(v); } };
}

/** Reads a level in 0..1 from an analyser (time-domain RMS, with a peak hold). */
export function levelMeter(analyser) {
  const buf = new Float32Array(analyser.fftSize);
  let peak = 0, hold = 0;
  return {
    read() {
      analyser.getFloatTimeDomainData(buf);
      let s = 0, p = 0;
      for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v * v; const a = Math.abs(v); if (a > p) p = a; }
      const rms = Math.sqrt(s / buf.length);
      if (p >= peak) { peak = p; hold = 30; } else if (hold > 0) hold--; else peak *= 0.95;
      return { rms, peak: p, held: peak, db: gainToDb(rms), clip: p >= 0.999 };
    },
  };
}

/** Paint a VU strip (.vu element) with a 0..1 level and a clip flag. */
export function paintVu(el, lvl, clip) {
  if (!el) return;
  el.style.setProperty('--lv', clamp(lvl, 0, 1).toFixed(3));
  el.classList.toggle('hot', !!clip);
}

/** A sound source for the EQ / Rack: a track from the library or a file (through an <audio> element), the mic, or a captured tab. */
export class Source {
  constructor() {
    this.ctx = getCtx();
    this.out = this.ctx.createGain();
    this.audio = h('audio', { preload: 'auto', crossOrigin: 'anonymous', hidden: true });
    document.body.append(this.audio);
    this.mediaNode = this.ctx.createMediaElementSource(this.audio);
    this.mediaNode.connect(this.out);
    this.live = null; this.stream = null; this.kind = 'none'; this.title = ''; this.blob = null;
    this.onchange = null;
  }
  _emit() { this.onchange && this.onchange(this); }
  stopLive() {
    if (this.live) { try { this.live.disconnect(); } catch { /* ok */ } this.live = null; }
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
  }
  async loadUrl(url, title) {
    this.stopLive(); if (this.blob) { URL.revokeObjectURL(this.blob); this.blob = null; }
    this.audio.src = url; this.title = title || url; this.kind = 'track'; this._emit();
  }
  async loadFile(file) {
    this.stopLive(); if (this.blob) URL.revokeObjectURL(this.blob);
    this.blob = URL.createObjectURL(file); this.audio.src = this.blob; this.title = file.name; this.kind = 'file'; this._emit();
  }
  async mic(deviceId) {
    await wake();
    const want = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    if (deviceId) want.deviceId = { exact: deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio: want });
    this.audio.pause(); this.stopLive();
    this.stream = stream; this.live = this.ctx.createMediaStreamSource(stream); this.live.connect(this.out);
    this.kind = 'mic'; this.title = (stream.getAudioTracks()[0] || {}).label || 'Microphone'; this._emit();
  }
  async capture() {
    await wake();
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { suppressLocalAudioPlayback: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    stream.getVideoTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) { stream.getTracks().forEach((t) => t.stop()); throw new Error('No sound came with that. Pick a tab and tick "Also share tab audio".'); }
    this.audio.pause(); this.stopLive();
    this.stream = stream; this.live = this.ctx.createMediaStreamSource(new MediaStream([track])); this.live.connect(this.out);
    track.addEventListener('ended', () => { this.stopLive(); this.kind = 'none'; this._emit(); });
    this.kind = 'tab'; this.title = 'Captured tab'; this._emit();
  }
  get playing() { return this.kind === 'mic' || this.kind === 'tab' || (!this.audio.paused && !this.audio.ended); }
  toggle() { if (this.kind === 'track' || this.kind === 'file') { wake(); if (this.audio.paused) this.audio.play().catch(() => {}); else this.audio.pause(); } }
  dispose() { this.stopLive(); this.audio.pause(); this.audio.remove(); if (this.blob) URL.revokeObjectURL(this.blob); }
}

/** A WAV encoder for recordings (interleaved Float32 chunks → 16-bit PCM WAV blob). */
export function wavBlob(chunks, channels, sampleRate) {
  const frames = chunks.reduce((n, c) => n + c.length / channels, 0);
  const buf = new ArrayBuffer(44 + frames * channels * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + frames * channels * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, channels, true); v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * channels * 2, true); v.setUint16(32, channels * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, frames * channels * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) v.setInt16(o, Math.max(-1, Math.min(1, c[i])) * 32767, true);
  return new Blob([buf], { type: 'audio/wav' });
}

/** A 2 s noise room for reverbs. */
export function roomBuffer(seconds = 2.2, decay = 2.6) {
  const c = getCtx(), len = Math.floor(c.sampleRate * seconds), buf = c.createBuffer(2, len, c.sampleRate);
  for (let ch = 0; ch < 2; ch++) { const d = buf.getChannelData(ch); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay); }
  return buf;
}
