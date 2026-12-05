import { describe, expect, it } from 'vitest';
import { RoadNetwork } from '../src/model/network';
import {
  DEFAULT_RULES,
  PlacementRules,
  SegmentRequest,
  applyPaired,
  placeSegment,
  planPaired,
} from '../src/model/placement';
import { applyAddParallel, applyRegenerate, hasParallelRoad, planAddParallel, planRegenerate } from '../src/model/parallel';
import type { SnapResult } from '../src/model/snapping';

const free = (x: number, y: number): SnapResult => ({ kind: 'free', point: { x, y } });
const rulesWith = (parallelGap: number): PlacementRules => ({ ...DEFAULT_RULES, parallelGap });
const req = (typeId: string, ax = 0, ay = 0, bx = 80, by = 0): SegmentRequest => ({ start: free(ax, ay), end: free(bx, by), typeId });

/** Place a road and return the new edge id. */
function road(net: RoadNetwork, typeId: string, ay = 0) {
  const { result } = placeSegment(net, req(typeId, 0, ay, 80, ay));
  if (!result) throw new Error('placement failed');
  return result.edgeIds[0];
}

/** Perpendicular distance between two horizontal straight edges' centrelines. */
const spacing = (net: RoadNetwork, a: string, b: string) =>
  Math.abs(net.getNode(net.getEdge(a).start).pos.y - net.getNode(net.getEdge(b).start).pos.y);

function pair(net: RoadNetwork, typeId: string, rules: PlacementRules) {
  const plan = planPaired(net, req(typeId), rules, { pair: true });
  if (!plan.valid) throw new Error(plan.errors.join(', '));
  const res = applyPaired(net, plan);
  return { primary: res.primary.edgeIds[0], counter: res.counter!.edgeIds[0] };
}

describe('adding a parallel road to an existing road', () => {
  it.each([
    ['two-lane', 0],
    ['two-lane', 2],
    ['two-lane', 6],
    ['four-lane', 0],
    ['one-way', 0],
    ['one-way', 2],
    ['highway', 3],
  ])('%s at gap %s m: no "too close" error, offset = width + gap', (typeId, gap) => {
    const net = new RoadNetwork();
    const id = road(net, typeId);
    const width = { 'two-lane': 10, 'four-lane': 17, 'one-way': 10, highway: 16 }[typeId]!;
    const plan = planAddParallel(net, id, rulesWith(gap));
    expect(plan.errors).toEqual([]);
    const [added] = applyAddParallel(net, id, plan);
    expect(spacing(net, id, added)).toBeCloseTo(width + gap, 9);
    expect(net.getEdge(added).parallelOf).toBe(id);
    expect(hasParallelRoad(net, id)).toBe(true);
  });

  it('is refused for a gap below the minimum', () => {
    const net = new RoadNetwork();
    const id = road(net, 'two-lane');
    const plan = planAddParallel(net, id, rulesWith(-0.5));
    expect(plan.valid).toBe(false);
    expect(plan.errors[0]).toMatch(/gap must be at least 0/i);
    expect(net.edges.size).toBe(1);
  });

  it('is refused when another road is in the way', () => {
    const net = new RoadNetwork();
    const id = road(net, 'two-lane');
    road(net, 'two-lane', -14); // sits where the parallel road would go (12 m to the left)
    const plan = planAddParallel(net, id, rulesWith(2));
    expect(plan.valid).toBe(false);
    expect(plan.errors[0]).toMatch(/^Parallel road: Too close/);
  });

  it('only one parallel road per road', () => {
    const net = new RoadNetwork();
    const id = road(net, 'two-lane');
    applyAddParallel(net, id, planAddParallel(net, id, rulesWith(2)));
    expect(planAddParallel(net, id, rulesWith(2)).errors[0]).toMatch(/already has/i);
  });
});

describe('parallel pair placement follows the gap', () => {
  it('offset equals road width + gap, for gaps larger than the old fixed spacing', () => {
    for (const gap of [0, 2, 5, 14, 30]) {
      const net = new RoadNetwork();
      const { primary, counter } = pair(net, 'one-way', rulesWith(gap));
      expect(spacing(net, primary, counter)).toBeCloseTo(10 + gap, 9);
    }
  });

  it('errors below the minimum gap', () => {
    const plan = planPaired(new RoadNetwork(), req('one-way'), rulesWith(-1), { pair: true });
    expect(plan.valid).toBe(false);
    expect(plan.errors[0]).toMatch(/gap must be at least 0/i);
  });
});

describe('changing the gap moves existing parallel roads', () => {
  it('re-offsets a straight pair', () => {
    const net = new RoadNetwork();
    const { primary, counter } = pair(net, 'one-way', rulesWith(2));
    expect(spacing(net, primary, counter)).toBeCloseTo(12, 9);

    const next = rulesWith(8);
    const plan = planRegenerate(net, next);
    expect(plan.errors).toEqual([]);
    expect(plan.changed).toBe(1);
    applyRegenerate(net, plan);
    expect(spacing(net, primary, counter)).toBeCloseTo(18, 9);

    // And back down to edge to edge.
    applyRegenerate(net, planRegenerate(net, rulesWith(0)));
    expect(spacing(net, primary, counter)).toBeCloseTo(10, 9);
  });

  it('keeps the direction opposite and the source road untouched', () => {
    const net = new RoadNetwork();
    const { primary, counter } = pair(net, 'highway', rulesWith(2));
    const before = JSON.stringify(net.getEdge(primary)) + JSON.stringify(net.getNode(net.getEdge(primary).start));
    applyRegenerate(net, planRegenerate(net, rulesWith(5)));
    expect(JSON.stringify(net.getEdge(primary)) + JSON.stringify(net.getNode(net.getEdge(primary).start))).toBe(before);
    const c = net.getEdge(counter);
    expect(net.getNode(c.end).pos.x).toBeLessThan(net.getNode(c.start).pos.x);
    expect(spacing(net, primary, counter)).toBeCloseTo(21, 9);
  });

  it('re-offsets a parallel road added to an existing road', () => {
    const net = new RoadNetwork();
    const id = road(net, 'two-lane');
    const [added] = applyAddParallel(net, id, planAddParallel(net, id, rulesWith(2)));
    applyRegenerate(net, planRegenerate(net, rulesWith(6)));
    expect(spacing(net, id, added)).toBeCloseTo(16, 9);
  });

  it('moves curved parallel roads too', () => {
    const net = new RoadNetwork();
    const plan = planPaired(net, { ...req('one-way', 0, 0, 96, 0), control: { x: 48, y: 48 } }, rulesWith(2), { pair: true });
    const res = applyPaired(net, plan);
    const counter = net.getEdge(res.counter!.edgeIds[0]);
    const before = JSON.stringify(counter.geometry);
    applyRegenerate(net, planRegenerate(net, rulesWith(6)));
    expect(JSON.stringify(net.getEdge(counter.id).geometry)).not.toBe(before);
  });

  it('keeps chained pairs joined at the corner', () => {
    const net = new RoadNetwork();
    const rules = rulesWith(2);
    const first = (() => {
      const p = planPaired(net, req('one-way', 0, 0, 80, 0), rules, { pair: true });
      return applyPaired(net, p);
    })();
    const startAnchor: SnapResult = { kind: 'node', nodeId: first.primary.endNodeId, point: net.getNode(first.primary.endNodeId).pos };
    const p2 = planPaired(net, { start: startAnchor, end: free(80, 80), typeId: 'one-way' }, rules, {
      pair: true,
      chainNodeId: first.counter!.startNodeId,
    });
    const second = applyPaired(net, p2);
    const joint = first.counter!.startNodeId;
    expect(net.degree(joint)).toBe(2);
    expect(net.getNode(joint).pos).toEqual({ x: 92, y: -12 });

    const plan = planRegenerate(net, rulesWith(6));
    expect(plan.errors).toEqual([]);
    applyRegenerate(net, plan);
    expect(net.getNode(joint).pos.x).toBeCloseTo(96, 9);
    expect(net.getNode(joint).pos.y).toBeCloseTo(-16, 9);
    expect(net.degree(joint)).toBe(2);
    expect(second.counter!.endNodeId).toBe(joint);
  });

  it('refuses a gap below the minimum and leaves the network unchanged', () => {
    const net = new RoadNetwork();
    const { primary, counter } = pair(net, 'one-way', rulesWith(2));
    const plan = planRegenerate(net, rulesWith(-1));
    expect(plan.valid).toBe(false);
    expect(plan.errors[0]).toMatch(/gap must be at least 0/i);
    expect(spacing(net, primary, counter)).toBeCloseTo(12, 9);
  });

  it('refuses a gap that would push the parallel road into another road', () => {
    const net = new RoadNetwork();
    const { primary, counter } = pair(net, 'one-way', rulesWith(2));
    road(net, 'two-lane', -40);
    const plan = planRegenerate(net, rulesWith(30)); // parallel road would land at y = -40
    expect(plan.valid).toBe(false);
    expect(plan.errors.join()).toMatch(/too close|cross/i);
    expect(spacing(net, primary, counter)).toBeCloseTo(12, 9);
  });

  it('does nothing when there are no parallel roads', () => {
    const net = new RoadNetwork();
    road(net, 'two-lane');
    const plan = planRegenerate(net, rulesWith(9));
    expect(plan.valid).toBe(true);
    expect(plan.changed).toBe(0);
  });

  it('survives a JSON round trip (links are saved)', () => {
    const net = new RoadNetwork();
    const { primary, counter } = pair(net, 'one-way', rulesWith(2));
    const copy = RoadNetwork.fromJSON(JSON.parse(JSON.stringify(net.toJSON())));
    applyRegenerate(copy, planRegenerate(copy, rulesWith(4)));
    expect(spacing(copy, primary, counter)).toBeCloseTo(14, 9);
  });
});
