import { ROAD_TYPES, getRoadType } from './config/roadTypes';
import { Editor, Tool } from './editor/editor';
import { RoadNetwork } from './model/network';
import { planToSvg } from './render/svgExport';
import { ERASE_TERRAIN_ID, TERRAIN_TYPES } from './model/terrain';
import { LOT_TYPES, LotType, SITE_TYPES, isZoneId, lotTypesVersion } from './model/districts';
import { MAX_LOT_DIM, MIN_LOT_DIM, applyLotConfig, getLotConfig, resetLotConfig } from './model/lotConfig';
import { PlanFileError, networkBounds, parsePlan, looksBlank, planFileName, pngExportSize, serializePlan } from './model/planFile';
import { MergeReport, describeMerge } from './model/merge';
import { OsmError, hasChanges, isOsmBaseline } from './model/osm';
import SAMPLE_OSM from '../public/samples/sample-town.osm?raw';
import { Camera } from './render/camera';
import { Renderer } from './render/renderer';

const STORAGE_KEY = 'roader.network.v1';
const SETTINGS_KEY = 'roader.settings.v1';
const OSM_KEY = 'roader.osm.v1';
const LOTS_KEY = 'roader.lots.v1';

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const canvas = $<HTMLCanvasElement>('#canvas');
const stage = $<HTMLElement>('#stage');
const camera = new Camera();
const renderer = new Renderer(canvas);
const editor = new Editor();

const planNameInput = document.querySelector('#plan-name') as HTMLInputElement;

// ----- persistence ------------------------------------------------------------------------

function loadSaved(): void {
  try {
    // Lot and site sizes first: saved districts may use custom sites.
    applyLotConfig(JSON.parse(localStorage.getItem(LOTS_KEY) ?? 'null'));
    const raw = localStorage.getItem(STORAGE_KEY);
    const rawOsm = localStorage.getItem(OSM_KEY);
    const osm = rawOsm ? JSON.parse(rawOsm) : undefined;
    if (raw) editor.load(JSON.parse(raw), isOsmBaseline(osm) ? osm : undefined);
    const settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    if (typeof settings.gridSize === 'number') editor.gridSize = settings.gridSize;
    if (typeof settings.pairGap === 'number' && settings.pairGap >= editor.rules.minParallelGap) editor.rules.parallelGap = settings.pairGap;
    if (typeof settings.pairOneWays === 'boolean') editor.pairOneWays = settings.pairOneWays;
    if (typeof settings.outerRoads === 'boolean') editor.outerRoads = settings.outerRoads;
    if (typeof settings.waterwayWidth === 'number') editor.setWaterwayWidth(settings.waterwayWidth);
    if (typeof settings.snapEnabled === 'boolean') editor.snapEnabled = settings.snapEnabled;
    if (typeof settings.showGrid === 'boolean') editor.showGrid = settings.showGrid;
    if (typeof settings.planName === 'string') planNameInput.value = settings.planName;
    if (isZoneId(settings.zoneId)) editor.zoneId = settings.zoneId;
    if (typeof settings.showLots === 'boolean') editor.showLots = settings.showLots;
    if (typeof settings.showDistricts === 'boolean') editor.showDistricts = settings.showDistricts;
    if (typeof settings.showTowns === 'boolean') editor.showTowns = settings.showTowns;
    if (typeof settings.terrainId === 'string' && (settings.terrainId === ERASE_TERRAIN_ID || TERRAIN_TYPES.some((t) => t.id === settings.terrainId))) editor.terrainId = settings.terrainId;
    if (typeof settings.typeId === 'string' && ROAD_TYPES.some((t) => t.id === settings.typeId)) editor.typeId = settings.typeId;
  } catch {
    /* storage unavailable or corrupt: start fresh */
  }
}

let saveTimer = 0;
function scheduleSave(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(editor.network.toJSON()));
      if (editor.osm) localStorage.setItem(OSM_KEY, JSON.stringify(editor.osm));
      else localStorage.removeItem(OSM_KEY);
      localStorage.setItem(LOTS_KEY, JSON.stringify(getLotConfig()));
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({ gridSize: editor.gridSize, snapEnabled: editor.snapEnabled, pairOneWays: editor.pairOneWays, outerRoads: editor.outerRoads, waterwayWidth: editor.waterwayWidth, pairGap: editor.rules.parallelGap, showGrid: editor.showGrid, typeId: editor.typeId, terrainId: editor.terrainId, zoneId: editor.zoneId, showLots: editor.showLots, showDistricts: editor.showDistricts, showTowns: editor.showTowns, planName: planNameInput.value }),
      );
    } catch {
      /* ignore */
    }
  }, 300);
}

// ----- sidebar ----------------------------------------------------------------------------

const toolButtons = [...document.querySelectorAll<HTMLButtonElement>('button[data-tool]')];
for (const b of toolButtons) b.addEventListener('click', () => editor.setTool(b.dataset.tool as Tool));

const typeList = $<HTMLDivElement>('#road-types');
const typeButtons = new Map<string, HTMLButtonElement>();
for (const t of ROAD_TYPES) {
  const b = document.createElement('button');
  b.className = 'road-type';
  b.title = `${t.name}: ${t.lanes} lanes, ${t.direction}, ${t.width} m wide, ${t.speedLimit} km/h`;
  const swatch = document.createElement('canvas');
  const info = document.createElement('div');
  info.innerHTML = `<div class="name"></div><div class="meta"></div>`;
  info.querySelector('.name')!.textContent = t.name;
  info.querySelector('.meta')!.textContent = `${t.lanes} lanes · ${t.direction} · ${t.width} m · ${t.speedLimit} km/h`;
  b.append(swatch, info);
  b.addEventListener('click', () => editor.setType(t.id));
  typeList.append(b);
  typeButtons.set(t.id, b);
  drawSwatch(swatch, t.id);
}

/** Uses the real renderer on a one-edge network so swatches always match the map. */
function drawSwatch(c: HTMLCanvasElement, typeId: string): void {
  const net = new RoadNetwork();
  const a = net.addNode({ x: -14, y: 0 });
  const b = net.addNode({ x: 14, y: 0 });
  net.addEdge(a.id, b.id, typeId);
  const cam = new Camera();
  const r = new Renderer(c);
  r.resize(56, 32, cam);
  cam.zoom = 32 / (getRoadType(typeId).width + 4);
  cam.zoom = Math.max(cam.zoom, 1.6);
  r.render({ network: net, camera: cam, gridSize: 8, showGrid: false });
}

const lotButtons = new Map<string, HTMLButtonElement>();
function lotTypeButton(t: LotType, list: HTMLElement): void {
  const site = t.kind === 'site';
  const b = document.createElement('button');
  b.className = 'road-type';
  b.title = site
    ? `${t.name}: a ${t.frontage} m × ${t.depth} m site${t.placeholder ? ' (estimated size)' : ''}; pick a road side with the Lots tool to place one`
    : `${t.name}: lots ${t.frontage} m along the road × ${t.depth} m deep`;
  const swatch = document.createElement('span');
  swatch.className = 'lot-swatch';
  swatch.style.setProperty('--lot', t.color);
  const info = document.createElement('div');
  info.innerHTML = `<div class="name"></div><div class="meta"></div>`;
  info.querySelector('.name')!.textContent = t.name;
  info.querySelector('.meta')!.textContent = `${t.frontage} × ${t.depth} m ${site ? `site${t.placeholder ? ' (est.)' : ''}` : 'lots'}`;
  b.append(swatch, info);
  b.addEventListener('click', () => {
    // A site is placed with the Lots tool. A zone: with a district selected this rezones it;
    // otherwise it picks the type for the District tool.
    if (site) editor.setTool('lots');
    else if (editor.tool !== 'lots' && (editor.tool !== 'select' || !editor.selectedDistrictId)) editor.setTool('district');
    editor.setZone(t.id);
    scheduleSave();
  });
  list.append(b);
  lotButtons.set(t.id, b);
}
let paletteVersion = -1;
/** (Re)build the District and Sites palettes; needed again whenever sizes or sites change. */
function buildLotPalettes(): void {
  paletteVersion = lotTypesVersion();
  lotButtons.clear();
  $<HTMLDivElement>('#lot-types').replaceChildren();
  $<HTMLDivElement>('#site-types').replaceChildren();
  for (const t of LOT_TYPES) lotTypeButton(t, $<HTMLDivElement>('#lot-types'));
  for (const t of SITE_TYPES) lotTypeButton(t, $<HTMLDivElement>('#site-types'));
}
buildLotPalettes();

const terrainList = $<HTMLDivElement>('#terrain-types');
const terrainButtons = new Map<string, HTMLButtonElement>();
for (const t of [...TERRAIN_TYPES, { id: ERASE_TERRAIN_ID, name: 'Erase' }]) {
  const b = document.createElement('button');
  b.className = 'road-type';
  b.title = t.id === ERASE_TERRAIN_ID ? 'Erase: clear painted cells back to bare ground' : `${t.name}: paint with the Brush or fill with the Bucket`;
  const swatch = document.createElement('canvas');
  const info = document.createElement('div');
  info.innerHTML = `<div class="name"></div>`;
  info.querySelector('.name')!.textContent = t.name;
  b.append(swatch, info);
  b.addEventListener('click', () => {
    editor.setTerrain(t.id);
    // Picking a terrain while another tool is active switches to the brush.
    if (editor.tool !== 'brush' && editor.tool !== 'bucket') editor.setTool('brush');
    scheduleSave();
  });
  terrainList.append(b);
  terrainButtons.set(t.id, b);
  drawTerrainSwatch(swatch, t.id);
}

/** Uses the real renderer on a small painted patch so swatches match the map. */
function drawTerrainSwatch(c: HTMLCanvasElement, terrainId: string): void {
  const net = new RoadNetwork();
  net.terrain.cellSize = 4;
  if (terrainId !== ERASE_TERRAIN_ID) for (let i = -4; i < 4; i++) for (let j = -2; j < 2; j++) net.terrain.set(i, j, terrainId);
  const cam = new Camera();
  const r = new Renderer(c);
  r.resize(56, 32, cam);
  cam.zoom = 3.5;
  r.render({ network: net, camera: cam, gridSize: 4, showGrid: terrainId === ERASE_TERRAIN_ID });
}

const gridSizeInput = $<HTMLInputElement>('#grid-size');
const gapInput = $<HTMLInputElement>('#gap-input');
gapInput.addEventListener('input', () => {
  if (gapInput.value === '') return;
  // Invalid values (below the minimum, or too big to fit) are refused with a message.
  gapInput.classList.toggle('invalid', !editor.setParallelGap(Number(gapInput.value)));
});
gapInput.addEventListener('change', () => {
  gapInput.value = String(editor.rules.parallelGap);
  gapInput.classList.remove('invalid');
});
const waterwayWidthInput = $<HTMLInputElement>('#waterway-width');
waterwayWidthInput.addEventListener('input', () => {
  waterwayWidthInput.classList.toggle('invalid', !editor.setWaterwayWidth(Number(waterwayWidthInput.value)));
  scheduleSave();
});
waterwayWidthInput.addEventListener('change', () => {
  waterwayWidthInput.value = String(editor.waterwayWidth);
  waterwayWidthInput.classList.remove('invalid');
});
const pairToggle = $<HTMLInputElement>('#pair-toggle');
pairToggle.addEventListener('change', () => editor.setPairOneWays(pairToggle.checked));
const outerToggle = $<HTMLInputElement>('#outer-toggle');
outerToggle.addEventListener('change', () => editor.setOuterRoads(outerToggle.checked));
const snapToggle = $<HTMLInputElement>('#snap-toggle');
const gridToggle = $<HTMLInputElement>('#grid-toggle');
gridSizeInput.addEventListener('change', () => {
  const v = Number(gridSizeInput.value);
  if (v > 0) editor.setGridSize(v);
  else gridSizeInput.value = String(editor.gridSize);
});
snapToggle.addEventListener('change', () => editor.setSnapEnabled(snapToggle.checked));
gridToggle.addEventListener('change', () => {
  editor.showGrid = gridToggle.checked;
  update();
});

const selSection = $<HTMLElement>('#selection');
const selInfo = $<HTMLElement>('#selection-info');
const selType = $<HTMLSelectElement>('#selection-type');
for (const t of ROAD_TYPES) selType.add(new Option(t.name, t.id));
selType.addEventListener('change', () => editor.setSelectedType(selType.value));
const selName = $<HTMLInputElement>('#selection-name');
selName.addEventListener('input', () => editor.setSelectedName(selName.value));
const wholeWay = $<HTMLInputElement>('#whole-way');
wholeWay.addEventListener('change', () => editor.setEditWholeWay(wholeWay.checked));
$('#btn-reverse').addEventListener('click', () => editor.reverseSelected());
$('#btn-parallel').addEventListener('click', () => editor.addParallelToSelected());
$('#btn-straighten').addEventListener('click', () => editor.straightenSelected());
$('#btn-delete').addEventListener('click', () => editor.deleteSelected());
$('#btn-undo').addEventListener('click', () => editor.undo());
$('#btn-redo').addEventListener('click', () => editor.redo());
$('#btn-clear').addEventListener('click', () => {
  if (editor.network.edges.size === 0 || confirm('Remove every road? (You can undo this.)')) editor.clear();
});

$('#btn-clear-districts').addEventListener('click', () => {
  if (editor.network.districts.size === 0 || confirm('Remove every district? (You can undo this.)')) editor.clearDistricts();
});

const hintEl =$<HTMLElement>('#hint');
const toastEl = $<HTMLElement>('#toast');
const statsEl = $<HTMLElement>('#stats');
let lastToast = '';
let toastTimer = 0;

function updateSidebar(): void {
  if (paletteVersion !== lotTypesVersion()) buildLotPalettes();
  for (const b of toolButtons) b.classList.toggle('active', b.dataset.tool === editor.tool);
  for (const [id, b] of typeButtons) b.classList.toggle('active', id === editor.typeId);
  for (const [id, b] of terrainButtons) b.classList.toggle('active', id === editor.terrainId);
  for (const [id, b] of lotButtons) b.classList.toggle('active', id === editor.zoneId);
  const nLots = editor.network.districts.size && editor.showLots ? editor.lots.length : 0;
  $<HTMLElement>('#lot-count').textContent = editor.network.districts.size ? `${editor.network.districts.size} district${editor.network.districts.size === 1 ? '' : 's'}${editor.showLots ? ` · ${nLots} lot${nLots === 1 ? '' : 's'}` : ''}` : '';
  if (document.activeElement !== gridSizeInput) gridSizeInput.value = String(editor.gridSize);
  if (document.activeElement !== gapInput) gapInput.value = String(editor.rules.parallelGap);
  pairToggle.checked = editor.pairOneWays;
  outerToggle.checked = editor.outerRoads;
  if (document.activeElement !== waterwayWidthInput) waterwayWidthInput.value = String(editor.waterwayWidth);
  snapToggle.checked = editor.snapEnabled;
  gridToggle.checked = editor.showGrid;

  const info = editor.selectedInfo();
  selSection.hidden = !info;
  if (info) {
    const { type, length, radius, edge } = info;
    selInfo.innerHTML = '';
    const rows: [string, string][] = [
      ['Length', `${length.toFixed(1)} m`],
      ['Shape', edge.geometry.kind === 'curve' ? `Curve, min radius ${radius.toFixed(0)} m` : 'Straight'],
      ['Lanes', `${type.lanes} (${type.direction})`],
      ['Width', `${type.width} m`],
      ['Speed', `${type.speedLimit} km/h`],
    ];
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      selInfo.append(dt, dd);
    }
    selType.value = edge.typeId;
    if (document.activeElement !== selName) selName.value = edge.name ?? '';
    $<HTMLElement>('#whole-way-row').hidden = !edge.osm;
    wholeWay.checked = editor.editWholeWay;
    $<HTMLElement>('#whole-way-label').textContent = `Edit whole OSM way ${edge.osm?.wayId ?? ''} (${editor.editWholeWay ? info.scopeCount : 1} segment${(editor.editWholeWay ? info.scopeCount : 1) === 1 ? '' : 's'})`;
    const tagsBox = $<HTMLDetailsElement>('#osm-tags');
    tagsBox.hidden = !info.osmWay;
    const list = $<HTMLElement>('#osm-tags-list');
    const key = info.osmWay ? `way ${info.osmWay.id}` : '';
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.innerHTML = '';
      for (const [k, v] of Object.entries(info.osmWay?.tags ?? {})) {
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        list.append(dt, dd);
      }
    }
    $<HTMLButtonElement>('#btn-parallel').disabled = info.hasParallel;
    $<HTMLButtonElement>('#btn-straighten').disabled = edge.geometry.kind === 'straight';
    $<HTMLButtonElement>('#btn-reverse').disabled = type.direction !== 'one-way';
  }
  $<HTMLButtonElement>('#btn-undo').disabled = !editor.canUndo;
  $<HTMLButtonElement>('#btn-redo').disabled = !editor.canRedo;

  updateOsmStatus();
  const st = editor.status;
  statsEl.textContent = `${st.edges} segments · ${st.nodes} nodes · ${st.networks} connected network${st.networks === 1 ? '' : 's'}`;
  hintEl.textContent = editor.hint();

  if (editor.lastMessage && editor.lastMessage !== lastToast) {
    toastEl.textContent = editor.lastMessage;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('show');
      editor.lastMessage = '';
      lastToast = '';
    }, 1600);
  }
  lastToast = editor.lastMessage;
}

// ----- rendering --------------------------------------------------------------------------

let frame = 0;
function update(): void {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    editor.metersPerPixel = 1 / camera.zoom;
    renderer.render({ ...editor.renderState(), camera });
    updateSidebar();
    if (!settingsPage.hidden) syncSettings();
  });
}

editor.onChange = () => {
  update();
  scheduleSave();
};

function resize(): void {
  const r = stage.getBoundingClientRect();
  renderer.resize(r.width, r.height, camera);
  update();
}
new ResizeObserver(resize).observe(stage);

// ----- pointer input ----------------------------------------------------------------------

let pan: { x: number; y: number; moved: boolean; button: number } | undefined;
let spaceDown = false;

const screenPos = (e: PointerEvent | WheelEvent) => {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
};

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  const s = screenPos(e);
  if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceDown)) {
    pan = { x: s.x, y: s.y, moved: false, button: e.button };
    return;
  }
  if (e.button === 0) editor.pointerDown(camera.screenToWorld(s), s);
});

canvas.addEventListener('pointermove', (e) => {
  const s = screenPos(e);
  if (pan) {
    const dx = s.x - pan.x;
    const dy = s.y - pan.y;
    if (pan.moved || Math.hypot(dx, dy) > 3) {
      pan.moved = true;
      camera.panBy(dx, dy);
      pan.x = s.x;
      pan.y = s.y;
      canvas.style.cursor = 'grabbing';
    }
  }
  editor.metersPerPixel = 1 / camera.zoom;
  editor.pointerMove(camera.screenToWorld(s), s);
});

canvas.addEventListener('pointerup', (e) => {
  const s = screenPos(e);
  if (pan) {
    // A right-click that did not pan cancels the current chain, as in city builders.
    if (!pan.moved && pan.button === 2) editor.cancel();
    pan = undefined;
    canvas.style.cursor = '';
    return;
  }
  if (e.button === 0) editor.pointerUp(camera.screenToWorld(s), s);
});

canvas.addEventListener('pointerleave', () => editor.pointerLeave());

canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const s = screenPos(e);
    camera.zoomAt(s, Math.exp(-e.deltaY * 0.0015));
    editor.metersPerPixel = 1 / camera.zoom;
    editor.pointerMove(camera.screenToWorld(s), s);
  },
  { passive: false },
);

// ----- keyboard ---------------------------------------------------------------------------

const TOOL_KEYS: Record<string, Tool> = { '1': 'select', '2': 'straight', '3': 'curve', '4': 'bulldoze', '5': 'culdesac', '6': 'lake', '7': 'waterway', '8': 'bridge', '9': 'brush', '0': 'bucket', d: 'district', w: 'town', k: 'lots' };

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (target.tagName === 'INPUT' || target.tagName === 'SELECT') return;
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === 'z') {
    e.preventDefault();
    if (e.shiftKey) editor.redo();
    else editor.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && key === 'y') {
    e.preventDefault();
    editor.redo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (TOOL_KEYS[key]) editor.setTool(TOOL_KEYS[key]);
  else if (key === 'escape') editor.cancel();
  else if (key === 'enter') editor.finishWater();
  else if (key === 'backspace' && editor.waterDraft.length) editor.removeLastWaterPoint();
  else if (key === 'delete' || key === 'backspace') editor.deleteSelected();
  else if (key === 'l') {
    editor.setShowLots(!editor.showLots);
    scheduleSave();
  } else if (key === 'g') editor.setSnapEnabled(!editor.snapEnabled);
  else if (key === 'h') {
    editor.showGrid = !editor.showGrid;
    update();
    scheduleSave();
  } else if (key === 'f') editor.reverseSelected();
  else if (key === 't') {
    const i = ROAD_TYPES.findIndex((t) => t.id === editor.typeId);
    editor.setType(ROAD_TYPES[(i + 1) % ROAD_TYPES.length].id);
  } else if (key === ' ') {
    spaceDown = true;
    e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.key === ' ') spaceDown = false;
});

// ----- save / open / export -------------------------------------------------------------

function toast(message: string): void {
  editor.lastMessage = message;
  update();
}

function download(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // large files can take a while to start saving
}

const planName = () => planNameInput.value.trim() || 'Untitled plan';

function savePlan(): void {
  const text = serializePlan(editor.network, { gridSize: editor.gridSize, parallelGap: editor.rules.parallelGap }, planName(), new Date(), editor.osm);
  download(new Blob([text], { type: 'application/json' }), planFileName(planName()));
  toast(`Saved ${planFileName(planName())}`);
}

const fileInput = document.querySelector('#file-input') as HTMLInputElement;
function openPlan(): void {
  fileInput.value = '';
  fileInput.click();
}
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    const parsed = parsePlan(await file.text());
    if (parsed.settings.gridSize) editor.setGridSize(parsed.settings.gridSize);
    if (parsed.settings.parallelGap !== undefined) editor.rules = { ...editor.rules, parallelGap: parsed.settings.parallelGap };
    planNameInput.value = parsed.name ?? file.name.replace(/\.roader\.json$|\.json$/i, '');
    editor.replaceNetwork(parsed.network, `Opened ${file.name}`, parsed.osm);
    fitView();
    if (parsed.warnings.length) toast(parsed.warnings.join(' · '));
  } catch (err) {
    toast(err instanceof PlanFileError ? `Can't open ${file.name}: ${err.message}` : `Can't open ${file.name}`);
  }
});

// ----- merge another copy of the map ----------------------------------------------------------

const mergeInput = document.querySelector('#merge-input') as HTMLInputElement;
document.querySelector('#btn-merge')!.addEventListener('click', () => {
  mergeInput.value = '';
  mergeInput.click();
});
mergeInput.addEventListener('change', async () => {
  const file = mergeInput.files?.[0];
  if (!file) return;
  try {
    const parsed = parsePlan(await file.text());
    const report = editor.mergeFrom(parsed.network, parsed.osm);
    showMergeReport(report, file.name);
    fitView();
    toast(describeMerge(report));
  } catch (err) {
    toast(err instanceof PlanFileError ? `Can't merge ${file.name}: ${err.message}` : `Can't merge ${file.name}`);
    console.error(err);
  }
});

function showMergeReport(report: MergeReport, source: string): void {
  const box = document.querySelector('#merge-report') as HTMLDetailsElement;
  box.hidden = false;
  const c = report.conflicts.length;
  (document.querySelector('#merge-summary') as HTMLElement).textContent =
    `${source}: ${report.added} added · ${report.updated} updated · ${report.removed} removed · ${c} conflict${c === 1 ? '' : 's'}`;
  const list = document.querySelector('#merge-conflicts') as HTMLElement;
  list.innerHTML = '';
  for (const k of report.conflicts) {
    const li = document.createElement('li');
    li.textContent = `${k.label}: ${k.reason}`;
    list.append(li);
  }
  box.open = c > 0;
}

/** Centre and zoom the view on the whole network. */
function fitView(): void {
  const b = networkBounds(editor.network);
  if (!b) return;
  camera.center = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  const z = Math.min(camera.width / (b.maxX - b.minX + 40), camera.height / (b.maxY - b.minY + 40));
  camera.zoom = Math.max(Camera.MIN_ZOOM, Math.min(Camera.MAX_ZOOM, z));
  update();
}

const exportTowns = $<HTMLInputElement>('#export-towns');
const exportDistricts = $<HTMLInputElement>('#export-districts');
const exportLots = $<HTMLInputElement>('#export-lots');
/** SVG fallback options: draws the same items the export checkboxes select (as the PNG does). */
function svgOptions() {
  return { towns: exportTowns.checked, districts: exportDistricts.checked, ...(exportLots.checked ? { lots: editor.lots } : {}) };
}

/** Render the whole plan, to scale, into a PNG. */
function exportPng(): void {
  const b = networkBounds(editor.network);
  if (!b) return toast('Nothing to export yet');
  const { zoom, width, height } = pngExportSize(b);
  const cam = new Camera();
  const c = document.createElement('canvas');
  const r = new Renderer(c);
  r.resize(width, height, cam, 1);
  cam.zoom = zoom;
  cam.center = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
  r.render({ network: editor.network, camera: cam, gridSize: editor.gridSize, showGrid: editor.showGrid, showDistricts: exportDistricts.checked, showTowns: exportTowns.checked, lots: exportLots.checked ? editor.lots : undefined });
  // Some browsers blank canvas pixels (fingerprint protection); that would save an empty PNG.
  try {
    const g = c.getContext('2d')!;
    const px = [[0, 0], [width - 1, height - 1], [width >> 1, height >> 1]].flatMap(([x, y]) => [...g.getImageData(x, y, 1, 1).data]);
    if (looksBlank(px)) throw new Error('blank');
  } catch {
    // Firefox-based browsers (Zen, LibreWolf...) with fingerprinting protection return empty pixels
    // for canvas reads. Fall back to a vector image built from the model, which needs no canvas.
    const svgName = planFileName(planName(), '.svg');
    download(new Blob([planToSvg(editor.network, b, 16, svgOptions())], { type: 'image/svg+xml' }), svgName);
    return toast(`Canvas privacy protection blocked PNG export, so ${svgName} (vector, scalable) was saved instead.`);
  }
  c.toBlob((blob) => {
    if (!blob || blob.type !== 'image/png') return toast('Could not encode the PNG; try zooming the plan out or exporting a smaller area');
    const name = planFileName(planName(), '.png');
    download(blob, name);
    toast(`Exported ${name} (${c.width}×${c.height}, ${zoom.toFixed(1)} px/m)`);
  }, 'image/png');
}

document.querySelector('#btn-save')!.addEventListener('click', savePlan);
document.querySelector('#btn-open')!.addEventListener('click', openPlan);
document.querySelector('#btn-export-png')!.addEventListener('click', exportPng);
planNameInput.addEventListener('input', scheduleSave);
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  const action = key === 's' ? savePlan : key === 'o' ? openPlan : key === 'e' ? exportPng : undefined;
  if (!action) return;
  e.preventDefault();
  action();
});

// ----- OpenStreetMap ----------------------------------------------------------------------

const osmFileInput = $<HTMLInputElement>('#osm-file-input');
const osmStatus = $<HTMLElement>('#osm-status');
let osmStatusKey = '';
// Recomputing the diff is O(network); during a node drag it is throttled by the revision key.

/** Change summary vs. the imported data; recomputed only when the network changes. */
function updateOsmStatus(): void {
  $<HTMLElement>('#osm-actions').hidden = !editor.osm;
  if (!editor.osm) {
    osmStatus.textContent = '';
    osmStatusKey = '';
    return;
  }
  const key = String(editor.revision);
  if (key === osmStatusKey) return;
  osmStatusKey = key;
  const { summary } = editor.exportOsm();
  const w = summary.ways;
  const n = summary.nodes;
  osmStatus.textContent = hasChanges(summary)
    ? `${editor.osm.source}: ways ${w.modified} changed · ${w.created} new · ${w.deleted} deleted; nodes ${n.modified} moved · ${n.created} new · ${n.deleted} deleted`
    : `${editor.osm.source}: no edits yet`;
}

function importOsmText(text: string, source: string): void {
  try {
    const stats = editor.importOsm(text, source);
    fitView();
    toast(`Imported ${stats.roads} roads (${stats.segments} segments)${stats.skippedWays ? `, skipped ${stats.skippedWays} non-road ways` : ''}`);
  } catch (err) {
    toast(err instanceof OsmError ? `Can't import ${source}: ${err.message}` : `Can't import ${source}`);
    console.error(err);
  }
}

$('#btn-osm-import').addEventListener('click', () => {
  osmFileInput.value = '';
  osmFileInput.click();
});
osmFileInput.addEventListener('change', async () => {
  const file = osmFileInput.files?.[0];
  if (file) importOsmText(await file.text(), file.name);
});
$('#btn-osm-sample').addEventListener('click', () => importOsmText(SAMPLE_OSM, 'sample-town.osm'));
$('#btn-osm-reset').addEventListener('click', () => {
  if (confirm('Discard every edit and go back to the imported OpenStreetMap data? (You can undo this.)')) {
    editor.resetToOsm();
  }
});
$('#btn-osm-export').addEventListener('click', () => {
  const { xml, summary } = editor.exportOsm();
  const name = planFileName(planName(), '.osm');
  download(new Blob([xml], { type: 'application/xml' }), name);
  toast(`Exported ${name}${hasChanges(summary) ? '' : ' (no edits)'}`);
});

// ----- boot -------------------------------------------------------------------------------

loadSaved();
resize();
// Expose for debugging in the console.
Object.assign(window, { editor, camera, savePlan, exportPng, fitView });

// Collapsible sidebar sections: click (or Enter/Space on) a heading to fold its section; state persists.
{
  const KEY = 'roader.collapsed.v1';
  let saved: string[] = [];
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { /* ignore */ }
  const sections = [...document.querySelectorAll<HTMLElement>('aside section')].filter((s) => s.querySelector(':scope > h2'));
  const keyOf = (s: HTMLElement) => s.querySelector(':scope > h2')!.firstChild!.textContent!.trim();
  const persist = () => {
    try { localStorage.setItem(KEY, JSON.stringify(sections.filter((s) => s.classList.contains('collapsed')).map(keyOf))); } catch { /* storage unavailable */ }
  };
  for (const s of sections) {
    const h = s.querySelector<HTMLElement>(':scope > h2')!;
    h.tabIndex = 0;
    h.setAttribute('role', 'button');
    const sync = () => h.setAttribute('aria-expanded', String(!s.classList.contains('collapsed')));
    s.classList.toggle('collapsed', saved.includes(keyOf(s)));
    sync();
    const toggle = () => { s.classList.toggle('collapsed'); sync(); persist(); };
    h.addEventListener('click', toggle);
    h.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  }
}

// ----- settings page (#/settings) ---------------------------------------------------------

const settingsPage = $<HTMLElement>('#settings-page');
const sMessage = $<HTMLElement>('#s-message');
const sLotRows = $<HTMLElement>('#s-lot-rows');
const sSiteRows = $<HTMLElement>('#s-site-rows');

function say(text: string, error = false): void {
  sMessage.textContent = text;
  sMessage.classList.toggle('error', error);
}

/** A number input that applies live when valid (marked invalid otherwise) and snaps back on blur. */
function bindNumber(id: string, apply: (v: number) => boolean, current: () => number): () => void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener('input', () => {
    if (input.value === '') return;
    input.classList.toggle('invalid', !apply(Number(input.value)));
    scheduleSave();
  });
  input.addEventListener('change', () => {
    input.value = String(current());
    input.classList.remove('invalid');
  });
  return () => {
    if (document.activeElement !== input) input.value = String(current());
  };
}
function bindToggle(id: string, set: (on: boolean) => void, current: () => boolean): () => void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener('change', () => set(input.checked));
  return () => {
    input.checked = current();
  };
}

const settingsSyncers: (() => void)[] = [
  bindNumber('#s-grid-size', (v) => (v >= 1 && v <= 64 ? (editor.setGridSize(v), true) : false), () => editor.gridSize),
  bindNumber('#s-gap', (v) => editor.setParallelGap(v), () => editor.rules.parallelGap),
  bindNumber('#s-waterway', (v) => editor.setWaterwayWidth(v), () => editor.waterwayWidth),
  bindToggle('#s-snap', (on) => editor.setSnapEnabled(on), () => editor.snapEnabled),
  bindToggle('#s-grid', (on) => { editor.showGrid = on; editor.onChange(); }, () => editor.showGrid),
  bindToggle('#s-pair', (on) => editor.setPairOneWays(on), () => editor.pairOneWays),
  bindToggle('#s-outer', (on) => editor.setOuterRoads(on), () => editor.outerRoads),
  bindToggle('#s-towns', (on) => editor.setShowTowns(on), () => editor.showTowns),
  bindToggle('#s-districts', (on) => editor.setShowDistricts(on), () => editor.showDistricts),
  bindToggle('#s-lots', (on) => editor.setShowLots(on), () => editor.showLots),
];

function sizeRow(t: LotType, removable: boolean): HTMLElement {
  const row = document.createElement('div');
  row.className = 'size-row';
  row.dataset.id = t.id;
  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.background = t.color;
  const label = document.createElement('span');
  label.className = 'label';
  label.textContent = t.name;
  const mk = (which: 'frontage' | 'depth') => {
    const i = document.createElement('input');
    i.type = 'number';
    i.min = String(MIN_LOT_DIM);
    i.max = String(MAX_LOT_DIM);
    i.step = '1';
    i.dataset.dim = which;
    i.setAttribute('aria-label', `${t.name} ${which}`);
    return i;
  };
  const f = mk('frontage');
  const d = mk('depth');
  const commit = () => {
    const err = editor.setLotTypeSize(t.id, Number(f.value), Number(d.value));
    f.classList.toggle('invalid', !!err);
    d.classList.toggle('invalid', !!err);
    if (err) {
      say(err, true);
      syncLotRows(true);
    } else say(`${t.name}: ${f.value} × ${d.value} m`);
  };
  f.addEventListener('change', commit);
  d.addEventListener('change', commit);
  const unit = document.createElement('span');
  unit.className = 'unit';
  unit.textContent = '×';
  const m = document.createElement('span');
  m.className = 'unit';
  m.textContent = 'm';
  row.append(swatch, label, f, unit, d, m);
  if (removable) {
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.className = 'danger';
    rm.setAttribute('aria-label', `Remove ${t.name}`);
    rm.addEventListener('click', () => {
      const err = editor.removeSiteType(t.id);
      say(err ?? `Removed ${t.name}`, !!err);
    });
    row.append(rm);
  }
  return row;
}

let lotRowsKey = '';
/** Keep the lot/site tables in step with the registry: rebuilt when the set of types changes, values refreshed otherwise. */
function syncLotRows(force = false): void {
  const key = [...LOT_TYPES, ...SITE_TYPES].map((t) => t.id).join('|');
  if (key !== lotRowsKey || force) {
    lotRowsKey = key;
    sLotRows.replaceChildren(...LOT_TYPES.map((t) => sizeRow(t, false)));
    sSiteRows.replaceChildren(...SITE_TYPES.map((t) => sizeRow(t, true)));
    if (!SITE_TYPES.length) {
      const none = document.createElement('div');
      none.className = 'note';
      none.textContent = 'No sites. Add one below, or reset to restore the defaults.';
      sSiteRows.append(none);
    }
  }
  for (const t of [...LOT_TYPES, ...SITE_TYPES]) {
    const row = settingsPage.querySelector<HTMLElement>(`.size-row[data-id="${CSS.escape(t.id)}"]`);
    if (!row) continue;
    for (const [dim, v] of [['frontage', t.frontage], ['depth', t.depth]] as const) {
      const i = row.querySelector<HTMLInputElement>(`input[data-dim="${dim}"]`)!;
      if (document.activeElement !== i) i.value = String(v);
    }
  }
}

function syncSettings(): void {
  for (const s of settingsSyncers) s();
  syncLotRows();
}

$<HTMLFormElement>('#s-site-add').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $<HTMLInputElement>('#s-site-name');
  const r = editor.addSiteType({ name: name.value, frontage: Number($<HTMLInputElement>('#s-site-frontage').value), depth: Number($<HTMLInputElement>('#s-site-depth').value) });
  if ('error' in r) return say(r.error, true);
  say(`Added ${name.value.trim()}`);
  name.value = '';
});
$('#s-reset-lots').addEventListener('click', () => {
  if (!confirm('Reset every lot and site size to its default? Custom sites are removed and removed sites come back.')) return;
  resetLotConfig();
  editor.lotTypesReplaced();
  say('Lot and site sizes reset to defaults');
});

const ioPage = $<HTMLElement>('#io-page');
/** Hash routes: '#/settings' and '#/import-export' replace the map; anything else shows the editor. */
function route(): void {
  const on = location.hash === '#/settings';
  const io = location.hash === '#/import-export';
  document.body.classList.toggle('route-settings', on || io);
  settingsPage.hidden = !on;
  ioPage.hidden = !io;
  $('#nav-settings').classList.toggle('active', on);
  $('#nav-io').classList.toggle('active', io);
  $('#nav-editor').classList.toggle('active', !on && !io);
  if (on) syncSettings();
}
window.addEventListener('hashchange', route);
route();
