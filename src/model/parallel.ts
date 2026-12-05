/**
 * Parallel roads: add one beside an existing road, and re-offset every linked parallel road
 * when the gap changes. A parallel road is an ordinary edge with `parallelOf` pointing at the
 * road it mirrors; it always runs the opposite way, to the left of the source's direction.
 */
import { EdgeGeometry, EdgeId, NodeId, RoadEdge, RoadNetwork } from './network';
import {
  PlacementPlan,
  PlacementRules,
  SegmentRequest,
  applyPlan,
  parallelGapError,
  planSegment,
  twinCurve,
} from './placement';
import { Quad, isStraight } from './curve';
import { Vec2, cross, dist, normalize, sub, add, scale } from './vec';

export const hasParallelRoad = (net: RoadNetwork, id: EdgeId): boolean => {
  const e = net.edges.get(id);
  if (!e) return false;
  if (e.parallelOf && net.edges.has(e.parallelOf)) return true;
  for (const o of net.edges.values()) if (o.parallelOf === id) return true;
  return false;
};

export interface AddParallelPlan {
  valid: boolean;
  errors: string[];
  plan?: PlacementPlan;
}

/** Plan a parallel road beside an existing edge at the current gap. */
export function planAddParallel(net: RoadNetwork, edgeId: EdgeId, rules: PlacementRules): AddParallelPlan {
  const e = net.getEdge(edgeId);
  if (hasParallelRoad(net, edgeId)) return { valid: false, errors: ['This road already has a parallel road'] };
  if (!(rules.parallelGap >= rules.minParallelGap)) return { valid: false, errors: [parallelGapError(rules)] };
  const curve = net.curveOf(e);
  const q = twinCurve(curve, e.typeId, rules);
  const req: SegmentRequest = {
    start: { kind: 'free', point: q.p0 },
    end: { kind: 'free', point: q.p2 },
    control: isStraight(curve) ? undefined : q.p1,
    typeId: e.typeId,
  };
  const plan = planSegment(net, req, rules);
  if (!plan.valid) return { valid: false, errors: plan.errors.map((m) => `Parallel road: ${m}`), plan };
  return { valid: true, errors: [], plan };
}

export function applyAddParallel(net: RoadNetwork, edgeId: EdgeId, p: AddParallelPlan): EdgeId[] {
  if (!p.valid || !p.plan) throw new Error(`Cannot add parallel road: ${p.errors.join('; ')}`);
  const res = applyPlan(net, p.plan);
  if (res.edgeIds.length === 1) net.getEdge(res.edgeIds[0]).parallelOf = edgeId;
  return res.edgeIds;
}

export interface RegeneratePlan {
  valid: boolean;
  errors: string[];
  /** Parallel roads whose offset changes. */
  changed: number;
  moves: Map<NodeId, Vec2>;
  geometry: Map<EdgeId, EdgeGeometry>;
}

const lineOf = (q: Quad) => ({ p: q.p0, d: normalize(sub(q.p2, q.p0)) });

function intersectLines(a: { p: Vec2; d: Vec2 }, b: { p: Vec2; d: Vec2 }): Vec2 | undefined {
  const den = cross(a.d, b.d);
  if (Math.abs(den) < 1e-3) return undefined;
  return add(a.p, scale(a.d, cross(sub(b.p, a.p), b.d) / den));
}

/** Work out where every linked parallel road must move to match `rules.parallelGap`. */
export function planRegenerate(net: RoadNetwork, rules: PlacementRules): RegeneratePlan {
  const out: RegeneratePlan = { valid: true, errors: [], changed: 0, moves: new Map(), geometry: new Map() };
  if (!(rules.parallelGap >= rules.minParallelGap)) {
    return { ...out, valid: false, errors: [parallelGapError(rules)] };
  }
  const twins: { edge: RoadEdge; q: Quad }[] = [];
  for (const edge of net.edges.values()) {
    const src = edge.parallelOf ? net.edges.get(edge.parallelOf) : undefined;
    if (!src) continue;
    twins.push({ edge, q: twinCurve(net.curveOf(src), src.typeId, rules) });
  }
  const byId = new Map(twins.map((t) => [t.edge.id, t]));

  // Where each node should sit. Nodes shared with ordinary roads stay put.
  const nodeIds = new Set(twins.flatMap((t) => [t.edge.start, t.edge.end]));
  for (const nodeId of nodeIds) {
    const here = net.edgesAt(nodeId);
    const mine = here.filter((e) => byId.has(e.id));
    if (mine.length !== here.length) continue;
    const ends = mine.map((e) => {
      const t = byId.get(e.id)!;
      return { t, pos: e.start === nodeId ? t.q.p0 : t.q.p2 };
    });
    let pos = ends[0].pos;
    if (ends.length === 2 && ends.every((x) => isStraight(x.t.q))) {
      const m = intersectLines(lineOf(ends[0].t.q), lineOf(ends[1].t.q));
      // Chained corner: meet where the two offset lines cross (if that is a sane distance away).
      if (m && dist(m, ends[0].pos) < 4 * (rules.parallelGap + 20)) pos = m;
    }
    if (dist(pos, net.getNode(nodeId).pos) > 1e-9) out.moves.set(nodeId, pos);
  }
  for (const { edge, q } of twins) {
    const next: EdgeGeometry = isStraight(q) ? { kind: 'straight' } : { kind: 'curve', control: q.p1 };
    const prev = edge.geometry;
    const same =
      prev.kind === next.kind && (prev.kind === 'straight' || (next.kind === 'curve' && dist(prev.control, next.control) < 1e-9));
    if (!same) out.geometry.set(edge.id, next);
  }
  out.changed = new Set([
    ...out.geometry.keys(),
    ...twins.filter((t) => out.moves.has(t.edge.start) || out.moves.has(t.edge.end)).map((t) => t.edge.id),
  ]).size;
  if (out.changed === 0) return out;

  // Validate the re-offset roads against everything else before touching the network.
  const moved = net.clone();
  applyRegenerate(moved, out);
  for (const { edge } of twins) {
    const test = moved.clone();
    const e = test.getEdge(edge.id);
    test.removeEdge(edge.id, { pruneNodes: false });
    const plan = planSegment(
      test,
      {
        start: { kind: 'node', nodeId: e.start, point: test.getNode(e.start).pos },
        end: { kind: 'node', nodeId: e.end, point: test.getNode(e.end).pos },
        control: e.geometry.kind === 'curve' ? e.geometry.control : undefined,
        typeId: e.typeId,
      },
      rules,
    );
    for (const m of plan.errors) if (!out.errors.includes(`Parallel road: ${m}`)) out.errors.push(`Parallel road: ${m}`);
    if (plan.valid && plan.connections.length > 2) out.errors.push('Parallel road would cross another road');
  }
  out.valid = out.errors.length === 0;
  return out;
}

export function applyRegenerate(net: RoadNetwork, plan: RegeneratePlan): void {
  for (const [id, pos] of plan.moves) net.getNode(id).pos = { ...pos };
  for (const [id, g] of plan.geometry) net.setEdgeGeometry(id, g);
}
