// Parametric rigid + flexible (TPU) joints for the Snapmaker U1.
//
// Every generator returns two solids that are meant to be printed together, in place:
//   rigid  -> printed with PLA / PETG / ... (extruder 1)
//   flex   -> printed with TPU (extruder 2)
// plus the numbers a maker needs before slicing (strain, stiffness, engagement ...) and a list of
// checks. The TPU is never glued to the rigid part: it is captured mechanically (dovetail keys,
// grooves), because TPU does not bond to PLA or PETG.
//
// Units: mm, degrees, MPa, N. All joints print flat on the bed without supports.

import { Mesh } from './mesh.js';
import { extrudePolygon, triangulate } from './shapes.js';

export const TPU_MODULUS = 30; // MPa, typical TPU 95A at small strain (rough: the datasheets say 26-80)
export const STRAIN_LIMIT = 0.40; // keep the working strain below 40 % for a long fatigue life
export const STRAIN_WARN = 0.25;
export const BED = { x: 270, y: 270, z: 270 }; // Snapmaker U1 printable volume

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const f2 = (v) => Math.round(v * 100) / 100;

// Layer heights. A print starts with a thicker first layer (the U1 presets use 0.25 mm for the
// 0.20 mm preset), so the top of the n-th layer is l0 + (n - 1) * lh. Heights that end inside the
// rigid part (web, pocket, TPU height) are put on a layer boundary, otherwise the last layer would
// be squashed into the rigid material.
export const layerTop = (n, lh, l0 = lh) => l0 + (n - 1) * lh;
export const layersFor = (h, lh, l0 = lh) => Math.max(1, Math.round((h - l0) / lh) + 1);
export const snapToLayers = (h, lh, l0 = lh) => layerTop(layersFor(h, lh, l0), lh, l0);
/** Largest layer boundary that is not above h. */
const layerTopBelow = (h, lh, l0 = lh) => layerTop(Math.max(1, Math.floor((h - l0) / lh + 1e-9) + 1), lh, l0);

// ---- mesh helpers ---------------------------------------------------------------------------

/** Mirror a mesh across the plane x = cx (keeps the solid outward-oriented). */
export function mirrorX(mesh, cx = 0) {
  const v = mesh.v.slice();
  for (let i = 0; i < v.length; i += 3) v[i] = 2 * cx - v[i];
  const t = mesh.t.slice();
  for (let i = 0; i < t.length; i += 3) { const a = t[i]; t[i] = t[i + 2]; t[i + 2] = a; }
  return new Mesh(v, t);
}

/**
 * Plate [x0,x1] x [y0,y1] x [z0,z1] with a dovetail pocket cut into its x = x1 face.
 * The pocket is a trapezoid in XY (mouth = [m0,m1] on the face, back = [b0,b1] at depth d) and is
 * open from z0 up to zp; above zp the plate is solid. One closed, manifold shell.
 */
export function notchedPlate(x0, x1, y0, y1, z0, zp, z1, m0, m1, b0, b1, d) {
  const out = [[x0, y0], [x1, y0], [x1, m0], [x1 - d, b0], [x1 - d, b1], [x1, m1], [x1, y1], [x0, y1]];
  const verts = [];
  for (const [x, y] of out) verts.push([x, y, z0]); // 0..7  bottom ring
  for (const [x, y] of out) verts.push([x, y, zp]); // 8..15 pocket ceiling ring
  const topIdx = [0, 1, 2, 5, 6, 7];
  for (const i of topIdx) verts.push([out[i][0], out[i][1], z1]); // 16..21 top ring
  const tris = [];
  for (const [a, b, c] of triangulate(out)) tris.push([a, c, b]); // bottom cap, facing down
  for (let i = 0; i < 8; i++) {
    const j = (i + 1) % 8;
    tris.push([i, j, 8 + j], [i, 8 + j, 8 + i]); // lower walls (incl. the pocket walls)
  }
  tris.push([10, 11, 12], [10, 12, 13]); // pocket ceiling, facing down
  for (let k = 0; k < 6; k++) {
    const k2 = (k + 1) % 6;
    const mA = 8 + topIdx[k], mB = 8 + topIdx[k2], tA = 16 + k, tB = 16 + k2;
    tris.push([mA, mB, tB], [mA, tB, tA]); // upper walls
  }
  tris.push([16, 17, 18], [16, 18, 19], [16, 19, 20], [16, 20, 21]); // top cap, facing up
  return Mesh.fromArrays(verts, tris);
}

/** z values of the triangles of a mesh above the vertical line through (x, y). */
function crossingsAbove(mesh, x, y) {
  const v = mesh.v, t = mesh.t, out = [];
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
    const ax = v[a], ay = v[a + 1], bx = v[b], by = v[b + 1], cx = v[c], cy = v[c + 1];
    const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(det) < 1e-14) continue;
    const u = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / det;
    const w = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / det;
    if (u < 0 || w < 0 || 1 - u - w < 0) continue;
    out.push(u * v[a + 2] + w * v[b + 2] + (1 - u - w) * v[c + 2]);
  }
  return out;
}

/** Point-in-mesh test (even-odd rule on a vertical ray; the meshes are closed solids). */
export function pointInMesh(mesh, x, y, z) {
  let n = 0;
  // the query point is shifted by a few microns: a point exactly on a cap diagonal would otherwise be missed
  for (const zt of crossingsAbove(mesh, x + 0.0137, y + 0.0071)) if (zt > z) n++;
  return n % 2 === 1;
}

/**
 * Volume that two solids have in common, sampled on a grid (step in XY, layer height in Z).
 * Two parts that are meant to be printed side by side must not overlap.
 */
export function overlapVolume(a, b, step = 0.5, lh = 0.2) {
  const ba = a.bbox(), bb = b.bbox();
  const x0 = Math.max(ba.min[0], bb.min[0]), x1 = Math.min(ba.max[0], bb.max[0]);
  const y0 = Math.max(ba.min[1], bb.min[1]), y1 = Math.min(ba.max[1], bb.max[1]);
  const z0 = Math.max(ba.min[2], bb.min[2]), z1 = Math.min(ba.max[2], bb.max[2]);
  if (x1 <= x0 || y1 <= y0 || z1 <= z0) return 0;
  const nx = Math.max(1, Math.ceil((x1 - x0) / step)), ny = Math.max(1, Math.ceil((y1 - y0) / step)), nz = Math.max(1, Math.ceil((z1 - z0) / lh));
  const sx = (x1 - x0) / nx, sy = (y1 - y0) / ny, sz = (z1 - z0) / nz;
  let count = 0;
  for (let i = 0; i < nx; i++) {
    const x = x0 + (i + 0.531) * sx; // off-centre samples: a point exactly on a cap diagonal would be missed
    for (let j = 0; j < ny; j++) {
      const y = y0 + (j + 0.517) * sy;
      const ca = crossingsAbove(a, x, y), cb = crossingsAbove(b, x, y);
      if (!ca.length || !cb.length) continue;
      for (let k = 0; k < nz; k++) {
        const z = z0 + (k + 0.5) * sz;
        let na = 0, nb = 0;
        for (const zt of ca) if (zt > z) na++;
        for (const zt of cb) if (zt > z) nb++;
        if (na % 2 === 1 && nb % 2 === 1) count++;
      }
    }
  }
  return count * sx * sy * sz;
}

// ---- checks ---------------------------------------------------------------------------------

function check(id, label, ok, value, hint = '', level = null) {
  return { id, label, ok, value, hint, level: level || (ok ? 'ok' : 'fail') };
}

function geometryChecks(rigid, flex, lh) {
  const out = [];
  for (const [name, mesh] of [['Rigid part', rigid], ['Flexible part', flex]]) {
    const m = mesh.welded().checkManifold();
    out.push(check('closed-' + name, `${name}: closed solid`, m.isManifold, m.isManifold ? `${mesh.triangleCount} triangles` : `${m.openEdges} open / ${m.nonManifoldEdges} bad edges`, m.isManifold ? '' : 'The mesh is not watertight: do not print this file.'));
  }
  const fv = Math.abs(flex.volume());
  const ov = overlapVolume(rigid, flex, 0.5, lh);
  out.push(check('overlap', 'Rigid and flexible parts do not overlap', ov < 0.002 * fv + 1e-6, `${ov.toFixed(2)} mm³`, ov < 0.002 * fv + 1e-6 ? '' : 'The two materials would be printed on top of each other.'));
  return out;
}

function sizeChecks(bb) {
  const dx = bb.max[0] - bb.min[0], dy = bb.max[1] - bb.min[1], dz = bb.max[2] - bb.min[2];
  return [check('bed', 'Fits the Snapmaker U1 build volume', dx <= BED.x && dy <= BED.y && dz <= BED.z, `${f2(dx)} × ${f2(dy)} × ${f2(dz)} mm`, 'The U1 prints up to 270 × 270 × 270 mm.')];
}

function finish(type, p, rigid, flex, extraChecks, metrics, lh, l0 = lh) {
  try {
    rigid = rigid.welded();
    flex = flex.welded();
  } catch (e) {
    return { type, params: p, layerHeight: lh, initialLayerHeight: l0, rigid: null, flex: null, bbox: null, ok: false, buildable: false, metrics, checks: [...extraChecks, check('build', 'Geometry can be built', false, String(e.message || e), 'Change the parameters that failed above.')] };
  }
  const bb = rigid.bbox();
  const fbb = flex.bbox();
  for (let k = 0; k < 3; k++) { bb.min[k] = Math.min(bb.min[k], fbb.min[k]); bb.max[k] = Math.max(bb.max[k], fbb.max[k]); }
  const checks = [...extraChecks, ...geometryChecks(rigid, flex, lh), ...sizeChecks(bb)];
  const rv = Math.abs(rigid.volume()), fv = Math.abs(flex.volume());
  const closed = checks.filter((c) => c.id.startsWith('closed') || c.id === 'overlap');
  if (closed.some((c) => !c.ok)) return { type, params: p, layerHeight: lh, initialLayerHeight: l0, rigid: null, flex: null, bbox: bb, ok: false, buildable: false, metrics, checks };
  return {
    type, params: p, layerHeight: lh, initialLayerHeight: l0, rigid, flex, bbox: bb, checks, buildable: true,
    ok: checks.every((c) => c.level !== 'fail'),
    metrics: { ...metrics, rigidVolume: rv, flexVolume: fv, size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]] },
  };
}

// ---- FlexHinge: living hinge ----------------------------------------------------------------

function buildHinge(p, lh, l0 = lh) {
  const a = p.plate, g = p.gap, L = p.length, T = p.thickness;
  // keep the geometry valid whatever the user asks for; every reduction is reported by a check
  const tWant = Math.max(snapToLayers(p.webThickness, lh, l0), layerTop(3, lh, l0)); // never fewer than 3 layers
  const t = Math.max(lh, layerTopBelow(Math.min(tWant, T - 0.6), lh, l0));
  const d = Math.min(p.keyDepth, a - 1);
  const w = clamp(p.webWidth, 2, L - 2);
  const f = Math.min(p.keyFlare, (L - w) / 2 - 0.5);
  const m0 = L / 2 - w / 2, m1 = L / 2 + w / 2, b0 = m0 - f, b1 = m1 + f;
  const left = notchedPlate(0, a, 0, L, 0, t, T, m0, m1, b0, b1, d);
  const right = mirrorX(left, a + g / 2);
  const web = extrudePolygon([[a - d, b0], [a, m0], [a + g, m0], [a + g + d, b0], [a + g + d, b1], [a + g, m1], [a, m1], [a - d, b1]], 0, t);
  const theta = (p.foldAngle * Math.PI) / 180;
  const radius = theta > 0 ? g / theta : Infinity;
  const strain = theta > 0 ? (t * theta) / (2 * g) : 0;
  const layers = Math.round((t - l0) / lh) + 1;
  const layerText = `${t.toFixed(2)} mm = ${layers} layers (first ${l0} mm, then ${lh} mm)`;
  const wMax = L - 2 * (p.keyFlare + 1);
  const checks = [
    check('layers', 'TPU web is at least 3 layers thick', layers >= 3, layerText, 'A TPU web of 1-2 layers tears along the layer lines. Use 0.6 mm or more at 0.2 mm layers.'),
    check('strain', `Bending strain at ${p.foldAngle}° is below ${Math.round(STRAIN_LIMIT * 100)} %`, strain <= STRAIN_LIMIT, `${(strain * 100).toFixed(0)} % (bend radius ${Number.isFinite(radius) ? radius.toFixed(1) + ' mm' : '∞'})`, 'Strain = thickness × angle / (2 × free length). Lengthen the free web, thin the web or fold less.', strain > STRAIN_LIMIT ? 'fail' : strain > STRAIN_WARN ? 'warn' : 'ok'),
    check('cover', 'Rigid cover above the key is at least 1 mm', T - t >= 1.0, `${(T - t).toFixed(1)} mm`, 'The plate must be thicker than the web so that the key is held down as well.'),
    check('web-fit', 'Web thickness fits under the plate top', t >= tWant - 1e-9, t >= tWant - 1e-9 ? `${t.toFixed(2)} mm (${p.webThickness} mm requested, ${p.webThickness < tWant - 1e-9 ? 'raised to 3 layers' : 'rounded to the layers'})` : `${tWant.toFixed(2)} mm needed, ${t.toFixed(2)} mm used`, 'A thicker web would leave no rigid material above the key. Make the plate thicker or the web thinner.'),
    check('key-depth', 'Key depth is at least 3 perimeters', d >= 1.2, d >= p.keyDepth - 1e-9 ? `${d.toFixed(1)} mm` : `${p.keyDepth} mm requested, ${d.toFixed(1)} mm used`, 'The pocket walls of the rigid part must be at least 1.2 mm (3 walls with a 0.4 mm nozzle).'),
    check('key-flare', 'Dovetail undercut is at least 0.5 mm per side', f >= 0.5, f >= p.keyFlare - 1e-9 ? `${f.toFixed(1)} mm` : `${p.keyFlare} mm requested, ${f.toFixed(1)} mm used`, 'The key must be wider at the back than at the mouth, otherwise the web can be pulled out.', f >= p.keyFlare - 1e-9 ? 'ok' : 'warn'),
    check('web-width', 'Web fits between the plate ends', p.webWidth <= wMax, p.webWidth <= wMax ? `${w.toFixed(1)} mm` : `${p.webWidth} mm requested, ${wMax.toFixed(1)} mm possible`, `With a key flare of ${p.keyFlare} mm the web can be at most ${wMax.toFixed(1)} mm wide on a ${L} mm hinge. The model uses ${w.toFixed(1)} mm.`, p.webWidth <= wMax ? 'ok' : 'warn'),
    check('plate-width', 'Plate is wider than the key', a >= d + 2, `${a.toFixed(1)} mm`, 'Leave at least 2 mm of plate behind the pocket.'),
  ];
  const metrics = {
    strain, bendRadius: radius, webLayers: layers, webThickness: t, webWidth: w,
    keyArea: 2 * d * t, // shear area of the two keys
    foldAngle: p.foldAngle,
  };
  return finish('hinge', p, Mesh.merge([left, right]), web, checks, metrics, lh, l0);
}

// ---- FlexSpring: serpentine TPU flexure between two plates ----------------------------------

/** Derived dimensions and the XY outline of the FlexSpring strip (exported for the tests). */
export function springGeometry(p, lh, l0 = lh) {
  const a = p.plate, g = p.gap, L = p.length, T = p.thickness, e = 0.6;
  const xa = a, xb = a + g;
  // keep the geometry valid whatever the user asks for; every change is reported by a check
  const hsWant = snapToLayers(p.flexHeight, lh, l0);
  const hs = Math.max(lh, layerTopBelow(Math.min(hsWant, T - 0.6), lh, l0));
  let n = Math.max(1, Math.round(p.folds) | 1); // odd number of arms
  const tWant = p.stripThickness;
  // G = g - t - 1.2 must be >= t + 1.0: the arms need a 0.8 mm gap and a 0.2 mm straight piece between the bends
  const tMax = (g - 2.2) / 2;
  const t = n > 1 ? Math.max(0.8, Math.min(tWant, tMax)) : tWant;
  const G = g - t - 2 * e; // distance between the bend centrelines on the two sides
  const f = Math.min(p.keyFlare, (L - 2 - t) / 2 - 0.5);
  const d = Math.min(p.keyDepth, a - 1);
  let pitch = p.pitch, pitchRaised = false, pitchCut = false;
  if (n > 1) {
    if (pitch < t + 0.8) { pitch = Math.ceil((t + 0.8) * 10) / 10; pitchRaised = true; } // the arms would fuse
    if (pitch > G - 0.2) { pitch = Math.floor((G - 0.2) * 10) / 10; pitchCut = true; } // the bends would not fit in the gap
  }
  const nWant = n;
  while (n > 1 && (n - 1) * pitch + t + 2 * f > L - 2) n -= 2;
  const span = (n - 1) * pitch;
  const ys = L / 2 - span / 2, ye = L / 2 + span / 2;
  const half = t / 2;
  const Rb = pitch / 2; // bend radius (centreline)
  const xa2 = xa + half + e, xb2 = xb - half - e;
  const ARC = 12;
  // one side of the strip: the mouth corner, then the bends (as arcs), then the other mouth corner
  const side = (sign) => {
    const out = [[xa, ys + sign * half]];
    for (let k = 0; k < n - 1; k++) {
      const rightEnd = k % 2 === 0;
      const cx = rightEnd ? xb2 - Rb : xa2 + Rb, cy = ys + k * pitch + Rb;
      const sweep = rightEnd ? 1 : -1;
      const r = Rb - sweep * sign * half;
      for (let i = 0; i <= ARC; i++) {
        const th = ((-90 + (sweep * 180 * i) / ARC) * Math.PI) / 180;
        out.push([cx + r * Math.cos(th), cy + r * Math.sin(th)]);
      }
    }
    out.push([xb, ye + sign * half]);
    // drop coincident consecutive points (they would break the ear clipping)
    return out.filter((p, i) => i === 0 || Math.hypot(p[0] - out[i - 1][0], p[1] - out[i - 1][1]) > 1e-6);
  };
  const poly = [
    ...side(-1),
    [xb + d, ye - half - f], [xb + d, ye + half + f],
    ...side(1).reverse(),
    [xa - d, ys + half + f], [xa - d, ys - half - f],
  ];
  return { poly, a, g, L, T, hs, hsWant, n, nWant, t, tWant, tMax, G, f, d, pitch, pitchRaised, pitchCut, span, ys, ye, half, Rb, xa, xb, xa2, xb2, La: n === 1 ? g : Math.max(0, G - pitch) };
}

function buildSpring(p, lh, l0 = lh) {
  const { poly, a, g, L, T, hs, hsWant, n, nWant, t, tWant, tMax, G, f, d, pitch, pitchRaised, pitchCut, span, ys, ye, half, Rb, La } = springGeometry(p, lh, l0);
  const flex = extrudePolygon(poly, 0, hs);
  const left = notchedPlate(0, a, 0, L, 0, hs, T, ys - half, ys + half, ys - half - f, ys + half + f, d);
  // the right plate is a mirrored plate with its own pocket at ye (the two keys are not at the same height)
  const right = mirrorX(notchedPlate(-(2 * a + g), -(a + g), 0, L, 0, hs, T, ye - half, ye + half, ye - half - f, ye + half + f, d), 0);
  // mechanics: the arms are fixed-guided beams (the bends are short and stiff); energy method
  const Le3 = n === 1 ? g ** 3 : La ** 3 + 3 * La * La * Math.PI * Rb + 18 * Math.PI * Rb ** 3;
  const b = hs;
  const k = (TPU_MODULUS * b * t ** 3) / (n * Le3); // N/mm
  const travel = Math.min(p.travel, g / 2);
  const strain = (3 * t * travel * (La + 8 * Rb)) / (n * Le3);
  const force = k * travel;
  const armGap = n === 1 ? Infinity : pitch - t;
  const keySpan = span + t + 2 * f;
  const checks = [
    check('folds', 'Odd number of arms', Math.round(p.folds) % 2 === 1, n === nWant ? `${n} arm${n > 1 ? 's' : ''}` : `${p.folds} requested, ${n} used`, 'An even number would end the last arm on the wrong side; the model uses the nearest odd number that fits.', Math.round(p.folds) % 2 === 1 ? (n === nWant ? 'ok' : 'fail') : 'warn'),
    check('keys', 'Both keys fit on the plates', keySpan <= L - 2, `${keySpan.toFixed(1)} of ${L} mm`, 'The arms need more room than the plates have. Use fewer arms, a shorter pitch or longer plates.'),
    check('gap', 'Free gap is wide enough for the arms', n === 1 || t >= tWant - 1e-9, `${G.toFixed(1)} mm between the bends`, `With a gap of ${g} mm the strip can be at most ${Math.max(0.8, tMax).toFixed(1)} mm thick.`),
    check('arms', 'Arms do not fuse together', armGap >= 0.8, Number.isFinite(armGap) ? `${armGap.toFixed(1)} mm between arms` : 'single arm', 'TPU arms closer than 0.8 mm fuse and the spring becomes rigid. Increase the pitch or thin the strip.', pitchRaised ? 'fail' : armGap >= 0.8 ? 'ok' : 'warn'),
    check('pitch', 'Pitch fits in the gap', !pitchCut, pitchCut ? `${p.pitch} mm requested, ${pitch} mm used` : `${pitch} mm`, 'The pitch cannot be larger than the distance between the bends. Increase the gap.', pitchCut ? 'warn' : 'ok'),
    check('cover', 'Rigid cover above the keys is at least 1 mm', T - hs >= 1.0, `${(T - hs).toFixed(1)} mm`, 'The plate must be thicker than the flexure so that the keys are held down.'),
    check('flex-height', 'TPU height fits under the plate top', hs >= hsWant - 1e-9, hs >= hsWant - 1e-9 ? `${hs.toFixed(2)} mm (${Math.round((hs - l0) / lh) + 1} layers)` : `${hsWant.toFixed(2)} mm needed, ${hs.toFixed(2)} mm used`, 'Make the plate thicker or the TPU lower.'),
    check('strain', `Strain at ${travel.toFixed(1)} mm travel is below ${Math.round(STRAIN_LIMIT * 100)} %`, strain <= STRAIN_LIMIT, `${(strain * 100).toFixed(0)} %`, 'Reduce the travel, thin the strip or add arms.', strain > STRAIN_LIMIT ? 'fail' : strain > STRAIN_WARN ? 'warn' : 'ok'),
    check('travel', 'Travel is within half the gap', p.travel <= g / 2, `${p.travel.toFixed(1)} mm of ${(g / 2).toFixed(1)} mm`, 'Beyond half the gap the arms touch the plates.', p.travel <= g / 2 ? 'ok' : 'warn'),
    check('strip', 'Strip is at least 3 perimeters thick', t >= 1.2, t >= tWant - 1e-9 ? `${t.toFixed(1)} mm` : `${tWant} mm requested, ${t.toFixed(1)} mm used`, 'With a 0.4 mm nozzle a TPU strip thinner than 1.2 mm has fewer than 3 walls.'),
  ];
  const metrics = { stiffness: k, force, strain, travel, segments: n, armLength: La, bendRadius: n === 1 ? 0 : Rb, flexHeight: hs, armGap, pitch, stripThickness: t };
  return finish('spring', p, Mesh.merge([left, right]), flex, checks, metrics, lh, l0);
}

// ---- FlexGrip: TPU sleeve over a rigid core -------------------------------------------------

function buildGrip(p, lh, l0 = lh) {
  const L = p.length, w = p.width, h = snapToLayers(p.height, lh, l0), s = p.sleeve, c = p.clearance;
  // keep the geometry valid whatever the user asks for; every reduction is reported by a check
  const gwWant = p.grooveWidth, nWant = Math.round(p.grooves), dWant = p.grooveDepth;
  const gw = Math.min(gwWant, L - 2);
  const n = Math.max(1, Math.min(nWant, Math.floor((L - gw) / (gw + 1))));
  const d = Math.min(dWant, w / 2 - 2); // the core keeps a web of at least 4 mm
  const land = (L - n * gw) / (n + 1);
  const grooves = [];
  for (let i = 0; i < n; i++) { const y0 = land + i * (gw + land); grooves.push([y0, y0 + gw]); }
  const hw = w / 2;
  // rigid core: rectangle with rectangular grooves on both long sides
  const core = [[hw, 0]];
  for (const [y0, y1] of grooves) core.push([hw, y0], [hw - d, y0], [hw - d, y1], [hw, y1]);
  core.push([hw, L], [-hw, L]);
  for (const [y0, y1] of grooves.slice().reverse()) core.push([-hw, y1], [-hw + d, y1], [-hw + d, y0], [-hw, y0]);
  core.push([-hw, 0]);
  const rigid = extrudePolygon(core, 0, h);
  // sleeve: two side strips that reach into the grooves + two end caps (four closed shells)
  const xi = -hw - c; // inner face of the left strip
  const left = [[-hw - s, -s], [xi, -s]];
  for (const [y0, y1] of grooves) left.push([xi, y0 + c], [-hw + d - c, y0 + c], [-hw + d - c, y1 - c], [xi, y1 - c]);
  left.push([xi, L + s], [-hw - s, L + s]);
  const flex = Mesh.merge([
    extrudePolygon(left, 0, h),
    mirrorX(extrudePolygon(left, 0, h), 0),
    extrudePolygon([[xi, -s], [hw + c, -s], [hw + c, -c], [xi, -c]], 0, h),
    extrudePolygon([[xi, L + c], [hw + c, L + c], [hw + c, L + s], [xi, L + s]], 0, h),
  ]);
  const engage = d - c;
  const checks = [
    check('sleeve', 'Sleeve is at least 3 perimeters thick', s >= 1.2, `${s.toFixed(1)} mm`, 'A TPU sleeve thinner than 1.2 mm (3 walls with a 0.4 mm nozzle) wears out quickly.'),
    check('engage', 'Grooves engage the sleeve by at least 0.8 mm', engage >= 0.8, `${engage.toFixed(1)} mm`, 'Engagement = groove depth − clearance. Deeper grooves or less clearance.'),
    check('core', 'Core keeps a web of at least 4 mm', w - 2 * d >= 4 && d >= dWant - 1e-9, d >= dWant - 1e-9 ? `${(w - 2 * d).toFixed(1)} mm` : `${dWant} mm depth requested, ${d.toFixed(1)} mm used`, 'Grooves that are too deep weaken the rigid core.'),
    check('land', 'Lands between the grooves are at least 2 mm', land >= 2 && n === nWant && gw >= gwWant - 1e-9, n === nWant && gw >= gwWant - 1e-9 ? `${land.toFixed(1)} mm` : `${nWant} grooves of ${gwWant} mm requested, ${n} of ${gw} mm used`, 'Use fewer or narrower grooves, or a longer core.'),
    check('groove', 'Grooves are at least 2 mm wide', gw >= 2, `${gw.toFixed(1)} mm`, 'Narrow grooves give the TPU ribs too little material.'),
    check('clearance', 'Clearance is at most 0.4 mm', c <= 0.4, `${c.toFixed(2)} mm`, 'A larger clearance lets the sleeve slide off the core.'),
    check('height', 'Core is at least 2 mm high', h >= 2, `${h.toFixed(1)} mm`, ''),
  ];
  const metrics = { engagement: engage, land, grooves: n, coreWeb: w - 2 * d, sleeveThickness: s, clearance: c, contactArea: 2 * (L + w) * h };
  return finish('grip', p, rigid, flex, checks, metrics, lh, l0);
}

// ---- catalogue ------------------------------------------------------------------------------

export const JOINTS = {
  hinge: {
    label: 'FlexHinge',
    title: 'Living hinge',
    blurb: 'Two rigid plates joined by a TPU web. The web ends in dovetail keys that are captured inside the plates, so it cannot be pulled out. Folds flat, prints in place.',
    params: [
      { key: 'length', label: 'Hinge length', unit: 'mm', min: 10, max: 200, step: 1, def: 40 },
      { key: 'plate', label: 'Plate width (each)', unit: 'mm', min: 6, max: 120, step: 1, def: 25 },
      { key: 'thickness', label: 'Plate thickness', unit: 'mm', min: 1.6, max: 10, step: 0.2, def: 3 },
      { key: 'webThickness', label: 'TPU web thickness', unit: 'mm', min: 0.4, max: 3, step: 0.2, def: 0.8 },
      { key: 'gap', label: 'Free web length', unit: 'mm', min: 2, max: 30, step: 0.5, def: 6 },
      { key: 'webWidth', label: 'Web width', unit: 'mm', min: 4, max: 200, step: 1, def: 20 },
      { key: 'keyDepth', label: 'Key depth', unit: 'mm', min: 1.5, max: 8, step: 0.5, def: 3 },
      { key: 'keyFlare', label: 'Key flare per side', unit: 'mm', min: 0.5, max: 4, step: 0.5, def: 1.5 },
      { key: 'foldAngle', label: 'Fold angle to validate', unit: '°', min: 10, max: 180, step: 5, def: 180 },
    ],
    flexInfill: 100,
    build: buildHinge,
    guide: [
      'Print it flat, exactly as exported: plates on the bed, no supports.',
      'The web is only a few layers thick: let the bed cool down before you flex it.',
      'First flexes are stiff: work the hinge back and forth 10-20 times to break it in.',
      'The TPU is held by the dovetail keys only. If a key is too loose, increase the key flare.',
    ],
  },
  spring: {
    label: 'FlexSpring',
    title: 'TPU spring / damper',
    blurb: 'A serpentine TPU strip between two rigid plates. Works as a soft spring, a vibration damper or a compliant foot. Both ends are locked in dovetail pockets.',
    params: [
      { key: 'length', label: 'Plate length', unit: 'mm', min: 15, max: 200, step: 1, def: 40 },
      { key: 'plate', label: 'Plate width (each)', unit: 'mm', min: 6, max: 120, step: 1, def: 20 },
      { key: 'thickness', label: 'Plate thickness', unit: 'mm', min: 2, max: 12, step: 0.2, def: 10 },
      { key: 'gap', label: 'Gap between the plates', unit: 'mm', min: 4, max: 60, step: 1, def: 12 },
      { key: 'folds', label: 'Arms (odd)', unit: '', min: 1, max: 15, step: 2, def: 3 },
      { key: 'pitch', label: 'Pitch', unit: 'mm', min: 2, max: 30, step: 0.5, def: 5 },
      { key: 'stripThickness', label: 'TPU strip thickness', unit: 'mm', min: 0.8, max: 4, step: 0.2, def: 2 },
      { key: 'flexHeight', label: 'TPU height', unit: 'mm', min: 1, max: 30, step: 0.2, def: 8 },
      { key: 'keyDepth', label: 'Key depth', unit: 'mm', min: 1.5, max: 8, step: 0.5, def: 3 },
      { key: 'keyFlare', label: 'Key flare per side', unit: 'mm', min: 0.5, max: 4, step: 0.5, def: 1.5 },
      { key: 'travel', label: 'Travel to validate', unit: 'mm', min: 0.5, max: 30, step: 0.5, def: 2 },
    ],
    flexInfill: 100,
    build: buildSpring,
    guide: [
      'Print it flat, plates on the bed, no supports. The arms are vertical walls.',
      'Compress or stretch it along the gap. Sideways (along the plates) it is stiff.',
      'The stiffness shown assumes TPU 95A (about 30 MPa): treat it as a rough guide and test one piece.',
      'For a softer spring: thinner strip, more segments or a lower TPU height.',
    ],
  },
  grip: {
    label: 'FlexGrip',
    title: 'TPU grip sleeve',
    blurb: 'A rigid core with a TPU sleeve printed around it. Ribs of the sleeve fill grooves in the core, so the sleeve cannot slide or peel off.',
    params: [
      { key: 'length', label: 'Core length', unit: 'mm', min: 20, max: 220, step: 1, def: 90 },
      { key: 'width', label: 'Core width', unit: 'mm', min: 8, max: 60, step: 1, def: 16 },
      { key: 'height', label: 'Core height', unit: 'mm', min: 2, max: 40, step: 0.2, def: 8 },
      { key: 'sleeve', label: 'Sleeve thickness', unit: 'mm', min: 1, max: 6, step: 0.2, def: 2.4 },
      { key: 'grooves', label: 'Grooves per side', unit: '', min: 1, max: 8, step: 1, def: 3 },
      { key: 'grooveDepth', label: 'Groove depth', unit: 'mm', min: 0.6, max: 4, step: 0.2, def: 1.6 },
      { key: 'grooveWidth', label: 'Groove width', unit: 'mm', min: 2, max: 20, step: 0.5, def: 8 },
      { key: 'clearance', label: 'Clearance', unit: 'mm', min: 0, max: 0.4, step: 0.05, def: 0 },
    ],
    flexInfill: 30,
    build: buildGrip,
    guide: [
      'Print it flat on its largest face, as exported. No supports.',
      'With clearance 0 the TPU is printed directly against the core: it is a permanent, non-slip grip.',
      'With a clearance of 0.1-0.2 mm the sleeve stays loose and can be pulled off and put back.',
      'TPU grips are slightly slippery right off the bed: a quick wash with soap and water restores the grip.',
    ],
  },
};

export function defaultParams(type) {
  const out = {};
  for (const p of JOINTS[type].params) out[p.key] = p.def;
  return out;
}

/** Build a joint. `p` holds the joint parameters plus `layerHeight`. */
export function buildJoint(type, p) {
  const j = JOINTS[type];
  if (!j) throw new Error(`Unknown joint type ${type}`);
  const lh = p.layerHeight || 0.2;
  const l0 = Number(p.initialLayerHeight) > 0 ? Number(p.initialLayerHeight) : lh; // first layer of the process preset
  const params = { ...defaultParams(type), ...p };
  for (const d of j.params) params[d.key] = clamp(Number(params[d.key]) || d.def, d.min, d.max);
  return j.build(params, lh, l0);
}

/** Human-readable report (used for the download and for the tests). */
export function jointReport(res, extra = {}) {
  const lines = [];
  lines.push(`FlexJoint Studio - ${JOINTS[res.type].label} (${JOINTS[res.type].title})`);
  lines.push(`Result: ${res.ok ? 'all checks passed' : 'FAILED checks'}`);
  lines.push('');
  lines.push('Parameters:');
  for (const d of JOINTS[res.type].params) lines.push(`  ${d.label}: ${res.params[d.key]} ${d.unit}`.trimEnd());
  lines.push(`  Layer height: ${res.layerHeight} mm (first layer ${res.initialLayerHeight ?? res.layerHeight} mm)`);
  for (const [k, v] of Object.entries(extra)) lines.push(`  ${k}: ${v}`);
  lines.push('');
  lines.push(`Size: ${res.metrics.size.map((v) => v.toFixed(1)).join(' x ')} mm`);
  lines.push(`Rigid volume: ${(res.metrics.rigidVolume / 1000).toFixed(2)} cm3, flexible volume: ${(res.metrics.flexVolume / 1000).toFixed(2)} cm3`);
  lines.push('');
  lines.push('Checks:');
  for (const c of res.checks) lines.push(`  [${c.level === 'ok' ? 'ok' : c.level === 'warn' ? 'warning' : 'FAIL'}] ${c.label}: ${c.value}${c.hint && c.level !== 'ok' ? ' - ' + c.hint : ''}`);
  return lines.join('\n') + '\n';
}
