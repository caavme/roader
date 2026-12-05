/**
 * Accessibility analysis: which roads (highways in particular) and districts can actually be
 * reached by traffic.
 *
 * Traffic follows the lane direction: a two-way road gives an arc each way; a one-way road or
 * highway only gives start -> end. The "main network" is the largest strongly connected component
 * (a set of nodes that can all drive to each other). A road is accessible when traffic can enter
 * it from the main network AND get back to the main network afterwards. Otherwise it gets a cause:
 *
 *  - `disconnected`: shares no node with the main network (a separate island of roads).
 *  - `no-entry`:     touches the main network but nothing can drive onto it (one-way points away
 *                    from the node it should be entered from, e.g. an on-ramp that only exits).
 *  - `no-exit`:      can be entered, but there is no way back to the main network (a one-way trap).
 *  - `isolated`:     neither can be entered nor left (one-way pieces hanging off the main network
 *                    in a way that neither feeds it nor is fed by it).
 */
import { getRoadType } from '../config/roadTypes';
import { Lot, generateLots } from './districts';
import type { EdgeId, NodeId, RoadEdge, RoadNetwork } from './network';

export type InaccessibleCause = 'disconnected' | 'no-entry' | 'no-exit' | 'isolated';

export interface RoadIssue {
  edgeId: EdgeId;
  typeId: string;
  name?: string;
  bridge: boolean;
  highway: boolean;
  cause: InaccessibleCause;
  reason: string;
}

export interface ComponentReport {
  /** Undirected island of roads that is not part of the main network. */
  nodeIds: NodeId[];
  edgeIds: EdgeId[];
  highwayEdgeIds: EdgeId[];
  names: string[];
}

export interface DistrictIssue {
  districtId: string;
  name?: string;
  zone: string;
  reason: string;
}

export interface AccessibilityReport {
  nodeCount: number;
  edgeCount: number;
  /** Nodes in the main (largest strongly connected) network. */
  mainNodeIds: NodeId[];
  /** Separate road islands, largest first (the one containing the main network is excluded). */
  islands: ComponentReport[];
  roads: RoadIssue[];
  highways: { total: number; accessible: number; inaccessible: RoadIssue[] };
  districts: DistrictIssue[];
  /** Nodes that no traffic can ever reach or leave once inside (dead-end traps / pure sources). */
  trapNodeIds: NodeId[];
  sourceNodeIds: NodeId[];
}

const isHighway = (e: RoadEdge) => e.typeId === 'highway';

/** Directed arcs for one edge, following the road type's direction. */
function arcsOf(e: RoadEdge): [NodeId, NodeId][] {
  return getRoadType(e.typeId).direction === 'one-way' ? [[e.start, e.end]] : [[e.start, e.end], [e.end, e.start]];
}

/** Iterative Tarjan SCC. Returns node -> component index. */
function stronglyConnected(nodes: NodeId[], out: Map<NodeId, NodeId[]>): Map<NodeId, number> {
  const index = new Map<NodeId, number>();
  const low = new Map<NodeId, number>();
  const onStack = new Set<NodeId>();
  const stack: NodeId[] = [];
  const comp = new Map<NodeId, number>();
  let counter = 0;
  let comps = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { v: NodeId; i: number }[] = [{ v: root, i: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1];
      const succ = out.get(top.v) ?? [];
      if (top.i < succ.length) {
        const w = succ[top.i++];
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
        }
      } else {
        if (low.get(top.v) === index.get(top.v)) {
          let w: NodeId;
          do {
            w = stack.pop()!;
            onStack.delete(w);
            comp.set(w, comps);
          } while (w !== top.v);
          comps++;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
        }
      }
    }
  }
  return comp;
}

function reach(starts: Iterable<NodeId>, adj: Map<NodeId, NodeId[]>): Set<NodeId> {
  const seen = new Set<NodeId>(starts);
  const queue = [...seen];
  while (queue.length) {
    const v = queue.pop()!;
    for (const w of adj.get(v) ?? []) if (!seen.has(w)) { seen.add(w); queue.push(w); }
  }
  return seen;
}

const label = (e: RoadEdge) => `${getRoadType(e.typeId).name}${e.bridge ? ' bridge' : ''} ${e.id}${e.name ? ` "${e.name}"` : ''}`;

export function analyzeAccessibility(net: RoadNetwork): AccessibilityReport {
  const nodes = [...net.nodes.keys()];
  const fwd = new Map<NodeId, NodeId[]>();
  const rev = new Map<NodeId, NodeId[]>();
  for (const id of nodes) { fwd.set(id, []); rev.set(id, []); }
  for (const e of net.edges.values()) {
    for (const [a, b] of arcsOf(e)) { fwd.get(a)!.push(b); rev.get(b)!.push(a); }
  }

  // Main network = largest strongly connected component (ties: first found, deterministic order).
  const comp = stronglyConnected(nodes, fwd);
  const sizes = new Map<number, number>();
  for (const c of comp.values()) sizes.set(c, (sizes.get(c) ?? 0) + 1);
  let mainComp = -1;
  let best = 0;
  for (const [c, n] of sizes) if (n > best) { best = n; mainComp = c; }
  const mainNodes = nodes.filter((n) => comp.get(n) === mainComp);
  const mainSet = new Set(mainNodes);
  const canBeReached = reach(mainNodes, fwd); // drivable from the main network
  const canReturn = reach(mainNodes, rev); // can drive back to the main network

  // Undirected islands.
  const islandOf = new Map<NodeId, number>();
  const comps = net.connectedComponents();
  comps.forEach((g, i) => g.forEach((n) => islandOf.set(n, i)));
  const mainIsland = mainNodes.length ? islandOf.get(mainNodes[0]) : undefined;

  const roads: RoadIssue[] = [];
  const islandEdges = new Map<number, EdgeId[]>();
  for (const e of net.edges.values()) {
    const isl = islandOf.get(e.start)!;
    let cause: InaccessibleCause | undefined;
    let reason = '';
    if (isl !== mainIsland) {
      cause = 'disconnected';
      reason = 'shares no junction with the main road network (separate island)';
      if (!islandEdges.has(isl)) islandEdges.set(isl, []);
      islandEdges.get(isl)!.push(e.id);
    } else {
      const arcs = arcsOf(e);
      const enter = arcs.some(([a]) => canBeReached.has(a));
      const exit = arcs.some(([, b]) => canReturn.has(b));
      if (!enter && !exit) { cause = 'isolated'; reason = 'one-way direction neither lets traffic in nor out of the main network'; }
      else if (!enter) { cause = 'no-entry'; reason = 'no road feeds it: its one-way direction only leads in from a node the main network cannot drive to'; }
      else if (!exit) { cause = 'no-exit'; reason = 'one-way direction leads away with no road back to the main network (dead-end trap)'; }
    }
    if (cause) roads.push({ edgeId: e.id, typeId: e.typeId, ...(e.name ? { name: e.name } : {}), bridge: !!e.bridge, highway: isHighway(e), cause, reason });
  }

  const islands: ComponentReport[] = [...islandEdges.entries()]
    .map(([i, edgeIds]) => ({
      nodeIds: comps[i],
      edgeIds,
      highwayEdgeIds: edgeIds.filter((id) => isHighway(net.getEdge(id))),
      names: [...new Set(edgeIds.map((id) => net.getEdge(id).name).filter((n): n is string => !!n))],
    }))
    .sort((a, b) => b.edgeIds.length - a.edgeIds.length);
  // Isolated nodes (no edges) also count as islands.
  for (const [i, g] of comps.entries()) if (i !== mainIsland && !islandEdges.has(i)) islands.push({ nodeIds: g, edgeIds: [], highwayEdgeIds: [], names: [] });

  const highwayEdges = [...net.edges.values()].filter(isHighway);
  const highwayIssues = roads.filter((r) => r.highway);

  // Nodes (inside the main island) that traffic can enter but not leave, or never enter.
  const trapNodeIds = nodes.filter((n) => islandOf.get(n) === mainIsland && !mainSet.has(n) && canBeReached.has(n) && !canReturn.has(n));
  const sourceNodeIds = nodes.filter((n) => islandOf.get(n) === mainIsland && !mainSet.has(n) && canReturn.has(n) && !canBeReached.has(n));

  // Districts: reachable when at least one of their lots fronts an accessible road.
  const bad = new Set(roads.map((r) => r.edgeId));
  const lotsByDistrict = new Map<string, Lot[]>();
  if (net.districts.size) for (const lot of generateLots(net)) {
    if (!lotsByDistrict.has(lot.districtId)) lotsByDistrict.set(lot.districtId, []);
    lotsByDistrict.get(lot.districtId)!.push(lot);
  }
  const districts: DistrictIssue[] = [];
  for (const d of net.districts.values()) {
    const lots = lotsByDistrict.get(d.id) ?? [];
    const base = { districtId: d.id, ...(d.name ? { name: d.name } : {}), zone: d.zone };
    if (lots.length === 0) districts.push({ ...base, reason: 'no lots front any road (no road access)' });
    else if (lots.every((l) => bad.has(l.edgeId))) districts.push({ ...base, reason: 'every lot fronts an inaccessible road' });
  }

  return {
    nodeCount: nodes.length,
    edgeCount: net.edges.size,
    mainNodeIds: mainNodes,
    islands,
    roads,
    highways: { total: highwayEdges.length, accessible: highwayEdges.length - highwayIssues.length, inaccessible: highwayIssues },
    districts,
    trapNodeIds,
    sourceNodeIds,
  };
}

/** Human-readable report. */
export function formatReport(net: RoadNetwork, r: AccessibilityReport): string {
  const L: string[] = [];
  L.push(`Roads: ${r.edgeCount} edges, ${r.nodeCount} nodes. Main network: ${r.mainNodeIds.length} nodes.`);
  L.push(`Highways: ${r.highways.accessible}/${r.highways.total} accessible.`);
  for (const h of r.highways.inaccessible) L.push(`  ✗ ${label(net.getEdge(h.edgeId))}: [${h.cause}] ${h.reason}`);
  const others = r.roads.filter((x) => !x.highway);
  L.push(`Other inaccessible roads: ${others.length}`);
  for (const o of others) L.push(`  ✗ ${label(net.getEdge(o.edgeId))}: [${o.cause}] ${o.reason}`);
  L.push(`Disconnected islands: ${r.islands.length}`);
  for (const i of r.islands) L.push(`  - ${i.nodeIds.length} nodes, ${i.edgeIds.length} roads${i.names.length ? ` (${i.names.join(', ')})` : ''}${i.highwayEdgeIds.length ? `, ${i.highwayEdgeIds.length} highway` : ''}`);
  if (r.trapNodeIds.length) L.push(`Trap nodes (enter but cannot leave): ${r.trapNodeIds.join(', ')}`);
  if (r.sourceNodeIds.length) L.push(`Source nodes (leave but cannot be entered): ${r.sourceNodeIds.join(', ')}`);
  L.push(`Inaccessible districts: ${r.districts.length}`);
  for (const d of r.districts) L.push(`  ✗ ${d.name ?? d.districtId} (${d.zone}): ${d.reason}`);
  return L.join('\n');
}
