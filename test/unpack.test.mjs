// Round-trip test for the PC side: a bundle in airlock.py's exact layout (built here with tar's zip
// writer), unpacked, verified, re-rooted and audited. Also a plain Finder-style zip with junk in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runUnpack } from '../server/airlock/unpack.js';
import { hashFile, readLiveDoc, parseRefs, livePath } from '../server/airlock/als.js';
import { auditFolder } from '../server/airlock/audit.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(HERE, '.tmp', 'unpack');   // own sandbox: never wipe .tmp/pyout
const TAR = fs.existsSync('C:\\Windows\\System32\\tar.exe') ? 'C:\\Windows\\System32\\tar.exe' : 'tar';

const fileRef = (rel, abs, type = '3', pack = '') => `
<SampleRef>
  <FileRef>
    <RelativePathType Value="${type}" />
    <RelativePath Value="${rel}" />
    <Path Value="${abs}" />
    <Type Value="1" />
    <LivePackName Value="${pack}" />
    <LivePackId Value="" />
    <OriginalFileSize Value="0" />
    <OriginalCrc Value="0" />
  </FileRef>
</SampleRef>`;

function alsXml(macRoot) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_12120" SchemaChangeCount="3" Creator="Ableton Live 12.1" Revision="x">
  <LiveSet>
    <Tracks>
      <AudioTrack Id="1"><Name><EffectiveName Value="Kick &amp; Bass" /></Name><Freeze Value="true" />
        ${fileRef('Samples/Imported/kick.wav', `${macRoot}/Samples/Imported/kick.wav`)}
        ${fileRef('Samples/Imported/vox take 2.wav', `${macRoot}/Samples/Imported/vox take 2.wav`)}
        ${fileRef('Samples/Imported/lost.wav', '/Users/alex/Desktop/lost.wav')}
        <SourceContext><Value><BranchSourceContext Id="0"><OriginalFileRef>${fileRef('Drums/Kick/Kick-Pack.aif', '/Users/alex/Music/Ableton/Factory Packs/Drum Booth/Drums/Kick/Kick-Pack.aif', '6', 'Drum Booth')}</OriginalFileRef></BranchSourceContext></Value></SourceContext>
      </AudioTrack>
      <MidiTrack Id="2"><DeviceChain><Devices>
        <PingPongDelay Id="5"><LastPresetRef><Value><AbletonDefaultPresetRef Id="0">${fileRef('../../../../Users/pma/Library/Application Support/Ableton/Live 11 Core Library/Devices/Audio Effects/Ping Pong Delay', '/Users/pma/Library/Application Support/Ableton/Live 11 Core Library/Devices/Audio Effects/Ping Pong Delay', '1')}<DeviceId Name="PingPongDelay" /></AbletonDefaultPresetRef></Value></LastPresetRef></PingPongDelay>
        <Reverb Id="6"><LastPresetRef><Value><FilePresetRef Id="0">${fileRef('../../../Users/pma/Desktop', '/Users/pma/Desktop', '1')}</FilePresetRef></Value></LastPresetRef></Reverb>
        <PluginDevice Id="3"><PluginDesc><AuPluginInfo Id="0"><Name Value="ValhallaVintageVerb" /><Manufacturer Value="Valhalla DSP" /></AuPluginInfo></PluginDesc></PluginDevice>
        <PluginDevice Id="4"><PluginDesc><Vst3PluginInfo Id="0"><Preset><Name Value="" /></Preset><Name Value="Serum" /><Manufacturer Value="Xfer" /></Vst3PluginInfo></PluginDesc></PluginDevice>
      </Devices></DeviceChain></MidiTrack>
    </Tracks>
  </LiveSet>
</Ableton>`;
}

function mkProject(root, macRoot) {
  fs.mkdirSync(path.join(root, 'Samples', 'Imported'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Ableton Project Info'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Samples', 'Imported', 'kick.wav'), Buffer.alloc(3 * 1024 * 1024 + 17, 7));
  fs.writeFileSync(path.join(root, 'Samples', 'Imported', 'vox take 2.wav'), Buffer.from('RIFF....WAVEfmt vox'));
  fs.writeFileSync(path.join(root, 'Ableton Project Info', 'Project.cfg'), 'cfg');
  fs.writeFileSync(path.join(root, 'My Song.als'), zlib.gzipSync(Buffer.from(alsXml(macRoot))));
}

function cfg(dest) {
  return { airlock: { dest, inbox: path.join(TMP, 'inbox'), userLibrary: [], packs: [], core: [], searchRoots: [] } };
}

function fakeJob() {
  const logs = [];
  return { logs, log: (m) => logs.push(m), progress: () => {} };
}

function walk(dir, base = dir) {
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(full, base)); else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

test('airlock bundle: extract, verify, re-root, audit', async () => {
  const stage = path.join(TMP, 'stage');
  const proj = path.join(stage, 'My Song Project');
  mkProject(proj, '/Users/alex/Music/Ableton/My Song Project');
  const files = walk(stage).map((p) => ({ path: p, size: fs.statSync(path.join(stage, p)).size, hash: hashFile(path.join(stage, p)), kind: 'project-file' }));
  const manifest = {
    airlock: '0.1.0', kind: 'bundle', created: '2026-11-16T12:00:00', hash: 'blake2b', source: { host: 'old-macbook' },
    projects: [{ name: 'My Song Project', zip_root: 'My Song Project', source_root: '/Users/alex/Music/Ableton/My Song Project', missing: [{ rel: 'Samples/Imported/lost.wav', path: '/Users/alex/Desktop/lost.wav' }], warnings: [] }],
    files,
  };
  fs.writeFileSync(path.join(stage, 'airlock-manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(stage, 'airlock-report.txt'), 'report');
  const zip = path.join(TMP, 'bundle.airlock.zip');
  execFileSync(TAR, ['-a', '-cf', zip, '-C', stage, '.']);

  const dest = path.join(TMP, 'dest');
  const job = fakeJob();
  const r = await runUnpack(job, zip, cfg(dest));
  assert.equal(r.kind, 'bundle');
  assert.equal(r.verification.failed.length, 0, JSON.stringify(r.verification.failed));
  assert.equal(r.verification.ok, files.length);
  const out = path.join(dest, 'My Song Project');
  assert.ok(fs.existsSync(path.join(out, 'Samples', 'Imported', 'kick.wav')));
  assert.ok(fs.existsSync(path.join(out, '_airlock', 'pc-report.json')));
  assert.ok(fs.existsSync(path.join(out, '_airlock', 'originals', 'My Song.als')), 'original kept before re-rooting');

  const { text } = readLiveDoc(path.join(out, 'My Song.als'));
  const refs = parseRefs(text);
  const kick = refs.find((x) => x.rel === 'Samples/Imported/kick.wav');
  assert.equal(kick.path, livePath(path.join(out, 'Samples', 'Imported', 'kick.wav')), 're-rooted to the PC path');
  assert.ok(!kick.path.includes(String.fromCharCode(92)), 'Live on Windows wants forward slashes');
  assert.ok(fs.statSync(path.join(out, 'Ableton Project Info')).isDirectory(), 'project folder recognisable by Live');
  const lost = refs.find((x) => x.rel === 'Samples/Imported/lost.wav');
  assert.equal(lost.path, '/Users/alex/Desktop/lost.wav', 'missing refs untouched');
  assert.ok(refs.find((x) => x.context), 'provenance ref detected');

  const p = r.projects[0];
  assert.equal(p.missing.length, 1);
  assert.equal(p.references.context, 3, 'provenance + two last-preset refs ignored');
  assert.equal(p.references.internal, 2);
  assert.deepEqual(p.plugins.au, ['ValhallaVintageVerb — Valhalla DSP']);
  assert.deepEqual(p.plugins.vst3, ['Serum — Xfer']);
  assert.equal(p.plugins.frozen, 1);
  assert.equal(r.wanted.projects[0].missing[0].rel, 'Samples/Imported/lost.wav');
  assert.equal(r.wanted.projects[0].source_root, '/Users/alex/Music/Ableton/My Song Project');

  // second arrival of the same project must not overwrite
  const r2 = await runUnpack(fakeJob(), zip, cfg(dest));
  assert.ok(r2.projects[0].dir.includes('(airlock '), r2.projects[0].dir);
});

test('plain Finder-style zip with junk, loose files at the root', async () => {
  const stage = path.join(TMP, 'finder');
  mkProject(stage, '/Users/alex/Music/Ableton/Loose Project');
  fs.mkdirSync(path.join(stage, '__MACOSX', 'Samples'), { recursive: true });
  fs.writeFileSync(path.join(stage, '__MACOSX', 'Samples', '._kick.wav'), 'resource fork');
  fs.writeFileSync(path.join(stage, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(stage, 'Samples', '._vox.wav'), 'junk');
  const zip = path.join(TMP, 'Loose Project.zip');
  execFileSync(TAR, ['-a', '-cf', zip, '-C', stage, '.']);
  const dest = path.join(TMP, 'dest2');
  const r = await runUnpack(fakeJob(), zip, cfg(dest));
  assert.equal(r.kind, 'plain');
  const out = path.join(dest, 'Loose Project');
  const got = walk(out).filter((x) => !x.startsWith('_airlock'));
  assert.ok(got.includes('Samples/Imported/kick.wav'));
  assert.ok(!got.some((x) => x.includes('__MACOSX') || x.includes('._') || x.includes('.DS_Store')), got.join(','));
  assert.equal(r.projects[0].missing.length, 1);
});

test('rescue audit over a folder of projects (read-only)', () => {
  const folder = path.join(TMP, 'dest');
  const reports = auditFolder(folder, cfg(folder), { reroot: false });
  assert.ok(reports.length >= 2);
  for (const rep of reports) assert.equal(rep.missing.length, 1);
});
