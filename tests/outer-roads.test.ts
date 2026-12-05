import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { closestPoint } from '../src/model/curve';
import { RoadNetwork } from '../src/model/network';
import {
  OUTER_ROAD_TYPE_ID,
  PairOptions,
  applyPaired,
  centrelineSpacing,
  outerRoadOffset,
  placeSegment,
  planPaired,
  DEFAULT_RULES,
} from '../src/model/placement';
import { SnapResult } from '../src/model/snapping';
import { Vec2 } from '../src/model/vec';

const free = (x: number, y: number): SnapResult => ({ kind: 'free', point: { x, y } });
const at = (net: RoadNetwork, p: Vec2): SnapResult => {
  const n = [...net.nodes.values()].find((n) => Math.hypot(n.pos.x - p.x, n.pos.y - p.y) < 1e-6);
  return n ? { kind: 'node', nodeId: n.id, point: { ...n.pos } } : free(p.x, p.y);
};

function highway(net: RoadNetwork, a: Vec2, b: Vec2, opts: PairOptions, control?: Vec2) {
  const plan = planPaired(net, { start: at(net, a), end: free(b.x, b.y), control, typeId: 'highway' }, DEFAULT_RULES, opts);
  if (!plan.valid) throw new Error(plan.errors.join('; '));
  return applyPaired(net, plan);
}

const outerEdges = (net: RoadNetwork) => [...net.edges.values()].filter((e) => e.typeId === OUTER_ROAD_TYPE_ID);
const d = outerRoadOffset();

describe('highway outer roads', () => {
  it('default spacing: 10 m of clear space between highway and outer road', () => {
    expect(d).toBe(16 / 2 + 10 + 10 / 2);
    expect(new Editor().outerRoads).toBe(false);
  });

  it('off: output is identical to placing without the option', () => {
    for (const pair of [true, false]) {
      const a = new RoadNetwork();
      const b = new RoadNetwork();
      highway(a, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair });
      highway(b, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair, outerRoads: false });
      // Same output apart from the random stable ids every new road gets.
      const strip = (n: RoadNetwork) => JSON.stringify(n.toJSON(), (k, v) => (k === 'uid' ? undefined : v));
      expect(strip(b)).toBe(strip(a));
      expect(outerEdges(b)).toHaveLength(0);
      expect(b.edges.size).toBe(pair ? 2 : 1);
    }
  });

  it('on, single carriageway: a 2-lane road each side, same length', () => {
    const net = new RoadNetwork();
    const res = highway(net, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair: false, outerRoads: true });
    expect(net.edges.size).toBe(3);
    expect(res.outer?.map((o) => o.side)).toEqual(['right', 'left']);
    const ys = outerEdges(net).map((e) => net.getNode(e.start).pos.y).sort((p, q) => p - q);
    expect(ys[0]).toBeCloseTo(-d, 9);
    expect(ys[1]).toBeCloseTo(d, 9);
    for (const e of outerEdges(net)) {
      const [s, t] = [net.getNode(e.start).pos, net.getNode(e.end).pos];
      expect(t.x - s.x).toBeCloseTo(160, 9); // same length and direction as the highway
    }
    expect(net.connectedComponents()).toHaveLength(3); // outer roads end free; nothing to join
  });

  it('on, with the opposite carriageway: outer roads flank the whole highway', () => {
    const net = new RoadNetwork();
    highway(net, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair: true, outerRoads: true });
    expect(net.edges.size).toBe(4);
    expect([...net.edges.values()].filter((e) => e.typeId === 'highway')).toHaveLength(2);
    const ys = outerEdges(net).map((e) => net.getNode(e.start).pos.y).sort((p, q) => p - q);
    expect(ys[0]).toBeCloseTo(-(centrelineSpacing('highway', DEFAULT_RULES) + d), 9);
    expect(ys[1]).toBeCloseTo(d, 9);
  });

  it('follows a curved highway', () => {
    const net = new RoadNetwork();
    const ctrl = { x: 100, y: 80 };
    highway(net, { x: 0, y: 0 }, { x: 200, y: 0 }, { pair: false, outerRoads: true }, ctrl);
    const hw = [...net.edges.values()].find((e) => e.typeId === 'highway')!;
    for (const e of outerEdges(net)) {
      expect(e.geometry.kind).toBe('curve');
      const mid = net.getNode(e.start).pos;
      expect(closestPoint(net.curveOf(hw), mid).distance).toBeCloseTo(d, 6);
    }
  });

  it('is ignored for road types other than the highway', () => {
    const net = new RoadNetwork();
    const plan = planPaired(net, { start: free(0, 0), end: free(160, 0), typeId: 'one-way' }, DEFAULT_RULES, { pair: true, outerRoads: true });
    applyPaired(net, plan);
    expect(plan.outer).toBeUndefined();
    expect(outerEdges(net)).toHaveLength(0);
  });

  it('crossing an existing road: every new road gets a junction with it', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(80, -80), end: free(80, 80), typeId: 'two-lane' });
    highway(net, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair: false, outerRoads: true });
    expect(outerEdges(net).filter((e) => e.start !== e.end)).toHaveLength(4 + 4); // 2 outer split in 2 + cross road in 4
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('an outer road that ends on an existing road joins it', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(160, -60), end: free(160, 60), typeId: 'two-lane' });
    const cross = [...net.edges.values()][0];
    const end: SnapResult = { kind: 'edge', edgeId: cross.id, t: 0.5, point: { x: 160, y: 0 } };
    const plan = planPaired(net, { start: free(0, 0), end, typeId: 'highway' }, DEFAULT_RULES, { pair: false, outerRoads: true });
    expect(plan.errors).toEqual([]);
    const res = applyPaired(net, plan);
    expect(res.outer).toHaveLength(2);
    for (const o of res.outer!) {
      expect(net.getNode(o.result.endNodeId).pos.x).toBeCloseTo(160, 9);
      expect(net.degree(o.result.endNodeId)).toBe(3); // T-junction with the cross road
    }
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('chaining keeps outer roads joined, straight on and round a corner', () => {
    const net = new RoadNetwork();
    const first = highway(net, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair: false, outerRoads: true });
    const chain = (r: typeof first) => ({
      right: r.outer!.find((o) => o.side === 'right')!.result.endNodeId,
      left: r.outer!.find((o) => o.side === 'left')!.result.endNodeId,
    });
    const second = highway(net, { x: 160, y: 0 }, { x: 320, y: 0 }, { pair: false, outerRoads: true, outerChain: chain(first) });
    for (const id of Object.values(chain(first))) expect(net.degree(id)).toBe(2);
    highway(net, { x: 320, y: 0 }, { x: 320, y: 200 }, { pair: false, outerRoads: true, outerChain: chain(second) });
    for (const id of Object.values(chain(second))) expect(net.degree(id)).toBe(2);
    expect(net.connectedComponents()).toHaveLength(3);
  });

  it('editor: one click-to-click placement makes highway, pair and outer roads in one undo step', () => {
    const ed = new Editor();
    ed.setTool('straight');
    ed.setType('highway');
    ed.setSnapEnabled(false);
    ed.setOuterRoads(true);
    const s = { x: 0, y: 0 };
    for (const p of [{ x: 0, y: 0 }, { x: 160, y: 0 }]) {
      ed.pointerMove(p, s);
      ed.pointerDown(p, s);
      ed.pointerUp(p, s);
    }
    expect(ed.network.edges.size).toBe(4);
    expect(outerEdges(ed.network)).toHaveLength(2);
    ed.undo();
    expect(ed.network.edges.size).toBe(0);
  });
});

describe('highway with outer roads next to an existing highway', () => {
  const place = (net: RoadNetwork, y: number, pair: boolean) =>
    planPaired(net, { start: free(0, y), end: free(160, y), typeId: 'highway' }, DEFAULT_RULES, { pair, outerRoads: true });
  const existing = (pair: boolean) => {
    const net = new RoadNetwork();
    highway(net, { x: 0, y: 0 }, { x: 160, y: 0 }, { pair });
    return net;
  };

  it('succeeds when everything clears, without joining the existing highway', () => {
    for (const pair of [false, true]) {
      const net = existing(pair);
      const plan = place(net, 120, pair);
      expect(plan.errors).toEqual([]);
      const before = net.nodes.size;
      applyPaired(net, plan);
      expect(net.nodes.size - before).toBe(pair ? 8 : 6); // nothing merged into the existing roads
      expect(net.connectedComponents()).toHaveLength(pair ? 6 : 4);
    }
  });

  it('outer-road ends 8-13 m from the existing highway are not snapped onto it', () => {
    const net = existing(false);
    const plan = place(net, 31, false); // left outer road ~8 m from the existing highway's centre
    expect(plan.errors.join()).not.toMatch(/junction angle/i);
  });

  it('still refuses when centrelines are closer than the 4 m minimum', () => {
    const net = existing(false);
    const plan = planPaired(net, { start: free(0, 2), end: free(160, 2), typeId: 'highway' }, DEFAULT_RULES, { pair: true, outerRoads: true });
    expect(plan.valid).toBe(false);
    expect(plan.errors.join()).toMatch(/4 m between centrelines/);
  });
});
