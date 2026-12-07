// Reading a saber video without a browser, for Auto mode: its size and frame rate (ffprobe), its sound (for the
// blaster detector), black bars burned into the picture, flashes, and the blades themselves.
//
// Blade tracking. A lit blade is the brightest thing in the shot, thin and long, and (unlike a white wall or the sky)
// it moves. Every frame is scaled down to a small picture; pixels that are very bright (or strongly coloured and
// bright) and differ from a slowly updated background are blade candidates. Joined into blobs, the long thin ones
// are blades: each gets an axis (principal direction), a hilt end and a tip end. Up to two blades are followed from
// frame to frame. A block is where the tip's motion breaks: it was moving fast and suddenly stops, or snaps back
// the other way. Those moments are where a bolt meets the blade. The blade's position there (and two frames later,
// for the swing) feeds the bounce physics directly, so no one has to mark it by hand.
import { spawn, execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from '../config.js';
import { detectBlasters } from '../../web/lib/blaster-core.js';
import { SWING_FR } from '../../web/lib/saber-physics.js';

const ffmpeg = () => { const f = loadConfig().saber.ffmpeg; if (!f) throw new Error('ffmpeg is not installed; Auto mode needs it to read videos'); return f; };
const ffprobe = () => { const f = ffmpeg(); const p = path.join(path.dirname(f), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'); return fs.existsSync(p) ? p : null; };

function run(exe, args, { encoding = 'buffer', maxBuffer = 512 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => execFile(exe, args, { windowsHide: true, maxBuffer, encoding }, (e, out, err) => (e ? reject(new Error(String(err || e.message).trim().split(/\r?\n/).slice(-3).join(' '))) : resolve(out))));
}

/** { width, height (as displayed, rotation applied), fps, duration, audio } */
export async function probe(file) {
  const fp = ffprobe();
  if (!fp) throw new Error('ffprobe was not found next to ffmpeg');
  const j = JSON.parse(await run(fp, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  if (!v) throw new Error('no picture in this file');
  const rate = (r) => { const [a, b] = String(r || '0/1').split('/').map(Number); return b ? a / b : a; };
  let fps = rate(v.avg_frame_rate) || rate(v.r_frame_rate) || 30;
  if (fps > 240 || fps < 1) fps = 30;
  const rot = Number(v.tags?.rotate || (v.side_data_list || []).find((d) => d.rotation != null)?.rotation || 0);
  const turned = Math.abs(rot) % 180 === 90;
  return {
    width: turned ? v.height : v.width, height: turned ? v.width : v.height,
    fps: Math.round(fps * 1000) / 1000, duration: Number(j.format?.duration || v.duration || 0),
    audio: (j.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

/** The soundtrack as mono floats at 22.05 kHz (null when the video has no sound). */
export async function monoAudio(file, sr = 22050) {
  const buf = await run(ffmpeg(), ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-']);
  if (!buf.length) return null;
  const out = new Float32Array(buf.length >> 2);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return { samples: out, sampleRate: sr };
}

/** Blaster shots heard in the soundtrack: [{ t, score, dur, attack, brightness, sweep }]. */
export async function hearShots(file, sensitivity = 1) {
  const a = await monoAudio(file).catch(() => null);
  if (!a) return [];
  return detectBlasters(a.samples, a.sampleRate, { sensitivity, minGap: 0.12 }).cues;
}

/** One frame as a JPEG (base64, no prefix), `width` pixels wide. */
export async function frameJpeg(file, t, width = 512) {
  const buf = await run(ffmpeg(), ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-']);
  return buf.toString('base64');
}

/**
 * One pass over the picture. Returns { crop, flashes: [{t, score}], blocks: [{ t, score, blade, swing, track, vBefore }] }.
 * Coordinates are fractions of the frame. onProgress(0..1).
 */
export async function watchPicture(file, info, { sensitivity = 1, onProgress = () => {} } = {}) {
  const fps = Math.min(60, info.fps || 30);
  // sized by height (288 rows), so a blade is just as many pixels long in a wide frame as in a tall one
  const AH = 288, AW = Math.min(640, Math.max(64, 2 * Math.round((AH * info.width) / info.height / 2)));
  const asp = AW / AH;                                        // x in frame heights = (px / AW) * asp
  const total = Math.max(1, Math.round(info.duration * fps));
  const FRAME = AW * AH * 3;
  const bg = new Float32Array(AW * AH); let haveBg = false;
  const lum = [];
  const cols = new Uint32Array(AW), rows = new Uint32Array(AH); let barFrames = 0;
  const mask = new Uint8Array(AW * AH), label = new Int32Array(AW * AH), stack = new Int32Array(AW * AH);
  const tracks = [];                                          // { id, last, axis, samples: Map(frame → {hilt, tip}) }
  let nextId = 1;
  const anchor = [0.5 * asp, 0.55];                           // where the performer roughly is: hilts sit nearer to it than tips
  let i = 0;

  const onFrame = (d) => {
    // brightness, bars
    let s = 0;
    for (let p = 0, q = 0; p < AW * AH; p++, q += 3) s += d[q] * 0.3 + d[q + 1] * 0.59 + d[q + 2] * 0.11;
    lum.push(s / (AW * AH));
    if (i % Math.max(1, Math.round(fps / 2)) === 0) {
      barFrames++;
      for (let y = 0; y < AH; y++) for (let x = 0; x < AW; x++) { const q = (y * AW + x) * 3; if (d[q] * 0.3 + d[q + 1] * 0.59 + d[q + 2] * 0.11 > 26) { cols[x]++; rows[y]++; } }
    }
    // blade candidates
    for (let p = 0, q = 0; p < AW * AH; p++, q += 3) {
      const r = d[q], g = d[q + 1], b = d[q + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const l = r * 0.3 + g * 0.59 + b * 0.11, sat = mx ? (mx - mn) / mx : 0;
      const moving = haveBg && Math.abs(l - bg[p]) > 30;
      mask[p] = (mx >= 215 && (moving || sat > 0.3)) || (sat > 0.45 && mx > 165 && moving) ? 1 : 0;
      bg[p] = haveBg ? bg[p] + (l - bg[p]) * 0.03 : l;
    }
    haveBg = true;
    // blobs (8-connected)
    label.fill(0);
    const blobs = [];
    for (let p0 = 0; p0 < AW * AH; p0++) {
      if (!mask[p0] || label[p0]) continue;
      let top = 0, n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      stack[top++] = p0; label[p0] = blobs.length + 1;
      const px = [];
      while (top) {
        const p = stack[--top], x = p % AW, y = (p / AW) | 0;
        const u = ((x + 0.5) / AW) * asp, v = (y + 0.5) / AH;
        n++; sx += u; sy += v; sxx += u * u; syy += v * v; sxy += u * v; px.push(u, v);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= AW || yy >= AH) continue;
          const pp = yy * AW + xx; if (mask[pp] && !label[pp]) { label[pp] = blobs.length + 1; stack[top++] = pp; }
        }
      }
      if (n < 5) { blobs.push(null); continue; }
      const mx_ = sx / n, my_ = sy / n, cxx = sxx / n - mx_ * mx_, cyy = syy / n - my_ * my_, cxy = sxy / n - mx_ * my_;
      const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
      const l1 = tr / 2 + disc, l2 = Math.max(1e-9, tr / 2 - disc);
      let ax = Math.abs(cxy) > 1e-12 ? [l1 - cyy, cxy] : cxx >= cyy ? [1, 0] : [0, 1];
      const al = Math.hypot(...ax); ax = [ax[0] / al, ax[1] / al];
      let lo = Infinity, hi = -Infinity;
      for (let k = 0; k < px.length; k += 2) { const t = (px[k] - mx_) * ax[0] + (px[k + 1] - my_) * ax[1]; if (t < lo) lo = t; if (t > hi) hi = t; }
      const len = hi - lo;
      if (len < 0.09 || (l1 / l2 < 4 && len < 0.25)) { blobs.push(null); continue; }
      blobs.push({ mid: [mx_ + ax[0] * (lo + hi) / 2, my_ + ax[1] * (lo + hi) / 2], axis: ax, half: len / 2, len });
    }
    const found = blobs.filter(Boolean).sort((a, b) => b.len - a.len).slice(0, 2);
    // follow the blades
    const used = new Set();
    for (const bl of found) {
      let best = null, bd = 0.3;
      for (const tr of tracks) { if (used.has(tr) || i - tr.last > 4) continue; const dd = Math.hypot(bl.mid[0] - tr.mid[0], bl.mid[1] - tr.mid[1]); if (dd < bd) { bd = dd; best = tr; } }
      let ax = bl.axis;
      if (best) { if (ax[0] * best.axis[0] + ax[1] * best.axis[1] < 0) ax = [-ax[0], -ax[1]]; }
      else {
        // a new blade: its hilt is the end nearer the performer
        const e0 = [bl.mid[0] - ax[0] * bl.half, bl.mid[1] - ax[1] * bl.half], e1 = [bl.mid[0] + ax[0] * bl.half, bl.mid[1] + ax[1] * bl.half];
        if (Math.hypot(e1[0] - anchor[0], e1[1] - anchor[1]) < Math.hypot(e0[0] - anchor[0], e0[1] - anchor[1])) ax = [-ax[0], -ax[1]];
        best = { id: nextId++, samples: new Map() }; tracks.push(best);
      }
      used.add(best);
      best.last = i; best.mid = bl.mid; best.axis = ax;
      best.samples.set(i, { hilt: [bl.mid[0] - ax[0] * bl.half, bl.mid[1] - ax[1] * bl.half], tip: [bl.mid[0] + ax[0] * bl.half, bl.mid[1] + ax[1] * bl.half] });
    }
    i++;
    if (i % 30 === 0) onProgress(Math.min(1, i / total));
  };

  await new Promise((resolve, reject) => {
    const ff = spawn(ffmpeg(), ['-v', 'error', '-i', file, '-vf', `fps=${fps},scale=${AW}:${AH}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
    let buf = Buffer.alloc(0), err = '';
    ff.stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= FRAME) { onFrame(buf.subarray(0, FRAME)); buf = buf.subarray(FRAME); }
    });
    ff.stderr.on('data', (x) => { err += x; });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 || i > 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`))));
  });
  onProgress(1);

  // black bars burned into the picture
  const isPic = (n, len) => n > len * barFrames * 0.02;
  const span = (arr, len) => { let a = 0, b = arr.length - 1; while (a < arr.length && !isPic(arr[a], len)) a++; while (b > a && !isPic(arr[b], len)) b--; return [a / arr.length, (b + 1) / arr.length]; };
  const [x0, x1] = span(cols, AH), [y0, y1] = span(rows, AW);
  let crop = [x0 < 0.02 ? 0 : x0, y0 < 0.02 ? 0 : y0, x1 > 0.98 ? 1 : x1, y1 > 0.98 ? 1 : y1];
  if (crop[2] - crop[0] < 0.3 || crop[3] - crop[1] < 0.3) crop = [0, 0, 1, 1];

  // flashes: a jump in brightness against the two frames before
  const flashes = [];
  for (let k = 2; k < lum.length - 1; k++) {
    const base = (lum[k - 1] + lum[k - 2]) / 2, jump = (lum[k] - base) / (base + 8);
    if (jump > 0.22 * (2 - sensitivity) && lum[k] >= lum[k + 1]) { flashes.push({ t: Math.round((k / fps) * 1000) / 1000, score: Math.min(1, jump) }); k += Math.round(fps * 0.2); }
  }

  // blocks: where a blade tip's motion breaks
  const toF = (u) => [Math.round((u[0] / asp) * 1e4) / 1e4, Math.round(u[1] * 1e4) / 1e4];
  const vmin = 1.4 / Math.max(0.3, sensitivity);              // frame heights per second
  const blocks = [];
  for (const tr of tracks) {
    if (tr.samples.size < 8) continue;
    const at = (k) => tr.samples.get(k);
    const cand = [];
    for (const k of tr.samples.keys()) {
      const a = at(k - 3), b = at(k), c = at(k + 3);
      if (!a || !b || !c) continue;
      const vb = [(b.tip[0] - a.tip[0]) * fps / 3, (b.tip[1] - a.tip[1]) * fps / 3], va = [(c.tip[0] - b.tip[0]) * fps / 3, (c.tip[1] - b.tip[1]) * fps / 3];
      const sb = Math.hypot(...vb), sa = Math.hypot(...va);
      if (sb < vmin) continue;
      const cos = sa > 1e-6 ? (vb[0] * va[0] + vb[1] * va[1]) / (sb * sa) : 1;
      const stop = sa < 0.35 * sb, snap = sa > vmin * 0.5 && cos < -0.3;
      if (!stop && !snap) continue;
      const change = Math.hypot(vb[0] - va[0], vb[1] - va[1]);
      cand.push({ k, change, score: Math.min(1, 0.5 * Math.min(1, change / 5) + 0.5 * Math.min(1, change / Math.max(sb, 1e-6) / 1.5)), vb, kind: snap ? 'snap' : 'stop' });
    }
    // strongest break within ±0.25 s
    cand.sort((p, q) => q.change - p.change);
    const taken = [];
    for (const cd of cand) {
      if (taken.some((x) => Math.abs(x.k - cd.k) < fps * 0.25)) continue;
      taken.push(cd);
      const b = at(cd.k), sw = at(cd.k + SWING_FR) || b;
      blocks.push({ t: Math.round((cd.k / fps) * 1000) / 1000, score: Math.round(cd.score * 100) / 100, kind: cd.kind, track: tr.id,
        blade: [toF(b.hilt), toF(b.tip)], swing: [toF(sw.hilt), toF(sw.tip)], vBefore: [cd.vb[0] / asp, cd.vb[1]] });
    }
  }
  blocks.sort((a, b) => a.t - b.t);
  return { crop, flashes, blocks, frames: i, fps, tracks: tracks.filter((t) => t.samples.size >= 8).length };
}
