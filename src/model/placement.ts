/**
 * Road placement planning. `planSegment` turns a requested segment (two snapped anchors and an
 * optional curve control point) into a plan: where it will connect to the existing network,
 * which existing roads it splits, and whether it is legal. `applyPlan` commits it.
 *
 * Planning is side-effect free, so the editor can call it on every mouse move for the live
 * preview and the valid/invalid colour.
 */
import { getRoadType } from '../config/roadTypes';
import {
  Quad,
  arcLength,
  bbox,
  bboxOverlap,
  closestPoint,
  intersectQuads,
  isStraight,
  minRadius,
  offsetQuad,
  pointAt,
  reverseQuad,
  sample,
  straightQuad,
  subCurve,
  tangentAt,
} from './curve';
import type { EdgeGeometry, EdgeId, NodeId, RoadNetwork } from './network';
import { SnapResult, snapPoint } from './snapping';
import { Vec2, add, angleBetween, cross, dist, normalize, scale, sub } from './vec';

export interface PlacementRules {
  /** Shortest allowed edge, also the minimum spacing between junctions (m). */
  minSegmentLength: number;
  /** Smallest angle allowed between two roads meeting at a junction (degrees). */
  minAngleDeg: number;
  /** A new road passing within this distance of an existing node connects to it (m). */
  connectTolerance: number;
  /** Required centreline spacing between unconnected roads, as a multiple of their half-widths. */
  clearance: number;
  /**
   * Minimum centreline spacing (m) between two roughly parallel one-way roads that are drawn
   * by hand. Applies only when both roads are one-way; lets them sit side by side.
   */
  minParallelSpacing: number;
  /**
   * The user-adjustable "parallel gap": clear space (m) between the paved edges of a road and
   * its parallel road. The parallel road's centreline sits at (road width + parallelGap).
   */
  parallelGap: number;
  /** Smallest allowed parallelGap (m). 0 puts the two roads edge to edge. */
  minParallelGap: number;
}

export const DEFAULT_RULES: PlacementRules = {
  minSegmentLength: 4,
  minAngleDeg: 20,
  connectTolerance: 0.75,
  clearance: 1,
  minParallelSpacing: 4,
  parallelGap: 2,
  minParallelGap: 0,
};

export interface SegmentRequest {
  start: SnapResult;
  end: SnapResult;
  /** Bézier control point; omit for a straight segment. */
  control?: Vec2;
  typeId: string;
}

export type Connection =
  | { kind: 'node'; t: number; point: Vec2; nodeId: NodeId }
  | { kind: 'split'; t: number; point: Vec2; edgeId: EdgeId; edgeT: number }
  | { kind: 'new'; t: number; point: Vec2 };

export interface PlacementPlan {
  valid: boolean;
  errors: string[];
  typeId: string;
  curve: Quad;
  straight: boolean;
  length: number;
  minRadius: number;
  /** Sorted by t along the new road; first is the start (t=0), last is the end (t=1). */
  connections: Connection[];
}

export interface PlacementResult {
  edgeIds: EdgeId[];
  startNodeId: NodeId;
  endNodeId: NodeId;
}

const T_EPS = 1e-6;

function resolveAnchor(net: RoadNetwork, a: SnapResult, t: number): Connection {
  switch (a.kind) {
    case 'node':
      return { kind: 'node', t, point: { ...net.getNode(a.nodeId).pos }, nodeId: a.nodeId };
    case 'edge':
      return { kind: 'split', t, point: pointAt(net.curveOf(a.edgeId), a.t), edgeId: a.edgeId, edgeT: a.t };
    default: {
      const existing = net.findNodeAt(a.point, 1e-3);
      if (existing) return { kind: 'node', t, point: { ...existing.pos }, nodeId: existing.id };
      return { kind: 'new', t, point: { ...a.point } };
    }
  }
}

/** Edges an existing-network connection point belongs to. */
function involvedEdges(net: RoadNetwork, c: Connection): EdgeId[] {
  if (c.kind === 'node') return net.edgesAt(c.nodeId).map((e) => e.id);
  if (c.kind === 'split') return [c.edgeId];
  return [];
}

export function planSegment(net: RoadNetwork, req: SegmentRequest, rules: PlacementRules = DEFAULT_RULES): PlacementPlan {
  const type = getRoadType(req.typeId);
  const errors = new Set<string>();
  const start = resolveAnchor(net, req.start, 0);
  const end = resolveAnchor(net, req.end, 1);
  const curve: Quad = req.control
    ? { p0: start.point, p1: req.control, p2: end.point }
    : straightQuad(start.point, end.point);
  const straight = !req.control || isStraight(curve);
  const plan: PlacementPlan = {
    valid: false,
    errors: [],
    typeId: req.typeId,
    curve,
    straight,
    length: arcLength(curve),
    minRadius: straight ? Infinity : minRadius(curve),
    connections: [start, end],
  };
  const finish = () => {
    plan.errors = [...errors];
    plan.valid = errors.size === 0;
    return plan;
  };

  if (start.kind === 'node' && end.kind === 'node' && start.nodeId === end.nodeId) {
    errors.add('Start and end are the same node');
    return finish();
  }
  if (dist(start.point, end.point) < rules.minSegmentLength || plan.length < rules.minSegmentLength) {
    errors.add(`Too short (min ${rules.minSegmentLength} m)`);
    return finish();
  }
  if (!straight && plan.minRadius < type.minRadius) {
    errors.add(`Curve too tight (min radius ${type.minRadius} m)`);
  }

  // --- Find where the new road meets the existing network ---------------------------------
  const interior: Connection[] = [];
  const anchorNodeIds = new Set([start, end].flatMap((c) => (c.kind === 'node' ? [c.nodeId] : [])));
  for (const n of net.nodes.values()) {
    if (anchorNodeIds.has(n.id)) continue;
    const c = closestPoint(curve, n.pos);
    if (c.distance < rules.connectTolerance && c.t > T_EPS && c.t < 1 - T_EPS) {
      interior.push({ kind: 'node', t: c.t, point: { ...n.pos }, nodeId: n.id });
    }
  }
  const nearConnections = () => [start, end, ...interior];
  const bridgeCrossings: { edgeId: EdgeId; point: Vec2 }[] = [];
  const curveBox = bbox(curve);
  for (const e of net.edges.values()) {
    const ec = net.curveOf(e);
    if (!bboxOverlap(curveBox, bbox(ec, rules.connectTolerance))) continue;
    // Crossing a bridge is grade-separated: no junction, and no clearance check there.
    if (e.bridge) {
      for (const hit of intersectQuads(curve, ec)) bridgeCrossings.push({ edgeId: e.id, point: hit.point });
      continue;
    }
    for (const hit of intersectQuads(curve, ec)) {
      const alreadyJoined = nearConnections().some(
        (c) => involvedEdges(net, c).includes(e.id) && dist(c.point, hit.point) < rules.connectTolerance,
      );
      if (alreadyJoined) continue;
      interior.push({ kind: 'split', t: hit.ta, point: hit.point, edgeId: e.id, edgeT: hit.tb });
    }
  }
  interior.sort((a, b) => a.t - b.t);
  plan.connections = [start, ...interior.filter((c) => c.t > T_EPS && c.t < 1 - T_EPS), end];
  const conns = plan.connections;

  // --- Junction spacing along the new road ------------------------------------------------
  for (let i = 0; i + 1 < conns.length; i++) {
    const l = arcLength(subCurve(curve, conns[i].t, conns[i + 1].t));
    if (l < rules.minSegmentLength) errors.add('Too close to an existing junction');
  }

  // --- Junction spacing along split roads -------------------------------------------------
  const splitsByEdge = new Map<EdgeId, number[]>();
  for (const c of conns) {
    if (c.kind !== 'split') continue;
    if (!splitsByEdge.has(c.edgeId)) splitsByEdge.set(c.edgeId, []);
    splitsByEdge.get(c.edgeId)!.push(c.edgeT);
  }
  for (const [edgeId, ts] of splitsByEdge) {
    const ec = net.curveOf(edgeId);
    const all = [0, ...ts.sort((a, b) => a - b), 1];
    for (let i = 0; i + 1 < all.length; i++) {
      if (arcLength(subCurve(ec, all[i], all[i + 1])) < rules.minSegmentLength) {
        errors.add('Too close to the end of an existing road');
      }
    }
  }

  // --- Junction angles --------------------------------------------------------------------
  const minAngle = (rules.minAngleDeg * Math.PI) / 180;
  for (const c of conns) {
    const tan = tangentAt(curve, c.t);
    const newDirs = c.t <= T_EPS ? [tan] : c.t >= 1 - T_EPS ? [scale(tan, -1)] : [tan, scale(tan, -1)];
    let existingDirs: Vec2[] = [];
    if (c.kind === 'node') {
      existingDirs = net.edgesAt(c.nodeId).map((e) => net.outgoingDirection(e, c.nodeId));
    } else if (c.kind === 'split') {
      const et = tangentAt(net.curveOf(c.edgeId), c.edgeT);
      existingDirs = [et, scale(et, -1)];
    }
    for (const nd of newDirs) {
      for (const ed of existingDirs) {
        if (angleBetween(nd, ed) < minAngle) errors.add(`Junction angle too sharp (min ${rules.minAngleDeg}°)`);
      }
    }
  }

  // --- Clearance from roads it does not connect to ----------------------------------------
  const samples = sample(curve, Math.max(4, Math.min(200, Math.ceil(plan.length))));
  for (const e of net.edges.values()) {
    const ew = net.widthOf(e);
    const minSep = (rules.clearance * (type.width + ew)) / 2;
    const ec = net.curveOf(e);
    if (!bboxOverlap(curveBox, bbox(ec, minSep))) continue;
    const related = conns.filter((c) => involvedEdges(net, c).includes(e.id)).map((c) => c.point);
    for (const x of bridgeCrossings) if (x.edgeId === e.id) related.push(x.point);
    const exclusion = minSep / Math.sin(minAngle) + rules.connectTolerance;
    // One-way next to one-way: parallel roads may sit closer together than the normal clearance.
    const bothOneWay = type.direction === 'one-way' && getRoadType(e.typeId).direction === 'one-way';
    const parallelSep = Math.min(minSep, rules.minParallelSpacing);
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i];
      if (related.some((r) => dist(r, p) < exclusion)) continue;
      const near = closestPoint(ec, p);
      // Tolerance: a parallel road placed exactly edge to edge measures minSep minus rounding error.
      if (near.distance >= minSep - 1e-6) continue;
      if (bothOneWay && near.distance >= parallelSep) {
        const a = angleBetween(tangentAt(curve, i / (samples.length - 1)), tangentAt(ec, near.t));
        if (a <= minAngle || Math.PI - a <= minAngle) continue;
      }
      errors.add(
        bothOneWay && near.distance < parallelSep
          ? `One-ways need ${rules.minParallelSpacing} m between centrelines`
          : 'Too close to another road',
      );
      break;
    }
  }

  return finish();
}

/** Commit a valid plan to the network. Throws if the plan is invalid. */
export function applyPlan(net: RoadNetwork, plan: PlacementPlan): PlacementResult {
  if (!plan.valid) throw new Error(`Cannot apply invalid placement: ${plan.errors.join('; ')}`);
  const nodeFor = new Map<Connection, NodeId>();

  // Split existing edges, highest parameter first so earlier parameters stay on the first half.
  const splitsByEdge = new Map<EdgeId, Extract<Connection, { kind: 'split' }>[]>();
  for (const c of plan.connections) {
    if (c.kind !== 'split') continue;
    if (!splitsByEdge.has(c.edgeId)) splitsByEdge.set(c.edgeId, []);
    splitsByEdge.get(c.edgeId)!.push(c);
  }
  for (const [edgeId, list] of splitsByEdge) {
    list.sort((a, b) => b.edgeT - a.edgeT);
    let current = edgeId;
    let span = 1;
    for (const c of list) {
      const r = net.splitEdge(current, c.edgeT / span);
      nodeFor.set(c, r.node.id);
      current = r.first.id;
      span = c.edgeT;
    }
  }
  for (const c of plan.connections) {
    if (c.kind === 'node') nodeFor.set(c, c.nodeId);
    else if (c.kind === 'new') nodeFor.set(c, net.addNode(c.point).id);
  }

  const edgeIds: EdgeId[] = [];
  const conns = plan.connections;
  for (let i = 0; i + 1 < conns.length; i++) {
    const a = conns[i];
    const b = conns[i + 1];
    const geometry: EdgeGeometry = plan.straight
      ? { kind: 'straight' }
      : { kind: 'curve', control: subCurve(plan.curve, a.t, b.t).p1 };
    edgeIds.push(net.addEdge(nodeFor.get(a)!, nodeFor.get(b)!, plan.typeId, geometry).id);
  }
  return { edgeIds, startNodeId: nodeFor.get(conns[0])!, endNodeId: nodeFor.get(conns[conns.length - 1])! };
}

/** Plan and apply in one step; returns the plan and, if valid, the result. */
export function placeSegment(net: RoadNetwork, req: SegmentRequest, rules: PlacementRules = DEFAULT_RULES) {
  const plan = planSegment(net, req, rules);
  return { plan, result: plan.valid ? applyPlan(net, plan) : undefined };
}

/**
 * Check re-shaping an existing edge with a new control point (undefined = straighten).
 * The reshaped road may not create new junctions.
 */
export function planReshape(
  net: RoadNetwork,
  edgeId: EdgeId,
  control: Vec2 | undefined,
  rules: PlacementRules = DEFAULT_RULES,
): PlacementPlan {
  const edge = net.getEdge(edgeId);
  const tmp = net.clone();
  tmp.removeEdge(edgeId, { pruneNodes: false });
  const plan = planSegment(
    tmp,
    {
      start: { kind: 'node', nodeId: edge.start, point: net.getNode(edge.start).pos },
      end: { kind: 'node', nodeId: edge.end, point: net.getNode(edge.end).pos },
      control,
      typeId: edge.typeId,
    },
    rules,
  );
  if (plan.connections.length > 2) {
    plan.errors.push('Reshaped road would cross another road');
    plan.valid = false;
  }
  return plan;
}

/**
 * Check replacing the type of existing edges in place. Geometry and nodes stay, so junctions and
 * connections are untouched; each edge is re-validated with its new type (min radius, and
 * clearance from neighbouring roads, which matters when the new type is wider or two-way).
 */
export function planRetype(
  net: RoadNetwork,
  edgeIds: EdgeId[],
  typeId: string,
  rules: PlacementRules = DEFAULT_RULES,
): { valid: boolean; errors: string[] } {
  getRoadType(typeId);
  const tmp = net.clone();
  const errors = new Set<string>();
  for (const id of edgeIds) {
    const edge = tmp.getEdge(id);
    if (edge.typeId === typeId) continue;
    const geom = edge.geometry;
    const start = { kind: 'node' as const, nodeId: edge.start, point: tmp.getNode(edge.start).pos };
    const end = { kind: 'node' as const, nodeId: edge.end, point: tmp.getNode(edge.end).pos };
    const control = geom.kind === 'curve' ? geom.control : undefined;
    const probe = tmp.clone();
    probe.removeEdge(id, { pruneNodes: false });
    const plan = planSegment(probe, { start, end, control, typeId }, rules);
    plan.errors.forEach((e) => errors.add(e));
    if (plan.connections.length > 2) errors.add('Road would cross another road');
    tmp.setEdgeType(id, typeId);
  }
  return { valid: errors.size === 0, errors: [...errors] };
}

export function applyReshape(net: RoadNetwork, edgeId: EdgeId, plan: PlacementPlan): void {
  if (!plan.valid) throw new Error('Cannot apply invalid reshape');
  net.setEdgeGeometry(edgeId, plan.straight ? { kind: 'straight' } : { kind: 'curve', control: plan.curve.p1 });
}

// ---------------------------------------------------------------------------------------------
// Paired placement: a one-way road is placed together with a parallel one-way running the
// opposite way (a dual carriageway). The pair sits on the left of the placed road's direction of
// travel, so traffic keeps to the right on both.
// ---------------------------------------------------------------------------------------------

export interface PairOptions {
  /** Also place the parallel opposite-direction road (ignored for two-way types). */
  pair: boolean;
  /**
   * Node to reuse as the counterpart's end, so chained pairs join up. This is the start node of
   * the previous counterpart, which sits next to this road's start.
   */
  chainNodeId?: NodeId;
  /** Highways only: also place a 2-lane outer road along each side (default off). */
  outerRoads?: boolean;
  /** End nodes of the previous outer roads, so a chain of highway segments keeps them joined. */
  outerChain?: { right?: NodeId; left?: NodeId };
}

export interface PairedPlan {
  valid: boolean;
  errors: string[];
  primary: PlacementPlan;
  /** The opposite-direction road, planned against the network as it will be after `primary`. */
  counter?: PlacementPlan;
  counterReq?: SegmentRequest;
  /** Chained corner: slide the previous counterpart's end node here so both roads meet cleanly. */
  moveNode?: { id: NodeId; pos: Vec2 };
  /** Outer roads beside a highway, planned against the network after the highway (and pair). */
  outer?: OuterRoadPlan[];
  outerChain?: PairOptions['outerChain'];
  /** Chained corners: slide the previous outer roads' end nodes here before anything else. */
  outerMoves?: { id: NodeId; pos: Vec2 }[];
  rules: PlacementRules;
}

export interface OuterRoadPlan {
  side: 'right' | 'left';
  plan: PlacementPlan;
  req: SegmentRequest;
}

export interface PairedResult {
  primary: PlacementResult;
  counter?: PlacementResult;
  outer?: { side: 'right' | 'left'; result: PlacementResult }[];
}

/** Road type that can get outer roads, and the type of those outer roads. */
export const HIGHWAY_TYPE_ID = 'highway';
export const OUTER_ROAD_TYPE_ID = 'two-lane';
/** Clear space between a highway carriageway's edge and its outer road's edge (m). */
export const OUTER_ROAD_GAP = 10;

/** Centreline distance from a highway carriageway to its outer road. */
export function outerRoadOffset(typeId: string = HIGHWAY_TYPE_ID): number {
  return getRoadType(typeId).width / 2 + OUTER_ROAD_GAP + getRoadType(OUTER_ROAD_TYPE_ID).width / 2;
}

export function centrelineSpacing(typeId: string, rules: PlacementRules): number {
  return getRoadType(typeId).width + rules.parallelGap;
}

export const parallelGapError = (rules: PlacementRules) =>
  `Parallel gap must be at least ${rules.minParallelGap} m`;

/** Centreline of the parallel road: offset to the left of travel and reversed (opposite way). */
export function twinCurve(curve: Quad, typeId: string, rules: PlacementRules): Quad {
  return reverseQuad(offsetQuad(curve, -centrelineSpacing(typeId, rules)));
}

export function planPaired(
  net: RoadNetwork,
  req: SegmentRequest,
  rules: PlacementRules = DEFAULT_RULES,
  opts: PairOptions = { pair: false },
): PairedPlan {
  const moves = opts.outerRoads && req.typeId === HIGHWAY_TYPE_ID ? outerChainMoves(net, req, rules, opts) : [];
  if (moves.length > 0) {
    // Mitre the previous outer roads first, so the new highway cannot clip the inner one.
    const moved = net.clone();
    for (const m of moves) moved.getNode(m.id).pos = { ...m.pos };
    const plan = planPairedOn(moved, req, rules, opts);
    if (plan.valid) return { ...plan, outerMoves: moves };
  }
  return planPairedOn(net, req, rules, opts);
}

function planPairedOn(net: RoadNetwork, req: SegmentRequest, rules: PlacementRules, opts: PairOptions): PairedPlan {
  const primary = planSegment(net, req, rules);
  const result: PairedPlan = { valid: primary.valid, errors: primary.errors, primary, rules };
  const wantOuter = !!opts.outerRoads && req.typeId === HIGHWAY_TYPE_ID;
  if (!primary.valid) return result;
  if (!opts.pair || getRoadType(req.typeId).direction !== 'one-way') {
    if (wantOuter) addOuterRoads(net, result, opts);
    return result;
  }

  if (!(rules.parallelGap >= rules.minParallelGap)) {
    result.valid = false;
    result.errors = [parallelGapError(rules)];
    return result;
  }

  // Counterpart: offset to the left of travel, then reversed so it runs the opposite way.
  const q = twinCurve(primary.curve, req.typeId, rules);
  const chainNode = opts.chainNodeId && net.nodes.has(opts.chainNodeId) ? opts.chainNodeId : undefined;

  const attempt = (end: SnapResult, moveNode?: PairedPlan['moveNode']) => {
    const counterReq: SegmentRequest = {
      start: { kind: 'free', point: q.p0 },
      end,
      control: primary.straight ? undefined : q.p1,
      typeId: req.typeId,
    };
    const after = net.clone();
    if (moveNode) after.getNode(moveNode.id).pos = { ...moveNode.pos };
    applyPlan(after, primary);
    return { counterReq, moveNode, counter: planSegment(after, counterReq, rules) };
  };

  const candidates: ReturnType<typeof attempt>[] = [];
  if (chainNode) {
    const miter = cornerMiter(net, chainNode, q, primary.straight, rules);
    if (miter) candidates.push(attempt({ kind: 'node', nodeId: chainNode, point: miter }, { id: chainNode, pos: miter }));
    candidates.push(attempt({ kind: 'node', nodeId: chainNode, point: { ...net.getNode(chainNode).pos } }));
  }
  candidates.push(attempt({ kind: 'free', point: q.p2 }));

  const best = candidates.find((c) => c.counter.valid) ?? candidates[0];
  result.counter = best.counter;
  result.counterReq = best.counterReq;
  result.moveNode = best.moveNode;
  if (!best.counter.valid) {
    result.valid = false;
    result.errors = best.counter.errors.map((e) => `Parallel road: ${e}`);
    return result;
  }
  if (wantOuter) addOuterRoads(net, result, opts);
  return result;
}

/** Apply the highway (and its pair) of a plan to `net`; shared by planning and applying. */
function applyCarriageways(net: RoadNetwork, plan: PairedPlan): PairedResult {
  if (plan.moveNode) net.getNode(plan.moveNode.id).pos = { ...plan.moveNode.pos };
  const primary = applyPlan(net, plan.primary);
  if (!plan.counterReq) return { primary };
  return { primary, counter: applyPlan(net, planSegment(net, plan.counterReq, plan.rules)) };
}

function addOuterRoads(net: RoadNetwork, result: PairedPlan, opts: PairOptions): void {
  result.outerChain = opts.outerChain;
  const after = net.clone();
  result.outer = placeOuterRoads(after, result, applyCarriageways(after, result)).map((o) => o.planned);
  const bad = result.outer.find((o) => !o.plan.valid);
  if (bad) {
    result.valid = false;
    result.errors = bad.plan.errors.map((e) => `Outer road: ${e}`);
  }
}

/**
 * Plan and apply both outer roads on `net`, which already holds the highway (and its pair).
 * Both run the same way as the highway: one offset to its right, one to the left of the whole
 * carriageway (outside the opposite-direction pair when there is one). Ends join an existing
 * node or road they land on, or the previous outer road when chaining; otherwise they end free.
 * Roads they cross get junctions, like any placed road. Stops at the first invalid one.
 */
function placeOuterRoads(net: RoadNetwork, plan: PairedPlan, placed: PairedResult) {
  const { primary, rules } = plan;
  const d = outerRoadOffset(primary.typeId);
  const left = plan.counterReq ? centrelineSpacing(primary.typeId, rules) + d : d;
  const exclude = new Set<NodeId>([placed.primary.startNodeId, placed.primary.endNodeId]);
  if (placed.counter) exclude.add(placed.counter.startNodeId).add(placed.counter.endNodeId);
  const snapOpts = {
    gridSize: 1,
    gridEnabled: false,
    // An end joins a road only when it lands on it; roads merely nearby (a parallel highway) don't count.
    exactRadii: true,
    nodeRadius: rules.connectTolerance,
    edgeRadius: rules.connectTolerance,
    minEdgeGap: rules.minSegmentLength,
    excludeNodes: exclude,
  };
  const out: { planned: OuterRoadPlan; result?: PlacementResult }[] = [];
  for (const [side, offset] of [['right', d], ['left', -left]] as const) {
    const q = offsetQuad(primary.curve, offset);
    const control = primary.straight ? undefined : q.p1;
    const end = snapPoint(net, q.p2, snapOpts);
    const attempt = (start: SnapResult): OuterRoadPlan => {
      const req: SegmentRequest = { start, end, control, typeId: OUTER_ROAD_TYPE_ID };
      return { side, req, plan: planSegment(net, req, rules) };
    };
    const candidates: OuterRoadPlan[] = [];
    const chainNode = plan.outerChain?.[side];
    if (chainNode && net.nodes.has(chainNode)) {
      candidates.push(attempt({ kind: 'node', nodeId: chainNode, point: { ...net.getNode(chainNode).pos } }));
    }
    candidates.push(attempt(snapPoint(net, q.p0, snapOpts)));
    const best = candidates.find((c) => c.plan.valid) ?? candidates[candidates.length - 1];
    if (!best.plan.valid) {
      out.push({ planned: best });
      break;
    }
    out.push({ planned: best, result: applyPlan(net, best.plan) });
  }
  return out;
}

/** Where each previous outer road's end node should move to meet the new one at a chained corner. */
function outerChainMoves(net: RoadNetwork, req: SegmentRequest, rules: PlacementRules, opts: PairOptions) {
  const chain = opts.outerChain;
  if (!chain) return [];
  const probe = planSegment(net, req, rules);
  if (!probe.valid || !probe.straight) return [];
  const d = outerRoadOffset(req.typeId);
  const paired = opts.pair && getRoadType(req.typeId).direction === 'one-way';
  const left = paired ? centrelineSpacing(req.typeId, rules) + d : d;
  const moves: { id: NodeId; pos: Vec2 }[] = [];
  for (const [side, offset] of [['right', d], ['left', -left]] as const) {
    const id = chain[side];
    if (!id || !net.nodes.has(id)) continue;
    const m = outerMiter(net, id, offsetQuad(probe.curve, offset), true, rules);
    if (m) moves.push({ id, pos: m });
  }
  return moves;
}

/**
 * Chained corner for an outer road: where the previous outer road (ending at `nodeId`) and the
 * new one meet when both are extended or trimmed. Straight roads only.
 */
function outerMiter(net: RoadNetwork, nodeId: NodeId, q: Quad, newStraight: boolean, rules: PlacementRules): Vec2 | undefined {
  if (!newStraight || net.degree(nodeId) !== 1) return undefined;
  const prev = net.edgesAt(nodeId)[0];
  if (prev.end !== nodeId || prev.geometry.kind !== 'straight') return undefined;
  const far = net.getNode(prev.start).pos;
  const d1 = normalize(sub(net.getNode(nodeId).pos, far));
  const d2 = normalize(sub(q.p2, q.p0));
  const den = cross(d1, d2);
  if (Math.abs(den) < 1e-3) return undefined; // (nearly) collinear: a plain join is fine
  const s = cross(sub(q.p0, far), d2) / den;
  const m = add(far, scale(d1, s));
  const rest = (q.p2.x - m.x) * d2.x + (q.p2.y - m.y) * d2.y;
  if (s < rules.minSegmentLength || rest < rules.minSegmentLength || dist(m, q.p0) > 4 * (dist(q.p0, q.p2) + 10)) {
    return undefined;
  }
  return m;
}

/**
 * Where the previous counterpart and the new one meet at a chained corner: the intersection of
 * their centrelines. Only for straight roads whose previous end node is free to move.
 */
function cornerMiter(net: RoadNetwork, nodeId: NodeId, q: Quad, newStraight: boolean, rules: PlacementRules): Vec2 | undefined {
  if (!newStraight || net.degree(nodeId) !== 1) return undefined;
  const prev = net.edgesAt(nodeId)[0];
  if (prev.start !== nodeId || prev.geometry.kind !== 'straight') return undefined;
  const origin = net.getNode(nodeId).pos;
  const far = net.getNode(prev.end).pos;
  const d1 = normalize(sub(far, origin));
  const d2 = normalize(sub(q.p0, q.p2)); // new counterpart's direction of travel
  const den = cross(d1, d2);
  if (Math.abs(den) < 1e-3) return undefined; // (nearly) collinear: a plain join is fine
  const s = cross(sub(q.p2, origin), d2) / den;
  const m = add(origin, scale(d1, s));
  // Previous counterpart must keep its direction and a legal length; keep the miter sane.
  if (dist(far, m) < rules.minSegmentLength || cross(d1, sub(far, m)) > 1e-6 || dist(m, q.p2) > 4 * (dist(q.p0, q.p2) + 10)) {
    return undefined;
  }
  if ((far.x - m.x) * d1.x + (far.y - m.y) * d1.y <= 0) return undefined;
  return m;
}

/** Commit a valid paired plan: the placed road first, then its opposite-direction twin. */
export function applyPaired(net: RoadNetwork, plan: PairedPlan): PairedResult {
  if (!plan.valid) throw new Error(`Cannot apply invalid placement: ${plan.errors.join('; ')}`);
  for (const m of plan.outerMoves ?? []) net.getNode(m.id).pos = { ...m.pos };
  const res = applyCarriageways(net, plan);
  const { primary, counter } = res;
  // Remember which road this one mirrors, so a gap change can move it later.
  if (counter && primary.edgeIds.length === 1 && counter.edgeIds.length === 1) {
    net.getEdge(counter.edgeIds[0]).parallelOf = primary.edgeIds[0];
  }
  if (plan.outer) {
    // The network is in the state the outer roads were planned against, so this re-plans them identically.
    const outer = placeOuterRoads(net, plan, res);
    res.outer = outer.flatMap((o) => (o.result ? [{ side: o.planned.side, result: o.result }] : []));
  }
  return res;
}
