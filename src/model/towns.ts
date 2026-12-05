/**
 * Towns: closed, hand-drawn outlines that divide the map into named territories. Each town is
 * drawn with a visible border and a faint tint. Towns are independent of districts (zoning).
 */
import type { Vec2 } from './vec';
import { pointInPolygon, polygonArea, selfIntersects } from './water';

export interface Town {
  id: string;
  uid: string;
  name: string;
  color: string;
  points: Vec2[];
}

/** Border colours handed out to new towns in turn. */
export const TOWN_COLORS: readonly string[] = ['#e8925f', '#5fa8e8', '#c478d6', '#d8c85a', '#5fd0b0', '#e86f8c'];

export const MIN_TOWN_AREA = 400;

export function cloneTown(t: Town): Town {
  return { id: t.id, uid: t.uid, name: t.name, color: t.color, points: t.points.map((p) => ({ x: p.x, y: p.y })) };
}

export function validateTown(points: Vec2[]): string[] {
  if (points.length < 3) return ['A town needs at least 3 points'];
  if (selfIntersects(points)) return ['Town border crosses itself'];
  if (Math.abs(polygonArea(points)) < MIN_TOWN_AREA) return [`Town too small (min ${MIN_TOWN_AREA} m²)`];
  return [];
}

export function townContains(t: Town, p: Vec2): boolean {
  return pointInPolygon(p, t.points);
}
