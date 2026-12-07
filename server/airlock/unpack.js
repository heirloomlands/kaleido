// Unpack a bundle (from airlock.py) or any plain zip of Live projects into the destination folder,
// verify every file against the manifest, re-root paths for Windows, and audit what's left.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { openZip, extractEntry, readEntry } from './zip.js';
import { hashFile, readLiveDoc, writeLiveDoc, parseRefs, rewriteRefs, findLiveDocs, livePath } from './als.js';
import { auditProject, wantedList } from './audit.js';

const MANIFEST = 'airlock-manifest.json';
const REPORT = 'airlock-report.txt';
const JUNK_DIRS = ['__MACOSX'];
const JUNK_FILES = ['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized'];

function cleanName(name) {
  const parts = name.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..') || /^[A-Za-z]:/.test(parts[0] || '')) throw new Error(`Refusing unsafe path in archive: ${name}`);
  return parts;
}

function isJunk(parts) {
  if (!parts.length) return true;
  if (JUNK_DIRS.includes(parts[0])) return true;
  const base = parts[parts.length - 1];
  return JUNK_FILES.includes(base) || base.startsWith('._');
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
}

export async function runUnpack(job, zipPath, cfg) {
  const dest = cfg.airlock.dest;
  await fsp.mkdir(dest, { recursive: true });
  job.log(`opening ${path.basename(zipPath)}`);
  const zip = await openZip(zipPath);
  try {
    const files = zip.entries.filter((e) => !e.isDir).map((e) => ({ ...e, key: cleanName(e.name).join("/") }));
    const manifestEntry = files.find((e) => e.key === MANIFEST);
    let manifest = null;
    if (manifestEntry) {
      manifest = JSON.parse((await readEntry(zip, manifestEntry)).toString('utf8'));
      job.log(`airlock bundle from ${manifest.source?.host || 'a Mac'} (${manifest.kind}, made ${manifest.created})`);
    } else {
      job.log('plain zip (no airlock manifest) — extracting non-discriminately, then auditing');
    }
    if (manifest?.kind === 'patch') return await applyPatch(job, zip, manifest, cfg);

    // ---- decide where each top-level folder lands
    const plan = [];
    let hasLooseTop = false;
    for (const e of files) {
      const parts = cleanName(e.name);
      if (isJunk(parts) || e.key === MANIFEST || e.key === REPORT) continue;
      if (parts.length === 1) hasLooseTop = true;
      plan.push({ e, parts });
    }
    const wrap = hasLooseTop ? path.basename(zipPath).replace(/(\.airlock)?\.zip$/i, '') : null;
    const topMap = new Map();
    const resolveTop = (top) => {
      if (!topMap.has(top)) {
        let name = top;
        if (fs.existsSync(path.join(dest, name))) {
          name = `${top} (airlock ${stamp()})`;
          job.log(`"${top}" already exists in ${dest} — unpacking as "${name}" so nothing is overwritten`);
        }
        topMap.set(top, name);
      }
      return topMap.get(top);
    };
    const totalBytes = plan.reduce((s, p) => s + p.e.usize, 0);
    let doneBytes = 0;
    const extracted = [];   // {archivePath, file}
    job.progress('extracting', 0, totalBytes, `${plan.length} files`);
    for (const { e, parts } of plan) {
      const p = wrap ? [wrap, ...parts] : parts;
      const top = resolveTop(p[0]);
      const file = path.join(dest, top, ...p.slice(1));
      if (file.length > 250) job.log(`⚠ long path (${file.length} chars): ${file}`);
      await extractEntry(zip, e, file, (n) => { doneBytes += n; job.progress('extracting', doneBytes, totalBytes, parts.join('/')); });
      extracted.push({ archivePath: parts.join('/'), file });
    }
    job.progress('extracting', totalBytes, totalBytes, 'done');
    job.log(`extracted ${extracted.length} files (${fmt(totalBytes)})`);

    // ---- verify against the manifest
    const verification = { checked: 0, ok: 0, failed: [] };
    if (manifest) {
      const byArchive = new Map(extracted.map((x) => [x.archivePath, x.file]));
      const mode = manifest.hash || 'blake2b';
      let i = 0;
      for (const f of manifest.files) {
        job.progress('verifying', i++, manifest.files.length, f.path);
        const file = byArchive.get(f.path);
        verification.checked++;
        if (!file || !fs.existsSync(file)) { verification.failed.push({ path: f.path, why: 'not extracted' }); continue; }
        const size = fs.statSync(file).size;
        if (size !== f.size) { verification.failed.push({ path: f.path, why: `size ${size} ≠ ${f.size}` }); continue; }
        if (f.hash && hashFile(file, mode) !== f.hash) { verification.failed.push({ path: f.path, why: 'hash mismatch' }); continue; }
        verification.ok++;
      }
      job.progress('verifying', manifest.files.length, manifest.files.length, 'done');
      job.log(verification.failed.length ? `✗ ${verification.failed.length} file(s) failed verification` : `✓ all ${verification.ok} files verified byte-for-byte`);
    }

    // ---- re-root + audit each project folder
    const projectDirs = [...new Set(extracted.map((x) => path.join(dest, path.relative(dest, x.file).split(path.sep)[0])))];
    const reports = [];
    let k = 0;
    for (const dir of projectDirs) {
      job.progress('re-rooting', k++, projectDirs.length, path.basename(dir));
      const r = auditProject(dir, cfg, { reroot: true, log: (m) => job.log(m) });
      // enrich with what the Mac knew
      const mp = manifest?.projects?.find((p) => p.zip_root === path.basename(dir) || topMap.get(p.zip_root) === path.basename(dir));
      if (mp) { r.macMissing = mp.missing; r.macWarnings = mp.warnings; r.sourceRoot = mp.source_root; }
      reports.push(r);
      const meta = path.join(dir, '_airlock');
      await fsp.mkdir(meta, { recursive: true });
      if (manifest) await fsp.writeFile(path.join(meta, 'manifest.json'), JSON.stringify(manifest, null, 2));
      const rep = files.find((e) => e.key === REPORT);
      if (rep) await fsp.writeFile(path.join(meta, 'mac-report.txt'), await readEntry(zip, rep));
      await fsp.writeFile(path.join(meta, 'pc-report.json'), JSON.stringify({ ...r, verification, unpacked: new Date().toISOString(), zip: zipPath }, null, 2));
    }
    job.progress('re-rooting', projectDirs.length, projectDirs.length, 'done');
    const missingTotal = reports.reduce((s, r) => s + r.missing.length, 0);
    job.log(missingTotal ? `${missingTotal} reference(s) still missing — see the report (Rescue can ask the Mac for them)` : '✓ every reference resolves on this PC');
    const wanted = wantedList(reports, manifest);
    return { zip: zipPath, dest, kind: manifest ? 'bundle' : 'plain', manifest: manifest && { created: manifest.created, source: manifest.source, hash: manifest.hash, files: manifest.files.length }, verification, projects: reports, wanted, bytes: totalBytes };
  } finally {
    await zip.close();
  }
}

async function applyPatch(job, zip, manifest, cfg) {
  const dest = cfg.airlock.dest;
  const byName = new Map();
  for (const d of fs.readdirSync(dest, { withFileTypes: true })) if (d.isDirectory()) byName.set(d.name.toLowerCase(), path.join(dest, d.name));
  const entries = new Map(zip.entries.map((e) => [cleanName(e.name).join("/"), e]));
  const perProject = new Map();
  const total = manifest.patches.length;
  let i = 0;
  const applied = []; const failed = [];
  for (const p of manifest.patches) {
    job.progress('patching', i++, total, p.path);
    const dir = byName.get(p.zip_root.toLowerCase()) || byName.get(p.project.toLowerCase());
    if (!dir) { failed.push({ ...p, why: `project "${p.project}" not found in ${dest}` }); continue; }
    const e = entries.get(p.path);
    if (!e) { failed.push({ ...p, why: 'not in archive' }); continue; }
    const file = path.join(dir, ...p.final_rel.split('/'));
    await extractEntry(zip, e, file);
    const mf = manifest.files.find((f) => f.path === p.path);
    if (mf?.hash && hashFile(file, manifest.hash) !== mf.hash) { failed.push({ ...p, why: 'hash mismatch' }); continue; }
    if (!perProject.has(dir)) perProject.set(dir, []);
    perProject.get(dir).push({ ...p, file });
    applied.push(p);
  }
  // rewrite the references that pointed at the lost files
  const reports = [];
  for (const [dir, items] of perProject) {
    let fixed = 0;
    for (const doc of findLiveDocs(dir)) {
      const { text, gz } = readLiveDoc(doc);
      const refs = parseRefs(text);
      const updates = new Map();
      for (const ref of refs) {
        if (ref.context) continue;
        const hit = items.find((it) => (it.rel && ref.rel === it.rel) || (it.orig_path && ref.path === it.orig_path) || (path.basename(ref.rel || ref.path) === path.basename(it.final_rel) && !fs.existsSync(path.join(dir, ref.rel))));
        if (hit) updates.set(ref.index, { rel: hit.final_rel, relType: 3, path: livePath(hit.file) });
      }
      if (updates.size) {
        const { text: next, changed } = rewriteRefs(text, refs, updates);
        if (changed) {
          const backup = path.join(dir, '_airlock', 'originals', path.relative(dir, doc));
          if (!fs.existsSync(backup)) { fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.copyFileSync(doc, backup); }
          writeLiveDoc(doc, next, gz);
          fixed += changed;
        }
      }
    }
    job.log(`${path.basename(dir)}: ${items.length} file(s) restored, ${fixed} reference(s) re-pointed`);
    reports.push(auditProject(dir, cfg, { reroot: true, log: (m) => job.log(m) }));
  }
  job.progress('patching', total, total, 'done');
  return { zip: zip.file, dest, kind: 'patch', applied: applied.length, failed, lost: manifest.lost || [], projects: reports, wanted: wantedList(reports, null) };
}

function fmt(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
