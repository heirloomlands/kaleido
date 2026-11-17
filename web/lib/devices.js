// The devices: Ableton-style stock effects rebuilt on Web Audio (+ the kaleido-dsp worklet where a built-in node
// does not exist). Each device is a definition { id, name, ableton, params, create(ctx, opts) } and each instance is
// { input, output, set(id, v), get(id), dispose(), meter?() }. The Equalizer page, the Rack and the Deck FX all build
// from these, which is the point: one DSP core per device, several front panels, and a parameter list that a plugin
// port can read straight off (docs/VST-ROADMAP.md).
import { getCtx, loadWorklet, clamp, dbToGain, roomBuffer, fmtHz } from './audio.js';

const ms = (v) => `${v.toFixed(v < 10 ? 2 : v < 100 ? 1 : 0)} ms`;
const db = (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`;
const pct = (v) => `${Math.round(v * 100)}%`;
const hz = (v) => fmtHz(v);
const SYNC = ['1/32', '1/16', '1/8', '1/8.', '1/4', '1/4.', '1/2', '1 bar', '2 bars'];
const SYNC_BEATS = { '1/32': 0.125, '1/16': 0.25, '1/8': 0.5, '1/8.': 0.75, '1/4': 1, '1/4.': 1.5, '1/2': 2, '1 bar': 4, '2 bars': 8 };
export const syncSeconds = (label, bpm) => (SYNC_BEATS[label] || 1) * (60 / (bpm || 120));

// Butterworth Q values for cascaded 2nd-order sections: 12 dB (1), 24 dB (2), 48 dB (4) per octave.
export const SLOPE_Q = { 12: [0.7071], 24: [0.5412, 1.3066], 48: [0.5098, 0.6013, 0.8999, 2.5629] };

// ---------------------------------------------------------------------------------------------------- EQ Eight
export const EQ_TYPES = {
  lowcut: { label: 'Low cut', node: 'highpass', cut: true },
  lowshelf: { label: 'Low shelf', node: 'lowshelf' },
  bell: { label: 'Bell', node: 'peaking' },
  notch: { label: 'Notch', node: 'notch', cut: true },
  highshelf: { label: 'High shelf', node: 'highshelf' },
  highcut: { label: 'High cut', node: 'lowpass', cut: true },
};
export const EQ_START = [40, 80, 200, 500, 1200, 3000, 6500, 12000];
export function freshBands() {
  return [
    { on: false, type: 'lowcut', f: EQ_START[0], g: 0, q: 0.71, slope: 24 },
    { on: true, type: 'lowshelf', f: EQ_START[1], g: 0, q: 0.71, slope: 12 },
    { on: true, type: 'bell', f: EQ_START[2], g: 0, q: 1, slope: 12 },
    { on: true, type: 'bell', f: EQ_START[3], g: 0, q: 1, slope: 12 },
    { on: true, type: 'bell', f: EQ_START[4], g: 0, q: 1, slope: 12 },
    { on: true, type: 'bell', f: EQ_START[5], g: 0, q: 1, slope: 12 },
    { on: true, type: 'highshelf', f: EQ_START[6], g: 0, q: 0.71, slope: 12 },
    { on: false, type: 'highcut', f: EQ_START[7], g: 0, q: 0.71, slope: 24 },
  ];
}
export const EQ_PRESETS = {
  flat: { label: 'Flat', set: {} },
  bass: { label: 'Bass lift', set: { 1: { g: 5 }, 2: { g: 2.5, f: 120 } } },
  air: { label: 'Air & presence', set: { 5: { g: 2.5, f: 3200, q: 0.8 }, 6: { g: 3, f: 9000 } } },
  voice: { label: 'Clear voice', set: { 0: { on: true, f: 90 }, 2: { g: -3, f: 300 }, 4: { g: 4, f: 3000, q: 0.9 }, 6: { g: 2 } } },
  mudcut: { label: 'Mud cut', set: { 2: { g: -4, f: 250, q: 1.4 }, 3: { g: -2, f: 450, q: 1.2 } } },
  dj: { label: 'DJ booth', set: { 0: { on: true, f: 35 }, 1: { g: 3, f: 70 }, 6: { g: 2, f: 8000 }, 7: { on: true, f: 17000 } } },
  phone: { label: 'Telephone', set: { 0: { on: true, f: 350, slope: 48 }, 7: { on: true, f: 3200, slope: 48 }, 4: { g: 5, f: 1800 } } },
  tilt: { label: 'Tilt bright', set: { 1: { g: -3, f: 300 }, 6: { g: 3, f: 3000 } } },
};

/**
 * The EQ Eight engine: two 8-band chains (A and B) behind a matrix that makes them Stereo (linked), L/R or M/S.
 */
export function createEq8(ctx = getCtx()) {
  const input = ctx.createGain(), output = ctx.createGain(), outGain = ctx.createGain();
  const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
  // the input matrix: a = m11·L + m12·R ; b = m21·L + m22·R
  const inA = [ctx.createGain(), ctx.createGain()], inB = [ctx.createGain(), ctx.createGain()];
  const sumA = ctx.createGain(), sumB = ctx.createGain();
  // the output matrix: L = n11·a + n12·b ; R = n21·a + n22·b
  const outL = [ctx.createGain(), ctx.createGain()], outR = [ctx.createGain(), ctx.createGain()];
  input.connect(split);
  split.connect(inA[0], 0); split.connect(inA[1], 1); split.connect(inB[0], 0); split.connect(inB[1], 1);
  inA[0].connect(sumA); inA[1].connect(sumA); inB[0].connect(sumB); inB[1].connect(sumB);
  const chains = ['a', 'b'].map((key, ci) => {
    const src = ci ? sumB : sumA;
    const bands = freshBands().map(() => {
      const nodes = Array.from({ length: 4 }, () => ctx.createBiquadFilter());
      for (let i = 0; i < 3; i++) nodes[i].connect(nodes[i + 1]);
      return { nodes, state: null };
    });
    let last = src;
    for (const b of bands) { last.connect(b.nodes[0]); last = b.nodes[3]; }
    const end = ctx.createGain();
    last.connect(end);
    return { key, bands, end, src };
  });
  chains[0].end.connect(outL[0]); chains[0].end.connect(outR[0]); chains[1].end.connect(outL[1]); chains[1].end.connect(outR[1]);
  const L = ctx.createGain(), R = ctx.createGain();
  outL[0].connect(L); outL[1].connect(L); outR[0].connect(R); outR[1].connect(R);
  L.connect(merge, 0, 0); R.connect(merge, 0, 1);
  merge.connect(outGain); outGain.connect(output);
  const pre = ctx.createAnalyser(), post = ctx.createAnalyser();
  pre.fftSize = 4096; post.fftSize = 4096; pre.smoothingTimeConstant = 0.82; post.smoothingTimeConstant = 0.82;
  input.connect(pre); outGain.connect(post);

  const state = { mode: 'stereo', edit: 'a', adaptiveQ: false, gain: 0, bands: { a: freshBands(), b: freshBands() }, solo: -1 };
  const matrix = (m) => { // m: [[a_L,a_R],[b_L,b_R]] in, [[L_a,L_b],[R_a,R_b]] out
    const [[aL, aR], [bL, bR]] = m.in, [[La, Lb], [Ra, Rb]] = m.out;
    inA[0].gain.value = aL; inA[1].gain.value = aR; inB[0].gain.value = bL; inB[1].gain.value = bR;
    outL[0].gain.value = La; outL[1].gain.value = Lb; outR[0].gain.value = Ra; outR[1].gain.value = Rb;
  };
  function setMode(mode) {
    state.mode = mode;
    if (mode === 'ms') matrix({ in: [[0.5, 0.5], [0.5, -0.5]], out: [[1, 1], [1, -1]] });
    else matrix({ in: [[1, 0], [0, 1]], out: [[1, 0], [0, 1]] });         // stereo and L/R: a = L, b = R
    if (mode === 'stereo') { state.bands.b = state.bands.a.map((b) => ({ ...b })); applyAll('b'); }
  }
  function push(ck, i) {
    const b = state.bands[ck][i], T = EQ_TYPES[b.type], nodes = chains[ck === 'a' ? 0 : 1].bands[i].nodes;
    const soloed = state.solo >= 0 && state.solo !== i;
    const on = b.on && !soloed;
    const q = state.adaptiveQ && !T.cut ? b.q * (1 + Math.abs(b.g) / 14) : b.q;
    if (!on) { for (const n of nodes) { n.type = 'allpass'; n.frequency.value = 1000; n.Q.value = 0.0001; n.gain.value = 0; } return; }
    if (b.type === 'lowcut' || b.type === 'highcut') {
      const qs = SLOPE_Q[b.slope] || SLOPE_Q[12];
      nodes.forEach((n, k) => {
        if (k < qs.length) { n.type = T.node; n.frequency.value = b.f; n.Q.value = qs[k] * (b.q / 0.7071); n.gain.value = 0; }
        else { n.type = 'allpass'; n.frequency.value = 1000; n.Q.value = 0.0001; }
      });
      return;
    }
    nodes[0].type = T.node; nodes[0].frequency.value = b.f; nodes[0].Q.value = q; nodes[0].gain.value = b.g;
    for (let k = 1; k < 4; k++) { nodes[k].type = 'allpass'; nodes[k].frequency.value = 1000; nodes[k].Q.value = 0.0001; nodes[k].gain.value = 0; }
  }
  function applyAll(ck) { for (let i = 0; i < 8; i++) push(ck, i); }
  function setBand(i, patch, ck) {
    const keys = ck ? [ck] : state.mode === 'stereo' ? ['a', 'b'] : [state.edit];
    for (const k of keys) { Object.assign(state.bands[k][i], patch); push(k, i); }
  }
  const N = 400, freqs = new Float32Array(N), mag = new Float32Array(N), ph = new Float32Array(N);
  for (let k = 0; k < N; k++) freqs[k] = 20 * Math.pow(1000, k / (N - 1));
  /** The curve of one chain in dB, and of a single band when `only` is given. */
  function response(ck = state.edit, only = -1) {
    const out = new Float32Array(N);
    const chain = chains[ck === 'a' ? 0 : 1];
    chain.bands.forEach((b, i) => {
      if (only >= 0 && i !== only) return;
      if (!state.bands[ck][i].on) return;
      for (const n of b.nodes) {
        if (n.type === 'allpass') continue;
        n.getFrequencyResponse(freqs, mag, ph);
        for (let k = 0; k < N; k++) out[k] += 20 * Math.log10(Math.max(1e-6, mag[k]));
      }
    });
    for (let k = 0; k < N; k++) out[k] += state.gain;
    return out;
  }
  applyAll('a'); applyAll('b'); setMode('stereo');
  return {
    input, output, pre, post, freqs, state, chains,
    setMode, setBand, applyAll, response,
    setEdit(k) { state.edit = k; }, setSolo(i) { state.solo = i; applyAll('a'); applyAll('b'); },
    setAdaptive(v) { state.adaptiveQ = !!v; applyAll('a'); applyAll('b'); },
    setGain(dbv) { state.gain = dbv; outGain.gain.value = dbToGain(dbv); },
    load(bands, ck) { const keys = ck ? [ck] : ['a', 'b']; for (const k of keys) { state.bands[k] = bands.map((b) => ({ ...b })); applyAll(k); } },
    dispose() { input.disconnect(); output.disconnect(); },
  };
}

// ---------------------------------------------------------------------------------------------------- helpers
function lfo(ctx, { rate = 1, type = 'sine', depth = 0 }) {
  const osc = ctx.createOscillator(), g = ctx.createGain();
  osc.type = type; osc.frequency.value = rate; g.gain.value = depth; osc.connect(g); osc.start();
  return { osc, g };
}
function crossfade(ctx) { // dry/wet pair of gains, mix 0..1
  const dry = ctx.createGain(), wet = ctx.createGain();
  return { dry, wet, set(m) { dry.gain.value = Math.cos(m * Math.PI / 2); wet.gain.value = Math.sin(m * Math.PI / 2); } };
}
function paramize(def, inst, defaults) {
  const values = {};
  for (const p of def.params) values[p.id] = p.def;
  Object.assign(values, defaults || {});
  const api = {
    ...inst, def, values,
    set(id, v) { values[id] = v; inst.apply(id, v, values); },
    get(id) { return values[id]; },
    setAll(obj) { for (const [k, v] of Object.entries(obj)) api.set(k, v); },
  };
  for (const p of def.params) inst.apply(p.id, values[p.id], values);
  return api;
}

// ---------------------------------------------------------------------------------------------------- the catalogue
export const DEVICES = {};
const register = (d) => { DEVICES[d.id] = d; return d; };

register({
  id: 'eq8', name: 'EQ Eight', ableton: 'EQ Eight', glyph: '≋', color: 'var(--cyan)',
  blurb: 'Eight bands, each a cut, shelf, bell or notch. Stereo, L/R or M/S. The full desk is on the Equalizer page.',
  params: [{ id: 'gain', label: 'Output', min: -12, max: 12, def: 0, fmt: db }],
  create(ctx) {
    const eq = createEq8(ctx);
    return paramize(this, { input: eq.input, output: eq.output, eq, apply(id, v) { if (id === 'gain') eq.setGain(v); }, dispose: () => eq.dispose() });
  },
});

register({
  id: 'compressor', name: 'Compressor', ableton: 'Compressor', glyph: '◢', color: 'var(--warn)',
  blurb: 'Threshold, ratio, attack, release, knee and makeup, with a dry/wet for parallel compression and a gain-reduction meter.',
  params: [
    { id: 'threshold', label: 'Thresh', min: -60, max: 0, def: -18, fmt: db },
    { id: 'ratio', label: 'Ratio', min: 1, max: 20, def: 4, fmt: (v) => `${v.toFixed(1)}:1` },
    { id: 'attack', label: 'Attack', min: 0.1, max: 300, def: 10, fmt: ms, curve: 'log' },
    { id: 'release', label: 'Release', min: 10, max: 2000, def: 120, fmt: ms, curve: 'log' },
    { id: 'knee', label: 'Knee', min: 0, max: 24, def: 6, fmt: db },
    { id: 'makeup', label: 'Makeup', min: 0, max: 24, def: 0, fmt: db },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 1, fmt: pct },
  ],
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), comp = ctx.createDynamicsCompressor(), makeup = ctx.createGain(), xf = crossfade(ctx);
    input.connect(comp); comp.connect(makeup); makeup.connect(xf.wet); input.connect(xf.dry); xf.wet.connect(output); xf.dry.connect(output);
    return paramize(this, {
      input, output, meter: () => ({ gr: comp.reduction }),
      apply(id, v) {
        if (id === 'threshold') comp.threshold.value = v; if (id === 'ratio') comp.ratio.value = v; if (id === 'attack') comp.attack.value = v / 1000;
        if (id === 'release') comp.release.value = v / 1000; if (id === 'knee') comp.knee.value = v; if (id === 'makeup') makeup.gain.value = dbToGain(v); if (id === 'mix') xf.set(v);
      },
      dispose() { input.disconnect(); output.disconnect(); },
    });
  },
});

register({
  id: 'autofilter', name: 'Auto Filter', ableton: 'Auto Filter', glyph: '◠', color: 'var(--acid)',
  blurb: 'A resonant filter (low, high, band, notch; 12 or 24 dB) swept by an LFO or by the sound itself.',
  params: [
    { id: 'type', label: 'Type', kind: 'select', options: ['lowpass', 'highpass', 'bandpass', 'notch'], def: 'lowpass' },
    { id: 'slope', label: 'Slope', kind: 'select', options: ['12', '24'], def: '12' },
    { id: 'freq', label: 'Freq', min: 20, max: 20000, def: 1200, fmt: hz, curve: 'log' },
    { id: 'res', label: 'Res', min: 0.1, max: 18, def: 1, fmt: (v) => v.toFixed(2), curve: 'log' },
    { id: 'env', label: 'Envelope', min: -1, max: 1, def: 0, fmt: pct },
    { id: 'lfoAmt', label: 'LFO', min: 0, max: 1, def: 0, fmt: pct },
    { id: 'lfoShape', label: 'Shape', kind: 'select', options: ['sine', 'triangle', 'sawtooth', 'square'], def: 'sine' },
    { id: 'sync', label: 'Sync', kind: 'select', options: ['free', ...SYNC], def: 'free' },
    { id: 'rate', label: 'Rate', min: 0.05, max: 20, def: 1, fmt: (v) => `${v.toFixed(2)} Hz`, curve: 'log' },
  ],
  create(ctx, opts = {}) {
    const input = ctx.createGain(), output = ctx.createGain(), f1 = ctx.createBiquadFilter(), f2 = ctx.createBiquadFilter(), tap = ctx.createAnalyser();
    tap.fftSize = 256;
    input.connect(f1); f1.connect(f2); f2.connect(output); input.connect(tap);
    const L = lfo(ctx, { rate: 1, depth: 0 });
    L.g.connect(f1.detune); L.g.connect(f2.detune);
    const buf = new Float32Array(tap.fftSize);
    let env = 0, raf = 0, base = 1200, envAmt = 0, slope2 = false;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (envAmt === 0) return;
      tap.getFloatTimeDomainData(buf); let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const lvl = Math.min(1, Math.sqrt(s / buf.length) * 4);
      env += (lvl - env) * (lvl > env ? 0.5 : 0.08);
      const f = clamp(base * Math.pow(2, envAmt * env * 5), 20, 20000);
      f1.frequency.setTargetAtTime(f, ctx.currentTime, 0.01); f2.frequency.setTargetAtTime(f, ctx.currentTime, 0.01);
    };
    tick();
    const inst = paramize(this, {
      input, output, nodes: { f1, f2 },
      apply(id, v, all) {
        if (id === 'type') { f1.type = v; f2.type = slope2 ? v : 'allpass'; }
        if (id === 'slope') { slope2 = v === '24'; f2.type = slope2 ? all.type : 'allpass'; f2.Q.value = slope2 ? all.res : 0.0001; }
        if (id === 'freq') { base = v; f1.frequency.value = v; f2.frequency.value = v; }
        if (id === 'res') { f1.Q.value = v; f2.Q.value = slope2 ? v : 0.0001; }
        if (id === 'env') envAmt = v;
        if (id === 'lfoAmt') L.g.gain.value = v * 4800;      // up to ±4 octaves of detune
        if (id === 'lfoShape') L.osc.type = v;
        if (id === 'rate' || id === 'sync') L.osc.frequency.value = all.sync === 'free' ? all.rate : 1 / syncSeconds(all.sync, opts.bpm ? opts.bpm() : 120);
      },
      retime() { inst.set('sync', inst.values.sync); },
      dispose() { cancelAnimationFrame(raf); L.osc.stop(); input.disconnect(); output.disconnect(); },
    });
    return inst;
  },
});

register({
  id: 'saturator', name: 'Saturator', ableton: 'Saturator', glyph: '∿', color: 'var(--ember)',
  blurb: 'Drive into one of four curves (analog clip, soft sine, digital clip, sinoid fold), a soft-clip ceiling, colour and dry/wet. Runs in the DSP worklet.',
  params: [
    { id: 'drive', label: 'Drive', min: -12, max: 36, def: 6, fmt: db },
    { id: 'curve', label: 'Curve', kind: 'select', options: ['analog clip', 'soft sine', 'digital clip', 'sinoid fold'], def: 'analog clip' },
    { id: 'softclip', label: 'Soft clip', kind: 'toggle', def: true },
    { id: 'color', label: 'Colour', min: 0, max: 1, def: 0.2, fmt: pct },
    { id: 'output', label: 'Output', min: -24, max: 12, def: -3, fmt: db },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 1, fmt: pct },
  ],
  worklet: true,
  create(ctx) {
    const node = new AudioWorkletNode(ctx, 'k-saturator', { outputChannelCount: [2] });
    const P = (n) => node.parameters.get(n);
    return paramize(this, {
      input: node, output: node,
      apply(id, v) {
        if (id === 'drive') P('drive').value = v; if (id === 'curve') P('curve').value = ['analog clip', 'soft sine', 'digital clip', 'sinoid fold'].indexOf(v);
        if (id === 'softclip') P('softclip').value = v ? 1 : 0; if (id === 'color') P('color').value = v; if (id === 'output') P('output').value = v; if (id === 'mix') P('dry').value = 1 - v;
      },
      dispose() { node.disconnect(); },
    });
  },
});

register({
  id: 'echo', name: 'Echo', ableton: 'Echo', glyph: '◌', color: 'var(--violet)',
  blurb: 'A stereo delay with beat-synced or free times, feedback, a filter in the loop, ping-pong, modulation and dry/wet.',
  params: [
    { id: 'syncL', label: 'Left', kind: 'select', options: ['free', ...SYNC], def: '1/4.' },
    { id: 'timeL', label: 'L ms', min: 1, max: 2000, def: 375, fmt: ms, curve: 'log' },
    { id: 'syncR', label: 'Right', kind: 'select', options: ['free', ...SYNC], def: '1/4' },
    { id: 'timeR', label: 'R ms', min: 1, max: 2000, def: 250, fmt: ms, curve: 'log' },
    { id: 'feedback', label: 'Feedback', min: 0, max: 0.95, def: 0.45, fmt: pct },
    { id: 'pingpong', label: 'Ping pong', kind: 'toggle', def: true },
    { id: 'hp', label: 'HP', min: 20, max: 2000, def: 120, fmt: hz, curve: 'log' },
    { id: 'lp', label: 'LP', min: 500, max: 20000, def: 6000, fmt: hz, curve: 'log' },
    { id: 'mod', label: 'Mod', min: 0, max: 1, def: 0.1, fmt: pct },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 0.35, fmt: pct },
  ],
  create(ctx, opts = {}) {
    const input = ctx.createGain(), output = ctx.createGain(), split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    const dL = ctx.createDelay(4), dR = ctx.createDelay(4), fbLL = ctx.createGain(), fbRR = ctx.createGain(), fbLR = ctx.createGain(), fbRL = ctx.createGain();
    const hp = ctx.createBiquadFilter(), lp = ctx.createBiquadFilter(), xf = crossfade(ctx);
    hp.type = 'highpass'; lp.type = 'lowpass';
    input.connect(xf.dry); xf.dry.connect(output);
    input.connect(hp); hp.connect(lp); lp.connect(split);
    split.connect(dL, 0); split.connect(dR, 1);
    dL.connect(fbLL); fbLL.connect(dL); dR.connect(fbRR); fbRR.connect(dR);
    dL.connect(fbLR); fbLR.connect(dR); dR.connect(fbRL); fbRL.connect(dL);
    dL.connect(merge, 0, 0); dR.connect(merge, 0, 1); merge.connect(xf.wet); xf.wet.connect(output);
    const M = lfo(ctx, { rate: 0.4, depth: 0 }); M.g.connect(dL.delayTime); const M2 = ctx.createGain(); M2.gain.value = -1; M.g.connect(M2); M2.connect(dR.delayTime);
    const inst = paramize(this, {
      input, output,
      apply(id, v, all) {
        const bpm = opts.bpm ? opts.bpm() : 120;
        if (['syncL', 'timeL'].includes(id)) dL.delayTime.setTargetAtTime(all.syncL === 'free' ? all.timeL / 1000 : syncSeconds(all.syncL, bpm), ctx.currentTime, 0.05);
        if (['syncR', 'timeR'].includes(id)) dR.delayTime.setTargetAtTime(all.syncR === 'free' ? all.timeR / 1000 : syncSeconds(all.syncR, bpm), ctx.currentTime, 0.05);
        if (id === 'feedback' || id === 'pingpong') { const pp = all.pingpong; fbLL.gain.value = pp ? 0 : all.feedback; fbRR.gain.value = pp ? 0 : all.feedback; fbLR.gain.value = pp ? all.feedback : 0; fbRL.gain.value = pp ? all.feedback : 0; }
        if (id === 'hp') hp.frequency.value = v; if (id === 'lp') lp.frequency.value = v; if (id === 'mod') M.g.gain.value = v * 0.004; if (id === 'mix') xf.set(v);
      },
      retime() { inst.set('syncL', inst.values.syncL); inst.set('syncR', inst.values.syncR); },
      dispose() { M.osc.stop(); input.disconnect(); output.disconnect(); },
    });
    return inst;
  },
});

register({
  id: 'reverb', name: 'Reverb', ableton: 'Reverb', glyph: '◍', color: 'var(--magenta)',
  blurb: 'A room from a generated impulse: size (decay), pre-delay, damping of the highs and lows, and dry/wet.',
  params: [
    { id: 'decay', label: 'Decay', min: 0.2, max: 12, def: 2.2, fmt: (v) => `${v.toFixed(1)} s`, curve: 'log' },
    { id: 'predelay', label: 'Pre', min: 0, max: 250, def: 12, fmt: ms },
    { id: 'damp', label: 'Damp', min: 1000, max: 20000, def: 7000, fmt: hz, curve: 'log' },
    { id: 'lowcut', label: 'Low cut', min: 20, max: 1000, def: 150, fmt: hz, curve: 'log' },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 0.3, fmt: pct },
  ],
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), pre = ctx.createDelay(1), conv = ctx.createConvolver(), damp = ctx.createBiquadFilter(), lc = ctx.createBiquadFilter(), xf = crossfade(ctx);
    damp.type = 'lowpass'; lc.type = 'highpass';
    input.connect(xf.dry); xf.dry.connect(output);
    input.connect(pre); pre.connect(lc); lc.connect(conv); conv.connect(damp); damp.connect(xf.wet); xf.wet.connect(output);
    let timer = 0;
    return paramize(this, {
      input, output,
      apply(id, v) {
        if (id === 'decay') { clearTimeout(timer); timer = setTimeout(() => { conv.buffer = roomBuffer(Math.min(12, v), 2.2 + 2 / v); }, 60); }
        if (id === 'predelay') pre.delayTime.value = v / 1000; if (id === 'damp') damp.frequency.value = v; if (id === 'lowcut') lc.frequency.value = v; if (id === 'mix') xf.set(v);
      },
      dispose() { input.disconnect(); output.disconnect(); },
    });
  },
});

register({
  id: 'utility', name: 'Utility', ableton: 'Utility', glyph: '⊕', color: 'var(--bone-2)',
  blurb: 'Gain, stereo width (0 = mono, 200% = extra wide), bass mono below a crossover, phase flips and mute.',
  params: [
    { id: 'gain', label: 'Gain', min: -36, max: 24, def: 0, fmt: db },
    { id: 'width', label: 'Width', min: 0, max: 2, def: 1, fmt: pct },
    { id: 'bassMono', label: 'Bass mono', kind: 'toggle', def: false },
    { id: 'bassFreq', label: 'Below', min: 50, max: 500, def: 120, fmt: hz, curve: 'log' },
    { id: 'invertL', label: 'Ø Left', kind: 'toggle', def: false },
    { id: 'invertR', label: 'Ø Right', kind: 'toggle', def: false },
    { id: 'mute', label: 'Mute', kind: 'toggle', def: false },
  ],
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
    const mL = ctx.createGain(), mR = ctx.createGain(), sL = ctx.createGain(), sR = ctx.createGain(), mid = ctx.createGain(), side = ctx.createGain(), sideW = ctx.createGain();
    const oL1 = ctx.createGain(), oL2 = ctx.createGain(), oR1 = ctx.createGain(), oR2 = ctx.createGain(), L = ctx.createGain(), R = ctx.createGain(), g = ctx.createGain();
    // The side signal takes one of two paths into the width gain: whole (bass mono off) or high-passed (bass mono on).
    const sideHp = ctx.createBiquadFilter(), sideAll = ctx.createGain(), sideHpG = ctx.createGain();
    sideHp.type = 'highpass'; sideHp.frequency.value = 120; sideHpG.gain.value = 0;
    input.connect(split); split.connect(mL, 0); split.connect(mR, 1); split.connect(sL, 0); split.connect(sR, 1);
    mL.gain.value = 0.5; mR.gain.value = 0.5; sL.gain.value = 0.5; sR.gain.value = -0.5;
    mL.connect(mid); mR.connect(mid); sL.connect(side); sR.connect(side);
    side.connect(sideAll); sideAll.connect(sideW); side.connect(sideHp); sideHp.connect(sideHpG); sideHpG.connect(sideW);
    mid.connect(oL1); sideW.connect(oL2); mid.connect(oR1); sideW.connect(oR2);
    oL2.gain.value = 1; oR2.gain.value = -1;
    oL1.connect(L); oL2.connect(L); oR1.connect(R); oR2.connect(R);
    L.connect(merge, 0, 0); R.connect(merge, 0, 1); merge.connect(g); g.connect(output);
    return paramize(this, {
      input, output,
      apply(id, v, all) {
        if (id === 'gain' || id === 'mute') g.gain.value = all.mute ? 0 : dbToGain(all.gain);
        if (id === 'width') sideW.gain.value = v;
        if (id === 'bassMono' || id === 'bassFreq') { sideAll.gain.value = all.bassMono ? 0 : 1; sideHpG.gain.value = all.bassMono ? 1 : 0; sideHp.frequency.value = all.bassFreq; }
        if (id === 'invertL') L.gain.value = v ? -1 : 1; if (id === 'invertR') R.gain.value = v ? -1 : 1;
      },
      dispose() { input.disconnect(); output.disconnect(); },
    });
  },
});

register({
  id: 'limiter', name: 'Limiter', ableton: 'Limiter', glyph: '▔', color: 'var(--bad)',
  blurb: 'A look-ahead brickwall limiter: input gain, ceiling, release, and a gain-reduction readout. Last device on the master.',
  params: [
    { id: 'gain', label: 'Gain', min: -12, max: 24, def: 0, fmt: db },
    { id: 'ceiling', label: 'Ceiling', min: -24, max: 0, def: -0.3, fmt: db },
    { id: 'release', label: 'Release', min: 1, max: 1000, def: 120, fmt: ms, curve: 'log' },
    { id: 'lookahead', label: 'Look', min: 0.5, max: 10, def: 3, fmt: ms },
  ],
  worklet: true,
  create(ctx) {
    const node = new AudioWorkletNode(ctx, 'k-limiter', { outputChannelCount: [2] });
    let gr = 0; node.port.onmessage = (e) => { gr = e.data.gr; };
    const P = (n) => node.parameters.get(n);
    return paramize(this, { input: node, output: node, meter: () => ({ gr }), apply(id, v) { P(id).value = v; }, dispose() { node.disconnect(); } });
  },
});

register({
  id: 'gate', name: 'Gate', ableton: 'Gate', glyph: '▯', color: 'var(--ok)',
  blurb: 'Threshold with a return (hysteresis), attack, hold and release, a floor and a flip switch (duck instead of gate).',
  params: [
    { id: 'threshold', label: 'Thresh', min: -70, max: 0, def: -30, fmt: db },
    { id: 'return', label: 'Return', min: 0, max: 24, def: 6, fmt: db },
    { id: 'attack', label: 'Attack', min: 0.1, max: 100, def: 1, fmt: ms, curve: 'log' },
    { id: 'hold', label: 'Hold', min: 0, max: 1000, def: 30, fmt: ms },
    { id: 'release', label: 'Release', min: 1, max: 3000, def: 100, fmt: ms, curve: 'log' },
    { id: 'floor', label: 'Floor', min: -70, max: 0, def: -70, fmt: db },
    { id: 'flip', label: 'Flip', kind: 'toggle', def: false },
  ],
  worklet: true,
  create(ctx) {
    const node = new AudioWorkletNode(ctx, 'k-gate', { outputChannelCount: [2] });
    let st = { open: false, g: 0 }; node.port.onmessage = (e) => { st = e.data; };
    const P = (n) => node.parameters.get(n);
    return paramize(this, { input: node, output: node, meter: () => st, apply(id, v) { P(id).value = id === 'flip' ? (v ? 1 : 0) : v; }, dispose() { node.disconnect(); } });
  },
});

register({
  id: 'autopan', name: 'Auto Pan', ableton: 'Auto Pan', glyph: '⇄', color: 'var(--cyan)',
  blurb: 'An LFO on the left and right levels: pan at 180° phase, tremolo at 0°, or a beat-synced trance gate with the square shape.',
  params: [
    { id: 'amount', label: 'Amount', min: 0, max: 1, def: 0.6, fmt: pct },
    { id: 'shape', label: 'Shape', kind: 'select', options: ['sine', 'triangle', 'sawtooth', 'square'], def: 'sine' },
    { id: 'sync', label: 'Sync', kind: 'select', options: ['free', ...SYNC], def: '1/8' },
    { id: 'rate', label: 'Rate', min: 0.05, max: 30, def: 2, fmt: (v) => `${v.toFixed(2)} Hz`, curve: 'log' },
    { id: 'phase', label: 'Phase', min: 0, max: 180, def: 180, fmt: (v) => `${Math.round(v)}°` },
  ],
  create(ctx, opts = {}) {
    const input = ctx.createGain(), output = ctx.createGain(), split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2), gL = ctx.createGain(), gR = ctx.createGain();
    input.connect(split); split.connect(gL, 0); split.connect(gR, 1); gL.connect(merge, 0, 0); gR.connect(merge, 0, 1); merge.connect(output);
    const A = lfo(ctx, { rate: 2 }), inv = ctx.createGain(), mixR = ctx.createGain(), mixRi = ctx.createGain();
    A.g.connect(gL.gain); A.g.connect(inv); inv.connect(mixRi); A.g.connect(mixR); mixR.connect(gR.gain); mixRi.connect(gR.gain);
    inv.gain.value = -1;
    const inst = paramize(this, {
      input, output,
      apply(id, v, all) {
        if (id === 'amount') { A.g.gain.value = v * 0.5; gL.gain.value = 1 - v * 0.5; gR.gain.value = 1 - v * 0.5; }
        if (id === 'shape') A.osc.type = v;
        if (id === 'rate' || id === 'sync') A.osc.frequency.value = all.sync === 'free' ? all.rate : 1 / syncSeconds(all.sync, opts.bpm ? opts.bpm() : 120);
        if (id === 'phase') { const p = v / 180; mixR.gain.value = 1 - p; mixRi.gain.value = p; }     // blend between in-phase (tremolo) and inverted (pan)
      },
      retime() { inst.set('sync', inst.values.sync); },
      dispose() { A.osc.stop(); input.disconnect(); output.disconnect(); },
    });
    return inst;
  },
});

register({
  id: 'redux', name: 'Redux', ableton: 'Redux', glyph: '▦', color: 'var(--warn)',
  blurb: 'Bit-depth and sample-rate reduction, hard or soft, with dry/wet. Lo-fi, crunch, aliasing on purpose.',
  params: [
    { id: 'bits', label: 'Bits', min: 1, max: 16, def: 8, fmt: (v) => `${v.toFixed(1)} bit` },
    { id: 'downsample', label: 'Down', min: 1, max: 100, def: 4, fmt: (v) => `${Math.round(v)}×`, curve: 'log' },
    { id: 'soft', label: 'Soft', kind: 'toggle', def: false },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 1, fmt: pct },
  ],
  worklet: true,
  create(ctx) {
    const node = new AudioWorkletNode(ctx, 'k-redux', { outputChannelCount: [2] });
    const P = (n) => node.parameters.get(n);
    return paramize(this, { input: node, output: node, apply(id, v) { P(id).value = id === 'soft' ? (v ? 1 : 0) : v; }, dispose() { node.disconnect(); } });
  },
});

register({
  id: 'chorus', name: 'Chorus-Ensemble', ableton: 'Chorus-Ensemble', glyph: '≈', color: 'var(--violet)',
  blurb: 'Two modulated delay lines, offset in phase, with rate, amount, feedback, width and dry/wet.',
  params: [
    { id: 'rate', label: 'Rate', min: 0.05, max: 10, def: 0.8, fmt: (v) => `${v.toFixed(2)} Hz`, curve: 'log' },
    { id: 'amount', label: 'Amount', min: 0, max: 1, def: 0.5, fmt: pct },
    { id: 'delay', label: 'Delay', min: 1, max: 30, def: 9, fmt: ms },
    { id: 'feedback', label: 'Feedback', min: -0.9, max: 0.9, def: 0.1, fmt: pct },
    { id: 'width', label: 'Width', min: 0, max: 1, def: 1, fmt: pct },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 0.5, fmt: pct },
  ],
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), d1 = ctx.createDelay(0.1), d2 = ctx.createDelay(0.1), fb1 = ctx.createGain(), fb2 = ctx.createGain(), merge = ctx.createChannelMerger(2), xf = crossfade(ctx);
    const mono = ctx.createGain(), w1 = ctx.createGain(), w2 = ctx.createGain(), c1 = ctx.createGain(), c2 = ctx.createGain();
    input.connect(xf.dry); xf.dry.connect(output);
    input.connect(d1); input.connect(d2); d1.connect(fb1); fb1.connect(d1); d2.connect(fb2); fb2.connect(d2);
    d1.connect(w1); d2.connect(w2); w1.connect(merge, 0, 0); w2.connect(merge, 0, 1); d1.connect(c1); d2.connect(c2); c1.connect(mono); c2.connect(mono);
    merge.connect(xf.wet); mono.connect(xf.wet); xf.wet.connect(output);
    const L1 = lfo(ctx, { rate: 0.8 }), L2 = lfo(ctx, { rate: 0.8 }); L2.osc.type = 'sine'; L1.g.connect(d1.delayTime); L2.g.connect(d2.delayTime);
    const inv = ctx.createGain(); inv.gain.value = -1; // second line moves the other way
    return paramize(this, {
      input, output,
      apply(id, v, all) {
        if (id === 'rate') { L1.osc.frequency.value = v; L2.osc.frequency.value = v * 1.07; }
        if (id === 'amount' || id === 'delay') { d1.delayTime.value = all.delay / 1000; d2.delayTime.value = all.delay / 1000 * 1.4; L1.g.gain.value = all.amount * all.delay / 1000 * 0.6; L2.g.gain.value = -all.amount * all.delay / 1000 * 0.5; }
        if (id === 'feedback') { fb1.gain.value = v; fb2.gain.value = v; }
        if (id === 'width') { w1.gain.value = v; w2.gain.value = v; c1.gain.value = (1 - v) * 0.5; c2.gain.value = (1 - v) * 0.5; }
        if (id === 'mix') xf.set(v);
      },
      dispose() { L1.osc.stop(); L2.osc.stop(); input.disconnect(); output.disconnect(); },
    });
  },
});

register({
  id: 'phaser', name: 'Phaser-Flanger', ableton: 'Phaser-Flanger', glyph: '◐', color: 'var(--magenta)',
  blurb: 'Phaser: six all-pass stages swept by an LFO. Flanger: a short modulated delay with feedback. One device, a mode switch.',
  params: [
    { id: 'mode', label: 'Mode', kind: 'select', options: ['phaser', 'flanger'], def: 'phaser' },
    { id: 'rate', label: 'Rate', min: 0.02, max: 10, def: 0.3, fmt: (v) => `${v.toFixed(2)} Hz`, curve: 'log' },
    { id: 'amount', label: 'Amount', min: 0, max: 1, def: 0.7, fmt: pct },
    { id: 'center', label: 'Centre', min: 100, max: 8000, def: 900, fmt: hz, curve: 'log' },
    { id: 'feedback', label: 'Feedback', min: 0, max: 0.9, def: 0.4, fmt: pct },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 0.5, fmt: pct },
  ],
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), xf = crossfade(ctx);
    input.connect(xf.dry); xf.dry.connect(output); xf.wet.connect(output);
    // phaser path
    const aps = Array.from({ length: 6 }, () => { const f = ctx.createBiquadFilter(); f.type = 'allpass'; f.Q.value = 0.6; return f; });
    const pIn = ctx.createGain(), pFb = ctx.createGain(), pOut = ctx.createGain();
    input.connect(pIn); pIn.connect(aps[0]); for (let i = 0; i < 5; i++) aps[i].connect(aps[i + 1]); aps[5].connect(pOut); aps[5].connect(pFb); pFb.connect(aps[0]); pOut.connect(xf.wet);
    // flanger path
    const fIn = ctx.createGain(), fd = ctx.createDelay(0.05), fFb = ctx.createGain(), fOut = ctx.createGain();
    input.connect(fIn); fIn.connect(fd); fd.connect(fFb); fFb.connect(fd); fd.connect(fOut); fOut.connect(xf.wet);
    const L = lfo(ctx, { rate: 0.3 }); for (const f of aps) L.g.connect(f.detune); const Lf = ctx.createGain(); L.g.connect(Lf); Lf.connect(fd.delayTime);
    return paramize(this, {
      input, output,
      apply(id, v, all) {
        if (id === 'mode') { const ph = v === 'phaser'; pIn.gain.value = ph ? 1 : 0; pOut.gain.value = ph ? 1 : 0; fIn.gain.value = ph ? 0 : 1; fOut.gain.value = ph ? 0 : 1; }
        if (id === 'rate') L.osc.frequency.value = v;
        if (id === 'amount' || id === 'center') { for (const f of aps) f.frequency.value = all.center; L.g.gain.value = all.amount * 2400; Lf.gain.value = (all.amount * 0.004) / 2400; fd.delayTime.value = 0.005; }
        if (id === 'feedback') { pFb.gain.value = v; fFb.gain.value = v; }
        if (id === 'mix') xf.set(v);
      },
      dispose() { L.osc.stop(); input.disconnect(); output.disconnect(); },
    });
  },
});

register({
  id: 'drumbuss', name: 'Drum Buss', ableton: 'Drum Buss', glyph: '◉', color: 'var(--ember)',
  blurb: 'Drive, crunch (mid-range grit), transient shaping, boom (a tuned sub resonance), damping and dry/wet. Glue for a drum group.',
  params: [
    { id: 'drive', label: 'Drive', min: 0, max: 1, def: 0.3, fmt: pct },
    { id: 'crunch', label: 'Crunch', min: 0, max: 1, def: 0.2, fmt: pct },
    { id: 'transients', label: 'Transients', min: -1, max: 1, def: 0.2, fmt: pct },
    { id: 'boomFreq', label: 'Boom Hz', min: 30, max: 120, def: 55, fmt: hz },
    { id: 'boom', label: 'Boom', min: 0, max: 1, def: 0.3, fmt: pct },
    { id: 'damp', label: 'Damp', min: 1000, max: 20000, def: 14000, fmt: hz, curve: 'log' },
    { id: 'output', label: 'Output', min: -24, max: 12, def: -2, fmt: db },
    { id: 'mix', label: 'Dry/Wet', min: 0, max: 1, def: 1, fmt: pct },
  ],
  worklet: true,
  create(ctx) {
    const input = ctx.createGain(), output = ctx.createGain(), xf = crossfade(ctx);
    const sat = new AudioWorkletNode(ctx, 'k-saturator', { outputChannelCount: [2] }), tr = new AudioWorkletNode(ctx, 'k-transients', { outputChannelCount: [2] });
    const crunchHp = ctx.createBiquadFilter(), crunchShape = ctx.createWaveShaper(), crunchG = ctx.createGain(), boom = ctx.createBiquadFilter(), boomG = ctx.createGain(), damp = ctx.createBiquadFilter(), og = ctx.createGain();
    crunchHp.type = 'highpass'; crunchHp.frequency.value = 1200; boom.type = 'peaking'; boom.Q.value = 6; damp.type = 'lowpass';
    const curve = new Float32Array(1024); for (let i = 0; i < 1024; i++) { const x = (i / 511.5) - 1; curve[i] = Math.tanh(x * 6); } crunchShape.curve = curve;
    input.connect(xf.dry); xf.dry.connect(output);
    input.connect(tr); tr.connect(sat); sat.connect(damp);
    sat.connect(crunchHp); crunchHp.connect(crunchShape); crunchShape.connect(crunchG); crunchG.connect(damp);
    sat.connect(boom); boom.connect(boomG); boomG.connect(damp);
    damp.connect(og); og.connect(xf.wet); xf.wet.connect(output);
    sat.parameters.get('curve').value = 0; sat.parameters.get('softclip').value = 1; sat.parameters.get('output').value = -1;
    return paramize(this, {
      input, output,
      apply(id, v) {
        if (id === 'drive') sat.parameters.get('drive').value = v * 24; if (id === 'crunch') crunchG.gain.value = v * 0.5; if (id === 'transients') tr.parameters.get('amount').value = v;
        if (id === 'boomFreq') boom.frequency.value = v; if (id === 'boom') { boom.gain.value = v * 18; boomG.gain.value = v * 0.6; }
        if (id === 'damp') damp.frequency.value = v; if (id === 'output') og.gain.value = dbToGain(v); if (id === 'mix') xf.set(v);
      },
      dispose() { input.disconnect(); output.disconnect(); sat.disconnect(); tr.disconnect(); },
    });
  },
});

/** Instantiate a device by id, loading the worklet first if it needs it. Resolves with the instance. */
export async function createDevice(id, opts = {}) {
  const def = DEVICES[id];
  if (!def) throw new Error('unknown device ' + id);
  const ctx = getCtx();
  if (def.worklet) { const ok = await loadWorklet(); if (!ok) throw new Error(`${def.name} needs AudioWorklet, which this browser does not offer`); }
  return def.create(ctx, opts);
}

/** The parameter sheet of every device, for the plugin port (and the Rack's export tab). */
export function deviceSpec() {
  return Object.values(DEVICES).map((d) => ({ id: d.id, name: d.name, after: d.ableton, worklet: !!d.worklet,
    params: d.params.map((p) => ({ id: p.id, label: p.label, kind: p.kind || 'float', min: p.min, max: p.max, default: p.def, options: p.options, curve: p.curve || 'linear' })) }));
}
