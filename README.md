# Roader — road network editor

A browser-based editor for laying out road networks on a snapping grid, with city-builder
style placement: straight and curved segments, click-to-chain, automatic junctions where
roads meet or cross, and lane markings drawn to scale.

## Stack

The repository was empty, so this project uses **TypeScript + HTML canvas (2D)**, bundled
with **Vite**, with unit tests in **Vitest**. It has no runtime dependencies.

## Running it

Requires Node 18+.

```bash
npm install
```

```bash
npm run dev
```

Open the URL Vite prints (default http://localhost:5173).

Other scripts:

| Command             | What it does                              |
| ------------------- | ----------------------------------------- |
| `npm test`          | Run the model unit tests once             |
| `npm run test:watch`| Re-run the tests on change                |
| `npm run typecheck` | Type-check everything (`tsc --noEmit`)    |
| `npm run build`     | Type-check and build a static site to `dist/` |

## Using the editor

### Tools

| Key | Tool         | How it works |
| --- | ------------ | ------------ |
| `1` | **Select**   | Click a road to select it. Drag its round handle to bend it (drag the handle back to the middle to straighten). |
| `2` | **Straight** | Click a start point, then click again to place. Each placed segment's end becomes the next segment's start (chaining). |
| `3` | **Curve**    | Click a start point, then either **click** the end point and move the mouse to bend the curve (click again to place), or **press on the end point and drag** to set the curvature and release to place. Chaining works the same as straight roads. |
| `4` | **Bulldoze** | Click a road, lake or waterway to delete it. |
| `5` | **Cul-de-sac** | Click where the dead-end road starts (on a road to join it), then click the turnaround's centre. Places a straight road of the selected two-way type ending in a round turnaround: a ring of 6 curved road segments around a central island. The ring's centreline radius is the largest of 14 m, 1.3 × the road width and 1.25 × the type's minimum curve radius (14 m for a 2-lane road, 22 m for 4-lane, 25 m for rural). It's checked like any road (clearance, junctions, curve radius) and is one undo step. Ring segments are ordinary roads flagged `turnaround`. |
| `8` | **Bridge** | Click one abutment, then the other. Places a single road of the selected type (any road type) raised over whatever lies between: water, or other roads. A bridge must cross water or at least one road, both ends must be on land and clear of the road they cross, and the usual road rules apply (length, curve radius). The roads it crosses get **no junction** (the crossing is grade-separated, so they stay unconnected there), roads drawn later cross it the same way, and snapping never lands mid-span. Drawn on top with railings and a shadow. A bridge is a normal road flagged `bridge` (see `src/model/bridge.ts`), so it saves, undoes and merges like one. |
| `6` | **Lake** | Click to outline an area point by point (snaps to the grid when snapping is on). Click the first point, double-click or press **Enter** to close it. A lake must have 3+ points, at least 16 m² and an outline that doesn't cross itself. |
| `7` | **Waterway** | Click to draw a river, stream or canal as a line. Double-click or press **Enter** to finish. It uses the **Waterway width** setting (default 8 m, 1–200 m) and must be at least 4 m long. |

While drawing water, **Backspace** removes the last point and **Esc** cancels. Lakes and waterways
are drawn under the roads, so a plain road may still cross them (no check); use the **Bridge** tool for an explicit, raised crossing. With
**Select**, click one to select it and press **Del** to delete it. Water is saved in the plan file
and autosave with the roads and is part of undo. **Merge…** adds water that only the other copy has.

| Key | Tool | What it does |
| --- | --- | --- |
| `D` | **District** | Click to outline an area point by point and close it like a lake (first point, double-click or **Enter**). It gets the lot type picked under **Districts**. Minimum 100 m², no crossed outline. |
| `K` | **Lots** | Point at one side of a road: the lots that side would get are previewed (with the first lot's frontage and depth written on it, and a "26 m frontage × 32 m deep · 6 lots" label). Click to add them. One click lines that side of the street **from junction to junction**: the run carries on through plain bends (nodes joining just two roads) and stops at junctions and dead ends. Uses the lot type picked under **Districts**. |
| `9` | **Brush** | Click or drag to paint the selected terrain onto grid cells. Only the cells the stroke passes through are painted (no gaps, however fast you drag). One stroke is one undo step; **Esc** while dragging undoes it. |
| `0` | **Bucket** | Click to fill the 4-connected region of cells with the same terrain as the clicked cell (diagonal neighbours don't count). Bare ground counts as a terrain; because it is unbounded, a bare-ground fill stays within the plan's extent (roads, water and painted terrain, plus 8 cells). A fill that would change more than 250,000 cells is refused. Roads and water don't stop a fill. |

**Terrain** (sidebar): Trees, Farm land, Grass, Sand, or Erase (back to bare ground). The Brush and
Bucket share the selected terrain. Terrain cells are the grid squares; the cell size is set to the
grid size when the first cell is painted and stays fixed, so changing the grid later doesn't move
painted terrain. Terrain draws under water and roads, is saved (run-length encoded) in the plan file
and autosave, is part of undo, and exports to PNG/SVG. **Merge…** adds cells only the other copy
painted; cells painted in both keep this map's terrain. See `src/model/terrain.ts`.

### Districts and lots

A district is an outlined area with a lot type. Lots are laid out along the roads inside it:

| Lot type | Frontage × depth |
| --- | --- |
| Residential (houses) | 18 × 33 m |
| Rural | 64 × 64 m |
| Business | 26 × 32 m |
| Apartments | 32 × 40 m |

Along each side of every road, lots are placed edge to edge (centred on the road's usable length),
their fronts 1.5 m back from the road edge and clear of junctions. A lot takes the type of the
district its centre is in and must lie entirely inside that district. Lots that would overlap a
road, water or an earlier lot are dropped; longer roads are laid out first, so main streets get
regular lots and corners resolve cleanly. Highways and bridges get no lots. Lots aren't stored:
they're recalculated whenever roads, water or districts change (about 0.3 s for an 11 km map with
37,000 lots), so they always follow the roads.

Map units are metres (road widths, grid and lot sizes all use them), so lot outlines are to scale
with the roads. To see how big a lot type is before drawing a district, use the **Lots** tool (`K`):
it previews and dimensions the lots along any road side, and while drawing a district the size label
also shows the lot size. A Lots-tool click adds a narrow district along that side of each road in
the run, just deep enough for the lots (from the lot fronts to the lot depth, between the
junctions), so its lots behave like any other district's: select it to rezone or delete it, and it
saves, undoes and merges the same way. Re-picking a side that already has those lots adds nothing;
picking it with another lot type replaces them.

#### Specialty sites

The **Sites** sidebar section places one specialty building's lot at a time, sized to its lot in
the game. Pick a site (this switches to the **Lots** tool), point at one side of a road and click:
the site is centred on the pointer along the road (slid in to stay clear of junctions) with its
front on the lot line like any lot. It's stored as a district exactly one site wide, so it selects,
deletes, saves, undoes and merges like other districts.

| Site | Frontage × depth | Site | Frontage × depth |
| --- | --- | --- | --- |
| Headend | 131 × 51 m | Town hall | 40 × 35 m |
| Cable yard | 46 × 32 m | Mall | 60 × 50 m |
| Warehouse (Central Cable Supply) | 150 × 69 m | School | 70 × 70 m |
| Power company | 84 × 56 m | Church | 30 × 35 m |
| Office tower | 123 × 61 m | Park | 60 × 60 m |
| Bank | 60 × 50 m (estimate) | Fire station | 30 × 30 m |
| Luxury apartments (Ashford) | 46 × 47 m | Hospital | 50 × 45 m |

Sites are laid out before zone lots: lots already on that stretch of road give way and fill in
around the site, but a site won't go over a road, water or another site. A site needs its full
frontage on a single road between junctions (it doesn't wrap round bends between separate roads).
Drawing a district with a site type also works: each road side it fronts gets as many sites as fit,
centred in the stretch it covers.

**Where the sizes come from.** The game's extractor (`Sim/extract/Extract.cpp` in the game repo) is
the source of truth for these and for the residential, business and apartment lot sizes.
`npm run sync-footprints` reads it (default `../thecableguy-v2/Sim/extract/Extract.cpp`; pass a path
or set `TCG_EXTRACT`) and rewrites `src/config/footprints.generated.ts`; don't edit that file by
hand. `tests/footprints.test.ts` fails if the generated file and Extract.cpp disagree (it skips that
check when Extract.cpp isn't there). Extract.cpp marks the bank's size as a placeholder, and the
app shows it as an estimate. Rural lots stay roader's 64 × 64 m rather than the extractor's
standard 36 × 50 m.

**Show districts** (sidebar, on by default) hides or shows the district areas; hidden districts can't be picked, and their lots are still controlled by **Show lot outlines**. Both are remembered in the autosaved settings.

Lot outlines are drawn along the roads in the lot type's colour (**Show lot outlines**, `L`), and
the sidebar shows the district and lot counts. With **Select**, click a district to select it, then
**drag** it to move it (it keeps its shape and follows the cursor; with snapping on its first corner lands on the grid; **Esc** mid-drag puts it back; one undo step), pick a lot type to rezone it or press **Del** to delete it; **Bulldoze** also removes districts.
Districts are saved in the plan file and autosave, are part of undo, and **Merge…** adds districts
only the other copy has. See `src/model/districts.ts`.

- **Esc** or **right-click** steps out of the current placement (first the bend, then the chain).
- **Right- or middle-drag** (or Space + drag) pans; the **mouse wheel** zooms around the cursor.
- **Ctrl+Z / Ctrl+Y** (or Ctrl+Shift+Z) undo and redo.

### Road types

Pick a type in the sidebar (or press `T` to cycle) before placing. With the Select tool and a
road selected, picking a type (or using the *Type* dropdown in the *Selected road* panel)
changes that road's type. The panel also shows length, shape, lanes, width and speed limit,
and has **Flip direction** (`F`, one-way roads), **Straighten**, and **Delete** (`Del`).

Built-in types: 2-lane two-way, a narrower, faster **rural** road (8 m, 80 km/h, min radius 20 m), a 5 m, 20 km/h **alley** (derived from rural; OSM `highway=service` + `service=alley`),
4-lane two-way, one-way (2 lanes), and a 3-lane one-way highway.

**Replacing a road:** select it and pick another type (or press the type card while a road is
selected). The road keeps its nodes, junctions and shape; the swap is checked against the new
type's rules (min curve radius, clearance from neighbours) and refused with a message if it
would break them. It is one undo step.

### Grid and snapping

- **Grid size** (metres) sets both the visible grid and the snapping step. It defaults to 8 m.
- **Snap to grid** (`G`) turns grid snapping on or off for endpoints and curve control points.
- **Show grid** (`H`) hides or shows the grid.

Endpoints snap in this order:

1. **Existing nodes** (road ends and intersections). The pick radius grows with the width of the roads at that node.
2. **Existing roads.** Starting or ending on the middle of a road splits it into a T-junction. If the road passes through a grid point near the cursor, the split uses that grid point.
3. **The grid** (when snapping is on).
4. **The raw cursor position.**

The cursor marker shows which snap applies: a ring for a node, a diamond for a road, a cross
for the grid, or a dot for a free point.

### One-way pairs

Placing a **one-way road or highway** also places a parallel road of the same type running the
opposite way (a dual carriageway). The twin sits on the left of your direction of travel, so
traffic keeps to the right on both roads, with the **Parallel gap** (default 2 m, minimum 0) of clear space between the paved
edges. It follows curves, and when you chain segments the twins join, with a mitred corner on
straight turns. If the twin can't be placed the preview turns red ("Parallel road: ..."). Changing the **Parallel gap** box moves every existing parallel road to the new offset (one undo step), and is refused, with the box turning red, if the value is below 0 or the moved roads would hit another road. **Add parallel road** in the *Selected road* panel adds one beside any existing road using the same gap. Turn
this off with **Place parallel pair for one-ways**; two-way roads are never paired.

**Add outer roads to highways** (off by default) also places a 2-Lane Road along each side of a
highway, running the same way and the same length, outside the opposite carriageway when the pair
is on. The clear space between the highway's edge and the outer road's edge is `OUTER_ROAD_GAP`
(10 m) in `src/model/placement.ts`. Outer roads are ordinary roads: they get
junctions with roads they cross, an end that lands on an existing road or node joins it, and when
you chain highway segments they join the previous outer roads (mitred at straight corners).
Otherwise they end free. If an outer road can't be placed the preview turns red ("Outer road: ...").

### Live preview and placement rules

While you place a road, a preview shows its true width and markings. It is tinted **blue**
when the placement is valid and **red** when it isn't, and a label gives the length, the
curve radius and the reason a placement is rejected. White rings mark the junctions the road
will create.

A placement is rejected when:

- it is shorter than 4 m;
- a curve is tighter than the road type's `minRadius`;
- two roads would meet at a junction at less than 20°;
- a junction would sit less than 4 m from another junction or road end;
- it runs too close to a road it doesn't connect to (two roughly parallel one-way roads are the exception: hand-drawn one-ways may sit as close as 4 m centre to centre, `minParallelSpacing`).

Crossing an existing road creates an intersection automatically, and both roads are split
there. Deleting a crossing road heals the split road back into one segment when the halves
are straight, collinear, and the same type.

The network is saved to `localStorage` automatically and restored on reload.

### Saving, opening and exporting

The **Plan file** section of the **Import / Export** page (`#/import-export`, linked from the sidebar header) handles files:

| Button | Shortcut | What it does |
| --- | --- | --- |
| **Save** | Ctrl+S | Downloads the plan as `<name>.roader.json`: every node and road (type, geometry, parallel-road links) plus the grid size and parallel gap. |
| **Open…** | Ctrl+O | Loads a `.roader.json` plan (or a bare network JSON) and fits the view to it. Undo brings back what you had before. Bad or unreadable files are refused with a message, and roads of an unknown type are skipped with a warning. |
| **Export PNG** | Ctrl+E | Renders the whole plan to scale as `<name>.png`, with up to 6 px per metre and at most 4096 px on the long side. Includes the grid if it is shown. |

**Name** sets the plan name stored in the file and used for the file names. The file format is
defined and validated in [`src/model/planFile.ts`](src/model/planFile.ts).

### Merging two copies of a map

When two people edit copies of the same map, **Merge…** (Plan file section) imports the other
person's `.roader.json` into the current map instead of replacing it:

- Roads are matched by a stable `uid` that every road and junction carries in the file.
- Roads only in their copy are **added**; roads only in yours are **kept**.
- A road only they changed is **updated**, and a road only they deleted is **removed**.
- Junctions only they moved are moved.
- **Conflict rule:** if both copies changed (or one changed and the other deleted) the same road
  or moved the same junction, **your current map's version is kept**. Each conflict is listed under
  the Plan file buttons.

Merge is one undo step, and merging the same file twice changes nothing.

**How it tells who changed what:** each road stores a content `version` and a short `history` of
earlier versions, recorded when the map is saved. Deleted roads leave a small tombstone in the
file. Files saved before this feature get ids from their internal road ids, so two copies of the
same old file still match.

**Limits:**
- A road split by a new crossing gets new ids for its halves. If the other copy changed that road
  meanwhile, it shows up as a deleted-vs-changed conflict.
- Roads added in both copies are not checked against each other, so they can overlap.
- The logic is in [`src/model/merge.ts`](src/model/merge.ts).

### OpenStreetMap import and editing

The editor itself is the map view: imported roads go into the same canvas and data model as roads
you draw. There is no background map, and nothing is fetched from the internet.

- **Import OSM…** reads a `.osm` file (OSM XML, as saved by JOSM or the osm.org *Export* button)
  or an Overpass JSON file (`[out:json]`, either nodes plus ways, or `out geom`).
- **Load sample** loads the bundled made-up town in `public/samples/sample-town.osm`.

Only drivable `highway=*` ways are imported. Footways, cycleways, paths, buildings and relations
are skipped. Every OSM node on a road becomes a node, and every pair of consecutive nodes becomes
a straight segment, so the geometry matches the source exactly. Coordinates are projected to
metres around the centre of the data.

Road types are chosen from the tags. Roads that are `oneway` (including `-1`, motorways and
roundabouts) become **One-Way Road**, or **Highway** if they are a motorway or trunk or have 3+
lanes. Two-way roads with 4+ lanes, or untagged motorway, trunk or primary roads, become
**4-Lane Road**. Everything else becomes **2-Lane Road**. Names come from `name`.

Editing uses the normal tools:

- **Select** a road to see its name, type and the original OSM tags. With *Edit whole OSM way*
  on (the default), name and type edits apply to every segment of that OSM way, and the whole way
  is highlighted.
- **Drag any node** with the Select tool to move it; the attached roads follow. It snaps to the grid
  when snapping is on. Esc during the drag puts it back.
- **Draw** new roads that connect to imported ones (they snap to nodes and split ways), or
  **delete** segments with Del or Bulldoze.

The imported data is kept separately and never changes; edits only touch the working network.
That means you can:

- see the changes so far in the OpenStreetMap section (ways changed, new or deleted; nodes moved,
  new or deleted);
- use **Reset to OSM** to discard every edit (undoable);
- use **Export .osm** to download the edited roads as OSM XML in JOSM's editing format. Unchanged
  elements keep their ids and versions. Edited ones carry `action="modify"`. New roads and nodes
  get negative ids and `action="create"`. Deleted roads and nodes are listed with
  `action="delete"`. A way that was partly renamed or retyped is split into separate ways, curved
  roads are written as extra nodes, and original tags such as `maxspeed` and `ref` are kept.

The OSM source is saved with the plan (autosave and **Save**) and comes back with **Open…**.

Limits:

- Only roads are exported (no other OSM objects).
- Lane counts follow the road type rather than the `lanes` tag.
- Large extracts (tens of thousands of segments) will be slow to edit.
- The `.osm` export is meant for review in JOSM, not for uploading untouched.

## Adding a road type

All road types are defined in [`src/config/roadTypes.ts`](src/config/roadTypes.ts). Append
an entry:

```ts
{
  id: 'avenue-6',          // stable id stored in saved networks
  name: '6-Lane Avenue',
  lanes: 6,
  direction: 'two-way',    // or 'one-way'
  laneWidth: 3.5,          // m
  width: 24,               // m, total paved width (>= lanes * laneWidth)
  speedLimit: 70,          // km/h
  minRadius: 25,           // m, tightest allowed curve
  centerLine: 'double',    // optional: 'dashed' | 'double'
  color: '#44464d',
}
```

The toolbar, lane layout, markings, arrows, snapping radii and validation all derive from
these fields. A unit test checks that every configured type is consistent.

## Architecture

```
src/
  config/roadTypes.ts   road type definitions (the only place they live)
  model/                pure data model, no DOM, fully unit-tested
    vec.ts              2D vector helpers
    curve.ts            quadratic Bézier geometry: split, length, radius, intersections, offsets
    lanes.ts            lane / marking layout derived from a road type
    network.ts          RoadNetwork graph: nodes, edges, split, heal, components, JSON
    snapping.ts         node > road > grid > free snapping
    placement.ts        planSegment / applyPlan: junction detection and validation
    parallel.ts         parallel roads: add beside a road, re-offset on gap change
    planFile.ts         .roader.json save format and validation
    osm.ts              OSM XML / Overpass parsing, projection, import, diff-aware .osm export
  render/               canvas rendering (reads the model, never mutates it)
    camera.ts           pan / zoom, world <-> screen
    renderer.ts         grid, roads, markings, arrows, preview, overlays
  editor/editor.ts      tool state machine: pointer input -> model operations
  main.ts               DOM wiring: sidebar, canvas events, keyboard, persistence
tests/                  Vitest unit tests for the model
```

### Data model

- A **node** is a point in world space (metres, y pointing down).
- An **edge** connects a `start` node to an `end` node and holds a `typeId` and a
  `geometry`: either `{ kind: 'straight' }` or `{ kind: 'curve', control }`, a quadratic
  Bézier control point. The direction from start to end is the travel direction of one-way
  roads.
- Roads that share a node are connected. `connectedComponents()` returns the separate
  networks.

Placement goes in two steps. `planSegment` is side-effect free and runs on every mouse move to
drive the preview. `applyPlan` commits a valid plan: it splits crossed roads, creates the
nodes, and adds the new edges.

### Tests

`npm test` runs the model tests:

- `tests/snapping.test.ts`: grid rounding, configurable size, the snapping toggle, node and
  road snapping priority, grid-aligned road snapping, and control-point snapping.
- `tests/curve.test.ts`: Bézier evaluation, arc length against the closed form, minimum
  radius, splitting, closest point, intersections, offsets, and trimming.
- `tests/network.test.ts`: chaining and shared endpoints forming one network, T-junctions,
  crossings, a curve crossing a road twice, pass-through nodes, rejected placements, healing
  after a delete, type and direction changes, reshaping, and JSON round-trips.
- `tests/planFile.test.ts`: save/open round trip, validation of bad files, id safety, bounds, and file names.
- `tests/osm.test.ts`: OSM XML and Overpass parsing, tag-to-type mapping, projection, junctions, `oneway=-1`, and export after node moves, renames, retypes, partial renames, deletions and new crossing roads; also reset and saving to a plan file.
- `tests/editor-osm.test.ts`: dragging a node and undoing it, whole-way rename and retype, reset and undo, and undoing an import.
- `tests/lanes.test.ts`: road-type consistency and the lane and marking layouts.

## Single-file build

`npm run bundle` builds the app and writes **`roader.html`**: one self-contained file with all code,
styles and the sample town inlined. Share that file; recipients just open it in a browser (no
server, install or network). Building it needs Node 18+ and `npm install`.
