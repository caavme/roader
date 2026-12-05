import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { mergeNetworks } from '../src/model/merge';
import { RoadEdge, RoadNetwork } from '../src/model/network';
import { placeSegment } from '../src/model/placement';
import { parsePlan, serializePlan } from '../src/model/planFile';

const settings = { gridSize: 8, parallelGap: 2 };
const free = (x: number, y: number) => ({ kind: 'free' as const, point: { x, y } });
const road = (net: RoadNetwork, y: number, typeId = 'two-lane') => {
  const { result } = placeSegment(net, { start: free(0, y), end: free(80, y), typeId });
  if (!result) throw new Error('placement failed');
  return net.getEdge(result.edgeIds[0]);
};
/** Save and re-open, as when a map file is shared. */
const share = (net: RoadNetwork) => parsePlan(serializePlan(net, settings)).network;
const byY = (net: RoadNetwork, y: number) => [...net.edges.values()].find((e) => net.getNode(e.start).pos.y === y);
const byUid = (net: RoadNetwork, uid: string) => net.findEdgeByUid(uid);

/** A shared base map with four roads, 40 m apart. */
function base() {
  const net = new RoadNetwork();
  const roads = [0, 40, 80, 120].map((y) => road(net, y));
  return { text: serializePlan(net, settings), uids: roads.map((r) => r.uid) };
}

describe('merging two edited copies of a map', () => {
  function scenario() {
    const { text, uids } = base();
    const [r1, r2, r3, r4] = uids;
    const ours = parsePlan(text).network;
    const theirs = parsePlan(text).network;

    // Ours: rename r1, add a road, rename r3.
    ours.setEdgeName(byUid(ours, r1)!.id, 'Ours Street');
    const ourNew = road(ours, 200);
    ours.setEdgeName(byUid(ours, r3)!.id, 'Our name');

    // Theirs: retype r2, add a road, delete r4, move r1's end junction, rename r3 differently.
    theirs.setEdgeType(byUid(theirs, r2)!.id, 'four-lane');
    const theirNew = road(theirs, 240);
    theirs.removeEdge(byUid(theirs, r4)!.id);
    theirs.moveNode(byUid(theirs, r1)!.end, { x: 96, y: 8 });
    theirs.setEdgeName(byUid(theirs, r3)!.id, 'Their name');

    const merged = mergeNetworks(ours, share(theirs));
    return { ours, theirs, merged, r1, r2, r3, r4, ourNew: ourNew.uid, theirNew: theirNew.uid };
  }

  it('adds their new roads, keeps ours, applies their updates and deletions, no duplicates', () => {
    const { merged, r1, r2, r4, ourNew, theirNew } = scenario();
    const net = merged.network;
    const uids = [...net.edges.values()].map((e) => e.uid);
    expect(new Set(uids).size).toBe(uids.length);
    expect(net.edges.size).toBe(5); // r1, r2, r3, our new, their new (r4 deleted by them)
    expect(byUid(net, theirNew)).toBeDefined(); // add
    expect(byUid(net, ourNew)).toBeDefined(); // keep
    expect(byUid(net, r2)!.typeId).toBe('four-lane'); // update
    expect(byUid(net, r4)).toBeUndefined(); // their deletion
    const e1 = byUid(net, r1)!;
    expect(e1.name).toBe('Ours Street'); // our change to r1...
    expect(net.getNode(e1.end).pos).toEqual({ x: 96, y: 8 }); // ...plus their junction move
    expect(merged.report).toMatchObject({ added: 1, updated: 1, removed: 1, movedJunctions: 1 });
  });

  it('a road changed in both copies keeps this map’s version and is reported', () => {
    const { merged, r3 } = scenario();
    expect(byUid(merged.network, r3)!.name).toBe('Our name');
    expect(merged.report.conflicts).toHaveLength(1);
    expect(merged.report.conflicts[0]).toMatchObject({ kind: 'road', uid: r3 });
    expect(merged.report.conflicts[0].reason).toMatch(/kept this map/);
  });

  it('merging the same copy again changes nothing and reports no new conflicts', () => {
    const { merged, theirs } = scenario();
    const again = mergeNetworks(merged.network, share(theirs));
    expect(again.report.conflicts).toHaveLength(0);
    expect(again.report).toMatchObject({ added: 0, updated: 0, removed: 0 });
    expect(again.network.edges.size).toBe(merged.network.edges.size);
  });

  it('the other person merging our result back ends up with the same map', () => {
    const { merged, theirs } = scenario();
    const back = mergeNetworks(theirs, share(merged.network));
    expect(back.report.conflicts).toHaveLength(0);
    const sig = (n: RoadNetwork) =>
      [...n.edges.values()]
        .map((e: RoadEdge) => `${e.uid}|${e.typeId}|${e.name ?? ''}|${JSON.stringify(n.getNode(e.start).pos)}|${JSON.stringify(n.getNode(e.end).pos)}`)
        .sort();
    expect(sig(back.network)).toEqual(sig(merged.network));
  });

  it('deleted here but changed there: stays deleted, reported as a conflict', () => {
    const { text, uids } = base();
    const ours = parsePlan(text).network;
    const theirs = parsePlan(text).network;
    ours.removeEdge(byUid(ours, uids[1])!.id);
    theirs.setEdgeType(byUid(theirs, uids[1])!.id, 'rural');
    const { network, report } = mergeNetworks(ours, share(theirs));
    expect(byUid(network, uids[1])).toBeUndefined();
    expect(report.conflicts[0].reason).toMatch(/Deleted here/);
  });

  it('deleted there but untouched here is removed; deleted there but changed here is kept', () => {
    const { text, uids } = base();
    const ours = parsePlan(text).network;
    const theirs = parsePlan(text).network;
    theirs.removeEdge(byUid(theirs, uids[0])!.id);
    theirs.removeEdge(byUid(theirs, uids[1])!.id);
    ours.setEdgeName(byUid(ours, uids[1])!.id, 'Still here');
    const { network, report } = mergeNetworks(ours, share(theirs));
    expect(byUid(network, uids[0])).toBeUndefined();
    expect(byUid(network, uids[1])!.name).toBe('Still here');
    expect(report.removed).toBe(1);
    expect(report.conflicts).toHaveLength(1);
  });

  it('a road split in one copy: halves are new roads, the old one is replaced', () => {
    const { text, uids } = base();
    const ours = parsePlan(text).network;
    const theirs = parsePlan(text).network;
    // They place a crossing road, splitting all four roads.
    placeSegment(theirs, { start: free(40, -20), end: free(40, 140), typeId: 'two-lane' });
    const { network, report } = mergeNetworks(ours, share(theirs));
    expect(report.conflicts).toHaveLength(0);
    for (const u of uids) expect(byUid(network, u)).toBeUndefined();
    expect(network.edges.size).toBe(theirs.edges.size);
    expect(network.connectedComponents()).toHaveLength(1);
  });
});

describe('stable ids and file compatibility', () => {
  it('save/open keeps road ids, versions and tombstones', () => {
    const net = new RoadNetwork();
    const a = road(net, 0);
    const b = road(net, 40);
    net.removeEdge(b.id);
    const reopened = share(net);
    expect(byY(reopened, 0)!.uid).toBe(a.uid);
    expect(byY(reopened, 0)!.version).toBeTruthy();
    expect(reopened.deleted.has(b.uid)).toBe(true);
  });

  it('old files without ids get deterministic ones, so two copies still match', () => {
    const net = new RoadNetwork();
    road(net, 0);
    road(net, 40);
    const legacy = JSON.parse(serializePlan(net, settings));
    for (const n of legacy.network.nodes) delete n.uid, delete n.version, delete n.history;
    for (const e of legacy.network.edges) delete e.uid, delete e.version, delete e.history;
    const text = JSON.stringify(legacy);
    const ours = parsePlan(text).network;
    const theirs = parsePlan(text).network;
    theirs.setEdgeType([...theirs.edges.keys()][0], 'rural');
    const { network, report } = mergeNetworks(ours, theirs);
    expect(network.edges.size).toBe(2);
    expect(report).toMatchObject({ added: 0, updated: 1, conflicts: [] });
  });

  it('editor: merge is one undo step and Open still replaces the map', () => {
    const { text } = base();
    const ed = new Editor();
    ed.replaceNetwork(parsePlan(text).network, 'Opened');
    const theirs = parsePlan(text).network;
    road(theirs, 300);
    const report = ed.mergeFrom(share(theirs));
    expect(report.added).toBe(1);
    expect(ed.network.edges.size).toBe(5);
    ed.undo();
    expect(ed.network.edges.size).toBe(4);
    ed.replaceNetwork(share(theirs), 'Opened theirs');
    expect(ed.network.edges.size).toBe(5);
  });
});
