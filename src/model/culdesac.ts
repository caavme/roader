/**
 * Cul-de-sacs: a dead-end road ending in a round turnaround.
 *
 * The turnaround is a ring of TURNAROUND_SEGMENTS curved edges (quadratic arcs) around a central
 * island, joined to the stem road at the ring node facing it. Everything is ordinary network
 * nodes and edges (so routing, rendering, snapping, saving and merging just work); ring edges are
 * flagged `turnaround: true`. Only two-way road types can end in a cul-de-sac.
 */
import { getRoadType } from '../config/roadTypes';
import { NodeId, RoadNetwork } from './network';
import { DEFAULT_RULES, PlacementPlan, PlacementRules, applyPlan, planSegment } from './placement';
import type { SnapResult } from './snapping';
import { Vec2, add, dist, normalize, scale, sub } from './vec';

export const TURNAROUND_SEGMENTS = 6;
/** Smallest turnaround centreline radius (m). */
export const MIN_TURNAROUND_RADIUS = 14;

/** Centreline radius of the turnaround ring: big enough for the road's width and curve rules. */
export function turnaroundRadius(typeId: string): number {
  const t = getRoadType(typeId);
  return Math.max(MIN_TURNAROUND_RADIUS, 1.3 * t.width, 1.25 * t.minRadius);
}

export interface CulDeSacPlan {
  valid: boolean;
  errors: string[];
  typeId: string;
  center: Vec2;
  radius: number;
  stem: PlacementPlan;
  ring: PlacementPlan[];
}

export interface CulDeSacResult {
  stemEdgeIds: string[];
  ringEdgeIds: string[];
  startNodeId: NodeId;
}

/**
 * Plan a cul-de-sac from `start` (snapped like any road start) to a turnaround centred on `center`.
 * Planning is side-effect free.
 */
export function planCulDeSac(
  net: RoadNetwork,
  start: SnapResult,
  center: Vec2,
  typeId: string,
  rules: PlacementRules = DEFAULT_RULES,
): CulDeSacPlan {
  const radius = turnaroundRadius(typeId);
  const work = net.clone();
  const { stem, ring } = build(work, start, center, typeId, rules);
  const errors: string[] = [];
  if (getRoadType(typeId).direction !== 'two-way') errors.push('Cul-de-sacs need a two-way road type');
  errors.push(...stem.errors);
  for (const r of ring) errors.push(...r.errors.map((e) => `Turnaround: ${e}`));
  return { valid: errors.length === 0, errors: [...new Set(errors)], typeId, center: { ...center }, radius, stem, ring };
}

export function applyCulDeSac(net: RoadNetwork, plan: CulDeSacPlan, rules: PlacementRules = DEFAULT_RULES): CulDeSacResult {
  if (!plan.valid) throw new Error(`Cannot apply invalid cul-de-sac: ${plan.errors.join('; ')}`);
  const start = plan.stem.connections[0];
  const anchor: SnapResult =
    start.kind === 'node'
      ? { kind: 'node', nodeId: start.nodeId, point: start.point }
      : start.kind === 'split'
        ? { kind: 'edge', edgeId: start.edgeId, t: start.edgeT, point: start.point }
        : { kind: 'free', point: start.point };
  const out = build(net, anchor, plan.center, plan.typeId, rules);
  if (!out.result) throw new Error('Cul-de-sac became invalid while applying');
  return out.result;
}

/** Plan and apply the stem, then each ring arc, on `net`; stops at the first invalid piece. */
function build(net: RoadNetwork, start: SnapResult, center: Vec2, typeId: string, rules: PlacementRules) {
  const radius = turnaroundRadius(typeId);
  const dir = normalize(sub(center, start.point));
  const join = sub(center, scale(dir, radius));
  const stem = planSegment(net, { start, end: { kind: 'free', point: join }, typeId }, rules);
  const ring: PlacementPlan[] = [];
  if (!stem.valid || !(dist(start.point, center) > radius)) {
    if (stem.valid) stem.errors.push('Too short');
    stem.valid = false;
    return { stem, ring };
  }
  const stemRes = applyPlan(net, stem);
  const joinNode = stemRes.endNodeId;
  const a0 = Math.atan2(join.y - center.y, join.x - center.x);
  const step = (2 * Math.PI) / TURNAROUND_SEGMENTS;
  const at = (a: number, r = radius) => add(center, { x: r * Math.cos(a), y: r * Math.sin(a) });
  const ringEdgeIds: string[] = [];
  let from: SnapResult = { kind: 'node', nodeId: joinNode, point: { ...join } };
  for (let k = 0; k < TURNAROUND_SEGMENTS; k++) {
    const last = k === TURNAROUND_SEGMENTS - 1;
    const to: SnapResult = last
      ? { kind: 'node', nodeId: joinNode, point: { ...join } }
      : { kind: 'free', point: at(a0 + (k + 1) * step) };
    // Control point where the arc's end tangents meet.
    const control = at(a0 + (k + 0.5) * step, radius / Math.cos(step / 2));
    const plan = planSegment(net, { start: from, end: to, control, typeId }, rules);
    ring.push(plan);
    if (!plan.valid) return { stem, ring };
    const res = applyPlan(net, plan);
    for (const id of res.edgeIds) {
      net.getEdge(id).turnaround = true;
      ringEdgeIds.push(id);
    }
    from = { kind: 'node', nodeId: res.endNodeId, point: { ...net.getNode(res.endNodeId).pos } };
  }
  return { stem, ring, result: { stemEdgeIds: stemRes.edgeIds, ringEdgeIds, startNodeId: stemRes.startNodeId } };
}
