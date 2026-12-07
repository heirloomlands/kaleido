// Run mac/airlock.py under Pyodide (CPython in WebAssembly) against a synthetic Mac project, so the
// Mac-side script can be exercised on this PC. Needs the dev dependency: npm install. Then: npm run test:mac
import { loadPyodide } from 'pyodide';
import fs from 'node:fs';
import path from 'node:path';

import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = process.argv[2] || path.join(HERE, "..", "mac", "airlock.py");
const outDir = process.argv[3] || path.join(HERE, ".tmp", "pyout");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const py = await loadPyodide();
py.FS.mkdir('/out');
py.FS.mount(py.FS.filesystems.NODEFS, { root: outDir }, '/out');
py.FS.writeFile('/airlock.py', fs.readFileSync(scriptPath, 'utf8'));

const fixture = `
import os, gzip, unicodedata
HOME = "/mac/Users/alex"
os.environ["HOME"] = HOME
P = HOME + "/Music/Ableton/My Song Project"
def w(p, data=b"x"):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f: f.write(data)
def ref(rel, path, t="3", pack=""):
    return '''<SampleRef><FileRef>
      <RelativePathType Value="%s" /><RelativePath Value="%s" /><Path Value="%s" /><Type Value="1" />
      <LivePackName Value="%s" /><LivePackId Value="" /><OriginalFileSize Value="0" /><OriginalCrc Value="0" />
    </FileRef></SampleRef>''' % (t, rel.replace('"','&quot;'), path.replace('"','&quot;'), pack)
nfd = unicodedata.normalize("NFD", "café.wav")
w(P + "/Ableton Project Info/Project.cfg")
w(P + "/Samples/Imported/kick.wav", bytes(range(256)) * 20000)
w(P + "/Samples/Imported/vox: take 2.wav", b"vox")
w(P + "/Samples/Imported/" + nfd, b"cafe")
w(P + "/Samples/Imported/.DS_Store", b"junk")
w(P + "/Samples/Imported/._kick.wav", b"junk")
w(P + "/Backup/My Song [2025-01-01 120000].als", gzip.compress(b"<Ableton></Ableton>"))
w(HOME + "/Music/Ableton/User Library/Samples/lib pad.wav", b"pad")
w(HOME + "/Music/Ableton/Factory Packs/Drum Booth/Drums/Kick/Kick-Pack.aif", b"kickpack")
w(HOME + "/Music/Ableton/Other Project/Ableton Project Info/Project.cfg")
w(HOME + "/Music/Ableton/Other Project/Samples/Recorded/take: 3.aif", b"take3")
w(HOME + "/Desktop/elsewhere.wav", b"elsewhere")
w(HOME + "/Desktop/CON.wav", b"reserved name")
xml = '''<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12120" Creator="Ableton Live 12.1">
<LiveSet><Tracks><AudioTrack Id="1"><Freeze Value="true" />
%s %s %s %s %s %s %s %s %s
<SourceContext><Value><BranchSourceContext Id="0"><OriginalFileRef>%s</OriginalFileRef></BranchSourceContext></Value></SourceContext>
<PingPongDelay Id="5"><LastPresetRef><Value><AbletonDefaultPresetRef Id="0">%s<DeviceId Name="PingPongDelay" /></AbletonDefaultPresetRef></Value></LastPresetRef></PingPongDelay>
<Reverb Id="6"><LastPresetRef><Value><FilePresetRef Id="0">%s</FilePresetRef></Value></LastPresetRef></Reverb>
<HomeRef><FileRef><RelativePathType Value="3" /><RelativePath Value="../../.." /><Path Value="%s" /></FileRef></HomeRef>
<PluginDevice Id="3"><PluginDesc><AuPluginInfo Id="0"><Name Value="ValhallaVintageVerb" /><Manufacturer Value="Valhalla DSP" /></AuPluginInfo></PluginDesc></PluginDevice>
</AudioTrack></Tracks></LiveSet></Ableton>''' % (
    ref("Samples/Imported/kick.wav", P + "/Samples/Imported/kick.wav"),
    ref("Samples/Imported/vox: take 2.wav", P + "/Samples/Imported/vox: take 2.wav"),
    ref("Samples/Imported/" + nfd, P + "/Samples/Imported/" + nfd),
    ref("Samples/lib pad.wav", HOME + "/Music/Ableton/User Library/Samples/lib pad.wav", "5"),
    ref("Drums/Kick/Kick-Pack.aif", HOME + "/Music/Ableton/Factory Packs/Drum Booth/Drums/Kick/Kick-Pack.aif", "6", "Drum Booth"),
    ref("../Other Project/Samples/Recorded/take: 3.aif", HOME + "/Music/Ableton/Other Project/Samples/Recorded/take: 3.aif"),
    ref("", HOME + "/Desktop/elsewhere.wav", "1"),
    ref("", HOME + "/Desktop/CON.wav", "1"),
    ref("Samples/Imported/lost.wav", HOME + "/Desktop/lost.wav"),
    ref("Drums/Kick/Kick-Pack.aif", HOME + "/Music/Ableton/Factory Packs/Drum Booth/Drums/Kick/Kick-Pack.aif", "6", "Drum Booth"),
    ref("../../../Users/pma/Library/Application Support/Ableton/Live 11 Core Library/Devices/Audio Effects/Ping Pong Delay", "/Users/pma/Library/Application Support/Ableton/Live 11 Core Library/Devices/Audio Effects/Ping Pong Delay", "1"),
    ref("../../../Users/pma/Desktop", "/Users/pma/Desktop", "1"),
    HOME,
)
w(P + "/My Song.als", gzip.compress(xml.encode("utf-8")))
import socket; socket.gethostname = lambda: "test-macbook"
print("fixture ready")
`;
py.runPython(fixture);

function run(argv) {
  console.log('\n$ python3 airlock.py ' + argv.join(' '));
  const code = `
import sys, io, runpy
sys.argv = ["airlock.py"] + ${JSON.stringify(argv)}
rc = 0
try:
    runpy.run_path("/airlock.py", run_name="__main__")
except SystemExit as e:
    rc = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    if not isinstance(e.code, int) and e.code is not None: print(e.code)
rc
`;
  const rc = py.runPython(code);
  console.log(`[exit ${rc}]`);
  return rc;
}

const P = '/mac/Users/alex/Music/Ableton/My Song Project';
const rc1 = run(['audit', P]);
const rc2 = run(['pack', P, '--out', '/out']);                     // must refuse: lost.wav missing
const rc3 = run(['pack', P, '--out', '/out', '--allow-missing']);
// Now "find" the lost file on the Mac and build a patch from the PC's wanted list.
py.runPython(`
import os, json
os.makedirs("/mac/Users/alex/Old Drive/stems", exist_ok=True)
open("/mac/Users/alex/Old Drive/stems/lost.wav", "wb").write(b"found it")
json.dump({"projects": [{"name": "My Song Project", "source_root": "${P}", "missing": [{"rel": "Samples/Imported/lost.wav", "path": "/mac/Users/alex/Desktop/lost.wav", "size": 8}]}]}, open("/out/wanted.json", "w"))
`);
const rc4 = run(['fetch', '/out/wanted.json', '--out', '/out', '--search', '/mac/Users/alex/Old Drive']);
// An interrupted pack leaves a truncated zip: send must refuse it before uploading anything.
py.runPython(`
import glob
src = sorted(glob.glob("/out/My Song Project.*.airlock.zip"))[0]
data = open(src, "rb").read()
open("/tmp/cut.airlock.zip", "wb").write(data[: len(data) // 2])
`);
const rc5 = run(['send', '/tmp/cut.airlock.zip', '--send', 'http://127.0.0.1:9', '--code', 'X']);
if (rc5 === 0) { console.error('send accepted a truncated zip'); process.exit(1); }
console.log('\nexit codes', { audit: rc1, packRefused: rc2, pack: rc3, fetch: rc4, sendTruncated: rc5 });
console.log('out:', fs.readdirSync(outDir));
