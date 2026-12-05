/**
 * Merge another copy of the same map into this one, by road identity.
 *
 * Every road and junction carries a stable `uid` and a content `version` with a short `history`
 * of earlier versions (see network.ts); deleted roads leave a tombstone. Comparing the two
 * copies' versions tells who changed what since they last agreed, without needing the original:
 *
 *   same version                          -> nothing to do
 *   theirs lists our version in history   -> only they changed it    -> take theirs
 *   ours lists their version in history   -> only we changed it     -> keep ours
 *   neither                               -> both changed it        -> CONFLICT
 *
 * Conflict rule: **keep this map's version** and report it. The other copy's version is
 * recorded in our history, so merging the same file again does not report it twice, and
 * if the other person later merges our map back, they get our version.
 *
 * Roads only in the other copy are added; roads only in this map are kept. A deletion is merged
 * like an edit: it applies if the other side hadn't changed the road, and conflicts otherwise.
 */
import { getRoadType } from '../config/roadTypes';
import { EdgeId, HISTORY_LIMIT, NodeId, RoadEdge, RoadNetwork, RoadNode } from './network';

export interface MergeConflict {
  kind: 'road' | 'junction' | 'terrain';
  uid: string;
  /** Human-readable description of the object. */
  label: string;
  /** What happened on each side. */
  reason: string;
}

export interface MergeReport {
  /** Roads that only existed in the other copy. */
  added: number;
  /** Roads the other copy changed (and this one didn't), now updated. */
  updated: number;
  /** Roads the other copy deleted (and this one didn't change), now removed. */
  removed: number;
  /** Junctions the other copy moved, now moved here too. */
  movedJunctions: number;
  /** Lakes and waterways that only existed in the other copy. */
  addedWater: number;
  /** Terrain cells painted only in the other copy (cells painted here are kept). */
  addedTerrain: number;
  /** Districts that only existed in the other copy. */
  addedDistricts: number;
  /** Roads that only exist here, or that only this map changed: left as they are. */
  keptLocal: number;
  unchanged: number;
  conflicts: MergeConflict[];
}

type State = { version: string; history: string[]; deleted: boolean };
type Order = 'same' | 'theirs' | 'ours' | 'conflict';

function compare(ours: State, theirs: State): Order {
  if (ours.version === theirs.version) return 'same';
  if (theirs.history.includes(ours.version)) return 'theirs';
  if (ours.history.includes(theirs.version)) return 'ours';
  if (ours.deleted && theirs.deleted) return 'same'; // deleted on both sides
  return 'conflict';
}

/** After keeping ours in a conflict, make ours a descendant of theirs. */
function absorb(history: string[] | undefined, theirs: State): string[] {
  const h = (history ?? []).filter((v) => v !== theirs.version && !theirs.history.includes(v));
  return [...theirs.history, ...h, theirs.version].slice(-HISTORY_LIMIT);
}

const stateOf = (o: { version?: string; history?: string[] }, deleted = false): State => ({
  version: o.version ?? '',
  history: o.history ?? [],
  deleted,
});

function roadLabel(e: RoadEdge): string {
  return `${e.name ?? getRoadType(e.typeId).name} (${e.uid.slice(0, 8)})`;
}

/**
 * Merge `theirs` into `ours`. Neither input is modified; returns the merged network and a report.
 */
export function mergeNetworks(ours: RoadNetwork, theirs: RoadNetwork): { network: RoadNetwork; report: MergeReport } {
  const net = ours.clone();
  const inc = theirs.clone();
  net.stamp();
  inc.stamp();
  const report: MergeReport = { addedWater: 0, addedTerrain: 0, addedDistricts: 0, added: 0, updated: 0, removed: 0, movedJunctions: 0, keptLocal: 0, unchanged: 0, conflicts: [] };

  // ----- junctions (node positions) ----------------------------------------------------------
  const ourNodeByUid = new Map<string, RoadNode>([...net.nodes.values()].map((n) => [n.uid, n]));
  for (const tn of inc.nodes.values()) {
    const on = ourNodeByUid.get(tn.uid);
    if (!on) continue; // created on demand below if a merged road needs it
    const order = compare(stateOf(on), stateOf(tn));
    if (order === 'theirs') {
      on.pos = { ...tn.pos };
      on.version = tn.version;
      on.history = [...(tn.history ?? [])];
      report.movedJunctions++;
    } else if (order === 'conflict') {
      on.history = absorb(on.history, stateOf(tn));
      report.conflicts.push({
        kind: 'junction',
        uid: on.uid,
        label: `Junction at ${on.pos.x.toFixed(0)}, ${on.pos.y.toFixed(0)}`,
        reason: 'Moved in both copies; kept this map’s position',
      });
    }
  }
  /** Our node for one of their nodes, created from theirs if we don't have it. */
  const nodeFor = (theirNodeId: NodeId): NodeId => {
    const tn = inc.getNode(theirNodeId);
    let on = ourNodeByUid.get(tn.uid);
    if (!on) {
      const { id: _id, ...data } = tn;
      on = net.insertNode(data);
      ourNodeByUid.set(on.uid, on);
    }
    return on.id;
  };

  // ----- roads --------------------------------------------------------------------------------
  const ourEdgeByUid = new Map<string, RoadEdge>([...net.edges.values()].map((e) => [e.uid, e]));
  const theirEdgeByUid = new Map<string, RoadEdge>([...inc.edges.values()].map((e) => [e.uid, e]));
  const theirTombs = new Map(inc.deleted);
  const uids = new Set([...ourEdgeByUid.keys(), ...net.deleted.keys(), ...theirEdgeByUid.keys(), ...theirTombs.keys()]);
  /** parallelOf links are by local edge id; carry them as uids and resolve at the end. */
  const parallelUid = new Map<EdgeId, string>();

  /** Copy their road into our network (new, revived, or replacing ours in place). */
  const putTheirs = (te: RoadEdge, replace?: RoadEdge): void => {
    const { id: _id, parallelOf, ...data } = te;
    const edge: Omit<RoadEdge, 'id'> = { ...data, start: nodeFor(te.start), end: nodeFor(te.end) };
    if (replace) net.removeEdge(replace.id, { pruneNodes: false, tombstone: false });
    const placed = net.insertEdge(edge, replace?.id);
    const link = parallelOf ? inc.edges.get(parallelOf)?.uid : undefined;
    if (link) parallelUid.set(placed.id, link);
  };

  for (const uid of uids) {
    const oe = ourEdgeByUid.get(uid);
    const ot = net.deleted.get(uid);
    const te = theirEdgeByUid.get(uid);
    const tt = theirTombs.get(uid);
    const our = oe ? stateOf(oe) : ot ? stateOf(ot, true) : undefined;
    const their = te ? stateOf(te) : tt ? stateOf(tt, true) : undefined;

    if (!their) {
      if (oe) report.keptLocal++;
      continue;
    }
    if (!our) {
      if (te) {
        putTheirs(te);
        report.added++;
      } else if (tt) {
        net.deleted.set(uid, { version: tt.version, history: [...tt.history] });
      }
      continue;
    }
    const order = compare(our, their);
    if (order === 'same') {
      if (oe) report.unchanged++;
      continue;
    }
    if (order === 'ours') {
      if (oe) report.keptLocal++;
      continue;
    }
    if (order === 'theirs') {
      if (te) {
        putTheirs(te, oe);
        if (oe) report.updated++;
        else report.added++; // we had deleted an older version; they changed it since
      } else if (oe && tt) {
        net.removeEdge(oe.id, { pruneNodes: false, tombstone: false });
        net.deleted.set(uid, { version: tt.version, history: [...tt.history] });
        report.removed++;
      }
      continue;
    }
    // Conflict: keep ours, remember theirs as an ancestor, report it.
    const label = oe ? roadLabel(oe) : te ? roadLabel(te) : uid;
    if (oe) oe.history = absorb(oe.history, their);
    else if (ot) net.deleted.set(uid, { version: ot.version, history: absorb(ot.history, their) });
    report.conflicts.push({
      kind: 'road',
      uid,
      label,
      reason: oe && te
        ? 'Changed in both copies; kept this map’s version'
        : oe
          ? 'Deleted in the other copy but changed here; kept this map’s road'
          : 'Deleted here but changed in the other copy; kept it deleted',
    });
  }

  // Water features: matched by uid; theirs-only are added, ours are kept as they are.
  const ourWater = new Set([...net.water.values()].map((w) => w.uid));
  for (const w of inc.water.values()) {
    if (ourWater.has(w.uid)) continue;
    const { id: _id, ...data } = w;
    net.insertWater(data);
    report.addedWater++;
  }

  // Districts: matched by uid; theirs-only are added, ours are kept as they are.
  const ourDistricts = new Set([...net.districts.values()].map((d) => d.uid));
  for (const d of inc.districts.values()) {
    if (ourDistricts.has(d.uid)) continue;
    const { id: _id, ...data } = d;
    net.insertDistrict(data);
    report.addedDistricts++;
  }

  // Terrain: cells only the other copy painted are added; cells painted here win.
  if (inc.terrain.size) {
    if (!net.terrain.size) net.terrain.cellSize = inc.terrain.cellSize;
    if (net.terrain.cellSize === inc.terrain.cellSize) {
      for (const [k, t] of inc.terrain.cells) {
        if (net.terrain.cells.has(k)) continue;
        net.terrain.cells.set(k, t);
        report.addedTerrain++;
      }
    } else {
      report.conflicts.push({ kind: 'terrain', uid: 'terrain', label: 'Terrain', reason: `Painted on a ${inc.terrain.cellSize} m grid in the other copy and ${net.terrain.cellSize} m here; kept this map’s terrain` });
    }
  }

  // Resolve parallel links for roads taken from the other copy.
  const idByUid = new Map([...net.edges.values()].map((e) => [e.uid, e.id]));
  for (const [id, linkUid] of parallelUid) {
    const target = idByUid.get(linkUid);
    const e = net.edges.get(id);
    if (!e) continue;
    if (target) e.parallelOf = target;
    else delete e.parallelOf;
  }
  // Junctions left without roads (theirs removed or rerouted every road at them) are dropped.
  for (const n of [...net.nodes.values()]) if (net.degree(n.id) === 0) net.removeNode(n.id);
  net.stamp();
  return { network: net, report };
}

export function hasConflicts(r: MergeReport): boolean {
  return r.conflicts.length > 0;
}

/** One-line summary for the status bar / toast. */
export function describeMerge(r: MergeReport): string {
  const parts = [
    `${r.added} added`,
    `${r.updated} updated`,
    `${r.removed} removed`,
    ...(r.movedJunctions ? [`${r.movedJunctions} junctions moved`] : []),
    ...(r.addedWater ? [`${r.addedWater} water added`] : []),
    ...(r.addedDistricts ? [`${r.addedDistricts} district${r.addedDistricts === 1 ? '' : 's'} added`] : []),
    ...(r.addedTerrain ? [`${r.addedTerrain} terrain cells added`] : []),
    `${r.keptLocal} local kept`,
  ];
  const c = r.conflicts.length;
  return `Merged: ${parts.join(', ')}${c ? ` · ${c} conflict${c === 1 ? '' : 's'} (kept this map’s version)` : ''}`;
}

