/**
 * National Rail's timetable, read for what usually runs at each station: the
 * operators that call there and the stations its trains go to directly
 * (owner, 2026-12-25: setup must follow what runs at a station, not what is
 * on its board at that moment; a station set up at midnight, or a train that
 * runs only on Sundays, must not be missed).
 *
 * The input is Darwin's daily timetable file (`PPTimetable_<ts>_v8.xml.gz`,
 * Rail Data Marketplace, "Darwin Timetable Files"), read as a stream of tags
 * so neither a pretty-printed nor a one-line file is held in memory whole.
 * What is read (docs/NATIONAL_RAIL_HANDOVER.md §2.2 has the measured facts):
 *
 *  - `<Journey rid ssd toc trainCat isPassengerSvc>`: one service. Kept when
 *    it carries passengers and is a train (not a bus, a rail-replacement bus
 *    or a ship), is not a charter (a one-off excursion is not what usually
 *    runs), and is neither cancelled nor deleted.
 *  - `<OR>`, `<IP>`, `<DT>`: its public calls. A call with a public departure
 *    (`ptd`) is somewhere to board, one with a public arrival (`pta`)
 *    somewhere to get off; a call with neither, or cancelled, is not a call.
 *    `<PP>` (passing) and `<OPOR>`/`<OPIP>`/`<OPDT>` (operational) are not.
 *  - `<Association tiploc category>` with `<main rid>` and `<assoc rid>`: a
 *    train that divides (`VV`) or joins (`JJ`) at a place. The portion is its
 *    own Journey from (or to) that place, so without these a London train's
 *    portion to Littlehampton would not count as direct from London. Read
 *    both ways round, so it does not depend on which one is "main".
 *  - The file is a rolling snapshot over several service dates (`ssd`), the
 *    edges partly filled (King's Cross, July 2026: 1, 201, 167 and 4 trains
 *    over four dates). Each date is one of three ([TimetableDate]):
 *    - a whole day: at least [WHOLE_DAY_SHARE] of the fullest date's trains,
 *      each date first scaled by its kind of day's [USUAL_SHARE]. Without
 *      the scaling a Sunday, about 60% of a weekday's trains, could fall just
 *      under and never count, and Sunday-only trains would be missed;
 *    - a holiday (utils/bankHolidays.ts: a bank holiday, or Christmas Eve to
 *      2 January): its trains add operators and destinations, since they are
 *      real, but it is not counted as a day of the usual timetable, so it
 *      never stands in for a weekday, Saturday or Sunday read;
 *    - an edge: left out.
 *
 * Pure: the station mapping is passed in, so the import script
 * (src/scripts/importRailTimetable.ts) maps a timetable location the way
 * learning maps a board's (RailStationService.get), and tests need no data.
 */

import { isHolidayService } from '../../utils/bankHolidays';

/** Buses, rail-replacement buses and ships: not trains from here. */
const NOT_TRAINS = new Set(['BS', 'BR', 'SS']);
/** A date with fewer trains than this share of the fullest (both scaled by [USUAL_SHARE]) is a snapshot's edge, not a whole day. */
export const WHOLE_DAY_SHARE = 0.6;
const CALL_TAGS = new Set(['OR', 'IP', 'DT']);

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
    /** Station id -> the operator codes that call there (on [days] and holidays). */
    operators: Map<string, Set<string>>;
    /**
     * Station id -> station id -> trains a day going there directly: the
     * average over [days], rounded up. 0 where the only trains were on a holiday.
     */
    reach: Map<string, Map<string, number>>;
    /** Divides and joins seen in the file, and how many of them joined up two journeys we kept. */
    associations: { seen: number; used: number };
}

const ATTR_PATTERNS = new Map<string, RegExp>();

/** One attribute of a tag's attribute text. */
export function attr(attrs: string, name: string): string | undefined {
    let pattern = ATTR_PATTERNS.get(name);
    if (!pattern) { pattern = new RegExp(`(?:^|\\s)${name}="([^"]*)"`); ATTR_PATTERNS.set(name, pattern); }
    return attrs.match(pattern)?.[1];
}

/** Weekday, Saturday or Sunday, for a service date like 2026-12-28. */
export function dayType(ssd: string): DayType {
    const d = new Date(`${ssd}T12:00:00Z`).getUTCDay();
    return d === 0 ? 'sunday' : d === 6 ? 'saturday' : 'weekday';
}

export interface Tag { name: string; closing: boolean; selfClosing: boolean; attrs: string }

/** Every tag in a stream of text chunks (lines or blocks), in order. Comments and declarations are skipped. */
export async function* tagsOf(chunks: AsyncIterable<string> | Iterable<string>): AsyncGenerator<Tag> {
    let rest = '';
    for await (const chunk of chunks) {
        rest += chunk;
        let start = rest.indexOf('<');
        while (start >= 0) {
            const end = rest.indexOf('>', start);
            if (end < 0) break;
            const body = rest.slice(start + 1, end);
            start = rest.indexOf('<', end);
            if (body.startsWith('?') || body.startsWith('!')) continue;
            const closing = body.startsWith('/');
            const selfClosing = body.endsWith('/');
            const inner = body.slice(closing ? 1 : 0, selfClosing ? -1 : undefined).trim();
            const space = inner.search(/\s/);
            const name = space < 0 ? inner : inner.slice(0, space);
            // A namespace prefix (ns2:Journey) is not part of the name.
            yield { name: name.includes(':') ? name.slice(name.indexOf(':') + 1) : name, closing, selfClosing, attrs: space < 0 ? '' : inner.slice(space + 1) };
        }
        // Keep only what may hold an unfinished tag.
        const open = rest.lastIndexOf('<');
        rest = open >= 0 && rest.indexOf('>', open) < 0 ? rest.slice(open) : '';
    }
}

interface Call { id: string; tpl: string; board: boolean; alight: boolean }
interface Journey { ssd: string; toc: string; calls: Call[] }

/**
 * Reads one timetable file. [toStation] maps a timetable location (TIPLOC) to
 * a station id, or undefined for anything that is not one of our stations.
 */
export async function readTimetable(
    chunks: AsyncIterable<string> | Iterable<string>,
    toStation: (tpl: string) => string | undefined,
): Promise<TimetableRead> {
    const journeys = new Map<string, Journey>();
    const perDay = new Map<string, number>();
    const links: Array<{ tiploc: string; category: string; main?: string; assoc?: string }> = [];

    let current: { rid: string; journey: Journey } | null = null;
    let keep = false;
    let link: { tiploc: string; category: string; main?: string; assoc?: string } | null = null;

    const finish = () => {
        if (current && keep) {
            const calls = current.journey.calls;
            if (calls.length > 0) {
                journeys.set(current.rid, current.journey);
                perDay.set(current.journey.ssd, (perDay.get(current.journey.ssd) ?? 0) + 1);
            }
        }
        current = null;
        keep = false;
    };

    for await (const tag of tagsOf(chunks)) {
        if (tag.name === 'Journey') {
            if (tag.closing) { finish(); continue; }
            finish();
            const rid = attr(tag.attrs, 'rid') ?? '';
            const ssd = attr(tag.attrs, 'ssd') ?? '';
            const toc = attr(tag.attrs, 'toc') ?? '';
            keep = !!rid && /^\d{4}-\d{2}-\d{2}$/.test(ssd) && !!toc
                && attr(tag.attrs, 'isPassengerSvc') !== 'false'
                && !NOT_TRAINS.has(attr(tag.attrs, 'trainCat') ?? '')
                && attr(tag.attrs, 'isCharter') !== 'true'
                && attr(tag.attrs, 'can') !== 'true'
                && attr(tag.attrs, 'deleted') !== 'true';
            current = { rid, journey: { ssd, toc, calls: [] } };
            if (tag.selfClosing) finish();
            continue;
        }
        if (tag.name === 'Association') {
            if (tag.closing) { if (link) links.push(link); link = null; continue; }
            const deleted = attr(tag.attrs, 'isDeleted') === 'true' || attr(tag.attrs, 'isCancelled') === 'true';
            const category = attr(tag.attrs, 'category') ?? '';
            link = deleted || !['VV', 'JJ'].includes(category) ? null : { tiploc: attr(tag.attrs, 'tiploc') ?? '', category };
            if (tag.selfClosing) { link = null; }
            continue;
        }
        if (link && (tag.name === 'main' || tag.name === 'assoc') && !tag.closing) {
            const rid = attr(tag.attrs, 'rid');
            if (rid) link[tag.name] = rid;
            continue;
        }
        if (!current || !keep || tag.closing || !CALL_TAGS.has(tag.name)) continue;
        if (attr(tag.attrs, 'can') === 'true') continue;
        const board = attr(tag.attrs, 'ptd') !== undefined;
        const alight = attr(tag.attrs, 'pta') !== undefined;
        if (!board && !alight) continue;
        const tpl = attr(tag.attrs, 'tpl') ?? '';
        const id = toStation(tpl);
        if (!id) continue;
        const calls = (current as { rid: string; journey: Journey }).journey.calls;
        const last = calls[calls.length - 1];
        // One station under two locations in a row (a station with two TIPLOCs): one call.
        if (last && last.id === id) { last.board ||= board; last.alight ||= alight; last.tpl = tpl; continue; }
        calls.push({ id, tpl, board, alight });
    }
    finish();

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
            let set = operators.get(c.id);
            if (!set) { set = new Set(); operators.set(c.id, set); }
            set.add(j.toc);
        }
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
        // before it is the other one) and a join's ends there, whichever Darwin
        // calls "main". The way round with nothing before the place adds nothing.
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
