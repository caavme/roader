/**
 * Road type definitions — the single source of truth for every road the editor can place.
 *
 * To add a new road type, append an entry to ROAD_TYPES. The toolbar, renderer, lane
 * markings, arrows and validation rules all derive from these fields; nothing else needs
 * to change.
 *
 * Units: metres for lengths, km/h for speed. Traffic drives on the right.
 */

export type RoadDirection = 'two-way' | 'one-way';

export interface RoadType {
  /** Stable identifier stored in the saved network. */
  id: string;
  /** Display name for the toolbar. */
  name: string;
  /** Total number of driving lanes. */
  lanes: number;
  /** 'one-way' roads carry all lanes from an edge's start node to its end node. */
  direction: RoadDirection;
  /** Width of a single driving lane (m). */
  laneWidth: number;
  /** Total paved width including shoulders (m). Must be >= lanes * laneWidth. */
  width: number;
  /** Posted speed limit (km/h). */
  speedLimit: number;
  /** Tightest curve radius allowed for this road (m). */
  minRadius: number;
  /** Centre-line style between opposing lanes (two-way roads only). */
  centerLine?: 'dashed' | 'double';
  /** Asphalt colour. */
  color: string;
}

export const ROAD_TYPES: readonly RoadType[] = [
  {
    id: 'two-lane',
    name: '2-Lane Road',
    lanes: 2,
    direction: 'two-way',
    laneWidth: 3.5,
    width: 10,
    speedLimit: 50,
    minRadius: 8,
    centerLine: 'dashed',
    color: '#4a4d55',
  },
  {
    id: 'four-lane',
    name: '4-Lane Road',
    lanes: 4,
    direction: 'two-way',
    laneWidth: 3.5,
    width: 17,
    speedLimit: 60,
    minRadius: 14,
    centerLine: 'double',
    color: '#45474e',
  },
  {
    // Narrower than the 2-lane road (3.25 m lanes, no wide shoulders) but faster, so it needs
    // gentler curves. Muted grey-brown asphalt.
    id: 'rural',
    name: 'Rural Road',
    lanes: 2,
    direction: 'two-way',
    laneWidth: 3.25,
    width: 8,
    speedLimit: 80,
    minRadius: 20,
    centerLine: 'dashed',
    color: '#575650',
  },
  {
    // Derived from the rural road (the narrowest existing type: 2 lanes, two-way, dashed centre
    // line), shrunk to service-lane scale: 2.5 m lanes, 5 m paved, slow, tight turns.
    id: 'alley',
    name: 'Alley',
    lanes: 2,
    direction: 'two-way',
    laneWidth: 2.5,
    width: 5,
    speedLimit: 20,
    minRadius: 5,
    centerLine: 'dashed',
    color: '#5a5852',
  },
  {
    id: 'one-way',
    name: 'One-Way Road',
    lanes: 2,
    direction: 'one-way',
    laneWidth: 3.5,
    width: 10,
    speedLimit: 50,
    minRadius: 8,
    color: '#4d4a55',
  },
  {
    id: 'highway',
    name: 'Highway (one-way)',
    lanes: 3,
    direction: 'one-way',
    laneWidth: 3.75,
    width: 16,
    speedLimit: 100,
    minRadius: 45,
    color: '#3f4148',
  },
];

export const DEFAULT_ROAD_TYPE_ID = 'two-lane';

const byId = new Map(ROAD_TYPES.map((t) => [t.id, t]));

export function getRoadType(id: string): RoadType {
  const t = byId.get(id);
  if (!t) throw new Error(`Unknown road type "${id}"`);
  return t;
}

export function hasRoadType(id: string): boolean {
  return byId.has(id);
}
