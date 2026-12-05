import { describe, expect, it } from 'vitest';
import { RoadNetwork } from '../src/model/network';
import { placeSegment } from '../src/model/placement';
import { networkBounds } from '../src/model/planFile';
import { generateLots } from '../src/model/districts';
import { planToSvg } from '../src/render/svgExport';
import type { SnapResult } from '../src/model/snapping';

const free = (x: number, y: number): SnapResult => ({ kind: 'free', point: { x, y } });

describe('svg export (no canvas needed)', () => {
  it('draws roads and water into well-formed SVG', () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(80, 0), typeId: 'two-lane' });
    placeSegment(net, { start: free(80, 0), end: free(80, 60), typeId: 'highway' });
    net.addWater('lake', [{ x: 10, y: 30 }, { x: 40, y: 30 }, { x: 25, y: 55 }]);
    const svg = planToSvg(net, networkBounds(net)!);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect((svg.match(/<path /g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(svg).toContain('#3a78a8'); // lake
    expect(svg).not.toMatch(/NaN|undefined/);
  });

  const build = () => {
    const net = new RoadNetwork();
    placeSegment(net, { start: free(0, 0), end: free(200, 0), typeId: 'two-lane' });
    net.addWater('lake', [{ x: 10, y: 80 }, { x: 40, y: 80 }, { x: 25, y: 110 }]);
    net.addDistrict('residential', [{ x: 0, y: 4 }, { x: 200, y: 4 }, { x: 200, y: 40 }, { x: 0, y: 40 }]);
    net.addTown([{ x: -20, y: -20 }, { x: 220, y: -20 }, { x: 220, y: 60 }, { x: -20, y: 60 }], 'Oakfield');
    return net;
  };

  const paths = (svg: string) => (svg.match(/<path /g) ?? []).length;

  it('is unchanged when every item is off (default)', () => {
    const net = build();
    const b = networkBounds(net)!;
    const flat = planToSvg(net, b);
    expect(planToSvg(net, b, 16, {})).toBe(flat);
    expect(planToSvg(net, b, 16, { towns: false, districts: false })).toBe(flat);
  });

  it('draws each item independently: districts without lots, lots without districts, towns alone', () => {
    const net = build();
    const lots = generateLots(net);
    expect(lots.length).toBeGreaterThan(0);
    const b = networkBounds(net)!;
    const base = paths(planToSvg(net, b));
    const districtsOnly = planToSvg(net, b, 16, { districts: true });
    expect(paths(districtsOnly)).toBe(base + 1);
    expect(districtsOnly).toContain('fill-opacity="0.2"');
    expect(districtsOnly).not.toContain('fill-opacity="0.55"'); // no lots
    const lotsOnly = planToSvg(net, b, 16, { lots });
    expect(paths(lotsOnly)).toBe(base + lots.length);
    expect(lotsOnly).not.toContain('fill-opacity="0.2"'); // no districts
    expect(paths(planToSvg(net, b, 16, { towns: true }))).toBe(base + 1);
    const all = planToSvg(net, b, 16, { towns: true, districts: true, lots });
    expect(paths(all)).toBe(base + 2 + lots.length);
    expect(all).not.toMatch(/NaN|undefined/);
  });
});
