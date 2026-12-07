// Cross-language round trip: bundles written by mac/airlock.py (run under Pyodide, see the README's
// testing note) are unpacked, verified, re-rooted and patched by the Node side.
// Skips when test/.tmp/pyout has no bundles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runUnpack } from '../server/airlock/unpack.js';
import { readLiveDoc, parseRefs, livePath } from '../server/airlock/als.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PYOUT = path.join(HERE, '.tmp', 'pyout');
const bundles = fs.existsSync(PYOUT) ? fs.readdirSync(PYOUT) : [];
const bundle = bundles.find((n) => n.startsWith('My Song Project.'));
const patch = bundles.find((n) => n.startsWith('airlock-patch.'));
const DEST = path.join(HERE, '.tmp', 'xdest');
const cfg = { airlock: { dest: DEST, inbox: PYOUT, userLibrary: [], packs: [], core: [], searchRoots: [] } };
const job = () => ({ log: () => {}, progress: () => {} });

test('python-made bundle → node unpack', { skip: !bundle && 'no pyout bundle' }, async () => {
  fs.rmSync(DEST, { recursive: true, force: true });
  const r = await runUnpack(job(), path.join(PYOUT, bundle), cfg);
  assert.equal(r.kind, 'bundle');
  assert.equal(r.manifest.hash, 'blake2b');
  assert.equal(r.verification.failed.length, 0, JSON.stringify(r.verification.failed));
  assert.equal(r.verification.ok, 11);
  const proj = path.join(DEST, 'My Song Project');
  const imported = fs.readdirSync(path.join(proj, 'Samples', 'Imported')).sort();
  // "CON" is a reserved name on Windows, ":" is illegal, and café arrives NFC-normalised
  assert.deepEqual(imported, ['Kick-Pack.aif', '_CON.wav', 'café.wav', 'elsewhere.wav', 'kick.wav', 'lib pad.wav', 'take- 3.aif', 'vox- take 2.wav'].sort());
  assert.ok(!imported.some((n) => n.startsWith('._') || n === '.DS_Store'), 'mac junk excluded by the packer');
  assert.ok(fs.existsSync(path.join(proj, 'Backup')), 'Backup folder travels');
  const { text } = readLiveDoc(path.join(proj, 'My Song.als'));
  const refs = parseRefs(text).filter((x) => !x.context && x.rel !== '../../..');   // home-folder ref: a folder, left alone
  const rels = refs.map((x) => x.rel).sort();
  assert.deepEqual(rels, ['Samples/Imported/Kick-Pack.aif', 'Samples/Imported/_CON.wav', 'Samples/Imported/café.wav', 'Samples/Imported/elsewhere.wav', 'Samples/Imported/kick.wav', 'Samples/Imported/lib pad.wav', 'Samples/Imported/lost.wav', 'Samples/Imported/take- 3.aif', 'Samples/Imported/vox- take 2.wav'].sort());
  for (const x of refs) {
    if (x.rel.endsWith('lost.wav')) { assert.equal(x.path, '/mac/Users/alex/Desktop/lost.wav'); continue; }
    assert.equal(x.relType, '3');
    assert.equal(x.path, livePath(path.join(proj, ...x.rel.split('/'))), 're-rooted to this PC');
    assert.ok(fs.existsSync(x.path));
  }
  const p = r.projects[0];
  assert.equal(p.missing.length, 1);
  assert.equal(p.references.internal, 8);
  assert.deepEqual(p.packs, ['Drum Booth']);
  assert.equal(p.plugins.au.length, 1);
  assert.equal(p.macMissing.length, 1, 'mac-side missing list carried in the manifest');
  assert.equal(r.wanted.projects[0].source_root, '/mac/Users/alex/Music/Ableton/My Song Project');
});

test('python-made patch → node applies it', { skip: !patch && 'no pyout patch' }, async () => {
  const r = await runUnpack(job(), path.join(PYOUT, patch), cfg);
  assert.equal(r.kind, 'patch');
  assert.equal(r.applied, 1);
  assert.equal(r.failed.length, 0, JSON.stringify(r.failed));
  const proj = path.join(DEST, 'My Song Project');
  assert.equal(fs.readFileSync(path.join(proj, 'Samples', 'Imported', 'lost.wav'), 'utf8'), 'found it');
  const { text } = readLiveDoc(path.join(proj, 'My Song.als'));
  const lost = parseRefs(text).find((x) => x.rel === 'Samples/Imported/lost.wav');
  assert.equal(lost.path, livePath(path.join(proj, 'Samples', 'Imported', 'lost.wav')));
  assert.equal(r.projects[0].missing.length, 0, 'nothing missing after the patch');
});
