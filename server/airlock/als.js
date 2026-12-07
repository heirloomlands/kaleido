// Ableton Live documents (.als/.alc/.adg/.adv) are gzipped XML. We only ever touch <FileRef> blocks,
// by text replacement, so Live's own formatting survives untouched.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const LIVE_DOC_EXT = ['.als', '.alc', '.adg', '.adv'];
const FILEREF_RE = /<FileRef>([\s\S]*?)<\/FileRef>/g;
// Live 12 writes these with attributes (<VstPluginInfo Id="0">), so allow them.
const PLUGIN_RE = /<(AuPluginInfo|VstPluginInfo|Vst3PluginInfo)\b[^>]*>([\s\S]*?)<\/\1>/g;
const MX_RE = /<(MxDeviceAudioEffect|MxDeviceInstrument|MxDeviceMidiEffect)\b/g;
const FREEZE_RE = /<Freeze Value="true"/g;

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Live on Windows writes absolute paths with forward slashes (C:/Users/...). Backslashes make it give up. */
export function livePath(p) {
  return p.split(String.fromCharCode(92)).join("/");
}

/** Live only resolves project-relative references inside a folder it recognises as a project. */
export const PROJECT_INFO = 'Ableton Project Info';

export function isLiveDoc(name) {
  return LIVE_DOC_EXT.includes(path.extname(name).toLowerCase());
}

export function readLiveDoc(file) {
  const data = fs.readFileSync(file);
  if (data[0] === 0x1f && data[1] === 0x8b) return { text: zlib.gunzipSync(data).toString('utf8'), gz: true };
  return { text: data.toString('utf8'), gz: false };
}

export function writeLiveDoc(file, text, gz) {
  const raw = Buffer.from(text, 'utf8');
  fs.writeFileSync(file, gz ? zlib.gzipSync(raw, { level: 6 }) : raw);
}

export function attr(block, tag) {
  const m = block.match(new RegExp(`<${escRe(tag)} Value="(.*?)"`));
  return m ? unesc(m[1]) : null;
}

export function setAttr(block, tag, value) {
  const re = new RegExp(`(<${escRe(tag)} Value=")(.*?)(")`);
  if (!re.test(block)) return block;
  return block.replace(re, (_m, a, _b, c) => a + esc(value) + c);
}

// FileRefs that only record where something came from (browser provenance, the last preset loaded
// into a device). Live never needs them to play the set; they often point at folders or at other
// people's machines (pack authors), so they never count as missing. Mirrors mac/airlock.py.
const CONTEXT_SCOPES = ['LastPresetRef', 'SourceContext', 'OriginalFileRef'];
const CONTEXT_PARENTS = new Set(['OriginalFileRef', 'AbletonDefaultPresetRef', 'FilePresetRef', 'PluginPresetRef']);
const PARENT_RE = /<(\w+)(?:\s[^<>]*)?>\s*$/;

export function isContextRef(text, start) {
  const before = text.slice(Math.max(0, start - 1500), start);
  const m = PARENT_RE.exec(before);
  if (m && CONTEXT_PARENTS.has(m[1])) return true;
  return CONTEXT_SCOPES.some((t) => before.lastIndexOf('<' + t + '>') > before.lastIndexOf('</' + t + '>'));
}

export function parseRefs(text) {
  const refs = [];
  let m;
  FILEREF_RE.lastIndex = 0;
  while ((m = FILEREF_RE.exec(text))) {
    const block = m[1];
    refs.push({
      index: refs.length,
      span: [m.index, m.index + m[0].length],
      relType: attr(block, 'RelativePathType'),
      rel: attr(block, 'RelativePath') || '',
      path: attr(block, 'Path') || '',
      pack: attr(block, 'LivePackName') || '',
      origSize: Number(attr(block, 'OriginalFileSize') || 0),
      context: isContextRef(text, m.index),
    });
  }
  return refs;
}

export function parsePlugins(text) {
  const out = { au: new Set(), vst: new Set(), vst3: new Set(), m4l: 0, frozen: 0 };
  let m;
  PLUGIN_RE.lastIndex = 0;
  while ((m = PLUGIN_RE.exec(text))) {
    // A VST3 block holds the whole preset first (with empty <Name> tags); its real name comes last.
    const names = [...m[2].matchAll(/<Name Value="(.*?)"/g)].map((x) => unesc(x[1])).filter(Boolean);
    const name = (m[1] === 'Vst3PluginInfo' ? names.at(-1) : names[0]) || attr(m[2], 'PlugName') || '?';
    const manu = attr(m[2], 'Manufacturer');
    const label = manu ? `${name} — ${manu}` : name;
    out[{ AuPluginInfo: 'au', VstPluginInfo: 'vst', Vst3PluginInfo: 'vst3' }[m[1]]].add(label);
  }
  out.m4l = (text.match(MX_RE) || []).length;
  out.frozen = (text.match(FREEZE_RE) || []).length;
  return { au: [...out.au].sort(), vst: [...out.vst].sort(), vst3: [...out.vst3].sort(), m4l: out.m4l, frozen: out.frozen };
}

/** Apply updates ({refIndex -> {rel, relType, path}}) to the document text. */
export function rewriteRefs(text, refs, updates) {
  // One pass, joined at the end: rebuilding a 90 MB set once per reference took minutes.
  const parts = [];
  let pos = 0;
  let changed = 0;
  for (const ref of [...refs].sort((x, y) => x.span[0] - y.span[0])) {
    const u = updates.get(ref.index);
    if (!u) continue;
    const [s, e] = ref.span;
    let block = text.slice(s, e);
    const before = block;
    if (u.rel !== undefined) block = setAttr(block, 'RelativePath', u.rel);
    if (u.relType !== undefined) block = setAttr(block, 'RelativePathType', String(u.relType));
    if (u.path !== undefined) block = setAttr(block, 'Path', u.path);
    if (block === before) continue;
    changed++;
    parts.push(text.slice(pos, s), block);
    pos = e;
  }
  if (!changed) return { text, changed };
  parts.push(text.slice(pos));
  return { text: parts.join(''), changed };
}

/** Hashes compatible with airlock.py: blake2b-512 of the whole file, or the "fast" size+head+tail variant. */
export function hashFile(file, mode = 'blake2b') {
  const h = crypto.createHash('blake2b512');
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    if (mode === 'blake2b-fast') {
      const MB = 1024 * 1024;
      const sz = Buffer.alloc(8); sz.writeBigUInt64LE(BigInt(size));
      h.update(sz);
      const head = Buffer.alloc(Math.min(MB, size));
      fs.readSync(fd, head, 0, head.length, 0); h.update(head);
      if (size > 2 * MB) { const tail = Buffer.alloc(MB); fs.readSync(fd, tail, 0, MB, size - MB); h.update(tail); }
      else if (size > MB) { const rest = Buffer.alloc(size - MB); fs.readSync(fd, rest, 0, rest.length, MB); h.update(rest); }
    } else {
      const buf = Buffer.alloc(4 * 1024 * 1024);
      let pos = 0;
      while (pos < size) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (!n) break;
        h.update(buf.subarray(0, n));
        pos += n;
      }
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** Walk a project folder for Live documents, skipping Backup/ and _airlock/. */
export function findLiveDocs(root) {
  const out = [];
  const walk = (dir, top) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (d.name.startsWith('.')) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (top && (d.name === 'Backup' || d.name === '_airlock')) continue;
        walk(full, false);
      } else if (isLiveDoc(d.name)) out.push(full);
    }
  };
  walk(root, true);
  return out;
}

export function isProjectRoot(dir) {
  try {
    if (fs.statSync(path.join(dir, 'Ableton Project Info')).isDirectory()) return true;
  } catch { /* fallthrough */ }
  try { return fs.readdirSync(dir).some((n) => n.toLowerCase().endsWith('.als')); } catch { return false; }
}

/** Find Ableton project folders under a folder (itself, its children, or grandchildren). */
export function findProjects(folder) {
  if (isProjectRoot(folder)) return [folder];
  const out = [];
  const scan = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === '_airlock') continue;
      const full = path.join(dir, d.name);
      if (isProjectRoot(full)) out.push(full);
      else if (depth < 2) scan(full, depth + 1);
    }
  };
  scan(folder, 0);
  return out;
}
