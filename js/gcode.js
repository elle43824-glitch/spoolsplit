// G-code analyser for Snapmaker Orca 2.4.2 output (U1, Klipper flavour, relative extrusion M83).
//
// It separates, per tool and per layer:
//   wall     outer / inner / overhang walls
//   surface  top + bottom surfaces (always the primary filament in hidden mode)
//   solid    internal solid infill, internal bridges (optionally the band filament)
//   sparse   sparse infill (what a hidden band filament consumes)
//   support  support body / interface
//   other    skirt, brim, gap fill
//   tower    prime tower
//   custom   ";TYPE:Custom" moves (start / end G-code purge lines)
//   pureE    NET extrusion without XY motion (start purge, tool-change pre-extrude minus the
//            matching retraction); layer-change retract / deretract pairs cancel out
// so that "print" = wall + surface + solid + sparse + support + other, and "waste" = tower + custom + pureE.

export const CAT = { wall: 0, surface: 1, solid: 2, sparse: 3, support: 4, other: 5, tower: 6, custom: 7 };
const NCAT = 8;
const MAXTOOLS = 8;
const NAMES = ['wall', 'surface', 'solid', 'sparse', 'support', 'other', 'tower', 'custom'];

export function categoryOf(type) {
  const t = type.toLowerCase();
  if (t.includes('tower')) return CAT.tower;
  if (t.includes('custom')) return CAT.custom;
  if (t.includes('support')) return CAT.support;
  if (t.includes('sparse')) return CAT.sparse;
  if (t.includes('wall')) return CAT.wall;
  if (t.includes('surface')) return CAT.surface; // "Top surface", "Bottom surface"
  if (t.includes('solid') || t.includes('bridge')) return CAT.solid;
  return CAT.other;
}

/** Fast decimal parser for G-code numbers (no exponent). Returns NaN on anything unexpected. */
function parseNum(text, start, end) {
  let i = start;
  while (i < end && text.charCodeAt(i) <= 32) i++;
  let sign = 1;
  const c0 = text.charCodeAt(i);
  if (c0 === 45) { sign = -1; i++; } else if (c0 === 43) { i++; }
  let int = 0, frac = 0, scale = 1, digits = 0;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) { int = int * 10 + (c - 48); i++; digits++; } else break;
  }
  if (i < end && text.charCodeAt(i) === 46) {
    i++;
    while (i < end) {
      const c = text.charCodeAt(i);
      if (c >= 48 && c <= 57) { frac = frac * 10 + (c - 48); scale *= 10; i++; digits++; } else break;
    }
  }
  if (!digits) return NaN;
  return sign * (int + frac / scale);
}

/** "26m 32s" / "1h 2m 3s" / "45s" -> seconds */
export function parseDuration(s) {
  let total = 0;
  const re = /(\d+(?:\.\d+)?)\s*([dhms])/g;
  let m;
  while ((m = re.exec(s))) {
    const v = parseFloat(m[1]);
    if (m[2] === 'd') total += v * 86400;
    else if (m[2] === 'h') total += v * 3600;
    else if (m[2] === 'm') total += v * 60;
    else total += v;
  }
  return total;
}

function splitList(raw, sep) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') { inQ = !inQ; continue; }
    if (!inQ && ch === sep) { out.push(cur); cur = ''; continue; }
    if (inQ && ch === '\\' && i + 1 < raw.length) { cur += raw[i + 1] === 'n' ? '\n' : raw[i + 1]; i++; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** CONFIG_BLOCK value -> array (string arrays use ';', numeric arrays use ','). */
export function configList(raw) {
  if (raw === undefined || raw === null) return [];
  const s = String(raw);
  if (s.includes(';')) return splitList(s, ';');
  if (s.includes(',')) return splitList(s, ',');
  return [s.replace(/^"|"$/g, '')];
}

/**
 * @param {string} text  the .gcode file content
 * @returns analysis object (see README of the module for the fields)
 */
export function analyzeGcode(text) {
  const n = text.length;
  let pos = 0;
  let tool = 0, rel = true, E = 0, x = 0, y = 0, z = 0;
  let type = '', cat = CAT.other;
  let layerIndex = -1;
  const layers = [];
  const perTool = new Float64Array(MAXTOOLS * NCAT);
  const pureE = new Float64Array(MAXTOOLS);
  const changes = [];
  let startupChanges = 0;
  let maxTool = 0;
  const header = { filamentMm: null, filamentG: null, time: null, timeSeconds: null };
  const config = {};
  let inConfig = false;
  const typeNames = new Set();

  while (pos < n) {
    let eol = text.indexOf('\n', pos);
    if (eol < 0) eol = n;
    const c = text.charCodeAt(pos);

    if (c === 59) { // ';'
      if (text.startsWith(';LAYER_CHANGE', pos)) {
        layerIndex = layers.length;
        layers.push({ index: layerIndex + 1, z: NaN, e: new Float64Array(MAXTOOLS * NCAT) });
      } else if (text.startsWith(';Z:', pos)) {
        if (layerIndex >= 0) layers[layerIndex].z = parseNum(text, pos + 3, eol);
      } else if (text.startsWith(';TYPE:', pos)) {
        let end = eol;
        while (end > pos && text.charCodeAt(end - 1) <= 32) end--;
        type = text.slice(pos + 6, end);
        typeNames.add(type);
        cat = categoryOf(type);
      } else if (text.startsWith('; CONFIG_BLOCK_START', pos)) {
        inConfig = true;
      } else if (text.startsWith('; CONFIG_BLOCK_END', pos)) {
        inConfig = false;
      } else if (inConfig) {
        const eq = text.indexOf(' = ', pos + 2);
        if (eq > 0 && eq < eol) config[text.slice(pos + 2, eq)] = text.slice(eq + 3, eol).replace(/\r$/, '');
      } else if (text.startsWith('; filament used [mm]', pos)) {
        header.filamentMm = splitList(text.slice(text.indexOf('=', pos) + 1, eol).trim(), ',').map(Number);
      } else if (text.startsWith('; filament used [g]', pos)) {
        header.filamentG = splitList(text.slice(text.indexOf('=', pos) + 1, eol).trim(), ',').map(Number);
      } else if (text.startsWith('; estimated printing time (normal mode)', pos)) {
        header.time = text.slice(text.indexOf('=', pos) + 1, eol).trim();
        header.timeSeconds = parseDuration(header.time);
      }
    } else if (c === 71) { // 'G'
      const c1 = text.charCodeAt(pos + 1);
      const c2 = text.charCodeAt(pos + 2);
      if ((c1 === 48 || c1 === 49 || c1 === 50 || c1 === 51) && c2 <= 32) {
        // G0 / G1 (G2 / G3 arcs only carry Z hops in Orca output: no extrusion, position only)
        const arc = c1 === 50 || c1 === 51;
        let i = pos + 2;
        let nx = x, ny = y, nz = z, ne = NaN;
        while (i < eol) {
          const ch = text.charCodeAt(i);
          if (ch <= 32) { i++; continue; }
          let j = i + 1;
          while (j < eol && text.charCodeAt(j) > 32) j++;
          if (ch === 88) nx = parseNum(text, i + 1, j);
          else if (ch === 89) ny = parseNum(text, i + 1, j);
          else if (ch === 90) nz = parseNum(text, i + 1, j);
          else if (ch === 69) ne = parseNum(text, i + 1, j);
          i = j;
        }
        if (!arc && ne === ne) {
          const d = rel ? ne : ne - E;
          E = rel ? E + ne : ne;
          const dx = nx - x, dy = ny - y;
          if (d <= 0 || dx * dx + dy * dy < 1e-4) {
            // no extrusion into the part: retractions and wipes (-), deretractions (+), priming.
            // The NET sum is the filament that left the spool without ending up in the model
            // (start purge, tool-change pre-extrude minus the matching retraction).
            pureE[tool] += d;
          } else {
            const k = tool * NCAT + cat;
            perTool[k] += d;
            if (layerIndex >= 0) layers[layerIndex].e[k] += d;
          }
        }
        x = nx; y = ny; z = nz;
      } else if (c1 === 57 && c2 === 50) {
        // G92 E0
        let i = pos + 3;
        while (i < eol) {
          const ch = text.charCodeAt(i);
          if (ch <= 32) { i++; continue; }
          let j = i + 1;
          while (j < eol && text.charCodeAt(j) > 32) j++;
          if (ch === 69) E = parseNum(text, i + 1, j);
          i = j;
        }
      }
    } else if (c === 84) { // 'T'
      const c1 = text.charCodeAt(pos + 1);
      if (c1 >= 48 && c1 <= 57) {
        const nt = c1 - 48;
        if (nt !== tool) {
          if (layerIndex >= 0) changes.push({ layer: layerIndex + 1, from: tool, to: nt });
          else startupChanges++;
        }
        tool = nt;
        if (nt > maxTool) maxTool = nt;
      }
    } else if (c === 77) { // 'M'
      if (text.startsWith('M83', pos)) rel = true;
      else if (text.startsWith('M82', pos)) rel = false;
    }
    pos = eol + 1;
  }

  const toolCount = Math.max(maxTool + 1, header.filamentMm ? header.filamentMm.length : 0);
  const outLayers = layers.map((L) => {
    const sum = new Float64Array(NCAT);
    const tools = [];
    for (let t = 0; t < toolCount; t++) {
      let pt = 0;
      for (let k = 0; k < NCAT; k++) { sum[k] += L.e[t * NCAT + k]; if (k !== CAT.tower && k !== CAT.custom) pt += L.e[t * NCAT + k]; }
      tools.push(pt);
    }
    return {
      index: L.index, z: L.z,
      wall: sum[CAT.wall], surface: sum[CAT.surface], solid: sum[CAT.solid], sparse: sum[CAT.sparse],
      support: sum[CAT.support], other: sum[CAT.other], tower: sum[CAT.tower], custom: sum[CAT.custom], tools,
    };
  });
  const toolsOut = [];
  const totals = { wall: 0, surface: 0, solid: 0, sparse: 0, support: 0, other: 0, tower: 0, custom: 0, pureE: 0, print: 0, waste: 0, total: 0 };
  for (let t = 0; t < toolCount; t++) {
    const o = { tool: t };
    let print = 0;
    for (let k = 0; k < NCAT; k++) {
      o[NAMES[k]] = perTool[t * NCAT + k];
      totals[NAMES[k]] += o[NAMES[k]];
      if (k !== CAT.tower && k !== CAT.custom) print += o[NAMES[k]];
    }
    o.pureE = pureE[t];
    o.print = print;
    o.waste = o.tower + o.custom + o.pureE;
    o.total = print + o.waste;
    totals.pureE += o.pureE;
    totals.print += print;
    totals.waste += o.waste;
    totals.total += o.total;
    toolsOut.push(o);
  }
  const colours = configList(config.filament_colour);
  return {
    layers: outLayers,
    perTool: toolsOut,
    totals,
    toolChanges: changes,
    startupChanges,
    layerCount: outLayers.length,
    header,
    config,
    typeNames: [...typeNames],
    toolCount,
    colours,
  };
}

/**
 * Per-layer profile in the shape the planner consumes (same fields as estimate.js):
 *   wall    = walls + skirt / brim / other        (always the primary filament in hidden mode)
 *   surface = top + bottom surfaces                (always the primary filament in hidden mode)
 *   solid   = internal solid infill + bridges      (band filament only with "hidden-solid")
 *   sparse  = sparse infill                        (the band filament)
 * Layer heights are taken from the Z of two consecutive layers (needed for the band cut planes).
 */
export function profileFromGcode(analysis) {
  const ls = analysis.layers;
  const hOf = (i) => {
    if (i > 0 && Number.isFinite(ls[i].z) && Number.isFinite(ls[i - 1].z)) return ls[i].z - ls[i - 1].z;
    if (i + 1 < ls.length && Number.isFinite(ls[i].z) && Number.isFinite(ls[i + 1].z)) return ls[i + 1].z - ls[i].z;
    return NaN;
  };
  const h0 = hOf(0);
  return {
    source: 'gcode',
    layers: ls.map((L, i) => ({
      index: L.index, z: L.z, h: i === 0 ? (Number.isFinite(h0) ? h0 : 0.2) : hOf(i),
      wall: L.wall + L.other, surface: L.surface, solid: L.solid + L.support, sparse: L.sparse,
    })),
    totals: {
      layers: analysis.layerCount,
      wall: analysis.totals.wall + analysis.totals.other,
      surface: analysis.totals.surface,
      solid: analysis.totals.solid + analysis.totals.support,
      sparse: analysis.totals.sparse,
      print: analysis.totals.print,
    },
  };
}
