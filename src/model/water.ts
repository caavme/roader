/**
 * Water features drawn on the map: lakes (closed areas) and waterways (lines with a width, such
 * as rivers, streams and canals). They are scenery: stored in the network so they save, undo,
 * autosave and merge with the roads, but roads may still cross them freely; a bridge (bridge.ts) is the explicit, raised way across.
 */
import { polylineLength } from './curve';
import { Vec2, dist, sub } from './vec';

export type WaterKind = 'lake' | 'waterway';

export interface WaterFeature {
  id: string;
  /** Stable identity shared by every copy of the map (used when merging). */
  uid: string;
  kind: WaterKind;
  /** Lake: polygon outline (implicitly closed). Waterway: centreline, start to end. */
  points: Vec2[];
  /** Waterway width in metres. */
  width?: number;
  name?: string;
}

export const DEFAULT_WATERWAY_WIDTH = 8;
export const MIN_WATERWAY_WIDTH = 1;
export const MAX_WATERWAY_WIDTH = 200;
/** Smallest lake area (m²) and waterway length (m). */
export const MIN_LAKE_AREA = 16;
export const MIN_WATERWAY_LENGTH = 4;

export const WATER_KIND_NAMES: Record<WaterKind, string> = { lake: 'Lake', waterway: 'Waterway' };

/** Signed shoelace area (m²). */
export function polygonArea(pts: Vec2[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

export function pointInPolygon(p: Vec2, pts: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function distanceToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const ab = sub(b, a);
  const len2 = ab.x * ab.x + ab.y * ab.y;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / len2));
  return dist(p, { x: a.x + t * ab.x, y: a.y + t * ab.y });
}

export function distanceToPolyline(p: Vec2, pts: Vec2[], closed = false): number {
  let d = Infinity;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) d = Math.min(d, distanceToSegment(p, pts[i], pts[(i + 1) % pts.length]));
  return d;
}

function segmentsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o = (p: Vec2, q: Vec2, r: Vec2) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0;
}

/** Does a closed outline cross itself? */
export function selfIntersects(pts: Vec2[]): boolean {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent through the closing edge
      if (segmentsCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
    }
  }
  return false;
}

/** Problems that stop a feature from being placed; empty when it is fine. */
export function validateWater(kind: WaterKind, points: Vec2[], width = DEFAULT_WATERWAY_WIDTH): string[] {
  const errors: string[] = [];
  if (kind === 'lake') {
    if (points.length < 3) errors.push('A lake needs at least 3 points');
    else if (selfIntersects(points)) errors.push('Lake outline crosses itself');
    else if (Math.abs(polygonArea(points)) < MIN_LAKE_AREA) errors.push(`Lake too small (min ${MIN_LAKE_AREA} m²)`);
  } else {
    if (points.length < 2) errors.push('A waterway needs at least 2 points');
    else if (polylineLength(points) < MIN_WATERWAY_LENGTH) errors.push(`Waterway too short (min ${MIN_WATERWAY_LENGTH} m)`);
    if (!(width >= MIN_WATERWAY_WIDTH && width <= MAX_WATERWAY_WIDTH)) {
      errors.push(`Waterway width must be ${MIN_WATERWAY_WIDTH}–${MAX_WATERWAY_WIDTH} m`);
    }
  }
  return errors;
}

/** Is `p` on the feature (inside a lake, or within a waterway's width plus `tolerance`)? */
export function waterContains(f: WaterFeature, p: Vec2, tolerance = 0): boolean {
  if (f.kind === 'lake') return pointInPolygon(p, f.points) || (tolerance > 0 && distanceToPolyline(p, f.points, true) <= tolerance);
  return distanceToPolyline(p, f.points) <= (f.width ?? DEFAULT_WATERWAY_WIDTH) / 2 + tolerance;
}

export function cloneWater(f: WaterFeature): WaterFeature {
  const out: WaterFeature = { id: f.id, uid: f.uid, kind: f.kind, points: f.points.map((p) => ({ x: p.x, y: p.y })) };
  if (f.kind === 'waterway') out.width = f.width ?? DEFAULT_WATERWAY_WIDTH;
  if (f.name) out.name = f.name;
  return out;
}
