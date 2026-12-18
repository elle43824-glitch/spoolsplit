// SpoolSplit UI. Everything runs in the browser: no upload, no server.

import { ZipReader, inflateRaw } from './zip.js';
import { importModel, parseSTL, Mesh } from './mesh.js';
import {
  buildProjectSettings, estimatorSettings, NOZZLES, processPresets, filamentPresets,
  mmToGrams, gramsToMm, DEFAULT_COLOURS, num,
} from './settings.js';
import { estimateProfile, PATTERNS } from './estimate.js';
import { planBands, modifiersForObject, MODES } from './planner.js';
import { arrangeObjects, bedFromSettings } from './layout.js';
import { write3MF } from './threeMF.js';
import { analyzeGcode, profileFromGcode } from './gcode.js';
import { drawPreview, drawChart } from './preview.js';
import { SAMPLES } from './samples.js';

const STORE_KEY = 'spoolsplit.v1';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const MATERIAL_LABELS = {
  PLA: 'PLA', PLA_HS: 'PLA High Speed', PLA_Silk: 'PLA Silk', PETG: 'PETG', PETG_HF: 'PETG HF', PCTG: 'PCTG',
  TPU: 'TPU', TPU95A_HF: 'TPU 95A HF', ABS: 'ABS', ASA: 'ASA', PA: 'PA', PC: 'PC', PLA_CF: 'PLA-CF',
  PETG_CF: 'PETG-CF', PVA: 'PVA',
};
const PATTERN_LABELS = {
  grid: 'Grid', rectilinear: 'Rectilinear', alignedrectilinear: 'Aligned rectilinear', crosshatch: 'Crosshatch',
  line: 'Line', zigzag: 'Zigzag', triangles: 'Triangles', stars: 'Stars', cubic: 'Cubic', quartercubic: 'Quarter cubic',
  gyroid: 'Gyroid', honeycomb: 'Honeycomb', adaptivecubic: 'Adaptive cubic', lightning: 'Lightning (rough estimate)',
  concentric: 'Concentric', supportcubic: 'Support cubic',
};

function defaultState() {
  return {
    spools: [
      { key: 'PLA', colour: DEFAULT_COLOURS[0], left: 10, unit: 'm', role: 'primary' },
      { key: 'PLA', colour: DEFAULT_COLOURS[1], left: 2, unit: 'm', role: 'leftover' },
      { key: 'PLA', colour: DEFAULT_COLOURS[2], left: 1.5, unit: 'm', role: 'leftover' },
      { key: 'PLA', colour: DEFAULT_COLOURS[3], left: 0.8, unit: 'm', role: 'leftover' },
    ],
    nozzle: '0.4', process: '0.20mm Standard', density: '', mode: 'hidden', margin: 10, reserve: 0.3, order: 'smallest',
  };
}

const state = {
  ...defaultState(),
  objects: [], // { name, mesh (plate coordinates), warnings, volume, manifold }
  project: null, settings: null, profile: null, plan: null, layout: null,
  measured: null, // { sig, profile, name }
  gcode: null, // { analysis, name }
  busy: false, error: '',
};

function loadStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (Array.isArray(d.spools) && d.spools.length) {
      state.spools = d.spools.slice(0, 4).map((s, i) => ({
        key: String(s.key || 'PLA'), colour: /^#[0-9a-f]{6}$/i.test(s.colour || '') ? s.colour : DEFAULT_COLOURS[i],
        left: Math.max(0, Number(s.left) || 0), unit: s.unit === 'g' ? 'g' : 'm',
        role: ['primary', 'leftover', 'unused'].includes(s.role) ? s.role : 'leftover',
      }));
      if (!state.spools.some((s) => s.role === 'primary')) state.spools[0].role = 'primary';
    }
    for (const k of ['nozzle', 'process', 'density', 'mode', 'order']) if (typeof d[k] === 'string') state[k] = d[k];
    if (Number.isFinite(d.margin)) state.margin = Math.min(50, Math.max(0, d.margin));
    if (Number.isFinite(d.reserve)) state.reserve = Math.max(0, d.reserve);
  } catch (e) { /* private mode or corrupt data: keep the defaults */ }
}

function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      spools: state.spools, nozzle: state.nozzle, process: state.process, density: state.density,
      mode: state.mode, margin: state.margin, reserve: state.reserve, order: state.order,
    }));
  } catch (e) { /* storage unavailable: settings just do not persist */ }
}

// ---- helpers --------------------------------------------------------------------------------

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function download(name, bytes, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function toast(msg, kind = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.className = 'toast'; }, 4200);
}

function fmtM(mm) { return `${(mm / 1000).toFixed(2)} m`; }
function fmtLen(mm) { return mm >= 1000 ? fmtM(mm) : `${mm.toFixed(0)} mm`; }

function presetOf(key) { return filamentPresets(state.nozzle)[key] || filamentPresets(state.nozzle).PLA; }

function spoolDiameter(sp) { return num(presetOf(sp.key).config.filament_diameter, 1.75); }
function spoolDensity(sp) { return num(presetOf(sp.key).config.filament_density, 1.24); }
function spoolMm(sp) {
  return sp.unit === 'g' ? gramsToMm(sp.left, spoolDiameter(sp), spoolDensity(sp)) : sp.left * 1000;
}
function spoolGrams(mm, sp) { return mmToGrams(mm, spoolDiameter(sp), spoolDensity(sp)); }

function coloursByFilament() {
  const c = {};
  state.spools.forEach((s, i) => { c[i + 1] = s.colour; });
  return c;
}

// ---- model ----------------------------------------------------------------------------------

function addMeshes(name, meshes, warnings = []) {
  for (const m of meshes) {
    const mesh = m.mesh.welded ? m.mesh.welded() : m.mesh;
    const man = mesh.checkManifold();
    const w = [...warnings];
    if (!man.isManifold) w.push(`Mesh is not watertight (${man.openEdges} open edges): slicing may be wrong.`);
    const bb = mesh.bbox();
    state.objects.push({
      name: m.name || name, mesh, warnings: w, volume: mesh.volume(), manifold: man.isManifold,
      size: [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]],
    });
  }
  schedule();
}

async function addFiles(files) {
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const objs = await importModel(file.name, bytes, ZipReader);
      const warnings = [...new Set(objs.flatMap((o) => o.warnings || []))];
      addMeshes(file.name.replace(/\.(stl|obj|3mf)$/i, ''), objs, warnings);
      $('modelMsg').textContent = `Loaded ${file.name}: ${objs.length} object${objs.length > 1 ? 's' : ''}.`;
      $('modelMsg').className = 'msg ok';
    } catch (e) {
      $('modelMsg').textContent = `${file.name}: ${e.message || e}`;
      $('modelMsg').className = 'msg bad';
    }
  }
}

function loadSample(key) {
  const s = SAMPLES[key];
  if (!s || !s.stl) return;
  const mesh = parseSTL(b64ToBytes(s.stl));
  addMeshes(s.name.replace(/\.stl$/i, ''), [{ name: s.name.replace(/\.stl$/i, ''), mesh }]);
  $('modelMsg').textContent = `Loaded sample ${s.label}.`;
  $('modelMsg').className = 'msg ok';
}

function renderObjects() {
  const ul = $('objectList');
  if (!state.objects.length) {
    ul.innerHTML = '<li class="empty">No model yet. Drop an STL, OBJ or 3MF, or load a sample.</li>';
    $('clearModels').disabled = true;
    return;
  }
  $('clearModels').disabled = false;
  ul.innerHTML = state.objects.map((o, i) => `
    <li>
      <div class="obj-main"><strong>${esc(o.name)}</strong>
        <span class="muted">${o.size.map((v) => v.toFixed(1)).join(' × ')} mm · ${(Math.abs(o.volume) / 1000).toFixed(1)} cm³ · ${o.mesh.triangleCount.toLocaleString()} triangles</span>
      </div>
      <button class="icon-btn" data-remove="${i}" aria-label="Remove ${esc(o.name)}">×</button>
      ${o.warnings.map((w) => `<p class="warn-line">${esc(w)}</p>`).join('')}
    </li>`).join('');
}

// ---- spools ---------------------------------------------------------------------------------

function renderSpools() {
  const presets = filamentPresets(state.nozzle);
  const rows = state.spools.map((sp, i) => {
    const mats = Object.keys(presets).map((k) => `<option value="${k}"${k === sp.key ? ' selected' : ''}>${esc(MATERIAL_LABELS[k] || k)}</option>`).join('');
    return `
    <div class="spool-row" data-index="${i}">
      <div class="tool"><span class="dot" style="background:${esc(sp.colour)}"></span><span>T${i}</span></div>
      <label><span class="lbl">Material</span>
        <select class="sp-key" aria-label="Material of spool T${i}">${mats}</select></label>
      <label><span class="lbl">Colour</span>
        <input type="color" class="sp-colour" value="${esc(sp.colour)}" aria-label="Colour of spool T${i}"></label>
      <label><span class="lbl">Left on the spool</span>
        <span class="inline"><input type="number" class="sp-left" min="0" step="0.1" value="${sp.left}" aria-label="Filament left on spool T${i}">
        <select class="sp-unit" aria-label="Unit for spool T${i}"><option value="m"${sp.unit === 'm' ? ' selected' : ''}>m</option><option value="g"${sp.unit === 'g' ? ' selected' : ''}>g</option></select></span></label>
      <label><span class="lbl">Role</span>
        <select class="sp-role" aria-label="Role of spool T${i}">
          <option value="primary"${sp.role === 'primary' ? ' selected' : ''}>Primary · walls</option>
          <option value="leftover"${sp.role === 'leftover' ? ' selected' : ''}>Leftover · infill</option>
          <option value="unused"${sp.role === 'unused' ? ' selected' : ''}>Not used</option>
        </select></label>
      <button class="icon-btn sp-remove" aria-label="Remove spool T${i}"${state.spools.length <= 1 ? ' disabled' : ''}>×</button>
    </div>`;
  }).join('');
  $('spoolRows').innerHTML = rows;
  $('addSpool').disabled = state.spools.length >= 4;
}

// ---- settings -------------------------------------------------------------------------------

/** Keep the process preset valid for the current nozzle (the preset lists differ per nozzle). */
function normaliseProcess() {
  const procs = processPresets(state.nozzle);
  if (!procs.includes(state.process)) state.process = procs.includes('0.20mm Standard') ? '0.20mm Standard' : procs[0];
}

/** Sparse infill pattern of the selected process preset, e.g. "grid". */
function presetPattern() {
  try {
    const key = Object.keys(filamentPresets(state.nozzle))[0];
    const cfg = buildProjectSettings({ nozzle: state.nozzle, process: state.process, filaments: [{ key }] });
    const v = cfg.sparse_infill_pattern;
    return String((Array.isArray(v) ? v[0] : v) || 'grid').toLowerCase();
  } catch (e) {
    return '';
  }
}

function renderSettings() {
  const nz = $('nozzle');
  if (nz.options.length !== NOZZLES.length) nz.innerHTML = NOZZLES.map((n) => `<option value="${n}">${n} mm</option>`).join('');
  nz.value = state.nozzle;
  normaliseProcess();
  const procs = processPresets(state.nozzle);
  $('process').innerHTML = procs.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  $('process').value = state.process;
  $('mode').innerHTML = Object.entries(MODES).map(([k, m]) => `<option value="${k}">${esc(m.label)}</option>`).join('');
  $('mode').value = state.mode;
  const patterns = Object.keys(PATTERNS);
  const presetPat = presetPattern();
  $('pattern').innerHTML = `<option value="">Preset${presetPat ? ` (${esc(presetPat)})` : ''}</option>`
    + patterns.map((p) => `<option value="${p}">${esc(PATTERN_LABELS[p] || p)}</option>`).join('');
  $('pattern').value = state.pattern && patterns.includes(state.pattern) ? state.pattern : '';
  $('density').value = state.density;
  $('margin').value = state.margin;
  $('marginOut').textContent = `${state.margin} %`;
  $('reserve').value = state.reserve;
  $('order').value = state.order;
  const p = state.project;
  $('presetInfo').textContent = p
    ? `Preset (${state.nozzle} mm nozzle): ${p.sparse_infill_density} ${p.sparse_infill_pattern}, ${p.wall_loops} walls, ${p.top_shell_layers} top / ${p.bottom_shell_layers} bottom shells, ${p.layer_height} mm layers.`
    : '';
}

// ---- recompute ------------------------------------------------------------------------------

function signature() {
  return JSON.stringify({
    o: state.objects.map((o) => [Math.round(o.volume), o.mesh.triangleCount]),
    n: state.nozzle, p: state.process, d: state.density, pt: state.pattern,
  });
}

let timer = null;
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(recompute, 30);
}

function recompute() {
  state.error = '';
  if (!state.objects.length) {
    state.project = state.settings = state.profile = state.plan = null;
    renderAll();
    return;
  }
  try {
    const overrides = { enable_prime_tower: '0' };
    if (state.density !== '' && Number.isFinite(Number(state.density))) overrides.sparse_infill_density = `${Math.max(0, Math.min(100, Number(state.density)))}%`;
    if (state.pattern) overrides.sparse_infill_pattern = state.pattern;
    const project = buildProjectSettings({
      nozzle: state.nozzle, process: state.process,
      filaments: state.spools.map((s) => ({ key: presetOf(s.key) === filamentPresets(state.nozzle)[s.key] ? s.key : 'PLA', colour: s.colour })),
      overrides,
    });
    const s = estimatorSettings(project);
    const layout = arrangeObjects(state.objects, bedFromSettings(s)); // resets every mesh to its local origin
    state.objects.forEach((o, i) => o.mesh.translate(layout.positions[i].x, layout.positions[i].y, 0)); // then to its place on the plate
    if (!layout.fits) state.error = 'The objects do not fit on the plate in the automatic layout: remove an object or scale it in Orca.';
    const sig = signature();
    let profile;
    if (state.measured && state.measured.sig === sig) {
      profile = state.measured.profile;
    } else {
      state.measured = null;
      profile = estimateProfile(state.objects, s);
    }
    const primaryIndex = Math.max(0, state.spools.findIndex((sp) => sp.role === 'primary'));
    const spools = state.spools.map((sp, i) => ({
      filament: i + 1, availableMm: spoolMm(sp), selected: sp.role === 'leftover', name: `T${i}`,
    }));
    const plan = planBands(profile, spools, {
      mode: state.mode, primary: primaryIndex + 1,
      margin: state.margin / 100, reserveMm: state.reserve * 1000, order: state.order,
    });
    state.project = project; state.settings = s; state.profile = profile; state.plan = plan; state.layout = layout;
  } catch (e) {
    state.error = e.message || String(e);
    state.project = state.settings = state.profile = state.plan = null;
  }
  renderAll();
}

// ---- plan rendering -------------------------------------------------------------------------

function renderPlan() {
  const { plan, profile, settings: s } = state;
  const badge = $('profileBadge');
  const empty = $('planEmpty');
  const body = $('planBody');
  if (!plan || !profile) {
    empty.hidden = false; body.hidden = true;
    $('btnExport').disabled = true;
    badge.textContent = '';
    drawPreview($('preview'), [], null, null, {});
    drawChart($('chart'), null, null, {});
    return;
  }
  empty.hidden = true; body.hidden = false;
  const measured = profile.source === 'gcode';
  badge.textContent = measured ? `Measured from ${state.measured.name}` : 'Estimated from the model (±2 % typical)';
  badge.className = `badge ${measured ? 'measured' : 'estimated'}`;
  $('btnResetMeasured').hidden = !measured;

  const leftoverUsed = plan.usage.filter((u) => u.filament !== plan.options.primary).reduce((a, u) => a + u.print, 0);
  const extraMin = (plan.toolChanges * (s.machine_tool_change_time + 0.3)) / 60;
  const nb = plan.bands.length;
  $('planHeadline').innerHTML = nb
    ? `<strong>${nb} leftover band${nb > 1 ? 's' : ''}</strong> · ${plan.toolChanges} tool change${plan.toolChanges === 1 ? '' : 's'} (about +${extraMin.toFixed(0)} min) · ${fmtM(leftoverUsed)} of leftovers used`
    : '<strong>No leftover band</strong> · the print uses one spool';
  $('planTotal').textContent = `${profile.layers.length} layers · ${fmtM(profile.totals.print)} (${(mmToGrams(profile.totals.print, s.filament_diameter, s.filament_density)).toFixed(0)} g) in total · ${plan.mode === 'visible' ? 'colour bands are visible on the outside' : 'outside stays the primary colour'}`;

  const rows = plan.bands.map((b) => {
    const sp = state.spools[b.filament - 1];
    return `<tr>
      <td><span class="dot" style="background:${esc(sp.colour)}"></span>T${b.filament - 1}</td>
      <td>${b.start + 1}–${b.end}</td>
      <td>${b.z0.toFixed(2)}–${b.z1.toFixed(2)} mm</td>
      <td class="num">${fmtM(b.mm)}</td>
      <td class="num">${spoolGrams(b.mm, sp).toFixed(0)} g</td>
    </tr>`;
  }).join('');
  $('bandTable').querySelector('tbody').innerHTML = rows || '<tr><td colspan="5" class="muted">No band: leftovers are too small for this print, or none is selected.</td></tr>';

  $('usageList').innerHTML = plan.usage.map((u) => {
    const sp = state.spools[u.filament - 1];
    const role = u.filament === plan.options.primary ? 'primary' : (state.spools[u.filament - 1].role === 'unused' ? 'unused' : 'leftover');
    const frac = u.availableMm > 0 ? Math.min(1, u.print / u.availableMm) : (u.print > 0 ? 1 : 0);
    const left = u.availableMm - u.print;
    const status = u.print <= 0 ? '<span class="muted">not used</span>'
      : u.ok ? `<span class="ok">${fmtLen(Math.max(0, left))} left</span>` : `<span class="bad">${fmtLen(-left)} short</span>`;
    return `<div class="usage">
      <div class="usage-head"><span><span class="dot" style="background:${esc(sp.colour)}"></span><strong>T${u.filament - 1}</strong> ${role}</span>
        <span class="num">${fmtM(u.print)} of ${fmtM(u.availableMm)} · ${status}</span></div>
      <div class="bar"><div class="fill${u.ok ? '' : ' over'}" style="width:${(frac * 100).toFixed(1)}%;background:${esc(sp.colour)}"></div></div>
    </div>`;
  }).join('');

  $('warnings').innerHTML = plan.warnings.map((w) => `<li>${esc(w)}</li>`).join('');
  $('warnings').hidden = !plan.warnings.length;
  $('btnExport').disabled = false;

  const opts = { colours: coloursByFilament(), xray: $('xray').checked, angle: Number($('angle').value) };
  drawPreview($('preview'), state.objects, profile, plan, opts);
  drawChart($('chart'), profile, plan, opts);
  $('legend').innerHTML = `<span><i class="swatch" style="background:${esc(state.spools[plan.options.primary - 1].colour)}"></i>walls + surfaces (primary)</span>`
    + plan.bands.map((b) => `<span><i class="swatch" style="background:${esc(state.spools[b.filament - 1].colour)}"></i>infill of T${b.filament - 1}</span>`).join('');
}

async function exportProject() {
  const { plan, project, objects } = state;
  if (!plan) return;
  const btn = $('btnExport');
  btn.disabled = true;
  try {
    const parts = [];
    for (const o of objects) {
      const bb = o.mesh.bbox();
      parts.push({ name: o.name, mesh: o.mesh, extruder: plan.options.primary, subtype: 'normal_part' });
      for (const m of modifiersForObject(plan, bb)) {
        parts.push({
          name: m.name, subtype: 'modifier_part', extruder: m.settings.extruder ?? null, settings: m.settings,
          mesh: Mesh.box(bb.min[0] - 1, bb.min[1] - 1, m.z0, bb.max[0] + 1, bb.max[1] + 1, m.z1),
        });
      }
    }
    const bytes = await write3MF({ objects: [{ name: 'SpoolSplit', position: { x: 0, y: 0 }, parts }], projectSettings: project, plateName: 'SpoolSplit' });
    const name = `${(objects[0].name || 'model').replace(/[^a-z0-9_-]+/gi, '_')}_spoolsplit.3mf`;
    download(name, bytes, 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml');
    toast(`Saved ${name} (${(bytes.length / 1024).toFixed(0)} KB). Open it in Snapmaker Orca.`, 'ok');
  } catch (e) {
    toast(`Export failed: ${e.message || e}`, 'bad');
  } finally {
    btn.disabled = false;
  }
}

// ---- verify ---------------------------------------------------------------------------------

async function loadGcode(name, text) {
  try {
    const analysis = analyzeGcode(await text);
    if (!analysis.layerCount) throw new Error('No layers found: is this an Orca G-code file?');
    state.gcode = { analysis, name, deducted: false };
    $('verifyMsg').textContent = `Loaded ${name}: ${analysis.layerCount} layers, ${analysis.toolCount} tool(s).`;
    $('verifyMsg').className = 'msg ok';
  } catch (e) {
    state.gcode = null;
    $('verifyMsg').textContent = `${name}: ${e.message || e}`;
    $('verifyMsg').className = 'msg bad';
  }
  renderVerify();
}

function renderVerify() {
  const g = state.gcode;
  $('verifyBody').hidden = !g;
  $('btnClearGcode').hidden = !g;
  if (!g) return;
  const a = g.analysis;
  const t = a.totals;
  const waste = t.tower + t.custom + Math.max(0, t.pureE);
  $('verifySummary').innerHTML = `
    <div class="stat"><span class="k">Print time</span><span class="v">${esc(a.header.time || '—')}</span></div>
    <div class="stat"><span class="k">Layers</span><span class="v">${a.layerCount}</span></div>
    <div class="stat"><span class="k">Tool changes</span><span class="v">${a.toolChanges.length}</span></div>
    <div class="stat"><span class="k">In the part</span><span class="v">${fmtM(t.print)}</span></div>
    <div class="stat"><span class="k">Waste</span><span class="v">${fmtM(waste)}${t.tower > 0 ? ' (prime tower)' : ''}</span></div>`;
  const rows = a.perTool.map((p, i) => {
    const sp = state.spools[i];
    const colour = a.colours[i] || (sp && sp.colour) || '#888';
    const avail = sp ? spoolMm(sp) : 0;
    const used = p.print + p.tower + p.custom;
    const ok = used <= 0 ? '' : used <= avail ? '<span class="ok">ok</span>' : `<span class="bad">${fmtLen(used - avail)} short</span>`;
    const planned = state.plan ? state.plan.usage[i] : null;
    return `<tr>
      <td><span class="dot" style="background:${esc(colour)}"></span>T${i}</td>
      <td>${esc((a.config.filament_type || '').split(';')[i] || (sp ? MATERIAL_LABELS[sp.key] : '') || '')}</td>
      <td class="num">${fmtM(p.wall + p.surface)}</td>
      <td class="num">${fmtM(p.solid + p.sparse)}</td>
      <td class="num">${fmtM(p.tower + p.custom)}</td>
      <td class="num">${fmtM(used)}</td>
      <td class="num">${sp ? fmtM(avail) : '—'}</td>
      <td class="num">${planned ? fmtM(planned.print) : '—'}</td>
      <td>${used > 0 ? ok : '<span class="muted">not used</span>'}</td>
    </tr>`;
  }).join('');
  $('verifyTable').querySelector('tbody').innerHTML = rows;
  const notes = [];
  if (t.tower > 0) notes.push('This G-code contains a prime tower: disable it in Orca (the exported project already has it off).');
  if (state.plan) {
    const diff = a.toolChanges.length - state.plan.toolChanges;
    notes.push(Math.abs(diff) <= 3
      ? `Tool changes: ${a.toolChanges.length} in the G-code, ${state.plan.toolChanges} in the plan.`
      : `Tool changes: ${a.toolChanges.length} in the G-code but ${state.plan.toolChanges} in the plan: this G-code was probably sliced from another model or with another filament mapping.`);
  }
  $('verifyNotes').innerHTML = notes.map((n) => `<li>${esc(n)}</li>`).join('');
  $('verifyNotes').hidden = !notes.length;
  // re-planning is only meaningful if the G-code belongs to the current model and settings
  let match = false;
  if (state.profile) {
    const est = state.profile.totals.print;
    const rel = Math.abs(t.print - est) / Math.max(1, est);
    match = state.profile.source === 'estimate' ? a.layerCount === state.profile.layers.length && rel < 0.2 : true;
    $('replanHint').textContent = match ? '' : 'This G-code does not match the current model or settings (different layer count or size): re-planning is disabled.';
  }
  $('btnReplan').disabled = !match;
  $('btnDeduct').disabled = !!g.deducted;
}

function replanFromGcode() {
  if (!state.gcode) return;
  state.measured = { sig: signature(), profile: profileFromGcode(state.gcode.analysis), name: state.gcode.name };
  recompute();
  toast('Plan updated with the measured per-layer filament use.', 'ok');
  $('plan').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function deductFromSpools() {
  if (!state.gcode || state.gcode.deducted) return;
  const a = state.gcode.analysis;
  state.spools.forEach((sp, i) => {
    const p = a.perTool[i];
    if (!p) return;
    const usedMm = p.print + p.tower + p.custom + Math.max(0, p.pureE);
    if (usedMm <= 0) return;
    const used = sp.unit === 'g' ? spoolGrams(usedMm, sp) : usedMm / 1000;
    sp.left = Math.round(Math.max(0, sp.left - used) * 100) / 100;
  });
  state.gcode.deducted = true;
  saveStore();
  renderSpools();
  recompute();
  toast('Spool amounts updated with the filament used by this G-code.', 'ok');
}

// ---- wiring ---------------------------------------------------------------------------------

function renderAll() {
  renderObjects();
  renderSpools();
  renderSettings();
  renderPlan();
  renderVerify();
  $('planError').textContent = state.error;
  $('planError').hidden = !state.error;
}

function dropZone(el, input, onFiles) {
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  el.addEventListener('dragover', (e) => { stop(e); el.classList.add('over'); });
  el.addEventListener('dragleave', (e) => { stop(e); el.classList.remove('over'); });
  el.addEventListener('drop', (e) => {
    stop(e); el.classList.remove('over');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) onFiles(files);
  });
  // a click anywhere in the zone (except on its own buttons) opens the file picker
  el.addEventListener('click', (e) => { if (!e.target.closest('button, input, select, a, label')) input.click(); });
}

function init() {
  loadStore();
  if (!NOZZLES.includes(state.nozzle)) state.nozzle = '0.4';
  if (!MODES[state.mode]) state.mode = 'hidden';
  normaliseProcess();

  dropZone($('dropModel'), $('fileModel'), addFiles);
  $('btnPickModel').addEventListener('click', () => $('fileModel').click());
  $('fileModel').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  $('samples').addEventListener('click', (e) => {
    const key = e.target.closest('[data-sample]')?.dataset.sample;
    if (key) loadSample(key);
  });
  $('clearModels').addEventListener('click', () => { state.objects = []; state.measured = null; schedule(); });
  $('objectList').addEventListener('click', (e) => {
    const i = e.target.closest('[data-remove]')?.dataset.remove;
    if (i !== undefined) { state.objects.splice(Number(i), 1); schedule(); }
  });

  $('spoolRows').addEventListener('change', (e) => {
    const row = e.target.closest('.spool-row');
    if (!row) return;
    const i = Number(row.dataset.index);
    const sp = state.spools[i];
    const t = e.target;
    if (t.classList.contains('sp-key')) {
      sp.key = t.value;
      if (sp.unit === 'g') sp.left = Math.round(spoolGrams(spoolMm(sp), sp) * 10) / 10;
    } else if (t.classList.contains('sp-colour')) sp.colour = t.value;
    else if (t.classList.contains('sp-left')) sp.left = Math.max(0, Number(t.value) || 0);
    else if (t.classList.contains('sp-unit')) {
      const mm = spoolMm(sp);
      sp.unit = t.value;
      sp.left = Math.round((t.value === 'g' ? spoolGrams(mm, sp) : mm / 1000) * 100) / 100;
    } else if (t.classList.contains('sp-role')) {
      sp.role = t.value;
      if (sp.role === 'primary') state.spools.forEach((o, j) => { if (j !== i && o.role === 'primary') o.role = 'leftover'; });
    }
    saveStore();
    schedule();
  });
  $('spoolRows').addEventListener('click', (e) => {
    if (!e.target.classList.contains('sp-remove')) return;
    const i = Number(e.target.closest('.spool-row').dataset.index);
    if (state.spools.length <= 1) return;
    const wasPrimary = state.spools[i].role === 'primary';
    state.spools.splice(i, 1);
    if (wasPrimary) state.spools[0].role = 'primary';
    saveStore();
    schedule();
  });
  $('addSpool').addEventListener('click', () => {
    if (state.spools.length >= 4) return;
    state.spools.push({ key: 'PLA', colour: DEFAULT_COLOURS[state.spools.length], left: 1, unit: 'm', role: 'leftover' });
    saveStore();
    schedule();
  });

  $('nozzle').addEventListener('change', (e) => {
    state.nozzle = e.target.value;
    state.spools.forEach((s) => { if (!filamentPresets(state.nozzle)[s.key]) s.key = 'PLA'; });
    normaliseProcess();
    saveStore();
    schedule();
  });
  $('process').addEventListener('change', (e) => { state.process = e.target.value; saveStore(); schedule(); });
  $('mode').addEventListener('change', (e) => { state.mode = e.target.value; saveStore(); schedule(); });
  $('pattern').addEventListener('change', (e) => { state.pattern = e.target.value; saveStore(); schedule(); });
  $('density').addEventListener('input', (e) => { state.density = e.target.value; saveStore(); schedule(); });
  $('margin').addEventListener('input', (e) => { state.margin = Number(e.target.value); $('marginOut').textContent = `${state.margin} %`; saveStore(); schedule(); });
  $('reserve').addEventListener('input', (e) => { state.reserve = Math.max(0, Number(e.target.value) || 0); saveStore(); schedule(); });
  $('order').addEventListener('change', (e) => { state.order = e.target.value; saveStore(); schedule(); });
  $('xray').addEventListener('change', () => renderPlan());
  $('angle').addEventListener('input', () => renderPlan());
  $('btnExport').addEventListener('click', exportProject);
  $('btnResetMeasured').addEventListener('click', () => { state.measured = null; recompute(); });

  dropZone($('dropGcode'), $('fileGcode'), (files) => loadGcode(files[0].name, files[0].text()));
  $('btnPickGcode').addEventListener('click', () => $('fileGcode').click());
  $('fileGcode').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadGcode(f.name, f.text()); e.target.value = ''; });
  $('btnSampleGcode').addEventListener('click', async () => {
    if (!SAMPLES.gcode) return;
    const text = new TextDecoder().decode(await inflateRaw(b64ToBytes(SAMPLES.gcode.deflate)));
    loadGcode(SAMPLES.gcode.name, text);
  });
  $('btnReplan').addEventListener('click', replanFromGcode);
  $('btnDeduct').addEventListener('click', deductFromSpools);
  $('btnClearGcode').addEventListener('click', () => { state.gcode = null; $('verifyMsg').textContent = ''; renderVerify(); });

  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => renderPlan(), 120); });

  renderAll();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
}
