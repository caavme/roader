import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { minRadius } from '../src/model/curve';
import { TURNAROUND_SEGMENTS, applyCulDeSac, planCulDeSac, turnaroundRadius } from '../src/model/culdesac';
import { RoadNetwork } from '../src/model/network';
import { placeSegment } from '../src/model/placement';
import { parsePlan, serializePlan } from '../src/model/planFile';

const free = (x: number, y: number) => ({ kind: 'free' as const, point: { x, y } });

describe('cul-de-sacs', () => {
  it('places a stem and a closed turnaround ring of the chosen type', () => {
    const net = new RoadNetwork();
    const plan = planCulDeSac(net, free(0, 0), { x: 80, y: 0 }, 'two-lane');
    expect(plan.errors).toEqual([]);
    const res = applyCulDeSac(net, plan);
    const R = turnaroundRadius('two-lane');
    expect(res.ringEdgeIds).toHaveLength(TURNAROUND_SEGMENTS);
    expect(net.edges.size).toBe(1 + TURNAROUND_SEGMENTS);
    const stem = net.getEdge(res.stemEdgeIds[0]);
    expect(net.getNode(stem.end).pos.x).toBeCloseTo(80 - R, 9);
    expect(net.degree(stem.end)).toBe(3); // stem + both ends of the ring
    for (const id of res.ringEdgeIds) {
      const e = net.getEdge(id);
      expect(e.turnaround).toBe(true);
      expect(e.typeId).toBe('two-lane');
      expect(minRadius(net.curveOf(e))).toBeGreaterThanOrEqual(8);
      for (const n of [e.start, e.end]) expect(Math.hypot(net.getNode(n).pos.x - 80, net.getNode(n).pos.y)).toBeCloseTo(R, 6);
    }
    expect(net.connectedComponents()).toHaveLength(1);
    expect(stem.turnaround).toBeUndefined();
  });

  it('joins an existing road it starts on', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(-60, 0), end: free(60, 0), typeId: 'two-lane' });
    const e = [...net.edges.values()][0];
    const plan = planCulDeSac(net, { kind: 'edge', edgeId: e.id, t: 0.5, point: { x: 0, y: 0 } }, { x: 0, y: 80 }, 'two-lane');
    expect(plan.errors).toEqual([]);
    applyCulDeSac(net, plan);
    expect(net.connectedComponents()).toHaveLength(1);
  });

  it('works for every two-way type and refuses one-ways and too-short stems', () => {
    for (const t of ['two-lane', 'rural', 'four-lane']) {
      expect(planCulDeSac(new RoadNetwork(), free(0, 0), { x: 160, y: 0 }, t).errors).toEqual([]);
    }
    expect(planCulDeSac(new RoadNetwork(), free(0, 0), { x: 160, y: 0 }, 'one-way').errors.join()).toMatch(/two-way/);
    expect(planCulDeSac(new RoadNetwork(), free(0, 0), { x: 10, y: 0 }, 'two-lane').valid).toBe(false);
  });

  it('is refused when the turnaround would hit another road', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(70, -60), end: free(70, 60), typeId: 'two-lane' });
    expect(planCulDeSac(net, free(0, -100), { x: 80, y: 0 }, 'two-lane').valid).toBe(false);
  });

  it('is saved and reloads with its turnaround', () => {
    const net = new RoadNetwork();
    applyCulDeSac(net, planCulDeSac(net, free(0, 0), { x: 80, y: 0 }, 'two-lane'));
    const back = parsePlan(serializePlan(net, { gridSize: 8, parallelGap: 2 })).network;
    expect(back.edges.size).toBe(net.edges.size);
    expect([...back.edges.values()].filter((e) => e.turnaround)).toHaveLength(TURNAROUND_SEGMENTS);
    expect(back.connectedComponents()).toHaveLength(1);
  });

  it('editor: the cul-de-sac tool places one in two clicks, as one undo step', () => {
    const ed = new Editor();
    ed.setTool('culdesac');
    ed.setSnapEnabled(false);
    const s = { x: 0, y: 0 };
    for (const p of [{ x: 0, y: 0 }, { x: 80, y: 0 }]) {
      ed.pointerMove(p, s);
      ed.pointerDown(p, s);
      ed.pointerUp(p, s);
    }
    expect(ed.network.edges.size).toBe(1 + TURNAROUND_SEGMENTS);
    expect(ed.isPlacing).toBe(false);
    ed.undo();
    expect(ed.network.edges.size).toBe(0);
  });
});
