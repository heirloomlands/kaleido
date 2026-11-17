// Kaleido shell: hash router + the side-popping menu.
import { h, clear } from './lib/ui.js';
import { api } from './lib/api.js';
import * as home from './pages/home.js';
import * as airlock from './pages/airlock.js';
import * as settings from './pages/settings.js';
import * as equalizer from './pages/equalizer.js';
import * as decks from './pages/decks.js';
import * as rack from './pages/rack.js';
import * as saber from './pages/saber.js';

export const suite = { name: 'Kaleido' };

const PAGES = [
  { path: '/', label: 'Home', glyph: '◈', page: home },
  { path: '/airlock', label: 'Airlock', glyph: '⟁', page: airlock, hint: 'Mac → PC' },
  { path: '/equalizer', label: 'Equalizer', glyph: '≋', page: equalizer, hint: 'EQ Eight' },
  { path: '/decks', label: 'Decks', glyph: '◎', page: decks, hint: 'two + mixer' },
  { path: '/rack', label: 'Rack', glyph: '▤', page: rack, hint: 'devices' },
  { path: '/saber', label: 'Saber Cut', glyph: '⚔', page: saber, hint: 'EffectCraft' },
  { path: '/settings', label: 'Settings', glyph: '⚙', page: settings },
];

const app = document.getElementById('app');
const orb = document.getElementById('menu-orb');
const menu = document.getElementById('menu');
const veil = document.getElementById('menu-veil');
let cleanup = null;

function currentPath() {
  const raw = location.hash.replace(/^#/, '') || '/';
  return raw.split('?')[0];
}

function renderMenu() {
  clear(menu);
  const cur = currentPath();
  PAGES.forEach((p, i) => {
    const a = h('a', { href: '#' + p.path, class: `${p.path === cur ? 'active' : ''} ${p.soon ? 'soon' : ''}`, style: { '--d': `${i * 45}ms` }, onclick: () => setMenu(false) },
      h('span.glyph', p.glyph), p.label, p.hint ? h('span.tag', p.hint) : h('span.idx', String(i + 1).padStart(2, '0')));
    if (p.soon) a.removeAttribute('href');
    menu.append(a);
  });
}

function setMenu(open) {
  menu.classList.toggle('open', open);
  veil.classList.toggle('open', open);
  orb.setAttribute('aria-expanded', String(open));
  menu.setAttribute('aria-hidden', String(!open));
}

orb.addEventListener('click', () => setMenu(!menu.classList.contains('open')));
veil.addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input, textarea, select')) return;
  if (e.key === 'Escape') setMenu(false);
  if (e.key.toLowerCase() === 'm') setMenu(!menu.classList.contains('open'));
  const n = Number(e.key);
  if (n >= 1 && n <= PAGES.length && !PAGES[n - 1].soon && menu.classList.contains('open')) { location.hash = PAGES[n - 1].path; setMenu(false); }
});

async function route() {
  const path = currentPath();
  const entry = PAGES.find((p) => p.path === path && !p.soon) || PAGES[0];
  setMenu(false);
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  clear(app);
  app.classList.remove('app'); void app.offsetWidth; app.classList.add('app'); // replay the page-in animation
  document.title = `${entry.label === 'Home' ? '' : entry.label + ' · '}${suite.name}`;
  cleanup = await entry.page.mount(app, { suite });
  renderMenu();
}

window.addEventListener('hashchange', route);
api.get('/api/suite').then((s) => { suite.name = s.name || suite.name; route(); }).catch(route);
