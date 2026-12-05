import { describe, expect, it } from 'vitest';
import { pointAt } from '../src/model/curve';
import { RoadNetwork } from '../src/model/network';
import { applyPaired, applyReshape, placeSegment, planPaired, planReshape, planSegment, SegmentRequest } from '../src/model/placement';
import { SnapOptions, SnapResult, snapPoint } from '../src/model/snapping';
import { Vec2, dist } from '../src/model/vec';

const snapOpts: SnapOptions = { gridSize: 8, gridEnabled: true, nodeRadius: 2, edgeRadius: 2 };

/** Simulates the editor: raw clicks are snapped against the current network, then placed. */
function road(net: RoadNetwork, a: Vec2, b: Vec2, opts: { control?: Vec2; typeId?: string } = {}) {
  const req: SegmentRequest = {
    start: snapPoint(net, a, snapOpts),
    end: snapPoint(net, b, snapOpts),
    control: opts.control,
    typeId: opts.typeId ?? 'two-lane',
  };
  return placeSegment(net, req);
}

function mustRoad(net: RoadNetwork, a: Vec2, b: Vec2, opts: { control?: Vec2; typeId?: string } = {}) {
  const r = road(net, a, b, opts);
  if (!r.result) throw new Error(`placement failed: ${r.plan.errors.join(', ')}`);
  return r.result;
}

const free = (x: number, y: number): SnapResult => ({ kind: 'free', point: { x, y } });

describe('network model', () => {
  it('stores edges with type and geometry between nodes', () => {
    const net = new RoadNetwork();
    const r = mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 }, { control: { x: 40, y: 40 }, typeId: 'four-lane' });
    expect(net.nodes.size).toBe(2);
    expect(net.edges.size).toBe(1);
    const e = net.getEdge(r.edgeIds[0]);
    expect(e).toMatchObject({ start: r.startNodeId, end: r.endNodeId, typeId: 'four-lane' });
    expect(e.geometry).toEqual({ kind: 'curve', control: { x: 40, y: 40 } });
  });

  it('chained segments share an endpoint and form one network', () => {
    const net = new RoadNetwork();
    const a = mustRoad(net, { x: 0, y: 0 }, { x: 48, y: 0 });
    // Chain: next segment starts at the previous end node.
    const b = placeSegment(net, {
      start: { kind: 'node', nodeId: a.endNodeId, point: net.getNode(a.endNodeId).pos },
      end: free(48, 48),
      typeId: 'one-way',
    }).result!;
    expect(b.startNodeId).toBe(a.endNodeId);
    expect(net.nodes.size).toBe(3);
    expect(net.degree(a.endNodeId)).toBe(2);
    expect(net.connectedComponents()).toHaveLength(1);
    expect(net.areConnected(a.startNodeId, b.endNodeId)).toBe(true);
  });

  it('ending a road on an existing endpoint connects to it', () => {
    const net = new RoadNetwork();
    const a = mustRoad(net, { x: 0, y: 0 }, { x: 48, y: 0 });
    const b = mustRoad(net, { x: 48, y: 48 }, { x: 47, y: 1 }); // snaps onto (48, 0)
    expect(b.endNodeId).toBe(a.endNodeId);
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('a free point exactly on an existing node reuses that node', () => {
    const net = new RoadNetwork();
    const a = mustRoad(net, { x: 0, y: 0 }, { x: 48, y: 0 });
    const r = placeSegment(net, { start: free(48, 0), end: free(48, 40), typeId: 'two-lane' }).result!;
    expect(r.startNodeId).toBe(a.endNodeId);
  });

  it('separate roads are separate networks', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 48, y: 0 });
    mustRoad(net, { x: 0, y: 80 }, { x: 48, y: 80 });
    expect(net.connectedComponents()).toHaveLength(2);
  });

  it('starting a road on the middle of another makes a T-junction', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    const r = mustRoad(net, { x: 40, y: 1 }, { x: 40, y: 48 });
    expect(net.edges.size).toBe(3);
    expect(net.degree(r.startNodeId)).toBe(3);
    expect(net.getNode(r.startNodeId).pos).toEqual({ x: 40, y: 0 });
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('crossing an existing road creates an intersection', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    const r = mustRoad(net, { x: 40, y: -40 }, { x: 40, y: 40 });
    expect(r.edgeIds).toHaveLength(2);
    expect(net.edges.size).toBe(4);
    expect(net.nodes.size).toBe(5);
    const junction = net.getEdge(r.edgeIds[0]).end;
    expect(net.degree(junction)).toBe(4);
    expect(net.getNode(junction).pos.x).toBeCloseTo(40, 9);
    expect(net.getNode(junction).pos.y).toBeCloseTo(0, 9);
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('a curve crossing a road twice splits both roads at both points', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: -16, y: 16 }, { x: 116, y: 16 }); // y = 16 is crossed twice by the curve
    const r = mustRoad(net, { x: 0, y: 0 }, { x: 96, y: 0 }, { control: { x: 48, y: 64 } });
    expect(r.edgeIds).toHaveLength(3);
    expect(net.edges.size).toBe(6);
    // Every split piece of the curve stays on the original curve.
    const original = { p0: { x: 0, y: 0 }, p1: { x: 48, y: 64 }, p2: { x: 96, y: 0 } };
    for (const id of r.edgeIds) {
      const q = net.curveOf(id);
      for (const u of [0, 0.5, 1]) {
        const p = pointAt(q, u);
        const near = Math.min(...Array.from({ length: 2001 }, (_, i) => dist(p, pointAt(original, i / 2000))));
        expect(near).toBeLessThan(0.05);
      }
    }
    for (const n of net.nodes.values()) if (Math.abs(n.pos.y - 16) < 1e-6 && net.degree(n.id) > 1) expect(net.degree(n.id)).toBe(4);
  });

  it('a road passing exactly through an existing node connects to it', () => {
    const net = new RoadNetwork();
    const a = mustRoad(net, { x: 0, y: 0 }, { x: 40, y: 0 });
    const r = placeSegment(net, { start: free(40, -40), end: free(40, 40), typeId: 'two-lane' }).result!;
    expect(r.edgeIds).toHaveLength(2);
    expect(net.degree(a.endNodeId)).toBe(3);
  });

  it('rejects illegal placements', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    const plan = (req: Partial<SegmentRequest>) =>
      planSegment(net, { start: free(0, 40), end: free(80, 40), typeId: 'two-lane', ...req });

    expect(plan({ end: free(2, 40) }).errors[0]).toMatch(/too short/i);
    // Parallel road 5 m away from a 10 m road
    expect(plan({ start: free(0, 5), end: free(80, 5) }).errors).toContain('Too close to another road');
    // Tight hairpin
    expect(plan({ end: free(10, 40), control: { x: 5, y: 80 } }).errors.join()).toMatch(/too tight/i);
    // Shallow angle at a shared node
    const node = [...net.nodes.values()].find((n) => n.pos.x === 0)!;
    expect(
      plan({ start: { kind: 'node', nodeId: node.id, point: node.pos }, end: free(80, 10) }).errors.join(),
    ).toMatch(/angle too sharp/i);
    // Crossing too near an existing junction end
    expect(plan({ start: free(2, -40), end: free(2, 40) }).errors.join()).toMatch(/too close/i);
    // A legal one
    expect(plan({}).valid).toBe(true);
  });

  it('deleting a crossing road heals the split road', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    const r = mustRoad(net, { x: 40, y: -40 }, { x: 40, y: 40 });
    for (const id of r.edgeIds) net.removeEdge(id);
    expect(net.edges.size).toBe(1);
    expect(net.nodes.size).toBe(2);
    const [e] = net.edges.values();
    expect(net.getNode(e.start).pos).toEqual({ x: 0, y: 0 });
    expect(net.getNode(e.end).pos).toEqual({ x: 80, y: 0 });
  });

  it('changes type and direction of an edge', () => {
    const net = new RoadNetwork();
    const r = mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    const id = r.edgeIds[0];
    net.setEdgeType(id, 'one-way');
    expect(net.getEdge(id).typeId).toBe('one-way');
    net.reverseEdge(id);
    expect(net.getEdge(id)).toMatchObject({ start: r.endNodeId, end: r.startNodeId });
    expect(() => net.setEdgeType(id, 'bogus')).toThrow();
  });

  it('reshapes an edge only when legal', () => {
    const net = new RoadNetwork();
    const r = mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    mustRoad(net, { x: 0, y: 60 }, { x: 80, y: 60 });
    const ok = planReshape(net, r.edgeIds[0], { x: 40, y: 30 });
    expect(ok.valid).toBe(true);
    applyReshape(net, r.edgeIds[0], ok);
    expect(net.getEdge(r.edgeIds[0]).geometry).toEqual({ kind: 'curve', control: { x: 40, y: 30 } });
    const crossing = planReshape(net, r.edgeIds[0], { x: 40, y: 160 });
    expect(crossing.valid).toBe(false);
  });

  it('round-trips through JSON', () => {
    const net = new RoadNetwork();
    mustRoad(net, { x: 0, y: 0 }, { x: 80, y: 0 });
    mustRoad(net, { x: 40, y: -40 }, { x: 40, y: 40 }, { typeId: 'four-lane' });
    const copy = RoadNetwork.fromJSON(JSON.parse(JSON.stringify(net.toJSON())));
    expect(copy.toJSON()).toEqual(net.toJSON());
    expect(copy.connectedComponents()).toHaveLength(1);
    // New ids keep counting after a reload
    const added = copy.addNode({ x: 1, y: 1 });
    expect(net.nodes.has(added.id)).toBe(false);
  });
});

describe('parallel one-way placement', () => {
  const line = (net: RoadNetwork, y: number, typeId: string) =>
    planSegment(net, { start: free(0, y), end: free(80, y), typeId });

  it('allows a one-way beside an existing one-way at 8 m (grid spacing, overlapping widths)', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'one-way' });
    expect(line(net, 8, 'one-way').valid).toBe(true);
    const r = placeSegment(net, { start: free(0, 8), end: free(80, 8), typeId: 'one-way' });
    expect(r.result).toBeDefined();
    expect(net.edges.size).toBe(2);
  });

  it('allows one-ways 5 m apart (a 5 m grid)', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'one-way' });
    expect(line(net, 5, 'one-way').valid).toBe(true);
  });

  it('still rejects one-ways that are nearly on top of each other', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'one-way' });
    expect(line(net, 3, 'one-way').valid).toBe(false);
    expect(line(net, 3, 'one-way').errors.join()).toMatch(/one-ways need/i);
  });

  it('does not relax the rule for other road types', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'two-lane' });
    expect(line(net, 8, 'two-lane').errors).toContain('Too close to another road');
    expect(line(net, 8, 'one-way').errors).toContain('Too close to another road');
    const net2 = new RoadNetwork();
    placeSegment(net2, { start: free(0, 0), end: free(80, 0), typeId: 'one-way' });
    expect(line(net2, 8, 'two-lane').errors).toContain('Too close to another road');
  });
});

describe('paired one-way placement', () => {
  const req = (typeId: string, ax = 0, ay = 0, bx = 80, by = 0): SegmentRequest => ({ start: free(ax, ay), end: free(bx, by), typeId });
  const place = (net: RoadNetwork, r: SegmentRequest, chainNodeId?: string) => {
    const plan = planPaired(net, r, undefined, { pair: true, chainNodeId });
    return { plan, res: plan.valid ? applyPaired(net, plan) : undefined };
  };

  it.each(['one-way', 'highway'])('placing a %s also places the opposite-direction road', (typeId) => {
    const net = new RoadNetwork();
    const { res } = place(net, req(typeId));
    expect(res?.counter).toBeDefined();
    expect(net.edges.size).toBe(2);
    const a = net.getEdge(res!.primary.edgeIds[0]);
    const b = net.getEdge(res!.counter!.edgeIds[0]);
    expect(a.typeId).toBe(typeId);
    expect(b.typeId).toBe(typeId);
    const [a0, a1] = [net.getNode(a.start).pos, net.getNode(a.end).pos];
    const [b0, b1] = [net.getNode(b.start).pos, net.getNode(b.end).pos];
    // placed road runs +x, its twin runs -x, on the left of travel (y-down: smaller y), parallel
    expect(a1.x - a0.x).toBeGreaterThan(0);
    expect(b1.x - b0.x).toBeLessThan(0);
    expect(b0.y).toBeCloseTo(b1.y, 9);
    expect(b0.y).toBeLessThan(a0.y);
    // centreline spacing = road width + median
    const w = typeId === 'highway' ? 16 : 10;
    expect(a0.y - b0.y).toBeCloseTo(w + 2, 9);
  });

  it('does not pair two-way roads', () => {
    const net = new RoadNetwork();
    const { plan, res } = place(net, req('two-lane'));
    expect(plan.counter).toBeUndefined();
    expect(res?.counter).toBeUndefined();
    expect(net.edges.size).toBe(1);
  });

  it('pairs only when asked', () => {
    const plan = planPaired(new RoadNetwork(), req('one-way'), undefined, { pair: false });
    expect(plan.counter).toBeUndefined();
  });

  it('pairs curves with a parallel curve', () => {
    const net = new RoadNetwork();
    const { res } = place(net, { ...req('one-way', 0, 0, 96, 0), control: { x: 48, y: 48 } });
    expect(res?.counter).toBeDefined();
    const c = net.getEdge(res!.counter!.edgeIds[0]);
    expect(c.geometry.kind).toBe('curve');
  });

  it('is invalid when the counterpart cannot be placed', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, -12), end: free(80, -12), typeId: 'two-lane' });
    const plan = planPaired(net, req('one-way'), undefined, { pair: true });
    expect(plan.valid).toBe(false);
    expect(plan.errors[0]).toMatch(/^Parallel road:/);
  });

  it('chained pairs share the counterpart node', () => {
    const net = new RoadNetwork();
    const first = place(net, req('one-way', 0, 0, 80, 0)).res!;
    const startNode = { kind: 'node' as const, nodeId: first.primary.endNodeId, point: net.getNode(first.primary.endNodeId).pos };
    const second = place(net, { start: startNode, end: free(80, 80), typeId: 'one-way' }, first.counter!.startNodeId).res!;
    expect(net.edges.size).toBe(4);
    expect(second.counter!.endNodeId).toBe(first.counter!.startNodeId);
    expect(net.degree(first.counter!.startNodeId)).toBe(2);
  });
});
