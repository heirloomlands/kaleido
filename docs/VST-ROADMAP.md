# From web devices to plugins: the roadmap

Kaleido's Rack rebuilds Ableton's stock devices on Web Audio. This is how those become VST3 / AU / CLAP plugins,
Max for Live devices and a standalone app, without rewriting the parts that already work.

## What we have

| Device | After | DSP core today | Port cost |
| --- | --- | --- | --- |
| EQ Eight | EQ Eight | 2 × 8 bands × up to 4 biquads, matrix for Stereo / L-R / M-S (`lib/devices.js`, `createEq8`) | biquad coefficients are the RBJ cookbook: one afternoon in C++ |
| Compressor | Compressor | `DynamicsCompressorNode` (browser-owned) | needs its own envelope follower; the knee/ratio maths is standard |
| Auto Filter | Auto Filter | biquads + `OscillatorNode` LFO + a RAF envelope follower | LFO and envelope move into the audio thread; trivial |
| Saturator | Saturator | **worklet**, four curves, 2× oversampled shaper, soft clip (`worklets/kaleido-dsp.js`) | copy, retype, done |
| Echo | Echo | stereo `DelayNode`s, feedback matrix, loop filters, LFO modulation, beat sync | a circular buffer with interpolation |
| Reverb | Reverb | `ConvolverNode` with a generated noise IR | a Dattorro / FDN reverb would be the proper rebuild |
| Utility | Utility | gain matrix: width (M/S), bass mono, phase, mute | arithmetic |
| Limiter | Limiter | **worklet**, look-ahead peak limiter, GR readout | copy |
| Gate | Gate | **worklet**, hysteresis, attack / hold / release, flip | copy |
| Auto Pan | Auto Pan | LFO on L/R gains, phase blend | arithmetic |
| Redux | Redux | **worklet**, bit depth + downsample, soft mode | copy |
| Chorus-Ensemble | Chorus-Ensemble | two modulated delays, feedback, width | circular buffers |
| Phaser-Flanger | Phaser-Flanger | six all-pass biquads + LFO; short modulated delay + feedback | biquads + buffer |
| Drum Buss | Drum Buss | saturator + **transient worklet** + crunch shaper + boom peak + damp | copy + biquads |

Every device is `{ params, create() }`. `deviceSpec()` (Rack → Export tab) prints the whole parameter sheet as JSON:
id, label, kind, range, default, options, curve. That sheet is the contract the plugin reads its parameter layout
from, so UI, automation and presets stay in step across every host.

## The route

### 0. Finish in the browser first
The Rack is the test bench. Settle every parameter range and default by ear, write the presets, and keep the
parameter sheet stable. Everything after this step is translation, so the design decisions belong here.

### 1. Headless cores
Move the worklet processors into `web/dsp/*.js` as plain functions: `process(inL, inR, outL, outR, params, state)`.
The worklet becomes a thin wrapper. Add `node --test` tests that run each core on a WAV (`test/dsp.test.mjs`): a sine
through the saturator at known drive gives known harmonics, a step through the limiter never exceeds the ceiling, and
so on. These fixtures are the reference the C++ port is checked against.

Devices built from Web Audio nodes get the same treatment one by one: a biquad, a delay line with interpolation, an
LFO and an envelope follower are four small classes that cover EQ Eight, Auto Filter, Echo, Chorus, Phaser-Flanger,
Auto Pan and Utility. The compressor and reverb are rebuilt properly here (own envelope follower; FDN reverb).

### 2. One plugin, this UI
Pick the shell:

| Option | What it gives | Notes |
| --- | --- | --- |
| **JUCE 8 + WebBrowserComponent** | VST3, AU, AAX, CLAP (via clap-juce-extensions), standalone; the plugin UI *is* this HTML, talking to C++ over `juce::WebSliderRelay` etc. | The obvious first choice: the panels from the Rack render unchanged, parameters bind by id from the sheet. GPL or commercial licence. |
| **iPlug2 + WebView** | VST3, AU, CLAP, standalone, MIT-ish licence | Lighter than JUCE; web UI support is good; fewer batteries. |
| **Cmajor** | write the DSP once in the Cmajor language, export VST3/AU/CLAP and WebAssembly | Attractive because the *same* DSP would run back in the browser; the language is young. |
| **Elementary Audio** | JS DSP graph that runs natively inside a plugin host | Closest to "ship the JavaScript", but a different graph model from what is written here. |

Recommendation: JUCE 8 WebView. Port the DSP cores to C++ in `plugin/dsp/` (a header per device), validate each
against the JS reference with the step-1 fixtures (bit-close, within -90 dBFS), bind the web panel to
`AudioProcessorValueTreeState` by the ids in the sheet. Start with Saturator (smallest, fully worklet) to get the
build, signing and installer working; then Limiter, Gate, Redux; then the biquad family.

### 3. The Rack as a plugin
The chain itself becomes a plugin: a list of devices with order, bypass and presets, serialised as the same JSON the
Rack saves to localStorage today. Parameter automation lanes are generated from the sheet, with a stable id space
(`<device-instance>.<param>`), so a saved chain reloads with its automation intact.

### 4. Beyond VST
- **Max for Live**: each device's parameter sheet maps onto `live.dial` / `live.numbox` / `live.menu` objects; the DSP
  runs as a `gen~` patcher (the worklet cores translate to gen~ almost line for line) so it plays inside Live without
  a plugin install.
- **Standalone app**: the Kaleido server + a webview (Tauri or Electron) gives the whole suite as an installable app,
  with ASIO/CoreAudio I/O through the shell instead of the browser.
- **Hardware**: Web MIDI (already available in the browser) maps controller knobs to these knobs by learn; in the
  plugin, the host's MIDI learn covers it.
- **Shared DSP both ways**: once cores are in C++, compile them to WebAssembly for the worklet, so the browser and the
  plugin run byte-identical code. That is the point at which "the website" and "the plugin" are one product.

## Devices still to rebuild (in rough order of value)
Multiband Dynamics (three-band compressor/expander) · Glue Compressor (SSL-style bus compressor; a mode of
Compressor) · Overdrive · Erosion · Vinyl Distortion · Frequency Shifter · Resonators · Vocoder (needs a band-pass
bank, doable) · Corpus · Spectral Resonator / Spectral Time (FFT-based; the worker FFT in `lib/audio.js` is the seed)
· Hybrid Reverb (convolution + algorithmic) · Roar · Shifter · Beat Repeat (a slice buffer; pairs with the Decks)
