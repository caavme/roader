/**
 * Report inaccessible roads, highways and districts in a map.
 *
 *   npm run accessibility -- [file] [--json]
 *
 * `file` is an OSM XML/Overpass JSON file or a Roader plan file; defaults to the bundled sample
 * town. Exits with status 1 when anything is inaccessible.
 */
import { readFileSync } from 'node:fs';
import { analyzeAccessibility, formatReport } from '../src/model/accessibility';
import { importOsm } from '../src/model/osm';
import { parsePlan } from '../src/model/planFile';
import type { RoadNetwork } from '../src/model/network';

const args = process.argv.slice(2);
const json = args.includes('--json');
const file = args.find((a) => !a.startsWith('--')) ?? 'public/samples/sample-town.osm';
const text = readFileSync(file, 'utf8');

let net: RoadNetwork;
if (file.endsWith('.json') || file.endsWith('.roader')) net = parsePlan(text).network;
else net = importOsm(text, file).network;

const report = analyzeAccessibility(net);
console.log(json ? JSON.stringify(report, null, 2) : formatReport(net, report));
process.exit(report.roads.length || report.districts.length ? 1 : 0);
