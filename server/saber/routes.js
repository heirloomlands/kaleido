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

const safeName = (n) => path.basename(String(n || 'untitled')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
const videos = new Map();

async function videoList(rescan = false) {
  const cfg = loadConfig();
  const folders = [...new Set([cfg.saber.workDir, path.join(cfg.saber.workDir, 'footage'), ...(cfg.saber.videoFolders || [])])].filter((f) => fs.existsSync(f));
  if (!rescan && videos.size) return [...videos.values()];
  const list = await scanMedia(folders, VIDEO_EXTS, { depth: 4, limit: 4000 });
  videos.clear();
  for (const v of list) videos.set(v.id, v);
  return list;
}
function videoById(id) { return videos.get(id) || null; }

/** Only files under the work folder are served back by path (previews, renders, projects). */
function underWork(file) {
  const cfg = loadConfig();
  const abs = path.resolve(file);
  const work = path.resolve(cfg.saber.workDir);
  return abs.startsWith(work + path.sep) || abs === work;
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
      claude: { configured: !!(cfg.claude.apiKey || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN), model: cfg.claude.model, keyHint: cfg.claude.apiKey ? '…' + cfg.claude.apiKey.slice(-4) : '' },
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
    videos.clear();
    json(res, 200, { ok: true });
  }],

  // ---- videos
  ['GET', /^\/api\/saber\/videos$/, async (req, res, _m, url) => {
    const list = await videoList(url.searchParams.get('rescan') === '1');
    json(res, 200, list.map(({ id, title, ext, size, mtime, folder, file }) => ({ id, title, ext, size, mtime, folder, file })));
  }],
  ['GET', /^\/api\/saber\/stream\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    if (!videos.size) await videoList();
    const v = videoById(id);
    if (!v) { json(res, 404, { error: 'unknown video' }); return; }
    streamFile(req, res, v.file, MEDIA_MIME[v.ext]);
  }],
  ['PUT', /^\/api\/saber\/upload\/([^/]+)$/, async (req, res, [name]) => {
    const cfg = loadConfig();
    const file = path.join(cfg.saber.workDir, 'footage', safeName(decodeURIComponent(name)));
    const bytes = await saveBody(req, file);
    videos.clear();
    await videoList(true);
    json(res, 200, { ok: true, file, bytes, id: idOf(file) });
  }],
  // The sound of a video as a small mono WAV (ffmpeg), for browsers that cannot decode the container themselves.
  ['GET', /^\/api\/saber\/audio\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    const cfg = loadConfig();
    if (!videos.size) await videoList();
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
    if (!videos.size) await videoList();
    const v = body.videoId ? videoById(body.videoId) : null;
    const video = v ? v.file : (typeof body.video === 'string' ? body.video : '');
    if (!video || !fs.existsSync(video)) { json(res, 400, { error: 'pick a video first' }); return; }
    const comp = body.comp || {};
    if (!(comp.width > 0 && comp.height > 0 && comp.duration > 0)) { json(res, 400, { error: 'the video has no size or length yet' }); return; }
    const name = safeName(body.name || `${path.basename(video).replace(/\.[^.]+$/, '')} saber cut`);
    await fsp.mkdir(cfg.saber.workDir, { recursive: true });
    const outFile = path.join(cfg.saber.workDir, name + '.ecproj');
    const spec = { name, video, width: Math.round(comp.width), height: Math.round(comp.height), fps: comp.fps || 30, duration: comp.duration, cues: body.cues || [] };
    const job = startJob('saber-build', name, async (j) => {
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
    else json(res, 200, await claude.planCues({ frames: body.frames || [], cues: body.cues || [], comp, notes: body.notes || '' }));
  }],
];
