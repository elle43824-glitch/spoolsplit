// FlexJoint Studio - UI logic. Everything runs in the browser; the only output is the .3mf project.

import { JOINTS, buildJoint, defaultParams, jointReport } from './joints.js';
import { exportJoint, availableMaterials, processInfo } from './export.js';
import { NOZZLES, processPresets, filamentPresets, num, DEFAULT_COLOURS } from './settings.js';
import { drawIso, drawSection } from './preview.js';

const $ = (id) => document.getElementById(id);
const STORE = 'flexjoint.v1';
const MATERIAL_LABEL = {
  PLA: 'PLA', PETG: 'PETG', PCTG: 'PCTG', ABS: 'ABS', ASA: 'ASA', PA: 'PA (nylon)', PC: 'PC',
  PLA_CF: 'PLA-CF', PETG_CF: 'PETG-CF', TPU: 'TPU 95A', TPU95A_HF: 'TPU 95A (high flow)',
};
const INFILL_CHOICES = [100, 60, 30, 15];
const RIGID_INFILL_CHOICES = [15, 30, 50, 100];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmt = (v, d = 1) => Number(v).toFixed(d);

function layerHeights(nozzle) {
  const set = new Set();
  for (const name of processPresets(nozzle)) {
    const m = /^([0-9.]+)mm/.exec(name);
    if (m) set.add(Number(m[1]));
  }
  return [...set].sort((a, b) => a - b);
}

function freshState() {
  const params = {}, flexInfill = {};
  for (const [type, j] of Object.entries(JOINTS)) { params[type] = defaultParams(type); flexInfill[type] = j.flexInfill; }
  return {
    type: 'hinge', params, flexInfill, rigidInfill: 15,
    nozzle: '0.4', layerHeight: 0.2, rigidKey: 'PLA', flexKey: 'TPU',
    rigidColour: DEFAULT_COLOURS[0], flexColour: DEFAULT_COLOURS[1],
    angle: 35, sectionZ: 0.1,
  };
}

/** Bring a state object (from storage or a link) into the valid range. */
function sanitize(s) {
  const out = freshState();
  if (!s || typeof s !== 'object') return out;
  if (JOINTS[s.type]) out.type = s.type;
  for (const [type, j] of Object.entries(JOINTS)) {
    const src = s.params && s.params[type];
    if (!src) continue;
    for (const d of j.params) {
      const v = Number(src[d.key]);
      if (Number.isFinite(v)) out.params[type][d.key] = clamp(v, d.min, d.max);
    }
    const fi = Number(s.flexInfill && s.flexInfill[type]);
    if (INFILL_CHOICES.includes(fi)) out.flexInfill[type] = fi;
  }
  if (NOZZLES.includes(s.nozzle)) out.nozzle = s.nozzle;
  const lhs = layerHeights(out.nozzle);
  const lh = Number(s.layerHeight);
  if (lhs.includes(lh)) out.layerHeight = lh;
  else if (Number.isFinite(lh)) out.layerHeight = lhs.reduce((a, b) => (Math.abs(b - lh) < Math.abs(a - lh) ? b : a));
  const mats = availableMaterials(out.nozzle);
  if (mats.rigid.includes(s.rigidKey)) out.rigidKey = s.rigidKey;
  if (mats.flex.includes(s.flexKey)) out.flexKey = s.flexKey;
  if (/^#[0-9a-f]{6}$/i.test(s.rigidColour || '')) out.rigidColour = s.rigidColour;
  if (/^#[0-9a-f]{6}$/i.test(s.flexColour || '')) out.flexColour = s.flexColour;
  if (RIGID_INFILL_CHOICES.includes(Number(s.rigidInfill))) out.rigidInfill = Number(s.rigidInfill);
  if (Number.isFinite(Number(s.angle))) out.angle = clamp(Number(s.angle), 0, 360);
  if (Number.isFinite(Number(s.sectionZ))) out.sectionZ = clamp(Number(s.sectionZ), 0.05, 270);
  return out;
}

function fromLink() {
  const m = /[#&]d=([^&]+)/.exec(location.hash || '');
  if (!m) return null;
  try {
    const o = JSON.parse(decodeURIComponent(m[1]));
    const s = freshState();
    s.type = o.t;
    if (o.p) s.params[o.t] = { ...s.params[o.t], ...o.p };
    s.flexInfill[o.t] = o.fi;
    s.rigidInfill = o.ri; s.nozzle = o.n; s.layerHeight = o.lh; s.rigidKey = o.r; s.flexKey = o.f;
    s.rigidColour = o.rc; s.flexColour = o.fc; s.angle = o.a; s.sectionZ = o.z;
    return sanitize(s);
  } catch (e) { return null; }
}

function load() {
  const linked = fromLink();
  if (linked) return linked;
  try { return sanitize(JSON.parse(localStorage.getItem(STORE) || 'null')); } catch (e) { return freshState(); }
}

const state = load();
let result = null;
let raf = 0;

function save() {
  try { localStorage.setItem(STORE, JSON.stringify(state)); } catch (e) { /* private mode */ }
}

function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast show ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = 'toast'; }, 3800);
}

function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; update(); });
}

// ---- controls -----------------------------------------------------------------------------

function renderTabs() {
  const box = $('tabs');
  box.textContent = '';
  for (const [type, j] of Object.entries(JOINTS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tab';
    b.setAttribute('role', 'tab');
    b.dataset.type = type;
    b.setAttribute('aria-selected', String(type === state.type));
    const s = document.createElement('strong');
    s.textContent = j.label;
    const t = document.createElement('span');
    t.textContent = j.title;
    b.append(s, t);
    b.addEventListener('click', () => {
      state.type = type;
      renderTabs(); renderParams(); renderSetup(); update();
    });
    box.append(b);
  }
  $('blurb').textContent = JOINTS[state.type].blurb;
}

function renderParams() {
  const box = $('params');
  box.textContent = '';
  const type = state.type;
  for (const d of JOINTS[type].params) {
    const row = document.createElement('div');
    row.className = 'param';
    const label = document.createElement('label');
    label.className = 'lbl';
    label.textContent = d.unit ? `${d.label} (${d.unit})` : d.label;
    const range = document.createElement('input');
    range.type = 'range'; range.min = d.min; range.max = d.max; range.step = d.step; range.value = state.params[type][d.key];
    range.setAttribute('aria-label', d.label);
    const val = document.createElement('div');
    val.className = 'val';
    const number = document.createElement('input');
    number.type = 'number'; number.min = d.min; number.max = d.max; number.step = d.step; number.value = state.params[type][d.key];
    number.setAttribute('aria-label', `${d.label} value`);
    val.append(number);
    const set = (v, fromRange) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return;
      const c = clamp(n, d.min, d.max);
      state.params[type][d.key] = c;
      if (fromRange) number.value = c; else range.value = c;
      schedule();
    };
    range.addEventListener('input', () => set(range.value, true));
    number.addEventListener('input', () => { if (number.value !== '') set(number.value, false); });
    number.addEventListener('change', () => { number.value = state.params[type][d.key]; });
    row.append(label, range, val);
    box.append(row);
  }
  const guide = $('guide');
  guide.textContent = '';
  for (const line of JOINTS[type].guide) {
    const li = document.createElement('li');
    li.textContent = line;
    guide.append(li);
  }
}

function fillSelect(sel, values, current, labelOf = (v) => String(v)) {
  sel.textContent = '';
  for (const v of values) {
    const o = document.createElement('option');
    o.value = String(v);
    o.textContent = labelOf(v);
    sel.append(o);
  }
  sel.value = String(current);
}

function renderSetup() {
  const mats = availableMaterials(state.nozzle);
  if (!mats.rigid.includes(state.rigidKey)) state.rigidKey = mats.rigid[0];
  if (!mats.flex.includes(state.flexKey)) state.flexKey = mats.flex[0];
  fillSelect($('nozzle'), NOZZLES, state.nozzle, (v) => `${v} mm`);
  fillSelect($('layerHeight'), layerHeights(state.nozzle), state.layerHeight, (v) => `${fmt(v, 2)} mm`);
  fillSelect($('rigidKey'), mats.rigid, state.rigidKey, (k) => MATERIAL_LABEL[k] || k);
  fillSelect($('flexKey'), mats.flex, state.flexKey, (k) => MATERIAL_LABEL[k] || k);
  $('rigidColour').value = state.rigidColour;
  $('flexColour').value = state.flexColour;
  fillSelect($('flexInfill'), INFILL_CHOICES, state.flexInfill[state.type], (v) => `${v} %`);
  fillSelect($('rigidInfill'), RIGID_INFILL_CHOICES, state.rigidInfill, (v) => `${v} %`);
  const info = processInfo(state.nozzle, state.layerHeight);
  $('presetInfo').textContent = `Process preset: ${info.name} @Snapmaker U1 (${state.nozzle} nozzle): ${info.layerHeight} mm layers, first layer ${info.initialLayerHeight} mm. Temperatures, speeds and retraction come from the U1 presets of the two materials.`;
}

function materialDensity(key) {
  const p = filamentPresets(state.nozzle)[key];
  return p ? num(p.config.filament_density, 1.24) : 1.24;
}

// ---- result --------------------------------------------------------------------------------

function stat(k, v, note = '') {
  const d = document.createElement('div');
  d.className = 'stat';
  const a = document.createElement('span'); a.className = 'k'; a.textContent = k;
  const b = document.createElement('span'); b.className = 'v'; b.textContent = v;
  if (note) { const s = document.createElement('small'); s.textContent = ` ${note}`; b.append(s); }
  d.append(a, b);
  return d;
}

function buildStats(res) {
  const m = res.metrics, type = res.type;
  const out = [];
  const [sx, sy, sz] = m.size;
  out.push(stat('Size', `${fmt(sx)} × ${fmt(sy)} × ${fmt(sz)}`, 'mm'));
  out.push(stat('Rigid part', `${fmt(m.rigidVolume / 1000, 2)} cm³`, `${fmt(m.rigidVolume / 1000 * materialDensity(state.rigidKey), 1)} g`));
  out.push(stat('Flexible part', `${fmt(m.flexVolume / 1000, 2)} cm³`, `${fmt(m.flexVolume / 1000 * materialDensity(state.flexKey), 1)} g`));
  out.push(stat('Layers', String(Math.round(sz / res.layerHeight)), `at ${res.layerHeight} mm`));
  if (type === 'hinge') {
    out.push(stat(`Strain at ${m.foldAngle}°`, `${fmt(m.strain * 100, 0)} %`));
    out.push(stat('Bend radius', Number.isFinite(m.bendRadius) ? fmt(m.bendRadius, 1) : '∞', 'mm'));
    out.push(stat('Web', `${fmt(m.webThickness, 2)} mm`, `${m.webLayers} layers`));
  } else if (type === 'spring') {
    out.push(stat('Stiffness', fmt(m.stiffness, 2), 'N/mm'));
    out.push(stat(`Force at ${fmt(m.travel, 1)} mm`, fmt(m.force, 2), 'N'));
    out.push(stat('Strain', `${fmt(m.strain * 100, 0)} %`));
    out.push(stat('Arms', String(m.segments), Number.isFinite(m.armGap) ? `${fmt(m.armGap, 1)} mm apart` : ''));
  } else {
    out.push(stat('Engagement', fmt(m.engagement, 1), 'mm'));
    out.push(stat('Contact area', fmt(m.contactArea / 100, 1), 'cm²'));
    out.push(stat('Grooves', String(m.grooves), 'per side'));
  }
  return out;
}

function renderChecks(res) {
  const list = $('checks');
  list.textContent = '';
  for (const c of res.checks) {
    const li = document.createElement('li');
    li.className = `lvl-${c.level}`;
    const ico = document.createElement('span');
    ico.className = 'ico';
    ico.textContent = c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✕';
    const label = document.createElement('span');
    label.textContent = c.label;
    const value = document.createElement('span');
    value.className = 'value';
    value.textContent = c.value;
    li.append(ico, label, value);
    if (c.hint && c.level !== 'ok') {
      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = c.hint;
      li.append(hint);
    }
    list.append(li);
  }
}

function update() {
  const type = state.type;
  const info = processInfo(state.nozzle, state.layerHeight);
  const p = { ...state.params[type], layerHeight: info.layerHeight, initialLayerHeight: info.initialLayerHeight };
  let res;
  try {
    res = buildJoint(type, p);
  } catch (e) {
    res = { type, params: p, layerHeight: info.layerHeight, initialLayerHeight: info.initialLayerHeight, buildable: false, ok: false, rigid: null, flex: null, bbox: null, metrics: null, checks: [{ id: 'build', label: 'Geometry can be built', ok: false, level: 'fail', value: String(e.message || e), hint: 'Change the parameters and try again.' }] };
  }
  result = res;
  const err = $('buildError');
  err.hidden = res.buildable;
  if (!res.buildable) err.textContent = 'The geometry could not be built with these values: see the failed check below.';
  const parts = res.buildable ? [{ mesh: res.rigid, colour: state.rigidColour }, { mesh: res.flex, colour: state.flexColour }] : [];
  const height = res.buildable ? res.metrics.size[2] : 1;
  const zMax = Math.max(0.1, Math.round(height * 100) / 100);
  const zIn = $('sectionZ');
  zIn.max = String(zMax);
  if (state.sectionZ > zMax) state.sectionZ = zMax;
  zIn.value = String(state.sectionZ);
  $('sectionOut').textContent = `${fmt(state.sectionZ, 2)} mm`;
  drawIso($('iso'), parts, { angle: state.angle });
  drawSection($('section'), parts, { z: state.sectionZ, layerHeight: res.layerHeight });

  const legend = $('legend');
  legend.textContent = '';
  for (const [label, colour] of [[`Rigid: ${MATERIAL_LABEL[state.rigidKey] || state.rigidKey} (extruder 1)`, state.rigidColour], [`Flexible: ${MATERIAL_LABEL[state.flexKey] || state.flexKey} (extruder 2)`, state.flexColour]]) {
    const s = document.createElement('span');
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = colour;
    s.append(sw, document.createTextNode(label));
    legend.append(s);
  }

  const stats = $('stats');
  stats.textContent = '';
  if (res.metrics && res.metrics.size) for (const s of buildStats(res)) stats.append(s);
  renderChecks(res);
  $('btnExport').disabled = !res.ok || !res.buildable;
  $('btnReport').disabled = !res.metrics || !res.metrics.size;
  $('btnCopy').disabled = $('btnReport').disabled;
  save();
}

// ---- export --------------------------------------------------------------------------------

function download(name, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function reportText() {
  if (!result) return '';
  try {
    return jointReport(result, {
      'Rigid material': `${MATERIAL_LABEL[state.rigidKey] || state.rigidKey} (extruder 1), ${state.rigidInfill} % infill`,
      'Flexible material': `${MATERIAL_LABEL[state.flexKey] || state.flexKey} (extruder 2), ${state.flexInfill[state.type]} % infill`,
      'Nozzle': `${state.nozzle} mm`,
    });
  } catch (e) { return ''; }
}

async function exportProject() {
  if (!result || !result.ok || !result.buildable) return;
  try {
    const ex = exportJoint(result, {
      nozzle: state.nozzle, rigidKey: state.rigidKey, flexKey: state.flexKey,
      rigidColour: state.rigidColour, flexColour: state.flexColour,
      flexInfill: state.flexInfill[state.type], rigidInfill: state.rigidInfill,
    });
    const bytes = await ex.bytes;
    download(ex.name, new Blob([bytes], { type: 'model/3mf' }));
    toast(`Saved ${ex.name}. Open it in Snapmaker Orca, slice and print.`, 'ok');
  } catch (e) {
    toast(String(e.message || e), 'bad');
  }
}

async function copy(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg, 'ok');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const done = document.execCommand('copy');
    ta.remove();
    toast(done ? okMsg : 'Could not copy: select the text and copy it manually.', done ? 'ok' : 'bad');
  }
}

function linkTo() {
  const o = {
    t: state.type, p: state.params[state.type], fi: state.flexInfill[state.type], ri: state.rigidInfill,
    n: state.nozzle, lh: state.layerHeight, r: state.rigidKey, f: state.flexKey,
    rc: state.rigidColour, fc: state.flexColour, a: state.angle, z: state.sectionZ,
  };
  const hash = `#d=${encodeURIComponent(JSON.stringify(o))}`;
  try { history.replaceState(null, '', hash); } catch (e) { location.hash = hash; }
  return location.href;
}

// ---- wiring --------------------------------------------------------------------------------

function init() {
  renderTabs();
  renderParams();
  renderSetup();
  $('nozzle').addEventListener('change', (e) => { state.nozzle = e.target.value; state.layerHeight = sanitize(state).layerHeight; renderSetup(); update(); });
  $('layerHeight').addEventListener('change', (e) => { state.layerHeight = Number(e.target.value); renderSetup(); update(); });
  $('rigidKey').addEventListener('change', (e) => { state.rigidKey = e.target.value; update(); });
  $('flexKey').addEventListener('change', (e) => { state.flexKey = e.target.value; update(); });
  $('rigidColour').addEventListener('input', (e) => { state.rigidColour = e.target.value; schedule(); });
  $('flexColour').addEventListener('input', (e) => { state.flexColour = e.target.value; schedule(); });
  $('flexInfill').addEventListener('change', (e) => { state.flexInfill[state.type] = Number(e.target.value); update(); });
  $('rigidInfill').addEventListener('change', (e) => { state.rigidInfill = Number(e.target.value); update(); });
  $('angle').value = String(state.angle);
  $('angle').addEventListener('input', (e) => { state.angle = Number(e.target.value); schedule(); });
  $('sectionZ').addEventListener('input', (e) => { state.sectionZ = Number(e.target.value); schedule(); });
  $('btnReset').addEventListener('click', () => {
    state.params[state.type] = defaultParams(state.type);
    state.flexInfill[state.type] = JOINTS[state.type].flexInfill;
    renderParams(); renderSetup(); update();
    toast('Parameters reset to the defaults.');
  });
  $('btnExport').addEventListener('click', exportProject);
  $('btnReport').addEventListener('click', () => {
    const text = reportText();
    if (!text) return;
    download(`${result.type}_report.txt`, new Blob([text], { type: 'text/plain' }));
    toast('Report saved.', 'ok');
  });
  $('btnCopy').addEventListener('click', () => { const text = reportText(); if (text) copy(text, 'Report copied to the clipboard.'); });
  $('btnLink').addEventListener('click', () => copy(linkTo(), 'Link copied: it reopens this design.'));
  window.addEventListener('resize', () => schedule());
  window.addEventListener('hashchange', () => { const s = fromLink(); if (s) { Object.assign(state, s); renderTabs(); renderParams(); renderSetup(); $('angle').value = String(state.angle); update(); } });
  update();
}

init();
