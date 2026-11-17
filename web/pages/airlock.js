import { h, clear, button, toast, fmtBytes, timeAgo, code, stat, progressBar, copyText } from '../lib/ui.js';
import { api, watchJob, uploadFile } from '../lib/api.js';

const state = { status: null, jobs: new Map(), watchers: new Map(), addr: null, tab: 'transfer' };

export async function mount(el) {
  state.tab = new URLSearchParams(location.hash.split('?')[1] || '').get('tab') || 'transfer';
  el.append(
    h('div.page-head', h('div.eyebrow.prism', 'tool 01'), h('h2', 'Airlock'),
      h('p', 'Mac → PC transfer chamber for Ableton Live projects. Collect everything, seal it, verify every byte on the other side.')),
    h('div.tabs', ['transfer', 'rescue', 'how'].map((t) => h('button', { class: t === state.tab ? 'active' : '', onclick: () => { state.tab = t; render(); } }, { transfer: 'Transfer', rescue: 'Rescue', how: 'How it works' }[t]))),
    h('div#airlock-body', { style: { marginTop: '1.4rem' } }),
  );
  await refresh();
  render();
  const timer = setInterval(refresh, 8000);
  return () => { clearInterval(timer); for (const stop of state.watchers.values()) stop(); state.watchers.clear(); };
}

async function refresh() {
  try {
    state.status = await api.get('/api/airlock/status');
    for (const j of state.status.jobs) {
      if (!state.jobs.has(j.id) || state.jobs.get(j.id).status === 'running') state.jobs.set(j.id, j);
      if (j.status === 'running') follow(j.id);
    }
    if (!state.addr && state.status.addresses.length) state.addr = state.status.addresses[0].ip;
    renderInbox(); renderJobs();
  } catch (e) { toast(e.message, 'bad'); }
}

function follow(id) {
  if (state.watchers.has(id)) return;
  state.watchers.set(id, watchJob(id, (job) => {
    state.jobs.set(id, job);
    renderJobs();
    if (job.status !== 'running') { state.watchers.get(id)?.(); state.watchers.delete(id); refresh(); if (job.status === 'done') toast(`${job.label}: done`, 'ok'); else toast(`${job.label}: ${job.error}`, 'bad'); }
  }));
}

function render() {
  const body = document.getElementById('airlock-body');
  if (!body) return;
  clear(body);
  document.querySelectorAll('.tabs button').forEach((b, i) => b.classList.toggle('active', ['transfer', 'rescue', 'how'][i] === state.tab));
  if (state.tab === 'transfer') body.append(macCard(), h('div#inbox', { style: { marginTop: '1.5rem' } }), h('div#jobs', { style: { marginTop: '1.5rem' } }));
  if (state.tab === 'rescue') body.append(rescueCard(), h('div#jobs', { style: { marginTop: '1.5rem' } }));
  if (state.tab === 'how') body.append(howCard());
  renderInbox(); renderJobs();
}

// ------------------------------------------------------------------ step 1: on the Mac
function macCard() {
  const s = state.status;
  const base = () => `http://${state.addr || '<PC-IP>'}:${s.port}`;
  const wrap = h('div');
  const draw = () => {
    clear(wrap);
    wrap.append(
      h('div.pair',
        h('div', h('div.eyebrow', 'this PC is at'), h('div.addr', base())),
        h('div', h('div.eyebrow', 'pairing code'), h('div.code-big', s.code)),
        s.addresses.length > 1 ? h('div', h('div.eyebrow', 'network'), h('div.addr-pick', s.addresses.map((a) => h('button', { class: a.ip === state.addr ? 'active' : '', onclick: () => { state.addr = a.ip; draw(); } }, `${a.ip} · ${a.iface}`)))) : null,
      ),
      h('p.dim', 'Open Terminal on the MacBook (same Wi-Fi as this PC) and run these. The first line fetches the script from this PC; python3 is already on any Mac that has Xcode Command Line Tools (it offers to install them if not).'),
      code([
        { text: '# 1 · get the script', cls: 'c' },
        `curl -o ~/airlock.py ${base()}/airlock.py`,
        { text: '# 2 · dry run: what would travel, what is already missing, which AU plugins to freeze', cls: 'c' },
        `python3 ~/airlock.py audit ~/Music/Ableton/"My Song Project"`,
        { text: '# 3 · pack + send straight here (it lands in the inbox and unpacks itself)', cls: 'c' },
        `python3 ~/airlock.py pack ~/Music/Ableton/"My Song Project" --send ${base()} --code ${s.code}`,
      ]),
      h('p.muted', { style: { marginTop: '0.8rem' } }, 'Several projects at once: list more folders, or point it at the folder that holds them. Useful flags: ', h('code', '--skip-packs'), ' (don\'t bundle Factory Pack files you already have on the PC), ', h('code', '--no-backups'), ', ', h('code', '--store'), ' (no compression, fastest), ', h('code', '--search ~/Desktop'), ' (look in extra folders for files Live lost track of).'),
      h('div.row', { style: { marginTop: '0.6rem' } },
        button('Download airlock.py', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => (location.href = '/airlock.py') }),
        button('Copy pack command', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => copyText(`python3 ~/airlock.py pack ~/Music/Ableton/"My Song Project" --send ${base()} --code ${s.code}`) }),
      ),
      h('div.callout', { style: { marginTop: '1rem' } }, h('b', 'Before packing, in Live on the Mac: '), 'Freeze + Flatten any track using an Audio Unit (AU doesn\'t exist on Windows), and clear "Missing Files" in File Manager. Airlock refuses to pack while references are already missing, because that hole would travel with the project.'),
    );
  };
  draw();
  return h('div.card.prism-edge', h('div.card-head', h('h3', h('span.step', '1'), 'On the Mac')), wrap);
}

// ------------------------------------------------------------------ step 2: inbox
function renderInbox() {
  const box = document.getElementById('inbox');
  if (!box || !state.status) return;
  clear(box);
  const items = state.status.inboxItems || [];
  const zone = h('div.dropzone', 'or drop a zip here (any zip — Finder-made ones too)');
  const pick = h('input', { type: 'file', accept: '.zip', style: { display: 'none' }, onchange: (e) => e.target.files[0] && upload(e.target.files[0]) });
  zone.addEventListener('click', () => pick.click());
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) upload(f); });
  box.append(h('div.card',
    h('div.card-head', h('h3', h('span.step', '2'), 'Inbox on this PC'), h('span.muted.mono', state.status.inbox)),
    items.length ? h('ul.list', items.map((it) => h('li',
      h('div', { style: { minWidth: 0 } }, h('div.name', it.name), h('div.meta', `${fmtBytes(it.size)} · ${timeAgo(it.mtime)}${it.partial ? ' · still arriving' : ''}`)),
      h('div.row',
        it.partial ? h('span.chip.warn', 'partial') : button('Unpack', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: () => unpack(it.name) }),
        button('✕', { shape: 'leaf', kind: 'danger', size: 'sm', title: 'Delete from inbox', onclick: () => remove(it.name) }),
      )))) : h('p.muted', 'Nothing here yet. Bundles sent from the Mac appear here and unpack on their own.'),
    zone, pick,
  ));
}

async function upload(file) {
  const t = toast(`Uploading ${file.name}…`);
  try { const r = await uploadFile(file); toast(`${file.name} received`, 'ok'); if (r.job) follow(r.job); await refresh(); }
  catch (e) { toast(e.message, 'bad'); }
}
async function unpack(name) { try { const r = await api.post('/api/airlock/unpack', { name }); follow(r.job); await refresh(); } catch (e) { toast(e.message, 'bad'); } }
async function remove(name) { if (!confirm(`Delete ${name} from the inbox?`)) return; try { await api.del(`/api/airlock/inbox/${encodeURIComponent(name)}`); await refresh(); } catch (e) { toast(e.message, 'bad'); } }

// ------------------------------------------------------------------ step 3: arrivals / jobs
function renderJobs() {
  const box = document.getElementById('jobs');
  if (!box) return;
  clear(box);
  const want = state.tab === 'rescue' ? 'rescue' : 'unpack';
  const jobs = [...state.jobs.values()].filter((j) => j.type === want).sort((a, b) => b.started.localeCompare(a.started));
  box.append(h('div.card',
    h('div.card-head', h('h3', h('span.step', state.tab === 'rescue' ? '2' : '3'), state.tab === 'rescue' ? 'Findings' : 'Arrivals')),
    jobs.length ? h('div.stack', jobs.map(jobView)) : h('p.muted', state.tab === 'rescue' ? 'Scan a folder to see findings here.' : 'When a bundle lands, its unpacking, verification and report show up here.'),
  ));
}

function jobView(job) {
  const r = job.result;
  return h('div.job',
    h('div.job-title', h('span', { class: `status ${job.status}` }, job.status), h('b', job.label), h('span.muted', timeAgo(job.started))),
    progressBar(job),
    job.error ? h('div.callout', { style: { borderColor: 'var(--bad)' } }, job.error) : null,
    r?.verification ? h('div.stats',
      stat(r.verification.ok, 'files verified', r.verification.failed.length ? '' : 'ok'),
      stat(r.verification.failed.length, 'failed', r.verification.failed.length ? 'bad' : ''),
      stat(fmtBytes(r.bytes), 'unpacked', 'prism'),
      stat(r.projects.length, r.projects.length === 1 ? 'project' : 'projects'),
    ) : null,
    r?.kind === 'patch' ? h('div.stats', stat(r.applied, 'files restored', 'ok'), stat(r.failed.length, 'failed', r.failed.length ? 'bad' : ''), stat(r.lost.length, 'still lost on Mac', r.lost.length ? 'warn' : '')) : null,
    r?.verification?.failed?.length ? h('div.callout.warn', h('b', 'Verification failures: '), r.verification.failed.map((f) => `${f.path} (${f.why})`).join(' · ')) : null,
    r?.projects?.map(projectView) || null,
    r?.wanted?.projects?.length ? wantedBox(job) : null,
    h('details.fold', h('summary', `log (${job.logs.length})`), h('div.log', job.logs.map((l) => h('div', l.msg)))),
  );
}

function projectView(p) {
  const refs = p.references || {};
  const total = Object.entries(refs).filter(([k]) => k !== "context" && k !== "empty").reduce((a, [, b]) => a + b, 0);
  const auCount = p.plugins?.au?.length || 0;
  return h('div.project-report',
    h('h4', p.name, p.missing.length ? h('span.chip.bad', `${p.missing.length} missing`) : h('span.chip.ok', 'all references resolve'), auCount ? h('span.chip.warn', `${auCount} AU plugin${auCount > 1 ? 's' : ''}`) : null),
    h('div.path', p.dir),
    h('div.stats',
      stat(p.documents, 'live docs'), stat(total, 'references'), stat(refs.internal || 0, 'in project', 'ok'),
      stat(p.rerooted || 0, 're-rooted'), stat(p.missing.length, 'missing', p.missing.length ? 'bad' : 'ok'),
    ),
    p.packs?.length ? h('div', h('div.eyebrow', 'packs referenced'), h('div.chips', { style: { marginTop: '0.3rem' } }, p.packs.map((x) => h('span.chip', x)))) : null,
    pluginsView(p.plugins),
    p.missing.length ? h('details.fold', { open: true }, h('summary', 'missing references'), h('div.missing-list', p.missing.map((m) => h('div', m.rel || '(no relative path)', ' ', h('span', m.path ? `← ${m.path}` : ''), m.pack ? h('span', ` [${m.pack}]`) : '')))) : null,
    p.macMissing?.length ? h('div.callout.warn', h('b', 'Already missing on the Mac when packed: '), p.macMissing.map((m) => m.rel || m.path).join(' · ')) : null,
    h('div.row', button('Open folder', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => api.post('/api/airlock/open', { path: p.dir }).catch((e) => toast(e.message, 'bad')) })),
  );
}

function pluginsView(pl) {
  if (!pl) return null;
  const parts = [];
  if (pl.au?.length) parts.push(h('div.callout.warn', h('b', 'Audio Units (no Windows equivalent): '), pl.au.join(' · '), ' — freeze + flatten these on the Mac, or swap for the VST3 build.'));
  if (pl.vst3?.length) parts.push(h('div', h('div.eyebrow', 'vst3 to have installed'), h('div.chips', { style: { marginTop: '0.3rem' } }, pl.vst3.map((x) => h('span.chip', x)))));
  if (pl.vst?.length) parts.push(h('div', h('div.eyebrow', 'vst2 to have installed'), h('div.chips', { style: { marginTop: '0.3rem' } }, pl.vst.map((x) => h('span.chip', x)))));
  if (pl.m4l) parts.push(h('div.muted', `${pl.m4l} Max for Live device${pl.m4l > 1 ? 's' : ''} · ${pl.frozen || 0} frozen track${pl.frozen === 1 ? '' : 's'}`));
  return parts.length ? h('div.stack', parts) : null;
}

function wantedBox(job) {
  const s = state.status;
  const base = `http://${state.addr || '<PC-IP>'}:${s.port}`;
  return h('div.callout.info',
    h('b', 'Ask the Mac for what is missing. '), 'Download wanted.json, drop it on the MacBook, and run the fetch command. It finds those exact files (by path, then by name + size) and sends a patch that slots them into Samples/Imported and re-points the references.',
    h('div.row', { style: { marginTop: '0.6rem' } },
      button('Download wanted.json', { shape: 'blob', kind: 'primary', size: 'sm', onclick: () => (location.href = `/api/jobs/${job.id}/wanted.json`) }),
      button('Copy fetch command', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => copyText(`python3 ~/airlock.py fetch ~/Downloads/wanted.json --search ~/Music --send ${base} --code ${s.code}`) }),
    ),
  );
}

// ------------------------------------------------------------------ rescue
function rescueCard() {
  const s = state.status;
  const folder = h('input.input', { value: s.dest, placeholder: 'C:\\Users\\you\\Music\\Ableton\\Projects' });
  const reroot = h('input', { type: 'checkbox', checked: true });
  const run = async () => {
    try { const r = await api.post('/api/airlock/rescue', { folder: folder.value, reroot: reroot.checked }); follow(r.job); await refresh(); }
    catch (e) { toast(e.message, 'bad'); }
  };
  return h('div.card.prism-edge',
    h('div.card-head', h('h3', h('span.step', '1'), 'Rescue projects already on this PC')),
    h('p.dim', 'For the projects that came over broken last time. Airlock reads every Live document in the folder, checks each sample reference against the project, your User Library, Packs and Core Library on this PC, and lists exactly what is missing — then builds a wanted-list the Mac can fulfil.'),
    h('div.field', h('label', 'Folder of projects (or one project)'), folder),
    h('label.toggle', { style: { marginTop: '0.8rem' } }, reroot, 'Re-root absolute paths to this PC while scanning (originals kept in _airlock/originals)'),
    h('div.row', { style: { marginTop: '1rem' } }, button('Scan', { shape: 'blob', kind: 'primary', onclick: run })),
  );
}

// ------------------------------------------------------------------ how it works
function howCard() {
  return h('div.stack.how',
    h('div.card',
      h('h3', 'Why samples went missing last time'),
      h('div.why-grid', { style: { marginTop: '1rem' } },
        why('Collect All and Save has checkboxes', 'Factory Packs and User Library are off unless you tick them. Anything from a Pack, your User Library, or dragged in from another project stays where it was — on the Mac.', 'Airlock resolves every reference itself and bundles all of it.'),
        why('Already-missing files stay missing', 'If Live showed a sample as missing (orange), Collect silently skips it. The zip looks complete; the track is not.', 'Airlock refuses to pack until they are found (or you pass --allow-missing knowingly).'),
        why('Finder zips lie a little', 'Finder adds __MACOSX and ._ files, and Mac names with ":" , trailing dots, or odd unicode are illegal on Windows, so Explorer drops or renames them and Live loses the link.', 'Airlock zips with Python, sanitises names, and rewrites references to match.'),
        why('Audio Units don\'t exist on Windows', 'Every AU device shows up as a missing plugin on the PC; the track is silent or mangled.', 'The audit lists every AU so you can Freeze + Flatten before packing.'),
        why('Absolute paths point at the Mac', 'Live first tries the absolute path, then the relative one; a bad absolute path means a slow "searching" pass and sometimes a wrong match.', 'After unpacking, Airlock rewrites every absolute path to the PC location.'),
        why('Nothing told you what was missing', 'You only found out when you opened the set.', 'A manifest with a hash for every file is verified on arrival; the report says exactly what is and isn\'t there.'),
      ),
    ),
    h('div.card',
      h('h3', 'What happens, step by step'),
      h('ol',
        h('li', h('b', 'audit'), ' — reads every .als/.alc/.adg/.adv (gzipped XML), finds each <FileRef>, resolves it against the project, Packs, User Library, Core Library and any --search folders. Reports plugins (AU/VST/VST3/M4L) and frozen tracks. Changes nothing.'),
        h('li', h('b', 'pack'), ' — plans the zip: every project file (minus .DS_Store and friends), plus one copy of every external file into Samples/Imported. Rewrites the references inside copies of the Live documents (originals untouched). Makes every name Windows-safe and NFC. Hashes every file while writing. Adds airlock-manifest.json and a plain-text report.'),
        h('li', h('b', 'send'), ' — resumable 16 MB chunks over the LAN to this suite, guarded by the pairing code. Lands in the inbox; unpacks automatically.'),
        h('li', h('b', 'unpack'), ' — streams the zip with CRC checks, skips Mac junk, never overwrites an existing project folder, verifies every manifest hash, re-roots absolute paths, audits what resolves on this PC, and writes _airlock/pc-report.json into each project.'),
        h('li', h('b', 'rescue / fetch'), ' — for anything still missing (or projects from the old transfers), the PC writes wanted.json; the Mac runs fetch, which finds those files and sends a patch that drops them in and re-points the references.'),
      ),
    ),
  );
}
function why(title, text, fix) { return h('div.why', h('b', title), h('span', text), h('span.fix', '→ ' + fix)); }
