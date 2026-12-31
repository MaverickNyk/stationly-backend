/**
 * Step 1 of 2: turns Network Rail's full timetable into the data every
 * National Rail station's setup reads, as one file (owner, 2026-12-30: fill it
 * from the timetable once, instead of learning it from live boards). No
 * Firestore, no National Rail calls: the stations come from the station list
 * in this repo (src/data/nationalRail/stations.json, the same list
 * seedRailStations.ts writes).
 *
 *   node dist/scripts/buildRailTimetable.js --file <CIF_ALL_FULL_DAILY_toc-full.json.gz> [--out <file>]
 *
 * The file: raildata.org.uk, "NWR Schedule" (Network Rail), Data files, the
 * newest `CIF_ALL_FULL_DAILY_toc-full.json.gz` (about 150 MB; unzipped works
 * too). How it is read: services/nationalRail/railSchedule.ts. The output
 * (default data/rail-timetable/rail-timetable-<extract date>.json) is applied
 * to a project by applyRailTimetable.ts, step 2: the same file to staging
 * first, then to production.
 *
 * What it holds, per station:
 *  - `railStationOperators/{id}`: `ops.{code}`: the companies that call there;
 *  - `railStationReach/{id}`: `to.{station}`: where its trains go directly,
 *    `n.{station}`: trains a day going there (the ranking setup shows), and
 *    `tt`: the timetable it was read from, trusted until `tt.until` (the next
 *    timetable change), so a station missing from `to` means no direct trains.
 *    Every station gets one, even with no trains: that is what it says.
 * Times in `ops` and `to` are when the extract was made.
 *
 * Refused (nothing written) when the extract is not a full one, holds fewer
 * trains a day than Great Britain runs, finds under 90% of our stations, or
 * its divides and joins could not be matched.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { buildRailStations, RailStationSource } from '../services/railStationBuilder';
import { RailStationService } from '../services/railStationService';
import { readSchedule, ScheduleRead } from '../services/nationalRail/railSchedule';
import { dayType, USUAL_SHARE } from '../services/nationalRail/railTimetable';

/** The fewest passenger trains a whole weekday in Great Britain can have (a Saturday or Sunday scaled by [USUAL_SHARE]). */
export const MIN_JOURNEYS = 12_000;
export const MIN_STATIONS_FOUND = 0.9;
export const MIN_LINKS_MATCHED = 0.9;
export const DATA_KIND = 'stationly-rail-timetable';

export interface RailTimetableData {
    kind: typeof DATA_KIND;
    v: 1;
    madeAt: number;
    builtAt: number;
    window: string[];
    until: number;
    file: string;
    counts: Record<string, number>;
    /** What the timetable says about the station list itself (stationCheck): not written anywhere, read by the load script. */
    stationCheck?: StationCheck;
    railStationOperators: Record<string, { ops: Record<string, number> }>;
    railStationReach: Record<string, { to: Record<string, number>; n: Record<string, number>; tt: Record<string, number> }>;
}

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

/**
 * The file's lines, gunzipped when it ends in .gz. A read or gunzip error
 * (a cut-short download, a file that cannot be read) rejects the loop that
 * reads them, so it reaches main()'s catch rather than ending the process
 * from a stream nobody listens to (PR #214 review).
 */
export async function* linesOf(file: string): AsyncGenerator<string> {
    const input = fs.createReadStream(file);
    let text: import('stream').Readable = input;
    if (file.endsWith('.gz')) {
        const gunzip = zlib.createGunzip();
        input.on('error', e => gunzip.destroy(e));
        text = input.pipe(gunzip);
    }
    text.setEncoding('utf8');
    let rest = '';
    try {
        for await (const chunk of text as AsyncIterable<string>) {
            const parts = (rest + chunk).split('\n');
            rest = parts.pop() ?? '';
            for (const line of parts) yield line.endsWith('\r') ? line.slice(0, -1) : line;
        }
        if (rest) yield rest.endsWith('\r') ? rest.slice(0, -1) : rest;
    } finally {
        input.destroy();
    }
}

/** A place in the timetable with passengers and a station code that our list does not have, nor lists as not National Rail. */
export interface NewStationCode { tiploc: string; crs: string; name: string; calls: number }
export interface StationCheck {
    /** Possibly new stations: a person decides (refreshRailStations.ts --add, or notNationalRail.json). */
    newCodes: NewStationCode[];
    /** Our stations with no trains in the dates read: closed for works, seasonal, or gone. Reported only. */
    noTrains: Array<{ id: string; crs: string; name: string }>;
}

/** Where the not-National-Rail list lives (run from the repo, as for stations.json): the stops a person has judged are not ours. */
export const NOT_RAIL_FILE = path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'notNationalRail.json');

/** Ids (9100 + TIPLOC) a person has judged not National Rail. Throws when the list is missing: an empty one would report every Metro stop as new. */
export function notRailIds(file = NOT_RAIL_FILE): Set<string> {
    return new Set(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).stops ?? {}));
}

/**
 * Compares the timetable's stations with ours (owner, 2026-12-31: "it should
 * update any new stations"; report and stop, a person decides). A new code is
 * one with passenger calls in the dates read, not placed at any of our
 * stations and not in [notRail].
 */
export function stationCheck(s: ScheduleRead, ours: Array<{ id: string; crs: string; shortName: string }>, notRail: Set<string>): StationCheck {
    const newCodes = s.unmatched
        .filter(([tpl]) => !notRail.has(`9100${tpl}`))
        .map(([tpl, calls]) => ({ tiploc: tpl, crs: s.unmatchedInfo.get(tpl)?.crs ?? '', name: s.unmatchedInfo.get(tpl)?.name ?? tpl, calls }));
    const noTrains = ours.filter(st => !s.read.operators.has(st.id)).map(st => ({ id: st.id, crs: st.crs, name: st.shortName }));
    return { newCodes, noTrains };
}

/** Why [s] must not be applied, or null. */
export function refusal(s: ScheduleRead, stations: number): string | null {
    const { read } = s;
    if (s.type !== 'full') return `this extract is '${s.type || 'unknown'}', not 'full': use CIF_ALL_FULL_DAILY_toc-full`;
    // No header date: the window and every stamp would be guessed (PR #214 review).
    if (!(s.madeAt > 0)) return 'the extract has no date in its header (JsonTimetableV1): download it again';
    if (read.days.length < s.window.length * 0.9) return `only ${read.days.length} of ${s.window.length} dates read whole`;
    const fewest = read.days.reduce((sum, d) => sum + MIN_JOURNEYS * USUAL_SHARE[dayType(d)], 0);
    if (read.journeys < fewest) return `only ${read.journeys} trains over ${read.days.length} days, at least ${Math.round(fewest)} expected`;
    if (read.operators.size < stations * MIN_STATIONS_FOUND) return `only ${read.operators.size} of ${stations} stations have trains: the timetable's places were not matched to ours`;
    const { seen, used } = read.associations;
    if (seen === 0 || used < seen * MIN_LINKS_MATCHED) return `divides and joins matched ${used} of ${seen}`;
    return null;
}

/** The records to write, from what was read. Every station gets a reach record. */
export function recordsOf(s: ScheduleRead, stationIds: string[]): Pick<RailTimetableData, 'railStationOperators' | 'railStationReach'> {
    const at = s.madeAt;
    // Trusted to say "no direct trains" until the next timetable change (railStationReach.ts).
    const tt = { until: s.until };
    const railStationOperators: RailTimetableData['railStationOperators'] = {};
    for (const [id, codes] of [...s.read.operators].sort((a, b) => a[0].localeCompare(b[0]))) {
        const ops = Object.fromEntries([...codes].filter(c => /^[A-Z0-9]{2,3}$/.test(c)).sort().map(c => [c, at]));
        if (Object.keys(ops).length) railStationOperators[id] = { ops };
    }
    const railStationReach: RailTimetableData['railStationReach'] = {};
    for (const id of [...stationIds].sort()) {
        const reach = [...(s.read.reach.get(id) ?? new Map<string, number>())].sort((a, b) => a[0].localeCompare(b[0]));
        railStationReach[id] = {
            to: Object.fromEntries(reach.map(([to]) => [to, at])),
            n: Object.fromEntries(reach.map(([to, k]) => [to, k])),
            tt: { ...tt },
        };
    }
    return { railStationOperators, railStationReach };
}

async function main() {
    const file = arg('file');
    if (!file) { console.error('usage: buildRailTimetable.js --file <CIF_ALL_FULL_DAILY_toc-full.json.gz> [--out <file>]'); process.exit(2); }
    const started = Date.now();
    const sources = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'src', 'data', 'nationalRail', 'stations.json'), 'utf8')).stations as RailStationSource[];
    const built = buildRailStations(sources, null, started);
    if (built.errors.length) throw new Error(`station list: ${built.errors.slice(0, 5).join('; ')}`);
    RailStationService.replaceAll(built.docs);
    const find = (key: string) => RailStationService.get(key)?.id;

    const s = await readSchedule(linesOf(path.resolve(file)), find);
    const { read } = s;
    const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const name = (id: string) => RailStationService.get(id)?.shortName || id;
    console.log(`${path.basename(file)}: ${s.type} extract made ${new Date(s.madeAt).toISOString()}`);
    console.log(`  ${s.locations.all} locations (${s.locations.withCode} with a station code), ${RailStationService.size()} of our stations`);
    console.log(`  dates ${s.window[0]} to ${s.window[s.window.length - 1]} (${s.window.length}, holidays left out), ${read.days.length} read whole`);
    console.log(`  ${read.journeys} trains (${Math.round(read.journeys / Math.max(1, read.days.length))} a day), ${read.operators.size} stations with trains, divides and joins ${read.associations.used} of ${read.associations.seen}`);
    console.log(`  trusted until ${date(s.until)} (the next timetable change)`);
    const links = [...read.reach.values()].reduce((sum, m) => sum + m.size, 0);
    console.log(`  ${links} direct station-to-station links`);
    for (const crs of ['KGX', 'CLJ', 'PAD', 'STP', 'EUS', 'GLC', 'BHM', 'RMF', 'HOH', 'WOP']) {
        const id = RailStationService.idForCrs(crs);
        if (!id) continue;
        const top = [...(read.reach.get(id) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([to, k]) => `${name(to)} ${k}`).join(', ');
        console.log(`    ${crs} ${name(id)}: ${[...(read.operators.get(id) ?? [])].sort().join(' ') || 'no companies'}; ${read.reach.get(id)?.size ?? 0} direct; most a day: ${top || 'none'}`);
    }
    const check = stationCheck(s, RailStationService.all().map(st => ({ id: st.id, crs: st.crs ?? '', shortName: st.shortName })), notRailIds());
    const missing = check.noTrains.map(st => `${st.crs} ${st.name}`);
    console.log(`  ${missing.length} stations with no trains in these dates${missing.length ? `: ${missing.slice(0, 25).join(', ')}${missing.length > 25 ? ', ...' : ''}` : ''}`);
    console.log(`  ${check.newCodes.length} possibly new stations (passengers, a station code, not in our list or notNationalRail.json)${check.newCodes.length ? ':' : ''}`);
    for (const c of check.newCodes.slice(0, 40)) console.log(`    ${c.crs || '---'} ${c.name} (TIPLOC ${c.tiploc}, ${c.calls} calls)`);
    if (check.newCodes.length > 40) console.log(`    ... and ${check.newCodes.length - 40} more`);

    const why = refusal(s, RailStationService.size());
    if (why) { console.error(`refused: ${why}. Nothing written.`); process.exit(1); }

    const records = recordsOf(s, RailStationService.all().map(st => st.id));
    const data: RailTimetableData = {
        kind: DATA_KIND, v: 1, madeAt: s.madeAt, builtAt: Date.now(), window: s.window, until: s.until, file: path.basename(file),
        stationCheck: check,
        counts: {
            trains: read.journeys, days: read.days.length, links, stationsWithTrains: read.operators.size,
            operatorRecords: Object.keys(records.railStationOperators).length, reachRecords: Object.keys(records.railStationReach).length,
        },
        ...records,
    };
    const out = path.resolve(arg('out') ?? path.join(process.cwd(), 'data', 'rail-timetable', `rail-timetable-${date(s.madeAt)}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(data));
    console.log(`  wrote ${out} (${Math.round(fs.statSync(out).size / 1024)} KB): ${data.counts.operatorRecords} company lists, ${data.counts.reachRecords} destination records, in ${Math.round((Date.now() - started) / 1000)} s`);
    console.log('  next: applyRailTimetable.js --data <that file> (dry run first)');
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error(e?.stack ?? e); process.exit(1); });
}
