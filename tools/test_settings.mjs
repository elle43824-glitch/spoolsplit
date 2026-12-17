// Checks the generated project settings (Metadata/project_settings.config) for 1..4 filaments.
// Usage: node tools/test_settings.mjs [orca-test-dir]
import fs from 'node:fs';
import path from 'node:path';
import { buildProjectSettings, estimatorSettings, NOZZLES, processPresets, filamentPresets, DEFAULT_COLOURS } from '../js/settings.js';
import { CONFIG_KEYS } from '../js/configkeys.js';

const root = process.argv[2] || '/home/user/orca-test';
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.log('FAIL', msg); } };
const len = (v) => (Array.isArray(v) ? v.length : 1);
const ref = (n) => JSON.parse(fs.readFileSync(path.join(root, 'work', `x${n}`, 'Metadata', 'project_settings.config'), 'utf8').replace(/^\uFEFF/, ''));

// 1. every nozzle x process x a few materials builds without undefined / null
let combos = 0;
for (const nozzle of NOZZLES) {
  for (const process of processPresets(nozzle)) {
    for (const key of Object.keys(filamentPresets(nozzle))) {
      for (const n of [1, 2, 3, 4]) {
        const p = buildProjectSettings({ nozzle, process, filaments: Array.from({ length: n }, (_, i) => ({ key, colour: DEFAULT_COLOURS[i] })), overrides: { enable_prime_tower: '0' } });
        combos++;
        for (const [k, v] of Object.entries(p)) {
          check(v !== undefined && v !== null, `${nozzle}/${process}/${key}/${n}: ${k} is ${v}`);
          if (Array.isArray(v)) check(v.every((x) => x !== undefined && x !== null), `${nozzle}/${process}/${key}/${n}: ${k} has an empty entry`);
        }
        const s = estimatorSettings(p);
        check(s.layer_height > 0 && s.filament_diameter > 0 && s.outer_wall_line_width > 0, `${nozzle}/${process}/${key}/${n}: estimator settings`);
      }
    }
  }
}
console.log(`checked ${combos} nozzle/process/material/filament-count combinations`);

// 2. arity against Orca's own exports (1 and 4 filaments)
for (const n of [1, 4]) {
  const r = ref(n);
  const p = buildProjectSettings({ nozzle: '0.4', process: '0.20mm Standard', filaments: Array.from({ length: n }, (_, i) => ({ key: 'PLA', colour: DEFAULT_COLOURS[i] })), overrides: { enable_prime_tower: '0' } });
  let same = 0, diff = 0;
  // Keys that Orca's --export-3mf writes with the arity of the loaded preset rather than of the project:
  // the three "*_group" keys are UI bookkeeping that the G-code does not even contain, and the
  // 4-filament export was made from one loaded filament (the real 4-filament G-code has 4 colours
  // and 4 adhesiveness categories).
  const artifacts = new Set(['flush_volumes_matrix', 'compatible_machine_expression_group', 'different_settings_to_system', 'inherits_group', 'filament_colour', 'filament_adhesiveness_category']);
  for (const k of Object.keys(r)) {
    if (artifacts.has(k)) continue;
    const a = len(r[k]), b = len(p[k]);
    if (a === b) same++; else { diff++; check(false, `N=${n}: ${k} has ${b} entries, Orca export has ${a}`); }
  }
  console.log(`N=${n}: ${same} keys with the same arity as Orca's export, ${diff} different (of ${Object.keys(r).length})`);
  check(len(p.flush_volumes_matrix) === n * n, `N=${n}: flush_volumes_matrix has ${len(p.flush_volumes_matrix)} entries, expected ${n * n}`);
  check(len(p.filament_colour) === n && len(p.filament_adhesiveness_category) === n, `N=${n}: filament_colour / filament_adhesiveness_category must have ${n} entries`);
}

// 3. the specific rules
const p4 = buildProjectSettings({ nozzle: '0.4', process: '0.20mm Standard', filaments: ['PLA', 'PETG', 'TPU', 'PLA'].map((key, i) => ({ key, colour: DEFAULT_COLOURS[i] })), overrides: { enable_prime_tower: '0' } });
for (const k of CONFIG_KEYS.filamentKeys) check(len(p4[k]) === 4, `per-filament key ${k} has ${len(p4[k])} entries`);
for (const k of CONFIG_KEYS.extruderKeys) check(len(p4[k]) === 4, `extruder key ${k} has ${len(p4[k])} entries`);
const flow = { outer_wall_speed: ['200', '500'], inner_wall_speed: ['300', '600'], sparse_infill_speed: ['270', '600'], internal_solid_infill_speed: ['250', '600'], machine_max_speed_x: ['500', '200'], machine_max_speed_e: ['30', '25'], printer_flow_support: ['standard', 'high_flow'], process_flow_support: ['standard', 'high_flow'] };
for (const [k, v] of Object.entries(flow)) check(JSON.stringify(p4[k]) === JSON.stringify(v), `flow variant ${k} = ${JSON.stringify(p4[k])}, expected ${JSON.stringify(v)}`);
check(p4.printer_settings_id === 'Snapmaker U1 (0.4 nozzle)', 'printer_settings_id');
check(p4.print_settings_id === '0.20mm Standard @Snapmaker U1 (0.4 nozzle)', 'print_settings_id');
check(p4.filament_type.join() === 'PLA,PETG,TPU,PLA', 'mixed materials');
check(p4.filament_settings_id.length === 4 && p4.filament_settings_id[1].startsWith('Generic PETG'), 'filament preset names');
check(p4.enable_prime_tower === '0', 'prime tower off');
check(p4.gcode_flavor === 'klipper' && p4.single_extruder_multi_material === '0', 'U1 firmware settings');
const p1 = buildProjectSettings({ nozzle: '0.4', process: '0.20mm Standard', filaments: [{ key: 'PLA' }], overrides: {} });
check(len(p1.filament_colour) === 1 && len(p1.nozzle_diameter) === 4 && len(p1.retraction_length) === 4, 'N=1 arity');
console.log(failed ? `\n${failed} FAILED` : '\nall settings checks passed');
process.exit(failed ? 1 : 0);
