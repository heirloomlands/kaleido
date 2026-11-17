// Suite configuration: a single JSON file in data/, created with sensible defaults on first run.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

const home = os.homedir();
const existing = (...cands) => cands.filter((c) => { try { return fs.statSync(c).isDirectory(); } catch { return false; } });
const firstFile = (...cands) => cands.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || '';

function liveCoreLibraries() {
  const out = [];
  for (const base of ['C:\\ProgramData\\Ableton']) {
    try {
      for (const d of fs.readdirSync(base)) {
        if (/^Live \d+/i.test(d)) {
          const core = path.join(base, d, 'Resources', 'Core Library');
          if (fs.existsSync(core)) out.push(core);
        }
      }
    } catch { /* not installed here */ }
  }
  return out;
}

function onPath(name) {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true });
    const line = (r.stdout || '').split(/\r?\n/).find(Boolean);
    if (line && fs.existsSync(line.trim())) return line.trim();
  } catch { /* not on PATH */ }
  return '';
}

/** Where ArtCraft's EffectCraft command line lives on this machine, if it is installed. */
export function findEffectCraft() {
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return firstFile(
    path.join(local, 'Programs', 'ArtCraft', 'EffectCraft', 'effectcraft-cli.exe'),
    'C:\\Program Files\\ArtCraft\\EffectCraft\\effectcraft-cli.exe',
    '/usr/local/bin/effectcraft-cli', '/usr/bin/effectcraft-cli', '/Applications/EffectCraft.app/Contents/MacOS/effectcraft-cli',
  ) || onPath('effectcraft-cli');
}

/** ffmpeg, if there is one (used to pull a mono WAV out of a video when the browser cannot decode it). */
export function findFfmpeg() {
  const found = onPath('ffmpeg');
  if (found) return found;
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const pk = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const d of fs.readdirSync(pk)) {
      if (!/ffmpeg/i.test(d)) continue;
      for (const sub of fs.readdirSync(path.join(pk, d))) {
        const exe = path.join(pk, d, sub, 'bin', 'ffmpeg.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  } catch { /* no winget packages */ }
  return '';
}

function pairCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
  return Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
}

export function defaults() {
  return {
    suiteName: 'Kaleido',
    port: 4848,
    pairCode: pairCode(),
    autoUnpack: true,
    airlock: {
      inbox: path.join(home, 'Music', 'Ableton', 'Airlock Inbox'),
      dest: path.join(home, 'Music', 'Ableton', 'Projects'),
      // Where Live keeps content on this PC, for resolving references after unpacking.
      userLibrary: existing(path.join(home, 'Music', 'Ableton', 'User Library'), path.join(home, 'Documents', 'Ableton', 'User Library')),
      packs: existing(path.join(home, 'Documents', 'Ableton', 'Factory Packs'), path.join(home, 'Music', 'Ableton', 'Factory Packs')),
      core: liveCoreLibraries(),
      searchRoots: [],
    },
    // The audio library the Decks, the Equalizer and the Rack pull tracks from.
    library: {
      folders: existing(path.join(home, 'Music'), path.join(home, 'Downloads')),
    },
    // Saber Cut: the lightsaber video editor, driven through ArtCraft's EffectCraft.
    saber: {
      effectcraft: findEffectCraft(),
      ffmpeg: findFfmpeg(),
      controlPort: 9877,
      workDir: path.join(home, 'Videos', 'Saber Cut'),
      videoFolders: existing(path.join(home, 'Videos'), path.join(home, 'Downloads')),
    },
    // Claude, for the editing assistant on the Saber Cut page. The key stays in data/config.json (git-ignored).
    claude: {
      apiKey: '',
      model: 'claude-opus-5-5',
    },
  };
}

const SECTIONS = ['airlock', 'library', 'saber', 'claude'];
function merge(base, patch) {
  const out = { ...base, ...(patch || {}) };
  for (const s of SECTIONS) out[s] = { ...(base[s] || {}), ...((patch || {})[s] || {}) };
  return out;
}

let cache = null;

export function loadConfig() {
  if (cache) return cache;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let cfg = defaults();
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    cfg = merge(cfg, saved);
    // A tool that was installed after the first run is picked up without editing the file by hand.
    if (!cfg.saber.effectcraft) cfg.saber.effectcraft = findEffectCraft();
    if (!cfg.saber.ffmpeg) cfg.saber.ffmpeg = findFfmpeg();
  } catch { /* first run */ }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  cache = cfg;
  return cfg;
}

export function saveConfig(patch) {
  const next = merge(loadConfig(), patch);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
  cache = next;
  return next;
}
