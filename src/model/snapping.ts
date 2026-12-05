/**
 * Snapping: resolve a raw cursor position to the point a road endpoint should use.
 * Priority mirrors city-builder tools: existing node > point on an existing road > grid > free.
 */
import { closestPoint } from './curve';
import type { EdgeId, NodeId, RoadNetwork } from './network';
import { Vec2, dist } from './vec';

export type SnapResult =
  | { kind: 'node'; point: Vec2; nodeId: NodeId }
  | { kind: 'edge'; point: Vec2; edgeId: EdgeId; t: number }
  | { kind: 'grid'; point: Vec2 }
  | { kind: 'free'; point: Vec2 };

export interface SnapOptions {
  gridSize: number;
  gridEnabled: boolean;
  /** Base pick radius for nodes (m). Grows to cover the widest road at that node. */
  nodeRadius: number;
  /** Base pick radius for edges (m). Grows to cover the road's half-width. */
  edgeRadius: number;
  /** Snap to existing nodes and roads (default true). */
  snapToNetwork?: boolean;
  /** Points on an edge closer than this to one of its ends snap to that end node instead (m). */
  minEdgeGap?: number;
  /** Use the base pick radii as given, without growing them to cover road widths (default false). */
  exactRadii?: boolean;
  /** Nodes that should not be snapped to. */
  excludeNodes?: ReadonlySet<NodeId>;
}

export function snapToGrid(p: Vec2, size: number): Vec2 {
  if (!(size > 0)) return { ...p };
  // `+ 0` normalises -0 to 0 so results compare cleanly.
  return { x: Math.round(p.x / size) * size + 0, y: Math.round(p.y / size) * size + 0 };
}

/** Control points snap to the grid only (when enabled). */
export function snapControlPoint(raw: Vec2, opts: Pick<SnapOptions, 'gridSize' | 'gridEnabled'>): Vec2 {
  return opts.gridEnabled ? snapToGrid(raw, opts.gridSize) : { ...raw };
}

export function snapPoint(net: RoadNetwork, raw: Vec2, opts: SnapOptions): SnapResult {
  if (opts.snapToNetwork !== false) {
    const node = nearestNode(net, raw, opts);
    if (node) return { kind: 'node', point: { ...node.pos }, nodeId: node.id };

    const onEdge = nearestEdgePoint(net, raw, opts);
    if (onEdge) return onEdge;
  }
  if (opts.gridEnabled) return { kind: 'grid', point: snapToGrid(raw, opts.gridSize) };
  return { kind: 'free', point: { ...raw } };
}

function nodePickRadius(net: RoadNetwork, nodeId: NodeId, base: number, exact?: boolean): number {
  let r = base;
  if (exact) return r;
  for (const e of net.edgesAt(nodeId)) r = Math.max(r, net.widthOf(e) / 2);
  return r;
}

function nearestNode(net: RoadNetwork, raw: Vec2, opts: SnapOptions) {
  let best: { id: NodeId; pos: Vec2 } | undefined;
  let bestD = Infinity;
  for (const n of net.nodes.values()) {
    if (opts.excludeNodes?.has(n.id)) continue;
    const d = dist(n.pos, raw);
    if (d <= nodePickRadius(net, n.id, opts.nodeRadius, opts.exactRadii) && d < bestD) {
      best = n;
      bestD = d;
    }
  }
  return best;
}

function nearestEdgePoint(net: RoadNetwork, raw: Vec2, opts: SnapOptions): SnapResult | undefined {
  let best: { edgeId: EdgeId; t: number; point: Vec2; distance: number } | undefined;
  for (const e of net.edges.values()) {
    if (e.bridge) continue; // a bridge has no junctions along its span; its ends are nodes
    const c = closestPoint(net.curveOf(e), raw);
    const radius = opts.exactRadii ? opts.edgeRadius : Math.max(opts.edgeRadius, net.widthOf(e) / 2);
    if (c.distance <= radius && (!best || c.distance < best.distance)) best = { edgeId: e.id, ...c };
  }
  if (!best) return undefined;
  const edge = net.getEdge(best.edgeId);
  const curve = net.curveOf(edge);

  // Prefer a grid-aligned point if the road passes (almost) through one, so perpendicular
  // roads drawn on the grid meet existing grid-aligned roads at clean positions.
  if (opts.gridEnabled) {
    const g = snapToGrid(raw, opts.gridSize);
    const cg = closestPoint(curve, g);
    if (cg.distance < Math.min(0.05 * opts.gridSize, 0.25)) best = { edgeId: best.edgeId, ...cg };
  }

  const gap = opts.minEdgeGap ?? 4;
  for (const nodeId of [edge.start, edge.end]) {
    if (opts.excludeNodes?.has(nodeId)) continue;
    const n = net.getNode(nodeId);
    if (dist(n.pos, best.point) < gap) return { kind: 'node', point: { ...n.pos }, nodeId };
  }
  return { kind: 'edge', point: best.point, edgeId: best.edgeId, t: best.t };
}
