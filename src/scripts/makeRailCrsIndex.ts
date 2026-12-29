/**
 * Writes the full CRS → station id index the Syncer bundles
 * (StationlySyncer `src/main/resources/nationalrail/rail-crs-index.json`).
 *
 * The Syncer needs it to call LDBWS by CRS for a subscribed `9100…` id and to
 * turn every calling point's CRS into our id (the "calling at" filter). It is
 * built from the SAME source and builder as the `railStations` seed, so the two
 * cannot disagree; `nationalRail.test.ts` fails if the bundled copy drifts.
 *
 *     npx ts-node src/scripts/makeRailCrsIndex.ts [--out=<path>]
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildRailStations } from '../services/railStationBuilder';

export function railCrsIndex(): Record<string, string> {
    const source = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../data/nationalRail/stations.json'), 'utf8')).stations;
    const { docs } = buildRailStations(source, null, 0);
    const index: Record<string, string> = {};
    [...docs].sort((a, b) => a.crs.localeCompare(b.crs)).forEach(d => { index[d.crs] = d.id; });
    return index;
}

if (require.main === module) {
    const outArg = process.argv.find(a => a.startsWith('--out='));
    const out = outArg ? outArg.slice(6)
        : path.resolve(__dirname, '../../../StationlySyncer/src/main/resources/nationalrail/rail-crs-index.json');
    const index = railCrsIndex();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(index) + '\n');
    console.log(`${Object.keys(index).length} stations → ${out}`);
}
