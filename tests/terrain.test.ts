import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { mergeNetworks } from '../src/model/merge';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { placeSegment } from '../src/model/placement';
import { MAX_FILL_CELLS, TERRAIN_TYPES, TerrainLayer, cellsAlong, floodFill, getTerrainType } from '../src/model/terrain';
import type { Vec2 } from '../src/model/vec';

const settings = { gridSize: 8, parallelGap: 2 };
const box = { minI: -50, minJ: -50, maxI: 50, maxJ: 50 };
const S0 = { x: 0, y: 0 };

/** Paint cells from an ASCII map: T trees, F farm land, G grass, S sand, . bare (line = row j, char = column i). */
function layerFrom(rows: string[]): TerrainLayer {
  const l = new TerrainLayer();
  l.cellSize = 8;
  const ids: Record<string, string> = { T: 'trees', F: 'farmland', G: 'grass', S: 'sand' };
  rows.forEach((r, j) => [...r].forEach((c, i) => ids[c] && l.set(i, j, ids[c])));
  return l;
}
function asRows(l: TerrainLayer, w: number, h: number): string[] {
  const ch: Record<string, string> = { trees: 'T', farmland: 'F', grass: 'G', sand: 'S' };
  return Array.from({ length: h }, (_, j) => Array.from({ length: w }, (_, i) => ch[l.get(i, j) ?? ''] ?? '.').join(''));
}

describe('terrain types', () => {
  it('include trees and farm land with colours', () => {
    expect(TERRAIN_TYPES.map((t) => t.id)).toEqual(expect.arrayContaining(['trees', 'farmland']));
    expect(getTerrainType('farmland').name).toBe('Farm land');
    for (const t of TERRAIN_TYPES) expect(t.color).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('bucket fill', () => {
  it('fills only the 4-connected region of matching cells', () => {
    const l = layerFrom([
      'TTF..',
      'TFF.T', // (4,1) is not connected to the left trees
      'FTF..', // (1,2) touches the region only diagonally
    ]);
    const res = floodFill(l, 0, 0, 'grass', box);
    expect(res.changed).toBe(3);
    expect(asRows(l, 5, 3)).toEqual(['GGF..', 'GFF.T', 'FTF..']);
  });

  it('fills bare ground inside a closed outline and nothing outside it', () => {
    const l = layerFrom(['TTTTT', 'T...T', 'T.T.T', 'TTTTT']);
    expect(floodFill(l, 1, 1, 'farmland', box).changed).toBe(5);
    expect(asRows(l, 6, 5)).toEqual(['TTTTT.', 'TFFFT.', 'TFTFT.', 'TTTTT.', '......']);
  });

  it('keeps an open bare-ground fill inside the given limit', () => {
    const l = new TerrainLayer();
    l.cellSize = 8;
    expect(floodFill(l, 0, 0, 'trees', { minI: 0, minJ: 0, maxI: 3, maxJ: 2 }).changed).toBe(12);
    expect(l.get(4, 0)).toBeUndefined();
    expect(floodFill(l, 10, 10, 'trees', { minI: 0, minJ: 0, maxI: 3, maxJ: 2 }).error).toMatch(/inside the plan/);
  });

  it('refuses an oversized fill without changing anything', () => {
    const l = new TerrainLayer();
    l.cellSize = 1;
    const side = Math.ceil(Math.sqrt(MAX_FILL_CELLS)) + 1;
    const res = floodFill(l, 0, 0, 'trees', { minI: 0, minJ: 0, maxI: side, maxJ: side });
    expect(res.error).toMatch(/too large/);
    expect(l.size).toBe(0);
  });

  it('filling with the same terrain changes nothing', () => {
    expect(floodFill(layerFrom(['TT']), 0, 0, 'trees', box).changed).toBe(0);
  });
});

describe('brush traversal', () => {
  it('returns exactly the cells a segment crosses, with no gaps', () => {
    expect(cellsAlong({ x: 1, y: 1 }, { x: 30, y: 1 }, 8)).toEqual([[0, 0], [1, 0], [2, 0], [3, 0]]);
    const diag = cellsAlong({ x: 1, y: 1 }, { x: 23, y: 15 }, 8);
    for (let n = 1; n < diag.length; n++) {
      const [a, b] = [diag[n - 1], diag[n]];
      expect(Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])).toBe(1); // 4-connected steps
    }
    expect(diag[diag.length - 1]).toEqual([2, 1]);
    expect(cellsAlong({ x: -1, y: -1 }, { x: -1, y: -1 }, 8)).toEqual([[-1, -1]]);
  });
});

function drag(ed: Editor, pts: Vec2[]): void {
  ed.pointerDown(pts[0], S0);
  for (const p of pts.slice(1)) ed.pointerMove(p, S0);
  ed.pointerUp(pts[pts.length - 1], S0);
}

describe('paint tools in the editor', () => {
  it('brush paints only the cells under the stroke, as one undo step', () => {
    const ed = new Editor();
    ed.setTool('brush');
    ed.setTerrain('farmland');
    drag(ed, [{ x: 4, y: 4 }, { x: 20, y: 4 }, { x: 36, y: 4 }]);
    expect([...ed.network.terrain.cells.entries()].sort()).toEqual([
      ['0,0', 'farmland'], ['1,0', 'farmland'], ['2,0', 'farmland'], ['3,0', 'farmland'], ['4,0', 'farmland'],
    ]);
    expect(ed.network.terrain.cellSize).toBe(ed.gridSize);
    ed.undo();
    expect(ed.network.terrain.size).toBe(0);
    ed.redo();
    expect(ed.network.terrain.size).toBe(5);
  });

  it('bucket and brush share the selected terrain; a fill is one undo step', () => {
    const ed = new Editor();
    ed.setTerrain('trees');
    ed.setTool('brush');
    drag(ed, [{ x: 4, y: 4 }, { x: 20, y: 4 }, { x: 20, y: 20 }, { x: 4, y: 20 }, { x: 4, y: 4 }]); // 3x3 ring
    expect(ed.network.terrain.size).toBe(8);
    ed.setTerrain('farmland');
    ed.setTool('bucket');
    ed.pointerDown({ x: 12, y: 12 }, S0);
    ed.pointerUp({ x: 12, y: 12 }, S0);
    expect(asRows(ed.network.terrain, 4, 4)).toEqual(['TTT.', 'TFT.', 'TTT.', '....']);
    ed.undo();
    expect(ed.network.terrain.get(1, 1)).toBeUndefined();
    expect(ed.network.terrain.size).toBe(8);
  });

  it('erase clears cells; Esc during a stroke puts them back', () => {
    const ed = new Editor();
    ed.setTool('brush');
    drag(ed, [{ x: 4, y: 4 }, { x: 28, y: 4 }]);
    ed.setTerrain('erase');
    ed.pointerDown({ x: 4, y: 4 }, S0);
    ed.pointerMove({ x: 28, y: 4 }, S0);
    expect(ed.network.terrain.size).toBe(0);
    ed.cancel();
    expect(ed.network.terrain.size).toBe(4);
  });

  it('roads still place over painted terrain', () => {
    const ed = new Editor();
    placeSegment(ed.network, { start: { kind: 'free', point: { x: 0, y: 0 } }, end: { kind: 'free', point: { x: 80, y: 0 } }, typeId: 'two-lane' });
    ed.setTool('bucket');
    ed.pointerDown({ x: 40, y: 40 }, S0);
    expect(ed.network.terrain.size).toBeGreaterThan(0);
    ed.setTool('straight');
    ed.setSnapEnabled(false);
    for (const p of [{ x: 0, y: 40 }, { x: 80, y: 40 }]) {
      ed.pointerDown(p, S0);
      ed.pointerUp(p, S0);
    }
    expect(ed.network.edges.size).toBe(2);
  });
});

describe('terrain persistence', () => {
  it('saves and loads run-length encoded, and merges cells from the other copy', () => {
    const net = new RoadNetwork();
    net.terrain.cellSize = 8;
    for (let i = 0; i < 10; i++) net.terrain.set(i, 0, 'trees');
    net.terrain.set(3, 2, 'farmland');
    expect(net.toJSON().terrain!.runs).toEqual([[0, 0, 10, 'trees'], [2, 3, 1, 'farmland']]);
    const back = parsePlan(serializePlan(net, settings)).network;
    expect([...back.terrain.cells.entries()].sort()).toEqual([...net.terrain.cells.entries()].sort());
    expect(back.terrain.cellSize).toBe(8);

    const theirs = parsePlan(serializePlan(net, settings)).network;
    theirs.terrain.set(0, 5, 'sand');
    theirs.terrain.set(0, 0, 'grass'); // also painted here: this map's cell is kept
    const { network, report } = mergeNetworks(back, theirs);
    expect(network.terrain.get(0, 5)).toBe('sand');
    expect(network.terrain.get(0, 0)).toBe('trees');
    expect(report.addedTerrain).toBe(1);
  });

  it('skips damaged terrain runs with a warning', () => {
    const net = new RoadNetwork();
    net.terrain.cellSize = 8;
    net.terrain.set(0, 0, 'trees');
    const raw = JSON.parse(serializePlan(net, settings));
    raw.network.terrain.runs.push([0, 1, 2, 'lava'], ['x']);
    const res = parsePlan(JSON.stringify(raw));
    expect(res.network.terrain.size).toBe(1);
    expect(res.warnings.join(' ')).toMatch(/2 damaged terrain runs/);
  });
});
