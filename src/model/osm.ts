/**
 * OpenStreetMap import / export.
 *
 * - Reads OSM XML (.osm, as saved by JOSM or the osm.org "Export" button) and Overpass JSON
 *   (`[out:json]` with node and way elements). No XML library: OSM XML is flat enough for a
 *   small tokenizer, which also keeps the importer testable in Node.
 * - Only drivable `highway=*` ways are imported. Every OSM node on those ways becomes a network
 *   node and every pair of consecutive way nodes becomes a straight edge, so geometry is exact.
 * - The parsed source is kept untouched as an `OsmBaseline`. User edits live only in the
 *   RoadNetwork, so the network can be reset from the baseline or diffed against it on export.
 *
 * Coordinates: a local equirectangular projection around the data's centre, in metres with
 * y pointing south (the editor's y-down world). Accurate to well under 0.1% over a few km.
 */
import { getRoadType, hasRoadType } from '../config/roadTypes';
import { sample, segmentsFor } from './curve';
import type { EdgeId, NodeId, RoadEdge, RoadNetwork } from './network';
import { RoadNetwork as Network } from './network';
import { Vec2, dist } from './vec';

export type OsmTags = Record<string, string>;

export interface OsmNode {
  id: number;
  lat: number;
  lon: number;
  version?: number;
  tags?: OsmTags;
}

export interface OsmWay {
  id: number;
  nodeIds: number[];
  tags: OsmTags;
  version?: number;
}

export interface OsmData {
  nodes: Map<number, OsmNode>;
  ways: OsmWay[];
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number };
}

/** The imported road data exactly as read (roads only). JSON-serialisable. */
export interface OsmBaseline {
  /** File name or description of where it came from. */
  source: string;
  /** Projection origin. */
  origin: { lat: number; lon: number };
  nodes: OsmNode[];
  ways: OsmWay[];
}

/** Link from a network edge back to the OSM way it was imported from. */
export interface OsmEdgeRef {
  wayId: number;
  /** Road type and name the edge had right after import, to detect attribute edits. */
  importedTypeId: string;
  importedName?: string;
}

export class OsmError extends Error {}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

export function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const TAG_RE = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(ATTR_RE)) out[m[1]] = decode(m[2] ?? m[3] ?? '');
  return out;
}

const num = (v: string | undefined) => (v === undefined || v.trim() === '' ? NaN : Number(v));

/** Parse OSM XML. Relations and non-OSM elements are ignored. */
export function parseOsmXml(text: string): OsmData {
  const data: OsmData = { nodes: new Map(), ways: [] };
  let sawRoot = false;
  let current: { kind: 'node'; node: OsmNode } | { kind: 'way'; way: OsmWay } | { kind: 'other' } | undefined;
  for (const m of text.matchAll(TAG_RE)) {
    const name = m[2];
    if (!name) continue; // comment, prolog, doctype
    const closing = m[1] === '/';
    const selfClosing = m[4] === '/';
    if (closing) {
      if (name === 'node' || name === 'way' || name === 'relation') current = undefined;
      continue;
    }
    const a = attrs(m[3] ?? '');
    switch (name) {
      case 'osm':
        sawRoot = true;
        break;
      case 'bounds': {
        const b = { minlat: num(a.minlat), minlon: num(a.minlon), maxlat: num(a.maxlat), maxlon: num(a.maxlon) };
        if (Object.values(b).every(Number.isFinite)) data.bounds = b;
        break;
      }
      case 'node': {
        const node: OsmNode = { id: num(a.id), lat: num(a.lat), lon: num(a.lon) };
        if (a.version) node.version = num(a.version);
        if (a.action === 'delete') {
          current = selfClosing ? undefined : { kind: 'other' };
          break;
        }
        if (!Number.isFinite(node.id) || !Number.isFinite(node.lat) || !Number.isFinite(node.lon)) {
          throw new OsmError(`Malformed node ${a.id ?? ''}`.trim());
        }
        data.nodes.set(node.id, node);
        current = selfClosing ? undefined : { kind: 'node', node };
        break;
      }
      case 'way': {
        const way: OsmWay = { id: num(a.id), nodeIds: [], tags: {} };
        if (a.version) way.version = num(a.version);
        if (!Number.isFinite(way.id)) throw new OsmError('Malformed way');
        if (a.action === 'delete') {
          current = selfClosing ? undefined : { kind: 'other' };
          break;
        }
        data.ways.push(way);
        current = selfClosing ? undefined : { kind: 'way', way };
        break;
      }
      case 'relation':
        current = selfClosing ? undefined : { kind: 'other' };
        break;
      case 'nd':
        if (current?.kind === 'way') {
          const ref = num(a.ref);
          if (!Number.isFinite(ref)) throw new OsmError(`Malformed node reference in way ${current.way.id}`);
          current.way.nodeIds.push(ref);
        }
        break;
      case 'tag':
        if (a.k === undefined) break;
        if (current?.kind === 'way') current.way.tags[a.k] = a.v ?? '';
        else if (current?.kind === 'node') (current.node.tags ??= {})[a.k] = a.v ?? '';
        break;
    }
  }
  if (!sawRoot) throw new OsmError('Not an OSM XML file (no <osm> element)');
  if (!/<\/osm\s*>\s*$/.test(text) && !/<osm[^>]*\/>\s*$/.test(text)) {
    throw new OsmError('Malformed OSM XML: file is truncated (missing closing </osm> tag)');
  }
  return data;
}

/** Parse Overpass API JSON output (`[out:json]`). */
export function parseOverpassJson(text: string): OsmData {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new OsmError('Not valid JSON');
  }
  const elements = (json as { elements?: unknown }).elements;
  if (!Array.isArray(elements)) throw new OsmError('Not Overpass JSON (no "elements" array)');
  const data: OsmData = { nodes: new Map(), ways: [] };
  for (const el of elements as Record<string, unknown>[]) {
    const tags = (el.tags && typeof el.tags === 'object' ? { ...(el.tags as OsmTags) } : undefined) as OsmTags | undefined;
    if (el.type === 'node' && typeof el.id === 'number' && typeof el.lat === 'number' && typeof el.lon === 'number') {
      data.nodes.set(el.id, { id: el.id, lat: el.lat, lon: el.lon, tags });
    } else if (el.type === 'way' && typeof el.id === 'number' && Array.isArray(el.nodes)) {
      const way: OsmWay = { id: el.id, nodeIds: (el.nodes as unknown[]).filter((n): n is number => typeof n === 'number'), tags: tags ?? {} };
      // `out geom` puts coordinates on the way; synthesise nodes if the node elements are missing.
      if (Array.isArray(el.geometry) && el.geometry.length === way.nodeIds.length) {
        (el.geometry as { lat: number; lon: number }[]).forEach((g, i) => {
          if (!data.nodes.has(way.nodeIds[i])) data.nodes.set(way.nodeIds[i], { id: way.nodeIds[i], lat: g.lat, lon: g.lon });
        });
      }
      data.ways.push(way);
    }
  }
  return data;
}

/** Parse either format, sniffing the content. */
export function parseOsm(text: string): OsmData {
  const t = text.trimStart();
  if (t.startsWith('{')) return parseOverpassJson(text);
  if (t.startsWith('<')) return parseOsmXml(text);
  throw new OsmError('Unrecognised file: expected OSM XML or Overpass JSON');
}

// ---------------------------------------------------------------------------------------------
// Tags -> road types
// ---------------------------------------------------------------------------------------------

/** highway=* values imported as roads. Paths, footways, cycleways, steps etc. are skipped. */
export const DRIVABLE_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service',
  'living_street', 'road', 'busway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);

export const isDrivable = (tags: OsmTags) => DRIVABLE_HIGHWAYS.has(tags.highway ?? '');

/** 1 = forward, -1 = reverse (oneway=-1), 0 = two-way. */
export function onewayDirection(tags: OsmTags): 1 | -1 | 0 {
  const v = (tags.oneway ?? '').toLowerCase();
  if (v === '-1' || v === 'reverse') return -1;
  if (v === 'yes' || v === 'true' || v === '1') return 1;
  if (v === 'no' || v === 'false' || v === '0' || v === 'reversible' || v === 'alternating') return 0;
  // Implied one-ways.
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link' || tags.junction === 'roundabout') return 1;
  return 0;
}

const lanesOf = (tags: OsmTags) => {
  const n = parseInt(tags.lanes ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Pick the closest configured road type for an OSM way. */
export function roadTypeForTags(tags: OsmTags): string {
  const lanes = lanesOf(tags);
  const hw = (tags.highway ?? '').replace(/_link$/, '');
  if (onewayDirection(tags) !== 0) {
    return (hw === 'motorway' || hw === 'trunk' || (lanes ?? 0) >= 3) && hasRoadType('highway') ? 'highway' : 'one-way';
  }
  if (hw === 'service' && tags.service === 'alley' && hasRoadType('alley')) return 'alley';
  if ((lanes ?? 0) >= 4 || (lanes === undefined && (hw === 'motorway' || hw === 'trunk' || hw === 'primary'))) return 'four-lane';
  return 'two-lane';
}

/** Tags describing a road type, used when the user changes a road's type or draws a new road. */
export function tagsForRoadType(typeId: string): OsmTags {
  const t = getRoadType(typeId);
  const highway: Record<string, string> = { 'two-lane': 'residential', rural: 'unclassified', alley: 'service', 'four-lane': 'primary', 'one-way': 'residential', highway: 'motorway' };
  const tags: OsmTags = {
    highway: highway[typeId] ?? (t.lanes >= 4 ? 'primary' : 'residential'),
    lanes: String(t.lanes),
    maxspeed: String(t.speedLimit),
  };
  if (t.direction === 'one-way') tags.oneway = 'yes';
  return tags;
}

// ---------------------------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------------------------

const R = 6378137;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function makeProjection(origin: { lat: number; lon: number }) {
  const k = Math.cos(rad(origin.lat));
  return {
    toXY: (lat: number, lon: number): Vec2 => ({ x: R * rad(lon - origin.lon) * k, y: -R * rad(lat - origin.lat) }),
    toLatLon: (p: Vec2) => ({ lat: origin.lat + deg(-p.y / R), lon: origin.lon + deg(p.x / (R * k)) }),
  };
}

// ---------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------

export interface OsmImport {
  baseline: OsmBaseline;
  network: RoadNetwork;
  stats: { roads: number; skippedWays: number; segments: number };
}

/** Parse OSM text and build both the untouched baseline and an editable network. */
export function importOsm(text: string, source = 'OpenStreetMap data'): OsmImport {
  const data = parseOsm(text);
  const roads: OsmWay[] = [];
  let skipped = 0;
  for (const w of data.ways) {
    const ok = isDrivable(w.tags) && w.nodeIds.length >= 2 && w.nodeIds.every((id) => data.nodes.has(id));
    if (ok) roads.push({ id: w.id, nodeIds: [...w.nodeIds], tags: { ...w.tags }, ...(w.version !== undefined ? { version: w.version } : {}) });
    else skipped++;
  }
  if (roads.length === 0) {
    const broken = data.ways.filter((w) => isDrivable(w.tags) && !w.nodeIds.every((id) => data.nodes.has(id))).length;
    if (broken > 0) throw new OsmError(`Found ${broken} road way(s) but their nodes are missing from the file (incomplete export?)`);
    throw new OsmError('No drivable roads (highway=*) found in this file');
  }
  const used = new Set(roads.flatMap((w) => w.nodeIds));
  const nodes = [...used].map((id) => ({ ...data.nodes.get(id)! }));
  let origin: { lat: number; lon: number };
  if (data.bounds) origin = { lat: (data.bounds.minlat + data.bounds.maxlat) / 2, lon: (data.bounds.minlon + data.bounds.maxlon) / 2 };
  else {
    const lats = nodes.map((n) => n.lat);
    const lons = nodes.map((n) => n.lon);
    origin = { lat: (Math.min(...lats) + Math.max(...lats)) / 2, lon: (Math.min(...lons) + Math.max(...lons)) / 2 };
  }
  const baseline: OsmBaseline = { source, origin, nodes, ways: roads };
  const network = networkFromBaseline(baseline);
  return { baseline, network, stats: { roads: roads.length, skippedWays: skipped, segments: network.edges.size } };
}

/** Build a fresh, editable network from the baseline (also used for "Reset to OSM"). */
export function networkFromBaseline(b: OsmBaseline): RoadNetwork {
  const net = new Network();
  const proj = makeProjection(b.origin);
  const byOsm = new Map<number, NodeId>();
  for (const n of b.nodes) {
    const node = net.addNode(proj.toXY(n.lat, n.lon));
    node.osmId = n.id;
    node.uid = `osm-n${n.id}`; // stable: separate imports of the same data can be merged
    byOsm.set(n.id, node.id);
  }
  for (const w of b.ways) {
    const typeId = roadTypeForTags(w.tags);
    const ids = onewayDirection(w.tags) === -1 ? [...w.nodeIds].reverse() : w.nodeIds;
    const name = w.tags.name || undefined;
    for (let i = 0; i + 1 < ids.length; i++) {
      const a = byOsm.get(ids[i]);
      const c = byOsm.get(ids[i + 1]);
      if (!a || !c || a === c) continue;
      if (dist(net.getNode(a).pos, net.getNode(c).pos) < 1e-6) continue;
      // Ways that overlap on the same segment would otherwise stack two edges.
      if (net.edgesBetween(a, c).length > 0) continue;
      const e = net.addEdge(a, c, typeId);
      e.uid = `osm-w${w.id}-${i}`;
      if (name) e.name = name;
      e.osm = { wayId: w.id, importedTypeId: typeId, ...(name ? { importedName: name } : {}) };
    }
  }
  // Drop nodes that ended up with no edges (degenerate ways).
  for (const n of [...net.nodes.values()]) if (net.degree(n.id) === 0) net.removeNode(n.id);
  return net;
}

// ---------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------

export interface OsmChangeSummary {
  nodes: { created: number; modified: number; deleted: number };
  ways: { created: number; modified: number; deleted: number };
}

export const hasChanges = (s: OsmChangeSummary) =>
  s.nodes.created + s.nodes.modified + s.nodes.deleted + s.ways.created + s.ways.modified + s.ways.deleted > 0;

interface OutNode {
  id: number;
  lat: number;
  lon: number;
  action?: 'create' | 'modify';
  version?: number;
  tags?: OsmTags;
}

interface OutWay {
  id: number;
  nodeIds: number[];
  tags: OsmTags;
  action?: 'create' | 'modify';
  version?: number;
}

const sameTags = (a: OsmTags, b: OsmTags) => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

const sameList = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

const MOVE_EPS = 0.01; // metres: a node moved less than this counts as unchanged

/**
 * Build an OSM XML document of the current network. Elements from the baseline keep their ids;
 * changed ones carry action="modify", new ones negative ids and action="create", and baseline
 * roads or nodes that were removed are listed with action="delete" (JOSM's .osm editing format).
 * Without a baseline everything is exported as new data around lat/lon 0,0.
 */
export function exportOsm(net: RoadNetwork, baseline?: OsmBaseline): { xml: string; summary: OsmChangeSummary } {
  const origin = baseline?.origin ?? { lat: 0, lon: 0 };
  const proj = makeProjection(origin);
  const baseNodes = new Map((baseline?.nodes ?? []).map((n) => [n.id, n]));
  const baseWays = new Map((baseline?.ways ?? []).map((w) => [w.id, w]));
  let nextNeg = -1;
  const summary: OsmChangeSummary = { nodes: { created: 0, modified: 0, deleted: 0 }, ways: { created: 0, modified: 0, deleted: 0 } };

  // --- nodes ---
  const outNodes = new Map<number, OutNode>();
  const osmIdOf = new Map<NodeId, number>();
  const usedNodes = new Set<NodeId>();
  for (const e of net.edges.values()) usedNodes.add(e.start).add(e.end);
  for (const nodeId of usedNodes) {
    const n = net.getNode(nodeId);
    const ll = proj.toLatLon(n.pos);
    const base = n.osmId !== undefined ? baseNodes.get(n.osmId) : undefined;
    if (base) {
      const moved = dist(proj.toXY(base.lat, base.lon), n.pos) > MOVE_EPS;
      osmIdOf.set(nodeId, base.id);
      outNodes.set(base.id, moved
        ? { id: base.id, lat: ll.lat, lon: ll.lon, action: 'modify', version: base.version, tags: base.tags }
        : { id: base.id, lat: base.lat, lon: base.lon, version: base.version, tags: base.tags });
    } else {
      const id = nextNeg--;
      osmIdOf.set(nodeId, id);
      outNodes.set(id, { id, lat: ll.lat, lon: ll.lon, action: 'create' });
    }
  }

  // --- ways: chain edges that share an origin way and the same attributes ---
  const groups = new Map<string, RoadEdge[]>();
  for (const e of net.edges.values()) {
    const wayId = e.osm && baseWays.has(e.osm.wayId) ? e.osm.wayId : 'new';
    const key = `${wayId}|${e.typeId}|${e.name ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(e);
  }
  const outWays: OutWay[] = [];
  const claimed = new Set<number>();
  // Process baseline groups in a stable order so the same way keeps its id across exports.
  const ordered = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, edges] of ordered) {
    const sample0 = edges[0];
    const base = key.startsWith('new|') ? undefined : baseWays.get(sample0.osm!.wayId);
    const typeId = sample0.typeId;
    const name = sample0.name;
    let tags: OsmTags;
    if (base) {
      tags = { ...base.tags };
      if (typeId !== sample0.osm!.importedTypeId) {
        const t = tagsForRoadType(typeId);
        tags.lanes = t.lanes;
        tags.maxspeed = t.maxspeed;
        if (t.oneway) tags.oneway = 'yes';
        else delete tags.oneway;
        if (getRoadType(typeId).direction === 'two-way' && tags.highway === 'motorway') tags.highway = 'trunk';
      }
      if ((name ?? '') !== (sample0.osm!.importedName ?? '')) {
        if (name) tags.name = name;
        else delete tags.name;
      }
    } else {
      tags = tagsForRoadType(typeId);
      if (name) tags.name = name;
    }
    const oneWay = getRoadType(typeId).direction === 'one-way';
    for (const chain of chainEdges(edges, oneWay)) {
      const ids = chainToOsmIds(net, chain, osmIdOf, outNodes, proj, () => nextNeg--);
      // OSM stores oneway=-1 roads against their direction of travel.
      if (tags.oneway === '-1') ids.reverse();
      if (base && !claimed.has(base.id)) {
        claimed.add(base.id);
        const changed = !sameList(ids, base.nodeIds) || !sameTags(tags, base.tags);
        outWays.push({ id: base.id, nodeIds: ids, tags, version: base.version, ...(changed ? { action: 'modify' as const } : {}) });
        if (changed) summary.ways.modified++;
      } else {
        const t = { ...tags };
        if (t.oneway === '-1') {
          // A brand new piece split from a oneway=-1 way: store it forwards.
          ids.reverse();
          t.oneway = 'yes';
        }
        outWays.push({ id: nextNeg--, nodeIds: ids, tags: t, action: 'create' });
        summary.ways.created++;
      }
    }
  }

  for (const n of outNodes.values()) {
    if (n.action === 'create') summary.nodes.created++;
    else if (n.action === 'modify') summary.nodes.modified++;
  }
  const deletedWays = [...baseWays.values()].filter((w) => !claimed.has(w.id));
  const deletedNodes = [...baseNodes.values()].filter((n) => !outNodes.has(n.id));
  summary.ways.deleted = deletedWays.length;
  summary.nodes.deleted = deletedNodes.length;

  // --- XML ---
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<osm version="0.6" generator="Roader" upload="false">'];
  if (baseline) {
    const lats = [...outNodes.values()].map((n) => n.lat);
    const lons = [...outNodes.values()].map((n) => n.lon);
    if (lats.length) {
      lines.push(`  <bounds minlat="${fmt(Math.min(...lats))}" minlon="${fmt(Math.min(...lons))}" maxlat="${fmt(Math.max(...lats))}" maxlon="${fmt(Math.max(...lons))}"/>`);
    }
  }
  const attrList = (o: { id: number; action?: string; version?: number }) =>
    `id="${o.id}"${o.action ? ` action="${o.action}"` : ''}${o.version !== undefined ? ` version="${o.version}"` : ''} visible="true"`;
  const tagLines = (tags: OsmTags | undefined, indent: string) =>
    Object.entries(tags ?? {}).map(([k, v]) => `${indent}<tag k="${escapeXml(k)}" v="${escapeXml(v)}"/>`);
  for (const n of [...outNodes.values()].sort((a, b) => b.id - a.id)) {
    const t = tagLines(n.tags, '    ');
    const open = `  <node ${attrList(n)} lat="${fmt(n.lat)}" lon="${fmt(n.lon)}"`;
    lines.push(...(t.length ? [`${open}>`, ...t, '  </node>'] : [`${open}/>`]));
  }
  for (const n of deletedNodes) lines.push(`  <node id="${n.id}" action="delete"${n.version !== undefined ? ` version="${n.version}"` : ''} visible="true" lat="${fmt(n.lat)}" lon="${fmt(n.lon)}"/>`);
  for (const w of outWays.sort((a, b) => b.id - a.id)) {
    lines.push(`  <way ${attrList(w)}>`);
    for (const id of w.nodeIds) lines.push(`    <nd ref="${id}"/>`);
    lines.push(...tagLines(w.tags, '    '), '  </way>');
  }
  for (const w of deletedWays) {
    lines.push(`  <way id="${w.id}" action="delete"${w.version !== undefined ? ` version="${w.version}"` : ''} visible="true">`);
    for (const id of w.nodeIds) lines.push(`    <nd ref="${id}"/>`);
    lines.push(...tagLines(w.tags, '    '), '  </way>');
  }
  lines.push('</osm>', '');
  return { xml: lines.join('\n'), summary };
}

const fmt = (v: number) => v.toFixed(7).replace(/0+$/, '').replace(/\.$/, '');

/** Split a group of edges into simple chains (ways). One-way chains follow the travel direction. */
function chainEdges(edges: RoadEdge[], oneWay: boolean): { edge: RoadEdge; forward: boolean }[][] {
  const ids = new Set(edges.map((e) => e.id));
  const at = new Map<NodeId, RoadEdge[]>();
  for (const e of edges) {
    for (const n of [e.start, e.end]) {
      if (!at.has(n)) at.set(n, []);
      at.get(n)!.push(e);
    }
  }
  const used = new Set<EdgeId>();
  const chains: { edge: RoadEdge; forward: boolean }[][] = [];
  const walk = (startNode: NodeId) => {
    for (const first of at.get(startNode) ?? []) {
      if (used.has(first.id)) continue;
      const chain: { edge: RoadEdge; forward: boolean }[] = [];
      let node = startNode;
      let e: RoadEdge | undefined = first;
      while (e && !used.has(e.id)) {
        used.add(e.id);
        const forward = e.start === node;
        chain.push({ edge: e, forward });
        node = forward ? e.end : e.start;
        const next: RoadEdge[] = (at.get(node) ?? []).filter((x) => !used.has(x.id) && ids.has(x.id));
        // Continue only through simple pass-through points of this group.
        e = (at.get(node)?.length ?? 0) === 2 && next.length === 1 ? next[0] : undefined;
      }
      chains.push(chain);
    }
  };
  // Start at chain ends (dead ends / junctions); then whatever is left is a loop.
  const ends = [...at.keys()].filter((n) => at.get(n)!.length !== 2);
  for (const n of ends) walk(n);
  for (const e of edges) if (!used.has(e.id)) walk(e.start);
  // Orient one-way chains with their traffic.
  return chains.map((c) => {
    if (!oneWay) return c;
    const back = c.filter((x) => !x.forward).length;
    return back * 2 > c.length ? [...c].reverse().map((x) => ({ edge: x.edge, forward: !x.forward })) : c;
  });
}

/** Node id list for a chain; curved edges are approximated with extra (new) nodes. */
function chainToOsmIds(
  net: RoadNetwork,
  chain: { edge: RoadEdge; forward: boolean }[],
  osmIdOf: Map<NodeId, number>,
  outNodes: Map<number, OutNode>,
  proj: ReturnType<typeof makeProjection>,
  newId: () => number,
): number[] {
  const ids: number[] = [];
  for (const { edge, forward } of chain) {
    const from = forward ? edge.start : edge.end;
    const to = forward ? edge.end : edge.start;
    if (ids.length === 0) ids.push(osmIdOf.get(from)!);
    if (edge.geometry.kind === 'curve') {
      const q = net.curveOf(edge);
      const pts = sample(q, Math.max(2, Math.min(32, Math.ceil(segmentsFor(q, 5)))));
      const inner = pts.slice(1, -1);
      if (!forward) inner.reverse();
      for (const p of inner) {
        const ll = proj.toLatLon(p);
        const id = newId();
        outNodes.set(id, { id, lat: ll.lat, lon: ll.lon, action: 'create' });
        ids.push(id);
      }
    }
    ids.push(osmIdOf.get(to)!);
  }
  return ids;
}

/** Light validation for a baseline loaded from a saved plan. */
export function isOsmBaseline(v: unknown): v is OsmBaseline {
  if (!v || typeof v !== 'object') return false;
  const b = v as OsmBaseline;
  return (
    typeof b.source === 'string' &&
    !!b.origin &&
    Number.isFinite(b.origin.lat) &&
    Number.isFinite(b.origin.lon) &&
    Array.isArray(b.nodes) &&
    b.nodes.every((n) => Number.isFinite(n?.id) && Number.isFinite(n?.lat) && Number.isFinite(n?.lon)) &&
    Array.isArray(b.ways) &&
    b.ways.every((w) => Number.isFinite(w?.id) && Array.isArray(w?.nodeIds) && w.tags && typeof w.tags === 'object')
  );
}
