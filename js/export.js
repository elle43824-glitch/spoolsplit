// Turns a generated joint into a Snapmaker Orca project (.3mf) for the U1:
//   extruder 1 (T0) = rigid part, extruder 2 (T1) = flexible part, prime tower on (both are visible),
//   per-part settings for the two materials.

import { buildProjectSettings, processPresets, filamentPresets, DEFAULT_COLOURS, num } from './settings.js';
import { PROFILES } from './profiles.js';
import { bedFromSettings } from './layout.js';
import { write3MF } from './threeMF.js';

export const RIGID_MATERIALS = ['PLA', 'PETG', 'PCTG', 'ABS', 'ASA', 'PA', 'PC', 'PLA_CF', 'PETG_CF'];
export const FLEX_MATERIALS = ['TPU', 'TPU95A_HF'];

/** Preset of the U1 whose layer height matches (e.g. 0.2 -> "0.20mm Standard"). */
export function processFor(nozzle, layerHeight) {
  const list = processPresets(nozzle);
  const want = `${layerHeight.toFixed(2)}mm`;
  return list.find((p) => p.startsWith(want)) || list.find((p) => p.includes('Standard')) || list[0];
}

/** Layer heights of the process preset that goes with a nozzle and a layer height. */
export function processInfo(nozzle, layerHeight) {
  const name = processFor(nozzle, layerHeight);
  const cfg = PROFILES.process[nozzle]?.[name]?.config || {};
  const lh = num(cfg.layer_height, layerHeight);
  return { name, layerHeight: lh, initialLayerHeight: num(cfg.initial_layer_print_height, lh) };
}

export function availableMaterials(nozzle) {
  const have = filamentPresets(nozzle);
  return {
    rigid: RIGID_MATERIALS.filter((k) => have[k]),
    flex: FLEX_MATERIALS.filter((k) => have[k]),
  };
}

/**
 * @param {object} res   result of buildJoint()
 * @param {object} o     { nozzle, rigidKey, flexKey, rigidColour, flexColour, flexInfill, rigidInfill }
 * @returns {{project: object, bytes: Promise<Uint8Array>, name: string, partSettings: object}}
 */
export function exportJoint(res, o) {
  if (!res.buildable) throw new Error('This joint cannot be exported: fix the failed checks first.');
  const nozzle = o.nozzle || '0.4';
  const mats = availableMaterials(nozzle);
  if (!mats.flex.length) throw new Error(`The ${nozzle} mm nozzle has no flexible (TPU) filament preset on the Snapmaker U1.`);
  const rigidKey = mats.rigid.includes(o.rigidKey) ? o.rigidKey : mats.rigid[0];
  const flexKey = mats.flex.includes(o.flexKey) ? o.flexKey : mats.flex[0];
  const flexInfill = Number.isFinite(Number(o.flexInfill)) ? Math.max(0, Math.min(100, Number(o.flexInfill))) : 100;
  const rigidInfill = Number.isFinite(Number(o.rigidInfill)) ? Math.max(0, Math.min(100, Number(o.rigidInfill))) : 15;
  const project = buildProjectSettings({
    nozzle,
    process: processFor(nozzle, res.layerHeight),
    filaments: [
      { key: rigidKey, colour: o.rigidColour || DEFAULT_COLOURS[0] },
      { key: flexKey, colour: o.flexColour || DEFAULT_COLOURS[1] },
    ],
    // both materials are visible on the part, so the purge/prime tower must stay on
    overrides: { enable_prime_tower: '1' },
  });
  // settings that Orca 2.4.2 applies per part (verified by slicing): wall_loops, sparse_infill_density, sparse_infill_pattern
  const partSettings = {
    rigid: { wall_loops: '3', sparse_infill_density: `${rigidInfill}%` },
    flex: { wall_loops: '3', sparse_infill_density: `${flexInfill}%`, sparse_infill_pattern: flexInfill >= 100 ? 'rectilinear' : 'gyroid' },
  };
  const bed = bedFromSettings({ printable_area: project.printable_area });
  const cx = (bed.minX + bed.maxX) / 2, cy = (bed.minY + bed.maxY) / 2;
  const bb = res.bbox;
  const parts = [
    { name: 'Rigid', mesh: res.rigid, extruder: 1, subtype: 'normal_part', settings: partSettings.rigid },
    { name: 'Flexible', mesh: res.flex, extruder: 2, subtype: 'normal_part', settings: partSettings.flex },
  ];
  const name = `${res.type}_${Math.round(res.metrics.size[0])}x${Math.round(res.metrics.size[1])}x${Math.round(res.metrics.size[2])}mm`;
  const bytes = write3MF({
    objects: [{ name: `FlexJoint ${res.type}`, position: { x: cx - (bb.min[0] + bb.max[0]) / 2, y: cy - (bb.min[1] + bb.max[1]) / 2 }, parts }],
    projectSettings: project,
    plateName: 'FlexJoint',
  });
  return { project, bytes, name: `${name}.3mf`, partSettings, rigidKey, flexKey, flexInfill, rigidInfill, process: project.print_settings_id };
}
