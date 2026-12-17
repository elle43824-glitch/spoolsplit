// Plate layout: put every object on the bed (z = 0), packed in rows with a gap and centred.
// The caller keeps the returned positions; Orca can re-arrange later, modifiers follow their object.

/**
 * @param {Array<{mesh: import('./mesh.js').Mesh}>} objects meshes are moved in place so that their
 *        bounding box starts at the origin (x = 0, y = 0, z = 0)
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} bed printable area
 * @param {number} gap spacing between objects [mm]
 * @returns {{positions: Array<{x:number,y:number}>, width:number, depth:number, fits:boolean}}
 */
export function arrangeObjects(objects, bed, gap = 5) {
  const items = objects.map((o) => {
    const bb = o.mesh.bbox();
    o.mesh.translate(-bb.min[0], -bb.min[1], -bb.min[2]);
    const b = o.mesh.bbox();
    return { w: b.max[0] - b.min[0], d: b.max[1] - b.min[1] };
  });
  const bedW = bed.maxX - bed.minX, bedD = bed.maxY - bed.minY;
  const order = items.map((_, i) => i).sort((a, b) => items[b].d - items[a].d || items[b].w - items[a].w);
  const placed = new Array(items.length);
  let x = 0, y = 0, rowDepth = 0, width = 0;
  for (const i of order) {
    const it = items[i];
    if (x > 0 && x + it.w > bedW) { x = 0; y += rowDepth + gap; rowDepth = 0; }
    placed[i] = { x, y };
    x += it.w + gap;
    rowDepth = Math.max(rowDepth, it.d);
    width = Math.max(width, x - gap);
  }
  const depth = y + rowDepth;
  const ox = bed.minX + Math.max(0, (bedW - width) / 2), oy = bed.minY + Math.max(0, (bedD - depth) / 2);
  return {
    positions: placed.map((p) => ({ x: ox + p.x, y: oy + p.y })),
    width, depth, fits: width <= bedW && depth <= bedD,
  };
}

/** Printable area from the settings ("0.5x1,270.5x1,270.5x271,0.5x271"). */
export function bedFromSettings(s) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of s.printable_area || []) {
    const m = /^(-?[\d.]+)x(-?[\d.]+)$/.exec(String(p).trim());
    if (!m) continue;
    const x = parseFloat(m[1]), y = parseFloat(m[2]);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 270, maxY: 270 };
  return { minX, minY, maxX, maxY };
}
