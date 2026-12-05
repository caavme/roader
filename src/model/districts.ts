/**
 * Districts (zoning) and the lots they produce along roads.
 *
 * A district is a closed outline with a lot type (residential houses, rural, business,
 * apartments). Lots are not stored: they are derived from the roads and districts whenever either
 * changes. Along each side of every road, lots of the type's frontage × depth are laid out
 * edge to edge, set back from the road edge by LOT_SETBACK and kept clear of junctions. A lot
 * belongs to the district its centre falls in and must lie entirely inside it. Lots that would
 * overlap a road, water or an earlier lot are dropped (so corners and back-to-back blocks
 * resolve cleanly).
 * Highways and bridges have no lots.
 */
import { FOOTPRINTS, Footprint } from '../config/footprints.generated';
import { getRoadType } from '../config/roadTypes';
import { BBox, Quad, bbox, closestPoint, sample, segmentsFor } from './curve';
import type { EdgeId, RoadEdge, RoadNetwork } from './network';
import { Vec2 } from './vec';
import { DEFAULT_WATERWAY_WIDTH, WaterFeature, distanceToPolyline, pointInPolygon, polygonArea, selfIntersects, waterContains } from './water';

/** Generic zones: lots laid out edge to edge along every road in the district. */
export type LotZoneId = 'residential' | 'rural' | 'business' | 'apartments';
/** Specialty buildings: one site per placement, sized to the building's lot in the game. */
export type BuiltinSiteId =
  | 'headend' | 'cable-yard' | 'warehouse' | 'power-company' | 'office-tower' | 'bank' | 'luxury-apartments'
  | 'town-hall' | 'mall' | 'school' | 'church' | 'park' | 'fire-station' | 'hospital';
/** Built-in sites plus any added on the settings page (see lotConfig.ts). */
export type SiteId = BuiltinSiteId | (string & {});
export type ZoneId = LotZoneId | SiteId;

export interface LotType {
  id: ZoneId;
  name: string;
  /** 'zone': lots repeat along the road; 'site': a single specialty building's lot. */
  kind: 'zone' | 'site';
  /** Width along the road (m). */
  frontage: number;
  /** Distance back from the road (m). */
  depth: number;
  color: string;
  /** The size is an estimate (Extract.cpp marks it as a placeholder). */
  placeholder?: boolean;
}

const zone = (id: LotZoneId, name: string, fp: { frontage: number; depth: number }, color: string): LotType => ({ id, name, kind: 'zone', frontage: fp.frontage, depth: fp.depth, color });
const site = (id: SiteId, name: string, fp: Footprint, color: string): LotType => ({
  id,
  name,
  kind: 'site',
  frontage: fp.frontage,
  depth: fp.depth,
  color,
  ...(fp.placeholder ? { placeholder: true } : {}),
});

/** Generic lot zones. Sizes come from Extract.cpp, except rural (see README: roader's farms are 64 × 64 m). */
export const LOT_TYPES: LotType[] = [
  zone('residential', 'Residential (houses)', FOOTPRINTS.residential, '#7cc47f'),
  zone('rural', 'Rural', { frontage: 64, depth: 64 }, '#d8b85a'),
  zone('business', 'Business', FOOTPRINTS.business, '#5fa8e8'),
  zone('apartments', 'Apartments', FOOTPRINTS.apartments, '#e8925f'),
];

/** Specialty building sites, sized to the game's lot models (Extract.cpp via footprints.generated.ts). */
export const SITE_TYPES: LotType[] = [
  site('headend', 'Headend', FOOTPRINTS.headend, '#c0392b'),
  site('cable-yard', 'Cable yard', FOOTPRINTS.cableYard, '#a0522d'),
  site('warehouse', 'Warehouse (Central Cable Supply)', FOOTPRINTS.warehouse, '#8d6e63'),
  site('power-company', 'Power company', FOOTPRINTS.powerCompany, '#f1c40f'),
  site('office-tower', 'Office tower', FOOTPRINTS.officeTower, '#3f6fd8'),
  site('bank', 'Bank', FOOTPRINTS.bank, '#1abc9c'),
  site('luxury-apartments', 'Luxury apartments (Ashford)', FOOTPRINTS.luxuryApartments, '#d35490'),
  site('town-hall', 'Town hall', FOOTPRINTS.townHall, '#9b59b6'),
  site('mall', 'Mall', FOOTPRINTS.mall, '#e67e22'),
  site('school', 'School', FOOTPRINTS.school, '#f39c12'),
  site('church', 'Church', FOOTPRINTS.church, '#bdc3c7'),
  site('park', 'Park', FOOTPRINTS.park, '#27ae60'),
  site('fire-station', 'Fire station', FOOTPRINTS.fireStation, '#e74c3c'),
  site('hospital', 'Hospital', FOOTPRINTS.hospital, '#ecf0f1'),
];
/**
 * LOT_TYPES and SITE_TYPES are edited in place by lotConfig.ts (resize, add and remove sites), which
 * then calls reindexLotTypes(). lotTypesVersion() changes with every edit so caches can be dropped.
 */
let ALL_TYPES: LotType[] = [...LOT_TYPES, ...SITE_TYPES];
let typesVersion = 0;
export const lotTypesVersion = (): number => typesVersion;
export const DEFAULT_ZONE_ID: ZoneId = 'residential';
/** Space between the road's edge and the front of its lots (sidewalk), m. */
export const LOT_SETBACK = 1.5;
/** Road types that never get lots. */
export const NO_LOT_ROAD_TYPES = new Set(['highway']);
export const MIN_DISTRICT_AREA = 100;

let byId = new Map<string, LotType>(ALL_TYPES.map((t) => [t.id, t]));
export function reindexLotTypes(): void {
  ALL_TYPES = [...LOT_TYPES, ...SITE_TYPES];
  byId = new Map(ALL_TYPES.map((t) => [t.id, t]));
  typesVersion++;
}
export const isSiteId = (id: unknown): id is SiteId => typeof id === 'string' && byId.get(id)?.kind === 'site';
export const isZoneId = (id: unknown): id is ZoneId => typeof id === 'string' && byId.has(id);
export function getLotType(id: string): LotType {
  const t = byId.get(id);
  if (!t) throw new Error(`Unknown lot type: ${id}`);
  return t;
}

export interface District {
  id: string;
  /** Stable identity shared by every copy of the map (used when merging). */
  uid: string;
  zone: ZoneId;
  /** Closed outline. */
  points: Vec2[];
  name?: string;
}

export function cloneDistrict(d: District): District {
  return { id: d.id, uid: d.uid, zone: d.zone, points: d.points.map((p) => ({ x: p.x, y: p.y })), ...(d.name ? { name: d.name } : {}) };
}

export function validateDistrict(points: Vec2[]): string[] {
  if (points.length < 3) return ['A district needs at least 3 points'];
  if (selfIntersects(points)) return ['District outline crosses itself'];
  if (Math.abs(polygonArea(points)) < MIN_DISTRICT_AREA) return [`District too small (min ${MIN_DISTRICT_AREA} m²)`];
  return [];
}

export function districtContains(d: District, p: Vec2, tolerance = 0): boolean {
  return pointInPolygon(p, d.points) || (tolerance > 0 && distanceToPolyline(p, d.points, true) <= tolerance);
}

export interface Lot {
  edgeId: EdgeId;
  /** +1: right of the road's direction, -1: left. */
  side: 1 | -1;
  zone: ZoneId;
  districtId: string;
  /** Front-left, front-right (on the road side), back-right, back-left. */
  corners: [Vec2, Vec2, Vec2, Vec2];
}

/** Arc-length parametrised polyline of a road's centreline, for offsetting lots. */
class Path {
  readonly pts: Vec2[];
  readonly cum: number[] = [0];
  constructor(q: Quad) {
    this.pts = sample(q, Math.max(8, segmentsFor(q, 2)));
    for (let i = 1; i < this.pts.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(this.pts[i].x - this.pts[i - 1].x, this.pts[i].y - this.pts[i - 1].y));
  }
  get length(): number {
    return this.cum[this.cum.length - 1];
  }
  /** Point at arc length s, moved `off` metres to the right (y down, so right = (-dy, dx)). */
  at(s: number, off: number): Vec2 {
    const { pts, cum } = this;
    // First sample at or past s (binary search; long imported roads have many samples).
    let lo = 1, hi = cum.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (cum[m] < s) lo = m + 1;
      else hi = m;
    }
    const i = lo;
    const a = pts[i - 1], b = pts[i];
    const seg = cum[i] - cum[i - 1] || 1;
    const t = Math.max(0, Math.min(1, (s - cum[i - 1]) / seg));
    const dx = (b.x - a.x) / seg, dy = (b.y - a.y) / seg;
    return { x: a.x + (b.x - a.x) * t - dy * off, y: a.y + (b.y - a.y) * t + dx * off };
  }
  /** Arc length of the point on the path nearest p. */
  project(p: Vec2): number {
    const { pts, cum } = this;
    let best = Infinity, s = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      const d = Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
      if (d < best) [best, s] = [d, cum[i - 1] + t * (cum[i] - cum[i - 1])];
    }
    return s;
  }
}

const centroid = (c: Vec2[]): Vec2 => ({ x: c.reduce((s, p) => s + p.x, 0) / c.length, y: c.reduce((s, p) => s + p.y, 0) / c.length });
const cross = (o: Vec2, a: Vec2, b: Vec2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

/** A quad whose corners all turn the same way (it folds over on a too-tight inside curve otherwise). */
function isConvex(c: Vec2[]): boolean {
  let sign = 0;
  for (let i = 0; i < c.length; i++) {
    const z = cross(c[i], c[(i + 1) % c.length], c[(i + 2) % c.length]);
    if (Math.abs(z) < 1e-9) continue;
    if (sign && Math.sign(z) !== sign) return false;
    sign = Math.sign(z);
  }
  return true;
}

/** Do two convex polygons overlap by more than `tol` metres (separating axis test)? */
export function convexOverlap(a: Vec2[], b: Vec2[], tol = 0.05): boolean {
  for (const poly of [a, b]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const len = Math.hypot(q.x - p.x, q.y - p.y);
      if (len < 1e-9) continue;
      const nx = -(q.y - p.y) / len, ny = (q.x - p.x) / len;
      let aMin = Infinity, aMax = -Infinity, bMin = Infinity, bMax = -Infinity;
      for (const v of a) {
        const d = v.x * nx + v.y * ny;
        aMin = Math.min(aMin, d);
        aMax = Math.max(aMax, d);
      }
      for (const v of b) {
        const d = v.x * nx + v.y * ny;
        bMin = Math.min(bMin, d);
        bMax = Math.max(bMax, d);
      }
      if (Math.min(aMax, bMax) - Math.max(aMin, bMin) <= tol) return false;
    }
  }
  return true;
}

const boxOf = (pts: Vec2[], pad = 0): BBox => ({
  minX: Math.min(...pts.map((p) => p.x)) - pad,
  minY: Math.min(...pts.map((p) => p.y)) - pad,
  maxX: Math.max(...pts.map((p) => p.x)) + pad,
  maxY: Math.max(...pts.map((p) => p.y)) + pad,
});

/** Uniform-grid spatial index over bounding boxes. */
class BoxIndex<T> {
  private cells = new Map<number, T[]>();
  constructor(private size: number) {}
  // Numeric keys (cells within ±2^20 of the origin; 64 m cells cover ±67,000 km).
  private range(b: BBox): [number, number, number, number] {
    const s = this.size;
    return [Math.floor(b.minX / s), Math.floor(b.maxX / s), Math.floor(b.minY / s), Math.floor(b.maxY / s)];
  }
  add(b: BBox, v: T): void {
    const [i0, i1, j0, j1] = this.range(b);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const k = i * 2097152 + j;
        const l = this.cells.get(k);
        if (l) l.push(v);
        else this.cells.set(k, [v]);
      }
  }
  query(b: BBox): Set<T> {
    const out = new Set<T>();
    const [i0, i1, j0, j1] = this.range(b);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (const v of this.cells.get(i * 2097152 + j) ?? []) out.add(v);
    return out;
  }
}

export interface LotOptions {
  /** Districts not (yet) in the network, drawn on top of its own (used to preview a lot run). */
  extraDistricts?: District[];
  /** Only lay out the roads near this area (a local preview; lots further out are not affected). */
  area?: BBox;
}

const boxesOverlap = (a: BBox, b: BBox) => a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;

/** Lay out every lot the current districts produce along the roads. */
export function generateLots(net: RoadNetwork, opts: LotOptions = {}): Lot[] {
  const districts = [...net.districts.values(), ...(opts.extraDistricts ?? [])];
  if (!districts.length) return [];
  const dBoxes = districts.map((d) => boxOf(d.points));
  const districtAtPoint = (p: Vec2): District | undefined => {
    for (let i = districts.length - 1; i >= 0; i--) {
      const b = dBoxes[i];
      if (p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY && pointInPolygon(p, districts[i].points)) return districts[i];
    }
    return undefined;
  };
  const allDistricts = dBoxes.reduce((a, b) => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }));
  const maxReach = Math.max(...ALL_TYPES.map((t) => t.depth)) + 40;

  // Road centrelines as short segments, indexed by box: lots may not reach into any road.
  const roads = new BoxIndex<RoadSeg>(32);
  const paths = new Map<EdgeId, Path>();
  const area = opts.area && { minX: opts.area.minX - maxReach, minY: opts.area.minY - maxReach, maxX: opts.area.maxX + maxReach, maxY: opts.area.maxY + maxReach };
  for (const e of net.edges.values()) {
    const q = net.curveOf(e);
    if (area && !boxesOverlap(area, bbox(q, maxReach))) continue;
    const path = new Path(q);
    paths.set(e.id, path);
    if (e.bridge) continue; // bridges pass over lots
    const half = net.widthOf(e) / 2;
    for (let i = 1; i < path.pts.length; i++) {
      const a = path.pts[i - 1], b = path.pts[i];
      roads.add({ minX: Math.min(a.x, b.x) - half, minY: Math.min(a.y, b.y) - half, maxX: Math.max(a.x, b.x) + half, maxY: Math.max(a.y, b.y) + half }, { a, b, half });
    }
  }

  // Water, with boxes so each lot only tests the features near it.
  const water = [...net.water.values()].map((w) => ({ w, box: boxOf(w.points, w.kind === 'waterway' ? (w.width ?? DEFAULT_WATERWAY_WIDTH) / 2 : 0) }));

  const accepted = new BoxIndex<Vec2[]>(64);
  const lots: Lot[] = [];
  // Longer roads first, so main streets get the regular lots and short links fill in around them.
  const edges = [...net.edges.values()]
    .filter((e) => paths.has(e.id) && !e.bridge && !NO_LOT_ROAD_TYPES.has(e.typeId))
    .sort((a, b) => paths.get(b.id)!.length - paths.get(a.id)!.length || (a.id < b.id ? -1 : 1));

  const inReach = (eb: BBox) => !(eb.maxX < allDistricts.minX || eb.minX > allDistricts.maxX || eb.maxY < allDistricts.minY || eb.minY > allDistricts.maxY);
  /** Add the lot from s0 to s1 along one side of a road if it lies in a `type` district and fits. */
  const tryLot = (e: RoadEdge, path: Path, side: 1 | -1, type: LotType, s0: number, s1: number) => {
    const front = lotFront(e);
    const c: [Vec2, Vec2, Vec2, Vec2] = [path.at(s0, side * front), path.at(s1, side * front), path.at(s1, side * (front + type.depth)), path.at(s0, side * (front + type.depth))];
    if (!isConvex(c)) return;
    const mid = centroid(c);
    const d = districtAtPoint(mid);
    if (!d || d.zone !== type.id) return;
    // The whole lot must lie in its district (to within half a metre of the outline).
    if (!c.every((p) => districtContains(d, p, 0.5))) return;
    if (!fits(c, roads, water, accepted)) return;
    accepted.add(boxOf(c), c);
    lots.push({ edgeId: e.id, side, zone: type.id, districtId: d.id, corners: c });
  };

  // Specialty sites first, so zone lots fill in around them. A site isn't on the road's regular
  // grid: it sits centred in the stretch of road its district fronts (a Lots-tool site's district
  // is exactly one site wide), so it stays where it was placed.
  const siteTypes = SITE_TYPES.flatMap((type) => {
    const own = districts.flatMap((d, i) => (d.zone === type.id ? [{ d, b: dBoxes[i] }] : []));
    // Any district of this type counts (not just the topmost), so a neighbouring site's strip
    // overlapping this one's padding doesn't shift it.
    const inside = (p: Vec2) => own.some(({ d, b }) => p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY && pointInPolygon(p, d.points));
    return own.length ? [{ type, boxes: own.map((o) => o.b), inside }] : [];
  });
  if (siteTypes.length) {
    for (const e of edges) {
      const path = paths.get(e.id)!;
      const eb = boxOf(path.pts, maxReach);
      if (!inReach(eb)) continue;
      const front = lotFront(e);
      const t0 = junctionTrim(net, e, e.start);
      const t1 = path.length - junctionTrim(net, e, e.end);
      for (const { type, boxes, inside } of siteTypes) {
        if (!boxes.some((b) => boxesOverlap(b, eb))) continue;
        for (const side of [1, -1] as const) {
          for (const [a, b] of fronted(path, t0, t1, inside, side * (front + type.depth / 2))) {
            const count = Math.floor((b - a + 2 * SITE_STEP) / type.frontage);
            if (count < 1) continue;
            const start = Math.max(t0, Math.min(t1 - count * type.frontage, (a + b - count * type.frontage) / 2));
            for (let k = 0; k < count; k++) tryLot(e, path, side, type, start + k * type.frontage, start + (k + 1) * type.frontage);
          }
        }
      }
    }
  }

  for (const e of edges) {
    const path = paths.get(e.id)!;
    if (!inReach(boxOf(path.pts, maxReach))) continue;
    const front = lotFront(e);
    const t0 = junctionTrim(net, e, e.start);
    const t1 = junctionTrim(net, e, e.end);
    for (const side of [1, -1] as const) {
      // The zone is decided per lot, but the layout uses the zone at the middle of this side.
      const probe = path.at(path.length / 2, side * (front + 10));
      const zoneHere = districtAtPoint(probe)?.zone;
      const types = zoneHere && !isSiteId(zoneHere) ? [getLotType(zoneHere), ...LOT_TYPES.filter((t) => t.id !== zoneHere)] : LOT_TYPES;
      for (const type of types) {
        const usable = path.length - t0 - t1;
        const count = Math.floor(usable / type.frontage);
        if (count < 1) continue;
        const start = t0 + (usable - count * type.frontage) / 2;
        for (let k = 0; k < count; k++) tryLot(e, path, side, type, start + k * type.frontage, start + (k + 1) * type.frontage);
      }
    }
  }
  return lots;
}

/** Sampling step (m) when finding the stretch of road a site district fronts. */
const SITE_STEP = 0.25;

/** Stretches [from, to] of arc length between t0 and t1 where the point `off` metres beside the road passes `inside`. */
function fronted(path: Path, t0: number, t1: number, inside: (p: Vec2) => boolean, off: number): [number, number][] {
  const isIn = (s: number) => inside(path.at(s, off));
  /** The edge between an inside sample and an outside one, to a few millimetres. */
  const edge = (sIn: number, sOut: number) => {
    for (let i = 0; i < 7; i++) {
      const m = (sIn + sOut) / 2;
      if (isIn(m)) sIn = m;
      else sOut = m;
    }
    return sIn;
  };
  const out: [number, number][] = [];
  const n = Math.max(1, Math.ceil((t1 - t0) / SITE_STEP));
  let runStart: number | undefined;
  let prev = t0;
  for (let i = 0; i <= n; i++) {
    const s = t0 + ((t1 - t0) * i) / n;
    if (isIn(s)) {
      if (runStart === undefined) runStart = i ? edge(s, prev) : s;
    } else if (runStart !== undefined) {
      out.push([runStart, edge(prev, s)]);
      runStart = undefined;
    }
    prev = s;
  }
  if (runStart !== undefined) out.push([runStart, t1]);
  return out;
}

/** Distance from a road's centreline to the front of its lots. */
const lotFront = (e: RoadEdge) => getRoadType(e.typeId).width / 2 + LOT_SETBACK;

/** Lots keep clear of junctions: the widest other road at the node, plus the setback. */
function junctionTrim(net: RoadNetwork, e: RoadEdge, nodeId: string): number {
  const others = net.edgesAt(nodeId).filter((o) => o.id !== e.id);
  return others.length ? Math.max(...others.map((o) => net.widthOf(o))) / 2 + LOT_SETBACK : 0;
}

// ----- lot runs: lots added by picking a side of a road ---------------------------------------

/** Which side of a road a point is on: +1 right of its direction, -1 left (y points down). */
export function sideOfRoad(net: RoadNetwork, e: RoadEdge, p: Vec2): 1 | -1 {
  const q = net.curveOf(e);
  const c = closestPoint(q, p);
  const t = Math.min(1 - 1e-3, Math.max(1e-3, c.t));
  // Tangent of the quadratic at t.
  const tx = 2 * (1 - t) * (q.p1.x - q.p0.x) + 2 * t * (q.p2.x - q.p1.x);
  const ty = 2 * (1 - t) * (q.p1.y - q.p0.y) + 2 * t * (q.p2.y - q.p1.y);
  return (p.x - c.point.x) * -ty + (p.y - c.point.y) * tx >= 0 ? 1 : -1;
}

/**
 * The run of roads a side-pick covers: the picked road and its continuations through plain bends
 * (nodes joining exactly two roads), up to the junctions or dead ends at either end. Each entry
 * carries the side that is the same physical side of the street as the pick.
 */
export function roadRun(net: RoadNetwork, edgeId: EdgeId, side: 1 | -1, limit = 400): { edgeId: EdgeId; side: 1 | -1 }[] {
  const first = net.getEdge(edgeId);
  const out = [{ edgeId, side }];
  const seen = new Set([edgeId]);
  // Walk off each end; `forward`: the walk runs along the edge's own direction.
  for (const [node0, forward0] of [[first.end, true], [first.start, false]] as const) {
    let node = node0;
    let forward = forward0;
    let curSide = side;
    while (out.length < limit) {
      const here = net.edgesAt(node);
      if (here.length !== 2) break;
      const next = here.find((x) => !seen.has(x.id));
      if (!next || next.bridge || NO_LOT_ROAD_TYPES.has(next.typeId)) break;
      // Leaving `node` along `next`: same direction as the walk if next starts here.
      const nextForward = next.start === node;
      // A walk that keeps its sense keeps the side; flipping direction relative to the edge flips it.
      curSide = (nextForward === forward ? curSide : -curSide) as 1 | -1;
      forward = nextForward;
      seen.add(next.id);
      out.push({ edgeId: next.id, side: curSide });
      node = nextForward ? next.end : next.start;
    }
  }
  return out;
}

/**
 * A strip district hugging one side of a road: from the lot fronts to just past the lot depth,
 * between the junction trims. Lots of that depth fit in it exactly; nothing else does.
 * Returns undefined when the side is too short or folds over (tight inside curve).
 */
export function lotStrip(net: RoadNetwork, e: RoadEdge, side: 1 | -1, depth: number, range?: [number, number]): Vec2[] | undefined {
  const path = new Path(net.curveOf(e));
  const s0 = range ? range[0] : junctionTrim(net, e, e.start);
  const s1 = range ? range[1] : path.length - junctionTrim(net, e, e.end);
  if (s1 - s0 < 1) return undefined;
  const near = lotFront(e) - 0.25;
  const far = lotFront(e) + depth + 0.25;
  const ss = [s0, ...path.cum.filter((s) => s > s0 + 0.5 && s < s1 - 0.5), s1];
  const pts = [...ss.map((s) => path.at(s, side * near)), ...ss.reverse().map((s) => path.at(s, side * far))];
  return validateDistrict(pts).length ? undefined : pts;
}

export interface LotRunPlan {
  /** New strip districts, one per road of the run that gets lots. */
  districts: District[];
  /** The lots they will produce. */
  lots: Lot[];
  error?: string;
}

/**
 * Plan adding lots of `zone` along one side of a road (and its continuation through bends):
 * strip districts sized to the lot depth, and a preview of the lots they will produce.
 */
export function planLotRun(net: RoadNetwork, edgeId: EdgeId, side: 1 | -1, zone: ZoneId): LotRunPlan {
  const e = net.getEdge(edgeId);
  const type = getLotType(zone);
  if (e.bridge || NO_LOT_ROAD_TYPES.has(e.typeId)) return { districts: [], lots: [], error: 'Highways and bridges have no lots' };
  const candidates: District[] = [];
  for (const r of roadRun(net, edgeId, side)) {
    const pts = lotStrip(net, net.getEdge(r.edgeId), r.side, type.depth);
    if (pts) candidates.push({ id: `preview-${r.edgeId}`, uid: '', zone, points: pts });
  }
  if (!candidates.length) return { districts: [], lots: [], error: `No room for ${type.frontage} × ${type.depth} m lots here` };
  const area = candidates.map((d) => boxOf(d.points)).reduce((a, b) => ({ minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }));
  const ids = new Set(candidates.map((d) => d.id));
  // Only lots that don't already exist count (re-picking a lined side adds nothing; a new lot
  // type on it does replace its lots).
  const lotKey = (l: Lot) => `${l.zone}|${l.corners.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(';')}`;
  const before = new Set(generateLots(net, { area }).map(lotKey));
  const lots = generateLots(net, { extraDistricts: candidates, area }).filter((l) => ids.has(l.districtId) && !before.has(lotKey(l)));
  const used = new Set(lots.map((l) => l.districtId));
  const districts = candidates.filter((d) => used.has(d.id));
  if (!lots.length) return { districts: [], lots: [], error: `No room for ${type.frontage} × ${type.depth} m lots on this side (road, water or other lots in the way)` };
  return { districts, lots };
}

/**
 * Plan placing one specialty site along one side of a road, centred as near `at` as the road's
 * junctions allow: a strip district exactly one site wide, and a preview of its lot. Zone lots in
 * the way give way to it; roads, water and other sites don't. Sites don't span junctions or bends
 * between separate roads, so the road itself needs the site's frontage between its junctions.
 */
export function planSite(net: RoadNetwork, edgeId: EdgeId, side: 1 | -1, at: Vec2, siteId: SiteId): LotRunPlan {
  const e = net.getEdge(edgeId);
  const type = getLotType(siteId);
  if (type.kind !== 'site') throw new Error(`Not a site type: ${siteId}`);
  const size = `${type.frontage} × ${type.depth} m`;
  if (e.bridge || NO_LOT_ROAD_TYPES.has(e.typeId)) return { districts: [], lots: [], error: 'Highways and bridges have no lots' };
  const path = new Path(net.curveOf(e));
  const t0 = junctionTrim(net, e, e.start);
  const t1 = path.length - junctionTrim(net, e, e.end);
  if (t1 - t0 < type.frontage) return { districts: [], lots: [], error: `No room for a ${size} site: this road has ${Math.max(0, Math.floor(t1 - t0))} m between junctions` };
  // Centred on the pointer along the road, clamped so the site stays between the junctions.
  const half = type.frontage / 2;
  const mid = Math.max(t0 + half, Math.min(t1 - half, path.project(at)));
  const pad = Math.min(SITE_STEP, (t1 - t0 - type.frontage) / 2);
  const pts = lotStrip(net, e, side, type.depth, [mid - half - pad, mid + half + pad]);
  if (!pts) return { districts: [], lots: [], error: `No room for a ${size} site here (the road curves too tightly)` };
  const candidate: District = { id: `preview-${e.id}`, uid: '', zone: siteId, points: pts };
  const area = boxOf(pts);
  const key = (l: Lot) => `${l.zone}|${l.corners.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)}`).join(';')}`;
  const sitesBefore = generateLots(net, { area }).filter((l) => isSiteId(l.zone));
  const after = generateLots(net, { extraDistricts: [candidate], area });
  const lots = after.filter((l) => l.districtId === candidate.id);
  if (!lots.length) return { districts: [], lots: [], error: `No room for a ${size} site here (road, water or another site in the way)` };
  const kept = new Set(after.map(key));
  if (sitesBefore.some((l) => !kept.has(key(l)))) return { districts: [], lots: [], error: `No room for a ${size} site here (another site is in the way)` };
  if (sitesBefore.some((l) => key(l) === key(lots[0]))) return { districts: [], lots: [], error: `A ${type.name.toLowerCase()} site is already here` };
  return { districts: [candidate], lots };
}

/** Commit a lot run: its strip districts join the network (lots then follow from them). */
export function applyLotRun(net: RoadNetwork, plan: LotRunPlan): District[] {
  return plan.districts.map((d) => net.addDistrict(d.zone, d.points));
}

interface RoadSeg {
  a: Vec2;
  b: Vec2;
  half: number;
}

/** A lot fits if no road, water or earlier lot overlaps it. */
function fits(c: Vec2[], roads: BoxIndex<RoadSeg>, water: { w: WaterFeature; box: BBox }[], accepted: BoxIndex<Vec2[]>): boolean {
  const box = boxOf(c);
  for (const r of roads.query(box)) {
    // The road's pavement (centreline segment ± half width) must stay outside the lot.
    if (pointInPolygon(r.a, c) || segmentHitsPolygon(r.a, r.b, c)) return false;
    if (segmentPolygonDistance(r.a, r.b, c) < r.half - 0.05) return false;
  }
  const mid = centroid(c);
  for (const { w, box: wb } of water) {
    if (wb.maxX < box.minX || wb.minX > box.maxX || wb.maxY < box.minY || wb.minY > box.maxY) continue;
    if ([mid, ...c].some((p) => waterContains(w, p))) return false;
  }
  for (const o of accepted.query(box)) if (convexOverlap(o, c)) return false;
  return true;
}

function pointSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

/** Distance between a segment and a polygon's outline (they don't cross). */
function segmentPolygonDistance(a: Vec2, b: Vec2, poly: Vec2[]): number {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    d = Math.min(d, pointSegDist(a, p, q), pointSegDist(b, p, q), pointSegDist(p, a, b));
  }
  return d;
}

function segmentHitsPolygon(a: Vec2, b: Vec2, poly: Vec2[]): boolean {
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    const d1 = cross(a, b, p), d2 = cross(a, b, q), d3 = cross(p, q, a), d4 = cross(p, q, b);
    if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  }
  return false;
}

