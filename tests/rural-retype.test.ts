import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { getRoadType } from '../src/config/roadTypes';
import { validateRoadType } from '../src/model/lanes';
import { RoadNetwork } from '../src/model/network';
import { placeSegment, planRetype } from '../src/model/placement';
import { snapPoint } from '../src/model/snapping';
import { Vec2 } from '../src/model/vec';

const opts = { gridSize: 8, gridEnabled: true, nodeRadius: 2, edgeRadius: 2 };
function road(net: RoadNetwork, a: Vec2, b: Vec2, typeId: string, control?: Vec2) {
  return placeSegment(net, { start: snapPoint(net, a, opts), end: snapPoint(net, b, opts), control, typeId });
}

describe('rural road type', () => {
  it('is a valid, two-way road type', () => {
    const t = getRoadType('rural');
    expect(validateRoadType(t)).toEqual([]);
    expect(t.direction).toBe('two-way');
  });

  it('places, connects to other roads and is routable', () => {
    const net = new RoadNetwork();
    expect(road(net, { x: 0, y: 0 }, { x: 80, y: 0 }, 'rural').plan.valid).toBe(true);
    expect(road(net, { x: 40, y: -40 }, { x: 40, y: 40 }, 'two-lane').plan.valid).toBe(true);
    expect(net.edges.size).toBe(4); // both roads were split at the junction
    const [a, b] = [...net.nodes.values()].filter((n) => net.degree(n.id) === 1);
    expect(net.areConnected(a.id, b.id)).toBe(true);
  });

  it('enforces its own minimum curve radius', () => {
    const net = new RoadNetwork();
    const tight = { x: 40, y: 100 }; // radius ~16 m: under rural's 20, over two-lane's 8
    expect(road(new RoadNetwork(), { x: 0, y: 0 }, { x: 80, y: 0 }, 'rural', tight).plan.valid).toBe(false);
    expect(road(net, { x: 0, y: 0 }, { x: 80, y: 0 }, 'two-lane', tight).plan.valid).toBe(true);
  });
});

describe('replacing a road type in place', () => {
  function junction() {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 80, y: 0 }, 'rural');
    road(net, { x: 40, y: -40 }, { x: 40, y: 40 }, 'rural');
    return net;
  }

  it('keeps nodes, edges, geometry and connectivity', () => {
    const net = junction();
    const ids = [...net.edges.keys()];
    const before = JSON.stringify([...net.nodes.values()].map((n) => n.pos));
    const check = planRetype(net, ids, 'two-lane');
    expect(check.valid).toBe(true);
    ids.forEach((id) => net.setEdgeType(id, 'two-lane'));
    expect(net.edges.size).toBe(4);
    expect(JSON.stringify([...net.nodes.values()].map((n) => n.pos))).toBe(before);
    expect(net.connectedComponents().length).toBe(1);
  });

  it('rejects a replacement that breaks the type rules', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 80, y: 0 }, 'two-lane', { x: 40, y: 100 });
    const [id] = [...net.edges.keys()];
    const check = planRetype(net, [id], 'rural');
    expect(check.valid).toBe(false);
    expect(check.errors.join()).toMatch(/too tight/i);
  });

  it('editor: replace is one undoable step', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 80, y: 0 }, 'rural');
    ed.setTool('select');
    ed.selectedEdgeId = [...ed.network.edges.keys()][0];
    ed.setSelectedType('four-lane');
    expect(ed.network.getEdge(ed.selectedEdgeId).typeId).toBe('four-lane');
    ed.undo();
    expect(ed.network.getEdge(ed.selectedEdgeId!).typeId).toBe('rural');
  });

  it('editor: an invalid replacement changes nothing', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 80, y: 0 }, 'two-lane', { x: 40, y: 100 });
    ed.setTool('select');
    ed.selectedEdgeId = [...ed.network.edges.keys()][0];
    ed.setSelectedType('rural');
    expect(ed.network.getEdge(ed.selectedEdgeId).typeId).toBe('two-lane');
    expect(ed.lastMessage).toMatch(/Can't replace/);
  });

  it('refuses a wider replacement that would crowd a neighbouring road', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 80, y: 0 }, 'rural');
    const free = (x: number, y: number) => ({ kind: 'free' as const, point: { x, y } });
    placeSegment(net, { start: free(0, 10), end: free(80, 10), typeId: 'rural' }); // 10 m apart
    expect(net.edges.size).toBe(2);
    const [id] = [...net.edges.keys()];
    expect(planRetype(net, [id], 'two-lane').valid).toBe(true); // 10 m vs 8 m needs 9 m
    expect(planRetype(net, [id], 'four-lane').valid).toBe(false); // 17 m vs 8 m needs 12.5 m
  });
});
