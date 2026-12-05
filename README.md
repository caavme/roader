# Roader

![Roader promo: drawing roads, road types and the editor](docs/roader-promo.gif)

Roader is a road-network editor that runs in a web browser. You lay out roads on a snapping grid
the way a city-builder does, and the editor keeps the result consistent: roads join at
junctions, lane markings are drawn to scale, and every placement is checked against a set of
rules before it is allowed. Around the roads you can draw water, paint terrain, zone districts
that fill with lots, drop in specialty buildings, and mark out named towns.

Everything is measured in metres. There is no background map and nothing is fetched from the
internet; maps can be brought in from OpenStreetMap files and taken back out again.

## Running it

Open **`roader.html`** in any modern browser. It is a single self-contained file, so there is
nothing to install and no server or network connection is needed.

Your work is saved in the browser automatically and restored the next time you open the page:
the map, the editor settings, the chosen tools and types, any imported OpenStreetMap source and
any lot or site sizes you changed. To keep a map as a file, or move it to another computer, use
the Import / Export page (below).

## The screen

- **Map** (the large central area): where you draw. Right- or middle-drag, or Space + drag, pans; the
  mouse wheel zooms around the cursor.
- **Sidebar**: the tools, the road, terrain, district and site pickers, the Undo / Redo / Clear buttons (at the top) and,
  when a road is selected, a panel describing it. Every sidebar section starts collapsed; click
  a heading to open it. Which sections you open is remembered.
- **Header links** at the top of the sidebar switch between three views: **Editor** (the map),
  **Grid settings** and **Import / Export**. The two pages replace the map until you go back;
  they are reached through the address (`#/settings` and `#/import-export`).

## How roads work

### Road types

A road type fixes everything about how a road looks and behaves: its number of lanes, whether it
is two-way or one-way, lane and total width, speed limit, the tightest curve it may take, and
its colour. The built-in types are:

| Type | Lanes | Direction | Width | Speed |
| --- | --- | --- | --- | --- |
| 2-Lane Road | 2 | two-way | 10 m | 50 km/h |
| 4-Lane Road | 4 | two-way | 17 m | 60 km/h |
| Rural Road | 2 | two-way | 8 m | 80 km/h |
| Alley | 2 | two-way | 5 m | 20 km/h |
| One-Way Road | 2 | one-way | 10 m | 50 km/h |
| Highway (one-way) | 3 | one-way | 16 m | 100 km/h |

Pick a type before drawing (or press `T` to cycle). With a road selected, picking another type
changes that road in place. The change keeps its nodes, junctions and shape, is checked against
the new type's rules and is refused with a message if it would break them.

### Drawing

Roads are made of **nodes** (points) joined by **segments**, each either straight or a curve
with one bend. Segments that share a node are connected. The direction from a segment's start to
its end is the travel direction of one-way roads.

- **Straight** (`2`): click a start, then click to place. Each placed segment's end becomes the
  next one's start, so you can chain a whole road.
- **Curve** (`3`): the same, but after the start you either click the end and move the mouse to
  bend the curve before clicking again, or press on the end point and drag to set the bend.
- **Cul-de-sac** (`5`): click where a dead-end road starts, then where its round turnaround is
  centred. It places a straight road of the selected two-way type ending in a ring of curved
  segments around an island.
- **Bridge** (`8`): click one abutment, then the other. It places a single road raised over
  whatever lies between, which must be water or at least one road. The roads it crosses get no
  junction there.
- **Select** (`1`): click a road to select it; drag its round handle to bend it, drag any node to
  move it (the roads attached follow), and use the panel to rename it, change its type, flip a
  one-way road (`F`), straighten it or delete it (`Del`).
- **Bulldoze** (`4`): click a road, lake, waterway, district or town to delete it.

`Esc` or a right-click steps out of the current placement. `Ctrl+Z` / `Ctrl+Y` undo and redo
(also the Undo and Redo buttons in the Network section, which also has a Clear button and a
summary of the network).

### Snapping

Endpoints snap, in priority order, to an existing **node**, to an existing **road** (ending on
the middle of a road splits it and makes a T-junction), to the **grid**, or fall back to the raw
cursor position. The cursor marker shows which one applies: a ring for a node, a diamond for a road,
a cross for the grid or a dot for a free point. `G` turns grid snapping on and off and `H` shows or
hides the grid.

### Preview and placement rules

While you place a road a preview shows its true width and markings. It is blue when the
placement is valid and red when it is not, and a label gives its length, curve radius and the
reason for any rejection. White rings mark the junctions the road would create. A placement is
rejected when:

- it is shorter than 4 m;
- a curve is tighter than the road type allows;
- it would meet another road at less than 20°;
- a junction would sit too close to another junction or to the end of a road;
- it runs too close to a road it does not connect to (two roughly parallel one-way roads may sit
  closer, down to 4 m between centrelines).

Crossing an existing road creates an intersection automatically and splits both roads there.
Deleting a crossing road heals the split road back into one segment when the halves are
straight, in line and of the same type.

Internally a placement happens in two steps: the editor first *plans* it without changing
anything (this is what drives the preview on every mouse move), and only if the plan is valid is
it *applied* to the network.

### One-way pairs and outer roads

Placing a one-way road or highway also places a parallel road running the opposite way, on the
left of your direction of travel so traffic keeps right on both. The clear space between them is
the **parallel gap** (default 2 m). The twin follows curves and joins up as you chain segments.
Changing the gap moves every existing parallel road (one undo step) and is refused if the moved
roads would not fit. **Add parallel road** in the selected-road panel adds a twin beside any
road. The gap and the pairing switch are on the Grid settings page.

**Add outer roads to highways** (off by default) also places a 2-Lane Road along each side of a
highway, 10 m clear of its edge. They are ordinary roads.

## Water and terrain

- **Lake** (`6`): click points around an area and close it by clicking the first point,
  double-clicking, or pressing `Enter`. A lake needs at least 3 points, 16 m² of area and an
  outline that does not cross itself.
- **Waterway** (`7`): click along a river or canal and finish with double-click or `Enter`. It
  uses the waterway width setting (1–200 m, default 8 m) and must be at least 4 m long.
- While drawing either, `Backspace` removes the last point and `Esc` cancels.
- **Terrain** has four kinds: Trees, Farm land, Grass and Sand, plus Erase (back to bare ground).
  **Brush** (`9`) paints the grid cells a stroke passes through; **Bucket** (`0`) fills the
  connected region of same-terrain cells you click (refused if it would change more than 250,000
  cells). A terrain cell is one grid square at the grid size when the first cell was painted, so
  changing the grid afterwards does not move painted terrain.

Water and terrain draw underneath the roads. A plain road may cross water with no check; use a
bridge for an explicit raised crossing.

## Districts, lots and sites

A **district** (`D`) is an outlined area with a lot type, drawn like a lake (at least 100 m², no
crossed outline). The lot type is chosen in the **Districts** list: Residential (houses),
Rural, Business or Apartments, each with a frontage along the road and a depth back from it.

**Lots are never stored.** They are worked out from the roads and districts every time either
changes. Along each side of every road inside a district, lots are laid edge to edge with their
fronts 1.5 m back from the road's edge and clear of junctions. A lot belongs to the district its
centre is in and must lie wholly inside it; lots that would overlap a road, water or an earlier
lot are dropped. Highways and bridges get no lots.

The **Lots** tool (`K`) is the quick way to line a street. Point at one side of a road: the lots
that side would get are previewed with their size. One click lines that side from junction to
junction, carrying on through plain bends. It does this by adding a narrow district along the
road, which then behaves like any other district. `L` shows or hides lot outlines.

**Sites** are single specialty buildings, each with its own footprint. There are none to start
with: you add them, with a name and a size, on the Grid settings page. Once a site exists, pick it, point at a road side and click: the site is centred where you point (slid along the
road to stay clear of junctions) and stored as a district exactly one site wide. Sites are laid
out before ordinary lots, so lots give way to them, but a site will not go over a road, water or
another site.

With **Select**, click a district to select it, then drag it to move it, pick another lot type to
rezone it, or press `Del` to delete it.

## Towns

A **town** (`W`) is a named territory: draw a closed outline (at least 400 m²) and it is
given a border, a tint and a name ("Town 1", "Town 2", and so on). Towns are only for marking
out the map. They are independent of districts and have no effect on lots. Bulldoze removes one.

## Grid settings page

The Grid settings page edits the editor's settings in one place; changes apply
immediately and are saved:

- **Grid:** grid size, parallel gap, waterway width, snap to grid, show grid, one-way pairs,
  and outer roads for highways.
- **Map layers:** show towns, districts and lot outlines.
- **Lot size:** the frontage and depth of each lot type.
- **Sites:** the size of every site, with buttons to remove a site and a form to add a new one.
  A site cannot be removed while it is placed on the map. A reset button restores the default lot
  sizes and removes all sites (refused while any site is placed on the map).

Resizing a lot type changes the lots laid out in districts. Strips already placed with the Lots
tool keep the depth they were placed with.

## Import / Export page

**OpenStreetMap.** Import a `.osm` file (OSM XML) or an Overpass JSON file, or load the bundled
sample town. Only drivable `highway=*` ways are imported; footways, cycleways, paths, buildings
and relations are skipped. Every node on a way becomes a node and every consecutive pair a
straight segment, projected to metres around the centre of the data. A road's type is chosen
from its tags: oneways become One-Way Road (or Highway for motorways, trunks and ways with 3+
lanes), roads with 4+ lanes or untagged motorway, trunk or primary roads become 4-Lane, a
two-way `service=alley` becomes Alley, and the rest become 2-Lane.

Imported roads are ordinary roads in the same map, so you edit them with the normal tools. The
original data is kept separately and never changes, which allows:

- a running summary of what you have changed (ways changed, new or deleted; nodes moved, new or
  deleted);
- **Reset to OSM**, which discards every edit (undoable);
- **Export .osm**, which writes the edited roads as OSM XML in JOSM's editing format: unchanged
  elements keep their ids, edited ones are marked `modify`, new ones get negative ids and
  `create`, and removed ones are listed as `delete`. Only roads are exported, and the file is
  meant for review in JOSM, not for uploading untouched.

**Plan file.** The plan's *Name* is used in file names.

| Button | Shortcut | What it does |
| --- | --- | --- |
| Save | Ctrl+S | Downloads `<name>.roader.json`: roads, water, terrain, districts, towns, any OSM source, and the grid size and parallel gap. |
| Open… | Ctrl+O | Loads a saved plan and fits the view to it. Undo brings back what you had. Unreadable files are refused with a message; roads of an unknown type are skipped with a warning. |
| Merge… | | Combines another copy of the same map into this one (below). |
| Export PNG | Ctrl+E | Renders the whole plan to scale as `<name>.png`. If the browser blocks image export, a scalable `.svg` is saved instead. |

The towns, districts and lots checkboxes under the buttons choose what the export draws.

### Merging two copies of a map

When two people edit copies of one map, **Merge…** brings the other copy's changes in without
replacing yours. Every road and junction carries a stable identity and a short version history,
so the editor can tell who changed what:

- roads only in their copy are added; roads only in yours are kept;
- a road only they changed is updated, and one only they deleted is removed;
- if **both** changed (or one changed and one deleted) the same road, or moved the same
  junction, **your map's version is kept** and the conflict is listed under the Plan file
  buttons.

Merging is one undo step, and merging the same file twice changes nothing. Roads added in both
copies are not compared with each other, so they can overlap; a road split by a new crossing
gets new identities for its halves. Water, districts and painted terrain cells only the other copy has
are added too; towns are not merged.

## How the parts fit together

- **The network** is the heart of the project: a graph of nodes and segments, plus the water,
  terrain, districts and towns around it. It knows nothing about the screen.
- **Placement rules** sit on top of it. They plan a change, report whether it is valid and why
  not, and apply it (splitting crossed roads, creating nodes, adding segments).
- **The editor** holds the current tool and selection. It turns mouse and keyboard input into
  those plan/apply operations and into undo steps.
- **The renderer** only reads the network and draws it, at the current pan and zoom, along with
  the preview and labels.
- **Derived data**, such as lots, is recalculated from the network whenever it changes rather
  than stored.
- **Persistence** works at two levels: an automatic save in the browser, and plan files you
  download and open yourself. OpenStreetMap import and export, and merging, work from the same
  network.
- **Road types** are defined in one place. The pickers, lane layout, markings, arrows, snapping
  radii and validation all read from those definitions, so adding a type means adding one entry
  that lists its lanes, direction, widths, speed limit, tightest curve and colour.
