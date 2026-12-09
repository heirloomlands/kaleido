// Saber Cut deflect physics, shared by the page (live preview, hand editing) and the server (Auto mode).
// makePhysics(ctx) binds it to one video: ctx = { comp(): {width, height, duration}, crop(): [x0,y0,x1,y1], cam(): frame heights,
// fps(): frames per second, cadence(): the cadence profile in use or null }. Pure maths, no DOM.
export const r3 = (n) => Math.round(n * 1000) / 1000;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
/** A cue's three moments: s = the bolt appears, m = it lands / meets the blade, e = the ricochet ends. */
export function times(c) {
  const s = c.t, m = c.t + (c.dur || 0.28);
  return { s, m, e: c.kind === 'deflect' ? m + (c.out || (c.dur || 0.28) * 0.8) : m };
}
export const SWING_FR = 2;                                      // the swing is marked this many frames after the impact
export const PHYS_DEFAULT = { bounce: 0.9, slide: 0.85 };
export const D3_DEFAULT = { fromZ: 0, tilt: 0, face: 0, swingZ: 0, viaZ: 0 };
export const CAM_DEFAULT = 2.5;
export const MIN_OUT_SPEED = 0.85;                              // a ricochet keeps at least this much of the bolt's speed
export const MAX_RICOCHET = 0.7;                                // seconds; a ricochet is out of the shot by then                                 // camera distance from the subject, in frame heights

export function makePhysics(ctx) {
  const fpsOf = () => ctx.fps() || 30;
  // A deflect is billiards in three dimensions: a bolt striking a moving cylinder (the blade). The world is measured in
  // frame heights: x to the right, y down, z out of the screen towards the camera. The subject (and the blade at the
  // moment of impact) stands on the plane z = 0; the camera sits CAM_Z frame heights in front of it, looking in. A
  // point's picture position is its x, y pulled towards the centre of the frame by perspective: nearer points spread
  // out and grow, farther ones shrink towards the vanishing point. With every depth control at 0 this is exactly the
  // flat (2D) billiards it used to be.
  //
  // The bounce, in the blade's own frame of reference: subtract the blade's velocity at the contact point, split the
  // bolt's velocity into the part along the surface normal and the part in the surface (the slide), reverse the normal
  // part scaled by the bounce factor, scale the slide by the slide factor, add the blade's velocity back. The surface
  // normal is perpendicular to the blade's axis; which way round the cylinder it points (towards the camera, away, or
  // sideways in the picture) depends on which face of the blade the bolt struck. A blade tilted towards the lens, a hit
  // on its near face, or a swing towards the camera all send the bolt out of the picture plane: at the viewer (through
  // the fourth wall) or away behind the subject.
  const V = {
    sub: (a, b) => a.map((x, i) => x - b[i]), add: (a, b) => a.map((x, i) => x + b[i]), mul: (a, k) => a.map((x) => x * k),
    dot: (a, b) => a.reduce((s, x, i) => s + x * b[i], 0), len: (a) => Math.hypot(...a),
    unit: (a) => { const l = Math.hypot(...a) || 1; return a.map((x) => x / l); },
    lerp: (a, b, f) => a.map((x, i) => x + (b[i] - x) * f),
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  };
  const aspect = () => { const c = ctx.comp(); return c?.width && c?.height ? c.width / c.height : 16 / 9; };
  const toU = (p) => [p[0] * aspect(), p[1]];              // frame fractions → frame heights
  const fromU = (u) => [u[0] / aspect(), u[1]];
  const deg = (r) => (r * 180) / Math.PI, rad = (d) => (d * Math.PI) / 180;
  const d3Of = (c) => ({ ...D3_DEFAULT, ...(c.d3 || {}) });
  const camZ = () => ctx.cam() || CAM_DEFAULT;
  const is3D = (c) => { const d = d3Of(c); return !!(d.fromZ || d.tilt || d.face || d.swingZ || (c.viaHand ? d.viaZ : c.via3 && Math.abs(c.via3[2]) > 1e-4)); };
  // perspective: how much bigger a thing at depth z looks than the same thing on the subject plane
  const scaleAt = (z) => camZ() / Math.max(1e-3, camZ() - z);
  const centreU = () => [0.5 * aspect(), 0.5];
  /** World point (frame heights, z) → picture point (frame fractions) and its perspective scale. */
  function project(P) {
    const s = scaleAt(P[2]), c0 = centreU();
    return { p: fromU([c0[0] + (P[0] - c0[0]) * s, c0[1] + (P[1] - c0[1]) * s]), s, z: P[2] };
  }
  /** Picture point (frame fractions) at depth z → world point. */
  function unproject(p, z) {
    const s = scaleAt(z), c0 = centreU(), u = toU(p);
    return [c0[0] + (u[0] - c0[0]) / s, c0[1] + (u[1] - c0[1]) / s, z];
  }
  const A3 = (c) => unproject(c.from, d3Of(c).fromZ);
  const B3 = (c) => [...toU(c.to), 0];
  function C3(c) {
    if (c.via3 && !c.viaHand) return c.via3;
    return c.via ? unproject(c.via, d3Of(c).viaZ) : null;
  }
  /** The blade at impact: its axis (tilted towards the camera by `tilt`), the surface normal at the struck face, where along it (0 hilt … 1 tip) the bolt hit. */
  function bladeGeom(c) {
    if (!c.blade || !c.to || !c.from) return null;
    const h0 = toU(c.blade[0]), t0 = toU(c.blade[1]), d = V.sub(t0, h0);
    if (V.len(d) < 1e-3) return null;
    const d3 = d3Of(c), t2 = V.unit(d), phi = rad(clamp(d3.tilt, -80, 80));
    const t = [t2[0] * Math.cos(phi), t2[1] * Math.cos(phi), Math.sin(phi)];
    // the face that meets the bolt: start from the in-picture normal on the side the bolt comes from…
    let n2 = [-t2[1], t2[0], 0];
    const toward = V.sub(A3(c), B3(c));
    if (V.dot(n2, toward) < 0) n2 = V.mul(n2, -1);
    const n0 = V.unit(V.sub(n2, V.mul(t, V.dot(n2, t))));
    // …then turn it round the blade by `face` degrees (positive = the face towards the camera)
    let b = V.cross(t, n0); if (b[2] < 0) b = V.mul(b, -1);
    const th = rad(clamp(d3.face, -85, 85));
    const n = V.add(V.mul(n0, Math.cos(th)), V.mul(b, Math.sin(th)));
    const f = clamp(V.dot(V.sub(toU(c.to), h0), d) / V.dot(d, d), 0, 1);
    return { t, n, f };
  }
  /** How fast the struck point of the blade was moving: across the picture from the swing marked SWING_FR frames later, and towards the camera by `swingZ`. */
  function bladeVel(c, geo) {
    if (!c.swing || !geo) return [0, 0, 0];
    const at0 = V.lerp(toU(c.blade[0]), toU(c.blade[1]), geo.f), at1 = V.lerp(toU(c.swing[0]), toU(c.swing[1]), geo.f);
    const v2 = V.mul(V.sub(at1, at0), fpsOf() / SWING_FR);
    const sz = rad(clamp(d3Of(c).swingZ, -80, 80));
    return [v2[0], v2[1], V.len(v2) * Math.tan(sz)];
  }
  function vIn(c) { const T = times(c); return V.mul(V.sub(B3(c), A3(c)), 1 / Math.max(1e-3, T.m - T.s)); }
  const where = (v) => (Math.abs(v[2]) < 0.15 * V.len(v) ? 'across the picture' : v[2] > 0 ? 'towards the camera' : 'away, behind the subject');
  /** Everything about one deflect: when it struck, how fast and at what angle it came in and went out, and the two factors. */
  function impactOf(c) {
    if (c.kind !== 'deflect' || !c.from || !c.to) return null;
    const T = times(c), geo = bladeGeom(c);
    const out = { t: r3(T.m), frame: Math.round(T.m * fpsOf()), flight: r3(T.m - T.s), ricochet: r3(T.e - T.m) };
    if (!geo) return out;
    const vin = vIn(c), vb = bladeVel(c, geo), vr = V.sub(vin, vb);
    const ni = V.dot(vr, geo.n), tin = V.sub(vr, V.mul(geo.n, ni)), tu = V.len(tin) > 1e-6 ? V.unit(tin) : null;
    Object.assign(out, { at: r3(geo.f), vin: r3(V.len(vin)), blade: r3(V.len(vb)), swing: !!c.swing, angleIn: Math.round(deg(Math.atan2(V.len(tin), Math.abs(ni)))), d3: is3D(c) });
    const C = C3(c);
    if (C) {
      const vout = V.mul(V.sub(C, B3(c)), 1 / Math.max(1e-3, T.e - T.m)), vo = V.sub(vout, vb);
      const no = V.dot(vo, geo.n), tout = V.sub(vo, V.mul(geo.n, no));
      Object.assign(out, { vout: r3(V.len(vout)), angleOut: Math.round(deg(Math.atan2(V.len(tout), Math.abs(no)))), heading: where(vout), vz: r3(vout[2]),
        bounce: Math.abs(ni) > 1e-3 ? r3(-no / ni) : null, slide: tu && V.len(tin) > 0.05 * V.len(vr) ? r3(V.dot(tout, tu) / V.len(tin)) : null });
    }
    return out;
  }
  function physParams() {
    const p = ctx.cadence()?.stats?.physics;
    return { bounce: p?.bounce?.p50 ?? PHYS_DEFAULT.bounce, slide: p?.slide?.p50 ?? PHYS_DEFAULT.slide, from: p ? ctx.cadence().name : null };
  }
  /**
   * Sets C and the ricochet's end from the physics. The bolt leaves the blade in 3D and flies until it is out of the
   * picture, has passed the camera (through the fourth wall), or has dwindled far behind the subject.
   */
  function bounce(c) {
    const geo = bladeGeom(c); if (!geo) return false;
    const T = times(c), { bounce: e, slide: k } = physParams();
    const vin = vIn(c), vb = bladeVel(c, geo), vr = V.sub(vin, vb), vn = V.dot(vr, geo.n);
    let vout = V.add(V.add(V.mul(geo.n, -e * vn), V.mul(V.sub(vr, V.mul(geo.n, vn)), k)), vb);
    if (V.len(vout) < 0.05) vout = V.mul(geo.n, Math.sign(-vn || 1) * 0.5 * V.len(vin));
    // a bolt is energy, not a ball: it leaves the blade nearly as fast as it came (never a slow drift away)
    const keep = MIN_OUT_SPEED * V.len(vin); if (V.len(vout) < keep) vout = V.mul(V.unit(vout), keep);
    const B = B3(c), end = traceOut(B, vout);
    c.via3 = end.P.map(r3);
    c.via = end.p.map(r3);
    const D = ctx.comp()?.duration || 1e9;
    c.out = r3(clamp(end.t, 2 / fpsOf(), Math.max(2 / fpsOf(), Math.min(MAX_RICOCHET, D - T.m))));
    c.exit = end.why;
    c.phys = true; c.viaHand = false;
    return true;
  }
  /** Follows a ray from P0 at velocity v until the bolt is gone from the shot; returns where, when and why. */
  function traceOut(P0, v) {
    const cp = ctx.crop() || [0, 0, 1, 1], m = 0.04, dt = 1 / (fpsOf() * 4), Zc = camZ();
    const inside = (p) => p[0] >= cp[0] - m && p[0] <= cp[2] + m && p[1] >= cp[1] - m && p[1] <= cp[3] + m;
    let last = { P: P0, ...project(P0), t: 0 };
    for (let t = dt; t <= MAX_RICOCHET; t += dt) {
      const P = V.add(P0, V.mul(v, t));
      if (P[2] > Zc * 0.6) return { ...last, P: last.P, t, why: 'past the camera' };        // through the fourth wall
      if (P[2] < -3 * Zc) return { P, ...project(P), t, why: 'into the distance' };
      const pr = project(P);
      if (!inside(pr.p)) return { P, ...pr, t, why: 'out of the picture' };
      last = { P, ...pr, t };
    }
    return { ...last, why: `gone after ${MAX_RICOCHET} s` };
  }
  /**
   * A leg of a bolt sampled along its flight: picture position, perspective scale and depth at each step. Used by the
   * preview and handed to the EffectCraft build, which draws the bolt from these samples (so the two agree).
   */
  function legSamples(P0, P1, t0, t1, n = 16) {
    const out = [];
    for (let i = 0; i <= n; i++) { const f = i / n, P = V.lerp(P0, P1, f), pr = project(P); out.push({ t: r3(t0 + (t1 - t0) * f), p: pr.p.map((x) => Math.round(x * 1e4) / 1e4), s: r3(pr.s), z: r3(P[2]) }); }
    return out;
  }
  /** The 3D legs of a cue (incoming and, for a deflect, the ricochet), or null for a flat cue. */
  function legsOf(c) {
    if (!c.from || !c.to || !is3D(c)) return null;
    const T = times(c), legs = [{ leg: 'in', samples: legSamples(A3(c), B3(c), T.s, T.m) }];
    const C = c.kind === 'deflect' ? C3(c) : null;
    if (C) legs.push({ leg: 'out', samples: legSamples(B3(c), C, T.m, T.e) });
    return legs;
  }
  return { V, aspect, toU, fromU, deg, rad, d3Of, camZ, is3D, scaleAt, project, unproject, A3, B3, C3, bladeGeom, bladeVel, vIn, where, impactOf, physParams, bounce, traceOut, legSamples, legsOf, times, fpsOf };
}
