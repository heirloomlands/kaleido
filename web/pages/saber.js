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
import { makePhysics, times, r3, SWING_FR, PHYS_DEFAULT, D3_DEFAULT, CAM_DEFAULT } from '../lib/saber-physics.js';

const KINDS = { shot: 'Shot (flies through)', hit: 'Hit (lands with a spark)', deflect: 'Deflect (off the blade)' };
let S = null;

export async function mount(el) {
  S = { status: null, videos: [], video: null, cues: [], sel: -1, tab: new URLSearchParams(location.hash.split('?')[1] || '').get('tab') || 'auto', comp: null, raf: 0, scanning: false, sens: 1, aim: null, plan: null, jobs: new Map(), watchers: new Map(), look: 'red', name: '',
    crop: [0, 0, 1, 1], crops: new Map(), view: null, listTop: 0, adding: false, folder: null, filter: '' };
  el.append(
    h('div.page-head', h('div.eyebrow.prism', 'tool 05'), h('h2', 'Saber Cut'),
      h('p', 'Blaster fire for your lightsaber videos. The sound gets scanned for shots, you aim each bolt on the frame, Claude checks the plan against the picture, and EffectCraft renders the beams, glow and sparks.')),
    h('div.tabs', ['auto', 'projects', 'connect', 'how'].map((t) => h('button', { class: t === S.tab ? 'active' : '', dataset: { tab: t }, onclick: () => { S.tab = t; render(); } }, { auto: 'Studio', projects: 'Projects', connect: 'Connect', how: 'How it works' }[t]))),
    h('div#sb-busy'),
    h('div#sb-body', { style: { marginTop: '1.2rem' } }),
  );
  // , and . step one frame back and on (as in most editors), whenever no text box has the keyboard
  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') && S?.video) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
      if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); return; }
    }
    // Keys go to the editor unless you are typing. Sliders (the playhead), checkboxes and buttons hold the keyboard
    // after a click, but nothing is typed into them, so Space and the arrows still drive the editor from there. A
    // frame-number box takes the arrows (to move the cursor) but not Space. A draft player with its own controls
    // keeps Space for itself.
    if (!S?.videoEl || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement, tag = el?.tagName || '';
    const typing = tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable || (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit'].includes(el.type));
    if (e.key === ' ') {
      if (tag === 'VIDEO' && el !== S.videoEl) return;
      if (typing && el.type !== 'number') return;
      e.preventDefault();                                        // never scroll the page
      if (tag !== 'BODY') el.blur?.();
      S.videoEl.paused ? S.videoEl.play() : S.videoEl.pause();
      return;
    }
    if (typing) return;
    if (e.key === ',' || e.key === '.') { e.preventDefault(); showFrame(shownFrame() + (e.key === '.' ? 1 : -1)); }
    if ((e.key === 'x' || e.key === 'X') && S.sel >= 0) { e.preventDefault(); toggleCue(S.sel); }
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); addCueHere(); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { if (el?.id === 'sb-videos') return; e.preventDefault(); if (tag === 'INPUT') el.blur(); const d = e.key === 'ArrowRight' ? 1 : -1; if (S.arrows === 'frame') keepScroll(() => showFrame(shownFrame() + d)); else stepCue(d); }
  };
  document.addEventListener('keydown', onKey);
  await refresh();
  render();
  watchBusy();
  return () => { document.removeEventListener('keydown', onKey); saveSheet(); clearTimeout(S.autoTimer); clearTimeout(S.busyTimer); clearTimeout(S.playTimer); cancelAnimationFrame(S.raf); for (const stop of S.watchers.values()) stop(); S.hidden?.remove(); S = null; };
}
// Each video's cue sheet is kept in this browser, so switching videos (or coming back tomorrow) loses nothing.
const SHEETS_KEY = 'kaleido.saber.sheets';
function loadSheets() { try { return JSON.parse(localStorage.getItem(SHEETS_KEY) || '{}') || {}; } catch { return {}; } }
function saveSheet() {
  if (!S?.video) return;
  recordStep();
  if (S.autoRun) pushToRun();
  const all = loadSheets();
  all[S.video.id] = { cues: S.cues.map((c) => ({ ...c, traits: undefined })), name: S.name, cam: S.cam, subject: S.subject, at: Date.now() };
  try { localStorage.setItem(SHEETS_KEY, JSON.stringify(all)); } catch { /* storage off: the sheet lives for this visit only */ }
}
async function refresh() {
  try { S.status = await api.get('/api/saber/status'); S.videos = await api.get('/api/saber/videos'); S.cadences = await api.get('/api/saber/cadence'); } catch (e) { toast(e.message, 'bad'); }
}
function render() {
  const body = document.getElementById('sb-body'); if (!body) return;
  // a full repaint keeps the page where it is: the studio holds its height until its parts have loaded again
  if (!S.inRender) { S.inRender = true; const hgt = body.offsetHeight; body.style.minHeight = hgt + 'px'; try { keepScroll(render); } finally { S.inRender = false; } clearTimeout(S.holdTimer); S.holdTimer = setTimeout(() => { body.style.minHeight = ''; }, 1500); return; }
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
  const listFocused = document.activeElement?.id === 'sb-videos';
  clear(body);
  if (S.tab === 'edit') S.tab = 'auto';                // the editor lives in the studio now
  if (S.tab === 'auto') {
    S.runEls = null; body.append(studioTab());
    // the video list keeps its place (and the keyboard) across the re-render a pick causes
    const list = document.getElementById('sb-videos');
    if (list) { list.scrollTop = S.listTop; revealRow(list); if (listFocused) list.focus({ preventScroll: true }); }
    if (S.video) paintCues();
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
      h('div.stack', videoCard(), detectCard(), cadenceCard(), claudeCard()),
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
  S.name = saved?.name || `${v.title} saber cut`; S.autoRun = null; S.autoOpen = null;
  S.cam = saved?.cam || CAM_DEFAULT;          // how far the camera stands from the subject (3D deflects)
  S.subject = saved?.subject || [];           // points on the performer, so bolts behind them get hidden by them
  S.crop = S.crops.get(v.id) || [0, 0, 1, 1];
  S.histNow = null;
  render();
  linkRun(v);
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
    S.comp = { width: video.videoWidth, height: video.videoHeight, fps: S.fpsOf?.[id] || S.comp?.fps || 30, duration: video.duration }; sizeOver(); paintMeta(); paintCues();
    // the exact frame rate from the file itself, so frame numbers are right before anything has played
    api.get(`/api/saber/probe/${id}`).then((p) => { if (S?.video?.id !== id || !p?.fps) return; (S.fpsOf ||= {})[id] = p.fps; S.comp.fps = p.fps; paintMeta(); paintCues(); }).catch(() => {});
    if (!S.crops.has(id)) detectBars(id).then((c) => { S.crops.set(id, c); if (S?.video?.id === id) { S.crop = c; paintMeta(); } }).catch(() => {});
  });
  // The real frame rate, measured from the frames the browser presents while playing (so frame steps are exact).
  if (video.requestVideoFrameCallback) {
    const gaps = []; let prev = null;
    const tick = (_now, md) => {
      if (S?.videoEl !== video || S.fpsOf?.[id]) return;   // the file's own rate is known: keep it
      if (prev != null) { const d = md.mediaTime - prev; if (d > 0.004 && d < 0.1) gaps.push(d); }
      prev = md.mediaTime;
      if (gaps.length >= 24) { gaps.sort((a, b) => a - b); const fps = 1 / gaps[gaps.length >> 1]; const std = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120].reduce((a, b) => (Math.abs(b - fps) < Math.abs(a - fps) ? b : a)); if (S.comp) { S.comp.fps = std; paintMeta(); } return; }
      video.requestVideoFrameCallback(tick);
    };
    video.requestVideoFrameCallback(tick);
  }
  const t = h('span.readout#sb-time', '0:00.000');
  const seek = h('input.xf#sb-seek', { type: 'range', min: 0, max: 1000, value: 0, oninput: (e) => { if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration; } });
  const goto = h('input.input.sb-goto', { type: 'number', min: 0, step: 1, placeholder: 'frame', title: 'Type a frame number and press Enter to go to it',
    onchange: (e) => { const f = Math.round(Number(e.target.value)); if (Number.isFinite(f)) showFrame(f); } });
  const showTime = () => { if (video.duration) { seek.value = Math.round((video.currentTime / video.duration) * 1000); t.textContent = `${fmtT(video.currentTime)} · frame ${shownFrame()} of ${frameOf(video.duration) - 1}`; if (document.activeElement !== goto) goto.value = shownFrame(); } };
  video.addEventListener('timeupdate', showTime); video.addEventListener('seeked', showTime);
  over.addEventListener('pointerdown', onStage);
  over.addEventListener('pointermove', onStageMove);
  over.addEventListener('pointerup', () => { if (S.drag) saveSheet(); S.drag = null; });
  cancelAnimationFrame(S.raf); S.raf = requestAnimationFrame(drawOverlay);
  const timeline = h('canvas.sb-timeline#sb-timeline', { onpointerdown: onTimelineDown, onpointermove: onTimelineMove, onpointerup: onTimelineUp, onwheel: onTimelineWheel, ondblclick: () => { S.view = null; } });
  return h('div.card', h('div.card-head', h('h3', h('span.step', '2'), S.video.title), h('span.muted#sb-meta', 'reading…')),
    stage,
    h('div.sb-transport',
      h('button.gbtn.big.play', { title: 'Play / pause (space)', onclick: () => (video.paused ? video.play() : video.pause()) }, '▶ / ❚❚'),
      h('button.gbtn.sm.sb-addcue', { onclick: addCueHere, title: 'Add a new cue with its impact on this frame (N)' }, '+ Add cue'),
      h('button.gbtn.sm.sb-cuenav.sb-arrows-cue', { class: S.arrows !== 'frame' ? 'on' : '', onclick: () => { arrowsTo('cue'); stepCue(-1); }, title: 'Previous cue. Clicking this gives the ← → keys to cues.' }, '⏮ cue'),
      h('button.gbtn.sm.sb-cuenav.sb-arrows-cue', { class: S.arrows !== 'frame' ? 'on' : '', onclick: () => { arrowsTo('cue'); stepCue(1); }, title: 'Next cue. Clicking this gives the ← → keys to cues.' }, 'cue ⏭'),
      h('button.gbtn.sm.sb-arrows-frame', { class: S.arrows === 'frame' ? 'on' : '', onclick: () => { arrowsTo('frame'); showFrame(shownFrame() - 1); }, title: 'One frame back (,). Clicking this gives the ← → keys to frames (hold one down to run through them).' }, '◀ frame'),
      h('button.gbtn.sm.sb-arrows-frame', { class: S.arrows === 'frame' ? 'on' : '', onclick: () => { arrowsTo('frame'); showFrame(shownFrame() + 1); }, title: 'One frame on (.). Clicking this gives the ← → keys to frames (hold one down to run through them).' }, 'frame ▶'),
      h('span.muted.sb-arrows-note#sb-arrows-note', arrowsNote()),
      seek, t, h('label.sb-gotol', 'go to', goto),
      h('label.toggle', h('input', { type: 'checkbox', checked: true, onchange: (e) => { S.previewOff = !e.target.checked; } }), 'preview bolts'),
      h('label.toggle', { title: 'Show the blade marks (H T at impact, h t a couple of frames later: they aim the ricochet) and the performer points (pink: they hide bolts that pass behind you). Otherwise they only show while you mark or drag them.' }, h('input', { type: 'checkbox', checked: !!S.showMarks, onchange: (e) => { S.showMarks = e.target.checked; } }), 'show marks'),
    ),
    timeline,
    h('details.sb-help', { open: !!S.helpOpen, ontoggle: (e) => { S.helpOpen = e.target.open; } }, h('summary', 'Keys and how to aim'), h('p.muted.sb-aimhelp#sb-aimhelp', 'N (or + Add cue) adds a cue on the frame showing now. X turns the selected shot off or back on (an off shot stays in the list, greyed, but is left out of the video). Space plays and pauses; ← and → (or ⏮ ⏭) go from cue to cue (after you click ◀ frame or frame ▶ they step frames instead, until you click a cue button again); , and . step one frame; Ctrl+Z undoes and Ctrl+Y redoes. Select a cue, then click on the picture: first where the bolt comes from, then where it lands (and, for a deflect, where it bounces to). Drag the dots to adjust; they can sit out in the black, and the bolt only shows once it reaches the picture. For a deflect, ⟋ mark blade (hilt H, then tip T on the impact frame) lets physics bounce the bolt off it; ↻ mark swing adds the blade\'s motion. On the timeline, drag a cue to move it or drag its ends (and the deflect mark) to retime it; scroll to zoom in, double-click to see the whole video.')),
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
  if (S.aim === 'subject') {   // a point on the performer, on the frame showing now
    const p = stageXY(e);
    if (p[0] < S.crop[0] || p[0] > S.crop[2] || p[1] < S.crop[1] || p[1] > S.crop[3]) { toast('Click on the performer, inside the picture', 'bad'); return; }
    S.subject = [...(S.subject || []), { p: p.map(r3), t: r3(S.videoEl.currentTime) }]; S.aim = null; saveSheet(); paintCues();
    toast(`Subject point ${S.subject.length} marked. Add more on the head, arms or anything Classic segmentation might miss.`, 'ok'); return;
  }
  const c = S.cues[S.sel]; if (!c) { toast('Select a cue first (or scan to find some)', ''); return; }
  const p = stageXY(e);
  const r = S.over.getBoundingClientRect(), cr = contentRect(r.width, r.height);
  const near = (q) => q && Math.hypot((q[0] - p[0]) * cr.w, (q[1] - p[1]) * cr.h) < 14;
  // marking the blade (on the impact frame) or its swing (a couple of frames later): two clicks, hilt end then tip
  if (/^(blade|swing)[01]$/.test(S.aim || '')) {
    const key = S.aim.slice(0, 5), end = Number(S.aim[5]);
    c[key] = c[key] || [p, p]; c[key][end] = p;
    if (!end) { c[key][1] = p; S.aim = key + '1'; } else { S.aim = null; afterBlade(c); }
    c.edited = true; paintCues(); return;
  }
  const handle = PT_KEYS.find((k) => (k.startsWith('blade') || k.startsWith('swing') ? c.kind === 'deflect' && bladeMarksOn() : true) && near(getPt(c, k)));
  if (handle) { S.drag = handle; return; }
  if (!c.from || S.aim === 'from') { c.from = p; S.aim = 'to'; }
  else if (!c.to || S.aim === 'to') { c.to = p; S.aim = c.kind === 'deflect' && !c.phys ? 'via' : null; }
  else if (c.kind === 'deflect') { c.via = p; c.phys = false; c.viaHand = true; S.aim = null; }
  else { c.from = p; S.aim = 'to'; }
  c.edited = true; if (c.phys) bounce(c); paintCues();
}
function onStageMove(e) {
  if (!S.drag) return; const c = S.cues[S.sel]; if (!c) return;
  setPt(c, S.drag, stageXY(e)); c.edited = true;
  if (S.drag === 'via') { c.phys = false; c.viaHand = true; }   // placing C by hand overrides the bounce
  else if (c.phys) bounce(c);                // moving A, B or the blade re-bounces live
}
// points a cue can carry: the path (A, B, C) and, on deflects, the blade at impact (hilt, tip) and a few frames later
const PT_KEYS = ['from', 'to', 'via', 'blade0', 'blade1', 'swing0', 'swing1'];
function getPt(c, k) { return k.length === 6 && /\d$/.test(k) ? c[k.slice(0, 5)]?.[Number(k[5])] : c[k]; }
function setPt(c, k, p) { if (k.length === 6 && /\d$/.test(k)) { const key = k.slice(0, 5); c[key] = c[key] || [p, p]; c[key][Number(k[5])] = p; } else c[k] = p; }
const LOOK_RGB = { red: '255,42,26', green: '60,255,74', blue: '58,140,255', yellow: '255,210,30', purple: '178,77,255', white: '220,239,255' };
// The extra marks on the picture are working tools, hidden unless you are using them:
//  - H and T (solid cyan line): the blade at the impact frame, hilt and tip; h and t (dashed): the same blade a couple
//    of frames later. Together they tell the physics how the blade was moving, so the ricochet (C) bounces off it.
//  - pink circles: points on the performer, so bolts flying behind them are hidden by them in the render.
// They show while you mark or drag them, or when "show marks" is on.
const bladeMarksOn = () => S.showMarks || /^(blade|swing)/.test(S.aim || '') || /^(blade|swing)/.test(S.drag || '');
const subjectMarksOn = () => S.showMarks || S.aim === 'subject';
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
    g.strokeStyle = `rgba(${rgb},.22)`; g.lineWidth = 22 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = `rgba(${rgb},.9)`; g.lineWidth = 9 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = 'rgba(255,245,240,.95)'; g.lineWidth = 3.5 * k; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  };
  const spark = (at, p, rgb) => { if (at[0] < cp[0] || at[0] > cp[2] || at[1] < cp[1] || at[1] > cp[3]) return; const [x, y] = P(at), r = (10 + p * 70) * (cr.h / 720); g.fillStyle = `rgba(${rgb},${0.8 * (1 - p)})`; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill(); g.fillStyle = `rgba(255,255,255,${0.9 * (1 - p)})`; g.beginPath(); g.arc(x, y, r * 0.4, 0, Math.PI * 2); g.fill(); };
  const k = cr.h / 720;
  // bolts and sparks only exist inside the picture: black margins (letterbox or burned-in bars) hide them
  g.save(); g.beginPath();
  const [px0, py0] = P([cp[0], cp[1]]), [px1, py1] = P([cp[2], cp[3]]);
  g.rect(px0, py0, px1 - px0, py1 - py0); g.clip();
  // a 3D leg: head and tail are found in the world and projected, so the bolt grows as it nears the camera and
  // shrinks into the distance; behind the subject it is drawn faint (in the render the performer hides it)
  const leg3 = (samples, rgb) => {
    const t0 = samples[0].t, t1 = samples.at(-1).t; if (now < t0 || now > t1) return;
    const at = (t) => { const f = clamp((t - t0) / Math.max(1e-6, t1 - t0), 0, 1) * (samples.length - 1), i = Math.min(samples.length - 2, Math.floor(f)), u = f - i, a = samples[i], b = samples[i + 1];
      return { p: [a.p[0] + (b.p[0] - a.p[0]) * u, a.p[1] + (b.p[1] - a.p[1]) * u], s: a.s + (b.s - a.s) * u, z: a.z + (b.z - a.z) * u }; };
    const hd = at(now), tl = at(now - 0.14 * (t1 - t0)), sc = Math.min(6, hd.s);
    g.globalAlpha = hd.z < 0 && tl.z < 0 ? 0.35 : 1;
    const [x0, y0] = P(tl.p), [x1, y1] = P(hd.p);
    g.lineCap = 'round';
    g.strokeStyle = `rgba(${rgb},.22)`; g.lineWidth = 22 * k * sc; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = `rgba(${rgb},.9)`; g.lineWidth = 9 * k * sc; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.strokeStyle = 'rgba(255,245,240,.95)'; g.lineWidth = 3.5 * k * sc; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    g.globalAlpha = 1;
  };
  if (!S.previewOff) for (const c of S.cues) {
    if (c.skip || !c.from || !c.to) continue;
    const rgb = LOOK_RGB[c.look] || LOOK_RGB.red, T = times(c);
    const legs = legsOf(c);
    if (legs) {
      for (const l of legs) leg3(l.samples, rgb);
      if ((c.kind === 'hit' || c.kind === 'deflect') && now >= T.m && now <= T.m + 0.16) spark(c.to, (now - T.m) / 0.16, rgb);
      continue;
    }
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
    if (c.kind === 'deflect' && bladeMarksOn()) {   // the blade at impact (solid) and a few frames later (dashed), for the bounce
      const line = (seg, dash, alpha) => { if (!seg) return; g.setLineDash(dash); g.strokeStyle = `rgba(94,242,255,${alpha})`; g.lineWidth = 4; g.lineCap = 'round'; g.beginPath(); g.moveTo(...P(seg[0])); g.lineTo(...P(seg[1])); g.stroke(); g.setLineDash([]); };
      line(c.swing, [5, 6], 0.45); line(c.blade, [], 0.8);
      if (c.swing) { dot(c.swing[0], 'h', 'rgba(94,242,255,.55)'); dot(c.swing[1], 't', 'rgba(94,242,255,.55)'); }
      if (c.blade) { dot(c.blade[0], 'H', '#5ef2ff'); dot(c.blade[1], 'T', '#5ef2ff'); }
    }
    dot(c.from, 'A', '#f4efe6'); dot(c.to, 'B', `rgb(${rgb})`); if (c.kind === 'deflect') dot(c.via, c.phys ? '⟲' : 'C', '#c8ff3a');
  }
  // points marked on the performer (bolts passing behind them are hidden by them in the render)
  if (subjectMarksOn()) for (const q of S.subject || []) { const [x, y] = P(q.p); g.strokeStyle = '#ff5ad1'; g.lineWidth = 2; g.beginPath(); g.arc(x, y, 8, 0, Math.PI * 2); g.stroke(); g.beginPath(); g.arc(x, y, 2, 0, Math.PI * 2); g.fillStyle = '#ff5ad1'; g.fill(); }
  // the frame number, large, on the picture itself, and which of the selected cue's moments this frame is
  {
    const fr = shownFrame(), sc = Math.max(1, (devicePixelRatio || 1) * 0.9);
    let tag = '';
    if (c) { const T = times(c), hit = [['start', T.s], [c.kind === 'deflect' ? 'impact' : 'end', T.m], ...(c.kind === 'deflect' ? [['finish', T.e]] : [])].find(([, t]) => frameOf(t) === fr); if (hit) tag = `cue ${c.id ?? S.sel + 1} ${hit[0]}`; }
    g.font = `bold ${Math.round(15 * sc)}px ui-monospace, monospace`; g.textAlign = 'left'; g.textBaseline = 'top';
    const txt = `frame ${fr}`, w1 = g.measureText(txt).width;
    g.font = `${Math.round(12 * sc)}px ui-monospace, monospace`;
    const w2 = tag ? g.measureText(tag).width + 10 * sc : 0;
    const bx = cr.x + 8 * sc, by = cr.y + 8 * sc, bh = 24 * sc;
    g.fillStyle = 'rgba(7,6,12,.72)'; g.fillRect(bx, by, w1 + w2 + 16 * sc, bh);
    g.fillStyle = '#f4efe6'; g.font = `bold ${Math.round(15 * sc)}px ui-monospace, monospace`; g.fillText(txt, bx + 8 * sc, by + 4 * sc);
    if (tag) { g.fillStyle = '#c8ff3a'; g.font = `${Math.round(12 * sc)}px ui-monospace, monospace`; g.fillText(tag, bx + 8 * sc + w1 + 10 * sc, by + 6 * sc); }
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
/** Moves one of a cue's times (s, m, e) or the whole cue ('move', to a new start) without letting them cross. */
function setTime(c, which, v) {
  const T = times(c), f = 1 / fpsOf(), D = S.comp?.duration || S.videoEl?.duration || 1e9, dfl = c.kind === 'deflect';
  if (!Number.isFinite(v)) return;
  if (which === 'move') { const d = clamp(v - T.s, -T.s, D - T.e); T.s += d; T.m += d; T.e += d; }
  else if (which === 's') T.s = clamp(v, 0, (dfl ? T.m : T.e) - f);
  else if (which === 'm') T.m = clamp(v, T.s + f, T.e - f);
  else if (which === 'e') { T.e = clamp(v, (dfl ? T.m : T.s) + f, D); if (!dfl) T.m = T.e; }
  c.t = r3(T.s); c.dur = r3(T.m - T.s); if (dfl) c.out = r3(T.e - T.m);
  c.edited = true; c.timed = true;   // timed by hand: cadence profiles measure flight times from these
  if (dfl && which === 'e') c.phys = false;          // a hand-set end overrides the bounce's timing
  else if (dfl && c.phys) bounce(c);                 // a faster or slower bolt comes off faster or slower
}
// ---------------------------------------------------------------------------------------------------- deflect physics
// (the maths lives in ../lib/saber-physics.js, shared with the server's Auto mode)
const PHYS = makePhysics({ comp: () => S?.comp, crop: () => S?.crop, cam: () => S?.cam, fps: () => fpsOf(), cadence: () => activeCadence() });
const { V, toU, fromU, deg, rad, d3Of, camZ, is3D, scaleAt, project, unproject, A3, B3, C3, bladeGeom, bladeVel, vIn, where, impactOf, physParams, bounce, traceOut, legSamples, legsOf } = PHYS;
const aspect = PHYS.aspect;
/** Once the blade is marked: if C was never placed by hand, let physics bounce the bolt. */
function afterBlade(c) {
  // the impact point belongs on the blade: put B on the nearest point of the line just marked
  if (c.to && c.blade) { const f = alongBlade(c); c.to = onBlade(c, f); }
  if (c.via && c.viaHand) { toast('Blade marked. C was placed by hand, so it stays; press ⟲ Bounce to let physics take over.'); return; }
  if (bounce(c)) toast(`Blade marked. The bolt now bounces off it (bounce ${physParams().bounce}, slide ${physParams().slide}${physParams().from ? `, from "${physParams().from}"` : ''}).`, 'ok');
}

/** Where B sits along the marked blade: 0 at the hilt, 1 at the tip (the nearest point when B is off the line). */
function alongBlade(c) {
  const a = toU(c.blade[0]), b = toU(c.blade[1]), p = toU(c.to || c.blade[1]), d = V.sub(b, a), dd = V.dot(d, d);
  return dd > 1e-9 ? clamp(V.dot(V.sub(p, a), d) / dd, 0, 1) : 0.7;
}
const onBlade = (c, f) => [r3(c.blade[0][0] + (c.blade[1][0] - c.blade[0][0]) * f), r3(c.blade[0][1] + (c.blade[1][1] - c.blade[0][1]) * f)];
/** Keeps the sheet in time order after a retime, with the same cue still selected. */
function commitTiming(c) {
  S.cues.sort((a, b) => a.t - b.t); S.sel = S.cues.indexOf(c); paintCues();
}
const snap = (s) => Math.round(s * fpsOf()) / fpsOf();
/** A time → its frame number (frame 0 starts at 0 s). Every frame number on this page is counted this way. */
const frameOf = (s) => Math.round((s || 0) * fpsOf());
/** The frame the player is showing now. */
const shownFrame = () => Math.floor((S?.videoEl?.currentTime || 0) * fpsOf() + 0.02);
/** Shows exactly frame f: the player is parked a third of the way into it, so it never lands on the frame before. */
function showFrame(f) { const v = S?.videoEl; if (!v) return; v.pause(); const last = Math.max(0, Math.floor((v.duration || 0) * fpsOf()) - 1); v.currentTime = (clamp(Math.round(f), 0, last || Infinity) + 0.33) / fpsOf(); }
function showAt(s) { showFrame(frameOf(s)); }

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
      button('+ Add cue', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: addCueHere, disabled: !S.video })),
    h('div#sb-scan', { style: { marginTop: '0.6rem' } }),
  );
}
/**
 * A new cue whose impact lands on the frame showing now: a deflect (the usual shot in these videos) coming in from
 * the side, placed roughly so it is never left unaimed; the next clicks on the picture place where it comes from (A),
 * where it meets the blade (B) and where it bounces to (C). The kind can be changed on its row.
 */
function addCueHere() {
  const v = S.videoEl; if (!v) return;
  v.pause();
  const c = newCue(0, 0.6, 'hand');
  const now = frameOf(v.currentTime) / fpsOf();
  c.kind = 'deflect'; c.t = r3(Math.max(0, now - c.dur)); c.edited = true;
  keepScroll(() => {
    S.cues.push(c); S.cues.sort((a, b) => a.t - b.t); autoAim();
    S.sel = S.cues.indexOf(c); S.aim = 'from';
    showAt(times(c).m); paintCues();
  });
  const list = document.querySelector('#sb-cues .sb-cuelist'), row = list?.children[S.sel];
  if (row) { const top = row.offsetTop - list.offsetTop; if (top < list.scrollTop || top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - 8); }
  toast(`Cue ${c.id} added on frame ${frameOf(now)}. Click where the bolt comes from (A), then where it meets the blade (B), then where it bounces to (C).`);
}
function newCue(t, score, src) {
  const p = activeCadence()?.stats;   // a chosen reference profile sets the flight and ricochet times of new cues
  return { id: 0, t: Math.round(t * 1000) / 1000, dur: p?.flight?.p50 || 0.28, out: p?.ricochet?.p50 || undefined, score, src, kind: 'shot', look: S.look, from: null, to: null, via: null, skip: false, note: '' };
}

// ---------------------------------------------------------------------------------------------------- cadence
// A cadence profile is the rhythm of blaster fire measured from a reference clip (a film scene, a fan film, a
// creator's video): how far apart shots come, how they bunch into volleys, how long a bolt flies and how long a
// ricochet lasts. Only these numbers are kept, never the footage. A profile then times new cues, flags detections
// that break the rhythm, and tells Claude what the edit should feel like.
const VOLLEY_GAP = 0.8;   // shots closer together than this belong to one volley
const CAD_KEY = 'kaleido.saber.cadence';
function quant(arr, p) {
  const a = [...arr].sort((x, y) => x - y); if (!a.length) return null;
  const i = (a.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return r3(a[lo] + (a[hi] - a[lo]) * (i - lo));
}
const spread = (arr) => (arr.length ? { p25: quant(arr, 0.25), p50: quant(arr, 0.5), p75: quant(arr, 0.75), min: quant(arr, 0) } : null);
/** Measures the kept cues of a sheet. Gaps and volleys come from every kept cue; flight and ricochet only from cues timed by hand. */
function measure(cues) {
  const kept = cues.filter((c) => !c.skip).sort((a, b) => a.t - b.t);
  if (kept.length < 3) return null;
  const gaps = kept.slice(1).map((c, i) => r3(c.t - kept[i].t));
  const inner = gaps.filter((g) => g <= VOLLEY_GAP), pauses = gaps.filter((g) => g > VOLLEY_GAP);
  const volleys = []; let n = 1;
  for (const g of gaps) { if (g <= VOLLEY_GAP) n++; else { volleys.push(n); n = 1; } }
  volleys.push(n);
  const timed = kept.filter((c) => c.timed);
  const deflects = timed.filter((c) => c.kind === 'deflect');
  const mix = { shot: 0, hit: 0, deflect: 0 }; for (const c of kept) mix[c.kind] = (mix[c.kind] || 0) + 1;
  const span = kept.at(-1).t - kept[0].t;
  // every deflect: exactly when it met the blade and, where the blade and C were placed by hand, how it came off
  const impacts = kept.filter((c) => c.kind === 'deflect' && c.timed).map((c) => {
    const im = impactOf(c), next = kept.find((q) => q.t > times(c).m);
    return im && { ...im, measured: !!(c.blade && c.via && !c.phys), nextShot: next ? r3(next.t - im.t) : null };
  }).filter(Boolean);
  const real = impacts.filter((x) => x.measured);
  const vals = (k) => real.map((x) => x[k]).filter((v) => v != null && Number.isFinite(v));
  const physics = real.length ? {
    measured: real.length, swingShare: r3(real.filter((x) => x.swing).length / real.length),
    bounce: spread(vals('bounce')), slide: spread(vals('slide')), vin: spread(vals('vin')), vout: spread(vals('vout')),
    keep: spread(real.filter((x) => x.vin && x.vout != null).map((x) => r3(x.vout / x.vin))),
    angleIn: spread(vals('angleIn')), angleOut: spread(vals('angleOut')),
    // out of the picture plane: how often a ricochet came at the camera or went off behind the subject
    toCamera: r3(real.filter((x) => x.heading === 'towards the camera').length / real.length),
    behind: r3(real.filter((x) => x.heading === 'away, behind the subject').length / real.length),
  } : null;
  return {
    impacts: impacts.slice(0, 80), physics, afterImpact: spread(impacts.map((x) => x.nextShot).filter((v) => v != null)),
    shots: kept.length, timed: timed.length, span: r3(span), rate: span > 0 ? r3((kept.length - 1) / span) : null,
    gap: spread(inner.length ? inner : gaps), pause: spread(pauses),
    volley: { median: quant(volleys, 0.5), max: Math.max(...volleys), count: volleys.length },
    flight: spread(timed.map((c) => c.dur)), ricochet: spread(deflects.map((c) => { const T = times(c); return T.e - T.m; })),
    mix: Object.fromEntries(Object.entries(mix).map(([k, v]) => [k, r3(v / kept.length)])),
  };
}
/** The measurements as one plain sentence (shown on the card and handed to Claude). */
function cadenceText(s) {
  if (!s) return '';
  const pct = (x) => `${Math.round((x || 0) * 100)}%`, sec = (x) => `${x.toFixed(2)} s`;
  const parts = [`${s.shots} shots over ${sec(s.span)}${s.rate ? ` (${s.rate.toFixed(1)} per second)` : ''}.`];
  if (s.volley.count > 1 || s.volley.median > 1) parts.push(`Volleys of about ${s.volley.median} (up to ${s.volley.max}).`);
  if (s.gap) parts.push(`Shots ${sec(s.gap.p50)} apart within a volley (${sec(s.gap.p25)}–${sec(s.gap.p75)}, never closer than ${sec(s.gap.min)}).`);
  if (s.pause) parts.push(`${sec(s.pause.p50)} between volleys.`);
  if (s.flight) parts.push(`Bolts fly ${sec(s.flight.p50)} (${sec(s.flight.p25)}–${sec(s.flight.p75)}).`);
  if (s.ricochet) parts.push(`Ricochets last ${sec(s.ricochet.p50)}.`);
  parts.push(`${pct(s.mix.deflect)} deflects, ${pct(s.mix.hit)} hits, ${pct(s.mix.shot)} fly-throughs.`);
  if (s.impacts?.length) parts.push(`Blade impacts at ${s.impacts.slice(0, 8).map((x) => `${x.t.toFixed(2)} s`).join(', ')}${s.impacts.length > 8 ? '…' : ''}${s.afterImpact ? `; the next shot follows ${sec(s.afterImpact.p50)} after an impact` : ''}.`);
  const p = s.physics;
  if (p) {
    const b = [];
    if (p.vin) b.push(`bolts arrive at ${p.vin.p50.toFixed(2)} frame heights/s`);
    if (p.keep) b.push(`leave with ${pct(p.keep.p50)} of that speed`);
    if (p.angleIn && p.angleOut) b.push(`come in ${Math.round(p.angleIn.p50)}° off square and leave ${Math.round(p.angleOut.p50)}° off`);
    if (p.bounce) b.push(`bounce factor ${p.bounce.p50.toFixed(2)} (${p.bounce.p25.toFixed(2)}–${p.bounce.p75.toFixed(2)})`);
    if (p.slide) b.push(`slide factor ${p.slide.p50.toFixed(2)}`);
    b.push(`blade swing marked on ${pct(p.swingShare)}`);
    if (p.toCamera || p.behind) b.push(`${pct(p.toCamera)} came off towards the camera and ${pct(p.behind)} went behind the subject`);
    parts.push(`Deflect physics from ${p.measured} measured bounce${p.measured === 1 ? '' : 's'}: ${b.join(', ')}.`);
  }
  return parts.join(' ');
}
function activeCadence() {
  let name = ''; try { name = localStorage.getItem(CAD_KEY) || ''; } catch { /* storage off */ }
  return (S?.cadences || []).find((p) => p.name === name) || null;
}
function setActiveCadence(name) { try { if (name) localStorage.setItem(CAD_KEY, name); else localStorage.removeItem(CAD_KEY); } catch { /* storage off */ } paintCadence(); }
function cadenceCard() {
  return h('div.card', h('div.card-head', h('h3', h('span.step', '♪'), 'Cadence')),
    h('p.muted', 'Learn the rhythm of blaster fire from a reference clip: a film scene you own, a fan film, a creator\'s video. Add it as a video, scan its sound for the shots, time a few deflects by hand (Start / Deflect / End), then save the measurements as a profile. Only the numbers are kept. Pick a profile to give your own edits the same feel.'),
    h('div#sb-cad'));
}
function paintCadence() {
  const box = document.getElementById('sb-cad'); if (!box) return;
  const s = S.video ? measure(S.cues) : null, act = activeCadence();
  const name = h('input.input', { placeholder: 'name it, e.g. corridor volley', value: S.cadName || '', oninput: (e) => { S.cadName = e.target.value; } });
  const here = h('div.sb-cad-here',
    h('div.sb-cad-label', 'This video\'s cadence'),
    s ? h('p', cadenceText(s)) : h('p.muted', S.video ? 'Needs at least 3 kept cues. Scan the sound, or add cues by hand.' : 'Pick a video first.'),
    s && !s.timed ? h('p.muted', 'No cue has been timed by hand yet, so flight and ricochet times will not be measured. Set Start / Deflect / End on a few of them first.') : null,
    s ? h('div.row', name, button('Save as profile', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: () => saveCadence(s) })) : null);
  const list = (S.cadences || []).length ? h('div.sb-cad-list', S.cadences.map((p) => { const on = act?.name === p.name; return h('div.sb-cad-row', { class: on ? 'on' : '' },
    h('div.sb-cad-head', h('b', p.name),
      h('button.sb-use', { class: on ? 'on' : '', onclick: () => setActiveCadence(on ? '' : p.name), title: on ? 'Stop using this profile' : 'Use this profile' }, on ? '● in use' : 'use'),
      h('button.sb-forget', { title: 'Delete this profile', onclick: () => deleteCadence(p.name) }, '✕')),
    h('small', `${p.source ? 'from ' + p.source + ' · ' : ''}${cadenceText(p.stats)}`)); }))
    : h('p.muted', 'No profiles yet.');
  const use = act && S.video && S.cues.length ? h('div.row', { style: { marginTop: '0.5rem' } },
    button('Time untimed cues like this', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: applyCadence, disabled: !act.stats.flight, title: act.stats.flight ? 'Sets flight and ricochet times on every cue you have not timed by hand' : 'This profile has no flight times (none of its cues were timed by hand)' }),
    button('Check the rhythm', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: checkRhythm }),
    button('Bounce the deflects', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: bounceAll, title: act.stats.physics ? 'Re-aims every deflect with a marked blade using this profile\'s bounce and slide' : 'This profile has no measured bounces, so the default physics is used' })) : null;
  box.replaceChildren(...[here, h('div.sb-cad-label', { style: { marginTop: '0.7rem' } }, 'Profiles'), list, use].filter(Boolean));
}
async function saveCadence(stats) {
  const name = (S.cadName || '').trim();
  if (!name) { toast('Give the profile a name first', 'bad'); return; }
  try {
    const r = await api.post('/api/saber/cadence', { name, source: S.video?.title || '', stats });
    S.cadences = r.profiles; S.cadName = ''; toast(`Saved "${name}"`, 'ok');
    if (!activeCadence()) setActiveCadence(name); else paintCadence();
  } catch (e) { toast(e.message, 'bad'); }
}
async function deleteCadence(name) {
  if (!confirm(`Delete the cadence profile "${name}"?`)) return;
  try { const r = await api.del(`/api/saber/cadence/${encodeURIComponent(name)}`); S.cadences = r.profiles; paintCadence(); } catch (e) { toast(e.message, 'bad'); }
}
function applyCadence() {
  const p = activeCadence()?.stats; if (!p?.flight) return;
  let n = 0;
  for (const c of S.cues) {
    if (c.timed) continue;
    c.dur = p.flight.p50; c.out = p.ricochet?.p50 || undefined;
    const D = S.comp?.duration; if (D && times(c).e > D) { c.dur = Math.max(1 / fpsOf(), r3(D - c.t)); c.out = undefined; }
    if (c.kind === 'deflect' && c.phys) bounce(c);   // the new speed changes how it comes off
    n++;
  }
  paintCues(); toast(`${n} cue${n === 1 ? '' : 's'} timed like "${activeCadence().name}"`, 'ok');
}
/** Re-aims every deflect whose blade is marked (and whose C was not placed by hand) with the physics in use. */
function bounceAll() {
  let n = 0, skipped = 0;
  for (const c of S.cues) { if (c.kind !== 'deflect' || !c.blade) continue; if (c.viaHand) { skipped++; continue; } if (bounce(c)) n++; }
  paintCues();
  const p = physParams();
  toast(n ? `${n} deflect${n === 1 ? '' : 's'} bounced (bounce ${p.bounce}, slide ${p.slide}).${skipped ? ` ${skipped} with C placed by hand ${skipped === 1 ? 'was' : 'were'} left alone.` : ''}` : 'No deflect has a marked blade yet: select one and use ⟋ mark blade.', n ? 'ok' : '');
}
/** Flags kept cues that come faster than anything in the reference (likely echoes or double detections). */
function checkRhythm() {
  const act = activeCadence(), min = act?.stats?.gap?.min; if (!min) return;
  const limit = min * 0.6;
  const kept = S.cues.filter((c) => !c.skip).sort((a, b) => a.t - b.t);
  for (const c of S.cues) if (c.rhythm) { c.rhythm = false; c.note = (c.note || '').replace(/\s*⚠ [^⚠]*$/, ''); }
  let n = 0;
  kept.forEach((c, i) => {
    if (i && c.t - kept[i - 1].t < limit) { c.rhythm = true; c.note = `${c.note ? c.note + ' ' : ''}⚠ ${(c.t - kept[i - 1].t).toFixed(2)} s after the last shot; "${act.name}" never fires faster than ${min.toFixed(2)} s. Probably an echo or a double detection.`; n++; }
  });
  paintCues();
  toast(n ? `${n} cue${n === 1 ? '' : 's'} come faster than the reference. They are marked ⚠; drop them if they are not real shots.` : 'Every kept cue fits the reference rhythm.', n ? '' : 'ok');
}
/** Cue numbers never change once given: a new cue (or one without a number) gets the next free number, so adding,
 *  moving or deleting a cue leaves every other cue's number where it was. A fresh scan numbers its cues in order. */
function renumber() {
  const seen = new Set(); let max = 0;
  for (const c of S.cues) if (c.id > 0) max = Math.max(max, c.id);
  for (const c of S.cues) { if (!(c.id > 0) || seen.has(c.id)) c.id = ++max; seen.add(c.id); }
}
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
    const w = new Worker('/workers/blaster.js', { type: 'module' });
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
// ---------------------------------------------------------------------------------------------- undo and redo
// Every change to the shots (and the cut-out points, camera distance, crop) is a step: whenever the sheet is saved
// and differs from the last step, the last step goes on the undo stack. Undo and redo put a step back, and like any
// edit it is saved to the Auto run. Opening another video starts a fresh history. Up to 200 steps.
const histSnap = () => JSON.parse(JSON.stringify({ cues: S.cues.map((c) => ({ ...c, traits: undefined })), subject: S.subject || [], cam: S.cam, crop: S.crop }));
const snapKey = (x) => JSON.stringify([x.cues, x.subject, x.cam, x.crop]);
function resetHistory() { S.undo = []; S.redo = []; S.histNow = histSnap(); S.histKey = snapKey(S.histNow); paintUndo(); }
function recordStep() {
  if (S.restoring) return;
  if (!S.histNow) { resetHistory(); return; }
  const now = histSnap(), key = snapKey(now);
  if (key === S.histKey) return;
  S.undo.push(S.histNow); if (S.undo.length > 200) S.undo.shift();
  S.redo = []; S.histNow = now; S.histKey = key; paintUndo();
}
function applyStep(x) {
  S.restoring = true;
  S.cues = x.cues.map((c) => ({ ...c })); S.subject = x.subject; S.cam = x.cam; if (x.crop) { S.crop = x.crop; S.crops.set(S.video.id, x.crop); }
  S.histNow = x; S.histKey = snapKey(x);
  if (S.sel >= S.cues.length) S.sel = S.cues.length - 1;
  paintCues(); S.restoring = false;
  saveSheet(); paintUndo();
}
function undo() { if (!S?.undo?.length) return; S.redo.push(S.histNow); applyStep(S.undo.pop()); }
function redo() { if (!S?.redo?.length) return; S.undo.push(S.histNow); applyStep(S.redo.pop()); }
function undoButtons() {
  return [button('↶ Undo', { shape: 'leaf', kind: 'ghost', size: 'sm', title: 'Undo (Ctrl+Z)', disabled: !S.undo?.length, onclick: undo }),
    button('↷ Redo', { shape: 'leaf', kind: 'ghost', size: 'sm', title: 'Redo (Ctrl+Y or Ctrl+Shift+Z)', disabled: !S.redo?.length, onclick: redo })];
}
function paintUndo() { const el = document.getElementById('sb-undo'); if (el) el.replaceChildren(...undoButtons()); }
function cuesCard() {
  return h('div.card', h('div.card-head', h('h3', h('span.step', '4'), 'The cue sheet'),
    h('div.row', button('+ Add cue', { shape: 'leaf', kind: 'primary', size: 'sm', title: 'Add a new cue with its impact on the frame showing now (N)', onclick: addCueHere }), h('span#sb-undo.row', undoButtons()), h('label.sb-look', 'colour for new cues ', h('select.gsel', { onchange: (e) => { S.look = e.target.value; } }, Object.entries(S.status?.looks || {}).map(([k, l]) => h('option', { value: k, selected: k === S.look }, l.label)))),
      button('Apply colour to all', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { for (const c of S.cues) c.look = S.look; paintCues(); } }),
      button('Clear all', { shape: 'leaf', kind: 'danger', size: 'sm', onclick: () => { S.cues = []; S.sel = -1; paintCues(); } }))),
    h('div#sb-cues'));
}
function paintCues() {
  const box = document.getElementById('sb-cues'); if (!box) return;
  if (!S.inPaint) { S.inPaint = true; try { box.style.minHeight = box.offsetHeight + 'px'; keepScroll(paintCues); } finally { S.inPaint = false; box.style.minHeight = ''; } return; }
  const top = box.querySelector('.sb-cuelist')?.scrollTop || 0;
  renumber(); clear(box); saveSheet(); paintCadence();
  if (!S.cues.length) { box.append(h('p.muted', 'No cues yet. Scan the sound, or add one by hand at the current frame.')); return; }
  box.append(cueRows());
  box.querySelector('.sb-cuelist').scrollTop = top;
}
/** The timing editor of the selected cue: each time can be typed, stepped a frame at a time, or set to the playhead. */
function timingRow(c) {
  const T = times(c), dfl = c.kind === 'deflect', f = 1 / fpsOf();
  const apply = (k, v) => { setTime(c, k, v); showAt(k === 'move' ? c.t : times(c)[k]); commitTiming(c); };
  // each moment is a frame number: type one (Enter), step it, or take the frame showing now; the seconds are shown beside it
  const field = (k, label, tip) => h('div.sb-tf', { title: tip },
    h('button.sb-tl', { onclick: () => showAt(T[k]), title: 'Show this frame' }, label),
    h('button.gbtn.sm', { onclick: () => apply(k, snap(T[k]) - f), title: 'One frame earlier' }, '◀'),
    h('label.sb-frame', h('span', 'frame'), h('input.input', { type: 'number', step: 1, min: 0, value: frameOf(T[k]), onchange: (e) => apply(k, Math.round(Number(e.target.value)) / fpsOf()) })),
    h('button.gbtn.sm', { onclick: () => apply(k, snap(T[k]) + f), title: 'One frame later' }, '▶'),
    h('button.gbtn.sm', { onclick: () => apply(k, shownFrame() / fpsOf()), title: 'Set to the frame showing now' }, '⌖ now'),
    h('span.sb-secs', `${T[k].toFixed(3)} s`));
  return h('div.sb-timing',
    dfl ? impactRow(c) : null,
    field('s', 'Start', 'The first frame the bolt is on screen'),
    dfl ? field('m', 'Impact', 'The frame the bolt meets the blade and bounces off') : null,
    field('e', c.kind === 'hit' ? 'Impact' : dfl ? 'Finish' : 'End', c.kind === 'hit' ? 'When it lands (the spark)' : dfl ? 'The frame the ricochet is gone' : 'When it reaches B'),
    h('div.sb-tf', { title: 'Slide the whole cue, keeping its length' }, h('span.sb-tl', 'Move'),
      h('button.gbtn.sm', { onclick: () => apply('move', snap(c.t) - f) }, '◀'),
      h('span.sb-len', `${Math.round((T.e - T.s) * fpsOf())} fr · ${(T.e - T.s).toFixed(3)} s`),
      h('button.gbtn.sm', { onclick: () => apply('move', snap(c.t) + f) }, '▶')));
}
/** The deflect's impact: exactly when and where it meets the blade, and how it comes off (the billiards numbers). */
function impactRow(c) {
  const im = impactOf(c), T = times(c);
  const mark = (key, at, msg) => { S.aim = key + '0'; showAt(at); paintCues(); toast(msg); };
  const facts = !im ? null : im.vin == null   // no blade yet, or only its first end clicked so far
    ? h('span.muted', S.aim?.startsWith('blade') ? 'Now click the other end of the blade.' : 'Mark the blade on the impact frame to measure the bounce and let physics aim the ricochet.')
    : h('span', { title: 'fh/s: frame heights per second. Angles are measured from the blade\'s normal (0° = square on). Bounce: how much of the speed across the blade comes back. Slide: how much of the speed along the blade it keeps.' },
      `in ${im.vin.toFixed(2)} fh/s at ${im.angleIn}°`,
      im.vout != null ? ` · out ${im.vout.toFixed(2)} fh/s at ${im.angleOut}°` : '',
      im.bounce != null ? ` · bounce ${im.bounce.toFixed(2)}` : '', im.slide != null ? ` · slide ${im.slide.toFixed(2)}` : '',
      ` · struck ${Math.round(im.at * 100)}% up the blade`, im.swing ? ` · blade moving ${im.blade.toFixed(2)} fh/s` : ' · swing not marked',
      im.heading ? ` · heads ${im.heading}${c.phys && c.exit ? ` (gone ${c.exit})` : ''}` : '');
  return h('div.sb-impact',
    h('div.sb-impact-head',
      h('button.sb-tl', { onclick: () => showAt(T.m), title: 'Show the impact frame' }, 'Impact'),
      h('b', `${fmtT(T.m)} · frame ${Math.round(T.m * fpsOf())}`),
      h('span.muted', `ricochet ${(T.e - T.m).toFixed(3)} s${c.phys ? ' · physics' : ''}`),
      h('div.row.sb-aim',
        h('button.gbtn.sm', { class: S.aim?.startsWith('blade') ? 'on' : '', title: 'On the impact frame, click the hilt end of the blade, then its tip', onclick: () => mark('blade', T.m, 'Impact frame: click the hilt end of the blade, then the tip.') }, c.blade ? '⟋ re-mark blade' : '⟋ mark blade'),
        h('button.gbtn.sm', { class: S.aim?.startsWith('swing') ? 'on' : '', disabled: !c.blade, title: `${SWING_FR} frames after the impact, mark the blade again so its swing is known (a swinging blade throws the bolt)`, onclick: () => mark('swing', T.m + SWING_FR / fpsOf(), `${SWING_FR} frames after impact: click the hilt end, then the tip.`) }, c.swing ? '↻ re-mark swing' : '↻ mark swing'),
        c.swing ? h('button.gbtn.sm', { title: 'Forget the swing (treat the blade as still)', onclick: () => { c.swing = null; if (c.phys) bounce(c); paintCues(); } }, '✕ swing') : null,
        h('button.gbtn.sm', { class: c.phys ? 'on' : '', disabled: !c.blade, title: 'Aim C and time the ricochet from the physics (uses the cadence profile in use, if it has bounce measurements)', onclick: () => { if (bounce(c)) { showAt(T.m); paintCues(); } } }, '⟲ bounce'))),
    facts ? h('div.sb-impact-facts', facts) : null,
    c.blade ? alongSlider(c) : null,
    c.blade ? depthPanel(c) : null);
}
/** Slides the impact point (B) along the marked blade, so it always sits exactly on the blade. */
function alongSlider(c) {
  const f0 = alongBlade(c), out = h('span.sb-d3v', `${Math.round(f0 * 100)}%`);
  return h('label.sb-d3.sb-along', { title: 'Where on the blade the bolt strikes: 0% at the hilt, 100% at the tip. B moves along the blade you marked; the bolt is re-aimed to land there.' },
    h('span', 'hits blade at'),
    h('input', { type: 'range', min: 0, max: 100, step: 1, value: Math.round(f0 * 100),
      oninput: (e) => { const f = Number(e.target.value) / 100; c.to = onBlade(c, f); c.edited = true; if (c.phys) bounce(c); out.textContent = `${Math.round(f * 100)}%`; if (S.videoEl && Math.abs(S.videoEl.currentTime - times(c).m) > 1 / fpsOf()) showAt(times(c).m); },
      onchange: () => { saveSheet(); paintCues(); } }), out);
}
/**
 * The third dimension of a deflect. The picture cannot show depth, so it is set here: where the bolt comes from in
 * depth, how the blade leans towards or away from the lens, which face of the blade it strikes, and whether the swing
 * carries towards the camera. Each slider re-bounces live while physics is on.
 */
function depthPanel(c) {
  const d3 = d3Of(c);
  const live = () => { if (c.phys) bounce(c); const f = document.querySelector('.sb-cue.on .sb-impact-facts'); const im = impactOf(c); if (f && im?.vin != null) f.textContent = `in ${im.vin.toFixed(2)} fh/s at ${im.angleIn}°${im.vout != null ? ` · out ${im.vout.toFixed(2)} fh/s at ${im.angleOut}°` : ''}${im.heading ? ` · heads ${im.heading}${c.phys && c.exit ? ` (gone ${c.exit})` : ''}` : ''}`; };
  const slider = (key, label, min, max, step, unit, tip, show = true) => {
    if (!show) return null;
    const out = h('span.sb-d3v', `${d3[key]}${unit}`);
    return h('label.sb-d3', { title: tip }, h('span', label),
      h('input', { type: 'range', min, max, step, value: d3[key],
        oninput: (e) => { c.d3 = { ...d3Of(c), [key]: Number(e.target.value) }; out.textContent = `${c.d3[key]}${unit}`; c.edited = true; live(); },
        onchange: () => { saveSheet(); paintCues(); } }), out);
  };
  const cam = h('span.sb-d3v', `${camZ().toFixed(1)} fh`);
  return h('div.sb-depth',
    h('div.sb-cad-label', '3D'),
    slider('fromZ', 'comes from', -6, 2, 0.1, ' fh', 'Depth of A: negative = from far behind the subject, positive = from in front (between the subject and the camera)'),
    slider('tilt', 'blade leans', -80, 80, 1, '°', 'How far the blade tip leans towards the camera (+) or away from it (−) at the impact'),
    slider('face', 'struck face', -85, 85, 1, '°', 'Which side of the round blade the bolt meets: 0 = the side facing the shooter in the picture, + = the face towards the camera (throws it at the viewer), − = the face away (throws it behind the subject)'),
    slider('swingZ', 'swing depth', -80, 80, 1, '°', 'How much of the swing carries towards the camera (+) or away (−). Needs the swing marked.', !!c.swing),
    slider('viaZ', 'C depth', -6, 2, 0.1, ' fh', 'Depth of a hand-placed C (on a reference clip: how far the ricochet went towards or away from the camera)', !c.phys),
    h('label.sb-d3', { title: 'How far the camera stands from the performer, in frame heights. Closer = stronger perspective: bolts swell faster as they come at the lens.' }, h('span', 'camera'),
      h('input', { type: 'range', min: 0.8, max: 8, step: 0.1, value: camZ(), oninput: (e) => { S.cam = Number(e.target.value); cam.textContent = `${S.cam.toFixed(1)} fh`; for (const q of S.cues) if (q.phys && q.blade) bounce(q); live(); }, onchange: () => { saveSheet(); paintCues(); } }), cam),
    h('div.row.sb-aim', { style: { marginTop: '0.2rem' } },
      h('button.gbtn.sm', { class: S.aim === 'subject' ? 'on' : '', title: 'Click on the performer so bolts flying behind them are hidden by them in the render', onclick: () => { S.aim = 'subject'; paintCues(); toast('Click on the performer (body first; then head, arms if they show).'); } }, `◎ mark subject${S.subject?.length ? ` (${S.subject.length})` : ''}`),
      S.subject?.length ? h('button.gbtn.sm', { title: 'Forget the subject points', onclick: () => { S.subject = []; saveSheet(); paintCues(); } }, '✕ subject') : null,
      h('button.gbtn.sm', { title: 'Back to flat (2D) billiards', onclick: () => { c.d3 = { ...D3_DEFAULT }; if (c.phys) bounce(c); else c.via3 = null; paintCues(); } }, 'flat')));
}
function cueRows() {
  const looks = S.status?.looks || {};
  return (h('div.sb-cuelist', S.cues.map((c, i) => h('div.sb-cue', { class: `${i === S.sel ? 'on' : ''} ${c.skip ? 'skip' : ''}`, style: { '--dc': `rgb(${LOOK_RGB[c.look] || LOOK_RGB.red})` }, onclick: (e) => { if (e.target.closest('select, input, button')) return; select(i); } },
    h('button.sb-keep', { class: c.skip ? '' : 'on', title: c.skip ? 'Off: this shot is left out of the video. Click (or press X) to turn it back on.' : 'On: this shot is in the video. Click (or press X) to turn it off without deleting it.', onclick: () => toggleCue(i) }, h('span.sb-keep-knob')),
    h('b.sb-num', String(c.id)),
    h('button.sb-t', { onclick: () => select(i, true), title: 'Jump the video here' }, fmtT(c.t)),
    h('span.sb-score', { title: c.traits ? `attack ${c.traits.attack} · bright ${c.traits.brightness} · sweep ${c.traits.sweep}` : '' }, `${c.rhythm ? '⚠ ' : ''}${c.src === 'hand' ? 'hand' : c.src === 'flash' ? 'flash' : `${Math.round(c.score * 100)}%${c.flash ? ' ✦' : ''}`}`),
    h('select.gsel', { value: c.kind, onchange: (e) => { c.kind = e.target.value; if (c.kind === 'deflect' && !c.via) c.via = [c.from && c.from[0] < 0.5 ? 1 : 0, 0.05]; paintCues(); } }, Object.entries(KINDS).map(([k, l]) => h('option', { value: k, selected: k === c.kind }, l))),
    h('select.gsel', { onchange: (e) => { c.look = e.target.value; paintCues(); } }, Object.entries(looks).map(([k, l]) => h('option', { value: k, selected: k === c.look }, l.label))),
    h('span.sb-dur', { title: 'Start to end' }, `${(times(c).e - c.t).toFixed(2)} s`),
    h('div.row.sb-aim', h('button.gbtn.sm', { class: S.sel === i && S.aim === 'from' ? 'on' : '', onclick: () => { select(i); S.aim = 'from'; } }, 'A'), h('button.gbtn.sm', { class: S.sel === i && S.aim === 'to' ? 'on' : '', onclick: () => { select(i); S.aim = 'to'; } }, 'B'), c.kind === 'deflect' ? h('button.gbtn.sm', { class: S.sel === i && S.aim === 'via' ? 'on' : '', onclick: () => { select(i); S.aim = 'via'; } }, 'C') : null),
    h('button.gbtn.sm', { onclick: () => { S.cues.splice(i, 1); if (S.sel >= S.cues.length) S.sel = S.cues.length - 1; paintCues(); }, title: 'Delete' }, '✕'),
    c.note ? h('small.sb-note', c.note) : null,
    i === S.sel ? timingRow(c) : null,
  ))));
}
/** Turns a shot off (left out of the video, kept in the list) or back on. */
function toggleCue(i) { const c = S.cues[i]; if (!c) return; keepScroll(() => { c.skip = !c.skip; paintCues(); }); }
/** Which buttons the ← → keys stand in for: 'cue' (the default) or 'frame', whichever pair you clicked last. */
function arrowsTo(mode) {
  if (S.arrows === mode || (!S.arrows && mode === 'cue')) return;
  S.arrows = mode;
  document.querySelectorAll('.sb-arrows-cue').forEach((b) => b.classList.toggle('on', mode !== 'frame'));
  document.querySelectorAll('.sb-arrows-frame').forEach((b) => b.classList.toggle('on', mode === 'frame'));
  const n = document.getElementById('sb-arrows-note'); if (n) n.textContent = arrowsNote();
}
const arrowsNote = () => (S.arrows === 'frame' ? '← → step frames' : '← → go cue to cue');
/**
 * Runs fn without the page moving: every scrolling box the studio sits in (and the page) is put back where it was.
 * A repaint of the cue sheet briefly empties it, which would otherwise drag the page up.
 */
function keepScroll(fn) {
  const boxes = [];
  for (let el = document.getElementById('sb-body'); el; el = el.parentElement) if (el.scrollHeight > el.clientHeight + 1) boxes.push([el, el.scrollTop]);
  const se = document.scrollingElement; if (se && !boxes.some(([b]) => b === se)) boxes.push([se, se.scrollTop]);
  const out = fn();
  for (const [b, y] of boxes) if (Math.abs(b.scrollTop - y) > 1) b.scrollTop = y;
  requestAnimationFrame(() => { for (const [b, y] of boxes) if (Math.abs(b.scrollTop - y) > 1) b.scrollTop = y; });
  return out;
}
/** The next or previous cue (by time), selected and shown on its impact frame. */
function stepCue(d) {
  if (!S.cues.length) return;
  const order = S.cues.map((c, i) => ({ i, m: times(c).m })).sort((a, b) => a.m - b.m);
  let k = order.findIndex((o) => o.i === S.sel);
  if (k < 0) { const now = S.videoEl?.currentTime ?? 0; k = d > 0 ? order.findIndex((o) => o.m > now + 1e-3) : order.map((o) => o.m < now - 1e-3).lastIndexOf(true); if (k < 0) k = d > 0 ? 0 : order.length - 1; }
  else k = clamp(k + d, 0, order.length - 1);
  const i = order[k].i;
  S.videoEl?.pause();
  keepScroll(() => { S.sel = i; S.aim = null; showAt(times(S.cues[i]).m); paintCues(); });
  const list = document.querySelector('#sb-cues .sb-cuelist'), row = list?.children[i];
  if (row) { const top = row.offsetTop - list.offsetTop; if (top < list.scrollTop) list.scrollTop = top; else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight; }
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
    S.plan = await api.post('/api/saber/claude', { mode: 'plan', frames, cues: kept.map((c) => ({ id: c.id, t: c.t, dur: c.dur, score: c.score, kind: c.kind, look: c.look, from: c.from, to: c.to })), comp: S.comp, notes, cadence: activeCadence() ? `"${activeCadence().name}": ${cadenceText(activeCadence().stats)}` : '' });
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
    c.skip = !d.keep; c.kind = d.kind; c.look = d.look; c.from = d.from; c.to = d.to; c.via = d.via; if (!c.timed) c.dur = d.dur || c.dur; c.note = d.note;   // hand-timed cues keep their timing
    if (c.kind === 'deflect' && c.blade && !c.viaHand) bounce(c);                           // a marked blade decides the ricochet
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
    S.autoRun ? h('div.callout.info', { style: { marginTop: '0.7rem' } }, 'These shots came from Auto. ',
      button('Save checkpoint', { shape: 'blob', kind: 'primary', size: 'sm', onclick: checkpointFromEditor }), ' ',
      button('Approve and render final', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: sendBackToAuto }),
      h('span.muted', ' A checkpoint saves this version and drafts it (you can keep editing, or come back to it any time); Auto also learns from the shots you kept and deleted.'), syncLine()) : null,
    h('div#sb-jobs', { style: { marginTop: '0.8rem' } }),
  );
}
async function build() {
  const kept = S.cues.filter((c) => !c.skip && c.from && c.to);
  if (!kept.length) { toast('Nothing to build: every cue is dropped or un-aimed', 'bad'); return; }
  try {
    const r = await api.post('/api/saber/build', { videoId: S.video.id, name: S.name, comp: { ...S.comp, crop: S.crop }, subject: S.subject || [], cues: S.cues.map((c) => ({ ...c, traits: undefined, legs: legsOf(c) || undefined })) });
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
        p.cues ? button('Load cues', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { const d = await fetch(`/api/saber/file?path=${encodeURIComponent(p.cues)}`).then((r) => r.json()); let v = S.videos.find((x) => x.file === d.video); if (!v) { const a = await api.post('/api/saber/videos', { file: d.video }); S.videos = a.videos; v = S.videos.find((x) => x.id === a.id); } if (!v) { toast('The video of that project is gone', 'bad'); return; } S.tab = 'auto'; pickVideo(v); S.cues = d.cues || []; S.name = p.name; S.project = p.file; render(); } catch (e) { toast(e.message, 'bad'); } } }) : null,
        button('Open', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => api.post('/api/saber/open', { project: p.file }).then(() => toast('Opening in EffectCraft', 'ok')).catch((e) => toast(e.message, 'bad')) }),
        button('Render', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: async () => { S.project = p.file; S.tab = 'auto'; render(); renderMovie('h264'); } }),
        button('✕', { shape: 'leaf', kind: 'danger', size: 'sm', onclick: async () => { if (!confirm(`Delete ${p.name} and its renders?`)) return; await api.del(`/api/saber/projects/${encodeURIComponent(p.name)}`); await refresh(); render(); } }),
      )))) : h('p.muted', 'No projects yet. Build one on the Edit tab.'));
}

// ---------------------------------------------------------------------------------------------------- auto
// Auto mode: videos go in (a watched folder, or uploaded here), the server finds the shots, has Claude review them,
// bounces the bolts, builds and renders. Every choice is a setting on this tab; runs are listed with their drafts.
const AUTO_REVIEW = { draft: ['Draft, then I approve', 'Always stops at a half-size draft for you to approve or change.'], unsure: ['Auto unless unsure', 'Finishes on its own; stops for you only when a shot is uncertain.'], auto: ['Fully automatic', 'Straight to the finished video.'] };
const AUTO_SHOTS = { motion: ['Blades only (sound off)', 'Shots where a blade lights up, swings fast, stops dead or snaps back. The soundtrack is ignored: best when your sabers’ own sounds fool the blaster detector.'], flash: ['When the blade flashes', 'Only where a blade flashes (the flash many sabers make on a clash or a blaster block): each flash gets a new bolt that strikes the blade right then. Every impact also flares the blade in the render.'], mix: ['Blades and sound', 'Blade moments, plus heard blaster sounds where the blades do nothing.'], sound: ['Sounds in the clip', 'Blaster sounds (or claps) recorded with the video time the shots.'] };
const AUTO_OUT = { mp4: ['MP4 next to the original', '"<name> saber.mp4" in the video\'s own folder'], vertical: ['9:16 vertical cut', 'for TikTok, Reels, Shorts (skipped when the video is already vertical)'], sound: ['Blaster sounds mixed in', 'a pew for each shot, a strike and ricochet for each deflect; your own WAVs in the sounds folder win'], project: ['Keep the EffectCraft project', 'to fine-tune any shot later'] };
const AUTO_STATUS = { queued: 'waiting', analysing: 'reading', planning: 'Claude', building: 'building', drafting: 'draft', review: 'your turn', rendering: 'rendering', finishing: 'finishing', done: 'done', failed: 'failed' };

/**
 * The studio: Auto and the editor in one place. Left: your Auto runs, your videos, Auto's settings and the manual
 * tools. Right: the run you have open (its draft, checkpoints, comments, approve) above the editor for its shots
 * (the live preview over the video and the cue list), all one version kept in sync with the run. A video without a
 * run opens in the editor alone, as before.
 */
function studioTab() {
  const st = S.status || {};
  const warn = !st.effectcraft ? h('div.callout.warn', h('b', 'EffectCraft was not found. '), 'Install ArtCraft EffectCraft (free, open source) or set the path to effectcraft-cli on the Connect tab. You can still scan and aim; building needs it.') : null;
  const more = (key, title, ...kids) => h('details.card.sb-more', { open: !!S.openMore?.[key], ontoggle: (e) => { (S.openMore ||= {})[key] = e.target.open; } }, h('summary', title), ...kids);
  const left = h('div.stack',
    h('div.card', h('div.card-head', h('h3', h('span.step', '1'), 'Auto runs'), h('span.muted', 'newest first')), h('div#sb-auto-runs.sb-runlist', h('p.muted', 'Loading…'))),
    videoCard(),
    more('settings', 'Auto settings, phone and sound library', h('div.stack#sb-auto-left', h('p.muted', 'Loading…'))),
    more('tools', 'Manual tools: scan the sound, cadence, Claude', h('div.stack', detectCard(), cadenceCard(), claudeCard())));
  const right = h('div.stack',
    h('div#sb-run-panel'),
    S.video ? [stageCard(), cuesCard(), S.autoRun ? null : buildCard()] : h('div.card.dashed.sb-stage-empty', h('p.muted', 'Open an Auto run on the left (or drop a video in to start one), or pick one of your videos to edit by hand.')));
  loadAuto(true);
  return h('div.sb-edit', warn, h('div.sb-grid', left, right));
}
/** Opens a run: its video in the editor, its shots loaded, its panel above. */
async function openRun(id) {
  if (S.autoRun === id && S.video) return;
  S.autoOpen = id;
  await autoToEditor(id);
}
/** One line per run on the left: click to open it. */
function runRow(r) {
  const kind = r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : r.status === 'review' ? 'warn' : '';
  return h('div.trow.sb-runrow', { class: S.autoOpen === r.id ? 'on' : '', title: r.video, onclick: () => openRun(r.id) },
    h('div.tt', h('b', r.name.replace(/ auto$/, '')), h('small', `${r.shots != null ? `${r.shots} shots · ` : ''}${(r.checkpoints || []).length ? `${r.checkpoints.length} checkpoint${r.checkpoints.length === 1 ? '' : 's'} · ` : ''}${timeAgo(r.created)}`)),
    h('div.meta', h('span', { class: `chip ${kind}` }, AUTO_STATUS[r.status] || r.status)),
    r.overall ? h('div.sb-busy-track', { style: { gridColumn: '1 / -1' } }, h('i', { style: { width: `${r.overall.pct}%` } })) : null);
}
function autoTab() {
  const wrap = h('div.sb-auto');
  const runsBox = h('div#sb-auto-runs.stack', h('p.muted', 'Loading…'));
  const left = h('div.stack#sb-auto-left', h('p.muted', 'Loading…'));
  wrap.append(h('div.sb-grid', left, h('div.stack', h('div.card', h('div.card-head', h('h3', 'Runs'), h('span.muted', 'newest first')), runsBox))));
  loadAuto(true);
  return wrap;
}
/** Auto's progress, on whichever tab is open: one bar per run in the works, with the time left. */
const fmtLeft = (s) => (s == null ? 'working out the time left' : s < 50 ? 'under a minute left' : `about ${Math.round(s / 60)} min left`);
function busyBar(r) {
  const o = r.overall || { pct: 0 };
  return h('div.sb-busy-run',
    h('div.sb-busy-top', h('b', r.name.replace(/ auto$/, '')), h('span', o.waiting ? 'waiting its turn' : (r.progress?.phase || r.stage || '')), h('span.mono', o.waiting ? '' : `${o.pct}% · ${fmtLeft(o.left)}`)),
    h('div.sb-busy-track', h('i', { style: { width: `${o.pct}%` } })));
}
async function watchBusy() {
  if (!S) return;
  clearTimeout(S.busyTimer);
  let runs = [];
  try { runs = S.tab === 'auto' && S.auto ? S.auto.runs : (await api.get('/api/saber/auto')).runs; } catch { /* server away: try again */ }
  if (!S) return;
  S.runsCache = runs;
  // the run open in the editor changed on the Auto tab (or its draft caught up): follow it
  const mine = S.autoRun && (runs || []).find((r) => r.id === S.autoRun);
  if (mine) {
    if (mine.rev > (S.autoRev ?? 0) && !S.pushTimer && !S.pulling) await pullRun(mine.id);
    if (mine.draftRev !== S.draftRev) { S.draftRev = mine.draftRev; S.syncNote = mine.overall ? S.syncNote : null; if (S.tab === 'auto') paintSync(); }
  }
  const busy = (runs || []).filter((r) => r.overall);
  const box = document.getElementById('sb-busy');
  if (box) box.replaceChildren(...busy.map(busyBar));
  // a run that just finished: say so, once
  for (const r of runs || []) { const was = S.busySeen?.get(r.id); if (was && !r.overall && r.status !== 'discarded') toast(r.status === 'failed' ? `${r.name.replace(/ auto$/, '')}: failed` : `${r.name.replace(/ auto$/, '')}: ${r.status === 'done' ? 'finished' : 'draft ready'}`, r.status === 'failed' ? 'bad' : 'ok'); }
  S.busySeen = new Map(busy.map((r) => [r.id, true]));
  S.busyTimer = setTimeout(watchBusy, busy.length ? 1500 : 6000);
}
async function loadAuto(full) {
  if (!S || S.tab !== 'auto') return;
  try { S.auto = await api.get('/api/saber/auto'); } catch (e) { toast(e.message, 'bad'); return; }
  if (full) { const left = document.getElementById('sb-auto-left'); if (left) left.replaceChildren(phoneCard(), autoInCard(), autoSettingsCard(), soundsCard()); paintPhone(); loadSounds(); }
  paintRuns();
  clearTimeout(S.autoTimer);
  const active = (S.auto.runs || []).some((r) => !['review', 'done', 'failed'].includes(r.status));
  S.autoTimer = setTimeout(() => loadAuto(false), active ? 2000 : 8000);
}
async function autoSet(patch) {
  try { const r = await api.post('/api/saber/auto/settings', patch); S.auto.settings = r.settings; } catch (e) { toast(e.message, 'bad'); }
}
/** Shoot on the phone, share to Kaleido: Quick Share for Windows drops the video in Downloads, Auto picks it up. */
function phoneCard() {
  return h('div.card.sb-phone', h('div.card-head', h('h3', h('span.step', '📱'), 'From your phone')), h('div#sb-phone', h('p.muted', 'Checking this PC…')));
}
async function paintPhone() {
  const box = document.getElementById('sb-phone'); if (!box) return;
  let p; try { p = await api.get('/api/saber/auto/phone'); } catch (e) { box.replaceChildren(h('p.bad', e.message)); return; }
  const st = S.auto.settings, qs = p.quickShare || {};
  const step = (n, done, title, ...body) => h('div.sb-phone-step', { class: done ? 'done' : '' }, h('span.sb-phone-n', done ? '✓' : String(n)), h('div', h('b', title), ...body));
  const dir = h('input.input', { value: st.phone.dir, style: { flex: '1', minWidth: 0 }, onchange: (e) => autoSet({ phone: { dir: e.target.value } }).then(paintPhone) });
  box.replaceChildren(
    step(1, qs.installed, 'Quick Share for Windows (Pixel, Android)',
      h('small', qs.installed ? `Installed (${qs.name}). Open it, sign in with the Google account on your Pixel, and set “Receive from” to Your devices.`
        : 'Google’s free app that lets your Pixel share straight to this PC. Install it, sign in with the Google account on your Pixel, and set “Receive from” to Your devices.'),
      qs.samsung ? h('small.sb-phone-warn', 'Samsung’s Quick Share (from the Microsoft Store) is installed: that one only works on Samsung Galaxy laptops. Get Google’s from the button below (it is not in the Microsoft Store); you can uninstall Samsung’s in Settings → Apps.') : null,
      qs.installed ? null : h('div.row', { style: { marginTop: '0.35rem' } }, h('a.btn.sm', { href: p.quickShareUrl, target: '_blank', rel: 'noopener' }, 'Get Quick Share for Windows'), button('check again', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: paintPhone }))),
    step(2, p.localSend?.installed, 'LocalSend (iPhone, iPad, Mac)',
      h('small', p.localSend?.installed ? `Installed; it saves to ${p.localSend.dir}. On the iPhone: Photos → Share → Options → All Photos Data (the untouched original) → LocalSend → this PC.`
        : 'AirDrop does not reach Windows; LocalSend does, at full quality and both ways, with no account. Install it here and from the App Store on the iPhone, on the same Wi-Fi. If Windows asks about the firewall, allow it.'),
      p.localSend?.installed ? null : h('div.row', { style: { marginTop: '0.35rem' } }, h('a.btn.sm', { href: p.localSendUrl, target: '_blank', rel: 'noopener' }, 'Get LocalSend'), button('check again', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: paintPhone }))),
    step(3, st.phone.on, 'Pick up what the phone sends',
      h('label.toggle', { style: { marginTop: '0.3rem' } }, h('input', { type: 'checkbox', checked: st.phone.on, onchange: (e) => autoSet({ phone: { on: e.target.checked } }).then(() => { paintPhone(); toast(e.target.checked ? 'Kaleido now picks up videos your phone sends. Videos already there are left alone.' : 'No longer picking up phone videos.', 'ok'); }) }), 'Watch where Quick Share saves'),
      h('div.row', { style: { margin: '0.35rem 0' } }, dir),
      h('label.sb-phone-cam', h('input', { type: 'checkbox', checked: st.phone.cameraOnly, onchange: (e) => autoSet({ phone: { cameraOnly: e.target.checked } }) }), ' only videos straight from a phone camera (PXL_…, VID_…, iPhone IMG_….MOV), so other downloads are left alone'),
      h('label.sb-phone-cam', h('input', { type: 'checkbox', checked: st.phone.playable, onchange: (e) => autoSet({ phone: { playable: e.target.checked } }) }), ' also make a copy Windows can play (“… h264.mp4”), so Photos stops asking you to buy the HEVC extension'),
      h('label.sb-phone-cam', h('input', { type: 'checkbox', checked: st.phone.localsend, onchange: (e) => autoSet({ phone: { localsend: e.target.checked } }).then(paintPhone) }), ' also watch LocalSend’s folder, if it saves somewhere else'),
      h('small', 'Quick Share and LocalSend both save into Downloads unless you change it in their settings; if you point Quick Share elsewhere, put the same folder here (LocalSend’s is found by itself).')),
    step(4, p.startup, 'Kaleido always listening',
      h('label.toggle', { style: { marginTop: '0.3rem' } }, h('input', { type: 'checkbox', checked: p.startup, onchange: async (e) => { try { await api.post('/api/saber/auto/startup', { on: e.target.checked }); toast(e.target.checked ? 'Kaleido will start (minimised) when you sign in to Windows.' : 'Kaleido will no longer start with Windows.', 'ok'); } catch (er) { toast(er.message, 'bad'); } paintPhone(); } }), 'Start Kaleido when I sign in to Windows'),
      h('small', 'It opens minimised in the taskbar; close that window to stop it.')),
    step(5, st.notify, 'Hear when it is ready',
      h('div.row', { style: { marginTop: '0.3rem', alignItems: 'center' } },
        h('label.toggle', h('input', { type: 'checkbox', checked: st.notify, onchange: (e) => autoSet({ notify: e.target.checked }).then(paintPhone) }), 'Windows notification'),
        button('test', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => api.post('/api/saber/auto/notify-test').then((r) => toast(r.ok ? 'Sent: look at the corner of the screen.' : 'Windows did not take the notification (are notifications off for PowerShell?)', r.ok ? 'ok' : 'bad')) })),
      h('small', 'When a draft is ready to review, or the finished video is done. Clicking it opens Kaleido.')),
    h('div#sb-playable'),
    h('div.sb-phone-how', h('b', 'Then, on the Pixel: '), 'shoot, open the video in Photos, tap Share → Quick Share → this PC. Kaleido starts on it within seconds. To send the result back: press “show” next to a finished file, then right-click it → Send with Quick Share.'),
  );
  paintPlayable();
}
/** HEVC videos from the phone that Windows can't play by itself, with a button to make an H.264 copy. */
async function paintPlayable() {
  const box = document.getElementById('sb-playable'); if (!box || !S) return;
  let d; try { d = await api.get('/api/saber/auto/playable'); } catch { return; }
  clearTimeout(S.playTimer);
  if (!d.videos.length) { box.replaceChildren(); return; }
  const mb = (n) => (n / 1048576).toFixed(0) + ' MB', mmss = (t) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, '0')}`;
  const left = d.videos.filter((v) => !v.copy && v.status !== 'queued' && v.status !== 'converting').length;
  const working = d.videos.some((v) => v.status === 'queued' || v.status === 'converting');
  const act = (body) => api.post('/api/saber/auto/playable', body).then(paintPlayable).catch((e) => toast(e.message, 'bad'));
  box.replaceChildren(h('div.sb-play',
    h('div.sb-play-head', h('b', 'Phone videos Windows can’t play'), left ? button(`convert all ${left}`, { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => act({ all: true }) }) : null),
    h('small', 'Pixels and iPhones record in HEVC. Kaleido reads it fine; Windows’ own player wants a paid extension. A copy in H.264 plays everywhere (HDR is converted so colours look right; the original stays as it is).'),
    h('ul', d.videos.map((v) => h('li',
      h('span.mono', { title: v.file }, v.name), h('small', `${mmss(v.duration)} · ${mb(v.size)}`),
      v.copy ? h('button.sb-use', { title: 'Show the playable copy in Explorer', onclick: () => act({ file: v.file, reveal: true }) }, 'show copy')
        : v.status === 'converting' ? h('span.sb-play-bar', h('i', { style: { width: Math.round(v.progress * 100) + '%' } }))
        : v.status === 'queued' ? h('small', 'waiting…')
        : h('button.sb-use', { title: v.error || 'Make an H.264 copy next to it', onclick: () => act({ file: v.file }) }, v.status === 'failed' ? 'retry' : 'make playable'))))));
  if (working) S.playTimer = setTimeout(paintPlayable, 1500);
}
function autoInCard() {
  const st = S.auto.settings;
  const zone = h('div.dropzone', 'Drop a saber video here (or click) and Auto takes it from there');
  const pick = h('input', { type: 'file', accept: 'video/*', hidden: true, onchange: (e) => e.target.files[0] && autoUpload(e.target.files[0]) });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); for (const f of e.dataTransfer.files) autoUpload(f); });
  zone.addEventListener('click', () => pick.click());
  const sel = h('select.gsel', { style: { flex: '1', minWidth: 0 } }, S.videos.map((v) => h('option', { value: v.file, selected: S.video?.id === v.id }, v.title)));
  const inbox = h('input.input', { value: st.inbox, style: { flex: '1', minWidth: 0 }, onchange: (e) => autoSet({ inbox: e.target.value }) });
  return h('div.card', h('div.card-head', h('h3', h('span.step', 'A'), 'Videos in')),
    h('label.toggle', h('input', { type: 'checkbox', checked: st.watch, onchange: (e) => autoSet({ watch: e.target.checked }).then(() => toast(e.target.checked ? 'Watching the folder: new videos dropped there are picked up on their own.' : 'Stopped watching the folder.', 'ok')) }), 'Watch a folder'),
    h('div.row', { style: { margin: '0.4rem 0 0.8rem' } }, inbox),
    h('p.muted.sb-auto-hint', 'Anything new that lands there (from your phone sync, a download, a copy) is processed once it has finished copying. Videos already in the folder when you switch this on are left alone.'),
    h('label.toggle', { style: { marginTop: '0.4rem' } }, h('input', { type: 'checkbox', checked: st.upload, onchange: (e) => autoSet({ upload: e.target.checked }).then(() => loadAuto(true)) }), 'Upload box on this tab'),
    st.upload ? h('div', { style: { marginTop: '0.6rem' } }, zone, pick) : null,
    S.videos.length ? h('div.row', { style: { marginTop: '0.8rem' } }, sel, button('Run Auto on it', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => autoRun(sel.value, 'list') })) : null);
}
async function autoUpload(file) {
  toast(`Copying ${file.name}…`);
  try {
    const r = await new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('PUT', `/api/saber/upload/${encodeURIComponent(file.name)}`); x.onload = () => { try { const b = JSON.parse(x.responseText); x.status < 300 ? resolve(b) : reject(new Error(b.error)); } catch (e) { reject(e); } }; x.onerror = () => reject(new Error('upload failed')); x.send(file); });
    S.videos = await api.get('/api/saber/videos');
    await autoRun(r.file, 'upload');
  } catch (e) { toast(e.message, 'bad'); }
}
async function autoRun(file, source) {
  try { await api.post('/api/saber/auto/run', { file, source }); toast('Auto is on it.', 'ok'); loadAuto(false); } catch (e) { toast(e.message, 'bad'); }
}
function autoChoice(name, table, value, onpick) {
  return h('div.sb-auto-choice', Object.entries(table).map(([k, [label, help]]) => h('label', { class: k === value ? 'on' : '' },
    h('input', { type: 'radio', name, value: k, checked: k === value, onchange: () => { onpick(k); document.querySelectorAll(`input[name=${name}]`).forEach((i) => i.closest('label').classList.toggle('on', i.checked)); } }),
    h('span', h('b', label), h('small', help)))));
}
const AUTO_AUDIO = {
  original: ['The clip’s own audio', 'What the phone recorded (your sabers’ sounds, the room). Off: only the sounds below.'],
  blasters: ['Blaster fire', 'A shot for every bolt, from your blaster recordings in the sound library (synthesized when there are none).'],
  saber: ['Saber sounds', 'From the saber chosen in the sound library: ignition, hum (louder as the blade moves), a swing for every fast move, a clash on every deflect, the retraction.'],
};
const KIND_LABEL = { blaster: 'blaster', clash: 'clash', swing: 'swing', hum: 'hum', in: 'ignition', out: 'retraction', other: 'other' };
/** The sound library: recordings imported and cut into single sounds; pick the saber, listen, relabel, switch off. */
function soundsCard() {
  return h('div.card', h('div.card-head', h('h3', h('span.step', 'C'), 'Sound library')),
    h('p.muted', 'Blaster fire and saber sounds come from real recordings. Give Kaleido a file (a reel of blaster shots, a lightsaber sound compilation, your saber’s sound font WAVs) and it cuts it into single sounds and labels them. Listen and fix any wrong label.'),
    h('div.row.sb-snd-import',
      h('input.sb-snd-path', { type: 'text', placeholder: 'Full path to a sound file, e.g. C:\\Users\\you\\Downloads\\blasters.mp3' }),
      h('select.gsel.sb-snd-kind', h('option', { value: 'auto' }, 'decide for me'), h('option', { value: 'blaster' }, 'blaster fire'), h('option', { value: 'saber' }, 'lightsaber sounds')),
      button('Import', { shape: 'blob', kind: 'primary', size: 'sm', onclick: importSound })),
    h('div#sb-snd-list', h('p.muted', 'Loading…')));
}
async function importSound() {
  const p = document.querySelector('.sb-snd-path')?.value.trim(), kind = document.querySelector('.sb-snd-kind')?.value;
  if (!p) { toast('Paste the full path of the file first.', 'bad'); return; }
  toast('Cutting it into sounds…');
  try { const r = await api.post('/api/saber/sounds/import', { file: p, kind }); toast(`${r.clips} sound${r.clips === 1 ? '' : 's'} imported${r.fonts ? ` (${r.fonts} saber${r.fonts === 1 ? '' : 's'})` : ''}.`, 'ok'); loadSounds(); } catch (e) { toast(e.message, 'bad'); }
}
let sndAudio = null;
function playSound(id) { if (sndAudio) sndAudio.pause(); sndAudio = new Audio(`/api/saber/sounds/play?id=${encodeURIComponent(id)}`); sndAudio.play().catch(() => {}); }
async function loadSounds() {
  const box = document.getElementById('sb-snd-list'); if (!box) return;
  let lib; try { lib = await api.get('/api/saber/sounds'); } catch (e) { box.replaceChildren(h('p.bad', e.message)); return; }
  const clipRow = (c) => h('li', { class: c.on === false ? 'off' : '' },
    h('button.sb-use', { title: 'Listen', onclick: () => playSound(c.id) }, '▶'),
    h('select.gsel', { onchange: async (e) => { await api.post('/api/saber/sounds/clip', { id: c.id, kind: e.target.value }).catch((er) => toast(er.message, 'bad')); loadSounds(); } }, lib.kinds.map((k) => h('option', { value: k, selected: k === c.kind }, KIND_LABEL[k] || k))),
    h('span.mono', `${c.dur ? c.dur.toFixed(2) + ' s' : ''}`),
    h('label.toggle', h('input', { type: 'checkbox', checked: c.on !== false, onchange: (e) => api.post('/api/saber/sounds/clip', { id: c.id, on: e.target.checked }).then(loadSounds).catch((er) => toast(er.message, 'bad')) }), 'use'));
  const blasters = lib.clips.filter((c) => c.kind === 'blaster');
  const sources = [...new Set(lib.clips.map((c) => c.source))];
  box.replaceChildren(
    h('div.sb-cad-label', `Blaster fire · ${blasters.filter((c) => c.on !== false).length} in use`),
    blasters.length ? h('ul.sb-snd-clips', blasters.map(clipRow)) : h('p.muted', 'None yet: shots are synthesized until you import some.'),
    h('div.sb-cad-label', { style: { marginTop: '0.9rem' } }, 'Saber sounds'),
    lib.fonts.length ? h('label.sb-d3', h('span', 'saber'), h('select.gsel', { onchange: async (e) => { await api.post('/api/saber/sounds/font', { font: e.target.value }); loadSounds(); } },
      lib.fonts.map((fo) => { const n = (k) => lib.clips.filter((c) => c.font === fo.id && c.kind === k).length; return h('option', { value: fo.id, selected: fo.id === lib.font }, `${fo.name} (${n('swing')} swings, ${n('clash')} clashes${n('hum') ? ', hum' : ''})`); })), h('span')) : h('p.muted', 'None yet: import a lightsaber sound file.'),
    lib.font ? h('details', h('summary', 'Sounds of this saber'), h('ul.sb-snd-clips', lib.clips.filter((c) => c.font === lib.font).map(clipRow))) : null,
    sources.length ? h('details', h('summary', 'Imported files'), h('ul.sb-snd-clips', sources.map((src) => h('li', h('span', src), h('span.muted', `${lib.clips.filter((c) => c.source === src).length} sounds`),
      src !== 'your own' ? h('button.sb-use', { onclick: async () => { if (!confirm(`Remove the sounds cut from ${src}? The original file stays.`)) return; await api.post('/api/saber/sounds/remove', { source: src }); loadSounds(); } }, 'remove') : null)))) : null,
    h('p.muted', { style: { marginTop: '0.6rem' } }, `Kept in ${lib.dir}. WAVs you drop there yourself named blaster…, clash…, swing…, hum…, in…, out… are used too.`));
}
/** The run's checkpoints: versions to come back to. */
function checkpointsBox(r, busy) {
  const fileUrl = (f) => `/api/saber/file?path=${encodeURIComponent(f)}`;
  const list = [...(r.checkpoints || [])].reverse();
  return h('div.sb-ck',
    h('div.sb-ck-head', h('b', 'Checkpoints'), busy ? null : button('Save checkpoint', { shape: 'blob', kind: 'primary', size: 'sm', title: 'Keep this version to come back to; your edits are drafted, and Auto learns from the shots you kept and deleted', onclick: async () => {
      if (S.autoRun === r.id) { await checkpointFromEditor(); loadAuto(false); return; }
      const name = prompt('Name this checkpoint (optional):', ''); if (name === null) return;
      try { await api.post(`/api/saber/auto/${r.id}/checkpoint`, { name }); toast('Checkpoint saved.', 'ok'); loadAuto(false); } catch (e) { toast(e.message, 'bad'); }
    } })),
    list.length ? h('ul.sb-ck-list', list.map((c) => h('li',
      h('span', c.name), h('span.muted', `${c.shots} shots · ${timeAgo(c.at)}`),
      c.draft ? h('button.sb-use', { title: 'Play this checkpoint in the player above', onclick: (e) => { const v = e.target.closest('.sb-run')?.querySelector('video.sb-preview'); if (v) { v.src = fileUrl(c.draft); v.play().catch(() => {}); } } }, '▶') : h('span.muted', busy ? 'drafting…' : 'no draft'),
      busy ? null : h('button.sb-use', { title: 'Make this the current version again (its shots and draft)', onclick: async () => { try { await api.post(`/api/saber/auto/${r.id}/checkpoint/${c.cid}/restore`, {}); toast(`Back at "${c.name}".`, 'ok'); loadAuto(false); } catch (e) { toast(e.message, 'bad'); } } }, 'restore'),
      h('button.sb-use', { title: 'Delete this checkpoint', onclick: async () => { if (!confirm(`Delete the checkpoint "${c.name}"? Its draft goes too.`)) return; await api.del(`/api/saber/auto/${r.id}/checkpoint/${c.cid}`).catch((e) => toast(e.message, 'bad')); loadAuto(false); } }, '✕')))) : h('p.muted', 'None yet. Save one here, or from the editor with your changes.'));
}
/** Notes on the draft, in your words; Claude applies the new ones on "Revise". */
function commentsBox(r, busy) {
  const ta = h('textarea.sb-cm-text', { rows: 2, placeholder: 'What should change? e.g. "fewer shots in the first 10 seconds", "the shot at 22 s should come from the right", "more bolts at the camera"' });
  const open = (r.comments || []).filter((c) => !c.used).length;
  const post = (body) => api.post(`/api/saber/auto/${r.id}/comment`, body).then(() => loadAuto(false)).catch((e) => toast(e.message, 'bad'));
  return h('div.sb-cm',
    h('b', 'Comments'),
    (r.comments || []).length ? h('ul.sb-cm-list', r.comments.map((c) => h('li', { class: c.used ? 'used' : '' },
      h('span', c.text), h('span.muted', `${timeAgo(c.at)}${c.used ? ' · applied' : ''}`), h('button.sb-use', { title: 'Remove', onclick: () => post({ remove: c.at }) }, '✕')))) : null,
    h('div.row.sb-cm-add', ta,
      button('Add', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { const t = ta.value.trim(); if (t) post({ text: t }); } }),
      busy ? null : button(`Revise with Claude${open ? ` (${open})` : ''}`, { shape: 'blob', kind: 'primary', size: 'sm', title: 'Claude goes over the shots with your new comments, then a new draft is made (the current version is saved as a checkpoint first)', onclick: async () => {
        const t = ta.value.trim(); if (t) await api.post(`/api/saber/auto/${r.id}/comment`, { text: t }).catch(() => {});
        try { await api.post(`/api/saber/auto/${r.id}/revise`, {}); toast('Claude is applying your comments; a new draft follows.', 'ok'); loadAuto(false); } catch (e) { toast(e.message, 'bad'); }
      } })),
    h('p.muted', 'Claude can drop, re-aim and recolour shots from your comments. To add shots, use the editor.'));
}
/** A copy of a run's video with the sounds you pick, without rendering again. */
function mixRow(r) {
  const a = S.auto?.settings?.audio || { original: false, blasters: true, saber: true }, pick = { ...a };
  const box = (k, label) => h('label.toggle', h('input', { type: 'checkbox', checked: !!pick[k], onchange: (e) => { pick[k] = e.target.checked; } }), label);
  return h('div.row.sb-mix', h('span.muted', 'Download with:'), box('original', 'clip audio'), box('blasters', 'blasters'), box('saber', 'saber sounds'),
    button('Download', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => {
      try { const x = await api.post(`/api/saber/auto/${r.id}/mix`, { ...pick }); toast(`Saved: ${x.file}`, 'ok'); api.post(`/api/saber/auto/${r.id}/reveal`, { file: x.file }).catch(() => {}); } catch (e) { toast(e.message, 'bad'); }
    } }));
}
function autoSettingsCard() {
  const st = S.auto.settings;
  const out = h('div.sb-auto-choice', Object.entries(AUTO_OUT).map(([k, [label, help]]) => h('label', { class: st.outputs[k] ? 'on' : '' },
    h('input', { type: 'checkbox', checked: st.outputs[k], onchange: (e) => { e.target.closest('label').classList.toggle('on', e.target.checked); autoSet({ outputs: { [k]: e.target.checked } }); } }),
    h('span', h('b', label), h('small', help)))));
  const slider = (label, key, min, max, step, fmt) => { const v = h('span.sb-d3v', fmt(st[key])); return h('label.sb-d3', h('span', label), h('input', { type: 'range', min, max, step, value: st[key], oninput: (e) => { v.textContent = fmt(Number(e.target.value)); }, onchange: (e) => autoSet({ [key]: Number(e.target.value) }) }), v); };
  return h('div.card', h('div.card-head', h('h3', h('span.step', 'B'), 'How Auto works')),
    h('div.sb-cad-label', 'Before the final render'), autoChoice('sb-review', AUTO_REVIEW, st.review, (k) => autoSet({ review: k })),
    h('div.sb-cad-label', { style: { marginTop: '0.9rem' } }, 'Where the shots come from'), autoChoice('sb-shots', AUTO_SHOTS, st.shots, (k) => autoSet({ shots: k })),
    h('div.sb-cad-label', { style: { marginTop: '0.9rem' } }, 'What comes out'), out,
    h('div.sb-cad-label', { style: { marginTop: '0.9rem' } }, 'What you hear (draft and final)'),
    h('div.sb-auto-choice', Object.entries(AUTO_AUDIO).map(([k, [label, help]]) => h('label', { class: st.audio?.[k] ? 'on' : '' },
      h('input', { type: 'checkbox', checked: !!st.audio?.[k], onchange: (e) => { e.target.closest('label').classList.toggle('on', e.target.checked); autoSet({ audio: { [k]: e.target.checked } }); } }),
      h('span', h('b', label), h('small', help))))),
    h('div.sb-cad-label', { style: { marginTop: '0.9rem' } }, 'Feel'),
    h('div.sb-auto-feel',
      h('label.sb-d3', h('span', 'cadence'), h('select.gsel', { onchange: (e) => autoSet({ cadence: e.target.value }) }, h('option', { value: '' }, 'none (defaults)'), (S.cadences || []).map((p) => h('option', { value: p.name, selected: p.name === st.cadence }, p.name))), h('span')),
      h('label.sb-d3', h('span', 'colour'), h('select.gsel', { onchange: (e) => autoSet({ look: e.target.value }) }, h('option', { value: 'auto', selected: st.look === 'auto' }, 'Claude picks'), Object.entries(S.status?.looks || {}).map(([k, l]) => h('option', { value: k, selected: k === st.look }, l.label))), h('span')),
      slider('uncertain below', 'sure', 0, 1, 0.05, (x) => `${Math.round(x * 100)}%`),
      slider('sensitivity', 'sensitivity', 0.3, 1.5, 0.05, (x) => x.toFixed(2)),
      h('label.toggle', h('input', { type: 'checkbox', checked: st.depth, onchange: (e) => autoSet({ depth: e.target.checked }) }), '3D ricochets (at the camera, behind you)'),
      h('label.toggle', h('input', { type: 'checkbox', checked: st.claude, onchange: (e) => autoSet({ claude: e.target.checked }) }), `Claude reviews the shots${S.auto.claude ? '' : ' (not set up: see Connect)'}`)));
}
function paintRuns() {
  const box = document.getElementById('sb-auto-runs'); if (!box) return;
  const runs = S.auto?.runs || [];
  if (!runs.length) { box.replaceChildren(h('p.muted', 'Nothing yet. Drop a video in, or turn on the watched folder.')); S.runEls = new Map(); }
  else box.replaceChildren(...runs.map(runRow));
  // the open run's panel keeps its element while nothing changes, so its draft keeps playing
  const panel = document.getElementById('sb-run-panel'); if (!panel) return;
  const open = runs.find((r) => r.id === S.autoOpen);
  if (!open) { panel.replaceChildren(); S.runEls = new Map(); return; }
  const sig = JSON.stringify(open), old = S.runEls?.get(open.id);
  const el = old && old.sig === sig ? old : { sig, el: runCard(open) };
  S.runEls = new Map([[open.id, el]]);
  if (panel.firstChild !== el.el) panel.replaceChildren(el.el);
  return;
  // a run whose state has not changed keeps its element, so a draft that is playing is not interrupted
  const prev = S.runEls || new Map(), next = new Map();
  for (const r of runs) {
    const sig = JSON.stringify(r) + (S.autoOpen === r.id ? ':open' : '');
    const old = prev.get(r.id);
    next.set(r.id, old && old.sig === sig ? old : { sig, el: runCard(r) });
  }
  S.runEls = next;
  box.replaceChildren(...runs.map((r) => next.get(r.id).el));
}
function runCard(r) {
  const open = S.autoOpen === r.id;
  const kind = r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : r.status === 'review' ? 'warn' : '';
  const busy = !['review', 'done', 'failed'].includes(r.status);
  const fileUrl = (f) => `/api/saber/file?path=${encodeURIComponent(f)}`;
  const render = r.outputs?.find((o) => o.kind === 'render');
  return h('div.sb-run', { class: open ? 'open' : '' },
    h('div.sb-run-head',
      h('b', r.name.replace(/ auto$/, '')), h('span', { class: `chip ${kind}` }, AUTO_STATUS[r.status] || r.status),
      r.shots != null ? h('span.muted', `${r.shots} shot${r.shots === 1 ? '' : 's'}${r.unsure ? ` · ${r.unsure} unsure` : ''}`) : null,
      h('span.muted.sb-run-when', `${r.source === 'inbox' ? 'from the folder · ' : ''}${timeAgo(r.created)}`)),
    busy ? busyBar(r) : null,
    r.why ? h('p.sb-run-why', r.why) : null,
    S.autoRun === r.id ? syncLine() : null,
    r.draftRev != null && r.rev > r.draftRev && !busy && S.autoRun !== r.id ? h('p.sb-run-why', '✎ Edited in the editor since this draft. Save a checkpoint to draft the new version, or approve to render it.') : null,
    r.error ? h('p.bad', r.error) : null,
    r.status === 'review' && r.draft ? h('video.sb-preview', { src: fileUrl(r.draft), controls: true, preload: 'metadata' }) : null,
    r.status === 'done' && render ? h('video.sb-preview', { src: fileUrl(render.file), controls: true, preload: 'metadata' }) : null,
    r.status === 'done' && r.outputs ? h('ul.sb-run-out', r.outputs.map((o) => h('li', h('span.chip', { render: 'render', mp4: 'MP4', vertical: '9:16', project: 'project' }[o.kind]), h('span.mono', { title: o.file }, o.file), o.kind !== 'project' ? h('button.sb-use', { title: 'Show it in Explorer: from there, right-click → Send with Quick Share sends it back to your phone', onclick: () => api.post(`/api/saber/auto/${r.id}/reveal`, { file: o.file }).catch((e) => toast(e.message, 'bad')) }, 'show') : null))) : null,
    r.status === 'review' || r.status === 'done' ? mixRow(r) : null,
    r.status === 'review' || r.status === 'done' || r.checkpoints?.length ? checkpointsBox(r, busy) : null,
    r.status === 'review' || r.status === 'done' || r.comments?.length ? commentsBox(r, busy) : null,
    h('div.row.sb-run-acts',
      r.status === 'review' && r.shots ? button('Approve and render', { shape: 'blob', kind: 'primary', size: 'sm', onclick: () => autoAct(r, 'approve') }) : null,
      r.status === 'review' || r.status === 'failed' ? button('Rebuild', { shape: 'leaf', kind: 'ghost', size: 'sm', title: 'Build and draft again from the same shots (no new analysis, no new Claude call)', onclick: () => autoAct(r, 'rebuild') }) : null,
      r.status !== 'review' && !busy ? button('Run again', { shape: 'leaf', kind: 'ghost', size: 'sm', title: 'From scratch, with the current settings', onclick: () => autoAct(r, 'retry') }) : null,
      !busy || r.status === 'queued' ? button('✕', { shape: 'leaf', kind: 'danger', size: 'sm', title: 'Discard this run and what it made in the work folder (copies next to the original stay)', onclick: () => autoAct(r, 'discard') }) : null),
    h('details.sb-run-log', h('summary', 'Claude’s notes and the log'), h('div.sb-run-detail', { 'data-run': r.id }, h('p.muted', 'Loading…'))),
    (loadRunDetail(r.id), null));
}
async function loadRunDetail(id) {
  try {
    const r = await api.get(`/api/saber/auto/${id}`);
    const box = document.querySelector(`.sb-run-detail[data-run="${id}"]`); if (!box) return;
    const unsure = new Set(r.unsure || []);
    box.replaceChildren(
      r.summary ? h('p', r.summary) : null,
      r.cues?.length ? h('ul.sb-run-cues', r.cues.map((c) => h('li', { class: c.skip ? 'skip' : unsure.has(c.id) ? 'unsure' : '' },
        h('span.mono', `#${c.id} ${c.t.toFixed(2)} s`), h('span', c.skip ? 'dropped' : c.kind), h('span.mono', `${Math.round((c.confidence ?? 0) * 100)}%`),
        h('span', `${unsure.has(c.id) ? '⚠ ' : ''}${c.note || ''}${c.exit && !c.skip && c.via3 ? ` (${c.via3[2] > 0.05 ? 'comes at the camera' : c.via3[2] < -0.05 ? 'goes behind you' : 'across'})` : ''}`)))) : null,
      h('details', h('summary', 'log'), h('pre.sb-run-log', (r.log || []).map((l) => `${new Date(l.t).toLocaleTimeString()}  ${l.msg}`).join('\n'))));
  } catch (e) { toast(e.message, 'bad'); }
}
async function autoAct(r, what) {
  try {
    if (what === 'approve') { if (S.autoRun === r.id) { await sendBackToAuto(); return; } await api.post(`/api/saber/auto/${r.id}/approve`, {}); }
    if (what === 'rebuild') await api.post(`/api/saber/auto/${r.id}/retry`, { keepPlan: true });
    if (what === 'retry') await api.post(`/api/saber/auto/${r.id}/retry`, {});
    if (what === 'discard') { if (!confirm(`Discard the run for ${r.name.replace(/ auto$/, '')}? Its draft, render and project in the work folder go; the original video and any copies next to it stay.`)) return; await api.del(`/api/saber/auto/${r.id}`); }
    loadAuto(false);
  } catch (e) { toast(e.message, 'bad'); }
}
/** Loads an Auto run's shots into the editor, to change them by hand and send them back. */
// ------------------------------------------------------------------------------------- editor ↔ Auto, kept in sync
// A video with an Auto run is edited as that run: the editor shows the run's current shots, every change is saved
// to the run a moment after you make it, and a change made on the Auto tab (a checkpoint restored, Claude's
// revision, a new run) shows up in the editor by itself. The run's revision number tells who is behind.
const cueKey = () => JSON.stringify([S.cues.map((c) => ({ ...c, traits: undefined, legs: undefined })), S.subject || [], S.cam, S.crop]);
function pushToRun() {
  clearTimeout(S.pushTimer);
  S.pushTimer = setTimeout(async () => {
    S.pushTimer = null;
    if (!S?.autoRun || S.pulling) return;
    const key = cueKey();
    if (key === S.pushedKey) return;
    const id = S.autoRun;
    try {
      const x = await api.post(`/api/saber/auto/${id}/cues`, { base: S.autoRev, cues: S.cues.map((c) => ({ ...c, traits: undefined, legs: undefined })), subject: S.subject || [], cam: S.cam, crop: S.crop });
      if (S?.autoRun === id) { S.autoRev = x.rev; S.pushedKey = key; paintSync(); }
    } catch (e) {
      if (/changed elsewhere/.test(e.message)) { toast('This video’s shots were changed on the Auto tab; loading that version.', 'warn'); await pullRun(id, true); }
      else if (/working on this video/.test(e.message)) { S.syncNote = 'Auto is working on this video; your edits will be saved when it is done.'; paintSync(); pushToRun(); }
      else if (/fetch|network|load failed/i.test(e.message)) {   // Kaleido is restarting or not running: keep trying, nothing is lost
        S.syncNote = 'Kaleido is not reachable right now; your edits are kept here and will be saved as soon as it is back.'; paintSync();
        clearTimeout(S.retryTimer); S.retryTimer = setTimeout(() => { S.syncNote = null; pushToRun(); }, 3000);
      }
      else toast(`Could not save to Auto: ${e.message}`, 'bad');
    }
  }, 900);
}
/** Loads the run's current shots into the editor. */
async function pullRun(id, force = false) {
  if (!S) return;
  S.pulling = true;
  try {
    const r = await api.get(`/api/saber/auto/${id}`);
    if (!S || (S.autoRun && S.autoRun !== id)) return;
    if (!force && S.pushTimer) return;                       // your own edit is on its way; it wins
    S.cues = (r.cues || []).map((c) => ({ ...c })); S.subject = r.subject || []; S.cam = r.cam || CAM_DEFAULT; S.name = r.name; S.project = r.project; S.autoRun = r.id;
    if (r.crop) { S.crop = r.crop; S.crops.set(S.video.id, r.crop); }
    S.autoRev = r.rev || 0; S.draftRev = r.draftRev ?? null; S.pushedKey = cueKey();
    // a version loaded from the run is a step of its own: undo goes back to what you had before it
    if (force || !S.histNow) resetHistory(); else recordStep();
    if (S.sel >= S.cues.length) S.sel = S.cues.length - 1;
    if (S.tab === 'auto') { paintCues(); paintSync(); }
  } catch (e) { toast(e.message, 'bad'); } finally { if (S) S.pulling = false; }
}
/** The newest Auto run of a video, if it has one, becomes what the editor edits. */
async function linkRun(v) {
  try {
    const runs = S.runsCache || (await api.get('/api/saber/auto')).runs;
    const r = (runs || []).filter((x) => x.video === v.file && x.status !== 'discarded').sort((a, b) => b.created.localeCompare(a.created))[0];
    if (!r || S?.video?.id !== v.id) return;
    S.autoRun = r.id; S.autoOpen = r.id;
    await pullRun(r.id, true);
    render();
  } catch { /* no Auto: a plain edit */ }
}
/** A line under the shots saying whether the editor and the run's draft agree. */
function syncLine() {
  if (!S.autoRun) return null;
  const behind = S.draftRev != null && S.autoRev != null && S.autoRev > S.draftRev;
  return h('p#sb-sync.muted', { style: { marginTop: '0.5rem' } }, S.syncNote || (behind ? '✓ Saved to Auto as you edit. The draft on the Auto tab shows an older version: Save checkpoint to draft this one.' : '✓ Saved to Auto as you edit; the Auto draft shows this version.'));
}
function paintSync() { const el = document.getElementById('sb-sync'); if (el) el.replaceWith(syncLine() || h('span#sb-sync')); }
async function autoToEditor(id) {
  try {
    const r = await api.get(`/api/saber/auto/${id}`);
    let v = S.videos.find((x) => x.file === r.video);
    if (!v) { const a = await api.post('/api/saber/videos', { file: r.video }); S.videos = a.videos; v = S.videos.find((x) => x.id === a.id); }
    if (!v) { toast('That video is gone', 'bad'); return; }
    S.tab = 'auto'; pickVideo(v); S.autoOpen = id;
    S.autoRun = r.id; await pullRun(r.id, true);
    S.sel = S.cues.length ? 0 : -1;
    render();

  } catch (e) { toast(e.message, 'bad'); }
}
async function checkpointFromEditor() {
  const name = prompt('Name this checkpoint (optional):', '') ;
  if (name === null) return;
  try {
    clearTimeout(S.pushTimer); S.pushTimer = null;
    const x = await api.post(`/api/saber/auto/${S.autoRun}/checkpoint`, { name, cues: S.cues.map((c) => ({ ...c, traits: undefined, legs: undefined })), subject: S.subject || [], cam: S.cam, crop: S.crop });
    S.autoRev = x.rev; S.pushedKey = cueKey();
    saveSheet(); toast('Checkpoint saved. Its draft is being made (the bar above shows it); keep editing if you like.', 'ok');
  } catch (e) { toast(e.message, 'bad'); }
}
async function sendBackToAuto() {
  try {
    clearTimeout(S.pushTimer); S.pushTimer = null;
    await api.post(`/api/saber/auto/${S.autoRun}/approve`, { cues: S.cues.map((c) => ({ ...c, traits: undefined, legs: undefined })), subject: S.subject || [], cam: S.cam, crop: S.crop });
    saveSheet(); S.autoOpen = S.autoRun; loadAuto(false); toast('Approved: Auto renders the final with your shots (the bar above shows it).', 'ok');
  } catch (e) { toast(e.message, 'bad'); }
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
      h('li', h('b', 'Cadence. '), 'A reference clip\'s kept cues are measured: the gaps between shots (split into volleys wherever two shots are more than 0.8 s apart), volley sizes, the pause between volleys, and, from the cues you timed by hand, flight and ricochet times (medians and quartiles). The numbers are saved as a profile in the work folder\'s cadence/ folder; the footage is not. The profile in use sets the timing of new cues, can retime every cue you have not timed yourself, flags cues closer together than 60 % of the reference\'s fastest pair, and is described to Claude alongside the frames.'),
      h('li', h('b', 'Deflect physics. '), 'Each deflect notes exactly when it meets the blade (the impact time and frame). Mark the blade on that frame (hilt, then tip) and, if it is swinging, again two frames later. The bounce then works like billiards off a moving cushion: in the blade\'s frame of reference the bolt\'s speed across the blade is reversed and scaled by a bounce factor, its speed along the blade is scaled by a slide factor, and the blade\'s own speed at the struck point is added back. So a faster bolt leaves faster, a glancing hit leaves glancing, and a swing throws the bolt the way the blade moves. The ricochet flies until it leaves the picture, and its duration follows from its speed. On reference clips, where you place C by hand to match the film, the same numbers are measured instead and saved in the cadence profile; its median bounce and slide then drive the physics on your own edits.'),
      h('li', h('b', 'Auto. '), 'The Auto tab does the whole edit on its own. Videos come in through a watched folder (anything new that lands there, once it has finished copying) or the upload box. Each one is read without a browser: blaster sounds in the soundtrack are heard, and the blades are followed frame by frame (the brightest, thinnest moving things in the shot); a blade lighting up, a fast swing, or a swing that stops dead or snaps back is where a bolt meets the blade (with the shot source on Blades only, the soundtrack is ignored). Each bolt comes in from a shooter off the side of the picture at about chest height, flies at film speed (a handful of frames), strikes the blade where the tracker saw it and leaves nearly as fast. Claude then looks at the impact frame of each shot, drops the false ones (spins, walking about), aims and colours the rest and finds your torso for the cut-out. Each deflect bounces off the blade where the tracker saw it, two frames of swing included, and with 3D on some come at the camera and some go behind you, in the proportions of the cadence profile you pick. Then it builds, renders a half-size draft with sound, and (depending on the review setting) waits for you, goes straight on, or waits only when a shot is uncertain. Open in the editor loads the shots for hand changes; Send back to Auto finishes with them. The final render gets the blaster sounds, a copy next to the original, a 9:16 cut and the project, each as you choose.'),
      h('li', h('b', 'Depth (3D). '), 'Bolts fly in a 3D world, not just across the picture. Under Depth on a deflect: where the bolt comes from (behind the subject or from the lens side), how far the blade leans towards or away from the camera, which face of the blade it strikes, and how much the swing moves towards the camera. A hit on the near face or a blade leaning at the lens sends the ricochet out through the fourth wall: it swells and leaves past the camera. A hit on the far face sends it away behind the performer: it shrinks into the distance. To have it pass behind them, click ◎ mark subject and click on the performer (body, not the blade); the build cuts them out of a second copy of the footage with Object Matte and lays that over the part of the bolt that is behind them. Classic segmentation can miss arms and hair; with MobileSAM installed in EffectCraft the build uses it for a cleaner cut-out. Camera sets how strong the perspective is (nearer = stronger).'),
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
