import { describe, expect, it } from 'vitest';
import { getRoadType } from '../src/config/roadTypes';
import { Editor } from '../src/editor/editor';
import { LOT_SETBACK, LOT_TYPES, Lot, convexOverlap, generateLots, getLotType } from '../src/model/districts';
import { mergeNetworks } from '../src/model/merge';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { Vec2, dist } from '../src/model/vec';

const settings = { gridSize: 8, parallelGap: 2 };
const S0 = { x: 0, y: 0 };
const rect = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];

function road(net: RoadNetwork, a: Vec2, b: Vec2, typeId = 'two-lane') {
  const na = [...net.nodes.values()].find((n) => dist(n.pos, a) < 1e-6) ?? net.addNode(a);
  const nb = [...net.nodes.values()].find((n) => dist(n.pos, b) < 1e-6) ?? net.addNode(b);
  return net.addEdge(na.id, nb.id, typeId);
}

const centre = (l: Lot): Vec2 => ({ x: l.corners.reduce((s, p) => s + p.x, 0) / 4, y: l.corners.reduce((s, p) => s + p.y, 0) / 4 });

describe('lot types', () => {
  it('match the lot table (frontage × depth)', () => {
    expect(LOT_TYPES.map((t) => [t.name, t.frontage, t.depth])).toEqual([
      ['Residential (houses)', 18, 33],
      ['Rural', 64, 64],
      ['Business', 26, 32],
      ['Apartments', 32, 40],
    ]);
  });
});

describe('lot layout along roads', () => {
  it('lays out frontage × depth lots on both sides, set back from the road edge', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 200, y: 0 });
    net.addDistrict('residential', rect(-50, -100, 250, 100));
    const lots = generateLots(net);
    expect(lots.length).toBe(2 * Math.floor(200 / 18));
    const front = getRoadType('two-lane').width / 2 + LOT_SETBACK;
    for (const l of lots) {
      const [fl, fr, br, bl] = l.corners;
      expect(dist(fl, fr)).toBeCloseTo(18, 6);
      expect(dist(fr, br)).toBeCloseTo(33, 6);
      expect(Math.abs(fl.y)).toBeCloseTo(front, 6);
      expect(Math.abs(bl.y)).toBeCloseTo(front + 33, 6);
      expect(l.zone).toBe('residential');
    }
    expect(new Set(lots.map((l) => l.side))).toEqual(new Set([1, -1]));
  });

  it('uses each district’s lot type, and none outside districts', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 300, y: 0 });
    net.addDistrict('business', rect(0, -60, 300, 0)); // north side
    net.addDistrict('rural', rect(0, 0, 300, 100)); // south side
    const lots = generateLots(net);
    const north = lots.filter((l) => centre(l).y < 0);
    const south = lots.filter((l) => centre(l).y > 0);
    expect(north.length).toBe(Math.floor(300 / 26));
    expect(north.every((l) => l.zone === 'business')).toBe(true);
    expect(south.length).toBe(Math.floor(300 / 64));
    expect(south.every((l) => l.zone === 'rural')).toBe(true);

    const none = new RoadNetwork();
    road(none, { x: 0, y: 0 }, { x: 300, y: 0 });
    none.addDistrict('business', rect(0, 500, 100, 600));
    expect(generateLots(none)).toEqual([]);
  });

  it('keeps lots clear of junctions, other roads and each other', () => {
    const net = new RoadNetwork();
    // A 3 × 3 grid of 120 m blocks with mixed road widths.
    for (let i = 0; i <= 3; i++) {
      for (let j = 0; j < 3; j++) road(net, { x: i * 120, y: j * 120 }, { x: i * 120, y: (j + 1) * 120 }, i === 1 ? 'four-lane' : 'two-lane');
      for (let j = 0; j < 3; j++) road(net, { x: j * 120, y: i * 120 }, { x: (j + 1) * 120, y: i * 120 });
    }
    net.addDistrict('residential', rect(-60, -60, 420, 420));
    const lots = generateLots(net);
    expect(lots.length).toBeGreaterThan(40);
    for (let a = 0; a < lots.length; a++) for (let b = a + 1; b < lots.length; b++) expect(convexOverlap(lots[a].corners, lots[b].corners)).toBe(false);
    // No lot reaches onto any road's pavement.
    for (const l of lots) {
      for (const p of [centre(l), ...l.corners]) {
        const d = net.nearestEdge(p)!;
        expect(d.distance).toBeGreaterThanOrEqual(net.widthOf(d.edge) / 2 - 1e-6);
      }
    }
  });

  it('gives highways and bridges no lots, and skips water', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 200, y: 0 }, 'highway');
    const b = road(net, { x: 0, y: 300 }, { x: 200, y: 300 });
    b.bridge = true;
    net.addDistrict('residential', rect(-50, -100, 250, 400));
    expect(generateLots(net)).toEqual([]);

    const wet = new RoadNetwork();
    road(wet, { x: 0, y: 0 }, { x: 200, y: 0 });
    wet.addDistrict('residential', rect(-50, -100, 250, 100));
    const dry = generateLots(wet).length;
    wet.addWater('lake', rect(0, 10, 100, 60)); // south side, west half
    const lots = generateLots(wet);
    expect(lots.length).toBeLessThan(dry);
    for (const l of lots) for (const c of l.corners) expect(wet.waterAt(c)).toBeUndefined();
  });
});

describe('district tool', () => {
  const click = (ed: Editor, p: Vec2) => {
    ed.pointerDown(p, S0);
    ed.pointerUp(p, S0);
  };

  it('outlines a district with the chosen lot type, closes on the first point, and undoes', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('district');
    ed.setZone('apartments');
    for (const p of rect(0, 0, 100, 80)) click(ed, p);
    click(ed, { x: 0, y: 0 });
    expect(ed.network.districts.size).toBe(1);
    expect([...ed.network.districts.values()][0].zone).toBe('apartments');
    ed.undo();
    expect(ed.network.districts.size).toBe(0);
  });

  it('refuses a tiny or crossed outline', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('district');
    for (const p of rect(0, 0, 5, 5)) click(ed, p);
    ed.finishWater();
    expect(ed.network.districts.size).toBe(0);
    expect(ed.lastMessage).toMatch(/too small/);
  });

  it('select + lot type rezones; Del and Bulldoze remove; lots follow', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    ed.network.addDistrict('residential', rect(-50, -100, 250, 100));
    expect(ed.lots.every((l) => l.zone === 'residential')).toBe(true);
    ed.setTool('select');
    click(ed, { x: 100, y: 80 });
    expect(ed.selectedDistrictId).toBeDefined();
    ed.setZone('business');
    expect(ed.lots.length).toBe(2 * Math.floor(200 / getLotType('business').frontage));
    expect(ed.lots.every((l) => l.zone === 'business')).toBe(true);
    ed.deleteSelected();
    expect(ed.network.districts.size).toBe(0);
    expect(ed.lots).toEqual([]);
    ed.undo();
    ed.setTool('bulldoze');
    click(ed, { x: 100, y: 80 });
    expect(ed.network.districts.size).toBe(0);
  });
});

describe('clear all districts', () => {
  it('removes every district and selection in one undoable step', () => {
    const ed = new Editor();
    ed.network.addDistrict('residential', rect(0, 0, 100, 80));
    ed.network.addDistrict('business', rect(200, 0, 300, 80));
    ed.selectedDistrictId = [...ed.network.districts.keys()][0];
    ed.clearDistricts();
    expect(ed.network.districts.size).toBe(0);
    expect(ed.selectedDistrictId).toBeUndefined();
    ed.undo();
    expect(ed.network.districts.size).toBe(2);
  });
});

describe('dragging a district', () => {
  const sq = rect(10, 10, 90, 90);
  const setup = () => {
    const ed = new Editor();
    ed.network.addDistrict('residential', sq);
    ed.setTool('select');
    return ed;
  };
  const first = (ed: Editor) => [...ed.network.districts.values()][0].points;

  it('follows the cursor while dragged, snaps on the grid, and drops as one undo step', () => {
    const ed = setup(); // grid 8, snapping on
    ed.pointerDown({ x: 50, y: 50 }, S0);
    expect(ed.selectedDistrictId).toBeDefined();
    ed.pointerMove({ x: 83, y: 70 }, S0); // moved by (33, 20): corner (10,10) -> (43,30) -> snaps to (40,32)
    expect(first(ed)[0]).toEqual({ x: 40, y: 32 });
    expect(first(ed)[2]).toEqual({ x: 120, y: 112 }); // shape kept
    ed.pointerMove({ x: 120, y: 90 }, S0);
    expect(first(ed)[0]).toEqual({ x: 80, y: 48 }); // moved by (70, 40): (80, 50) -> snaps to (80, 48)
    ed.pointerUp({ x: 120, y: 90 }, S0);
    expect(first(ed)[0]).toEqual({ x: 80, y: 48 });
    expect(ed.lastMessage).toBe('District moved');
    ed.undo();
    expect(first(ed)).toEqual(sq);
  });

  it('moves freely with snapping off; a plain click only selects; Esc puts it back', () => {
    const ed = setup();
    ed.setSnapEnabled(false);
    ed.pointerDown({ x: 50, y: 50 }, S0);
    ed.pointerUp({ x: 50, y: 50 }, S0);
    expect(first(ed)).toEqual(sq);
    expect(ed.canUndo).toBe(false);
    ed.pointerDown({ x: 50, y: 50 }, S0);
    ed.pointerMove({ x: 63.5, y: 41.25 }, S0);
    expect(first(ed)[0]).toEqual({ x: 23.5, y: 1.25 });
    ed.cancel();
    expect(first(ed)).toEqual(sq);
  });

  it('lots follow the district, and dragging a road still works', () => {
    const ed = new Editor();
    ed.network.addDistrict('residential', rect(-10, 0, 110, 60));
    ed.setTool('select');
    road(ed.network, { x: 0, y: 0 }, { x: 100, y: 0 });
    ed.setSnapEnabled(false);
    expect(ed.lots.length).toBeGreaterThan(0);
    ed.pointerDown({ x: 50, y: 50 }, S0);
    ed.pointerMove({ x: 50, y: 450 }, S0);
    expect(ed.lots.length).toBe(0); // moved well away from the road
    ed.pointerUp({ x: 50, y: 450 }, S0);
    ed.undo();
    expect(ed.lots.length).toBeGreaterThan(0);
    ed.pointerMove({ x: 50, y: 450 }, S0);
    ed.pointerDown({ x: 50, y: 0 }, S0); // press on the road
    expect(ed.selectedEdgeId).toBeDefined();
    expect(ed.selectedDistrictId).toBeUndefined();
  });
});

describe('show / hide districts', () => {
  it('defaults on, hides and restores the districts, and hidden ones can’t be picked', () => {
    const ed = new Editor();
    ed.network.addDistrict('residential', rect(10, 10, 90, 90));
    ed.setTool('select');
    expect(ed.showDistricts).toBe(true);
    expect(ed.renderState().showDistricts).toBe(true);
    ed.setShowDistricts(false);
    expect(ed.renderState().showDistricts).toBe(false);
    ed.pointerDown({ x: 50, y: 50 }, S0);
    ed.pointerUp({ x: 50, y: 50 }, S0);
    expect(ed.selectedDistrictId).toBeUndefined();
    expect(ed.network.districts.size).toBe(1); // hiding changes nothing in the plan
    ed.setShowDistricts(true);
    ed.pointerDown({ x: 50, y: 50 }, S0);
    expect(ed.selectedDistrictId).toBeDefined();
  });
});

describe('district persistence', () => {
  it('saves, loads, merges by uid, and skips damaged districts', () => {
    const net = new RoadNetwork();
    const d = net.addDistrict('rural', rect(0, 0, 200, 200));
    const back = parsePlan(serializePlan(net, settings)).network;
    expect([...back.districts.values()].map((x) => [x.uid, x.zone, x.points.length])).toEqual([[d.uid, 'rural', 4]]);

    const theirs = parsePlan(serializePlan(net, settings)).network;
    theirs.addDistrict('business', rect(300, 0, 400, 100));
    const { network, report } = mergeNetworks(back, theirs);
    expect(network.districts.size).toBe(2);
    expect(report.addedDistricts).toBe(1);

    const raw = JSON.parse(serializePlan(net, settings));
    raw.network.districts.push({ id: 'd99', zone: 'castle', points: rect(0, 0, 50, 50) }, { id: 'd98', zone: 'rural', points: rect(0, 0, 2, 2) });
    const res = parsePlan(JSON.stringify(raw));
    expect(res.network.districts.size).toBe(1);
    expect(res.warnings.join(' ')).toMatch(/2 damaged districts/);
  });
});
