// Tool 04 · the Rack: a chain of the Ableton-style devices (lib/devices.js), any order, on any source. Each device
// draws its own panel from its parameter list, so a new device is a definition, not a page. The Export tab turns the
// catalogue into the parameter sheet a plugin port starts from, and links the roadmap.
import { h, clear, button, toast } from '../lib/ui.js';
import { getCtx, wake, library, streamUrl, Source, knob, levelMeter, paintVu, fmtTime } from '../lib/audio.js';
import { DEVICES, createDevice, deviceSpec } from '../lib/devices.js';
import { createTrip } from '../lib/trip.js';

const KEY = 'kaleido:rack';
let S = null;

export async function mount(el) {
  const ctx = getCtx();
  const src = new Source(), head = ctx.createGain(), tail = ctx.createGain(), meterIn = ctx.createAnalyser(), meterOut = ctx.createAnalyser();
  meterIn.fftSize = 512; meterOut.fftSize = 1024;
  src.out.connect(head); head.connect(meterIn); tail.connect(meterOut); meterOut.connect(ctx.destination);
  S = { ctx, src, head, tail, meterIn, chain: [], lib: null, filter: '', tab: 'rack', raf: 0, mIn: levelMeter(meterIn), mOut: levelMeter(meterOut), trip: createTrip({ analyser: meterOut }), bpm: 120 };
  rewire();
  el.append(
    h('div.page-head.dj-head',
      h('div', h('div.eyebrow.prism', 'tool 04'), h('h2', 'Rack'), h('p', 'The stock devices, rebuilt: compressor, auto filter, saturator, echo, reverb, utility, limiter, gate, auto pan, redux, chorus, phaser-flanger, drum buss and EQ Eight. Chain them in any order on anything you can hear.')),
      h('div.row', h('div.tabs', ['rack', 'export'].map((t) => h('button', { class: t === 'rack' ? 'active' : '', dataset: { tab: t }, onclick: () => tab(t) }, t === 'rack' ? 'Rack' : 'Export & roadmap'))),
        h('button.gbtn#rk-trip', { onclick: (e) => e.currentTarget.classList.toggle('on', S.trip.toggle()) }, 'Trip')),
    ),
    h('div#rk-body'),
  );
  tab('rack');
  await loadLibrary();
  await restore();
  S.raf = requestAnimationFrame(frame);
  src.onchange = paintSource; src.audio.addEventListener('play', paintSource); src.audio.addEventListener('pause', paintSource); src.audio.addEventListener('timeupdate', paintSource);
  return () => { cancelAnimationFrame(S.raf); src.dispose(); for (const d of S.chain) d.inst.dispose(); S.trip.dispose(); S = null; };
}

function tab(t) {
  S.tab = t;
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  const body = document.getElementById('rk-body'); clear(body);
  if (t === 'rack') body.append(sourceCard(), h('div.rk-chain#rk-chain'), addBar());
  else body.append(exportCard());
  if (t === 'rack') { paintChain(); paintLibrary(); paintSource(); }
}

// ---------------------------------------------------------------------------------------------------- source
function sourceCard() {
  const zone = h('div.dropzone', 'drop an audio file here, or click to pick one');
  const pick = h('input', { type: 'file', accept: 'audio/*', hidden: true, onchange: (e) => e.target.files[0] && S.src.loadFile(e.target.files[0]).then(() => S.src.audio.play().catch(() => {})) });
  zone.addEventListener('click', () => pick.click());
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) S.src.loadFile(f).then(() => S.src.audio.play().catch(() => {})); });
  return h('div.card.rk-source',
    h('div.card-head', h('h3', 'Source'), h('span#rk-now.muted', 'nothing yet')),
    h('div.rk-srcgrid',
      h('div', h('div.searchbar', h('input.input', { placeholder: 'search the library', oninput: (e) => { S.filter = e.target.value.toLowerCase(); paintLibrary(); } })), h('div.tracklist#rk-lib', { style: { maxHeight: '150px' } })),
      h('div.stack',
        h('div.eq-transport', h('button.gbtn.big.play#rk-play', { onclick: () => S.src.toggle() }, 'Play'), h('input.xf#rk-seek', { type: 'range', min: 0, max: 1000, value: 0, oninput: (e) => { const a = S.src.audio; if (a.duration) a.currentTime = (e.target.value / 1000) * a.duration; } }), h('span.readout#rk-time', '0:00 / 0:00'), h('label.toggle', h('input', { type: 'checkbox', onchange: (e) => { S.src.audio.loop = e.target.checked; } }), 'loop')),
        zone, pick,
        h('div.row', button('Mic', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { await S.src.mic(); toast('Listening. Headphones only, or it howls.', 'ok'); } catch { toast('The microphone was not allowed.', 'bad'); } } }),
          button('Capture a tab', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: async () => { try { await S.src.capture(); toast('Capturing a tab', 'ok'); } catch (e) { toast(e.message || 'Nothing was chosen.', 'bad'); } } }),
          h('label.rk-bpm', 'Tempo for synced devices ', h('input.input', { type: 'number', min: 40, max: 240, value: S.bpm, style: { width: '80px' }, onchange: (e) => { S.bpm = Number(e.target.value) || 120; for (const d of S.chain) d.inst.retime && d.inst.retime(); save(); } })),
        ),
        h('div.rk-meters', h('span', 'in'), h('i.vu.h#rk-vin'), h('span', 'out'), h('i.vu.h#rk-vout')),
      ),
    ),
  );
}
async function loadLibrary(rescan) { try { S.lib = await library(rescan); paintLibrary(); } catch (e) { toast(e.message, 'bad'); } }
function paintLibrary() {
  const box = document.getElementById('rk-lib'); if (!box || !S?.lib) return;
  clear(box);
  const rows = S.lib.tracks.filter((t) => !S.filter || (t.title + ' ' + t.folder).toLowerCase().includes(S.filter)).slice(0, 200);
  if (!rows.length) { box.append(h('p.muted', S.lib.tracks.length ? 'Nothing matches.' : 'No audio found. Add folders on the Settings page.')); return; }
  rows.forEach((t) => box.append(h('div.trow', { class: S.src.title === t.title ? 'on' : '', onclick: async () => { await wake(); await S.src.loadUrl(streamUrl(t.id), t.title); S.src.audio.play().catch(() => {}); paintLibrary(); } }, h('div.tt', h('b', t.title), h('small', t.folder)))));
}
function paintSource() {
  if (!S) return;
  const a = S.src.audio, now = document.getElementById('rk-now'), play = document.getElementById('rk-play'), seek = document.getElementById('rk-seek'), time = document.getElementById('rk-time');
  if (!now) return;
  now.textContent = S.src.kind === 'none' ? 'nothing yet' : S.src.title;
  play.textContent = S.src.playing && (S.src.kind === 'track' || S.src.kind === 'file') ? 'Pause' : 'Play';
  if (a.duration) { seek.value = Math.round((a.currentTime / a.duration) * 1000); time.textContent = `${fmtTime(a.currentTime)} / ${fmtTime(a.duration)}`; }
}
function frame() {
  if (!S) return;
  S.raf = requestAnimationFrame(frame);
  const i = S.mIn.read(), o = S.mOut.read();
  paintVu(document.getElementById('rk-vin'), i.rms * 2.2, i.clip); paintVu(document.getElementById('rk-vout'), o.rms * 2.2, o.clip);
  for (const d of S.chain) if (d.meterEl && d.inst.meter) { const m = d.inst.meter(); if (m.gr != null) { d.meterEl.style.setProperty('--lv', Math.min(1, -m.gr / 24).toFixed(2)); d.meterEl.title = `${m.gr.toFixed(1)} dB of gain reduction`; } if (m.open != null) d.meterEl.style.setProperty('--lv', m.g.toFixed(2)); }
}

// ---------------------------------------------------------------------------------------------------- the chain
function rewire() {
  try { S.head.disconnect(); } catch { /* ok */ }
  for (const d of S.chain) { try { d.inst.output.disconnect(); } catch { /* ok */ } }
  let last = S.head;
  for (const d of S.chain) { if (d.bypass) continue; last.connect(d.inst.input); last = d.inst.output; }
  last.connect(S.tail);
  S.head.connect(S.meterIn);                                     // the in-meter branch, re-attached after the disconnect
}
async function add(id, values) {
  try {
    const inst = await createDevice(id, { bpm: () => S.bpm });
    if (values) inst.setAll(values);
    S.chain.push({ id, inst, bypass: false, open: true });
    rewire(); paintChain(); save();
  } catch (e) { toast(e.message, 'bad'); }
}
function remove(i) { const d = S.chain.splice(i, 1)[0]; d.inst.dispose(); rewire(); paintChain(); save(); }
function move(i, dir) { const j = i + dir; if (j < 0 || j >= S.chain.length) return; [S.chain[i], S.chain[j]] = [S.chain[j], S.chain[i]]; rewire(); paintChain(); save(); }
function addBar() {
  return h('div.card.tight.rk-add', h('div.eyebrow', 'add a device'),
    h('div.rk-devlist', Object.values(DEVICES).map((d) => h('button.rk-dev', { style: { '--dc': d.color }, title: d.blurb, onclick: () => add(d.id) }, h('span.glyph', d.glyph), h('b', d.name), h('small', 'after ' + d.ableton)))),
    h('div.row', { style: { marginTop: '0.6rem' } }, button('Clear the rack', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { for (const d of S.chain) d.inst.dispose(); S.chain = []; rewire(); paintChain(); save(); } }),
      button('Save rack', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => { const name = prompt('Name this rack'); if (!name) return; const racks = JSON.parse(localStorage.getItem(KEY + ':racks') || '{}'); racks[name] = S.chain.map((d) => ({ id: d.id, values: d.inst.values, bypass: d.bypass })); localStorage.setItem(KEY + ':racks', JSON.stringify(racks)); toast('Saved', 'ok'); paintChain(); } }),
      h('select.gsel#rk-racks', { onchange: async (e) => { const racks = JSON.parse(localStorage.getItem(KEY + ':racks') || '{}'); const r = racks[e.target.value]; if (!r) return; for (const d of S.chain) d.inst.dispose(); S.chain = []; for (const d of r) await add(d.id, d.values); } }, h('option', { value: '' }, 'load a saved rack…')),
    ));
}
function paintChain() {
  const box = document.getElementById('rk-chain'); if (!box) return;
  clear(box);
  const racks = JSON.parse(localStorage.getItem(KEY + ':racks') || '{}'), sel = document.getElementById('rk-racks');
  if (sel) { clear(sel); sel.append(h('option', { value: '' }, 'load a saved rack…')); for (const n of Object.keys(racks)) sel.append(h('option', { value: n }, n)); }
  if (!S.chain.length) { box.append(h('div.card.dashed.rk-empty', h('p.muted', 'The rack is empty. Pick a source above, then add devices below. Sound flows left to right, top to bottom.'))); return; }
  S.chain.forEach((d, i) => box.append(devicePanel(d, i)));
}
function devicePanel(d, i) {
  const def = DEVICES[d.id];
  const panel = h('div.card.rk-device', { class: d.bypass ? 'bypass' : '', style: { '--dc': def.color } },
    h('div.rk-devhead',
      h('button.rk-power', { class: d.bypass ? '' : 'on', title: 'On / off', onclick: () => { d.bypass = !d.bypass; rewire(); panel.classList.toggle('bypass', d.bypass); panel.querySelector('.rk-power').classList.toggle('on', !d.bypass); save(); } }, '⏻'),
      h('span.glyph', def.glyph), h('b', def.name), h('small.muted', `after Ableton ${def.ableton}`),
      h('div.row', { style: { marginLeft: 'auto' } },
        def.params.some((p) => p.id === 'eq8') || d.id === 'eq8' ? h('a.gbtn.sm', { href: '#/equalizer' }, 'full desk') : null,
        h('button.gbtn.sm', { onclick: () => move(i, -1), title: 'Earlier in the chain' }, '←'), h('button.gbtn.sm', { onclick: () => move(i, 1), title: 'Later in the chain' }, '→'),
        h('button.gbtn.sm', { onclick: () => { for (const p of def.params) d.inst.set(p.id, p.def); panel.replaceWith(devicePanel(d, i)); save(); }, title: 'Reset every control' }, 'reset'),
        h('button.gbtn.sm.hot', { onclick: () => remove(i) }, '✕')),
    ),
    h('p.rk-blurb.muted', def.blurb),
    h('div.rk-params', def.params.map((p) => control(d, p))),
    (d.inst.meter ? h('div.rk-meter', h('span', d.id === 'gate' ? 'gate' : 'reduction'), (d.meterEl = h('i.vu.h'))) : null),
  );
  return panel;
}
function control(d, p) {
  const v = d.inst.get(p.id);
  if (p.kind === 'select') return h('label.rk-sel', h('span', p.label), h('select.gsel', { onchange: (e) => { d.inst.set(p.id, e.target.value); save(); } }, p.options.map((o) => h('option', { value: o, selected: o === v }, o))));
  if (p.kind === 'toggle') return h('button.gbtn.sm', { class: v ? 'on' : '', onclick: (e) => { const nv = !d.inst.get(p.id); d.inst.set(p.id, nv); e.currentTarget.classList.toggle('on', nv); save(); } }, p.label);
  // numeric: a knob, log-mapped if the parameter says so
  const log = p.curve === 'log' && p.min > 0;
  const toK = (x) => (log ? Math.log(x / p.min) / Math.log(p.max / p.min) : (x - p.min) / (p.max - p.min));
  const fromK = (t) => (log ? p.min * Math.pow(p.max / p.min, t) : p.min + t * (p.max - p.min));
  const k = knob({ label: p.label, min: 0, max: 1, value: toK(p.def), detent: false, fmt: (t) => (p.fmt ? p.fmt(fromK(t)) : fromK(t).toFixed(2)), on: (t) => { d.inst.set(p.id, fromK(t)); queueSave(); } });
  k.set(toK(v), true);
  return k.el;
}
let saveT = 0;
function queueSave() { clearTimeout(saveT); saveT = setTimeout(save, 500); }
function save() { try { localStorage.setItem(KEY, JSON.stringify({ bpm: S.bpm, chain: S.chain.map((d) => ({ id: d.id, values: d.inst.values, bypass: d.bypass })) })); } catch { /* full */ } }
async function restore() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (!s) return;
    S.bpm = s.bpm || 120;
    for (const d of s.chain || []) { await add(d.id, d.values); if (d.bypass) { S.chain[S.chain.length - 1].bypass = true; } }
    rewire(); paintChain();
  } catch { /* fresh */ }
}

// ---------------------------------------------------------------------------------------------------- export
function exportCard() {
  const spec = deviceSpec();
  return h('div.stack',
    h('div.card',
      h('div.card-head', h('h3', 'From web devices to plugins'), button('Download the parameter sheet', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: () => { const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' })), download: 'kaleido-devices.json' }); document.body.append(a); a.click(); a.remove(); } })),
      h('p', 'Every device here is a parameter list plus a DSP core. The cores that use plain sample loops (saturator, redux, limiter, gate, transients) are already written the way a plugin wants them: no DOM, no Web Audio, just numbers in and numbers out. The ones built from Web Audio nodes (filters, delays, convolution) map one-to-one onto the same primitives in JUCE or CLAP.'),
      h('ol.rk-steps',
        h('li', h('b', 'Now: '), 'this Rack. Prove each device by ear, settle the parameter ranges and the presets. The sheet above is the contract.'),
        h('li', h('b', 'Step 1 · headless cores: '), 'move the worklet code into a `dsp/` folder of pure functions (process(block, params)), with Node tests that run them on WAV files. Same code runs in the worklet and in tests.'),
        h('li', h('b', 'Step 2 · one plugin, this UI: '), 'JUCE 8 WebView UI (or iPlug2) hosts this exact HTML panel inside a VST3/AU/CLAP shell; the DSP is ported to C++ one device at a time, checked against the JS core on the same input (bit-close, not bit-exact).'),
        h('li', h('b', 'Step 3 · a device rack as a plugin: '), 'the chain, presets and the parameter sheet become the plugin state; automation lanes come free from the parameter list.'),
        h('li', h('b', 'Beyond: '), 'Max for Live devices for Live (the parameter sheet maps onto live.dial / live.numbox), a standalone app (the same Node server + a webview), and hardware-style controllers over Web MIDI mapping straight to these knobs.'),
      ),
      h('p.muted', 'The full plan, with the libraries weighed up and the order of work, is in ', h('a', { href: '/docs/VST-ROADMAP.md', target: '_blank' }, 'docs/VST-ROADMAP.md'), '.'),
    ),
    h('div.card', h('div.card-head', h('h3', 'The catalogue')),
      h('div.rk-cat', spec.map((d) => h('div.rk-catrow', h('b', d.name), h('small.muted', `after ${d.after}${d.worklet ? ' · worklet DSP' : ' · Web Audio graph'}`), h('div.chips', d.params.map((p) => h('span.chip', `${p.id}${p.kind === 'float' ? ` ${p.min}…${p.max}` : p.kind === 'select' ? ` [${p.options.join('|')}]` : ' on/off'}`)))))),
    ),
  );
}
