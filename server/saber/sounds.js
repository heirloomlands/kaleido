// The sound library: real recordings cut into single sounds that the blaster and saber tracks are built from.
// A file goes in (a reel of blaster fire, a compilation of lightsaber sounds, a saber's own sound font) and comes out
// as short WAV clips in <workDir>/sounds/<source>/, each labelled with what it is:
//   blaster  a shot (the "pew")                    in      ignition            out    retraction
//   clash    a bolt or a blade striking the blade  swing   a whoosh            hum    the idle hum (a loop)
// Saber compilations come in blocks, one saber after another (ignition, clashes, swings, then a long hum); each
// block is kept as one "font", so the hum, swings and clashes of a video all come from the same saber.
// Labels are a best guess from the sound's shape; the library card on the Auto tab lets you listen and correct them.
// library.json in the sounds folder is the index. Files dropped there by hand (blaster*.wav, swing*.wav, Proffie
// names like blst*, clsh*, swng*, hum*, in*, out*) are picked up too.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig } from '../config.js';
import { detectBlasters } from '../../web/lib/blaster-core.js';

export const KINDS = ['blaster', 'clash', 'swing', 'hum', 'in', 'out', 'other'];
const SR = 44100;
const dir = () => path.join(loadConfig().saber.workDir, 'sounds');
const indexFile = () => path.join(dir(), 'library.json');

export function library() {
  let lib = { clips: [], fonts: [] };
  try { lib = JSON.parse(fs.readFileSync(indexFile(), 'utf8')); } catch { /* none yet */ }
  lib.clips ||= []; lib.fonts ||= [];
  // loose WAVs dropped straight into the sounds folder
  const NAMES = [[/^(blaster|blst)/i, 'blaster'], [/^(clash|clsh|deflect|hit)/i, 'clash'], [/^(swing|swng)/i, 'swing'], [/^hum/i, 'hum'], [/^(in|ignit)/i, 'in'], [/^(out|retract)/i, 'out']];
  try {
    for (const f of fs.readdirSync(dir())) {
      if (!/\.wav$/i.test(f) || lib.clips.some((c) => c.file === f)) continue;
      const k = NAMES.find(([re]) => re.test(f));
      if (k) lib.clips.push({ id: 'own-' + f, file: f, kind: k[1], source: 'your own', font: 'own', on: true, loose: true });
    }
  } catch { /* no folder */ }
  return lib;
}
function saveLibrary(lib) {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(indexFile(), JSON.stringify({ font: lib.font || null, clips: lib.clips.filter((c) => !c.loose), fonts: lib.fonts }, null, 2));
}
export function updateClip(id, patch) {
  const lib = library(), c = lib.clips.find((x) => x.id === id);
  if (!c) return null;
  if (KINDS.includes(patch.kind)) c.kind = patch.kind;
  if (typeof patch.on === 'boolean') c.on = patch.on;
  saveLibrary(lib);
  return c;
}
export function setFont(font) { const lib = library(); lib.font = font; saveLibrary(lib); }
export async function removeSource(source) {
  const lib = library(), gone = lib.clips.filter((c) => c.source === source && !c.loose);
  for (const c of gone) await fsp.unlink(path.join(dir(), c.file)).catch(() => {});
  lib.clips = lib.clips.filter((c) => !gone.includes(c));
  lib.fonts = lib.fonts.filter((f) => f.source !== source);
  saveLibrary(lib);
}

function decode(file) {
  const exe = loadConfig().saber.ffmpeg;
  return new Promise((res, rej) => execFile(exe, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1024 * 1024 * 1024, encoding: 'buffer', windowsHide: true },
    (e, out, err) => (e ? rej(new Error(String(err || e.message).trim().split(/\r?\n/).pop())) : res(new Float32Array(out.buffer, out.byteOffset, out.length >> 2)))));
}
export function writeWav(file, x, sr = SR) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, b);
}
/** A piece of x with short fades, normalised to a common peak. */
function cut(x, a, b, { fadeIn = 0.003, fadeOut = 0.03, peak = 0.9 } = {}) {
  const s = x.slice(Math.max(0, Math.round(a * SR)), Math.min(x.length, Math.round(b * SR)));
  const fi = Math.round(fadeIn * SR), fo = Math.round(fadeOut * SR);
  for (let i = 0; i < s.length; i++) s[i] *= Math.min(1, i / Math.max(1, fi), (s.length - 1 - i) / Math.max(1, fo));
  let m = 0; for (const v of s) m = Math.max(m, Math.abs(v));
  if (m > 0) for (let i = 0; i < s.length; i++) s[i] *= peak / m;
  return s;
}
/** 20 ms frames: loudness (dB) and zero-crossing rate (a rough brightness / noisiness). */
function frames(x) {
  const hop = Math.round(SR * 0.02), out = [];
  for (let i = 0; i + hop <= x.length; i += hop) { let s = 0, z = 0; for (let j = i; j < i + hop; j++) { s += x[j] * x[j]; if (j > i && (x[j] >= 0) !== (x[j - 1] >= 0)) z++; } out.push({ db: 10 * Math.log10(s / hop + 1e-12), zcr: (z / hop) * (SR / 22050) }); }   // zcr as if at 22.05 kHz
  return out;
}
function segments(x, thr = -55, gap = 0.3) {
  const f = frames(x), gapF = Math.round(gap / 0.02), segs = [];
  let st = -1, quiet = 0;
  f.forEach((r, k) => { if (r.db > thr) { if (st < 0) st = k; quiet = 0; } else if (st >= 0 && ++quiet >= gapF) { segs.push([st, k - quiet + 1]); st = -1; quiet = 0; } });
  if (st >= 0) segs.push([st, f.length]);
  return segs.map(([a, b]) => {
    const r = f.slice(a, b), pk = Math.max(...r.map((q) => q.db)), pkAt = r.findIndex((q) => q.db === pk) * 0.02;
    const half = Math.floor(r.length / 2), mean = (q) => q.reduce((s, v) => s + v.db, 0) / Math.max(1, q.length);
    return { t0: a * 0.02, t1: b * 0.02, dur: (b - a) * 0.02, peak: pk, peakAt: pkAt, zcr: r.reduce((s, q) => s + q.zcr, 0) / r.length, fall: mean(r.slice(0, half)) - mean(r.slice(half)) };
  });
}

const slug = (s) => s.replace(/\.[^.]+$/, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40) || 'sounds';

/**
 * Imports a recording. kind: 'blaster' (a reel of blaster fire: the cleanest single shots are kept), 'saber' (a
 * lightsaber compilation or font: cut at its silences, labelled, grouped into fonts) or 'auto' (decided from the
 * file: lots of long hums means sabers). Returns { source, clips: n, fonts: n }.
 */
export async function importSounds(file, kind = 'auto', onProgress = () => {}) {
  const x = await decode(file);
  onProgress('reading', 1);
  const source = slug(path.basename(file)), out = path.join(dir(), source);
  await fsp.mkdir(out, { recursive: true });
  await removeSource(source);                                   // importing again replaces the earlier cut
  const segs = segments(x);
  if (kind === 'auto') kind = segs.some((s) => s.dur > 5 && s.zcr < 0.06) ? 'saber' : 'blaster';
  const lib = library(), add = [];
  if (kind === 'blaster') {
    // the detector's shots, scored on the blaster traits; a clip runs to the next shot (at most 0.5 s), so
    // only the shots with some room after them and a clear falling sweep are kept
    const { cues } = detectBlasters(x, SR, { sensitivity: 1, minGap: 0.1 });
    const shots = cues.map((c, i) => ({ ...c, room: (cues[i + 1]?.t ?? x.length / SR) - c.t })).filter((c) => c.room > 0.16 && c.score >= 0.7 && (c.sweep ?? 0) >= 0.3)
      .sort((a, b) => b.score - a.score).slice(0, 16).sort((a, b) => a.t - b.t);
    shots.forEach((c, i) => {
      const name = `blaster_${String(i + 1).padStart(2, '0')}.wav`, len = Math.min(0.5, c.room - 0.01);
      writeWav(path.join(out, name), cut(x, c.t - 0.008, c.t + len, { fadeOut: Math.min(0.08, len / 3) }));
      add.push({ id: `${source}/${name}`, file: `${source}/${name}`, kind: 'blaster', source, font: null, on: true, dur: +len.toFixed(3), from: +c.t.toFixed(3), score: +c.score.toFixed(2) });
    });
  } else {
    // a font is everything up to and including its hum(s); the next sound after a hum starts the next font
    let font = 1, inFont = 0, sawHum = false;
    const fonts = [];
    for (const s of segs) {
      if (s.dur < 0.15 || s.peak < -40) continue;
      const hum = s.dur >= 5;
      if (!hum && sawHum) { font++; inFont = 0; sawHum = false; }
      let k;
      if (hum) k = 'hum';
      else if (inFont === 0 && s.dur >= 0.8) k = 'in';
      else if (s.dur <= 1.2 && (s.zcr >= 0.15 || (s.peakAt <= 0.08 && s.zcr >= 0.09))) k = 'clash';   // noisy and short (swings are a smooth whoosh)
      else if (s.dur >= 0.9 && s.fall > 8) k = 'out';
      else if (s.dur >= 0.25 && s.dur <= 1.4) k = 'swing';
      else k = 'other';
      inFont++; if (hum) sawHum = true;
      const fid = `${source}#${font}`;
      if (!fonts.some((f) => f.id === fid)) fonts.push({ id: fid, source, name: `${source} · saber ${font}` });
      const n = add.filter((c) => c.font === fid && c.kind === k).length + 1;
      const name = `f${String(font).padStart(2, '0')}_${k}_${n}.wav`;
      // a hum is kept as a loop of up to 8 s from its steady middle; everything else whole
      const a = hum ? s.t0 + Math.min(2, s.dur * 0.2) : Math.max(0, s.t0 - 0.01), b = hum ? Math.min(s.t1 - 0.5, a + 8) : s.t1 + 0.02;
      writeWav(path.join(out, name), cut(x, a, b, { fadeIn: hum ? 0.05 : 0.003, fadeOut: hum ? 0.05 : 0.04, peak: hum ? 0.5 : 0.9 }));
      add.push({ id: `${source}/${name}`, file: `${source}/${name}`, kind: k, source, font: fid, on: true, dur: +(b - a).toFixed(3), from: +a.toFixed(3) });
      onProgress('cutting', s.t1 / (x.length / SR));
    }
    lib.fonts.push(...fonts);
    // start with the most complete saber: one with an ignition, a hum, clashes, a retraction and several swings
    const full = (fid) => { const has = (k) => add.filter((c) => c.font === fid && c.kind === k).length; return !!has('in') + !!has('hum') + !!has('clash') + !!has('out') + Math.min(4, has('swing')) / 4; };
    if (!lib.font && fonts.length) lib.font = [...fonts].sort((a, b) => full(b.id) - full(a.id))[0].id;
  }
  lib.clips.push(...add);
  saveLibrary(lib);
  return { source, kind, clips: add.length, fonts: lib.fonts.filter((f) => f.source === source).length };
}

// ------------------------------------------------------------------------------------------- reading clips back
const cache = new Map();
/** A clip as mono floats at 44.1 kHz (cached). */
export function clipSamples(file) {
  const full = path.isAbsolute(file) ? file : path.join(dir(), file);
  if (cache.has(full)) return cache.get(full);
  let s = null;
  try {
    const b = fs.readFileSync(full);
    let o = 12, fmt = null, data = null;
    while (o + 8 <= b.length) { const id = b.toString('ascii', o, o + 4), sz = b.readUInt32LE(o + 4); if (id === 'fmt ') fmt = { tag: b.readUInt16LE(o + 8), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) }; if (id === 'data') data = b.subarray(o + 8, o + 8 + sz); o += 8 + sz + (sz & 1); }
    if (fmt && data) {
      const by = fmt.bits / 8, n = Math.floor(data.length / (by * fmt.ch)), mono = new Float32Array(n);
      for (let i = 0; i < n; i++) { let v = 0; for (let c = 0; c < fmt.ch; c++) { const q = (i * fmt.ch + c) * by; v += fmt.bits === 16 ? data.readInt16LE(q) / 32768 : fmt.bits === 32 && fmt.tag === 3 ? data.readFloatLE(q) : fmt.bits === 24 ? data.readIntLE(q, 3) / 8388608 : 0; } mono[i] = v / fmt.ch; }
      if (fmt.sr === SR) s = mono;
      else { const k = fmt.sr / SR; s = new Float32Array(Math.floor(n / k)); for (let i = 0; i < s.length; i++) { const p = i * k, a = Math.floor(p), f = p - a; s[i] = mono[a] * (1 - f) + (mono[a + 1] ?? 0) * f; } }
    }
  } catch { /* unreadable */ }
  cache.set(full, s);
  return s;
}
/** The clips in use, by kind: blasters from every source, saber sounds from the chosen font. */
export function palette() {
  const lib = library(), font = lib.font || lib.fonts[0]?.id || null;
  const pick = (k, fromFont) => lib.clips.filter((c) => c.on !== false && c.kind === k && (!fromFont || c.font === font || c.font === 'own')).map((c) => clipSamples(c.file)).filter(Boolean);
  return { font, blaster: pick('blaster'), clash: pick('clash', true), swing: pick('swing', true), hum: pick('hum', true), in: pick('in', true), out: pick('out', true) };
}
export const soundsDir = dir;
