import { describe, expect, it } from 'vitest';
import {
  Quad,
  arcLength,
  closestPoint,
  curvatureAt,
  intersectQuads,
  isStraight,
  minRadius,
  offsetSamples,
  pointAt,
  polylineLength,
  split,
  straightQuad,
  subCurve,
  tangentAt,
  trimPolyline,
} from '../src/model/curve';
import { dist } from '../src/model/vec';

// Parabola y = x(100 - x) / 100 over x in [0, 100]
const arc: Quad = { p0: { x: 0, y: 0 }, p1: { x: 50, y: 50 }, p2: { x: 100, y: 0 } };

describe('quadratic Bézier geometry', () => {
  it('evaluates endpoints and midpoint', () => {
    expect(pointAt(arc, 0)).toEqual({ x: 0, y: 0 });
    expect(pointAt(arc, 1)).toEqual({ x: 100, y: 0 });
    expect(pointAt(arc, 0.5)).toEqual({ x: 50, y: 25 });
  });

  it('straight segments have exact length and infinite radius', () => {
    const q = straightQuad({ x: 0, y: 0 }, { x: 30, y: 40 });
    expect(isStraight(q)).toBe(true);
    expect(arcLength(q)).toBe(50);
    expect(minRadius(q)).toBe(Infinity);
  });

  it('computes arc length of a curve', () => {
    // B(t) = (100t, 100t(1-t)) -> |B'| = 100 sqrt(1 + (1-2t)^2); substitute u = 1 - 2t.
    const F = (u: number) => 0.5 * (u * Math.sqrt(1 + u * u) + Math.asinh(u));
    const exact = 50 * (F(1) - F(-1));
    expect(arcLength(arc, 256)).toBeCloseTo(exact, 2);
  });

  it('tangents at the ends point at the control point', () => {
    const t0 = tangentAt(arc, 0);
    expect(t0.x).toBeCloseTo(Math.SQRT1_2);
    expect(t0.y).toBeCloseTo(Math.SQRT1_2);
    const t1 = tangentAt(arc, 1);
    expect(t1.x).toBeCloseTo(Math.SQRT1_2);
    expect(t1.y).toBeCloseTo(-Math.SQRT1_2);
  });

  it('minimum radius matches the apex curvature', () => {
    // At t=0.5: B' = (100, 0), B'' = (0, -200) -> r = 100^3 / (100 * 200) = 50
    expect(minRadius(arc)).toBeCloseTo(50, 6);
    expect(1 / Math.abs(curvatureAt(arc, 0.5))).toBeCloseTo(50, 6);
    for (let t = 0; t <= 1; t += 0.05) {
      expect(1 / Math.abs(curvatureAt(arc, t))).toBeGreaterThanOrEqual(50 - 1e-6);
    }
  });

  it('pulling the control point further makes a tighter curve', () => {
    const tight: Quad = { ...arc, p1: { x: 50, y: 150 } };
    expect(minRadius(tight)).toBeLessThan(minRadius(arc));
  });

  it('a control point behind the start folds back (zero radius)', () => {
    const folded: Quad = { p0: { x: 0, y: 0 }, p1: { x: -20, y: 0 }, p2: { x: 10, y: 0 } };
    expect(minRadius(folded)).toBe(0);
    expect(isStraight(folded)).toBe(false);
  });

  it('splits exactly with de Casteljau', () => {
    const [a, b] = split(arc, 0.3);
    expect(a.p2).toEqual(b.p0);
    expect(dist(a.p2, pointAt(arc, 0.3))).toBeLessThan(1e-12);
    for (const u of [0.25, 0.5, 0.75]) {
      expect(dist(pointAt(a, u), pointAt(arc, 0.3 * u))).toBeLessThan(1e-9);
      expect(dist(pointAt(b, u), pointAt(arc, 0.3 + 0.7 * u))).toBeLessThan(1e-9);
    }
  });

  it('extracts sub-curves', () => {
    const s = subCurve(arc, 0.2, 0.6);
    expect(dist(s.p0, pointAt(arc, 0.2))).toBeLessThan(1e-9);
    expect(dist(s.p2, pointAt(arc, 0.6))).toBeLessThan(1e-9);
    expect(dist(pointAt(s, 0.5), pointAt(arc, 0.4))).toBeLessThan(1e-9);
  });

  it('finds the closest point', () => {
    const c = closestPoint(arc, { x: 50, y: 40 });
    expect(c.t).toBeCloseTo(0.5, 5);
    expect(c.distance).toBeCloseTo(15, 5);
  });

  it('intersects a curve with a straight line', () => {
    const line = straightQuad({ x: 0, y: 10 }, { x: 100, y: 10 });
    const hits = intersectQuads(arc, line);
    expect(hits).toHaveLength(2);
    // x(100 - x) / 100 = 10 -> x = 50 ± sqrt(1500)
    expect(hits[0].point.x).toBeCloseTo(50 - Math.sqrt(1500), 6);
    expect(hits[1].point.x).toBeCloseTo(50 + Math.sqrt(1500), 6);
    for (const h of hits) expect(dist(pointAt(arc, h.ta), pointAt(line, h.tb))).toBeLessThan(1e-6);
  });

  it('reports no intersection for disjoint curves', () => {
    expect(intersectQuads(arc, straightQuad({ x: 0, y: 40 }, { x: 100, y: 40 }))).toHaveLength(0);
  });

  it('offsets to the right of travel (y-down world)', () => {
    const q = straightQuad({ x: 0, y: 0 }, { x: 10, y: 0 });
    expect(offsetSamples(q, 2)[0]).toEqual({ x: 0, y: 2 });
    for (const p of offsetSamples(arc, 3, 50)) expect(closestPoint(arc, p).distance).toBeCloseTo(3, 3);
  });

  it('trims polylines by arc length', () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ];
    const t = trimPolyline(pts, 2, 3);
    expect(t[0]).toEqual({ x: 2, y: 0 });
    expect(t[t.length - 1]).toEqual({ x: 10, y: 7 });
    expect(polylineLength(t)).toBeCloseTo(15, 9);
    expect(trimPolyline(pts, 15, 6)).toEqual([]);
  });
});
