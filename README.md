# Kaleido — a personal music-production suite

*Working title. Rename it in `data/config.json` (`suiteName`) and `package.json` whenever the real name lands.*

A local web app (Node; one dependency, the Anthropic SDK, loaded only by Saber Cut) that collects the tools built
to kill bottlenecks in the production process, and a few that are just fun. The menu pops out from the orb on the left edge (press **M**). No pill buttons.

```
npm install && npm start   # http://localhost:4848
npm test             # round-trip tests for the PC side of Airlock (+ cross-language ones if test/.tmp/pyout exists)
npm install && npm run test:mac   # runs the Mac script itself under Pyodide (CPython in WebAssembly), then the cross-language tests
```

Requires Node 22+ on the PC. The first run creates `data/config.json` with a random pairing code and
sensible folders (`~/Music/Ableton/Airlock Inbox`, `~/Music/Ableton/Projects`) — change them on the
Settings page.

## Tool 01 · Airlock — Ableton Live projects, Mac → PC, nothing left behind

### The problem it solves

"Collect All and Save" + Finder zip lost samples last time. Six reasons, all handled:

| What went wrong | What Airlock does |
| --- | --- |
| Collect All and Save skips Factory Packs / User Library unless ticked, and never copies files Live had already lost | Resolves every `<FileRef>` itself (project, Packs, User Library, Core Library, extra `--search` folders) and bundles every external file into `Samples/Imported` |
| Already-missing samples are silently skipped | Refuses to pack until they are found (or you pass `--allow-missing` knowingly) |
| Finder zips add `__MACOSX` / `._*`, and Mac names (`:`, trailing dots, NFD unicode) are illegal on Windows, so files get dropped or renamed and references break | Zips with Python, makes every name Windows-safe + NFC, rewrites the references inside *copies* of the Live documents to match |
| Audio Units do not exist on Windows | The audit lists every AU so you can Freeze + Flatten first; VST/VST3 names listed so you can check they are installed on the PC |
| Absolute paths still point at the Mac | After unpacking, every absolute path is re-rooted to the PC location (originals kept in `_airlock/originals/`) |
| Nothing verified anything | A manifest with a blake2b hash for every file is checked on arrival; the report says exactly what is and isn't there |

### Workflow

**On the Mac (Terminal, same Wi-Fi as the PC; `python3` comes with Xcode Command Line Tools):**

```bash
curl -o ~/airlock.py http://<PC-IP>:4848/airlock.py
python3 ~/airlock.py audit ~/Music/Ableton/"My Song Project"          # dry run, changes nothing
python3 ~/airlock.py pack  ~/Music/Ableton/"My Song Project" --send http://<PC-IP>:4848 --code <CODE>
```

The Airlock page in the suite shows the PC's address, the pairing code and these exact commands with
copy buttons. `pack` accepts several project folders, or one folder that contains many projects.

Flags: `--skip-packs` (leave out Factory Pack / Core Library files you have on the PC), `--no-backups`,
`--store` (no compression, fastest), `--fast` (cheaper hashes), `--search DIR` (extra places to look
for lost files), `--out DIR` (where the zip is written; default Desktop). Without `--send`, move the
zip to the PC any way you like and drop it on the Airlock page or into the inbox folder.

**On the PC:** the bundle lands in the inbox, unpacks itself, verifies every hash, re-roots paths,
audits, and shows a report per project (files verified, references resolved, missing list, packs,
plugins). `_airlock/pc-report.json` and `mac-report.txt` are written into each project folder.
Existing project folders are never overwritten — a second arrival gets a timestamped name.

**Rescue (projects that came over broken before):** Airlock → Rescue → scan the folder. It lists what
is missing in each project and offers `wanted.json`. On the Mac:

```bash
python3 ~/airlock.py fetch ~/Downloads/wanted.json --search ~/Music --send http://<PC-IP>:4848 --code <CODE>
```

That finds those files (by original path, then by name + size), sends a patch, and the suite drops
them into `Samples/Imported` and re-points the references.

### Notes
- Windows Firewall asks once to allow Node on private networks — say yes, or the Mac can't reach the PC.
- Live documents are gzipped XML; only `<FileRef>` blocks are touched, by text replacement, so the rest
  of the file is byte-identical. Max for Live `.amxd` files referenced by the set travel too.
- `Backup/` folders travel but are not parsed (old versions).
- Transfers resume: if the Wi-Fi drops mid-send, run the same `send` again.
- Live on Windows only reads absolute paths written with forward slashes (`C:/Users/...`), so re-rooting
  writes them that way. It also needs an `Ableton Project Info` folder to honour project-relative paths;
  re-rooting creates one when a Mac project lacked it. Running Rescue with re-rooting on repairs older arrivals.

## Tool 02 · Equalizer

EQ Eight rebuilt as a desk: eight bands dragged on the screen (low/high cut at 12/24/48 dB, shelves, bells,
notches), the spectrum before and after, a waterfall, Stereo / L-R / M-S modes (edit each side), adaptive Q, band
audition, A/B compare, gain match, presets (built in + yours), note names under the cursor. Sources: any track in the
library, a dropped file, the microphone, or another tab captured. The DSP is `web/lib/devices.js` (`createEq8`).

## Tool 03 · Decks

Two decks and a mixer. Each deck: overview + scrolling waveform with beats, bars and 16-beat phrases, jog wheel,
pitch fader (8/16/50 %, key lock), CUE / PLAY / SYNC, 8 hot cues (saved per track), loops (in/out, beat loops,
halve/double, loop roll, slip), beat jump, nudge, tap tempo, one FX slot in time with the track (Echo, Reverb,
Flanger, Wobble, Gate, Crush, Chorus). Mixer: gain / high / mid / low / filter, channel faders with meters, crossfader
with curve, master + limiter, a WAV recorder, Trip (a kaleidoscope drawn from the mix; press T). Tracks are analysed
on load: waveform, tempo and beat one, key (Camelot), loudness for auto-gain; the library marks mixable keys.
**Deck School** teaches it: a spotlight tour of every control, 14 lessons that only pass when the gear is really in
the state asked for, then endless challenges, quiz questions, tips, and a glossary.

## Tool 04 · Rack

The Ableton stock devices rebuilt on Web Audio (+ an AudioWorklet for the parts the browser has no node for):
EQ Eight, Compressor, Auto Filter, Saturator, Echo, Reverb, Utility, Limiter, Gate, Auto Pan, Redux, Chorus-Ensemble,
Phaser-Flanger, Drum Buss. Chain them in any order on any source, save racks, export the parameter sheet.
The plugin plan is in [docs/VST-ROADMAP.md](docs/VST-ROADMAP.md).

## Tool 05 · Saber Cut

Blaster fire for lightsaber videos, built through [ArtCraft EffectCraft](https://github.com/storytold/effectcraft)
(free, open source, installed separately; the suite finds `effectcraft-cli` on its own).

1. Pick a video (Videos folders, or drop one in).
2. **Scan the sound**: a worker runs an STFT, builds an onset curve from the 2-8 kHz flux and scores each peak on a
   blaster's three traits (sharp attack, brightness, falling pitch). **Scan the picture** adds flashes.
3. **Aim**: click A (from), B (lands), C (bounce, for deflects) on the frame; a live overlay previews every bolt as
   the video plays.
4. **Claude** gets one frame per cue and the sheet and returns a plan as strict JSON (keep/drop, aim at the blade,
   deflect, colour, flight time, a note). API key on the Connect tab, or `ANTHROPIC_API_KEY`, or `ant auth login`.
5. **Build**: the sheet becomes EffectCraft commands (Beam + Glow on Add-blend solids, keyframed; sparks on hits and
   deflects), run in one go through `effectcraft-cli`, saved as `.ecproj`, with a preview frame rendered.
6. **Render** (H.264 / ProRes / WebM / HEVC) with progress, **open in EffectCraft** (control channel on, so the page
   can keep driving the open app), or hand the project to Claude Code through EffectCraft's MCP server.

Server side: `server/saber/effectcraft.js` (CLI bridge, project builder, control channel), `server/saber/claude.js`
(the planner, Anthropic SDK, structured output), `server/saber/routes.js`.

## Layout

```
server/            Node server (static files + JSON API + SSE job progress)
server/library.js  the audio library: scan + Range streaming
server/saber/      EffectCraft bridge, Claude planner, Saber Cut API
server/airlock/    zip reader (zip64, streaming, CRC), Live document parser, unpack/verify/re-root, audit
mac/airlock.py     the Mac-side packer — single file, Python 3.7+, standard library only
web/               the UI: no build step, ES modules, hash router, side-pop menu
web/lib/audio.js   AudioContext, library, decoding, tempo/key analysis, knobs, meters
web/lib/devices.js the device catalogue (EQ Eight and the Ableton-style effects)
web/lib/school.js  Deck School · web/lib/trip.js  Trip visuals
web/worklets/      AudioWorklet DSP (saturator, redux, limiter, gate, transients, recorder)
web/workers/       the blaster-fire detector
docs/              the VST roadmap
test/              node --test
data/              config.json (ignored by git)
```
