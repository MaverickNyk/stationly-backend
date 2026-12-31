import { RailDataReplica } from './railDataReplica';
import { RailStationService } from '../railStationService';

/**
 * Which stations a rail station's trains go to directly, from Network Rail's
 * full timetable (scripts/buildRailTimetable.ts): every station a train can be
 * boarded here for and left at, through a divide or join too, so a station
 * set up at midnight, or a train that runs only on Sundays, is not missed
 * (owner, 2026-12-24).
 *
 * Firestore `railStationReach/{stationId}`: `{ to: { stationId: madeAt },
 * n: { stationId: trainsPerDay }, tt: { until } }` (records written before
 * 2026-12-31 also carry `tt.weekday`, `saturday` and `sunday`, unused). `n` ranks the suggestions ("where most trains from here go").
 * `tt.until` is the next timetable change: until then a station missing from
 * `to` can be called "no direct trains" ([timetableComplete]); past it, if
 * the next timetable is not applied, the app goes back to hinting only.
 * `timetable: true`, written by hand, also counts. Written only by
 * scripts/applyRailTimetable.ts; every server reads its own copy in memory
 * (RailDataReplica).
 */

export interface ReachDoc {
    to: Record<string, number>;
    n: Record<string, number>;
    /** Whether a station missing from [to] can be called "no direct trains". */
    timetable: boolean;
}

/** A stored destination record, malformed fields left out. */
export function reachDocOf(data: any, now: number = Date.now()): ReachDoc {
    const to: Record<string, number> = {};
    for (const [id, at] of Object.entries(data?.to || {})) {
        if (typeof at === 'number' && Number.isFinite(at)) to[id] = at;
    }
    const n: Record<string, number> = {};
    for (const [id, count] of Object.entries(data?.n || {})) {
        if (typeof count === 'number' && Number.isFinite(count)) n[id] = count;
    }
    return { to, n, timetable: data?.timetable === true || timetableComplete(data?.tt, now) };
}

/**
 * The furthest off a timetable's `tt.until` is believed: 240 days, over the
 * longer of the two runs (May to December is about 210 days, December to May
 * about 155). Was 200, which cut a May load's trust a week short (2026-12-31).
 */
export const MAX_UNTIL_DAYS = 240;
const MAX_UNTIL_MS = MAX_UNTIL_DAYS * 86_400_000;

/**
 * Whether the timetable a record came from still stands at [now]: not past
 * its `until` (the next timetable change), and that not further off than a
 * timetable runs. Only then does a station missing from it mean no direct trains.
 */
export function timetableComplete(tt: unknown, now: number): boolean {
    if (!tt || typeof tt !== 'object') return false;
    const until = (tt as Record<string, unknown>).until;
    return typeof until === 'number' && Number.isFinite(until) && until >= now && until <= now + MAX_UNTIL_MS;
}

export interface Reach {
    /** Station ids reached directly, sorted. */
    to: string[];
    /**
     * Where most trains go, most first, up to [TOP]: for the suggestions.
     * [weight] is how many trains go there next to the busiest of them, 0 to
     * 1 (1 for the busiest), for the bar under each.
     */
    top: Array<{ id: string; name: string; weight: number }>;
    /** The same [weight] for every station reached that has trains counted, by id. */
    weights: Record<string, number>;
    /** Whether a station missing from [to] can be called "no direct trains". */
    confident: boolean;
    /**
     * Kept for apps that read it (CONTRACT.md): 1 while the timetable stands,
     * 0 otherwise. It was the share of the week a learned station had been watched.
     */
    coverage: number;
}

export class RailStationReach {
    static readonly TOP = 12;
    static now: () => number = () => Date.now();

    /** Where [stationId]'s trains go directly. With nothing known, empty and not confident. */
    static get(stationId: string): Reach {
        const raw = RailDataReplica.docs.railStationReach.get(stationId);
        const doc = raw ? reachDocOf(raw, this.now()) : { to: {}, n: {}, timetable: false };
        const ids = Object.keys(doc.to).sort();
        const count = (id: string) => doc.n[id] ?? 0;
        const counted = ids.filter(id => count(id) > 0);
        // Next to the busiest, so the bars read the same at a big station and a small one.
        const most = counted.reduce((m, id) => Math.max(m, count(id)), 0);
        const weight = (id: string) => most > 0 ? Math.round(count(id) / most * 100) / 100 : 0;
        const top = [...counted]
            .sort((a, b) => count(b) - count(a) || a.localeCompare(b))
            .slice(0, this.TOP)
            .map(id => { const st = RailStationService.get(id); return { id, name: st?.shortName || st?.name || '', weight: weight(id) }; })
            .filter(t => t.name);
        return {
            to: ids,
            top,
            weights: Object.fromEntries(counted.map(id => [id, weight(id)])),
            confident: doc.timetable,
            coverage: doc.timetable ? 1 : 0,
        };
    }

    /** How many stations [id]'s own trains go to directly, for ranking suggestions and search: 0 when unknown. */
    static sizeOf(id: string): number {
        const to = RailDataReplica.docs.railStationReach.get(id)?.to;
        if (!to || typeof to !== 'object') return 0;
        let n = 0;
        for (const at of Object.values(to)) if (typeof at === 'number' && Number.isFinite(at)) n++;
        return n;
    }
}
