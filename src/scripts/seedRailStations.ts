/**
 * Seeds the `railStations` collection (docs/national-rail/CONTRACT.md §2).
 * Replaces the July `seedNationalRailStations.ts`, which wrote TfL-shaped docs
 * into `stations`.
 *
 *   npx ts-node src/scripts/seedRailStations.ts                 # DRY RUN, offline
 *   npx ts-node src/scripts/seedRailStations.ts --write --project <id>         # write railStations
 *   npx ts-node src/scripts/seedRailStations.ts --cleanup-july --project <id>  # soft-delete the July docs
 *   ... --prod                                                  # required to touch stationly-prod
 *
 * `--project` must name the key's own project before anything is written, as
 * the other rail scripts (PR #208 review).
 *
 * DRY RUN never imports Firebase: it reads the station list and, for TfL twins
 * and inherited coordinates, the local SQLite replica (data/stationly.sqlite),
 * which may be stale. A real run reads those TfL docs from Firestore instead.
 *
 * ## Why the July clean-up is a SOFT delete
 * The replication listener only watches docs with `lastUpdatedTime` above its
 * checkpoint. A hard delete of an old doc is invisible to it, so every backend
 * would keep serving the July docs from SQLite. `deleted: true` plus a fresh
 * `lastUpdatedTime` is what `deltaSync` and the listener both act on.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildRailStations, RailStationSource, TflStationLookup } from '../services/railStationBuilder';
import { RAIL_COLLECTION, RailStation } from '../models/railStation';
import { batchStamp } from '../utils/batchStamp';

const args = new Set(process.argv.slice(2));
const WRITE = args.has('--write');
const CLEANUP = args.has('--cleanup-july');
const PROD_OK = args.has('--prod');
const PROJECT_ARG = (() => { const i = process.argv.indexOf('--project'); return i > 0 ? process.argv[i + 1] : undefined; })();
const SOURCE = path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'stations.json');
const LOCAL_SQLITE = path.resolve(process.cwd(), 'data', 'stationly.sqlite');
/** What the July seeder wrote into TfL collections (V2_PLAN §1, NATIONAL_RAIL_HANDOVER §1). */
const JULY_LINE_DOC = 'lines/national-rail';

function loadSources(): RailStationSource[] {
    const raw = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
    return raw.stations as RailStationSource[];
}

/** Every TfL id the builder may ask about: twins and inherited coordinates. */
function wantedTflIds(sources: RailStationSource[]): string[] {
    const ids = new Set<string>();
    for (const s of sources) { ids.add(`910G${s.tiploc}`); if (s.coordsFrom) ids.add(s.coordsFrom); }
    return [...ids];
}

async function localLookup(ids: string[]): Promise<{ lookup: TflStationLookup | null; julyIds: string[] }> {
    if (!fs.existsSync(LOCAL_SQLITE)) return { lookup: null, julyIds: [] };
    const sqlite3 = (await import('sqlite3')).default;
    const db = new sqlite3.Database(LOCAL_SQLITE, sqlite3.OPEN_READONLY);
    const all = (sql: string, p: any[] = []) => new Promise<any[]>((ok, ko) => db.all(sql, p, (e, r) => e ? ko(e) : ok(r)));
    const rows = await all(`SELECT id, lat, lon FROM stations WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const july = await all(`SELECT id FROM stations WHERE id LIKE '9100%'`);
    db.close();
    const map = new Map(rows.map(r => [r.id, { lat: r.lat, lon: r.lon }]));
    return { lookup: { get: id => map.get(id) }, julyIds: july.map(r => r.id) };
}

function report(docs: RailStation[], errors: string[], warnings: string[], sourceCount: number) {
    const members = docs.reduce((n, d) => n + d.memberIds.length, 0);
    console.log(`Source rows:        ${sourceCount}`);
    console.log(`Rail stations:      ${docs.length} (one per CRS; ${members} member ids)`);
    console.log(`Multi-member CRS:   ${docs.filter(d => d.memberIds.length > 1).length}`);
    console.log(`With coordinates:   ${docs.filter(d => d.lat !== undefined).length}`);
    console.log(`With a TfL twin:    ${docs.filter(d => d.tflTwinIds.length > 0).length}`);
    console.log(`Errors:             ${errors.length}`);
    errors.slice(0, 20).forEach(e => console.log(`  ✗ ${e}`));
    console.log(`Warnings:           ${warnings.length}`);
    warnings.forEach(w => console.log(`  ! ${w}`));
    for (const crs of ['CLJ', 'WAT', 'PAD', 'ABW']) {
        const d = docs.find(x => x.crs === crs);
        if (d) console.log(`\nSample ${crs}:\n${JSON.stringify(d, null, 2)}`);
    }
}

/**
 * The project the service-account key names, which is where config/firebase
 * writes, whatever FIRESTORE_PROJECT_ID says. Read after `.env`, as that file
 * does, so a key path set there counts (code review, 2026-12-22: the guard read
 * the env var before `.env` loaded and never looked at the key). Only
 * `project_id` is read.
 */
function keyProject(): string | null {
    try {
        const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
        const id = JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
        return typeof id === 'string' && id ? id : null;
    } catch {
        return null;
    }
}

async function main() {
    const sources = loadSources();
    const live = WRITE || CLEANUP;
    if (live) (await import('dotenv')).config();
    const project = live ? keyProject() : null;
    console.log(`\n=== railStations seed: ${live ? 'LIVE' : 'DRY RUN'} ${live ? `→ ${project ?? '(unknown project)'}` : '(offline)'} ===\n`);

    if (live && !project) {
        console.error('Refusing: no service-account key to say which project this writes to (FIREBASE_KEY_PATH).');
        process.exit(2);
    }
    if (live && PROJECT_ARG !== project) {
        console.error(`Refusing: this key is for '${project}'; pass --project ${project} to write there.`);
        process.exit(2);
    }
    if (live && project === 'stationly-prod' && !PROD_OK) {
        console.error('Refusing to write to stationly-prod without --prod.');
        process.exit(2);
    }

    if (!live) {
        const { lookup, julyIds } = await localLookup(wantedTflIds(sources));
        if (!lookup) console.log('(no local SQLite replica: TfL twins and inherited coordinates skipped)\n');
        const { docs, errors, warnings } = buildRailStations(sources, lookup, Date.now());
        report(docs, errors, warnings, sources.length);
        console.log(`\nJuly docs to soft-delete with --cleanup-july: ${julyIds.length} in stations (local replica) + ${JULY_LINE_DOC}`);
        julyIds.forEach(id => console.log(`  - stations/${id}`));
        process.exit(errors.length ? 1 : 0);
    }

    const { db } = await import('../config/firebase');
    const now = Date.now();

    if (WRITE) {
        const ids = wantedTflIds(sources);
        const map = new Map<string, { lat?: number; lon?: number }>();
        for (let i = 0; i < ids.length; i += 300) {
            const refs = ids.slice(i, i + 300).map(id => db.collection('stations').doc(id));
            const snaps = await db.getAll(...refs);
            snaps.forEach(s => { if (s.exists) map.set(s.id, { lat: s.get('lat'), lon: s.get('lon') }); });
        }
        const { docs, errors, warnings } = buildRailStations(sources, { get: id => map.get(id) }, now);
        report(docs, errors, warnings, sources.length);
        if (errors.length) { console.error('\nErrors: nothing written.'); process.exit(1); }
        for (let i = 0; i < docs.length; i += 400) {
            const batch = db.batch();
            // One stamp a batch, each later than the last, so a worker that
            // restarts between batches skips none (batchStamp; PR #208 review).
            const stamp = batchStamp();
            docs.slice(i, i + 400).forEach(d => batch.set(db.collection(RAIL_COLLECTION).doc(d.id), { ...d, lastUpdatedTime: stamp }));
            await batch.commit();
            console.log(`  wrote ${Math.min(i + 400, docs.length)}/${docs.length}`);
        }
    }

    if (CLEANUP) {
        const snap = await db.collection('stations')
            .where('__name__', '>=', '9100').where('__name__', '<', '9101').get();
        // In batches of 400, as the write above: Firestore takes at most 500
        // writes a batch, and the July seed left about 2,600 docs (code
        // review, 2026-12-22).
        const refs = snap.docs.map(d => d.ref);
        const line = db.doc(JULY_LINE_DOC);
        if ((await line.get()).exists) refs.push(line);
        for (let i = 0; i < refs.length; i += 400) {
            const batch = db.batch();
            const stamp = batchStamp();
            refs.slice(i, i + 400).forEach(ref => batch.set(ref, { deleted: true, lastUpdatedTime: stamp }, { merge: true }));
            await batch.commit();
        }
        console.log(`Soft-deleted ${snap.size} July station docs and ${JULY_LINE_DOC}.`);
    }
    process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
