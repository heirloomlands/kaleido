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
import { json, readJson, streamFile } from '../http.js';
import { VIDEO_EXTS } from '../library.js';
import * as ec from './effectcraft.js';
import * as claude from './claude.js';
import * as A from './analyse.js';
import { writeStems } from './sfx.js';
import { palette, library, importSounds, updateClip, setFont, removeSource, soundsDir, KINDS } from './sounds.js';
import * as desk from './desktop.js';
import * as play from './playable.js';
import { makePhysics, times, r3, clamp, D3_DEFAULT, CAM_DEFAULT } from '../../web/lib/saber-physics.js';

export const AUTO_DEFAULTS = {
  watch: false,                 // pick up videos dropped in the inbox folder
  inbox: '',                    // default: <workDir>/inbox
  upload: true,                 // show the upload box on the Auto tab
  review: 'draft',              // draft (always wait) | auto (never wait) | unsure (wait only when a shot is uncertain)
  shots: 'mix',                 // motion (blade moments, sound ignored) | flash (only where a blade flashes) | sound (heard shots) | mix
  outputs: { mp4: true, vertical: false, sound: true, project: true },
  // what is heard in the draft and the final: the clip's own audio, the blaster stem, the saber stem (hum, swings,
  // clashes, ignition); any mix can be saved again later from the run without rendering
  audio: { original: false, blasters: true, saber: true },
  cadence: '',                  // a cadence profile's name: its timing and physics drive the edit
  look: 'red',                  // a colour, or 'auto' to let Claude pick per shot
  sure: 0.6,                    // below this confidence a shot counts as uncertain
  claude: true,                 // let Claude review the shots (when it is set up)
  sensitivity: 1,
  depth: true,                  // 3D ricochets (at the camera, behind the performer)
  // videos shared from the phone: Quick Share for Windows saves them in Downloads; only camera videos are taken from there
  // playable: also make an H.264 copy of each HEVC phone video, so Windows plays it without the paid HEVC extension
  // localsend: also watch where LocalSend saves (iPhone / Mac / Android), when that is a different folder
  phone: { on: false, dir: '', cameraOnly: true, playable: true, localsend: true },
  notify: true,                 // a Windows notification when a draft or a finished video is ready
};
const LOOKS = ['red', 'green', 'blue', 'yellow', 'purple', 'white'];

let hooks = { remember: () => {} };
export function initAuto(h) { hooks = { ...hooks, ...h }; startWatcher(); resume(); }

export function settings() {
  const cfg = loadConfig(), s = cfg.saber.auto || {};
  return { ...AUTO_DEFAULTS, ...s, outputs: { ...AUTO_DEFAULTS.outputs, ...(s.outputs || {}) }, audio: { ...AUTO_DEFAULTS.audio, ...(s.audio || {}) }, inbox: s.inbox || path.join(cfg.saber.workDir, 'inbox'),
    phone: { ...AUTO_DEFAULTS.phone, ...(s.phone || {}), dir: s.phone?.dir || desk.downloadsDir() } };
}
function saveSettings(patch) {
  const cur = settings(), next = { ...cur };
  if (typeof patch.watch === 'boolean') next.watch = patch.watch;
  if (typeof patch.upload === 'boolean') next.upload = patch.upload;
  if (typeof patch.inbox === 'string' && patch.inbox.trim()) next.inbox = patch.inbox.trim();
  if (['draft', 'auto', 'unsure'].includes(patch.review)) next.review = patch.review;
  if (['motion', 'flash', 'sound', 'mix'].includes(patch.shots)) next.shots = patch.shots;
  if (patch.outputs && typeof patch.outputs === 'object') for (const k of Object.keys(AUTO_DEFAULTS.outputs)) if (typeof patch.outputs[k] === 'boolean') next.outputs = { ...next.outputs, [k]: patch.outputs[k] };
  if (typeof patch.cadence === 'string') next.cadence = patch.cadence;
  if (patch.look === 'auto' || LOOKS.includes(patch.look)) next.look = patch.look;
  if (Number.isFinite(patch.sure)) next.sure = clamp(patch.sure, 0, 1);
  if (typeof patch.claude === 'boolean') next.claude = patch.claude;
  if (typeof patch.depth === 'boolean') next.depth = patch.depth;
  if (patch.audio && typeof patch.audio === 'object') for (const k of Object.keys(AUTO_DEFAULTS.audio)) if (typeof patch.audio[k] === 'boolean') next.audio = { ...next.audio, [k]: patch.audio[k] };
  if (Number.isFinite(patch.sensitivity)) next.sensitivity = clamp(patch.sensitivity, 0.3, 1.5);
  if (typeof patch.notify === 'boolean') next.notify = patch.notify;
  if (patch.phone && typeof patch.phone === 'object') {
    const p = { ...next.phone };
    if (typeof patch.phone.on === 'boolean') p.on = patch.phone.on;
    if (typeof patch.phone.cameraOnly === 'boolean') p.cameraOnly = patch.phone.cameraOnly;
    if (typeof patch.phone.playable === 'boolean') p.playable = patch.phone.playable;
    if (typeof patch.phone.localsend === 'boolean') p.localsend = patch.phone.localsend;
    if (typeof patch.phone.dir === 'string' && patch.phone.dir.trim()) p.dir = patch.phone.dir.trim();
    next.phone = p;
  }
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
// The run's shots carry a revision number: it goes up whenever they change, wherever the change came from (a new
// plan, Claude, the editor, a checkpoint restored), so the editor and the Auto tab can tell they are looking at the
// same version. draftRev is the revision the current draft shows.
function cuesHash(run) { const s = JSON.stringify([run.cues || [], run.subject || [], run.cam || null, run.crop || null]); let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
function save(run) {
  const hsh = cuesHash(run);
  if (hsh !== run.cuesHash) { run.cuesHash = hsh; run.rev = (run.rev || 0) + 1; }
  run.updated = new Date().toISOString(); fs.mkdirSync(path.dirname(runFile(run.id)), { recursive: true }); fs.writeFileSync(runFile(run.id), JSON.stringify(run, null, 2)); }
function loadRuns() {
  try { for (const id of fs.readdirSync(autoDir())) { try { const r = JSON.parse(fs.readFileSync(runFile(id), 'utf8')); if (r.draft && r.draftRev == null) { r.cuesHash ||= cuesHash(r); r.rev ||= 1; r.draftRev = r.rev; } runs.set(r.id, r); } catch { /* not a run */ } } } catch { /* none yet */ }
}
function resume() {
  loadRuns();
  for (const r of runs.values()) {
    if (r.status === 'queued') queue.push({ id: r.id, phase: r.next || 'start' });
    else if (ACTIVE.includes(r.status)) { r.status = 'failed'; r.error = 'Kaleido was closed while this was running; press Retry.'; save(r); }
  }
  pump();
}
// How far along a run is, as one number for the whole of it (each stage's share of the time it usually takes), and
// about how long is left (from how long it has taken so far).
const SHARE = [
  ['reading the video', 0, 2], ['following the blades', 2, 30], ['finding the blades sharp', 30, 38], ['grabbing frames', 38, 42], ['Claude is looking', 42, 62],
  ['building', 62, 72], ['building project', 62, 72], ['rendering', 72, 98], ['finishing', 98, 100],
];
function overall(r) {
  if (['review', 'done', 'failed', 'discarded'].includes(r.status)) return null;
  if (r.status === 'queued') return { pct: 0, left: null, waiting: true };
  const ph = r.progress?.phase || r.stage || '', part = r.progress?.total ? r.progress.done / r.progress.total : 0;
  let span = SHARE.find(([k]) => ph.startsWith(k)) || (r.status === 'planning' ? SHARE[4] : r.status === 'building' ? SHARE[5] : r.status === 'drafting' ? SHARE[7] : r.status === 'analysing' ? SHARE[1] : null);
  let pct = span ? span[1] + (span[2] - span[1]) * Math.min(1, part) : 0;
  // a rebuild skips the analysis: building, then the draft
  if (r.quick && !r.final) pct = ph.startsWith('rendering') ? 25 + 73 * Math.min(1, part) : r.status === 'drafting' ? 25 : ph.startsWith('build') || r.status === 'building' ? 25 * Math.min(1, part) : pct;
  if (r.final) pct = r.status === 'finishing' ? 98 : ph.startsWith('rendering') ? 5 + 90 * Math.min(1, part) : ph.startsWith('building') ? 5 * Math.min(1, part) : pct;
  const el = r.t0 ? (Date.now() - r.t0) / 1000 : 0;
  return { pct: Math.round(pct), left: pct >= 8 && el > 5 ? Math.round((el / pct) * (100 - pct)) : null, elapsed: Math.round(el) };
}
const summary = (r) => ({ rev: r.rev || 0, draftRev: r.draftRev ?? null, overall: overall(r), checkpoints: r.checkpoints || [], comments: r.comments || [], id: r.id, name: r.name, video: r.video, status: r.status, stage: r.stage, progress: r.progress, created: r.created, updated: r.updated, error: r.error,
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
  busy = true; run.t0 = Date.now(); run.final = phase === 'final'; run.quick = phase === 'rebuild';
  (phase === 'final' ? finish(run) : phase === 'redraft' ? redraft(run) : phase === 'revise' ? revise(run) : start(run, phase === 'rebuild'))
    .catch((e) => { run.status = 'failed'; run.error = e.message; log(run, '✗ ' + e.message); save(run); tell(run, 'Saber edit failed', e.message); })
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
  const heard = (st.shots === 'sound' || st.shots === 'mix') && info.audio ? await A.hearShots(run.video, st.sensitivity) : [];
  log(run, `${heard.length} shot${heard.length === 1 ? '' : 's'} heard`);
  stage(run, 'analysing', 'following the blades');
  const pic = await A.watchPicture(run.video, info, { sensitivity: st.sensitivity, onProgress: (p) => { run.progress = { phase: 'following the blades', done: Math.round(p * 100), total: 100 }; } });
  run.crop = pic.crop; run.motion = pic.motion;
  stage(run, 'analysing', 'finding the blades sharp at each moment');
  await A.refineBlocks(run.video, info, pic.blocks, { onProgress: (p) => { run.progress = { phase: 'finding the blades sharp', done: Math.round(p * 100), total: 100 }; } }).catch((e) => log(run, 'sharp blades skipped: ' + e.message));
  log(run, `${pic.blocks.filter((b) => b.sharp).length} of ${pic.blocks.length} blades confirmed at full resolution${pic.blocks.some((b) => b.merged) ? `, ${pic.blocks.filter((b) => b.merged).length} crossed blades left out` : ''}`);
  log(run, `${pic.tracks} blade track${pic.tracks === 1 ? '' : 's'}, ${pic.blocks.length} block${pic.blocks.length === 1 ? '' : 's'}, ${pic.flashes.length} flash${pic.flashes.length === 1 ? '' : 'es'}`);
  const cad = await cadenceProfile(st.cadence);
  if (st.cadence && !cad) log(run, `cadence profile "${st.cadence}" not found; using the defaults`);
  const P = physicsFor(run, cad);
  run.cues = assemble(run, { heard, pic, cad, comp, st, P });
  log(run, `${run.cues.length} shot${run.cues.length === 1 ? '' : 's'} on the sheet`);
  if (!run.cues.length) { run.status = 'review'; run.stage = 'no shots found'; run.why = st.shots === 'flash' ? 'No blade flashes were seen in this video. Try Blades only (light-ups, swings and stops), a higher sensitivity, or add cues in the editor.' : 'Nothing was heard or seen that looks like a shot. Try the other shot source, a higher sensitivity, or add cues in the editor.'; save(run); return; }

  if (st.claude && claudeReady()) {
    stage(run, 'planning', 'Claude is looking at the shots');
    try { await planWithClaude(run, cad); } catch (e) { log(run, 'Claude could not plan (' + e.message + '); keeping the automatic aim'); }
  } else log(run, st.claude ? 'Claude is not set up; keeping the automatic aim' : 'Claude review is off; keeping the automatic aim');

  run.autoCues = run.cues.map(cueSig);
  return afterPlan(run, cad, P);
}

async function afterPlan(run, cad, P, only = null) {
  const st = run.settings;
  physics(run, cad, P, only);
  await build(run);
  const unsure = run.unsure = run.cues.filter((c) => !c.skip && (c.confidence ?? 1) < st.sure).map((c) => c.id);
  const wait = st.review === 'draft' || (st.review === 'unsure' && unsure.length);
  if (!wait) { await finish(run); return; }
  await draft(run);
  run.status = 'review';
  run.stage = 'waiting for you';
  run.why = st.review === 'draft' ? 'Draft ready: watch it, then approve, or open it in the editor to change shots.' : `${unsure.length} shot${unsure.length === 1 ? ' is' : 's are'} uncertain (marked); check ${unsure.length === 1 ? 'it' : 'them'} before the final render.`;
  log(run, run.why); save(run);
  tell(run, 'Draft ready to review', run.why);
}

function physicsFor(run, cad) {
  return makePhysics({ comp: () => run.comp, crop: () => run.crop || [0, 0, 1, 1], cam: () => run.cam || CAM_DEFAULT, fps: () => run.comp?.fps || 30, cadence: () => cad });
}

// How fast a bolt flies when no cadence profile says otherwise, in frame heights per second. In the films a bolt
// crosses the frame in a handful of frames; it never drifts.
export const BOLT_SPEED = 2.4;
const MIN_FLIGHT_FR = 3, MAX_FLIGHT = 0.3;
// What the blade did, in words, and how much a moment of each kind is worth as a shot. A light-up is the surest
// (ignite, then bat the first bolt away), then a swing that stops dead or snaps back, then a fast swing.
const TRIGGER = { ignite: 'lights up', flash: 'flashes', stop: 'stops dead', snap: 'snaps back', swing: 'swings fast' };

/**
 * Heard shots and blade moments → the cue sheet. Every bolt comes from a shooter off the side of the picture at about
 * chest height (never from the top or bottom edge), the side the blade moves towards (a blade moves to meet the bolt);
 * a shooter stays on their side for a volley. Flight times follow from the distance at bolt speed.
 */
function assemble(run, { heard, pic, cad, comp, st }) {
  const s = cad?.stats, fps = comp.fps || 30;
  const speed = s?.physics?.vin?.p50 || (s?.flight?.p50 ? 0.4 / s.flight.p50 : BOLT_SPEED);
  const minGap = Math.max(0.18, (s?.gap?.min || 0.3) * 0.6);
  const crop = pic.crop, asp = comp.width / comp.height, r = rng(run.id);
  const look = st.look === 'auto' ? 'red' : st.look;
  const on = (bl, f) => [bl[0][0] + (bl[1][0] - bl[0][0]) * f, bl[0][1] + (bl[1][1] - bl[0][1]) * f];
  const flightOf = (a, b) => clamp(Math.hypot((b[0] - a[0]) * asp, b[1] - a[1]) / speed, MIN_FLIGHT_FR / fps, MAX_FLIGHT);
  const H = crop[3] - crop[1];
  // two shooters, one off each side; each keeps roughly the same height through the video
  const shooter = { [-1]: { y: crop[1] + H * (0.3 + r() * 0.2), last: -9 }, [1]: { y: crop[1] + H * (0.3 + r() * 0.2), last: -9 } };
  let lastSide = r() < 0.5 ? -1 : 1;
  // where the performer stands: between their two blades' hilts when both are seen near this moment, else mid-picture
  const bodyX = (t) => { const near = pic.blocks.filter((b) => Math.abs(b.t - t) < 1.5).map((b) => b.blade[0][0]); return near.length ? near.reduce((a, b) => a + b, 0) / near.length : (crop[0] + crop[2]) / 2; };
  const sideFor = (t, v, to) => {
    const vx = v[0] * asp, vy = v[1], sp = Math.hypot(vx, vy);
    // the blade guards the side of the performer it is on, so the bolt comes from that side; a blade in front of the
    // body goes by the way it is moving (it moves to meet the bolt), else the last shooter fires again
    const off = (to[0] - bodyX(t)) * asp;
    let side = Math.abs(off) > 0.05 ? Math.sign(off) : sp > 0.3 && Math.abs(vx) > 0.35 * sp ? Math.sign(vx) : lastSide;
    // an impact right at one edge leaves no room for a bolt from that side
    const room = (sd) => (sd < 0 ? to[0] - crop[0] : crop[2] - to[0]) * asp;
    if (room(side) < 0.02 && room(-side) > room(side)) side = -side;
    lastSide = side; shooter[side].last = t;
    return side;
  };
  // Where on the blade the bolt strikes, and from where. A bolt from a shooter at chest height off one side travels a
  // straight line; it meets the blade where that line crosses it. Each point along the blade (from just above the
  // hand to just short of the tip) is tried as the strike, with the shooter placed on the line through it, and scored:
  //  - the shot comes in close to level (shooters stand; a steep shot is rare), from about the shooter's own height;
  //  - the bolt crosses the blade, not grazes along it (at least ~25° between them);
  //  - the strike is in the blade's middle, where a block is made (not at the hand, not at the very tip);
  //  - on the frames before the impact the bolt has not already gone through where the blade was (a swinging blade
  //    sweeps across the bolt's path; the bolt must still be on the shooter's side of it);
  //  - the bolt does not pass the performer's body on its way in.
  // The blade is the sharp, full-resolution one at the impact frame when the tracker's reading could be confirmed.
  const aim = (b, side) => {
    const bl = b.blade, fr = b.at?.frames || [], shY = shooter[side].y, edgeX = side < 0 ? crop[0] : crop[2];
    const ang = (u) => Math.atan2(u[1], u[0] * asp);
    const bladeA = ang([bl[1][0] - bl[0][0], bl[1][1] - bl[0][1]]);
    const sideOf = (seg, p) => Math.sign((seg[1][0] - seg[0][0]) * asp * (p[1] - seg[0][1]) - (seg[1][1] - seg[0][1]) * (p[0] - seg[0][0]) * asp);
    const bx = bodyX(b.t);
    // what the shooter is aiming at: the performer, from the head down to the belt (hands sit about chest height)
    const hands = pic.blocks.filter((q) => Math.abs(q.t - b.t) < 1.5).map((q) => q.blade[0][1]), hy = hands.length ? hands.reduce((p, q) => p + q, 0) / hands.length : crop[1] + H * 0.5;
    const head = hy - 0.2 * H, belt = hy + 0.08 * H;
    let best = null;
    for (let fz = 0.3; fz <= 0.901; fz += 0.05) {
      const to = on(bl, fz);
      const dx = Math.abs(edgeX - to[0]) * asp;
      if (dx < 0.01) continue;
      // the shooter's line through this point: as level as the shooter's height allows, never steeper than ~25°
      // the shooter fires at the performer's chest (a little wobble per shot): the line from the chest back through
      // this point on the blade leads to where the shooter stands; never steeper than ~25°
      const aimY = hy - 0.08 * H + (r() - 0.5) * 0.06 * H, ddx = (to[0] - bx) * asp;
      const want = Math.abs(ddx) > 0.02 ? to[1] + ((to[1] - aimY) / ddx) * (edgeX - to[0]) * asp : shY;
      const y = to[1] + clamp(want - to[1], -0.45 * dx, 0.45 * dx), from = [edgeX, clamp(y, crop[1], crop[3])];
      const dir = [(to[0] - from[0]) * asp, to[1] - from[1]], dl = Math.hypot(...dir) || 1;
      const slope = Math.abs(Math.atan2(dir[1], Math.abs(dir[0]))) * 180 / Math.PI;
      let cross = Math.abs(Math.atan2(Math.sin(ang([dir[0] / asp, dir[1]]) - bladeA), Math.cos(ang([dir[0] / asp, dir[1]]) - bladeA))) * 180 / Math.PI;
      if (cross > 90) cross = 180 - cross;
      // carried on past the blade, the bolt would have hit the performer: that is what makes a block
      const yBody = to[1] + (dir[1] / (dir[0] || 1e-6)) * (bx - to[0]) * asp, miss = Math.max(0, head - yBody, yBody - belt);
      let cost = slope / 35 + Math.abs(fz - 0.6) + Math.abs(y - shY) / Math.max(0.05, H) * 0.5 + (cross < 25 ? (25 - cross) / 8 : 0) + miss / (0.05 * H);
      // the frames before: where was the bolt, and which side of the blade (as it was then) was it on?
      const fromSide = sideOf(bl, from);
      for (let j = 1; j <= 2; j++) {
        const seg = fr[2 - j]; if (!seg) continue;
        const back = (speed * j) / fps, p = [to[0] - (dir[0] / dl) * back / asp, to[1] - (dir[1] / dl) * back];
        if (sideOf(seg, p) !== 0 && sideOf(seg, p) !== fromSide) cost += 3;   // it would have hit the blade already
      }
      // the body: the bolt's path must not cross the performer's column before it reaches the blade
      const bodyHalf = 0.06 / asp;
      if ((from[0] - bx) * (to[0] - bx) < 0 && Math.abs(to[0] - bx) > bodyHalf * 0.5) {
        const yAt = from[1] + (to[1] - from[1]) * ((bx - from[0]) / ((to[0] - from[0]) || 1e-6));
        if (yAt > crop[1] + 0.25 * H) cost += 4;
      }
      if (!best || cost < best.cost) best = { cost, to: to.map(r3), from: from.map(r3), fz };
    }
    return best;
  };
  const deflectOff = (b, src, score, heardAt) => {
    const mid = on(b.blade, 0.6);
    let side = sideFor(b.t, b.vBefore, mid);
    let pick = aim(b, side);
    // the other shooter, when this side has no clean line to the blade
    const alt = aim(b, -side);
    if (alt && (!pick || alt.cost + 0.8 < pick.cost)) { pick = alt; side = -side; lastSide = side; }
    if (!pick) return null;
    shooter[side].y = clamp(shooter[side].y + (r() - 0.5) * 0.06 * H, crop[1] + H * 0.15, crop[1] + H * 0.7);
    const to = pick.to;
    let from = pick.from;
    // a blade close to the edge: the bolt starts out beyond it, so it still enters at full speed (never a slow crawl)
    const L = Math.hypot((from[0] - to[0]) * asp, from[1] - to[1]), need = (speed * MIN_FLIGHT_FR) / fps;
    if (L < need) { const d = L > 1e-3 ? [((from[0] - to[0]) * asp) / L, (from[1] - to[1]) / L] : [side, 0]; from = [r3(to[0] + (d[0] * need) / asp), r3(to[1] + d[1] * need)]; }
    // the strike lands exactly on the impact frame, and the bolt appears on a frame of its own
    const fr = Math.max(MIN_FLIGHT_FR, Math.round(flightOf(from, to) * fps)), tm = Math.round(b.t * fps) / fps;
    const dur = Math.min(fr / fps, tm);
    const what = `the blade ${TRIGGER[b.kind] || 'stops'}`;
    return { t: r3(tm - dur), dur: r3(dur), kind: 'deflect', look, from, to, via: null, blade: b.blade, swing: b.swing, trigger: b.kind, hitAt: r3(pick.fz), sharp: !!b.sharp,
      score: Math.max(0, score - (pick.cost > 2.5 ? 0.15 : 0)), src, timed: true,
      note: `${heardAt != null ? `Heard at ${heardAt.toFixed(2)} s, then ${what}` : what[0].toUpperCase() + what.slice(1)} at ${b.t.toFixed(2)} s; strikes ${Math.round(pick.fz * 100)}% up the blade${b.sharp ? '' : ' (blade not confirmed sharp)'}.` };
  };
  const cues = [], used = new Set();
  // blade moments: the light-ups first, then stops and snaps, then fast swings (each must keep its distance)
  const motion = st.shots !== 'sound';
  if (motion) {
    const bar = st.shots === 'mix' ? 0.55 : 0.4, rank = { ignite: 3, flash: 3, stop: 2, snap: 2, swing: 1 };
    const pool = (st.shots === 'flash' ? pic.blocks.filter((b) => b.kind === 'flash') : pic.blocks).filter((b) => !b.merged);
    const order = pool.filter((b) => b.kind === 'ignite' || b.kind === 'flash' || b.score >= bar).sort((a, b) => rank[b.kind] - rank[a.kind] || b.score - a.score);
    // what your past edits say about each kind of moment
    const weight = Object.fromEntries(Object.keys(rank).map((k) => [k, tasteWeight(k)]));
    for (let i = order.length - 1; i >= 0; i--) { const w = weight[order[i].kind] ?? 1; if (w === 0 && order[i].kind !== 'flash') order.splice(i, 1); else order[i] = { ...order[i], score: Math.min(1, order[i].score * w) }; }
    order.sort((a, b) => rank[b.kind] * (weight[b.kind] ?? 1) - rank[a.kind] * (weight[a.kind] ?? 1) || b.score - a.score);
    const taken = [];
    for (const b of order) {
      const gap = b.kind === 'swing' ? Math.max(0.45, minGap) : minGap;
      if (taken.some((x) => Math.abs(x.t - b.t) < (x.kind === 'swing' || b.kind === 'swing' ? gap : minGap))) continue;
      taken.push(b);
    }
    taken.sort((a, b) => a.t - b.t);
    // a heard shot just before a blade moment confirms it
    for (const b of taken) {
      const a = heard.find((h) => !used.has(h) && h.t > b.t - 0.6 && h.t < b.t - 0.03);
      if (a) used.add(a);
      const c = deflectOff(b, a ? 'audio' : 'motion', Math.min(1, b.score + (a ? 0.1 : 0)), a?.t); if (c) cues.push(c);
    }
  }
  // heard shots with no blade moment: a bolt across the picture (only when sound is a source)
  if (st.shots === 'sound' || st.shots === 'mix') {
    for (const a of heard) {
      if (used.has(a)) continue;
      if (!motion) {
        const b = pic.blocks.find((x) => !used.has(x) && x.t > a.t + 0.03 && x.t < a.t + 0.6);
        const c = b && deflectOff(b, 'audio', Math.min(1, Math.max(a.score, b.score) + 0.15), a.t);
        if (c) { used.add(b); used.add(a); cues.push(c); continue; }
      }
      if (cues.some((c) => Math.abs(times(c).m - a.t) < minGap)) continue;
      const flash = pic.flashes.some((f) => Math.abs(f.t - a.t) < 0.15);
      const side = r() < 0.5 ? -1 : 1, y0 = shooter[side].y, y1 = clamp(y0 + (r() - 0.5) * 0.15 * H, crop[1], crop[3]);
      const from = [side < 0 ? crop[0] : crop[2], r3(y0)], to = [side < 0 ? crop[2] : crop[0], r3(y1)];
      cues.push({ t: a.t, dur: r3(clamp(Math.hypot((to[0] - from[0]) * asp, to[1] - from[1]) / speed, MIN_FLIGHT_FR / fps, 0.4)), kind: 'shot', look, from, to, via: null,
        score: Math.min(1, a.score + (flash ? 0.2 : 0)), src: 'audio', note: 'Heard' + (flash ? ' and seen as a flash.' : '.') });
    }
  }
  // keep the rhythm: two shots closer than the reference allows → keep the surer one
  cues.sort((a, b) => a.t - b.t);
  const out = [];
  for (const c of cues) { const p = out.at(-1); if (p && times(c).m - times(p).m < minGap) { if (c.score > p.score) out[out.length - 1] = c; } else out.push(c); }
  // nobody shoots at a performer whose blades are off: every impact lands while a blade is lit
  const spans = pic.motion?.spans || [];
  const lit = (t) => !spans.length || spans.some(([a, b]) => t >= a - 0.05 && t <= b - 0.1);
  for (let i = out.length - 1; i >= 0; i--) if (!lit(times(out[i]).m)) out.splice(i, 1);
  const top = out.length > 60 ? new Set([...out].sort((a, b) => b.score - a.score).slice(0, 60)) : null;
  return out.filter((c) => !top || top.has(c)).map((c, i) => ({ id: i + 1, skip: false, confidence: c.score, ...c }));
}

async function planWithClaude(run, cad, { extra = '', cues } = {}) {
  const st = run.settings, kept = cues || run.cues;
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
      notes: `${extra ? extra + ' ' : 'Auto mode: no editor has looked at this yet. '}Drop anything that is not a real shot or block. ${st.look === 'auto' ? 'Pick the colours.' : `Use ${st.look} for every bolt.`} ${tasteText()}` });
    if (plan.summary) run.summary = (run.summary ? run.summary + ' ' : '') + plan.summary;
    for (const d of plan.cues || []) {
      const c = run.cues.find((x) => x.id === d.id); if (!c) continue;
      c.skip = !d.keep || d.kind === 'hit'; c.confidence = r3(d.confidence); c.note = d.note || c.note;
      if (d.kind === 'hit') { c.note = 'Dropped: it would hit the performer.'; continue; }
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
/** Does this cue's ricochet pass through the performer (a column around their hilts, from the head down)? Behind them is fine. */
function throughBody(run, c) {
  if (!c.via || !c.to || (c.via3 && c.via3[2] < -0.05)) return false;
  const tm = times(c).m, near = run.cues.filter((q) => !q.skip && q.blade && Math.abs(times(q).m - tm) < 1.5).map((q) => q.blade[0][0]);
  if (!near.length) return false;
  const cp = run.crop || [0, 0, 1, 1], asp = run.comp.width / run.comp.height, H = cp[3] - cp[1];
  const bx = near.reduce((a, b) => a + b, 0) / near.length, half = 0.06 / asp, y0 = cp[1] + 0.25 * H, y1 = cp[3] - 0.05 * H;
  for (let k = 1; k <= 20; k++) {
    const f = k / 20, x = c.to[0] + (c.via[0] - c.to[0]) * f, y = c.to[1] + (c.via[1] - c.to[1]) * f;
    if (Math.abs(x - bx) < half && y > y0 && y < y1) return true;
  }
  return false;
}
function physics(run, cad, P, only = null) {
  const st = run.settings, r = rng(run.id + 'd'), ph = cad?.stats?.physics;
  const toCam = ph?.toCamera ?? 0.2, behind = ph?.behind ?? 0.25;
  for (const c of run.cues) {
    if (c.skip || c.kind !== 'deflect') continue;
    if (only && !only.has(c)) continue;                     // a revision re-aims only the shots it changed
    if (!c.blade) { if (!c.via) c.via = [c.to[0] > 0.5 ? 0 : 1, 0.1]; continue; }
    const x = r();
    c.d3 = { ...D3_DEFAULT };
    if (st.depth) c.d3.face = Math.round(x < toCam ? 50 + r() * 25 : x < toCam + behind ? -(50 + r() * 25) : (r() - 0.5) * 30);
    if (!P.bounce(c)) c.via = [c.to[0] > 0.5 ? 0 : 1, 0.1];
    // a ricochet in the picture plane that cuts through the performer would kill them: send it at the camera
    // instead (or, failing that, behind them, where the cut-out hides it), else bat it the other way
    if (throughBody(run, c)) {
      for (const face of [65, -65]) { if (!st.depth) break; c.d3.face = face; if (P.bounce(c) && !throughBody(run, c)) break; }
      if (throughBody(run, c)) { c.d3.face = 0; P.bounce(c); if (throughBody(run, c) && c.via) c.via = [r3(clamp(2 * c.to[0] - c.via[0], 0, 1)), c.via[1]]; }
    }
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

// ------------------------------------------------------------------------------------- learning from your edits
// Every time you send shots back from the editor (a checkpoint or the final), each shot Auto made is marked kept or
// deleted, with what kind of moment it came from and how it was aimed. taste.json (in the Auto folder) keeps them all,
// across videos. The next runs use it: a kind of moment you mostly delete counts for less (and, deleted often
// enough, is left out), one you keep counts for more; Claude is told the same in words.
const tasteFile = () => path.join(autoDir(), 'taste.json');
function readTaste() { try { return JSON.parse(fs.readFileSync(tasteFile(), 'utf8')); } catch { return { shots: {} }; } }
/** The traits of a shot that a keep or delete says something about. */
function cueSig(c) {
  const T = times(c), long = c.from && c.to ? Math.abs(c.from[0] - c.to[0]) > 0.6 : false;
  return { id: c.id, skip: !!c.skip, trigger: c.blade ? c.trigger || 'stop' : c.src === 'audio' ? 'heard' : 'manual', sharp: !!c.sharp, long, m: r3(T.m), via3: c.via3 ? (c.via3[2] > 0.05 ? 'camera' : c.via3[2] < -0.05 ? 'behind' : 'flat') : 'flat' };
}
function learn(run, cues) {
  // a run made before this was learned from: the shots it holds now are still Auto's own
  if (!run.autoCues?.length) run.autoCues = (run.cues || []).map(cueSig);
  if (!run.autoCues.length) return null;
  const now = new Map(cues.map((c) => [c.id, c])), taste = readTaste();
  let kept = 0, gone = 0;
  for (const a of run.autoCues) {
    if (a.skip) continue;                                        // Claude dropped it; you never saw it
    const c = now.get(a.id), keep = !!c && !c.skip;
    taste.shots[`${run.id}#${a.id}`] = { ...a, keep, video: path.basename(run.video), at: Date.now() };
    keep ? kept++ : gone++;
  }
  fs.mkdirSync(autoDir(), { recursive: true });
  fs.writeFileSync(tasteFile(), JSON.stringify(taste));
  log(run, `learned from your edit: ${kept} kept, ${gone} deleted`);
  return { kept, gone };
}
/** Keep rates by trait, smoothed (a trait seen a few times says little). */
export function tasteStats() {
  const all = Object.values(readTaste().shots), out = {};
  const add = (k, keep) => { out[k] ||= { n: 0, kept: 0 }; out[k].n++; if (keep) out[k].kept++; };
  for (const s of all) { add('trigger:' + s.trigger, s.keep); add('long:' + s.long, s.keep); add('sharp:' + s.sharp, s.keep); add('via3:' + s.via3, s.keep); }
  for (const v of Object.values(out)) v.rate = (v.kept + 1) / (v.n + 2);
  return { total: all.length, by: out };
}
/** How much a moment of this kind should count, from your edits: 1 is neutral; 0 means leave it out. */
function tasteWeight(kind) {
  const t = tasteStats().by['trigger:' + kind];
  if (!t || t.n < 4) return 1;
  if (t.n >= 8 && t.rate < 0.2) return 0;
  return clamp(0.4 + t.rate * 1.2, 0.5, 1.6);
}
function tasteText() {
  const { total, by } = tasteStats();
  if (total < 5) return '';
  const words = { ignite: 'light-ups', flash: 'blade flashes', stop: 'dead stops', snap: 'snap-backs', swing: 'fast swings', heard: 'heard shots' };
  const parts = Object.entries(by).filter(([k, v]) => k.startsWith('trigger:') && v.n >= 3 && words[k.slice(8)]).map(([k, v]) => `${v.kept} of ${v.n} ${words[k.slice(8)]}`);
  const lg = by['long:true'];
  return `From this performer's own edits so far, they kept ${parts.join(', ')}${lg && lg.n >= 3 ? `, and ${lg.kept} of ${lg.n} shots that cross most of the frame (they like those used sparingly)` : ''}. Lean the same way.`;
}

// ---------------------------------------------------------------------------------------------------- checkpoints
// A checkpoint is a version of a run you can come back to: its shots (and cut-out, camera, crop) plus the draft
// that shows them, kept in the run's checkpoints folder. Saving one from the editor sends your shots, which are
// drafted again (no new analysis, no re-aiming: what you set is what renders); restoring one makes it the
// current version again.
const ckDir = (run) => path.join(autoDir(), run.id, 'checkpoints');
async function snapshot(run, name) {
  const cid = Date.now().toString(36);
  await fsp.mkdir(ckDir(run), { recursive: true });
  const cp = { cid, name: name || `Checkpoint ${(run.checkpoints?.length || 0) + 1}`, at: new Date().toISOString(), shots: run.cues.filter((c) => !c.skip).length,
    cues: run.cues, subject: run.subject || [], cam: run.cam || null, crop: run.crop, draft: null, picture: null };
  await fsp.writeFile(path.join(ckDir(run), cid + '.json'), JSON.stringify(cp));
  run.checkpoints = [...(run.checkpoints || []), { cid, name: cp.name, at: cp.at, shots: cp.shots, draft: null }];
  return cp;
}
/** The current draft (and its picture) copied into a checkpoint. */
async function keepDraft(run, cid) {
  const m = run.checkpoints?.find((x) => x.cid === cid);
  if (!m || !run.draft || !fs.existsSync(run.draft)) return;
  const d = path.join(ckDir(run), cid + '.mp4'); await fsp.copyFile(run.draft, d); m.draft = d;
  if (run.pictures?.draft && fs.existsSync(run.pictures.draft)) { const p = path.join(ckDir(run), cid + '.picture.mp4'); await fsp.copyFile(run.pictures.draft, p); m.picture = p; }
  save(run);
}
/** Your shots, drafted as they are. */
async function redraft(run) {
  stage(run, 'building', 'building your version');
  await build(run);
  await draft(run);
  if (run.pendingCheckpoint) { await keepDraft(run, run.pendingCheckpoint); run.pendingCheckpoint = null; }
  run.status = 'review'; run.stage = 'waiting for you';
  run.why = 'Your version is drafted and saved as a checkpoint. Keep editing, comment, or approve for the final render.';
  log(run, run.why); save(run);
  tell(run, 'Your version is drafted', run.why);
}
/** Claude goes over the shots again with your comments in mind, then it is aimed, built and drafted. */
async function revise(run) {
  const cad = await cadenceProfile(run.settings.cadence), P = physicsFor(run, cad);
  const open = (run.comments || []).filter((c) => !c.used);
  if (!open.length || !claudeReady()) { run.status = 'review'; run.stage = 'waiting for you'; run.why = open.length ? 'Claude is not set up, so comments cannot be applied.' : 'No new comments to apply.'; save(run); return; }
  stage(run, 'planning', 'Claude is reading your comments');
  const extra = `The performer watched the draft and wrote: ${open.map((c) => '"' + c.text.replace(/"/g, "'") + '"').join(' ')}. Apply that to the shots it is about (keep, drop, re-aim, recolour) and leave every other shot exactly as it is: same keep, kind, colour and points. `;
  const kept = run.cues.filter((c) => !c.skip);
  // Every shot stays exactly as it is unless the comments are about it. Shots named by number ("cue 11", "#11",
  // "11") are the only ones that may change; with no numbers named, only what Claude actually changed moves, and
  // only those are re-aimed.
  const before = new Map(run.cues.map((c) => [c, JSON.stringify(c)]));
  const text = open.map((c) => c.text).join(' ');
  const named = new Set([...text.matchAll(/(?:cue|queue|shot|point|#)?s*#?(d{1,3})/gi)].map((m) => Number(m[1])).filter((n) => run.cues.some((c) => c.id === n)));
  await planWithClaude(run, cad, { extra, cues: named.size ? kept.filter((c) => named.has(c.id)) : kept });
  const only = new Set();
  for (const c of run.cues) {
    const was = before.get(c);
    if (was === undefined || was === JSON.stringify(c)) continue;
    if (named.size && !named.has(c.id)) { for (const k of Object.keys(c)) delete c[k]; Object.assign(c, JSON.parse(was)); continue; }   // not asked about: put back
    only.add(c);
  }
  for (const c of named) { const q = run.cues.find((x) => x.id === c); if (q) only.add(q); }
  log(run, `revision: ${only.size ? `shot${only.size === 1 ? '' : 's'} ${[...only].map((c) => c.id).join(', ')} changed` : 'no shot changed'}; every other shot left as it was`);
  for (const c of open) c.used = new Date().toISOString();
  return afterPlan(run, cad, P, only);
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
/** The two effect stems for this run (blasters, saber sounds) in its folder. */
function stems(run) {
  const dir = path.join(autoDir(), run.id), pal = palette();
  const out = writeStems(dir, run.comp.duration, sfxEvents(run), run.motion, pal, { seed: run.id.length * 977 });
  const c = out.counts;
  log(run, `sound: ${c.blasters} blaster${c.blasters === 1 ? '' : 's'} (${pal.blaster.length ? 'your recordings' : 'synthesized'})${out.saber ? `, saber font ${pal.font}: ${c.ignitions} ignition, ${c.swings} swings, ${c.clashes} clashes, ${c.retractions} retraction` : ', no saber sounds (import a font on the Auto tab)'}`);
  run.stems = { blasters: out.blasters, saber: out.saber }; save(run);
  return run.stems;
}
/**
 * The picture with the chosen sounds: original (the clip's own audio), blasters, saber. picture is a render whose
 * audio is the clip's own; out gets the mix (video copied, not re-encoded).
 */
async function mixInto(picture, out, run, mix) {
  const ins = ['-i', picture], parts = [];
  // the clip's own audio comes from the original video (a render may not carry it)
  const has = await A.probe(run.video).then((i) => i.audio).catch(() => false);
  if (mix.original && has) { ins.push('-i', run.video); parts.push('[1:a]'); }
  for (const k of ['blasters', 'saber']) if (mix[k] && run.stems?.[k] && fs.existsSync(run.stems[k])) { ins.push('-i', run.stems[k]); parts.push(`[${ins.length / 2 - 1}:a]`); }
  const tmp = out.replace(/(\.[^.]+)$/, '.mix$1');
  if (!parts.length) await ff([...ins, '-map', '0:v', '-c:v', 'copy', '-an', tmp]);
  else if (parts.length === 1) await ff([...ins, '-map', '0:v', '-map', parts[0].slice(1, -1), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(run.comp.duration), tmp]);
  else await ff([...ins, '-filter_complex', `${parts.join('')}amix=inputs=${parts.length}:normalize=0:duration=longest,atrim=0:${run.comp.duration}[a]`, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', tmp]);
  await fsp.rename(tmp, out);
}
const mixName = (m) => [m.original && 'original', m.blasters && 'blasters', m.saber && 'saber'].filter(Boolean).join(' + ') || 'silent';
/** The run's sound: stems made, the render kept as <name>.picture.mp4 (its own audio only), then mixed as set. */
async function withSound(run, movie) {
  stems(run);
  const picture = movie.replace(/(\.[^.]+)$/, '.picture$1');
  await fsp.rename(movie, picture);
  const mix = run.settings.audio || AUTO_DEFAULTS.audio;
  await mixInto(picture, movie, run, mix);
  log(run, `sound mixed: ${mixName(mix)}`);
  return picture;
}
/**
 * Every draft gets a file name of its own (draft-<stamp>.mp4). The page plays the current draft while you edit, and
 * Windows will not let a file that is open be renamed or overwritten, so a new draft never writes over the old one;
 * older drafts are cleared out afterwards, skipping any still open.
 */
const newDraftPath = (run, suffix = '') => path.join(autoDir(), run.id, `draft-${Date.now().toString(36)}${suffix}.mp4`);
async function clearOldDrafts(run) {
  const dir = path.join(autoDir(), run.id), keep = new Set([run.draft, run.pictures?.draft].filter(Boolean).map((p) => path.resolve(p)));
  for (const n of await fsp.readdir(dir).catch(() => [])) {
    if (!/^draft.*.mp4$/i.test(n) || keep.has(path.resolve(dir, n))) continue;
    await fsp.unlink(path.join(dir, n)).catch(() => {});   // still open in the page: it goes next time
  }
}
async function draft(run) {
  stage(run, 'drafting', 'rendering a half-size draft');
  const out = newDraftPath(run);
  await ec.renderMovie(jobOf(run), { project: run.project, out, format: 'h264', resolution: 'half' });
  run.pictures = { ...(run.pictures || {}), draft: run.settings.outputs.sound ? await withSound(run, out) : out };
  run.draft = out; run.draftRev = (save(run), run.rev); save(run);
  await clearOldDrafts(run);
}
async function finish(run) {
  const st = run.settings, o = st.outputs;
  if (run.rebuild || !run.project || !fs.existsSync(run.project)) { await build(run); run.rebuild = false; }
  stage(run, 'rendering', 'rendering the final video');
  const movie = run.project.replace(/\.ecproj$/i, '.mp4');
  await ec.renderMovie(jobOf(run), { project: run.project, out: movie, format: 'h264', resolution: 'full' });
  stage(run, 'finishing', 'finishing');
  run.pictures = { ...(run.pictures || {}), final: o.sound ? await withSound(run, movie) : movie };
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
  tell(run, 'Saber edit finished', `${outputs.length} file${outputs.length === 1 ? '' : 's'} ready${o.mp4 ? ', saved next to the original' : ''}.`);
}
/** A Windows notification about a run (if notifications are on). */
function tell(run, title, body) {
  if (!settings().notify) return;
  const name = path.basename(run.video).replace(/\.[^.]+$/, '');
  desk.notify(`${title}: ${name}`, body || '', desk.kaleidoUrl()).catch(() => {});
}

// ------------------------------------------------------------------------------------------------- the inbox
const seen = new Map();          // path → "size:mtime" (or 'output' for files this made)
const sizes = new Map();
let watchTimer = null, polling = false;
const seenFile = () => path.join(autoDir(), 'seen.json');
function loadSeen() { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(seenFile(), 'utf8')))) seen.set(k, v); } catch { /* none */ } }
function saveSeen() { try { fs.mkdirSync(autoDir(), { recursive: true }); fs.writeFileSync(seenFile(), JSON.stringify(Object.fromEntries(seen))); } catch { /* best effort */ } }
// Pixel, Samsung and most Android cameras name videos like PXL_20261208_101500123.mp4, VID_20261208_101500.mp4 or
// 20261208_101500.mp4; iPhones IMG_1234.MOV (IMG_E1234.MOV once edited in Photos)
const CAMERA = /^(PXL_|VID[_-]|MVIMG_|\d{8}_\d{6}|IMG_E?\d{4})/i;
/** The folders being watched: the inbox (every video) and, for the phone, where Quick Share saves (camera videos only). */
function watchedFolders(st = settings()) {
  const out = [];
  if (st.watch) out.push({ dir: st.inbox, cameraOnly: false, source: 'inbox' });
  if (st.phone.on) {
    const have = (d) => out.some((f) => path.resolve(f.dir).toLowerCase() === path.resolve(d).toLowerCase());
    for (const d of phoneFolders(st)) if (!have(d)) out.push({ dir: d, cameraOnly: st.phone.cameraOnly, source: 'phone' });
  }
  return out;
}
/** Where the phones' videos land: Quick Share's folder and (if it differs) LocalSend's. */
function phoneFolders(st = settings()) {
  const dirs = [];
  const add = (d) => { if (d && !dirs.some((x) => path.resolve(x).toLowerCase() === path.resolve(d).toLowerCase())) dirs.push(d); };
  add(st.phone.dir);
  if (st.phone.localsend) add(desk.localSend().dir);
  return dirs;
}
function startWatcher() {
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  const folders = watchedFolders();
  if (!folders.length) return;
  if (!seen.size) loadSeen();
  for (const f of folders) if (f.source === 'inbox') { try { fs.mkdirSync(f.dir, { recursive: true }); } catch { /* reported by the poll */ } }
  const poll = async () => {
    if (polling) return; polling = true;
    try { for (const f of folders) await pollFolder(f); } finally { polling = false; }
  };
  const pollFolder = async (f) => {
    {
      let names = [];
      try { names = fs.readdirSync(f.dir); } catch { return; }
      // the first look at a folder only notes what is already there: just new arrivals are processed
      const primeKey = 'primed:' + path.resolve(f.dir).toLowerCase(), initial = !seen.has(primeKey);
      for (const n of names) {
        const full = path.join(f.dir, n), key = path.resolve(full).toLowerCase();
        if (!VIDEO_EXTS.has(path.extname(n).toLowerCase()) || / saber( 9x16)?(\.sfx)?\.[^.]+$/i.test(n)) continue;
        if (f.cameraOnly && !CAMERA.test(n)) continue;
        if (play.isCopy(n) || /\.part\.mp4$/i.test(n)) continue;          // Kaleido's own playable copies
        let s; try { s = fs.statSync(full); } catch { continue; }
        if (!s.isFile() || s.size === 0) continue;
        const sig = `${s.size}:${Math.round(s.mtimeMs)}`;
        if (seen.get(key) === sig || seen.get(key) === 'output') continue;
        if (initial) { seen.set(key, sig); continue; }
        // still arriving? wait until it has not changed for 10 s, and until it opens as a whole video (a half-sent MP4 does not)
        if (sizes.get(key) !== sig) { sizes.set(key, sig); continue; }
        if (Date.now() - s.mtimeMs < 10000) continue;
        if (!(await A.probe(full).then((i) => i.duration > 0).catch(() => false))) continue;
        seen.set(key, sig); sizes.delete(key); saveSeen();
        // one run per file: a file that changes again while its run waits or works is not queued twice
        const same = path.resolve(full).toLowerCase();
        if ([...runs.values()].some((r) => path.resolve(r.video).toLowerCase() === same && ACTIVE.includes(r.status))) continue;
        newRun(full, f.source);
        if (f.source === 'phone' && settings().phone.playable) play.enqueue(full).catch(() => {});
      }
      if (initial) { seen.set(primeKey, new Date().toISOString()); saveSeen(); }
    }
  };
  poll();
  watchTimer = setInterval(poll, 4000);
}

// ------------------------------------------------------------------------------------------------- HTTP
async function phoneVideos(st = settings()) {
  const all = [];
  for (const d of phoneFolders(st)) all.push(...await play.listFolder(d, { cameraOnly: st.phone.cameraOnly, camera: CAMERA }));
  return all.sort((x, y) => y.name.localeCompare(x.name));
}

export const autoRoutes = [
  // The editor's working copy of a run's shots, saved as you edit (no draft, no learning: a checkpoint does those).
  // base: the revision the editor started from; when the run moved on meanwhile (another tab, a restore), the
  // edit is refused with the current revision so the editor can catch up instead of overwriting it.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/cues$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status) && r.status !== 'queued') { json(res, 409, { error: 'Auto is working on this video; your edit waits', rev: r.rev || 0, busy: true }); return; }
    const b = await readJson(req);
    if (!Array.isArray(b.cues)) { json(res, 400, { error: 'no cues' }); return; }
    if (b.base != null && b.base !== (r.rev || 0)) { json(res, 409, { error: 'changed elsewhere', rev: r.rev || 0 }); return; }
    r.cues = b.cues; if (Array.isArray(b.subject)) r.subject = b.subject; if (Number(b.cam) > 0) r.cam = Number(b.cam);
    if (Array.isArray(b.crop) && b.crop.length === 4) r.crop = b.crop;
    r.rebuild = true; save(r);
    json(res, 200, { rev: r.rev, draftRev: r.draftRev ?? null });
  }],
  ['GET', /^\/api\/saber\/auto\/taste$/, async (req, res) => json(res, 200, tasteStats())],
  // ---- the sound library (sounds.js): your blaster recordings and saber fonts, cut into single sounds
  ['GET', /^\/api\/saber\/sounds$/, async (req, res) => {
    const lib = library();
    json(res, 200, { dir: soundsDir(), kinds: KINDS, font: lib.font || lib.fonts[0]?.id || null, fonts: lib.fonts, clips: lib.clips });
  }],
  ['POST', /^\/api\/saber\/sounds\/import$/, async (req, res) => {
    const b = await readJson(req), file = typeof b.file === 'string' ? b.file.replace(/^"|"$/g, '') : '';
    if (!file || !fs.existsSync(file)) { json(res, 400, { error: 'no such file on this PC' }); return; }
    if (!/\.(wav|mp3|m4a|aac|flac|ogg|opus|mp4|mov|mkv|webm)$/i.test(file)) { json(res, 400, { error: 'not a sound or video file' }); return; }
    try { json(res, 200, await importSounds(path.resolve(file), ['blaster', 'saber'].includes(b.kind) ? b.kind : 'auto')); } catch (e) { json(res, 500, { error: e.message }); }
  }],
  ['POST', /^\/api\/saber\/sounds\/clip$/, async (req, res) => { const b = await readJson(req), c = updateClip(String(b.id || ''), b); c ? json(res, 200, c) : json(res, 404, { error: 'no such sound' }); }],
  ['POST', /^\/api\/saber\/sounds\/font$/, async (req, res) => { const b = await readJson(req); setFont(String(b.font || '')); json(res, 200, { font: b.font }); }],
  ['POST', /^\/api\/saber\/sounds\/remove$/, async (req, res) => { const b = await readJson(req); await removeSource(String(b.source || '')); json(res, 200, { ok: true }); }],
  ['GET', /^\/api\/saber\/sounds\/play$/, async (req, res) => {
    const id = new URL(req.url, 'http://x').searchParams.get('id') || '', c = library().clips.find((x) => x.id === id);
    const file = c && path.resolve(soundsDir(), c.file);
    if (!file || !file.startsWith(path.resolve(soundsDir())) || !fs.existsSync(file)) { json(res, 404, { error: 'no such sound' }); return; }
    streamFile(req, res, file, 'audio/wav');
  }],
  // what the phone → Kaleido setup needs to know
  ['GET', /^\/api\/saber\/auto\/phone$/, async (req, res) => {
    json(res, 200, { quickShare: await desk.quickShare(), quickShareUrl: desk.QUICK_SHARE_URL, localSend: desk.localSend(), localSendUrl: desk.LOCALSEND_URL, startup: desk.startsWithWindows(), downloads: desk.downloadsDir(), watching: watchedFolders().map((f) => f.dir) });
  }],
  // HEVC phone videos and their playable (H.264) copies
  ['GET', /^\/api\/saber\/auto\/playable$/, async (req, res) => {
    const st = settings();
    json(res, 200, { dirs: phoneFolders(st), videos: await phoneVideos(st) });
  }],
  ['POST', /^\/api\/saber\/auto\/playable$/, async (req, res) => {
    const b = await readJson(req), st = settings();
    const list = await phoneVideos(st);
    const pick = b.all ? list.filter((v) => !v.copy) : list.filter((v) => v.file === b.file);
    if (!pick.length) { json(res, 404, { error: b.all ? 'nothing left to convert' : 'not one of the phone videos' }); return; }
    if (b.reveal) { json(res, 200, { ok: desk.reveal(pick[0].copy || pick[0].file) }); return; }
    for (const v of pick) await play.enqueue(v.file);
    json(res, 200, { queued: pick.length });
  }],
  ['POST', /^\/api\/saber\/auto\/startup$/, async (req, res) => { const b = await readJson(req); json(res, 200, { startup: await desk.setStartWithWindows(!!b.on) }); }],
  ['POST', /^\/api\/saber\/auto\/notify-test$/, async (req, res) => json(res, 200, { ok: await desk.notify('Kaleido can reach you', 'This is how you will hear that a saber edit is ready.', desk.kaleidoUrl()) })],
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
      learn(r, body.cues);
      r.cues = body.cues; if (Array.isArray(body.subject)) r.subject = body.subject; if (Number(body.cam) > 0) r.cam = Number(body.cam);
      if (Array.isArray(body.crop) && body.crop.length === 4) r.crop = body.crop;
      r.rebuild = true;
    }
    if (!r.project || !fs.existsSync(r.project)) r.rebuild = true;
    r.status = 'queued'; r.stage = 'approved, waiting its turn'; r.next = 'final'; save(r);
    queue.push({ id, phase: 'final' }); pump();
    json(res, 200, summary(r));
  }],
  // Another copy with a different mix: { original, blasters, saber } on or off; from the final when there is one, else the
  // draft. Saved next to the original video (the final) or in the run (the draft), named after the mix. No new render.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/mix$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    const b = await readJson(req), mix = { original: !!b.original, blasters: !!b.blasters, saber: !!b.saber };
    const which = r.pictures?.final && fs.existsSync(r.pictures.final) && b.from !== 'draft' ? 'final' : 'draft', pic = r.pictures?.[which];
    if (!pic || !fs.existsSync(pic)) { json(res, 409, { error: 'make the draft again first (it was made before sound mixing)' }); return; }
    if ((mix.blasters || mix.saber) && !r.stems) stems(r);
    const base = path.basename(r.video).replace(/\.[^.]+$/, '');
    const out = which === 'final' ? path.join(path.dirname(r.video), `${base} saber (${mixName(mix)}).mp4`) : path.join(autoDir(), r.id, `draft (${mixName(mix)}).mp4`);
    try { await mixInto(pic, out, r, mix); } catch (e) { json(res, 500, { error: e.message }); return; }
    seen.set(path.resolve(out).toLowerCase(), 'output'); saveSeen();
    r.mixes = [...new Set([...(r.mixes || []), out])]; if (b.setDefault) r.settings.audio = mix; save(r);
    json(res, 200, { file: out, which, mix: mixName(mix) });
  }],
  // Save a checkpoint. With cues (from the editor), they become the run's shots, what you kept and deleted is learned,
  // and the draft is made again from them; without, the current version is saved as it is.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/checkpoint$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status)) { json(res, 409, { error: 'still working on it' }); return; }
    const b = await readJson(req), name = typeof b.name === 'string' ? b.name.slice(0, 80) : '';
    if (Array.isArray(b.cues)) {
      learn(r, b.cues);
      r.cues = b.cues; if (Array.isArray(b.subject)) r.subject = b.subject; if (Number(b.cam) > 0) r.cam = Number(b.cam);
      if (Array.isArray(b.crop) && b.crop.length === 4) r.crop = b.crop;
      r.stems = null;
      const cp = await snapshot(r, name);
      r.pendingCheckpoint = cp.cid; r.status = 'queued'; r.stage = 'drafting your version, waiting its turn'; r.next = 'redraft'; save(r);
      queue.push({ id, phase: 'redraft' }); pump();
      json(res, 200, { checkpoint: cp.cid, drafting: true, rev: r.rev }); return;
    }
    const cp = await snapshot(r, name); await keepDraft(r, cp.cid); save(r);
    json(res, 200, { checkpoint: cp.cid, drafting: false });
  }],
  // Back to a checkpoint: its shots and its draft become the current version.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/checkpoint\/([a-z0-9]+)\/restore$/, async (req, res, [id, cid]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status)) { json(res, 409, { error: 'still working on it' }); return; }
    let cp; try { cp = JSON.parse(fs.readFileSync(path.join(ckDir(r), cid + '.json'), 'utf8')); } catch { json(res, 404, { error: 'no such checkpoint' }); return; }
    r.cues = cp.cues; r.subject = cp.subject; if (cp.cam) r.cam = cp.cam; r.crop = cp.crop; r.rebuild = true; r.stems = null;
    const m = r.checkpoints?.find((x) => x.cid === cid);
    if (m?.draft && fs.existsSync(m.draft)) {
      const out = newDraftPath(r); await fsp.copyFile(m.draft, out); r.draft = out;
      if (m.picture && fs.existsSync(m.picture)) { const p = out.replace(/.mp4$/, '.picture.mp4'); await fsp.copyFile(m.picture, p); r.pictures = { ...(r.pictures || {}), draft: p }; }
      clearOldDrafts(r);
    }
    if (m?.draft) { save(r); r.draftRev = r.rev; }
    r.status = 'review'; r.stage = 'waiting for you'; r.why = `Back at "${m?.name || cid}".`; log(r, r.why); save(r);
    json(res, 200, summary(r));
  }],
  ['DELETE', /^\/api\/saber\/auto\/([a-z0-9]+)\/checkpoint\/([a-z0-9]+)$/, async (req, res, [id, cid]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    for (const ext of ['.json', '.mp4', '.picture.mp4']) await fsp.unlink(path.join(ckDir(r), cid + ext)).catch(() => {});
    r.checkpoints = (r.checkpoints || []).filter((x) => x.cid !== cid); save(r);
    json(res, 200, { ok: true });
  }],
  // Comments on a draft; "revise" has Claude apply the new ones.
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/comment$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    const b = await readJson(req), text = String(b.text || '').trim().slice(0, 2000);
    if (b.remove) r.comments = (r.comments || []).filter((c) => c.at !== b.remove);
    else if (text) r.comments = [...(r.comments || []), { at: new Date().toISOString(), text, draft: r.checkpoints?.at(-1)?.name || null }];
    save(r); json(res, 200, { comments: r.comments || [] });
  }],
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/revise$/, async (req, res, [id]) => {
    const r = runs.get(id); if (!r) { json(res, 404, { error: 'no such run' }); return; }
    if (ACTIVE.includes(r.status)) { json(res, 409, { error: 'still working on it' }); return; }
    if (!(r.comments || []).some((c) => !c.used)) { json(res, 400, { error: 'write a comment first' }); return; }
    if (!claudeReady()) { json(res, 400, { error: 'Claude is not set up (see Connect)' }); return; }
    if (r.cues?.length) await snapshot(r, 'Before the comments').then((cp) => keepDraft(r, cp.cid));
    r.status = 'queued'; r.stage = 'applying your comments, waiting its turn'; r.next = 'revise'; save(r);
    queue.push({ id, phase: 'revise' }); pump();
    json(res, 200, summary(r));
  }],
  ['GET', /^\/api\/saber\/auto\/taste$/, async (req, res) => json(res, 200, tasteStats())],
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
  // shows a run's output in Explorer (from there: right-click → Send with Quick Share, back to the phone)
  ['POST', /^\/api\/saber\/auto\/([a-z0-9]+)\/reveal$/, async (req, res, [id]) => {
    const r = runs.get(id), b = await readJson(req);
    const f = [...(r?.outputs || []).map((o) => o.file), ...(r?.mixes || [])].find((x) => x === b.file) || (b.file === r?.video ? r.video : null);
    if (!f) { json(res, 404, { error: 'not one of this run\'s files' }); return; }
    json(res, 200, { ok: desk.reveal(f) });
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
