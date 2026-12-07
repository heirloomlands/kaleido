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
 * spec = { name, video, width, height, fps, duration, cues: [{ id, t, dur, kind, look, from:[nx,ny], to:[nx,ny], via:[nx,ny]?, thickness, length }] }
 * Coordinates are normalised (0..1) over the frame; they are turned into comp pixels here.
 * kind: 'shot' (from → to) | 'deflect' (from → to, then to → via, with a spark at `to`) | 'hit' (from → to with a spark at `to`)
 */
export function buildCommands(spec) {
  const W = spec.width, H = spec.height;
  const px = (p) => [r2(p[0] * W), r2(p[1] * H)];
  const cmds = [];
  const add = (id, params) => cmds.push([id, params]);
  add('comp.new', { name: spec.name, width: W, height: H, frameRate: spec.fps, duration: r2(spec.duration), background: '#000000' });
  add('file.import', { paths: [spec.video], addToComp: true });
  let n = 0;
  const crop = spec.crop || [0, 0, 1, 1];
  const inCrop = (p) => p[0] >= crop[0] && p[0] <= crop[2] && p[1] >= crop[1] && p[1] <= crop[3];
  const beam = (name, t0, t1, a0, b0, look, cue) => {
    // Bolts only live inside the picture: the path is cut to the crop (Liang–Barsky) and its timing cut with it,
    // so a bolt coming from a black margin or from off-frame appears at the picture's edge at the right moment.
    const u = clipSegment(a0, b0, crop);
    if (!u) return;
    const [u0, u1] = u;
    const lerp = (p, q, s) => [p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s];
    const a = lerp(a0, b0, u0), b = lerp(a0, b0, u1);
    const s0 = t0 + (t1 - t0) * u0, s1 = t0 + (t1 - t0) * u1;
    t0 = s0; t1 = Math.max(s0 + 0.02, s1);
    n++;
    const L = LOOKS[look] || LOOKS.red;
    const k = H / 720;                                                   // the looks were tuned at 720p
    const thick = r2((cue.thickness || 12) * k), len = Math.min(100, r2((cue.length || 14) / Math.max(0.05, u1 - u0)));
    add('layer.newSolid', { name, color: '#000000', width: W, height: H });
    add('layer.setBlendMode', { layers: ['#1'], mode: 'Add' });
    // The layer lives exactly while the bolt flies: from the first frame at or after its start to its end. (Any
    // pre- or post-roll shows the Beam parked at its start or end point, a frozen stub, for a frame or two.)
    const fr = spec.fps || 30;
    add('layer.timing', { layers: ['#1'], in: r2(Math.max(0, Math.ceil(t0 * fr - 1e-6) / fr)), out: r2(Math.min(spec.duration, t1)) });
    add('effect.apply', { effect: 'ec.generate.beam', layers: ['#1'] });
    const set = (p, value) => add('prop.set', { layer: '#1', path: `effects/#1/${p}`, value });
    set('compositeOnOriginal', false); set('perspective3d', false);
    set('startPoint', px(a)); set('endPoint', px(b));
    set('length', len); set('startThickness', thick); set('endThickness', Math.max(2, thick * 0.6)); set('softness', 35);
    set('insideColor', hex(L.inside)); set('outsideColor', hex(L.outside));
    add('prop.addKey', { layer: '#1', path: 'effects/#1/time', time: r2(t0), timeBase: 'comp', value: 0 });
    add('prop.addKey', { layer: '#1', path: 'effects/#1/time', time: r2(t1), timeBase: 'comp', value: 100 });
    add('effect.apply', { effect: 'ec.stylize.glow', layers: ['#1'] });
    const g = (p, value) => add('prop.set', { layer: '#1', path: `effects/#2/${p}`, value });
    g('based', 0); g('threshold', 20); g('radius', Math.round(22 + thick * 2.6)); g('intensity', 3); g('operation', 0); g('glowOperation', 1);
    g('colors', 1); g('colorA', hex(L.glow)); g('colorB', hex(L.outside)); g('colorLooping', 0);
  };
  const spark = (name, t, at, look, size) => {
    if (!inCrop(at)) return;
    const L = LOOKS[look] || LOOKS.red;
    add('layer.newShape', { kind: 'ellipse', name, size: [size, size], fill: L.inside, position: px(at) });
    add('layer.setBlendMode', { layers: ['#1'], mode: 'Add' });
    add('layer.timing', { layers: ['#1'], in: r2(t), out: r2(Math.min(spec.duration, t + 0.22)) });
    add('prop.addKey', { layer: '#1', path: 'transform/opacity', time: r2(t), timeBase: 'comp', value: 100 });
    add('prop.addKey', { layer: '#1', path: 'transform/opacity', time: r2(t + 0.16), timeBase: 'comp', value: 0 });
    add('prop.addKey', { layer: '#1', path: 'transform/scale', time: r2(t), timeBase: 'comp', value: [60, 60, 100] });
    add('prop.addKey', { layer: '#1', path: 'transform/scale', time: r2(t + 0.16), timeBase: 'comp', value: [320, 320, 100] });
    add('effect.apply', { effect: 'ec.stylize.glow', layers: ['#1'] });
    const g = (p, value) => add('prop.set', { layer: '#1', path: `effects/#1/${p}`, value });
    g('based', 0); g('threshold', 20); g('radius', 60); g('intensity', 3); g('glowOperation', 1); g('colors', 1); g('colorA', hex(L.glow)); g('colorB', hex(L.outside)); g('colorLooping', 0);
  };
  for (const c of spec.cues || []) {
    if (c.skip) continue;
    // t = start, t + dur = landing / deflect, t + dur + out = the ricochet's end (deflects only)
    const t0 = Math.max(0, c.t), dur = Math.max(0.01, c.dur || 0.28), t1 = t0 + dur;
    const out = Math.max(0.01, c.out || dur * 0.8);
    const tag = String(c.id ?? n + 1).padStart(2, '0');
    if (c.kind === 'deflect' && c.via) {
      beam(`Bolt ${tag}`, t0, t1, c.from, c.to, c.look, c);
      spark(`Spark ${tag}`, t1, c.to, c.look, Math.round(Math.min(W, H) * 0.06));
      beam(`Bolt ${tag} ricochet`, t1, t1 + out, c.to, c.via, c.look, c);
    } else if (c.kind === 'hit') {
      beam(`Bolt ${tag}`, t0, t1, c.from, c.to, c.look, c);
      spark(`Spark ${tag}`, t1, c.to, c.look, Math.round(Math.min(W, H) * 0.05));
    } else {
      beam(`Bolt ${tag}`, t0, t1, c.from, c.to, c.look, c);
    }
  }
  return cmds;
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
