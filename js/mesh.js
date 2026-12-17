// Mesh utilities: primitives, import (STL / OBJ / 3MF), geometry queries and Z-slicing.
// Everything works in millimetres. A Mesh is an indexed triangle soup (vertices + triangles).

const QUANT = 1e4; // 0.1 µm grid used to weld / match vertices

export class Mesh {
  /** @param {ArrayLike<number>} vertices xyz... @param {ArrayLike<number>} triangles abc... */
  constructor(vertices, triangles) {
    this.v = vertices instanceof Float64Array ? vertices : Float64Array.from(vertices);
    this.t = triangles instanceof Uint32Array ? triangles : Uint32Array.from(triangles);
    this._zIndex = null;
  }

  get vertexCount() { return this.v.length / 3; }
  get triangleCount() { return this.t.length / 3; }

  static fromArrays(verts, tris) {
    const v = new Float64Array(verts.length * 3);
    for (let i = 0; i < verts.length; i++) { v[i * 3] = verts[i][0]; v[i * 3 + 1] = verts[i][1]; v[i * 3 + 2] = verts[i][2]; }
    const t = new Uint32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i++) { t[i * 3] = tris[i][0]; t[i * 3 + 1] = tris[i][1]; t[i * 3 + 2] = tris[i][2]; }
    return new Mesh(v, t);
  }

  static box(x0, y0, z0, x1, y1, z1) {
    return Mesh.fromArrays(
      [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
      [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]],
    );
  }

  static cylinder(r, h, seg = 64, cx = 0, cy = 0, z0 = 0) {
    const verts = [], tris = [];
    for (let i = 0; i < seg; i++) { const a = (2 * Math.PI * i) / seg; verts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z0]); }
    for (let i = 0; i < seg; i++) { const a = (2 * Math.PI * i) / seg; verts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z0 + h]); }
    const c0 = verts.length; verts.push([cx, cy, z0]);
    const c1 = verts.length; verts.push([cx, cy, z0 + h]);
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg;
      tris.push([i, j, seg + j], [i, seg + j, seg + i], [c1, seg + i, seg + j], [c0, j, i]);
    }
    return Mesh.fromArrays(verts, tris);
  }

  /** Merge several meshes into one (no vertex welding). */
  static merge(meshes) {
    let nv = 0, nt = 0;
    for (const m of meshes) { nv += m.vertexCount; nt += m.triangleCount; }
    const v = new Float64Array(nv * 3), t = new Uint32Array(nt * 3);
    let ov = 0, ot = 0;
    for (const m of meshes) {
      v.set(m.v, ov * 3);
      for (let i = 0; i < m.t.length; i++) t[ot * 3 + i] = m.t[i] + ov;
      ov += m.vertexCount; ot += m.triangleCount;
    }
    return new Mesh(v, t);
  }

  clone() { return new Mesh(this.v.slice(), this.t.slice()); }

  bbox() {
    const v = this.v, b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (let i = 0; i < v.length; i += 3) {
      for (let k = 0; k < 3; k++) { const x = v[i + k]; if (x < b.min[k]) b.min[k] = x; if (x > b.max[k]) b.max[k] = x; }
    }
    if (!isFinite(b.min[0])) { b.min = [0, 0, 0]; b.max = [0, 0, 0]; }
    return b;
  }

  /** Signed volume in mm³ (positive for outward-oriented closed meshes). */
  volume() {
    const v = this.v, t = this.t;
    let vol = 0;
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
      vol += v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1])
        - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c])
        + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
    }
    return vol / 6;
  }

  area() {
    const v = this.v, t = this.t;
    let s = 0;
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
      const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
      const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      s += Math.sqrt(nx * nx + ny * ny + nz * nz);
    }
    return s / 2;
  }

  translate(dx, dy, dz) {
    const v = this.v;
    for (let i = 0; i < v.length; i += 3) { v[i] += dx; v[i + 1] += dy; v[i + 2] += dz; }
    this._zIndex = null;
    return this;
  }

  /** Apply a 3x3 matrix (row-major array of 9) then a translation. */
  transform(m, tx = 0, ty = 0, tz = 0) {
    const v = this.v;
    for (let i = 0; i < v.length; i += 3) {
      const x = v[i], y = v[i + 1], z = v[i + 2];
      v[i] = m[0] * x + m[1] * y + m[2] * z + tx;
      v[i + 1] = m[3] * x + m[4] * y + m[5] * z + ty;
      v[i + 2] = m[6] * x + m[7] * y + m[8] * z + tz;
    }
    this._zIndex = null;
    return this;
  }

  /** Weld identical vertices (0.1 µm grid). Returns a new Mesh. */
  welded() {
    const v = this.v, t = this.t;
    const map = new Map();
    const remap = new Uint32Array(v.length / 3);
    const nv = [];
    for (let i = 0; i < v.length / 3; i++) {
      const x = v[i * 3], y = v[i * 3 + 1], z = v[i * 3 + 2];
      const ix = Math.round(x * QUANT), iy = Math.round(y * QUANT), iz = Math.round(z * QUANT);
      const h = (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) >>> 0;
      let bucket = map.get(h);
      if (!bucket) { bucket = []; map.set(h, bucket); }
      let found = -1;
      for (const j of bucket) {
        if (Math.round(nv[j * 3] * QUANT) === ix && Math.round(nv[j * 3 + 1] * QUANT) === iy && Math.round(nv[j * 3 + 2] * QUANT) === iz) { found = j; break; }
      }
      if (found < 0) { found = nv.length / 3; nv.push(x, y, z); bucket.push(found); }
      remap[i] = found;
    }
    const nt = [];
    for (let i = 0; i < t.length; i += 3) {
      const a = remap[t[i]], b = remap[t[i + 1]], c = remap[t[i + 2]];
      if (a !== b && b !== c && a !== c) nt.push(a, b, c);
    }
    return new Mesh(Float64Array.from(nv), Uint32Array.from(nt));
  }

  /**
   * Topology check. A closed, consistently oriented 2-manifold has every directed edge
   * exactly once and its reverse exactly once.
   */
  checkManifold() {
    const t = this.t;
    const edges = new Map();
    const numeric = this.vertexCount < 4194304;
    let degenerate = 0;
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i], b = t[i + 1], c = t[i + 2];
      if (a === b || b === c || a === c) { degenerate++; continue; }
      for (let e = 0; e < 3; e++) {
        const p = e === 0 ? a : e === 1 ? b : c;
        const q = e === 0 ? b : e === 1 ? c : a;
        const k = numeric ? (p < q ? p * 4194304 + q : q * 4194304 + p) : (p < q ? p + '_' + q : q + '_' + p);
        edges.set(k, (edges.get(k) || 0) + (p < q ? 1 : -1));
      }
    }
    let open = 0, nonManifold = 0;
    for (const n of edges.values()) {
      // 0 = one use in each direction (good); +-1 = used once (open edge); |n| > 1 = shared by too many faces
      if (n === 1 || n === -1) open++;
      else if (n !== 0) nonManifold++;
    }
    return { edges: edges.size, openEdges: open, nonManifoldEdges: nonManifold, degenerateTriangles: degenerate, isManifold: open === 0 && nonManifold === 0 && t.length > 0 };
  }

  // ---- Z slicing -------------------------------------------------------------------------

  _buildZIndex(bucket = 1.0) {
    const v = this.v, t = this.t;
    const bb = this.bbox();
    const z0 = bb.min[2] - 1e-6, nb = Math.max(1, Math.ceil((bb.max[2] - bb.min[2]) / bucket) + 1);
    const lists = Array.from({ length: nb }, () => []);
    for (let i = 0; i < t.length; i += 3) {
      const a = v[t[i] * 3 + 2], b = v[t[i + 1] * 3 + 2], c = v[t[i + 2] * 3 + 2];
      const lo = Math.min(a, b, c), hi = Math.max(a, b, c);
      const i0 = Math.max(0, Math.floor((lo - z0) / bucket)), i1 = Math.min(nb - 1, Math.floor((hi - z0) / bucket));
      for (let k = i0; k <= i1; k++) lists[k].push(i);
    }
    this._zIndex = { z0, bucket, nb, lists };
  }

  /**
   * Intersection of the mesh with the plane z = zPlane.
   * Returns a Float64Array [x1,y1,x2,y2, ...] of segments oriented so that the solid is on the left
   * (outer contours come out counter-clockwise, holes clockwise).
   */
  sliceSegments(zPlane) {
    if (!this._zIndex) this._buildZIndex();
    const { z0, bucket, nb, lists } = this._zIndex;
    const z = zPlane + 1.2345e-7; // avoid exact vertex hits
    const k = Math.floor((z - z0) / bucket);
    if (k < 0 || k >= nb) return new Float64Array(0);
    const v = this.v, t = this.t, list = lists[k];
    const out = [];
    for (let n = 0; n < list.length; n++) {
      const i = list[n];
      const ia = t[i], ib = t[i + 1], ic = t[i + 2];
      const ax = v[ia * 3], ay = v[ia * 3 + 1], az = v[ia * 3 + 2];
      const bx = v[ib * 3], by = v[ib * 3 + 1], bz = v[ib * 3 + 2];
      const cx = v[ic * 3], cy = v[ic * 3 + 1], cz = v[ic * 3 + 2];
      const sa = az > z, sb = bz > z, sc = cz > z;
      if (sa === sb && sb === sc) continue;
      // the two crossing edges both start at the vertex that is alone on its side of the plane
      let p1x, p1y, p2x, p2y;
      const cut = (x1, y1, z1, x2, y2, z2) => { const f = (z - z1) / (z2 - z1); return [x1 + f * (x2 - x1), y1 + f * (y2 - y1)]; };
      if (sa !== sb && sa !== sc) { [p1x, p1y] = cut(ax, ay, az, bx, by, bz); [p2x, p2y] = cut(ax, ay, az, cx, cy, cz); }
      else if (sb !== sa && sb !== sc) { [p1x, p1y] = cut(bx, by, bz, ax, ay, az); [p2x, p2y] = cut(bx, by, bz, cx, cy, cz); }
      else { [p1x, p1y] = cut(cx, cy, cz, ax, ay, az); [p2x, p2y] = cut(cx, cy, cz, bx, by, bz); }
      // outward normal of the triangle (xy part); orient the segment as rotate90(n_xy)
      const ux = bx - ax, uy = by - ay, wx = cx - ax, wy = cy - ay;
      const nx = uy * (cz - az) - (bz - az) * wy, ny = (bz - az) * wx - ux * (cz - az);
      const dx = p2x - p1x, dy = p2y - p1y;
      if (dx * -ny + dy * nx < 0) { out.push(p2x, p2y, p1x, p1y); } else { out.push(p1x, p1y, p2x, p2y); }
    }
    return Float64Array.from(out);
  }
}

/**
 * Chain directed segments into closed loops.
 * Returns { loops: Array<Array<[x,y]>>, area (signed, mm²), perimeter (mm), euler (outer - holes), open }.
 */
export function chainLoops(segs) {
  const n = segs.length / 4;
  const key = (x, y) => (Math.round(x * QUANT) + 2097152) * 4194304 + (Math.round(y * QUANT) + 2097152);
  const starts = new Map();
  for (let i = 0; i < n; i++) {
    const k = key(segs[i * 4], segs[i * 4 + 1]);
    let a = starts.get(k);
    if (!a) { a = []; starts.set(k, a); }
    a.push(i);
  }
  const used = new Uint8Array(n);
  const loops = [];
  let area = 0, perimeter = 0, euler = 0, open = 0;
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const pts = [[segs[i * 4], segs[i * 4 + 1]]];
    const startKey = key(segs[i * 4], segs[i * 4 + 1]);
    let cur = i, closed = false;
    for (let guard = 0; guard <= n; guard++) {
      const ex = segs[cur * 4 + 2], ey = segs[cur * 4 + 3];
      const k = key(ex, ey);
      if (k === startKey) { closed = true; break; }
      const cand = starts.get(k);
      let next = -1;
      if (cand) for (const c of cand) if (!used[c]) { next = c; break; }
      if (next < 0) break;
      used[next] = 1;
      pts.push([ex, ey]);
      cur = next;
    }
    let a2 = 0, per = 0;
    for (let j = 0; j < pts.length; j++) {
      const p = pts[j], q = pts[(j + 1) % pts.length];
      a2 += p[0] * q[1] - q[0] * p[1];
      per += Math.hypot(q[0] - p[0], q[1] - p[1]);
    }
    if (!closed) open++;
    area += a2 / 2; perimeter += per; euler += a2 > 0 ? 1 : a2 < 0 ? -1 : 0;
    loops.push(pts);
  }
  return { loops, area, perimeter, euler, open };
}

// ---- Import ------------------------------------------------------------------------------

/** Parse a binary or ASCII STL. Returns a welded Mesh. */
export function parseSTL(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let tris = null;
  if (bytes.length >= 84) {
    const count = dv.getUint32(80, true);
    if (84 + count * 50 === bytes.length) {
      tris = new Float64Array(count * 9);
      for (let i = 0; i < count; i++) {
        const o = 84 + i * 50 + 12;
        for (let k = 0; k < 9; k++) tris[i * 9 + k] = dv.getFloat32(o + k * 4, true);
      }
    }
  }
  if (!tris) {
    const text = new TextDecoder('utf-8').decode(bytes);
    if (!/^\s*solid/i.test(text) || !/facet/i.test(text)) throw new Error('Not an STL file (neither binary nor ASCII).');
    const vals = [];
    const re = /vertex\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)/g;
    let m;
    while ((m = re.exec(text))) vals.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
    if (vals.length < 9 || vals.length % 9 !== 0) throw new Error('ASCII STL: incomplete triangles.');
    tris = Float64Array.from(vals);
  }
  const nt = tris.length / 9;
  const idx = new Uint32Array(nt * 3);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  return new Mesh(tris, idx).welded();
}

/** Parse a Wavefront OBJ (triangles and quad/ngon faces via fan triangulation). */
export function parseOBJ(text) {
  const verts = [], tris = [];
  for (const raw of text.split(/\r?\n/)) {
    const s = raw.trim();
    if (s.startsWith('v ')) { const p = s.split(/\s+/); verts.push(parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3])); }
    else if (s.startsWith('f ')) {
      const ids = s.split(/\s+/).slice(1).map((tok) => parseInt(tok.split('/')[0], 10) - 1);
      for (let i = 1; i + 1 < ids.length; i++) tris.push(ids[0], ids[i], ids[i + 1]);
    }
  }
  if (!tris.length) throw new Error('OBJ: no faces found.');
  return new Mesh(Float64Array.from(verts), Uint32Array.from(tris)).welded();
}

// --- tiny XML helpers (3MF files are machine generated, so a scanner is enough) -------------

function attrs(tag) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(tag))) out[m[1]] = m[2];
  return out;
}

function parseTransform(str) {
  const n = (str || '').trim().split(/\s+/).map(Number);
  if (n.length === 12) return { m: [n[0], n[3], n[6], n[1], n[4], n[7], n[2], n[5], n[8]], t: [n[9], n[10], n[11]] };
  if (n.length === 16) return { m: [n[0], n[1], n[2], n[4], n[5], n[6], n[8], n[9], n[10]], t: [n[12], n[13], n[14]] };
  return { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] };
}

function compose(a, b) { // apply b first, then a
  const m = new Array(9), t = new Array(3);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) m[r * 3 + c] = a.m[r * 3] * b.m[c] + a.m[r * 3 + 1] * b.m[3 + c] + a.m[r * 3 + 2] * b.m[6 + c];
    t[r] = a.m[r * 3] * b.t[0] + a.m[r * 3 + 1] * b.t[1] + a.m[r * 3 + 2] * b.t[2] + a.t[r];
  }
  return { m, t };
}

function parseModelXml(xml) {
  const objects = new Map(); // id -> { mesh?: Mesh, components: [{path, id, transform}] }
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/g;
  let om;
  while ((om = objRe.exec(xml))) {
    const a = attrs(om[1]);
    const id = a.id;
    const body = om[2];
    const entry = { mesh: null, components: [] };
    const meshMatch = /<mesh\b[^>]*>([\s\S]*?)<\/mesh>/.exec(body);
    if (meshMatch) {
      const verts = [], tris = [];
      const vRe = /<vertex\b([^>]*)\/?>/g;
      let m;
      while ((m = vRe.exec(meshMatch[1]))) { const p = attrs(m[1]); verts.push(parseFloat(p.x), parseFloat(p.y), parseFloat(p.z)); }
      const tRe = /<triangle\b([^>]*)\/?>/g;
      while ((m = tRe.exec(meshMatch[1]))) { const p = attrs(m[1]); tris.push(parseInt(p.v1, 10), parseInt(p.v2, 10), parseInt(p.v3, 10)); }
      if (tris.length) entry.mesh = new Mesh(Float64Array.from(verts), Uint32Array.from(tris));
    }
    const cRe = /<component\b([^>]*)\/?>/g;
    let cm;
    while ((cm = cRe.exec(body))) {
      const p = attrs(cm[1]);
      entry.components.push({ path: p['p:path'] || null, id: p.objectid, transform: parseTransform(p.transform) });
    }
    objects.set(id, entry);
  }
  const items = [];
  const build = /<build\b[^>]*>([\s\S]*?)<\/build>/.exec(xml);
  if (build) {
    const iRe = /<item\b([^>]*)\/?>/g;
    let im;
    while ((im = iRe.exec(build[1]))) { const p = attrs(im[1]); items.push({ id: p.objectid, transform: parseTransform(p.transform) }); }
  }
  return { objects, items };
}

function resolveObject(id, path, models, depth = 0) {
  const model = models.get(path);
  if (!model || depth > 8) return null;
  const entry = model.objects.get(id);
  if (!entry) return null;
  const parts = [];
  if (entry.mesh) parts.push({ mesh: entry.mesh, transform: { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] } });
  for (const c of entry.components) {
    const sub = resolveObject(c.id, c.path || path, models, depth + 1);
    if (sub) for (const p of sub) parts.push({ mesh: p.mesh, transform: compose(c.transform, p.transform) });
  }
  return parts;
}

/**
 * Read a 3MF package. Returns one entry per build item:
 * [{ name, mesh, parts: [{ id, name, subtype, extruder, mesh }], warnings: [string] }]
 * with all component transforms baked in (in the build item's coordinates).
 * `mesh` is the merge of the normal parts only: modifiers and negative parts are reported in
 * `warnings` and left out, because SpoolSplit re-creates its own band modifiers.
 */
export async function parse3MF(bytes, ZipReader) {
  const zip = new ZipReader(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const mainPath = zip.names().find((n) => /^3D\/.*\.model$/i.test(n) && !/Objects\//i.test(n)) || '3D/3dmodel.model';
  const models = new Map();
  for (const name of zip.names()) {
    if (!/^3D\/.*\.model$/i.test(name)) continue;
    models.set('/' + name, parseModelXml(await zip.getText(name)));
  }
  const main = models.get('/' + mainPath);
  if (!main) throw new Error('3MF: 3D/3dmodel.model not found.');
  // object / part metadata from Metadata/model_settings.config (optional)
  const names = new Map();
  const partInfo = new Map();
  const cfg = await zip.getText('Metadata/model_settings.config');
  if (cfg) {
    const oRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/g;
    let m;
    while ((m = oRe.exec(cfg))) {
      const id = attrs(m[1]).id;
      const body = m[2];
      const nm = /<metadata\b[^>]*key="name"[^>]*value="([^"]*)"/.exec(body);
      if (id && nm) names.set(id, nm[1]);
      const pRe = /<part\b([^>]*)>([\s\S]*?)<\/part>/g;
      let pm;
      while ((pm = pRe.exec(body))) {
        const pa = attrs(pm[1]);
        const pnm = /<metadata\b[^>]*key="name"[^>]*value="([^"]*)"/.exec(pm[2]);
        const pex = /<metadata\b[^>]*key="extruder"[^>]*value="([^"]*)"/.exec(pm[2]);
        partInfo.set(pa.id, { subtype: pa.subtype || 'normal_part', name: pnm ? pnm[1] : '', extruder: pex ? parseInt(pex[1], 10) : null });
      }
    }
  }
  const out = [];
  let n = 0;
  const resolveParts = (item) => {
    const entry = main.objects.get(item.id);
    const list = [];
    if (entry && entry.components.length && entry.components.some((c) => partInfo.has(c.id))) {
      // standard Orca layout: the build object is a list of components, one per part
      for (const c of entry.components) {
        const sub = resolveObject(c.id, c.path || '/' + mainPath, models);
        if (!sub) continue;
        const info = partInfo.get(c.id) || { subtype: 'normal_part', name: '', extruder: null };
        for (const p of sub) {
          const xf = compose(item.transform, compose(c.transform, p.transform));
          list.push({ id: c.id, ...info, mesh: p.mesh.clone().transform(xf.m, xf.t[0], xf.t[1], xf.t[2]) });
        }
      }
    } else {
      const sub = resolveObject(item.id, '/' + mainPath, models);
      if (sub) for (const p of sub) {
        const xf = compose(item.transform, p.transform);
        list.push({ id: item.id, subtype: 'normal_part', name: '', extruder: null, mesh: p.mesh.clone().transform(xf.m, xf.t[0], xf.t[1], xf.t[2]) });
      }
    }
    return list;
  };
  for (const item of main.items) {
    const parts = resolveParts(item);
    if (!parts.length) continue;
    const warnings = [];
    const normal = parts.filter((p) => p.subtype === 'normal_part');
    if (parts.some((p) => p.subtype === 'modifier_part' || p.subtype === 'support_enforcer' || p.subtype === 'support_blocker')) warnings.push('Modifiers found in the file were not imported (SpoolSplit adds its own band modifiers).');
    if (parts.some((p) => p.subtype === 'negative_part')) warnings.push('Negative parts found in the file were not imported: the geometry is incomplete.');
    if (!normal.length) continue;
    const mesh = (normal.length === 1 ? normal[0].mesh : Mesh.merge(normal.map((p) => p.mesh))).welded();
    out.push({ name: names.get(item.id) || `Object ${++n}`, mesh, parts, warnings });
  }
  if (!out.length) {
    // no build items: fall back to every mesh in the main model
    for (const [id, entry] of main.objects) if (entry.mesh) out.push({ name: names.get(id) || `Object ${++n}`, mesh: entry.mesh.welded(), parts: [], warnings: [] });
  }
  if (!out.length) throw new Error('3MF: no printable geometry found.');
  return out;
}

/** Convenience: detect the format by magic bytes / extension and parse. */
export async function importModel(filename, bytes, ZipReader) {
  const lower = (filename || '').toLowerCase();
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (lower.endsWith('.stl')) return [{ name: filename.replace(/\.stl$/i, ''), mesh: parseSTL(u8) }];
  if (lower.endsWith('.obj')) return [{ name: filename.replace(/\.obj$/i, ''), mesh: parseOBJ(new TextDecoder().decode(u8)) }];
  if (lower.endsWith('.3mf') || (u8[0] === 0x50 && u8[1] === 0x4b)) return parse3MF(u8, ZipReader);
  throw new Error('Unsupported file type. Use STL, OBJ or 3MF.');
}
