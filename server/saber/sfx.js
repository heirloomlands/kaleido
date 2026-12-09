// Blaster sounds for Auto mode, made here rather than downloaded: a "pew" (a bright tone that drops in pitch over a
// quarter of a second, with a buzzy edge and a little noise), a deflect (a hard metallic strike, ringing partials,
// then a shorter pew for the ricochet) and a hit (a noisy thump). Every shot gets a slightly different pitch, length
// and pan, so a volley does not sound like one sample on repeat.
//
// Your own sounds win: WAV files in <workDir>/sounds named blaster*.wav, deflect*.wav or hit*.wav (16-bit PCM or
// 32-bit float, any rate, mono or stereo) are used instead, picked at random per shot.
import fs from 'node:fs';
import path from 'node:path';

const SR = 44100;

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

// The film blaster was a hammer striking a long, taut steel guy-wire: the strike's click runs down the wire, and steel
// is dispersive (high frequencies travel faster than low ones), so the click arrives as a falling "pyeww" sweep, with
// a fainter repeat each time it bounces back along the wire. Here the same thing is done to a click: a chain of
// first-order allpass filters disperses it (high first, low last), a short feedback echo is the wire's return trips,
// a little saturation gives the steel its bite. No sine-wave beep anywhere.
function disperse(x, stages, a) {
  // y[n] = -a·x[n] + x[n-1] + a·y[n-1], cascaded; group delay is longest at low frequencies when a > 0
  let cur = x;
  for (let s = 0; s < stages; s++) {
    const out = new Float32Array(cur.length);
    let x1 = 0, y1 = 0;
    for (let i = 0; i < cur.length; i++) { const y = -a * cur[i] + x1 + a * y1; x1 = cur[i]; y1 = y; out[i] = y; }
    cur = out;
  }
  return cur;
}
function biquad(x, type, f, q = 0.707) {
  const w = (2 * Math.PI * f) / SR, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2; const a0 = 1 + al, a1 = -2 * cs, a2 = 1 - al;
  if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = (1 + cs) / 2; } else if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = (1 - cs) / 2; } else { b0 = al; b1 = 0; b2 = -al; }
  const out = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const y = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0; x2 = x1; x1 = x[i]; y2 = y1; y1 = y; out[i] = y; }
  return out;
}
const normalise = (x, peak) => { let m = 0; for (const v of x) m = Math.max(m, Math.abs(v)); if (m > 0) for (let i = 0; i < x.length; i++) x[i] *= peak / m; return x; };
/**
 * One blaster shot. pitch scales the sweep (higher = a smaller gun), length its duration (s), grit the hammer noise.
 * Different shooters get different pitches; every shot is a little different.
 */
function blaster(r, { pitch = 1, length = 0.32, grit = 1, gain = 0.85 } = {}) {
  const n = Math.round(length * SR), click = new Float32Array(n);
  // the hammer: a sharp click plus a few milliseconds of noise, and the wire struck again a moment later (a double hit)
  const hit = (at, amp) => { const i0 = Math.round(at * SR); for (let i = 0; i < 0.004 * SR && i0 + i < n; i++) click[i0 + i] += (i === 0 ? 1 : 0) * amp + (r() * 2 - 1) * amp * 0.35 * grit * Math.exp(-i / (0.0012 * SR)); };
  hit(0, 1); hit(0.006 + r() * 0.004, 0.45);
  // the wire: the allpass coefficient and stage count set how far and how fast the sweep falls (≈ 4.5 kHz → 400 Hz
  // over about a fifth of a second); the pitch moves it all up or down
  // (each stage delays the lows ~14 samples more than the highs at a = 0.9, so ~400 stages make a ~0.13 s sweep)
  const a = Math.min(0.94, Math.max(0.86, 0.9 + 0.04 * (1 - pitch))), stages = Math.round((380 + r() * 100) / pitch);
  let y = disperse(click, stages, a);
  // the wire's return trips: echoes ~28 ms apart, each a little duller
  const d = Math.round((0.024 + r() * 0.008) * SR); let lp = 0;
  for (let i = d; i < n; i++) { lp += (y[i - d] - lp) * 0.5; y[i] += lp * 0.42; }
  y = biquad(biquad(y, 'hp', 320 * pitch), 'lp', 9000);
  normalise(y, 1);
  // steel bite, then the shape: instant attack, quick fall, a tail that rings out
  for (let i = 0; i < n; i++) { const t = i / SR, env = Math.min(1, i / 30) * (0.75 * Math.exp(-t / 0.07) + 0.25 * Math.exp(-t / 0.16)) * Math.min(1, (n - i) / (0.03 * SR)); y[i] = Math.tanh(y[i] * 2.2) * env; }
  return normalise(y, gain);
}
/** A bolt striking a lit blade: a hard electric crack, a sizzle that burns off over a tenth of a second, a low thump. */
function strike(r, { dur = 0.4, gain = 0.9 } = {}) {
  const n = Math.round(dur * SR), out = new Float32Array(n);
  let lp = 0, ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    // crackle: sparse random impulses, densest at the start
    const crack = r() < 0.25 * Math.exp(-t / 0.05) ? (r() * 2 - 1) * 1.4 : 0;
    const noise = (r() * 2 - 1) * Math.exp(-t / 0.035);
    lp += ((r() * 2 - 1) - lp) * 0.05; ph += (2 * Math.PI * (110 - 40 * Math.min(1, t / 0.2))) / SR;
    out[i] = crack + noise * 0.9 + (lp * 1.5 + Math.sin(ph) * 0.5) * Math.exp(-t / 0.08);
  }
  let y = biquad(biquad(out, 'hp', 140), 'lp', 11000);
  for (let i = 0; i < n; i++) y[i] = Math.tanh(y[i] * 1.6) * Math.min(1, i / 20) * Math.min(1, (n - i) / (0.08 * SR));
  return normalise(y, gain);
}
function thump(r, { dur = 0.3, gain = 0.8 } = {}) {
  const n = Math.round(dur * SR), out = new Float32Array(n);
  let lp = 0, ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR; lp += ((r() * 2 - 1) - lp) * 0.08; ph += (2 * Math.PI * (140 - 80 * t / 0.3)) / SR;
    out[i] = (lp * 2.2 * Math.exp(-14 * t) + Math.sin(ph) * 0.6 * Math.exp(-18 * t)) * Math.min(1, (n - i) / (0.06 * SR)) * gain;
  }
  return out;
}

/** Reads a WAV (PCM 16 or float 32) as mono floats at 44.1 kHz; null when it cannot. */
function readWav(file) {
  try {
    const b = fs.readFileSync(file);
    if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return null;
    let o = 12, fmt = null, data = null;
    while (o + 8 <= b.length) { const id = b.toString('ascii', o, o + 4), sz = b.readUInt32LE(o + 4); if (id === 'fmt ') fmt = { tag: b.readUInt16LE(o + 8), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) }; if (id === 'data') data = b.subarray(o + 8, o + 8 + sz); o += 8 + sz + (sz & 1); }
    if (!fmt || !data) return null;
    const bytes = fmt.bits / 8, frames = Math.floor(data.length / (bytes * fmt.ch)), mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) { let s = 0; for (let c = 0; c < fmt.ch; c++) { const q = (i * fmt.ch + c) * bytes; s += fmt.bits === 16 ? data.readInt16LE(q) / 32768 : fmt.bits === 32 && fmt.tag === 3 ? data.readFloatLE(q) : fmt.bits === 24 ? (data.readIntLE(q, 3) / 8388608) : 0; } mono[i] = s / fmt.ch; }
    if (fmt.sr === SR) return mono;
    const k = fmt.sr / SR, out = new Float32Array(Math.floor(frames / k));
    for (let i = 0; i < out.length; i++) { const x = i * k, a = Math.floor(x), f = x - a; out[i] = mono[a] * (1 - f) + (mono[a + 1] ?? 0) * f; }
    return out;
  } catch { return null; }
}
const scaled = (x, k) => x.map((v) => v * k);
function ownSounds(dir) {
  const out = { blaster: [], deflect: [], hit: [] };
  try { for (const f of fs.readdirSync(dir)) { const m = /^(blaster|deflect|hit).*\.wav$/i.exec(f); if (m) { const s = readWav(path.join(dir, f)); if (s) out[m[1].toLowerCase()].push(s); } } } catch { /* no folder */ }
  return out;
}

/**
 * A stereo WAV as long as the video with a sound for every cue that needs one. events: [{ t, kind: 'shot'|'deflect'|'hit'|'ricochet', x (0..1, for pan) }].
 * Returns the number of sounds placed.
 */
export function writeSfxTrack(file, duration, events, { soundsDir, seed = 7 } = {}) {
  const r = rng(seed), own = ownSounds(soundsDir || '');
  const n = Math.ceil((duration + 0.6) * SR), L = new Float32Array(n), R = new Float32Array(n);
  const pickOwn = (k) => (own[k].length ? own[k][Math.floor(r() * own[k].length)] : null);
  let placed = 0;
  for (const e of events) {
    const v = 0.9 + r() * 0.2;
    let s;
    // each side's shooter has a gun of their own: one pitch per side, a little variation per shot
    const gun = (e.x ?? 0.5) < 0.5 ? 0.95 : 1.08;
    if (e.kind === 'shot') s = pickOwn('blaster') || blaster(r, { pitch: gun * v, length: 0.28 + r() * 0.08 });
    else if (e.kind === 'deflect') s = pickOwn('deflect') || strike(r);
    else if (e.kind === 'ricochet') s = pickOwn('blaster') ? scaled(pickOwn('blaster'), 0.5) : blaster(r, { pitch: 1.25 * v, length: 0.22, grit: 0.6, gain: 0.5 });
    else s = pickOwn('hit') || thump(r);
    const pan = Math.max(-1, Math.min(1, ((e.x ?? 0.5) - 0.5) * 1.4)), gl = Math.cos((pan + 1) * Math.PI / 4), gr = Math.sin((pan + 1) * Math.PI / 4);
    const at = Math.round(Math.max(0, e.t) * SR);
    for (let i = 0; i < s.length && at + i < n; i++) { L[at + i] += s[i] * gl; R[at + i] += s[i] * gr; }
    placed++;
  }
  // gentle limiter so a dense volley does not clip
  let peak = 0; for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  const g = peak > 0.95 ? 0.95 / peak : 1;
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i] * g)) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i] * g)) * 32767), 46 + i * 4); }
  fs.writeFileSync(file, buf);
  return placed;
}

// ------------------------------------------------------------------------------------------ the two sound stems
// With a sound library (sounds.js: your imported blaster reel and saber font), the effects come in two stems that
// can each be switched on or off when mixing a copy:
//   blasters  every shot (a real recording, pitched a little per shooter), the ricochet, a thump for a hit
//   saber     the font's ignition and retraction when a blade lights up or goes out, its hum while a blade is lit
//             (louder as the blade moves), a swing for every fast move, a clash where a bolt strikes the blade
// Without a library the synthesized sounds above stand in.
const peakAt = (x) => { let m = 0, at = 0; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > m) { m = Math.abs(x[i]); at = i; } return at; };
/** Resample to play `rate` times faster (higher pitch, shorter). */
function repitch(x, rate) {
  if (Math.abs(rate - 1) < 1e-3) return x;
  const out = new Float32Array(Math.floor(x.length / rate));
  for (let i = 0; i < out.length; i++) { const p = i * rate, a = Math.floor(p), f = p - a; out[i] = x[a] * (1 - f) + (x[a + 1] ?? 0) * f; }
  return out;
}
function stereoWav(file, L, R) {
  let peak = 0; for (let i = 0; i < L.length; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  const g = peak > 0.95 ? 0.95 / peak : 1, n = L.length, buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i] * g)) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i] * g)) * 32767), 46 + i * 4); }
  fs.writeFileSync(file, buf);
}
function bus(duration) {
  const n = Math.ceil((duration + 0.6) * SR), L = new Float32Array(n), R = new Float32Array(n);
  const put = (s, t, gain = 1, x = 0.5) => {
    const pan = Math.max(-1, Math.min(1, (x - 0.5) * 1.4)), gl = Math.cos((pan + 1) * Math.PI / 4) * gain, gr = Math.sin((pan + 1) * Math.PI / 4) * gain;
    const at = Math.round(t * SR);
    for (let i = Math.max(0, -at); i < s.length && at + i < n; i++) { L[at + i] += s[i] * gl; R[at + i] += s[i] * gr; }
  };
  return { n, L, R, put };
}

/**
 * Writes blasters.wav and saber.wav into dir. events as for writeSfxTrack (kinds shot, deflect, ricochet, hit);
 * motion: the tracker's blade timeline ({ fps, speed[], spans, on, off }) for the hum, swings, ignitions, retractions.
 * pal: sounds.js palette(). Returns { blasters, saber } (paths, saber null without a motion timeline) and counts.
 */
export function writeStems(dir, duration, events, motion, pal, { seed = 7 } = {}) {
  const r = rng(seed), pick = (arr) => (arr?.length ? arr[Math.floor(r() * arr.length)] : null);
  const counts = { blasters: 0, clashes: 0, swings: 0, ignitions: 0, retractions: 0 };
  // ---- blasters
  const B = bus(duration);
  for (const e of events) {
    const v = 0.97 + r() * 0.06, gun = (e.x ?? 0.5) < 0.5 ? 0.96 : 1.05, x = e.x ?? 0.5;
    if (e.kind === 'shot') {
      const s = pick(pal.blaster);
      // a recording's loudest moment is its crack: line that up with the moment the bolt leaves the gun
      if (s) { const p = repitch(s, gun * v); B.put(p, e.t - Math.min(0.03, peakAt(p) / SR), 0.9, x); } else B.put(blaster(r, { pitch: gun * v, length: 0.3 }), e.t, 1, x);
      counts.blasters++;
    } else if (e.kind === 'ricochet') {
      const s = pick(pal.blaster);
      B.put(s ? repitch(s, 1.18 * v) : blaster(r, { pitch: 1.25 * v, length: 0.22, grit: 0.6 }), e.t, 0.45, x);
    } else if (e.kind === 'hit') B.put(thump(r), e.t, 0.8, x);
    else if (e.kind === 'deflect' && !pal.clash?.length) B.put(strike(r), e.t, 0.9, x);   // no font: the synthesized crack
  }
  const blastersFile = path.join(dir, 'blasters.wav');
  stereoWav(blastersFile, B.L, B.R);
  // ---- saber
  let saberFile = null;
  if (motion?.spans?.length && (pal.hum?.length || pal.swing?.length || pal.clash?.length)) {
    const S = bus(duration), fps = motion.fps || 30, sp = motion.speed || [];
    const speedAt = (t) => sp[Math.round(t * fps)] || 0;
    const hum = pick(pal.hum);
    for (const [a, b] of motion.spans) {
      const ign = (motion.on || []).find((t) => Math.abs(t - a) < 0.6) ?? (a > 0.3 ? a : null);
      const inS = ign != null ? pick(pal.in) : null;
      if (inS) { S.put(inS, Math.max(0, ign - 0.03), 0.9); counts.ignitions++; }
      // the hum: looped with a crossfade, swelling with the blade's speed (the louder whoosh-hum of a swung saber)
      if (hum && hum.length > SR * 0.5) {
        const h0 = a + (inS ? Math.min(0.6, inS.length / SR * 0.5) : 0), h1 = b, xf = Math.round(0.08 * SR), seg = hum.length - xf;
        const i0 = Math.round(h0 * SR), i1 = Math.min(S.n, Math.round(h1 * SR) + Math.round(0.15 * SR));
        let sm = 0;
        for (let i = i0; i < i1; i++) {
          const k = (i - i0) % seg, cycle = Math.floor((i - i0) / seg);
          let v = hum[k];
          if (k < xf && cycle > 0) { const f = k / xf; v = hum[k] * f + hum[seg + k] * (1 - f); }
          const tt = i / SR; sm += ((0.3 + 0.3 * Math.min(1, speedAt(tt) / 4)) - sm) * 0.0008;
          const env = Math.min(1, (i - i0) / (0.25 * SR), (i1 - i) / (0.15 * SR));
          S.L[i] += v * sm * env; S.R[i] += v * sm * env;
        }
      }
      // the retraction where the last blade goes out (not at the very end of the video)
      if ((motion.off || []).some((t) => Math.abs(t - b) < 0.05)) { const o = pick(pal.out); if (o) { S.put(o, Math.max(0, b - 0.15), 0.85); counts.retractions++; } }
    }
    // swings: the fast moves (a peak of tip speed), each lined up on its loudest moment, louder for faster
    if (pal.swing?.length) {
      let last = -9;
      for (let k = 2; k < sp.length - 2; k++) {
        const v = sp[k], t = k / fps;
        if (v < 2.2 || t - last < 0.35) continue;
        let peak = true; for (let j = Math.max(0, k - Math.round(0.12 * fps)); j <= Math.min(sp.length - 1, k + Math.round(0.12 * fps)); j++) if (sp[j] > v) { peak = false; break; }
        if (!peak || !motion.spans.some(([a, b]) => t > a + 0.3 && t < b)) continue;
        const s = pick(pal.swing), rate = 0.94 + r() * 0.12, p = repitch(s, rate);
        S.put(p, t - peakAt(p) / SR, Math.min(1, 0.45 + (v - 2.2) / 5), 0.5);
        last = t; counts.swings++;
      }
    }
    // clashes where a bolt strikes the blade
    for (const e of events) if (e.kind === 'deflect') { const s = pick(pal.clash); if (s) { S.put(s, e.t - Math.min(0.02, peakAt(s) / SR), 0.85, e.x ?? 0.5); counts.clashes++; } }
    saberFile = path.join(dir, 'saber.wav');
    stereoWav(saberFile, S.L, S.R);
  }
  return { blasters: blastersFile, saber: saberFile, counts };
}
