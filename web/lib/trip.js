// Trip: the whole screen goes psychedelic, drawn from the sound. Shared by the Decks, the Equalizer and the Rack.
//   createTrip({ analyser }) → { toggle(), on, dispose(), setScene(name), params }
// What switches on together:
//   1. a full-screen canvas behind the page: a feedback tunnel (each frame redrawn a touch bigger and turned, so it
//      repeats into itself), plus the chosen scene (a fractal ring, a tunnel, a mirrored spectrum bloom, a star warp)
//   2. body.tripping, which the stylesheets use to make the gear shimmer, breathe and cycle colour
//   3. two numbers handed to CSS each frame: --lvl (how hard the bass hits) and --th (a turning hue)
// A small VJ box in the corner has the sliders (mix, punch, speed, size, detail, colour, trails). Settings persist.
import { h, clear } from './ui.js';

const SCENES = {
  kaleido: { name: 'Kaleido', about: 'A ring of recursive branches, mirrored like a kaleidoscope, with rings on every kick.' },
  tunnel: { name: 'Tunnel', about: 'Shapes falling away into the distance, a new one on every beat.' },
  bloom: { name: 'Bloom', about: 'The spectrum, mirrored four ways, blooming out of the middle.' },
  warp: { name: 'Warp', about: 'Flying through stars. The bass is the throttle.' },
  grid: { name: 'Horizon', about: 'A neon grid running toward a sun that pulses with the bass.' },
};
const DEFAULTS = { mix: 1, intensity: 1, speed: 0.5, size: 0.5, detail: 0.5, hue: 300, trails: 0.82, mirror: 8, scene: 'kaleido' };
const KEY = 'kaleido:trip';

export function createTrip({ analyser, getLevel } = {}) {
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let P = { ...DEFAULTS };
  try { P = { ...P, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* fresh */ }
  const canvas = h('canvas.trip-canvas', { hidden: true, 'aria-hidden': 'true' });
  const g = canvas.getContext('2d');
  document.body.append(canvas);
  const fbuf = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  let on = false, raf = 0, rings = [], last = 0, hit = 0, box = null, stars = null, shapes = [], beatT = 0, bassAvg = 0;
  const state = { on: false, bass: 0, mid: 0, hi: 0, kick: 0 };

  function band(lo, hi) {
    if (!fbuf) return 0.25 + 0.2 * Math.sin(performance.now() / 700);
    let s = 0; for (let i = lo; i < hi; i++) s += fbuf[i]; return s / (hi - lo) / 255;
  }

  function size() {
    const W = Math.max(2, Math.ceil(innerWidth / 2)), H = Math.max(2, Math.ceil(innerHeight / 2));
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; g.fillStyle = '#05030a'; g.fillRect(0, 0, W, H); stars = null; }
    return [W, H];
  }

  function branch(len, depth, hu, spread, t) {
    if (depth > 6 || len < 2) return;
    g.strokeStyle = `hsla(${hu % 360},100%,${56 + depth * 4}%,${0.62 - depth * 0.07})`;
    g.lineWidth = Math.max(0.7, 3.2 - depth * 0.42);
    g.beginPath(); g.moveTo(0, 0); g.lineTo(len, 0); g.stroke();
    g.translate(len, 0);
    const sp = spread + 0.16 * Math.sin(t * 0.9 + depth * 1.3);
    g.save(); g.rotate(sp); branch(len * 0.72, depth + 1, hu + 17, spread, t); g.restore();
    g.save(); g.rotate(-sp); branch(len * 0.72, depth + 1, hu + 17, spread, t); g.restore();
  }

  function frame(now) {
    if (!on) return;
    raf = requestAnimationFrame(frame);
    const [W, H] = size(), cx = W / 2, cy = H / 2, t = now / 1000;
    if (fbuf) analyser.getByteFrequencyData(fbuf);
    const quiet = fbuf ? band(1, 40) < 0.02 : false;
    const bass = Math.min(1.4, (quiet ? 0.22 + 0.2 * Math.sin(t * 1.6) : band(1, 8)) * P.intensity);
    const mid = Math.min(1.4, (quiet ? 0.25 : band(8, 60)) * P.intensity), hi = quiet ? 0.1 : band(60, 220);
    bassAvg = bassAvg * 0.94 + bass * 0.06;
    const kick = bass - bassAvg > 0.12 && bass > 0.45 && now - hit > 220;
    if (kick) hit = now;
    state.bass = bass; state.mid = mid; state.hi = hi; state.kick = kick ? 1 : state.kick * 0.9;
    const hue0 = (t * 76 * P.speed + P.hue - 300 + 720) % 360;
    document.body.style.setProperty('--lvl', bass.toFixed(2)); document.body.style.setProperty('--th', hue0.toFixed(0));
    canvas.style.opacity = P.mix;

    // 1. the feedback tunnel
    g.globalCompositeOperation = 'source-over';
    g.save(); g.translate(cx, cy); g.rotate(0.004 + (bass - 0.2) * 0.02 * Math.sin(t * 0.5)); const sc = 1.012 + bass * 0.04; g.scale(sc, sc); g.translate(-cx, -cy);
    g.globalAlpha = 0.95; g.drawImage(canvas, 0, 0, W, H); g.restore(); g.globalAlpha = 1;
    g.fillStyle = `rgba(6,3,14,${Math.min(1, (0.05 + Math.max(0, 1 - bass) * 0.04) * (1.03 - P.trails) / 0.21)})`; g.fillRect(0, 0, W, H);

    g.globalCompositeOperation = 'lighter';
    const R = Math.min(W, H) * (0.17 + bass * 0.12) * (0.5 + P.size);
    if (P.scene === 'kaleido') {
      const SEG = 2 * Math.round(2 + P.detail * 4 + mid * 4), spread = 0.4 + mid * 0.75;
      for (let s = 0; s < SEG; s++) {
        g.save(); g.translate(cx, cy); g.rotate((s * Math.PI * 2) / SEG + t * 0.26 * P.speed); if (s % 2) g.scale(1, -1);
        g.translate(R * 0.12, 0); branch(R * 0.55, 0, hue0 + s * 11, spread, t); g.restore();
      }
    } else if (P.scene === 'tunnel') {
      if (kick || now - beatT > 60000 / 128) { beatT = now; shapes.push({ z: 1, n: 3 + Math.floor(Math.random() * 5), hu: hue0 + Math.random() * 60, rot: Math.random() * Math.PI }); }
      shapes = shapes.filter((s) => (s.z *= 1 - 0.03 * (0.5 + P.speed) - bass * 0.02) > 0.002);
      for (const s of shapes) {
        const r = (R * 0.2) / s.z; if (r > Math.hypot(cx, cy) * 1.5) continue;
        g.strokeStyle = `hsla(${s.hu % 360},100%,65%,${Math.min(0.8, s.z * 3)})`; g.lineWidth = 1 + (1 - s.z) * 4;
        g.beginPath(); for (let k = 0; k <= s.n; k++) { const a = s.rot + (k / s.n) * Math.PI * 2 + t * 0.2; const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r; k ? g.lineTo(x, y) : g.moveTo(x, y); } g.stroke();
      }
    } else if (P.scene === 'bloom') {
      const N = 48;
      for (let q = 0; q < 4; q++) {
        g.save(); g.translate(cx, cy); g.scale(q & 1 ? -1 : 1, q & 2 ? -1 : 1);
        g.beginPath(); g.moveTo(0, 0);
        for (let k = 0; k < N; k++) {
          const v = fbuf ? band(1 + k * 2, 3 + k * 2) : 0.3, a = (k / N) * (Math.PI / 2) * (0.8 + P.detail * 0.4), r = R * 0.5 + v * R * 2.2 * P.intensity;
          g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        }
        g.closePath(); g.fillStyle = `hsla(${(hue0 + q * 25) % 360},100%,62%,0.28)`; g.fill(); g.strokeStyle = `hsla(${(hue0 + 180) % 360},100%,72%,0.8)`; g.lineWidth = 1.5; g.stroke(); g.restore();
      }
    } else if (P.scene === 'warp') {
      if (!stars) stars = Array.from({ length: 260 }, () => ({ x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, z: Math.random() }));
      const spd = 0.004 + P.speed * 0.012 + bass * 0.03;
      for (const s of stars) {
        s.z -= spd; if (s.z <= 0.02) { s.x = Math.random() * 2 - 1; s.y = Math.random() * 2 - 1; s.z = 1; }
        const x = cx + (s.x / s.z) * cx * 0.8, y = cy + (s.y / s.z) * cy * 0.8, px = cx + (s.x / (s.z + spd * 4)) * cx * 0.8, py = cy + (s.y / (s.z + spd * 4)) * cy * 0.8;
        g.strokeStyle = `hsla(${(hue0 + s.z * 120) % 360},100%,${70 + (1 - s.z) * 30}%,${(1 - s.z) * 0.9})`; g.lineWidth = (1 - s.z) * 3 * (0.5 + P.size);
        g.beginPath(); g.moveTo(px, py); g.lineTo(x, y); g.stroke();
      }
    } else if (P.scene === 'grid') {
      const horizon = cy * 0.9;
      g.fillStyle = `hsla(${hue0 % 360},100%,60%,0.5)`; g.beginPath(); g.arc(cx, horizon, R * (0.6 + bass * 0.5), 0, Math.PI * 2); g.fill();
      g.strokeStyle = `hsla(${(hue0 + 160) % 360},100%,65%,0.6)`; g.lineWidth = 1;
      for (let k = -10; k <= 10; k++) { g.beginPath(); g.moveTo(cx + k * W * 0.05, horizon); g.lineTo(cx + k * W * 0.6, H); g.stroke(); }
      const off = (t * (0.3 + P.speed) + bass * 0.2) % 1;
      for (let k = 0; k < 14; k++) { const z = (k + off) / 14, y = horizon + z * z * (H - horizon); g.strokeStyle = `hsla(${(hue0 + 160) % 360},100%,65%,${0.15 + z * 0.6})`; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    }

    // 3. a ring for every bass hit (every scene)
    if (bass > 0.55 && bass - last > 0.07 && now - hit < 20) rings.push({ r: 4, hu: hue0 + 180 });
    last = bass;
    const far = Math.hypot(cx, cy);
    rings = rings.filter((o) => (o.r += 3 + bass * 6) < far);
    for (const o of rings) { g.strokeStyle = `hsla(${o.hu % 360},100%,66%,${Math.max(0, 0.7 - o.r / far)})`; g.lineWidth = 2 + bass * 4; g.beginPath(); g.arc(cx, cy, o.r, 0, Math.PI * 2); g.stroke(); }
    // 4. kaleidoscope mirror: redraw wedges of the frame around the middle
    if (P.mirror > 0 && !calm) {
      const n = P.mirror;
      g.globalCompositeOperation = 'lighter'; g.globalAlpha = 0.18;
      for (let k = 1; k < n; k++) { g.save(); g.translate(cx, cy); g.rotate((k * Math.PI * 2) / n); if (k % 2) g.scale(1, -1); g.translate(-cx, -cy); g.drawImage(canvas, 0, 0); g.restore(); }
      g.globalAlpha = 1;
    }
    // 5. on bright sounds, a slice of the picture is torn sideways
    g.globalCompositeOperation = 'source-over';
    if (hi > 0.34 && Math.random() < 0.5) { const sy = (Math.random() * H) | 0, sh = (6 + Math.random() * 26) | 0, dx = (Math.random() - 0.5) * 48; g.drawImage(canvas, 0, sy, W, sh, dx, sy, W, sh); }
  }

  function save() { try { localStorage.setItem(KEY, JSON.stringify(P)); } catch { /* full */ } }
  function vjBox() {
    const sliders = [['mix', 'Mix', 0, 1, 0.01], ['intensity', 'Punch', 0, 2, 0.01], ['speed', 'Speed', 0, 1.5, 0.01], ['size', 'Size', 0, 1, 0.01], ['detail', 'Detail', 0, 1, 0.01], ['hue', 'Colour', 0, 360, 1], ['trails', 'Trails', 0, 0.97, 0.01], ['mirror', 'Mirror', 0, 12, 2]];
    const b = h('div.vjbox',
      h('div.vjhead', h('b', 'VJ'), h('select.gsel', { onchange: (e) => { P.scene = e.target.value; shapes = []; save(); } },
        Object.entries(SCENES).map(([k, s]) => h('option', { value: k, selected: k === P.scene, title: s.about }, s.name))),
        h('button.gbtn.sm', { onclick: () => { P = { ...DEFAULTS, scene: P.scene }; save(); clear(b); b.replaceWith(vjBox()); } }, 'reset'),
        h('button.gbtn.sm.hot', { onclick: toggle }, 'off')),
      sliders.map(([k, label, min, max, step]) => h('label', h('span', label),
        h('input', { type: 'range', min, max, step, value: P[k], oninput: (e) => { P[k] = Number(e.target.value); save(); } }))),
    );
    return b;
  }
  function toggle(force) {
    on = force === undefined ? !on : !!force;
    state.on = on;
    canvas.hidden = !on;
    document.body.classList.toggle('tripping', on);
    if (on) { canvas.width = 0; box = vjBox(); document.body.append(box); raf = requestAnimationFrame(frame); }
    else { cancelAnimationFrame(raf); g.clearRect(0, 0, canvas.width, canvas.height); rings = []; shapes = []; box?.remove(); box = null; document.body.style.removeProperty('--lvl'); document.body.style.removeProperty('--th'); }
    return on;
  }
  return {
    toggle, get on() { return on; }, state, params: P, scenes: SCENES,
    dispose() { toggle(false); canvas.remove(); },
  };
}
