// Tiny DOM helpers. h('div.card#x', {onclick}, ...children)
export function h(tag, attrs = {}, ...children) {
  if (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { children.unshift(attrs); attrs = {}; }
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(name || 'div');
  for (const r of rest) { if (r[0] === '.') el.classList.add(r.slice(1)); else el.id = r.slice(1); }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list' && k !== 'form') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function button(label, { shape = 'blob', kind = '', size = '', onclick, title, disabled } = {}) {
  return h('button', { class: `btn shape-${shape} ${kind} ${size}`, onclick, title, disabled }, label);
}

export function toast(msg, kind = '') {
  const el = h('div', { class: `toast ${kind}` }, msg);
  document.getElementById('toasts').append(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .4s'; setTimeout(() => el.remove(), 400); }, 3600);
}

export function fmtBytes(n) {
  if (n === null || n === undefined) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i ? 1 : 0)} ${u[i]}`;
}

export function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleString();
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied', 'ok'); }
  catch { toast('Copy failed — select it by hand', 'bad'); }
}

export function code(lines) {
  const text = lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  const btn = button('copy', { shape: 'leaf', kind: 'ghost', size: 'sm', onclick: () => copyText(text) });
  btn.classList.add('copy');
  return h('div.code', h('pre', lines.map((l, i) => [i ? '\n' : null, typeof l === 'string' ? l : h('span', { class: l.cls }, l.text)])), btn);
}

export function stat(value, label, kind = '') { return h('div', { class: `stat ${kind}` }, h('b', String(value)), h('span', label)); }

export function progressBar(job) {
  const pct = job.total ? Math.min(100, (100 * job.done) / job.total) : (job.status === 'done' ? 100 : 0);
  const bar = h('div', { class: `bar ${job.status !== 'running' ? 'done' : ''}` }, h('i', { style: { width: pct + '%' } }));
  const meta = h('div.bar-meta', h('span', `${job.phase || ''} · ${pct.toFixed(0)}%`), h('span.mono', job.detail || ''));
  return h('div', bar, meta);
}
