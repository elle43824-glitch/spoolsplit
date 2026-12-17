// Calibration / regression harness: compare the estimator with real Snapmaker Orca 2.4.2 slices.
// Usage: node tools/calibrate.mjs <orca-test-dir> [case ...]     (VERBOSE=1 for per-layer tables)
//        node tools/calibrate.mjs <orca-test-dir> --fit          (least-squares fit of pattern constants)
import fs from 'node:fs';
import path from 'node:path';
import { ZipReader } from '../js/zip.js';
import { parse3MF } from '../js/mesh.js';
import { estimateProfile, PATTERNS, mm3PerMm, filamentArea } from '../js/estimate.js';
import { estimatorSettings } from '../js/settings.js';
import { analyzeGcode } from '../js/gcode.js';

const root = process.argv[2] || '/home/user/orca-test';
const args = process.argv.slice(3);
const fit = args.includes('--fit');
const verbose = !!process.env.VERBOSE;
let cases = args.filter((a) => !a.startsWith('--'));
if (!cases.length) {
  cases = fs.readdirSync(path.join(root, 'work')).filter((f) => /^(c_|t_).*\.3mf$/.test(f)).map((f) => f.replace(/\.3mf$/, '')).sort();
}

function f(v, d = 1) { return Number.isFinite(v) ? v.toFixed(d) : String(v); }

const fits = new Map(); // pattern -> {n, s11, s12, s22, s1y, s2y, cases}
let worst = { rel: 0, name: '' };
for (const name of cases) {
  const file = path.join(root, 'work', name + '.3mf');
  const gfile = path.join(root, 'out_' + name, 'plate_1.gcode');
  if (!fs.existsSync(file) || !fs.existsSync(gfile)) { console.log(name.padEnd(26), 'missing'); continue; }
  const bytes = new Uint8Array(fs.readFileSync(file));
  const zip = new ZipReader(bytes);
  const cfg = JSON.parse(await zip.getText('Metadata/project_settings.config'));
  const objs = await parse3MF(bytes, ZipReader);
  const s = estimatorSettings(cfg);
  const est = estimateProfile(objs, s);
  const an = analyzeGcode(fs.readFileSync(gfile, 'utf8'));
  const g = an.totals, e = est.totals;
  const rel = (e.print - g.print) / g.print;
  if (Math.abs(rel) > Math.abs(worst.rel)) worst = { rel, name };
  if (!fit) {
    console.log(`\n=== ${name}  (${objs.length} obj, ${s.sparse_infill_pattern} ${s.sparse_infill_density}% walls ${s.wall_loops} top ${s.top_shell_layers} bottom ${s.bottom_shell_layers} lh ${s.layer_height})`);
    console.log(`  layers est ${e.layers} / gcode ${an.layerCount}   print est ${f(e.print)} gcode ${f(g.print)}  rel ${(rel * 100).toFixed(2)}%   header ${JSON.stringify(an.header.filamentMm)}  pureE ${f(g.pureE, 2)} custom ${f(g.custom, 2)} tower ${f(g.tower, 2)}`);
    const row = (label, a, b) => console.log(`  ${label.padEnd(8)} est ${f(a).padStart(9)}  gcode ${f(b).padStart(9)}  diff ${f(a - b).padStart(8)}  ratio ${f(a / b, 4)}`);
    row('wall', e.wall, g.wall + g.other);
    row('surface', e.surface, g.surface);
    row('solid', e.solid, g.solid);
    row('sparse', e.sparse, g.sparse);
    const n = Math.min(est.layers.length, an.layers.length);
    const stat = { wall: [0, 0], surface: [0, 0], solid: [0, 0], sparse: [0, 0] };
    for (let i = 0; i < n; i++) {
      const pairs = [['wall', est.layers[i].wall, an.layers[i].wall + an.layers[i].other], ['surface', est.layers[i].surface, an.layers[i].surface], ['solid', est.layers[i].solid, an.layers[i].solid], ['sparse', est.layers[i].sparse, an.layers[i].sparse]];
      for (const [k, a, b] of pairs) { stat[k][0] += Math.abs(a - b); stat[k][1] = Math.max(stat[k][1], Math.abs(a - b)); }
    }
    console.log('  per-layer mean|max abs err [mm]: ' + Object.keys(stat).map((k) => `${k} ${f(stat[k][0] / n, 3)}|${f(stat[k][1], 2)}`).join('  '));
    if (verbose) {
      for (let i = 0; i < n; i++) {
        const L = est.layers[i], G = an.layers[i];
        console.log(`   L${String(i + 1).padStart(3)} z=${f(G.z, 2).padStart(6)} | wall ${f(L.wall, 2).padStart(7)} ${f(G.wall + G.other, 2).padStart(7)} | surf ${f(L.surface, 2).padStart(7)} ${f(G.surface, 2).padStart(7)} | solid ${f(L.solid, 2).padStart(7)} ${f(G.solid, 2).padStart(7)} | sparse ${f(L.sparse, 2).padStart(7)} ${f(G.sparse, 2).padStart(7)}`);
      }
    }
  } else {
    // fit: measured path = k * ideal + connect * dirs * innerPerimeter
    const aFil = filamentArea(s.filament_diameter), pat = est.pattern;
    const n = Math.min(est.layers.length, an.layers.length);
    let used = 0;
    for (let i = 0; i < n; i++) {
      const L = est.layers[i], G = an.layers[i];
      if (!(L.sparseIdeal > 0) || !(G.sparse > 0)) continue;
      const y = (G.sparse * aFil) / mm3PerMm(s.sparse_infill_line_width, L.h, s.filament_flow_ratio);
      const x1 = L.sparseIdeal, x2 = pat.dirs * L.innerPerimeter;
      const acc = fits.get(s.sparse_infill_pattern) || { n: 0, s11: 0, s12: 0, s22: 0, s1y: 0, s2y: 0, cases: new Set() };
      acc.n++; acc.s11 += x1 * x1; acc.s12 += x1 * x2; acc.s22 += x2 * x2; acc.s1y += x1 * y; acc.s2y += x2 * y; acc.cases.add(name);
      fits.set(s.sparse_infill_pattern, acc);
      used++;
    }
    console.log(`${name.padEnd(26)} pattern ${s.sparse_infill_pattern.padEnd(18)} dens ${String(s.sparse_infill_density).padStart(3)}%  print rel ${(rel * 100).toFixed(2).padStart(6)}%  sparse est ${f(e.sparse).padStart(8)} gcode ${f(g.sparse).padStart(8)}  layers used ${used}`);
  }
}
if (fit) {
  console.log('\npattern               n     k        connect   (k=1, connect=0 -> ratio est/gcode)');
  for (const [p, a] of [...fits].sort()) {
    const det = a.s11 * a.s22 - a.s12 * a.s12;
    let k, c;
    if (det > 1e-6 * a.s11 * a.s22) { k = (a.s1y * a.s22 - a.s2y * a.s12) / det; c = (a.s11 * a.s2y - a.s12 * a.s1y) / det; }
    else { k = a.s1y / a.s11; c = 0; }
    console.log(`${p.padEnd(20)} ${String(a.n).padStart(5)}  ${f(k, 4)}  ${f(c, 4)}   cases: ${[...a.cases].join(',')}`);
  }
}
console.log(`\nworst total error: ${(worst.rel * 100).toFixed(2)}% (${worst.name})`);
