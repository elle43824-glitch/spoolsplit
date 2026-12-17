// Band planner: decides which z-ranges of the print use which filament.
//
// The print is sliced "by layer": every layer prints the walls and surfaces with the primary
// filament and the sparse infill with the filament of the band that contains the layer.
// Bands are global (the same z cuts for every object on the plate) so that a layer never needs
// more than two tools.
//
//   hidden        band filament prints the sparse infill only            (~1 tool change per band layer)
//   hidden-solid  band filament prints sparse + internal solid infill    (same, more leftover used)
//   visible       band filament prints everything in the band            (1 change per band, colour stripes)

export const MODES = {
  hidden: { label: 'Hidden (infill only)', demand: (L) => L.sparse, settings: (f) => ({ sparse_infill_filament: f }) },
  'hidden-solid': { label: 'Hidden (infill + solid shells)', demand: (L) => L.sparse + L.solid, settings: (f) => ({ sparse_infill_filament: f, solid_infill_filament: f }) },
  visible: { label: 'Visible (whole layers)', demand: (L) => L.wall + L.surface + L.solid + L.sparse, settings: (f) => ({ extruder: f }) },
};

const DEFAULTS = {
  mode: 'hidden',
  primary: 1,
  margin: 0.1, // fraction of every leftover spool that is kept as a safety reserve
  reserveMm: 300, // per spool: loading / priming / what stays in the hotend
  minBandMm: 1.0,
  order: 'smallest', // 'smallest' | 'largest' | 'slot'
};

/**
 * @param {{layers: Array<{index:number,z:number,h:number,wall:number,surface:number,solid:number,sparse:number}>}} profile
 * @param {Array<{filament:number, availableMm:number, name?:string, selected?:boolean}>} spools one per filament slot (1..4)
 * @param {object} [options]
 */
export function planBands(profile, spools, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const mode = MODES[o.mode] ? o.mode : 'hidden';
  const M = MODES[mode];
  const layers = profile.layers;
  const L = layers.length;
  const warnings = [];
  const byFilament = new Map(spools.map((s) => [s.filament, s]));
  if (!byFilament.has(o.primary)) warnings.push(`Primary filament T${o.primary - 1} is not in the spool list.`);

  const leftovers = spools
    .filter((s) => s.filament !== o.primary && s.selected !== false)
    .map((s) => ({ ...s, cap: Math.max(0, s.availableMm * (1 - o.margin) - o.reserveMm) }))
    .sort((a, b) => (o.order === 'largest' ? b.cap - a.cap : o.order === 'slot' ? a.filament - b.filament : a.cap - b.cap));

  const bands = [];
  let pos = 0;
  const unused = [];
  for (const s of leftovers) {
    let start = pos;
    while (start < L && M.demand(layers[start]) <= 0) start++;
    if (start >= L) { unused.push({ ...s, reason: 'no layers left' }); continue; }
    if (s.cap <= 0) { unused.push({ ...s, reason: 'not enough filament left after the reserve' }); continue; }
    let end = start, acc = 0;
    while (end < L && acc + M.demand(layers[end]) <= s.cap + 1e-9) { acc += M.demand(layers[end]); end++; }
    if (end === start) { unused.push({ ...s, reason: 'less than one layer of infill fits' }); continue; }
    const z0 = layers[start].z - layers[start].h, z1 = layers[end - 1].z;
    if (z1 - z0 < o.minBandMm - 1e-6) { unused.push({ ...s, reason: `band would be thinner than ${o.minBandMm} mm` }); continue; }
    bands.push({ filament: s.filament, start, end, z0, z1, mm: acc, layers: end - start, cap: s.cap, availableMm: s.availableMm });
    pos = end;
  }
  for (const s of leftovers) {
    if (!bands.some((b) => b.filament === s.filament) && !unused.some((u) => u.filament === s.filament)) {
      unused.push({ ...s, reason: 'no infill left to fill' });
    }
  }

  // per-layer filament assignment
  const layerFilament = new Int8Array(L).fill(o.primary);
  const layerBand = new Int8Array(L).fill(-1);
  bands.forEach((b, bi) => { for (let i = b.start; i < b.end; i++) { layerFilament[i] = b.filament; layerBand[i] = bi; } });

  // usage per filament
  const usage = new Map();
  const add = (f, key, v) => { const u = usage.get(f) || { filament: f, wall: 0, surface: 0, solid: 0, sparse: 0, print: 0 }; u[key] += v; u.print += v; usage.set(f, u); };
  let toolChanges = 0;
  let bandLayers = 0;
  let prev = -1;
  for (let i = 0; i < L; i++) {
    const lay = layers[i];
    const f = layerFilament[i];
    if (mode === 'visible') {
      add(f, 'wall', lay.wall); add(f, 'surface', lay.surface); add(f, 'solid', lay.solid); add(f, 'sparse', lay.sparse);
      if (lay.wall + lay.surface + lay.solid + lay.sparse > 0) {
        if (prev >= 0 && prev !== f) toolChanges++;
        prev = f;
      }
    } else {
      add(o.primary, 'wall', lay.wall); add(o.primary, 'surface', lay.surface);
      if (f === o.primary) { add(f, 'solid', lay.solid); add(f, 'sparse', lay.sparse); }
      else {
        if (mode === 'hidden-solid') add(f, 'solid', lay.solid); else add(o.primary, 'solid', lay.solid);
        add(f, 'sparse', lay.sparse);
        if (M.demand(lay) > 0) { toolChanges++; bandLayers++; }
      }
    }
  }
  const usageList = spools.map((s) => {
    const u = usage.get(s.filament) || { filament: s.filament, wall: 0, surface: 0, solid: 0, sparse: 0, print: 0 };
    const needed = u.print + (u.print > 0 ? o.reserveMm : 0);
    return { ...u, availableMm: s.availableMm, neededMm: needed, ok: needed <= s.availableMm + 1e-6, leftoverMm: s.availableMm - needed };
  });
  for (const u of usageList) {
    if (u.print > 0 && !u.ok) warnings.push(`T${u.filament - 1} needs ${(u.neededMm / 1000).toFixed(2)} m but only ${(u.availableMm / 1000).toFixed(2)} m is on the spool.`);
  }
  if (!bands.length && leftovers.length) warnings.push('No band fits the leftover spools: the print stays single-material.');
  for (const u of unused) warnings.push(`T${u.filament - 1} was not used: ${u.reason}.`);
  if (mode !== 'visible') {
    for (const b of bands) {
      if (b.cap - b.mm > 0.25 * b.cap) warnings.push(`T${b.filament - 1} is not used up: ${((b.cap - b.mm) / 1000).toFixed(2)} m stay on the spool (the print ends first).`);
    }
  }

  return {
    mode, options: o, bands, unused, layerFilament, layerBand, usage: usageList,
    toolChanges, bandLayers, warnings,
    zMin: L ? layers[0].z - layers[0].h : 0, zMax: L ? layers[L - 1].z : 0,
  };
}

/**
 * Modifier volumes for one object: boxes around the object's XY bounding box covering each band.
 * Returns [{ name, z0, z1, filament, settings }].
 */
export function modifiersForObject(plan, bbox, margin = 1.0) {
  const M = MODES[plan.mode];
  const eps = 0.001;
  const out = [];
  for (const b of plan.bands) {
    const z0 = Math.max(b.z0 - eps, bbox.min[2] - 1.0), z1 = Math.min(b.z1 + eps, bbox.max[2] + 1.0);
    if (z1 <= bbox.min[2] || z0 >= bbox.max[2]) continue;
    out.push({
      name: `Band T${b.filament - 1} z${b.z0.toFixed(2)}-${b.z1.toFixed(2)}`,
      z0, z1, filament: b.filament, settings: M.settings(b.filament),
    });
  }
  return out;
}
