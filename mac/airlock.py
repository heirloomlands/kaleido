#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AIRLOCK  —  pack Ableton Live projects on a Mac so that nothing goes missing on the PC.

Why this exists
---------------
"Collect All and Save" only copies what its checkboxes allow (Factory Packs and
User Library are off by default), silently skips files Live already lost track
of, and leaves plugin/AU problems for you to discover later. Finder's zip adds
__MACOSX junk and resource forks, and Mac file names (":" , NFD unicode, trailing
dots) can be illegal on Windows, so entries get dropped or renamed on the way.

Airlock reads every Live document (.als / .alc / .adg / .adv) in the project,
resolves EVERY file reference itself, bundles everything that lives outside the
project folder into Samples/Imported, rewrites the references to point there,
makes every name Windows-safe, writes a manifest with a hash of every file, and
zips it with plain Python (no Finder junk). The PC side (the suite) verifies every
hash on arrival and re-roots the absolute paths for Windows.

Usage
-----
    python3 airlock.py audit  "<project folder>" [...]
    python3 airlock.py pack   "<project folder>" [...] [--out DIR] [--send http://PC-IP:4848 --code XXXXXX]
    python3 airlock.py fetch  wanted.json [--send ...]      # build a patch zip for files the PC reported missing
    python3 airlock.py send   bundle.zip --send http://PC-IP:4848 --code XXXXXX

Only the Python 3 standard library is used (3.7+). Nothing is modified in the
original project folders: rewritten documents live only inside the zip.
"""
from __future__ import print_function

import argparse
import datetime
import gzip
import hashlib
import io
import json
import os
import platform
import re
import socket
import struct
import sys
import time
import unicodedata
import zipfile
from xml.sax.saxutils import escape as _xml_escape, unescape as _xml_unescape

try:
    from urllib import request as urlrequest
    from urllib import error as urlerror
    from urllib import parse as urlparse
except ImportError:  # pragma: no cover
    urlrequest = None

VERSION = "0.2.1"
MANIFEST_NAME = "airlock-manifest.json"
REPORT_NAME = "airlock-report.txt"

LIVE_DOC_EXT = (".als", ".alc", ".adg", ".adv")
ALREADY_COMPRESSED = (".als", ".alc", ".adg", ".adv", ".mp3", ".m4a", ".aac", ".ogg", ".flac",
                      ".zip", ".png", ".jpg", ".jpeg", ".gif", ".mp4", ".mov", ".amxd")
SKIP_FILE_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini", ".localized", "Icon\r"}
WIN_RESERVED = {"CON", "PRN", "AUX", "NUL"} | {"COM%d" % i for i in range(1, 10)} | {"LPT%d" % i for i in range(1, 10)}
WIN_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
CHUNK = 4 * 1024 * 1024
UPLOAD_CHUNK = 16 * 1024 * 1024

FILEREF_RE = re.compile(r"<FileRef>(.*?)</FileRef>", re.S)
PLUGIN_RE = re.compile(r"<(AuPluginInfo|VstPluginInfo|Vst3PluginInfo)\b[^>]*>(.*?)</\1>", re.S)  # Live 12: <VstPluginInfo Id="0">
MX_RE = re.compile(r"<(MxDeviceAudioEffect|MxDeviceInstrument|MxDeviceMidiEffect)\b")
FREEZE_RE = re.compile(r"<Freeze Value=\"true\"")

# FileRefs that only record where something came from (browser provenance, the last preset loaded
# into a device). Live never needs them to play the set, and they often point at folders or at
# other people's machines (pack authors), so they must not count as missing.
CONTEXT_SCOPES = ("LastPresetRef", "SourceContext", "OriginalFileRef")
CONTEXT_PARENTS = {"OriginalFileRef", "AbletonDefaultPresetRef", "FilePresetRef", "PluginPresetRef"}
PARENT_RE = re.compile(r"<(\w+)(?:\s[^<>]*)?>\s*$")


def is_context_ref(text, start):
    before = text[max(0, start - 1500):start]
    m = PARENT_RE.search(before)
    if m and m.group(1) in CONTEXT_PARENTS:
        return True
    for tag in CONTEXT_SCOPES:
        if before.rfind("<%s>" % tag) > before.rfind("</%s>" % tag):
            return True
    return False


# ----------------------------------------------------------------------------- helpers

def human(n):
    n = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%.0f %s" if unit == "B" else "%.1f %s") % (n, unit)
        n /= 1024.0


def nfc(s):
    return unicodedata.normalize("NFC", s)


def attr(block, tag):
    m = re.search(r"<%s Value=\"(.*?)\"" % re.escape(tag), block)
    return _xml_unescape(m.group(1), {"&quot;": '"', "&apos;": "'"}) if m else None


def set_attr(block, tag, value):
    """Replace <Tag Value="..."/> inside a block. Returns (block, replaced?)."""
    pat = re.compile(r"(<%s Value=\")(.*?)(\")" % re.escape(tag))
    esc = _xml_escape(value, {'"': "&quot;"})
    if pat.search(block):
        return pat.sub(lambda m: m.group(1) + esc + m.group(3), block, count=1), True
    return block, False


def read_live_doc(path):
    """Live documents are gzipped XML. Returns (text, was_gzipped)."""
    with open(path, "rb") as f:
        head = f.read(2)
        f.seek(0)
        data = f.read()
    if head == b"\x1f\x8b":
        return gzip.decompress(data).decode("utf-8", "replace"), True
    return data.decode("utf-8", "replace"), False


def write_live_doc_bytes(text, gzipped=True):
    raw = text.encode("utf-8")
    if not gzipped:
        return raw
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as g:
        g.write(raw)
    return buf.getvalue()


def hash_file(path, fast=False):
    h = hashlib.blake2b()
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        if fast:
            h.update(struct.pack("<Q", size))
            h.update(f.read(1024 * 1024))
            if size > 2 * 1024 * 1024:
                f.seek(size - 1024 * 1024)
                h.update(f.read(1024 * 1024))
            elif size > 1024 * 1024:
                h.update(f.read())
        else:
            while True:
                b = f.read(CHUNK)
                if not b:
                    break
                h.update(b)
    return h.hexdigest()


def hash_bytes(data, fast=False):
    h = hashlib.blake2b()
    if fast:
        h.update(struct.pack("<Q", len(data)))
        h.update(data[:1024 * 1024])
        if len(data) > 2 * 1024 * 1024:
            h.update(data[-1024 * 1024:])
        elif len(data) > 1024 * 1024:
            h.update(data[1024 * 1024:])
    else:
        h.update(data)
    return h.hexdigest()


def safe_component(name):
    """Make one path component legal on Windows (and NFC, so Mac/PC agree on the bytes)."""
    name = nfc(name)
    name = name.replace(":", "-")          # Finder shows "/" in names as ":" at the POSIX level
    name = WIN_BAD_CHARS.sub("_", name)
    name = name.rstrip(" .")
    stem = name.split(".")[0]
    if stem.upper() in WIN_RESERVED:
        name = "_" + name
    return name or "_"


def safe_relpath(rel):
    return "/".join(safe_component(p) for p in rel.replace("\\", "/").split("/") if p not in ("", "."))


def is_junk(name):
    return name in SKIP_FILE_NAMES or name.startswith("._")


def is_project_root(d):
    return os.path.isdir(os.path.join(d, "Ableton Project Info"))


def nearest_project_root(path):
    d = os.path.dirname(os.path.abspath(path))
    while True:
        if is_project_root(d):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "?"


# ----------------------------------------------------------------------------- Live roots on this Mac

def default_roots(extra_search):
    home = os.path.expanduser("~")
    library = []
    packs = []
    core = []
    for cand in (os.path.join(home, "Music", "Ableton", "User Library"),):
        if os.path.isdir(cand):
            library.append(cand)
    for cand in (os.path.join(home, "Music", "Ableton", "Factory Packs"),
                 os.path.join(home, "Music", "Ableton", "Live Packs"),
                 "/Library/Application Support/Ableton/Factory Packs"):
        if os.path.isdir(cand):
            packs.append(cand)
    # Live stores its configured folders in Library.cfg — best effort.
    prefs = os.path.join(home, "Library", "Preferences", "Ableton")
    if os.path.isdir(prefs):
        for ver in sorted(os.listdir(prefs), reverse=True):
            cfg = os.path.join(prefs, ver, "Library.cfg")
            if not os.path.isfile(cfg):
                continue
            try:
                txt = open(cfg, "r", encoding="utf-8", errors="replace").read()
            except Exception:
                continue
            for tag, val in re.findall(r"<(\w*(?:Library|Pack)\w*)[^>]*?Value=\"(/[^\"]+)\"", txt):
                if os.path.isdir(val):
                    (packs if "ack" in tag else library).append(val)
    # Core Library lives inside the app bundle.
    apps = "/Applications"
    if os.path.isdir(apps):
        for a in os.listdir(apps):
            if a.startswith("Ableton Live") and a.endswith(".app"):
                c = os.path.join(apps, a, "Contents", "App-Resources", "Core Library")
                if os.path.isdir(c):
                    core.append(c)
    dedupe = lambda xs: list(dict.fromkeys(os.path.abspath(x) for x in xs))
    return {"library": dedupe(library), "packs": dedupe(packs), "core": dedupe(core),
            "search": dedupe(extra_search or [])}


# ----------------------------------------------------------------------------- reference model

class Ref(object):
    __slots__ = ("doc", "span", "rel_type", "rel", "path", "pack", "pack_id", "orig_size",
                 "resolved", "category", "note", "final_rel", "context")

    def __init__(self, doc, span, block, context=False):
        self.doc = doc
        self.span = span
        self.context = context   # browser provenance (<OriginalFileRef>): decorative, never needed to play
        self.rel_type = attr(block, "RelativePathType")
        self.rel = attr(block, "RelativePath") or ""
        self.path = attr(block, "Path") or ""
        self.pack = attr(block, "LivePackName") or ""
        self.pack_id = attr(block, "LivePackId") or ""
        try:
            self.orig_size = int(attr(block, "OriginalFileSize") or 0)
        except ValueError:
            self.orig_size = 0
        self.resolved = None
        self.category = "missing"
        self.note = ""
        self.final_rel = None

    @property
    def display(self):
        return self.rel or self.path or "(empty reference)"

    @property
    def basename(self):
        return os.path.basename(self.path or self.rel)


class NameIndex(object):
    """Lazy basename -> [paths] index over search roots, for last-resort recovery."""

    def __init__(self, roots):
        self.roots = roots
        self.index = None

    def lookup(self, basename):
        if self.index is None:
            self.index = {}
            for root in self.roots:
                for dirpath, dirnames, filenames in os.walk(root):
                    dirnames[:] = [d for d in dirnames if not d.startswith(".")]
                    for fn in filenames:
                        if is_junk(fn):
                            continue
                        self.index.setdefault(nfc(fn).lower(), []).append(os.path.join(dirpath, fn))
        return self.index.get(nfc(basename).lower(), [])


def under(path, root):
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


class Project(object):
    def __init__(self, root):
        self.root = os.path.abspath(root)
        self.name = os.path.basename(self.root.rstrip("/"))
        self.zip_root = safe_component(self.name)
        self.docs = []        # (abs path, text, gzipped)
        self.refs = []
        self.plugins = {"au": set(), "vst": set(), "vst3": set(), "m4l": 0}
        self.frozen = 0
        self.warnings = []

    def scan(self, skip_backups=False):
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            relroot = os.path.relpath(dirpath, self.root)
            if relroot.split(os.sep)[0] == "Backup":
                continue  # old versions: bundled as files, but not parsed
            for fn in sorted(filenames):
                if is_junk(fn) or not fn.lower().endswith(LIVE_DOC_EXT):
                    continue
                full = os.path.join(dirpath, fn)
                try:
                    text, gz = read_live_doc(full)
                except Exception as e:
                    self.warnings.append("Could not read %s: %s" % (os.path.relpath(full, self.root), e))
                    continue
                self.docs.append((full, text, gz))
                for m in FILEREF_RE.finditer(text):
                    self.refs.append(Ref(full, m.span(), m.group(1), context=is_context_ref(text, m.start())))
                for pm in PLUGIN_RE.finditer(text):
                    kind, body = pm.group(1), pm.group(2)
                    # A VST3 block holds the whole preset first (with empty <Name> tags); its real name comes last.
                    names = [_xml_unescape(x, {"&quot;": "\"", "&apos;": "'"}) for x in re.findall(r'<Name Value="(.*?)"', body) if x]
                    name = (names[-1] if kind == "Vst3PluginInfo" else names[0]) if names else (attr(body, "PlugName") or "?")
                    manu = attr(body, "Manufacturer") or ""
                    label = ("%s — %s" % (name, manu)) if manu else name
                    key = {"AuPluginInfo": "au", "VstPluginInfo": "vst", "Vst3PluginInfo": "vst3"}[kind]
                    self.plugins[key].add(label)
                self.plugins["m4l"] += len(MX_RE.findall(text))
                self.frozen += len(FREEZE_RE.findall(text))

    def resolve_refs(self, roots, name_index):
        for ref in self.refs:
            self._resolve(ref, roots, name_index)

    def _resolve(self, ref, roots, name_index):
        if ref.context:
            ref.category = "context"
            return
        cands = []
        if ref.rel:
            cands.append(os.path.join(self.root, ref.rel))
            cands.append(os.path.join(os.path.dirname(ref.doc), ref.rel))
        if ref.path:
            cands.append(ref.path)
        if ref.rel:
            for r in roots["packs"] + roots["core"] + roots["library"] + roots["search"]:
                cands.append(os.path.join(r, ref.rel))
        found = None
        for c in cands:
            try:
                if os.path.isfile(c):
                    found = os.path.realpath(c)
                    break
            except (OSError, ValueError):
                pass
        if found is None and ref.basename and (roots["search"]):
            hits = name_index.lookup(ref.basename)
            if ref.orig_size:
                sized = [h for h in hits if os.path.getsize(h) == ref.orig_size]
                hits = sized or hits
            if len(hits) == 1:
                found = os.path.realpath(hits[0])
                ref.note = "recovered by file name from search folders"
            elif len(hits) > 1:
                ref.note = "%d same-named files in search folders, ambiguous" % len(hits)
        if found is None:
            if not ref.rel and not ref.path:
                ref.category = "empty"
            elif any(os.path.isdir(x) for x in cands if x):
                ref.category = "context"   # points at a folder, not a file: nothing to carry
                ref.note = "folder reference"
            return
        ref.resolved = found
        if under(found, self.root):
            ref.category = "internal"
        elif any(under(found, r) for r in roots["core"]):
            ref.category = "core-library"
        elif ref.pack or any(under(found, r) for r in roots["packs"]):
            ref.category = "pack"
        elif any(under(found, r) for r in roots["library"]):
            ref.category = "user-library"
        elif nearest_project_root(found):
            ref.category = "other-project"
        else:
            ref.category = "elsewhere"


CATEGORY_LABEL = {
    "internal": "inside the project",
    "pack": "from Factory Packs",
    "core-library": "from Live's Core Library",
    "user-library": "from the User Library",
    "other-project": "from other projects",
    "elsewhere": "from elsewhere on this Mac",
    "missing": "MISSING (Live can't find them either)",
    "empty": "empty references (harmless)",
    "context": "preset / browser bookkeeping (not needed to play, ignored)",
}
BUNDLE_CATEGORIES = ("pack", "core-library", "user-library", "other-project", "elsewhere")


# ----------------------------------------------------------------------------- planning

class Plan(object):
    """Everything that will go into the zip, before any byte is written."""

    def __init__(self, fast=False):
        self.entries = []          # dicts: zip path, kind, src (path) or data (bytes), size, origin
        self.taken = {}            # lower-case zip path -> zip path (Windows is case-insensitive)
        self.fast = fast
        self.total_bytes = 0

    def claim(self, zip_path):
        base = zip_path
        key = base.lower()
        n = 2
        while key in self.taken:
            stem, ext = os.path.splitext(base)
            zip_path = "%s (%d)%s" % (stem, n, ext)
            key = zip_path.lower()
            n += 1
        self.taken[key] = zip_path
        return zip_path

    def add_file(self, zip_path, src, kind, origin=None):
        zip_path = self.claim(zip_path)
        size = os.path.getsize(src)
        self.entries.append({"path": zip_path, "kind": kind, "src": src, "size": size,
                             "origin": origin or src})
        self.total_bytes += size
        return zip_path

    def add_bytes(self, zip_path, data, kind, origin=None):
        zip_path = self.claim(zip_path)
        self.entries.append({"path": zip_path, "kind": kind, "data": data, "size": len(data),
                             "origin": origin})
        self.total_bytes += len(data)
        return zip_path


def build_plan(projects, roots, args):
    plan = Plan(fast=args.fast)
    name_index = NameIndex(roots["search"])
    summary = []
    for proj in projects:
        proj.scan()
        proj.resolve_refs(roots, name_index)

        # 1. Every file in the project folder (sanitised names), remembering the mapping.
        internal_map = {}   # real abs path -> zip path
        docs_paths = {d[0] for d in proj.docs}
        for dirpath, dirnames, filenames in os.walk(proj.root):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            rel_dir = os.path.relpath(dirpath, proj.root)
            if args.no_backups and rel_dir.split(os.sep)[0] == "Backup":
                dirnames[:] = []
                continue
            for fn in sorted(filenames):
                if is_junk(fn):
                    continue
                full = os.path.join(dirpath, fn)
                if os.path.islink(full) and not os.path.isfile(full):
                    proj.warnings.append("Skipped broken link: %s" % os.path.relpath(full, proj.root))
                    continue
                rel = os.path.relpath(full, proj.root)
                zip_path = proj.zip_root + "/" + safe_relpath(rel)
                if full in docs_paths:
                    internal_map[os.path.realpath(full)] = zip_path  # written later, rewritten
                    continue
                zp = plan.add_file(zip_path, full, "project-file")
                internal_map[os.path.realpath(full)] = zp
                if zp != zip_path:
                    proj.warnings.append("Renamed to avoid a case clash: %s -> %s" % (rel, zp))

        # 2. External files -> Samples/Imported (one copy per real file).
        external_map = {}
        bundled_categories = set(BUNDLE_CATEGORIES)
        if args.skip_packs:
            bundled_categories -= {"pack", "core-library"}
        for ref in proj.refs:
            if ref.resolved is None:
                continue
            if ref.category == "internal":
                ref.final_rel = internal_map.get(ref.resolved)
                if ref.final_rel:
                    ref.final_rel = ref.final_rel[len(proj.zip_root) + 1:]
                continue
            if ref.category not in bundled_categories:
                continue
            if ref.resolved in external_map:
                ref.final_rel = external_map[ref.resolved]
                continue
            zip_path = plan.add_file(proj.zip_root + "/Samples/Imported/" + safe_component(os.path.basename(ref.resolved)),
                                     ref.resolved, "external:" + ref.category, origin=ref.resolved)
            ref.final_rel = zip_path[len(proj.zip_root) + 1:]
            external_map[ref.resolved] = ref.final_rel

        # 3. Rewritten Live documents.
        for full, text, gz in proj.docs:
            doc_refs = sorted((r for r in proj.refs if r.doc == full), key=lambda r: r.span[0], reverse=True)
            rewritten = 0
            for ref in doc_refs:
                if not ref.final_rel:
                    continue
                s, e = ref.span
                block = text[s:e]
                new_block, ok1 = set_attr(block, "RelativePath", ref.final_rel)
                new_block, ok2 = set_attr(new_block, "RelativePathType", "3")
                new_block, _ = set_attr(new_block, "Path", ref.resolved)
                if new_block != block:
                    rewritten += 1
                text = text[:s] + new_block + text[e:]
            data = write_live_doc_bytes(text, gz)
            rel = os.path.relpath(full, proj.root)
            zip_path = proj.zip_root + "/" + safe_relpath(rel)
            plan.add_bytes(zip_path, data, "live-document", origin=full)
            if rewritten:
                proj.warnings.append("%s: %d reference(s) rewritten to Samples/Imported" % (rel, rewritten))

        summary.append(proj)
    return plan, summary


# ----------------------------------------------------------------------------- reporting

def category_counts(proj):
    counts = {}
    for r in proj.refs:
        counts[r.category] = counts.get(r.category, 0) + 1
    return counts


def project_report(proj, args, bundled=True):
    lines = []
    counts = category_counts(proj)
    lines.append("AIRLOCK %s v%s — %s" % ("PACK" if bundled else "AUDIT", VERSION, proj.name))
    lines.append("  Live documents: %d    File references: %d" % (len(proj.docs), len(proj.refs)))
    for cat in ("internal", "pack", "core-library", "user-library", "other-project", "elsewhere", "empty", "context", "missing"):
        n = counts.get(cat, 0)
        if not n:
            continue
        mark = "✓" if cat == "internal" else ("✗" if cat == "missing" else ("·" if cat in ("empty", "context") else "⇢"))
        extra = ""
        if cat in BUNDLE_CATEGORIES:
            skipped = args.skip_packs and cat in ("pack", "core-library")
            extra = "  (left out, --skip-packs)" if skipped else ("  (bundled into Samples/Imported)" if bundled else "  (would be bundled)")
        lines.append("  %s %4d %s%s" % (mark, n, CATEGORY_LABEL[cat], extra))
        if cat == "pack":
            packs = sorted({r.pack for r in proj.refs if r.category == "pack" and r.pack})
            if packs:
                lines.append("        packs: " + ", ".join(packs))
        if cat in ("other-project", "elsewhere", "user-library"):
            seen = set()
            for r in proj.refs:
                if r.category == cat and r.resolved not in seen:
                    seen.add(r.resolved)
                    if len(seen) <= 12:
                        lines.append("        " + r.resolved)
            if len(seen) > 12:
                lines.append("        … and %d more" % (len(seen) - 12))
    missing = [r for r in proj.refs if r.category == "missing"]
    if missing:
        lines.append("")
        lines.append("  MISSING — these are already lost on this Mac. Fix them in Live first")
        lines.append("  (File > Manage Files > Missing Files) or drop the files in a folder and pass --search <folder>:")
        seen = set()
        for r in missing:
            key = (r.rel, r.path)
            if key in seen:
                continue
            seen.add(key)
            lines.append("      %s" % r.display)
            if r.path and r.rel and r.path != r.rel:
                lines.append("          last seen at %s" % r.path)
            if r.note:
                lines.append("          note: %s" % r.note)
    p = proj.plugins
    lines.append("")
    lines.append("  Plugins & devices")
    if p["au"]:
        lines.append("    ⚠ Audio Units ×%d — AU does not exist on Windows. Freeze + Flatten (or swap for the VST3 build) before packing:" % len(p["au"]))
        for n in sorted(p["au"]):
            lines.append("        " + n)
    if p["vst3"]:
        lines.append("    VST3 ×%d — make sure these are installed on the PC: %s" % (len(p["vst3"]), ", ".join(sorted(p["vst3"]))))
    if p["vst"]:
        lines.append("    VST2 ×%d — make sure these are installed on the PC: %s" % (len(p["vst"]), ", ".join(sorted(p["vst"]))))
    if p["m4l"]:
        lines.append("    Max for Live devices ×%d (their .amxd files travel with the project if referenced)" % p["m4l"])
    if not any((p["au"], p["vst3"], p["vst"], p["m4l"])):
        lines.append("    none outside Live's own devices")
    if proj.frozen:
        lines.append("  Frozen tracks: %d (freeze files travel in Samples/Processed/Freeze)" % proj.frozen)
    for w in proj.warnings:
        lines.append("  note: " + w)
    return "\n".join(lines)


def manifest_for(projects, plan, args, zip_name):
    now = datetime.datetime.now()
    return {
        "airlock": VERSION,
        "kind": "bundle",
        "created": now.isoformat(timespec="seconds"),
        "source": {"host": socket.gethostname(), "platform": platform.platform(), "user": os.path.expanduser("~")},
        "hash": "blake2b-fast" if args.fast else "blake2b",
        "zip": zip_name,
        "projects": [{
            "name": p.name,
            "zip_root": p.zip_root,
            "source_root": p.root,
            "documents": len(p.docs),
            "references": category_counts(p),
            "packs": sorted({r.pack for r in p.refs if r.pack}),
            "plugins": {"au": sorted(p.plugins["au"]), "vst": sorted(p.plugins["vst"]),
                        "vst3": sorted(p.plugins["vst3"]), "m4l": p.plugins["m4l"]},
            "frozen_tracks": p.frozen,
            "missing": [{"rel": r.rel, "path": r.path, "pack": r.pack, "size": r.orig_size, "doc": os.path.relpath(r.doc, p.root)}
                        for r in p.refs if r.category == "missing"],
            "warnings": p.warnings,
        } for p in projects],
        "files": [{"path": e["path"], "size": e["size"], "hash": e.get("hash"), "kind": e["kind"],
                   "origin": e.get("origin")} for e in plan.entries],
    }


# ----------------------------------------------------------------------------- zip writing

class Progress(object):
    def __init__(self, total, label):
        self.total = max(total, 1)
        self.done = 0
        self.label = label
        self.t0 = time.time()
        self.last = 0

    def tick(self, n, name=""):
        self.done += n
        now = time.time()
        if now - self.last < 0.2 and self.done < self.total:
            return
        self.last = now
        pct = 100.0 * self.done / self.total
        rate = self.done / max(now - self.t0, 0.001)
        sys.stderr.write("\r  %s %5.1f%%  %s / %s  %s/s  %-40.40s" % (
            self.label, pct, human(self.done), human(self.total), human(rate), name))
        sys.stderr.flush()

    def finish(self):
        sys.stderr.write("\n")


def write_zip(zip_path, plan, store=False):
    prog = Progress(plan.total_bytes, "zipping")
    with zipfile.ZipFile(zip_path, "w", allowZip64=True) as zf:
        for e in plan.entries:
            name = e["path"]
            ext = os.path.splitext(name)[1].lower()
            method = zipfile.ZIP_STORED if (store or ext in ALREADY_COMPRESSED) else zipfile.ZIP_DEFLATED
            h = hashlib.blake2b()
            if "data" in e:
                zi = zipfile.ZipInfo(name, date_time=time.localtime(time.time())[:6])
                zi.compress_type = method
                zf.writestr(zi, e["data"])
                e["hash"] = hash_bytes(e["data"], plan.fast)
                prog.tick(len(e["data"]), name)
                continue
            src = e["src"]
            st = os.stat(src)
            zi = zipfile.ZipInfo(name, date_time=time.localtime(st.st_mtime)[:6])
            zi.compress_type = method
            zi.file_size = st.st_size
            if plan.fast:
                e["hash"] = hash_file(src, fast=True)
            kwargs = {"force_zip64": True}
            if method == zipfile.ZIP_DEFLATED and sys.version_info >= (3, 7):
                zi._compresslevel = 1
            with open(src, "rb") as f, zf.open(zi, "w", **kwargs) as out:
                while True:
                    b = f.read(CHUNK)
                    if not b:
                        break
                    out.write(b)
                    if not plan.fast:
                        h.update(b)
                    prog.tick(len(b), name)
            if not plan.fast:
                e["hash"] = h.hexdigest()
    prog.finish()


def finalize_zip(zip_path, manifest, report_text):
    with zipfile.ZipFile(zip_path, "a", allowZip64=True) as zf:
        zf.writestr(MANIFEST_NAME, json.dumps(manifest, indent=2, ensure_ascii=False))
        zf.writestr(REPORT_NAME, report_text)


# ----------------------------------------------------------------------------- sending to the PC

def http(method, url, data=None, headers=None, timeout=120):
    req = urlrequest.Request(url, data=data, method=method, headers=headers or {})
    with urlrequest.urlopen(req, timeout=timeout) as resp:
        body = resp.read()
        try:
            return resp.status, json.loads(body.decode("utf-8") or "{}")
        except ValueError:
            return resp.status, {}


def send_zip(zip_path, base, code):
    base = base.rstrip("/")
    if not base.startswith("http"):
        base = "http://" + base
    name = os.path.basename(zip_path)
    size = os.path.getsize(zip_path)
    url = "%s/api/airlock/upload/%s" % (base, urlparse.quote(name))
    hdr = {"X-Airlock-Code": code or ""}
    print("→ sending %s (%s) to %s" % (name, human(size), base))
    try:
        status, info = http("GET", url, headers=hdr, timeout=15)
    except urlerror.HTTPError as e:
        if e.code == 401:
            sys.exit("The PC rejected the pairing code. Open the Airlock page in the suite and copy the code shown there (--code).")
        raise
    except Exception as e:
        sys.exit("Can't reach the suite at %s (%s). Is it running on the PC, same Wi-Fi, firewall allowed?" % (base, e))
    offset = int(info.get("offset", 0))
    if offset > size:
        offset = 0
    prog = Progress(size, "sending")
    prog.tick(offset)
    with open(zip_path, "rb") as f:
        f.seek(offset)
        while offset < size:
            chunk = f.read(UPLOAD_CHUNK)
            attempt = 0
            while True:
                try:
                    h = dict(hdr)
                    h["X-Offset"] = str(offset)
                    h["Content-Type"] = "application/octet-stream"
                    status, info = http("PUT", url, data=chunk, headers=h, timeout=600)
                    break
                except urlerror.HTTPError as e:
                    if e.code == 409:  # offset mismatch -> ask again
                        _, info = http("GET", url, headers=hdr, timeout=15)
                        offset = int(info.get("offset", 0))
                        f.seek(offset)
                        chunk = f.read(UPLOAD_CHUNK)
                        continue
                    attempt += 1
                    if attempt >= 5:
                        raise
                    time.sleep(2 * attempt)
                except Exception:
                    attempt += 1
                    if attempt >= 5:
                        raise
                    time.sleep(2 * attempt)
            offset += len(chunk)
            prog.tick(len(chunk))
    prog.finish()
    status, info = http("POST", url + "/complete", data=json.dumps({"size": size}).encode("utf-8"),
                        headers=dict(hdr, **{"Content-Type": "application/json"}), timeout=60)
    job = info.get("job")
    print("✓ delivered. The suite is unpacking it now%s." % (" (job %s)" % job if job else ""))


# ----------------------------------------------------------------------------- commands

def collect_projects(paths):
    projects = []
    for p in paths:
        p = os.path.abspath(os.path.expanduser(p))
        if os.path.isfile(p) and p.lower().endswith(".als"):
            p = nearest_project_root(p) or os.path.dirname(p)
        if not os.path.isdir(p):
            sys.exit("Not a folder: %s" % p)
        has_doc = any(fn.lower().endswith(".als") for fn in os.listdir(p))
        if not is_project_root(p) and not has_doc:
            # maybe a folder OF projects
            subs = [os.path.join(p, d) for d in sorted(os.listdir(p))
                    if os.path.isdir(os.path.join(p, d)) and (is_project_root(os.path.join(p, d)) or
                                                              any(f.lower().endswith(".als") for f in os.listdir(os.path.join(p, d))))]
            if subs:
                print("· %s is a folder of %d projects" % (p, len(subs)))
                projects.extend(Project(s) for s in subs)
                continue
            sys.exit("%s doesn't look like an Ableton project (no .als, no 'Ableton Project Info')" % p)
        projects.append(Project(p))
    return projects


def cmd_audit(args):
    roots = default_roots(args.search)
    projects = collect_projects(args.project)
    name_index = NameIndex(roots["search"])
    bad = 0
    for proj in projects:
        proj.scan()
        proj.resolve_refs(roots, name_index)
        print(project_report(proj, args, bundled=False))
        print()
        bad += sum(1 for r in proj.refs if r.category == "missing")
    print("Live folders seen on this Mac: user library %s | packs %s | core %s" % (
        roots["library"] or "-", roots["packs"] or "-", roots["core"] or "-"))
    return 1 if bad else 0


def cmd_pack(args):
    roots = default_roots(args.search)
    projects = collect_projects(args.project)
    print("Planning…")
    plan, projects = build_plan(projects, roots, args)
    reports = [project_report(p, args, bundled=True) for p in projects]
    print("\n\n".join(reports))
    print()
    missing_total = sum(1 for p in projects for r in p.refs if r.category == "missing")
    if missing_total and not args.allow_missing:
        print("✗ %d reference(s) are missing on this Mac. Packing would carry the hole over to the PC." % missing_total)
        print("  Fix them in Live, or pass --search <folder> so Airlock can look for them, or --allow-missing to pack anyway.")
        return 2
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M")
    base = projects[0].zip_root if len(projects) == 1 else "airlock-%d-projects" % len(projects)
    zip_name = "%s.%s.airlock.zip" % (base, stamp)
    out_dir = os.path.abspath(os.path.expanduser(args.out or "~/Desktop"))
    os.makedirs(out_dir, exist_ok=True)
    zip_path = os.path.join(out_dir, zip_name)
    print("Bundle: %d files, %s uncompressed → %s" % (len(plan.entries), human(plan.total_bytes), zip_path))
    write_zip(zip_path, plan, store=args.store)
    manifest = manifest_for(projects, plan, args, zip_name)
    finalize_zip(zip_path, manifest, "\n\n".join(reports))
    print("✓ wrote %s (%s)" % (zip_path, human(os.path.getsize(zip_path))))
    if args.send:
        send_zip(zip_path, args.send, args.code)
    else:
        print("Send it:  python3 airlock.py send \"%s\" --send http://<PC-IP>:4848 --code <code from the suite>" % zip_path)
        print("…or move the zip to the PC by any route and drop it in the suite's Airlock inbox.")
    return 0


def cmd_fetch(args):
    """Build a patch zip for files the PC-side audit reported missing (wanted.json)."""
    roots = default_roots(args.search)
    with open(args.wanted, "r", encoding="utf-8") as f:
        wanted = json.load(f)
    name_index = NameIndex(roots["search"] + roots["library"] + roots["packs"] + [os.path.expanduser("~/Music")])
    plan = Plan(fast=args.fast)
    found_items = []
    lost = []
    for proj in wanted.get("projects", []):
        zip_root = safe_component(proj["name"])
        for item in proj.get("missing", []):
            cands = []
            if item.get("path"):
                cands.append(item["path"])
            src_root = item.get("source_root") or proj.get("source_root")
            if item.get("rel") and src_root:
                cands.append(os.path.join(src_root, item["rel"]))
            if item.get("rel"):
                for r in roots["packs"] + roots["core"] + roots["library"] + roots["search"]:
                    cands.append(os.path.join(r, item["rel"]))
            found = next((os.path.realpath(c) for c in cands if os.path.isfile(c)), None)
            if not found:
                bn = os.path.basename(item.get("path") or item.get("rel") or "")
                hits = name_index.lookup(bn) if bn else []
                if item.get("size"):
                    hits = [h for h in hits if os.path.getsize(h) == item["size"]] or hits
                if len(hits) == 1:
                    found = hits[0]
            if not found:
                lost.append((proj["name"], item))
                continue
            zp = plan.add_file(zip_root + "/Samples/Imported/" + safe_component(os.path.basename(found)), found,
                               "patch", origin=found)
            found_items.append({"project": proj["name"], "zip_root": zip_root, "path": zp,
                                "rel": item.get("rel", ""), "orig_path": item.get("path", ""),
                                "final_rel": zp[len(zip_root) + 1:]})
    print("Found %d of %d wanted files." % (len(found_items), len(found_items) + len(lost)))
    for name, item in lost:
        print("  ✗ still lost: [%s] %s" % (name, item.get("rel") or item.get("path")))
    if not found_items:
        return 1
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M")
    zip_name = "airlock-patch.%s.airlock.zip" % stamp
    out_dir = os.path.abspath(os.path.expanduser(args.out or "~/Desktop"))
    os.makedirs(out_dir, exist_ok=True)
    zip_path = os.path.join(out_dir, zip_name)
    write_zip(zip_path, plan, store=args.store)
    manifest = {
        "airlock": VERSION, "kind": "patch", "created": datetime.datetime.now().isoformat(timespec="seconds"),
        "hash": "blake2b-fast" if args.fast else "blake2b", "zip": zip_name,
        "source": {"host": socket.gethostname(), "platform": platform.platform()},
        "patches": found_items,
        "files": [{"path": e["path"], "size": e["size"], "hash": e.get("hash"), "kind": e["kind"], "origin": e.get("origin")}
                  for e in plan.entries],
        "lost": [{"project": n, **i} for n, i in lost],
    }
    finalize_zip(zip_path, manifest, "AIRLOCK PATCH\n" + "\n".join("  " + f["path"] for f in found_items))
    print("✓ wrote %s (%s)" % (zip_path, human(os.path.getsize(zip_path))))
    if args.send:
        send_zip(zip_path, args.send, args.code)
    return 0


def cmd_send(args):
    if not args.send:
        sys.exit("send needs --send http://<PC-IP>:4848")
    path = os.path.abspath(os.path.expanduser(args.zip))
    if not os.path.isfile(path):
        sys.exit("No such file: %s" % path)
    problem = None
    try:
        if not zipfile.is_zipfile(path):
            problem = "it is not a finished zip"
        else:
            with zipfile.ZipFile(path) as zf:
                if "airlock-manifest.json" not in zf.namelist():
                    problem = "it has no Airlock manifest"
    except Exception as e:
        problem = "it can't be read (%s)" % e
    if problem:
        sys.exit("✗ %s can't be sent: %s. The pack that made it was probably interrupted.\n"
                 "  Delete it and run the pack command again." % (os.path.basename(path), problem))
    send_zip(path, args.send, args.code)
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="airlock.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", action="version", version="airlock " + VERSION)
    sub = ap.add_subparsers(dest="cmd")

    def common(sp, send=True):
        sp.add_argument("--search", action="append", default=[], metavar="DIR",
                        help="extra folder(s) to look in for files Live lost track of (repeatable)")
        sp.add_argument("--fast", action="store_true", help="fast hashes (size + head/tail) instead of full-file hashes")
        sp.add_argument("--store", action="store_true", help="no compression (fastest; audio barely compresses anyway)")
        sp.add_argument("--out", metavar="DIR", help="where to write the zip (default: ~/Desktop)")
        if send:
            sp.add_argument("--send", metavar="URL", help="push the zip to the suite on the PC, e.g. http://192.168.1.20:4848")
            sp.add_argument("--code", metavar="CODE", help="pairing code shown on the suite's Airlock page")

    a = sub.add_parser("audit", help="report what's inside/outside/missing, change nothing")
    a.add_argument("project", nargs="+")
    common(a, send=False)
    a.set_defaults(skip_packs=False)

    p = sub.add_parser("pack", help="bundle project(s) into a PC-safe zip with a manifest")
    p.add_argument("project", nargs="+")
    common(p)
    p.add_argument("--no-backups", action="store_true", help="leave the project's Backup/ folder out")
    p.add_argument("--skip-packs", action="store_true", help="don't bundle Factory Pack / Core Library files (you have them on the PC)")
    p.add_argument("--allow-missing", action="store_true", help="pack even if some references are already missing")

    f = sub.add_parser("fetch", help="build a patch zip from a wanted.json made by the suite's Rescue page")
    f.add_argument("wanted")
    common(f)

    s = sub.add_parser("send", help="push an existing zip to the suite")
    s.add_argument("zip")
    s.add_argument("--send", metavar="URL", required=False)
    s.add_argument("--code", metavar="CODE")

    args = ap.parse_args(argv)
    if not args.cmd:
        ap.print_help()
        return 0
    for name in ("fast", "store", "skip_packs", "no_backups", "allow_missing", "search", "out", "send", "code"):
        if not hasattr(args, name):
            setattr(args, name, [] if name == "search" else (False if name not in ("out", "send", "code") else None))
    return {"audit": cmd_audit, "pack": cmd_pack, "fetch": cmd_fetch, "send": cmd_send}[args.cmd](args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit("\ninterrupted")
