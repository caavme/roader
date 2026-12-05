import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { closestPoint } from '../src/model/curve';
import { LOT_SETBACK, Lot, convexOverlap, generateLots, getLotType, planLotRun, roadRun, sideOfRoad } from '../src/model/districts';
import { EdgeGeometry, RoadNetwork } from '../src/model/network';
import { Vec2, dist } from '../src/model/vec';
import { getRoadType } from '../src/config/roadTypes';

const S0 = { x: 0, y: 0 };

function road(net: RoadNetwork, a: Vec2, b: Vec2, typeId = 'two-lane', geometry?: EdgeGeometry) {
  const na = [...net.nodes.values()].find((n) => dist(n.pos, a) < 1e-6) ?? net.addNode(a);
  const nb = [...net.nodes.values()].find((n) => dist(n.pos, b) < 1e-6) ?? net.addNode(b);
  return net.addEdge(na.id, nb.id, typeId, geometry);
}

const centre = (l: Lot): Vec2 => ({ x: l.corners.reduce((s, p) => s + p.x, 0) / 4, y: l.corners.reduce((s, p) => s + p.y, 0) / 4 });

/** Lots must not overlap each other or any road's pavement. */
function expectClean(net: RoadNetwork, lots: Lot[]): void {
  for (let a = 0; a < lots.length; a++) for (let b = a + 1; b < lots.length; b++) expect(convexOverlap(lots[a].corners, lots[b].corners)).toBe(false);
  for (const l of lots) {
    for (const p of [centre(l), ...l.corners]) {
      const near = net.nearestEdge(p)!;
      expect(near.distance).toBeGreaterThanOrEqual(net.widthOf(near.edge) / 2 - 1e-6);
    }
  }
}

describe('picking a road side', () => {
  it('tells the sides apart (+1 is right of the direction, y down)', () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 100, y: 0 });
    expect(sideOfRoad(net, e, { x: 50, y: 10 })).toBe(1);
    expect(sideOfRoad(net, e, { x: 50, y: -10 })).toBe(-1);
  });
});

describe('lot run along a straight road', () => {
  it('fills that side with lots of the real size, against the road edge, and nothing else', () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 200, y: 0 });
    const plan = planLotRun(net, e.id, 1, 'residential');
    expect(plan.error).toBeUndefined();
    expect(plan.lots.length).toBe(Math.floor(200 / 18));
    const front = getRoadType('two-lane').width / 2 + LOT_SETBACK;
    for (const l of plan.lots) {
      expect(centre(l).y).toBeGreaterThan(0); // the picked side only
      const [fl, fr, br, bl] = l.corners;
      expect(dist(fl, fr)).toBeCloseTo(18, 6); // metres, the map's unit
      expect(dist(fr, br)).toBeCloseTo(33, 6);
      expect(fl.y).toBeCloseTo(front, 6);
      expect(bl.y).toBeCloseTo(front + 33, 6);
    }
    expectClean(net, plan.lots);

    // Committing it adds one strip district; the network's lots are exactly the preview.
    const ed = new Editor();
    ed.network = net;
    net.addDistrict(plan.districts[0].zone, plan.districts[0].points);
    expect(generateLots(net).map((l) => l.corners)).toEqual(plan.lots.map((l) => l.corners));
  });

  it('a second pick on the same side finds no room; the other side still fills', () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 200, y: 0 });
    const first = planLotRun(net, e.id, -1, 'business');
    for (const d of first.districts) net.addDistrict(d.zone, d.points);
    expect(planLotRun(net, e.id, -1, 'business').error).toMatch(/No room/);
    const other = planLotRun(net, e.id, 1, 'apartments');
    expect(other.lots.length).toBe(Math.floor(200 / 32));
    for (const d of other.districts) net.addDistrict(d.zone, d.points);
    const all = generateLots(net);
    expect(all.length).toBe(first.lots.length + other.lots.length);
    expectClean(net, all);
  });

  it('refuses highways', () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 200, y: 0 }, 'highway');
    expect(planLotRun(net, e.id, 1, 'residential').error).toMatch(/Highways/);
  });
});

describe('lot run along a curved road', () => {
  // A gentle quarter-ish curve: about 90 m radius.
  const curved = () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 160, y: 160 }, 'two-lane', { kind: 'curve', control: { x: 160, y: 0 } });
    return { net, e };
  };

  for (const side of [1, -1] as const) {
    it(`follows the curve on the ${side === 1 ? 'inside' : 'outside'}, without overlaps`, () => {
      const { net, e } = curved();
      const plan = planLotRun(net, e.id, side, 'residential');
      expect(plan.lots.length).toBeGreaterThan(4);
      const q = net.curveOf(e);
      const front = getRoadType('two-lane').width / 2 + LOT_SETBACK;
      for (const l of plan.lots) {
        expect(sideOfRoad(net, e, centre(l))).toBe(side);
        // Fronts sit on the setback line, following the road's direction.
        for (const p of [l.corners[0], l.corners[1]]) expect(closestPoint(q, p).distance).toBeCloseTo(front, 0);
        for (const p of [l.corners[2], l.corners[3]]) expect(closestPoint(q, p).distance).toBeGreaterThan(front + 20);
      }
      expectClean(net, plan.lots);
    });
  }
});

describe('a run covers the street junction to junction', () => {
  it('continues through bends (whatever each piece’s direction) and stops at junctions', () => {
    const net = new RoadNetwork();
    const a = road(net, { x: 0, y: 0 }, { x: 150, y: 0 });
    const b = road(net, { x: 250, y: 60 }, { x: 150, y: 0 }); // drawn the other way
    road(net, { x: 250, y: 60 }, { x: 400, y: 60 });
    road(net, { x: 400, y: 60 }, { x: 400, y: 200 }); // junction at (400, 60): T with the next road
    const tail = road(net, { x: 400, y: 60 }, { x: 550, y: 60 });
    const run = roadRun(net, a.id, 1);
    expect(run.map((r) => r.edgeId).sort()).toEqual([a.id, b.id, [...net.edges.values()][2].id].sort());
    expect(run.find((r) => r.edgeId === b.id)!.side).toBe(-1); // reversed piece: same physical side
    expect(run.some((r) => r.edgeId === tail.id)).toBe(false);

    const plan = planLotRun(net, a.id, 1, 'residential');
    // Every lot is on the south (y-down: below) side of the street.
    for (const l of plan.lots) {
      const e = net.getEdge(l.edgeId);
      const q = net.curveOf(e);
      const c = closestPoint(q, centre(l));
      expect(centre(l).y).toBeGreaterThan(c.point.y);
    }
    expect(new Set(plan.lots.map((l) => l.edgeId)).size).toBe(3);
    expectClean(net, plan.lots);
  });
});

describe('Lots tool in the editor', () => {
  it('hover previews the run with its size; click adds it as one undo step', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    ed.setTool('lots');
    ed.setZone('rural');
    ed.pointerMove({ x: 100, y: 30 }, S0);
    const rs = ed.renderState();
    expect(rs.previewLots!.length).toBe(Math.floor(200 / 64));
    expect(rs.label!.lines[0]).toContain(`${getLotType('rural').frontage} m frontage × ${getLotType('rural').depth} m deep`);
    ed.pointerDown({ x: 100, y: 30 }, S0);
    ed.pointerUp({ x: 100, y: 30 }, S0);
    expect(ed.lots.length).toBe(3);
    expect(ed.network.districts.size).toBe(1);
    expect(ed.lastMessage).toMatch(/Added 3 rural lots \(64 × 64 m\)/);
    ed.undo();
    expect(ed.lots.length).toBe(0);
  });

  it('far from any road there is nothing to pick', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    ed.setTool('lots');
    ed.pointerMove({ x: 100, y: 400 }, S0);
    expect(ed.renderState().previewLots).toBeUndefined();
  });
});
