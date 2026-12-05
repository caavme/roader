/**
 * Terrain painted on the plan grid: trees, farm land, grass, sand.
 *
 * Terrain is a sparse layer of square cells (cell (i, j) covers x in [i*s, (i+1)*s), y in
 * [j*s, (j+1)*s), s = cellSize). Unpainted cells are bare ground. The cell size is fixed when the
 * first cell is painted (the editor uses its grid size), so changing the grid later never shifts
 * painted terrain. Roads and water are drawn over terrain and do not affect it.
 *
 * The layer lives on RoadNetwork, so undo/redo, saving and merging carry it like roads and water.
 */
import type { Vec2 } from './vec';

export interface TerrainType {
  id: string;
  name: string;
  /** Base fill. */
  color: string;
  /** Detail colour (tree crowns, furrows, speckle). */
  detail: string;
}

export const TERRAIN_TYPES: readonly TerrainType[] = [
  { id: 'trees', name: 'Trees', color: '#2f5a32', detail: '#3f7a3f' },
  { id: 'farmland', name: 'Farm land', color: '#8a7a45', detail: '#6f6236' },
  { id: 'grass', name: 'Grass', color: '#4f7a3f', detail: '#5d8a4a' },
  { id: 'sand', name: 'Sand', color: '#c9b47e', detail: '#b8a26a' },
];
export const DEFAULT_TERRAIN_ID = 'trees';
/** Painting with this id clears cells back to bare ground. */
export const ERASE_TERRAIN_ID = 'erase';
/** A bucket fill never changes more cells than this (an unpainted area is unbounded). */
export const MAX_FILL_CELLS = 250_000;
/** Bare-ground fills are kept within the plan's extent plus this many cells. */
export const FILL_MARGIN_CELLS = 8;

const byId = new Map(TERRAIN_TYPES.map((t) => [t.id, t]));
export const hasTerrainType = (id: string) => byId.has(id);
export function getTerrainType(id: string): TerrainType {
  const t = byId.get(id);
  if (!t) throw new Error(`Unknown terrain type: ${id}`);
  return t;
}

export type CellKey = string;
export const cellKey = (i: number, j: number): CellKey => `${i},${j}`;
export function parseCellKey(k: CellKey): [number, number] {
  const c = k.indexOf(',');
  return [Number(k.slice(0, c)), Number(k.slice(c + 1))];
}

/** Saved form: runs of equal terrain along each row: [row j, first column i, length, type id]. */
export interface TerrainJSON {
  cellSize: number;
  runs: [number, number, number, string][];
}

export interface CellBox {
  minI: number;
  minJ: number;
  maxI: number;
  maxJ: number;
}

export class TerrainLayer {
  cellSize = 0;
  readonly cells = new Map<CellKey, string>();

  get size(): number {
    return this.cells.size;
  }

  /** Fix the cell size if nothing is painted yet; returns the size in use. */
  ensureCellSize(size: number): number {
    if (this.cells.size === 0 && size > 0) this.cellSize = size;
    return this.cellSize;
  }

  cellAt(p: Vec2): [number, number] {
    return [Math.floor(p.x / this.cellSize), Math.floor(p.y / this.cellSize)];
  }

  get(i: number, j: number): string | undefined {
    return this.cells.get(cellKey(i, j));
  }

  /** Set one cell (`undefined` or ERASE clears it). Returns true if it changed. */
  set(i: number, j: number, typeId: string | undefined): boolean {
    const k = cellKey(i, j);
    const before = this.cells.get(k);
    if (typeId === undefined || typeId === ERASE_TERRAIN_ID) {
      if (before === undefined) return false;
      this.cells.delete(k);
      return true;
    }
    if (before === typeId) return false;
    this.cells.set(k, typeId);
    return true;
  }

  /** Bounding box of painted cells. */
  bounds(): CellBox | undefined {
    if (!this.cells.size) return undefined;
    let minI = Infinity, minJ = Infinity, maxI = -Infinity, maxJ = -Infinity;
    for (const k of this.cells.keys()) {
      const [i, j] = parseCellKey(k);
      if (i < minI) minI = i;
      if (i > maxI) maxI = i;
      if (j < minJ) minJ = j;
      if (j > maxJ) maxJ = j;
    }
    return { minI, minJ, maxI, maxJ };
  }

  toJSON(): TerrainJSON {
    const rows = new Map<number, [number, string][]>();
    for (const [k, t] of this.cells) {
      const [i, j] = parseCellKey(k);
      let r = rows.get(j);
      if (!r) rows.set(j, (r = []));
      r.push([i, t]);
    }
    const runs: TerrainJSON['runs'] = [];
    for (const j of [...rows.keys()].sort((a, b) => a - b)) {
      const r = rows.get(j)!.sort((a, b) => a[0] - b[0]);
      let start = r[0][0], len = 1, type = r[0][1];
      for (let n = 1; n < r.length; n++) {
        const [i, t] = r[n];
        if (i === start + len && t === type) len++;
        else {
          runs.push([j, start, len, type]);
          start = i;
          len = 1;
          type = t;
        }
      }
      runs.push([j, start, len, type]);
    }
    return { cellSize: this.cellSize, runs };
  }

  static fromJSON(json: TerrainJSON): TerrainLayer {
    const layer = new TerrainLayer();
    layer.cellSize = json.cellSize;
    for (const [j, i0, len, t] of json.runs) for (let n = 0; n < len; n++) layer.cells.set(cellKey(i0 + n, j), t);
    return layer;
  }
}

/**
 * Cells crossed by the segment a→b, in order (grid traversal, Amanatides & Woo): exactly the
 * cells the stroke passes through, with no gaps however fast the pointer moved.
 */
export function cellsAlong(a: Vec2, b: Vec2, cellSize: number): [number, number][] {
  const s = cellSize;
  let i = Math.floor(a.x / s), j = Math.floor(a.y / s);
  const iEnd = Math.floor(b.x / s), jEnd = Math.floor(b.y / s);
  const out: [number, number][] = [[i, j]];
  const dx = b.x - a.x, dy = b.y - a.y;
  const stepI = Math.sign(dx), stepJ = Math.sign(dy);
  const tDeltaX = stepI ? Math.abs(s / dx) : Infinity;
  const tDeltaY = stepJ ? Math.abs(s / dy) : Infinity;
  let tMaxX = stepI ? ((stepI > 0 ? (i + 1) * s : i * s) - a.x) / dx : Infinity;
  let tMaxY = stepJ ? ((stepJ > 0 ? (j + 1) * s : j * s) - a.y) / dy : Infinity;
  const limit = Math.abs(iEnd - i) + Math.abs(jEnd - j);
  for (let n = 0; n < limit; n++) {
    if (tMaxX < tMaxY) {
      i += stepI;
      tMaxX += tDeltaX;
    } else {
      j += stepJ;
      tMaxY += tDeltaY;
    }
    out.push([i, j]);
  }
  return out;
}

export interface FillResult {
  /** Cells that changed. */
  changed: number;
  error?: string;
}

/**
 * Bucket fill: every cell 4-connected to (i, j) with the same terrain as it gets `typeId`.
 * Bare ground is a terrain too; because it extends forever, a bare-ground fill stays inside
 * `limit` (the plan's extent). Nothing changes if the fill would exceed MAX_FILL_CELLS.
 */
export function floodFill(layer: TerrainLayer, i: number, j: number, typeId: string, limit: CellBox): FillResult {
  const target = layer.get(i, j);
  const next = typeId === ERASE_TERRAIN_ID ? undefined : typeId;
  if (target === next) return { changed: 0 };
  const inside = (ci: number, cj: number) => ci >= limit.minI && ci <= limit.maxI && cj >= limit.minJ && cj <= limit.maxJ;
  if (target === undefined && !inside(i, j)) return { changed: 0, error: 'Click inside the plan area to fill bare ground' };
  const region: [number, number][] = [];
  const seen = new Set<CellKey>([cellKey(i, j)]);
  const stack: [number, number][] = [[i, j]];
  while (stack.length) {
    const [ci, cj] = stack.pop()!;
    region.push([ci, cj]);
    if (region.length > MAX_FILL_CELLS) return { changed: 0, error: `That area is too large to fill (over ${MAX_FILL_CELLS.toLocaleString()} cells)` };
    for (const [ni, nj] of [[ci + 1, cj], [ci - 1, cj], [ci, cj + 1], [ci, cj - 1]] as const) {
      const k = cellKey(ni, nj);
      if (seen.has(k) || layer.cells.get(k) !== target) continue;
      if (target === undefined && !inside(ni, nj)) continue;
      seen.add(k);
      stack.push([ni, nj]);
    }
  }
  for (const [ci, cj] of region) layer.set(ci, cj, next);
  return { changed: region.length };
}
