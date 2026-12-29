/**
 * Regenerates `crs-index.json` and `*.expected.json` from the fixtures, using
 * the TypeScript transform. Run after a deliberate rule change, review the
 * diff, then copy the folder to StationlySyncer
 * `src/test/resources/nationalrail/` so the Java twin is held to the same output.
 *
 *     npx ts-node src/tests/fixtures/nationalRail/make-expected.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildRailStations } from '../../../services/railStationBuilder';
import { transformBoard } from '../../../services/nationalRail/nationalRailTransform';

const dir = __dirname;
const source = JSON.parse(fs.readFileSync(path.resolve(dir, '../../../data/nationalRail/stations.json'), 'utf8')).stations;
const { docs } = buildRailStations(source, null, 0);
const byCrs = new Map(docs.map(d => [d.crs, d.id]));

const boards = fs.readdirSync(dir).filter(f => /-board\.json$/.test(f)).sort();
const wanted = new Set<string>();
for (const f of boards) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of text.matchAll(/"crs":\s*"([A-Z?]{3})"/g)) wanted.add(m[1]);
}
const index: Record<string, string> = {};
[...wanted].sort().forEach(crs => { const id = byCrs.get(crs); if (id) index[crs] = id; });
fs.writeFileSync(path.join(dir, 'crs-index.json'), JSON.stringify(index, null, 2) + '\n');

for (const f of boards) {
    const board = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const out = transformBoard(board, index[board.crs], crs => index[crs]);
    fs.writeFileSync(path.join(dir, f.replace('-board.json', '.expected.json')), JSON.stringify(out, null, 2) + '\n');
    console.log(`${f} → ${out.lines['national-rail'].dirs.all.preds.length} departures`);
}
