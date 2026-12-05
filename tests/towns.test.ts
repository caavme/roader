import { describe, expect, it } from 'vitest';
import { Editor } from '../src/editor/editor';
import { RoadNetwork } from '../src/model/network';
import { parsePlan, serializePlan } from '../src/model/planFile';
import { TOWN_COLORS, validateTown } from '../src/model/towns';
import { Vec2 } from '../src/model/vec';

const rect = (x0: number, y0: number, x1: number, y1: number): Vec2[] => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];

describe('towns', () => {
  it('validates outlines', () => {
    expect(validateTown(rect(0, 0, 100, 100))).toEqual([]);
    expect(validateTown(rect(0, 0, 100, 100).slice(0, 2))).not.toEqual([]);
    expect(validateTown(rect(0, 0, 5, 5))[0]).toMatch(/too small/);
    expect(validateTown([{ x: 0, y: 0 }, { x: 100, y: 100 }, { x: 100, y: 0 }, { x: 0, y: 100 }])[0]).toMatch(/crosses/);
  });

  it('adds towns with default names and rotating colours, and finds the town at a point', () => {
    const net = new RoadNetwork();
    const a = net.addTown(rect(0, 0, 100, 100));
    const b = net.addTown(rect(200, 0, 300, 100));
    expect([a.name, b.name]).toEqual(['Town 1', 'Town 2']);
    expect(a.color).toBe(TOWN_COLORS[0]);
    expect(b.color).toBe(TOWN_COLORS[1]);
    expect(net.townAt({ x: 50, y: 50 })?.id).toBe(a.id);
    expect(net.townAt({ x: 250, y: 50 })?.id).toBe(b.id);
    expect(net.townAt({ x: 150, y: 50 })).toBeUndefined();
    net.renameTown(a.id, 'Riverside');
    expect(net.towns.get(a.id)?.name).toBe('Riverside');
    net.removeTown(a.id);
    expect(net.townAt({ x: 50, y: 50 })).toBeUndefined();
  });

  it('round-trips through the plan file and skips damaged towns', () => {
    const net = new RoadNetwork();
    net.addTown(rect(0, 0, 100, 100), 'Alpha');
    net.addTown(rect(200, 0, 300, 100), 'Beta');
    const text = serializePlan(net, { gridSize: 8, parallelGap: 2 }, 'p');
    const back = parsePlan(text);
    expect([...back.network.towns.values()].map((t) => t.name)).toEqual(['Alpha', 'Beta']);
    expect(back.network.townAt({ x: 250, y: 50 })?.name).toBe('Beta');
    const raw = JSON.parse(text);
    raw.network.towns[1].points = [{ x: 0, y: 0 }];
    const damaged = parsePlan(JSON.stringify(raw));
    expect(damaged.network.towns.size).toBe(1);
    expect(damaged.warnings.some((w) => /town/.test(w))).toBe(true);
  });

  it('is drawn with the Town tool and undoable', () => {
    const ed = new Editor();
    ed.setTool('town');
    const click = (x: number, y: number) => { ed.pointerMove({ x, y }, { x, y }); ed.pointerDown({ x, y }, { x, y }); ed.pointerUp({ x, y }, { x, y }); };
    for (const p of rect(0, 0, 104, 104)) click(p.x, p.y);
    ed.finishWater();
    expect(ed.network.towns.size).toBe(1);
    expect(ed.renderState().showTowns).toBe(true);
    ed.undo();
    expect(ed.network.towns.size).toBe(0);
  });
});
