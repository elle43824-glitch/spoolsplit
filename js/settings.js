// Project settings: build the Metadata/project_settings.config of an exported .3mf from the
// flattened Snapmaker presets, and derive the numeric process settings used by the estimator.
//
// Layering (later wins):  Orca's own default project  ->  machine preset  ->  process preset
//                         ->  per-filament arrays  ->  app overrides (e.g. prime tower off)

import { PROFILES } from './profiles.js';
import { CONFIG_KEYS } from './configkeys.js';
import { DEFAULT_PROJECT_SETTINGS } from './defaults.js';

export const first = (v) => (Array.isArray(v) ? v[0] : v);

export function num(v, fallback = 0) {
  const s = first(v);
  if (s === undefined || s === null || s === '' || s === 'nil') return fallback;
  const n = parseFloat(String(s).replace('%', ''));
  return Number.isFinite(n) ? n : fallback;
}

/** Percentage option ("15%" or 15) -> number of percent. */
export function pct(v, fallback = 0) {
  return num(v, fallback);
}

export const NOZZLES = Object.keys(PROFILES.machine);

export function processPresets(nozzle) {
  return Object.keys(PROFILES.process[nozzle] || {});
}

export function filamentPresets(nozzle) {
  return PROFILES.filaments[nozzle] || {};
}

/**
 * @param {object} o
 * @param {string} o.nozzle        "0.4"
 * @param {string} o.process       short preset name, e.g. "0.20mm Standard"
 * @param {Array<{key:string, colour?:string}>} o.filaments  1..4 entries, key = material key ("PLA")
 * @param {object} [o.overrides]   scalar process keys to change (values are strings)
 */
export function buildProjectSettings({ nozzle, process, filaments, overrides = {} }) {
  const machine = PROFILES.machine[nozzle];
  const proc = PROFILES.process[nozzle]?.[process];
  if (!machine) throw new Error(`Unknown nozzle ${nozzle}`);
  if (!proc) throw new Error(`Unknown process preset ${process} for ${nozzle} nozzle`);
  if (!filaments.length || filaments.length > 4) throw new Error('SpoolSplit supports 1 to 4 filaments.');

  const cfg = { ...DEFAULT_PROJECT_SETTINGS };
  const merged = { ...machine.config, ...proc.config };
  for (const k of Object.keys(merged)) cfg[k] = merged[k];

  const fil = filaments.map((f) => {
    const p = PROFILES.filaments[nozzle]?.[f.key];
    if (!p) throw new Error(`Unknown filament ${f.key} for ${nozzle} nozzle`);
    return { ...f, preset: p };
  });

  // per-filament arrays: the verified list plus any real array option that only filaments define
  const perFilament = new Set(CONFIG_KEYS.filamentKeys);
  for (const f of fil) {
    for (const k of Object.keys(f.preset.config)) {
      if (CONFIG_KEYS.arrayKeys[k] && !(k in merged)) perFilament.add(k);
    }
  }
  for (const k of perFilament) {
    const fallback = first(cfg[k]);
    cfg[k] = fil.map((f) => {
      const v = f.preset.config[k];
      if (v === undefined || v === null || v === '') return fallback === undefined ? '' : fallback;
      return first(v);
    });
  }

  const colours = fil.map((f, i) => f.colour || DEFAULT_COLOURS[i]);
  cfg.filament_colour = colours;
  cfg.default_filament_colour = fil.map(() => '');
  cfg.filament_settings_id = fil.map((f) => f.preset.name);
  cfg.filament_ids = fil.map((f) => f.preset.id || '');
  cfg.filament_notes = fil.map(() => '');
  cfg.extruder_colour = [0, 1, 2, 3].map((i) => colours[Math.min(i, colours.length - 1)]);
  // purge volume between every pair of filaments: N x N entries (0 on the diagonal)
  const n = fil.length;
  const matrix = Array.isArray(cfg.flush_volumes_matrix) ? cfg.flush_volumes_matrix : [];
  const purge = matrix.length > 1 ? String(matrix[1]) : '280';
  cfg.flush_volumes_matrix = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? '0' : purge))).flat();
  cfg.printer_settings_id = machine.name;
  cfg.print_settings_id = proc.name;
  cfg.printer_model = cfg.printer_model || 'Snapmaker U1';
  cfg.from = 'project';
  cfg.name = 'project_settings';
  cfg.version = PROFILES.version;

  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete cfg[k];
    else cfg[k] = v;
  }
  return cfg;
}

export const DEFAULT_COLOURS = ['#2F6FDE', '#F2A33A', '#3FBF6F', '#D94F4F'];

function width(role, cfg, fallbackFactor) {
  let w = num(cfg[role], 0);
  if (w <= 0) w = num(cfg.line_width, 0);
  if (w <= 0) w = num(cfg.nozzle_diameter, 0.4) * fallbackFactor;
  return w;
}

/** Numeric process settings for the estimator / planner (mm, percent, counts). */
export function estimatorSettings(cfg) {
  return {
    layer_height: num(cfg.layer_height, 0.2),
    initial_layer_print_height: num(cfg.initial_layer_print_height, num(cfg.layer_height, 0.2)),
    wall_loops: Math.round(num(cfg.wall_loops, 2)),
    top_shell_layers: Math.round(num(cfg.top_shell_layers, 4)),
    bottom_shell_layers: Math.round(num(cfg.bottom_shell_layers, 3)),
    sparse_infill_density: pct(cfg.sparse_infill_density, 15),
    sparse_infill_pattern: String(first(cfg.sparse_infill_pattern) || 'grid').toLowerCase(),
    infill_wall_overlap: pct(cfg.infill_wall_overlap, 15),
    top_bottom_infill_wall_overlap: pct(cfg.top_bottom_infill_wall_overlap, 25),
    top_shell_thickness: num(cfg.top_shell_thickness, 0),
    bottom_shell_thickness: num(cfg.bottom_shell_thickness, 0),
    only_one_wall_top: num(cfg.only_one_wall_top, 1) !== 0,
    elefant_foot_compensation: num(cfg.elefant_foot_compensation, 0),
    outer_wall_line_width: width('outer_wall_line_width', cfg, 1.05),
    inner_wall_line_width: width('inner_wall_line_width', cfg, 1.125),
    sparse_infill_line_width: width('sparse_infill_line_width', cfg, 1.125),
    solid_line_width: width('internal_solid_infill_line_width', cfg, 1.05),
    top_line_width: width('top_surface_line_width', cfg, 1.05),
    initial_layer_line_width: width('initial_layer_line_width', cfg, 1.25),
    filament_flow_ratio: num(cfg.filament_flow_ratio, 1),
    filament_diameter: num(cfg.filament_diameter, 1.75),
    filament_density: num(cfg.filament_density, 1.24),
    nozzle_diameter: num(cfg.nozzle_diameter, 0.4),
    machine_tool_change_time: num(cfg.machine_tool_change_time, 5),
    printable_area: Array.isArray(cfg.printable_area) ? cfg.printable_area : [cfg.printable_area],
    printable_height: num(cfg.printable_height, 270),
  };
}

/** Filament length [mm] <-> weight [g]. */
export function mmToGrams(mm, diameter = 1.75, density = 1.24) {
  return (mm * Math.PI * (diameter / 2) ** 2 * density) / 1000;
}
export function gramsToMm(g, diameter = 1.75, density = 1.24) {
  return (g * 1000) / (Math.PI * (diameter / 2) ** 2 * density);
}
