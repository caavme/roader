/**
 * Lane layout derived from a RoadType. Offsets are measured from the road centreline,
 * positive to the right of the edge direction (start node -> end node). Traffic drives
 * on the right, so on two-way roads the forward lanes sit on the positive side.
 */
import type { RoadType } from '../config/roadTypes';

export interface Lane {
  /** Lateral offset of the lane centre (m). */
  offset: number;
  /** +1 travels start -> end, -1 travels end -> start. */
  direction: 1 | -1;
}

export type MarkingStyle = 'edge' | 'lane-divider' | 'center-dashed' | 'center-double';

export interface Marking {
  offset: number;
  style: MarkingStyle;
}

export function laneLayout(type: RoadType): Lane[] {
  const drivable = type.lanes * type.laneWidth;
  const backward = type.direction === 'one-way' ? 0 : Math.floor(type.lanes / 2);
  const lanes: Lane[] = [];
  for (let k = 0; k < type.lanes; k++) {
    lanes.push({
      offset: -drivable / 2 + (k + 0.5) * type.laneWidth,
      direction: k < backward ? -1 : 1,
    });
  }
  return lanes;
}

export function markingLayout(type: RoadType): Marking[] {
  const lanes = laneLayout(type);
  const half = (type.lanes * type.laneWidth) / 2;
  const marks: Marking[] = [{ offset: -half, style: 'edge' }];
  for (let k = 0; k < lanes.length - 1; k++) {
    const offset = -half + (k + 1) * type.laneWidth;
    if (lanes[k].direction !== lanes[k + 1].direction) {
      const center = type.centerLine ?? (type.lanes > 2 ? 'double' : 'dashed');
      marks.push({ offset, style: center === 'double' ? 'center-double' : 'center-dashed' });
    } else {
      marks.push({ offset, style: 'lane-divider' });
    }
  }
  marks.push({ offset: half, style: 'edge' });
  return marks;
}

/** Sanity checks for a road type definition; returns a list of problems (empty if valid). */
export function validateRoadType(type: RoadType): string[] {
  const problems: string[] = [];
  if (!type.id) problems.push('missing id');
  if (!Number.isInteger(type.lanes) || type.lanes < 1) problems.push('lanes must be a positive integer');
  if (type.laneWidth <= 0) problems.push('laneWidth must be positive');
  if (type.width < type.lanes * type.laneWidth) problems.push('width is narrower than its lanes');
  if (type.speedLimit <= 0) problems.push('speedLimit must be positive');
  if (type.minRadius < 0) problems.push('minRadius must be non-negative');
  if (type.direction === 'two-way' && type.lanes < 2) problems.push('two-way roads need at least 2 lanes');
  return problems;
}
