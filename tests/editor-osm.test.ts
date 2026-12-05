import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import SAMPLE from '../public/samples/sample-town.osm?raw';

function setup() {
  const ed = new Editor();
  ed.importOsm(SAMPLE, 'sample-town.osm');
  ed.setTool('select');
  return ed;
}

const nodeByOsm = (ed: Editor, id: number) => [...ed.network.nodes.values()].find((n) => n.osmId === id)!;
const screen = { x: 0, y: 0 };

describe('editing imported OSM roads in the editor', () => {
  it('drags a node, then undo puts it back', () => {
    const ed = setup();
    const n = nodeByOsm(ed, 3);
    const start = { ...n.pos };
    ed.pointerMove(start, screen);
    ed.pointerDown(start, screen);
    ed.pointerMove({ x: start.x + 13, y: start.y + 21 }, screen);
    ed.pointerUp({ x: start.x + 13, y: start.y + 21 }, screen);
    // snapped to the 8 m grid
    expect(ed.network.getNode(n.id).pos.x % 8).toBeCloseTo(0, 9);
    expect(ed.network.getNode(n.id).pos).not.toEqual(start);
    expect(ed.exportOsm().summary.nodes.modified).toBe(1);
    ed.undo();
    expect(nodeByOsm(ed, 3).pos).toEqual(start);
    expect(ed.exportOsm().summary.nodes.modified).toBe(0);
  });

  it('renames and retypes a whole OSM way from one selected segment', () => {
    const ed = setup();
    const seg = [...ed.network.edges.values()].find((e) => e.osm?.wayId === 100)!;
    ed.selectedEdgeId = seg.id;
    expect(ed.scopeEdges()).toHaveLength(4);
    ed.setSelectedName('High Street');
    ed.setSelectedType('two-lane');
    const way = [...ed.network.edges.values()].filter((e) => e.osm?.wayId === 100);
    expect(way.every((e) => e.name === 'High Street' && e.typeId === 'two-lane')).toBe(true);
    expect(ed.exportOsm().summary.ways.modified).toBe(1);

    ed.setEditWholeWay(false);
    expect(ed.scopeEdges()).toEqual([seg.id]);
  });

  it('reset discards edits but keeps the import; undo brings the edits back', () => {
    const ed = setup();
    ed.selectedEdgeId = [...ed.network.edges.values()].find((e) => e.osm?.wayId === 105)!.id;
    ed.deleteSelected();
    expect(ed.exportOsm().summary.ways.deleted).toBe(1);
    ed.resetToOsm();
    expect(ed.exportOsm().summary.ways.deleted).toBe(0);
    ed.undo();
    expect(ed.exportOsm().summary.ways.deleted).toBe(1);
    expect(ed.osm?.source).toBe('sample-town.osm');
  });

  it('undoing the import also removes the OSM source', () => {
    const ed = new Editor();
    ed.importOsm(SAMPLE, 'sample-town.osm');
    ed.undo();
    expect(ed.osm).toBeUndefined();
    expect(ed.network.edges.size).toBe(0);
  });
});
