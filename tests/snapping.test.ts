import { describe, expect, it } from 'vitest';
import { RoadNetwork } from '../src/model/network';
import { placeSegment } from '../src/model/placement';
import { snapControlPoint, snapPoint, snapToGrid, SnapOptions } from '../src/model/snapping';

const opts: SnapOptions = { gridSize: 8, gridEnabled: true, nodeRadius: 2, edgeRadius: 2 };

function straightRoad(net: RoadNetwork, ax: number, ay: number, bx: number, by: number, typeId = 'two-lane') {
  const { result } = placeSegment(net, {
    start: snapPoint(net, { x: ax, y: ay }, { ...opts, gridEnabled: false }),
    end: snapPoint(net, { x: bx, y: by }, { ...opts, gridEnabled: false }),
    typeId,
  });
  if (!result) throw new Error('placement failed');
  return result;
}

describe('grid snapping', () => {
  it('rounds to the nearest grid intersection', () => {
    expect(snapToGrid({ x: 3.9, y: 4.1 }, 8)).toEqual({ x: 0, y: 8 });
    expect(snapToGrid({ x: -3.9, y: -12.1 }, 8)).toEqual({ x: 0, y: -16 });
    expect(snapToGrid({ x: 10.2, y: 1.4 }, 2.5)).toEqual({ x: 10, y: 2.5 });
  });

  it('snaps free points to the grid when enabled', () => {
    const r = snapPoint(new RoadNetwork(), { x: 13, y: 21 }, opts);
    expect(r).toEqual({ kind: 'grid', point: { x: 16, y: 24 } });
  });

  it('leaves points alone when snapping is disabled', () => {
    const r = snapPoint(new RoadNetwork(), { x: 13, y: 21 }, { ...opts, gridEnabled: false });
    expect(r).toEqual({ kind: 'free', point: { x: 13, y: 21 } });
  });

  it('respects a changed grid size', () => {
    expect(snapPoint(new RoadNetwork(), { x: 13, y: 21 }, { ...opts, gridSize: 5 }).point).toEqual({ x: 15, y: 20 });
  });

  it('snaps control points to the grid only when enabled', () => {
    expect(snapControlPoint({ x: 5, y: 5 }, opts)).toEqual({ x: 8, y: 8 });
    expect(snapControlPoint({ x: 5, y: 5 }, { ...opts, gridEnabled: false })).toEqual({ x: 5, y: 5 });
  });
});

describe('network snapping', () => {
  it('prefers existing nodes over the grid', () => {
    const net = new RoadNetwork();
    const { startNodeId } = straightRoad(net, 1, 1, 41, 1);
    // (2, 0) is closest to grid point (0, 0), but within node range of (1, 1).
    const r = snapPoint(net, { x: 2, y: 0 }, opts);
    expect(r).toEqual({ kind: 'node', point: { x: 1, y: 1 }, nodeId: startNodeId });
  });

  it('node pick radius grows with road width', () => {
    const net = new RoadNetwork();
    straightRoad(net, 0, 0, 40, 0, 'four-lane'); // 17 m wide
    const r = snapPoint(net, { x: -6, y: 5 }, { ...opts, gridEnabled: false });
    expect(r.kind).toBe('node');
  });

  it('snaps onto the middle of an existing road', () => {
    const net = new RoadNetwork();
    straightRoad(net, 0, 0, 40, 0);
    const r = snapPoint(net, { x: 21.3, y: 3 }, { ...opts, gridEnabled: false });
    expect(r.kind).toBe('edge');
    expect(r.point.x).toBeCloseTo(21.3, 4);
    expect(r.point.y).toBeCloseTo(0, 6);
    if (r.kind === 'edge') expect(r.t).toBeCloseTo(21.3 / 40, 4);
  });

  it('prefers a grid-aligned point on a grid-aligned road', () => {
    const net = new RoadNetwork();
    straightRoad(net, 0, 0, 40, 0);
    const r = snapPoint(net, { x: 23, y: 2 }, opts);
    expect(r.kind).toBe('edge');
    expect(r.point.x).toBeCloseTo(24, 6);
  });

  it('snaps to the end node when a road point is too close to it', () => {
    const net = new RoadNetwork();
    const { endNodeId } = straightRoad(net, 0, 0, 40, 0);
    const r = snapPoint(net, { x: 37, y: 4.5 }, { ...opts, gridEnabled: false });
    expect(r).toMatchObject({ kind: 'node', nodeId: endNodeId });
  });

  it('can ignore the network', () => {
    const net = new RoadNetwork();
    straightRoad(net, 0, 0, 40, 0);
    expect(snapPoint(net, { x: 1, y: 1 }, { ...opts, snapToNetwork: false }).kind).toBe('grid');
  });
});
