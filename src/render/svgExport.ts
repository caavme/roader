/**
 * Vector export of the plan. Browsers with canvas fingerprinting protection (Firefox-based ones
 * such as Zen, LibreWolf, Mullvad) return empty pixels for canvas reads, so a PNG cannot be made
 * there. An SVG is built from the model alone and needs no canvas access at all.
 * Drawn: terrain (flat colour), water, kerbs, asphalt, junction fills, centre lines and bridges (lane arrows and
 * stop lines are left out).
 */
import { getRoadType } from '../config/roadTypes';
import type { Quad } from '../model/curve';
import { getLotType, type Lot } from '../model/districts';
import type { RoadNetwork } from '../model/network';
import { DEFAULT_WATERWAY_WIDTH } from '../model/water';
import { getTerrainType } from '../model/terrain';

export interface SvgBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const BG = '#26332b';
const CURB_COLOR = '#9aa0a6';
const CURB = 0.6;
const WATER = '#3a78a8';
const SHORE = '#2b5d84';
const YELLOW = '#f2c230';
const SVG_MAX_SIDE = 2048; // width/height attributes; the viewBox keeps it scalable

export interface SvgOptions {
  /** Also draw the town territories on top of the plan. Off by default. */
  towns?: boolean;
  /** Also draw the district areas (independent of lots). Off by default. */
  districts?: boolean;
  /** Lots to draw (they are derived, so the caller supplies them; independent of districts). None by default. */
  lots?: readonly Lot[];
}

const n = (v: number) => String(Math.round(v * 100) / 100);
const quadPath = (q: Quad) => `M${n(q.p0.x)} ${n(q.p0.y)}Q${n(q.p1.x)} ${n(q.p1.y)} ${n(q.p2.x)} ${n(q.p2.y)}`;

export function planToSvg(net: RoadNetwork, b: SvgBounds, margin = 16, opts: SvgOptions = {}): string {
  const x = b.minX - margin;
  const y = b.minY - margin;
  const w = b.maxX - b.minX + 2 * margin;
  const h = b.maxY - b.minY + 2 * margin;
  const k = Math.min(1, SVG_MAX_SIDE / Math.max(w, h));
  let out: string[] = [];
  const terrainOut: string[] = [];
  const waterOut: string[] = [];
  const roadOut: string[] = [];
  const stroke = (d: string, width: number, color: string, extra = '') =>
    out.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${n(width)}"${extra}/>`);

  const head: string[] = [];
  head.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(x)} ${n(y)} ${n(w)} ${n(h)}" width="${Math.round(w * k)}" height="${Math.round(h * k)}">`);
  head.push(`<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="${BG}"/>`);
  out = terrainOut;
  const s = net.terrain.cellSize;
  for (const [j, i0, len, t] of net.terrain.size ? net.terrain.toJSON().runs : []) {
    out.push(`<rect x="${n(i0 * s)}" y="${n(j * s)}" width="${n(len * s)}" height="${n(s)}" fill="${getTerrainType(t).color}" shape-rendering="crispEdges"/>`);
  }
  out = waterOut;

  for (const f of net.water.values()) {
    if (f.points.length < 2) continue;
    const d = `M${f.points.map((p) => `${n(p.x)} ${n(p.y)}`).join('L')}${f.kind === 'lake' ? 'Z' : ''}`;
    if (f.kind === 'lake') out.push(`<path d="${d}" fill="${WATER}" stroke="${SHORE}" stroke-width="1.2"/>`);
    else {
      const width = f.width ?? DEFAULT_WATERWAY_WIDTH;
      stroke(d, width + 1.2, SHORE);
      stroke(d, width, WATER);
    }
  }

  out = roadOut;
  const edges = [...net.edges.values()];
  const flat = edges.filter((e) => !e.bridge);
  const bridges = edges.filter((e) => e.bridge);
  for (const e of flat) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width + 2 * CURB, CURB_COLOR);
  const joints = [...net.nodes.values()].filter((nd) => net.edgesAt(nd.id).length >= 2);
  const widest = (id: string) => net.edgesAt(id).map((e) => getRoadType(e.typeId)).reduce((a, c) => (c.width > a.width ? c : a));
  for (const nd of joints) out.push(`<circle cx="${n(nd.pos.x)}" cy="${n(nd.pos.y)}" r="${n(widest(nd.id).width / 2 + CURB)}" fill="${CURB_COLOR}"/>`);
  for (const e of flat) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width, getRoadType(e.typeId).color);
  for (const nd of joints) {
    const t = widest(nd.id);
    out.push(`<circle cx="${n(nd.pos.x)}" cy="${n(nd.pos.y)}" r="${n(t.width / 2)}" fill="${t.color}"/>`);
  }
  const centreLines = (list: typeof edges) => {
    for (const e of list) {
      const t = getRoadType(e.typeId);
      if (!t.centerLine) continue;
      const d = quadPath(net.curveOf(e));
      if (t.centerLine === 'dashed') stroke(d, 0.15, '#f2f2ee', ' stroke-dasharray="3 6"');
      else {
        stroke(d, 0.5, YELLOW);
        stroke(d, 0.15, t.color);
      }
    }
  };
  centreLines(flat);
  for (const e of bridges) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width + 2 * CURB + 5, 'rgba(0,0,0,0.3)');
  for (const e of bridges) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width + 2 * CURB + 1.4, '#e4e4de');
  for (const e of bridges) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width + 0.6, CURB_COLOR);
  for (const e of bridges) stroke(quadPath(net.curveOf(e)), getRoadType(e.typeId).width, getRoadType(e.typeId).color);
  centreLines(bridges);
  const shown: string[] = [];
  const outline = (pts: { x: number; y: number }[]) => `M${pts.map((p) => `${n(p.x)} ${n(p.y)}`).join('L')}Z`;
  if (opts.districts)
    for (const d of net.districts.values()) {
      const c = getLotType(d.zone).color;
      shown.push(`<path d="${outline(d.points)}" fill="${c}" fill-opacity="0.2" stroke="${c}" stroke-width="0.6"/>`);
    }
  for (const l of opts.lots ?? []) {
    const c = getLotType(l.zone).color;
    shown.push(`<path d="${outline(l.corners)}" fill="${c}" fill-opacity="0.55" stroke="${c}" stroke-width="0.3"/>`);
  }
  if (opts.towns) for (const t of net.towns.values()) shown.push(`<path d="${outline(t.points)}" fill="${t.color}" fill-opacity="0.12" stroke="${t.color}" stroke-width="1.5"/>`);
  return [...head, ...terrainOut, '<g stroke-linejoin="round" stroke-linecap="round">', ...waterOut, '</g><g stroke-linejoin="round" stroke-linecap="butt">', ...roadOut, ...(shown.length ? ['</g>', ...shown, '</svg>'] : ['</g></svg>'])].join('\n');
}
