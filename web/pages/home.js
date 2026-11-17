import { h, button } from '../lib/ui.js';

const TOOLS = [
  { path: '/airlock', glyph: '⟁', name: 'Airlock', tag: 'tool 01', text: 'Mac → PC transfer chamber for Ableton Live projects. Resolves every reference, bundles what lives outside the project, verifies every byte on arrival, re-roots paths for Windows.' },
  { path: '/equalizer', glyph: '≋', name: 'Equalizer', tag: 'tool 02', text: 'EQ Eight as a desk: eight bands you drag, the sound before and after, stereo / L-R / M-S, 48 dB cuts, adaptive Q, audition, A/B, presets. Put the library, a file, the mic or another tab through it.' },
  { path: '/decks', glyph: '◎', name: 'Decks', tag: 'tool 03', text: 'Two decks and a mixer: hot cues, loops and rolls, slip, beat jump, sync, key lock, FX in time, key and tempo read from every file, a recorder, Trip, and Deck School with a guided tour.' },
  { path: '/rack', glyph: '▤', name: 'Rack', tag: 'tool 04', text: 'The Ableton stock devices rebuilt: Compressor, Auto Filter, Saturator, Echo, Reverb, Utility, Limiter, Gate, Auto Pan, Redux, Chorus, Phaser-Flanger, Drum Buss. Chain them, save racks, export the spec for the plugin port.' },
  { path: '/saber', glyph: '⚔', name: 'Saber Cut', tag: 'tool 05', text: 'Blaster fire for lightsaber videos. The shots are heard and seen, you aim them, Claude checks the plan against the picture, and ArtCraft EffectCraft renders beams, glow and sparks.' },
];

export async function mount(el, { suite }) {
  el.append(
    h('section.hero',
      h('div.eyebrow.prism', 'your studio · your rules'),
      h('h1', suite.name, h('br'), h('em', 'production suite')),
      h('p', 'One place for every bottleneck between an idea and a finished track, and a few things that are just fun. Five tools so far: moving Live projects off the old MacBook, an equalizer, two decks, a rack of devices, and a lightsaber video editor.'),
      h('div.row', button('Open the Decks', { shape: 'blob', kind: 'primary', size: 'lg', onclick: () => (location.hash = '/decks') }),
        button('Saber Cut', { shape: 'shard', kind: 'ghost', onclick: () => (location.hash = '/saber') })),
    ),
    h('section',
      h('div.eyebrow', 'tools'),
      h('div.grid.three', { style: { marginTop: '0.8rem' } },
        TOOLS.map((t) => h('div.card.prism-edge.tool',
          h('div.glyph', t.glyph),
          h('div.eyebrow', t.tag),
          h('h3', t.name),
          h('p', t.text),
          h('div', button('Enter', { shape: 'leaf', kind: 'primary', size: 'sm', onclick: () => (location.hash = t.path) })),
        )),
        h('div.card.dashed.tool.soon', h('div.glyph', '+'), h('h3', 'Next'), h('p', 'Multiband dynamics, a vocoder, stems, mastering checks, and the plugin port (see the Rack\'s Export tab).')),
      ),
    ),
  );
  return () => {};
}
