/**
 * Step 2 of 2: writes what buildRailTimetable.ts made to one project, only the
 * stations that changed (owner, 2026-12-30: "going forward only amend, and
 * read what is there from the backend's memory, not Firestore").
 *
 * Run on the server, beside its backend (the read is loopback only):
 *
 *   node dist/scripts/applyRailTimetable.js --data <file>                                 # dry run: what it would write
 *   node dist/scripts/applyRailTimetable.js --data <file> --write --project <id> [--prod]
 *   node dist/scripts/applyRailTimetable.js --which-project                               # the project this server's key is for
 *
 * What is there comes from the backend on this machine
 * (`GET /internal/rail-data`, --backend, default http://127.0.0.1:$PORT):
 * the copy every server holds in memory (railDataReplica.ts), so it costs no
 * Firestore read. --baseline-file <json> uses a saved copy instead (the same
 * shape, or a `before-` file: `{ railStationOperators, railStationReach }`).
 *
 * Compared per station, times left out (what the timetable says, not when it
 * was read): its companies; where its trains go, how many a day, and until
 * when it stands; anything else in the record (left by the learning this
 * replaced, or by hand) counts as a change, so the record is replaced whole.
 * Written:
 *  - each new or changed station, whole (not merged), stamped `updatedAt`
 *    and `lastUpdatedTime` (what the servers' copies follow);
 *  - each station there that the timetable does not have (a station with no
 *    trains in it has no company list), marked `deleted: true`, so every
 *    server's copy drops it. --keep-others keeps them.
 * Before writing, what was there is saved beside the data file
 * (`before-<project>-<time>.json`): a record to check against or to put a
 * station back by hand, not a one-step undo (to undo, apply the right data
 * file; only the stations that differ are written).
 *
 * Refused: data that is not this kind, or past its `until`; a backend that is
 * not synced; data whose stations are not the server's; a production project
 * without --prod; --write without --project naming the key's own project.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { batchStamp } from '../utils/batchStamp';
import { DATA_KIND, RailTimetableData } from './buildRailTimetable';
import { buildRailStations, RailStationSource } from '../services/railStationBuilder';

export const COLLECTIONS = ['railStationOperators', 'railStationReach'] as const;
export type Collection = typeof COLLECTIONS[number];
type Docs = Record<string, any>;
export type Baseline = Record<Collection, Docs>;
const BATCH = 400;
/**
 * Fields in one batch, at most: Firestore indexes every destination, so 400
 * big stations' records (Clapham Junction alone holds about 700 fields) ran
 * past its 10-minute limit (staging, 2026-12-30). About a minute's work.
 */
export const BATCH_FIELDS = 8_000;

/** [ids] in batches of at most [BATCH] records and about [BATCH_FIELDS] fields (one record over that goes alone). */
export function batchesOf(ids: string[], fields: (id: string) => number): string[][] {
    const out: string[][] = [];
    let cur: string[] = [], n = 0;
    for (const id of ids) {
        const f = fields(id);
        if (cur.length > 0 && (cur.length >= BATCH || n + f > BATCH_FIELDS)) { out.push(cur); cur = []; n = 0; }
        cur.push(id); n += f;
    }
    if (cur.length) out.push(cur);
    return out;
}
const fieldsOf = (doc: any) => 3 + Object.keys(doc?.ops ?? {}).length + Object.keys(doc?.to ?? {}).length + Object.keys(doc?.n ?? {}).length;
/** The share of the data's stations the server may not know before it is refused: the wrong station list. */
const MAX_UNKNOWN_STATIONS = 0.02;

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

/** JSON with every object's keys sorted, at every depth: equal records compare equal. */
function stable(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`;
    return JSON.stringify(v);
}

/** What a record says, times left out: equal when nothing a phone sees would change. */
export function shapeOf(name: Collection, doc: any): string {
    if (!doc || doc.deleted === true) return 'deleted';
    const { updatedAt, lastUpdatedTime, ...rest } = doc;
    if (name === 'railStationOperators') {
        const { ops, ...other } = rest;
        return stable({ ops: Object.keys(ops ?? {}).sort(), other });
    }
    // `tt` whole: a field beside `until` (left by learning or by hand) is a change too (PR #214 review).
    const { to, n, tt, ...other } = rest;
    return stable({ to: Object.keys(to ?? {}).sort(), n: n ?? {}, tt: tt ?? null, other });
}

export interface ApplyPlan { write: string[]; same: number; remove: string[] }

/** What applying [data] over [there] does to one collection. */
export function planFor(name: Collection, data: Docs, there: Docs, keepOthers: boolean): ApplyPlan {
    const write: string[] = [];
    let same = 0;
    for (const id of Object.keys(data).sort()) {
        if (shapeOf(name, there[id]) === shapeOf(name, data[id])) same++;
        else write.push(id);
    }
    const remove = keepOthers ? [] : Object.keys(there).filter(id => !(id in data) && there[id]?.deleted !== true).sort();
    return { write, same, remove };
}

/** Why [data] must not be applied over [there], or null. */
export function refusal(data: RailTimetableData, stations: string[], now: number): string | null {
    if (data?.kind !== DATA_KIND || data.v !== 1) return 'not a file made by buildRailTimetable.js';
    if (!(data.until > now)) return `this timetable stood until ${new Date(data.until).toISOString().slice(0, 10)}: build from a newer one`;
    const known = new Set(stations);
    const ids = Object.keys(data.railStationReach);
    const unknown = ids.filter(id => !known.has(id));
    if (stations.length === 0) return 'the server holds no rail stations';
    if (unknown.length > ids.length * MAX_UNKNOWN_STATIONS) return `${unknown.length} of the data's ${ids.length} stations are not the server's (${unknown.slice(0, 5).join(', ')}): a different station list`;
    return null;
}

/**
 * A saved copy (a `before-` file or the backend's answer) as what is there,
 * for a dry run away from the server. Its stations are this repo's list when
 * it is here, else the copy's own: never the data's, which would let a
 * different station list through refusal() (PR #214 review).
 */
function fromFile(file: string): { stations: string[]; there: Baseline } {
    const b = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    const there = { railStationOperators: b.railStationOperators ?? b.collections?.railStationOperators ?? {}, railStationReach: b.railStationReach ?? b.collections?.railStationReach ?? {} } as Baseline;
    const list = path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'stations.json');
    const stations = Array.isArray(b.stations) ? b.stations as string[]
        : fs.existsSync(list) ? buildRailStations(JSON.parse(fs.readFileSync(list, 'utf8')).stations as RailStationSource[], null, Date.now()).docs.map(st => st.id)
        : Object.keys(there.railStationReach);
    return { stations, there };
}

/** What the backend on this machine holds (loopback, the ingest secret): no Firestore read. */
export async function fromBackend(): Promise<{ stations: string[]; there: Baseline }> {
    const url = `${(arg('backend') ?? `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '')}/internal/rail-data`;
    const secret = process.env.LIVESTREAM_INGEST_SECRET;
    if (!secret) throw new Error('LIVESTREAM_INGEST_SECRET is not set: run this beside the backend, from its folder');
    const res = await fetch(url, { headers: { 'X-Internal-Secret': secret } });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`the backend said ${res.status}: ${body?.message ?? body?.error ?? ''}`);
    return { stations: body.stations ?? [], there: { railStationOperators: body.collections?.railStationOperators ?? {}, railStationReach: body.collections?.railStationReach ?? {} } };
}

function keyProject(): string {
    const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
}

async function main() {
    dotenv.config();
    // The project this server's key is for, as the write checks it (.env's FIREBASE_KEY_PATH included): ops/rail-timetable.sh asks first.
    if (has('which-project')) { console.log(keyProject()); return; }
    const file = arg('data');
    if (!file) { console.error('usage: applyRailTimetable.js --data <file> [--write --project <id>] [--prod] [--baseline-file <json>] [--keep-others]'); process.exit(2); }
    const data = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) as RailTimetableData;
    const write = has('write');
    // A dry run needs no key (it reads nothing from Firestore); a write needs this project's.
    const project = write ? keyProject() : (() => { try { return keyProject(); } catch { return '(no key)'; } })();
    if (write && arg('project') !== project) { console.error(`refused: this key is for '${project}'; pass --project ${project}`); process.exit(2); }
    if (write && /prod/i.test(project) && !has('prod')) { console.error(`refused: '${project}' looks like production: pass --prod as well`); process.exit(2); }

    const baselineFile = arg('baseline-file');
    const { stations, there } = baselineFile ? fromFile(baselineFile) : await fromBackend();
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    console.log(`project ${project}, ${write ? 'WRITE' : 'dry run'}: ${data.file}, made ${day(data.madeAt)}, dates ${data.window[0]} to ${data.window[data.window.length - 1]}, stands until ${day(data.until)}`);
    console.log(`  what is there: ${baselineFile ? path.basename(baselineFile) : 'from the backend (no Firestore read)'}, ${Object.keys(there.railStationOperators).length} company lists, ${Object.keys(there.railStationReach).length} destination records; ${stations.length} stations`);
    const why = refusal(data, stations, Date.now());
    if (why) { console.error(`refused: ${why}`); process.exit(2); }

    const plans = Object.fromEntries(COLLECTIONS.map(name => [name, planFor(name, data[name], there[name], has('keep-others'))])) as Record<Collection, ApplyPlan>;
    for (const name of COLLECTIONS) {
        const p = plans[name];
        console.log(`  ${name}: ${p.write.length} new or changed, ${p.same} the same, ${p.remove.length} ${has('keep-others') ? 'kept' : 'to remove'} (not in the timetable)`);
    }
    // The data's stations against the server's (refusal() stops a different list; this shows small gaps).
    const serverSet = new Set(stations), dataIds = Object.keys(data.railStationReach);
    const onlyServer = stations.filter(id => !(id in data.railStationReach)), onlyData = dataIds.filter(id => !serverSet.has(id));
    console.log(`  stations: ${dataIds.length} in the data, ${stations.length} on the server; ${onlyServer.length} only on the server${onlyServer.length ? ` (${onlyServer.slice(0, 5).join(', ')})` : ''}, ${onlyData.length} only in the data${onlyData.length ? ` (${onlyData.slice(0, 5).join(', ')})` : ''}`);
    // A few stations, for a person to check. The station list ships in src/,
    // which production's deploy leaves out: then the check is skipped.
    const list = path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'stations.json');
    const sources = fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, 'utf8')).stations as RailStationSource[] : [];
    const byCrs = new Map(buildRailStations(sources, null, Date.now()).docs.map(st => [st.crs, st.id]));
    for (const crs of ['KGX', 'CLJ', 'PAD', 'HOH', 'AVM', 'BBS']) {
        const id = byCrs.get(crs);
        if (!id) continue;
        const was = there.railStationReach[id]?.to ?? {}, now = data.railStationReach[id]?.to ?? {};
        const ops0 = Object.keys(there.railStationOperators[id]?.ops ?? {}).sort().join(' '), ops1 = Object.keys(data.railStationOperators[id]?.ops ?? {}).sort().join(' ');
        const added = Object.keys(now).filter(k => !(k in was)).length, gone = Object.keys(was).filter(k => !(k in now)).length;
        if (data.railStationReach[id]) console.log(`    ${crs} ${id}: companies ${ops0 || 'none'} -> ${ops1 || 'none'}; destinations ${Object.keys(was).length} -> ${Object.keys(now).length} (+${added}, -${gone})`);
    }
    const writes = COLLECTIONS.reduce((sum, name) => sum + plans[name].write.length + plans[name].remove.length, 0);
    console.log(`  ${write ? 'writing' : 'would write'} ${writes} records, reading none`);
    if (!write) { console.log('  dry run: nothing written. Add --write --project <id> to write.'); return; }

    const backup = path.join(path.dirname(path.resolve(file)), `before-${project}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(backup, JSON.stringify(there));
    console.log(`  what was there saved to ${backup}`);

    const { db } = await import('../config/firebase');
    for (const name of COLLECTIONS) {
        const ref = db.collection(name), p = plans[name];
        let done = 0;
        for (const ids of batchesOf(p.write, id => fieldsOf(data[name][id]))) {
            const batch = db.batch();
            // One stamp a batch, each later than the last (batchStamp): what the servers' copies follow.
            const now = batchStamp();
            for (const id of ids) batch.set(ref.doc(id), { ...data[name][id], updatedAt: now, lastUpdatedTime: now });
            await batch.commit();
            done += ids.length;
            if (p.write.length > BATCH) console.log(`    ${name}: ${done} of ${p.write.length}`);
        }
        for (let i = 0; i < p.remove.length; i += BATCH) {
            const batch = db.batch();
            const now = batchStamp();
            // Marked, not deleted: a server's copy hears a delete only as a change.
            for (const id of p.remove.slice(i, i + BATCH)) batch.set(ref.doc(id), { deleted: true, updatedAt: now, lastUpdatedTime: now });
            await batch.commit();
        }
        console.log(`  ${name}: wrote ${p.write.length}, removed ${p.remove.length}`);
    }
    console.log('  done: servers pick it up within minutes, no restart.');
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
