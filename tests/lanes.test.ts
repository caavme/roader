import { describe, expect, it } from 'vitest';
import { ROAD_TYPES, getRoadType } from '../src/config/roadTypes';
import { laneLayout, markingLayout, validateRoadType } from '../src/model/lanes';

describe('road types', () => {
  it('every configured type is valid and has a unique id', () => {
    for (const t of ROAD_TYPES) expect(validateRoadType(t), t.id).toEqual([]);
    expect(new Set(ROAD_TYPES.map((t) => t.id)).size).toBe(ROAD_TYPES.length);
  });

  it('includes the required types', () => {
    expect(getRoadType('two-lane')).toMatchObject({ lanes: 2, direction: 'two-way' });
    expect(getRoadType('four-lane')).toMatchObject({ lanes: 4, direction: 'two-way' });
    expect(getRoadType('one-way')).toMatchObject({ direction: 'one-way' });
    expect(() => getRoadType('nope')).toThrow();
  });

  it('two-lane road has one lane each way, forward on the right', () => {
    expect(laneLayout(getRoadType('two-lane'))).toEqual([
      { offset: -1.75, direction: -1 },
      { offset: 1.75, direction: 1 },
    ]);
    expect(markingLayout(getRoadType('two-lane')).map((m) => m.style)).toEqual(['edge', 'center-dashed', 'edge']);
  });

  it('four-lane road has two lanes each way and a double centre line', () => {
    const t = getRoadType('four-lane');
    expect(laneLayout(t).map((l) => l.direction)).toEqual([-1, -1, 1, 1]);
    const m = markingLayout(t);
    expect(m.map((x) => x.style)).toEqual(['edge', 'lane-divider', 'center-double', 'lane-divider', 'edge']);
    expect(m[2].offset).toBe(0);
  });

  it('one-way road has all lanes forward and no centre line', () => {
    const t = getRoadType('one-way');
    expect(laneLayout(t).every((l) => l.direction === 1)).toBe(true);
    expect(markingLayout(t).some((m) => m.style.startsWith('center'))).toBe(false);
  });

  it('alley is a narrow, slow two-way road', () => {
    const t = getRoadType('alley');
    expect(t).toMatchObject({ lanes: 2, direction: 'two-way', width: 5, speedLimit: 20 });
    expect(t.width).toBeLessThan(getRoadType('rural').width);
    expect(markingLayout(t).map((m) => m.style)).toEqual(['edge', 'center-dashed', 'edge']);
  });

  it('flags inconsistent definitions', () => {
    expect(validateRoadType({ ...getRoadType('two-lane'), width: 5 })).toContain('width is narrower than its lanes');
  });
});
