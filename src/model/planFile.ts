/**
 * Plan files: the saved / exported form of a road network plus the settings that shape it.
 * Pure functions, so the format can be tested without a browser.
 */
import { hasRoadType } from '../config/roadTypes';
import { BBox, bbox } from './curve';
import { HISTORY_LIMIT, NetworkJSON, RoadEdge, RoadNetwork, RoadNode, Tombstone } from './network';
import { OsmBaseline, isOsmBaseline } from './osm';
import { WaterFeature, validateWater } from './water';
import { TerrainJSON, hasTerrainType } from './terrain';
import { District, isZoneId, validateDistrict } from './districts';
import { Town, validateTown } from './towns';

export const PLAN_FORMAT = 'roader-plan';
export const PLAN_VERSION = 1;
export const PLAN_EXTENSION = '.roader.json';

export interface PlanSettings {
  gridSize: number;
  parallelGap: number;
}

export interface PlanFile {
  format: typeof PLAN_FORMAT;
  version: number;
  name: string;
  savedAt: string;
  settings: PlanSettings;
  network: NetworkJSON;
  /** Original OpenStreetMap data the network was imported from, kept so edits can be reset or diffed. */
  osm?: OsmBaseline;
}

export class PlanFileError extends Error {}

export function serializePlan(
  net: RoadNetwork,
  settings: PlanSettings,
  name = 'Untitled plan',
  now = new Date(),
  osm?: OsmBaseline,
): string {
  net.stamp(); // record versions so copies of this file can be merged later
  const file: PlanFile = {
    format: PLAN_FORMAT,
    version: PLAN_VERSION,
    name,
    savedAt: now.toISOString(),
    settings: { ...settings },
    network: net.toJSON(),
    ...(osm ? { osm } : {}),
  };
  return JSON.stringify(file, null, 2);
}

export interface ParsedPlan {
  network: RoadNetwork;
  name?: string;
  settings: Partial<PlanSettings>;
  osm?: OsmBaseline;
  /** Problems that were repaired or skipped (e.g. an unknown road type). */
  warnings: string[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Read a plan file. Also accepts a bare network (the editor's autosave format).
 * Throws PlanFileError for anything that is not a usable plan.
 */
export function parsePlan(text: string): ParsedPlan {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new PlanFileError('Not a valid JSON file');
  }
  if (!isObj(data)) throw new PlanFileError('Not a Roader plan');

  let rawNet: unknown = data;
  const settings: Partial<PlanSettings> = {};
  let name: string | undefined;
  let osm: OsmBaseline | undefined;
  const warnings: string[] = [];
  if (data.format !== undefined) {
    if (data.format !== PLAN_FORMAT) throw new PlanFileError('Not a Roader plan');
    if (!isNum(data.version) || data.version > PLAN_VERSION) {
      throw new PlanFileError(`Plan was saved by a newer version (format v${String(data.version)})`);
    }
    rawNet = data.network;
    if (data.osm !== undefined) {
      if (isOsmBaseline(data.osm)) osm = data.osm;
      else warnings.push('Ignored damaged OpenStreetMap source data');
    }
    if (typeof data.name === 'string') name = data.name;
    if (isObj(data.settings)) {
      const s = data.settings;
      if (isNum(s.gridSize) && s.gridSize > 0) settings.gridSize = s.gridSize;
      if (isNum(s.parallelGap) && s.parallelGap >= 0) settings.parallelGap = s.parallelGap;
    }
  }
  if (!isObj(rawNet) || !Array.isArray(rawNet.nodes) || !Array.isArray(rawNet.edges)) {
    throw new PlanFileError('Plan has no road network');
  }

  const nodes: RoadNode[] = [];
  const nodeIds = new Set<string>();
  for (const n of rawNet.nodes as unknown[]) {
    if (!isObj(n) || typeof n.id !== 'string' || !isObj(n.pos) || !isNum(n.pos.x) || !isNum(n.pos.y) || nodeIds.has(n.id)) {
      throw new PlanFileError('Plan contains a malformed node');
    }
    nodeIds.add(n.id);
    // uid is filled in by RoadNetwork.fromJSON when missing (older files).
    const node = { id: n.id, pos: { x: n.pos.x, y: n.pos.y }, ...(isNum(n.osmId) ? { osmId: n.osmId } : {}), ...syncFields(n) } as RoadNode;
    nodes.push(node);
  }

  const edges: RoadEdge[] = [];
  const edgeIds = new Set<string>();
  const unknownTypes = new Set<string>();
  for (const e of rawNet.edges as unknown[]) {
    if (
      !isObj(e) ||
      typeof e.id !== 'string' ||
      edgeIds.has(e.id) ||
      typeof e.start !== 'string' ||
      typeof e.end !== 'string' ||
      !nodeIds.has(e.start) ||
      !nodeIds.has(e.end) ||
      e.start === e.end ||
      typeof e.typeId !== 'string' ||
      !isObj(e.geometry)
    ) {
      throw new PlanFileError('Plan contains a malformed road');
    }
    const g = e.geometry;
    let geometry: RoadEdge['geometry'];
    if (g.kind === 'straight') geometry = { kind: 'straight' };
    else if (g.kind === 'curve' && isObj(g.control) && isNum(g.control.x) && isNum(g.control.y)) {
      geometry = { kind: 'curve', control: { x: g.control.x, y: g.control.y } };
    } else throw new PlanFileError('Plan contains a road with bad geometry');
    if (!hasRoadType(e.typeId)) {
      unknownTypes.add(e.typeId);
      continue;
    }
    edgeIds.add(e.id);
    const edge = { id: e.id, start: e.start, end: e.end, typeId: e.typeId, geometry, ...syncFields(e) } as RoadEdge;
    if (typeof e.parallelOf === 'string') edge.parallelOf = e.parallelOf;
    if (typeof e.name === 'string' && e.name) edge.name = e.name;
    if (e.turnaround === true) edge.turnaround = true;
    if (e.bridge === true) edge.bridge = true;
    if (isObj(e.osm) && isNum(e.osm.wayId) && typeof e.osm.importedTypeId === 'string') {
      edge.osm = { wayId: e.osm.wayId, importedTypeId: e.osm.importedTypeId };
      if (typeof e.osm.importedName === 'string') edge.osm.importedName = e.osm.importedName;
    }
    edges.push(edge);
  }
  for (const t of unknownTypes) warnings.push(`Skipped roads of unknown type "${t}"`);

  // New ids must never collide with loaded ones, whatever nextId the file claims.
  const maxId = Math.max(0, ...[...nodeIds, ...edgeIds, ...waterIdsOf(rawNet), ...districtIdsOf(rawNet), ...townIdsOf(rawNet)].map((id) => Number(id.replace(/^\D+/, '')) || 0));
  const nextId = Math.max(isNum(rawNet.nextId) ? rawNet.nextId : 1, maxId + 1);

  const water: WaterFeature[] = [];
  const waterIds = new Set<string>();
  if (Array.isArray(rawNet.water)) {
    for (const w of rawNet.water as unknown[]) {
      const pts = isObj(w) && Array.isArray(w.points) ? (w.points as unknown[]) : [];
      if (
        !isObj(w) ||
        typeof w.id !== 'string' ||
        waterIds.has(w.id) ||
        (w.kind !== 'lake' && w.kind !== 'waterway') ||
        !pts.every((p) => isObj(p) && isNum(p.x) && isNum(p.y))
      ) {
        warnings.push('Skipped a damaged water feature');
        continue;
      }
      const points = (pts as { x: number; y: number }[]).map((p) => ({ x: p.x, y: p.y }));
      const width = isNum(w.width) ? w.width : undefined;
      if (validateWater(w.kind, points, width).length) {
        warnings.push('Skipped a damaged water feature');
        continue;
      }
      waterIds.add(w.id);
      water.push({
        id: w.id,
        uid: typeof w.uid === 'string' ? w.uid : '',
        kind: w.kind,
        points,
        ...(width !== undefined ? { width } : {}),
        ...(typeof w.name === 'string' && w.name ? { name: w.name } : {}),
      });
    }
  }

  const deleted: Record<string, Tombstone> = {};
  if (isObj(rawNet.deleted)) {
    for (const [uid, t] of Object.entries(rawNet.deleted)) {
      if (isObj(t) && typeof t.version === 'string' && isStrArr(t.history)) deleted[uid] = { version: t.version, history: t.history };
    }
  }

  const terrain = parseTerrain(rawNet.terrain, warnings);
  const districts = parseDistricts(rawNet.districts, warnings);
  const towns = parseTowns(rawNet.towns, warnings);
  return { network: RoadNetwork.fromJSON({ version: 1, nextId, nodes, edges, deleted, water, ...(terrain ? { terrain } : {}), ...(districts.length ? { districts } : {}), ...(towns.length ? { towns } : {}) }), name, settings, osm, warnings };
}

const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Merge metadata (stable id, version, history); missing or malformed fields are dropped. */
function syncFields(o: Record<string, unknown>): Partial<RoadNode> {
  const out: Partial<RoadNode> = {};
  if (typeof o.uid === 'string' && o.uid) out.uid = o.uid;
  if (typeof o.version === 'string' && o.version) out.version = o.version;
  if (isStrArr(o.history) && o.history.length) out.history = o.history.slice(-HISTORY_LIMIT);
  return out;
}

/** World-space box around every road, including its width. Undefined for an empty network. */
const grow = (a: BBox | undefined, b: BBox): BBox =>
  a ? { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) } : b;

/** Extent of everything drawn: roads, water and painted terrain. */
export function networkBounds(net: RoadNetwork): BBox | undefined {
  let out: BBox | undefined;
  for (const e of net.edges.values()) {
    const b = bbox(net.curveOf(e), net.widthOf(e) / 2 + 1);
    out = grow(out, b);
  }
  for (const w of net.water.values()) {
    const pad = w.kind === 'waterway' ? (w.width ?? 0) / 2 + 1 : 1;
    for (const p of w.points) out = grow(out, { minX: p.x - pad, minY: p.y - pad, maxX: p.x + pad, maxY: p.y + pad });
  }
  for (const d of net.districts.values()) for (const p of d.points) out = grow(out, { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y });
  for (const t of net.towns.values()) for (const p of t.points) out = grow(out, { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y });
  const t = net.terrain.bounds();
  if (t) {
    const s = net.terrain.cellSize;
    out = grow(out, { minX: t.minI * s, minY: t.minJ * s, maxX: (t.maxI + 1) * s, maxY: (t.maxJ + 1) * s });
  }
  return out;
}

/** Turn a plan name into a safe file name. */
/** Largest PNG side (px). Bigger images fail to encode, open or display in many browsers and viewers. */
export const PNG_MAX_SIDE = 4096;
export const PNG_MAX_PX_PER_M = 6;
export const PNG_MARGIN_M = 16;

/** Pixel size and scale for exporting `b` as a PNG: up to 6 px/m, never more than PNG_MAX_SIDE px on a side. */
export function pngExportSize(b: BBox): { zoom: number; width: number; height: number } {
  const w = b.maxX - b.minX + 2 * PNG_MARGIN_M;
  const h = b.maxY - b.minY + 2 * PNG_MARGIN_M;
  const zoom = Math.min(PNG_MAX_PX_PER_M, PNG_MAX_SIDE / Math.max(w, h));
  return { zoom, width: Math.max(1, Math.min(PNG_MAX_SIDE, Math.ceil(w * zoom))), height: Math.max(1, Math.min(PNG_MAX_SIDE, Math.ceil(h * zoom))) };
}

/**
 * Was the exported canvas wiped? The editor paints an opaque background over the whole image, so
 * any transparent sample means the browser withheld the pixels (e.g. canvas fingerprint
 * protection) and the PNG would come out blank. `rgba` is a flat RGBA array of sampled pixels.
 */
export function looksBlank(rgba: ArrayLike<number>): boolean {
  if (rgba.length < 4) return true;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

export function planFileName(name: string, ext = PLAN_EXTENSION): string {
  const base = name.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').slice(0, 60) || 'roader-plan';
  return base + ext;
}

/** Town territories; damaged ones are skipped with a warning. */
function parseTowns(raw: unknown, warnings: string[]): Town[] {
  if (!Array.isArray(raw)) return [];
  const out: Town[] = [];
  const ids = new Set<string>();
  let bad = 0;
  for (const t of raw as unknown[]) {
    const points = isObj(t) && Array.isArray(t.points) ? (t.points as unknown[]).filter(isPoint) : [];
    if (!isObj(t) || typeof t.id !== 'string' || ids.has(t.id) || typeof t.name !== 'string' || typeof t.color !== 'string' || points.length !== (t.points as unknown[]).length || validateTown(points).length) {
      bad++;
      continue;
    }
    ids.add(t.id);
    out.push({ id: t.id, uid: typeof t.uid === 'string' ? t.uid : '', name: t.name, color: t.color, points });
  }
  if (bad) warnings.push(`Skipped ${bad} damaged town${bad === 1 ? '' : 's'}`);
  return out;
}

/** Zoning districts; damaged ones are skipped with a warning. */
function parseDistricts(raw: unknown, warnings: string[]): District[] {
  if (!Array.isArray(raw)) return [];
  const out: District[] = [];
  const ids = new Set<string>();
  let bad = 0;
  for (const d of raw as unknown[]) {
    const points = isObj(d) && Array.isArray(d.points) ? (d.points as unknown[]).filter(isPoint) : [];
    if (!isObj(d) || typeof d.id !== 'string' || ids.has(d.id) || !isZoneId(d.zone) || points.length !== (d.points as unknown[]).length || validateDistrict(points).length) {
      bad++;
      continue;
    }
    ids.add(d.id);
    out.push({ id: d.id, uid: typeof d.uid === 'string' ? d.uid : '', zone: d.zone, points, ...(typeof d.name === 'string' && d.name ? { name: d.name } : {}) });
  }
  if (bad) warnings.push(`Skipped ${bad} damaged district${bad === 1 ? '' : 's'}`);
  return out;
}

const isPoint = (p: unknown): p is { x: number; y: number } => isObj(p) && Number.isFinite(p.x) && Number.isFinite(p.y);

/** Painted terrain; damaged runs or unknown terrain types are skipped with one warning. */
function parseTerrain(raw: unknown, warnings: string[]): TerrainJSON | undefined {
  if (raw === undefined) return undefined;
  if (!isObj(raw) || !(typeof raw.cellSize === 'number' && raw.cellSize > 0 && Number.isFinite(raw.cellSize)) || !Array.isArray(raw.runs)) {
    warnings.push('Skipped damaged terrain');
    return undefined;
  }
  const runs: TerrainJSON['runs'] = [];
  let bad = 0;
  for (const r of raw.runs as unknown[]) {
    const ok =
      Array.isArray(r) && r.length === 4 && Number.isInteger(r[0]) && Number.isInteger(r[1]) && Number.isInteger(r[2]) && r[2] > 0 &&
      typeof r[3] === 'string' && hasTerrainType(r[3]);
    if (ok) runs.push([r[0], r[1], r[2], r[3]]);
    else bad++;
  }
  if (bad) warnings.push(`Skipped ${bad} damaged terrain run${bad === 1 ? '' : 's'}`);
  return runs.length ? { cellSize: raw.cellSize, runs } : undefined;
}

function districtIdsOf(raw: Record<string, unknown>): string[] {
  return Array.isArray(raw.districts) ? (raw.districts as unknown[]).flatMap((d) => (isObj(d) && typeof d.id === 'string' ? [d.id] : [])) : [];
}

/** Water feature ids in a raw network, so new ids never collide with them. */
function waterIdsOf(raw: Record<string, unknown>): string[] {
  return Array.isArray(raw.water) ? (raw.water as unknown[]).flatMap((w) => (isObj(w) && typeof w.id === 'string' ? [w.id] : [])) : [];
}

function townIdsOf(raw: Record<string, unknown>): string[] {
  return Array.isArray(raw.towns) ? (raw.towns as unknown[]).flatMap((t) => (isObj(t) && typeof t.id === 'string' ? [t.id] : [])) : [];
}
