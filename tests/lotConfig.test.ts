import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { LOT_TYPES, SITE_TYPES, generateLots, getLotType, isSiteId, isZoneId, lotTypesVersion } from '../src/model/districts';
import { addSite, applyLotConfig, getLotConfig, removeSite, resetLotConfig, setLotSize } from '../src/model/lotConfig';
import { RoadNetwork } from '../src/model/network';
import { Vec2 } from '../src/model/vec';

const S0 = { x: 0, y: 0 };
const rect = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];

function roadOn(net: RoadNetwork, a: Vec2, b: Vec2) {
  return net.addEdge(net.addNode(a).id, net.addNode(b).id, 'two-lane');
}

afterEach(() => resetLotConfig());

describe('lot size', () => {
  it('resizes a lot type and lays lots out at the new size', () => {
    const net = new RoadNetwork();
    roadOn(net, { x: 0, y: 0 }, { x: 200, y: 0 });
    net.addDistrict('residential', rect(-50, -100, 250, 100));
    expect(generateLots(net).length).toBe(2 * Math.floor(200 / 18));
    expect(setLotSize('residential', 40, 33)).toBeUndefined();
    expect(getLotType('residential')).toMatchObject({ frontage: 40, depth: 33 });
    expect(generateLots(net).length).toBe(2 * Math.floor(200 / 40));
  });

  it('rejects out-of-range or unknown input without changing anything', () => {
    expect(setLotSize('residential', 0, 33)).toMatch(/Frontage/);
    expect(setLotSize('residential', 18, 9999)).toMatch(/Depth/);
    expect(setLotSize('residential', NaN, 33)).toMatch(/number/);
    expect(setLotSize('nope', 10, 10)).toMatch(/Unknown/);
    expect(getLotType('residential')).toMatchObject({ frontage: 18, depth: 33 });
  });

  it('the editor drops its lot cache when a size changes', () => {
    const ed = new Editor();
    roadOn(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    ed.network.addDistrict('residential', rect(-50, -100, 250, 100));
    const before = ed.lots.length;
    expect(ed.setLotTypeSize('residential', 36, 33)).toBeUndefined();
    expect(ed.lots.length).toBe(2 * Math.floor(200 / 36));
    expect(ed.lots.length).toBeLessThan(before);
  });
});

describe('sites: add, remove, resize', () => {
  it('adds a site that can be looked up and selected', () => {
    const n = SITE_TYPES.length;
    const r = addSite({ name: 'Depot', frontage: 50, depth: 30 });
    expect('id' in r && r.id).toBe('custom-depot');
    expect(SITE_TYPES.length).toBe(n + 1);
    expect(isSiteId('custom-depot') && isZoneId('custom-depot')).toBe(true);
    expect(getLotType('custom-depot')).toMatchObject({ name: 'Depot', kind: 'site', frontage: 50, depth: 30 });
    const ed = new Editor();
    const added = ed.addSiteType({ name: 'Yard', frontage: 20, depth: 20 });
    expect('id' in added && ed.zoneId).toBe('custom-yard');
  });

  it('refuses empty, duplicate and badly sized sites', () => {
    expect(addSite({ name: '  ', frontage: 10, depth: 10 })).toHaveProperty('error');
    expect(addSite({ name: 'bank', frontage: 10, depth: 10 })).toHaveProperty('error'); // built-in "Bank", case-insensitive
    expect(addSite({ name: 'Tiny', frontage: 0, depth: 10 })).toHaveProperty('error');
    expect(SITE_TYPES.some((t) => t.name === 'Tiny')).toBe(false);
  });

  it('removes a built-in or custom site, and the type stops existing', () => {
    expect(removeSite('bank')).toBeUndefined();
    expect(isZoneId('bank')).toBe(false);
    expect(SITE_TYPES.some((t) => t.id === 'bank')).toBe(false);
    const r = addSite({ name: 'Depot', frontage: 50, depth: 30 }) as { id: string };
    expect(removeSite(r.id)).toBeUndefined();
    expect(isZoneId(r.id)).toBe(false);
    expect(removeSite('bank')).toMatch(/Unknown/);
  });

  it('refuses to remove a site that is placed on the map, and falls back the selected type when removed', () => {
    const ed = new Editor();
    roadOn(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    ed.setTool('lots');
    ed.setZone('church');
    ed.pointerMove({ x: 100, y: 20 }, S0);
    ed.pointerDown({ x: 100, y: 20 }, S0);
    ed.pointerUp({ x: 100, y: 20 }, S0);
    expect(ed.lotTypeUsage('church')).toBe(1);
    expect(ed.removeSiteType('church')).toMatch(/placed 1 time/);
    expect(isZoneId('church')).toBe(true);
    ed.undo();
    expect(ed.zoneId).toBe('church');
    expect(ed.removeSiteType('church')).toBeUndefined();
    expect(ed.zoneId).toBe('residential');
  });

  it('resizes a site: the Lots tool then places it at the new size', () => {
    const ed = new Editor();
    roadOn(ed.network, { x: 0, y: 0 }, { x: 200, y: 0 });
    expect(ed.setLotTypeSize('church', 50, 25)).toBeUndefined();
    expect(getLotType('church')).toMatchObject({ frontage: 50, depth: 25 });
    ed.setTool('lots');
    ed.setZone('church');
    ed.pointerMove({ x: 100, y: 20 }, S0);
    ed.pointerDown({ x: 100, y: 20 }, S0);
    ed.pointerUp({ x: 100, y: 20 }, S0);
    const [lot] = ed.lots;
    const xs = lot.corners.map((p) => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(50, 3);
    expect(ed.lastMessage).toMatch(/\(50 × 25 m\)/);
  });

  it('changing any size bumps the version so palettes and caches refresh', () => {
    const v = lotTypesVersion();
    setLotSize('church', 31, 36);
    addSite({ name: 'Depot', frontage: 50, depth: 30 });
    removeSite('custom-depot');
    expect(lotTypesVersion()).toBeGreaterThan(v + 2);
  });
});

describe('saved configuration', () => {
  it('is empty by default and round-trips sizes, added and removed sites', () => {
    expect(getLotConfig()).toEqual({ sizes: {}, customSites: [], removedSites: [] });
    setLotSize('rural', 80, 70);
    setLotSize('church', 31, 36);
    addSite({ name: 'Depot', frontage: 50, depth: 30, color: '#112233' });
    removeSite('bank');
    const saved = JSON.parse(JSON.stringify(getLotConfig()));
    expect(saved.removedSites).toEqual(['bank']);
    resetLotConfig();
    expect(LOT_TYPES.find((t) => t.id === 'rural')).toMatchObject({ frontage: 64, depth: 64 });
    applyLotConfig(saved);
    expect(getLotType('rural')).toMatchObject({ frontage: 80, depth: 70 });
    expect(getLotType('church')).toMatchObject({ frontage: 31, depth: 36 });
    expect(getLotType('custom-depot')).toMatchObject({ frontage: 50, depth: 30, color: '#112233' });
    expect(isZoneId('bank')).toBe(false);
  });

  it('ignores malformed saved data', () => {
    applyLotConfig({ sizes: { rural: { frontage: -4, depth: 'x' }, ghost: { frontage: 5, depth: 5 } }, customSites: [{ id: 'bad id' }, 7, { id: 'custom-ok', name: 'Ok', frontage: 10, depth: 10 }], removedSites: ['rural', 'nonsense', 3] });
    applyLotConfig('garbage');
    expect(getLotConfig()).toEqual({ sizes: {}, customSites: [], removedSites: [] });
    applyLotConfig({ sizes: { rural: { frontage: -4, depth: 'x' } }, customSites: [{ id: 'custom-ok', name: 'Ok', frontage: 10, depth: 10 }], removedSites: ['rural'] });
    expect(getLotType('rural')).toMatchObject({ frontage: 64, depth: 64 });
    expect(isZoneId('custom-ok')).toBe(true);
    expect(isZoneId('rural')).toBe(true); // only sites can be removed
  });
});
