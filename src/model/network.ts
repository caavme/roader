/**
 * Road network graph: nodes (points) and edges (road segments between two nodes).
 * Each edge stores its road type and geometry. Pure data + algorithms, no rendering.
 */
import { getRoadType, hasRoadType } from '../config/roadTypes';
import { Quad, closestPoint, isStraight, split, straightQuad, tangentAt } from './curve';
import type { OsmEdgeRef } from './osm';
import { Vec2, angleBetween, approxEq, cross, normalize, scale, sub } from './vec';
import { DEFAULT_WATERWAY_WIDTH, WaterFeature, WaterKind, cloneWater, waterContains } from './water';
import { TerrainJSON, TerrainLayer } from './terrain';
import { District, ZoneId, cloneDistrict, districtContains } from './districts';
import { TOWN_COLORS, Town, cloneTown, townContains } from './towns';

export type NodeId = string;
export type EdgeId = string;

/**
 * Sync metadata, used to merge two copies of a map (see merge.ts).
 * `uid` is a stable identity that survives save/open and is shared by every copy of the map.
 * `version` is a hash of the content as of the last stamp(); `history` lists earlier versions
 * (oldest first, capped), so a merge can tell which copy changed the object.
 */
export interface Versioned {
  uid: string;
  version?: string;
  history?: string[];
}

/** A deleted road: its last version and history, so a deletion can be merged like an edit. */
export interface Tombstone {
  version: string;
  history: string[];
}

export const HISTORY_LIMIT = 32;

/** Random stable id (12 base-36 chars). */
export function newUid(): string {
  const bytes = new Uint8Array(9);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => (b % 36).toString(36)).join('') + Date.now().toString(36).slice(-3);
}

/** Short, stable content hash (cyrb53, base 36). */
export function contentHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const mm = (v: number) => Math.round(v * 1000) / 1000;

/** Move to a new version, remembering the old one. */
export function bumpVersion(obj: { version?: string; history?: string[] }, version: string): void {
  if (obj.version === version) return;
  if (obj.version) obj.history = [...(obj.history ?? []).filter((v) => v !== obj.version), obj.version].slice(-HISTORY_LIMIT);
  obj.version = version;
}

export interface RoadNode extends Versioned {
  id: NodeId;
  pos: Vec2;
  /** OSM node id, for nodes imported from OpenStreetMap. */
  osmId?: number;
}

/** Straight edges have no control point; curved edges are quadratic Béziers. */
export type EdgeGeometry = { kind: 'straight' } | { kind: 'curve'; control: Vec2 };

export interface RoadEdge extends Versioned {
  id: EdgeId;
  start: NodeId;
  end: NodeId;
  typeId: string;
  geometry: EdgeGeometry;
  /** Set on a parallel road: the edge it mirrors. Used to re-offset it when the gap changes. */
  parallelOf?: EdgeId;
  /** Street name (imported from OSM or typed by the user). */
  name?: string;
  /** Set on roads imported from OpenStreetMap: which way they came from. */
  osm?: OsmEdgeRef;
  /** Part of a cul-de-sac's turnaround ring (see culdesac.ts). */
  turnaround?: true;
  /** A bridge: raised over water or other roads, with no junctions along its span (see bridge.ts). */
  bridge?: true;
}

export interface NetworkJSON {
  version: 1;
  nextId: number;
  nodes: RoadNode[];
  edges: RoadEdge[];
  /** Tombstones of deleted roads, by uid. */
  deleted?: Record<string, Tombstone>;
  /** Lakes and waterways (see water.ts). */
  water?: WaterFeature[];
  /** Painted terrain cells (see terrain.ts). */
  terrain?: TerrainJSON;
  /** Zoning districts (see districts.ts). */
  districts?: District[];
  /** Town territories (see towns.ts). */
  towns?: Town[];
}

/** Attributes that travel with a road when it is split or healed. */
function roadAttrs(e: RoadEdge): Pick<RoadEdge, 'name' | 'osm' | 'turnaround' | 'bridge'> {
  const out: Pick<RoadEdge, 'name' | 'osm' | 'turnaround' | 'bridge'> = {};
  if (e.name !== undefined) out.name = e.name;
  if (e.osm) out.osm = { ...e.osm };
  if (e.turnaround) out.turnaround = true;
  if (e.bridge) out.bridge = true;
  return out;
}

export class RoadNetwork {
  readonly nodes = new Map<NodeId, RoadNode>();
  readonly edges = new Map<EdgeId, RoadEdge>();
  /** Tombstones of deleted roads, by uid. */
  readonly deleted = new Map<string, Tombstone>();
  /** Lakes and waterways, drawn under the roads. */
  readonly water = new Map<string, WaterFeature>();
  /** Terrain painted on the grid (trees, farm land...), drawn under water and roads. */
  terrain = new TerrainLayer();
  /** Zoning districts; lots along the roads are derived from them (see districts.ts). */
  readonly districts = new Map<string, District>();
  /** Town territories, each a bordered region of the map (see towns.ts). */
  readonly towns = new Map<string, Town>();
  private adjacency = new Map<NodeId, Set<EdgeId>>();
  private nextId = 1;

  // ----- nodes ----------------------------------------------------------------

  addNode(pos: Vec2): RoadNode {
    return this.insertNode({ uid: newUid(), pos });
  }

  /** Add a node with given sync metadata (used when merging maps). */
  insertNode(data: Omit<RoadNode, 'id'>): RoadNode {
    const node: RoadNode = { ...cloneNode({ ...data, id: `n${this.nextId++}` }) };
    this.nodes.set(node.id, node);
    this.adjacency.set(node.id, new Set());
    return node;
  }

  getNode(id: NodeId): RoadNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`No node ${id}`);
    return n;
  }

  /** Edges touching a node. */
  edgesAt(id: NodeId): RoadEdge[] {
    return [...(this.adjacency.get(id) ?? [])].map((e) => this.getEdge(e));
  }

  degree(id: NodeId): number {
    return this.adjacency.get(id)?.size ?? 0;
  }

  removeNode(id: NodeId): void {
    for (const e of this.edgesAt(id)) this.removeEdge(e.id, { pruneNodes: false });
    this.nodes.delete(id);
    this.adjacency.delete(id);
  }

  // ----- edges ----------------------------------------------------------------

  addEdge(start: NodeId, end: NodeId, typeId: string, geometry: EdgeGeometry = { kind: 'straight' }): RoadEdge {
    if (start === end) throw new Error('An edge cannot start and end at the same node');
    this.getNode(start);
    this.getNode(end);
    if (!hasRoadType(typeId)) throw new Error(`Unknown road type "${typeId}"`);
    return this.insertEdge({ uid: newUid(), start, end, typeId, geometry });
  }

  /** Add an edge with given attributes and sync metadata; `id` defaults to a fresh one. */
  insertEdge(data: Omit<RoadEdge, 'id'>, id: EdgeId = `e${this.nextId++}`): RoadEdge {
    if (data.start === data.end) throw new Error('An edge cannot start and end at the same node');
    this.getNode(data.start);
    this.getNode(data.end);
    if (!hasRoadType(data.typeId)) throw new Error(`Unknown road type "${data.typeId}"`);
    const edge = cloneEdge({ ...data, id });
    this.edges.set(id, edge);
    this.adjacency.get(edge.start)!.add(id);
    this.adjacency.get(edge.end)!.add(id);
    this.deleted.delete(edge.uid);
    return edge;
  }

  getEdge(id: EdgeId): RoadEdge {
    const e = this.edges.get(id);
    if (!e) throw new Error(`No edge ${id}`);
    return e;
  }

  /**
   * Remove an edge. By default nodes left with no edges are deleted, and a node left joining
   * exactly two collinear straight edges of the same type is healed back into one edge.
   */
  removeEdge(id: EdgeId, opts: { pruneNodes?: boolean; tombstone?: boolean } = {}): void {
    const edge = this.edges.get(id);
    if (!edge) return;
    if (opts.tombstone !== false) {
      // A deletion is a new version of the road, descending from its current content.
      const v = this.edgeVersion(edge);
      const history = [...(edge.history ?? []), ...(edge.version && edge.version !== v ? [edge.version] : []), v];
      this.deleted.set(edge.uid, { version: `del:${v}`, history: history.slice(-HISTORY_LIMIT) });
    }
    this.edges.delete(id);
    this.adjacency.get(edge.start)?.delete(id);
    this.adjacency.get(edge.end)?.delete(id);
    if (opts.pruneNodes === false) return;
    for (const n of [edge.start, edge.end]) {
      if (!this.nodes.has(n)) continue;
      if (this.degree(n) === 0) {
        this.nodes.delete(n);
        this.adjacency.delete(n);
      } else {
        this.healNode(n);
      }
    }
  }

  setEdgeType(id: EdgeId, typeId: string): void {
    if (!hasRoadType(typeId)) throw new Error(`Unknown road type "${typeId}"`);
    this.getEdge(id).typeId = typeId;
  }

  /** Swap an edge's direction (meaningful for one-way roads). Geometry is unchanged. */
  reverseEdge(id: EdgeId): void {
    const e = this.getEdge(id);
    [e.start, e.end] = [e.end, e.start];
  }

  setEdgeName(id: EdgeId, name: string): void {
    const e = this.getEdge(id);
    const v = name.trim();
    if (v) e.name = v;
    else delete e.name;
  }

  /** Move a node; every road attached to it follows (curve control points stay put). */
  moveNode(id: NodeId, pos: Vec2): void {
    this.getNode(id).pos = { x: pos.x, y: pos.y };
  }

  setEdgeGeometry(id: EdgeId, geometry: EdgeGeometry): void {
    this.getEdge(id).geometry = cloneGeometry(geometry);
  }

  /** The edge's centreline as a quadratic Bézier from its start node to its end node. */
  curveOf(edge: RoadEdge | EdgeId): Quad {
    const e = typeof edge === 'string' ? this.getEdge(edge) : edge;
    const p0 = this.getNode(e.start).pos;
    const p2 = this.getNode(e.end).pos;
    return e.geometry.kind === 'curve' ? { p0, p1: e.geometry.control, p2 } : straightQuad(p0, p2);
  }

  /** Unit direction pointing away from `nodeId` along the edge. */
  outgoingDirection(edge: RoadEdge, nodeId: NodeId): Vec2 {
    const q = this.curveOf(edge);
    return edge.start === nodeId ? tangentAt(q, 0) : scale(tangentAt(q, 1), -1);
  }

  widthOf(edge: RoadEdge): number {
    return getRoadType(edge.typeId).width;
  }

  /**
   * Split an edge at parameter t, inserting a node. Both halves keep the original type and
   * direction. Returns the new node and the two edges (first is start..node).
   */
  splitEdge(id: EdgeId, t: number): { node: RoadNode; first: RoadEdge; second: RoadEdge } {
    const edge = this.getEdge(id);
    const q = this.curveOf(edge);
    const [a, b] = split(q, t);
    const node = this.addNode(a.p2);
    const geomA: EdgeGeometry = edge.geometry.kind === 'curve' ? { kind: 'curve', control: a.p1 } : { kind: 'straight' };
    const geomB: EdgeGeometry = edge.geometry.kind === 'curve' ? { kind: 'curve', control: b.p1 } : { kind: 'straight' };
    const { start, end, typeId } = edge;
    const attrs = roadAttrs(edge);
    this.removeEdge(id, { pruneNodes: false });
    const first = Object.assign(this.addEdge(start, node.id, typeId, geomA), roadAttrs(attrs as RoadEdge));
    const second = Object.assign(this.addEdge(node.id, end, typeId, geomB), roadAttrs(attrs as RoadEdge));
    return { node, first, second };
  }

  /**
   * If a node joins exactly two straight, collinear, same-type, consistently-directed edges,
   * merge them into one. Keeps the graph tidy after an intersecting road is deleted.
   */
  healNode(id: NodeId): boolean {
    if (this.degree(id) !== 2) return false;
    // Imported OSM nodes are real map objects; never merge them away.
    if (this.getNode(id).osmId !== undefined) return false;
    const [e1, e2] = this.edgesAt(id);
    if (e1.bridge || e2.bridge) return false;
    if (e1.typeId !== e2.typeId || e1.name !== e2.name || e1.osm?.wayId !== e2.osm?.wayId) return false;
    if (e1.geometry.kind !== 'straight' || e2.geometry.kind !== 'straight') return false;
    // Must flow through the node: one edge ends here and the other starts here.
    let into: RoadEdge, outOf: RoadEdge;
    if (e1.end === id && e2.start === id) [into, outOf] = [e1, e2];
    else if (e2.end === id && e1.start === id) [into, outOf] = [e2, e1];
    else return false;
    if (into.start === outOf.end) return false;
    const a = this.getNode(into.start).pos;
    const m = this.getNode(id).pos;
    const b = this.getNode(outOf.end).pos;
    const d1 = normalize(sub(m, a));
    const d2 = normalize(sub(b, m));
    if (Math.abs(cross(d1, d2)) > 1e-6 || angleBetween(d1, d2) > 1e-3) return false;
    const { typeId } = into;
    const attrs = roadAttrs(into);
    const start = into.start;
    const end = outOf.end;
    this.removeEdge(into.id, { pruneNodes: false });
    this.removeEdge(outOf.id, { pruneNodes: false });
    this.nodes.delete(id);
    this.adjacency.delete(id);
    Object.assign(this.addEdge(start, end, typeId, { kind: 'straight' }), attrs);
    return true;
  }

  // ----- queries ----------------------------------------------------------------

  findNodeAt(pos: Vec2, eps = 1e-6): RoadNode | undefined {
    for (const n of this.nodes.values()) if (approxEq(n.pos, pos, eps)) return n;
    return undefined;
  }

  /** Nearest edge to a point within maxDistance (measured to the centreline). */
  nearestEdge(p: Vec2, maxDistance = Infinity): { edge: RoadEdge; t: number; point: Vec2; distance: number } | undefined {
    let best: { edge: RoadEdge; t: number; point: Vec2; distance: number } | undefined;
    for (const edge of this.edges.values()) {
      const c = closestPoint(this.curveOf(edge), p);
      if (c.distance <= maxDistance && (!best || c.distance < best.distance)) best = { edge, ...c };
    }
    return best;
  }

  /** Is the edge between these nodes (either direction)? */
  edgesBetween(a: NodeId, b: NodeId): RoadEdge[] {
    return this.edgesAt(a).filter((e) => (e.start === a && e.end === b) || (e.start === b && e.end === a));
  }

  /** Groups of node ids that are connected by roads. */
  connectedComponents(): NodeId[][] {
    const parent = new Map<NodeId, NodeId>();
    const find = (x: NodeId): NodeId => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      let c = x;
      while (parent.get(c) !== r) {
        const next = parent.get(c)!;
        parent.set(c, r);
        c = next;
      }
      return r;
    };
    for (const id of this.nodes.keys()) parent.set(id, id);
    for (const e of this.edges.values()) {
      const ra = find(e.start);
      const rb = find(e.end);
      if (ra !== rb) parent.set(ra, rb);
    }
    const groups = new Map<NodeId, NodeId[]>();
    for (const id of this.nodes.keys()) {
      const r = find(id);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r)!.push(id);
    }
    return [...groups.values()];
  }

  areConnected(a: NodeId, b: NodeId): boolean {
    return this.connectedComponents().some((g) => g.includes(a) && g.includes(b));
  }

  isEdgeStraight(edge: RoadEdge): boolean {
    return edge.geometry.kind === 'straight' || isStraight(this.curveOf(edge));
  }

  // ----- sync versions ----------------------------------------------------------

  /** Content hash of a road: endpoints (by node uid), type, shape, name and links. Not node positions. */
  edgeVersion(e: RoadEdge): string {
    const g = e.geometry.kind === 'curve' ? [mm(e.geometry.control.x), mm(e.geometry.control.y)] : 0;
    const par = e.parallelOf ? this.edges.get(e.parallelOf)?.uid : undefined;
    return contentHash(
      JSON.stringify([this.nodes.get(e.start)?.uid, this.nodes.get(e.end)?.uid, e.typeId, g, e.name ?? '', par ?? '', e.osm ?? 0, e.turnaround ? 1 : 0, e.bridge ? 1 : 0]),
    );
  }

  nodeVersion(n: RoadNode): string {
    return contentHash(JSON.stringify([mm(n.pos.x), mm(n.pos.y), n.osmId ?? 0]));
  }

  /** Record the current content of every node and road as its version (call before save/merge). */
  stamp(): void {
    for (const n of this.nodes.values()) bumpVersion(n, this.nodeVersion(n));
    for (const e of this.edges.values()) bumpVersion(e, this.edgeVersion(e));
  }

  findEdgeByUid(uid: string): RoadEdge | undefined {
    for (const e of this.edges.values()) if (e.uid === uid) return e;
    return undefined;
  }

  // ----- serialisation --------------------------------------------------------

  // ----- water ------------------------------------------------------------------

  addWater(kind: WaterKind, points: Vec2[], width = DEFAULT_WATERWAY_WIDTH): WaterFeature {
    return this.insertWater({ uid: newUid(), kind, points, ...(kind === 'waterway' ? { width } : {}) });
  }

  /** Add a water feature with a given uid (used when merging maps). */
  insertWater(data: Omit<WaterFeature, 'id'>): WaterFeature {
    const f = cloneWater({ ...data, id: `w${this.nextId++}` });
    this.water.set(f.id, f);
    return f;
  }

  removeWater(id: string): void {
    this.water.delete(id);
  }

  // ----- districts --------------------------------------------------------------

  addDistrict(zone: ZoneId, points: Vec2[]): District {
    return this.insertDistrict({ uid: newUid(), zone, points });
  }

  /** Add a district with a given uid (used when merging maps). */
  insertDistrict(data: Omit<District, 'id'>): District {
    const d = cloneDistrict({ ...data, id: `d${this.nextId++}` });
    this.districts.set(d.id, d);
    return d;
  }

  removeDistrict(id: string): void {
    this.districts.delete(id);
  }

  setDistrictZone(id: string, zone: ZoneId): void {
    const d = this.districts.get(id);
    if (d) d.zone = zone;
  }

  /** Topmost district at a point (last drawn wins). */
  districtAt(p: Vec2, tolerance = 0): District | undefined {
    return [...this.districts.values()].reverse().find((d) => districtContains(d, p, tolerance));
  }

  // ----- towns ---------------------------------------------------------------------

  /** Add a town; a missing name is "Town N" and a missing colour is the next in the palette. */
  addTown(points: Vec2[], name?: string, color?: string): Town {
    const n = this.towns.size;
    return this.insertTown({ uid: newUid(), name: name?.trim() || `Town ${n + 1}`, color: color ?? TOWN_COLORS[n % TOWN_COLORS.length], points });
  }

  insertTown(data: Omit<Town, 'id'>): Town {
    const t = cloneTown({ ...data, id: `t${this.nextId++}` });
    this.towns.set(t.id, t);
    return t;
  }

  removeTown(id: string): void {
    this.towns.delete(id);
  }

  renameTown(id: string, name: string): void {
    const t = this.towns.get(id);
    if (t && name.trim()) t.name = name.trim();
  }

  /** Topmost town at a point (last drawn wins). */
  townAt(p: Vec2): Town | undefined {
    return [...this.towns.values()].reverse().find((t) => townContains(t, p));
  }

  /** Topmost water feature at a point (last drawn wins). */
  waterAt(p: Vec2, tolerance = 0): WaterFeature | undefined {
    return [...this.water.values()].reverse().find((f) => waterContains(f, p, tolerance));
  }

  toJSON(): NetworkJSON {
    return {
      version: 1,
      nextId: this.nextId,
      nodes: [...this.nodes.values()].map(cloneNode),
      edges: [...this.edges.values()].map(cloneEdge),
      ...(this.water.size ? { water: [...this.water.values()].map(cloneWater) } : {}),
      ...(this.terrain.size ? { terrain: this.terrain.toJSON() } : {}),
      ...(this.districts.size ? { districts: [...this.districts.values()].map(cloneDistrict) } : {}),
      ...(this.towns.size ? { towns: [...this.towns.values()].map(cloneTown) } : {}),
      ...(this.deleted.size ? { deleted: Object.fromEntries([...this.deleted].map(([k, t]) => [k, { version: t.version, history: [...t.history] }])) } : {}),
    };
  }

  static fromJSON(json: NetworkJSON): RoadNetwork {
    const net = new RoadNetwork();
    // Maps saved before roads had uids get deterministic ones, so copies of the same old file match.
    for (const n of json.nodes) {
      net.nodes.set(n.id, cloneNode({ ...n, uid: n.uid || `legacy-${n.id}` }));
      net.adjacency.set(n.id, new Set());
    }
    for (const e of json.edges) {
      if (!net.nodes.has(e.start) || !net.nodes.has(e.end) || !hasRoadType(e.typeId)) continue;
      net.edges.set(e.id, cloneEdge({ ...e, uid: e.uid || `legacy-${e.id}` }));
      net.adjacency.get(e.start)!.add(e.id);
      net.adjacency.get(e.end)!.add(e.id);
    }
    // Objects from older files (no uid, no version) take their loaded content as the base version, so
    // two copies opened from the same old file agree on where they started.
    for (const n of net.nodes.values()) if (n.uid.startsWith('legacy-') && !n.version) bumpVersion(n, net.nodeVersion(n));
    for (const e of net.edges.values()) if (e.uid.startsWith('legacy-') && !e.version) bumpVersion(e, net.edgeVersion(e));
    for (const [uid, t] of Object.entries(json.deleted ?? {})) net.deleted.set(uid, { version: t.version, history: [...t.history] });
    for (const w of json.water ?? []) net.water.set(w.id, cloneWater({ ...w, uid: w.uid || `legacy-${w.id}` }));
    for (const d of json.districts ?? []) net.districts.set(d.id, cloneDistrict({ ...d, uid: d.uid || `legacy-${d.id}` }));
    for (const t of json.towns ?? []) net.towns.set(t.id, cloneTown({ ...t, uid: t.uid || `legacy-${t.id}` }));
    if (json.terrain) net.terrain = TerrainLayer.fromJSON(json.terrain);
    net.nextId = json.nextId;
    return net;
  }

  clone(): RoadNetwork {
    return RoadNetwork.fromJSON(this.toJSON());
  }
}

function cloneNode(n: RoadNode): RoadNode {
  const out: RoadNode = { id: n.id, uid: n.uid, pos: { x: n.pos.x, y: n.pos.y } };
  if (n.osmId !== undefined) out.osmId = n.osmId;
  if (n.version) out.version = n.version;
  if (n.history?.length) out.history = [...n.history];
  return out;
}

function cloneEdge(e: RoadEdge): RoadEdge {
  const out: RoadEdge = { ...e, geometry: cloneGeometry(e.geometry) };
  if (e.osm) out.osm = { ...e.osm };
  if (e.history) out.history = [...e.history];
  if (!e.version) delete out.version;
  if (!e.history?.length) delete out.history;
  return out;
}

function cloneGeometry(g: EdgeGeometry): EdgeGeometry {
  return g.kind === 'curve' ? { kind: 'curve', control: { ...g.control } } : { kind: 'straight' };
}
