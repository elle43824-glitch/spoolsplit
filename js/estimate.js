// Filament estimator: per-layer walls / surfaces / solid shells / sparse infill for a set of meshes,
// modelled on Snapmaker Orca 2.4.2 (classic wall generator, 0.20mm Standard @U1 0.4 nozzle).
// The constants were calibrated against real slices (tools/calibrate.mjs + orca-test/work/c_*.3mf).
//
//   walls    Steiner perimeter of every inset loop, stadium bead cross-section, filament flow ratio
//   solid    fill area (interior + infill/wall overlap) x layer height; the layer under a top shell
//            is an "internal bridge" printed 1.5x wider on sparse-infill spacing
//   sparse   fill area x density / (line width - rounded corners), plus line connections
//
// It is an ESTIMATE (no supports, no thin-wall detection, no gap fill): typically within 1-2 % of the
// sliced G-code. The G-code analyser gives exact numbers and the planner can re-plan from them.

import { chainLoops } from './mesh.js';

const PI = Math.PI;
const STADIUM = 1 - PI / 4; // rounded bead corners: mm3 per mm = w*h - STADIUM*h^2

/** Extruded volume per mm of path for a line of the given width and layer height. */
export function mm3PerMm(width, height, flow = 1) {
  return (width * height - height * height * STADIUM) * flow;
}

export function filamentArea(diameter) {
  return (PI * diameter * diameter) / 4;
}

// dirs: line directions printed per layer; k: path multiplier on the ideal grid;
// connect: connection length between line ends, as a fraction of the inner perimeter per direction.
export const PATTERNS = {
  grid: { dirs: 2, k: 1.0145, connect: 0.117 },
  crosshatch: { dirs: 1, k: 0.955, connect: 0.48 },
  rectilinear: { dirs: 1, k: 1.008, connect: 0.40 },
  alignedrectilinear: { dirs: 1, k: 1.008, connect: 0.40 },
  line: { dirs: 1, k: 0.954, connect: 0.39 },
  zigzag: { dirs: 1, k: 1.008, connect: 0.40 },
  triangles: { dirs: 3, k: 1.084, connect: 0.03 },
  stars: { dirs: 3, k: 0.955, connect: 0.16 },
  cubic: { dirs: 3, k: 1.008, connect: 0.076 },
  quartercubic: { dirs: 3, k: 1.008, connect: 0.076 },
  supportcubic: { dirs: 3, k: 1.008, connect: 0.076 },
  concentric: { dirs: 1, k: 1.133, connect: 0.0 },
  gyroid: { dirs: 1, k: 0.952, connect: 0.35 },
  honeycomb: { dirs: 1, k: 1.295, connect: 0.31 },
  adaptivecubic: { dirs: 1, k: 0.768, connect: 0.18 },
  lightning: { dirs: 1, k: 0.27, connect: 0.0, rough: true },
};

function rasterize(segs, grid, ox, oy, cell) {
  const { rows, cols } = grid;
  const out = new Uint8Array(rows * cols);
  if (!segs.length) return out;
  const xs = [];
  for (let j = 0; j < rows; j++) {
    const y = oy + (j + 0.5) * cell;
    xs.length = 0;
    for (let i = 0; i < segs.length; i += 4) {
      const y1 = segs[i + 1], y2 = segs[i + 3];
      if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
        xs.push(segs[i] + ((y - y1) * (segs[i + 2] - segs[i])) / (y2 - y1));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      let c0 = Math.ceil((xs[k] - ox) / cell - 0.5), c1 = Math.ceil((xs[k + 1] - ox) / cell - 0.5) - 1;
      if (c0 < 0) c0 = 0;
      if (c1 >= cols) c1 = cols - 1;
      const base = j * cols;
      for (let c = c0; c <= c1; c++) out[base + c] = 1;
    }
  }
  return out;
}

/**
 * @param {Array<{mesh: import('./mesh.js').Mesh}>} objects meshes in plate coordinates (any position)
 * @param {object} s normalised process settings (see settings.js estimatorSettings)
 * @returns profile {source:'estimate', layers:[{index,z,h,wall,surface,solid,sparse,...}], totals}
 */
export function estimateProfile(objects, s) {
  const meshes = objects.map((o) => o.mesh);
  const bb = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const m of meshes) {
    const b = m.bbox();
    for (let k = 0; k < 3; k++) { bb.min[k] = Math.min(bb.min[k], b.min[k]); bb.max[k] = Math.max(bb.max[k], b.max[k]); }
  }
  const h = s.layer_height, h0 = s.initial_layer_print_height;
  const nWallCfg = Math.max(0, Math.round(s.wall_loops));
  const density = Math.max(0, Math.min(1, s.sparse_infill_density / 100));
  const pat = PATTERNS[String(s.sparse_infill_pattern || 'grid').toLowerCase()] || PATTERNS.grid;
  const flow = s.filament_flow_ratio ?? 1;
  const aFil = filamentArea(s.filament_diameter ?? 1.75);
  // Orca: the shell thickness in mm also sets a minimum number of layers
  const nTop = Math.max(0, Math.round(s.top_shell_layers), s.top_shell_thickness > 0 ? Math.ceil(s.top_shell_thickness / h - 1e-9) : 0);
  const nBot = Math.max(0, Math.round(s.bottom_shell_layers), s.bottom_shell_thickness > 0 ? Math.ceil(s.bottom_shell_thickness / h - 1e-9) : 0);
  const overlapFrac = (s.infill_wall_overlap ?? 15) / 100; // internal solid infill
  const surfaceOverlapFrac = (s.top_bottom_infill_wall_overlap ?? 25) / 100; // top / bottom surfaces
  const onlyOneWallTop = s.only_one_wall_top !== false;

  // layer stack: first layer h0, then h (as Orca does); a layer exists while its middle is below the top
  const stack = [];
  for (let z = h0; z - h / 2 < bb.max[2] - 1e-6; z += h) stack.push({ z, h: stack.length ? h : h0, mid: z - (stack.length ? h : h0) / 2 });

  // raster grid for the exposure analysis
  const dx = bb.max[0] - bb.min[0], dy = bb.max[1] - bb.min[1];
  const cell = Math.max(0.4, Math.max(dx, dy) / 240);
  const grid = { rows: Math.max(1, Math.ceil(dy / cell)), cols: Math.max(1, Math.ceil(dx / cell)) };
  // anchored on the bounding-box centre so that the result does not depend on where the object sits on the plate
  const ox = (bb.min[0] + bb.max[0]) / 2 - (grid.cols * cell) / 2, oy = (bb.min[1] + bb.max[1]) / 2 - (grid.rows * cell) / 2;

  const L = stack.length;
  const layers = new Array(L);
  const S = new Array(L), T = new Array(L), B = new Array(L);
  for (let k = 0; k < L; k++) {
    const { z, h: lh, mid } = stack[k];
    let segs = meshes[0].sliceSegments(mid);
    for (let i = 1; i < meshes.length; i++) {
      const a = meshes[i].sliceSegments(mid);
      const all = new Float64Array(segs.length + a.length);
      all.set(segs, 0); all.set(a, segs.length);
      segs = all;
    }
    const cl = chainLoops(segs);
    const first = k === 0;
    const wOut = first ? s.initial_layer_line_width : s.outer_wall_line_width;
    const wIn = first ? s.initial_layer_line_width : s.inner_wall_line_width;
    layers[k] = {
      index: k + 1, z, h: lh, area: cl.area, perimeter: cl.perimeter, euler: cl.euler, openLoops: cl.open,
      wOut, wIn, wall: 0, surface: 0, solid: 0, sparse: 0, cells: 0, topCells: 0, bottomCells: 0,
    };
    S[k] = rasterize(segs, grid, ox, oy, cell);
  }
  for (let k = 0; k < L; k++) {
    T[k] = new Uint8Array(S[k].length);
    B[k] = new Uint8Array(S[k].length);
    const above = k + 1 < L ? S[k + 1] : null, below = k > 0 ? S[k - 1] : null;
    let nT = 0, nB = 0, n = 0;
    for (let i = 0; i < S[k].length; i++) {
      if (!S[k][i]) continue;
      n++;
      if (!(above && above[i])) { T[k][i] = 1; nT++; }
      if (!(below && below[i])) { B[k][i] = 1; nB++; }
    }
    layers[k].cells = n; layers[k].topCells = nT; layers[k].bottomCells = nB;
  }

  for (let k = 0; k < L; k++) {
    const lay = layers[k];
    const { h: lh, perimeter: P, euler: chi, wOut, wIn } = lay;
    if (lay.cells === 0 || P <= 0) continue;
    const fTop = onlyOneWallTop ? lay.topCells / lay.cells : 0;
    const fBot = lay.bottomCells / lay.cells;
    // walls (the first layer is inset by the elephant-foot compensation)
    const efc = k === 0 ? (s.elefant_foot_compensation || 0) : 0;
    let wallVol = 0;
    for (let i = 1; i <= nWallCfg; i++) {
      const w = i === 1 ? wOut : wIn;
      const d = (i === 1 ? wOut / 2 : wOut + (i - 1.5) * wIn) + efc;
      let path = Math.max(0, P - 2 * PI * d * chi);
      if (i > 1) path *= 1 - fTop; // "only one wall on top surfaces"
      wallVol += path * mm3PerMm(w, lh, flow);
    }
    lay.wall = (wallVol / aFil) * WALL_K;
    // interior left by the walls
    const D = nWallCfg > 0 ? wOut + (nWallCfg - 1) * wIn * (1 - fTop) : 0;
    const band = nWallCfg > 0 ? Math.max(0, P * D - PI * D * D * chi) : 0;
    const interior = Math.max(0, lay.area - band);
    const Pinner = Math.max(0, P - 2 * PI * D * chi);
    // solid shells: which cells are solid, and which of them are visible top / bottom surface
    let solid = 0, bridge = 0;
    const n = S[k].length;
    const kb = k + nTop - 1; // the top-exposed layer that makes this layer the deepest one of its top shell
    for (let i = 0; i < n; i++) {
      if (!S[k][i]) continue;
      let isSolid = T[k][i] | B[k][i];
      if (!isSolid) {
        for (let j = k + 1; j <= Math.min(L - 1, k + nTop - 1); j++) if (T[j][i]) { isSolid = 1; break; }
      }
      if (!isSolid) {
        for (let j = Math.max(0, k - nBot + 1); j < k; j++) if (B[j][i]) { isSolid = 1; break; }
      }
      solid += isSolid;
      if (nTop >= 2 && kb < L && kb > k && T[kb][i]) bridge++;
    }
    const fracSolid = Math.min(1, solid / lay.cells);
    const fracBridge = Math.min(fracSolid, bridge / lay.cells);
    const fracSurface = Math.min(fracSolid, Math.max(0, (lay.topCells + lay.bottomCells - Math.min(lay.topCells, lay.bottomCells)) / lay.cells));
    const fracInternal = Math.max(0, fracSolid - fracSurface);
    const wSolid = s.solid_line_width, wTop = s.top_line_width, wSparse = s.sparse_infill_line_width;
    // solid infill reaches into the walls by the configured overlap
    const fillSolid = interior + overlapFrac * wSolid * Pinner;
    const fillSurface = interior + surfaceOverlapFrac * wTop * Pinner;
    lay.surface = (fillSurface * lh * flow * fracSurface * SURFACE_K) / aFil;
    const bridgeK = (1.5 * wSparse - STADIUM * lh) / wSparse; // internal bridge: 1.5x width on sparse spacing
    lay.solid = (fillSolid * lh * flow * (fracInternal * SOLID_K + fracBridge * (bridgeK - 1))) / aFil;
    // sparse infill (only where the layer is not solid)
    const fracSparse = Math.max(0, 1 - fracSolid);
    const spacing = wSparse - STADIUM * lh;
    const ideal = (interior * density) / spacing;
    lay.sparse = (fracSparse * (ideal * pat.k + pat.connect * pat.dirs * Pinner) * mm3PerMm(wSparse, lh, flow)) / aFil;
    lay.interior = interior; lay.innerPerimeter = Pinner; lay.fillArea = fillSolid; lay.sparseIdeal = ideal * fracSparse;
  }

  const totals = { layers: L, wall: 0, surface: 0, solid: 0, sparse: 0, print: 0, openLoops: 0 };
  for (const lay of layers) {
    totals.wall += lay.wall; totals.surface += lay.surface; totals.solid += lay.solid; totals.sparse += lay.sparse;
    totals.openLoops += lay.openLoops;
  }
  totals.print = totals.wall + totals.surface + totals.solid + totals.sparse;
  totals.grams = (totals.print * aFil * (s.filament_density ?? 1.24)) / 1000;
  return { source: 'estimate', layers, totals, pattern: pat, grid: { cell, rows: grid.rows, cols: grid.cols } };
}

// Calibration constants (see tools/calibrate.mjs).
const WALL_K = 0.996;
const SURFACE_K = 1.0;
const SOLID_K = 1.004;
