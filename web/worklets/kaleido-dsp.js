// Kaleido DSP, as AudioWorklet processors. These are the parts of the Ableton-style devices that Web Audio has no
// built-in node for. Each one is plain sample-by-sample code with no dependencies, which is exactly what a later port
// to C++ (JUCE / CLAP) needs: see docs/VST-ROADMAP.md.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---- Saturator: drive → waveshaper (four curves) → soft clip → dry/wet, with a simple 2× oversample on the shaper.
class Saturator extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'drive', defaultValue: 0, minValue: -36, maxValue: 36 },      // dB
      { name: 'curve', defaultValue: 0, minValue: 0, maxValue: 3 },         // 0 analog clip, 1 soft sine, 2 digital clip, 3 sinoid fold
      { name: 'softclip', defaultValue: 1, minValue: 0, maxValue: 1 },
      { name: 'output', defaultValue: 0, minValue: -36, maxValue: 36 },     // dB
      { name: 'dry', defaultValue: 0, minValue: 0, maxValue: 1 },           // 1 = all dry
      { name: 'color', defaultValue: 0, minValue: 0, maxValue: 1 },         // a touch of pre-emphasis around 3 kHz
    ];
  }
  constructor() { super(); this.z = [0, 0]; this.last = [0, 0]; }
  shape(x, curve) {
    switch (curve) {
      case 1: return Math.sin(clamp(x, -1.5708, 1.5708));                                  // soft sine
      case 2: return clamp(x, -1, 1);                                                      // digital clip
      case 3: return Math.sin(x * 1.5708);                                                 // sinoid fold (wraps when driven)
      default: { const a = Math.abs(x); return Math.sign(x) * (a < 1 / 3 ? 2 * a : a < 2 / 3 ? (3 - (2 - 3 * a) ** 2) / 3 : 1); } // analog clip (Schetzen)
    }
  }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || !inp.length) return true;
    const drive = Math.pow(10, p.drive[0] / 20), og = Math.pow(10, p.output[0] / 20), curve = Math.round(p.curve[0]), soft = p.softclip[0] > 0.5, dry = p.dry[0], color = p.color[0];
    for (let c = 0; c < out.length; c++) {
      const i = inp[Math.min(c, inp.length - 1)], o = out[c];
      for (let n = 0; n < o.length; n++) {
        let x = i[n];
        if (color > 0) { const hp = x - this.z[c]; this.z[c] += hp * 0.12; x = x + hp * color * 1.6; }      // brighten what goes into the shaper
        let y = x * drive;
        // 2× oversampled shaping: shape the midpoint between the last and this sample as well, average.
        const mid = (this.last[c] * drive + y) * 0.5;
        let s = (this.shape(y, curve) + this.shape(mid, curve)) * 0.5;
        this.last[c] = x;
        if (soft) s = Math.tanh(s * 1.15) / Math.tanh(1.15);
        o[n] = (s * (1 - dry) + x * dry) * og;
      }
    }
    return true;
  }
}

// ---- Redux: bit depth + sample-rate reduction (hard or soft), the Ableton Redux idea.
class Redux extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'bits', defaultValue: 16, minValue: 1, maxValue: 16 },
      { name: 'downsample', defaultValue: 1, minValue: 1, maxValue: 200 },
      { name: 'soft', defaultValue: 0, minValue: 0, maxValue: 1 },
      { name: 'mix', defaultValue: 1, minValue: 0, maxValue: 1 },
    ];
  }
  constructor() { super(); this.hold = [0, 0]; this.count = [0, 0]; this.lp = [0, 0]; }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0]; if (!inp || !inp.length) return true;
    const steps = Math.pow(2, p.bits[0]) / 2, ds = Math.max(1, Math.round(p.downsample[0])), soft = p.soft[0] > 0.5, mix = p.mix[0];
    for (let c = 0; c < out.length; c++) {
      const i = inp[Math.min(c, inp.length - 1)], o = out[c];
      for (let n = 0; n < o.length; n++) {
        if (this.count[c] <= 0) { this.hold[c] = Math.round(i[n] * steps) / steps; this.count[c] = ds; }
        this.count[c]--;
        let y = this.hold[c];
        if (soft) { this.lp[c] += (y - this.lp[c]) * Math.min(1, 2 / ds); y = this.lp[c]; }
        o[n] = y * mix + i[n] * (1 - mix);
      }
    }
    return true;
  }
}

// ---- Limiter: a look-ahead peak limiter (brickwall) with a release and a gain-reduction readout.
class Limiter extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'ceiling', defaultValue: -0.3, minValue: -24, maxValue: 0 },   // dB
      { name: 'gain', defaultValue: 0, minValue: -12, maxValue: 24 },        // input gain dB
      { name: 'release', defaultValue: 120, minValue: 1, maxValue: 1000 },   // ms
      { name: 'lookahead', defaultValue: 3, minValue: 0.5, maxValue: 10 },   // ms
    ];
  }
  constructor() {
    super();
    this.size = Math.ceil(sampleRate * 0.011); this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.w = 0; this.env = 1; this.gr = 0; this.tick = 0;
  }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0]; if (!inp || !inp.length) return true;
    const ceil = Math.pow(10, p.ceiling[0] / 20), g = Math.pow(10, p.gain[0] / 20);
    const la = Math.max(1, Math.min(this.size - 1, Math.round(sampleRate * p.lookahead[0] / 1000)));
    const rel = Math.exp(-1 / (sampleRate * p.release[0] / 1000));
    const N = out[0].length, ch = out.length;
    let minG = 1;
    for (let n = 0; n < N; n++) {
      // peak over the look-ahead window of the incoming (gained) signal
      let pk = 0;
      for (let c = 0; c < ch; c++) { const v = Math.abs(inp[Math.min(c, inp.length - 1)][n] * g); if (v > pk) pk = v; }
      const want = pk > ceil ? ceil / pk : 1;
      if (want < this.env) this.env = want; else this.env = want + (this.env - want) * rel;   // instant attack, exponential release
      const r = (this.w - la + this.size) % this.size;
      for (let c = 0; c < ch; c++) {
        const b = this.buf[c];
        b[this.w] = inp[Math.min(c, inp.length - 1)][n] * g;
        out[c][n] = clamp(b[r] * this.env, -ceil, ceil);
      }
      this.w = (this.w + 1) % this.size;
      if (this.env < minG) minG = this.env;
    }
    this.gr = 20 * Math.log10(Math.max(1e-6, minG));
    if (++this.tick % 4 === 0) this.port.postMessage({ gr: this.gr });
    return true;
  }
}

// ---- Gate: threshold / return (hysteresis) / attack / hold / release, with flip (duck) and a sidechain-free design.
class Gate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'threshold', defaultValue: -30, minValue: -70, maxValue: 0 },
      { name: 'return', defaultValue: 6, minValue: 0, maxValue: 24 },       // dB below threshold where it closes again
      { name: 'attack', defaultValue: 1, minValue: 0.1, maxValue: 100 },     // ms
      { name: 'hold', defaultValue: 30, minValue: 0, maxValue: 1000 },      // ms
      { name: 'release', defaultValue: 100, minValue: 1, maxValue: 3000 },  // ms
      { name: 'floor', defaultValue: -70, minValue: -70, maxValue: 0 },     // closed gain dB
      { name: 'flip', defaultValue: 0, minValue: 0, maxValue: 1 },
    ];
  }
  constructor() { super(); this.env = 0; this.g = 0; this.open = false; this.holdLeft = 0; this.tick = 0; }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0]; if (!inp || !inp.length) return true;
    const thr = Math.pow(10, p.threshold[0] / 20), ret = thr * Math.pow(10, -p.return[0] / 20), floor = Math.pow(10, p.floor[0] / 20), flip = p.flip[0] > 0.5;
    const att = Math.exp(-1 / (sampleRate * p.attack[0] / 1000)), rel = Math.exp(-1 / (sampleRate * p.release[0] / 1000)), hold = sampleRate * p.hold[0] / 1000;
    const envC = Math.exp(-1 / (sampleRate * 0.002));
    const N = out[0].length;
    for (let n = 0; n < N; n++) {
      let pk = 0; for (let c = 0; c < inp.length; c++) { const v = Math.abs(inp[c][n]); if (v > pk) pk = v; }
      this.env = pk > this.env ? pk : pk + (this.env - pk) * envC;
      if (!this.open && this.env > thr) { this.open = true; this.holdLeft = hold; }
      else if (this.open && this.env < ret) { if (this.holdLeft > 0) this.holdLeft--; else this.open = false; }
      else if (this.open) this.holdLeft = hold;
      let target = this.open ? 1 : floor; if (flip) target = this.open ? floor : 1;
      this.g = target > this.g ? target + (this.g - target) * att : target + (this.g - target) * rel;
      for (let c = 0; c < out.length; c++) out[c][n] = inp[Math.min(c, inp.length - 1)][n] * this.g;
    }
    if (++this.tick % 6 === 0) this.port.postMessage({ open: this.open, g: this.g });
    return true;
  }
}

// ---- Recorder: ships interleaved Float32 chunks to the page (the Decks' "Record the mix").
class Recorder extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.port.onmessage = (e) => { this.on = !!e.data.on; }; }
  process(inputs) {
    const inp = inputs[0]; if (!this.on || !inp || !inp.length) return true;
    const ch = Math.min(2, inp.length), N = inp[0].length, out = new Float32Array(N * 2);
    for (let n = 0; n < N; n++) { out[n * 2] = inp[0][n]; out[n * 2 + 1] = inp[ch - 1][n]; }
    this.port.postMessage(out, [out.buffer]);
    return true;
  }
}

// ---- Transient shaper for Drum Buss: boosts or softens attacks (difference of a fast and a slow envelope).
class Transients extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: 'amount', defaultValue: 0, minValue: -1, maxValue: 1 }]; }
  constructor() { super(); this.fast = 0; this.slow = 0; }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0]; if (!inp || !inp.length) return true;
    const a = p.amount[0], fC = Math.exp(-1 / (sampleRate * 0.0015)), sC = Math.exp(-1 / (sampleRate * 0.03));
    for (let n = 0; n < out[0].length; n++) {
      let pk = 0; for (let c = 0; c < inp.length; c++) { const v = Math.abs(inp[c][n]); if (v > pk) pk = v; }
      this.fast = pk > this.fast ? pk : pk + (this.fast - pk) * fC;
      this.slow = pk > this.slow ? pk + (this.slow - pk) * 0.3 : pk + (this.slow - pk) * sC;
      const diff = clamp((this.fast - this.slow) * 6, 0, 1);         // 1 while an attack is happening
      const g = 1 + a * diff * 2.2;
      for (let c = 0; c < out.length; c++) out[c][n] = inp[Math.min(c, inp.length - 1)][n] * g;
    }
    return true;
  }
}

registerProcessor('k-saturator', Saturator);
registerProcessor('k-redux', Redux);
registerProcessor('k-limiter', Limiter);
registerProcessor('k-gate', Gate);
registerProcessor('k-recorder', Recorder);
registerProcessor('k-transients', Transients);
