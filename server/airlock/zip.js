// A small, dependency-free ZIP reader: zip64 aware, streaming, CRC-checked.
// Reads bundles from airlock.py as well as plain Finder / 7-Zip / Explorer archives.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SIG_EOCD = 0x06054b50;
const SIG_Z64_LOC = 0x07064b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

export async function openZip(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 22 + 65535 + 20);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record found)');
    let total = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locPos = eocd - 20;
      if (locPos >= 0 && tail.readUInt32LE(locPos) === SIG_Z64_LOC) {
        const z64Pos = Number(tail.readBigUInt64LE(locPos + 8));
        const rec = Buffer.alloc(56);
        await fh.read(rec, 0, 56, z64Pos);
        if (rec.readUInt32LE(0) !== SIG_Z64_EOCD) throw new Error('Corrupt zip64 end record');
        total = Number(rec.readBigUInt64LE(32));
        cdSize = Number(rec.readBigUInt64LE(40));
        cdOffset = Number(rec.readBigUInt64LE(48));
      }
    }
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    let p = 0;
    for (let i = 0; i < total; i++) {
      if (cd.readUInt32LE(p) !== SIG_CEN) throw new Error('Corrupt central directory');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const n = cd.readUInt16LE(p + 28);
      const m = cd.readUInt16LE(p + 30);
      const k = cd.readUInt16LE(p + 32);
      let lho = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + n).toString('utf8');
      const extra = cd.subarray(p + 46 + n, p + 46 + n + m);
      let q = 0;
      while (q + 4 <= extra.length) {
        const id = extra.readUInt16LE(q);
        const len = extra.readUInt16LE(q + 2);
        if (id === 0x0001) {
          let r = q + 4;
          if (usize === 0xffffffff && r + 8 <= extra.length) { usize = Number(extra.readBigUInt64LE(r)); r += 8; }
          if (csize === 0xffffffff && r + 8 <= extra.length) { csize = Number(extra.readBigUInt64LE(r)); r += 8; }
          if (lho === 0xffffffff && r + 8 <= extra.length) { lho = Number(extra.readBigUInt64LE(r)); r += 8; }
        }
        q += 4 + len;
      }
      entries.push({ name, flags, method, crc, csize, usize, lho, isDir: name.endsWith('/') });
      p += 46 + n + m + k;
    }
    return { file, fh, size, entries, close: () => fh.close() };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

async function dataStart(zip, entry) {
  const hdr = Buffer.alloc(30);
  await zip.fh.read(hdr, 0, 30, entry.lho);
  if (hdr.readUInt32LE(0) !== SIG_LOC) throw new Error(`Corrupt local header for ${entry.name}`);
  return entry.lho + 30 + hdr.readUInt16LE(26) + hdr.readUInt16LE(28);
}

function tally(onBytes, state) {
  return new Transform({
    transform(chunk, _enc, cb) {
      state.crc = zlib.crc32(chunk, state.crc);
      state.bytes += chunk.length;
      if (onBytes) onBytes(chunk.length);
      cb(null, chunk);
    },
  });
}

function decoder(entry) {
  if (entry.method === 8) return zlib.createInflateRaw();
  if (entry.method === 0) return null;
  throw new Error(`Unsupported compression method ${entry.method} in ${entry.name}`);
}

export async function extractEntry(zip, entry, destPath, onBytes) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  if (entry.csize === 0 && entry.usize === 0) { await fsp.writeFile(destPath, ''); return; }
  const start = await dataStart(zip, entry);
  const state = { crc: 0, bytes: 0 };
  const src = fs.createReadStream(zip.file, { start, end: start + entry.csize - 1, highWaterMark: 1 << 20 });
  const out = fs.createWriteStream(destPath);
  const inflate = decoder(entry);
  if (inflate) await pipeline(src, inflate, tally(onBytes, state), out);
  else await pipeline(src, tally(onBytes, state), out);
  if (state.bytes !== entry.usize) throw new Error(`Size mismatch in ${entry.name}: expected ${entry.usize}, got ${state.bytes}`);
  if ((state.crc >>> 0) !== entry.crc) throw new Error(`CRC mismatch in ${entry.name} (archive damaged in transit?)`);
}

export async function readEntry(zip, entry) {
  if (entry.csize === 0 && entry.usize === 0) return Buffer.alloc(0);
  const start = await dataStart(zip, entry);
  const chunks = [];
  const state = { crc: 0, bytes: 0 };
  const src = fs.createReadStream(zip.file, { start, end: start + entry.csize - 1 });
  const sink = new Transform({ transform(c, _e, cb) { chunks.push(c); cb(); } });
  const inflate = decoder(entry);
  if (inflate) await pipeline(src, inflate, tally(null, state), sink);
  else await pipeline(src, tally(null, state), sink);
  return Buffer.concat(chunks);
}
