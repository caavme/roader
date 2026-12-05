/**
 * Canvas 2D renderer. Reads the model; never mutates it. Roads are drawn in world units
 * (the canvas transform maps metres to pixels) so widths and lane markings are to scale.
 */
import { RoadType, getRoadType } from '../config/roadTypes';
import { Quad, offsetSamples, pointAlong, polylineLength, sample, segmentsFor, trimPolyline } from '../model/curve';
import { laneLayout, markingLayout } from '../model/lanes';
import type { EdgeId, NodeId, RoadEdge, RoadNetwork } from '../model/network';
import type { SnapResult } from '../model/snapping';
import { DEFAULT_WATERWAY_WIDTH, WaterFeature, WaterKind } from '../model/water';
import { Vec2, add, perp, scale } from '../model/vec';
import type { Camera } from './camera';
import { TERRAIN_TYPES, TerrainLayer, cellKey, parseCellKey } from '../model/terrain';
import { District, Lot, getLotType } from '../model/districts';
import type { Town } from '../model/towns';

export interface PreviewRoad {
  curve: Quad;
  typeId: string;
  valid: boolean;
  /** Points where the preview will join or split existing roads. */
  junctions: Vec2[];
}

export interface RenderState {
  network: RoadNetwork;
  camera: Camera;
  gridSize: number;
  showGrid: boolean;
  selectedEdgeId?: EdgeId;
  hoverEdgeId?: EdgeId;
  hoverStyle?: 'select' | 'delete';
  /** Edge temporarily hidden because its replacement is being previewed. */
  hiddenEdgeId?: EdgeId;
  preview?: PreviewRoad;
  /** Second preview (the parallel road of a one-way pair). */
  preview2?: PreviewRoad;
  /** Outer roads placed beside a highway. */
  previewOuter?: PreviewRoad[];
  snap?: SnapResult;
  /** Control polygon guide (start -> control -> end) for curves. */
  guide?: Vec2[];
  handle?: { point: Vec2; active: boolean };
  /** Extra roads highlighted with the selection (e.g. the rest of an OSM way). */
  highlightEdgeIds?: EdgeId[];
  /** Draggable node markers. */
  nodeHandles?: { point: Vec2; active: boolean }[];
  /** Draw street names along roads. */
  showNames?: boolean;
  label?: { at: Vec2; lines: string[]; error: boolean };
  selectedWaterId?: string;
  hoverWaterId?: string;
  /** Lake / waterway being drawn (points include the cursor). */
  waterDraft?: { kind: WaterKind | 'district'; points: Vec2[]; width: number; valid: boolean; closeAt?: Vec2; color?: string };
  /** Draw districts (default true). */
  showDistricts?: boolean;
  /** Draw town territories with borders (default true). */
  showTowns?: boolean;
  hoverTownId?: string;
  selectedDistrictId?: string;
  hoverDistrictId?: string;
  /** Lots to outline along the roads. */
  lots?: Lot[];
  /** Lots the Lots tool would add (highlighted, the first one dimensioned). */
  previewLots?: Lot[];
  /** Grid cell under the brush / bucket (world rect); `color` is undefined when erasing. */
  paintCursor?: { x: number; y: number; size: number; color?: string };
}

const COLORS = {
  background: '#26332b',
  gridMinor: 'rgba(255,255,255,0.055)',
  gridMajor: 'rgba(255,255,255,0.12)',
  gridAxis: 'rgba(255,255,255,0.22)',
  curb: '#9aa0a6',
  white: '#f2f2ee',
  yellow: '#f2c230',
  selected: 'rgba(90,175,255,0.75)',
  hover: 'rgba(255,255,255,0.35)',
  delete: 'rgba(255,70,70,0.55)',
  valid: 'rgba(70,190,255,0.38)',
  validLine: '#56c4ff',
  invalid: 'rgba(255,60,60,0.55)',
  invalidLine: '#ff5a5a',
  water: '#3a78a8',
  shore: '#2b5d84',
  bridgeShadow: 'rgba(0,0,0,0.3)',
  bridgeRail: '#e4e4de',
};

const CURB = 0.6; // metres of kerb/sidewalk edge drawn on each side
const MARK_W = 0.15; // lane marking width (m)

interface RoadDraw {
  type: RoadType;
  center: Vec2[];
  curve: Quad;
  /** Metres to trim markings at the start / end (intersections). */
  trimStart: number;
  trimEnd: number;
  stopStart: boolean;
  stopEnd: boolean;
  /** Drawn on top of everything else, with railings and a shadow. */
  bridge: boolean;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private dpr = 1;

  constructor(private canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D not supported');
    this.ctx = ctx;
  }

  resize(cssWidth: number, cssHeight: number, camera: Camera, dpr = window.devicePixelRatio || 1): void {
    this.dpr = dpr;
    this.canvas.width = Math.round(cssWidth * this.dpr);
    this.canvas.height = Math.round(cssHeight * this.dpr);
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;
    camera.width = cssWidth;
    camera.height = cssHeight;
  }

  render(s: RenderState): void {
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    this.useWorld(s.camera);
    this.drawTerrain(s.network.terrain, s.camera);
    if (s.showGrid) this.drawGrid(s.camera, s.gridSize);
    if (s.paintCursor) this.drawPaintCursor(s.paintCursor, s.camera.zoom);

    // Water sits under the roads.
    for (const f of s.network.water.values()) {
      const outline = f.id === s.selectedWaterId ? COLORS.selected : f.id === s.hoverWaterId ? (s.hoverStyle === 'delete' ? COLORS.delete : COLORS.hover) : undefined;
      this.drawWater(f, s.camera.zoom, outline);
    }
    for (const d of s.showDistricts === false ? [] : s.network.districts.values()) {
      const outline = d.id === s.selectedDistrictId ? COLORS.selected : d.id === s.hoverDistrictId ? (s.hoverStyle === 'delete' ? COLORS.delete : COLORS.hover) : undefined;
      this.drawDistrict(d, s.camera.zoom, outline);
    }
    if (s.showTowns !== false) for (const t of s.network.towns.values()) this.drawTown(t, s.camera.zoom, t.id === s.hoverTownId ? COLORS.delete : undefined);
    if (s.lots) this.drawLots(s.lots, s.camera);
    if (s.previewLots) this.drawLotPreview(s.previewLots, s.camera.zoom);
    if (s.waterDraft) this.drawWaterDraft(s.waterDraft, s.camera.zoom);

    const draws = this.buildRoadDraws(s.network, s.hiddenEdgeId);
    const joints = this.buildJoints(s.network, s.hiddenEdgeId);
    const zoom = s.camera.zoom;

    // Selection glow sits underneath the road.
    for (const id of s.highlightEdgeIds ?? []) {
      const d = draws.get(id);
      if (d) this.strokePolyline(d.center, d.type.width + 2 * CURB + 3 / zoom + 1.2, 'rgba(90,175,255,0.4)');
    }
    for (const [id, style] of [
      [s.hoverEdgeId, s.hoverStyle === 'delete' ? null : COLORS.hover],
      [s.selectedEdgeId, COLORS.selected],
    ] as const) {
      const d = id ? draws.get(id) : undefined;
      if (d && style) this.strokePolyline(d.center, d.type.width + 2 * CURB + 3 / zoom + 1.2, style);
    }

    // Pass 1: kerbs. Pass 2: asphalt. Pass 3: markings. Bridges are drawn last, over everything.
    const flat = [...draws.values()].filter((d) => !d.bridge);
    const bridges = [...draws.values()].filter((d) => d.bridge);
    for (const d of flat) this.strokePolyline(d.center, d.type.width + 2 * CURB, COLORS.curb);
    for (const j of joints) this.fillCircle(j.pos, j.radius + CURB, COLORS.curb);
    for (const d of flat) this.strokePolyline(d.center, d.type.width, d.type.color);
    for (const j of joints) this.fillCircle(j.pos, j.radius, j.color);
    for (const d of flat) this.drawMarkings(d, zoom);
    for (const d of bridges) this.strokePolyline(d.center, d.type.width + 2 * CURB + 5, COLORS.bridgeShadow);
    for (const d of bridges) this.strokePolyline(d.center, d.type.width + 2 * CURB + 1.4, COLORS.bridgeRail);
    for (const d of bridges) this.strokePolyline(d.center, d.type.width + 0.6, COLORS.curb);
    for (const d of bridges) this.strokePolyline(d.center, d.type.width, d.type.color);
    for (const d of bridges) this.drawMarkings(d, zoom);

    if (s.hoverEdgeId && s.hoverStyle === 'delete') {
      const d = draws.get(s.hoverEdgeId);
      if (d) this.strokePolyline(d.center, d.type.width + 2 * CURB, COLORS.delete);
    }

    if (s.preview) this.drawPreview(s.preview, zoom);
    if (s.preview2) this.drawPreview(s.preview2, zoom);
    for (const o of s.previewOuter ?? []) this.drawPreview(o, zoom);

    // Screen-space overlays
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (s.showNames) this.drawNames(s.network, s.camera, s.hiddenEdgeId);
    if (s.lots) this.drawSiteNames(s.lots, s.camera);
    if (s.showTowns !== false) this.drawTownNames(s.network.towns.values(), s.camera);
    for (const h of s.nodeHandles ?? []) this.drawNodeHandle(s.camera, h.point, h.active);
    if (s.guide) this.drawGuide(s.camera, s.guide);
    if (s.handle) this.drawHandle(s.camera, s.handle.point, s.handle.active);
    if (s.snap) this.drawSnap(s.camera, s.snap);
    if (s.previewLots?.length) this.drawLotDimensions(s.camera, s.previewLots[0]);
    if (s.label) this.drawLabel(s.camera, s.label);
  }

  // ---------------------------------------------------------------------------------------

  private useWorld(cam: Camera): void {
    const k = this.dpr * cam.zoom;
    this.ctx.setTransform(
      k,
      0,
      0,
      k,
      this.dpr * (cam.width / 2 - cam.center.x * cam.zoom),
      this.dpr * (cam.height / 2 - cam.center.y * cam.zoom),
    );
  }

  /** Painted terrain: flat fills batched per type, plus texture (tree crowns, furrows) when zoomed in. */
  private drawTerrain(layer: TerrainLayer, cam: Camera): void {
    if (!layer.size) return;
    const { ctx } = this;
    const s = layer.cellSize;
    const b = cam.bounds();
    const i0 = Math.floor(b.minX / s), i1 = Math.floor(b.maxX / s);
    const j0 = Math.floor(b.minY / s), j1 = Math.floor(b.maxY / s);
    const visible: [number, number, string][] = [];
    if ((i1 - i0 + 1) * (j1 - j0 + 1) < layer.size) {
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const t = layer.cells.get(cellKey(i, j));
        if (t) visible.push([i, j, t]);
      }
    } else {
      for (const [k, t] of layer.cells) {
        const [i, j] = parseCellKey(k);
        if (i >= i0 && i <= i1 && j >= j0 && j <= j1) visible.push([i, j, t]);
      }
    }
    if (!visible.length) return;
    const pad = 0.5 / cam.zoom; // overlap neighbours so no hairline seams show between cells
    const detail = s * cam.zoom >= 10 && visible.length <= 40_000;
    for (const type of TERRAIN_TYPES) {
      const cells = visible.filter((c) => c[2] === type.id);
      if (!cells.length) continue;
      ctx.beginPath();
      for (const [i, j] of cells) ctx.rect(i * s - pad, j * s - pad, s + 2 * pad, s + 2 * pad);
      ctx.fillStyle = type.color;
      ctx.fill();
      if (!detail) continue;
      ctx.beginPath();
      if (type.id === 'trees') {
        for (const [i, j] of cells) {
          for (let n = 0; n < 3; n++) {
            const h = hash3(i, j, n);
            const r = s * (0.16 + 0.08 * ((h >> 8) & 15) / 15);
            const x = i * s + r + (s - 2 * r) * ((h & 255) / 255);
            const y = j * s + r + (s - 2 * r) * (((h >> 12) & 255) / 255);
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, Math.PI * 2);
          }
        }
        ctx.fillStyle = type.detail;
        ctx.fill();
      } else if (type.id === 'farmland') {
        for (const [i, j] of cells) for (let n = 1; n < 4; n++) (ctx.moveTo(i * s, j * s + (n * s) / 4), ctx.lineTo((i + 1) * s, j * s + (n * s) / 4));
        ctx.strokeStyle = type.detail;
        ctx.lineWidth = s / 14;
        ctx.stroke();
      } else {
        const r = s / 22;
        for (const [i, j] of cells) {
          for (let n = 0; n < 4; n++) {
            const h = hash3(i, j, n);
            const x = i * s + s * ((h & 255) / 256), y = j * s + s * (((h >> 8) & 255) / 256);
            ctx.rect(x - r, y - r, 2 * r, 2 * r);
          }
        }
        ctx.fillStyle = type.detail;
        ctx.fill();
      }
    }
  }

  /** A town: a faint tint with a solid border, thick enough to read at the default zoom. */
  private drawTown(t: Town, zoom: number, outline?: string): void {
    const { ctx } = this;
    ctx.beginPath();
    ctx.moveTo(t.points[0].x, t.points[0].y);
    for (const p of t.points.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.closePath();
    ctx.globalAlpha = 0.07;
    ctx.fillStyle = t.color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineJoin = 'round';
    if (outline) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = 7 / zoom;
      ctx.stroke();
    }
    ctx.strokeStyle = '#000000';
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 5 / zoom;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = t.color;
    ctx.lineWidth = 3 / zoom;
    ctx.stroke();
  }

  private drawTownNames(towns: Iterable<Town>, cam: Camera): void {
    const { ctx } = this;
    ctx.font = '700 13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const t of towns) {
      const c = cam.worldToScreen({ x: t.points.reduce((s, p) => s + p.x, 0) / t.points.length, y: t.points.reduce((s, p) => s + p.y, 0) / t.points.length });
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillText(t.name.toUpperCase(), c.x + 1, c.y + 1);
      ctx.fillStyle = t.color;
      ctx.fillText(t.name.toUpperCase(), c.x, c.y);
    }
  }

  /** A district: a light wash of its lot colour with a dashed border. */
  private drawDistrict(d: District, zoom: number, outline?: string): void {
    const { ctx } = this;
    const color = getLotType(d.zone).color;
    ctx.beginPath();
    ctx.moveTo(d.points[0].x, d.points[0].y);
    for (const p of d.points.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.closePath();
    ctx.globalAlpha = 0.13;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineJoin = 'round';
    if (outline) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = 5 / zoom;
      ctx.stroke();
    }
    ctx.setLineDash([8 / zoom, 5 / zoom]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5 / zoom;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Lot outlines along the roads, coloured by lot type; skipped when too small to see. */
  private drawLots(lots: Lot[], cam: Camera): void {
    if (!lots.length || 18 * cam.zoom < 3) return;
    const { ctx } = this;
    const b = cam.bounds();
    const byZone = new Map<string, Lot[]>();
    for (const l of lots) {
      const c = l.corners;
      if (Math.max(c[0].x, c[1].x, c[2].x, c[3].x) < b.minX || Math.min(c[0].x, c[1].x, c[2].x, c[3].x) > b.maxX) continue;
      if (Math.max(c[0].y, c[1].y, c[2].y, c[3].y) < b.minY || Math.min(c[0].y, c[1].y, c[2].y, c[3].y) > b.maxY) continue;
      const list = byZone.get(l.zone);
      if (list) list.push(l);
      else byZone.set(l.zone, [l]);
    }
    for (const [zone, list] of byZone) {
      ctx.beginPath();
      for (const { corners: c } of list) {
        ctx.moveTo(c[0].x, c[0].y);
        ctx.lineTo(c[1].x, c[1].y);
        ctx.lineTo(c[2].x, c[2].y);
        ctx.lineTo(c[3].x, c[3].y);
        ctx.closePath();
      }
      const color = getLotType(zone).color;
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 0.9;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(0.25, 1.2 / cam.zoom);
      ctx.lineJoin = 'miter';
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  /** Specialty sites are named in their middle once they're big enough on screen. */
  private drawSiteNames(lots: Lot[], cam: Camera): void {
    const { ctx } = this;
    ctx.save();
    ctx.font = '600 11px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const lot of lots) {
      const t = getLotType(lot.zone);
      if (t.kind !== 'site') continue;
      const c = lot.corners.map((p) => cam.worldToScreen(p));
      if (Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) < 70) continue;
      const x = (c[0].x + c[1].x + c[2].x + c[3].x) / 4, y = (c[0].y + c[1].y + c[2].y + c[3].y) / 4;
      if (x < -100 || y < -20 || x > this.canvas.clientWidth + 100 || y > this.canvas.clientHeight + 20) continue;
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(15,20,25,0.75)';
      ctx.strokeText(t.name, x, y);
      ctx.fillStyle = '#fff';
      ctx.fillText(t.name, x, y);
    }
    ctx.restore();
  }

  private drawLotPreview(lots: Lot[], zoom: number): void {
    const { ctx } = this;
    ctx.beginPath();
    for (const { corners: c } of lots) {
      ctx.moveTo(c[0].x, c[0].y);
      for (const p of c.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.closePath();
    }
    ctx.globalAlpha = 0.4;
    ctx.fillStyle = lots.length ? getLotType(lots[0].zone).color : COLORS.valid;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = COLORS.validLine;
    ctx.lineWidth = 1.5 / zoom;
    ctx.lineJoin = 'miter';
    ctx.stroke();
  }

  /** Frontage and depth written along one previewed lot, so its real size reads against the map. */
  private drawLotDimensions(cam: Camera, lot: Lot): void {
    const [fl, fr, br] = lot.corners.map((p) => cam.worldToScreen(p));
    if (Math.hypot(fr.x - fl.x, fr.y - fl.y) < 24) return; // too small to label
    const { ctx } = this;
    const t = getLotType(lot.zone);
    const put = (a: Vec2, b: Vec2, text: string) => {
      let ang = Math.atan2(b.y - a.y, b.x - a.x);
      if (ang > Math.PI / 2 || ang < -Math.PI / 2) ang += Math.PI; // keep text upright
      ctx.save();
      ctx.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
      ctx.rotate(ang);
      ctx.font = '600 11px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const w = ctx.measureText(text).width + 8;
      ctx.fillStyle = 'rgba(15,20,25,0.85)';
      ctx.beginPath();
      ctx.roundRect(-w / 2, -8, w, 16, 4);
      ctx.fill();
      ctx.fillStyle = '#e8eef2';
      ctx.fillText(text, 0, 0.5);
      ctx.restore();
    };
    put(fl, fr, `${t.frontage} m`);
    put(fr, br, `${t.depth} m`);
  }

  private drawPaintCursor(c: NonNullable<RenderState['paintCursor']>, zoom: number): void {
    const { ctx } = this;
    if (c.color) {
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = c.color;
      ctx.fillRect(c.x, c.y, c.size, c.size);
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = c.color ? COLORS.validLine : COLORS.invalidLine;
    ctx.lineWidth = 1.5 / zoom;
    ctx.strokeRect(c.x, c.y, c.size, c.size);
  }

  private drawGrid(cam: Camera, gridSize: number): void {
    const { ctx } = this;
    const b = cam.bounds();
    let step = gridSize;
    while (step * cam.zoom < 6) step *= 2;
    const major = gridSize * 8;
    const px = 1 / cam.zoom;
    const x0 = Math.floor(b.minX / step) * step;
    const y0 = Math.floor(b.minY / step) * step;
    const line = (color: string, width: number, path: () => void) => {
      ctx.beginPath();
      path();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    const isMajor = (v: number) => Math.abs(v / major - Math.round(v / major)) < 1e-6;
    line(COLORS.gridMinor, px, () => {
      for (let x = x0; x <= b.maxX; x += step) if (!isMajor(x)) (ctx.moveTo(x, b.minY), ctx.lineTo(x, b.maxY));
      for (let y = y0; y <= b.maxY; y += step) if (!isMajor(y)) (ctx.moveTo(b.minX, y), ctx.lineTo(b.maxX, y));
    });
    const mx0 = Math.floor(b.minX / major) * major;
    const my0 = Math.floor(b.minY / major) * major;
    line(COLORS.gridMajor, px, () => {
      for (let x = mx0; x <= b.maxX; x += major) (ctx.moveTo(x, b.minY), ctx.lineTo(x, b.maxY));
      for (let y = my0; y <= b.maxY; y += major) (ctx.moveTo(b.minX, y), ctx.lineTo(b.maxX, y));
    });
    line(COLORS.gridAxis, 1.5 * px, () => {
      ctx.moveTo(0, b.minY);
      ctx.lineTo(0, b.maxY);
      ctx.moveTo(b.minX, 0);
      ctx.lineTo(b.maxX, 0);
    });
  }

  private buildRoadDraws(net: RoadNetwork, hidden?: EdgeId): Map<EdgeId, RoadDraw> {
    const out = new Map<EdgeId, RoadDraw>();
    const junctionTrim = (nodeId: NodeId): number => {
      const edges = net.edgesAt(nodeId).filter((e) => e.id !== hidden);
      if (edges.length < 3) return 0;
      return Math.max(...edges.map((e) => net.widthOf(e))) / 2 + 0.8;
    };
    for (const e of net.edges.values()) {
      if (e.id === hidden) continue;
      const curve = net.curveOf(e);
      const trimStart = junctionTrim(e.start);
      const trimEnd = junctionTrim(e.end);
      out.set(e.id, {
        type: getRoadType(e.typeId),
        curve,
        center: sample(curve, segmentsFor(curve)),
        trimStart,
        trimEnd,
        stopStart: trimStart > 0,
        stopEnd: trimEnd > 0,
        bridge: !!e.bridge,
      });
    }
    return out;
  }

  /** Round fills at nodes joining two or more roads, so corners and intersections are solid. */
  private buildJoints(net: RoadNetwork, hidden?: EdgeId) {
    const joints: { pos: Vec2; radius: number; color: string }[] = [];
    for (const n of net.nodes.values()) {
      const edges = net.edgesAt(n.id).filter((e) => e.id !== hidden);
      if (edges.length < 2) continue;
      const widest = edges.reduce((a, b) => (net.widthOf(b) > net.widthOf(a) ? b : a)) as RoadEdge;
      const t = getRoadType(widest.typeId);
      joints.push({ pos: n.pos, radius: t.width / 2, color: t.color });
    }
    return joints;
  }

  private drawMarkings(d: RoadDraw, zoom: number): void {
    const { ctx } = this;
    const { type, curve } = d;
    const segs = segmentsFor(curve);
    const markVisible = MARK_W * zoom >= 0.22;
    if (markVisible) {
      for (const m of markingLayout(type)) {
        const offsets = m.style === 'center-double' ? [m.offset - 0.2, m.offset + 0.2] : [m.offset];
        for (const off of offsets) {
          const pts = trimPolyline(offsetSamples(curve, off, segs), d.trimStart, d.trimEnd);
          if (pts.length < 2) continue;
          const color = m.style.startsWith('center') ? COLORS.yellow : COLORS.white;
          const dash = m.style === 'lane-divider' ? [3, 6] : m.style === 'center-dashed' ? [3, 4] : [];
          ctx.setLineDash(dash);
          this.strokePolyline(pts, MARK_W, color);
        }
      }
      ctx.setLineDash([]);
      this.drawStopLines(d);
    }
    if (type.direction === 'one-way') this.drawArrows(d, zoom);
  }

  /** Stop lines across the lanes arriving at an intersection. */
  private drawStopLines(d: RoadDraw): void {
    const lanes = laneLayout(d.type);
    const half = d.type.laneWidth / 2;
    const at = (center: Vec2[], s: number, incomingDir: 1 | -1) => {
      const { point, tangent } = pointAlong(center, s);
      const n = perp(tangent);
      for (const lane of lanes) {
        if (lane.direction !== incomingDir) continue;
        const a = add(point, scale(n, lane.offset - half));
        const b = add(point, scale(n, lane.offset + half));
        this.strokePolyline([a, b], 0.4, COLORS.white);
      }
    };
    const len = polylineLength(d.center);
    if (d.stopEnd && len > d.trimEnd + 1) at(d.center, len - d.trimEnd, 1);
    if (d.stopStart && len > d.trimStart + 1) at(d.center, d.trimStart, -1);
  }

  /** Direction arrows along each lane of a one-way road. */
  private drawArrows(d: RoadDraw, zoom: number): void {
    const { type, curve } = d;
    const segs = segmentsFor(curve);
    const small = type.laneWidth * zoom < 7;
    // Zoomed out: one big arrow down the centreline instead of per-lane arrows.
    const rows = small ? [{ offset: 0, size: type.width * 0.9 }] : laneLayout(type).map((l) => ({ offset: l.offset, size: Math.min(4, type.laneWidth * 1.05) }));
    const spacing = small ? Math.max(40, 30 / zoom * 4) : 28;
    for (const row of rows) {
      const pts = trimPolyline(offsetSamples(curve, row.offset, segs), d.trimStart, d.trimEnd);
      const len = polylineLength(pts);
      if (len < row.size * 1.5) continue;
      const count = Math.max(1, Math.floor(len / spacing));
      const gap = len / count;
      for (let i = 0; i < count; i++) {
        const { point, tangent } = pointAlong(pts, gap * (i + 0.5));
        this.fillArrow(point, tangent, row.size);
      }
    }
  }

  private fillArrow(at: Vec2, dir: Vec2, size: number, color = COLORS.white): void {
    const { ctx } = this;
    const n = perp(dir);
    const p = (along: number, side: number) => add(at, add(scale(dir, along * size), scale(n, side * size)));
    const pts = [p(0.5, 0), p(0.05, 0.3), p(0.05, 0.09), p(-0.5, 0.09), p(-0.5, -0.09), p(0.05, -0.09), p(0.05, -0.3)];
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (const q of pts.slice(1)) ctx.lineTo(q.x, q.y);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  private drawPreview(p: PreviewRoad, zoom: number): void {
    const { ctx } = this;
    const type = getRoadType(p.typeId);
    const center = sample(p.curve, segmentsFor(p.curve));
    ctx.save();
    ctx.globalAlpha = 0.85;
    this.strokePolyline(center, type.width + 2 * CURB, COLORS.curb);
    this.strokePolyline(center, type.width, type.color);
    this.drawMarkings(
      { type, curve: p.curve, center, trimStart: 0, trimEnd: 0, stopStart: false, stopEnd: false, bridge: false },
      zoom,
    );
    ctx.globalAlpha = 1;
    this.strokePolyline(center, type.width + 2 * CURB, p.valid ? COLORS.valid : COLORS.invalid);
    const line = p.valid ? COLORS.validLine : COLORS.invalidLine;
    const edgeW = Math.max(0.25, 1.5 / zoom);
    for (const side of [-1, 1]) {
      this.strokePolyline(offsetSamples(p.curve, side * (type.width / 2 + CURB), segmentsFor(p.curve)), edgeW, line);
    }
    for (const j of p.junctions) {
      ctx.beginPath();
      ctx.arc(j.x, j.y, Math.max(1.2, 5 / zoom), 0, Math.PI * 2);
      ctx.lineWidth = Math.max(0.3, 2 / zoom);
      ctx.strokeStyle = COLORS.white;
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Street names along the longest pieces of each named road, without crowding. */
  private drawNames(net: RoadNetwork, cam: Camera, hidden?: EdgeId): void {
    if (cam.zoom < 0.6) return;
    const { ctx } = this;
    ctx.save();
    ctx.font = '600 11px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const byName = new Map<string, { a: Vec2; b: Vec2; len: number }[]>();
    for (const e of net.edges.values()) {
      if (!e.name || e.id === hidden) continue;
      const a = cam.worldToScreen(net.getNode(e.start).pos);
      const b = cam.worldToScreen(net.getNode(e.end).pos);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (!byName.has(e.name)) byName.set(e.name, []);
      byName.get(e.name)!.push({ a, b, len });
    }
    const placed: Vec2[] = [];
    for (const [name, segs] of byName) {
      const w = ctx.measureText(name).width + 16;
      const mine: Vec2[] = [];
      for (const s of segs.sort((x, y) => y.len - x.len)) {
        if (s.len < w) break;
        const m = { x: (s.a.x + s.b.x) / 2, y: (s.a.y + s.b.y) / 2 };
        if (m.x < -50 || m.y < -50 || m.x > cam.width + 50 || m.y > cam.height + 50) continue;
        if (mine.some((p) => Math.hypot(p.x - m.x, p.y - m.y) < 260)) continue;
        if (placed.some((p) => Math.hypot(p.x - m.x, p.y - m.y) < 40)) continue;
        let ang = Math.atan2(s.b.y - s.a.y, s.b.x - s.a.x);
        if (ang > Math.PI / 2) ang -= Math.PI;
        if (ang < -Math.PI / 2) ang += Math.PI;
        ctx.save();
        ctx.translate(m.x, m.y);
        ctx.rotate(ang);
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(20,24,28,0.85)';
        ctx.strokeText(name, 0, 0);
        ctx.fillStyle = '#f4f1e8';
        ctx.fillText(name, 0, 0);
        ctx.restore();
        mine.push(m);
        placed.push(m);
      }
    }
    ctx.restore();
  }

  private drawNodeHandle(cam: Camera, p: Vec2, active: boolean): void {
    const { ctx } = this;
    const s = cam.worldToScreen(p);
    ctx.beginPath();
    ctx.arc(s.x, s.y, active ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = active ? '#ffd35a' : 'rgba(255,255,255,0.9)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#1b1f24';
    ctx.stroke();
  }

  private drawGuide(cam: Camera, pts: Vec2[]): void {
    const { ctx } = this;
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.beginPath();
    pts.forEach((p, i) => {
      const s = cam.worldToScreen(p);
      if (i === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    });
    ctx.stroke();
    ctx.restore();
  }

  private drawHandle(cam: Camera, p: Vec2, active: boolean): void {
    const { ctx } = this;
    const s = cam.worldToScreen(p);
    ctx.beginPath();
    ctx.arc(s.x, s.y, active ? 8 : 6.5, 0, Math.PI * 2);
    ctx.fillStyle = active ? '#56c4ff' : '#ffffff';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#1b6fae';
    ctx.stroke();
  }

  private drawSnap(cam: Camera, snap: SnapResult): void {
    const { ctx } = this;
    const s = cam.worldToScreen(snap.point);
    ctx.save();
    ctx.lineWidth = 2;
    switch (snap.kind) {
      case 'node':
        ctx.strokeStyle = '#56e0ff';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 9, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#56e0ff';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
        ctx.fill();
        break;
      case 'edge':
        ctx.strokeStyle = '#ffd35a';
        ctx.beginPath();
        ctx.moveTo(s.x, s.y - 8);
        ctx.lineTo(s.x + 8, s.y);
        ctx.lineTo(s.x, s.y + 8);
        ctx.lineTo(s.x - 8, s.y);
        ctx.closePath();
        ctx.stroke();
        break;
      case 'grid':
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.beginPath();
        ctx.moveTo(s.x - 7, s.y);
        ctx.lineTo(s.x + 7, s.y);
        ctx.moveTo(s.x, s.y - 7);
        ctx.lineTo(s.x, s.y + 7);
        ctx.stroke();
        break;
      default:
        ctx.fillStyle = 'rgba(255,255,255,0.9)';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.restore();
  }

  private drawLabel(cam: Camera, label: NonNullable<RenderState['label']>): void {
    const { ctx } = this;
    const s = cam.worldToScreen(label.at);
    ctx.save();
    ctx.font = '12px system-ui, -apple-system, Segoe UI, sans-serif';
    const lineH = 16;
    const w = Math.max(...label.lines.map((l) => ctx.measureText(l).width)) + 16;
    const h = label.lines.length * lineH + 8;
    let x = s.x + 18;
    let y = s.y + 18;
    if (x + w > cam.width - 4) x = s.x - 18 - w;
    if (y + h > cam.height - 4) y = s.y - 18 - h;
    ctx.fillStyle = label.error ? 'rgba(90,20,20,0.92)' : 'rgba(15,20,25,0.88)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 6);
    ctx.fill();
    ctx.fillStyle = label.error ? '#ffd0d0' : '#e8eef2';
    label.lines.forEach((l, i) => ctx.fillText(l, x + 8, y + 4 + (i + 0.8) * lineH));
    ctx.restore();
  }

  private strokePolyline(pts: Vec2[], width: number, color: string): void {
    if (pts.length < 2) return;
    const { ctx } = this;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  private waterPath(f: { kind: WaterKind | 'district'; points: Vec2[] }): void {
    const { ctx } = this;
    ctx.beginPath();
    ctx.moveTo(f.points[0].x, f.points[0].y);
    for (let i = 1; i < f.points.length; i++) ctx.lineTo(f.points[i].x, f.points[i].y);
    if (f.kind !== 'waterway') ctx.closePath();
  }

  private drawWater(f: WaterFeature, zoom: number, outline?: string): void {
    const { ctx } = this;
    if (f.points.length < 2) return;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const width = f.width ?? DEFAULT_WATERWAY_WIDTH;
    if (outline) {
      this.waterPath(f);
      ctx.strokeStyle = outline;
      ctx.lineWidth = (f.kind === 'lake' ? 0 : width) + 6 / zoom + 2;
      ctx.stroke();
    }
    this.waterPath(f);
    if (f.kind === 'lake') {
      ctx.fillStyle = COLORS.water;
      ctx.fill();
      ctx.strokeStyle = COLORS.shore;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    } else {
      ctx.strokeStyle = COLORS.shore;
      ctx.lineWidth = width + 1.2;
      ctx.stroke();
      this.waterPath(f);
      ctx.strokeStyle = COLORS.water;
      ctx.lineWidth = width;
      ctx.stroke();
    }
  }

  private drawWaterDraft(d: NonNullable<RenderState['waterDraft']>, zoom: number): void {
    const { ctx } = this;
    if (d.points.length >= 2) {
      this.waterPath(d);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (d.kind === 'district') {
        ctx.globalAlpha = 0.3;
        ctx.fillStyle = d.valid ? (d.color ?? COLORS.validLine) : COLORS.invalid;
        ctx.fill();
        ctx.globalAlpha = 1;
      } else if (d.kind === 'lake') {
        ctx.fillStyle = d.valid ? 'rgba(58,120,168,0.55)' : COLORS.invalid;
        ctx.fill();
      } else {
        ctx.strokeStyle = d.valid ? 'rgba(58,120,168,0.7)' : COLORS.invalid;
        ctx.lineWidth = d.width;
        ctx.stroke();
      }
      this.waterPath(d);
      ctx.setLineDash([6 / zoom, 4 / zoom]);
      ctx.strokeStyle = d.valid ? COLORS.validLine : COLORS.invalidLine;
      ctx.lineWidth = 1.5 / zoom;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const p of d.points.slice(0, -1)) this.fillCircle(p, 3 / zoom, COLORS.validLine);
    if (d.closeAt) this.fillCircle(d.closeAt, 6 / zoom, 'rgba(86,196,255,0.5)');
  }

  private fillCircle(p: Vec2, r: number, color: string): void {
    const { ctx } = this;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
}

/** Small deterministic hash so terrain texture stays put as the view moves. */
function hash3(i: number, j: number, n: number): number {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(n + 1, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}
