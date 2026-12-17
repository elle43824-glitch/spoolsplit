// 3MF writer for Snapmaker Orca 2.4.2 projects (verified against the real binary in the sandbox).
//
// Structure (same as an Orca export):
//   3D/3dmodel.model            build items -> objects made of <components>
//   3D/Objects/object_N.model   one <object> per part, mesh centred on the part's bounding box
//   Metadata/model_settings.config   object / part metadata (name, extruder, matrix, per-part settings)
//   Metadata/project_settings.config  full process settings (see settings.js)
//   Metadata/slice_info.config
//
// Rules learned the hard way:
//   * <component>/<item> transform = exactly 12 numbers (4x3, column-major). Any other length is
//     parsed as identity and the parts collapse onto each other.
//   * part ids must be unique across ALL objects, otherwise Orca reuses the wrong shared mesh.

import { ZipWriter } from './zip.js';

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
 <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
 <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
 <Default Extension="png" ContentType="image/png"/>
 <Default Extension="gcode" ContentType="text/x.gcode"/>
</Types>
`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
 <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>
</Relationships>
`;

const MODEL_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
  + 'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n';

const SLICE_INFO = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-SM-Client-Type" value="slicer"/>
    <header_item key="X-SM-Client-Version" value=""/>
  </header>
</config>
`;

function uuid() {
  const b = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUID with the first group replaced by a hex prefix (keeps ids visually ordered, as Orca does). */
function uuidWithPrefix(prefix) {
  const u = uuid();
  return `${prefix.toString(16).padStart(8, '0')}-${u.slice(9)}`;
}

export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function fmt(v) {
  let s = Number(v).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0' || s === '') s = '0';
  return s;
}

/** 12-value 3MF affine (4x3, column-major) for rotation m (3x3 row-major) and translation t. */
export function transform12(m, t) {
  const out = [];
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) out.push(fmt(m[r * 3 + c]));
  out.push(fmt(t[0]), fmt(t[1]), fmt(t[2]));
  return out.join(' ');
}

/** 16-value row-major 4x4 used by the `matrix` metadata. */
export function transform16(m, t) {
  const out = [];
  for (let r = 0; r < 3; r++) out.push(fmt(m[r * 3]), fmt(m[r * 3 + 1]), fmt(m[r * 3 + 2]), fmt(t[r]));
  out.push('0', '0', '0', '1');
  return out.join(' ');
}

const IDENT = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * @param {object} o
 * @param {Array<{name:string, position:{x:number,y:number}, parts:Array<{name:string, mesh:import('./mesh.js').Mesh, extruder?:number|null, subtype?:string, settings?:object}>}>} o.objects
 *        meshes are in object coordinates (mm, z up, sitting on z = 0); position = build item translation
 * @param {object} o.projectSettings  content of Metadata/project_settings.config
 * @param {string} [o.plateName]
 * @param {string} [o.filamentMaps]   e.g. "1 2 3 4" (which filament is loaded in each toolhead)
 * @param {string} [o.appName]
 * @returns {Promise<Uint8Array>}
 */
export async function write3MF({ objects, projectSettings, plateName = '', filamentMaps = null, appName = 'SpoolSplit' }) {
  const nfil = Array.isArray(projectSettings.filament_colour) ? projectSettings.filament_colour.length : 1;
  if (!filamentMaps) filamentMaps = Array.from({ length: nfil }, (_, i) => i + 1).join(' ');

  const main = [MODEL_HEAD,
    ` <metadata name="Application">${xmlEscape(appName)}</metadata>\n`,
    ' <metadata name="Snapmaker_Orca:3mfVersion">1</metadata>\n',
    ' <resources>\n'];
  const submodels = [];
  const subRels = [];
  const cfg = ['<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'];
  const buildItems = [];
  const instances = [];

  let oid = 1;
  let pid = 0;
  let ident = 1;
  for (const obj of objects) {
    oid += 1;
    const subPath = `3D/Objects/object_${oid}.model`;
    const sub = [MODEL_HEAD, ' <metadata name="Snapmaker_Orca:3mfVersion">1</metadata>\n', ' <resources>\n'];
    const comps = [];
    const partsCfg = [];
    for (const part of obj.parts) {
      pid += 1;
      const mesh = part.mesh;
      const bb = mesh.bbox();
      const cx = (bb.min[0] + bb.max[0]) / 2, cy = (bb.min[1] + bb.max[1]) / 2, cz = (bb.min[2] + bb.max[2]) / 2;
      const v = mesh.v, t = mesh.t;
      sub.push(`  <object id="${pid}" p:UUID="${uuidWithPrefix(pid << 16)}" type="model">\n   <mesh>\n    <vertices>\n`);
      const vs = new Array(v.length / 3);
      for (let i = 0, k = 0; i < v.length; i += 3, k++) {
        vs[k] = `     <vertex x="${fmt(v[i] - cx)}" y="${fmt(v[i + 1] - cy)}" z="${fmt(v[i + 2] - cz)}"/>`;
      }
      sub.push(vs.join('\n'), '\n    </vertices>\n    <triangles>\n');
      const ts = new Array(t.length / 3);
      for (let i = 0, k = 0; i < t.length; i += 3, k++) {
        ts[k] = `     <triangle v1="${t[i]}" v2="${t[i + 1]}" v3="${t[i + 2]}"/>`;
      }
      sub.push(ts.join('\n'), '\n    </triangles>\n   </mesh>\n  </object>\n');
      const tr12 = transform12(IDENT, [cx, cy, cz]);
      const tr16 = transform16(IDENT, [cx, cy, cz]);
      comps.push(`    <component p:path="/${subPath}" objectid="${pid}" p:UUID="${uuidWithPrefix(pid << 16)}" transform="${tr12}"/>\n`);
      let extra = '';
      if (part.extruder !== undefined && part.extruder !== null) {
        extra += `    <metadata key="extruder" value="${Math.round(part.extruder)}"/>\n`;
      }
      for (const [k, val] of Object.entries(part.settings || {})) {
        extra += `    <metadata key="${xmlEscape(k)}" value="${xmlEscape(val)}"/>\n`;
      }
      partsCfg.push(
        `   <part id="${pid}" subtype="${xmlEscape(part.subtype || 'normal_part')}">\n`
        + `    <metadata key="name" value="${xmlEscape(part.name)}"/>\n`
        + `    <metadata key="matrix" value="${tr16}"/>\n${extra}`
        + '    <mesh_stat edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>\n'
        + '   </part>\n');
    }
    sub.push(' </resources>\n <build/>\n</model>\n');
    submodels.push([subPath, sub.join('')]);
    subRels.push(` <Relationship Target="/${subPath}" Id="rel-${subRels.length + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n`);

    main.push(`  <object id="${oid}" p:UUID="${uuidWithPrefix(oid)}" type="model">\n   <components>\n${comps.join('')}   </components>\n  </object>\n`);
    const firstNormal = obj.parts.find((p) => (p.subtype || 'normal_part') === 'normal_part') || obj.parts[0];
    cfg.push(`  <object id="${oid}">\n`
      + `   <metadata key="name" value="${xmlEscape(obj.name)}"/>\n`
      + `   <metadata key="extruder" value="${firstNormal.extruder ?? 1}"/>\n`
      + `${partsCfg.join('')}`
      + '  </object>\n');
    const px = obj.position?.x ?? 0, py = obj.position?.y ?? 0;
    buildItems.push(`  <item objectid="${oid}" p:UUID="${uuidWithPrefix(oid)}" transform="1 0 0 0 1 0 0 0 1 ${fmt(px)} ${fmt(py)} 0" printable="1"/>\n`);
    instances.push('   <model_instance>\n'
      + `    <metadata key="object_id" value="${oid}"/>\n`
      + '    <metadata key="instance_id" value="0"/>\n'
      + `    <metadata key="identify_id" value="${ident}"/>\n`
      + '   </model_instance>\n');
    ident += 1;
  }
  main.push(` </resources>\n <build p:UUID="${uuid()}">\n${buildItems.join('')} </build>\n</model>\n`);

  cfg.push('  <plate>\n'
    + '   <metadata key="plater_id" value="1"/>\n'
    + `   <metadata key="plater_name" value="${xmlEscape(plateName)}"/>\n`
    + '   <metadata key="locked" value="false"/>\n'
    + '   <metadata key="filament_map_mode" value="Manual"/>\n'
    + `   <metadata key="filament_maps" value="${xmlEscape(filamentMaps)}"/>\n`
    + '   <metadata key="gcode_file" value=""/>\n'
    + `${instances.join('')}`
    + '  </plate>\n'
    + '  <assemble>\n  </assemble>\n</config>\n');

  const rels = '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
    + subRels.join('') + '</Relationships>\n';

  const zip = new ZipWriter();
  await zip.add('[Content_Types].xml', CONTENT_TYPES);
  await zip.add('_rels/.rels', ROOT_RELS);
  await zip.add('3D/3dmodel.model', main.join(''));
  await zip.add('3D/_rels/3dmodel.model.rels', rels);
  for (const [p, data] of submodels) await zip.add(p, data);
  await zip.add('Metadata/model_settings.config', cfg.join(''));
  await zip.add('Metadata/project_settings.config', JSON.stringify(projectSettings, null, 1));
  await zip.add('Metadata/slice_info.config', SLICE_INFO);
  return zip.toUint8Array();
}
