// Reading a saber video without a browser, for Auto mode: its size and frame rate (ffprobe), its sound (for the
// blaster detector), black bars burned into the picture, flashes, and the blades themselves.
//
// Blade tracking. A lit blade is the brightest thing in the shot, thin and long, and (unlike a white wall or the sky)
// it moves. Every frame is scaled down to a small picture; pixels that are very bright (or strongly coloured and
// bright) and differ from a slowly updated background are blade candidates. Joined into blobs, the long thin ones
// are blades: each gets an axis (principal direction), a hilt end and a tip end. Up to two blades are followed from
// frame to frame. A block is where the tip's motion breaks: it was moving fast and suddenly stops, or snaps back
// the other way; a swing is the tip at full speed; a light-up is a blade appearing as the shot gets brighter (an
// ignition). Those moments are where a bolt meets the blade. The blade's position there (and two frames later,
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
    fps: Math.round(fps * 1000) / 1000, duration: Number(j.format?.duration || v.duration || 0), codec: v.codec_name, transfer: v.color_transfer || '', pixfmt: v.pix_fmt || '',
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
  const lum = [], bright = [];                                // mean brightness; how many pixels are lit (blade-bright)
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
    let lit = 0;
    for (let p = 0, q = 0; p < AW * AH; p++, q += 3) {
      const r = d[q], g = d[q + 1], b = d[q + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const l = r * 0.3 + g * 0.59 + b * 0.11, sat = mx ? (mx - mn) / mx : 0;
      const moving = haveBg && Math.abs(l - bg[p]) > 30;
      if (mx >= 215) lit++;
      mask[p] = (mx >= 215 && (moving || sat > 0.3)) || (sat > 0.45 && mx > 165 && moving) ? 1 : 0;
      bg[p] = haveBg ? bg[p] + (l - bg[p]) * 0.03 : l;
    }
    haveBg = true; bright.push(lit);
    // blobs (8-connected)
    label.fill(0);
    const blobs = [];
    for (let p0 = 0; p0 < AW * AH; p0++) {
      if (!mask[p0] || label[p0]) continue;
      let top = 0, n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, wsum = 0, csum = 0;
      stack[top++] = p0; label[p0] = blobs.length + 1;
      const px = [];
      while (top) {
        const p = stack[--top], x = p % AW, y = (p / AW) | 0;
        const u = ((x + 0.5) / AW) * asp, v = (y + 0.5) / AH;
        { const q = p * 3, lo = Math.min(d[q], d[q + 1], d[q + 2]); wsum += lo; csum += Math.max(d[q], d[q + 1], d[q + 2]) - lo; }   // how white the blade is (a flash turns it white)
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
      blobs.push({ mid: [mx_ + ax[0] * (lo + hi) / 2, my_ + ax[1] * (lo + hi) / 2], axis: ax, half: len / 2, len, white: wsum / n, chroma: csum / n, area: n });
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
      best.samples.set(i, { hilt: [bl.mid[0] - ax[0] * bl.half, bl.mid[1] - ax[1] * bl.half], tip: [bl.mid[0] + ax[0] * bl.half, bl.mid[1] + ax[1] * bl.half], len: bl.len, white: bl.white, chroma: bl.chroma, area: bl.area });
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

  // which end is the hilt: a blade pivots in the hand, so over a track the hilt end moves less than the tip. The end
  // guessed when the track began (nearer the middle of the shot) is swapped when the motion says otherwise.
  for (const tr of tracks) {
    let mh = 0, mt = 0, prev = null;
    for (const k of [...tr.samples.keys()].sort((p, q) => p - q)) {
      const s = tr.samples.get(k);
      if (prev && k - prev.k === 1) { mh += Math.hypot(s.hilt[0] - prev.s.hilt[0], s.hilt[1] - prev.s.hilt[1]); mt += Math.hypot(s.tip[0] - prev.s.tip[0], s.tip[1] - prev.s.tip[1]); }
      prev = { k, s };
    }
    if (mh > mt * 1.15) for (const s of tr.samples.values()) { const h0 = s.hilt; s.hilt = s.tip; s.tip = h0; }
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
    // swings: the tip at full speed (the bolt meets the blade mid-swing and is batted on). Weaker than a stop, so a
    // swing only counts where the same blade does not stop or snap close by.
    const vSwing = 3 / Math.max(0.3, sensitivity), win = Math.max(2, Math.round(fps * 0.15));
    const speed = new Map();
    for (const k of tr.samples.keys()) { const a = at(k - 1), c = at(k + 1); if (a && c) speed.set(k, [(c.tip[0] - a.tip[0]) * fps / 2, (c.tip[1] - a.tip[1]) * fps / 2]); }
    const peaks = [];
    for (const [k, v] of speed) {
      const sp = Math.hypot(...v); if (sp < vSwing) continue;
      let top = true;
      for (let j = k - win; j <= k + win && top; j++) { const w = speed.get(j); if (j !== k && w && Math.hypot(...w) > sp) top = false; }
      if (top) peaks.push({ k, sp, v });
    }
    peaks.sort((p, q) => q.sp - p.sp);
    const swung = [];
    for (const pk of peaks) {
      if (taken.some((x) => Math.abs(x.k - pk.k) < fps * 0.3) || swung.some((x) => Math.abs(x.k - pk.k) < fps * 0.3)) continue;
      swung.push(pk);
      const b = at(pk.k), sw = at(pk.k + SWING_FR) || b;
      blocks.push({ t: Math.round((pk.k / fps) * 1000) / 1000, score: Math.round(Math.min(0.7, 0.3 + pk.sp / 15) * 100) / 100, kind: 'swing', track: tr.id,
        blade: [toF(b.hilt), toF(b.tip)], swing: [toF(sw.hilt), toF(sw.tip)], vBefore: [pk.v[0] / asp, pk.v[1]] });
    }
    // light-ups: a blade that appears where none was, while the number of lit pixels in the shot jumps (the saber
    // ignites). A blade coming back out of motion blur or from behind the body is not one: its track was lost right
    // there a moment ago (a blade still followed elsewhere is the other saber). The bolt meets it a beat after it is lit: the classic ignite-and-deflect.
    const keys = [...tr.samples.keys()].sort((p, q) => p - q), k0 = keys[0], s0 = at(k0);
    const mean = (a0, a1) => { let n = 0, sum = 0; for (let k = Math.max(0, a0); k <= Math.min(bright.length - 1, a1); k++) { sum += bright[k]; n++; } return n ? sum / n : 0; };
    const before = mean(k0 - Math.round(fps * 0.5), k0 - Math.round(fps * 0.1)), after = mean(k0, k0 + Math.round(fps * 0.25));
    const mid0 = [(s0.hilt[0] + s0.tip[0]) / 2, (s0.hilt[1] + s0.tip[1]) / 2];
    const wasHere = tracks.some((o) => o !== tr && o.last < k0 + 2 && [...o.samples].some(([k, q]) => k < k0 && k >= k0 - fps * 0.6 && Math.hypot((q.hilt[0] + q.tip[0]) / 2 - mid0[0], (q.hilt[1] + q.tip[1]) / 2 - mid0[1]) < 0.22));
    // and a light-up means more blades are lit than at any moment in the last second and a half
    const alive = (k) => tracks.filter((o) => o.samples.has(k)).length;
    let most = 0; for (let k = Math.max(0, k0 - Math.round(fps * 1.5)); k < k0; k++) most = Math.max(most, alive(k));
    const more = Math.max(alive(k0), alive(k0 + 3)) > most;
    if (k0 > Math.round(fps * 0.3) && !wasHere && more && after - before > Math.max(40, 0.25 * after)) {
      const hk = keys.find((k) => k >= k0 + Math.round(fps * 0.15)) ?? keys.at(-1);
      const b = at(hk), sw = at(hk + SWING_FR) || b, prev = at(hk - 2) || b;
      blocks.push({ t: Math.round((hk / fps) * 1000) / 1000, score: 0.95, kind: 'ignite', track: tr.id, lit: Math.round((k0 / fps) * 1000) / 1000,
        blade: [toF(b.hilt), toF(b.tip)], swing: [toF(sw.hilt), toF(sw.tip)], vBefore: [((b.tip[0] - prev.tip[0]) * fps / 2) / asp, (b.tip[1] - prev.tip[1]) * fps / 2] });
    }
  }
  // blade flashes: the blade turns whiter and the shot lights up for a few frames while the blade is not flying
  // through a swing (a blur is bright too). Many sabers flash like this on a clash or a blaster block.
  const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  const W = Math.round(fps * 0.5), flashBlocks = [];
  for (const tr of tracks) {
    if (tr.samples.size < 8) continue;
    const at = (k) => tr.samples.get(k);
    const keys = [...tr.samples.keys()].sort((p, q) => p - q), k0 = keys[0];
    for (const k of keys) {
      if (k - k0 < fps * 0.5) continue;                        // not the light-up itself
      const near = keys.filter((j) => Math.abs(j - k) <= W && Math.abs(j - k) > 2);
      if (near.length < 6) continue;
      const bw = median(near.map((j) => at(j).white)), bl = median(near.map((j) => bright[j] || 0));
      const ba = median(near.map((j) => at(j).area)), bL = median(near.map((j) => at(j).len));
      const s = at(k), lit = bright[k] || 0;
      const whiter = s.white - bw, brighter = bl > 0 ? lit / bl : 1;
      if (s.area > 1.5 * ba || s.len > 1.25 * bL) continue;      // a blade smeared by motion is bigger, not a flash
      // a flash (a Neopixel saber's blaster-block effect) drains the blade's colour: a blue blade goes white in one
      // frame, holds for a few, and comes back. The blade is held still, so it is neither blurred nor smeared.
      const before = [at(k - 1), at(k - 2), at(k - 3)].filter(Boolean).map((q) => q.chroma);
      if (before.length < 2) continue;
      const was = Math.min(...before), drop = s.chroma / Math.max(1, was);
      if (!(was >= 30 && drop < 0.3 + 0.15 * Math.min(1.5, sensitivity))) continue;
      const a = at(k - 1), c = at(k + 1), sp = a && c ? Math.hypot(c.tip[0] - a.tip[0], c.tip[1] - a.tip[1]) * fps / 2 : 0;
      if (sp > 1.2 / Math.max(0.3, sensitivity)) continue;        // moving: a blur, not a flash
      if (a && (s.area > 1.3 * a.area || s.len > 1.15 * a.len)) continue;
      const score = Math.min(1, 0.6 + (1 - drop) * 0.4);
      const prev = flashBlocks.find((x) => x.track === tr.id && Math.abs(x.k - k) < fps * 0.3);
      if (prev) { if (score > prev.score) Object.assign(prev, { k, score }); continue; }
      flashBlocks.push({ k, score, track: tr.id });
    }
    for (const fb of flashBlocks.filter((x) => x.track === tr.id)) {
      const b = at(fb.k), sw = at(fb.k + SWING_FR) || b, prev = at(fb.k - 2) || b;
      blocks.push({ t: Math.round((fb.k / fps) * 1000) / 1000, score: Math.round(fb.score * 100) / 100, kind: 'flash', track: tr.id,
        blade: [toF(b.hilt), toF(b.tip)], swing: [toF(sw.hilt), toF(sw.tip)], vBefore: [((b.tip[0] - prev.tip[0]) * fps / 2) / asp, (b.tip[1] - prev.tip[1]) * fps / 2] });
    }
  }
  blocks.sort((a, b) => a.t - b.t);
  // the blades over time, for the saber sounds and to keep shots to when a blade is lit: per frame the fastest tip
  // speed (frame heights per second), the stretches when any blade is lit (gaps under half a second bridged), the
  // moments a blade lights up and the moments the last blade goes out
  const speed = new Array(i).fill(0), litF = new Uint8Array(i);
  for (const tr of tracks) {
    if (tr.samples.size < 8) continue;
    for (const [k, q] of tr.samples) {
      litF[k] = 1;
      const a = tr.samples.get(k - 1), c = tr.samples.get(k + 1);
      if (a && c) speed[k] = Math.max(speed[k], Math.hypot(c.tip[0] - a.tip[0], c.tip[1] - a.tip[1]) * fps / 2);
    }
  }
  const spans = []; let st = -1, gapN = 0;
  for (let k = 0; k < i; k++) {
    if (litF[k]) { if (st < 0) st = k; gapN = 0; }
    else if (st >= 0 && ++gapN > fps * 0.5) { spans.push([st / fps, (k - gapN + 1) / fps]); st = -1; gapN = 0; }
  }
  if (st >= 0) spans.push([st / fps, (i - gapN) / fps]);
  const r3_ = (v) => Math.round(v * 1000) / 1000;
  const motion = { fps, speed: speed.map((v) => Math.round(v * 100) / 100), spans: spans.map((p) => p.map(r3_)),
    on: blocks.filter((b) => b.kind === 'ignite').map((b) => b.lit), off: spans.map((p) => r3_(p[1])).filter((t) => t < info.duration - 0.4) };
  return { crop, flashes, blocks, motion, frames: i, fps, tracks: tracks.filter((t) => t.samples.size >= 8).length };
}

/**
 * The blades again, sharp, at the moments that matter. The tracker sees the picture at 288 rows, which is enough to
 * follow a blade but leaves its ends a few percent off; a bolt aimed there can strike thin air beside the blade or a
 * hand's width past the tip. For each block this reads the impact frame and the two before it at 960 rows, finds
 * the lit pixels along the tracked blade, and fits the blade to them:
 *  - a still blade: a line through the pixels, ends where the light ends (hilt = the end nearer the tracked hilt);
 *  - a swung blade smears into a wedge pivoting on the hand: the blade at the end of the exposure is the wedge's
 *    leading edge (the side it is moving towards), which is where a bolt would meet it on that frame.
 * Adds to each block: blade (refined), at: { k, frames: [[hilt, tip] for k-2, k-1, k] }, smear (wedge angle,
 * degrees), sharp: true. Blocks whose pixels cannot be found keep the tracker's blade.
 */
export async function refineBlocks(file, info, blocks, { onProgress = () => {} } = {}) {
  if (!blocks.length) return blocks;
  const fps = Math.min(60, info.fps || 30), RH = 960, RW = 2 * Math.round((RH * info.width) / info.height / 2), asp = RW / RH;
  const want = new Map();                                        // frame → [blocks]
  for (const b of blocks) { const k = Math.round(b.t * fps); for (const j of [k - 2, k - 1, k]) if (j >= 0) { if (!want.has(j)) want.set(j, []); want.get(j).push(b); } }
  const ks = [...want.keys()].sort((a, b) => a - b), FRAME = RW * RH * 3, got = new Map();
  // every frame is decoded (a select expression for a hundred frames is more than ffmpeg will parse) and only the
  // wanted ones are measured
  await new Promise((resolve, reject) => {
    const ff = spawn(ffmpeg(), ['-v', 'error', '-i', file, '-vf', `fps=${fps},scale=${RW}:${RH}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
    const last = ks.at(-1);
    let buf = Buffer.alloc(0), err = '', n = 0, done = 0;
    ff.stdout.on('data', (c) => {
      buf = buf.length ? Buffer.concat([buf, c]) : c;
      while (buf.length >= FRAME) {
        if (want.has(n)) { got.set(n, measureFrame(buf.subarray(0, FRAME), RW, RH, asp, want.get(n), n, fps)); onProgress(++done / ks.length); }
        buf = buf.subarray(FRAME); n++;
        if (n > last) { ff.stdout.removeAllListeners('data'); ff.kill(); break; }
      }
    });
    ff.stderr.on('data', (x) => { err += x; });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 || n > 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited ${code}`))));
  });
  // a blade is about as long all video (it is the same saber); a 'blade' much longer than usual is two blades the
  // tracker joined where they crossed, and no bolt should be aimed at it
  const lenOf = (bl) => Math.hypot((bl[1][0] - bl[0][0]) * asp, bl[1][1] - bl[0][1]);
  const lens = blocks.map((b) => lenOf(b.blade)).sort((p, q) => p - q), typical = lens[Math.floor(lens.length * 0.5)] || 0.2;
  for (const b of blocks) {
    if (lenOf(b.blade) > typical * 1.7) { b.merged = true; continue; }
    const k = Math.round(b.t * fps), m = (j) => got.get(j)?.get(b);
    const now = m(k);
    if (!now) continue;
    // keep the sharp reading only where it is the same blade: about as long, hilt in about the same place, turned
    // no more than a smear's width
    const L0 = lenOf(b.blade), L1 = lenOf(now.blade), dh = Math.hypot((now.blade[0][0] - b.blade[0][0]) * asp, now.blade[0][1] - b.blade[0][1]);
    const ang = (bl) => Math.atan2(bl[1][1] - bl[0][1], (bl[1][0] - bl[0][0]) * asp), dA = Math.abs(Math.atan2(Math.sin(ang(now.blade) - ang(b.blade)), Math.cos(ang(now.blade) - ang(b.blade)))) * 180 / Math.PI;
    if (L1 < 0.7 * L0 || L1 > 1.35 * L0 || dh > 0.05 || dA > Math.max(10, now.smear * 0.8)) continue;
    b.trackerBlade = b.blade;
    b.blade = now.blade; b.smear = now.smear; b.sharp = true;
    b.at = { k, fps, frames: [m(k - 2)?.blade || null, m(k - 1)?.blade || null, now.blade] };
  }
  return blocks;
}

/** The blades of these blocks in one frame (rgb24, w×h): Map(block → { blade: [hilt, tip] (fractions), smear }). */
function measureFrame(d, w, h, asp, list, k, fps) {
  const out = new Map();
  for (const b of list) {
    // the tracked blade nearest this frame: the block's own (k = impact) or its swing end, as a search corridor
    const kb = Math.round(b.t * fps), guess = b.blade;
    const H = [guess[0][0] * asp, guess[0][1]], T = [guess[1][0] * asp, guess[1][1]];
    const L = Math.hypot(T[0] - H[0], T[1] - H[1]) || 0.1, ax = [(T[0] - H[0]) / L, (T[1] - H[1]) / L];
    // how far the blade can have swung from the tracked line in this frame: more for a fast-moving blade
    const reach = 0.06 + 0.12 * Math.min(1, Math.hypot(...(b.vBefore || [0, 0])) / 4) + 0.03 * (kb - k);
    const x0 = Math.max(0, Math.floor((Math.min(H[0], T[0]) - L * 0.3 - reach) / asp * w)), x1 = Math.min(w - 1, Math.ceil((Math.max(H[0], T[0]) + L * 0.3 + reach) / asp * w));
    const y0 = Math.max(0, Math.floor((Math.min(H[1], T[1]) - L * 0.3 - reach) * h)), y1 = Math.min(h - 1, Math.ceil((Math.max(H[1], T[1]) + L * 0.3 + reach) * h));
    const pts = [];
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) {
      const q = (y * w + x) * 3, mx = Math.max(d[q], d[q + 1], d[q + 2]);
      if (mx < 245) continue;                                  // the blade's saturated core, not its glow
      const u = ((x + 0.5) / w) * asp, v = (y + 0.5) / h, rx = u - H[0], ry = v - H[1];
      const along = rx * ax[0] + ry * ax[1], across = Math.abs(rx * ax[1] - ry * ax[0]);
      if (along < -L * 0.3 || along > L * 1.3 || across > reach + along * 0.25) continue;
      pts.push(u, v);
    }
    if (pts.length < 40) continue;
    // the blade's line: a fit through all its light (so a glowing hand beside the hilt does not tilt it), oriented
    // like the tracked blade; the hilt end is where the light starts along that line
    const n = pts.length / 2;
    let mx_ = 0, my_ = 0; for (let i = 0; i < pts.length; i += 2) { mx_ += pts[i]; my_ += pts[i + 1]; } mx_ /= n; my_ /= n;
    let cxx = 0, cyy = 0, cxy = 0; for (let i = 0; i < pts.length; i += 2) { const dx = pts[i] - mx_, dy = pts[i + 1] - my_; cxx += dx * dx; cyy += dy * dy; cxy += dx * dy; }
    const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    let a = [Math.cos(th), Math.sin(th)]; if (a[0] * ax[0] + a[1] * ax[1] < 0) a = [-a[0], -a[1]];
    const proj = []; for (let i = 0; i < pts.length; i += 2) proj.push((pts[i] - mx_) * a[0] + (pts[i + 1] - my_) * a[1]);
    const ps = [...proj].sort((p, q) => p - q), tLo = ps[Math.floor(ps.length * 0.01)], tHi = ps[Math.floor(ps.length * 0.995)];
    const pv = [mx_ + a[0] * tLo, my_ + a[1] * tLo];
    // angles of the light about the hilt: a still blade is a thin line (all one angle), a swung one a wedge
    const base = Math.atan2(a[1], a[0]), angs = [], dists = [];
    for (let i = 0; i < pts.length; i += 2) {
      const dx = pts[i] - pv[0], dy = pts[i + 1] - pv[1], r = Math.hypot(dx, dy);
      if (r < L * 0.3) continue;
      let g = Math.atan2(dy, dx) - base; g = Math.atan2(Math.sin(g), Math.cos(g));
      angs.push(g); dists.push(r);
    }
    if (angs.length < 20) continue;
    const sorted = [...angs].sort((p, q) => p - q), pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
    const spread = (pct(0.95) - pct(0.05)) * 180 / Math.PI;
    // which way the blade turns: from the swing (the blade a moment later) relative to now
    const sw = b.swing || guess, sa = Math.atan2(sw[1][1] - sw[0][1], (sw[1][0] - sw[0][0]) * asp) - base, turn = Math.sign(Math.atan2(Math.sin(sa), Math.cos(sa))) || 0;
    // a still blade: the line itself; a smear: its leading edge
    const smeared = spread > 15 && turn;
    const ang = base + (smeared ? pct(turn > 0 ? 0.9 : 0.1) : 0);
    const dir = [Math.cos(ang), Math.sin(ang)];
    // the tip: as far as the light reaches along that line
    const tol = Math.max(0.035, Math.min(0.08, (spread * Math.PI / 180) * 0.15));
    const near = []; for (let i = 0; i < angs.length; i++) { const g = angs[i] + base - ang; if (Math.abs(Math.atan2(Math.sin(g), Math.cos(g))) < tol) near.push(dists[i]); }
    if (near.length < 8) continue;
    near.sort((p, q) => p - q);
    const len = smeared ? near[Math.floor(near.length * 0.99)] : tHi - tLo;
    if (len < L * 0.5 || len > L * 1.6) continue;              // not the same blade
    const tip = [pv[0] + dir[0] * len, pv[1] + dir[1] * len];
    const f = (p) => [Math.round((p[0] / asp) * 1e4) / 1e4, Math.round(p[1] * 1e4) / 1e4];
    out.set(b, { blade: [f(pv), f(tip)], smear: Math.round(spread) });
  }
  return out;
}
