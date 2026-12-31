/**
 * Network Rail's full timetable, read for what usually runs at each station:
 * the companies that call there and the stations its trains go to directly
 * (owner, 2026-12-30: fill this in once from the timetable instead of
 * learning it from live boards).
 *
 * The input is the "NWR Schedule" data product (Rail Data Marketplace,
 * Network Rail, Open Government Licence 3.0): the daily full extract,
 * `CIF_ALL_FULL_DAILY_toc-full.json.gz`. One JSON record a line, in order:
 *
 *  - `JsonTimetableV1`: the header; `timestamp` (seconds) is when the
 *    extract was made, `Metadata.type` is `full`.
 *  - `TiplocV1`: every timing location and its station code (`crs_code`).
 *  - `JsonAssociationV1`: a train that divides (`VV`) or joins (`JJ`) another
 *    at a location (`date_indicator` `N`: the other train is the next day's).
 *  - `JsonScheduleV1`: one plan of one train (`CIF_train_uid`), valid between
 *    two dates on some days of the week. `CIF_stp_indicator` says what kind:
 *    `P` the permanent plan, `O` a short-term change to it, `N` a short-term
 *    train with no permanent plan, `C` a short-term cancellation.
 *  - `{"EOF":true}`.
 *
 * What is read: every ordinary date in a window ([windowFrom]: four weeks,
 * holidays left out, from the first Monday after the extract). For each train
 * and date, the plan in force by [pickPlan]: a short-term change that still
 * carries passengers by train wins over the permanent plan (a timetable
 * change brought in early), the permanent plan otherwise, and short-term
 * cancellations and bus replacements are ignored, since they are engineering
 * work, not what usually runs (measured 2026-12-30 against what learning had
 * seen on live boards: 97% of it found, with about a third more besides).
 *
 * A plan is kept when it carries passengers (`train_status` `P` or `1`), is
 * a train (not a bus, a rail replacement bus or a ship) and is not a charter
 * (no company code, or `ZZ`). Its calls are its public calls at our stations
 * (a public departure: somewhere to board; a public arrival: somewhere to get
 * off), plus, where a train divides or joins, the location it does so even
 * when no passenger may board or leave there (the Caledonian Sleeper divides
 * at Edinburgh), so the divide is found.
 *
 * Station codes: a location maps by its TIPLOC (`9100<TIPLOC>`, any member of
 * a station), else by its code, else by [CRS_ALIAS] or [TIPLOC_ALIAS] for
 * platforms filed under a code of their own. Counting dates, operators,
 * destinations and divides is railTimetable.ts ([buildRead]).
 *
 * Pure: the station lookup is passed in, so tests need no data.
 */

import { buildRead, Call, Journey, Link, TimetableRead } from './railTimetable';
import { isHolidayService } from '../../utils/bankHolidays';

/** Buses, rail replacement buses and ships: not trains. */
const NOT_TRAINS = new Set(['BS', 'BR', 'SS']);
/** Ordinary dates read: four of each day of the week. */
export const WINDOW_DAYS = 28;
const DAY_MS = 86_400_000;

/**
 * Platforms the timetable files under a station code of their own (measured
 * 2026-12-30): the Elizabeth line at Paddington and Liverpool Street, the high
 * level at St Pancras (HS1), Ebbsfleet and Stratford International, the
 * Overground at Highbury & Islington and Canonbury, Thameslink at Elephant &
 * Castle, the District line side at Upminster.
 */
export const CRS_ALIAS: Readonly<Record<string, string>> = {
    PDX: 'PAD', LSX: 'LST', SPX: 'STP', EBF: 'EBD', SDI: 'SFA',
    XHZ: 'HHY', XIC: 'CNN', ZEL: 'EPH', ZUM: 'UPM',
    // Aberdare's second platform: its trains also call at Aberdare's main code, so
    // nothing was missed, but unmapped it showed as a possibly new station (2026-12-31).
    XCB: 'ABA',
};
/** The latest `until` after the extract: under railStationReach's 240-day trust, over May to December (about 210 days). */
export const MAX_UNTIL_AFTER_EXTRACT_DAYS = 235;
/** Locations with no station code that are a station's platforms: Worcestershire Parkway's high level. */
export const TIPLOC_ALIAS: Readonly<Record<string, string>> = { WORCPHL: 'WOP' };

/** One plan of one train, as kept. */
export interface Plan {
    stp: string;
    start: string;
    end: string;
    /** Monday first, '1' where it runs. */
    days: string;
    toc: string;
    /** Null: not one kept (a bus, a charter, no passengers, a cancellation, no call at our stations). */
    calls: Call[] | null;
}

interface Assoc { main: string; assoc: string; tiploc: string; category: string; nextDay: boolean; start: string; end: string; days: string; stp: string }

export interface ScheduleRead {
    read: TimetableRead;
    /** When the extract was made (ms). */
    madeAt: number;
    /** The extract's own kind (`full`). */
    type: string;
    /** The dates read. */
    window: string[];
    /**
     * Until when what was read stands: the date most permanent plans end, the
     * next timetable change (the Saturday before it), at noon UTC. At most
     * 235 days after the extract (inside railStationReach's 240-day trust,
     * May to December being about 210); 90 days if no such date is found.
     */
    until: number;
    /** Timing locations in the extract, and those with a station code. */
    locations: { all: number; withCode: number };
    /** Public calls at a location with a station code that is not one of ours, by location: most first. */
    unmatched: Array<[string, number]>;
    /** Station code and timetable name of each [unmatched] location, for the station check. */
    unmatchedInfo: Map<string, { crs: string; name: string }>;
    /** Trains read whole (plans kept on at least one date). */
    trains: number;
}

/** 'YYYY-MM-DD' of a date string that may carry a time. */
const day = (s: unknown) => (typeof s === 'string' ? s.slice(0, 10) : '');
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** Monday 0 to Sunday 6. */
const weekdayOf = (d: string) => (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7;

/** [n] ordinary dates (holidays left out) from the first Monday on or after [from]. */
export function windowFrom(from: string, n = WINDOW_DAYS): string[] {
    let d = from;
    while (weekdayOf(d) !== 0) d = addDays(d, 1);
    const out: string[] = [];
    for (let guard = 0; out.length < n && guard < n * 3; guard++, d = addDays(d, 1)) {
        if (!isHolidayService(d)) out.push(d);
    }
    return out;
}

/** Whether [plan] is valid on [date]. */
export function runsOn(p: { start: string; end: string; days: string }, date: string): boolean {
    return p.start <= date && date <= p.end && p.days[weekdayOf(date)] === '1';
}

/**
 * The plan of one train in force on [date], or undefined: a kept short-term
 * plan (`O`, `N`) first, then the kept permanent one. Short-term
 * cancellations, and short-term plans that are not kept (a bus instead), are
 * engineering work and do not hide the permanent plan.
 */
export function pickPlan(plans: Plan[], date: string): Plan | undefined {
    let permanent: Plan | undefined;
    for (const p of plans) {
        if (!p.calls || !runsOn(p, date)) continue;
        if (p.stp === 'O' || p.stp === 'N') return p;
        if (p.stp === 'P' && !permanent) permanent = p;
    }
    return permanent;
}

/**
 * The divides and joins of one pair of trains in force on [date]: the
 * short-term ones (`O`, `N`) if any runs that day, else the permanent ones,
 * each place and kind once. Short-term cancellations were left out when read,
 * as for plans ([pickPlan]): engineering work does not undo the usual pattern.
 */
export function assocsInForce<T extends { stp: string; tiploc: string; category: string; nextDay: boolean; start: string; end: string; days: string }>(list: T[], date: string): T[] {
    const running = list.filter(a => runsOn(a, date));
    const short = running.filter(a => a.stp === 'O' || a.stp === 'N');
    const chosen = short.length ? short : running.filter(a => a.stp === 'P');
    const seen = new Set<string>();
    return chosen.filter(a => {
        const k = `${a.tiploc}|${a.category}|${a.nextDay}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
}

/** The station for a timetable location, from its TIPLOC and its code. */
export function stationOf(find: (idOrCrs: string) => string | undefined, tiploc: string, crs: string | undefined): string | undefined {
    return find(`9100${tiploc}`)
        ?? (crs ? find(crs) ?? (CRS_ALIAS[crs] ? find(CRS_ALIAS[crs]) : undefined) : undefined)
        ?? (TIPLOC_ALIAS[tiploc] ? find(TIPLOC_ALIAS[tiploc]) : undefined);
}

/**
 * Reads one extract, a line at a time. [find] gives our station id for an id
 * or a station code (RailStationService.get), or undefined. [window]: the
 * dates to read, by default [windowFrom] the extract's date.
 */
export async function readSchedule(
    lines: AsyncIterable<string> | Iterable<string>,
    find: (idOrCrs: string) => string | undefined,
    opts: { window?: string[] } = {},
): Promise<ScheduleRead> {
    let madeAt = 0, type = '';
    let window: string[] = opts.window ?? [];
    let first = '', last = '';
    const crsOf = new Map<string, string>();
    const nameOf = new Map<string, string>();
    let locations = 0;
    const assocs: Assoc[] = [];
    const assocAt = new Set<string>();
    const plans = new Map<string, Plan[]>();
    const unmatched = new Map<string, number>();
    const stationCache = new Map<string, string | null>();
    const station = (tpl: string) => {
        let id = stationCache.get(tpl);
        if (id === undefined) { id = stationOf(find, tpl, crsOf.get(tpl)) ?? null; stationCache.set(tpl, id); }
        return id ?? undefined;
    };
    const setWindow = () => {
        if (!window.length) window = windowFrom(new Date(madeAt || Date.now()).toISOString().slice(0, 10));
        first = window[0]; last = window[window.length - 1];
    };

    for await (const line of lines) {
        if (line.startsWith('{"JsonScheduleV1"')) {
            if (!first) setWindow();
            const s = JSON.parse(line).JsonScheduleV1;
            const start = day(s.schedule_start_date), end = day(s.schedule_end_date);
            if (end < first || start > last) continue;
            const uid = String(s.CIF_train_uid ?? '');
            if (!uid) continue;
            const seg = s.schedule_segment ?? {};
            const toc = typeof s.atoc_code === 'string' ? s.atoc_code : '';
            const stp = String(s.CIF_stp_indicator ?? '');
            let calls: Call[] | null = null;
            if (stp !== 'C' && (s.train_status === 'P' || s.train_status === '1')
                && !NOT_TRAINS.has(seg.CIF_train_category) && toc && toc !== 'ZZ') {
                const list: Call[] = [];
                let anyPublic = false;
                for (const l of seg.schedule_location ?? []) {
                    const tpl = String(l.tiploc_code ?? '');
                    const board = !!l.public_departure, alight = !!l.public_arrival;
                    const id = station(tpl);
                    if ((board || alight) && id) { list.push({ id, tpl, board, alight }); anyPublic = true; continue; }
                    if ((board || alight) && crsOf.has(tpl)) unmatched.set(tpl, (unmatched.get(tpl) ?? 0) + 1);
                    // Where it divides or joins: kept to find the divide, boarded by no one here.
                    if (assocAt.has(tpl)) list.push({ id: id ?? `@${tpl}`, tpl, board: false, alight: false });
                }
                if (anyPublic) calls = list;
            }
            const plan: Plan = { stp, start, end, days: String(s.schedule_days_runs ?? ''), toc, calls };
            const had = plans.get(uid);
            if (had) had.push(plan); else plans.set(uid, [plan]);
        } else if (line.startsWith('{"JsonAssociationV1"')) {
            if (!first) setWindow();
            const a = JSON.parse(line).JsonAssociationV1;
            const category = String(a.category ?? '');
            const ind = String(a.date_indicator ?? '');
            if (a.CIF_stp_indicator === 'C' || !['VV', 'JJ'].includes(category) || !['S', 'N'].includes(ind)) continue;
            const start = day(a.assoc_start_date), end = day(a.assoc_end_date);
            if (end < first || start > last) continue;
            const tiploc = String(a.location ?? '');
            assocs.push({ main: String(a.main_train_uid), assoc: String(a.assoc_train_uid), tiploc, category, nextDay: ind === 'N', start, end, days: String(a.assoc_days ?? ''), stp: String(a.CIF_stp_indicator ?? '') });
            assocAt.add(tiploc);
        } else if (line.startsWith('{"TiplocV1"')) {
            const t = JSON.parse(line).TiplocV1;
            locations++;
            if (typeof t.crs_code === 'string' && /^[A-Z]{3}$/.test(t.crs_code)) {
                crsOf.set(t.tiploc_code, t.crs_code);
                const name = t.tps_description ?? t.description;
                if (typeof name === 'string' && name) nameOf.set(t.tiploc_code, name);
            }
        } else if (line.startsWith('{"JsonTimetableV1"')) {
            const h = JSON.parse(line).JsonTimetableV1;
            madeAt = Number(h.timestamp) * 1000 || 0;
            type = String(h.Metadata?.type ?? '');
        }
    }
    if (!first) setWindow();

    // Each train on each date: the plan in force.
    const journeys = new Map<string, Journey>();
    const perDay = new Map<string, number>();
    const ends = new Map<string, number>();
    let trains = 0;
    for (const [uid, list] of plans) {
        let any = false;
        for (const d of window) {
            const p = pickPlan(list, d);
            if (!p) continue;
            any = true;
            journeys.set(`${uid}|${d}`, { ssd: d, toc: p.toc, calls: p.calls! });
            perDay.set(d, (perDay.get(d) ?? 0) + 1);
        }
        if (!any) continue;
        trains++;
        const permanent = list.find(p => p.stp === 'P' && p.calls && window.some(d => runsOn(p, d)));
        if (permanent && permanent.end > last) ends.set(permanent.end, (ends.get(permanent.end) ?? 0) + 1);
    }

    // Divides and joins, on each date both trains run: per pair of trains and
    // date, the ones in force by [assocsInForce] (a short-term one over the
    // permanent one, as for plans; PR #214 review).
    const links: Link[] = [];
    const byPair = new Map<string, Assoc[]>();
    for (const a of assocs) {
        const k = `${a.main}|${a.assoc}`;
        const had = byPair.get(k);
        if (had) had.push(a); else byPair.set(k, [a]);
    }
    for (const list of byPair.values()) {
        for (const d of window) {
            for (const a of assocsInForce(list, d)) {
                const main = `${a.main}|${d}`, other = `${a.assoc}|${a.nextDay ? addDays(d, 1) : d}`;
                if (journeys.has(main) && journeys.has(other)) links.push({ tiploc: a.tiploc, category: a.category, main, assoc: other });
            }
        }
    }

    const read = buildRead(journeys, perDay, links);
    const made = madeAt || Date.now();
    const top = [...ends].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0];
    const noon = (d: string) => Date.parse(`${d}T12:00:00Z`);
    // No lower bound: an extract made shortly before a change ends at that
    // change, not weeks past it (PR #214 review; `top` is always after the window).
    const until = top ? Math.min(noon(top), made + MAX_UNTIL_AFTER_EXTRACT_DAYS * DAY_MS) : made + 90 * DAY_MS;
    return {
        read, madeAt, type, window, until,
        locations: { all: locations, withCode: crsOf.size },
        unmatched: [...unmatched].sort((x, y) => y[1] - x[1]),
        unmatchedInfo: new Map([...unmatched.keys()].map(t => [t, { crs: crsOf.get(t) ?? '', name: nameOf.get(t) ?? t }])),
        trains,
    };
}
