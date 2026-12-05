/**
 * Editable lot and site sizes (the settings page's lot controls).
 *
 * The built-in lot types come from districts.ts; this module changes them in place: resize any
 * lot type, add custom sites, remove sites. Everything is a diff against the built-in defaults so
 * it serialises small and a reset is just "apply nothing".
 */
import { LOT_TYPES, LotType, SITE_TYPES, reindexLotTypes } from './districts';

export const MIN_LOT_DIM = 1;
export const MAX_LOT_DIM = 400;
const MAX_NAME = 60;

export interface LotSize {
  frontage: number;
  depth: number;
}
export interface CustomSite extends LotSize {
  id: string;
  name: string;
  color: string;
}
export interface LotConfig {
  /** Size overrides for built-in lot types and sites, by id. */
  sizes: Record<string, LotSize>;
  /** Sites the user added. */
  customSites: CustomSite[];
  /** Built-in sites the user removed. */
  removedSites: string[];
}

const clone = (t: LotType): LotType => ({ ...t });
const DEFAULT_LOTS = LOT_TYPES.map(clone);
const DEFAULT_SITES = SITE_TYPES.map(clone);
const builtinIds = new Set([...DEFAULT_LOTS, ...DEFAULT_SITES].map((t) => t.id));

const SITE_COLORS = ['#e17055', '#00b894', '#6c5ce7', '#fdcb6e', '#0984e3', '#e84393', '#55efc4', '#fab1a0'];

export const emptyLotConfig = (): LotConfig => ({ sizes: {}, customSites: [], removedSites: [] });

/** Returns an error message, or undefined when the size is acceptable. */
export function validateLotSize(frontage: number, depth: number): string | undefined {
  for (const [label, v] of [['Frontage', frontage], ['Depth', depth]] as const) {
    if (!Number.isFinite(v)) return `${label} must be a number`;
    if (v < MIN_LOT_DIM || v > MAX_LOT_DIM) return `${label} must be between ${MIN_LOT_DIM} and ${MAX_LOT_DIM} m`;
  }
  return undefined;
}

const find = (id: string): LotType | undefined => [...LOT_TYPES, ...SITE_TYPES].find((t) => t.id === id);
const round = (n: number) => Math.round(n * 100) / 100;

/** Resize a lot type or site. Returns an error message, or undefined on success. */
export function setLotSize(id: string, frontage: number, depth: number): string | undefined {
  const t = find(id);
  if (!t) return `Unknown lot type: ${id}`;
  const err = validateLotSize(frontage, depth);
  if (err) return err;
  t.frontage = round(frontage);
  t.depth = round(depth);
  delete t.placeholder; // a hand-set size is no longer an estimate
  reindexLotTypes();
  return undefined;
}

function uniqueSiteId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'site';
  let id = `custom-${slug}`;
  for (let n = 2; find(id) || builtinIds.has(id); n++) id = `custom-${slug}-${n}`;
  return id;
}

/** Add a site. Returns the new site's id, or an error message. */
export function addSite(input: { name: string; frontage: number; depth: number; color?: string }): { id: string } | { error: string } {
  const name = input.name.trim().slice(0, MAX_NAME);
  if (!name) return { error: 'A site needs a name' };
  if (SITE_TYPES.some((t) => t.name.toLowerCase() === name.toLowerCase())) return { error: `There is already a site called "${name}"` };
  const err = validateLotSize(input.frontage, input.depth);
  if (err) return { error: err };
  const id = uniqueSiteId(name);
  const color = input.color && /^#[0-9a-f]{6}$/i.test(input.color) ? input.color : SITE_COLORS[SITE_TYPES.length % SITE_COLORS.length];
  SITE_TYPES.push({ id, name, kind: 'site', frontage: round(input.frontage), depth: round(input.depth), color });
  reindexLotTypes();
  return { id };
}

/**
 * Remove a site type. `placed` is how many districts (placed sites) still use it: those would be
 * orphaned, so removal is refused until they are deleted. Returns an error message, or undefined.
 */
export function removeSite(id: string, placed = 0): string | undefined {
  const i = SITE_TYPES.findIndex((t) => t.id === id);
  if (i < 0) return `Unknown site: ${id}`;
  if (placed > 0) return `${SITE_TYPES[i].name} is placed ${placed} time${placed === 1 ? '' : 's'} on the map; delete those first`;
  SITE_TYPES.splice(i, 1);
  reindexLotTypes();
  return undefined;
}

/** Back to the built-in lot types and sites. */
export function resetLotConfig(): void {
  LOT_TYPES.splice(0, LOT_TYPES.length, ...DEFAULT_LOTS.map(clone));
  SITE_TYPES.splice(0, SITE_TYPES.length, ...DEFAULT_SITES.map(clone));
  reindexLotTypes();
}

/** What differs from the built-in defaults. */
export function getLotConfig(): LotConfig {
  const cfg = emptyLotConfig();
  const defaults = new Map([...DEFAULT_LOTS, ...DEFAULT_SITES].map((t) => [t.id, t]));
  for (const t of [...LOT_TYPES, ...SITE_TYPES]) {
    const d = defaults.get(t.id);
    if (!d) cfg.customSites.push({ id: t.id, name: t.name, frontage: t.frontage, depth: t.depth, color: t.color });
    else if (d.frontage !== t.frontage || d.depth !== t.depth) cfg.sizes[t.id] = { frontage: t.frontage, depth: t.depth };
  }
  cfg.removedSites = DEFAULT_SITES.filter((d) => !SITE_TYPES.some((t) => t.id === d.id)).map((d) => d.id);
  return cfg;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Replace the lot configuration from saved data. Anything malformed is skipped; never throws. */
export function applyLotConfig(raw: unknown): void {
  resetLotConfig();
  if (!isObj(raw)) return;
  if (Array.isArray(raw.removedSites)) {
    for (const id of raw.removedSites) if (typeof id === 'string' && builtinIds.has(id)) removeSite(id);
  }
  if (Array.isArray(raw.customSites)) {
    for (const s of raw.customSites) {
      if (!isObj(s) || typeof s.id !== 'string' || typeof s.name !== 'string') continue;
      if (!/^custom-[a-z0-9-]+$/.test(s.id) || find(s.id)) continue;
      const frontage = Number(s.frontage);
      const depth = Number(s.depth);
      if (validateLotSize(frontage, depth) || !s.name.trim()) continue;
      const color = typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : SITE_COLORS[0];
      SITE_TYPES.push({ id: s.id, name: s.name.trim().slice(0, MAX_NAME), kind: 'site', frontage: round(frontage), depth: round(depth), color });
    }
  }
  if (isObj(raw.sizes)) {
    for (const [id, v] of Object.entries(raw.sizes)) {
      if (isObj(v) && find(id)) setLotSize(id, Number(v.frontage), Number(v.depth));
    }
  }
  reindexLotTypes();
}
