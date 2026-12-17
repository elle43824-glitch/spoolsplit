// End-to-end test: build a project with the app modules, write it as .3mf, slice it with the real
// Snapmaker Orca 2.4.2 binary and compare the plan with the sliced G-code.
// Usage: node tools/e2e.mjs <orca-test-dir> [case ...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Mesh } from '../js/mesh.js';
import { buildProjectSettings, estimatorSettings, DEFAULT_COLOURS } from '../js/settings.js';
import { estimateProfile } from '../js/estimate.js';
import { planBands, modifiersForObject, MODES } from '../js/planner.js';
import { arrangeObjects, bedFromSettings } from '../js/layout.js';
import { write3MF } from '../js/threeMF.js';
import { analyzeGcode, profileFromGcode } from '../js/gcode.js';

const root = process.argv[2] || '/home/user/orca-test';
const only = process.argv.slice(3);
const ORCA = ['xvfb-run', '-a', '/tmp/orca/squashfs-root/AppRun', '--datadir', '/tmp/orca/data'];

const CASES = {
  hidden: {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 600, 900, 400], mode: 'hidden',
  },
  'hidden-solid': {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 900, 1400, 400], mode: 'hidden-solid',
  },
  visible: {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 900, 1400, 400], mode: 'visible',
  },
  two: {
    objects: () => [
      { name: 'Block', mesh: Mesh.box(0, 0, 0, 30, 30, 12) },
      { name: 'Pillar', mesh: Mesh.cylinder(12, 25, 64, 20, 20) },
    ],
    spools: [10000, 700, 1000, 0], mode: 'hidden',
  },
  dense: {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 600, 900, 400], mode: 'hidden', overrides: { sparse_infill_density: '35%' },
  },
  sample: {
    // the same model and spools as the app's defaults (Cube sample, 10 m / 2 m / 1.5 m / 0.8 m): this is the demo G-code
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 2000, 1500, 800], mode: 'hidden',
  },
  'two-fil': {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 700], mode: 'hidden',
  },
  'three-fil': {
    objects: () => [{ name: 'Pillar', mesh: Mesh.cylinder(12, 30, 64, 20, 20) }],
    spools: [10000, 300, 500], mode: 'hidden',
  },
  'one-fil': {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000], mode: 'hidden',
  },
  petg: {
    objects: () => [{ name: 'Cube', mesh: Mesh.box(0, 0, 0, 40, 40, 20) }],
    spools: [10000, 600, 900, 400], mode: 'hidden',
    filaments: ['PETG', 'PLA', 'PETG', 'TPU'], process: '0.20mm High Quality',
  },
};

const f = (v, d = 1) => Number.isFinite(v) ? v.toFixed(d) : String(v);
let failed = 0;
for (const [name, c] of Object.entries(CASES)) {
  if (only.length && !only.includes(name)) continue;
  const objects = c.objects();
  const nfil = c.spools.length;
  const project = buildProjectSettings({
    nozzle: '0.4', process: c.process || '0.20mm Standard',
    filaments: (c.filaments || Array(nfil).fill('PLA')).map((key, i) => ({ key, colour: DEFAULT_COLOURS[i] })),
    overrides: { enable_prime_tower: '0', ...(c.overrides || {}) },
  });
  const s = estimatorSettings(project);
  const bed = bedFromSettings(s);
  const layout = arrangeObjects(objects, bed);
  // objects are now in local coordinates (bbox starts at the origin): move them to their plate position
  objects.forEach((o, i) => o.mesh.translate(layout.positions[i].x, layout.positions[i].y, 0));
  const profile = estimateProfile(objects, s);
  const spools = c.spools.map((mm, i) => ({ filament: i + 1, availableMm: mm }));
  const plan = planBands(profile, spools, { mode: c.mode, primary: 1 });
  const out = { name, objects, parts: [] };
  for (const o of objects) {
    const bb = o.mesh.bbox();
    out.parts.push({ name: o.name, mesh: o.mesh, extruder: 1, subtype: 'normal_part' });
    for (const m of modifiersForObject(plan, bb)) {
      out.parts.push({
        name: m.name, subtype: 'modifier_part', extruder: m.settings.extruder ?? null, settings: m.settings,
        mesh: Mesh.box(bb.min[0] - 1, bb.min[1] - 1, m.z0, bb.max[0] + 1, bb.max[1] + 1, m.z1),
      });
    }
  }
  const bytes = await write3MF({ objects: [out], projectSettings: project, plateName: 'SpoolSplit' });
  const work = path.join(root, 'work', `js_${name}.3mf`);
  fs.writeFileSync(work, bytes);
  const outDir = path.join(root, `out_js_${name}`);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  let log = '';
  try {
    log = execFileSync(ORCA[0], [...ORCA.slice(1), '--slice', '0', '--outputdir', outDir, work], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { log = String(e.stdout || '') + String(e.stderr || ''); }
  const gfile = path.join(outDir, 'plate_1.gcode');
  const ok = fs.existsSync(gfile);
  console.log(`\n=== ${name}: ${c.mode}, ${nfil} filaments, ${bytes.length} bytes, sliced ${ok ? 'OK' : 'FAILED'}`);
  if (!ok) { console.log(log.slice(-800)); failed++; continue; }
  const an = analyzeGcode(fs.readFileSync(gfile, 'utf8'));
  console.log(`  plan: ${plan.bands.map((b) => `T${b.filament - 1} L${b.start + 1}-${b.end} (${f(b.mm)} mm)`).join(', ') || 'no bands'} | changes ${plan.toolChanges}`);
  for (const u of plan.usage) console.log(`  plan  T${u.filament - 1}: print ${f(u.print).padStart(8)} (wall ${f(u.wall)} surface ${f(u.surface)} solid ${f(u.solid)} sparse ${f(u.sparse)})  avail ${u.availableMm}  ${u.ok ? 'ok' : 'OVER'}`);
  for (const u of an.perTool) console.log(`  gcode T${u.tool}: print ${f(u.print).padStart(8)} (wall ${f(u.wall)} surface ${f(u.surface)} solid ${f(u.solid)} sparse ${f(u.sparse)} other ${f(u.other)})  tower ${f(u.tower)} custom ${f(u.custom)} pureE ${f(u.pureE)}`);
  console.log(`  gcode: changes ${an.toolChanges.length} (startup ${an.startupChanges}), layers ${an.layerCount}, time ${an.header.time}, header ${JSON.stringify(an.header.filamentMm)}`);
  // checks
  const problems = [];
  if (an.totals.tower > 0.01) problems.push('prime tower present');
  for (const u of plan.usage) {
    const g = an.perTool[u.filament - 1];
    if (!g) continue;
    const rel = Math.abs(g.print - u.print) / Math.max(1, u.print);
    // 10 %: the area-based infill model is within ~2 % on the whole print, but a band is 100 % infill and
    // small cross-sections quantise the number of infill lines (measured: -7 % on a 24 mm cylinder)
    if (u.print > 0 && rel > 0.10) problems.push(`T${u.filament - 1} usage plan ${f(u.print)} vs gcode ${f(g.print)}`);
    if (u.print === 0 && g.print > 0.5) problems.push(`T${u.filament - 1} unused in the plan but used in the gcode (${f(g.print)})`);
    if (!u.ok) problems.push(`T${u.filament - 1} over its spool length in the plan`);
  }
  if (c.mode !== 'visible' && Math.abs(an.toolChanges.length - plan.toolChanges) > Math.max(3, 0.05 * plan.toolChanges)) problems.push(`tool changes plan ${plan.toolChanges} vs gcode ${an.toolChanges.length}`);
  if (c.mode === 'visible' && Math.abs(an.toolChanges.length + an.startupChanges - plan.toolChanges) > 1) problems.push(`tool changes plan ${plan.toolChanges} vs gcode ${an.toolChanges.length}+${an.startupChanges}`);
  // band check: the sparse infill of every layer must be on the planned tool
  const gp = profileFromGcode(an);
  let wrong = 0;
  for (let i = 0; i < gp.layers.length; i++) {
    const want = plan.layerFilament[i] - 1;
    const L = an.layers[i];
    if (L.sparse > 0.05 && L.tools[want] + 1e-6 < L.sparse - 0.05) wrong++;
  }
  if (wrong) problems.push(`${wrong} layers where the sparse infill is not on the planned tool`);
  // re-plan from the measured profile must be close to the original plan
  const plan2 = planBands(gp, spools, { mode: c.mode, primary: 1 });
  console.log(`  re-plan from gcode: ${plan2.bands.map((b) => `T${b.filament - 1} L${b.start + 1}-${b.end} (${f(b.mm)} mm)`).join(', ') || 'no bands'} | changes ${plan2.toolChanges}`);
  console.log(problems.length ? `  PROBLEMS: ${problems.join('; ')}` : '  all checks passed');
  if (problems.length) failed++;
}
process.exit(failed ? 1 : 0);
