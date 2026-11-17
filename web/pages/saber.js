// Tool 05 · Saber Cut: blaster fire for lightsaber videos, built through ArtCraft's EffectCraft.
//   1. pick a video (anything in the Videos folders, or drop one in)
//   2. scan: the sound (a worker finds the pew-pew) and, if you like, the picture (flashes)
//   3. aim: click on the frame to say where each bolt comes from and lands; a live overlay previews it as it plays
//   4. Claude: looks at a frame per cue and plans the shots (keep / drop, aim at the blade, deflect, colour)
//   5. build: the cue sheet becomes an EffectCraft project (Beam + Glow layers, keyframed), preview frame rendered
//   6. render to a movie here, or open the project in EffectCraft and keep editing (control channel on)
import { h, clear, button, toast, fmtBytes, timeAgo, progressBar, code, copyText } from '../lib/ui.js';
import { api, watchJob } from '../lib/api.js';
import { getCtx, clamp, fmtTimeMs } from '../lib/audio.js';

const KINDS = { shot: 'Shot (flies through)', hit: 'Hit (lands with a spark)', deflect: 'Deflect (off the blade)' };
let S = null;

export async function mount(el) {
  S = { status: null, videos: [], video: null, cues: [], sel: -1, tab: new URLSearchParams(location.hash.split('?')[1] || '').get('tab') || 'edit', comp: null, raf: 0, scanning: false, sens: 1, aim: null, plan: null, jobs: new Map(), watchers: new Map(), look: 'red', name: '',
    crop: [0, 0, 1, 1], crops: new Map(), view: null, listTop: 0, adding: false, folder: null, filter: '' };
  el.append(
    h('div.page-head', h('div.eyebrow.prism', 'tool 05'), h('h2', 'Saber Cut'),
      h('p', 'Blaster fire for your lightsaber videos. The sound gets scanned for shots, you aim each bolt on the frame, Claude checks the plan against the picture, and EffectCraft renders the beams, glow and sparks.')),
    h('div.tabs', ['edit', 'projects', 'connect', 'how'].map((t) => h('button', { class: t === S.tab ? 'active' : '', dataset: { tab: t }, onclick: () => { S.tab = t; render(); } }, { edit: 'Edit', projects: 'Projects', connect: 'Connect', how: 'How it works' }[t]))),
    h('div#sb-body', { style: { marginTop: '1.2rem' } }),
  );
  await refresh();
  render();
  return () => { saveSheet(); cancelAnimationFrame(S.raf); for (const stop of S.watchers.values()) stop(); S.hidden?.remove(); S = null; };
}
// Each video's cue sheet is kept in this browser, so switching videos (or coming back tomorrow) loses nothing.
const SHEETS_KEY = 'kaleido.saber.sheets';
function loadSheets() { try { return JSON.parse(localStorage.getItem(SHEETS_KEY) || '{}') || {}; } catch { return {}; } }
function saveSheet() {
  if (!S?.video) return;
  const all = loadSheets();
  all[S.video.id] = { cues: S.cues.map((c) => ({ ...c, traits: undefined })), name: S.name, at: Date.now() };
  try { localStorage.setItem(SHEETS_KEY, JSON.stringify(all)); } catch { /* storage off: the sheet lives for this visit only */ }
}
async function refresh() {
  try { S.status = await api.get('/api/saber/status'); S.videos = await api.get('/api/saber/videos'); } catch (e) { toast(e.message, 'bad'); }
}
function render() {
  const body = document.getElementById('sb-body'); if (!body) return;
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
  const listFocused = document.activeElement?.id === 'sb-videos';
  clear(body);
  if (S.tab === 'edit') {
    body.append(editTab());
    // the video list keeps its place (and the keyboard) across the re-render a pick causes
    const list = document.getElementById('sb-videos');
    if (list) { list.scrollTop = S.listTop; revealRow(list); if (listFocused) list.focus({ preventScroll: true }); }
    paintCues();
  }
  if (S.tab === 'projects') body.append(projectsTab());
  if (S.tab === 'connect') body.append(connectTab());
  if (S.tab === 'how') body.append(howTab());
}

// ---------------------------------------------------------------------------------------------------- edit
function editTab() {
  const st = S.status || {};
  const warn = !st.effectcraft ? h('div.callout.warn', h('b', 'EffectCraft was not found. '), 'Install ArtCraft EffectCraft (free, open source) or set the path to effectcraft-cli on the Connect tab. You can still scan and aim; building needs it.') : null;
  return h('div.sb-edit',
    warn,
    h('div.sb-grid',
      h('div.stack', videoCard(), detectCard(), claudeCard()),
      h('div.stack', stageCard(), cuesCard(), buildCard()),
    ),
  );
}
function videoCard() {
  const zone = h('div.dropzone', 'drop a video here to copy it into the Saber Cut folder');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) upload(f); });
  const pick = h('input', { type: 'file', accept: 'video/*', hidden: true, onchange: (e) => e.target.files[0] && upload(e.target.files[0]) });
  zone.addEventListener('click', () => pick.click());
  const list = h('div.tracklist#sb-videos', { tabindex: 0, title: 'Click a video, then ↑ / ↓ to step through the list', style: { maxHeight: '220px' }, onscroll: (e) => { S.listTop = e.target.scrollTop; }, onkeydown: onListKey });
  paintVideoList(list);
  return h('div.card', h('div.card-head', h('h3', h('span.step', '1'), 'The video'),
    button(S.adding ? 'done adding' : '+ add from folders', { shape: 'leaf', kind: S.adding ? 'primary' : 'ghost', size: 'sm', onclick: () => { S.adding = !S.adding; render(); } })),
    list, S.adding ? addPanel() : null, zone, pick);
}
function paintVideoList(list = document.getElementById('sb-videos')) {
  if (!list) return;
  list.replaceChildren(...(S.videos.length ? S.videos.map((v) => h('div.trow', { class: S.video?.id === v.id ? 'on' : '', title: v.file, onclick: () => { if (S.video?.id !== v.id) pickVideo(v); } },
    h('div.tt', h('b', v.title), h('small', `${v.folder} · ${fmtBytes(v.size)}`)),
    h('div.meta', h('span', v.ext.slice(1)), h('button.sb-forget', { title: 'Take it off this list (the file itself stays put)', onclick: (e) => { e.stopPropagation(); forgetVideo(v); } }, '✕')))) :
    [h('p.muted', 'The videos you work on in Saber Cut stay listed here. Add one from your video folders, or drop one below.')]));
}
function onListKey(e) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  if (!S.videos.length) return;
  const i = S.videos.findIndex((v) => v.id === S.video?.id);
  const j = i < 0 ? 0 : clamp(i + (e.key === 'ArrowDown' ? 1 : -1), 0, S.videos.length - 1);
  if (j !== i) pickVideo(S.videos[j]);
}
/** Scrolls the list just enough to show the picked row (never the page). */
function revealRow(list) {
  const row = list.querySelector('.trow.on'); if (!row) return;
  const lr = list.getBoundingClientRect(), rr = row.getBoundingClientRect();
  if (rr.top < lr.top) list.scrollTop -= lr.top - rr.top + 4;
  else if (rr.bottom > lr.bottom) list.scrollTop += rr.bottom - lr.bottom + 4;
  S.listTop = list.scrollTop;
}
function addPanel() {
  const box = h('div.tracklist.sb-addlist', { style: { maxHeight: '240px' } }, h('p.muted', 'Looking through your video folders…'));
  const q = h('input.input', { placeholder: 'filter by name or folder', value: S.filter, oninput: (e) => { S.filter = e.target.value; paintAdd(box); } });
  const load = async (rescan) => {
    box.replaceChildren(h('p.muted', rescan ? 'Rescanning…' : 'Looking through your video folders…'));
    try { S.folder = await api.get(`/api/saber/videos/folders${rescan ? '?rescan=1' : ''}`); paintAdd(box); } catch (e) { box.replaceChildren(h('p.bad', e.message)); }
  };
  if (S.folder) paintAdd(box); else load(false);
  return h('div.sb-add',
    h('p.muted', `Everything in ${(S.status?.videoFolders || []).join(', ') || 'your video folders'} (change the folders on the Connect tab). Click one to add it to your list.`),
    h('div.row', q, button('rescan', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => load(true) })), box);
}
function paintAdd(box) {
  const mine = new Set(S.videos.map((v) => v.id)), f = S.filter.trim().toLowerCase();
  const list = (S.folder || []).filter((v) => !mine.has(v.id) && (!f || `${v.title} ${v.folder}`.toLowerCase().includes(f)));
  box.replaceChildren(...(list.length ? list.slice(0, 400).map((v) => h('div.trow', { title: v.file, onclick: () => addVideo(v) }, h('div.tt', h('b', v.title), h('small', `${v.folder} · ${fmtBytes(v.size)}`)), h('div.meta', h('span.k', '+ add'))))
    : [h('p.muted', f ? 'Nothing matches that.' : 'Every video in those folders is already on your list.')]));
}
async function addVideo(v) {
  try {
    const r = await api.post('/api/saber/videos', { id: v.id });
    S.videos = r.videos; S.listTop = 0;
    const mine = S.videos.find((x) => x.id === r.id);
    if (mine) pickVideo(mine); else render();
  } catch (e) { toast(e.message, 'bad'); }
}
async function forgetVideo(v) {
  try { const r = await api.del(`/api/saber/videos/${v.id}`); S.videos = r.videos; paintVideoList(); toast(`${v.title} is off the list. The file was not touched.`); } catch (e) { toast(e.message, 'bad'); }
}
async function upload(file) {
  toast(`Copying ${file.name}…`);
  try {
    const r = await new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('PUT', `/api/saber/upload/${encodeURIComponent(file.name)}`); x.onload = () => { try { const b = JSON.parse(x.responseText); x.status < 300 ? resolve(b) : reject(new Error(b.error)); } catch (e) { reject(e); } }; x.onerror = () => reject(new Error('upload failed')); x.send(file); });
    S.videos = await api.get('/api/saber/videos'); S.listTop = 0; const v = S.videos.find((x) => x.id === r.id); if (v) pickVideo(v); else render();
  } catch (e) { toast(e.message, 'bad'); }
}
function pickVideo(v) {
  saveSheet();
  const saved = loadSheets()[v.id];
  S.video = v; S.cues = saved?.cues || []; S.sel = -1; S.aim = null; S.plan = null; S.comp = null; S.view = null; S.project = null;
  S.name = saved?.name || `${v.title} saber cut`;
  S.crop = S.crops.get(v.id) || [0, 0, 1, 1];
  render();
}
function stageCard() {
  if (!S.video) return h('div.card.dashed.sb-stage-empty', h('p.muted', 'Pick a video on the left. It plays here, with the bolts drawn over it as a live preview.'));
  const video = h('video.sb-video', { src: `/api/saber/stream/${S.video.id}`, preload: 'auto', playsinline: true, crossOrigin: 'anonymous' });
  const over = h('canvas.sb-over');
  const stage = h('div.sb-stage', video, over);
  S.videoEl = video; S.over = over;
  if (!S.hidden) { S.hidden = h('video', { preload: 'auto', muted: true, hidden: true, crossOrigin: 'anonymous' }); document.body.append(S.hidden); }
  S.hidden.src = video.src;
  const id = S.video.id;
  video.addEventListener('loadedmetadata', () => {
    S.comp = { width: video.videoWidth, height: video.videoHeight, fps: S.comp?.fps || 30, duration: video.duration }; sizeOver(); paintMeta(); paintCues();
    if (!S.crops.has(id)) detectBars(id).then((c) => { S.crops.set(id, c); if (S?.video?.id === id) { S.crop = c; paintMeta(); } }).catch(() => {});
  });
  // The real frame rate, measured from the frames the browser presents while playing (so frame steps are exact).
  if (video.requestVideoFrameCallback) {
    const gaps = []; let prev = null;
    const tick = (_now, md) => {
      if (S?.videoEl !== video) return;
      if (prev != null) { const d = md.mediaTime - prev; if (d > 0.004 && d < 0.1) gaps.push(d); }
      prev = md.mediaTime;
      if (gaps.length >= 24) { gaps.sort((a, b) => a - b); const fps = 1 / gaps[gaps.length >> 1]; const std = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120].reduce((a, b) => (Math.abs(b - fps) < Math.abs(a - fps) ? b : a)); if (S.comp) { S.comp.fps = std; paintMeta(); } return; }
      video.requestVideoFrameCallback(tick);
    };
    video.requestVideoFrameCallback(tick);
  }
  const t = h('span.readout#sb-time', '0:00.000');
  const seek = h('input.xf#sb-seek', { type: 'range', min: 0, max: 1000, value: 0, oninput: (e) => { if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration; } });
  const showTime = () => { if (video.duration) { seek.value = Math.round((video.currentTime / video.duration) * 1000); t.textContent = `${fmtT(video.currentTime)} · f${Math.round(video.currentTime * fpsOf())}`; } };
  video.addEventListener('timeupdate', showTime); video.addEventListener('seeked', showTime);
  over.addEventListener('pointerdown', onStage);
  over.addEventListener('pointermove', onStageMove);
  over.addEventListener('pointerup', () => { if (S.drag) saveSheet(); S.drag = null; });
  cancelAnimationFrame(S.raf); S.raf = requestAnimationFrame(drawOverlay);
  const timeline = h('canvas.sb-timeline#sb-timeline', { onpointerdown: onTimelineDown, onpointermove: onTimelineMove, onpointerup: onTimelineUp, onwheel: onTimelineWheel, ondblclick: () => { S.view = null; } });
  return h('div.card', h('div.card-head', h('h3', h('span.step', '2'), S.video.title), h('span.muted#sb-meta', 'reading…')),
    stage,
    h('div.sb-transport',
      h('button.gbtn.big.play', { onclick: () => (video.paused ? video.play() : video.pause()) }, '▶ / ❚❚'),
      h('button.gbtn.sm', { onclick: () => { video.pause(); video.currentTime = Math.max(0, video.currentTime - 1 / fpsOf()); }, title: 'One frame back' }, '◀'),
      h('button.gbtn.sm', { onclick: () => { video.pause(); video.currentTime = Math.min(video.duration, video.currentTime + 1 / fpsOf()); }, title: 'One frame on' }, '▶'),
      seek, t,
      h('label.toggle', h('input', { type: 'checkbox', checked: true, onchange: (e) => { S.previewOff = !e.target.checked; } }), 'preview bolts'),
    ),
    timeline,
    h('p.muted.sb-aimhelp#sb-aimhelp', 'Select a cue, then click on the picture: first where the bolt comes from, then where it lands (and, for a deflect, where it bounces to). Drag the dots to adjust; they can sit out in the black, and the bolt only shows once it reaches the picture. On the timeline, drag a cue to move it or drag its ends (and the deflect mark) to retime it; scroll to zoom in, double-click to see the whole video.'),
  );
}
function paintMeta() {
  const m = document.getElementById('sb-meta'); if (!m || !S.comp) return;
  const c = S.crop, bars = c[0] > 0 || c[1] > 0 || c[2] < 1 || c[3] < 1;
  m.textContent = `${S.comp.width}×${S.comp.height} · ${fmtTimeMs(S.comp.duration)} · ${S.comp.fps} fps${bars ? ` · black bars found, bolts stay inside the ${Math.round((c[2] - c[0]) * S.comp.width)}×${Math.round((c[3] - c[1]) * S.comp.height)} picture` : ''}`;
}
const fpsOf = () => S?.comp?.fps || 30;
const fmtT = (s) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(3).padStart(6, '0')}`; };
/** Where the picture sits inside the stage (a <video> letterboxes to fit), in the units of w × h. */
function contentRect(w, h2) {
  const v = S.videoEl, vw = v?.videoWidth || w, vh = v?.videoHeight || h2, k = Math.min(w / vw, h2 / vh);
  return { x: (w - vw * k) / 2, y: (h2 - vh * k) / 2, w: vw * k, h: vh * k };
}
/**
 * Finds black bars burned into the footage itself: a few frames are sampled and any edge rows/columns that stay
 * black in all of them are margin, not picture. Returns the picture as [x0, y0, x1, y1] fractions of the frame.
 */
async function detectBars(id) {
  const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = `/api/saber/stream/${id}`;
  try {
    await new Promise((res, rej) => { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('no video')), { once: true }); });
    const cw = 160, ch = Math.max(8, Math.round((160 * v.videoHeight) / v.videoWidth));
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch; const g = cv.getContext('2d', { willReadFrequently: true });
    const cols = new Uint32Array(cw), rows = new Uint32Array(ch); let frames = 0;
    for (const f of [0.12, 0.3, 0.5, 0.7, 0.88]) {
      await seekTo(v, f * v.duration); g.drawImage(v, 0, 0, cw, ch); frames++;
      const d = g.getImageData(0, 0, cw, ch).data;
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const i = (y * cw + x) * 4; if (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11 > 26) { cols[x]++; rows[y]++; } }
    }
    // a column/row is picture when more than 2 % of its sampled pixels are not black (compression noise stays below that)
    const isPic = (n, len) => n > len * frames * 0.02;
    const span = (arr, len) => { let a = 0, b = arr.length - 1; while (a < arr.length && !isPic(arr[a], len)) a++; while (b > a && !isPic(arr[b], len)) b--; return [a / arr.length, (b + 1) / arr.length]; };
    const [x0, x1] = span(cols, ch), [y0, y1] = span(rows, cw);
    const c = [x0 < 0.02 ? 0 : x0, y0 < 0.02 ? 0 : y0, x1 > 0.98 ? 1 : x1, y1 > 0.98 ? 1 : y1];
    return c[2] - c[0] < 0.3 || c[3] - c[1] < 0.3 ? [0, 0, 1, 1] : c;   // a dark video, not bars
  } finally { v.removeAttribute('src'); v.load(); }
}
function sizeOver() {
  const v = S.videoEl, o = S.over; if (!v || !o) return;
  const r = v.getBoundingClientRect(); const dpr = Math.min(2, devicePixelRatio || 1);
  o.width = Math.round(r.width * dpr); o.height = Math.round(r.height * dpr); o.style.width = r.width + 'px'; o.style.height = r.height + 'px';
}
/** A pointer position as fractions of the video frame (not the stage), so points can sit out in the margins too. */
function stageXY(e) {
  const r = S.over.getBoundingClientRect(), cr = contentRect(r.width, r.height);
  return [clamp((e.clientX - r.left - cr.x) / cr.w, -cr.x / cr.w, (r.width - cr.x) / cr.w), clamp((e.clientY - r.top - cr.y) / cr.h, -cr.y / cr.h, (r.height - cr.y) / cr.h)];
}
function onStage(e) {
  const c = S.cues[S.sel]; if (!c) { toast('Select a cue first (or scan to find some)', ''); return; }
  const p = stageXY(e);
  const r = S.over.getBoundingClientRect(), cr = contentRect(r.width, r.height);
  const near = (q) => q && Math.hypot((q[0] - p[0]) * cr.w, (q[1] - p[1]) * cr.h) < 14;
  if (near(c.from)) { S.drag = 'from'; return; } if (near(c.to)) { S.drag = 'to'; return; } if (near(c.via)) { S.drag = 'via'; return; }
  if (!c.from || S.aim === 'from') { c.from = p; S.aim = 'to'; }
  else if (!c.to || S.aim === 'to') { c.to = p; S.aim = c.kind === 'deflect' ? 'via' : null; }
  else if (c.kind === 'deflect') { c.via = p; S.aim = null; }
  else { c.from = p; S.aim = 'to'; }
  c.edited = true; paintCues();
}
function onStageMove(e) { if (!S.drag) return; const c = S.cues[S.sel]; if (!c) return; c[S.drag] = stageXY(e); c.edited = true; }
const LOOK_RGB = { red: '255,42,26', green: '60,255,74', blue: '58,140,255', yellow: '255,210,30', purple: '178,77,255', white: '220,239,255' };
function drawOverlay() {
  if (!S) return;
  S.raf = requestAnimationFrame(drawOverlay);
  const v = S.videoEl, o = S.over; if (!v || !o || !o.isConnected) return;
  if (o.width === 0 || Math.abs(o.getBoundingClientRect().width - v.getBoundingClientRect().width) > 2) sizeOver();
  const g = o.getContext('2d'), W = o.width, H = o.height, now = v.currentTime;
  g.clearRect(0, 0, W, H);
  const cr = contentRect(W, H), cp = S.crop;
  const P = (p) => [cr.x + p[0] * cr.w, cr.y + p[1] * cr.h];
  const bolt = (a, b, p, rgb, k) => {   // a bolt at progress p (0..1) along a→b, length ~14 % of the path
    const len = 0.14, p0 = Math.max(0, p - len), [ax, ay] = P(a), [bx, by] = P(b);
    const x0 = ax + (bx - ax) * p0, y0 = ay + (by - ay) * p0, x1 = ax + (bx - ax) * p, y1 = ay + (by - ay) * p;
    g.lineCap = 'round';
    g.strokeStyle = `rgba(${rgb},.35)`; g.lineWidth = 26 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = `rgba(${rgb},.9)`; g.lineWidth = 10 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = 'rgba(255,255,255,.95)'; g.lineWidth = 4 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  };
  const spark = (at, p, rgb) => { if (at[0] < cp[0] || at[0] > cp[2] || at[1] < cp[1] || at[1] > cp[3]) return; const [x, y] = P(at), r = (10 + p * 70) * (cr.h / 720); g.fillStyle = `rgba(${rgb},${0.8 * (1 - p)})`; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); g.fillStyle = `rgba(255,255,255,${0.9 * (1 - p)})`; g.beginPath(); g.arc(x, y, r * 0.4, 0, Math.PI * 2); g.fill(); };
  const k = cr.h / 720;
  // bolts and sparks only exist inside the picture: black margins (letterbox or burned-in bars) hide them
  g.save(); g.beginPath();
  const [px0, py0] = P([cp[0], cp[1]]), [px1, py1] = P([cp[2], cp[3]]);
  g.rect(px0, py0, px1 - px0, py1 - py0); g.clip();
  if (!S.previewOff) for (const c of S.cues) {
    if (c.skip || !c.from || !c.to) continue;
    const rgb = LOOK_RGB[c.look] || LOOK_RGB.red, T = times(c);
    if (now >= T.s && now <= T.m) bolt(c.from, c.to, (now - T.s) / Math.max(1e-3, T.m - T.s), rgb, k);
    if ((c.kind === 'hit' || c.kind === 'deflect') && now >= T.m && now <= T.m + 0.16) spark(c.to, (now - T.m) / 0.16, rgb);
    if (c.kind === 'deflect' && c.via && now >= T.m && now <= T.e) bolt(c.to, c.via, (now - T.m) / Math.max(1e-3, T.e - T.m), rgb, k);
  }
  g.restore();
  if (cp[0] > 0 || cp[1] > 0 || cp[2] < 1 || cp[3] < 1) { g.setLineDash([3, 5]); g.strokeStyle = 'rgba(244,239,230,.25)'; g.lineWidth = 1; g.strokeRect(px0 + 0.5, py0 + 0.5, px1 - px0 - 1, py1 - py0 - 1); g.setLineDash([]); }
  // the selected cue's path and handles
  const c = S.cues[S.sel];
  if (c && (c.from || c.to)) {
    const rgb = LOOK_RGB[c.look] || LOOK_RGB.red;
    g.setLineDash([6, 6]); g.strokeStyle = `rgba(${rgb},.7)`; g.lineWidth = 2;
    if (c.from && c.to) { g.beginPath(); g.moveTo(...P(c.from)); g.lineTo(...P(c.to)); g.stroke(); }
    if (c.kind === 'deflect' && c.to && c.via) { g.beginPath(); g.moveTo(...P(c.to)); g.lineTo(...P(c.via)); g.stroke(); }
    g.setLineDash([]);
    const dot = (p, label, fill) => { if (!p) return; const [x, y] = P(p); g.fillStyle = fill; g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.fill(); g.fillStyle = '#07060c'; g.font = 'bold 10px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(label, x, y); };
    dot(c.from, 'A', '#f4efe6'); dot(c.to, 'B', `rgb(${rgb})`); if (c.kind === 'deflect') dot(c.via, 'C', '#c8ff3a');
  }
  // the timeline strip
  const tl = document.getElementById('sb-timeline');
  if (tl && v.duration) {
    const dpr = Math.min(2, devicePixelRatio || 1), tw = tl.clientWidth, th = tl.clientHeight;
    if (tl.width !== Math.round(tw * dpr)) { tl.width = Math.round(tw * dpr); tl.height = Math.round(th * dpr); }
    const tg = tl.getContext('2d'); tg.setTransform(dpr, 0, 0, dpr, 0, 0); tg.clearRect(0, 0, tw, th);
    tg.fillStyle = 'rgba(244,239,230,.06)'; tg.fillRect(0, 0, tw, th);
    const [va, vb] = viewSpan(), X = (s) => ((s - va) / (vb - va)) * tw;
    // frame ticks once zoomed in far enough to tell frames apart
    const fpx = tw / ((vb - va) * fpsOf());
    if (fpx >= 5) { tg.fillStyle = 'rgba(244,239,230,.14)'; for (let f = Math.ceil(va * fpsOf()); f / fpsOf() <= vb; f++) tg.fillRect(Math.round(X(f / fpsOf())), th - 5, 1, 5); }
    S.cues.forEach((q, i) => {
      const T = times(q), on = i === S.sel, x0 = X(T.s), x1 = X(T.e), xm = X(T.m);
      if (x1 < -8 || x0 > tw + 8) return;
      const col = q.skip ? 'rgba(244,239,230,.3)' : `rgba(${LOOK_RGB[q.look] || LOOK_RGB.red},${on ? 1 : 0.75})`;
      const y0 = on ? 4 : th * 0.35, hh = on ? th - 8 : th * 0.45;
      tg.globalAlpha = on ? 0.45 : 0.3; tg.fillStyle = col; tg.fillRect(x0, y0, Math.max(2, x1 - x0), hh); tg.globalAlpha = 1;
      tg.fillStyle = col; tg.fillRect(x0 - 1, y0, 2, hh);
      if (q.kind === 'deflect') tg.fillRect(xm - 1, y0, 2, hh);
      if (q.kind !== 'shot' || on) tg.fillRect(x1 - 1, y0, 2, hh);
      if (on) {   // grab handles
        tg.fillStyle = '#f4efe6';
        for (const x of q.kind === 'deflect' ? [x0, xm, x1] : [x0, x1]) tg.fillRect(x - 3, th / 2 - 6, 6, 12);
      }
    });
    tg.fillStyle = '#fff'; tg.fillRect(X(now) - 1, 0, 2, th);
    if (S.view) { tg.fillStyle = 'rgba(244,239,230,.55)'; tg.font = '10px sans-serif'; tg.textBaseline = 'top'; tg.fillText(`${fmtT(va)} – ${fmtT(vb)}`, 4, 2); }
  }
}

// ---------------------------------------------------------------------------------------------------- cue timing
// A cue has a start (t), a landing / deflect point (t + dur) and, for a deflect, an end (t + dur + out).
// Shots and hits end where they land, so they have just a start and an end.
const r3 = (n) => Math.round(n * 1000) / 1000;
function times(c) {
  const s = c.t, m = c.t + (c.dur || 0.28);
  return { s, m, e: c.kind === 'deflect' ? m + (c.out || (c.dur || 0.28) * 0.8) : m };
}
/** Moves one of a cue's times (s, m, e) or the whole cue ('move', to a new start) without letting them cross. */
function setTime(c, which, v) {
  const T = times(c), f = 1 / fpsOf(), D = S.comp?.duration || S.videoEl?.duration || 1e9, dfl = c.kind === 'deflect';
  if (!Number.isFinite(v)) return;
  if (which === 'move') { const d = clamp(v - T.s, -T.s, D - T.e); T.s += d; T.m += d; T.e += d; }
  else if (which === 's') T.s = clamp(v, 0, (dfl ? T.m : T.e) - f);
  else if (which === 'm') T.m = clamp(v, T.s + f, T.e - f);
  else if (which === 'e') { T.e = clamp(v, (dfl ? T.m : T.s) + f, D); if (!dfl) T.m = T.e; }
  c.t = r3(T.s); c.dur = r3(T.m - T.s); if (dfl) c.out = r3(T.e - T.m);
  c.edited = true;
}
/** Keeps the sheet in time order after a retime, with the same cue still selected. */
function commitTiming(c) {
  S.cues.sort((a, b) => a.t - b.t); S.sel = S.cues.indexOf(c); paintCues();
}
const snap = (s) => Math.round(s * fpsOf()) / fpsOf();
function showAt(s) { const v = S.videoEl; if (!v) return; v.pause(); v.currentTime = clamp(s, 0, v.duration || s); }

// the timeline: zoom with the wheel, drag a cue's handles to retime it, drag its body to move it, click to seek
function viewSpan() {
  const D = S.videoEl?.duration || 1;
  if (!S.view) return [0, D];
  return [Math.max(0, S.view[0]), Math.min(D, S.view[1])];
}
function tlTime(e) { const r = e.currentTarget.getBoundingClientRect(), [a, b] = viewSpan(); return a + clamp((e.clientX - r.left) / r.width, 0, 1) * (b - a); }
function onTimelineDown(e) {
  const v = S.videoEl; if (!v?.duration) return;
  const el = e.currentTarget, r = el.getBoundingClientRect(), [a, b] = viewSpan(), X = (s) => ((s - a) / (b - a)) * r.width, x = e.clientX - r.left;
  el.setPointerCapture(e.pointerId);
  const t = tlTime(e);
  const sel = S.cues[S.sel];
  if (sel) {   // a handle of the selected cue?
    const T = times(sel);
    const hits = (sel.kind === 'deflect' ? ['s', 'm', 'e'] : ['s', 'e']).map((k) => [k, Math.abs(X(T[k]) - x)]).filter(([, d]) => d <= 7).sort((p, q) => p[1] - q[1]);
    if (hits.length) { S.tdrag = { cue: sel, which: hits[0][0] }; return; }
  }
  // the body of a cue: select it and get ready to move it
  const i = S.cues.findIndex((q) => { const T = times(q); return x >= X(T.s) - 3 && x <= X(T.e) + 3; });
  if (i >= 0) { select(i); S.tdrag = { cue: S.cues[i], which: 'move', grab: t - S.cues[i].t, x0: x, moved: false, t }; return; }
  S.tdrag = { which: 'seek' }; showAt(t);
}
function onTimelineMove(e) {
  const d = S.tdrag; if (!d) { const el = e.currentTarget, sel = S.cues[S.sel]; if (sel && S.videoEl?.duration) { const r = el.getBoundingClientRect(), [a, b] = viewSpan(), x = e.clientX - r.left, T = times(sel); el.style.cursor = (sel.kind === 'deflect' ? [T.s, T.m, T.e] : [T.s, T.e]).some((s) => Math.abs(((s - a) / (b - a)) * r.width - x) <= 7) ? 'ew-resize' : 'pointer'; } return; }
  const t = tlTime(e);
  if (d.which === 'seek') { showAt(t); return; }
  if (d.which === 'move') {
    if (!d.moved && Math.abs(e.clientX - e.currentTarget.getBoundingClientRect().left - d.x0) < 4) return;
    d.moved = true; setTime(d.cue, 'move', snap(t - d.grab)); showAt(d.cue.t); return;
  }
  setTime(d.cue, d.which, snap(t)); showAt(times(d.cue)[d.which]);
}
function onTimelineUp() {
  const d = S.tdrag; S.tdrag = null; if (!d) return;
  if (d.which === 'move' && !d.moved) { showAt(d.t); return; }
  if (d.cue) { commitTiming(d.cue); saveSheet(); }
}
function onTimelineWheel(e) {
  const D = S.videoEl?.duration; if (!D) return;
  e.preventDefault();
  const [a, b] = viewSpan(), r = e.currentTarget.getBoundingClientRect(), u = clamp((e.clientX - r.left) / r.width, 0, 1), at = a + u * (b - a);
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const shift = (e.deltaX / r.width) * (b - a); const na = clamp(a + shift, 0, D - (b - a)); S.view = [na, na + (b - a)]; return; }
  const span = clamp((b - a) * (e.deltaY > 0 ? 1.25 : 0.8), 8 / fpsOf(), D);
  if (span >= D - 1e-6) { S.view = null; return; }
  const na = clamp(at - u * span, 0, D - span); S.view = [na, na + span];
}

// ---------------------------------------------------------------------------------------------------- detection
function detectCard() {
  const sens = h('input', { type: 'range', min: 0.4, max: 1.6, step: 0.05, value: S.sens, oninput: (e) => { S.sens = Number(e.target.value); } });
  return h('div.card', h('div.card-head', h('h3', h('span.step', '3'), 'Find the shots')),
    h('p.muted', 'The sound is scanned for short bright bursts with a sharp attack and a falling pitch, the signature of a blaster. Turn the sensitivity up if shots are missed, down if speech and hits sneak in.'),
    h('label.sb-sens', h('span', 'Sensitivity'), sens),
    h('div.row', button('Scan the sound', { shape: 'blob', kind: 'primary', size: 'sm', onclick: scanAudio, disabled: !S.video }),
      button('Scan the picture too', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: scanVideo, disabled: !S.video, title: 'Looks for flashes of light frame by frame (slower)' }),
      button('Add a cue here', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { if (!S.videoEl) return; S.cues.push(newCue(S.videoEl.currentTime, 0.6, 'hand')); S.cues.sort((a, b) => a.t - b.t); autoAim(); S.sel = S.cues.findIndex((c) => c.src === 'hand' && Math.abs(c.t - S.videoEl.currentTime) < 0.01); paintCues(); }, disabled: !S.video })),
    h('div#sb-scan', { style: { marginTop: '0.6rem' } }),
  );
}
function newCue(t, score, src) { return { id: 0, t: Math.round(t * 1000) / 1000, dur: 0.28, score, src, kind: 'shot', look: S.look, from: null, to: null, via: null, skip: false, note: '' }; }
function renumber() { S.cues.forEach((c, i) => { c.id = i + 1; }); }
async function monoSamples() {
  const ctx = getCtx();
  let buf;
  try { buf = await ctx.decodeAudioData(await fetch(`/api/saber/stream/${S.video.id}`).then((r) => r.arrayBuffer())); }
  catch { if (!S.status?.ffmpeg) throw new Error('This browser could not decode the video\'s sound, and ffmpeg is not installed to help'); buf = await ctx.decodeAudioData(await fetch(`/api/saber/audio/${S.video.id}`).then((r) => r.arrayBuffer())); }
  const ch = buf.numberOfChannels, out = new Float32Array(buf.length);
  for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) out[i] += d[i] / ch; }
  return { samples: out, sampleRate: buf.sampleRate };
}
async function scanAudio() {
  if (!S.video || S.scanning) return;
  const box = document.getElementById('sb-scan'); S.scanning = true;
  box.replaceChildren(progressBar({ phase: 'decoding the sound', done: 0, total: 1, status: 'running' }));
  try {
    const { samples, sampleRate } = await monoSamples();
    const w = new Worker('/workers/blaster.js');
    const res = await new Promise((resolve, reject) => {
      w.onmessage = (e) => { if (e.data.progress != null) box.replaceChildren(progressBar({ phase: 'listening for blasters', done: Math.round(e.data.progress * 100), total: 100, status: 'running' })); else resolve(e.data); };
      w.onerror = (e) => reject(new Error(e.message));
      w.postMessage({ samples, sampleRate, sensitivity: S.sens, minGap: 0.12 }, [samples.buffer]);
    });
    w.terminate();
    const keep = S.cues.filter((c) => c.src !== 'audio');
    const found = res.cues.map((q) => Object.assign(newCue(q.t, q.score, 'audio'), { dur: q.dur, traits: q }));
    S.cues = [...keep, ...found].sort((a, b) => a.t - b.t);
    autoAim();
    S.sel = S.cues.length ? 0 : -1;
    box.replaceChildren(h('p.ok', `${found.length} shot${found.length === 1 ? '' : 's'} heard. Scores show how sure the scan is; keep, drop or re-aim each one below.`));
    paintCues();
  } catch (e) { box.replaceChildren(h('p.bad', e.message)); }
  S.scanning = false;
}
/** Looks for flashes: a jump in brightness between frames sampled ten times a second. */
async function scanVideo() {
  if (!S.video || S.scanning) return;
  const box = document.getElementById('sb-scan'); S.scanning = true;
  const v = S.hidden; const cv = document.createElement('canvas'); cv.width = 64; cv.height = 36; const g = cv.getContext('2d', { willReadFrequently: true });
  try {
    await new Promise((res) => { if (v.readyState >= 1) res(); else v.addEventListener('loadedmetadata', res, { once: true }); });
    const dur = v.duration, step = 0.1, lum = [];
    for (let t = 0; t < dur; t += step) {
      await seekTo(v, t); g.drawImage(v, 0, 0, 64, 36);
      const d = g.getImageData(0, 0, 64, 36).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11; lum.push(s / (d.length / 4));
      if (lum.length % 20 === 0) box.replaceChildren(progressBar({ phase: 'watching for flashes', done: Math.round((t / dur) * 100), total: 100, status: 'running' }));
    }
    const found = [];
    for (let i = 2; i < lum.length - 1; i++) {
      const base = (lum[i - 1] + lum[i - 2]) / 2, jump = (lum[i] - base) / (base + 8);
      if (jump > 0.22 * (2 - S.sens) && lum[i] >= lum[i + 1]) { found.push(Object.assign(newCue(i * step, Math.min(1, jump), 'flash'), { dur: 0.25 })); i += 2; }
    }
    // a flash within 150 ms of a heard shot confirms it rather than adding a second cue
    const merged = [];
    for (const f of found) { const near = S.cues.find((c) => Math.abs(c.t - f.t) < 0.15); if (near) { near.score = Math.min(1, near.score + 0.2); near.flash = true; } else merged.push(f); }
    S.cues = [...S.cues, ...merged].sort((a, b) => a.t - b.t); autoAim();
    box.replaceChildren(h('p.ok', `${found.length} flash${found.length === 1 ? '' : 'es'} seen, ${found.length - merged.length} of them on shots already heard.`));
    paintCues();
  } catch (e) { box.replaceChildren(h('p.bad', e.message)); }
  S.scanning = false;
}
function seekTo(v, t) { return new Promise((res) => { const done = () => { v.removeEventListener('seeked', done); res(); }; v.addEventListener('seeked', done); v.currentTime = t; }); }
/** First guesses: shots come in from the left or the right edge, aimed at the middle. Claude or you refine them. */
function autoAim() {
  S.cues.forEach((c, i) => { if (!c.from) { const left = i % 2 === 0; c.from = [left ? S.crop[0] : S.crop[2], 0.45 + Math.random() * 0.2]; c.to = [0.5 + (left ? 0.05 : -0.05), 0.45]; if (c.kind === 'deflect') c.via = [left ? 1 : 0, 0.05]; } });
  renumber();
}

// ---------------------------------------------------------------------------------------------------- the cue sheet
function cuesCard() {
  return h('div.card', h('div.card-head', h('h3', h('span.step', '4'), 'The cue sheet'),
    h('div.row', h('label.sb-look', 'colour for new cues ', h('select.gsel', { onchange: (e) => { S.look = e.target.value; } }, Object.entries(S.status?.looks || {}).map(([k, l]) => h('option', { value: k, selected: k === S.look }, l.label)))),
      button('Apply colour to all', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { for (const c of S.cues) c.look = S.look; paintCues(); } }),
      button('Clear all', { shape: 'leaf', kind: 'danger', size: 'sm', onclick: () => { S.cues = []; S.sel = -1; paintCues(); } }))),
    h('div#sb-cues'));
}
function paintCues() {
  const box = document.getElementById('sb-cues'); if (!box) return;
  const top = box.querySelector('.sb-cuelist')?.scrollTop || 0;
  renumber(); clear(box); saveSheet();
  if (!S.cues.length) { box.append(h('p.muted', 'No cues yet. Scan the sound, or add one by hand at the current frame.')); return; }
  box.append(cueRows());
  box.querySelector('.sb-cuelist').scrollTop = top;
}
/** The timing editor of the selected cue: each time can be typed, stepped a frame at a time, or set to the playhead. */
function timingRow(c) {
  const T = times(c), dfl = c.kind === 'deflect', f = 1 / fpsOf();
  const apply = (k, v) => { setTime(c, k, v); showAt(k === 'move' ? c.t : times(c)[k]); commitTiming(c); };
  const field = (k, label, tip) => h('div.sb-tf', { title: tip },
    h('button.sb-tl', { onclick: () => showAt(T[k]), title: 'Show this frame' }, label),
    h('button.gbtn.sm', { onclick: () => apply(k, snap(T[k]) - f), title: 'One frame earlier' }, '◀'),
    h('input.input', { type: 'number', step: 'any', min: 0, value: T[k].toFixed(3), onchange: (e) => apply(k, Number(e.target.value)) }),
    h('button.gbtn.sm', { onclick: () => apply(k, snap(T[k]) + f), title: 'One frame later' }, '▶'),
    h('button.gbtn.sm', { onclick: () => apply(k, S.videoEl?.currentTime ?? T[k]), title: 'Set to the frame showing now' }, '⌖'));
  return h('div.sb-timing',
    field('s', 'Start', 'When the bolt appears'),
    dfl ? field('m', 'Deflect', 'When it meets the blade and bounces off') : null,
    field('e', c.kind === 'hit' ? 'Impact' : 'End', c.kind === 'hit' ? 'When it lands (the spark)' : dfl ? 'When the ricochet is gone' : 'When it reaches B'),
    h('div.sb-tf', { title: 'Slide the whole cue, keeping its length' }, h('span.sb-tl', 'Move'),
      h('button.gbtn.sm', { onclick: () => apply('move', snap(c.t) - f) }, '◀'),
      h('span.sb-len', `${Math.round((T.e - T.s) * fpsOf())} fr · ${(T.e - T.s).toFixed(3)} s`),
      h('button.gbtn.sm', { onclick: () => apply('move', snap(c.t) + f) }, '▶')));
}
function cueRows() {
  const looks = S.status?.looks || {};
  return (h('div.sb-cuelist', S.cues.map((c, i) => h('div.sb-cue', { class: `${i === S.sel ? 'on' : ''} ${c.skip ? 'skip' : ''}`, style: { '--dc': `rgb(${LOOK_RGB[c.look] || LOOK_RGB.red})` }, onclick: (e) => { if (e.target.closest('select, input, button')) return; select(i); } },
    h('button.sb-keep', { class: c.skip ? '' : 'on', title: 'Keep / drop', onclick: () => { c.skip = !c.skip; paintCues(); } }, c.skip ? '○' : '●'),
    h('b.sb-num', String(c.id)),
    h('button.sb-t', { onclick: () => select(i, true), title: 'Jump the video here' }, fmtT(c.t)),
    h('span.sb-score', { title: c.traits ? `attack ${c.traits.attack} · bright ${c.traits.brightness} · sweep ${c.traits.sweep}` : '' }, c.src === 'hand' ? 'hand' : c.src === 'flash' ? 'flash' : `${Math.round(c.score * 100)}%${c.flash ? ' ✦' : ''}`),
    h('select.gsel', { value: c.kind, onchange: (e) => { c.kind = e.target.value; if (c.kind === 'deflect' && !c.via) c.via = [c.from && c.from[0] < 0.5 ? 1 : 0, 0.05]; paintCues(); } }, Object.entries(KINDS).map(([k, l]) => h('option', { value: k, selected: k === c.kind }, l))),
    h('select.gsel', { onchange: (e) => { c.look = e.target.value; paintCues(); } }, Object.entries(looks).map(([k, l]) => h('option', { value: k, selected: k === c.look }, l.label))),
    h('span.sb-dur', { title: 'Start to end' }, `${(times(c).e - c.t).toFixed(2)} s`),
    h('div.row.sb-aim', h('button.gbtn.sm', { class: S.sel === i && S.aim === 'from' ? 'on' : '', onclick: () => { select(i); S.aim = 'from'; } }, 'A'), h('button.gbtn.sm', { class: S.sel === i && S.aim === 'to' ? 'on' : '', onclick: () => { select(i); S.aim = 'to'; } }, 'B'), c.kind === 'deflect' ? h('button.gbtn.sm', { class: S.sel === i && S.aim === 'via' ? 'on' : '', onclick: () => { select(i); S.aim = 'via'; } }, 'C') : null),
    h('button.gbtn.sm', { onclick: () => { S.cues.splice(i, 1); if (S.sel >= S.cues.length) S.sel = S.cues.length - 1; paintCues(); }, title: 'Delete' }, '✕'),
    c.note ? h('small.sb-note', c.note) : null,
    i === S.sel ? timingRow(c) : null,
  ))));
}
function select(i, seek) {
  const changed = S.sel !== i;
  S.sel = i; S.aim = null;
  const c = S.cues[i];
  if (S.videoEl && c && (seek || (changed && S.videoEl.paused))) showAt(c.t + (c.dur || 0.28) * 0.5);
  if (changed) paintCues();
}

// ---------------------------------------------------------------------------------------------------- Claude
function claudeCard() {
  const ok = !!S.status?.claude?.configured;
  const notes = h('textarea.input', { placeholder: 'Anything Claude should know: who is shooting from where, what colour the blasters are, which cues to leave alone…', rows: 3 });
  const q = h('input.input', { placeholder: 'or ask a question about the edit…' });
  return h('div.card', h('div.card-head', h('h3', h('span.step', '5'), 'Claude checks the plan'), h('span.muted', ok ? `${S.status.claude.model}` : 'no API key yet')),
    h('p.muted', 'Claude gets one frame per cue and the sheet. It drops cues that are not shots, aims each bolt at the blade or the body from where the shooter would be, decides deflects and colours, and explains each call in a line.'),
    notes,
    h('div.row', { style: { marginTop: '0.5rem' } },
      button('Plan the shots', { shape: 'blob', kind: 'prism', size: 'sm', onclick: () => plan(notes.value), disabled: !ok }),
      button('Apply the plan', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: applyPlan, disabled: !S.plan })),
    h('div.row', { style: { marginTop: '0.5rem' } }, q, button('Ask', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => ask(q.value), disabled: !ok })),
    h('div#sb-plan', { style: { marginTop: '0.6rem' } }, S.plan ? planView(S.plan) : null),
    ok ? null : h('p.muted', { style: { marginTop: '0.5rem' } }, 'Put an Anthropic API key on the Connect tab (or sign in with `ant auth login`) to switch this on.'),
  );
}
async function frameAt(t, width = 512) {
  const v = S.hidden; await seekTo(v, clamp(t, 0, v.duration - 0.02));
  const cv = document.createElement('canvas'); const k = width / v.videoWidth; cv.width = width; cv.height = Math.round(v.videoHeight * k);
  cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', 0.72).split(',')[1];
}
async function plan(notes) {
  const kept = S.cues.filter((c) => !c.skip);
  if (!kept.length) { toast('Scan first, or add cues by hand', 'bad'); return; }
  if (kept.length > 24) { toast('Claude looks at 24 cues at a time; drop some or split the video', 'bad'); return; }
  const box = document.getElementById('sb-plan'); box.replaceChildren(progressBar({ phase: 'grabbing a frame per cue', done: 0, total: kept.length, status: 'running' }));
  try {
    const frames = [];
    for (const c of kept) { frames.push({ id: c.id, t: c.t + (c.dur || 0.28) * 0.4, jpeg: await frameAt(c.t + (c.dur || 0.28) * 0.4) }); box.replaceChildren(progressBar({ phase: 'grabbing a frame per cue', done: frames.length, total: kept.length, status: 'running' })); }
    box.replaceChildren(progressBar({ phase: 'Claude is looking', done: 0, total: 0, status: 'running' }));
    S.plan = await api.post('/api/saber/claude', { mode: 'plan', frames, cues: kept.map((c) => ({ id: c.id, t: c.t, dur: c.dur, score: c.score, kind: c.kind, look: c.look, from: c.from, to: c.to })), comp: S.comp, notes });
    box.replaceChildren(planView(S.plan));
    document.querySelectorAll('#sb-body .btn').forEach((b) => { if (b.textContent === 'Apply the plan') b.disabled = false; });
    toast('Claude has a plan. Read it, then apply it.', 'ok');
  } catch (e) { box.replaceChildren(h('p.bad', e.message)); }
}
function planView(p) {
  return h('div.sb-planview', h('p', p.summary), h('ul.list', (p.cues || []).map((c) => h('li', h('div', { style: { minWidth: 0 } }, h('div.name', `#${c.id} · ${c.keep ? c.kind : 'drop'} · ${c.look} · ${Math.round(c.confidence * 100)}%`), h('div.meta', { style: { whiteSpace: 'normal' } }, c.note))))),
    p.usage ? h('p.muted', { style: { fontSize: '0.72rem', marginTop: '0.4rem' } }, `${p.model} · ${p.usage.input_tokens} in / ${p.usage.output_tokens} out`) : null);
}
function applyPlan() {
  if (!S.plan) return;
  for (const d of S.plan.cues || []) {
    const c = S.cues.find((x) => x.id === d.id); if (!c) continue;
    c.skip = !d.keep; c.kind = d.kind; c.look = d.look; c.from = d.from; c.to = d.to; c.via = d.via; c.dur = d.dur || c.dur; c.note = d.note;
  }
  paintCues(); toast('Plan applied. Scrub through and check the aim.', 'ok');
}
async function ask(question) {
  if (!question.trim()) return;
  const box = document.getElementById('sb-plan'); box.replaceChildren(progressBar({ phase: 'asking', done: 0, total: 0, status: 'running' }));
  try {
    const t = S.videoEl ? S.videoEl.currentTime : 0;
    const r = await api.post('/api/saber/claude', { mode: 'ask', question, frames: S.hidden && S.hidden.duration ? [{ t, jpeg: await frameAt(t) }] : [], cues: S.cues.map((c) => ({ id: c.id, t: c.t, kind: c.kind, look: c.look, skip: c.skip })), comp: S.comp || { width: 0, height: 0, duration: 0 } });
    box.replaceChildren(h('div.callout.info', r.answer));
  } catch (e) { box.replaceChildren(h('p.bad', e.message)); }
}

// ---------------------------------------------------------------------------------------------------- build + render
function buildCard() {
  const name = h('input.input', { value: S.name, oninput: (e) => { S.name = e.target.value; } });
  const fmt = h('select.gsel', ['h264', 'prores', 'webm', 'hevc'].map((f) => h('option', { value: f }, f)));
  return h('div.card', h('div.card-head', h('h3', h('span.step', '6'), 'Build it in EffectCraft')),
    h('div.field', h('label', 'Project name'), name),
    h('div.row', { style: { marginTop: '0.6rem' } },
      button('Build the project', { shape: 'blob', kind: 'primary', onclick: build, disabled: !S.video || !S.status?.effectcraft }),
      fmt, button('Render', { shape: 'shard', kind: 'ghost', size: 'sm', onclick: () => renderMovie(fmt.value), disabled: !S.project }),
      button('Open in EffectCraft', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: openApp, disabled: !S.project })),
    h('div#sb-jobs', { style: { marginTop: '0.8rem' } }),
  );
}
async function build() {
  const kept = S.cues.filter((c) => !c.skip && c.from && c.to);
  if (!kept.length) { toast('Nothing to build: every cue is dropped or un-aimed', 'bad'); return; }
  try {
    const r = await api.post('/api/saber/build', { videoId: S.video.id, name: S.name, comp: { ...S.comp, crop: S.crop }, cues: S.cues.map((c) => ({ ...c, traits: undefined })) });
    S.project = r.project; follow(r.job); toast('Building…');
  } catch (e) { toast(e.message, 'bad'); }
}
async function renderMovie(format) {
  if (!S.project) return;
  try { const r = await api.post('/api/saber/render', { project: S.project, format }); follow(r.job); toast(`Rendering to ${r.out}`); } catch (e) { toast(e.message, 'bad'); }
}
async function openApp() { try { const r = await api.post('/api/saber/open', { project: S.project }); toast(`EffectCraft is opening with its control channel on port ${r.port}`, 'ok'); } catch (e) { toast(e.message, 'bad'); } }
function follow(id) {
  if (S.watchers.has(id)) return;
  S.watchers.set(id, watchJob(id, (job) => {
    S.jobs.set(id, job); paintJobs();
    if (job.status !== 'running') { S.watchers.get(id)?.(); S.watchers.delete(id); if (job.status === 'done') toast(`${job.label}: done`, 'ok'); else toast(`${job.label}: ${job.error}`, 'bad'); refresh().then(() => { if (S.tab === 'projects') render(); }); }
  }));
}
function paintJobs() {
  const box = document.getElementById('sb-jobs'); if (!box) return;
  clear(box);
  for (const job of [...S.jobs.values()].reverse()) {
    const r = job.result;
    box.append(h('div.job', h('div.job-title', h('span', { class: `status ${job.status}` }, job.status), h('b', job.label), h('span.muted', timeAgo(job.started))), progressBar(job),
      job.error ? h('div.callout', { style: { borderColor: 'var(--bad)' } }, job.error) : null,
      r?.preview ? h('div', h('img.sb-preview', { src: `/api/saber/file?path=${encodeURIComponent(r.preview)}&t=${Date.now()}`, alt: 'preview frame' }), h('p.muted', `${r.cues} bolt cue${r.cues === 1 ? '' : 's'} · ${r.commands} EffectCraft commands · preview at ${r.previewAt.toFixed(2)} s · ${r.project}`)) : null,
      r?.out ? h('p.ok', `Saved: ${r.out}`) : null,
      h('details.fold', h('summary', `log (${job.logs.length})`), h('div.log', job.logs.map((l) => h('div', l.msg))))));
  }
}

// ---------------------------------------------------------------------------------------------------- projects
function projectsTab() {
  const list = S.status?.projects || [];
  return h('div.card', h('div.card-head', h('h3', 'Projects'), h('span.muted.mono', S.status?.workDir || '')),
    list.length ? h('ul.list', list.map((p) => h('li', h('div', { style: { minWidth: 0 } }, h('div.name', p.name), h('div.meta', `${fmtBytes(p.size)} · ${timeAgo(p.mtime)}`)),
      h('div.row',
        p.cues ? button('Load cues', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { const d = await fetch(`/api/saber/file?path=${encodeURIComponent(p.cues)}`).then((r) => r.json()); let v = S.videos.find((x) => x.file === d.video); if (!v) { const a = await api.post('/api/saber/videos', { file: d.video }); S.videos = a.videos; v = S.videos.find((x) => x.id === a.id); } if (!v) { toast('The video of that project is gone', 'bad'); return; } S.tab = 'edit'; pickVideo(v); S.cues = d.cues || []; S.name = p.name; S.project = p.file; render(); } catch (e) { toast(e.message, 'bad'); } } }) : null,
        button('Open', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => api.post('/api/saber/open', { project: p.file }).then(() => toast('Opening in EffectCraft', 'ok')).catch((e) => toast(e.message, 'bad')) }),
        button('Render', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: async () => { S.project = p.file; S.tab = 'edit'; render(); renderMovie('h264'); } }),
        button('✕', { shape: 'leaf', kind: 'danger', size: 'sm', onclick: async () => { if (!confirm(`Delete ${p.name} and its renders?`)) return; await api.del(`/api/saber/projects/${encodeURIComponent(p.name)}`); await refresh(); render(); } }),
      )))) : h('p.muted', 'No projects yet. Build one on the Edit tab.'));
}

// ---------------------------------------------------------------------------------------------------- connect
function connectTab() {
  const st = S.status || {};
  const ecPath = h('input.input', { value: st.effectcraft || '', placeholder: 'C:\\Users\\you\\AppData\\Local\\Programs\\ArtCraft\\EffectCraft\\effectcraft-cli.exe' });
  const work = h('input.input', { value: st.workDir || '' });
  const folders = h('textarea.input', { value: (st.videoFolders || []).join('\n'), rows: 3 });
  const port = h('input.input', { type: 'number', value: st.controlPort || 9877, style: { width: '110px' } });
  const key = h('input.input', { type: 'password', placeholder: st.claude?.keyHint ? `saved (…${st.claude.keyHint.slice(-4)}) — paste to replace` : 'sk-ant-…', autocomplete: 'off' });
  const model = h('select.gsel', ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-haiku-5-5'].map((m) => h('option', { value: m, selected: m === st.claude?.model }, m)));
  const save = async () => {
    try { await api.post('/api/saber/settings', { effectcraft: ecPath.value, workDir: work.value, videoFolders: folders.value.split('\n'), controlPort: Number(port.value) || 9877, claudeKey: key.value.trim() || undefined, claudeModel: model.value }); key.value = ''; toast('Saved', 'ok'); await refresh(); render(); } catch (e) { toast(e.message, 'bad'); }
  };
  const method = h('input.input', { value: 'engine.commands', style: { width: '200px' } }), params = h('input.input', { value: '{}' }), out = h('div.log', 'the reply shows here');
  return h('div.grid.two',
    h('div.card.stack',
      h('h3', 'EffectCraft'),
      st.effectcraft ? h('div.callout.info', h('b', st.engine ? `effectcraft-cli ${st.engine.version} · ${st.engine.commands} commands · ${st.engine.effects} effects` : 'found'), st.error ? ` · ${st.error}` : '', h('br'), h('span.mono', st.effectcraft)) : h('div.callout.warn', 'Not found. Install it from getartcraft.com (free, open source), then set the path here.'),
      h('div.field', h('label', 'effectcraft-cli'), ecPath),
      h('div.field', h('label', 'Projects, previews and renders go in'), work),
      h('div.field', h('label', 'Video folders (one per line)'), folders),
      h('div.field', h('label', 'Control channel port'), port),
      h('p.muted', `The desktop app, started from here, listens on 127.0.0.1:${st.controlPort || 9877} so this page can keep driving it. ${st.live ? 'It is listening right now.' : 'It is not running with the channel on at the moment.'}`),
      h('h3', 'Claude'),
      h('div.field', h('label', 'Anthropic API key (kept in data/config.json on this PC only)'), key),
      h('div.field', h('label', 'Model'), model),
      h('p.muted', 'With no key here, the suite also accepts ANTHROPIC_API_KEY in the environment or a profile from `ant auth login`.'),
      h('div.row', button('Save', { shape: 'blob', kind: 'primary', onclick: save })),
    ),
    h('div.card.stack',
      h('h3', 'Carry on in Claude Code'),
      h('p.muted', 'EffectCraft has its own MCP server, so Claude Code can take an edit from here and keep going: more passes, tracking the blade, matching colours, rendering. Register it once:'),
      code([{ text: '# register EffectCraft with Claude Code (headless, keeps unsaved work)', cls: 'c' }, `claude mcp add effectcraft -- "${st.effectcraft || 'effectcraft-cli'}" mcp --autosave`,
        { text: '# or drive the open app instead (start it from "Open in EffectCraft" first)', cls: 'c' }, `claude mcp add effectcraft-app -- "${st.effectcraft || 'effectcraft-cli'}" mcp --bridge ${st.controlPort || 9877}`]),
      h('p.muted', 'Then a prompt like:'),
      code([`Open ${S.project || (st.workDir ? st.workDir + '\\<project>.ecproj' : '<project>.ecproj')} with open_project. The Bolt layers are blaster bolts (Beam + Glow). For each one,`, 'check the frame at its mid-time with render_frame and nudge startPoint/endPoint so the bolt lands on the lightsaber blade.', 'Add a Spark layer where a bolt is deflected. Then save_project and render the comp to h264.']),
      h('h3', 'Control channel console'),
      h('div.row', method, params, button('Send', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { let p = {}; try { p = JSON.parse(params.value || '{}'); } catch { throw new Error('params must be JSON'); } const r = await api.post('/api/saber/control', { method: method.value, params: p }); out.textContent = JSON.stringify(r.result, null, 2).slice(0, 6000); } catch (e) { out.textContent = e.message; } } })),
      out,
      h('p.muted', 'Methods: engine.execute {command, params}, engine.commands, render.frame {time, max_side}, ui.screenshot, ui.inspect, app.quit. One JSON object per line, on 127.0.0.1 only.'),
    ),
  );
}
function howTab() {
  return h('div.card.how',
    h('h3', 'What happens, end to end'),
    h('ol',
      h('li', h('b', 'Scanning the sound. '), 'The video\'s audio is decoded in the browser and handed to a worker. It runs a short-time FFT (1024 samples, hop 256), builds an onset curve from the spectral flux between 2 and 8 kHz, and picks peaks over a moving threshold. Each peak is scored on three traits of a blaster shot: a sharp attack (loud against the moment before), brightness (most energy in the 2–8 kHz band) and a falling pitch over the next ~130 ms (the spectral centroid dropping). Sensitivity scales the threshold.'),
      h('li', h('b', 'Scanning the picture. '), 'A hidden copy of the video is stepped ten times a second and shrunk to 64×36. A jump in mean brightness against the two frames before is a flash. A flash within 150 ms of a heard shot confirms it; otherwise it becomes its own cue.'),
      h('li', h('b', 'Aiming. '), 'Every cue has a start (A), a landing (B) and, for a deflect, a bounce (C), as fractions of the frame. The overlay draws the bolt as the video plays so you can check timing and aim before anything is rendered.'),
      h('li', h('b', 'Claude. '), 'One JPEG frame per cue (512 px wide) and the sheet go to the Claude API with a JSON schema for the answer, so the reply is a plan, not prose: keep or drop, kind, colour, A/B/C, flight time and a note per cue. Apply it, then correct anything by hand.'),
      h('li', h('b', 'Building. '), 'The sheet becomes a list of EffectCraft engine commands: comp.new at the video\'s size, file.import of the footage, then per bolt a black solid in Add blend, trimmed to the cue\'s window, with the Beam effect (start/end points, thickness, inside and outside colours, and a keyframed Time from 0 to 100 %) and Glow (alpha-based, Add, tinted). Hits and deflects add a shape-layer spark that flashes and grows for 160 ms. The commands run through effectcraft-cli in one go and the project is saved as .ecproj, then one frame is rendered as a preview.'),
      h('li', h('b', 'Rendering and beyond. '), 'Render here (H.264, ProRes, WebM, HEVC) with progress, or open the project in EffectCraft with the control channel on and keep editing by hand, or hand it to Claude Code through EffectCraft\'s MCP server (Connect tab).'),
    ),
    h('div.why-grid',
      h('div.why', h('b', 'Why Beam + Glow'), h('span', 'A blaster bolt is a short glowing rod moving along a line. Beam draws exactly that: a segment of a path, with a hot core and a coloured edge; Time moves it from one end to the other. Glow on alpha sells the light.')),
      h('div.why', h('b', 'Why a black solid in Add'), h('span', 'Beam with "composite on original" off draws on a transparent layer; Add blend means the bolt only ever brightens the footage, like real light.')),
      h('div.why', h('b', 'Why normalised coordinates'), h('span', 'The sheet stores A/B/C as fractions of the frame, so the same sheet builds at 720p or 4K and Claude can reason about the picture it saw.')),
      h('div.why', h('b', 'What EffectCraft can add next'), h('span', 'Motion tracking (track.motion) on the blade so bolts follow it, roto mattes so a bolt passes behind the performer, light wrap with a blurred copy, and lens flares on the muzzle. All reachable through the same command list.')),
    ),
  );
}
