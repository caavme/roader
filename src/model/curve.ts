/**
 * Quadratic Bézier geometry. Every road edge is a quadratic Bézier: straight roads use the
 * midpoint as their control point, which makes the parameterisation uniform and lets all
 * algorithms (splitting, intersection, offsetting) share one code path.
 *
 * World coordinates are metres, y pointing down (same as canvas). With that convention
 * perp(tangent) points to the right-hand side of the direction of travel.
 */
import { Vec2, add, cross, dist, dot, len, lerp, mid, normalize, perp, scale, sub } from './vec';

export interface Quad {
  p0: Vec2;
  p1: Vec2;
  p2: Vec2;
}

export const straightQuad = (p0: Vec2, p2: Vec2): Quad => ({ p0, p1: mid(p0, p2), p2 });

export function pointAt(q: Quad, t: number): Vec2 {
  const u = 1 - t;
  return {
    x: u * u * q.p0.x + 2 * u * t * q.p1.x + t * t * q.p2.x,
    y: u * u * q.p0.y + 2 * u * t * q.p1.y + t * t * q.p2.y,
  };
}

/** First derivative B'(t). */
export function derivAt(q: Quad, t: number): Vec2 {
  const a = sub(q.p1, q.p0);
  const b = sub(q.p2, q.p1);
  return scale(add(scale(a, 1 - t), scale(b, t)), 2);
}

/** Second derivative B'' (constant for a quadratic). */
export const secondDeriv = (q: Quad): Vec2 => ({
  x: 2 * (q.p0.x - 2 * q.p1.x + q.p2.x),
  y: 2 * (q.p0.y - 2 * q.p1.y + q.p2.y),
});

/** Unit tangent at t; falls back to the chord direction at a degenerate (zero-speed) point. */
export function tangentAt(q: Quad, t: number): Vec2 {
  const d = derivAt(q, t);
  if (len(d) > 1e-9) return normalize(d);
  return normalize(sub(q.p2, q.p0));
}

/** Right-hand unit normal at t (y-down world). */
export const normalAt = (q: Quad, t: number): Vec2 => perp(tangentAt(q, t));

/** Signed curvature at t (1/m). */
export function curvatureAt(q: Quad, t: number): number {
  const d1 = derivAt(q, t);
  const l = len(d1);
  if (l < 1e-12) return Infinity;
  return cross(d1, secondDeriv(q)) / (l * l * l);
}

/**
 * Tightest radius along the curve (m). Infinity for a straight segment.
 * For a quadratic, cross(B', B'') is constant, so curvature peaks where |B'| is smallest;
 * B' is linear in t so that minimum has a closed form.
 */
export function minRadius(q: Quad): number {
  const a = sub(q.p1, q.p0);
  const b = add(sub(q.p0, scale(q.p1, 2)), q.p2); // p0 - 2p1 + p2
  const bb = dot(b, b);
  const t = bb < 1e-12 ? 0 : Math.max(0, Math.min(1, -dot(a, b) / bb));
  const d1 = derivAt(q, t);
  const c = Math.abs(cross(d1, secondDeriv(q)));
  if (c < 1e-9) {
    // Collinear control point. Straight unless the curve doubles back on itself (a cusp).
    return isCollinearFolded(q) ? 0 : Infinity;
  }
  const l = len(d1);
  return (l * l * l) / c;
}

/** A collinear control point outside the p0..p2 span makes the curve reverse direction. */
function isCollinearFolded(q: Quad): boolean {
  const chord = sub(q.p2, q.p0);
  const cl = dot(chord, chord);
  if (cl < 1e-12) return true;
  const s = dot(sub(q.p1, q.p0), chord) / cl;
  // The curve is monotone along the chord iff the control projects within [0, 1].
  return s < -1e-9 || s > 1 + 1e-9;
}

export function isStraight(q: Quad, eps = 1e-6): boolean {
  const chord = sub(q.p2, q.p0);
  const l = len(chord);
  if (l < 1e-12) return true;
  return Math.abs(cross(chord, sub(q.p1, q.p0))) / l < eps && !isCollinearFolded(q);
}

export function sample(q: Quad, segments: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= segments; i++) pts.push(pointAt(q, i / segments));
  return pts;
}

/** Arc length via a fine polyline (accurate to well under a centimetre for road-scale curves). */
export function arcLength(q: Quad, segments = 64): number {
  if (isStraight(q)) return dist(q.p0, q.p2);
  return polylineLength(sample(q, segments));
}

/** Sensible sample count for rendering / analysis: about one segment per metre. */
export function segmentsFor(q: Quad, spacing = 1): number {
  if (isStraight(q)) return 1;
  const approx = dist(q.p0, q.p1) + dist(q.p1, q.p2);
  return Math.max(8, Math.min(256, Math.ceil(approx / spacing)));
}

/** de Casteljau subdivision at t. */
export function split(q: Quad, t: number): [Quad, Quad] {
  const a = lerp(q.p0, q.p1, t);
  const b = lerp(q.p1, q.p2, t);
  const m = lerp(a, b, t);
  return [
    { p0: q.p0, p1: a, p2: m },
    { p0: m, p1: b, p2: q.p2 },
  ];
}

/** The portion of q between parameters t0 < t1, re-parameterised to [0, 1]. */
export function subCurve(q: Quad, t0: number, t1: number): Quad {
  let c = q;
  if (t0 > 0) c = split(c, t0)[1];
  const span = 1 - t0;
  const u = span <= 1e-12 ? 1 : (t1 - t0) / span;
  if (u < 1) c = split(c, u)[0];
  return c;
}

export function reverseQuad(q: Quad): Quad {
  return { p0: q.p2, p1: q.p1, p2: q.p0 };
}

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Conservative bounding box (control-point hull), optionally padded. */
export function bbox(q: Quad, pad = 0): BBox {
  return {
    minX: Math.min(q.p0.x, q.p1.x, q.p2.x) - pad,
    minY: Math.min(q.p0.y, q.p1.y, q.p2.y) - pad,
    maxX: Math.max(q.p0.x, q.p1.x, q.p2.x) + pad,
    maxY: Math.max(q.p0.y, q.p1.y, q.p2.y) + pad,
  };
}

export const bboxOverlap = (a: BBox, b: BBox): boolean =>
  a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

/** Parameter of the point on q closest to p, plus that point and its distance. */
export function closestPoint(q: Quad, p: Vec2): { t: number; point: Vec2; distance: number } {
  // Uniformly parameterised straight segment: exact projection.
  const chord = sub(q.p2, q.p0);
  const cl = dot(chord, chord);
  if (cl > 1e-12 && dist(q.p1, mid(q.p0, q.p2)) < 1e-9) {
    const t = Math.max(0, Math.min(1, dot(sub(p, q.p0), chord) / cl));
    const point = pointAt(q, t);
    return { t, point, distance: dist(point, p) };
  }
  const n = 32;
  let bestT = 0;
  let bestD = Infinity;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const d = dist(pointAt(q, t), p);
    if (d < bestD) {
      bestD = d;
      bestT = t;
    }
  }
  // Golden-section refinement in the bracketing interval.
  let lo = Math.max(0, bestT - 1 / n);
  let hi = Math.min(1, bestT + 1 / n);
  const g = (Math.sqrt(5) - 1) / 2;
  let x1 = hi - g * (hi - lo);
  let x2 = lo + g * (hi - lo);
  let f1 = dist(pointAt(q, x1), p);
  let f2 = dist(pointAt(q, x2), p);
  for (let i = 0; i < 40; i++) {
    if (f1 < f2) {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - g * (hi - lo);
      f1 = dist(pointAt(q, x1), p);
    } else {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + g * (hi - lo);
      f2 = dist(pointAt(q, x2), p);
    }
  }
  let t = (lo + hi) / 2;
  // Newton polish on d/dt |B(t) - p|^2 / 2 = (B - p) . B' = 0
  const b2 = secondDeriv(q);
  for (let i = 0; i < 4; i++) {
    const r = sub(pointAt(q, t), p);
    const d1 = derivAt(q, t);
    const f = dot(r, d1);
    const fp = dot(d1, d1) + dot(r, b2);
    if (fp <= 1e-12) break;
    const next = Math.max(0, Math.min(1, t - f / fp));
    if (dist(pointAt(q, next), p) > dist(pointAt(q, t), p)) break;
    t = next;
  }
  const point = pointAt(q, t);
  return { t, point, distance: dist(point, p) };
}

export interface CurveIntersection {
  /** Parameter on the first curve. */
  ta: number;
  /** Parameter on the second curve. */
  tb: number;
  point: Vec2;
}

/** All transversal intersections between two quadratics (tangential overlaps are not reported). */
export function intersectQuads(a: Quad, b: Quad): CurveIntersection[] {
  if (!bboxOverlap(bbox(a), bbox(b))) return [];
  const na = segmentsFor(a, 2);
  const nb = segmentsFor(b, 2);
  const pa = sample(a, na);
  const pb = sample(b, nb);
  const raw: CurveIntersection[] = [];
  for (let i = 0; i < na; i++) {
    for (let j = 0; j < nb; j++) {
      const hit = segmentIntersection(pa[i], pa[i + 1], pb[j], pb[j + 1]);
      if (!hit) continue;
      const guessA = (i + hit.u) / na;
      const guessB = (j + hit.v) / nb;
      const refined = refineIntersection(a, b, guessA, guessB);
      raw.push(refined ?? { ta: guessA, tb: guessB, point: pointAt(a, guessA) });
    }
  }
  // Polyline vertices shared by two sample segments can report the same hit twice.
  const out: CurveIntersection[] = [];
  for (const h of raw) {
    if (!out.some((o) => dist(o.point, h.point) < 1e-4)) out.push(h);
  }
  return out.sort((x, y) => x.ta - y.ta);
}

/** Newton iteration on F(s, t) = A(s) - B(t). */
function refineIntersection(a: Quad, b: Quad, s0: number, t0: number): CurveIntersection | null {
  let s = s0;
  let t = t0;
  for (let k = 0; k < 12; k++) {
    const f = sub(pointAt(a, s), pointAt(b, t));
    if (len(f) < 1e-10) break;
    const da = derivAt(a, s);
    const db = scale(derivAt(b, t), -1);
    const det = cross(da, db);
    if (Math.abs(det) < 1e-12) return null;
    // Solve [da db] [ds dt]^T = -f
    const ds = (-f.x * db.y + f.y * db.x) / det;
    const dt = (-da.x * f.y + da.y * f.x) / det;
    s = Math.max(0, Math.min(1, s + ds));
    t = Math.max(0, Math.min(1, t + dt));
  }
  const pA = pointAt(a, s);
  if (dist(pA, pointAt(b, t)) > 1e-6) return null;
  return { ta: s, tb: t, point: pA };
}

/** Proper or endpoint-touching intersection of segments p1p2 and p3p4. */
export function segmentIntersection(
  p1: Vec2,
  p2: Vec2,
  p3: Vec2,
  p4: Vec2,
): { u: number; v: number; point: Vec2 } | null {
  const r = sub(p2, p1);
  const s = sub(p4, p3);
  const denom = cross(r, s);
  if (Math.abs(denom) < 1e-12) return null; // parallel or collinear
  const qp = sub(p3, p1);
  const u = cross(qp, s) / denom;
  const v = cross(qp, r) / denom;
  const eps = 1e-9;
  if (u < -eps || u > 1 + eps || v < -eps || v > 1 + eps) return null;
  return { u, v, point: add(p1, scale(r, u)) };
}

// ---------------------------------------------------------------------------
// Polyline helpers used for lane markings and arrows.
// ---------------------------------------------------------------------------

export function polylineLength(pts: Vec2[]): number {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += dist(pts[i - 1], pts[i]);
  return l;
}

/** Points offset sideways from q by `offset` metres (positive = right of travel). */
export function offsetSamples(q: Quad, offset: number, segments = segmentsFor(q)): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    pts.push(add(pointAt(q, t), scale(normalAt(q, t), offset)));
  }
  return pts;
}

/** Cut `start` metres off the beginning and `end` metres off the end of a polyline. */
export function trimPolyline(pts: Vec2[], start: number, end: number): Vec2[] {
  const total = polylineLength(pts);
  if (start + end >= total) return [];
  const from = pointAlong(pts, start);
  const to = pointAlong(pts, total - end);
  const out: Vec2[] = [from.point];
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    acc += dist(pts[i - 1], pts[i]);
    if (acc > start && acc < total - end) out.push(pts[i]);
  }
  out.push(to.point);
  return out;
}

/** Point and unit tangent at arc-length s along a polyline (clamped). */
export function pointAlong(pts: Vec2[], s: number): { point: Vec2; tangent: Vec2 } {
  if (pts.length < 2) return { point: pts[0] ?? { x: 0, y: 0 }, tangent: { x: 1, y: 0 } };
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const seg = dist(pts[i - 1], pts[i]);
    if (acc + seg >= s || i === pts.length - 1) {
      const u = seg < 1e-12 ? 0 : Math.max(0, Math.min(1, (s - acc) / seg));
      return { point: lerp(pts[i - 1], pts[i], u), tangent: normalize(sub(pts[i], pts[i - 1])) };
    }
    acc += seg;
  }
  return { point: pts[pts.length - 1], tangent: { x: 1, y: 0 } };
}

/**
 * Approximate parallel curve at lateral distance d (positive = right of travel).
 * Offsets both end points along their normals and puts the control point where the offset
 * end tangents meet. Exact for straight segments, very close for gentle arcs.
 */
export function offsetQuad(q: Quad, d: number): Quad {
  const t0 = tangentAt(q, 0);
  const t2 = tangentAt(q, 1);
  const p0 = add(q.p0, scale(perp(t0), d));
  const p2 = add(q.p2, scale(perp(t2), d));
  if (isStraight(q)) return straightQuad(p0, p2);
  const den = cross(t0, t2);
  if (Math.abs(den) < 1e-9) return straightQuad(p0, p2);
  const s = cross(sub(p2, p0), t2) / den;
  return { p0, p1: add(p0, scale(t0, s)), p2 };
}
