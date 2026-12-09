// HTTP API for Saber Cut: videos on this PC, building and rendering EffectCraft projects from a cue sheet,
// the live control channel, and the Claude planner.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig, saveConfig } from '../config.js';
import { startJob } from '../jobs.js';
import { json, readJson, saveBody, streamFile, MEDIA_MIME } from '../http.js';
import { scanMedia, VIDEO_EXTS, idOf } from '../library.js';
import * as ec from './effectcraft.js';
import * as claude from './claude.js';
import { autoRoutes, initAuto } from './auto.js';
import { probe as probeVideo } from './analyse.js';

/** True when `ant auth login` has left a credentials profile on this machine (the SDK picks it up by itself). */
function antLoggedIn() {
  try {
    const dir = process.env.ANTHROPIC_CONFIG_DIR
      || (process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'Anthropic') : path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'anthropic'));
    return fs.readdirSync(path.join(dir, 'credentials')).some((f) => f.endsWith('.json'));
  } catch { return false; }
}

const safeName =(n) => path.basename(String(n || 'untitled')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');

// Two lists of videos:
//   - "mine": the videos chosen to work with in Saber Cut, remembered in data/config.json (saber.myVideos). This is
//     the list the page shows. A video joins it when it is added from the folders, dropped in, or built into a project.
//   - "folders": everything under the video folders, scanned only when the page asks to add one.
const known = new Map();   // id → entry, for every video either list has handed out (streaming looks ids up here)
let folderScan = null;

function entryFor(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  const ext = path.extname(file).toLowerCase();
  return { id: idOf(file), title: path.basename(file).replace(/\.[^.]+$/, ''), file, ext, size: st.size, mtime: st.mtime.toISOString(), folder: path.basename(path.dirname(file)) };
}
/** First run of the remembered list: the videos of existing projects and anything already dropped into footage/. */
function seedMine() {
  const cfg = loadConfig();
  const out = [];
  try {
    for (const n of fs.readdirSync(cfg.saber.workDir)) {
      if (!/\.cues\.json$/i.test(n)) continue;
      try { const d = JSON.parse(fs.readFileSync(path.join(cfg.saber.workDir, n), 'utf8')); if (d.video) out.push(d.video); } catch { /* skip */ }
    }
  } catch { /* no work folder yet */ }
  try {
    const dir = path.join(cfg.saber.workDir, 'footage');
    for (const n of fs.readdirSync(dir)) if (VIDEO_EXTS.has(path.extname(n).toLowerCase())) out.push(path.join(dir, n));
  } catch { /* none */ }
  return [...new Set(out.map((f) => path.resolve(f)))];
}
function myFiles() {
  const cfg = loadConfig();
  if (!Array.isArray(cfg.saber.myVideos)) saveConfig({ saber: { myVideos: seedMine() } });
  return loadConfig().saber.myVideos;
}
function myVideos() {
  const list = [];
  for (const f of myFiles()) { const e = entryFor(f); if (e) { known.set(e.id, e); list.push(e); } }
  return list;
}
function remember(file) {
  const abs = path.resolve(file);
  const cur = myFiles();
  if (cur.some((f) => f.toLowerCase() === abs.toLowerCase())) return;
  saveConfig({ saber: { myVideos: [abs, ...cur] } });
}
function forget(id) { saveConfig({ saber: { myVideos: myFiles().filter((f) => idOf(f) !== id) } }); }
async function folderVideos(rescan = false) {
  if (folderScan && !rescan) return folderScan;
  const cfg = loadConfig();
  const folders = [...new Set([path.join(cfg.saber.workDir, 'footage'), ...(cfg.saber.videoFolders || [])])].filter((f) => fs.existsSync(f));
  folderScan = await scanMedia(folders, VIDEO_EXTS, { depth: 4, limit: 4000 });
  for (const v of folderScan) known.set(v.id, v);
  return folderScan;
}
function videoById(id) {
  if (!known.has(id)) myVideos();
  return known.get(id) || null;
}
const pub = ({ id, title, ext, size, mtime, folder, file }) => ({ id, title, ext, size, mtime, folder, file });

/** Only files under the work folder are served back by path (previews, renders, projects). */
function underWork(file) {
  const cfg = loadConfig();
  const abs = path.resolve(file);
  const work = path.resolve(cfg.saber.workDir);
  return abs.startsWith(work + path.sep) || abs === work;
}

const cadenceDir = () => path.join(loadConfig().saber.workDir, 'cadence');
async function cadenceList() {
  const dir = cadenceDir();
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.json')) continue;
    try { const p = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')); if (p && p.stats) out.push(p); } catch { /* skip a broken file */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function projectList() {
  const cfg = loadConfig();
  await fsp.mkdir(cfg.saber.workDir, { recursive: true });
  const names = await fsp.readdir(cfg.saber.workDir);
  const out = [];
  for (const n of names) {
    if (!/\.ecproj$/i.test(n)) continue;
    const file = path.join(cfg.saber.workDir, n);
    const st = await fsp.stat(file).catch(() => null);
    if (!st) continue;
    const sheet = file.replace(/\.ecproj$/i, '.cues.json');
    out.push({ name: n.replace(/\.ecproj$/i, ''), file, size: st.size, mtime: st.mtime.toISOString(), cues: fs.existsSync(sheet) ? sheet : null });
  }
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

export const routes = [
  ['GET', /^\/api\/saber\/status$/, async (req, res) => {
    const cfg = loadConfig();
    let engine = null, error = null;
    if (cfg.saber.effectcraft) { try { engine = await ec.info(); } catch (e) { error = e.message; } }
    json(res, 200, {
      effectcraft: cfg.saber.effectcraft, app: ec.appPath(), engine, error, ffmpeg: cfg.saber.ffmpeg,
      controlPort: cfg.saber.controlPort, live: cfg.saber.effectcraft ? await ec.controlAlive() : false,
      workDir: cfg.saber.workDir, videoFolders: cfg.saber.videoFolders,
      claude: { configured: !!(cfg.claude.apiKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) || antLoggedIn(), model: cfg.claude.model, keyHint: cfg.claude.apiKey ? '…' + cfg.claude.apiKey.slice(-4) : '' },
      looks: ec.LOOKS, projects: await projectList(),
    });
  }],
  ['POST', /^\/api\/saber\/settings$/, async (req, res) => {
    const body = await readJson(req);
    const patch = { saber: {}, claude: {} };
    if (typeof body.effectcraft === 'string') patch.saber.effectcraft = body.effectcraft.trim();
    if (typeof body.workDir === 'string' && body.workDir.trim()) patch.saber.workDir = body.workDir.trim();
    if (Array.isArray(body.videoFolders)) patch.saber.videoFolders = body.videoFolders.map((s) => String(s).trim()).filter(Boolean);
    if (Number.isInteger(body.controlPort) && body.controlPort > 0) patch.saber.controlPort = body.controlPort;
    if (typeof body.claudeKey === 'string') patch.claude.apiKey = body.claudeKey.trim();
    if (typeof body.claudeModel === 'string' && body.claudeModel.trim()) patch.claude.model = body.claudeModel.trim();
    saveConfig(patch);
    folderScan = null;
    json(res, 200, { ok: true });
  }],

  // ---- videos
  // The remembered list (the one the page shows).
  ['GET', /^\/api\/saber\/videos$/, async (req, res) => json(res, 200, myVideos().map(pub))],
  // Everything in the video folders, for picking one to add.
  ['GET', /^\/api\/saber\/videos\/folders$/, async (req, res, _m, url) => {
    const list = await folderVideos(url.searchParams.get('rescan') === '1');
    json(res, 200, list.map(pub));
  }],
  ['POST', /^\/api\/saber\/videos$/, async (req, res) => {
    const body = await readJson(req);
    const v = body.id ? videoById(body.id) : (typeof body.file === 'string' ? entryFor(body.file) : null);
    if (!v || !VIDEO_EXTS.has(v.ext)) { json(res, 400, { error: 'not a video on this PC' }); return; }
    remember(v.file);
    json(res, 200, { ok: true, id: v.id, videos: myVideos().map(pub) });
  }],
  // Takes a video off the list (the file itself is left alone).
  ['DELETE', /^\/api\/saber\/videos\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    forget(id);
    json(res, 200, { ok: true, videos: myVideos().map(pub) });
  }],
  ['GET', /^\/api\/saber\/stream\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    const v = videoById(id);
    if (!v) { json(res, 404, { error: 'unknown video' }); return; }
    streamFile(req, res, v.file, MEDIA_MIME[v.ext]);
  }],
  // The video's real frame rate and size (ffprobe), so the editor counts frames exactly from the moment it opens.
  ['GET', /^\/api\/saber\/probe\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    const v = videoById(id);
    if (!v) { json(res, 404, { error: 'unknown video' }); return; }
    try { const i = await probeVideo(v.file); json(res, 200, { fps: i.fps, width: i.width, height: i.height, duration: i.duration, frames: Math.round(i.duration * i.fps) }); }
    catch (e) { json(res, 500, { error: e.message }); }
  }],
  ['PUT', /^\/api\/saber\/upload\/([^/]+)$/, async (req, res, [name]) => {
    const cfg = loadConfig();
    const file = path.join(cfg.saber.workDir, 'footage', safeName(decodeURIComponent(name)));
    const bytes = await saveBody(req, file);
    remember(file);
    json(res, 200, { ok: true, file, bytes, id: idOf(file) });
  }],
  // The sound of a video as a small mono WAV (ffmpeg), for browsers that cannot decode the container themselves.
  ['GET', /^\/api\/saber\/audio\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    const cfg = loadConfig();
    const v = videoById(id);
    if (!v) { json(res, 404, { error: 'unknown video' }); return; }
    if (!cfg.saber.ffmpeg) { json(res, 501, { error: 'ffmpeg is not installed' }); return; }
    const out = path.join(cfg.saber.workDir, 'cache', `${id}.wav`);
    if (!fs.existsSync(out)) {
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await new Promise((resolve, reject) => execFile(cfg.saber.ffmpeg, ['-y', '-i', v.file, '-vn', '-ac', '1', '-ar', '22050', '-f', 'wav', out], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e) => (e ? reject(e) : resolve())));
    }
    streamFile(req, res, out, 'audio/wav');
  }],

  // ---- projects
  ['GET', /^\/api\/saber\/projects$/, async (req, res) => json(res, 200, await projectList())],
  ['GET', /^\/api\/saber\/file$/, async (req, res, _m, url) => {
    const file = url.searchParams.get('path') || '';
    if (!file || !underWork(file) || !fs.existsSync(file)) { json(res, 404, { error: 'not found' }); return; }
    streamFile(req, res, file);
  }],
  ['POST', /^\/api\/saber\/build$/, async (req, res) => {
    const body = await readJson(req);
    const cfg = loadConfig();
    const v = body.videoId ? videoById(body.videoId) : null;
    const video = v ? v.file : (typeof body.video === 'string' ? body.video : '');
    if (!video || !fs.existsSync(video)) { json(res, 400, { error: 'pick a video first' }); return; }
    const comp = body.comp || {};
    if (!(comp.width > 0 && comp.height > 0 && comp.duration > 0)) { json(res, 400, { error: 'the video has no size or length yet' }); return; }
    const name = safeName(body.name || `${path.basename(video).replace(/\.[^.]+$/, '')} saber cut`);
    await fsp.mkdir(cfg.saber.workDir, { recursive: true });
    const outFile = path.join(cfg.saber.workDir, name + '.ecproj');
    // crop: the part of the frame that is picture (not burned-in black bars), as [x0, y0, x1, y1] fractions
    const crop = Array.isArray(comp.crop) && comp.crop.length === 4 && comp.crop.every((n) => Number.isFinite(n)) ? comp.crop.map((n) => Math.min(1, Math.max(0, n))) : [0, 0, 1, 1];
    const spec = { name, video, width: Math.round(comp.width), height: Math.round(comp.height), fps: comp.fps || 30, duration: comp.duration, crop, cues: body.cues || [] };
    // subject: points on the performer (picture fractions + the time marked), used to cut them out over bolts that pass behind them
    spec.subject = (Array.isArray(body.subject) ? body.subject : []).filter((q) => Array.isArray(q?.p) && q.p.length === 2 && q.p.every(Number.isFinite)).slice(0, 4);
    remember(video);
    const job = startJob('saber-build', name, async (j) => {
      if (spec.subject.length && spec.cues.some((c) => !c.skip && Array.isArray(c.legs))) {
        // Segment Anything (MobileSAM) cuts a person out far more cleanly than the built-in graph cut; use it when it is there
        const models = await ec.rotoModels().catch(() => []);
        if (models.some((m) => m.id === 'mobilesam' && m.installed)) spec.segModel = 'mobilesam';
        j.log(`subject cut-out: ${spec.subject.length} point(s), ${spec.segModel ? 'MobileSAM' : 'Classic (graph cut); install MobileSAM for a cleaner cut-out'}`);
      }
      const built = await ec.buildProject(j, spec, outFile);
      await fsp.writeFile(outFile.replace(/\.ecproj$/i, '.cues.json'), JSON.stringify({ video, comp: spec, cues: spec.cues }, null, 2));
      const first = (spec.cues.find((c) => !c.skip) || { t: 0.5, dur: 0.3 });
      const previewAt = Math.min(spec.duration - 0.05, first.t + (first.dur || 0.3) * 0.55);
      let preview = null;
      try {
        j.progress('rendering preview', 0, 1, `t = ${previewAt.toFixed(2)} s`);
        preview = await ec.renderFrame(outFile, previewAt, outFile.replace(/\.ecproj$/i, '.preview.png'), 960);
        j.progress('preview rendered', 1, 1, '');
      } catch (e) { j.log('preview failed: ' + e.message); }
      return { ...built, preview, previewAt, cues: spec.cues.filter((c) => !c.skip).length };
    });
    json(res, 200, { job: job.id, project: outFile });
  }],
  ['POST', /^\/api\/saber\/frame$/, async (req, res) => {
    const body = await readJson(req);
    if (!body.project || !underWork(body.project) || !fs.existsSync(body.project)) { json(res, 400, { error: 'no such project' }); return; }
    const out = body.project.replace(/\.ecproj$/i, `.frame-${Math.round((body.time || 0) * 1000)}.png`);
    await ec.renderFrame(body.project, Number(body.time) || 0, out, Number(body.maxSide) || 960);
    json(res, 200, { png: out });
  }],
  ['POST', /^\/api\/saber\/render$/, async (req, res) => {
    const body = await readJson(req);
    if (!body.project || !underWork(body.project) || !fs.existsSync(body.project)) { json(res, 400, { error: 'no such project' }); return; }
    const format = ['h264', 'hevc', 'prores', 'webm', 'png', 'gif'].includes(body.format) ? body.format : 'h264';
    const ext = { h264: '.mp4', hevc: '.mp4', prores: '.mov', webm: '.webm', png: '_[#####].png', gif: '.gif' }[format];
    const out = body.project.replace(/\.ecproj$/i, ext);
    const job = startJob('saber-render', path.basename(out), (j) => ec.renderMovie(j, { project: body.project, out, format, start: body.start, end: body.end, resolution: body.resolution || 'full' }));
    json(res, 200, { job: job.id, out });
  }],
  ['POST', /^\/api\/saber\/open$/, async (req, res) => {
    const body = await readJson(req);
    if (!body.project || !fs.existsSync(body.project)) { json(res, 400, { error: 'no such project' }); return; }
    json(res, 200, ec.openInApp(body.project));
  }],
  ['DELETE', /^\/api\/saber\/projects\/([^/]+)$/, async (req, res, [name]) => {
    const cfg = loadConfig();
    const base = path.join(cfg.saber.workDir, safeName(decodeURIComponent(name)));
    let n = 0;
    for (const f of await fsp.readdir(cfg.saber.workDir)) {
      const full = path.join(cfg.saber.workDir, f);
      if (full === base + '.ecproj' || full.startsWith(base + '.')) { await fsp.unlink(full).catch(() => {}); n++; }
    }
    json(res, 200, { ok: true, removed: n });
  }],

  // ---- the live control channel (EffectCraft running with --control)
  ['POST', /^\/api\/saber\/control$/, async (req, res) => {
    const body = await readJson(req);
    if (!body.method) { json(res, 400, { error: 'method?' }); return; }
    json(res, 200, { result: await ec.control(body.method, body.params || {}) });
  }],

  // ---- Claude
  ['POST', /^\/api\/saber\/claude$/, async (req, res) => {
    const body = await readJson(req, 96 * 1024 * 1024);
    const comp = body.comp || { width: 1920, height: 1080, duration: 0 };
    if (body.mode === 'ask') json(res, 200, await claude.ask({ question: String(body.question || ''), frames: body.frames || [], cues: body.cues || [], comp }));
    else json(res, 200, await claude.planCues({ frames: body.frames || [], cues: body.cues || [], comp, notes: body.notes || '', cadence: typeof body.cadence === 'string' ? body.cadence.slice(0, 2000) : '' }));
  }],

  // ---- cadence profiles: timing measured from reference clips, kept as small JSON files (numbers only, no footage)
  ['GET', /^\/api\/saber\/cadence$/, async (req, res) => json(res, 200, await cadenceList())],
  ['POST', /^\/api\/saber\/cadence$/, async (req, res) => {
    const body = await readJson(req, 256 * 1024);
    const name = safeName(body.name || '').trim();
    if (!name || !body.stats || typeof body.stats !== 'object') { json(res, 400, { error: 'a profile needs a name and its measurements' }); return; }
    const dir = cadenceDir();
    await fsp.mkdir(dir, { recursive: true });
    const profile = { name, source: String(body.source || ''), measured: new Date().toISOString(), stats: body.stats };
    await fsp.writeFile(path.join(dir, name + '.json'), JSON.stringify(profile, null, 2));
    json(res, 200, { ok: true, profiles: await cadenceList() });
  }],
  ['DELETE', /^\/api\/saber\/cadence\/([^/]+)$/, async (req, res, [name]) => {
    await fsp.unlink(path.join(cadenceDir(), safeName(decodeURIComponent(name)) + '.json')).catch(() => {});
    json(res, 200, { ok: true, profiles: await cadenceList() });
  }],
  // ---- Auto mode (see auto.js)
  ...autoRoutes,
];

initAuto({ remember });
