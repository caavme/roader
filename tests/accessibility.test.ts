import { describe, expect, it } from 'vitest';
import { analyzeAccessibility } from '../src/model/accessibility';
import { RoadNetwork } from '../src/model/network';
import { importOsm } from '../src/model/osm';
import SAMPLE from '../public/samples/sample-town.osm?raw';

/** Build a network from [fromIndex, toIndex, typeId] edges over points on a line. */
function build(n: number, edges: [number, number, string][]) {
  const net = new RoadNetwork();
  const ids = Array.from({ length: n }, (_, i) => net.addNode({ x: i * 100, y: 0 }).id);
  const out = edges.map(([a, b, t]) => net.addEdge(ids[a], ids[b], t));
  return { net, ids, edges: out };
}

describe('accessibility analysis', () => {
  it('reports a fully connected two-way network as accessible', () => {
    const { net } = build(4, [[0, 1, 'two-lane'], [1, 2, 'two-lane'], [2, 3, 'four-lane']]);
    const r = analyzeAccessibility(net);
    expect(r.roads).toEqual([]);
    expect(r.islands).toEqual([]);
  });

  it('flags a highway on a separate island as disconnected', () => {
    const { net, edges } = build(5, [[0, 1, 'two-lane'], [1, 2, 'two-lane'], [3, 4, 'highway']]);
    const r = analyzeAccessibility(net);
    expect(r.highways).toMatchObject({ total: 1, accessible: 0 });
    expect(r.highways.inaccessible[0]).toMatchObject({ edgeId: edges[2].id, cause: 'disconnected' });
    expect(r.islands).toHaveLength(1);
  });

  it('accepts a highway with ramps in both directions', () => {
    // 0-1-2 two-way street, highway 1->3 and 3->2 (on-ramp at 1, off-ramp at 2) via one-way ramps.
    const { net } = build(4, [[0, 1, 'two-lane'], [1, 2, 'two-lane'], [1, 3, 'highway'], [3, 2, 'highway']]);
    expect(analyzeAccessibility(net).roads).toEqual([]);
  });

  it('distinguishes no-entry and no-exit one-way roads', () => {
    // Street 0-1; one-way 2->1 (can't be entered: nothing reaches 2), one-way 1->3 (trap).
    const { net, edges } = build(4, [[0, 1, 'two-lane'], [2, 1, 'one-way'], [1, 3, 'one-way']]);
    const causes = Object.fromEntries(analyzeAccessibility(net).roads.map((x) => [x.edgeId, x.cause]));
    expect(causes[edges[1].id]).toBe('no-entry');
    expect(causes[edges[2].id]).toBe('no-exit');
  });

  it('sample town: Harbor Expressway is a disconnected island; Elm and Pine streets are one-way traps', () => {
    const net = importOsm(SAMPLE).network;
    const r = analyzeAccessibility(net);
    expect(r.highways.total).toBe(2);
    expect(r.highways.inaccessible.map((h) => h.cause)).toEqual(['disconnected', 'disconnected']);
    expect(r.highways.inaccessible.every((h) => net.getEdge(h.edgeId).name === 'Harbor Expressway')).toBe(true);
    expect(r.islands).toHaveLength(1);
    const byName = (n: string) => r.roads.filter((x) => x.name === n).map((x) => x.cause).sort();
    expect(byName('Elm Street')).toEqual(['no-entry', 'no-exit']);
    expect(byName('Pine Street')).toEqual(['no-entry', 'no-entry']);
    // Everything else (Main, Oak, Lake, service road) is accessible.
    expect(r.roads).toHaveLength(6);
  });
});
