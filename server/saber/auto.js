// Saber Cut · Auto mode. A saber video goes in (dropped in a watched folder, or uploaded on the page) and comes out
// with blaster fire, without anyone placing a bolt:
//   1. analyse: size and frame rate, the sound (blaster shots heard), the picture (black bars, flashes, and the blades:
//      every moment a swing stops dead or snaps back is a block)
//   2. shots: heard shots, blocks, or both (a heard shot followed by a block becomes a deflect off that block)
//   3. plan: Claude looks at a frame per shot, drops the false ones, aims and colours the rest, finds the performer
//   4. physics: each deflect bounces off the blade where the tracker saw it (3D: some come at the camera, some go
//      behind the performer, in the proportions of the cadence profile in use); bolts behind get a cut-out over them
//   5. build the EffectCraft project, render a half-size draft (with sound), and depending on the review setting
//      wait for approval, go straight on, or wait only when a shot is uncertain
//   6. final: full render, blaster sounds mixed in, a copy next to the original, a 9:16 cut, the project kept or not
// Runs live in <workDir>/auto/<id>/run.json and are worked through one at a time.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig, saveConfig } from '../config.js';
import { json, readJson } from '../http.js';
import { VIDEO_EXTS } from '../library.js';
import * as ec from './effectcraft.js';
import * as claude from './claude.js';
import * as A from './analyse.js';
import { writeSfxTrack } from './sfx.js';
import { makePhysics, times, r3, clamp, D3_DEFAULT, CAM_DEFAULT } from '../../web/lib/saber-physics.js';

export const AUTO_DEFAULTS = {
  watch: false,                 // pick up videos dropped in the inbox folder
  inbox: '',                    // default: <workDir>/inbox
  upload: true,                 // show the upload box on the Auto tab
  review: 'draft',              // draft (always wait) | auto (never wait) | unsure (wait only when a shot is uncertain)
  shots: 'mix',                 // motion (blade blocks) | sound (heard shots) | mix
  outputs: { mp4: true, vertical: false, sound: true, project: true },
  cadence: '',                  // a cadence profile's name: its timing and physics drive the edit
  look: 'red',                  // a colour, or 'auto' to let Claude pick per shot
  sure: 0.6,                    // below this confidence a shot counts as uncertain
  claude: true,                 // let Claude review the shots (when it is set up)
  sensitivity: 1,
  depth: true,                  // 3D ricochets (at the camera, behind the performer)
};
const LOOKS = ['red', 'green', 'blue', 'yellow', 'purple', 'white'];

let hooks = { remember: () => {} };
export function initAuto(h) { hooks = { ...hooks, ...h }; startWatcher(); resume(); }

export function settings() {
  const cfg = loadConfig(), s = cfg.saber.auto || {};
  return { ...AUTO_DEFAULTS, ...s, outputs: { ...AUTO_DEFAULTS.outputs, ...(s.outputs || {}) }, inbox: s.inbox || path.join(cfg.saber.workDir, 'inbox') };
}
function saveSettings(patch) {
  const cur = settings(), next = { ...cur };
  if (typeof patch.watch === 'boolean') next.watch = patch.watch;
  if (typeof patch.upload === 'boolean') next.upload = patch.upload;
  if (typeof patch.inbox === 'string' && patch.inbox.trim()) next.inbox = patch.inbox.trim();
  if (['draft', 'auto', 'unsure'].includes(patch.review)) next.review = patch.review;
  if (['motion', 'sound', 'mix'].includes(patch.shots)) next.shots = patch.shots;
  if (patch.outputs && typeof patch.outputs === 'object') for (const k of Object.keys(AUTO_DEFAULTS.outputs)) if (typeof patch.outputs[k] === 'boolean') next.outputs = { ...next.outputs, [k]: patch.outputs[k] };
  if (typeof patch.cadence === 'string') next.cadence = patch.cadence;
  if (patch.look === 'auto' || LOOKS.includes(patch.look)) next.look = patch.look;
  if (Number.isFinite(patch.sure)) next.sure = clamp(patch.sure, 0, 1);
  if (typeof patch.claude === 'boolean') next.claude = patch.claude;
  if (typeof patch.depth === 'boolean') next.depth = patch.depth;
  if (Number.isFinite(patch.sensitivity)) next.sensitivity = clamp(patch.sensitivity, 0.3, 1.5);
  saveConfig({ saber: { auto: next } });
  startWatcher();
  return settings();
}

// ------------------------------------------------------------------------------------------------- runs on disk
const autoDir = () => path.join(loadConfig().saber.workDir, 'auto');
const runs = new Map();
const queue = [];
let busy = false;
const ACTIVE = ['queued', 'analysing', 'planning', 'building', 'drafting', 'rendering', 'finishing'];

function runFile(id) { return path.join(autoDir(), id, 'run.json'); }
function save(run) { run.updated = new Date().toISOString(); fs.mkdirSync(path.dirname(runFile(run.id)), { recursive: true }); fs.writeFileSync(runFile(run.id), JSON.stringify(run, null, 2)); }
function loadRuns() {
  try { for (const id of fs.readdirSync(autoDir())) { try { const r = JSON.parse(fs.readFileSync(runFile(id), 'utf8')); runs.set(r.id, r); } catch { /* not a run */ } } } catch { /* none yet */ }
}
function resume() {
  loadRuns();
  for (const r of runs.values()) {
    if (r.status === 'queued') queue.push({ id: r.id, phase: r.next || 'start' });
    else if (ACTIVE.includes(r.status)) { r.status = 'failed'; r.error = 'Kaleido was closed while this was running; press Retry.'; save(r); }
  }
  pump();
}
const summary = (r) => ({ id: r.id, name: r.name, video: r.video, status: r.status, stage: r.stage, progress: r.progress, created: r.created, updated: r.updated, error: r.error,
  shots: r.cues ? r.cues.filter((c) => !c.skip).length : null, unsure: r.unsure?.length || 0, draft: r.draft, outputs: r.outputs, why: r.why, source: r.source });

function newRun(file, source) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const base = path.basename(file).replace(/\.[^.]+$/, '');
  const run = { id, video: file, name: `${base} auto`, source, status: 'queued', stage: 'waiting its turn', created: new Date().toISOString(), log: [], settings: settings() };
  runs.set(id, run); save(run);
  hooks.remember(file);
  queue.push({ id, phase: 'start' }); pump();
  return run;
}
function pump() {
  if (busy || !queue.length) return;
  const { id, phase } = queue.shift(), run = runs.get(id);
  if (!run || run.status === 'discarded') { pump(); return; }
  busy = true;
  (phase === 'final' ? finish(run) : start(run, phase === 'rebuild'))
    .catch((e) => { run.status = 'failed'; run.error = e.message; log(run, '✗ ' + e.message); save(run); })
    .finally(() => { busy = false; pump(); });
}
function log(run, msg) { run.log.push({ t: Date.now(), msg }); if (run.log.length > 300) run.log.splice(0, run.log.length - 300); }
function stage(run, status, text) { run.status = status; run.stage = text; run.progress = null; log(run, text); save(run); }
/** Stands in for a Job, so effectcraft.js can report into the run. */
function jobOf(run) {
  let last = 0;
  return {
    log: (m) => log(run, m),
    progress: (phase, done, total, detail) => { run.progress = { phase, done, total, detail }; const now = Date.now(); if (now - last > 800) { last = now; save(run); } },
  };
}

// --------------------------------------------------------------------------------------------------- the pipeline
async function cadenceProfile(name) {
  if (!name) return null;
  try { return JSON.parse(await fsp.readFile(path.join(loadConfig().saber.workDir, 'cadence', name + '.json'), 'utf8')); } catch { return null; }
}
function claudeReady() {
  const cfg = loadConfig();
  if (cfg.claude.apiKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true;
  try { const dir = process.env.ANTHROPIC_CONFIG_DIR || (process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'Anthropic') : path.join(process.env.HOME || '', '.config', 'anthropic')); return fs.readdirSync(path.join(dir, 'credentials')).some((f) => f.endsWith('.json')); } catch { return false; }
}
function rng(seed) { let s = 0; for (const ch of String(seed)) s = (s * 31 + ch.charCodeAt(0)) >>> 0; s = s || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

/** The whole pipeline; with keepPlan (a rebuild) the analysis and Claude's plan from last time are reused. */
async function start(run, keepPlan = false) {
  const st = run.settings = settings();
  run.error = null; run.why = null;
  if (!fs.existsSync(run.video)) throw new Error('the video is gone: ' + run.video);
  if (keepPlan && run.cues?.length && run.comp) {
    const cad = await cadenceProfile(st.cadence);
    log(run, 'rebuilding from the last plan');
    return afterPlan(run, cad, physicsFor(run, cad));
  }
  stage(run, 'analysing', 'reading the video');
  const info = await A.probe(run.video);
  const comp = { width: info.width, height: info.height, fps: info.fps, duration: info.duration };
  run.comp = comp;
  const heard = st.shots !== 'motion' && info.audio ? await A.hearShots(run.video, st.sensitivity) : [];
  log(run, `${heard.length} shot${heard.length === 1 ? '' : 's'} heard`);
  stage(run, 'analysing', 'following the blades');
  const pic = await A.watchPicture(run.video, info, { sensitivity: st.sensitivity, onProgress: (p) => { run.progress = { phase: 'following the blades', done: Math.round(p * 100), total: 100 }; } });
  run.crop = pic.crop;
  log(run, `${pic.tracks} blade track${pic.tracks === 1 ? '' : 's'}, ${pic.blocks.length} block${pic.blocks.length === 1 ? '' : 's'}, ${pic.flashes.length} flash${pic.flashes.length === 1 ? '' : 'es'}`);
  const cad = await cadenceProfile(st.cadence);
  if (st.cadence && !cad) log(run, `cadence profile "${st.cadence}" not found; using the defaults`);
  const P = physicsFor(run, cad);
  run.cues = assemble(run, { heard, pic, cad, comp, st, P });
  log(run, `${run.cues.length} shot${run.cues.length === 1 ? '' : 's'} on the sheet`);
  if (!run.cues.length) { run.status = 'review'; run.stage = 'no shots found'; run.why = 'Nothing was heard or seen that looks like a shot. Try the other shot source, a higher sensitivity, or add cues in the editor.'; save(run); return; }

  if (st.claude && claudeReady()) {
    stage(run, 'planning', 'Claude is looking at the shots');
    try { await planWithClaude(run, cad); } catch (e) { log(run, 'Claude could not plan (' + e.message + '); keeping the automatic aim'); }
  } else log(run, st.claude ? 'Claude is not set up; keeping the automatic aim' : 'Claude review is off; keeping the automatic aim');

  return afterPlan(run, cad, P);
}

async function afterPlan(run, cad, P) {
  const st = run.settings;
  physics(run, cad, P);
  await build(run);
  const unsure = run.unsure = run.cues.filter((c) => !c.skip && (c.confidence ?? 1) < st.sure).map((c) => c.id);
  const wait = st.review === 'draft' || (st.review === 'unsure' && unsure.length);
  if (!wait) { await finish(run); return; }
  await draft(run);
  run.status = 'review';
  run.stage = 'waiting for you';
  run.why = st.review === 'draft' ? 'Draft ready: watch it, then approve, or open it in the editor to change shots.' : `${unsure.length} shot${unsure.length === 1 ? ' is' : 's are'} uncertain (marked); check ${unsure.length === 1 ? 'it' : 'them'} before the final render.`;
  log(run, run.why); save(run);
}

function physicsFor(run, cad) {
  return makePhysics({ comp: () => run.comp, crop: () => run.crop || [0, 0, 1, 1], cam: () => run.cam || CAM_DEFAULT, fps: () => run.comp?.fps || 30, cadence: () => cad });
}

/** Heard shots and blade blocks → the cue sheet. */
function assemble(run, { heard, pic, cad, comp, st }) {
  const s = cad?.stats, flight = s?.flight?.p50 || 0.28, minGap = Math.max(0.12, (s?.gap?.min || 0.2) * 0.6);
  const crop = pic.crop, asp = comp.width / comp.height, r = rng(run.id);
  const look = st.look === 'auto' ? 'red' : st.look;
  const on = (bl, f) => [bl[0][0] + (bl[1][0] - bl[0][0]) * f, bl[0][1] + (bl[1][1] - bl[0][1]) * f];
  const used = new Set(), cues = [];
  const deflectOff = (b, t0, src, score) => {
    const to = on(b.blade, 0.72);
    // the blade moved to meet the bolt: it came from the way the blade was swinging
    let d = [b.vBefore[0] * asp, b.vBefore[1]]; const dl = Math.hypot(...d) || 1; d = [d[0] / dl, d[1] + (r() - 0.5) * 0.3];
    const from = edgeFrom([to[0] * asp, to[1]], d, crop, asp);
    return { t: r3(Math.max(0, t0)), dur: r3(Math.max(2 / comp.fps, b.t - Math.max(0, t0))), kind: 'deflect', look, from, to, via: null, blade: b.blade, swing: b.swing, score, src, timed: true, note: `${src === 'motion' ? 'Blade ' + (b.kind === 'snap' ? 'snaps back' : 'stops') : 'Heard, then the blade ' + (b.kind === 'snap' ? 'snaps back' : 'stops')} at ${b.t.toFixed(2)} s.` };
  };
  for (const a of heard) {
    const flash = pic.flashes.some((f) => Math.abs(f.t - a.t) < 0.15);
    const score = Math.min(1, a.score + (flash ? 0.2 : 0));
    const b = st.shots !== 'sound' || pic.blocks.length ? pic.blocks.find((x) => !used.has(x) && x.t > a.t + 0.08 && x.t < a.t + 0.6) : null;
    if (b) { used.add(b); cues.push(deflectOff(b, a.t, 'audio', Math.min(1, Math.max(score, b.score) + 0.15))); continue; }
    const left = r() < 0.5, y0 = crop[1] + (crop[3] - crop[1]) * (0.3 + r() * 0.35), y1 = crop[1] + (crop[3] - crop[1]) * (0.3 + r() * 0.35);
    cues.push({ t: a.t, dur: a.dur || flight, kind: 'shot', look, from: [left ? crop[0] : crop[2], r3(y0)], to: [left ? crop[2] : crop[0], r3(y1)], via: null, score, src: 'audio', note: 'Heard' + (flash ? ' and seen as a flash.' : '.') });
  }
  if (st.shots !== 'sound') {
    const bar = st.shots === 'motion' ? 0.4 : 0.55;
    for (const b of pic.blocks) {
      if (used.has(b) || b.score < bar) continue;
      if (cues.some((c) => Math.abs(times(c).m - b.t) < minGap)) continue;
      used.add(b); cues.push(deflectOff(b, b.t - flight, 'motion', b.score));
    }
  }
  // keep the rhythm: two shots closer than the reference allows → keep the surer one
  cues.sort((a, b) => a.t - b.t);
  const out = [];
  for (const c of cues) { const p = out.at(-1); if (p && c.t - p.t < minGap) { if (c.score > p.score) out[out.length - 1] = c; } else out.push(c); }
  const top = out.length > 60 ? new Set([...out].sort((a, b) => b.score - a.score).slice(0, 60)) : null;
  return out.filter((c) => !top || top.has(c)).map((c, i) => ({ id: i + 1, skip: false, confidence: c.score, ...c }));
}
/** From point p (frame heights) along direction d, to the edge of the picture; returned as frame fractions. */
function edgeFrom(p, d, crop, asp) {
  const box = [crop[0] * asp, crop[1], crop[2] * asp, crop[3]];
  let best = Infinity;
  for (const [k, lim] of [[0, box[0]], [0, box[2]], [1, box[1]], [1, box[3]]]) { if (Math.abs(d[k]) < 1e-6) continue; const s = (lim - p[k]) / d[k]; if (s > 0.02 && s < best) best = s; }
  if (!Number.isFinite(best)) best = 0.5;
  const q = [p[0] + d[0] * best, p[1] + d[1] * best];
  return [r3(clamp(q[0] / asp, crop[0], crop[2])), r3(clamp(q[1], crop[1], crop[3]))];
}

async function planWithClaude(run, cad) {
  const st = run.settings, kept = run.cues;
  const cadenceText = cad ? `"${cad.name}" (a measured reference profile)` : '';
  for (let i = 0; i < kept.length; i += 24) {
    const batch = kept.slice(i, i + 24), frames = [];
    for (const c of batch) {
      const t = c.kind === 'deflect' && c.blade ? times(c).m : c.t + (c.dur || 0.28) * 0.4;
      frames.push({ id: c.id, t, jpeg: await A.frameJpeg(run.video, t) });
      run.progress = { phase: 'grabbing frames', done: i + frames.length, total: kept.length };
    }
    run.progress = { phase: 'Claude is looking', done: i, total: kept.length }; save(run);
    const plan = await claude.planCues({ frames, cues: batch, comp: run.comp, cadence: cadenceText,
      notes: `Auto mode: no editor has looked at this yet. Drop anything that is not a real shot or block. ${st.look === 'auto' ? 'Pick the colours.' : `Use ${st.look} for every bolt.`}` });
    if (plan.summary) run.summary = (run.summary ? run.summary + ' ' : '') + plan.summary;
    for (const d of plan.cues || []) {
      const c = run.cues.find((x) => x.id === d.id); if (!c) continue;
      c.skip = !d.keep; c.confidence = r3(d.confidence); c.note = d.note || c.note;
      if (st.look === 'auto' && d.look) c.look = d.look;
      const pt = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) ? p.map((v) => r3(clamp(v, 0, 1))) : null;
      if (Array.isArray(d.body) && pt(d.body) && (d.body[0] || d.body[1])) c.body = pt(d.body);
      if (c.blade && d.kind === 'deflect') continue;                                    // the tracker's blade decides the aim
      c.kind = d.kind; c.from = pt(d.from) || c.from; c.to = pt(d.to) || c.to; c.via = d.kind === 'deflect' ? pt(d.via) : null;
      if (!c.timed && d.dur > 0) c.dur = r3(d.dur);
      if (c.kind !== 'deflect') { delete c.blade; delete c.swing; }
    }
  }
}

/** Bounces every deflect off its blade; with depth on, some come at the camera and some go behind the performer. */
function physics(run, cad, P) {
  const st = run.settings, r = rng(run.id + 'd'), ph = cad?.stats?.physics;
  const toCam = ph?.toCamera ?? 0.2, behind = ph?.behind ?? 0.25;
  for (const c of run.cues) {
    if (c.skip || c.kind !== 'deflect') continue;
    if (!c.blade) { if (!c.via) c.via = [c.to[0] > 0.5 ? 0 : 1, 0.1]; continue; }
    const x = r();
    c.d3 = { ...D3_DEFAULT };
    if (st.depth) c.d3.face = Math.round(x < toCam ? 50 + r() * 25 : x < toCam + behind ? -(50 + r() * 25) : (r() - 0.5) * 30);
    if (!P.bounce(c)) c.via = [c.to[0] > 0.5 ? 0 : 1, 0.1];
    const D = run.comp.duration; if (times(c).e > D) c.out = r3(Math.max(2 / run.comp.fps, D - times(c).m));
  }
  // the performer, wherever a bolt goes behind them
  const pts = [];
  for (const c of run.cues) {
    if (c.skip || !(c.via3 && c.via3[2] < -0.05)) continue;
    const p = c.body || (c.blade ? [r3((c.blade[0][0] + 0.5) / 2), r3(Math.max(0.1, c.blade[0][1] - 0.06))] : null);
    if (p && !pts.some((q) => Math.abs(q.t - times(c).m) < 1.5)) pts.push({ p, t: r3(times(c).m) });
  }
  run.subject = pts.slice(0, 6);
}

async function build(run) {
  stage(run, 'building', 'building the EffectCraft project');
  const P = physicsFor(run, await cadenceProfile(run.settings.cadence));
  const cfg = loadConfig();
  await fsp.mkdir(cfg.saber.workDir, { recursive: true });
  const name = run.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  run.project = path.join(cfg.saber.workDir, name + '.ecproj');
  const spec = { name, video: run.video, ...run.comp, crop: run.crop || [0, 0, 1, 1], subject: run.subject || [],
    cues: run.cues.map((c) => ({ ...c, legs: c.skip ? undefined : P.legsOf(c) || undefined })) };
  if (spec.subject.length && spec.cues.some((c) => c.legs)) {
    const models = await ec.rotoModels().catch(() => []);
    if (models.some((m) => m.id === 'mobilesam' && m.installed)) spec.segModel = 'mobilesam';
  }
  // the build is one EffectCraft call; most of its time goes on tracking the performer's cut-outs, so say so
  const cutting = spec.subject.length && spec.cues.some((c) => c.legs?.some((l) => l.samples?.some((q) => q.z < -1e-4)));
  const j = jobOf(run), label = cutting ? `building · cutting you out for ${spec.subject.length} moment${spec.subject.length === 1 ? '' : 's'} (${spec.segModel ? 'MobileSAM, a few minutes' : 'Classic'})` : 'building the project';
  await ec.buildProject({ ...j, progress: (phase, done, total, detail) => j.progress(phase === 'building project' ? label : phase, done, total, detail) }, spec, run.project);
  await fsp.writeFile(run.project.replace(/\.ecproj$/i, '.cues.json'), JSON.stringify({ video: run.video, comp: spec, cues: run.cues, auto: run.id }, null, 2));
  log(run, `project saved: ${path.basename(run.project)}${spec.segModel ? ' (cut-out by MobileSAM)' : ''}`);
}

/** Sounds for the shots the soundtrack does not already have. */
function sfxEvents(run) {
  const ev = [];
  for (const c of run.cues) {
    if (c.skip || c.src === 'audio') continue;            // heard shots already sound
    const T = times(c);
    ev.push({ t: T.s, kind: 'shot', x: c.from?.[0] });
    if (c.kind === 'deflect') { ev.push({ t: T.m, kind: 'deflect', x: c.to?.[0] }); ev.push({ t: T.m + 0.02, kind: 'ricochet', x: c.via?.[0] }); }
    else if (c.kind === 'hit') ev.push({ t: T.m, kind: 'hit', x: c.to?.[0] });
  }
  return ev;
}
function ff(args) { const exe = loadConfig().saber.ffmpeg; return new Promise((res, rej) => execFile(exe, ['-v', 'error', '-y', ...args], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e, _o, err) => (e ? rej(new Error(String(err || e.message).trim().split(/\r?\n/).slice(-2).join(' '))) : res()))); }
async function withSound(run, movie) {
  const ev = sfxEvents(run);
  if (!ev.length) return movie;
  const wav = path.join(autoDir(), run.id, 'sfx.wav');
  const n = writeSfxTrack(wav, run.comp.duration, ev, { soundsDir: path.join(loadConfig().saber.workDir, 'sounds'), seed: run.id.length * 977 });
  const has = await A.probe(movie).then((i) => i.audio).catch(() => false);
  const out = movie.replace(/(\.[^.]+)$/, '.sfx$1');
  if (has) await ff(['-i', movie, '-i', wav, '-filter_complex', '[0:a][1:a]amix=inputs=2:normalize=0:duration=first[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', out]);
  else await ff(['-i', movie, '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', out]);
  await fsp.rename(out, movie);
  log(run, `${n} blaster sound${n === 1 ? '' : 's'} mixed in`);
  return movie;
}
async function draft(run) {
  stage(run, 'drafting', 'rendering a half-size draft');
  const out = path.join(autoDir(), run.id, 'draft.mp4');
  await ec.renderMovie(jobOf(run), { project: run.project, out, format: 'h264', resolution: 'half' });
  if (run.settings.outputs.sound) await withSound(run, out);
  run.draft = out; save(run);
}
async function finish(run) {
  const st = run.settings, o = st.outputs;
  if (run.rebuild || !run.project || !fs.existsSync(run.project)) { await build(run); run.rebuild = false; }
  stage(run, 'rendering', 'rendering the final video');
  const movie = run.project.replace(/\.ecproj$/i, '.mp4');
  await ec.renderMovie(jobOf(run), { project: run.project, out: movie, format: 'h264', resolution: 'full' });
  stage(run, 'finishing', 'finishing');
  if (o.sound) await withSound(run, movie);
  const outputs = [{ kind: 'render', file: movie }];
  const dir = path.dirname(run.video), base = path.basename(run.video).replace(/\.[^.]+$/, '');
  if (o.mp4) { const f = path.join(dir, `${base} saber.mp4`); await fsp.copyFile(movie, f); outputs.push({ kind: 'mp4', file: f }); }
  if (o.vertical) {
    const { width: W, height: H } = run.comp;
    if (W / H <= 9 / 16 + 0.01) log(run, 'already vertical; no 9:16 cut needed');
    else {
      // 9:16 out of the picture itself (never the black bars), centred on the performer
      const cp = run.crop || [0, 0, 1, 1], px0 = cp[0] * W, px1 = cp[2] * W, py0 = cp[1] * H, ph = (cp[3] - cp[1]) * H;
      const cw = 2 * Math.floor(Math.min((ph * 9) / 16, px1 - px0) / 2), chh = 2 * Math.floor(Math.min(ph, (cw * 16) / 9) / 2);
      const xs = (run.subject?.[0]?.p?.[0] ?? (cp[0] + cp[2]) / 2) * W;
      const x = Math.round(clamp(xs - cw / 2, px0, px1 - cw)), y = Math.round(py0 + (ph - chh) / 2);
      const f = path.join(dir, `${base} saber 9x16.mp4`);
      await ff(['-i', movie, '-vf', `crop=${cw}:${chh}:${x}:${y},scale=1080:1920:flags=lanczos,setsar=1`, '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-c:a', 'copy', f]);
      outputs.push({ kind: 'vertical', file: f });
    }
  }
  if (!o.project) { for (const ext of ['.ecproj', '.preview.png', '.cues.json']) await fsp.unlink(run.project.replace(/\.ecproj$/i, ext)).catch(() => {}); }
  else outputs.push({ kind: 'project', file: run.project });
  for (const x of outputs) seen.set(path.resolve(x.file).toLowerCase(), 'output');
  run.outputs = outputs; run.why = null;
  stage(run, 'done', 'done');
}

// ------------------------------------------------------------------------------------------------- the inbox
const seen = new Map();          // path → "size:mtime" (or 'output' for files this made)
const sizes = new Map();
let watchTimer = null;
const seenFile = () => path.join(autoDir(), 'seen.json');
function loadSeen() { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(seenFile(), 'utf8')))) seen.set(k, v); } catch { /* none */ } }
function saveSeen() { try { fs.mkdirSync(autoDir(), { recursive: true }); fs.writeFileSync(seenFile(), JSON.stringify(Object.fromEntries(seen))); } catch { /* best effort */ } }
function startWatcher() {
  const st = settings();
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  if (!st.watch) return;
  try { fs.mkdirSync(st.inbox, { recursive: true }); } catch { return; }
  if (!seen.size) loadSeen();
  // what is already in the folder when watching starts counts as seen: only new arrivals are processed
  let initial = !fs.existsSync(seenFile());
  const poll = () => {
    let names = [];
    try { names = fs.readdirSync(st.inbox); } catch { return; }
    for (const n of names) {
      const full = path.join(st.inbox, n), key = path.resolve(full).toLowerCase();
      if (!VIDEO_EXTS.has(path.extname(n).toLowerCase()) || / saber( 9x16)?(\.sfx)?\.[^.]+$/i.test(n)) continue;
      let s; try { s = fs.statSync(full); } catch { continue; }
      if (!s.isFile()) continue;
      const sig = `${s.size}:${Math.round(s.mtimeMs)}`;
      if (seen.get(key) === sig || seen.get(key) === 'output') continue;
      if (initial) { seen.set(key, sig); continue; }
      if (sizes.get(key) !== sig) { sizes.set(key, sig); continue; }   // still copying: wait until it holds still
      seen.set(key, sig); sizes.delete(key); saveSeen();
      newRun(full, 'inbox');
    }
    if (initial) { initial = false; saveSeen(); }
  };
  poll();
  watchTimer = setInterval(poll, 4000);
}

// ------------------------------------------------------------------------------------------------- HTTP
export const autoRoutes = [
  ['GET', /^\/api\/saber\/auto$/, async (req, res) => {
    if (!runs.size) loadRuns();
    json(res, 200, { settings: settings(), claude: claudeReady(), busy, runs: [...runs.values()].filter((r) => r.status !== 'discarded').sort((a, b) => b.created.localeCompare(a.created)).slice(0, 60).map(summary) });
  }],
  ['POST', /^\/api\/saber\/auto\/settings$/, async (req, res) => json(res, 200, { settings: saveSettings(await readJson(req)) })],
  ['POST', /^\/api\/saber\/auto\/run$/, async (req, res) => {
    const body = await readJson(req);
    const file = typeof body.file === 'string' ? body.file : '';
    if (!file || !fs.existsSync(file) || !VIDEO_EXTS.has(path.extname(file).toLowerCase())) { json(res, 400, { error: 'not a video on this PC' }); return; }
    json(res, 200, summary(newRun(path.resolve(file), body.source === 'upload' ? 'upload' : 'list')));
  }],
  ['GET', /^\/api\/saber\/auto\/([a-z0-9]+)$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    json(res, 200, r);
  }],
  // Approve the draft: render the final. With cues (from the editor) the project is rebuilt from them first.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/approve$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status) && r.status !== 'queued') { json(res, 409, { error: 'still working on it' }); return; }
    const body = await readJson(req);
    if (Array.isArray(body.cues)) {
      r.cues = body.cues; if (Array.isArray(body.subject)) r.subject = body.subject; if (Number(body.cam) > 0) r.cam = Number(body.cam);
      if (Array.isArray(body.crop) && body.crop.length === 4) r.crop = body.crop;
      r.rebuild = true;
    }
    if (!r.project || !fs.existsSync(r.project)) r.rebuild = true;
    r.status = 'queued'; r.stage = 'approved, waiting its turn'; r.next = 'final'; save(r);
    queue.push({ id, phase: 'final' }); pump();
    json(res, 200, summary(r));
  }],
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/retry$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status)) { json(res, 409, { error: 'already in the queue' }); return; }
    // { keepPlan: true } rebuilds from the shots already planned (no new analysis, no new Claude call)
    const body = await readJson(req).catch(() => ({}));
    const phase = body.keepPlan && r.cues?.length ? 'rebuild' : 'start';
    r.status = 'queued'; r.stage = 'waiting its turn'; r.next = phase; r.outputs = null; r.draft = null; save(r);
    queue.push({ id, phase }); pump();
    json(res, 200, summary(r));
  }],
  ['DELETE', /^\/api\/saber\/auto\/([a-z0-9]+)$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status) && r.status !== 'queued') { json(res, 409, { error: 'still working on it; wait for it to finish' }); return; }
    // drops the run and what it made in the work folder; never the original video or copies made next to it
    await fsp.rm(path.join(autoDir(), id), { recursive: true, force: true });
    if (r.project && r.status !== 'done') for (const ext of ['.ecproj', '.preview.png', '.cues.json', '.mp4']) await fsp.unlink(r.project.replace(/\.ecproj$/i, ext)).catch(() => {});
    runs.delete(id);
    const qi = queue.findIndex((q) => q.id === id); if (qi >= 0) queue.splice(qi, 1);
    json(res, 200, { ok: true });
  }],
];
