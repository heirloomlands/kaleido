// The audio library: every audio file under the configured folders, listed once and streamed with Range support
// so the Decks, the Equalizer and the Rack can load and seek anything on this PC. Nothing is copied or re-encoded.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, saveConfig } from './config.js';
import { json, readJson, streamFile, MEDIA_MIME } from './http.js';

export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.aif', '.aiff']);
export const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv']);
const SKIP = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'Backup', 'Ableton Project Info', '_airlock']);

export const idOf = (file) => crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 12);

/** Walk the folders (depth-limited) and return every file whose extension is in `exts`. */
export async function scanMedia(folders, exts, { depth = 7, limit = 20000 } = {}) {
  const out = [];
  const seen = new Set();
  async function walk(dir, root, d) {
    if (d > depth || out.length >= limit) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(file, root, d + 1); continue; }
      const ext = path.extname(e.name).toLowerCase();
      if (!exts.has(ext)) continue;
      const key = file.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      out.push({ id: idOf(file), title: e.name.replace(/\.[^.]+$/, ''), file, ext, size: st.size, mtime: st.mtime.toISOString(),
        folder: path.relative(root, dir) || path.basename(root), root });
    }
  }
  for (const f of folders || []) await walk(f, f, 0);
  return out.sort((a, b) => a.folder.localeCompare(b.folder) || a.title.localeCompare(b.title));
}

let tracks = null;       // the cached scan
let scanning = null;     // a scan in progress (so two requests share one walk)
const byId = new Map();

export async function libraryTracks(rescan = false) {
  if (tracks && !rescan) return tracks;
  if (!scanning) {
    const cfg = loadConfig();
    scanning = scanMedia(cfg.library.folders, AUDIO_EXTS).then((list) => {
      tracks = list; byId.clear(); for (const t of list) byId.set(t.id, t); scanning = null; return list;
    }).catch((e) => { scanning = null; throw e; });
  }
  return scanning;
}

export function trackById(id) { return byId.get(id) || null; }

export const routes = [
  ['GET', /^\/api\/library$/, async (req, res, _m, url) => {
    const cfg = loadConfig();
    const list = await libraryTracks(url.searchParams.get('rescan') === '1');
    json(res, 200, { folders: cfg.library.folders, count: list.length,
      tracks: list.map(({ id, title, ext, size, mtime, folder, file }) => ({ id, title, ext, size, mtime, folder, file })) });
  }],
  ['POST', /^\/api\/library\/settings$/, async (req, res) => {
    const body = await readJson(req);
    const folders = Array.isArray(body.folders) ? body.folders.map((s) => String(s).trim()).filter(Boolean) : null;
    if (folders) saveConfig({ library: { folders } });
    tracks = null;
    json(res, 200, { ok: true, folders: loadConfig().library.folders });
  }],
  ['GET', /^\/api\/library\/stream\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    if (!tracks) await libraryTracks();
    const t = trackById(id);
    if (!t) { json(res, 404, { error: 'unknown track' }); return; }
    streamFile(req, res, t.file, MEDIA_MIME[t.ext]);
  }],
  ['HEAD', /^\/api\/library\/stream\/([a-f0-9]{12})$/, async (req, res, [id]) => {
    if (!tracks) await libraryTracks();
    const t = trackById(id);
    if (!t) { res.writeHead(404); res.end(); return; }
    streamFile(req, res, t.file, MEDIA_MIME[t.ext]);
  }],
  // Any absolute audio path on this PC (used by "open a file" flows where the browser already knows the path).
  ['GET', /^\/api\/library\/file$/, async (req, res, _m, url) => {
    const file = url.searchParams.get('path') || '';
    const ext = path.extname(file).toLowerCase();
    if (!AUDIO_EXTS.has(ext) || !fs.existsSync(file)) { json(res, 404, { error: 'not an audio file' }); return; }
    streamFile(req, res, file, MEDIA_MIME[ext]);
  }],
];
