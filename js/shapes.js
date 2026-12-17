// Simple solid primitives used by the built-in samples and the tests.

import { Mesh } from './mesh.js';

function area2(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }

function pointInTri(p, a, b, c) {
  return area2(a, b, p) >= -1e-12 && area2(b, c, p) >= -1e-12 && area2(c, a, p) >= -1e-12;
}

/** Ear-clipping triangulation of a simple counter-clockwise polygon. Returns index triples. */
export function triangulate(poly) {
  const idx = poly.map((_, i) => i);
  const tris = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < 100000) {
    let clipped = false;
    for (let k = 0; k < idx.length; k++) {
      const a = idx[(k + idx.length - 1) % idx.length], b = idx[k], c = idx[(k + 1) % idx.length];
      if (area2(poly[a], poly[b], poly[c]) <= 1e-12) continue;
      let ok = true;
      for (const p of idx) {
        if (p === a || p === b || p === c) continue;
        if (pointInTri(poly[p], poly[a], poly[b], poly[c])) { ok = false; break; }
      }
      if (!ok) continue;
      tris.push([a, b, c]);
      idx.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) throw new Error('triangulate: ear clipping failed (polygon must be simple and CCW)');
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

/** Extrude a counter-clockwise simple polygon from z0 to z1 (closed, outward-oriented solid). */
export function extrudePolygon(poly, z0, z1) {
  const n = poly.length;
  const verts = poly.map(([x, y]) => [x, y, z0]).concat(poly.map(([x, y]) => [x, y, z1]));
  const tris = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    tris.push([i, j, n + j], [i, n + j, n + i]);
  }
  for (const [a, b, c] of triangulate(poly)) {
    tris.push([n + a, n + b, n + c]);
    tris.push([a, c, b]);
  }
  return Mesh.fromArrays(verts, tris);
}

/** Box with a vertical cylindrical through-hole centred in XY (closed, manifold). */
export function boxWithHole(x0, y0, z0, x1, y1, z1, r, n = 48) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, hx = (x1 - x0) / 2, hy = (y1 - y0) / 2;
  const verts = [], tris = [];
  const sq = (a) => {
    const c = Math.cos(a), s = Math.sin(a);
    const k = Math.min(Math.abs(c) > 1e-9 ? hx / Math.abs(c) : 1e9, Math.abs(s) > 1e-9 ? hy / Math.abs(s) : 1e9);
    return [cx + c * k, cy + s * k];
  };
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    verts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z0]);
    verts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z1]);
    const [sx, sy] = sq(a);
    verts.push([sx, sy, z0]);
    verts.push([sx, sy, z1]);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const hb_i = 4 * i, ht_i = 4 * i + 1, sb_i = 4 * i + 2, st_i = 4 * i + 3;
    const hb_j = 4 * j, ht_j = 4 * j + 1, sb_j = 4 * j + 2, st_j = 4 * j + 3;
    tris.push([hb_i, ht_j, hb_j], [hb_i, ht_i, ht_j]); // hole wall
    tris.push([st_i, sb_i, sb_j], [st_i, sb_j, st_j]); // outer wall
    tris.push([ht_i, st_i, st_j], [ht_i, st_j, ht_j]); // top cap
    tris.push([hb_i, hb_j, sb_j], [hb_i, sb_j, sb_i]); // bottom cap
  }
  return Mesh.fromArrays(verts, tris);
}

/** Binary STL writer (little endian). */
export function toSTL(mesh, header = 'SpoolSplit sample') {
  const t = mesh.t, v = mesh.v;
  const n = t.length / 3;
  const out = new Uint8Array(84 + n * 50);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 80; i++) out[i] = i < header.length ? header.charCodeAt(i) & 0x7f : 0x20;
  dv.setUint32(80, n, true);
  for (let i = 0; i < n; i++) {
    const a = t[i * 3] * 3, b = t[i * 3 + 1] * 3, c = t[i * 3 + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    const o = 84 + i * 50;
    dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
    dv.setFloat32(o + 12, v[a], true); dv.setFloat32(o + 16, v[a + 1], true); dv.setFloat32(o + 20, v[a + 2], true);
    dv.setFloat32(o + 24, v[b], true); dv.setFloat32(o + 28, v[b + 1], true); dv.setFloat32(o + 32, v[b + 2], true);
    dv.setFloat32(o + 36, v[c], true); dv.setFloat32(o + 40, v[c + 1], true); dv.setFloat32(o + 44, v[c + 2], true);
    dv.setUint16(o + 48, 0, true);
  }
  return out;
}
