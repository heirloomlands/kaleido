// Phone videos Windows can play without the paid HEVC extension. Pixels (and many Android phones) record in HEVC
// (H.265); Windows' Photos and Media Player only play that with the "HEVC Video Extensions" from the Store. ffmpeg
// reads HEVC fine, so Kaleido makes a copy in H.264, which every player and every PC plays: "<name> h264.mp4", next
// to the original. The original is never touched. On an NVIDIA card the copy is made on the GPU (NVENC, a few
// times faster than real time); otherwise on the CPU (libx264).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig } from '../config.js';
import * as A from './analyse.js';

export const SUFFIX = ' h264';
export const copyOf = (file) => path.join(path.dirname(file), path.basename(file, path.extname(file)) + SUFFIX + '.mp4');
export const isCopy = (name) => new RegExp(`${SUFFIX}\\.mp4$`, 'i').test(name);

const probes = new Map();          // path → { sig, codec, duration }: so listing a folder doesn't re-read every file
async function codecOf(file) {
  const s = fs.statSync(file), sig = `${s.size}:${Math.round(s.mtimeMs)}`, hit = probes.get(file);
  if (hit?.sig === sig) return hit;
  const i = await A.probe(file).catch(() => null);
  const v = { sig, codec: i?.codec || null, duration: i?.duration || 0, size: s.size, hdr: /arib-std-b67|smpte2084/.test(i?.transfer || '') };
  probes.set(file, v);
  return v;
}
/** True when Windows needs the paid extension to play this file. */
export async function needsCopy(file) { return (await codecOf(file)).codec === 'hevc'; }

// ---- the queue: one conversion at a time; jobs keyed by file
const jobs = new Map();            // file → { file, out, status: queued|converting|done|failed, progress, error, how }
const queue = [];
let busy = false;
let nvenc = null;                  // learnt on the first conversion: does the GPU encoder work here?

export function jobFor(file) { return jobs.get(path.resolve(file)) || null; }
export function allJobs() { return [...jobs.values()]; }

/** Queues a playable copy of `file` (if it is HEVC and has no copy yet). Returns the job, or null when not needed. */
export async function enqueue(file, { onDone } = {}) {
  file = path.resolve(file);
  const j0 = jobs.get(file);
  if (j0 && (j0.status === 'queued' || j0.status === 'converting')) return j0;
  if (!(await needsCopy(file))) return null;
  const job = { file, out: copyOf(file), status: 'queued', progress: 0, error: null, onDone };
  if (fs.existsSync(job.out)) { job.status = 'done'; job.progress = 1; jobs.set(file, job); return job; }
  jobs.set(file, job); queue.push(job); pump();
  return job;
}

async function pump() {
  if (busy) return;
  const job = queue.shift(); if (!job) return;
  busy = true; job.status = 'converting';
  try {
    const { duration, hdr } = await codecOf(job.file);
    job.hdr = hdr;
    if (nvenc !== false) {
      try { await convert(job, duration, true); nvenc = true; }
      catch (e) { if (nvenc === true) throw e; nvenc = false; job.progress = 0; await convert(job, duration, false); }   // no NVIDIA card: use the CPU
    } else await convert(job, duration, false);
    job.status = 'done'; job.progress = 1; job.how = nvenc ? 'GPU' : 'CPU';
    try { job.onDone?.(job); } catch { /* the caller's problem */ }
  } catch (e) { job.status = 'failed'; job.error = e.message; }
  busy = false;
  pump();
}

// iPhones (and Pixels with HDR video on) record HDR (HLG). H.264 copies are SDR so they look right everywhere: without
// tone-mapping the picture would come out grey and washed out.
const TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
function convert(job, duration, gpu) {
  const tmp = job.out.replace(/\.mp4$/i, '.part.mp4');
  const video = gpu ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', '19', '-b:v', '0']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19'];
  const args = ['-v', 'error', '-y', '-progress', 'pipe:1', '-nostats', '-i', job.file,
    '-map', '0:v:0', '-map', '0:a:0?', ...(job.hdr ? ['-vf', TONEMAP, '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'] : []), ...video, '-pix_fmt', 'yuv420p', '-profile:v', 'high',
    '-c:a', 'copy', '-map_metadata', '0', '-movflags', '+faststart', tmp];
  return new Promise((resolve, reject) => {
    const p = spawn(loadConfig().saber.ffmpeg, args, { windowsHide: true });
    let err = '';
    p.stdout.on('data', (d) => { const m = /out_time_us=(\d+)/.exec(String(d)); if (m && duration) job.progress = Math.min(0.99, Number(m[1]) / 1e6 / duration); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      if (code !== 0) { fs.rmSync(tmp, { force: true }); reject(new Error(err.trim().split(/\r?\n/).slice(-2).join(' ') || `ffmpeg exited ${code}`)); return; }
      try {
        fs.renameSync(tmp, job.out);
        const s = fs.statSync(job.file); fs.utimesSync(job.out, s.atime, s.mtime);   // keeps its place by date in Photos
        resolve();
      } catch (e) { reject(e); }
    });
  });
}

/** The videos in `dir` Windows can't play by itself, and how far along each copy is. */
export async function listFolder(dir, { cameraOnly, camera }) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/\.(mp4|mov|m4v|mkv)$/i.test(n) || isCopy(n) || /\.part\.mp4$/i.test(n) || / saber( 9x16)?(\.sfx)?\.[^.]+$/i.test(n)) continue;
    if (cameraOnly && !camera.test(n)) continue;
    const file = path.resolve(dir, n);
    let info; try { info = await codecOf(file); } catch { continue; }
    if (info.codec !== 'hevc') continue;
    const j = jobs.get(file), has = fs.existsSync(copyOf(file));
    out.push({ file, name: n, size: info.size, duration: info.duration, copy: has && (!j || j.status === 'done') ? copyOf(file) : null, status: j?.status || (has ? 'done' : 'none'), progress: j?.progress || 0, error: j?.error || null });
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}
