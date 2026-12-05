/**
 * Bridges: a road segment raised over water or over other roads.
 *
 * A bridge is an ordinary road edge flagged `bridge: true`, so routing, saving, merging and the
 * road-type rules all work as for any road. What makes it a bridge:
 *  - it must span something: cross water, or cross at least one road;
 *  - its two ends (abutments) must be on land and clear of the roads it crosses;
 *  - roads it crosses get NO junction (the crossing is grade-separated), and later roads that
 *    cross a bridge pass under or over it the same way; snapping never lands mid-span.
 * Bridges are one segment (straight or curved) with ends that connect like any road end.
 */
import { EdgeId, RoadNetwork } from './network';
import { closestPoint, intersectQuads, sample, straightQuad } from './curve';
import type { Quad } from './curve';
import { DEFAULT_RULES, PlacementPlan, PlacementResult, PlacementRules, SegmentRequest, applyPlan, planSegment } from './placement';
import { getRoadType } from '../config/roadTypes';

export interface BridgePlan {
  valid: boolean;
  errors: string[];
  /** The road underneath the bridge (for preview and apply). */
  plan: PlacementPlan;
  /** Roads the bridge passes over. */
  spannedEdgeIds: EdgeId[];
  /** Lakes / waterways the bridge passes over. */
  spannedWaterIds: string[];
}

const T_EPS = 1e-6;

export function planBridge(net: RoadNetwork, req: SegmentRequest, rules: PlacementRules = DEFAULT_RULES): BridgePlan {
  const type = getRoadType(req.typeId);
  const curve: Quad = req.control ? { p0: req.start.point, p1: req.control, p2: req.end.point } : straightQuad(req.start.point, req.end.point);

  // What the bridge passes over.
  const spannedEdgeIds: EdgeId[] = [];
  for (const e of net.edges.values()) {
    const hits = intersectQuads(curve, net.curveOf(e)).filter((h) => h.ta > T_EPS && h.ta < 1 - T_EPS);
    if (hits.length && !e.bridge) spannedEdgeIds.push(e.id);
  }
  const spannedWater = new Set<string>();
  for (const p of sample(curve, Math.max(8, Math.ceil(dist2(curve))))) {
    const w = net.waterAt(p);
    if (w) spannedWater.add(w.id);
  }

  // Plan the road itself without the roads it crosses, so they are not split into junctions.
  const anchoredOnSpanned = [req.start, req.end].some((a) => a.kind === 'edge' && spannedEdgeIds.includes(a.edgeId));
  const tmp = net.clone();
  for (const id of spannedEdgeIds) tmp.removeEdge(id, { pruneNodes: false, tombstone: false });
  for (const n of [...tmp.nodes.values()]) if (tmp.degree(n.id) === 0 && !anchoredOnNode(req, n.id)) tmp.removeNode(n.id);
  const plan = anchoredOnSpanned ? planSegment(new RoadNetwork(), { ...req, start: { kind: 'free', point: req.start.point }, end: { kind: 'free', point: req.end.point } }, rules) : planSegment(tmp, req, rules);

  const errors = [...plan.errors];
  if (anchoredOnSpanned) errors.push('A bridge must start and end beside the road it crosses, not on it');
  if (spannedEdgeIds.length === 0 && spannedWater.size === 0) errors.push('A bridge must cross water or a road');
  if ([req.start, req.end].some((a) => net.waterAt(a.point))) errors.push('Bridge ends must be on land');
  for (const id of spannedEdgeIds) {
    const e = net.getEdge(id);
    const clear = (type.width + net.widthOf(e)) / 2 + rules.clearance;
    const ec = net.curveOf(e);
    if ([req.start.point, req.end.point].some((p) => closestPoint(ec, p).distance < clear)) {
      errors.push('Bridge ends must land clear of the road it crosses');
      break;
    }
  }
  return { valid: errors.length === 0, errors: [...new Set(errors)], plan, spannedEdgeIds, spannedWaterIds: [...spannedWater] };
}

function anchoredOnNode(req: SegmentRequest, nodeId: string): boolean {
  return [req.start, req.end].some((a) => a.kind === 'node' && a.nodeId === nodeId);
}

const dist2 = (q: Quad) => Math.hypot(q.p2.x - q.p0.x, q.p2.y - q.p0.y);

/** Commit a valid bridge: the road is placed and flagged, and the roads below stay untouched. */
export function applyBridge(net: RoadNetwork, bp: BridgePlan): PlacementResult {
  if (!bp.valid) throw new Error(`Cannot apply invalid bridge: ${bp.errors.join('; ')}`);
  const res = applyPlan(net, bp.plan);
  for (const id of res.edgeIds) net.getEdge(id).bridge = true;
  return res;
}

