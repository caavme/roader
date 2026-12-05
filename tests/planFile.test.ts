import { describe, expect, it } from 'vitest';
import { RoadNetwork } from '../src/model/network';
import { applyAddParallel, planAddParallel } from '../src/model/parallel';
import { DEFAULT_RULES, placeSegment } from '../src/model/placement';
import { PlanFileError, networkBounds, parsePlan, looksBlank, planFileName, pngExportSize, serializePlan } from '../src/model/planFile';
import type { SnapResult } from '../src/model/snapping';

const free = (x: number, y: number): SnapResult => ({ kind: 'free', point: { x, y } });

function sample() {
  const net = new RoadNetwork();
  placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'two-lane' });
  placeSegment(net, { start: free(40, -40), end: free(40, 40), typeId: 'four-lane' });
  const { result } = placeSegment(net, { start: free(0, 80), end: free(96, 80), control: { x: 48, y: 120 }, typeId: 'one-way' });
  const id = result!.edgeIds[0];
  applyAddParallel(net, id, planAddParallel(net, id, DEFAULT_RULES));
  return net;
}

describe('plan files', () => {
  it('round-trips the network and settings', () => {
    const net = sample();
    const text = serializePlan(net, { gridSize: 5, parallelGap: 3 }, 'Downtown', new Date('2026-11-13T12:00:00Z'));
    const file = JSON.parse(text);
    expect(file).toMatchObject({ format: 'roader-plan', version: 1, name: 'Downtown', savedAt: '2026-11-13T12:00:00.000Z' });
    const parsed = parsePlan(text);
    expect(parsed.network.toJSON()).toEqual(net.toJSON());
    expect(parsed.settings).toEqual({ gridSize: 5, parallelGap: 3 });
    expect(parsed.name).toBe('Downtown');
    expect(parsed.warnings).toEqual([]);
    expect(parsed.network.connectedComponents()).toHaveLength(net.connectedComponents().length);
    // parallel links survive
    expect([...parsed.network.edges.values()].some((e) => e.parallelOf)).toBe(true);
  });

  it('accepts a bare network (autosave format)', () => {
    const net = sample();
    expect(parsePlan(JSON.stringify(net.toJSON())).network.toJSON()).toEqual(net.toJSON());
  });

  it.each([
    ['not json', 'Not a valid JSON'],
    ['[]', 'Not a Roader plan'],
    ['{"format":"something-else"}', 'Not a Roader plan'],
    ['{"format":"roader-plan","version":99,"network":{"nodes":[],"edges":[]}}', 'newer version'],
    ['{"format":"roader-plan","version":1}', 'no road network'],
    ['{"nodes":[{"id":"n1","pos":{"x":"a","y":0}}],"edges":[]}', 'malformed node'],
    ['{"nodes":[{"id":"n1","pos":{"x":0,"y":0}}],"edges":[{"id":"e1","start":"n1","end":"n9","typeId":"two-lane","geometry":{"kind":"straight"}}]}', 'malformed road'],
    ['{"nodes":[{"id":"n1","pos":{"x":0,"y":0}},{"id":"n2","pos":{"x":9,"y":0}}],"edges":[{"id":"e1","start":"n1","end":"n2","typeId":"two-lane","geometry":{"kind":"wiggly"}}]}', 'bad geometry'],
  ])('rejects %s', (text, message) => {
    expect(() => parsePlan(text)).toThrow(PlanFileError);
    expect(() => parsePlan(text)).toThrow(new RegExp(message, 'i'));
  });

  it('skips roads of unknown type with a warning', () => {
    const text = JSON.stringify({
      nodes: [
        { id: 'n1', pos: { x: 0, y: 0 } },
        { id: 'n2', pos: { x: 50, y: 0 } },
      ],
      edges: [{ id: 'e3', start: 'n1', end: 'n2', typeId: 'monorail', geometry: { kind: 'straight' } }],
    });
    const parsed = parsePlan(text);
    expect(parsed.network.edges.size).toBe(0);
    expect(parsed.warnings[0]).toMatch(/monorail/);
  });

  it('never reuses ids, even when the file under-reports nextId', () => {
    const text = JSON.stringify({
      nextId: 1,
      nodes: [
        { id: 'n7', pos: { x: 0, y: 0 } },
        { id: 'n8', pos: { x: 50, y: 0 } },
      ],
      edges: [{ id: 'e9', start: 'n7', end: 'n8', typeId: 'two-lane', geometry: { kind: 'straight' } }],
    });
    const net = parsePlan(text).network;
    const n = net.addNode({ x: 1, y: 1 });
    expect(['n7', 'n8', 'e9']).not.toContain(n.id);
  });

  it('computes bounds including road width', () => {
    expect(networkBounds(new RoadNetwork())).toBeUndefined();
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'two-lane' });
    expect(networkBounds(net)).toEqual({ minX: -6, minY: -6, maxX: 86, maxY: 6 });
  });

  it('makes safe file names', () => {
    expect(planFileName('Downtown / v2: final')).toBe('Downtown-v2-final.roader.json');
    expect(planFileName('   ', '.png')).toBe('roader-plan.png');
  });
});

describe('PNG export sizing', () => {
  const box = (w: number, h: number) => ({ minX: 0, minY: 0, maxX: w, maxY: h });
  it('uses 6 px/m for small plans and keeps both sides within 4096 px for large ones', () => {
    expect(pngExportSize(box(100, 50))).toMatchObject({ zoom: 6, width: 792, height: 492 });
    for (const [w, h] of [[8000, 300], [40000, 200], [120000, 100], [30000, 30000], [10, 10]]) {
      const s = pngExportSize(box(w, h));
      expect(s.width).toBeLessThanOrEqual(4096);
      expect(s.height).toBeLessThanOrEqual(4096);
      expect(s.width).toBeGreaterThan(0);
      expect(s.height).toBeGreaterThan(0);
      expect(s.zoom).toBeGreaterThan(0);
    }
  });
});

describe('blank PNG detection', () => {
  it('flags wiped canvases and accepts painted ones', () => {
    expect(looksBlank([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(true);
    expect(looksBlank([])).toBe(true);
    expect(looksBlank([38, 51, 43, 255, 38, 51, 43, 255, 242, 242, 238, 255])).toBe(false);
    expect(looksBlank([38, 51, 43, 255, 0, 0, 0, 0])).toBe(true);
  });
});
