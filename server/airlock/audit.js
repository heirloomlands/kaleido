// Audit projects that already live on this PC: resolve every reference, re-root absolute paths for
// Windows, and list exactly what is missing (so the Mac can be asked for just those files).
import fs from 'node:fs';
import path from 'node:path';
import { readLiveDoc, writeLiveDoc, parseRefs, parsePlugins, rewriteRefs, findLiveDocs, findProjects, livePath, PROJECT_INFO } from './als.js';

const under = (p, root) => {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function pcRoots(cfg) {
  const a = cfg.airlock;
  return { library: a.userLibrary || [], packs: a.packs || [], core: a.core || [], search: a.searchRoots || [] };
}

function resolveOnPc(ref, projectRoot, docDir, roots) {
  if (ref.context) return { category: 'context' };
  if (!ref.rel && !ref.path) return { category: 'empty' };
  const cands = [];
  if (ref.rel) { cands.push(path.join(projectRoot, ref.rel)); cands.push(path.join(docDir, ref.rel)); }
  if (ref.path && /^[A-Za-z]:[\\/]/.test(ref.path)) cands.push(ref.path);
  if (ref.rel) for (const r of [...roots.packs, ...roots.core, ...roots.library, ...roots.search]) cands.push(path.join(r, ref.rel));
  for (const c of cands) {
    if (isFile(c)) {
      const abs = path.resolve(c);
      let category = 'elsewhere';
      if (under(abs, projectRoot)) category = 'internal';
      else if (roots.core.some((r) => under(abs, r))) category = 'core-library';
      else if (ref.pack || roots.packs.some((r) => under(abs, r))) category = 'pack';
      else if (roots.library.some((r) => under(abs, r))) category = 'user-library';
      return { category, resolved: abs };
    }
  }
  if (cands.some(isDir)) return { category: 'context' };   // a folder, not a file: nothing to carry
  return { category: 'missing' };
}

/**
 * Audit (and optionally re-root) one project folder on this PC.
 * Re-rooting rewrites each FileRef's absolute <Path> to where the file now lives, so Live never has to
 * go hunting. Originals are kept once under _airlock/originals/.
 */
export function auditProject(projectRoot, cfg, { reroot = true, log = () => {} } = {}) {
  const roots = pcRoots(cfg);
  const report = {
    name: path.basename(projectRoot), dir: projectRoot, documents: 0, references: {},
    plugins: { au: [], vst: [], vst3: [], m4l: 0, frozen: 0 }, packs: new Set(), missing: [], rerooted: 0, warnings: [],
  };
  const plug = { au: new Set(), vst: new Set(), vst3: new Set(), m4l: 0, frozen: 0 };
  // Without this folder Live treats the sets as loose files, ignores project-relative paths and
  // records into a throwaway Temp Project. Mac projects saved outside a project folder lack it.
  const info = path.join(projectRoot, PROJECT_INFO);
  if (reroot && !isDir(info)) {
    fs.mkdirSync(info, { recursive: true });
    report.createdProjectInfo = true;
    log(`created "${PROJECT_INFO}" so Live recognises the folder as a project`);
  }
  for (const doc of findLiveDocs(projectRoot)) {
    report.documents++;
    let text, gz;
    try { ({ text, gz } = readLiveDoc(doc)); } catch (e) { report.warnings.push(`Could not read ${path.relative(projectRoot, doc)}: ${e.message}`); continue; }
    const refs = parseRefs(text);
    const p = parsePlugins(text);
    p.au.forEach((x) => plug.au.add(x)); p.vst.forEach((x) => plug.vst.add(x)); p.vst3.forEach((x) => plug.vst3.add(x));
    plug.m4l += p.m4l; plug.frozen += p.frozen;
    const updates = new Map();
    for (const ref of refs) {
      const r = resolveOnPc(ref, projectRoot, path.dirname(doc), roots);
      report.references[r.category] = (report.references[r.category] || 0) + 1;
      if (ref.pack) report.packs.add(ref.pack);
      if (r.category === 'missing') {
        report.missing.push({ doc: path.relative(projectRoot, doc), rel: ref.rel, path: ref.path, pack: ref.pack, size: ref.origSize });
      } else if (r.category === 'internal' && reroot) {
        const rel = path.relative(projectRoot, r.resolved).split(path.sep).join('/');
        const abs = livePath(r.resolved);
        if (ref.path !== abs || ref.rel !== rel || ref.relType !== '3') updates.set(ref.index, { rel, relType: 3, path: abs });
      }
    }
    if (updates.size) {
      const { text: next, changed } = rewriteRefs(text, refs, updates);
      if (changed) {
        const backup = path.join(projectRoot, '_airlock', 'originals', path.relative(projectRoot, doc));
        if (!fs.existsSync(backup)) { fs.mkdirSync(path.dirname(backup), { recursive: true }); fs.copyFileSync(doc, backup); }
        writeLiveDoc(doc, next, gz);
        report.rerooted += changed;
        log(`re-rooted ${changed} reference(s) in ${path.relative(projectRoot, doc)}`);
      }
    }
  }
  report.plugins = { au: [...plug.au].sort(), vst: [...plug.vst].sort(), vst3: [...plug.vst3].sort(), m4l: plug.m4l, frozen: plug.frozen };
  report.packs = [...report.packs].sort();
  // de-duplicate missing entries (the same sample is often referenced by several clips)
  const seen = new Set();
  report.missing = report.missing.filter((m) => { const k = m.rel + '|' + m.path; if (seen.has(k)) return false; seen.add(k); return true; });
  return report;
}

export function auditFolder(folder, cfg, opts) {
  const projects = findProjects(folder);
  if (!projects.length) throw new Error(`No Ableton projects found under ${folder}`);
  return projects.map((p) => auditProject(p, cfg, opts));
}

/** wanted.json for airlock.py fetch: everything still missing, with the Mac-side hints we have. */
export function wantedList(reports, manifest) {
  const sourceRoots = new Map((manifest?.projects || []).map((p) => [p.zip_root, p.source_root]));
  return {
    airlock: 'wanted', created: new Date().toISOString(),
    projects: reports.filter((r) => r.missing.length).map((r) => ({
      name: r.name,
      source_root: sourceRoots.get(path.basename(r.dir)) || null,
      missing: r.missing,
    })),
  };
}
