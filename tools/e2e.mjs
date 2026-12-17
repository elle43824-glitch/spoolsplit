// End-to-end test: generate each joint, write the .3mf, slice it with the real Snapmaker Orca 2.4.2
// and check that the rigid part is printed by T0, the flexible part by T1, solid where it must be.
// Usage: node tools/e2e.mjs <orca-test-dir> [joint ...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { JOINTS, buildJoint, defaultParams } from '../js/joints.js';
import { exportJoint, processInfo } from '../js/export.js';
import { analyzeGcode } from '../js/gcode.js';
import { filamentArea } from '../js/estimate.js';

const root = process.argv[2] || '/home/user/orca-test';
const only = process.argv.slice(3);
const ORCA = ['xvfb-run', '-a', '/tmp/orca/squashfs-root/AppRun', '--datadir', '/tmp/orca/data'];
const f = (v, d = 1) => Number.isFinite(v) ? v.toFixed(d) : String(v);

function slice(name, bytes) {
  const work = path.join(root, 'work', `fj_${name}.3mf`);
  fs.writeFileSync(work, bytes);
  const outDir = path.join(root, `out_fj_${name}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  try { execFileSync(ORCA[0], [...ORCA.slice(1), '--slice', '0', '--outputdir', outDir, work], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { /* Orca prints harmless errors */ }
  const gfile = path.join(outDir, 'plate_1.gcode');
  if (!fs.existsSync(gfile)) return null;
  return analyzeGcode(fs.readFileSync(gfile, 'utf8'));
}

let failed = 0;
for (const type of Object.keys(JOINTS)) {
  if (only.length && !only.includes(type)) continue;
  const info = processInfo('0.4', 0.2);
  const res = buildJoint(type, { ...defaultParams(type), layerHeight: info.layerHeight, initialLayerHeight: info.initialLayerHeight });
  const ex = exportJoint(res, { nozzle: '0.4', rigidKey: 'PLA', flexKey: 'TPU', flexInfill: JOINTS[type].flexInfill });
  const bytes = await ex.bytes;
  const an = slice(type, bytes);
  console.log(`\n=== ${JOINTS[type].label}: ${res.metrics.size.map((v) => f(v)).join(' x ')} mm, ${bytes.length} bytes, ${ex.process}`);
  if (!an) { console.log('  SLICING FAILED'); failed++; continue; }
  const aFil = filamentArea(1.75);
  const T0 = an.perTool[0] || { print: 0 }, T1 = an.perTool[1] || { print: 0 };
  for (const [i, p] of an.perTool.entries()) console.log(`  gcode T${i}: print ${f(p.print)} mm (wall ${f(p.wall)} surface ${f(p.surface)} solid ${f(p.solid)} sparse ${f(p.sparse)})  tower ${f(p.tower)}  custom ${f(p.custom)}  pureE ${f(p.pureE)}`);
  console.log(`  gcode: ${an.layerCount} layers, ${an.toolChanges.length} tool change(s) (+${an.startupChanges} at start), time ${an.header.time}, header ${JSON.stringify(an.header.filamentMm)}`);
  const problems = [];
  if (!res.ok) problems.push('generator checks do not pass');
  if (T0.print < 50) problems.push('T0 (rigid) prints almost nothing');
  if (T1.print < 20) problems.push('T1 (flexible) prints almost nothing');
  if (an.perTool.length !== 2) problems.push(`expected 2 tools, got ${an.perTool.length}`);
  if (an.totals.tower <= 0) problems.push('no prime tower although both materials are visible');
  if (T0.wall <= 0 || T1.wall <= 0) problems.push('a part has no walls');
  // the flexible part is printed solid: extruded volume ~ solid volume
  const vFlex = T1.print * aFil, vRigid = T0.print * aFil;
  const rFlex = vFlex / res.metrics.flexVolume, rRigid = vRigid / res.metrics.rigidVolume;
  console.log(`  extruded volume vs solid volume: flexible ${f(rFlex * 100, 0)} %, rigid ${f(rRigid * 100, 0)} %`);
  if (rFlex < 0.85 || rFlex > 1.12) problems.push(`flexible part is not printed solid (${f(rFlex * 100, 0)} % of its volume)`);
  if (rRigid < 0.35 || rRigid > 1.05) problems.push(`rigid part fill is implausible (${f(rRigid * 100, 0)} %)`);
  if (T1.sparse > 0.5 * T1.print) problems.push('the flexible part has sparse infill although 100 % was requested');
  if (T0.sparse <= 0 && res.metrics.rigidVolume > 1500) problems.push('the rigid part has no sparse infill');
  // where is T1 used in Z? (hinge: only the first layers; spring: the TPU height; grip: all layers)
  const t1Layers = an.layers.map((l, i) => (l.tools && l.tools[1] > 0.05 ? i + 1 : 0)).filter(Boolean);
  const top = t1Layers.length ? Math.max(...t1Layers) : 0;
  const zTop = an.layers[top - 1] ? an.layers[top - 1].z : 0;
  console.log(`  T1 prints in ${t1Layers.length} layer(s), up to layer ${top} (z = ${f(zTop, 2)} mm)`);
  const want = type === 'hinge' ? res.metrics.webThickness : type === 'spring' ? res.metrics.flexHeight : res.metrics.size[2];
  // the top of the last T1 layer is the layer boundary the generator used
  if (Math.abs(zTop - want) > 0.011) problems.push(`T1 should reach z = ${want} mm but reaches ${f(zTop, 2)} mm`);
  if (type === 'hinge' && t1Layers.some((l) => l > res.metrics.webLayers)) problems.push('T1 prints above the web');
  console.log(problems.length ? `  PROBLEMS: ${problems.join('; ')}` : '  all checks passed');
  if (problems.length) failed++;
}
process.exit(failed ? 1 : 0);
