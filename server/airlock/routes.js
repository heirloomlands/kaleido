// HTTP API for Airlock: pairing info, chunked resumable uploads from the Mac, inbox, jobs, rescue audits.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { loadConfig, saveConfig, ROOT } from '../config.js';
import { jobs, startJob, attachSse } from '../jobs.js';
import { runUnpack } from './unpack.js';
import { auditFolder, wantedList } from './audit.js';
import { json, readJson } from '../http.js';

const safeName = (n) => path.basename(decodeURIComponent(n)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');

function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, ip: a.address });
    }
  }
  return out;
}

function checkCode(req, res) {
  const cfg = loadConfig();
  const code = req.headers['x-airlock-code'] || '';
  if (String(code).toUpperCase() !== cfg.pairCode) { json(res, 401, { error: 'bad pairing code' }); return false; }
  return true;
}

async function inboxList() {
  const cfg = loadConfig();
  await fsp.mkdir(cfg.airlock.inbox, { recursive: true });
  const names = await fsp.readdir(cfg.airlock.inbox);
  const items = [];
  for (const n of names) {
    const file = path.join(cfg.airlock.inbox, n);
    const st = await fsp.stat(file).catch(() => null);
    if (!st || !st.isFile()) continue;
    const partial = n.endsWith('.part');
    items.push({ name: n, file, size: st.size, mtime: st.mtime.toISOString(), partial, zip: /\.zip$/i.test(n),
      job: [...jobs.values()].reverse().find((j) => j.type === 'unpack' && j.label === n)?.id || null });
  }
  return items.sort((a, b) => b.mtime.localeCompare(a.mtime));
}

function startUnpack(file) {
  const cfg = loadConfig();
  return startJob('unpack', path.basename(file), (job) => runUnpack(job, file, cfg));
}

export const routes = [
  // ---- pairing / status
  ['GET', /^\/api\/airlock\/status$/, async (req, res) => {
    const cfg = loadConfig();
    json(res, 200, { port: cfg.port, code: cfg.pairCode, addresses: lanAddresses(), inbox: cfg.airlock.inbox, dest: cfg.airlock.dest,
      autoUnpack: cfg.autoUnpack, roots: { userLibrary: cfg.airlock.userLibrary, packs: cfg.airlock.packs, core: cfg.airlock.core, searchRoots: cfg.airlock.searchRoots },
      inboxItems: await inboxList(), jobs: [...jobs.values()].map((j) => j.toJSON()).reverse().slice(0, 20) });
  }],
  ['POST', /^\/api\/airlock\/settings$/, async (req, res) => {
    const body = await readJson(req);
    const patch = { airlock: {} };
    if (typeof body.dest === 'string' && body.dest.trim()) patch.airlock.dest = body.dest.trim();
    if (typeof body.inbox === 'string' && body.inbox.trim()) patch.airlock.inbox = body.inbox.trim();
    if (Array.isArray(body.searchRoots)) patch.airlock.searchRoots = body.searchRoots.map((s) => String(s).trim()).filter(Boolean);
    if (typeof body.autoUnpack === 'boolean') patch.autoUnpack = body.autoUnpack;
    if (body.newCode === true) patch.pairCode = (await import('../config.js')).defaults().pairCode;
    json(res, 200, saveConfig(patch));
  }],

  // ---- Mac-side script
  ['GET', /^\/airlock\.py$/, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/x-python; charset=utf-8', 'Content-Disposition': 'attachment; filename="airlock.py"' });
    fs.createReadStream(path.join(ROOT, 'mac', 'airlock.py')).pipe(res);
  }],

  // ---- resumable upload from the Mac: GET offset, PUT chunk at X-Offset, POST complete
  ['GET', /^\/api\/airlock\/upload\/([^/]+)$/, async (req, res, [name]) => {
    if (!checkCode(req, res)) return;
    const cfg = loadConfig();
    await fsp.mkdir(cfg.airlock.inbox, { recursive: true });
    const part = path.join(cfg.airlock.inbox, safeName(name) + '.part');
    const st = await fsp.stat(part).catch(() => null);
    json(res, 200, { offset: st ? st.size : 0 });
  }],
  ['PUT', /^\/api\/airlock\/upload\/([^/]+)$/, async (req, res, [name]) => {
    if (!checkCode(req, res)) return;
    const cfg = loadConfig();
    await fsp.mkdir(cfg.airlock.inbox, { recursive: true });
    const part = path.join(cfg.airlock.inbox, safeName(name) + '.part');
    const offset = Number(req.headers['x-offset'] || 0);
    const st = await fsp.stat(part).catch(() => null);
    const have = st ? st.size : 0;
    if (offset !== have) { req.resume(); json(res, 409, { error: 'offset mismatch', offset: have }); return; }
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part, { flags: 'a' });
      req.on('error', reject); out.on('error', reject); out.on('finish', resolve);
      req.pipe(out);
    });
    const after = await fsp.stat(part);
    json(res, 200, { offset: after.size });
  }],
  ['POST', /^\/api\/airlock\/upload\/([^/]+)\/complete$/, async (req, res, [name]) => {
    if (!checkCode(req, res)) return;
    const cfg = loadConfig();
    const body = await readJson(req).catch(() => ({}));
    const clean = safeName(name);
    const part = path.join(cfg.airlock.inbox, clean + '.part');
    const final = path.join(cfg.airlock.inbox, clean);
    const st = await fsp.stat(part).catch(() => null);
    if (!st) { json(res, 404, { error: 'no upload in progress' }); return; }
    if (body.size && body.size !== st.size) { json(res, 409, { error: 'size mismatch', offset: st.size }); return; }
    await fsp.rename(part, final);
    const job = cfg.autoUnpack ? startUnpack(final) : null;
    json(res, 200, { ok: true, file: final, job: job?.id || null });
  }],

  // ---- browser-side upload (drag a zip onto the page) — same storage, single request
  ['PUT', /^\/api\/airlock\/inbox\/([^/]+)$/, async (req, res, [name]) => {
    const cfg = loadConfig();
    await fsp.mkdir(cfg.airlock.inbox, { recursive: true });
    const final = path.join(cfg.airlock.inbox, safeName(name));
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(final);
      req.on('error', reject); out.on('error', reject); out.on('finish', resolve);
      req.pipe(out);
    });
    const job = cfg.autoUnpack ? startUnpack(final) : null;
    json(res, 200, { ok: true, file: final, job: job?.id || null });
  }],
  ['GET', /^\/api\/airlock\/inbox$/, async (req, res) => json(res, 200, await inboxList())],
  ['DELETE', /^\/api\/airlock\/inbox\/([^/]+)$/, async (req, res, [name]) => {
    const cfg = loadConfig();
    const file = path.join(cfg.airlock.inbox, safeName(name));
    await fsp.rm(file, { force: true });
    json(res, 200, { ok: true });
  }],

  // ---- jobs
  ['POST', /^\/api\/airlock\/unpack$/, async (req, res) => {
    const body = await readJson(req);
    const cfg = loadConfig();
    let file = body.file || (body.name && path.join(cfg.airlock.inbox, safeName(body.name)));
    if (!file || !fs.existsSync(file)) { json(res, 400, { error: `zip not found: ${file}` }); return; }
    json(res, 200, { job: startUnpack(file).id });
  }],
  ['POST', /^\/api\/airlock\/rescue$/, async (req, res) => {
    const body = await readJson(req);
    const cfg = loadConfig();
    const folder = (body.folder || cfg.airlock.dest).trim();
    if (!fs.existsSync(folder)) { json(res, 400, { error: `folder not found: ${folder}` }); return; }
    const reroot = body.reroot !== false;
    const job = startJob('rescue', path.basename(folder), async (j) => {
      j.progress('auditing', 0, 1, folder);
      j.log(`auditing ${folder}${reroot ? ' (re-rooting absolute paths)' : ' (read-only)'}`);
      const reports = auditFolder(folder, cfg, { reroot, log: (m) => j.log(m) });
      j.progress('auditing', 1, 1, 'done');
      const missing = reports.reduce((s, r) => s + r.missing.length, 0);
      j.log(`${reports.length} project(s), ${missing} missing reference(s)`);
      return { kind: 'rescue', folder, projects: reports, wanted: wantedList(reports, null) };
    });
    json(res, 200, { job: job.id });
  }],
  ['GET', /^\/api\/jobs$/, async (req, res) => json(res, 200, [...jobs.values()].map((j) => j.toJSON()).reverse())],
  ['GET', /^\/api\/jobs\/([a-f0-9]+)$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job) { json(res, 404, { error: 'no such job' }); return; }
    json(res, 200, job.toJSON());
  }],
  ['GET', /^\/api\/jobs\/([a-f0-9]+)\/events$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job) { json(res, 404, { error: 'no such job' }); return; }
    attachSse(req, res, job);
  }],
  ['GET', /^\/api\/jobs\/([a-f0-9]+)\/wanted\.json$/, async (req, res, [id]) => {
    const job = jobs.get(id);
    if (!job?.result?.wanted) { json(res, 404, { error: 'nothing wanted' }); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="wanted.json"' });
    res.end(JSON.stringify(job.result.wanted, null, 2));
  }],
  ['POST', /^\/api\/airlock\/open$/, async (req, res) => {
    const body = await readJson(req);
    const target = body.path;
    if (!target || !fs.existsSync(target)) { json(res, 400, { error: 'path not found' }); return; }
    const { spawn } = await import('node:child_process');
    spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
    json(res, 200, { ok: true });
  }],
];
