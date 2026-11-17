// Tool 03 · the Decks. Two decks and a mixer, laid out and behaving like a club setup:
//   deck: jog wheel, pitch fader (range + key lock), CUE / PLAY / SYNC, 8 hot cues, loops (in/out, beat loops,
//         halve/double, loop roll, slip), beat jump, one FX slot from the device library, tempo nudge, key + BPM readouts
//   mixer: gain / high / mid / low / filter per channel, channel faders with meters, crossfader with curve, master with
//          a limiter and a meter, a WAV recorder, Trip
//   top: both tracks scrolling past the playhead with beats, bars and 16-beat phrases marked
//   bottom: the library (everything under the Settings folders), with BPM and key read from each file
//   Deck School: a guided tour of every control, lessons, endless challenges, quiz questions, tips and a glossary.
import { h, clear, button, toast } from '../lib/ui.js';
import { getCtx, wake, loadWorklet, library, streamUrl, decode, analyse, compatibleKeys, knob, fader, levelMeter, paintVu, clamp, dbToGain, fmtTime, wavBlob } from '../lib/audio.js';
import { createDevice } from '../lib/devices.js';
import { createTrip } from '../lib/trip.js';
import { SCHOOL } from '../lib/school.js';

const PPS = 100;
const RANGES = [0.08, 0.16, 0.5];
const HOTC = ['#ff2fd0', '#2ee6ff', '#c8ff3a', '#7b5cff', '#ff5a36', '#ffc93a', '#8cff6b', '#f4efe6'];
const FX = [['echo', 'Echo'], ['reverb', 'Reverb'], ['phaser', 'Flanger'], ['autofilter', 'Wobble'], ['autopan', 'Gate'], ['redux', 'Crush'], ['chorus', 'Chorus']];
const FX_PRESET = {
  echo: { syncL: '1/4.', syncR: '1/4', feedback: 0.5, pingpong: true, mix: 0 },
  reverb: { decay: 3, mix: 0 },
  phaser: { mode: 'flanger', rate: 0.25, amount: 0.8, feedback: 0.6, mix: 0 },
  autofilter: { type: 'lowpass', freq: 400, res: 8, lfoAmt: 0.8, lfoShape: 'sine', sync: '1/4', mix: 0 },
  autopan: { shape: 'square', sync: '1/8', phase: 0, amount: 0 },
  redux: { bits: 6, downsample: 6, mix: 0 },
  chorus: { rate: 1.2, amount: 0.8, mix: 0 },
};
const seen = {};
function did(what, key) { seen[what] = (seen[what] || 0) + 1; if (key) seen[what + ':' + key] = (seen[what + ':' + key] || 0) + 1; }

let S = null;

export async function mount(el) {
  const ctx = getCtx();
  await loadWorklet();
  const master = ctx.createGain(), masterMeter = ctx.createAnalyser(), rec = ctx.audioWorklet ? new AudioWorkletNode(ctx, 'k-recorder') : null;
  masterMeter.fftSize = 1024; masterMeter.smoothingTimeConstant = 0.7;
  let limiter = null;
  try { limiter = await createDevice('limiter'); limiter.set('ceiling', -0.5); limiter.set('release', 80); master.connect(limiter.input); limiter.output.connect(masterMeter); } catch { master.connect(masterMeter); }
  masterMeter.connect(ctx.destination);
  if (rec) { masterMeter.connect(rec); rec.connect(ctx.createGain()); }
  S = { ctx, master, masterMeter, limiter, rec, recording: null, mix: { x: 0.5, master: 0.9, curve: 'smooth' }, decks: {}, lib: null, filter: '', folder: '', trip: null, raf: 0, meters: { m: levelMeter(masterMeter) } };
  master.gain.value = S.mix.master;
  S.trip = createTrip({ analyser: masterMeter });

  el.append(
    h('div.page-head.dj-head',
      h('div', h('div.eyebrow.prism', 'tool 03'), h('h2', 'Decks'), h('p', 'Two decks and a mixer, laid out like the real thing. Load anything from the library, line the beats up, blend. Press School for the guided tour and the lessons.')),
      h('div.row',
        h('button.gbtn#dj-school', { onclick: () => SCHOOL.toggle() }, 'School'),
        h('button.gbtn#dj-tour', { onclick: () => SCHOOL.tour() }, 'Show me around'),
        h('button.gbtn#dj-rec', { onclick: record, title: 'Record the master to a WAV file' }, '● Rec'),
        h('button.gbtn#dj-trip', { onclick: (e) => { e.currentTarget.classList.toggle('on', S.trip.toggle()); did('trip'); } }, 'Trip'),
      ),
    ),
    h('aside.teach#teach', { hidden: true }),
    h('div.screen.dj-scroll#dj-scroll', h('canvas#dj-scroll-cv')),
    h('div.dj-rig#dj-rig', h('div.deck#deckA'), mixer(), h('div.deck#deckB')),
    libraryCard(),
  );
  S.decks.a = new Deck('a'); S.decks.b = new Deck('b');
  SCHOOL.attach({ snap, decks: S.decks, mix: S.mix, seen, el: document.getElementById('teach'), trip: S.trip });
  await loadLibrary();
  frame();
  const key = (e) => {
    if (e.target.matches?.('input, textarea, select')) return;
    const k = e.key.toLowerCase();
    if (k === 'q') S.decks.a.toggle(); if (k === 'p') S.decks.b.toggle(); if (k === 't') S.trip.toggle();
    if (k === 's' && e.shiftKey) SCHOOL.toggle();
  };
  document.addEventListener('keydown', key);
  const ro = new ResizeObserver(() => { S.decks.a.draw(); S.decks.b.draw(); }); ro.observe(el);
  return () => {
    cancelAnimationFrame(S.raf); clearInterval(S.timer); document.removeEventListener('keydown', key); ro.disconnect();
    S.decks.a.dispose(); S.decks.b.dispose(); S.trip.dispose(); SCHOOL.detach(); master.disconnect(); masterMeter.disconnect(); S = null;
  };
}

// ---------------------------------------------------------------------------------------------------- the deck
class Deck {
  constructor(key) {
    const me = this, ctx = S.ctx, root = document.getElementById('deck' + key.toUpperCase());
    me.key = key; me.other = key === 'a' ? 'b' : 'a'; me.root = root; me.track = null; me.loaded = false;
    me.pos = 0; me.dur = 0; me.playing = false; me.peaks = null; me.cue = 0; me.hot = Array(8).fill(null); me.loop = { on: false, a: 0, b: 0 }; me.loopSize = 4;
    me.bpm = 0; me.grid = 0; me.known = false; me.keyName = ''; me.camelot = ''; me.pitch = 0; me.range = RANGES[0]; me.bend = 0; me.keylock = true; me.slip = false; me.slipAnchor = null;
    me.fader = 0.85; me.fx = { id: 'echo', amt: 0.5, on: false, dev: null }; me.autoTrim = 1;
    root.innerHTML = '';
    root.append(
      h('div.dk-head',
        h('b.dk-letter', key.toUpperCase()),
        h('div.dk-meta', h('strong.dk-title', 'Nothing loaded'), h('small.dk-sub', 'Pick a track from the library, or drop a file here.')),
        h('button.lcd.dk-bpm', { dataset: { a: 'tap' }, title: 'The tempo. Click along with the beat to set it by hand. Shift-click to halve, alt-click to double.' }, h('b', '--'), h('small', 'bpm')),
        h('div.lcd.dk-key', { title: 'The key, with its Camelot code. Tracks a step apart on the wheel mix sweetly.' }, h('b', '--'), h('small', 'key')),
        h('div.lcd.dk-left', h('b', '-0:00'), h('small', 'left')),
      ),
      h('div.screen.dk-wave', { title: 'The whole track. Click to jump.' }, h('canvas')),
      h('div.dk-body',
        h('div.dk-jog', { title: 'Jog wheel. Stopped: drag to wind through the track. Playing: drag to nudge the beat.' }, h('div.dk-platter', h('i'), h('b', key.toUpperCase()))),
        h('div.dk-pitch',
          h('button.gbtn.sm', { dataset: { a: 'range' }, title: 'How far the pitch fader reaches' }, '±8%'),
          h('input.dk-pfader', { type: 'range', min: -100, max: 100, step: 0.5, value: 0, 'aria-label': `Pitch fader, deck ${key.toUpperCase()}`, title: 'Pitch fader: down is faster, up is slower. Double-click to reset.' }),
          h('output.dk-pout', '0.0%'),
          h('button.gbtn.sm.on', { dataset: { a: 'keylock' }, title: 'Key lock: change the speed without changing the pitch of the music' }, 'Key'),
        ),
      ),
      h('div.dk-row.dk-pads', h('span.dk-lab', 'Hot cues'), h('div.pads', [0, 1, 2, 3, 4, 5, 6, 7].map((n) => h('button.pad', { dataset: { hot: n }, style: { '--pc': HOTC[n] }, title: 'Empty: mark this spot. Set: jump to it. Right-click (or shift-click) to clear.' }, String(n + 1))))),
      h('div.dk-row.dk-loop', h('span.dk-lab', 'Loop'),
        h('button.gbtn.sm', { dataset: { a: 'loopin' }, title: 'Loop starts here' }, 'In'), h('button.gbtn.sm', { dataset: { a: 'loopout' }, title: 'Loop ends here' }, 'Out'),
        h('button.gbtn.sm', { dataset: { a: 'half' }, title: 'Halve the loop' }, '½'), h('button.gbtn.dk-loopbtn', { dataset: { a: 'loop' }, title: 'Loop this many beats from the nearest beat. Press again to leave.' }, '4'), h('button.gbtn.sm', { dataset: { a: 'double' }, title: 'Double the loop' }, '×2'),
        h('button.gbtn.sm.dk-roll', { dataset: { roll: 1 }, title: 'Loop roll: hold for a 1-beat stutter that lets go where the track would have been' }, 'Roll'),
        h('button.gbtn.sm', { dataset: { a: 'slip' }, title: 'Slip: loops and jumps do not lose your place in the track' }, 'Slip'),
      ),
      h('div.dk-row.dk-jump', h('span.dk-lab', 'Jump'), h('button.gbtn.sm', { dataset: { jump: -4 } }, '−4'), h('button.gbtn.sm', { dataset: { jump: -1 } }, '−1'), h('button.gbtn.sm', { dataset: { jump: 1 } }, '+1'), h('button.gbtn.sm', { dataset: { jump: 4 } }, '+4'), h('span.dk-lab', 'beats')),
      h('div.dk-row.dk-fx', h('span.dk-lab', 'FX'),
        h('select.gsel.dk-fxsel', { 'aria-label': 'Effect' }, FX.map(([id, label]) => h('option', { value: id }, label))),
        h('div.dk-fxknob'), h('button.gbtn.sm', { dataset: { a: 'fx' }, title: 'Switch the effect on or off' }, 'On')),
      h('div.dk-row.dk-transport',
        h('button.gbtn.big.cue', { dataset: { a: 'cue' }, title: 'CUE. Playing: back to the cue point and stop. Stopped elsewhere: set the cue point here. On the cue point: hold to listen.' }, 'CUE'),
        h('button.gbtn.big.play', { dataset: { a: 'play' }, title: 'Play / pause' }, 'PLAY'),
        h('button.gbtn.big', { dataset: { a: 'sync' }, title: 'Match this deck\'s tempo and beat to the other deck' }, 'SYNC'),
        h('span.dk-bend', h('button.gbtn.sm', { dataset: { bend: -1 }, title: 'Hold to slow down a touch' }, '−'), h('button.gbtn.sm', { dataset: { bend: 1 }, title: 'Hold to speed up a touch' }, '+')),
        h('label.gbtn.sm.dk-file', { title: 'Play a file from this computer' }, 'File', h('input', { type: 'file', accept: 'audio/*', hidden: true })),
      ),
      h('p.dk-note.muted', { hidden: true }),
    );
    me.q = (s) => root.querySelector(s);
    me.cv = me.q('.dk-wave canvas'); me.g = me.cv.getContext('2d');

    // the sound path: audio → trim → high/mid/low → filter → [fx] → chan → meter → xf → master
    me.audio = h('audio', { preload: 'auto', crossOrigin: 'anonymous', hidden: true }); root.append(me.audio);
    const n = me.n = { src: ctx.createMediaElementSource(me.audio), trim: ctx.createGain(), high: ctx.createBiquadFilter(), mid: ctx.createBiquadFilter(), low: ctx.createBiquadFilter(), filter: ctx.createBiquadFilter(), fxIn: ctx.createGain(), fxDry: ctx.createGain(), fxOut: ctx.createGain(), chan: ctx.createGain(), meter: ctx.createAnalyser(), xf: ctx.createGain() };
    n.low.type = 'lowshelf'; n.low.frequency.value = 200; n.mid.type = 'peaking'; n.mid.frequency.value = 1000; n.mid.Q.value = 0.9; n.high.type = 'highshelf'; n.high.frequency.value = 3800; n.filter.type = 'allpass'; n.meter.fftSize = 512;
    n.src.connect(n.trim); n.trim.connect(n.high); n.high.connect(n.mid); n.mid.connect(n.low); n.low.connect(n.filter); n.filter.connect(n.fxIn);
    n.fxIn.connect(n.fxDry); n.fxDry.connect(n.fxOut); n.fxOut.connect(n.chan); n.chan.connect(n.meter); n.chan.connect(n.xf); n.xf.connect(S.master);
    me.meter = levelMeter(n.meter);

    // the mixer strip
    const strip = document.getElementById('strip' + key.toUpperCase());
    const eqGain = (v) => (v < 0 ? v * 26 : v * 6);
    const sk = strip.querySelector('.st-knobs');
    me.strip = {
      gain: knob({ label: `Gain, deck ${key.toUpperCase()}`, short: 'Gain', fmt: (v) => `${v >= 0 ? '+' : ''}${(v * 12).toFixed(0)} dB`, on: (v) => { n.trim.gain.value = dbToGain(v * 12) * me.autoTrim; did('gain', key); } }),
      high: knob({ label: `High, deck ${key.toUpperCase()}`, short: 'High', fmt: (v) => `${eqGain(v) >= 0 ? '+' : ''}${eqGain(v).toFixed(0)}`, on: (v) => { n.high.gain.value = eqGain(v); did('eq', key); } }),
      mid: knob({ label: `Mid, deck ${key.toUpperCase()}`, short: 'Mid', fmt: (v) => `${eqGain(v) >= 0 ? '+' : ''}${eqGain(v).toFixed(0)}`, on: (v) => { n.mid.gain.value = eqGain(v); did('eq', key); } }),
      low: knob({ label: `Low, deck ${key.toUpperCase()}`, short: 'Low', fmt: (v) => `${eqGain(v) >= 0 ? '+' : ''}${eqGain(v).toFixed(0)}`, on: (v) => { n.low.gain.value = eqGain(v); did('eq', key); } }),
      filter: knob({ label: `Filter, deck ${key.toUpperCase()}`, short: 'Filter', fmt: (v) => (v === 0 ? 'off' : v < 0 ? 'LP' : 'HP'), on: (v) => {
        did('filter', key); const f = n.filter;
        if (v === 0) { f.type = 'allpass'; return; }
        if (v < 0) { f.type = 'lowpass'; f.frequency.value = 20000 * Math.pow(0.008, -v); } else { f.type = 'highpass'; f.frequency.value = 20 * Math.pow(250, v); }
        f.Q.value = 1.4;
      } }),
    };
    for (const k of ['gain', 'high', 'mid', 'low', 'filter']) { me.strip[k].el.dataset.k = k; sk.append(me.strip[k].el); }
    me.faderCtl = fader({ label: `Deck ${key.toUpperCase()} volume`, value: 0.85, on: (v) => { me.fader = v; applyVolumes(); did('fader', key); } });
    strip.querySelector('.st-fader').append(me.faderCtl.el);
    me.fxKnob = knob({ label: `Effect amount, deck ${key.toUpperCase()}`, short: 'Amount', min: 0, max: 1, value: 0.5, fmt: (v) => `${Math.round(v * 100)}%`, on: (v) => { me.fx.amt = v; me.applyFx(); } });
    me.q('.dk-fxknob').append(me.fxKnob.el);

    // buttons
    root.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b || b.disabled) return;
      wake(); me.syncPos();
      if (b.dataset.hot != null) { me.hotCue(+b.dataset.hot, e.shiftKey); return; }
      if (b.dataset.jump != null) { me.jump(+b.dataset.jump); return; }
      const a = b.dataset.a;
      if (a === 'play') { me.toggle(); did('play', key); }
      if (a === 'sync') me.syncTo(S.decks[me.other]);
      if (a === 'loopin') { me.loop.a = me.pos; me.loop.on = false; me.paintLoop(); did('loopin', key); }
      if (a === 'loopout') { if (me.pos > me.loop.a + 0.05) { me.loop.b = me.pos; me.loop.on = true; me.seek(me.loop.a); me.paintLoop(); did('loop', key); } }
      if (a === 'loop') me.loopToggle();
      if (a === 'half') me.loopResize(0.5);
      if (a === 'double') me.loopResize(2);
      if (a === 'slip') { me.slip = !me.slip; b.classList.toggle('on', me.slip); did('slip', key); }
      if (a === 'fx') { me.fx.on = !me.fx.on; me.applyFx(); did('fx', key); }
      if (a === 'tap') { if (e.shiftKey && me.bpm) me.setBpm(me.bpm / 2); else if (e.altKey && me.bpm) me.setBpm(me.bpm * 2); else me.tap(); }
      if (a === 'range') { me.setRange(RANGES[(RANGES.indexOf(me.range) + 1) % RANGES.length]); did('range', key); }
      if (a === 'keylock') { me.keylock = !me.keylock; me.applyRate(); me.paint(); did('keylock', key); }
    });
    root.addEventListener('contextmenu', (e) => { const b = e.target.closest('[data-hot]'); if (b) { e.preventDefault(); me.hotCue(+b.dataset.hot, true); } });
    me.q('.dk-fxsel').addEventListener('change', (e) => { me.setFx(e.target.value); did('fxtype', key); });
    // CUE, press and release
    const cueBtn = me.q('[data-a=cue]'); let holding = false;
    cueBtn.addEventListener('pointerdown', (e) => {
      if (!me.loaded || e.button) return; wake(); me.syncPos(); did('cue', key);
      if (me.playing) { me.pause(); me.seek(me.cue); return; }
      if (Math.abs(me.pos - me.cue) > 0.06) { me.cue = me.snap(me.pos); me.seek(me.cue); me.draw(); did('setcue', key); return; }
      holding = true; cueBtn.setPointerCapture(e.pointerId); me.play();
    });
    const cueUp = () => { if (!holding) return; holding = false; me.pause(); me.seek(me.cue); };
    cueBtn.addEventListener('pointerup', cueUp); cueBtn.addEventListener('pointercancel', cueUp);
    // loop roll: hold
    const roll = me.q('[data-roll]');
    roll.addEventListener('pointerdown', (e) => { if (!me.loaded || !me.playing) return; roll.setPointerCapture(e.pointerId); me.rollStart(); });
    const rollUp = () => me.rollEnd(); roll.addEventListener('pointerup', rollUp); roll.addEventListener('pointercancel', rollUp);
    // nudge
    for (const b of root.querySelectorAll('[data-bend]')) {
      b.addEventListener('pointerdown', (e) => { if (!me.loaded) return; b.setPointerCapture(e.pointerId); me.bend = +b.dataset.bend * 0.06; me.applyRate(); did('bend', key); });
      const up = () => { me.bend = 0; me.applyRate(); }; b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up);
    }
    // pitch fader
    const pf = me.pf = me.q('.dk-pfader');
    pf.addEventListener('input', () => { me.pitch = pf.value / 100; me.applyRate(); did('pitch', key); });
    pf.addEventListener('dblclick', () => me.setPitch(0));
    // jog wheel
    const jog = me.q('.dk-jog'); let lastA = null, bendT = 0;
    const ang = (e) => { const r = jog.getBoundingClientRect(); return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI; };
    jog.addEventListener('pointerdown', (e) => { if (!me.loaded) return; jog.setPointerCapture(e.pointerId); lastA = ang(e); jog.classList.add('held'); e.preventDefault(); });
    jog.addEventListener('pointermove', (e) => {
      if (lastA == null) return;
      const a = ang(e); let d = a - lastA; if (d > 180) d -= 360; if (d < -180) d += 360; lastA = a;
      if (me.playing) { me.bend = clamp(d * 0.02, -0.25, 0.25); me.applyRate(); did('bend', key); clearTimeout(bendT); bendT = setTimeout(() => { me.bend = 0; me.applyRate(); }, 140); }
      else { me.syncPos(); me.seek(me.pos + (d / 360) * 1.8); did('scrub', key); }
    });
    const jogUp = () => { lastA = null; jog.classList.remove('held'); me.bend = 0; me.applyRate(); };
    jog.addEventListener('pointerup', jogUp); jog.addEventListener('pointercancel', jogUp);
    // tap tempo
    let taps = [];
    me.tap = () => {
      const now = performance.now(); taps = taps.filter((t) => now - t < 3000); taps.push(now); did('tap', key);
      if (taps.length >= 3) { const heard = 60000 / ((taps[taps.length - 1] - taps[0]) / (taps.length - 1)); me.setBpm(Math.round(clamp(heard / me.rate(), 60, 200) * 10) / 10); me.grid = me.pos % me.beat(); }
    };
    me.q('.dk-wave').addEventListener('pointerdown', (e) => { if (!me.dur) return; const r = me.cv.getBoundingClientRect(); me.seek(((e.clientX - r.left) / r.width) * me.dur); did('scrub', key); });
    me.q('.dk-file input').addEventListener('change', (ev) => { const f = ev.target.files && ev.target.files[0]; ev.target.value = ''; if (f) me.loadFile(f); });
    root.addEventListener('dragover', (e) => { e.preventDefault(); root.classList.add('drop'); });
    root.addEventListener('dragleave', () => root.classList.remove('drop'));
    root.addEventListener('drop', (e) => { e.preventDefault(); root.classList.remove('drop'); const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f && /^audio\//.test(f.type)) me.loadFile(f); const id = e.dataTransfer.getData('text/kaleido-track'); if (id) { const t = S.lib?.tracks.find((x) => x.id === id); if (t) me.loadTrack(t); } });
    me.audio.addEventListener('play', () => { me.playing = true; me.paint(); });
    me.audio.addEventListener('pause', () => { me.playing = false; me.paint(); });
    me.audio.addEventListener('loadedmetadata', () => { me.dur = me.audio.duration || 0; me.draw(); });
    me.audio.addEventListener('ended', () => { me.playing = false; me.paint(); });
    me.setFx('echo');
    me.paint();
  }
  note(t) { const p = this.q('.dk-note'); p.hidden = !t; p.textContent = t || ''; }
  rate() { return clamp(1 + this.pitch * this.range + this.bend, 0.25, 4); }
  effBpm() { return this.bpm ? this.bpm * (1 + this.pitch * this.range) : 0; }
  beat() { return 60 / (this.bpm || 120); }
  snap(t) { if (!this.known) return t; const b = this.beat(); return this.grid + Math.round((t - this.grid) / b) * b; }
  applyRate() {
    const me = this;
    try { me.audio.preservesPitch = me.keylock; me.audio.mozPreservesPitch = me.keylock; me.audio.webkitPreservesPitch = me.keylock; } catch { /* ok */ }
    me.audio.playbackRate = me.rate();
    const pc = me.pitch * me.range * 100; me.q('.dk-pout').textContent = `${pc > 0 ? '+' : ''}${pc.toFixed(1)}%`;
    me.q('.dk-bpm b').textContent = me.bpm ? me.effBpm().toFixed(1) : '--';
    if (me.fx.dev && me.fx.dev.retime) me.fx.dev.retime();
  }
  setPitch(p) { this.pitch = clamp(p, -1, 1); this.pf.value = this.pitch * 100; this.applyRate(); }
  setRange(r) { const keep = this.pitch * this.range; this.range = r; this.q('[data-a=range]').textContent = `±${Math.round(r * 100)}%`; this.setPitch(keep / r); }
  setBpm(b) { this.bpm = b; this.known = true; this.paint(); this.saveTrackData(); }
  // ---- FX: one device from the library in the slot, dry/wet by the Amount knob
  async setFx(id) {
    const me = this, n = me.n;
    if (me.fx.dev) { try { n.fxIn.disconnect(me.fx.dev.input); me.fx.dev.output.disconnect(n.fxOut); } catch { /* ok */ } me.fx.dev.dispose(); me.fx.dev = null; }
    me.fx.id = id;
    try {
      const dev = await createDevice(id, { bpm: () => me.effBpm() || 120 });
      dev.setAll(FX_PRESET[id] || {});
      n.fxIn.connect(dev.input); dev.output.connect(n.fxOut);
      me.fx.dev = dev; me.applyFx();
    } catch (e) { me.note(`${id} could not start: ${e.message}`); }
  }
  applyFx() {
    const me = this, d = me.fx.dev, on = me.fx.on;
    me.q('[data-a=fx]').classList.toggle('on', on);
    if (!d) return;
    const amt = on ? me.fx.amt : 0;
    if (me.fx.id === 'autopan') d.set('amount', amt);
    else if (me.fx.id === 'autofilter') { d.set('lfoAmt', amt); d.set('freq', 400 + (1 - amt) * 8000); me.n.fxDry.gain.value = on ? 0 : 1; }
    else d.set('mix', amt);
    if (me.fx.id !== 'autofilter') me.n.fxDry.gain.value = (me.fx.id === 'autopan' || me.fx.id === 'redux') ? (on ? 0 : 1) : (on ? 1 - amt * 0.5 : 1);
    if (me.fx.id === 'redux' && on) d.set('mix', 1);
    if (me.fx.id === 'reverb' || me.fx.id === 'echo' || me.fx.id === 'phaser' || me.fx.id === 'chorus') me.n.fxDry.gain.value = on ? 0 : 1;
  }
  // ---- painting
  paint() {
    const me = this;
    if (!S || !me.root.isConnected) return;                                       // the page is gone; a late pause event
    me.root.classList.toggle('playing', me.playing); me.root.classList.toggle('loaded', me.loaded);
    document.getElementById('strip' + me.key.toUpperCase()).classList.toggle('playing', me.playing);
    me.q('[data-a=play]').textContent = me.playing ? 'PAUSE' : 'PLAY';
    me.q('[data-a=keylock]').classList.toggle('on', me.keylock);
    me.q('.dk-bpm').classList.toggle('guess', !me.known);
    me.q('.dk-key b').textContent = me.camelot ? `${me.camelot}` : '--'; me.q('.dk-key').title = me.keyName ? `${me.keyName} · Camelot ${me.camelot}` : 'The key, once the track has been read.';
    me.root.querySelectorAll('[data-hot]').forEach((b) => b.classList.toggle('set', me.hot[+b.dataset.hot] != null));
    me.applyRate();
    paintLibrary();
  }
  paintLoop() { const me = this, s = me.loopSize; me.root.classList.toggle('looping', me.loop.on); const b = me.q('[data-a=loop]'); b.classList.toggle('on', me.loop.on); b.textContent = s >= 1 ? String(s) : `1/${Math.round(1 / s)}`; me.draw(); }
  draw() {
    const me = this, cv = me.cv, w = cv.clientWidth, hgt = cv.clientHeight, dpr = Math.min(2, devicePixelRatio || 1), g = me.g;
    if (!w || !hgt) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hgt * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(hgt * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, hgt);
    const hu = me.key === 'a' ? 318 : 188, px = me.dur ? (me.pos / me.dur) * w : 0;
    if (me.loop.b > me.loop.a && me.dur) { g.fillStyle = me.loop.on ? 'rgba(200,255,58,.26)' : 'rgba(200,255,58,.09)'; g.fillRect((me.loop.a / me.dur) * w, 0, Math.max(2, ((me.loop.b - me.loop.a) / me.dur) * w), hgt); }
    if (me.peaks) {
      const N = me.peaks.length, cols = Math.floor(w / 2), per = N / cols;
      for (let i = 0; i < cols; i++) {
        let m = 0; for (let j = Math.floor(i * per), e = Math.floor((i + 1) * per); j < e; j++) if (me.peaks[j] > m) m = me.peaks[j];
        const a = Math.max(1, m * (hgt - 6)), x = i * 2;
        g.fillStyle = x < px ? `hsla(${hu + (i / cols) * 70},100%,72%,.95)` : `hsla(${hu + (i / cols) * 70},60%,62%,.42)`;
        g.fillRect(x, (hgt - a) / 2, 1.5, a);
      }
    } else { g.fillStyle = 'rgba(244,239,230,.1)'; g.fillRect(0, hgt / 2 - 3, w, 6); g.fillStyle = `hsla(${hu},100%,72%,.9)`; g.fillRect(0, hgt / 2 - 3, px, 6); }
    if (me.dur) {
      me.hot.forEach((t, n) => { if (t == null) return; g.fillStyle = HOTC[n]; g.fillRect((t / me.dur) * w - 1, 0, 2, hgt); g.fillRect((t / me.dur) * w - 1, 0, 7, 6); });
      g.fillStyle = '#ff5a36'; g.fillRect((me.cue / me.dur) * w - 1, 0, 2, hgt);
      g.fillStyle = '#fff'; g.fillRect(px - 1, 0, 2, hgt);
    }
    me.q('.dk-left b').textContent = '-' + fmtTime((me.dur - me.pos) / me.rate());
    me.q('.dk-platter').style.setProperty('--ang', ((me.pos * 200) % 360).toFixed(1) + 'deg');
  }
  // ---- loops, cues, jumps
  loopToggle() {
    const me = this;
    if (me.loop.on) { me.loop.on = false; me.paintLoop(); me.slipRelease(); did('loopexit', me.key); return; }
    me.slipMark(); me.loop.a = Math.max(0, me.snap(me.pos)); me.loop.b = me.loop.a + me.loopSize * me.beat(); me.loop.on = true; me.paintLoop(); did('loop', me.key);
  }
  loopResize(f) {
    const me = this; me.loopSize = clamp(me.loopSize * f, 0.125, 32); did(f < 1 ? 'half' : 'double', me.key);
    if (me.loop.on) { const lenS = me.loopSize * me.beat(); me.loop.b = me.loop.a + lenS; if (me.pos >= me.loop.b) me.seek(me.loop.a + ((me.pos - me.loop.a) % lenS)); }
    me.paintLoop();
  }
  rollStart() { const me = this; me.rolling = { size: me.loopSize, was: me.loop.on, a: me.loop.a, b: me.loop.b }; me.slipMark(true); me.loopSize = 1; me.loop.a = me.snap(me.pos); me.loop.b = me.loop.a + me.beat(); me.loop.on = true; me.paintLoop(); did('roll', me.key); }
  rollEnd() { const me = this; if (!me.rolling) return; const r = me.rolling; me.rolling = null; me.loopSize = r.size; me.loop.on = r.was; me.loop.a = r.a; me.loop.b = r.b; me.slipRelease(true); me.paintLoop(); }
  slipMark(force) { const me = this; if ((me.slip || force) && me.playing) me.slipAnchor = { wall: S.ctx.currentTime, pos: me.pos, rate: me.rate() }; }
  slipRelease(force) { const me = this; if (!me.slipAnchor) return; if (me.slip || force) { const a = me.slipAnchor; me.seek(a.pos + (S.ctx.currentTime - a.wall) * a.rate); } me.slipAnchor = null; }
  hotCue(i, clear) {
    const me = this; if (!me.loaded) return;
    if (clear) { if (me.hot[i] != null) { me.hot[i] = null; did('hotclear', me.key); } }
    else if (me.hot[i] == null) { me.hot[i] = me.snap(me.pos); did('hotset', me.key); }
    else { me.seek(me.hot[i]); did('hotjump', me.key); if (!me.playing) { me.cue = me.hot[i]; } }
    me.paint(); me.draw(); me.saveTrackData();
  }
  jump(beats) { const me = this; if (!me.loaded) return; me.syncPos(); me.seek(me.pos + beats * me.beat()); did('jump', me.key); }
  syncTo(o) {
    const me = this; did('sync', me.key);
    const target = o.effBpm(); if (!target || !me.bpm) { me.note('SYNC needs a tempo on both decks. Load a track on the other deck, or click its BPM box along with the beat.'); return; }
    let ratio = target / me.bpm; if (ratio > 1.42) ratio /= 2; if (ratio < 0.71) ratio *= 2;
    const need = ratio - 1; let r = me.range;
    if (Math.abs(need) > r) { r = RANGES.find((x) => x >= Math.abs(need)) || RANGES[RANGES.length - 1]; me.setRange(r); }
    me.setPitch(need / r); me.note('');
    if (me.playing && o.playing && o.known && me.known) {
      o.syncPos(); me.syncPos();
      const frac = (v) => v - Math.floor(v);
      let d = frac((o.pos - o.grid) / o.beat()) - frac((me.pos - me.grid) / me.beat()); if (d > 0.5) d -= 1; if (d < -0.5) d += 1;
      me.seek(me.pos + d * me.beat());
    }
    me.root.classList.add('synced'); setTimeout(() => me.root.classList.remove('synced'), 700);
  }
  // ---- transport
  play() { const me = this; if (!me.loaded) return; wake(); me.audio.play().catch(() => {}); }
  pause() { this.audio.pause(); }
  toggle() { if (this.playing) this.pause(); else this.play(); }
  seek(s) { const me = this; s = Math.max(0, Math.min(me.dur ? me.dur - 0.05 : s, s)); me.pos = s; try { me.audio.currentTime = s; } catch { /* not ready */ } me.draw(); }
  syncPos() { this.pos = this.audio.currentTime || 0; }
  tick() {
    const me = this; me.pos = me.audio.currentTime || 0;
    if (me.loop.on && me.pos >= me.loop.b) { try { me.audio.currentTime = me.loop.a + ((me.pos - me.loop.b) % Math.max(0.02, me.loop.b - me.loop.a)); } catch { /* ok */ } }
  }
  // ---- loading
  unload() {
    const me = this; me.audio.pause(); if (me.blob) { URL.revokeObjectURL(me.blob); me.blob = null; }
    me.playing = false; me.pos = 0; me.dur = 0; me.cue = 0; me.hot = Array(8).fill(null); me.loop = { on: false, a: 0, b: 0 }; me.peaks = null; me.bpm = 0; me.grid = 0; me.known = false; me.keyName = ''; me.camelot = ''; me.bend = 0; me.autoTrim = 1;
    me.root.classList.remove('looping'); me.q('[data-a=loop]').classList.remove('on');
  }
  async loadTrack(t) { await this.loadSrc(streamUrl(t.id), t.title, t.folder, t.id); }
  loadFile(file) { const me = this; me.blob = null; const u = URL.createObjectURL(file); me.loadSrc(u, file.name.replace(/\.[a-z0-9]+$/i, ''), 'your file', 'file:' + file.name + ':' + file.size, file); me.blob = u; }
  async loadSrc(src, title, sub, id, file) {
    const me = this; me.unload(); me.loaded = true; me.track = { id, title, sub };
    me.q('.dk-title').textContent = title; me.q('.dk-sub').textContent = sub + ' · reading…'; me.note(''); me.paint(); me.draw(); did('load', me.key);
    me.audio.src = src; me.n.trim.gain.value = 1;
    const token = (me._token = {});
    try {
      const buf = await decode(file || src, id);
      if (me._token !== token) return;
      const a = await analyse(buf, id);
      if (me._token !== token) return;
      me.peaks = a.peaks; me.bpm = a.bpm; me.grid = a.grid; me.known = !!a.bpm; me.keyName = a.key; me.camelot = a.camelot;
      me.autoTrim = clamp(dbToGain(-16 - a.loud), 0.3, 3);                      // auto gain: every track lands near -16 dBFS RMS
      me.n.trim.gain.value = dbToGain(me.strip.gain.get() * 12) * me.autoTrim;
      me.restoreTrackData();
      me.q('.dk-sub').textContent = `${sub} · ${a.bpm ? a.bpm + ' bpm' : 'tempo unknown'}${a.key ? ' · ' + a.key : ''} · trim ${(20 * Math.log10(me.autoTrim)).toFixed(1)} dB`;
      me.paint(); me.draw();
    } catch (e) { if (me._token === token) me.note('That track could not be read for its waveform and tempo: ' + e.message); }
  }
  saveTrackData() { const me = this; if (!me.track) return; try { localStorage.setItem('kaleido:cues:' + me.track.id, JSON.stringify({ hot: me.hot, cue: me.cue, bpm: me.known ? me.bpm : 0, grid: me.grid })); } catch { /* full */ } }
  restoreTrackData() { const me = this; try { const d = JSON.parse(localStorage.getItem('kaleido:cues:' + me.track.id) || 'null'); if (!d) return; me.hot = (d.hot || []).concat(Array(8).fill(null)).slice(0, 8); me.cue = d.cue || 0; if (d.bpm) { me.bpm = d.bpm; me.grid = d.grid || 0; me.known = true; } } catch { /* fresh */ } }
  dispose() { this.unload(); if (this.fx.dev) this.fx.dev.dispose(); this.audio.removeAttribute('src'); this.audio.remove(); }
}

// ---------------------------------------------------------------------------------------------------- the mixer
function mixer() {
  const masterKnob = knob({ label: 'Master volume', short: 'Master', min: 0, max: 1, value: 0.9, fmt: (v) => `${Math.round(v * 100)}%`, on: (v) => { S.mix.master = v; S.master.gain.value = v; did('master'); } });
  const xf = h('input.xf#xfader', { type: 'range', min: 0, max: 1000, value: 500, 'aria-label': 'Crossfader', title: 'Crossfader. Double-click to centre.' });
  xf.addEventListener('input', () => { S.mix.x = xf.value / 1000; applyVolumes(); did('xfade'); });
  xf.addEventListener('dblclick', () => { xf.value = 500; S.mix.x = 0.5; applyVolumes(); });
  return h('div.mixer#mixer',
    h('div.mx-top', masterKnob.el, h('div.mx-master', h('i.vu#vuM'), h('small', 'master'))),
    h('div.mx-strips',
      h('div.strip.sa#stripA', h('div.st-knobs'), h('div.st-fader'), h('b', 'A')),
      h('div.strip.sb#stripB', h('div.st-knobs'), h('div.st-fader'), h('b', 'B')),
    ),
    h('label.xfade', h('span', 'A'), xf, h('span', 'B')),
    h('div.seg.mx-curve', ['smooth', 'sharp', 'cut'].map((c) => h('button', { class: c === 'smooth' ? 'on' : '', onclick: (e) => { S.mix.curve = c; e.currentTarget.parentNode.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); applyVolumes(); } }, c))),
  );
}
function applyVolumes() {
  if (!S) return;
  const x = S.mix.x; let ga, gb;
  if (S.mix.curve === 'smooth') { ga = Math.cos((x * Math.PI) / 2); gb = Math.sin((x * Math.PI) / 2); }
  else if (S.mix.curve === 'sharp') { ga = clamp((1 - x) * 2, 0, 1); gb = clamp(x * 2, 0, 1); }
  else { ga = x < 0.98 ? 1 : 0; gb = x > 0.02 ? 1 : 0; }
  for (const [k, gv] of [['a', ga], ['b', gb]]) { const d = S.decks[k]; if (d) { d.n.chan.gain.value = d.fader; d.n.xf.gain.value = gv; } }
}
function meters() {
  for (const k of ['a', 'b']) { const d = S.decks[k]; if (!d) continue; const m = d.meter.read(); paintVu(d.faderCtl.meter, m.rms * 2.2, m.clip); }
  const m = S.meters.m.read(); paintVu(document.getElementById('vuM'), m.rms * 2.2, m.clip);
}
function record() {
  const b = document.getElementById('dj-rec');
  if (!S.rec) { toast('Recording needs AudioWorklet, which this browser does not offer', 'bad'); return; }
  if (S.recording) {
    S.rec.port.postMessage({ on: false }); S.rec.port.onmessage = null;
    const blob = wavBlob(S.recording.chunks, 2, S.ctx.sampleRate); S.recording = null; b.classList.remove('hot'); b.textContent = '● Rec';
    const a = h('a', { href: URL.createObjectURL(blob), download: `kaleido mix ${new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '')}.wav` }); document.body.append(a); a.click(); a.remove();
    toast('Mix saved as WAV', 'ok'); did('record'); return;
  }
  S.recording = { chunks: [] }; S.rec.port.onmessage = (e) => { if (S.recording) S.recording.chunks.push(e.data); }; S.rec.port.postMessage({ on: true });
  b.classList.add('hot'); b.textContent = '■ Stop'; toast('Recording the master. Press again to stop and save.', 'ok');
}

// ---------------------------------------------------------------------------------------------------- the scrolling display
function drawScroll() {
  const sc = document.getElementById('dj-scroll-cv'); if (!sc) return;
  const w = sc.clientWidth, hgt = sc.clientHeight, dpr = Math.min(2, devicePixelRatio || 1); if (!w || !hgt) return;
  if (sc.width !== Math.round(w * dpr) || sc.height !== Math.round(hgt * dpr)) { sc.width = Math.round(w * dpr); sc.height = Math.round(hgt * dpr); }
  const g = sc.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, hgt);
  const hh = (hgt - 4) / 2;
  lane(g, S.decks.a, 0, hh, w); lane(g, S.decks.b, hh + 4, hh, w);
  g.fillStyle = '#fff'; g.fillRect(w / 2 - 1, 0, 2, hgt);
}
function lane(g, d, y, hh, w) {
  const rate = d.rate(), span = 8 * rate, t0 = d.pos - span / 2, hu = d.key === 'a' ? 318 : 188, mid = y + hh / 2;
  const X = (t) => ((t - t0) / span) * w;
  g.fillStyle = 'rgba(244,239,230,.035)'; g.fillRect(0, y, w, hh);
  g.font = '12px "Instrument Sans", sans-serif';
  if (!d.loaded) { g.fillStyle = 'rgba(244,239,230,.35)'; g.fillText(`Deck ${d.key.toUpperCase()}: nothing loaded`, 10, mid + 4); return; }
  if (d.loop.b > d.loop.a) { g.fillStyle = d.loop.on ? 'rgba(200,255,58,.22)' : 'rgba(200,255,58,.08)'; g.fillRect(X(d.loop.a), y, X(d.loop.b) - X(d.loop.a), hh); }
  if (d.peaks) {
    const i0 = Math.max(0, Math.floor(t0 * PPS)), i1 = Math.min(d.peaks.length - 1, Math.ceil((t0 + span) * PPS)), bw = Math.max(1, w / (span * PPS) - 0.5);
    for (let i = i0; i <= i1; i++) { const p = d.peaks[i], a = Math.max(1, p * (hh - 4)), x = X(i / PPS); g.fillStyle = `hsla(${hu + p * 90},100%,${58 + p * 22}%,${x < w / 2 ? 0.5 : 0.95})`; g.fillRect(x, mid - a / 2, bw, a); }
  } else { g.fillStyle = 'rgba(244,239,230,.4)'; g.fillText('Reading the track…', 10, y + 14); }
  if (d.bpm) {
    const b = d.beat(); let n = Math.ceil((t0 - d.grid) / b), t;
    for (; (t = d.grid + n * b) < t0 + span; n++) {
      if (t < 0) continue;
      const bar = ((n % 4) + 4) % 4 === 0, phrase = ((n % 16) + 16) % 16 === 0;
      g.fillStyle = phrase ? 'rgba(200,255,58,.9)' : bar ? 'rgba(255,255,255,.75)' : 'rgba(255,255,255,.28)';
      g.fillRect(X(t), bar ? y : y + hh * 0.3, phrase ? 2 : 1, bar ? hh : hh * 0.4);
      if (phrase) { g.fillStyle = 'rgba(200,255,58,.9)'; g.font = 'bold 9px sans-serif'; g.fillText(String(Math.floor(n / 16) + 1), X(t) + 3, y + 9); }
    }
  }
  d.hot.forEach((t, n) => { if (t == null) return; g.fillStyle = HOTC[n]; g.fillRect(X(t) - 1, y, 2, hh); g.fillRect(X(t) - 1, y + hh - 11, 12, 11); g.fillStyle = '#07060c'; g.font = 'bold 9px sans-serif'; g.fillText(String(n + 1), X(t) + 2, y + hh - 2); });
  g.fillStyle = '#ff5a36'; g.fillRect(X(d.cue) - 1, y, 2, hh);
}
function frame() {
  S.raf = requestAnimationFrame(frame);
  S.decks.a.tick(); S.decks.b.tick(); S.decks.a.draw(); S.decks.b.draw(); drawScroll(); meters();
}

// ---------------------------------------------------------------------------------------------------- the library
function libraryCard() {
  return h('div.card.dj-lib',
    h('div.card-head', h('h3', 'Library'), h('div.row',
      h('input.input#dj-search', { placeholder: 'search', oninput: (e) => { S.filter = e.target.value.toLowerCase(); paintLibrary(); } }),
      h('select.gsel#dj-folders', { onchange: (e) => { S.folder = e.target.value; paintLibrary(); } }, h('option', { value: '' }, 'all folders')),
      button('rescan', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => loadLibrary(true) }),
      button('read tempos', { shape: 'leaf', kind: 'ghost', size: 'sm', title: 'Read the BPM and key of every track shown (takes a while)', onclick: analyseShown }),
    )),
    h('div.tracklist#dj-list', h('p.muted', 'Reading the library…')),
    h('p.muted.dj-libnote', 'Drag a row onto a deck, or press A / B. Tracks a step apart on the Camelot wheel from what is playing are marked ', h('span.k.match', 'key'), '. Keyboard: Q plays A, P plays B, T trips, Shift+S opens School.'),
  );
}
async function loadLibrary(rescan) {
  try {
    S.lib = await library(rescan);
    const sel = document.getElementById('dj-folders'); clear(sel); sel.append(h('option', { value: '' }, 'all folders'));
    [...new Set(S.lib.tracks.map((t) => t.folder))].sort().forEach((f) => sel.append(h('option', { value: f }, f)));
    paintLibrary();
  } catch (e) { document.getElementById('dj-list').replaceChildren(h('p.muted', 'The library could not be read: ' + e.message)); }
}
function cached(id) { try { return JSON.parse(localStorage.getItem('kaleido:analysis:' + id) || 'null'); } catch { return null; } }
function paintLibrary() {
  const box = document.getElementById('dj-list'); if (!box || !S || !S.lib) return;
  clear(box);
  const playingKey = (S.decks.a?.playing && S.decks.a.camelot) || (S.decks.b?.playing && S.decks.b.camelot) || S.decks.a?.camelot || S.decks.b?.camelot || '';
  const rows = S.lib.tracks.filter((t) => (!S.folder || t.folder === S.folder) && (!S.filter || (t.title + ' ' + t.folder).toLowerCase().includes(S.filter))).slice(0, 400);
  if (!S.lib.tracks.length) { box.append(h('p.muted', `No audio found under ${S.lib.folders.join(', ') || 'any folder'}. Add folders on the Settings page.`)); return; }
  if (!rows.length) { box.append(h('p.muted', 'Nothing matches.')); return; }
  for (const t of rows) {
    const a = cached(t.id), onA = S.decks.a?.track?.id === t.id, onB = S.decks.b?.track?.id === t.id;
    const row = h('div.trow', { class: onA || onB ? 'on' : '', draggable: true, ondragstart: (e) => e.dataTransfer.setData('text/kaleido-track', t.id) },
      h('div.tt', h('b', t.title), h('small', t.folder)),
      h('div.meta',
        a ? h('span.k', a.bpm ? `${a.bpm} bpm` : '–') : null,
        a?.camelot ? h('span.k', { class: compatibleKeys(a.camelot, playingKey) ? 'match' : '' }, `${a.camelot} · ${a.key}`) : null,
        h('div.actions', h('button.gbtn.sm', { onclick: () => S.decks.a.loadTrack(t) }, 'A'), h('button.gbtn.sm', { onclick: () => S.decks.b.loadTrack(t) }, 'B')),
      ));
    box.append(row);
  }
}
async function analyseShown() {
  const rows = S.lib.tracks.filter((t) => (!S.folder || t.folder === S.folder) && (!S.filter || t.title.toLowerCase().includes(S.filter)) && !cached(t.id)).slice(0, 60);
  if (!rows.length) { toast('Every track shown already has its tempo and key', 'ok'); return; }
  toast(`Reading ${rows.length} tracks… this runs in the background`, 'ok');
  for (const t of rows) {
    try { const buf = await decode(streamUrl(t.id), t.id); await analyse(buf, t.id); paintLibrary(); } catch { /* skip */ }
    if (!S) return;
  }
  toast('Done reading tempos and keys', 'ok');
}

// ---------------------------------------------------------------------------------------------------- the state the school reads
function snap() {
  const s = { x: S.mix.x, master: S.mix.master, trip: S.trip.on, seen: { ...seen }, recording: !!S.recording };
  for (const k of ['a', 'b']) {
    const d = S.decks[k];
    s[k] = { loaded: d.loaded, playing: d.playing, pos: d.pos, pitch: d.pitch * d.range, range: d.range, keylock: d.keylock, slip: d.slip, loop: d.loop.on, loopSize: d.loopSize,
      hots: d.hot.filter((x) => x != null).length, fx: d.fx.on, fxType: d.fx.id, fader: d.fader, low: d.strip.low.get(), mid: d.strip.mid.get(), high: d.strip.high.get(), filter: d.strip.filter.get(), gain: d.strip.gain.get(), bpm: d.effBpm(), key: d.camelot };
  }
  return s;
}
