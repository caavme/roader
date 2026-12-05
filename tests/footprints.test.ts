import { describe, expect, it } from 'vitest';
import { loadExtract, parseExtract } from '../scripts/footprints.mjs';
import { getRoadType } from '../src/config/roadTypes';
import { FOOTPRINTS } from '../src/config/footprints.generated';
import { Editor } from '../src/editor/editor';
import { LOT_SETBACK, LOT_TYPES, Lot, SITE_TYPES, SiteId, applyLotRun, convexOverlap, generateLots, getLotType, planLotRun, planSite } from '../src/model/districts';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { Vec2, dist } from '../src/model/vec';

function road(net: RoadNetwork, a: Vec2, b: Vec2, typeId = 'two-lane') {
  const na = [...net.nodes.values()].find((n) => dist(n.pos, a) < 1e-6) ?? net.addNode(a);
  const nb = [...net.nodes.values()].find((n) => dist(n.pos, b) < 1e-6) ?? net.addNode(b);
  return net.addEdge(na.id, nb.id, typeId);
}
const rect = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
/** Measured frontage (front edge) and depth (side edge) of a lot. */
const size = (l: Lot) => [dist(l.corners[0], l.corners[1]), dist(l.corners[1], l.corners[2])];
const centreX = (l: Lot) => l.corners.reduce((s, p) => s + p.x, 0) / 4;

/** Footprints from the brief (frontage × depth, m), as the game's Extract.cpp defines them. */
const EXPECTED: Record<SiteId, [number, number]> = {
  headend: [131, 51],
  'cable-yard': [46, 32],
  warehouse: [150, 69],
  'power-company': [84, 56],
  'office-tower': [123, 61],
  bank: [60, 50],
  'luxury-apartments': [46, 47],
  'town-hall': [40, 35],
  mall: [60, 50],
  school: [70, 70],
  church: [30, 35],
  park: [60, 60],
  'fire-station': [30, 30],
  hospital: [50, 45],
};

describe('site footprints', () => {
  it('every specialty building has its game lot size', () => {
    expect(Object.fromEntries(SITE_TYPES.map((t) => [t.id, [t.frontage, t.depth]]))).toEqual(EXPECTED);
    expect(SITE_TYPES.every((t) => t.kind === 'site')).toBe(true);
  });

  it('keeps the bank marked as an estimated size, and only the bank', () => {
    expect(SITE_TYPES.filter((t) => t.placeholder).map((t) => t.id)).toEqual(['bank']);
  });

  it('zone lots keep their sizes (business 26 × 32 m from Extract.cpp kBusiness; rural stays 64 × 64 m)', () => {
    expect(LOT_TYPES.map((t) => [t.id, t.frontage, t.depth])).toEqual([
      ['residential', 18, 33],
      ['rural', 64, 64],
      ['business', 26, 32],
      ['apartments', 32, 40],
    ]);
    expect([FOOTPRINTS.business.frontage, FOOTPRINTS.business.depth]).toEqual([26, 32]);
  });

  const parsed = loadExtract();
  it.skipIf(!parsed)('footprints.generated.ts matches Extract.cpp (npm run sync-footprints)', () => {
    for (const [id, f] of Object.entries(FOOTPRINTS)) {
      const p = parsed![id as keyof NonNullable<typeof parsed>];
      // Sizes and the placeholder flag only: line numbers move whenever Extract.cpp is edited above them.
      expect([id, p.frontage, p.depth, !!p.placeholder]).toEqual([id, f.frontage, f.depth, !!f.placeholder]);
    }
  });

  it('the parser refuses an Extract.cpp it cannot fully read', () => {
    expect(() => parseExtract('double siteFrontage = 13100.0;')).toThrow(/no footprint found/);
  });
});

describe('placing a site', () => {
  const long = () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 400, y: 0 });
    return { net, e };
  };

  for (const t of SITE_TYPES) {
    it(`places one ${t.frontage} × ${t.depth} m ${t.name.toLowerCase()} site, set back from the road`, () => {
      const { net, e } = long();
      const plan = planSite(net, e.id, 1, { x: 200, y: 10 }, t.id as SiteId);
      expect(plan.error).toBeUndefined();
      expect(plan.lots).toHaveLength(1);
      applyLotRun(net, plan);
      const lots = generateLots(net);
      expect(lots).toHaveLength(1);
      const [w, d] = size(lots[0]);
      expect(w).toBeCloseTo(t.frontage, 6);
      expect(d).toBeCloseTo(t.depth, 6);
      expect(lots[0].zone).toBe(t.id);
      // Centred on the pick, its front on the lot line (y grows to the right of a road running east).
      expect(centreX(lots[0])).toBeCloseTo(200, 0);
      expect(Math.min(...lots[0].corners.map((p) => p.y))).toBeCloseTo(getRoadType('two-lane').width / 2 + LOT_SETBACK, 6);
    });
  }

  it('slides a site in from the road end so it stays clear of the junction', () => {
    const { net, e } = long();
    road(net, { x: 400, y: -100 }, { x: 400, y: 0 });
    road(net, { x: 400, y: 0 }, { x: 400, y: 100 });
    const lots = planSite(net, e.id, 1, { x: 395, y: 10 }, 'headend').lots;
    expect(lots).toHaveLength(1);
    const trim = getRoadType('two-lane').width / 2 + LOT_SETBACK;
    expect(Math.max(...lots[0].corners.map((p) => p.x))).toBeLessThanOrEqual(400 - trim + 1e-6);
  });

  it('refuses a road shorter than the site', () => {
    const net = new RoadNetwork();
    const e = road(net, { x: 0, y: 0 }, { x: 140, y: 0 });
    expect(planSite(net, e.id, 1, { x: 70, y: 10 }, 'warehouse').error).toMatch(/No room for a 150 × 69 m site/);
  });

  it('replaces the zone lots it lands on, which fill in around it', () => {
    const { net, e } = long();
    applyLotRun(net, planLotRun(net, e.id, 1, 'residential'));
    const before = generateLots(net).length;
    applyLotRun(net, planSite(net, e.id, 1, { x: 200, y: 10 }, 'bank'));
    const lots = generateLots(net);
    const bank = lots.filter((l) => l.zone === 'bank');
    expect(bank).toHaveLength(1);
    const houses = lots.filter((l) => l.zone === 'residential');
    expect(houses.length).toBeLessThan(before);
    expect(houses.length).toBeGreaterThan(before - Math.ceil(60 / 18) - 2);
    for (const h of houses) expect(convexOverlap(h.corners, bank[0].corners)).toBe(false);
    for (const h of houses) expect(size(h)[0]).toBeCloseTo(18, 6);
  });

  it("won't push another site aside, but sites can stand side by side", () => {
    const { net, e } = long();
    applyLotRun(net, planSite(net, e.id, 1, { x: 100, y: 10 }, 'bank'));
    expect(planSite(net, e.id, 1, { x: 130, y: 10 }, 'mall').error).toMatch(/another site/);
    expect(planSite(net, e.id, 1, { x: 100, y: 10 }, 'bank').error).toMatch(/already here/);
    applyLotRun(net, planSite(net, e.id, 1, { x: 160, y: 10 }, 'mall'));
    const lots = generateLots(net);
    expect(lots.map((l) => l.zone).sort()).toEqual(['bank', 'mall']);
    expect(lots.map(centreX).sort((a, b) => a - b)).toEqual([expect.closeTo(100, 0), expect.closeTo(160, 0)]);
  });

  it('a site on the other side of the road is independent', () => {
    const { net, e } = long();
    applyLotRun(net, planSite(net, e.id, 1, { x: 200, y: 10 }, 'school'));
    const other = planSite(net, e.id, -1, { x: 200, y: -10 }, 'church');
    expect(other.error).toBeUndefined();
    applyLotRun(net, other);
    expect(generateLots(net).map((l) => l.zone).sort()).toEqual(['church', 'school']);
  });

  it('saves and loads with the plan', () => {
    const { net, e } = long();
    applyLotRun(net, planSite(net, e.id, 1, { x: 200, y: 10 }, 'power-company'));
    const back = parsePlan(serializePlan(net, { gridSize: 8, parallelGap: 2 })).network;
    const lots = generateLots(back);
    expect(lots.map((l) => [l.zone, ...size(l).map((v) => Math.round(v))])).toEqual([['power-company', 84, 56]]);
  });
});

describe('existing zone lots', () => {
  for (const zone of ['residential', 'rural', 'apartments', 'business'] as const) {
    it(`${zone} lots still line a road at their size`, () => {
      const net = new RoadNetwork();
      const e = road(net, { x: 0, y: 0 }, { x: 400, y: 0 });
      const t = getLotType(zone);
      applyLotRun(net, planLotRun(net, e.id, 1, zone));
      const lots = generateLots(net);
      expect(lots).toHaveLength(Math.floor(400 / t.frontage));
      for (const l of lots) {
        expect(size(l)[0]).toBeCloseTo(t.frontage, 6);
        expect(size(l)[1]).toBeCloseTo(t.depth, 6);
      }
    });
  }

  it('a district drawn without sites lays out exactly as before', () => {
    const net = new RoadNetwork();
    road(net, { x: 0, y: 0 }, { x: 200, y: 0 });
    net.addDistrict('residential', rect(-50, -100, 250, 100));
    expect(generateLots(net)).toHaveLength(2 * Math.floor(200 / 18));
  });
});

describe('Lots tool with a site type', () => {
  it('places a single site where the pointer is', () => {
    const ed = new Editor();
    road(ed.network, { x: 0, y: 0 }, { x: 400, y: 0 });
    ed.setTool('lots');
    ed.setZone('headend');
    ed.pointerMove({ x: 150, y: 20 }, { x: 0, y: 0 });
    ed.pointerDown({ x: 150, y: 20 }, { x: 0, y: 0 });
    ed.pointerUp({ x: 150, y: 20 }, { x: 0, y: 0 });
    expect(ed.lastMessage).toBe('Placed headend site (131 × 51 m)');
    expect(ed.lots).toHaveLength(1);
    expect(centreX(ed.lots[0])).toBeCloseTo(150, 0);
    ed.undo();
    expect(ed.lots).toHaveLength(0);
  });
});
