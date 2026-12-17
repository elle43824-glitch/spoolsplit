// Canvas views: an isometric "X-ray" of the print (stacked layer slices) and a per-layer
// filament chart. Both are plain 2D canvas drawings, no WebGL.

import { chainLoops } from './mesh.js';

function setup(canvas) {
  const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const cssW = canvas.clientWidth || canvas.width, cssH = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH };
}

function shade(hex, k) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex || '#888';
  const n = parseInt(m[1], 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(k * v)));
  return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

function mix(hex, other, t) {
  const a = /^#?([0-9a-f]{6})$/i.exec(hex || ''), b = /^#?([0-9a-f]{6})$/i.exec(other || '');
  if (!a || !b) return hex;
  const x = parseInt(a[1], 16), y = parseInt(b[1], 16);
  const f = (s) => Math.round(((x >> s) & 255) * (1 - t) + ((y >> s) & 255) * t);
  return `rgb(${f(16)},${f(8)},${f(0)})`;
}

/**
 * Isometric stack of layer slices. In X-ray mode the fill of a layer is the filament of its
 * infill and the outline is the wall filament; otherwise everything is drawn as it is seen
 * from outside.
 */
export function drawPreview(canvas, objects, profile, plan, opts) {
  const { ctx, w, h } = setup(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!objects.length || !profile || !profile.layers.length) {
    ctx.fillStyle = '#8a94a6';
    ctx.font = '14px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Add a model to see the plan', w / 2, h / 2);
    return;
  }
  const L = profile.layers.length;
  const step = Math.max(1, Math.ceil(L / 150));
  const ang = (opts.angle ?? 35) * Math.PI / 180, ca = Math.cos(ang), sa = Math.sin(ang);
  const tilt = 0.5, zs = 1.0;
  const primary = opts.colours[plan.options.primary] || '#2F6FDE';
  // project everything first to find the bounds
  const slices = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let k = 0; k < L; k += step) {
    const lay = profile.layers[k];
    const mid = lay.z - (Number.isFinite(lay.h) ? lay.h : 0.2) / 2;
    const perObject = [];
    for (const o of objects) {
      const segs = o.mesh.sliceSegments(mid);
      if (!segs.length) continue;
      const loops = chainLoops(segs).loops.filter((lp) => lp.length >= 3);
      if (!loops.length) continue;
      const pts = loops.map((lp) => lp.map(([x, y]) => {
        const px = x * ca - y * sa, py = (x * sa + y * ca) * tilt - lay.z * zs;
        if (px < minX) minX = px; if (px > maxX) maxX = px; if (py < minY) minY = py; if (py > maxY) maxY = py;
        return [px, py];
      }));
      perObject.push(pts);
    }
    slices.push({ k, lay, perObject });
  }
  if (!Number.isFinite(minX)) return;
  const pad = 16;
  const scale = Math.min((w - 2 * pad) / Math.max(1e-6, maxX - minX), (h - 2 * pad) / Math.max(1e-6, maxY - minY));
  const ox = (w - (maxX - minX) * scale) / 2 - minX * scale, oy = (h - (maxY - minY) * scale) / 2 - minY * scale;
  const M = MODES_LOOKUP[plan.mode];
  ctx.lineJoin = 'round';
  for (const s of slices) {
    const f = plan.layerFilament[s.k];
    const band = f !== plan.options.primary;
    const infillColour = opts.colours[f] || primary;
    const fill = opts.xray ? (band ? mix(infillColour, '#ffffff', 0.12) : mix(primary, '#ffffff', 0.45)) : (M === 'visible' ? infillColour : primary);
    const stroke = opts.xray ? primary : shade(M === 'visible' && band ? infillColour : primary, 0.72);
    for (const loops of s.perObject) {
      ctx.beginPath();
      for (const lp of loops) {
        ctx.moveTo(ox + lp[0][0] * scale, oy + lp[0][1] * scale);
        for (let i = 1; i < lp.length; i++) ctx.lineTo(ox + lp[i][0] * scale, oy + lp[i][1] * scale);
        ctx.closePath();
      }
      ctx.fillStyle = fill;
      ctx.fill('evenodd');
      ctx.strokeStyle = stroke;
      ctx.lineWidth = opts.xray ? 1.1 : 0.8;
      ctx.stroke();
    }
  }
}

const MODES_LOOKUP = { hidden: 'hidden', 'hidden-solid': 'hidden', visible: 'visible' };

/**
 * Per-layer filament use: the lower part of each bar is the filament that prints walls and
 * surfaces, the upper part the filament that prints the infill of that layer.
 */
export function drawChart(canvas, profile, plan, opts) {
  const { ctx, w, h } = setup(canvas);
  ctx.clearRect(0, 0, w, h);
  const layers = profile ? profile.layers : [];
  if (!layers.length) return;
  const primary = opts.colours[plan.options.primary] || '#2F6FDE';
  const M = MODES_LOOKUP[plan.mode];
  const padL = 6, padR = 6, padT = 18, padB = 18;
  const pw = w - padL - padR, ph = h - padT - padB;
  let max = 0;
  for (const L of layers) max = Math.max(max, L.wall + L.surface + L.solid + L.sparse);
  if (max <= 0) return;
  const bw = pw / layers.length;
  for (let i = 0; i < layers.length; i++) {
    const L = layers[i];
    const f = plan.layerFilament[i];
    const band = f !== plan.options.primary;
    let lower, upper, lowerColour, upperColour;
    if (M === 'visible') {
      lower = L.wall + L.surface; upper = L.solid + L.sparse;
      lowerColour = opts.colours[f] || primary; upperColour = mix(lowerColour, '#ffffff', 0.25);
    } else {
      lower = L.wall + L.surface; upper = L.solid + L.sparse;
      lowerColour = primary; upperColour = band ? (opts.colours[f] || primary) : mix(primary, '#ffffff', 0.45);
    }
    const x = padL + i * bw;
    const hl = (lower / max) * ph, hu = (upper / max) * ph;
    ctx.fillStyle = lowerColour;
    ctx.fillRect(x, padT + ph - hl, Math.max(0.6, bw - 0.3), hl);
    ctx.fillStyle = upperColour;
    ctx.fillRect(x, padT + ph - hl - hu, Math.max(0.6, bw - 0.3), hu);
  }
  // band markers
  ctx.font = '11px system-ui, sans-serif';
  ctx.textBaseline = 'top';
  for (const b of plan.bands) {
    const x0 = padL + b.start * bw, x1 = padL + b.end * bw;
    ctx.fillStyle = shade(opts.colours[b.filament] || primary, 0.8);
    ctx.fillRect(x0, 3, Math.max(2, x1 - x0 - 1), 3);
    ctx.textAlign = 'left';
    ctx.fillText(`T${b.filament - 1}`, x0 + 2, 8);
  }
  ctx.fillStyle = '#6b7686';
  ctx.textBaseline = 'bottom';
  ctx.textAlign = 'left';
  ctx.fillText(`layer 1`, padL, h - 3);
  ctx.textAlign = 'right';
  ctx.fillText(`${layers.length} (${layers[layers.length - 1].z.toFixed(1)} mm)`, w - padR, h - 3);
  ctx.textAlign = 'center';
  ctx.fillText(`max ${max.toFixed(1)} mm / layer`, w / 2, h - 3);
}
