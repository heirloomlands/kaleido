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

function pew(r, { f0 = 2600, f1 = 260, dur = 0.26, gain = 0.8 } = {}) {
  const n = Math.round(dur * SR), out = new Float32Array(n);
  let ph = 0, ph2 = 0, lp = 0;
  for (let i = 0; i < n; i++) {
    const x = i / n, f = f1 + (f0 - f1) * Math.pow(1 - x, 2.4);           // fast drop, then a tail
    ph += (2 * Math.PI * f) / SR; ph2 += (2 * Math.PI * f * 2.01) / SR;
    const env = Math.min(1, i / (0.003 * SR)) * Math.pow(1 - x, 1.6);
    const tone = Math.sin(ph + 0.9 * Math.sin(ph * 0.5)) * 0.7 + Math.sign(Math.sin(ph2)) * 0.12;
    lp += ((r() * 2 - 1) - lp) * 0.3;
    out[i] = (tone + lp * 0.18 * (1 - x)) * env * gain;
  }
  return out;
}
function strike(r, { dur = 0.45, gain = 0.9 } = {}) {
  const n = Math.round(dur * SR), out = new Float32Array(n);
  const partials = [1180, 1730, 2410, 3320, 4870].map((f) => ({ f: f * (0.92 + r() * 0.16), ph: r() * 6.28, d: 6 + r() * 10 }));
  let hp = 0, prev = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const nz = r() * 2 - 1; hp = 0.85 * (hp + nz - prev); prev = nz;          // crackle
    let ring = 0; for (const p of partials) ring += Math.sin(p.ph + 2 * Math.PI * p.f * t) * Math.exp(-p.d * t);
    out[i] = (hp * Math.exp(-38 * t) * 0.9 + ring * 0.22) * Math.min(1, i / 40) * Math.min(1, (n - i) / (0.12 * SR)) * gain;
  }
  return out;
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
    if (e.kind === 'shot') s = pickOwn('blaster') || pew(r, { f0: 2600 * v, f1: 240 * v, dur: 0.22 + r() * 0.08 });
    else if (e.kind === 'deflect') s = pickOwn('deflect') || strike(r);
    else if (e.kind === 'ricochet') s = pew(r, { f0: 3400 * v, f1: 700 * v, dur: 0.16, gain: 0.45 });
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
