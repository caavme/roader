import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { applyBridge, planBridge } from '../src/model/bridge';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { placeSegment } from '../src/model/placement';
import { mergeNetworks } from '../src/model/merge';
import { Vec2 } from '../src/model/vec';

const free = (x: number, y: number) => ({ kind: 'free' as const, point: { x, y } });
const lake: Vec2[] = [{ x: 0, y: -40 }, { x: 40, y: -40 }, { x: 40, y: 40 }, { x: 0, y: 40 }];
const bridgeReq = (a: Vec2, b: Vec2, typeId = 'two-lane') => ({ start: free(a.x, a.y), end: free(b.x, b.y), typeId });
const bridges = (net: RoadNetwork) => [...net.edges.values()].filter((e) => e.bridge);

describe('bridges', () => {
  it('creates a bridge over a lake: one flagged road of the chosen type', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    const bp = planBridge(net, bridgeReq({ x: -30, y: 0 }, { x: 70, y: 0 }, 'four-lane'));
    expect(bp.errors).toEqual([]);
    expect(bp.spannedWaterIds).toHaveLength(1);
    const res = applyBridge(net, bp);
    expect(res.edgeIds).toHaveLength(1);
    expect(bridges(net)).toHaveLength(1);
    expect(bridges(net)[0]).toMatchObject({ typeId: 'four-lane', bridge: true });
  });

  it('creates a bridge over a road with no junction, leaving that road whole', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, -80), end: free(0, 80), typeId: 'two-lane' });
    const bp = planBridge(net, bridgeReq({ x: -60, y: 0 }, { x: 60, y: 0 }));
    expect(bp.errors).toEqual([]);
    expect(bp.spannedEdgeIds).toHaveLength(1);
    applyBridge(net, bp);
    expect(net.edges.size).toBe(2); // the road below is not split
    expect(net.nodes.size).toBe(4);
    expect(net.connectedComponents()).toHaveLength(2); // grade-separated: not connected
  });

  it('rejects a bridge that spans nothing', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    expect(planBridge(net, bridgeReq({ x: 100, y: 0 }, { x: 200, y: 0 })).errors).toContain('A bridge must cross water or a road');
  });

  it('rejects abutments in the water, or too close to the road below', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    expect(planBridge(net, bridgeReq({ x: 20, y: 0 }, { x: 70, y: 0 })).errors).toContain('Bridge ends must be on land');
    const n2 = new RoadNetwork();
    placeSegment(n2, { start: free(0, -80), end: free(0, 80), typeId: 'two-lane' });
    expect(planBridge(n2, bridgeReq({ x: -4, y: 0 }, { x: 60, y: 0 })).errors.join()).toMatch(/clear of the road/);
  });

  it('applies the usual road rules (length, curve radius)', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    expect(planBridge(net, bridgeReq({ x: 50, y: 0 }, { x: 52, y: 0 })).valid).toBe(false);
    const tight = { ...bridgeReq({ x: -30, y: 0 }, { x: 70, y: 0 }, 'rural'), control: { x: 20, y: 150 } };
    expect(planBridge(net, tight).errors.join()).toMatch(/too tight/);
  });

  it('later roads cross a bridge with no junction and cannot snap onto its span', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    applyBridge(net, planBridge(net, bridgeReq({ x: -30, y: 0 }, { x: 70, y: 0 })));
    const before = net.edges.size;
    const { plan, result } = placeSegment(net, { start: free(20, -80), end: free(20, 80), typeId: 'two-lane' });
    expect(plan.errors).toEqual([]);
    expect(result?.edgeIds).toHaveLength(1);
    expect(net.edges.size).toBe(before + 1); // bridge untouched
    expect(bridges(net)).toHaveLength(1);
  });

  it('is saved, reloads as a bridge, survives a merge, and bridge halves never heal together', () => {
    const net = new RoadNetwork();
    net.addWater('lake', lake);
    applyBridge(net, planBridge(net, bridgeReq({ x: -30, y: 0 }, { x: 70, y: 0 })));
    const back = parsePlan(serializePlan(net, { gridSize: 8, parallelGap: 2 })).network;
    expect(bridges(back)).toHaveLength(1);
    const { network } = mergeNetworks(new RoadNetwork(), back);
    expect(bridges(network)).toHaveLength(1);
  });

  it('editor: the Bridge tool places one in two clicks, as one undo step', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.network.addWater('lake', lake);
    ed.setTool('bridge');
    const s = { x: 0, y: 0 };
    for (const p of [{ x: -30, y: 0 }, { x: 70, y: 0 }]) {
      ed.pointerMove(p, s);
      ed.pointerDown(p, s);
      ed.pointerUp(p, s);
    }
    expect(bridges(ed.network)).toHaveLength(1);
    expect(ed.isPlacing).toBe(false);
    ed.undo();
    expect(ed.network.edges.size).toBe(0);
  });

  it('editor: an invalid bridge is refused with a message', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('bridge');
    const s = { x: 0, y: 0 };
    for (const p of [{ x: 0, y: 0 }, { x: 60, y: 0 }]) {
      ed.pointerMove(p, s);
      ed.pointerDown(p, s);
    }
    expect(ed.network.edges.size).toBe(0);
    expect(ed.lastMessage).toMatch(/must cross water or a road/);
  });
});
