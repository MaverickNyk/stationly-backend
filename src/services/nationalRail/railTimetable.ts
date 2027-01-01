/**
 * What usually runs at each National Rail station, from journeys already
 * read out of Network Rail's full timetable (railSchedule.ts): the operators
 * that call there to pick up or set down, and the stations its trains go to
 * directly, through a divide or join too (owner, 2026-12-25: setup must
 * follow what runs at a station, not what is on its board at that moment).
 *
 * Each service date read is one of three ([TimetableDate]):
 *  - a whole day: at least [WHOLE_DAY_SHARE] of the fullest date's trains,
 *    each date first scaled by its kind of day's [USUAL_SHARE], so a whole
 *    Sunday (about 60% of a weekday's trains) still counts and Sunday-only
 *    trains are not missed;
 *  - a holiday (utils/bankHolidays.ts: a bank holiday, or Christmas Eve to
 *    2 January): its trains add operators and destinations, since they are
 *    real, but it is not counted as a day of the usual timetable;
 *  - an edge: left out.
 *
 * TfL's own trains (Overground, Elizabeth line, Tube: tflRunTrains.ts) add
 * their operator, which the rule leaving a TfL-only station to its TfL boards
 * reads, but no destination: rail boards do not show them, so a place only
 * they reach would be a destination with an empty board (owner, 2027-01-01).
 *
 * Pure: no Firestore, no network; tests need no data.
 */

import { isHolidayService } from '../../utils/bankHolidays';
import { isTflRun } from './tflRunTrains';

/** A date with fewer trains than this share of the fullest (both scaled by [USUAL_SHARE]) is a snapshot's edge, not a whole day. */
export const WHOLE_DAY_SHARE = 0.6;

export type DayType = 'weekday' | 'saturday' | 'sunday';

/**
 * Roughly the share of a weekday's trains each kind of day runs in Great
 * Britain. Generous on purpose: it only has to keep a whole Saturday or Sunday
 * from looking like a snapshot's edge next to a weekday.
 */
export const USUAL_SHARE: Record<DayType, number> = { weekday: 1, saturday: 0.85, sunday: 0.6 };

/** How one service date in the file was read. */
export interface TimetableDate {
    ssd: string;
    /** Passenger trains on that date in the file. */
    trains: number;
    /** `day`: counted; `holiday`: adds operators and destinations only; `edge`: left out. */
    use: 'day' | 'holiday' | 'edge';
}

export interface TimetableRead {
    /** The service dates read as whole days of the usual timetable, oldest first. */
    days: string[];
    /** Every service date in the file and how it was read, oldest first. */
    dates: TimetableDate[];
    /** Passenger trains on [days]. */
    journeys: number;
    /** Station id -> the operator codes that call there (on [days] and holidays), TfL's own included. */
    operators: Map<string, Set<string>>;
    /**
     * Station id -> station id -> National Rail trains a day going there
     * directly (TfL's own left out): the average over [days], rounded up. 0
     * where the only trains were on a holiday.
     */
    reach: Map<string, Map<string, number>>;
    /** Divides and joins seen in the file, and how many of them joined up two journeys we kept. */
    associations: { seen: number; used: number };
}

/** Weekday, Saturday or Sunday, for a service date like 2026-12-28. */
export function dayType(ssd: string): DayType {
    const d = new Date(`${ssd}T12:00:00Z`).getUTCDay();
    return d === 0 ? 'sunday' : d === 6 ? 'saturday' : 'weekday';
}

/**
 * A call at one of our stations: [board] somewhere to get on, [alight]
 * somewhere to get off. Neither: a stop no one boards or leaves at, kept
 * only where a train divides or joins (railSchedule.ts), so the divide is
 * found; it serves no one and adds no operator or destination.
 */
export interface Call { id: string; tpl: string; board: boolean; alight: boolean }
/** One train on one service date: its operator code and its public calls at our stations, in order. */
export interface Journey { ssd: string; toc: string; calls: Call[] }
/** A divide (`VV`) or join (`JJ`) at [tiploc] between two journeys, by their keys. */
export interface Link { tiploc: string; category: string; main?: string; assoc?: string }

/**
 * What runs at each station, from journeys already read (railSchedule.ts).
 * [journeys] is keyed by any id unique per train and date (a train's uid and
 * date); [links] name journeys by the same keys; [perDay] counts the
 * journeys on each service date.
 */
export function buildRead(journeys: Map<string, Journey>, perDay: Map<string, number>, links: Link[]): TimetableRead {
    // Each date held against the fullest ordinary one, both scaled to a
    // weekday's worth; a holiday is judged by the calendar, not by its trains.
    const scaled = (ssd: string, n: number) => n / USUAL_SHARE[dayType(ssd)];
    const fullest = Math.max(0, ...[...perDay].filter(([d]) => !isHolidayService(d)).map(([d, n]) => scaled(d, n)));
    const dates: TimetableDate[] = [...perDay].map(([ssd, trains]): TimetableDate => ({
        ssd, trains,
        use: isHolidayService(ssd) ? 'holiday' : fullest > 0 && scaled(ssd, trains) >= fullest * WHOLE_DAY_SHARE ? 'day' : 'edge',
    })).sort((a, b) => a.ssd.localeCompare(b.ssd));
    const days = dates.filter(d => d.use === 'day').map(d => d.ssd);
    const whole = new Set(days);
    const holiday = new Set(dates.filter(d => d.use === 'holiday').map(d => d.ssd));
    /** 1: a train of the usual timetable, counted; 0: a holiday's, there but not counted; undefined: left out. */
    const weightOf = (ssd: string) => whole.has(ssd) ? 1 : holiday.has(ssd) ? 0 : undefined;

    const operators = new Map<string, Set<string>>();
    const counted = new Map<string, Map<string, number>>();
    const addPair = (from: string, to: string, seen: Set<string>, weight: number) => {
        if (from === to) return;
        const key = `${from}>${to}`;
        if (seen.has(key)) return;
        seen.add(key);
        let m = counted.get(from);
        if (!m) { m = new Map(); counted.set(from, m); }
        m.set(to, (m.get(to) ?? 0) + weight);
    };
    /** Every board-here, get-off-later pair along [calls]. */
    const along = (calls: Call[], seen: Set<string>, weight: number) => {
        for (let i = 0; i < calls.length; i++) {
            if (!calls[i].board) continue;
            for (let j = i + 1; j < calls.length; j++) if (calls[j].alight) addPair(calls[i].id, calls[j].id, seen, weight);
        }
    };

    let kept = 0;
    // Each train's pairs are kept only where a divide or join needs them (to
    // add just the pairs that cross it): most trains never divide or join.
    const linked = new Set(links.flatMap(l => [l.main, l.assoc]).filter((x): x is string => !!x));
    const pairsOf = new Map<string, Set<string>>();
    for (const [rid, j] of journeys) {
        const weight = weightOf(j.ssd);
        if (weight === undefined) continue;
        kept += weight;
        for (const c of j.calls) {
            // A call no one boards or leaves at (kept only to find a divide or join) is not one the company serves.
            if (!c.board && !c.alight) continue;
            let set = operators.get(c.id);
            if (!set) { set = new Set(); operators.set(c.id, set); }
            set.add(j.toc);
        }
        // TfL's own: its company, but no destinations (the header).
        if (isTflRun(j.toc)) continue;
        const seen = new Set<string>();
        along(j.calls, seen, weight);
        if (linked.has(rid)) pairsOf.set(rid, seen);
    }

    // Divides and joins: through the place they divide or join, one train.
    let used = 0;
    for (const l of links) {
        const main = l.main ? journeys.get(l.main) : undefined;
        const assoc = l.assoc ? journeys.get(l.assoc) : undefined;
        const weight = main ? weightOf(main.ssd) : undefined;
        if (!main || !assoc || weight === undefined) continue;
        const at = (calls: Call[]) => calls.findIndex(c => c.tpl === l.tiploc);
        const iMain = at(main.calls);
        const iAssoc = at(assoc.calls);
        if (iMain < 0 || iAssoc < 0) continue;
        // One of TfL's own: matched, so counted as used (the build's check that
        // the file's divides and joins were read), but it reaches nothing a
        // rail board shows.
        if (isTflRun(main.toc) || isTflRun(assoc.toc)) { used++; continue; }
        const seen = pairsOf.get(l.main!) ?? new Set<string>();
        const theirs = pairsOf.get(l.assoc!) ?? new Set<string>();
        /** From before the place on one to the place and after on the other: only pairs that cross it. */
        const cross = (before: Call[], after: Call[]) => {
            for (const c of before) {
                if (!c.board) continue;
                for (const d of after) if (d.alight && !theirs.has(`${c.id}>${d.id}`)) addPair(c.id, d.id, seen, weight);
            }
        };
        // Both ways round: a divide's portion starts at the place (so the train
        // before it is the other one) and a join's ends there, whichever the
        // timetable calls "main". The way round with nothing before the place adds nothing.
        cross(main.calls.slice(0, iMain), assoc.calls.slice(iAssoc));
        cross(assoc.calls.slice(0, iAssoc), main.calls.slice(iMain));
        used++;
    }

    const reach = new Map<string, Map<string, number>>();
    for (const [from, m] of counted) {
        reach.set(from, new Map([...m].map(([to, n]) => [to, Math.ceil(n / Math.max(1, days.length))])));
    }
    return { days, dates, journeys: kept, operators, reach, associations: { seen: links.length, used } };
}
