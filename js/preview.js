// Canvas views for FlexJoint Studio: an isometric view of the two solids and a horizontal section
// at a chosen height. Plain 2D canvas, no WebGL.

import { pointInMesh } from './joints.js';

function setup(canvas) {
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const cssW = canvas.clientWidth || canvas.width, cssH = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH, dpr };
}

function parseHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return [136, 136, 136];
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

function shade(rgb, k, white = 0) {
  const f = (v) => {
    const x = k * v;
    const y = x + (255 - x) * white;
    return Math.max(0, Math.min(255, Math.round(y)));
  };
  return `rgb(${f(rgb[0])},${f(rgb[1])},${f(rgb[2])})`;
}

function bounds(parts) {
  const b = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (const p of parts) {
    const bb = p.mesh.bbox();
    b.minX = Math.min(b.minX, bb.min[0]); b.maxX = Math.max(b.maxX, bb.max[0]);
    b.minY = Math.min(b.minY, bb.min[1]); b.maxY = Math.max(b.maxY, bb.max[1]);
    b.minZ = Math.min(b.minZ, bb.min[2]); b.maxZ = Math.max(b.maxZ, bb.max[2]);
  }
  return b;
}

/**
 * Isometric view (orthographic). The solids are rasterised into a depth buffer at twice the
 * canvas resolution and then scaled down, so hidden surfaces are always correct and edges are
 * anti-aliased. parts: [{ mesh, colour }], opts: { angle (deg around Z), elevation (deg) }
 */
export function drawIso(canvas, parts, opts = {}) {
  const { ctx, w, h, dpr } = setup(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!parts.length) return;
  const ang = ((opts.angle ?? 35) * Math.PI) / 180, el = ((opts.elevation ?? 30) * Math.PI) / 180;
  const ca = Math.cos(ang), sa = Math.sin(ang), ce = Math.cos(el), se = Math.sin(el);
  const b = bounds(parts);
  const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2, cz = (b.minZ + b.maxZ) / 2;
  const P = (x, y, z) => {
    const X = x - cx, Y = y - cy, Z = z - cz;
    const xr = X * ca - Y * sa, yr = X * sa + Y * ca;
    return [xr, yr * se - Z * ce, yr * ce + Z * se]; // screen x, screen y, depth (larger = nearer), mm
  };
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const x of [b.minX, b.maxX]) for (const y of [b.minY, b.maxY]) for (const z of [b.minZ, b.maxZ]) {
    const [u, v] = P(x, y, z);
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  const m = 24;
  const s = Math.min((w - 2 * m) / Math.max(1e-6, u1 - u0), (h - 2 * m) / Math.max(1e-6, v1 - v0));
  const ou = (w - (u1 - u0) * s) / 2 - u0 * s, ov = (h - (v1 - v0) * s) / 2 - v0 * s;

  // footprint on the bed
  ctx.beginPath();
  [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]].forEach(([x, y], i) => {
    const p = P(x, y, b.minZ);
    if (i) ctx.lineTo(ou + p[0] * s, ov + p[1] * s); else ctx.moveTo(ou + p[0] * s, ov + p[1] * s);
  });
  ctx.closePath();
  ctx.fillStyle = '#eef1f5';
  ctx.fill();
  ctx.strokeStyle = '#d5dbe5';
  ctx.lineWidth = 1;
  ctx.stroke();

  const SS = 2, k = dpr * SS;
  const W = canvas.width * SS, H = canvas.height * SS;
  const zbuf = new Float32Array(W * H).fill(-Infinity);
  const img = ctx.createImageData(W, H);
  const data = img.data;
  const lines = [];
  const L = [-0.35, 0.45, 0.82];
  const ll = Math.hypot(...L);
  for (const part of parts) {
    const v = part.mesh.v, t = part.mesh.t, rgb = parseHex(part.colour);
    const nt = t.length / 3;
    const nrm = new Float64Array(nt * 3);
    const edges = new Map();
    for (let i = 0, f = 0; i < t.length; i += 3, f++) {
      const a = t[i] * 3, bb = t[i + 1] * 3, c = t[i + 2] * 3;
      const ux = v[bb] - v[a], uy = v[bb + 1] - v[a + 1], uz = v[bb + 2] - v[a + 2];
      const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
      let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      nrm[f * 3] = nx; nrm[f * 3 + 1] = ny; nrm[f * 3 + 2] = nz;
      for (let e = 0; e < 3; e++) {
        const p = t[i + e], q = t[i + (e + 1) % 3];
        const key = p < q ? p * 1e7 + q : q * 1e7 + p;
        let list = edges.get(key);
        if (!list) edges.set(key, list = []);
        list.push(f);
      }
    }
    // feature edges: sharp creases and open borders, drawn darker
    const feat = Array.from({ length: nt }, () => []);
    for (const [key, fs] of edges) {
      let sharp = fs.length !== 2;
      if (fs.length === 2) {
        const i = fs[0] * 3, j = fs[1] * 3;
        sharp = nrm[i] * nrm[j] + nrm[i + 1] * nrm[j + 1] + nrm[i + 2] * nrm[j + 2] < 0.87;
      }
      if (sharp) for (const f of fs) feat[f].push(key);
    }
    const sx = (p) => (ou + p[0] * s) * k, sy = (p) => (ov + p[1] * s) * k;
    const px = new Float64Array(v.length / 3 * 3), py = new Float64Array(v.length / 3), pz = new Float64Array(v.length / 3);
    for (let i = 0; i < v.length / 3; i++) { const p = P(v[i * 3], v[i * 3 + 1], v[i * 3 + 2]); px[i] = sx(p); py[i] = sy(p); pz[i] = p[2]; }
    for (let i = 0, f = 0; i < t.length; i += 3, f++) {
      const nx = nrm[f * 3], ny = nrm[f * 3 + 1], nz = nrm[f * 3 + 2];
      const nxr = nx * ca - ny * sa, nyr = nx * sa + ny * ca;
      if (nyr * ce + nz * se <= 1e-9) continue; // back face
      const ia = t[i], ib = t[i + 1], ic = t[i + 2];
      const x0 = px[ia], y0 = py[ia], x1 = px[ib], y1 = py[ib], x2 = px[ic], y2 = py[ic];
      const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (Math.abs(area) < 1e-9) continue;
      const light = Math.max(0, (nxr * L[0] + nyr * L[1] + nz * L[2]) / ll);
      const fk = 0.5 + 0.5 * light;
      const r = Math.min(255, Math.round(rgb[0] * fk)), g = Math.min(255, Math.round(rgb[1] * fk)), bl = Math.min(255, Math.round(rgb[2] * fk));
      const d0 = pz[ia], d1 = pz[ib], d2 = pz[ic];
      const inv = 1 / area;
      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
      for (let y = minY; y <= maxY; y++) {
        const cyy = y + 0.5;
        for (let x = minX; x <= maxX; x++) {
          const cxx = x + 0.5;
          const w0 = ((x1 - cxx) * (y2 - cyy) - (x2 - cxx) * (y1 - cyy)) * inv;
          const w1 = ((x2 - cxx) * (y0 - cyy) - (x0 - cxx) * (y2 - cyy)) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const d = w0 * d0 + w1 * d1 + w2 * d2;
          const idx = y * W + x;
          if (d > zbuf[idx]) {
            zbuf[idx] = d;
            const o = idx * 4;
            data[o] = r; data[o + 1] = g; data[o + 2] = bl; data[o + 3] = 255;
          }
        }
      }
      for (const key of feat[f]) {
        const p = Math.floor(key / 1e7), q = key % 1e7;
        lines.push(px[p], py[p], pz[p], px[q], py[q], pz[q]);
      }
    }
  }
  // crease lines, depth tested against the buffer
  const dark = (idx) => { const o = idx * 4; if (data[o + 3]) { data[o] *= 0.55; data[o + 1] *= 0.55; data[o + 2] *= 0.55; } };
  for (let i = 0; i < lines.length; i += 6) {
    const x0 = lines[i], y0 = lines[i + 1], d0 = lines[i + 2], x1 = lines[i + 3], y1 = lines[i + 4], d1 = lines[i + 5];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.5));
    for (let j = 0; j <= n; j++) {
      const tt = j / n;
      const x = Math.floor(x0 + (x1 - x0) * tt), y = Math.floor(y0 + (y1 - y0) * tt);
      const d = d0 + (d1 - d0) * tt;
      if (x < 0 || y < 0 || x >= W - 1 || y >= H - 1) continue;
      if (d < zbuf[y * W + x] - 0.06) continue;
      dark(y * W + x); dark(y * W + x + 1); dark((y + 1) * W + x); dark((y + 1) * W + x + 1);
    }
  }
  const off = document.createElement('canvas');
  off.width = W; off.height = H;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
  ctx.restore();
}

/**
 * Horizontal section at height z: the outline of every part, filled. The view is from above
 * (X to the right, Y towards the viewer, like the isometric view at 0 degrees).
 * parts: [{ mesh, colour }], opts: { z, layerHeight, showAxes }
 */
export function drawSection(canvas, parts, opts = {}) {
  const { ctx, w, h, dpr } = setup(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!parts.length) return;
  const b = bounds(parts);
  const z = Math.max(b.minZ + 0.01, Math.min(b.maxZ - 0.01, opts.z ?? 0.1));
  const bw = b.maxX - b.minX, bh = b.maxY - b.minY;
  const mx = 34, mt = 30, mb = 34;
  const s = Math.min((w - 2 * mx) / Math.max(1e-6, bw), (h - mt - mb) / Math.max(1e-6, bh));
  const ox = (w - bw * s) / 2 - b.minX * s, oy = mt + (h - mt - mb - bh * s) / 2 - b.minY * s;
  const W = canvas.width, H = canvas.height, S = s * dpr, OX = ox * dpr, OY = oy * dpr;

  // fill by scanlines (even-odd): exact for touching shells, unlike a loop fill
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const row0 = Math.max(0, Math.floor(OY + b.minY * S)), row1 = Math.min(H - 1, Math.ceil(OY + b.maxY * S));
  for (const part of parts) {
    const rgb = parseHex(part.colour);
    const segs = part.mesh.sliceSegments(z);
    const n = segs.length / 4;
    if (!n) continue;
    ctx.fillStyle = shade(rgb, 1, 0.25);
    const xs = [];
    for (let r = row0; r <= row1; r++) {
      const y = (r + 0.5 - OY) / S;
      xs.length = 0;
      for (let i = 0; i < n; i++) {
        const y1 = segs[i * 4 + 1], y2 = segs[i * 4 + 3];
        if ((y1 <= y) === (y2 <= y)) continue;
        xs.push(segs[i * 4] + ((y - y1) / (y2 - y1)) * (segs[i * 4 + 2] - segs[i * 4]));
      }
      xs.sort((p, q) => p - q);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const xa = Math.round(OX + xs[i] * S), xb = Math.round(OX + xs[i + 1] * S);
        if (xb > xa) ctx.fillRect(xa, r, xb - xa, 1);
      }
    }
  }
  ctx.restore();

  // outline: only the segments on the outside of the part (not the faces shared by two shells)
  ctx.lineCap = 'round';
  ctx.lineWidth = 1.4;
  for (const part of parts) {
    const rgb = parseHex(part.colour);
    const segs = part.mesh.sliceSegments(z);
    ctx.strokeStyle = shade(rgb, 0.55);
    ctx.beginPath();
    for (let i = 0; i < segs.length; i += 4) {
      const x1 = segs[i], y1 = segs[i + 1], x2 = segs[i + 2], y2 = segs[i + 3];
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 1e-6) continue;
      const nx = -(y2 - y1) / len * 0.03, ny = (x2 - x1) / len * 0.03;
      const mxp = (x1 + x2) / 2, myp = (y1 + y2) / 2;
      if (pointInMesh(part.mesh, mxp + nx, myp + ny, z) && pointInMesh(part.mesh, mxp - nx, myp - ny, z)) continue;
      ctx.moveTo(ox + x1 * s, oy + y1 * s); ctx.lineTo(ox + x2 * s, oy + y2 * s);
    }
    ctx.stroke();
  }

  // dimensions
  ctx.strokeStyle = '#8a94a6';
  ctx.fillStyle = '#5d6978';
  ctx.lineWidth = 1;
  ctx.font = '12px system-ui, sans-serif';
  const yb = oy + b.maxY * s + 14;
  ctx.beginPath(); ctx.moveTo(ox + b.minX * s, yb); ctx.lineTo(ox + b.maxX * s, yb);
  ctx.moveTo(ox + b.minX * s, yb - 4); ctx.lineTo(ox + b.minX * s, yb + 4);
  ctx.moveTo(ox + b.maxX * s, yb - 4); ctx.lineTo(ox + b.maxX * s, yb + 4);
  const xl = ox + b.minX * s - 14;
  ctx.moveTo(xl, oy + b.minY * s); ctx.lineTo(xl, oy + b.maxY * s);
  ctx.moveTo(xl - 4, oy + b.minY * s); ctx.lineTo(xl + 4, oy + b.minY * s);
  ctx.moveTo(xl - 4, oy + b.maxY * s); ctx.lineTo(xl + 4, oy + b.maxY * s);
  ctx.stroke();
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.fillText(`${bw.toFixed(1)} mm`, ox + (b.minX + b.maxX) / 2 * s, yb + 5);
  ctx.save();
  ctx.translate(xl - 6, oy + (b.minY + b.maxY) / 2 * s);
  ctx.rotate(-Math.PI / 2);
  ctx.textBaseline = 'bottom';
  ctx.fillText(`${bh.toFixed(1)} mm`, 0, 0);
  ctx.restore();
  const layer = Math.max(1, Math.floor((z - b.minZ) / (opts.layerHeight || 0.2) + 1e-6) + 1);
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillText(`Section at z = ${z.toFixed(2)} mm (layer ${layer})`, 10, 8);
  ctx.textAlign = 'right';
  ctx.fillText(`${b.minZ.toFixed(1)} – ${b.maxZ.toFixed(1)} mm`, w - 10, 8);
}
