import { describe, expect, it } from 'vitest';
import { arcLength } from '../src/model/curve';
import { RoadNetwork } from '../src/model/network';
import {
  OsmError,
  exportOsm,
  hasChanges,
  importOsm,
  makeProjection,
  networkFromBaseline,
  parseOsm,
  parseOsmXml,
  roadTypeForTags,
  tagsForRoadType,
} from '../src/model/osm';
import { placeSegment } from '../src/model/placement';
import { parsePlan, serializePlan } from '../src/model/planFile';
// Vite's ?raw import works in Vitest without needing Node typings.
import SAMPLE from '../public/samples/sample-town.osm?raw';

const nodeByOsm = (net: RoadNetwork, osmId: number) => [...net.nodes.values()].find((n) => n.osmId === osmId)!;
const edgesOfWay = (net: RoadNetwork, wayId: number) => [...net.edges.values()].filter((e) => e.osm?.wayId === wayId);

/** Pull `<way id=…>` / `<node id=…>` blocks out of exported XML for assertions. */
function element(xml: string, kind: 'way' | 'node', id: number): string | undefined {
  const re = new RegExp(`<${kind} id="${id}"[^>]*?(?:/>|>[\\s\\S]*?</${kind}>)`);
  return xml.match(re)?.[0];
}

describe('OSM parsing', () => {
  it('reads nodes, ways, tags, versions and bounds from XML', () => {
    const d = parseOsmXml(SAMPLE);
    expect(d.nodes.size).toBe(18);
    expect(d.ways).toHaveLength(9); // relations are ignored
    const main = d.ways.find((w) => w.id === 100)!;
    expect(main).toMatchObject({ nodeIds: [1, 2, 3, 4, 5], version: 3 });
    expect(main.tags).toEqual({ highway: 'primary', name: 'Main Street', lanes: '4', maxspeed: '50' });
    expect(d.nodes.get(14)!.tags).toEqual({ highway: 'crossing' });
    expect(d.bounds).toEqual({ minlat: 47.606, minlon: -122.343, maxlat: 47.6125, maxlon: -122.3355 });
  });

  it('decodes XML entities in attribute values', () => {
    const d = parseOsmXml(`<osm><node id="1" lat="0" lon="0"/><node id="2" lat="0" lon="0.001"/>
      <way id="5"><nd ref="1"/><nd ref='2'/><tag k="name" v="Fish &amp; Chips &quot;Lane&quot; &#233;"/></way></osm>`);
    expect(d.ways[0].tags.name).toBe('Fish & Chips "Lane" é');
  });

  it('reads Overpass JSON, including `out geom` ways', () => {
    const json = JSON.stringify({
      elements: [
        { type: 'node', id: 1, lat: 47.61, lon: -122.34 },
        { type: 'node', id: 2, lat: 47.61, lon: -122.339 },
        { type: 'way', id: 7, nodes: [1, 2], tags: { highway: 'residential', name: 'A' } },
        { type: 'way', id: 8, nodes: [3, 4], tags: { highway: 'service' }, geometry: [{ lat: 47.6, lon: -122.34 }, { lat: 47.6, lon: -122.339 }] },
      ],
    });
    const d = parseOsm(json);
    expect(d.ways.map((w) => w.id)).toEqual([7, 8]);
    expect(d.nodes.get(3)).toMatchObject({ lat: 47.6, lon: -122.34 });
  });

  it('rejects files that are not OSM', () => {
    expect(() => parseOsm('hello')).toThrow(OsmError);
    expect(() => parseOsm('<html></html>')).toThrow(/no <osm>/);
    expect(() => parseOsm('{"x":1}')).toThrow(/elements/);
    expect(() => importOsm('<osm><node id="1" lat="0" lon="0"/></osm>')).toThrow(/No drivable roads/);
  });

  it('gives clear errors for truncated, incomplete and malformed XML', () => {
    expect(() => importOsm(SAMPLE.slice(0, SAMPLE.length - 200))).toThrow(/truncated/);
    expect(() => parseOsmXml('<osm><node id="1" lon="0"></node></osm>')).toThrow(/Malformed node 1/);
    expect(() => parseOsmXml('<osm><way id="1"><nd ref="x"/></way></osm>')).toThrow(/Malformed node reference/);
    const missing = '<osm><way id="5"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/></way></osm>';
    expect(() => importOsm(missing)).toThrow(/nodes are missing/);
  });

  it('maps tags to road types', () => {
    expect(roadTypeForTags({ highway: 'residential' })).toBe('two-lane');
    expect(roadTypeForTags({ highway: 'primary' })).toBe('four-lane');
    expect(roadTypeForTags({ highway: 'primary', lanes: '2' })).toBe('two-lane');
    expect(roadTypeForTags({ highway: 'secondary', lanes: '4' })).toBe('four-lane');
    expect(roadTypeForTags({ highway: 'service', service: 'alley' })).toBe('alley');
    expect(tagsForRoadType('alley')).toMatchObject({ highway: 'service', maxspeed: '20' });
    expect(roadTypeForTags({ highway: 'residential', oneway: 'yes' })).toBe('one-way');
    expect(roadTypeForTags({ highway: 'motorway' })).toBe('highway');
    expect(roadTypeForTags({ highway: 'primary', oneway: 'yes', lanes: '3' })).toBe('highway');
    expect(roadTypeForTags({ highway: 'tertiary', junction: 'roundabout' })).toBe('one-way');
  });
});

describe('OSM import into the editable network', () => {
  const imp = importOsm(SAMPLE, 'sample-town.osm');
  const net = imp.network;

  it('imports only drivable roads, one edge per way segment', () => {
    expect(imp.stats).toEqual({ roads: 7, skippedWays: 2, segments: 16 });
    expect(imp.baseline.ways.map((w) => w.id)).toEqual([100, 101, 102, 103, 104, 105, 107]);
    expect(nodeByOsm(net, 19)).toBeUndefined(); // only on the footway
  });

  it('keeps names and picks road types from tags', () => {
    const types = Object.fromEntries([100, 101, 102, 103, 104, 105, 107].map((w) => [w, edgesOfWay(net, w)[0].typeId]));
    expect(types).toEqual({ 100: 'four-lane', 101: 'two-lane', 102: 'one-way', 103: 'one-way', 104: 'two-lane', 105: 'two-lane', 107: 'highway' });
    expect(edgesOfWay(net, 100).every((e) => e.name === 'Main Street')).toBe(true);
    expect(edgesOfWay(net, 105)[0].name).toBeUndefined();
  });

  it('projects to metres with shared OSM nodes as junctions', () => {
    const a = nodeByOsm(net, 1).pos;
    const b = nodeByOsm(net, 2).pos;
    const expected = 0.001 * (Math.PI / 180) * 6378137 * Math.cos((47.60925 * Math.PI) / 180);
    expect(b.x - a.x).toBeCloseTo(expected, 3);
    expect(b.y).toBeCloseTo(a.y, 9);
    expect(nodeByOsm(net, 10).pos.y).toBeLessThan(a.y); // north is up (y-down world)
    expect(net.degree(nodeByOsm(net, 2).id)).toBe(4);
    expect(net.degree(nodeByOsm(net, 4).id)).toBe(4);
    expect(net.connectedComponents()).toHaveLength(2); // town + separate expressway
  });

  it('turns oneway=-1 into edges pointing the way traffic flows', () => {
    const [first] = edgesOfWay(net, 103).filter((e) => net.getNode(e.start).osmId === 12);
    expect(first).toBeDefined();
    expect(net.getNode(first.end).osmId).toBe(14);
  });

  it('round-trips through a projection', () => {
    const p = makeProjection(imp.baseline.origin);
    const ll = p.toLatLon(p.toXY(47.6115, -122.341));
    expect(ll.lat).toBeCloseTo(47.6115, 10);
    expect(ll.lon).toBeCloseTo(-122.341, 10);
  });
});

describe('editing imported roads and exporting', () => {
  it('exports an unedited import with no changes and the same geometry', () => {
    const { network, baseline } = importOsm(SAMPLE);
    const { xml, summary } = exportOsm(network, baseline);
    expect(hasChanges(summary)).toBe(false);
    expect(xml).not.toMatch(/action=/);
    // Pine Street (oneway=-1) is written back in its original node order.
    expect(element(xml, 'way', 103)).toMatch(/ref="10"[\s\S]*ref="14"[\s\S]*ref="12"/);
    const again = importOsm(xml).network;
    expect(again.edges.size).toBe(network.edges.size);
    const len = (n: RoadNetwork) => [...n.edges.values()].reduce((s, e) => s + arcLength(n.curveOf(e)), 0);
    // Re-import re-centres the projection on the exported bounds: allow a few millimetres.
    expect(Math.abs(len(again) - len(network))).toBeLessThan(0.01);
  });

  it('moving a node updates the model, the view geometry and the export', () => {
    const { network, baseline } = importOsm(SAMPLE);
    const n3 = nodeByOsm(network, 3);
    const before = n3.pos;
    network.moveNode(n3.id, { x: before.x + 5, y: before.y });
    // Both Main Street edges at the node now follow it.
    const touching = network.edgesAt(n3.id).map((e) => network.curveOf(e));
    expect(touching.every((q) => q.p0.x === before.x + 5 || q.p2.x === before.x + 5)).toBe(true);

    const { xml, summary } = exportOsm(network, baseline);
    expect(summary.nodes.modified).toBe(1);
    expect(summary.ways).toEqual({ created: 0, modified: 0, deleted: 0 });
    const node = element(xml, 'node', 3)!;
    expect(node).toMatch(/action="modify"/);
    const lon = Number(node.match(/lon="([^"]+)"/)![1]);
    const expected = -122.34 + (5 / (6378137 * Math.cos((47.60925 * Math.PI) / 180))) * (180 / Math.PI);
    expect(lon).toBeCloseTo(expected, 6);
  });

  it('attribute edits change only the affected way tags', () => {
    const { network, baseline } = importOsm(SAMPLE);
    for (const e of edgesOfWay(network, 102)) network.setEdgeType(e.id, 'two-lane');
    for (const e of edgesOfWay(network, 100)) network.setEdgeName(e.id, 'High Street');
    const { xml, summary } = exportOsm(network, baseline);
    expect(summary.ways).toEqual({ created: 0, modified: 2, deleted: 0 });
    const elm = element(xml, 'way', 102)!;
    expect(elm).toMatch(/action="modify"/);
    expect(elm).toMatch(/k="lanes" v="2"/);
    expect(elm).not.toMatch(/k="oneway"/);
    expect(elm).toMatch(/k="name" v="Elm Street"/);
    expect(element(xml, 'way', 100)).toMatch(/k="name" v="High Street"/);
    expect(element(xml, 'way', 100)).toMatch(/k="maxspeed" v="50"/); // untouched tags survive
    expect(element(xml, 'way', 101)).not.toMatch(/action=/);
  });

  it('renaming part of a way splits it on export', () => {
    const { network, baseline } = importOsm(SAMPLE);
    const [south] = edgesOfWay(network, 101).filter((e) => network.getNode(e.end).osmId === 11);
    network.setEdgeName(south.id, 'Oak Lane');
    const { xml, summary } = exportOsm(network, baseline);
    expect(summary.ways).toEqual({ created: 1, modified: 1, deleted: 0 });
    expect(xml).toMatch(/<way id="-\d+" action="create"[\s\S]*?k="name" v="Oak Lane"/);
  });

  it('deleting a road deletes its way and orphaned nodes', () => {
    const { network, baseline } = importOsm(SAMPLE);
    network.removeEdge(edgesOfWay(network, 105)[0].id);
    const { xml, summary } = exportOsm(network, baseline);
    expect(summary.ways.deleted).toBe(1);
    expect(summary.nodes.deleted).toBe(1);
    expect(element(xml, 'way', 105)).toMatch(/action="delete" version="1"/);
    expect(element(xml, 'node', 18)).toMatch(/action="delete"/);
    // The junction node stays: imported nodes are never merged away.
    expect(nodeByOsm(network, 3)).toBeDefined();
    expect(element(xml, 'way', 100)).not.toMatch(/action=/);
  });

  it('a new road that crosses an imported one splits it and both export', () => {
    const { network, baseline } = importOsm(SAMPLE);
    const n3 = nodeByOsm(network, 3).pos;
    // North-south road crossing Main Street midway between nodes 3 and 4.
    const x = n3.x + 37;
    const { result, plan } = placeSegment(network, {
      start: { kind: 'free', point: { x, y: n3.y - 40 } },
      end: { kind: 'free', point: { x, y: n3.y + 40 } },
      typeId: 'two-lane',
    });
    expect(plan.errors).toEqual([]);
    expect(result!.edgeIds).toHaveLength(2);
    // The split halves of Main Street still belong to way 100.
    expect(edgesOfWay(network, 100)).toHaveLength(5);
    const { xml, summary } = exportOsm(network, baseline);
    expect(summary.ways).toMatchObject({ created: 1, modified: 1 });
    expect(element(xml, 'way', 100)).toMatch(/action="modify"/);
    expect(element(xml, 'way', 100)!.match(/<nd /g)).toHaveLength(6);
    expect(xml).toMatch(/<way id="-\d+" action="create"[\s\S]*?k="highway" v="residential"/);
  });

  it('reset rebuilds the untouched import from the baseline', () => {
    const { network, baseline } = importOsm(SAMPLE);
    const original = networkFromBaseline(baseline);
    network.removeEdge([...network.edges.keys()][0]);
    network.moveNode([...network.nodes.keys()][0], { x: 999, y: 999 });
    const reset = networkFromBaseline(baseline);
    expect(reset.toJSON()).toEqual(original.toJSON());
    expect(hasChanges(exportOsm(reset, baseline).summary)).toBe(false);
  });

  it('plan files keep the OSM source and road links', () => {
    const { network, baseline } = importOsm(SAMPLE, 'sample-town.osm');
    network.setEdgeName(edgesOfWay(network, 105)[0].id, 'Depot Lane');
    const parsed = parsePlan(serializePlan(network, { gridSize: 8, parallelGap: 2 }, 'Town', new Date(0), baseline));
    expect(parsed.osm).toEqual(baseline);
    expect(parsed.network.toJSON()).toEqual(network.toJSON());
    expect(exportOsm(parsed.network, parsed.osm).summary.ways.modified).toBe(1);
  });
});
