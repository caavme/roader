/**
 * Editor state machine: turns pointer input (already converted to world coordinates) into
 * model operations, and describes what the renderer should show. No DOM access here.
 */
import { DEFAULT_ROAD_TYPE_ID, getRoadType } from '../config/roadTypes';
import { arcLength, isStraight, minRadius } from '../model/curve';
import { EdgeId, NetworkJSON, NodeId, RoadNetwork } from '../model/network';
import { OsmBaseline, OsmChangeSummary, exportOsm, importOsm, networkFromBaseline } from '../model/osm';
import {
  DEFAULT_RULES,
  PlacementPlan,
  PlacementRules,
  PairedPlan,
  SegmentRequest,
  applyPaired,
  planPaired,
  applyReshape,
  planReshape,
  planRetype,
} from '../model/placement';
import { MergeReport, describeMerge, mergeNetworks } from '../model/merge';
import { CulDeSacPlan, applyCulDeSac, planCulDeSac } from '../model/culdesac';
import { BridgePlan, applyBridge, planBridge } from '../model/bridge';
import { applyAddParallel, applyRegenerate, hasParallelRoad, planAddParallel, planRegenerate } from '../model/parallel';
import { SnapResult, snapControlPoint, snapPoint } from '../model/snapping';
import { Vec2, dist, mid } from '../model/vec';
import { DEFAULT_WATERWAY_WIDTH, WATER_KIND_NAMES, polygonArea, validateWater } from '../model/water';
import { polylineLength } from '../model/curve';
import type { RenderState } from '../render/renderer';
import { DEFAULT_TERRAIN_ID, ERASE_TERRAIN_ID, FILL_MARGIN_CELLS, cellsAlong, floodFill, getTerrainType } from '../model/terrain';
import { networkBounds } from '../model/planFile';
import { TOWN_COLORS, validateTown } from '../model/towns';
import { DEFAULT_ZONE_ID, LOT_SETBACK, Lot, LotRunPlan, ZoneId, applyLotRun, generateLots, getLotType, isSiteId, isZoneId, planLotRun, planSite, sideOfRoad, validateDistrict, lotTypesVersion } from '../model/districts';
import { addSite, removeSite, setLotSize } from '../model/lotConfig';

export type Tool = 'select' | 'straight' | 'curve' | 'culdesac' | 'bridge' | 'lake' | 'waterway' | 'district' | 'town' | 'lots' | 'brush' | 'bucket' | 'bulldoze';

type CurveStage =
  | { stage: 'idle' }
  | { stage: 'start'; start: SnapResult } // next: choose end
  | { stage: 'press'; start: SnapResult; end: SnapResult; downScreen: Vec2; dragging: boolean } // mouse held on end
  | { stage: 'bend'; start: SnapResult; end: SnapResult }; // control follows cursor until click

interface HandleDrag {
  edgeId: EdgeId;
  plan?: PlacementPlan;
}

/** One undo step: the network plus the OSM source it was imported from. */
interface Snapshot {
  net: NetworkJSON;
  osm?: OsmBaseline;
}

/** A brush stroke in progress: one undo step from press to release. */
interface PaintStroke {
  before: Snapshot;
  last: Vec2;
  changed: number;
}

/** Dragging a district: it keeps its shape and follows the cursor; one undo step on drop. */
interface DistrictDrag {
  id: string;
  before: Snapshot;
  grab: Vec2;
  orig: Vec2[];
  moved: boolean;
}

interface NodeDrag {
  nodeId: NodeId;
  before: Snapshot;
  moved: boolean;
}

const DRAG_THRESHOLD_PX = 6;
/** Imported OSM segments can be short; a dragged node may not get closer than this to a neighbour. */
const MIN_NODE_GAP = 0.5;
const HISTORY_LIMIT = 100;

export class Editor {
  network = new RoadNetwork();
  tool: Tool = 'straight';
  typeId = DEFAULT_ROAD_TYPE_ID;
  gridSize = 8;
  snapEnabled = true;
  /** Place a parallel opposite-direction road together with every one-way road. */
  pairOneWays = true;
  /** Highways also get a 2-lane outer road on each side. */
  outerRoads = false;
  rules: PlacementRules = { ...DEFAULT_RULES };
  showGrid = true;
  selectedEdgeId?: EdgeId;
  /** Original OpenStreetMap data, kept apart from edits so they can be reset or diffed. */
  osm?: OsmBaseline;
  /** Attribute edits on an imported road apply to every segment of its OSM way. */
  editWholeWay = true;
  /** Metres per CSS pixel, updated by the UI from the camera. */
  metersPerPixel = 1 / 3;
  /** Called after any change to the network or editor state. */
  onChange: () => void = () => {};

  private cursor?: Vec2;
  private snap?: SnapResult;
  private hoverEdgeId?: EdgeId;
  private straightStart?: SnapResult;
  private culDeSac?: CulDeSacPlan;
  private bridgePlan?: BridgePlan;
  /** Points placed so far with the lake / waterway tool. */
  waterDraft: Vec2[] = [];
  private waterCursor?: Vec2;
  /** Width given to new waterways (m). */
  waterwayWidth = DEFAULT_WATERWAY_WIDTH;
  selectedWaterId?: string;
  hoverWaterId?: string;
  /** Terrain painted by the brush and bucket tools (a terrain type id, or 'erase'). */
  terrainId = DEFAULT_TERRAIN_ID;
  private paintStroke?: PaintStroke;
  /** Lot type given to new districts (and to the selected district when picked). */
  zoneId: ZoneId = DEFAULT_ZONE_ID;
  selectedDistrictId?: string;
  hoverDistrictId?: string;
  /** Draw lot outlines along the roads. */
  showLots = true;
  /** Draw the districts (wash and dashed border); hidden districts can't be picked either. */
  showDistricts = true;
  /** Draw town territories and their borders. */
  showTowns = true;
  hoverTownId?: string;
  private lotCache?: { net: RoadNetwork; revision: number; types: number; lots: Lot[] };
  /** Lots tool: the road side under the cursor and the lots a click would add there. */
  private lotHover?: { key: string; edgeId: EdgeId; side: 1 | -1; plan: LotRunPlan };
  private paintCell?: [number, number];
  private curve: CurveStage = { stage: 'idle' };
  private control?: Vec2;
  private plan?: PlacementPlan;
  private paired?: PairedPlan;
  /** After a paired placement: the road end and the counterpart's start node beside it, so a chain stays joined. */
  private chainPair?: { primaryEnd: string; counterStart?: string; outerRight?: string; outerLeft?: string };
  private handleDrag?: HandleDrag;
  private hoverHandle = false;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private nodeDrag?: NodeDrag;
  private districtDrag?: DistrictDrag;
  private hoverNodeId?: NodeId;
  lastMessage = '';
  /** Increments on every change to the network or OSM source (cheap change detection for the UI). */
  revision = 0;

  // ----- settings -----------------------------------------------------------------

  setTool(tool: Tool): void {
    this.cancel(true);
    this.tool = tool;
    if (tool !== 'select') {
      this.selectedEdgeId = undefined;
      this.selectedWaterId = undefined;
      this.selectedDistrictId = undefined;
    }
    this.refresh();
  }

  /** Pick the lot type for new districts; with a district selected, rezone it. */
  setZone(zone: ZoneId): void {
    getLotType(zone);
    this.zoneId = zone;
    const id = this.selectedDistrictId;
    if (this.tool === 'select' && id && this.network.districts.has(id) && this.network.districts.get(id)!.zone !== zone) {
      this.mutate(() => this.network.setDistrictZone(id, zone), `District rezoned: ${getLotType(zone).name}`);
    }
    this.refresh();
  }

  // ----- lot and site sizes (settings page) -----------------------------------------

  /** Districts that use a lot type, i.e. how many times a site is placed on the map. */
  lotTypeUsage(id: string): number {
    let n = 0;
    for (const d of this.network.districts.values()) if (d.zone === id) n++;
    return n;
  }

  /** Resize a lot type or site; lots are regenerated at the new size. Returns an error message on failure. */
  setLotTypeSize(id: string, frontage: number, depth: number): string | undefined {
    const err = setLotSize(id, frontage, depth);
    this.lotHover = undefined;
    this.refresh();
    return err;
  }

  /** Add a site type and select it for the Lots tool. */
  addSiteType(input: { name: string; frontage: number; depth: number; color?: string }): { id: string } | { error: string } {
    const r = addSite(input);
    if ('id' in r) this.zoneId = r.id;
    this.refresh();
    return r;
  }

  /** Remove a site type (refused while it is placed on the map). Returns an error message on failure. */
  removeSiteType(id: string): string | undefined {
    const err = removeSite(id, this.lotTypeUsage(id));
    if (!err && this.zoneId === id) this.zoneId = DEFAULT_ZONE_ID;
    this.lotHover = undefined;
    this.refresh();
    return err;
  }

  /** Call after the whole lot configuration was replaced (load or reset). */
  lotTypesReplaced(): void {
    if (!isZoneId(this.zoneId)) this.zoneId = DEFAULT_ZONE_ID;
    this.lotHover = undefined;
    this.refresh();
  }

  setShowDistricts(on: boolean): void {
    this.showDistricts = on;
    if (!on) this.selectedDistrictId = undefined;
    this.refresh();
  }

  setShowTowns(on: boolean): void {
    this.showTowns = on;
    if (!on) this.hoverTownId = undefined;
    this.refresh();
  }

  setShowLots(on: boolean): void {
    this.showLots = on;
    this.refresh();
  }

  /** Lots along the roads, recomputed only when the plan changes (not during a drag or brush stroke). */
  get lots(): Lot[] {
    const c = this.lotCache;
    if (c && c.net === this.network && c.types === lotTypesVersion() && (c.revision === this.revision || this.paintStroke || this.nodeDrag)) return c.lots;
    const lots = generateLots(this.network);
    this.lotCache = { net: this.network, revision: this.revision, types: lotTypesVersion(), lots };
    return lots;
  }

  setType(typeId: string): void {
    getRoadType(typeId);
    this.typeId = typeId;
    if (this.tool === 'select' && this.selectedEdgeId) this.setSelectedType(typeId);
    this.refresh();
  }

  setTerrain(id: string): void {
    if (id !== ERASE_TERRAIN_ID) getTerrainType(id);
    this.terrainId = id;
    this.refresh();
  }

  get terrainName(): string {
    return this.terrainId === ERASE_TERRAIN_ID ? 'Erase' : getTerrainType(this.terrainId).name;
  }

  setGridSize(size: number): void {
    if (!(size > 0)) return;
    this.gridSize = size;
    this.refresh();
  }

  /**
   * Set the parallel gap (clear space between a road and its parallel road). Existing parallel
   * roads are re-offset to match. Returns false, leaving everything unchanged, if the value is
   * below the minimum or the moved roads would not fit.
   */
  setParallelGap(gap: number): boolean {
    const next = { ...this.rules, parallelGap: gap };
    const plan = planRegenerate(this.network, next);
    if (!plan.valid) {
      this.lastMessage = plan.errors[0];
      this.refresh();
      return false;
    }
    this.rules = next;
    if (plan.changed > 0) {
      this.mutate(() => applyRegenerate(this.network, plan), `Parallel gap ${gap} m: ${plan.changed} road${plan.changed === 1 ? '' : 's'} moved`, 'gap');
    } else {
      this.refresh();
    }
    return true;
  }

  /** Add a parallel road beside the selected road, using the current gap. */
  addParallelToSelected(): void {
    const id = this.selectedEdgeId;
    if (!id || !this.network.edges.has(id)) return;
    const plan = planAddParallel(this.network, id, this.rules);
    if (!plan.valid) {
      this.lastMessage = plan.errors[0];
      return this.refresh();
    }
    this.mutate(() => applyAddParallel(this.network, id, plan), 'Parallel road added');
  }

  setPairOneWays(on: boolean): void {
    this.pairOneWays = on;
    this.refresh();
  }

  setOuterRoads(on: boolean): void {
    this.outerRoads = on;
    this.refresh();
  }

  setSnapEnabled(on: boolean): void {
    this.snapEnabled = on;
    this.refresh();
  }

  // ----- pointer input --------------------------------------------------------------

  pointerMove(world: Vec2, screen: Vec2): void {
    this.cursor = world;
    if (this.paintStroke) this.paintTo(world);
    if (this.curve.stage === 'press' && !this.curve.dragging && dist(screen, this.curve.downScreen) > DRAG_THRESHOLD_PX) {
      this.curve.dragging = true;
    }
    this.refresh();
  }

  pointerDown(world: Vec2, screen: Vec2): void {
    this.pointerMove(world, screen);
    switch (this.tool) {
      case 'straight':
        return this.straightClick();
      case 'culdesac':
        return this.culDeSacClick();
      case 'bridge':
        return this.bridgeClick();
      case 'lake':
      case 'waterway':
      case 'district':
      case 'town':
        return this.waterClick();
      case 'curve':
        return this.curveDown(screen);
      case 'lots':
        return this.lotsClick();
      case 'brush':
        return this.brushDown(world);
      case 'bucket':
        return this.bucketClick(world);
      case 'select':
        return this.selectDown();
      case 'bulldoze':
        if (this.hoverEdgeId) this.mutate(() => this.network.removeEdge(this.hoverEdgeId!), 'Road removed');
        else if (this.hoverWaterId) {
          const w = this.network.water.get(this.hoverWaterId);
          this.mutate(() => this.network.removeWater(this.hoverWaterId!), `${WATER_KIND_NAMES[w?.kind ?? 'lake']} removed`);
        } else if (this.hoverDistrictId) {
          const id = this.hoverDistrictId;
          this.mutate(() => this.network.removeDistrict(id), 'District removed');
        } else if (this.hoverTownId) {
          const id = this.hoverTownId;
          this.mutate(() => this.network.removeTown(id), 'Town removed');
        }
        return this.refresh();
    }
  }

  pointerUp(world: Vec2, screen: Vec2): void {
    this.pointerMove(world, screen);
    if (this.tool === 'curve' && this.curve.stage === 'press') {
      if (this.curve.dragging) this.commitCurve();
      else this.curve = { stage: 'bend', start: this.curve.start, end: this.curve.end };
      this.refresh();
    }
    if (this.paintStroke) {
      const st = this.paintStroke;
      this.paintStroke = undefined;
      if (st.changed) {
        this.pushUndo(st.before);
        this.lastMessage = `Painted ${st.changed} cell${st.changed === 1 ? '' : 's'} · ${this.terrainName}`;
      }
      this.onChange();
      this.refresh();
    }
    if (this.districtDrag) {
      const d = this.districtDrag;
      this.districtDrag = undefined;
      if (d.moved) {
        this.pushUndo(d.before);
        this.lastMessage = 'District moved';
      }
      this.onChange();
      this.refresh();
    }
    if (this.nodeDrag) {
      const d = this.nodeDrag;
      this.nodeDrag = undefined;
      if (d.moved) {
        this.pushUndo(d.before);
        this.lastMessage = 'Node moved';
      }
      this.onChange();
      this.refresh();
    }
    if (this.handleDrag) {
      const { edgeId, plan } = this.handleDrag;
      this.handleDrag = undefined;
      if (plan?.valid) this.mutate(() => applyReshape(this.network, edgeId, plan), 'Road reshaped');
      else if (plan) this.lastMessage = plan.errors[0] ?? 'Invalid shape';
      this.refresh();
    }
  }

  pointerLeave(): void {
    this.cursor = undefined;
    this.refresh();
  }

  /** Esc / right-click: step back out of the current placement (or clear the selection). */
  cancel(all = false): void {
    if (!this.isPlacing || all) this.chainPair = undefined;
    const c = this.curve;
    if (this.waterDraft.length) {
      this.waterDraft = [];
    } else if (this.paintStroke) {
      this.restore(this.paintStroke.before);
      this.paintStroke = undefined;
    } else if (this.districtDrag) {
      this.restore(this.districtDrag.before);
      this.districtDrag = undefined;
    } else if (this.nodeDrag) {
      this.restore(this.nodeDrag.before);
      this.nodeDrag = undefined;
    } else if (this.handleDrag) {
      this.handleDrag = undefined;
    } else if (!all && (c.stage === 'bend' || c.stage === 'press')) {
      this.curve = { stage: 'start', start: c.start };
    } else if (all || this.isPlacing) {
      this.curve = { stage: 'idle' };
      this.straightStart = undefined;
      this.chainPair = undefined;
    } else {
      this.selectedEdgeId = undefined;
      this.selectedWaterId = undefined;
      this.selectedDistrictId = undefined;
    }
    this.refresh();
  }

  get isPlacing(): boolean {
    return !!this.straightStart || this.curve.stage !== 'idle' || this.waterDraft.length > 0;
  }

  // ----- edits ----------------------------------------------------------------------

  /** Remove every district in one undo step, through the same removeDistrict path as single deletes. */
  clearDistricts(): void {
    if (this.network.districts.size === 0) return;
    this.mutate(() => {
      for (const id of [...this.network.districts.keys()]) this.network.removeDistrict(id);
    }, 'Districts cleared');
    this.selectedDistrictId = undefined;
    this.hoverDistrictId = undefined;
    this.refresh();
  }

  deleteSelected(): void {
    const did = this.selectedDistrictId;
    if (did && this.network.districts.has(did)) {
      this.mutate(() => this.network.removeDistrict(did), 'District removed');
      this.selectedDistrictId = undefined;
      return this.refresh();
    }
    const wid = this.selectedWaterId;
    if (wid && this.network.water.has(wid)) {
      const kind = this.network.water.get(wid)!.kind;
      this.mutate(() => this.network.removeWater(wid), `${WATER_KIND_NAMES[kind]} removed`);
      this.selectedWaterId = undefined;
      return this.refresh();
    }
    const id = this.selectedEdgeId;
    if (!id || !this.network.edges.has(id)) return;
    this.mutate(() => this.network.removeEdge(id), 'Road removed');
    this.selectedEdgeId = undefined;
    this.refresh();
  }

  /** The selected edge, or every edge of its OSM way when editing the whole way. */
  scopeEdges(): EdgeId[] {
    const id = this.selectedEdgeId;
    if (!id || !this.network.edges.has(id)) return [];
    const wayId = this.network.getEdge(id).osm?.wayId;
    if (!this.editWholeWay || wayId === undefined) return [id];
    return [...this.network.edges.values()].filter((e) => e.osm?.wayId === wayId).map((e) => e.id);
  }

  setSelectedType(typeId: string): void {
    const ids = this.scopeEdges().filter((id) => this.network.getEdge(id).typeId !== typeId);
    if (ids.length === 0) return;
    const check = planRetype(this.network, ids, typeId, this.rules);
    if (!check.valid) {
      this.lastMessage = `Can't replace: ${check.errors[0]}`;
      this.onChange();
      return;
    }
    this.mutate(() => ids.forEach((id) => this.network.setEdgeType(id, typeId)), `Replaced with ${getRoadType(typeId).name}`);
  }

  setSelectedName(name: string): void {
    const ids = this.scopeEdges().filter((id) => (this.network.getEdge(id).name ?? '') !== name.trim());
    if (ids.length === 0) return;
    this.mutate(() => ids.forEach((id) => this.network.setEdgeName(id, name)), name.trim() ? `Renamed to ${name.trim()}` : 'Name removed', 'name');
  }

  setEditWholeWay(on: boolean): void {
    this.editWholeWay = on;
    this.refresh();
  }

  // ----- OpenStreetMap ------------------------------------------------------------------

  /** Import OSM XML / Overpass JSON, replacing the current network. Undoable. Throws OsmError. */
  importOsm(text: string, source: string): { roads: number; skippedWays: number; segments: number } {
    const imp = importOsm(text, source);
    this.cancel(true);
    this.selectedEdgeId = undefined;
    this.mutate(() => {
      this.network = imp.network;
      this.osm = imp.baseline;
    }, `Imported ${imp.stats.roads} roads from ${source}`);
    this.refresh();
    return imp.stats;
  }

  /** Throw away every edit and rebuild the network from the imported OSM data. Undoable. */
  resetToOsm(): void {
    if (!this.osm) return;
    const base = this.osm;
    this.cancel(true);
    this.selectedEdgeId = undefined;
    this.mutate(() => {
      this.network = networkFromBaseline(base);
    }, 'Reset to the imported OpenStreetMap data');
    this.refresh();
  }

  /** Forget the OSM source (keeps the roads as an ordinary plan). Undoable. */
  detachOsm(): void {
    if (!this.osm) return;
    this.mutate(() => {
      this.osm = undefined;
    }, 'OpenStreetMap source removed');
  }

  exportOsm(): { xml: string; summary: OsmChangeSummary } {
    return exportOsm(this.network, this.osm);
  }

  reverseSelected(): void {
    const id = this.selectedEdgeId;
    if (!id) return;
    this.mutate(() => this.network.reverseEdge(id), 'Direction reversed');
  }

  straightenSelected(): void {
    const id = this.selectedEdgeId;
    if (!id || this.network.getEdge(id).geometry.kind === 'straight') return;
    const plan = planReshape(this.network, id, undefined, this.rules);
    if (plan.valid) this.mutate(() => applyReshape(this.network, id, plan), 'Road straightened');
    else this.lastMessage = plan.errors[0];
    this.refresh();
  }

  clear(): void {
    if (this.network.edges.size === 0 && !this.osm) return;
    this.mutate(() => {
      this.network = new RoadNetwork();
      this.osm = undefined;
    }, 'Cleared');
    this.selectedEdgeId = undefined;
    this.cancel(true);
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.snapshot());
    this.restore(prev);
    this.afterHistoryJump('Undo');
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.snapshot());
    this.restore(next);
    this.afterHistoryJump('Redo');
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Replace the whole network (e.g. opening a file). Undoable. */
  replaceNetwork(net: RoadNetwork, message: string, osm?: OsmBaseline): void {
    this.cancel(true);
    this.selectedEdgeId = undefined;
    this.mutate(() => {
      this.network = net;
      this.osm = osm;
    }, message);
    this.refresh();
  }

  /**
   * Merge another copy of this map into the current one by road identity (see merge.ts).
   * Conflicts keep the current map's version. One undo step.
   */
  mergeFrom(theirs: RoadNetwork, theirOsm?: OsmBaseline): MergeReport {
    const { network, report } = mergeNetworks(this.network, theirs);
    this.replaceNetwork(network, describeMerge(report), this.osm ?? theirOsm);
    return report;
  }

  load(json: NetworkJSON, osm?: OsmBaseline): void {
    this.network = RoadNetwork.fromJSON(json);
    this.osm = osm;
    this.revision++;
    this.undoStack = [];
    this.redoStack = [];
    this.refresh();
  }

  // ----- internals ------------------------------------------------------------------

  private snapshot(): Snapshot {
    return { net: this.network.toJSON(), ...(this.osm ? { osm: this.osm } : {}) };
  }

  private restore(s: Snapshot): void {
    this.network = RoadNetwork.fromJSON(s.net);
    this.osm = s.osm;
    this.revision++;
  }

  private pushUndo(s: Snapshot): void {
    this.undoStack.push(s);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.lastCoalesce = undefined;
  }

  private afterHistoryJump(msg: string): void {
    if (this.selectedEdgeId && !this.network.edges.has(this.selectedEdgeId)) this.selectedEdgeId = undefined;
    // A chain anchored on a node that no longer exists must restart.
    this.cancel(true);
    this.lastMessage = msg;
    this.refresh();
  }

  private lastCoalesce?: { key: string; at: number };

  /** `coalesce`: repeated edits with the same key within 1.5 s share one undo step. */
  private mutate(fn: () => void, message: string, coalesce?: string): void {
    const now = Date.now();
    const merge = coalesce && this.lastCoalesce?.key === coalesce && now - this.lastCoalesce.at < 1500;
    this.lastCoalesce = coalesce ? { key: coalesce, at: now } : undefined;
    if (!merge) {
      this.undoStack.push(this.snapshot());
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    }
    this.redoStack = [];
    fn();
    this.revision++;
    this.lastMessage = message;
    this.onChange();
  }

  private snapOptions() {
    const mpp = this.metersPerPixel;
    return {
      gridSize: this.gridSize,
      gridEnabled: this.snapEnabled,
      nodeRadius: 12 * mpp,
      edgeRadius: 8 * mpp,
      minEdgeGap: DEFAULT_RULES.minSegmentLength,
    };
  }

  /** Apply the current (paired) plan; returns the placed road's end node. */
  private commitPaired(): string {
    const res = applyPaired(this.network, this.paired!);
    const outer = (side: 'right' | 'left') => res.outer?.find((o) => o.side === side)?.result.endNodeId;
    this.chainPair =
      res.counter || res.outer
        ? { primaryEnd: res.primary.endNodeId, counterStart: res.counter?.startNodeId, outerRight: outer('right'), outerLeft: outer('left') }
        : undefined;
    return res.primary.endNodeId;
  }

  private planReq(req: SegmentRequest): PlacementPlan {
    const chain = this.chainPair;
    const chained = chain && req.start.kind === 'node' && req.start.nodeId === chain.primaryEnd ? chain : undefined;
    const paired = planPaired(this.network, req, this.rules, {
      pair: this.pairOneWays,
      chainNodeId: chained?.counterStart,
      outerRoads: this.outerRoads,
      outerChain: chained && { right: chained.outerRight, left: chained.outerLeft },
    });
    this.paired = paired;
    return { ...paired.primary, valid: paired.valid, errors: paired.errors };
  }

  private snapAt(p: Vec2): SnapResult {
    return snapPoint(this.network, p, this.snapOptions());
  }

  private straightClick(): void {
    if (!this.snap) return;
    if (!this.straightStart) {
      this.straightStart = this.snap;
      return this.refresh();
    }
    const plan = this.plan;
    if (!plan || !plan.valid) {
      this.lastMessage = plan?.errors[0] ?? '';
      return this.refresh();
    }
    let endNode = '';
    this.mutate(() => {
      endNode = this.commitPaired();
    }, 'Road placed');
    this.straightStart = this.nodeAnchor(endNode);
    this.refresh();
  }

  /** Bridge tool: first click is one abutment, second click the other; the span goes over whatever is between. */
  private bridgeClick(): void {
    if (!this.straightStart) {
      if (!this.snap) return;
      this.straightStart = this.snap;
      return this.refresh();
    }
    const bp = this.bridgePlan;
    if (!bp || !bp.valid) {
      this.lastMessage = bp?.errors[0] ?? '';
      return this.refresh();
    }
    this.mutate(() => applyBridge(this.network, bp), 'Bridge placed');
    this.straightStart = undefined;
    this.refresh();
  }

  // ----- lots along a road side -----------------------------------------------------

  /** Lots tool: add the previewed run of lots along the hovered side of the road. */
  private lotsClick(): void {
    const h = this.lotHover;
    if (!h) return;
    if (!h.plan.lots.length) {
      this.lastMessage = h.plan.error ?? 'No lots fit here';
      return this.refresh();
    }
    const type = getLotType(this.zoneId);
    const n = h.plan.lots.length;
    const what = type.kind === 'site' ? `Placed ${type.name.toLowerCase()} site` : `Added ${n} ${type.name.toLowerCase()} lot${n === 1 ? '' : 's'}`;
    this.mutate(() => applyLotRun(this.network, h.plan), `${what} (${type.frontage} × ${type.depth} m)`);
    this.refresh();
  }

  private updateLotHover(cursor: Vec2): void {
    const near = this.network.nearestEdge(cursor);
    const type = getLotType(this.zoneId);
    // Anywhere from the road's edge out to the back of where its lots would be counts as that side.
    if (!near || near.distance > this.network.widthOf(near.edge) / 2 + LOT_SETBACK + type.depth + 4) {
      this.lotHover = undefined;
      return;
    }
    const side = sideOfRoad(this.network, near.edge, cursor);
    const zone = this.zoneId;
    // A site goes where the pointer is along the road, so its plan follows the pointer (to the metre).
    const at = isSiteId(zone) ? `|${Math.round(cursor.x)},${Math.round(cursor.y)}` : '';
    const key = `${near.edge.id}|${side}|${zone}|${this.revision}|${lotTypesVersion()}${at}`;
    if (this.lotHover?.key !== key) {
      const plan = isSiteId(zone) ? planSite(this.network, near.edge.id, side, cursor, zone) : planLotRun(this.network, near.edge.id, side, zone);
      this.lotHover = { key, edgeId: near.edge.id, side, plan };
    }
  }

  // ----- terrain painting --------------------------------------------------------------

  /** Brush: paint the cell under the pointer, then every cell the drag passes through. */
  private brushDown(world: Vec2): void {
    this.network.terrain.ensureCellSize(this.gridSize);
    this.paintStroke = { before: this.snapshot(), last: world, changed: 0 };
    this.paintTo(world, true);
    this.refresh();
  }

  private paintTo(world: Vec2, first = false): void {
    const st = this.paintStroke!;
    const layer = this.network.terrain;
    const cells = first ? [layer.cellAt(world)] : cellsAlong(st.last, world, layer.cellSize);
    st.last = world;
    let n = 0;
    for (const [i, j] of cells) if (layer.set(i, j, this.terrainId)) n++;
    if (n) {
      st.changed += n;
      this.redoStack = [];
      this.revision++;
    }
  }

  /** Bucket: fill the 4-connected region of same-terrain cells under the pointer. */
  private bucketClick(world: Vec2): void {
    const layer = this.network.terrain;
    const size = layer.ensureCellSize(this.gridSize);
    const [i, j] = layer.cellAt(world);
    // Bare ground is unbounded, so a fill of it stays within the plan's extent (or near the click).
    const b = networkBounds(this.network);
    const m = FILL_MARGIN_CELLS;
    const limit = b
      ? { minI: Math.floor(b.minX / size) - m, minJ: Math.floor(b.minY / size) - m, maxI: Math.floor(b.maxX / size) + m, maxJ: Math.floor(b.maxY / size) + m }
      : { minI: i - 4 * m, minJ: j - 4 * m, maxI: i + 4 * m, maxJ: j + 4 * m };
    // floodFill changes nothing when it fails, so the snapshot is only kept for a real fill.
    const before = this.snapshot();
    const res = floodFill(layer, i, j, this.terrainId, limit);
    if (res.error) this.lastMessage = res.error;
    else if (res.changed) {
      this.pushUndo(before);
      this.revision++;
      this.lastMessage = `Filled ${res.changed} cell${res.changed === 1 ? '' : 's'} · ${this.terrainName}`;
    }
    this.refresh();
  }

  /** Cul-de-sac tool: first click starts the road, second click sets the turnaround centre. */
  private culDeSacClick(): void {
    if (!this.straightStart) {
      if (!this.snap) return;
      this.straightStart = this.snap;
      return this.refresh();
    }
    const plan = this.culDeSac;
    if (!plan || !plan.valid) {
      this.lastMessage = plan?.errors[0] ?? '';
      return this.refresh();
    }
    this.mutate(() => applyCulDeSac(this.network, plan, this.rules), 'Cul-de-sac placed');
    this.straightStart = undefined;
    this.refresh();
  }

  // ----- water -----------------------------------------------------------------------

  /**
   * Lake / waterway tools: each click adds a point. A lake closes by clicking its first point;
   * double-clicking (clicking the last point again) or Enter finishes either.
   */
  private waterClick(): void {
    const p = this.waterCursor;
    if (!p) return;
    const d = this.waterDraft;
    const tol = Math.max(0.5, 10 * this.metersPerPixel);
    const closed = this.tool === 'lake' || this.tool === 'district' || this.tool === 'town';
    const min = closed ? 3 : 2;
    // Close on the first point (lakes, districts) or on the last point again, i.e. a double-click.
    if (d.length >= min && (dist(p, d[d.length - 1]) < tol || (closed && dist(p, d[0]) < tol))) return this.finishWater();
    if (d.length === 0 || dist(p, d[d.length - 1]) > 1e-6) d.push({ ...p });
    this.refresh();
  }

  /** Place the drawn lake or waterway (Enter). */
  finishWater(): void {
    if (this.tool === 'town' && this.waterDraft.length) {
      const pts = this.waterDraft;
      const errors = validateTown(pts);
      if (errors.length) {
        this.lastMessage = errors[0];
        return this.refresh();
      }
      let name = '';
      this.mutate(() => { name = this.network.addTown(pts).name; }, 'Town added');
      this.lastMessage = `${name} added`;
      this.waterDraft = [];
      return this.refresh();
    }
    if (this.tool === 'district' && this.waterDraft.length) {
      const pts = this.waterDraft;
      const errors = validateDistrict(pts);
      if (errors.length) {
        this.lastMessage = errors[0];
        return this.refresh();
      }
      const zone = this.zoneId;
      this.mutate(() => this.network.addDistrict(zone, pts), `${getLotType(zone).name} district added`);
      this.waterDraft = [];
      return this.refresh();
    }
    const kind = this.tool === 'lake' ? 'lake' : this.tool === 'waterway' ? 'waterway' : undefined;
    if (!kind || this.waterDraft.length === 0) return;
    const pts = this.waterDraft;
    const errors = validateWater(kind, pts, this.waterwayWidth);
    if (errors.length) {
      this.lastMessage = errors[0];
      return this.refresh();
    }
    this.mutate(() => this.network.addWater(kind, pts, this.waterwayWidth), `${WATER_KIND_NAMES[kind]} added`);
    this.waterDraft = [];
    this.refresh();
  }

  /** Backspace while drawing water: take back the last point. */
  removeLastWaterPoint(): void {
    this.waterDraft.pop();
    this.refresh();
  }

  setWaterwayWidth(width: number): boolean {
    if (validateWater('waterway', [{ x: 0, y: 0 }, { x: 10, y: 0 }], width).length) return false;
    this.waterwayWidth = width;
    this.refresh();
    return true;
  }

  private curveDown(screen: Vec2): void {
    const c = this.curve;
    if (c.stage === 'bend') {
      this.commitCurve();
      return this.refresh();
    }
    if (!this.snap) return;
    if (c.stage === 'idle') {
      this.curve = { stage: 'start', start: this.snap };
    } else if (c.stage === 'start') {
      if (dist(this.snap.point, c.start.point) < DEFAULT_RULES.minSegmentLength) {
        this.lastMessage = 'Too short';
      } else {
        this.curve = { stage: 'press', start: c.start, end: this.snap, downScreen: screen, dragging: false };
        this.control = undefined;
      }
    }
    this.refresh();
  }

  private commitCurve(): void {
    const c = this.curve;
    if (c.stage !== 'bend' && c.stage !== 'press') return;
    const plan = this.plan;
    if (!plan || !plan.valid) {
      this.lastMessage = plan?.errors[0] ?? '';
      // Keep bending so the user can fix the curve.
      this.curve = { stage: 'bend', start: c.start, end: c.end };
      return;
    }
    let endNode = '';
    this.mutate(() => {
      endNode = this.commitPaired();
    }, 'Curve placed');
    this.curve = { stage: 'start', start: this.nodeAnchor(endNode) };
  }

  private selectDown(): void {
    if (this.hoverNodeId && !this.hoverHandle) {
      this.nodeDrag = { nodeId: this.hoverNodeId, before: this.snapshot(), moved: false };
      return this.refresh();
    }
    if (this.hoverHandle && this.selectedEdgeId) {
      this.handleDrag = { edgeId: this.selectedEdgeId };
      return this.refresh();
    }
    this.selectedEdgeId = this.hoverEdgeId;
    this.selectedWaterId = this.hoverEdgeId ? undefined : this.hoverWaterId;
    this.selectedDistrictId = this.hoverEdgeId || this.hoverWaterId ? undefined : this.hoverDistrictId;
    if (this.selectedDistrictId) {
      const d = this.network.districts.get(this.selectedDistrictId)!;
      this.zoneId = d.zone;
      // Pressing on a district also grabs it: dragging moves it, a plain click just selects it.
      if (this.cursor) this.districtDrag = { id: d.id, before: this.snapshot(), grab: this.cursor, orig: d.points.map((p) => ({ ...p })), moved: false };
    }
    if (this.selectedEdgeId) this.typeId = this.network.getEdge(this.selectedEdgeId).typeId;
    this.onChange();
    this.refresh();
  }

  private nodeAnchor(nodeId: string): SnapResult {
    return { kind: 'node', nodeId, point: { ...this.network.getNode(nodeId).pos } };
  }

  private handlePoint(edgeId: EdgeId): Vec2 {
    const e = this.network.getEdge(edgeId);
    const q = this.network.curveOf(e);
    return e.geometry.kind === 'curve' ? q.p1 : mid(q.p0, q.p2);
  }

  /** Recompute snapping, hover, and the placement plan for the current cursor. */
  private refresh(): void {
    this.plan = undefined;
    this.paired = undefined;
    this.culDeSac = undefined;
    this.bridgePlan = undefined;
    this.waterCursor = undefined;
    this.hoverWaterId = undefined;
    this.hoverDistrictId = undefined;
    this.snap = undefined;
    this.hoverEdgeId = undefined;
    this.hoverHandle = false;
    this.hoverNodeId = undefined;
    this.paintCell = undefined;
    const cursor = this.cursor;
    if (this.tool !== 'lots' || !cursor) this.lotHover = undefined;
    if (cursor) {
      if (this.tool === 'lots') this.updateLotHover(cursor);
      else if (this.tool === 'brush' || this.tool === 'bucket') {
        const layer = this.network.terrain;
        const size = layer.size ? layer.cellSize : this.gridSize;
        this.paintCell = [Math.floor(cursor.x / size), Math.floor(cursor.y / size)];
      } else if (this.tool === 'lake' || this.tool === 'waterway' || this.tool === 'district' || this.tool === 'town') this.waterCursor = snapControlPoint(cursor, this.snapOptions());
      else if (this.tool === 'straight' || this.tool === 'curve' || this.tool === 'culdesac' || this.tool === 'bridge') this.updatePlacement(cursor);
      else this.updatePicking(cursor);
    }
    this.onChange();
  }

  private updatePlacement(cursor: Vec2): void {
    if (this.tool === 'bridge') {
      this.snap = this.snapAt(cursor);
      if (this.straightStart) {
        const bp = planBridge(this.network, { start: this.straightStart, end: this.snap, typeId: this.typeId }, this.rules);
        this.bridgePlan = bp;
        this.plan = { ...bp.plan, valid: bp.valid, errors: bp.errors };
      }
      return;
    }
    if (this.tool === 'culdesac') {
      if (!this.straightStart) {
        this.snap = this.snapAt(cursor);
        return;
      }
      const center = snapControlPoint(cursor, this.snapOptions());
      const cds = planCulDeSac(this.network, this.straightStart, center, this.typeId, this.rules);
      this.culDeSac = cds;
      this.plan = { ...cds.stem, valid: cds.valid, errors: cds.errors };
      return;
    }
    const c = this.curve;
    if (this.tool === 'curve' && (c.stage === 'bend' || (c.stage === 'press' && c.dragging))) {
      this.control = snapControlPoint(cursor, this.snapOptions());
      this.plan = this.planReq({ start: c.start, end: c.end, control: this.control, typeId: this.typeId });
      return;
    }
    if (c.stage === 'press') {
      this.plan = this.planReq({ start: c.start, end: c.end, typeId: this.typeId });
      return;
    }
    this.snap = this.snapAt(cursor);
    const start = this.tool === 'straight' ? this.straightStart : c.stage === 'start' ? c.start : undefined;
    if (start) this.plan = this.planReq({ start, end: this.snap, typeId: this.typeId });
  }

  private updatePicking(cursor: Vec2): void {
    const mpp = this.metersPerPixel;
    if (this.districtDrag) {
      this.dragDistrictTo(cursor);
      this.hoverDistrictId = this.districtDrag.id;
      return;
    }
    if (this.nodeDrag) {
      this.dragNodeTo(cursor);
      this.hoverNodeId = this.nodeDrag.nodeId;
      return;
    }
    if (this.handleDrag) {
      const id = this.handleDrag.edgeId;
      const e = this.network.getEdge(id);
      const q = this.network.curveOf(e);
      let control: Vec2 | undefined = snapControlPoint(cursor, this.snapOptions());
      // Dropping the handle back on the chord midpoint straightens the road.
      if (dist(control, mid(q.p0, q.p2)) < Math.max(0.5, 6 * mpp)) control = undefined;
      this.handleDrag.plan = planReshape(this.network, id, control, this.rules);
      return;
    }
    if (this.tool === 'select' && this.selectedEdgeId && this.network.edges.has(this.selectedEdgeId)) {
      if (dist(this.handlePoint(this.selectedEdgeId), cursor) < 10 * mpp) {
        this.hoverHandle = true;
        return;
      }
    }
    if (this.tool === 'select') {
      let best: { id: NodeId; d: number } | undefined;
      for (const n of this.network.nodes.values()) {
        const d = dist(n.pos, cursor);
        if (d < 9 * mpp && (!best || d < best.d)) best = { id: n.id, d };
      }
      this.hoverNodeId = best?.id;
    }
    const near = this.network.nearestEdge(cursor, Infinity);
    if (near && near.distance <= Math.max(this.network.widthOf(near.edge) / 2 + 1, 8 * mpp)) {
      this.hoverEdgeId = near.edge.id;
    } else if (!this.hoverNodeId) {
      this.hoverWaterId = this.network.waterAt(cursor, 4 * mpp)?.id;
      if (!this.hoverWaterId && this.showDistricts) this.hoverDistrictId = this.network.districtAt(cursor)?.id;
      this.hoverTownId = !this.hoverWaterId && !this.hoverDistrictId && this.showTowns ? this.network.townAt(cursor)?.id : undefined;
    }
  }

  /** Live-move the dragged district by the cursor's travel; with snapping on, its first corner lands on the grid. */
  private dragDistrictTo(cursor: Vec2): void {
    const d = this.districtDrag!;
    const dist0 = dist(cursor, d.grab);
    if (!d.moved && dist0 < Math.max(0.5, 4 * this.metersPerPixel)) return; // a click, not a drag
    let dx = cursor.x - d.grab.x;
    let dy = cursor.y - d.grab.y;
    const anchor = d.orig[0];
    const target = snapControlPoint({ x: anchor.x + dx, y: anchor.y + dy }, this.snapOptions());
    dx = target.x - anchor.x;
    dy = target.y - anchor.y;
    const dis = this.network.districts.get(d.id);
    if (!dis) return;
    if (dx === 0 && dy === 0 && !d.moved) return;
    dis.points = d.orig.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    d.moved = true;
    this.revision++;
  }

  /** Live-move the dragged node (snapped to the grid when snapping is on), refusing collapses. */
  private dragNodeTo(cursor: Vec2): void {
    const d = this.nodeDrag!;
    const target = snapControlPoint(cursor, this.snapOptions());
    const net = this.network;
    const tooClose =
      net.edgesAt(d.nodeId).some((e) => dist(net.getNode(e.start === d.nodeId ? e.end : e.start).pos, target) < MIN_NODE_GAP) ||
      [...net.nodes.values()].some((n) => n.id !== d.nodeId && dist(n.pos, target) < MIN_NODE_GAP);
    if (tooClose) return;
    if (dist(net.getNode(d.nodeId).pos, target) > 1e-9) {
      net.moveNode(d.nodeId, target);
      d.moved = true;
      this.revision++;
    }
  }

  // ----- view model -----------------------------------------------------------------

  /** Info for the status bar / side panel. */
  get status() {
    const comps = this.network.connectedComponents().filter((g) => g.some((n) => this.network.degree(n) > 0));
    return {
      nodes: this.network.nodes.size,
      edges: this.network.edges.size,
      networks: comps.length,
      snap: this.snap?.kind,
      planErrors: this.activePlan?.errors ?? [],
    };
  }

  private get activePlan(): PlacementPlan | undefined {
    return this.handleDrag?.plan ?? this.plan;
  }

  hint(): string {
    switch (this.tool) {
      case 'straight':
        return this.straightStart
          ? 'Click to place the segment and keep chaining · Esc / right-click to stop'
          : 'Click to start a straight road';
      case 'curve':
        switch (this.curve.stage) {
          case 'idle':
            return 'Click to start a curved road';
          case 'start':
            return 'Click the end point (or press and drag from it to bend) · Esc to stop';
          case 'press':
            return 'Drag to set the curvature, release to place';
          case 'bend':
            return 'Move to bend the curve, click to place · Esc to pick a new end';
        }
        break;
      case 'select':
        if (this.nodeDrag) return 'Drag to move the node · Esc to put it back';
        if (this.hoverNodeId) return 'Drag to move this node';
        if (this.selectedWaterId) return 'Del to delete this water feature';
        if (this.selectedDistrictId) return 'Drag to move this district · pick a lot type to rezone it · Del to delete it';
        return this.selectedEdgeId
          ? 'Drag a node or the handle to reshape · Del to delete · F to flip direction · pick a type to change it'
          : 'Click a road to select it · drag any node to move it';
      case 'culdesac':
        return this.straightStart
          ? 'Click the turnaround centre to place the cul-de-sac · Esc to cancel'
          : 'Click where the cul-de-sac road starts (on a road to join it)';
      case 'bridge':
        return this.straightStart
          ? 'Click the far abutment to place the bridge over the water or road between · Esc to cancel'
          : 'Click the near abutment (on land, beside the water or road to cross)';
      case 'lake':
        return this.waterDraft.length >= 3
          ? 'Click to add points · click the first point, double-click or Enter to close the lake · Backspace undoes a point · Esc cancels'
          : 'Click to outline a lake, point by point';
      case 'waterway':
        return this.waterDraft.length >= 2
          ? 'Click to add points · double-click or Enter to finish · Backspace undoes a point · Esc cancels'
          : `Click to draw a waterway (${this.waterwayWidth} m wide), point by point`;
      case 'district':
        return this.waterDraft.length >= 3
          ? 'Click to add points · click the first point, double-click or Enter to close the district · Backspace undoes a point · Esc cancels'
          : `Click to outline a ${getLotType(this.zoneId).name.toLowerCase()} district, point by point`;
      case 'town':
        return this.waterDraft.length >= 3
          ? 'Click to add points · click the first point, double-click or Enter to close the town border · Backspace undoes a point · Esc cancels'
          : 'Click to draw a town border, point by point';
      case 'lots': {
        const t = getLotType(this.zoneId);
        if (t.kind === 'site') return `Point at one side of a road and click to place a ${t.name.toLowerCase()} site (${t.frontage} × ${t.depth} m${t.placeholder ? ', estimated size' : ''}) there`;
        return `Point at one side of a road and click to add ${t.name.toLowerCase()} lots (${t.frontage} × ${t.depth} m) along it, junction to junction`;
      }
      case 'brush':
        return `Click or drag to paint ${this.terrainName.toLowerCase()} on grid cells · Esc while dragging undoes the stroke`;
      case 'bucket':
        return `Click to fill the connected area of matching cells with ${this.terrainName.toLowerCase()}`;
      case 'bulldoze':
        return 'Click a road, lake, waterway or district to delete it';
    }
    return '';
  }

  renderState(): Omit<RenderState, 'camera'> {
    const s: Omit<RenderState, 'camera'> = {
      network: this.network,
      gridSize: this.gridSize,
      showGrid: this.showGrid,
      selectedEdgeId: this.selectedEdgeId,
      hoverEdgeId: this.hoverEdgeId,
      hoverStyle: this.tool === 'bulldoze' ? 'delete' : 'select',
      snap: this.snap,
      showNames: true,
      selectedWaterId: this.selectedWaterId,
      hoverWaterId: this.tool === 'select' || this.tool === 'bulldoze' ? this.hoverWaterId : undefined,
      showDistricts: this.showDistricts,
      showTowns: this.showTowns,
      hoverTownId: this.tool === 'bulldoze' ? this.hoverTownId : undefined,
      selectedDistrictId: this.selectedDistrictId,
      hoverDistrictId: this.tool === 'select' || this.tool === 'bulldoze' ? this.hoverDistrictId : undefined,
      lots: this.showLots ? this.lots : undefined,
    };
    if (this.lotHover && this.cursor) {
      const t = getLotType(this.zoneId);
      const { plan } = this.lotHover;
      const n = plan.lots.length;
      s.previewLots = plan.lots;
      s.label = {
        at: this.cursor,
        lines:
          t.kind === 'site'
            ? [`${t.name} site · ${t.frontage} m frontage × ${t.depth} m deep${t.placeholder ? ' (estimated)' : ''}`, plan.error ?? 'Click to place']
            : [`${t.name} lots · ${t.frontage} m frontage × ${t.depth} m deep`, plan.error ?? `${n} lot${n === 1 ? '' : 's'} on this side · click to add`],
        error: !!plan.error,
      };
    }
    if (this.tool === 'town' && (this.waterDraft.length || this.waterCursor)) {
      const pts = [...this.waterDraft, ...(this.waterCursor ? [this.waterCursor] : [])];
      const errors = pts.length >= 3 ? validateTown(pts) : [];
      s.waterDraft = { kind: 'district', color: TOWN_COLORS[this.network.towns.size % TOWN_COLORS.length], points: pts, width: 0, valid: errors.length === 0, closeAt: this.waterDraft.length >= 3 ? this.waterDraft[0] : undefined };
      if (this.waterCursor && pts.length >= 3) s.label = { at: this.waterCursor, lines: [`Town · ${(Math.abs(polygonArea(pts)) / 10000).toFixed(2)} ha`, ...errors], error: errors.length > 0 };
    }
    if (this.tool === 'district' && (this.waterDraft.length || this.waterCursor)) {
      const pts = [...this.waterDraft, ...(this.waterCursor ? [this.waterCursor] : [])];
      const errors = pts.length >= 3 ? validateDistrict(pts) : [];
      s.waterDraft = { kind: 'district', color: getLotType(this.zoneId).color, points: pts, width: 0, valid: errors.length === 0, closeAt: this.waterDraft.length >= 3 ? this.waterDraft[0] : undefined };
      if (this.waterCursor && pts.length >= 3) {
        const t = getLotType(this.zoneId);
        s.label = { at: this.waterCursor, lines: [`${t.name} · ${(Math.abs(polygonArea(pts)) / 10000).toFixed(2)} ha`, `${t.kind === 'site' ? 'Sites' : 'Lots'} ${t.frontage} × ${t.depth} m, 1.5 m back from the road`, ...errors], error: errors.length > 0 };
      }
    }
    if (this.paintCell) {
      const size = this.network.terrain.size ? this.network.terrain.cellSize : this.gridSize;
      const [i, j] = this.paintCell;
      s.paintCursor = { x: i * size, y: j * size, size, color: this.terrainId === ERASE_TERRAIN_ID ? undefined : getTerrainType(this.terrainId).color };
    }
    if ((this.tool === 'lake' || this.tool === 'waterway') && (this.waterDraft.length || this.waterCursor)) {
      const kind = this.tool;
      const pts = [...this.waterDraft, ...(this.waterCursor ? [this.waterCursor] : [])];
      const errors = pts.length >= (kind === 'lake' ? 3 : 2) ? validateWater(kind, pts, this.waterwayWidth) : [];
      s.waterDraft = { kind, points: pts, width: this.waterwayWidth, valid: errors.length === 0, closeAt: kind === 'lake' && this.waterDraft.length >= 3 ? this.waterDraft[0] : undefined };
      if (this.waterCursor && pts.length >= 2) {
        const size = kind === 'lake' ? `${Math.abs(polygonArea(pts)).toFixed(0)} m²` : `${polylineLength(pts).toFixed(1)} m · ${this.waterwayWidth} m wide`;
        s.label = { at: this.waterCursor, lines: [`${WATER_KIND_NAMES[kind]} · ${size}`, ...errors], error: errors.length > 0 };
      }
    }
    if (this.tool === 'select') {
      const scope = this.scopeEdges();
      if (scope.length > 1) s.highlightEdgeIds = scope;
      const nodes = new Set<NodeId>();
      for (const id of scope) {
        const e = this.network.getEdge(id);
        nodes.add(e.start).add(e.end);
      }
      if (this.hoverNodeId) nodes.add(this.hoverNodeId);
      s.nodeHandles = [...nodes].map((id) => ({
        point: this.network.getNode(id).pos,
        active: id === this.hoverNodeId || id === this.nodeDrag?.nodeId,
      }));
    }
    const plan = this.activePlan;
    if (plan) {
      s.preview = {
        curve: plan.curve,
        typeId: plan.typeId,
        valid: plan.valid,
        junctions: plan.connections.filter((c) => c.kind !== 'new').map((c) => c.point),
      };
      const counter = this.handleDrag ? undefined : this.paired?.counter;
      if (counter) s.preview2 = { curve: counter.curve, typeId: counter.typeId, valid: plan.valid, junctions: counter.connections.filter((c) => c.kind !== 'new').map((c) => c.point) };
      const ring = this.culDeSac?.ring;
      if (ring?.length) {
        s.previewOuter = ring.map((r) => ({ curve: r.curve, typeId: r.typeId, valid: plan.valid, junctions: [] }));
      }
      if (!this.handleDrag && this.paired?.outer) {
        s.previewOuter = this.paired.outer.map((o) => ({
          curve: o.plan.curve,
          typeId: o.plan.typeId,
          valid: plan.valid,
          junctions: o.plan.connections.filter((c) => c.kind !== 'new').map((c) => c.point),
        }));
      }
      const lines = [`${plan.length.toFixed(1)} m · ${getRoadType(plan.typeId).name}`];
      if (!plan.straight && isFinite(plan.minRadius)) lines[0] += ` · R ${plan.minRadius.toFixed(0)} m`;
      lines.push(...plan.errors);
      if (this.cursor) s.label = { at: this.cursor, lines, error: !plan.valid };
      if (!plan.straight || this.curve.stage === 'bend' || this.handleDrag) {
        s.guide = [plan.curve.p0, plan.curve.p1, plan.curve.p2];
      }
    }
    if (this.handleDrag) {
      s.hiddenEdgeId = this.handleDrag.edgeId;
      const p = this.handleDrag.plan;
      s.handle = { point: p ? p.curve.p1 : this.handlePoint(this.handleDrag.edgeId), active: true };
      if (p?.straight) s.guide = undefined;
    } else if (this.tool === 'select' && this.selectedEdgeId && this.network.edges.has(this.selectedEdgeId)) {
      const q = this.network.curveOf(this.selectedEdgeId);
      s.handle = { point: this.handlePoint(this.selectedEdgeId), active: this.hoverHandle };
      if (!isStraight(q)) s.guide = [q.p0, q.p1, q.p2];
    }
    if (this.tool === 'curve' && (this.curve.stage === 'bend' || this.curve.stage === 'press') && this.control) {
      s.handle = { point: this.control, active: true };
    }
    return s;
  }

  /** Details of the selected edge for the side panel. */
  selectedInfo() {
    const id = this.selectedEdgeId;
    if (!id || !this.network.edges.has(id)) return undefined;
    const e = this.network.getEdge(id);
    const q = this.network.curveOf(e);
    return {
      edge: e,
      type: getRoadType(e.typeId),
      length: arcLength(q),
      radius: e.geometry.kind === 'curve' ? minRadius(q) : Infinity,
      hasParallel: hasParallelRoad(this.network, e.id),
      scopeCount: this.scopeEdges().length,
      osmWay: e.osm ? this.osm?.ways.find((w) => w.id === e.osm!.wayId) : undefined,
    };
  }
}

