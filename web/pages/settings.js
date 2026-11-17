import { h, button, toast } from '../lib/ui.js';
import { api } from '../lib/api.js';

export async function mount(el) {
  const s = await api.get('/api/airlock/status');
  const lib = await api.get('/api/library').catch(() => ({ folders: [], count: 0 }));
  const dest = h('input.input', { value: s.dest });
  const inbox = h('input.input', { value: s.inbox });
  const roots = h('textarea.input', { value: (s.roots.searchRoots || []).join('\n'), placeholder: 'D:\\Samples\nE:\\Old Mac backup\\Music' });
  const auto = h('input', { type: 'checkbox', checked: s.autoUnpack });
  const folders = h('textarea.input', { value: (lib.folders || []).join('\n'), placeholder: 'C:\\Users\\you\\Music\nD:\\DJ\\Tracks' });

  const save = async () => {
    await api.post('/api/airlock/settings', { dest: dest.value, inbox: inbox.value, searchRoots: roots.value.split('\n').map((x) => x.trim()).filter(Boolean), autoUnpack: auto.checked });
    toast('Saved', 'ok');
  };
  const saveLib = async () => {
    const r = await api.post('/api/library/settings', { folders: folders.value.split('\n') });
    const n = await api.get('/api/library?rescan=1');
    toast(`Saved · ${n.count} tracks found under ${r.folders.length} folder${r.folders.length === 1 ? '' : 's'}`, 'ok');
  };
  const newCode = async () => { await api.post('/api/airlock/settings', { newCode: true }); toast('New pairing code — re-copy the command on the Airlock page', 'ok'); };

  el.append(
    h('div.page-head', h('div.eyebrow.prism', 'suite'), h('h2', 'Settings'), h('p', 'Where things land on this PC, where the music lives, and where Live keeps its content here. Saber Cut has its own settings on its Connect tab.')),
    h('div.grid.two',
      h('div.card.stack',
        h('h3', 'Music library'),
        h('p.muted', `Every audio file under these folders shows up in the Decks, the Equalizer and the Rack. ${lib.count} tracks right now. Nothing is copied or changed.`),
        h('div.field', h('label', 'Folders to scan (one per line)'), folders),
        h('div.row', button('Save and rescan', { shape: 'blob', kind: 'primary', onclick: saveLib })),
      ),
      h('div.card.stack',
        h('h3', 'Airlock folders'),
        h('div.field', h('label', 'Projects land in'), dest),
        h('div.field', h('label', 'Inbox for incoming zips'), inbox),
        h('div.field', h('label', 'Extra folders to search when a sample is missing (one per line)'), roots),
        h('label.toggle', auto, 'Unpack automatically when a bundle arrives'),
        h('div.row', button('Save', { shape: 'blob', kind: 'primary', onclick: save }), button('New pairing code', { shape: 'shard', kind: 'ghost', size: 'sm', onclick: newCode })),
      ),
      h('div.card.stack',
        h('h3', 'Live content found on this PC'),
        h('p.muted', 'Used to resolve references after unpacking. Pack and Core Library samples that were bundled from the Mac still travel with the project; these just tell Airlock what is already here.'),
        rootList('User Library', s.roots.userLibrary),
        rootList('Factory Packs', s.roots.packs),
        rootList('Core Library', s.roots.core),
        h('p.muted', { style: { marginTop: '0.5rem' } }, 'Edit data/config.json to add more.'),
      ),
    ),
  );
  return () => {};
}

function rootList(label, items) {
  return h('div.field', h('label', label), items?.length ? h('div.chips', items.map((r) => h('span.chip', r))) : h('span.muted', 'none found'));
}
