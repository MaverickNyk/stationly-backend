/**
 * Writes the website's station facts (docs/national-rail/PROJECT_PLAN.md Phase 6):
 *
 *   npx ts-node src/scripts/exportWebRailStations.ts
 *   npx ts-node src/scripts/exportWebRailStations.ts --out=/path/to/rail-stations.json
 *
 * Default output: ../StationlyUI/web/src/data/rail-stations.json, which is
 * checked in there; the website's build turns it into one page per station.
 *
 * Offline and read-only: the station list in this repo, plus the local SQLite
 * replica (data/stationly.sqlite) for inherited coordinates and the TfL
 * stations near each one. The replica may be a little stale; TfL stations and
 * their lines rarely change. Run it again when the station list changes.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildRailStations, RailStationSource } from '../services/railStationBuilder';
import { TflLineInfo, TflStop, webRailSnapshot } from '../services/nationalRail/webRailStations';
import { LINE_WEB_SLUGS } from '../controllers/webStatusController';

const SOURCE = path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'stations.json');
const LOCAL_SQLITE = path.resolve(process.cwd(), 'data', 'stationly.sqlite');
const DEFAULT_OUT = path.resolve(process.cwd(), '..', 'StationlyUI', 'web', 'src', 'data', 'rail-stations.json');
/** Rapid transit only: a bus stop outside the station is not "change here". */
const RAPID = new Set(['tube', 'dlr', 'elizabeth-line', 'overground', 'tram']);

function outPath(): string {
    const arg = process.argv.slice(2).find(a => a.startsWith('--out='));
    return arg ? path.resolve(arg.slice('--out='.length)) : DEFAULT_OUT;
}

/** "Waterloo Underground Station" → "Waterloo Underground"; "Hackney Central Rail Station" → "Hackney Central". */
export function tflName(commonName: string): string {
    return String(commonName ?? '').trim().replace(/\s+Rail Station$/i, '').replace(/\s+Station$/i, '').trim();
}

async function main() {
    if (!fs.existsSync(LOCAL_SQLITE)) throw new Error(`No local replica at ${LOCAL_SQLITE}`);
    const sources = JSON.parse(fs.readFileSync(SOURCE, 'utf8')).stations as RailStationSource[];

    const sqlite3 = (await import('sqlite3')).default;
    const db = new sqlite3.Database(LOCAL_SQLITE, sqlite3.OPEN_READONLY);
    const all = (sql: string, p: any[] = []) => new Promise<any[]>((ok, ko) => db.all(sql, p, (e, r) => e ? ko(e) : ok(r)));
    const tflRows = await all(`SELECT id, commonName, lat, lon, raw_data FROM stations WHERE id LIKE '940G%' OR id LIKE '910G%'`);
    const lineRows = await all(`SELECT id, modeName, raw_data FROM lines`);
    db.close();

    const coords = new Map(tflRows.map(r => [r.id, { lat: r.lat, lon: r.lon }]));
    const built = buildRailStations(sources, { get: id => coords.get(id) }, Date.now());
    if (built.errors.length) throw new Error(`Station list errors:\n${built.errors.join('\n')}`);

    const lineInfo: Record<string, TflLineInfo> = {};
    for (const r of lineRows) {
        if (!RAPID.has(r.modeName)) continue;
        let name = r.id;
        try { name = JSON.parse(r.raw_data)?.name || r.id; } catch { /* keep the id */ }
        lineInfo[r.id] = { name, mode: r.modeName, page: LINE_WEB_SLUGS[r.id] ?? null };
    }

    // One entry per TfL station name: lines merged, nearest coordinates kept per station page.
    const stops: TflStop[] = [];
    for (const r of tflRows) {
        if (typeof r.lat !== 'number' || typeof r.lon !== 'number') continue;
        let modes: Record<string, { lines?: Record<string, unknown> }> = {};
        try { modes = JSON.parse(r.raw_data)?.modes ?? {}; } catch { continue; }
        const lines = Object.entries(modes)
            .filter(([mode]) => RAPID.has(mode))
            .flatMap(([, m]) => Object.keys(m?.lines ?? {}))
            .filter(l => lineInfo[l]);
        if (lines.length) stops.push({ id: r.id, name: tflName(r.commonName), lat: r.lat, lon: r.lon, lines });
    }

    const made = new Date().toISOString().slice(0, 10);
    const { snapshot, errors } = webRailSnapshot(built.docs, stops, lineInfo, made);
    if (errors.length) throw new Error(`Snapshot errors:\n${errors.join('\n')}`);

    // Same-named TfL entries a few metres apart (one per mode) read as one place.
    for (const s of snapshot.stations) {
        const byName = new Map<string, { name: string; m: number; lines: string[] }>();
        for (const t of s.tfl) {
            const seen = byName.get(t.name);
            if (!seen) { byName.set(t.name, { ...t }); continue; }
            seen.m = Math.min(seen.m, t.m);
            seen.lines = [...new Set([...seen.lines, ...t.lines])].sort((a, b) => snapshot.lines[a].name.localeCompare(snapshot.lines[b].name));
        }
        s.tfl = [...byName.values()].sort((a, b) => a.m - b.m || a.name.localeCompare(b.name));
    }

    const out = outPath();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // One station per line: readable diffs when a station changes.
    const body = [
        '{',
        `"made":${JSON.stringify(snapshot.made)},`,
        `"count":${snapshot.count},`,
        `"lines":${JSON.stringify(snapshot.lines)},`,
        '"stations":[',
        snapshot.stations.map(s => JSON.stringify(s)).join(',\n'),
        ']}',
        '',
    ].join('\n');
    fs.writeFileSync(out, body);

    const withTfl = snapshot.stations.filter(s => s.tfl.length).length;
    console.log(`Stations: ${snapshot.count} (${snapshot.stations.filter(s => s.lat !== undefined).length} with coordinates, ${withTfl} with TfL nearby)`);
    console.log(`Lines:    ${Object.keys(snapshot.lines).length}`);
    console.log(`Wrote:    ${out} (${(body.length / 1024).toFixed(0)} KB)`);
    for (const crs of ['WAT', 'ZFD', 'BIT']) {
        const s = snapshot.stations.find(x => x.crs === crs);
        if (s) console.log(`Sample ${crs}: ${JSON.stringify(s)}`);
    }
}

if (require.main === module) {
    main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
