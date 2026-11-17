// Tool 02 · the Equalizer: EQ Eight rebuilt as a full desk. Eight bands you drag on the screen, a live spectrum
// before and after, Stereo / L/R / M/S modes, 12-24-48 dB cuts, adaptive Q, band audition, A/B compare, presets,
// gain match, note readouts, and every sound source this PC can offer. The DSP is lib/devices.js (createEq8).
import { h, clear, button, toast } from '../lib/ui.js';
import { getCtx, wake, library, streamUrl, Source, knob, fmtHz, noteName, logX, logF, clamp, fmtTime } from '../lib/audio.js';
import { createEq8, EQ_TYPES, EQ_PRESETS, freshBands } from '../lib/devices.js';
import { createTrip } from '../lib/trip.js';

const DB = 18;                                   // the screen shows ±18 dB (zoom switches it)
const HUE = (i) => (318 + i * 43) % 360;
const colour = (i, a = 1) => `hsla(${HUE(i)},100%,70%,${a})`;
const KEY = 'kaleido:eq';

let S = null;   // page state

export async function mount(el) {
  const ctx = getCtx();
  const eq = createEq8(ctx);
  const src = new Source();
  src.out.connect(eq.input);
  const hear = ctx.createGain(); eq.output.connect(hear); hear.connect(ctx.destination);
  const trip = createTrip({ analyser: eq.post });
  S = { eq, src, hear, trip, picked: 2, range: DB, showPre: true, showPost: true, waterfall: false, ab: { a: null, b: null }, slot: 'a', hover: null, raf: 0, lib: null, filter: '', match: false, matchDb: 0 };
  restore();

  el.append(
    h('div.page-head', h('div.eyebrow.prism', 'tool 02'), h('h2', 'Equalizer'),
      h('p', 'EQ Eight, rebuilt as a desk: eight bands you drag on the picture, the sound before and after, stereo or mid/side, and the honest readouts. Put anything through it: a track from the library, a file, the mic, or another tab.')),
    h('div.eq-top', sourceCard(), h('div#eq-side')),
    h('div.card.eq-panel',
      h('div.eq-head',
        h('div.seg#eq-presets', Object.entries(EQ_PRESETS).map(([k, p]) => h('button', { onclick: () => preset(k) }, p.label))),
        h('div.row',
          h('div.seg', ['stereo', 'lr', 'ms'].map((m) => h('button', { class: m === S.eq.state.mode ? 'on' : '', dataset: { mode: m }, onclick: () => mode(m) }, { stereo: 'Stereo', lr: 'L / R', ms: 'M / S' }[m]))),
          h('div.seg#eq-edit', ['a', 'b'].map((k) => h('button', { dataset: { edit: k }, onclick: () => edit(k) }, k.toUpperCase()))),
          h('div.seg', [6, 12, 18, 30].map((r) => h('button', { class: r === S.range ? 'on' : '', dataset: { range: r }, onclick: () => { S.range = r; document.querySelectorAll('[data-range]').forEach((b) => b.classList.toggle('on', +b.dataset.range === r)); place(); } }, `±${r}`))),
          h('button.gbtn.sm#eq-adapt', { onclick: () => { eq.setAdaptive(!eq.state.adaptiveQ); document.getElementById('eq-adapt').classList.toggle('on', eq.state.adaptiveQ); save(); } }, 'Adaptive Q'),
          h('button.gbtn.sm#eq-pre', { class: 'on', onclick: (e) => { S.showPre = !S.showPre; e.currentTarget.classList.toggle('on', S.showPre); } }, 'In'),
          h('button.gbtn.sm#eq-post', { class: 'on', onclick: (e) => { S.showPost = !S.showPost; e.currentTarget.classList.toggle('on', S.showPost); } }, 'Out'),
          h('button.gbtn.sm#eq-wfbtn', { onclick: (e) => { S.waterfall = !S.waterfall; e.currentTarget.classList.toggle('on', S.waterfall); } }, 'Waterfall'),
          h('button.gbtn.sm#eq-trip', { onclick: (e) => { e.currentTarget.classList.toggle('on', trip.toggle()); } }, 'Trip'),
        ),
      ),
      h('div.screen.eq-screen#eq-screen', h('canvas#eq-wf'), h('canvas#eq-canvas'), h('div#eq-dots'), h('div.eq-hover#eq-hover')),
      h('div.eq-bands#eq-bands'),
      h('div.eq-foot',
        h('div.row',
          knobOut(), knobMatch(),
          h('div.seg#eq-ab', h('button.on', { dataset: { slot: 'a' }, onclick: () => slot('a') }, 'A'), h('button', { dataset: { slot: 'b' }, onclick: () => slot('b') }, 'B'),
            h('button', { onclick: () => { S.ab[S.slot === 'a' ? 'b' : 'a'] = snapshot(); toast(`Copied ${S.slot.toUpperCase()} → ${S.slot === 'a' ? 'B' : 'A'}`, 'ok'); } }, 'copy →')),
          button('Save preset', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: savePreset }),
          button('Reset', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => preset('flat') }),
        ),
        h('p.muted', 'Drag a dot: sideways for frequency, up or down for gain. Scroll on a dot for width (Q). Double-click resets it. Alt-click solos a band so you hear only what it touches. Hover anywhere to read the note under the cursor.'),
      ),
    ),
    h('div.grid.three.eq-notes',
      note('Stereo, L/R, M/S', 'Stereo links both channels. L/R gives each channel its own eight bands (edit A for left, B for right). M/S splits into mid (what is in the centre) and side (what is only in the stereo spread): cut lows from the side to tighten the bass, add air only to the side to widen.'),
      note('Cuts and slopes', 'Low cut and high cut have 12, 24 or 48 dB per octave. 12 is gentle and musical, 48 is a wall. Q on a cut sets the bump at the corner (above 0.71 it rings).'),
      note('Adaptive Q and gain match', 'With Adaptive Q on, a band gets narrower the harder you push it, which keeps boosts focused. Gain match trims the output so that comparing with the band bypassed is about loudness, not louder-sounds-better.'),
    ),
  );
  bandStrip();
  dots();
  paintMode();
  await loadLibrary();
  size();
  const ro = new ResizeObserver(size); ro.observe(document.getElementById('eq-screen'));
  S.raf = requestAnimationFrame(draw);
  src.onchange = () => paintSource();
  src.audio.addEventListener('play', paintSource); src.audio.addEventListener('pause', paintSource); src.audio.addEventListener('timeupdate', paintSource);
  const key = (e) => { if (e.target.matches?.('input, textarea, select')) return; if (e.key === ' ' && src.kind !== 'none') { e.preventDefault(); src.toggle(); } if (e.key.toLowerCase() === 't') trip.toggle(); };
  document.addEventListener('keydown', key);
  return () => { cancelAnimationFrame(S.raf); ro.disconnect(); document.removeEventListener('keydown', key); src.dispose(); eq.dispose(); trip.dispose(); S = null; };
}

// ---------------------------------------------------------------------------------------------------- source card
function sourceCard() {
  const dev = h('select.gsel#eq-device', h('option', { value: '' }, 'Default input'));
  const list = () => navigator.mediaDevices?.enumerateDevices?.().then((all) => {
    const keep = dev.value; clear(dev); dev.append(h('option', { value: '' }, 'Default input'));
    all.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default').forEach((d, i) => dev.append(h('option', { value: d.deviceId }, d.label || `Input ${i + 1}`)));
    dev.value = keep;
  });
  list();
  navigator.mediaDevices?.addEventListener?.('devicechange', list);
  const zone = h('div.dropzone', 'drop an audio file here, or click to pick one');
  const pick = h('input', { type: 'file', accept: 'audio/*', hidden: true, onchange: (e) => e.target.files[0] && S.src.loadFile(e.target.files[0]).then(() => { S.hear.gain.value = 1; S.src.audio.play().catch(() => {}); }) });
  zone.addEventListener('click', () => pick.click());
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) S.src.loadFile(f).then(() => { S.hear.gain.value = 1; S.src.audio.play().catch(() => {}); }); });
  return h('div.card.eq-source',
    h('div.card-head', h('h3', 'What goes through it'), h('span#eq-now.muted', 'nothing yet')),
    h('div.searchbar', h('input.input', { placeholder: 'search the library', oninput: (e) => { S.filter = e.target.value.toLowerCase(); paintLibrary(); } }),
      button('rescan', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => loadLibrary(true) })),
    h('div.tracklist#eq-lib', h('p.muted', 'Reading the library…')),
    h('div.eq-transport',
      h('button.gbtn.big.play#eq-play', { onclick: () => S.src.toggle() }, 'Play'),
      h('input.xf#eq-seek', { type: 'range', min: 0, max: 1000, value: 0, oninput: (e) => { const a = S.src.audio; if (a.duration) a.currentTime = (e.target.value / 1000) * a.duration; } }),
      h('span.readout#eq-time', '0:00 / 0:00'),
      h('label.toggle', h('input#eq-loop', { type: 'checkbox', onchange: (e) => { S.src.audio.loop = e.target.checked; } }), 'loop'),
    ),
    zone, pick,
    h('div.row', { style: { marginTop: '0.6rem' } },
      dev,
      button('Listen to the mic', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { await S.src.mic(dev.value); S.hear.gain.value = 0; document.getElementById('eq-hear').checked = false; toast('Listening. "Hear the result" is off: speakers + mic = howling. Headphones only.', 'ok'); list(); } catch (e) { toast('The microphone was not allowed, or none was found.', 'bad'); } } }),
      button('Capture a tab', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { await S.src.capture(); const t = S.src.stream.getAudioTracks()[0]; const silenced = !!(t.getSettings && t.getSettings().suppressLocalAudioPlayback); S.hear.gain.value = silenced ? 1 : 0; document.getElementById('eq-hear').checked = silenced; toast(silenced ? 'Capturing a tab: its own sound is silenced, you hear the EQ.' : 'Capturing. "Hear the result" is off so you do not hear it twice.', 'ok'); } catch (e) { toast(e.message || 'Nothing was chosen to capture.', 'bad'); } } }),
      h('label.toggle', h('input#eq-hear', { type: 'checkbox', checked: true, onchange: (e) => { S.hear.gain.value = e.target.checked ? 1 : 0; } }), 'hear the result'),
    ),
  );
}
async function loadLibrary(rescan) {
  try { S.lib = await library(rescan); paintLibrary(); } catch (e) { document.getElementById('eq-lib').replaceChildren(h('p.muted', 'The library could not be read: ' + e.message)); }
}
function paintLibrary() {
  const box = document.getElementById('eq-lib'); if (!box || !S.lib) return;
  clear(box);
  const rows = S.lib.tracks.filter((t) => !S.filter || (t.title + ' ' + t.folder).toLowerCase().includes(S.filter)).slice(0, 300);
  if (!S.lib.tracks.length) { box.append(h('p.muted', `No audio found under ${S.lib.folders.join(', ') || 'any folder'}. Add folders on the Settings page.`)); return; }
  if (!rows.length) { box.append(h('p.muted', 'Nothing matches.')); return; }
  rows.forEach((t) => box.append(h('div.trow', { class: S.src.title === t.title ? 'on' : '', onclick: () => play(t) },
    h('div.tt', h('b', t.title), h('small', t.folder)), h('div.meta', h('span', t.ext.slice(1))))));
}
async function play(t) {
  await wake();
  await S.src.loadUrl(streamUrl(t.id), t.title);
  S.hear.gain.value = 1; document.getElementById('eq-hear').checked = true;
  S.src.audio.play().catch(() => toast('That track would not start', 'bad'));
  paintLibrary();
}
function paintSource() {
  if (!S) return;
  const a = S.src.audio, now = document.getElementById('eq-now'), play = document.getElementById('eq-play'), seek = document.getElementById('eq-seek'), time = document.getElementById('eq-time');
  if (!now) return;
  now.textContent = S.src.kind === 'none' ? 'nothing yet' : { track: 'playing from the library', file: 'your file', mic: 'listening', tab: 'capturing' }[S.src.kind] + ' · ' + S.src.title;
  play.textContent = S.src.playing && (S.src.kind === 'track' || S.src.kind === 'file') ? 'Pause' : 'Play';
  play.disabled = !(S.src.kind === 'track' || S.src.kind === 'file');
  if (a.duration) { seek.value = Math.round((a.currentTime / a.duration) * 1000); time.textContent = `${fmtTime(a.currentTime)} / ${fmtTime(a.duration)}`; }
}

// ---------------------------------------------------------------------------------------------------- the knobs under the screen
function knobOut() {
  const k = knob({ label: 'Output gain', short: 'Output', min: -18, max: 18, value: S.eq.state.gain, fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`, on: (v) => { S.eq.setGain(v); save(); } });
  S.outKnob = k; return k.el;
}
function knobMatch() {
  const b = h('button.gbtn.sm#eq-match', { onclick: () => { S.match = !S.match; b.classList.toggle('on', S.match); matchGain(); } }, 'Gain match');
  return b;
}
/** Gain match: trim the output by the average of the curve, so boosts don't just sound louder. */
function matchGain() {
  if (!S.match) { S.eq.setGain(S.outKnob.get()); return; }
  const r = S.eq.response(S.eq.state.edit);
  let s = 0; for (let k = 0; k < r.length; k++) s += r[k] - S.eq.state.gain;
  const avg = s / r.length;
  S.eq.setGain(S.outKnob.get() - avg * 0.8);
}

// ---------------------------------------------------------------------------------------------------- bands
function bands() { return S.eq.state.bands[S.eq.state.edit]; }
function bandStrip() {
  const box = document.getElementById('eq-bands'); if (!box) return;
  clear(box);
  bands().forEach((b, i) => {
    const cut = EQ_TYPES[b.type].cut;
    const row = h('div.eq-band', { class: `${i === S.picked ? 'on' : ''} ${b.on ? '' : 'off'} ${S.eq.state.solo === i ? 'solo' : ''}`, style: { '--dc': colour(i) }, onclick: () => { S.picked = i; mark(); } },
      h('div.eq-band-head',
        h('button.eq-num', { title: 'On / off', onclick: (e) => { e.stopPropagation(); setBand(i, { on: !b.on }); } }, String(i + 1)),
        h('select.gsel', { onchange: (e) => setBand(i, { type: e.target.value, on: true }), onclick: (e) => e.stopPropagation() }, Object.entries(EQ_TYPES).map(([k, t]) => h('option', { value: k, selected: k === b.type }, t.label))),
        h('button.gbtn.sm', { class: S.eq.state.solo === i ? 'on' : '', title: 'Audition: hear only this band', onclick: (e) => { e.stopPropagation(); S.eq.setSolo(S.eq.state.solo === i ? -1 : i); bandStrip(); } }, 'S'),
      ),
      h('div.eq-band-vals',
        h('b', fmtHz(b.f)), h('small', noteName(b.f)),
        h('span', cut ? (b.type === 'notch' ? `Q ${b.q.toFixed(2)}` : `${b.slope} dB/oct · Q ${b.q.toFixed(2)}`) : `${b.g > 0 ? '+' : ''}${b.g.toFixed(1)} dB · Q ${b.q.toFixed(2)}`),
      ),
      (b.type === 'lowcut' || b.type === 'highcut') ? h('div.seg.sm', [12, 24, 48].map((s) => h('button', { class: s === b.slope ? 'on' : '', onclick: (e) => { e.stopPropagation(); setBand(i, { slope: s }); } }, `${s}`))) : null,
    );
    box.append(row);
  });
}
function mark() {
  document.querySelectorAll('.eq-band').forEach((r, j) => r.classList.toggle('on', j === S.picked));
  document.querySelectorAll('.eq-dot').forEach((d, j) => d.classList.toggle('on', j === S.picked));
}
let saveT = 0;
function setBand(i, patch, quiet) {
  S.eq.setBand(i, patch);
  place(); if (!quiet) bandStrip(); matchGain();
  clearTimeout(saveT); saveT = setTimeout(save, 400);
}
function dots() {
  const box = document.getElementById('eq-dots'); clear(box);
  bands().forEach((b, i) => {
    const d = h('button.eq-dot', { style: { '--dc': colour(i) }, 'aria-label': `Band ${i + 1}` }, String(i + 1));
    let dragging = false;
    d.addEventListener('pointerdown', (e) => {
      if (e.altKey) { S.eq.setSolo(S.eq.state.solo === i ? -1 : i); bandStrip(); return; }
      dragging = true; S.picked = i; d.setPointerCapture(e.pointerId); mark(); e.preventDefault();
    });
    d.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const r = document.getElementById('eq-screen').getBoundingClientRect(), b2 = bands()[i];
      const patch = { f: Math.round(fOf(e.clientX - r.left)), on: true };
      if (!EQ_TYPES[b2.type].cut) patch.g = Math.round(dbOf(e.clientY - r.top) * 10) / 10;
      setBand(i, patch, true);
      strip1(i);
    });
    d.addEventListener('pointerup', () => { dragging = false; bandStrip(); });
    d.addEventListener('dblclick', () => setBand(i, { g: 0 }));
    d.addEventListener('wheel', (e) => { e.preventDefault(); S.picked = i; const b2 = bands()[i]; setBand(i, { q: clamp(Math.round(b2.q * (e.deltaY < 0 ? 1.12 : 0.89) * 100) / 100, 0.1, 18) }); }, { passive: false });
    d.addEventListener('keydown', (e) => {
      const b2 = bands()[i], step = e.shiftKey ? 3 : 1;
      if (e.key === 'ArrowUp') setBand(i, { g: Math.min(DB, b2.g + step) }); else if (e.key === 'ArrowDown') setBand(i, { g: Math.max(-DB, b2.g - step) });
      else if (e.key === 'ArrowRight') setBand(i, { f: Math.min(20000, Math.round(b2.f * 1.06)) }); else if (e.key === 'ArrowLeft') setBand(i, { f: Math.max(20, Math.round(b2.f / 1.06)) });
      else return; e.preventDefault(); S.picked = i;
    });
    box.append(d);
  });
  const scr = document.getElementById('eq-screen');
  scr.addEventListener('pointermove', (e) => { const r = scr.getBoundingClientRect(); S.hover = [e.clientX - r.left, e.clientY - r.top]; });
  scr.addEventListener('pointerleave', () => { S.hover = null; });
  scr.addEventListener('dblclick', (e) => {       // double-click empty screen: move the picked band here
    if (e.target.closest('.eq-dot')) return;
    const r = scr.getBoundingClientRect(); const b = bands()[S.picked];
    setBand(S.picked, { f: Math.round(fOf(e.clientX - r.left)), g: EQ_TYPES[b.type].cut ? b.g : Math.round(dbOf(e.clientY - r.top) * 10) / 10, on: true });
  });
}
function strip1(i) { // light update of one card while dragging (full redraw would kill the select)
  const row = document.querySelectorAll('.eq-band')[i]; if (!row) return;
  const b = bands()[i], cut = EQ_TYPES[b.type].cut, v = row.querySelector('.eq-band-vals');
  v.children[0].textContent = fmtHz(b.f); v.children[1].textContent = noteName(b.f);
  v.children[2].textContent = cut ? (b.type === 'notch' ? `Q ${b.q.toFixed(2)}` : `${b.slope} dB/oct · Q ${b.q.toFixed(2)}`) : `${b.g > 0 ? '+' : ''}${b.g.toFixed(1)} dB · Q ${b.q.toFixed(2)}`;
}

// ---------------------------------------------------------------------------------------------------- modes, presets, A/B
function mode(m) {
  S.eq.setMode(m);
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  paintMode(); bandStrip(); place(); save();
}
function edit(k) { S.eq.setEdit(k); paintMode(); bandStrip(); place(); }
function paintMode() {
  const st = S.eq.state, ed = document.getElementById('eq-edit');
  ed.classList.toggle('hidden', st.mode === 'stereo');
  ed.querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.edit === st.edit); b.textContent = st.mode === 'ms' ? (b.dataset.edit === 'a' ? 'Mid' : 'Side') : (b.dataset.edit === 'a' ? 'Left' : 'Right'); });
  document.getElementById('eq-adapt').classList.toggle('on', st.adaptiveQ);
}
function preset(k) {
  const p = EQ_PRESETS[k] || S.userPresets?.[k]; if (!p) return;
  const base = freshBands();
  base.forEach((b, i) => Object.assign(b, p.set[i] || {}));
  S.eq.load(p.bands || base);
  bandStrip(); place(); matchGain(); save();
  document.querySelectorAll('#eq-presets button').forEach((b) => b.classList.toggle('on', b.textContent === p.label));
}
function snapshot() { return { bands: { a: S.eq.state.bands.a.map((b) => ({ ...b })), b: S.eq.state.bands.b.map((b) => ({ ...b })) }, mode: S.eq.state.mode, gain: S.eq.state.gain, adaptiveQ: S.eq.state.adaptiveQ }; }
function applySnapshot(s) {
  if (!s) return;
  S.eq.load(s.bands.a, 'a'); S.eq.load(s.bands.b, 'b'); S.eq.setMode(s.mode); S.eq.setAdaptive(s.adaptiveQ); S.eq.setGain(s.gain); S.outKnob.set(s.gain, true);
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === s.mode));
  paintMode(); bandStrip(); place();
}
function slot(k) {
  S.ab[S.slot] = snapshot();
  S.slot = k;
  document.querySelectorAll('#eq-ab [data-slot]').forEach((b) => b.classList.toggle('on', b.dataset.slot === k));
  if (S.ab[k]) applySnapshot(S.ab[k]); else S.ab[k] = snapshot();
}
function savePreset() {
  const name = prompt('Name this preset'); if (!name) return;
  S.userPresets = S.userPresets || {};
  S.userPresets[name] = { label: name, bands: S.eq.state.bands.a.map((b) => ({ ...b })) };
  try { localStorage.setItem(KEY + ':presets', JSON.stringify(S.userPresets)); } catch { /* full */ }
  document.getElementById('eq-presets').append(h('button', { onclick: () => preset(name) }, name));
  toast('Saved', 'ok');
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(snapshot())); } catch { /* full */ } }
function restore() {
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && s.bands) { S.eq.load(s.bands.a, 'a'); S.eq.load(s.bands.b, 'b'); S.eq.setMode(s.mode || 'stereo'); S.eq.setAdaptive(s.adaptiveQ); S.eq.setGain(s.gain || 0); } } catch { /* fresh */ }
  try { S.userPresets = JSON.parse(localStorage.getItem(KEY + ':presets') || '{}'); } catch { S.userPresets = {}; }
  queueMicrotask(() => { const box = document.getElementById('eq-presets'); if (box) for (const [k, p] of Object.entries(S.userPresets)) box.append(h('button', { onclick: () => preset(k) }, p.label)); });
}

// ---------------------------------------------------------------------------------------------------- drawing
let W = 0, H = 0, PADL = 46, PADR = 16, PADT = 14, PADB = 30;
const plotW = () => Math.max(10, W - PADL - PADR), plotH = () => Math.max(10, H - PADT - PADB);
const xOf = (f) => PADL + logX(f) * plotW();
const fOf = (x) => logF((x - PADL) / plotW());
const yOf = (db) => PADT + plotH() / 2 - (db / S.range) * (plotH() / 2);
const dbOf = (y) => clamp(((PADT + plotH() / 2 - y) / (plotH() / 2)) * S.range, -DB, DB);
let g = null, wg = null, spec = null, specPre = null;
function size() {
  const scr = document.getElementById('eq-screen'), cv = document.getElementById('eq-canvas'), wf = document.getElementById('eq-wf');
  if (!scr || !cv) return;
  const dpr = Math.min(2, devicePixelRatio || 1);
  W = scr.clientWidth; H = scr.clientHeight; if (!W || !H) return;
  PADL = W < 560 ? 36 : 46;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  wf.width = Math.round(W * dpr); wf.height = Math.round(H * dpr); wg = wf.getContext('2d'); wg.setTransform(dpr, 0, 0, dpr, 0, 0);
  spec = new Float32Array(S.eq.post.frequencyBinCount); specPre = new Float32Array(S.eq.pre.frequencyBinCount);
  place();
}
function place() {
  if (!S || !W) return;
  const ds = document.querySelectorAll('.eq-dot');
  bands().forEach((b, i) => { const d = ds[i]; if (!d) return; d.style.left = xOf(b.f) + 'px'; d.style.top = yOf(EQ_TYPES[b.type].cut ? 0 : clamp(b.g, -S.range, S.range)) + 'px'; d.classList.toggle('off', !b.on); d.classList.toggle('on', i === S.picked); d.classList.toggle('solo', S.eq.state.solo === i); });
}
function specPoints(an, buf) {
  an.getFloatFrequencyData(buf);
  const nyq = getCtx().sampleRate / 2, binHz = nyq / buf.length, pts = [], N = 300, last = buf.length - 1;
  let peakV = -Infinity, peakF = 0;
  for (let k = 0; k < N; k++) {
    const f = logF(k / (N - 1)), f0 = logF((k - 0.5) / (N - 1)), f1 = logF((k + 0.5) / (N - 1)), lo = f0 / binHz, hi = f1 / binHz, fb = f / binHz;
    let v;
    if (hi - lo <= 1) { const b0 = Math.min(last, Math.floor(fb)), fr = fb - b0; v = buf[b0] * (1 - fr) + buf[Math.min(last, b0 + 1)] * fr; }
    else { v = -Infinity; for (let b = Math.max(0, Math.ceil(lo)); b <= Math.min(last, Math.floor(hi)); b++) if (buf[b] > v) v = buf[b]; }
    if (v > peakV) { peakV = v; peakF = f; }
    pts.push([xOf(f), isFinite(v) ? clamp((v + 100) / 80, 0, 1) : 0]);
  }
  return { pts, peakV, peakF };
}
function draw(now) {
  if (!S) return;
  S.raf = requestAnimationFrame(draw);
  if (!g || !W) return;
  const t = now / 1000, shift = t * 14, L = PADL, R = W - PADR, T = PADT, B = H - PADB, small = W < 560;
  g.clearRect(0, 0, W, H);
  // grid
  g.lineWidth = 1; g.font = `600 ${small ? 10 : 11.5}px "Instrument Sans", system-ui, sans-serif`; g.textBaseline = 'middle';
  for (const f of [30, 40, 60, 70, 80, 90, 300, 400, 600, 700, 800, 900, 3000, 4000, 6000, 7000, 8000, 9000]) { const x = Math.round(xOf(f)) + 0.5; g.strokeStyle = 'rgba(244,239,230,.05)'; g.beginPath(); g.moveTo(x, T); g.lineTo(x, B); g.stroke(); }
  const marks = small ? [20, 100, 1000, 10000, 20000] : [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
    const x = Math.round(xOf(f)) + 0.5; g.strokeStyle = 'rgba(244,239,230,.13)'; g.beginPath(); g.moveTo(x, T); g.lineTo(x, B + 5); g.stroke();
    if (!marks.includes(f)) continue;
    g.fillStyle = 'rgba(244,239,230,.85)'; g.textAlign = f === 20000 ? 'right' : f === 20 ? 'left' : 'center'; g.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), f === 20000 ? R : f === 20 ? L : x, B + 17);
  }
  const steps = S.range <= 6 ? 2 : S.range <= 12 ? 3 : 6;
  for (let d = -S.range; d <= S.range; d += steps) {
    const y = Math.round(yOf(d)) + 0.5; g.strokeStyle = d === 0 ? 'rgba(244,239,230,.42)' : 'rgba(244,239,230,.1)'; g.beginPath(); g.moveTo(L, y); g.lineTo(R, y); g.stroke();
    if (Math.abs(d) === S.range) continue; g.fillStyle = 'rgba(244,239,230,.75)'; g.textAlign = 'right'; g.fillText((d > 0 ? '+' : '') + d, L - 7, y);
  }
  g.save(); g.beginPath(); g.rect(L, T - 6, R - L, B - T + 6); g.clip();
  // spectra
  const post = specPoints(S.eq.post, spec), pre = S.showPre ? specPoints(S.eq.pre, specPre) : null;
  if (S.waterfall) {
    wg.globalCompositeOperation = 'copy'; wg.drawImage(document.getElementById('eq-wf'), 0, 0, W, H, 0, -1, W, H); wg.globalCompositeOperation = 'source-over';
    for (let k = 0; k < post.pts.length - 1; k++) { const v = post.pts[k][1]; wg.fillStyle = `hsla(${(300 - v * 300) % 360},100%,${20 + v * 55}%,${v * 0.9})`; wg.fillRect(post.pts[k][0], B - 1, post.pts[k + 1][0] - post.pts[k][0] + 0.5, 1); }
    wg.clearRect(0, 0, W, T); wg.clearRect(0, B, W, H - B);
  } else { wg.clearRect(0, 0, W, H); }
  if (pre) { g.beginPath(); g.moveTo(L, B); pre.pts.forEach((p) => g.lineTo(p[0], B - p[1] * (B - T))); g.lineTo(R, B); g.closePath(); g.fillStyle = 'rgba(244,239,230,.07)'; g.fill(); g.strokeStyle = 'rgba(244,239,230,.25)'; g.lineWidth = 1; g.stroke(); }
  if (S.showPost) {
    g.beginPath(); g.moveTo(L, B); post.pts.forEach((p) => g.lineTo(p[0], B - p[1] * (B - T))); g.lineTo(R, B); g.closePath(); g.fillStyle = rainbow(L, R, shift, 62, 0.35); g.fill();
    g.beginPath(); post.pts.forEach((p, i) => (i ? g.lineTo(p[0], B - p[1] * (B - T)) : g.moveTo(p[0], B - p[1] * (B - T)))); g.strokeStyle = rainbow(L, R, shift, 74, 0.9); g.lineWidth = 1.5; g.stroke();
  }
  // per-dot glow with the level at its frequency
  const ds = document.querySelectorAll('.eq-dot');
  bands().forEach((b, i) => { const k = clamp(Math.round(logX(b.f) * (post.pts.length - 1)), 0, post.pts.length - 1); ds[i]?.style.setProperty('--lv', post.pts[k][1].toFixed(2)); });
  // the curve
  const curve = S.eq.response(S.eq.state.edit), other = S.eq.state.mode === 'stereo' ? null : S.eq.response(S.eq.state.edit === 'a' ? 'b' : 'a');
  const trace = (c, dy = 0) => { g.beginPath(); for (let k = 0; k < c.length; k++) { const y = yOf(clamp(c[k], -S.range * 1.3, S.range * 1.3)) + dy; k ? g.lineTo(xOf(S.eq.freqs[k]), y) : g.moveTo(L, y); } };
  if (other) { trace(other); g.strokeStyle = 'rgba(244,239,230,.3)'; g.lineWidth = 1.5; g.setLineDash([4, 5]); g.stroke(); g.setLineDash([]); }
  trace(curve); g.lineTo(R, yOf(0)); g.lineTo(L, yOf(0)); g.closePath(); g.fillStyle = rainbow(L, R, shift + 40, 66, 0.16); g.fill();
  if (S.picked >= 0 && bands()[S.picked].on) { const one = S.eq.response(S.eq.state.edit, S.picked); trace(one); g.lineTo(R, yOf(0)); g.lineTo(L, yOf(0)); g.closePath(); g.fillStyle = colour(S.picked, 0.14); g.fill(); }
  trace(curve); g.strokeStyle = rainbow(L, R, shift + 40, 72, 1); g.lineWidth = 3; g.lineJoin = 'round'; g.shadowColor = `hsla(${(shift * 2 + 300) % 360},100%,70%,.85)`; g.shadowBlur = 14; g.stroke(); g.shadowBlur = 0;
  trace(curve); g.strokeStyle = 'rgba(255,255,255,.85)'; g.lineWidth = 1; g.stroke();
  g.restore();
  bands().forEach((b, i) => { if (!b.on) return; const x = xOf(b.f), y = yOf(EQ_TYPES[b.type].cut ? 0 : clamp(b.g, -S.range, S.range)); g.strokeStyle = colour(i, i === S.picked ? 0.7 : 0.28); g.lineWidth = 1; g.setLineDash([3, 4]); g.beginPath(); g.moveTo(x, y); g.lineTo(x, B); g.stroke(); g.setLineDash([]); });
  // hover readout
  const hv = document.getElementById('eq-hover');
  if (S.hover && S.hover[0] > L && S.hover[0] < R) {
    const f = fOf(S.hover[0]), k = clamp(Math.round(logX(f) * (post.pts.length - 1)), 0, post.pts.length - 1);
    hv.hidden = false; hv.style.left = Math.min(W - 150, S.hover[0] + 12) + 'px'; hv.style.top = Math.max(4, S.hover[1] - 36) + 'px';
    hv.textContent = `${fmtHz(f)} · ${noteName(f)} · ${dbOf(S.hover[1]).toFixed(1)} dB · lvl ${Math.round(post.pts[k][1] * 80 - 100)} dBFS`;
  } else hv.hidden = true;
  const peak = document.getElementById('eq-side');
  if (peak && (now | 0) % 8 === 0) peak.replaceChildren(h('div.card.tight.eq-meter', h('div.eyebrow', 'loudest right now'), h('b.readout', isFinite(post.peakV) && post.peakV > -95 ? `${fmtHz(post.peakF)} · ${noteName(post.peakF)}` : 'silence'), h('small.muted', isFinite(post.peakV) ? `${Math.round(post.peakV)} dBFS` : '')));
}
function rainbow(x0, x1, shift, light, alpha) {
  const gr = g.createLinearGradient(x0, 0, x1, 0);
  for (let s = 0; s <= 6; s++) gr.addColorStop(s / 6, `hsla(${(318 + s * 50 + shift) % 360},100%,${light}%,${alpha})`);
  return gr;
}
function note(title, text) { return h('div.card.tight', h('b', title), h('p.muted', { style: { margin: '0.4rem 0 0', fontSize: '0.88rem' } }, text)); }
