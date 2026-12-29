/**
 * Fills in what usually runs at every National Rail station from National
 * Rail's timetable: the operators that call there (`railStationOperators`)
 * and the stations its trains go to directly (`railStationReach`). The same
 * stores learning fills (railStationOperators.ts, railStationReach.ts), so
 * setup knows a station on day one, at midnight and on Christmas Day, and
 * learning carries on adding to it (owner, 2026-12-25).
 *
 *   FIREBASE_KEY_PATH=<that environment's service account> \
 *     npx ts-node src/scripts/importRailTimetable.ts                           # dry run: what it would write
 *     npx ts-node src/scripts/importRailTimetable.ts --write --project <id>    # write
 *     ... --dir <folder>                                                        # default data/darwin
 *
 * On a server, after a build: `node dist/scripts/importRailTimetable.js ...`.
 *
 * The files: raildata.org.uk, "Darwin Timetable Files", Data files: the newest
 * `PPTimetable_<ts>_v8.xml.gz` and the `PPTimetable_<ts>_ref_v99.xml.gz` of the
 * same run, both in the folder. Each holds about two days (a rolling
 * snapshot); the dry run lists every date in it and how it was read
 * (railTimetable.ts): a whole day, a holiday or an edge.
 *
 * Import a weekday's, a Saturday's and a Sunday's file from an ordinary week:
 * after all three, within 35 days, a station missing from where a station's
 * trains go is trusted to have no direct trains, and setup greys it out.
 * Holidays (bank holidays, and Christmas Eve to 2 January) add operators and
 * destinations but never count as one of the three; a file holding only
 * holidays writes nothing. Before all three are read, and if the file's
 * divides and joins could not be read or under 90% of stations were found in
 * it, the import only adds: operators and destinations, never "no direct
 * trains".
 *
 * What is written, per station (merged, never replacing what learning holds):
 *  - operators: `ops.<code>`: the day read (kept 35 days from it, as learning's);
 *  - reach: `to.<station>`: the day read; `n.<station>` += trains a day, once
 *    per service date (`ttDays` remembers which dates were added); `tt.<kind>`:
 *    the day read, for each kind of day (weekday, saturday, sunday) imported.
 *    Every station in the index gets `tt`, even one with no trains that day:
 *    a station with no Sunday service has had its Sunday read too.
 *
 * Running servers see it within 10 minutes (station settings, setup) and 3
 * hours (search rows), or at once after a reload.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import * as admin from 'firebase-admin';
import { db } from '../config/firebase';
import { RAIL_COLLECTION } from '../models/railStation';
import { RailStationService } from '../services/railStationService';
import { readTimetable, tagsOf, attr, dayType, DayType, TimetableRead, USUAL_SHARE } from '../services/nationalRail/railTimetable';

const WRITE = process.argv.includes('--write');
/**
 * The fewest passenger trains a whole weekday in Great Britain can have, scaled
 * for a Saturday or a Sunday by [USUAL_SHARE]: fewer means a broken or partial file.
 */
const MIN_JOURNEYS = 12_000;
/** Fewer stations than this share with any train means the file's places were not matched to ours. */
const MIN_STATIONS_FOUND = 0.9;
/** Service dates kept in `ttDays`, to stop a re-import counting a day twice. */
const KEEP_TT_DAYS = 60;
const BATCH = 400;

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

function keyProject(): string {
    const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
}

/** The newest file in [dir] ending in [suffix]. */
function newest(dir: string, suffix: string): string {
    const hits = fs.readdirSync(dir).filter(f => f.endsWith(suffix)).sort();
    if (!hits.length) throw new Error(`no file ending in ${suffix} in ${dir}`);
    return path.join(dir, hits[hits.length - 1]);
}

function gunzipText(file: string): AsyncIterable<string> {
    const stream = fs.createReadStream(file).pipe(zlib.createGunzip());
    stream.setEncoding('utf8');
    return stream as AsyncIterable<string>;
}

/** TIPLOC -> CRS, from the reference file. */
async function crsByTiploc(file: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for await (const t of tagsOf(gunzipText(file))) {
        if (t.name !== 'LocationRef' || t.closing) continue;
        const tpl = attr(t.attrs, 'tpl');
        const crs = attr(t.attrs, 'crs');
        if (tpl && crs && /^[A-Z]{3}$/.test(crs)) out.set(tpl, crs);
    }
    return out;
}

/** Noon UTC on a service date: the "last seen" stamp a day's facts carry. */
const noonOf = (ssd: string) => Date.parse(`${ssd}T12:00:00Z`);

async function loadStations(): Promise<void> {
    const snap = await db.collection(RAIL_COLLECTION).get();
    RailStationService.replaceAll(snap.docs.map(d => ({ ...(d.data() as any), id: d.id })));
    if (RailStationService.size() < 2000) throw new Error(`only ${RailStationService.size()} rail stations in ${RAIL_COLLECTION}: seed them first`);
}

function summary(read: TimetableRead) {
    const name = (id: string) => RailStationService.get(id)?.shortName || RailStationService.get(id)?.name || id;
    for (const crs of ['KGX', 'STP', 'RDG', 'MIA', 'GTW', 'OXF', 'BHM', 'BCS']) {
        const id = RailStationService.idForCrs(crs);
        if (!id) continue;
        const ops = [...(read.operators.get(id) ?? [])].sort().join(' ');
        const top = [...(read.reach.get(id) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, 6)
            .map(([to, n]) => `${name(to)} ${n}`).join(', ');
        console.log(`  ${crs} ${name(id)}: operators ${ops || 'none'}; ${read.reach.get(id)?.size ?? 0} direct, most: ${top || 'none'}`);
    }
}

async function main() {
    const project = keyProject();
    if (WRITE && arg('project') !== project) {
        console.error(`refused: this key is for '${project}'; pass --project ${project}`);
        process.exit(2);
    }
    const dir = path.resolve(arg('dir') ?? path.join(process.cwd(), 'data', 'darwin'));
    const ttFile = newest(dir, '_v8.xml.gz');
    const refFile = newest(dir, '_ref_v99.xml.gz');
    console.log(`project ${project}, ${WRITE ? 'WRITE' : 'dry run'}\n  timetable ${path.basename(ttFile)}\n  reference ${path.basename(refFile)}`);

    await loadStations();
    const crsOf = await crsByTiploc(refFile);
    const toStation = (tpl: string) => RailStationService.get(`9100${tpl}`)?.id
        ?? (crsOf.has(tpl) ? RailStationService.get(crsOf.get(tpl)!)?.id : undefined);

    const read = await readTimetable(gunzipText(ttFile), toStation);
    const kinds = [...new Set(read.days.map(dayType))] as DayType[];
    console.log(`  ${RailStationService.size()} stations, ${crsOf.size} codes`);
    const said = { day: 'whole day, counted', holiday: 'holiday: adds operators and destinations, not counted', edge: 'edge of the snapshot: left out' };
    for (const d of read.dates) {
        const weekday = new Date(`${d.ssd}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
        console.log(`    ${d.ssd} ${weekday} ${String(d.trains).padStart(6)} trains  ${said[d.use]}`);
    }
    console.log(`  ${read.journeys} passenger trains on whole days (${kinds.join(', ') || 'none'}); ${read.operators.size} stations with operators; divides and joins ${read.associations.used} of ${read.associations.seen}`);
    if (read.days.length === 0) {
        const onlyHolidays = read.dates.some(d => d.use === 'holiday');
        throw new Error(onlyHolidays
            ? 'no ordinary day in this file, only holidays: nothing written. Import a file from an ordinary week.'
            : 'no whole day in this file: nothing written');
    }
    const fewest = read.days.reduce((sum, d) => sum + MIN_JOURNEYS * USUAL_SHARE[dayType(d)], 0);
    if (read.journeys < fewest) {
        throw new Error(`only ${read.journeys} trains over ${read.days.length} day(s), at least ${Math.round(fewest)} expected: not a whole timetable, nothing written`);
    }
    // Without divides and joins, a portion's stations would look unreachable
    // from before the split; with most stations missing, the timetable's places
    // were not matched to ours (a changed format or reference file). Either way:
    // add what was read, never trust what is missing.
    const linksOk = read.associations.seen > 0 && read.associations.used >= read.associations.seen * 0.5;
    const found = read.operators.size;
    const placesOk = found >= RailStationService.size() * MIN_STATIONS_FOUND;
    console.log(`  ${found} of ${RailStationService.size()} stations have trains in this file`);
    if (!linksOk) console.warn('  divides and joins not read: adding only, "no direct trains" stays as learning has it');
    if (!placesOk) console.warn(`  under ${MIN_STATIONS_FOUND * 100}% of stations found: adding only, "no direct trains" stays as learning has it`);
    const trustOk = linksOk && placesOk;
    summary(read);

    const latest = noonOf(read.days[read.days.length - 1]);
    const existing = new Map<string, string[]>();
    for (const doc of (await db.collection('railStationReach').select('ttDays').get()).docs) {
        const days = doc.get('ttDays');
        existing.set(doc.id, Array.isArray(days) ? days.filter((d: unknown): d is string => typeof d === 'string') : []);
    }

    let opsDocs = 0, reachDocs = 0, counted = 0;
    let batch = db.batch(), inBatch = 0;
    const commit = async () => { if (inBatch > 0 && WRITE) await batch.commit(); batch = db.batch(); inBatch = 0; };
    const put = async (collection: string, id: string, body: Record<string, unknown>) => {
        batch.set(db.collection(collection).doc(id), body, { merge: true });
        if (++inBatch >= BATCH) await commit();
    };

    for (const [id, codes] of read.operators) {
        const ops = Object.fromEntries([...codes].filter(c => /^[A-Z0-9]{2,3}$/.test(c)).map(c => [c, latest]));
        if (!Object.keys(ops).length) continue;
        await put('railStationOperators', id, { ops, updatedAt: Date.now(), ttAt: latest });
        opsDocs++;
    }
    for (const station of RailStationService.all()) {
        const id = station.id;
        const had = existing.get(id) ?? [];
        const fresh = read.days.filter(d => !had.includes(d));
        const body: Record<string, unknown> = { updatedAt: Date.now() };
        const reach = read.reach.get(id);
        if (reach && reach.size > 0) {
            body.to = Object.fromEntries([...reach.keys()].map(to => [to, latest]));
            // Trains a day, added once per service date: a re-run of the same file adds nothing.
            if (fresh.length > 0) {
                body.n = Object.fromEntries([...reach].map(([to, k]) => [to, admin.firestore.FieldValue.increment(k * fresh.length)]));
                counted++;
            }
        }
        if (trustOk) body.tt = Object.fromEntries(kinds.map(k => [k, latest]));
        body.ttDays = [...new Set([...had, ...read.days])].sort().slice(-KEEP_TT_DAYS);
        await put('railStationReach', id, body);
        reachDocs++;
    }
    await commit();
    console.log(`  ${WRITE ? 'wrote' : 'would write'} ${opsDocs} operator lists and ${reachDocs} reach records (${counted} with new train counts)`);
    if (!WRITE) console.log('  dry run: nothing written. Add --write --project <id> to write.');
}

main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
