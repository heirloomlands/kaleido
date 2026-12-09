// The bridge to ArtCraft's EffectCraft. Three ways in, all used here:
//   1. the command line (effectcraft-cli): build projects headless, render a frame, render a movie
//   2. the control channel: a running EffectCraft started with `--control <port>` accepts one JSON object per line
//      on 127.0.0.1, so the suite can drive the open app (and the user watches it happen)
//   3. the MCP server (effectcraft-cli mcp): not spoken here, but the Saber Cut page prints the exact
//      registration so Claude Code can pick an edit up where this page leaves it
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { loadConfig } from '../config.js';

const MAX = 256 * 1024 * 1024;

export function cliPath() { return loadConfig().saber.effectcraft || ''; }
export function appPath() {
  const cli = cliPath();
  if (!cli) return '';
  const app = path.join(path.dirname(cli), process.platform === 'win32' ? 'effectcraft.exe' : 'effectcraft');
  return fs.existsSync(app) ? app : '';
}

/** Run effectcraft-cli with the given arguments; resolves with {stdout, stderr, code}. */
export function cli(args, { cwd, timeout = 10 * 60 * 1000, onStderr } = {}) {
  const exe = cliPath();
  if (!exe) return Promise.reject(new Error('EffectCraft is not installed (or its path is not set on the Saber Cut page)'));
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { cwd: cwd || path.dirname(exe), timeout, maxBuffer: MAX, windowsHide: true }, (err, stdout, stderr) => {
      if (err && err.killed) return reject(new Error('EffectCraft timed out'));
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), code: err ? (err.code ?? 1) : 0 });
    });
    if (onStderr) child.stderr.on('data', (d) => onStderr(String(d)));
  });
}

function parseJson(text) {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const i = t.lastIndexOf('\n{');  // some commands print progress lines before the JSON
  if (i >= 0) { try { return JSON.parse(t.slice(i + 1)); } catch { /* no */ } }
  return null;
}

export async function info() {
  const r = await cli(['info', '--json', '--empty']);
  const j = parseJson(r.stdout);
  if (!j) throw new Error(r.stderr.trim() || r.stdout.trim() || 'effectcraft-cli gave no answer');
  return { version: j.version, commands: j.commands, effects: j.effects, renderer: j.project?.renderer };
}

/** The Roto Brush / Object Matte models EffectCraft knows, with whether each is installed. */
export async function rotoModels() {
  const r = await cli(['run', 'roto.models', '{}', '--empty', '--json']);
  const j = parseJson(r.stdout);
  return (Array.isArray(j) ? j[0]?.result?.models : j?.result?.models) || [];
}

// ---------------------------------------------------------------------------------------------- building a project
const hex = (c) => { // "#rrggbb" or [r,g,b] (0..1) → [r,g,b,1]
  if (Array.isArray(c)) return [c[0], c[1], c[2], 1];
  const m = /^#?([0-9a-f]{6})$/i.exec(String(c || '').trim());
  if (!m) return [1, 1, 1, 1];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
};
const r2 = (v) => Math.round(v * 1000) / 1000;

/**
 * The bolt looks of Saber Cut. Each has an outside colour, inside colour and glow tint.
 * Blaster bolts in the films are a saturated core with a hot white centre; the glow sells it.
 */
export const LOOKS = {
  red:    { label: 'Imperial red',   inside: '#fff3ec', outside: '#ff2a1a', glow: '#ff3b2a' },
  green:  { label: 'Rebel green',    inside: '#f2fff0', outside: '#3cff4a', glow: '#48ff5a' },
  blue:   { label: 'Clone blue',     inside: '#eef6ff', outside: '#3a8cff', glow: '#4d9bff' },
  yellow: { label: 'Bounty yellow',  inside: '#fffbe6', outside: '#ffd21e', glow: '#ffe04a' },
  purple: { label: 'Dark purple',    inside: '#fbefff', outside: '#b24dff', glow: '#c266ff' },
  white:  { label: 'Plasma white',   inside: '#ffffff', outside: '#dcefff', glow: '#ffffff' },
};

/**
 * Turn a cue sheet into the command list that builds an .ecproj.
 * spec = { name, video, width, height, fps, duration, crop?, subject?, segModel?,
 *          cues: [{ id, t, dur, out?, kind, look, from:[nx,ny], to:[nx,ny], via:[nx,ny]?, thickness, length, legs? }] }
 * Coordinates are normalised (0..1) over the frame; they are turned into comp pixels here.
 * kind: 'shot' (from → to) | 'deflect' (from → to, then to → via, with a spark at `to`) | 'hit' (from → to with a spark at `to`)
 *
 * A cue with `legs` flies in 3D (see the deflect physics on the Saber Cut page): each leg is a list of samples
 * { t, p, s, z } along its flight, p the picture position, s the perspective scale, z the depth (negative = behind the
 * subject). Such a bolt is drawn from its samples: it swells as it comes at the lens and dwindles as it goes away, and
 * the part of it behind the subject is drawn under a cut-out of the performer (`subject`: points on the performer,
 * [{ p:[nx,ny], t }], each tracked with Object Matte), so it passes behind them.
 *
 * Layer order, bottom to top: the footage, bolts behind the subject, the subject cut-outs, everything in front.
 */
export function buildCommands(spec) {
  const W = spec.width, H = spec.height, fr = spec.fps || 30;
  const px = (p) => [r2(p[0] * W), r2(p[1] * H)];
  const head = [], behind = [], cut = [], front = [];
  const addTo = (bucket) => (id, params) => bucket.push([id, params]);
  addTo(head)('comp.new', { name: spec.name, width: W, height: H, frameRate: spec.fps, duration: r2(spec.duration), background: '#000000' });
  addTo(head)('file.import', { paths: [spec.video], addToComp: true });
  let n = 0;
  const crop = spec.crop || [0, 0, 1, 1];
  const inCrop = (p) => p[0] >= crop[0] && p[0] <= crop[2] && p[1] >= crop[1] && p[1] <= crop[3];
  const lerp = (p, q, s) => [p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s];
  const k720 = Math.min(W, H) / 720;                                     // the looks were tuned on a 720-pixel short side
  // A film bolt is a long, thin streak: a white-hot core in a tight coloured glow with a soft bloom round it. Its length
  // is fixed in the picture (about a quarter of the short side), whatever distance it flies.
  const boltPx = Math.min(W, H) * 0.26, coreTh = 14 * k720;
  const dist = (p, q) => Math.hypot((q[0] - p[0]) * W, (q[1] - p[1]) * H);
  const behindSpans = [];                                                // [from, to] seconds each bolt run spends behind the subject
  /**
   * One Beam layer from a (picture) to b. keys: [[time, percent along a→b]] for the head of the bolt;
   * th0 / th1: thickness at a / b; len: the bolt's length as a percentage of a→b.
   */
  const drawBeam = (add, name, { a, b, keys, th0, th1, len, soft, bloom = true }, look) => {
    n++;
    const L = LOOKS[look] || LOOKS.red;
    const t0 = keys[0][0], t1 = Math.max(t0 + 0.02, keys[keys.length - 1][0]);
    add('layer.newSolid', { name, color: '#000000', width: W, height: H });
    add('layer.setBlendMode', { layers: ['#1'], mode: 'Add' });
    // The layer lives exactly while the bolt flies: from the first frame at or after its start to its end. (Any
    // pre- or post-roll shows the Beam parked at its start or end point, a frozen stub, for a frame or two.)
    add('layer.timing', { layers: ['#1'], in: r2(Math.max(0, Math.ceil(t0 * fr - 1e-6) / fr)), out: r2(Math.min(spec.duration, t1)) });
    add('effect.apply', { effect: 'ec.generate.beam', layers: ['#1'] });
    const set = (p, value) => add('prop.set', { layer: '#1', path: `effects/#1/${p}`, value });
    set('compositeOnOriginal', false); set('perspective3d', false);
    set('startPoint', px(a)); set('endPoint', px(b));
    set('length', r2(Math.min(100, Math.max(1, len)))); set('startThickness', r2(th0)); set('endThickness', r2(th1)); set('softness', soft ?? 80);
    set('insideColor', hex(L.inside)); set('outsideColor', hex(L.outside));
    let last = -1;
    for (const [t, v] of keys) {
      if (t <= last + 1e-4) continue;                                    // keys must move forward in time
      add('prop.addKey', { layer: '#1', path: 'effects/#1/time', time: r2(t), timeBase: 'comp', value: r2(v) });
      last = t;
    }
    // two glows: a tight one that makes the colour, a wide faint one that lights the air round it
    const th = Math.max(th0, th1);
    const glow = (i, radius, intensity) => {
      add('effect.apply', { effect: 'ec.stylize.glow', layers: ['#1'] });
      const g = (p, value) => add('prop.set', { layer: '#1', path: `effects/#${i}/${p}`, value });
      g('based', 0); g('threshold', 20); g('radius', Math.round(radius)); g('intensity', intensity); g('operation', 0); g('glowOperation', 1);
      g('colors', 1); g('colorA', hex(L.glow)); g('colorB', hex(L.outside)); g('colorLooping', 0);
    };
    glow(2, 4 + th * 1.5, 3);
    if (bloom) glow(3, 8 + th * 4.6, 1.5);
  };
  // A flat bolt. Bolts only live inside the picture: the path is cut to the crop (Liang–Barsky) and its timing cut
  // with it, so a bolt coming from a black margin or from off-frame appears at the picture's edge at the right moment.
  const beam = (name, t0, t1, a0, b0, look, cue) => {
    const u = clipSegment(a0, b0, crop);
    if (!u) return;
    const [u0, u1] = u;
    const thick = coreTh, a = lerp(a0, b0, u0), b = lerp(a0, b0, u1);
    drawBeam(addTo(front), name, {
      a, b, keys: [[t0 + (t1 - t0) * u0, 0], [t0 + (t1 - t0) * u1, 100]],
      th0: thick, th1: thick * 0.85, len: (boltPx / Math.max(1, dist(a, b))) * 100,
    }, look);
  };
  // A 3D bolt, from its samples. A straight line in 3D is a straight line in the picture, so each run of the leg is
  // one Beam; perspective only changes how fast the bolt moves along it (keyed at every sample) and how thick it is.
  const beam3d = (name, samples, look, cue) => {
    if (!Array.isArray(samples) || samples.length < 2) return;
    const S = samples.map((q) => ({ t: +q.t, p: [+q.p[0], +q.p[1]], s: Math.min(3, Math.max(0.05, +q.s || 1)), z: +q.z || 0 }));
    // split where the bolt crosses the subject's plane: in front of the performer, or behind them
    const runs = []; let cur = [S[0]];
    for (let i = 1; i < S.length; i++) {
      const a = S[i - 1], b = S[i];
      if ((a.z < -1e-4) !== (b.z < -1e-4) && Math.abs(a.z - b.z) > 1e-6) {
        const f = Math.min(1, Math.max(0, a.z / (a.z - b.z)));
        const m = { t: a.t + (b.t - a.t) * f, p: lerp(a.p, b.p, f), s: a.s + (b.s - a.s) * f, z: 0 };
        cur.push(m); runs.push(cur); cur = [m];
      }
      cur.push(b);
    }
    runs.push(cur);
    const thick = coreTh;
    runs.forEach((run, ri) => {
      if (run.length < 2) return;
      const isBehind = run.some((q) => q.z < -1e-4);
      const a0 = run[0].p, b0 = run.at(-1).p, d = [b0[0] - a0[0], b0[1] - a0[1]], dd = d[0] * d[0] + d[1] * d[1];
      if (dd < 1e-10) return;
      const u = clipSegment(a0, b0, crop);
      if (!u) return;
      const [u0, u1] = u;
      const fOf = (q) => ((q.p[0] - a0[0]) * d[0] + (q.p[1] - a0[1]) * d[1]) / dd;   // 0 at a0 … 1 at b0
      const pts = run.map((q) => ({ ...q, f: fOf(q) }));
      const at = (f) => {                                                // time and scale where the bolt is at fraction f
        for (let i = 1; i < pts.length; i++) {
          const p = pts[i - 1], q = pts[i];
          if (f <= q.f + 1e-9 || i === pts.length - 1) { const w = q.f - p.f > 1e-9 ? Math.min(1, Math.max(0, (f - p.f) / (q.f - p.f))) : 0; return { t: p.t + (q.t - p.t) * w, s: p.s + (q.s - p.s) * w }; }
        }
        return pts[0];
      };
      const A = at(u0), B = at(u1), span = u1 - u0;
      const keys = [[A.t, 0], ...pts.filter((q) => q.f > u0 + 1e-6 && q.f < u1 - 1e-6).map((q) => [q.t, ((q.f - u0) / span) * 100]), [B.t, 100]];
      const visLen = Math.sqrt(dd) * span;
      const tag = runs.length > 1 ? (isBehind ? ' (behind)' : ' (front)') + (runs.length > 2 ? ` ${ri + 1}` : '') : '';
      drawBeam(addTo(isBehind ? behind : front), name + tag, {
        a: lerp(a0, b0, u0), b: lerp(a0, b0, u1), keys,
        th0: Math.max(1.5, thick * A.s), th1: Math.max(1.5, thick * B.s),
        len: ((boltPx * (A.s + B.s)) / 2 / Math.max(1, dist(lerp(a0, b0, u0), lerp(a0, b0, u1)))) * 100,
      }, look);
      if (isBehind) behindSpans.push([A.t, B.t]);
    });
  };
  // Where a bolt strikes the blade: a white flash that is gone in two or three frames, and a few short sparks spraying
  // off it in the bolt's colour (no cartoon star).
  const spark = (name, t, at, look, size, dir) => {
    if (!inCrop(at)) return;
    const add = addTo(front);
    const end = Math.min(spec.duration, t + 0.09);
    // the burst: a short, fat, very soft beam across the bolt's line, there for two or three frames
    const across = (Number.isFinite(dir) ? dir : 0) + Math.PI / 2, rPx = size * 0.45;
    const p0 = [at[0] - (Math.cos(across) * rPx) / W, at[1] - (Math.sin(across) * rPx) / H], p1 = [at[0] + (Math.cos(across) * rPx) / W, at[1] + (Math.sin(across) * rPx) / H];
    drawBeam(add, name, { a: p0, b: p1, keys: [[t, 100], [end, 100.01]], th0: size * 1.5, th1: size * 1.5, len: 100, soft: 100 }, look);
    // sparks: mostly back along the way the bolt came and out along the ricochet, a few anywhere
    let seed = Math.floor(at[0] * 7919 + at[1] * 104729 + t * 1013) >>> 0 || 1;
    const rnd = () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 4294967296; };
    const base = Number.isFinite(dir) ? dir : rnd() * Math.PI * 2;
    for (let i = 0; i < 5; i++) {
      const ang = base + (rnd() - 0.5) * 2.2 + (i % 2 ? Math.PI * 0.15 : 0), lenPx = Math.min(W, H) * (0.03 + rnd() * 0.05);
      const b = [at[0] + (Math.cos(ang) * lenPx) / W, at[1] + (Math.sin(ang) * lenPx) / H], t1 = Math.min(spec.duration, t + 0.05 + rnd() * 0.06);
      if (!inCrop(b)) continue;
      drawBeam(add, `${name} spray ${i + 1}`, { a: at, b, keys: [[t, 0], [t1, 100]], th0: 2.5 * k720, th1: 1.5 * k720, len: 45, soft: 40, bloom: false }, look);
    }
  };
  // The blade flares where a bolt strikes it: a white glow along the whole blade that follows it through the swing
  // and fades in two frames, the way a saber flashes when a bolt hits it.
  const bladeFlare = (name, t, blade, swing) => {
    if (!blade || !inCrop(blade[0]) && !inCrop(blade[1])) return;
    const add = addTo(front), end = Math.min(spec.duration, t + 2.2 / fr), t2 = Math.min(end, t + 2 / fr);
    drawBeam(add, name, { a: blade[0], b: blade[1], keys: [[t, 100], [end, 100.01]], th0: coreTh * 2.4, th1: coreTh * 2.4, len: 100, soft: 100 }, 'white');
    if (swing) { add('prop.addKey', { layer: '#1', path: 'effects/#1/startPoint', time: r2(t), timeBase: 'comp', value: px(blade[0]) }); add('prop.addKey', { layer: '#1', path: 'effects/#1/startPoint', time: r2(t2), timeBase: 'comp', value: px(swing[0]) });
      add('prop.addKey', { layer: '#1', path: 'effects/#1/endPoint', time: r2(t), timeBase: 'comp', value: px(blade[1]) }); add('prop.addKey', { layer: '#1', path: 'effects/#1/endPoint', time: r2(t2), timeBase: 'comp', value: px(swing[1]) }); }
    add('prop.addKey', { layer: '#1', path: 'transform/opacity', time: r2(t), timeBase: 'comp', value: 85 });
    add('prop.addKey', { layer: '#1', path: 'transform/opacity', time: r2(end), timeBase: 'comp', value: 0 });
  };
  for (const c of spec.cues || []) {
    if (c.skip) continue;
    // t = start, t + dur = landing / deflect, t + dur + out = the ricochet's end (deflects only)
    const t0 = Math.max(0, c.t), dur = Math.max(0.01, c.dur || 0.28), t1 = t0 + dur;
    const out = Math.max(0.01, c.out || dur * 0.8);
    const tag = String(c.id ?? n + 1).padStart(2, '0');
    const legs = Array.isArray(c.legs) ? c.legs : null;
    const legIn = legs?.find((l) => l.leg === 'in'), legOut = legs?.find((l) => l.leg === 'out');
    const incoming = () => (legIn ? beam3d(`Bolt ${tag}`, legIn.samples, c.look, c) : beam(`Bolt ${tag}`, t0, t1, c.from, c.to, c.look, c));
    if (c.kind === 'deflect' && c.via) {
      incoming();
      if (c.blade && spec.flare !== false) bladeFlare(`Blade flare ${tag}`, t1, c.blade, c.swing);
      spark(`Spark ${tag}`, t1, c.to, c.look, Math.round(Math.min(W, H) * 0.03), Math.atan2((c.via[1] - c.to[1]) * H, (c.via[0] - c.to[0]) * W));
      if (legOut) beam3d(`Bolt ${tag} ricochet`, legOut.samples, c.look, c);
      else beam(`Bolt ${tag} ricochet`, t1, t1 + out, c.to, c.via, c.look, c);
    } else if (c.kind === 'hit') {
      incoming();
      spark(`Spark ${tag}`, t1, c.to, c.look, Math.round(Math.min(W, H) * 0.03), Math.atan2((c.from[1] - c.to[1]) * H, (c.from[0] - c.to[0]) * W));
    } else {
      incoming();
    }
  }
  // The performer, cut out of a second copy of the footage and laid over the bolts that pass behind them. One copy
  // per point marked on the subject, covering only the bolts within 1.5 s of it (tracking a matte is slow, so each
  // copy is tracked, Object Matte, just through the moments its bolts are behind the performer).
  const subject = (Array.isArray(spec.subject) ? spec.subject : []).filter((q) => Array.isArray(q?.p) && q.p.length === 2);
  if (behindSpans.length && subject.length) {
    const add = addTo(cut);
    const mid = (sp) => (sp[0] + sp[1]) / 2;
    const groups = subject.map(() => []);
    for (const sp of behindSpans) {
      let best = -1, bd = 1.5;
      subject.forEach((q, i) => { const d = Number.isFinite(+q.t) ? Math.abs(+q.t - mid(sp)) : 0; if (d <= bd) { bd = d; best = i; } });
      if (best >= 0) groups[best].push(sp);
    }
    if (spec.segModel && groups.some((g) => g.length)) add('roto.model.select', { id: spec.segModel, wait: true });
    subject.forEach((q, i) => {
      const g = groups[i]; if (!g.length) return;
      const in0 = Math.max(0, Math.min(...g.map((x) => x[0])) - 0.1), out0 = Math.min(spec.duration, Math.max(...g.map((x) => x[1])) + 0.1);
      const t = Math.min(out0, Math.max(in0, Number.isFinite(+q.t) ? +q.t : (in0 + out0) / 2));
      const frame = Math.round(t * fr);
      add('file.import', { paths: [spec.video], addToComp: true });
      add('layer.setSwitch', { layers: ['#1'], switch: 'audio', value: false });
      add('layer.rename', { layer: '#1', name: `Subject ${i + 1}` });
      add('objectMatte.apply', {
        layer: '#1', point: px(q.p), frame, track: true,
        before: Math.min(600, frame - Math.floor(in0 * fr) + 3), after: Math.min(600, Math.ceil(out0 * fr) - frame + 3),
      });
      add('objectMatte.propagate', { layer: '#1', direction: 'both', wait: true });
      add('layer.timing', { layers: ['#1'], in: r2(Math.floor(in0 * fr) / fr), out: r2(out0) });
    });
  }
  return [...head, ...behind, ...cut, ...front];
}

/** The part [u0, u1] of the segment a→b that lies inside rect [x0, y0, x1, y1], or null when none of it does. */
export function clipSegment(a, b, rect) {
  let u0 = 0, u1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - rect[0]], [dx, rect[2] - a[0]], [-dy, a[1] - rect[1]], [dy, rect[3] - a[1]]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > u1) return null; if (r > u0) u0 = r; } else { if (r < u0) return null; if (r < u1) u1 = r; }
  }
  return u1 - u0 > 1e-4 ? [u0, u1] : null;
}

/** Write the command list as an args file and have effectcraft-cli build + save the project. */
export async function buildProject(job, spec, outFile) {
  const cmds = buildCommands(spec);
  const argsFile = path.join(os.tmpdir(), `kaleido-saber-${Date.now()}.args`);
  await fsp.writeFile(argsFile, cmds.flatMap(([id, p]) => [id, JSON.stringify(p)]).join('\n') + '\n', 'utf8');
  job.progress('building project', 0, cmds.length, `${cmds.length} commands`);
  job.log(`effectcraft-cli run --args-file … --empty --save-as ${outFile}`);
  const r = await cli(['run', '--args-file', argsFile, '--empty', '--save-as', outFile, '--json'], { cwd: path.dirname(outFile) });
  await fsp.unlink(argsFile).catch(() => {});
  const j = parseJson(r.stdout);
  if (r.code !== 0 || (j && j.error)) throw new Error((j && j.error) || r.stderr.trim() || r.stdout.trim() || `effectcraft-cli exited ${r.code}`);
  job.progress('project saved', cmds.length, cmds.length, path.basename(outFile));
  return { project: outFile, commands: cmds.length, result: j };
}

/** One frame of a project, as a PNG file next to the project. */
export async function renderFrame(project, time, outPng, maxSide = 960) {
  const r = await cli(['render-frame', '--project', project, '--time', String(time), '--max-side', String(maxSide), '--out', outPng, '--json'], { cwd: path.dirname(project) });
  const j = parseJson(r.stdout);
  if (r.code !== 0 || (j && j.error)) throw new Error((j && j.error) || r.stderr.trim() || `render-frame exited ${r.code}`);
  return outPng;
}

/** Render the whole comp (or a span) to a movie; progress is reported through the job. */
export function renderMovie(job, { project, out, format = 'h264', start, end, resolution = 'full', audio = 'auto' }) {
  const exe = cliPath();
  if (!exe) return Promise.reject(new Error('EffectCraft is not installed'));
  const args = ['render', '--project', project, '--out', out, '--format', format, '--resolution', resolution, '--audio', audio, '--progress'];
  if (start != null) args.push('--start', String(start));
  if (end != null) args.push('--end', String(end));
  job.log(`effectcraft-cli ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: path.dirname(project), windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => {
      const s = String(d); err += s;
      for (const line of s.split(/\r?\n/)) {
        const m = /^progress\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)/.exec(line.trim());
        if (m) job.progress('rendering', Number(m[1]), Number(m[2]), m[4] === '-' ? '' : `${Math.round(Number(m[4]))}s left`);
        else if (line.trim()) job.log(line.trim());
      }
    });
    child.stdout.on('data', (d) => { const t = String(d).trim(); if (t) job.log(t); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 && fs.existsSync(out)) resolve({ out });
      else reject(new Error(err.trim().split('\n').pop() || `render exited ${code}`));
    });
  });
}

/** Open a project in the EffectCraft desktop app, with the control channel on so this suite can keep driving it. */
export function openInApp(project) {
  const app = appPath();
  if (!app) throw new Error('The EffectCraft app was not found next to effectcraft-cli');
  const port = loadConfig().saber.controlPort || 9877;
  const child = spawn(app, [project, '--control', String(port)], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { app, port };
}

// ---------------------------------------------------------------------------------------------- the control channel
let seq = 1;
/** Send one request to a running EffectCraft (started with --control). One JSON object per line, each way. */
export function control(method, params = {}, { timeout = 60000 } = {}) {
  const port = loadConfig().saber.controlPort || 9877;
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const id = seq++;
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('EffectCraft did not answer in time')); }, timeout);
    sock.on('connect', () => sock.write(JSON.stringify({ id, method, params }) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      try {
        const msg = JSON.parse(buf.slice(0, i));
        sock.end();
        if (msg.ok === false) reject(new Error(msg.error || 'EffectCraft refused')); else resolve(msg.result);
      } catch (e) { sock.destroy(); reject(e); }
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ECONNREFUSED' ? `EffectCraft is not listening on port ${port} (start it with --control ${port}, or use "Open in EffectCraft" here)` : e.message)); });
  });
}
export async function controlAlive() {
  try { await control('engine.commands', {}, { timeout: 2500 }); return true; } catch { return false; }
}
