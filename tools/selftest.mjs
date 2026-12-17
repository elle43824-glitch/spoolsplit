// Unit tests of the joint generators: closed solids, no overlap between the two materials,
// interlock geometry, and the validation logic.  Usage: node tools/selftest.mjs
import { JOINTS, buildJoint, defaultParams, overlapVolume, pointInMesh, mirrorX, notchedPlate, jointReport, springGeometry } from '../js/joints.js';
import { Mesh } from '../js/mesh.js';
import { triangulate } from '../js/shapes.js';

let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed++; };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// --- primitives ---
{
  const m = notchedPlate(0, 20, 0, 40, 0, 1, 4, 10, 30, 8, 32, 3);
  const man = m.welded().checkManifold();
  check(man.isManifold, `notchedPlate is a closed solid (${JSON.stringify(man)})`);
  const expected = 20 * 40 * 4 - ((20 + 24) / 2) * 3 * 1; // box minus the trapezoid pocket
  check(near(m.volume(), expected, 1e-6), `notchedPlate volume ${m.volume().toFixed(3)} = ${expected.toFixed(3)}`);
  check(pointInMesh(m, 18.5, 20, 0.5) === false && pointInMesh(m, 18.5, 20, 2.5) === true, 'pocket is empty below the ceiling and solid above it');
  check(pointInMesh(m, 5, 20, 0.5) === true, 'plate is solid away from the pocket');
  const mx = mirrorX(m, 10);
  check(mx.welded().checkManifold().isManifold && near(mx.volume(), m.volume(), 1e-6), 'mirrorX keeps a closed solid with the same volume');
}

// --- every joint with default parameters ---
const results = {};
for (const type of Object.keys(JOINTS)) {
  const res = buildJoint(type, { ...defaultParams(type), layerHeight: 0.2 });
  results[type] = res;
  console.log(`\n=== ${JOINTS[type].label}`);
  for (const c of res.checks) console.log(`  [${c.level}] ${c.label}: ${c.value}`);
  console.log('  metrics:', Object.entries(res.metrics).map(([k, v]) => `${k}=${typeof v === 'number' ? Number(v.toFixed(3)) : v}`).join(' '));
  check(res.ok, `${type}: all default checks pass`);
  check(res.checks.find((c) => c.id.startsWith('closed')).ok && res.checks.find((c) => c.id === 'overlap').ok, `${type}: closed solids, no overlap`);
  check(res.rigid.volume() > 0 && res.flex.volume() > 0, `${type}: positive volumes (${(res.rigid.volume() / 1000).toFixed(2)} / ${(res.flex.volume() / 1000).toFixed(2)} cm3)`);
  check(near(res.rigid.bbox().min[2], 0, 1e-9) && near(res.flex.bbox().min[2], 0, 1e-9), `${type}: both parts sit on the bed (z = 0)`);
}

// --- hinge specifics ---
{
  const p = defaultParams('hinge');
  const r = results.hinge;
  const a = p.plate, d = p.keyDepth, f = p.keyFlare, L = p.length, w = p.webWidth, t = r.metrics.webThickness, g = p.gap;
  // the keys really are inside the plates: sample points inside the key footprint
  let inKey = 0, total = 0;
  for (let x = a - d + 0.3; x < a; x += 0.4) for (let y = L / 2 - w / 2 + 0.5; y < L / 2 + w / 2 - 0.5; y += 0.5) {
    total++;
    if (pointInMesh(r.flex, x, y, t / 2) && !pointInMesh(r.rigid, x, y, t / 2)) inKey++;
  }
  check(inKey === total, `hinge: the left key fills its pocket (${inKey}/${total} sample points are TPU only)`);
  // the flare makes the key wider at the back than at the mouth
  check(pointInMesh(r.flex, a - d + 0.3, L / 2 - w / 2 - f / 2, t / 2) && !pointInMesh(r.flex, a - 0.3, L / 2 - w / 2 - f / 2, t / 2), 'hinge: the key is wider at the back (dovetail undercut)');
  // pulling the web sideways would be stopped by the pocket: a point just outside the mouth at the flare height is rigid
  check(pointInMesh(r.rigid, a - d / 2, L / 2 - w / 2 - f / 2, t / 2) === false, 'hinge: the flare region is empty (the TPU key occupies it)');
  check(near(r.flex.volume(), (g * w + 2 * ((w + (w + 2 * f)) / 2) * d) * t, 1e-6), 'hinge: TPU volume = web + two trapezoid keys');
  const bad = buildJoint('hinge', { ...p, webThickness: 2.4, gap: 2 });
  check(!bad.ok && bad.checks.find((c) => c.id === 'strain').level === 'fail', `hinge: thick web with a short free length fails the strain check (${(bad.metrics.strain * 100).toFixed(0)} %)`);
  const thin = buildJoint('hinge', { ...p, webThickness: 0.4 });
  check(thin.ok && thin.metrics.webLayers === 3 && near(thin.metrics.webThickness, 0.6, 1e-9), 'hinge: a 2-layer web is raised to 3 layers (0.60 mm)');
  const tooThin = buildJoint('hinge', { ...p, webThickness: 1.2, thickness: 1.6 });
  check(!tooThin.ok && tooThin.checks.find((c) => c.id === 'cover').level === 'fail' && near(tooThin.metrics.webThickness, 1.0, 1e-9), `hinge: a 1.6 mm plate cannot hold a 1.2 mm web (web ${tooThin.metrics.webThickness.toFixed(2)} mm, cover ${(1.6 - tooThin.metrics.webThickness).toFixed(2)} mm)`);
  // a thicker first layer (U1 preset 0.20mm Standard): the web must end on a layer boundary
  const first = buildJoint('hinge', { ...p, initialLayerHeight: 0.25 });
  check(first.ok && first.metrics.webLayers === 4 && near(first.metrics.webThickness, 0.85, 1e-9) && near(first.metrics.strain, 0.85 * Math.PI / (2 * g), 1e-9), `hinge: with a 0.25 mm first layer the web is 0.85 mm = 4 layers (strain ${(first.metrics.strain * 100).toFixed(0)} %)`);
  const firstSpring = buildJoint('spring', { ...defaultParams('spring'), initialLayerHeight: 0.25 });
  check(firstSpring.ok && near(firstSpring.metrics.flexHeight, 8.05, 1e-9), 'spring: with a 0.25 mm first layer the TPU is 8.05 mm high (40 layers)');
  const firstGrip = buildJoint('grip', { ...defaultParams('grip'), initialLayerHeight: 0.25 });
  check(firstGrip.ok && near(firstGrip.metrics.size[2], 8.05, 1e-9), 'grip: with a 0.25 mm first layer the core is 8.05 mm high (40 layers)');
  const good = buildJoint('hinge', { ...p, foldAngle: 90 });
  check(good.ok && good.checks.find((c) => c.id === 'strain').ok, `hinge: 90 degree fold passes (${(good.metrics.strain * 100).toFixed(0)} %)`);
  const wide = buildJoint('hinge', { ...p, webWidth: 39 });
  check(wide.checks.find((c) => c.id === 'web-width').level === 'warn' && wide.ok, 'hinge: an oversized web width is reduced with a warning');
  for (const lh of [0.12, 0.16, 0.24, 0.28]) {
    const l0 = lh === 0.16 ? 0.2 : lh; // the U1 preset for 0.16 mm layers starts with 0.20 mm
    const x = buildJoint('hinge', { ...p, layerHeight: lh, initialLayerHeight: l0 });
    const want = l0 + (Math.max(3, Math.round((0.8 - l0) / lh) + 1) - 1) * lh;
    check(x.ok && x.checks.every((c) => c.ok) && near(x.metrics.webThickness, want, 1e-9), `hinge: valid at ${lh} mm layers (web ${x.metrics.webThickness.toFixed(2)} mm = ${x.metrics.webLayers} layers)`);
  }
}

// --- spring specifics ---
{
  const p = defaultParams('spring');
  const r = results.spring;
  check(r.metrics.segments === 3 && r.flex.welded().checkManifold().isManifold, 'spring: 3 arms, closed TPU solid');
  check(r.metrics.stiffness > 0.05 && r.metrics.stiffness < 20, `spring: plausible stiffness ${r.metrics.stiffness.toFixed(2)} N/mm`);
  check(near(r.metrics.armLength, p.gap - p.stripThickness - 1.2 - p.pitch, 1e-9), `spring: straight arm length ${r.metrics.armLength.toFixed(2)} mm`);
  const soft = buildJoint('spring', { ...p, stripThickness: 1.4 });
  check(soft.ok && soft.metrics.stiffness < r.metrics.stiffness, `spring: thinner strip is softer (${soft.metrics.stiffness.toFixed(2)} < ${r.metrics.stiffness.toFixed(2)} N/mm)`);
  const more = buildJoint('spring', { ...p, folds: 5, length: 60 });
  check(more.ok && more.metrics.segments === 5 && more.metrics.stiffness < r.metrics.stiffness, `spring: more arms are softer (${more.metrics.stiffness.toFixed(2)} N/mm)`);
  const tall = buildJoint('spring', { ...p, flexHeight: 10, thickness: 12 });
  check(tall.ok && near(tall.metrics.stiffness / r.metrics.stiffness, 10 / 8, 1e-9), 'spring: stiffness is proportional to the TPU height');
  const even = buildJoint('spring', { ...p, folds: 4 });
  check(even.checks.find((c) => c.id === 'folds').level === 'warn' && even.metrics.segments === 5, 'spring: even arm count is corrected with a warning');
  // the outline is a simple polygon whose triangulation has exactly its area
  const geo = springGeometry({ ...p }, 0.2);
  let area = 0, triArea = 0, crossings = 0;
  for (let i = 0; i < geo.poly.length; i++) { const a = geo.poly[i], b = geo.poly[(i + 1) % geo.poly.length]; area += a[0] * b[1] - b[0] * a[1]; }
  const ccw = (A, B, C) => (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]);
  for (const [a, b, c] of triangulate(geo.poly)) triArea += ccw(geo.poly[a], geo.poly[b], geo.poly[c]) / 2;
  for (let i = 0; i < geo.poly.length; i++) for (let j = i + 2; j < geo.poly.length; j++) {
    if (i === 0 && j === geo.poly.length - 1) continue;
    const a = geo.poly[i], b = geo.poly[(i + 1) % geo.poly.length], c = geo.poly[j], d = geo.poly[(j + 1) % geo.poly.length];
    if (ccw(a, b, c) * ccw(a, b, d) < -1e-9 && ccw(c, d, a) * ccw(c, d, b) < -1e-9) crossings++;
  }
  check(crossings === 0 && near(area / 2, triArea, 1e-9), `spring: strip outline is simple (${geo.poly.length} vertices) and triangulated exactly (${(area / 2).toFixed(2)} mm2)`);
  const fused = buildJoint('spring', { ...p, pitch: 2, stripThickness: 2 });
  check(!fused.ok && fused.buildable && fused.checks.find((c) => c.id === 'arms').level === 'fail', `spring: tight pitch triggers the arm clearance check (${fused.checks.find((c) => c.id === 'arms').value})`);
  const crowded = buildJoint('spring', { ...p, folds: 9, length: 30 });
  check(!crowded.ok && crowded.buildable && crowded.metrics.segments < 9 && crowded.checks.find((c) => c.id === 'folds').level === 'fail', `spring: too many arms for the plates are reduced (${crowded.metrics.segments} used)`);
  const one = buildJoint('spring', { ...p, folds: 1 });
  check(one.ok && one.flex.welded().checkManifold().isManifold && one.metrics.bendRadius === 0, 'spring: single straight arm builds');
  check(near(one.metrics.stiffness, 30 * 8 * 8 / 12 ** 3, 1e-9), `spring: single arm stiffness = E b t^3 / L^3 (${one.metrics.stiffness.toFixed(3)} N/mm)`);
  const over = buildJoint('spring', { ...p, travel: 12 });
  check(over.checks.find((c) => c.id === 'travel').level !== 'ok', 'spring: excessive travel is flagged');
  const fat = buildJoint('spring', { ...p, gap: 4, stripThickness: 3 });
  check(!fat.ok && fat.buildable && fat.checks.find((c) => c.id === 'gap').level === 'fail', `spring: a strip too thick for the gap is reduced (${fat.metrics.stripThickness} mm)`);
  // the bends stay clear of the plates: no TPU within 0.3 mm of the plate faces outside the keys
  const hs = r.metrics.flexHeight, yMid = p.length / 2 + p.pitch / 2;
  let clear = true;
  const h2 = p.stripThickness / 2;
  for (let y = p.length / 2 - p.pitch + h2 + 0.5; y <= p.length / 2 + p.pitch - h2 - 0.5; y += 0.25) {
    if (pointInMesh(r.flex, p.plate + 0.3, y, hs / 2) || pointInMesh(r.flex, p.plate + p.gap - 0.3, y, hs / 2)) clear = false;
  }
  check(clear, 'spring: bends keep clear of the plates');
  check(pointInMesh(r.flex, p.plate + p.gap / 2, p.length / 2, hs / 2), 'spring: the middle arm is there');
  check(pointInMesh(r.flex, p.plate + 0.2, p.length / 2 - p.pitch, hs / 2) && pointInMesh(r.flex, p.plate + p.gap - 0.2, p.length / 2 + p.pitch, hs / 2), 'spring: the first and last arms start at the keys');
  void yMid;
}

// --- grip specifics ---
{
  const p = defaultParams('grip');
  const r = results.grip;
  const hw = p.width / 2, land = r.metrics.land, L = p.length, h = r.metrics.size[2];
  check(near(h, p.height, 1e-9), 'grip: height kept');
  // every groove is filled with TPU
  let filled = 0, total = 0;
  for (let i = 0; i < p.grooves; i++) {
    const yc = land + i * (p.grooveWidth + land) + p.grooveWidth / 2;
    for (let x = hw - p.grooveDepth + 0.2; x < hw; x += 0.2) { total++; if (pointInMesh(r.flex, x, yc, h / 2) && !pointInMesh(r.rigid, x, yc, h / 2)) filled++; }
  }
  check(filled === total, `grip: the grooves are filled with TPU (${filled}/${total})`);
  check(pointInMesh(r.flex, 1.3, -p.sleeve / 2, h / 2) && pointInMesh(r.flex, 1.3, L + p.sleeve / 2, h / 2), 'grip: sleeve wraps both ends of the core');
  const loose = buildJoint('grip', { ...p, clearance: 0.2 });
  check(loose.ok && near(loose.metrics.engagement, p.grooveDepth - 0.2, 1e-9) && loose.flex.volume() < r.flex.volume(), 'grip: clearance reduces the engagement and the TPU volume');
  const deep = buildJoint('grip', { ...p, grooveDepth: 4, width: 8 });
  check(!deep.ok && deep.checks.find((c) => c.id === 'core').level === 'fail', 'grip: grooves that cut the core in two fail');
  const many = buildJoint('grip', { ...p, grooves: 8, grooveWidth: 12 });
  check(!many.ok && many.buildable && many.checks.find((c) => c.id === 'land').level === 'fail', `grip: too many grooves fail the land check (${many.checks.find((c) => c.id === 'land').value})`);
  // random parameters must never crash and never produce a broken solid
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let built = 0, broken = 0;
  for (let i = 0; i < 300; i++) {
    const type = Object.keys(JOINTS)[i % 3];
    const lh = [0.12, 0.16, 0.2, 0.24, 0.28][i % 5];
    const q = { layerHeight: lh, initialLayerHeight: [0.2, 0.25, lh, 0.2, lh][i % 5] };
    for (const d of JOINTS[type].params) q[d.key] = d.min + rnd() * (d.max - d.min);
    const x = buildJoint(type, q);
    if (!x.buildable) { broken++; console.log('   not buildable:', type, JSON.stringify(q), x.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.value}`).join('; ')); continue; }
    built++;
    if (!x.rigid.welded().checkManifold().isManifold || !x.flex.welded().checkManifold().isManifold || overlapVolume(x.rigid, x.flex, 0.5, x.layerHeight) > 0.002 * x.metrics.flexVolume + 1e-6) broken++;
  }
  check(broken === 0, `random parameters: ${built} builds, ${broken} broken or overlapping`);
}

// --- overlap detection really detects overlaps ---
{
  const a = Mesh.box(0, 0, 0, 10, 10, 2), b = Mesh.box(5, 0, 0, 15, 10, 2);
  check(near(overlapVolume(a, b, 0.25, 0.2), 5 * 10 * 2, 1e-6), `overlapVolume measures the common volume (${overlapVolume(a, b, 0.25, 0.2)} mm3)`);
  check(overlapVolume(a, Mesh.box(0, 0, 2, 10, 10, 4), 0.25, 0.2) === 0, 'overlapVolume is zero for stacked boxes');
}

console.log('\n' + jointReport(results.hinge, { 'Rigid material': 'PLA', 'Flexible material': 'TPU' }));
console.log(failed ? `${failed} FAILED` : 'ALL JOINT SELF-TESTS PASSED');
process.exit(failed ? 1 : 0);
