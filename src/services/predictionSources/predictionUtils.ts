import { decodeRouteFromFirestore } from '../../utils/routeEncoding';
import { DataCacheService } from '../dataCacheService';
import { UNASSIGNED_PLATFORM_LABEL } from '../../utils/formatters';

/**
 * Filtering and direction-resolution rules shared by EVERY prediction
 * source. A train must be dropped (or bucketed) by the same rule no matter
 * which TfL product it was read from — otherwise switching a station
 * between sources would change what the user sees for reasons unrelated
 * to data quality. New sources (e.g. national-rail) must reuse these.
 */

// TfL's expectedArrival is computed from a prediction snapshot that can lag
// ~40-60s behind real time, so an approaching train routinely shows an
// expectedArrival slightly in the past while its timeToStation is still
// positive. 2 minutes is safely beyond that skew: anything older is a
// genuinely departed train TfL hasn't expired yet, not a live one.
// Must stay in lockstep with StationlySyncer's DataTransformationService.
export const DEPARTED_CUTOFF_MS = 2 * 60_000;

export function isLongDeparted(eta: string): boolean {
    if (!eta) return false;
    const etaMs = new Date(eta).getTime();
    return Number.isFinite(etaMs) && etaMs < Date.now() - DEPARTED_CUTOFF_MS;
}

// TfL only assigns platforms ~5–15 min before departure for these modes;
// far-future unplatformed predictions from them are noise, not real board data.
const LATE_PLATFORM_MODES = new Set(['overground', 'dlr', 'elizabeth-line']);

/** `platform` is the formatPlatform() output, not the raw TfL string.
 *  `modeName` is matched case-insensitively. */
export function isFarFutureUnassigned(modeName: string, platform: string, eta: string): boolean {
    if (!LATE_PLATFORM_MODES.has(modeName.toLowerCase())) return false;
    if (platform !== UNASSIGNED_PLATFORM_LABEL) return false;
    const etaMin = (new Date(eta).getTime() - Date.now()) / 60_000;
    return etaMin > 20;
}

/**
 * Strip TfL's station-name suffixes for board display ("Ealing Broadway
 * Underground Station" → "Ealing Broadway"). Shared by every prediction
 * source so the same destination never renders two different ways
 * depending on which TfL product it came from.
 */
export function cleanDestinationName(raw: string): string {
    return (raw || '')
        .replace(/ Underground Station/g, '')
        .replace(/ Station/g, '')
        .replace(/ DLR/g, '')
        .trim();
}

/**
 * At a terminus, the direction a train DEPARTS in is the one whose route
 * destinations do NOT include this station (trains leave towards the other
 * end of the line). Returns null when ambiguous (e.g. mid-line short
 * workings, loops, or no cached route) so callers can fall back.
 */
export function resolveDepartingDirection(naptanId: string, lineId: string): string | null {
    const route = DataCacheService.getRoute(lineId);
    const dirs: any[] = route?.directions || [];
    const away = dirs.filter(d =>
        !(d.destinations || []).some((dest: any) => dest.id === naptanId));
    return away.length === 1 ? (away[0].direction || null) : null;
}

/**
 * The direction in which [destinationNaptanId] lies AHEAD of this station on
 * the cached route sequences, or '' when it is ahead both ways (a loop), on
 * neither (off-route) or the sequences are not cached.
 *
 * This is exactly how the direction picker decides which destinations a
 * direction reaches (lineController: per-branch runs from the station), so a
 * train bucketed by it is on the board for the option whose destinations it
 * goes to. TfL's live `direction` labels do NOT always agree: on 2026-12-04
 * they called every Elizabeth line train "outbound" at Ilford, Seven Kings,
 * Romford and Stratford, and every Windrush train at Whitechapel and Surrey
 * Quays, so Paddington and Shenfield trains shared one board.
 */
export function routeDirectionAhead(lineId: string, here: string | Set<string>, destinationNaptanId?: string): string {
    if (!destinationNaptanId || destinationNaptanId === 'unknown') return '';
    const sequences = cachedSequences(lineId);
    if (!sequences) return '';
    const ids = typeof here === 'string' ? stationHereIds(here) : here;
    const hits = new Set<string>();
    for (const [direction, branches] of Object.entries(sequences)) {
        if (!Array.isArray(branches)) continue;
        for (const branch of branches) {
            if (!Array.isArray(branch)) continue;
            const at = branch.findIndex(id => ids.has(id));
            if (at >= 0 && branch.indexOf(destinationNaptanId, at + 1) > at) hits.add(direction.toLowerCase());
        }
    }
    return hits.size === 1 ? [...hits][0] : '';
}

/**
 * The ids that mean "this station" on a route sequence: the id itself plus
 * every stop in its station group (the picker uses the same group). Compute
 * once per request: it scans the station cache.
 *
 * ⚠️ Mirrored in the Syncer (RouteDirectionResolver.hereIds). Change both.
 */
export function stationHereIds(naptanId: string): Set<string> {
    const here = new Set<string>([naptanId]);
    DataCacheService.stationsInGroup(naptanId).forEach((s: any) => { if (s?.naptanId) here.add(s.naptanId); });
    return here;
}

/** Decoded sequences per cached route object, so a board build parses them once. */
const decodedSequences = new WeakMap<object, Record<string, string[][]> | null>();
function cachedSequences(lineId: string): Record<string, string[][]> | null {
    const route = DataCacheService.getRoute(lineId);
    if (!route || typeof route !== 'object') return null;
    if (!decodedSequences.has(route)) {
        const seq = decodeRouteFromFirestore(route)?.sequences;
        decodedSequences.set(route, seq && typeof seq === 'object' ? seq : null);
    }
    return decodedSequences.get(route) ?? null;
}

/**
 * Final direction for each Elizabeth line / Overground board row, from:
 *  - `routeDir`: where its destination lies ahead on the route (the picker's rule);
 *  - `liveDir`: TfL's live label (learned per destination / platform);
 *  - `towardsDir`: the route direction listing its destination (optional).
 *
 * The route answers first. TfL's live labels are only used for the rows the
 * route cannot place, and only after checking them against the rows it did
 * place on that line at this station:
 *  - they agree (or nothing to compare): used as they are;
 *  - they are consistently the reverse (Liverpool Street: the route says
 *    Shenfield-bound = inbound, live says outbound): used flipped;
 *  - they are mixed (Ilford: every train labelled "outbound"): not used;
 *    the later passes (same platform, line uniformity, terminus) decide.
 * Without this, a train the route could not place used the raw live label and
 * could land on the opposite board from trains going the same way.
 *
 * ⚠️ Mirrored in the Syncer (ElizabethOvergroundPredictionSource.resolveRowDirections).
 */
export function resolveRowDirections(rows: Array<{ lineId: string; routeDir: string; liveDir: string; towardsDir?: string; direction: string }>): void {
    const tally = new Map<string, { agree: number; disagree: number }>();
    for (const r of rows) {
        if (!r.routeDir || (r.liveDir !== 'inbound' && r.liveDir !== 'outbound')) continue;
        const t = tally.get(r.lineId) ?? { agree: 0, disagree: 0 };
        if (r.routeDir === r.liveDir) t.agree++; else t.disagree++;
        tally.set(r.lineId, t);
    }
    const live = (lineId: string, dir: string): string => {
        if (!dir) return '';
        const t = tally.get(lineId);
        if (!t || t.disagree === 0) return dir;
        if (t.agree > 0 || (dir !== 'inbound' && dir !== 'outbound')) return '';
        return dir === 'inbound' ? 'outbound' : 'inbound';
    };
    for (const r of rows) r.direction = r.routeDir || live(r.lineId, r.liveDir) || r.towardsDir || '';
}

/**
 * Resolve direction from the cached route definition: the direction whose
 * destination list contains this train's destination. Returns '' when
 * ambiguous (destination reachable both ways, mid-line short workings not
 * listed as a route terminus, or route not cached).
 */
export function resolveDirectionTowards(lineId: string, destinationNaptanId?: string): string {
    if (!destinationNaptanId) return '';
    const dirs: any[] = DataCacheService.getRoute(lineId)?.directions || [];
    const matching = dirs.filter(d =>
        (d.destinations || []).some((dest: any) => dest.id === destinationNaptanId));
    return matching.length === 1 ? (matching[0].direction || '') : '';
}

/**
 * TEMP: TfL publishes some Elizabeth line stations under two naptanIds. The
 * mainline/hub copy's `direction` field is largely empty and self-contradictory
 * (910GLIVST: 42 of 57 arrivals unlabelled, Gidea Park "inbound" vs Shenfield
 * "outbound" on the same Platform A); the low-level copy labels every train.
 * Read the good copy, keep publishing under the requested id.
 * Mirrors ELIZABETH_SOURCE in the Syncer — keep the two in step.
 */
const ELIZABETH_SOURCE: Record<string, { naptanId: string; name: string }> = {
    '910GLIVST': { naptanId: '910GLIVSTLL', name: 'London Liverpool Street' },
    '910GPADTON': { naptanId: '910GPADTLL', name: 'London Paddington' },
};

/** The naptanId to actually ask TfL for; unchanged when there is no alias. */
export function readNaptan(naptanId: string): string {
    return ELIZABETH_SOURCE[naptanId]?.naptanId || naptanId;
}

/** The display name to keep when aliased, so the swap is invisible to clients. */
export function aliasDisplayName(naptanId: string): string | undefined {
    return ELIZABETH_SOURCE[naptanId]?.name;
}
