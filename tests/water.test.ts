import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { mergeNetworks } from '../src/model/merge';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { DEFAULT_WATERWAY_WIDTH, polygonArea, selfIntersects, validateWater, waterContains } from '../src/model/water';
import { Vec2 } from '../src/model/vec';

const square: Vec2[] = [
  { x: 0, y: 0 },
  { x: 40, y: 0 },
  { x: 40, y: 40 },
  { x: 0, y: 40 },
];
const river: Vec2[] = [
  { x: -50, y: 80 },
  { x: 0, y: 100 },
  { x: 60, y: 90 },
];
const settings = { gridSize: 8, parallelGap: 2 };

function clickAll(ed: Editor, pts: Vec2[]) {
  const s = { x: 0, y: 0 };
  for (const p of pts) {
    ed.pointerMove(p, s);
    ed.pointerDown(p, s);
    ed.pointerUp(p, s);
  }
}

describe('water geometry', () => {
  it('validates lakes and waterways', () => {
    expect(validateWater('lake', square)).toEqual([]);
    expect(validateWater('lake', square.slice(0, 2))[0]).toMatch(/3 points/);
    expect(validateWater('lake', [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 2 }])[0]).toMatch(/too small/);
    const bowtie = [square[0], square[2], square[1], square[3]];
    expect(selfIntersects(bowtie)).toBe(true);
    expect(validateWater('lake', bowtie)[0]).toMatch(/crosses itself/);
    expect(validateWater('waterway', river)).toEqual([]);
    expect(validateWater('waterway', river, 0)[0]).toMatch(/width/);
    expect(validateWater('waterway', [{ x: 0, y: 0 }, { x: 1, y: 0 }])[0]).toMatch(/too short/);
    expect(Math.abs(polygonArea(square))).toBe(1600);
  });

  it('hit-tests inside a lake and within a waterway’s width', () => {
    const net = new RoadNetwork();
    const lake = net.addWater('lake', square);
    const way = net.addWater('waterway', river, 10);
    expect(waterContains(lake, { x: 20, y: 20 })).toBe(true);
    expect(waterContains(lake, { x: 60, y: 20 })).toBe(false);
    expect(net.waterAt({ x: 0, y: 104 })?.id).toBe(way.id);
    expect(net.waterAt({ x: 0, y: 120 })).toBeUndefined();
  });
});

describe('drawing water in the editor', () => {
  it('draws a lake: click points, click the first point to close', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('lake');
    clickAll(ed, [...square, square[0]]);
    const lakes = [...ed.network.water.values()];
    expect(lakes).toHaveLength(1);
    expect(lakes[0]).toMatchObject({ kind: 'lake', points: square });
    expect(ed.waterDraft).toHaveLength(0);
  });

  it('draws a waterway with the chosen width, finishing with a double-click', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('waterway');
    expect(ed.setWaterwayWidth(12)).toBe(true);
    expect(ed.setWaterwayWidth(0)).toBe(false);
    clickAll(ed, [...river, river[2]]);
    const [w] = [...ed.network.water.values()];
    expect(w).toMatchObject({ kind: 'waterway', points: river, width: 12 });
  });

  it('Enter finishes, Backspace removes a point, Esc cancels, invalid shapes are refused', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.setTool('waterway');
    clickAll(ed, river);
    ed.removeLastWaterPoint();
    expect(ed.waterDraft).toHaveLength(2);
    ed.finishWater();
    expect(ed.network.water.size).toBe(1);

    ed.setTool('lake');
    clickAll(ed, square.slice(0, 2));
    ed.finishWater(); // only 2 points
    expect(ed.network.water.size).toBe(1);
    expect(ed.lastMessage).toMatch(/3 points/);
    ed.cancel();
    expect(ed.waterDraft).toHaveLength(0);
  });

  it('select and delete a water feature; bulldoze removes one; undo restores', () => {
    const ed = new Editor();
    ed.network.addWater('lake', square);
    ed.network.addWater('waterway', river);
    ed.setTool('select');
    clickAll(ed, [{ x: 20, y: 20 }]);
    expect(ed.selectedWaterId).toBeDefined();
    ed.deleteSelected();
    expect(ed.network.water.size).toBe(1);
    ed.setTool('bulldoze');
    clickAll(ed, [{ x: 0, y: 100 }]);
    expect(ed.network.water.size).toBe(0);
    ed.undo();
    ed.undo();
    expect(ed.network.water.size).toBe(2);
  });

  it('existing road tools are unaffected', () => {
    const ed = new Editor();
    ed.setSnapEnabled(false);
    ed.network.addWater('lake', square);
    ed.setTool('straight');
    clickAll(ed, [{ x: -20, y: 20 }, { x: 60, y: 20 }]); // a road across the lake (a bridge)
    expect(ed.network.edges.size).toBe(1);
  });
});

describe('water persistence', () => {
  it('saves, reloads, survives undo snapshots and merges by uid', () => {
    const net = new RoadNetwork();
    const lake = net.addWater('lake', square);
    net.addWater('waterway', river);
    const back = parsePlan(serializePlan(net, settings)).network;
    expect([...back.water.values()].map((w) => [w.uid, w.kind, w.points.length, w.width])).toEqual([
      [lake.uid, 'lake', 4, undefined],
      [expect.any(String), 'waterway', 3, DEFAULT_WATERWAY_WIDTH],
    ]);
    expect(RoadNetwork.fromJSON(net.toJSON()).water.size).toBe(2);

    const theirs = parsePlan(serializePlan(net, settings)).network;
    theirs.addWater('lake', square.map((p) => ({ x: p.x + 100, y: p.y })));
    const { network, report } = mergeNetworks(back, theirs);
    expect(network.water.size).toBe(3);
    expect(report.addedWater).toBe(1);
  });

  it('skips damaged water entries with a warning instead of failing', () => {
    const net = new RoadNetwork();
    net.addWater('lake', square);
    const json = JSON.parse(serializePlan(net, settings));
    json.network.water.push({ id: 'w99', kind: 'lake', points: [{ x: 0, y: 0 }] });
    const parsed = parsePlan(JSON.stringify(json));
    expect(parsed.network.water.size).toBe(1);
    expect(parsed.warnings.join()).toMatch(/water/);
  });
});
