import { RailStation } from '../models/railStation';

/**
 * In-memory National Rail station index. Filled by DataCacheService from
 * SQLite at boot and from the `railStations` replication target afterwards.
 *
 * No Firestore or SQLite import here on purpose: the whole class is pure state
 * plus lookups, so tests drive it with `replaceAll` and never touch I/O.
 */
/**
 * How far the station step looks for train stations before anything is typed:
 * 30 miles (owner, 2026-12-21), so someone far from a station still sees the
 * nearest ones on first open. Nearest first, at most `RAIL_NEARBY_LIMIT`.
 * Env: `RAIL_NEARBY_RADIUS_M`, `RAIL_NEARBY_LIMIT`.
 */
export const RAIL_NEARBY_DEFAULTS = { radiusM: 48_280, limit: 50 } as const;

function envNumber(name: string, fallback: number, env: NodeJS.ProcessEnv): number {
    const raw = (env[name] ?? '').trim();
    const n = Number(raw);
    return raw !== '' && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
export const railNearbyRadiusM = (env: NodeJS.ProcessEnv = process.env) => envNumber('RAIL_NEARBY_RADIUS_M', RAIL_NEARBY_DEFAULTS.radiusM, env);
export const railNearbyLimit = (env: NodeJS.ProcessEnv = process.env) => Math.min(envNumber('RAIL_NEARBY_LIMIT', RAIL_NEARBY_DEFAULTS.limit, env), 50);

/** One station in [RailStationService.index]: id, name, CRS, latitude, longitude. */
/**
 * `[id, name, crs, lat, lon]`, and for a station with TfL stops at the same
 * place a sixth cell: their ids (`RailInterchange.twinIds`). Builds from before
 * it read the first five and keep working.
 */
export type RailIndexRow = [string, string, string, number, number] | [string, string, string, number, number, string[]];
/** The TfL ids at each station, and a key that changes when they do. */
export interface RailIndexTwins {
    key: string;
    of: (railId: string) => string[] | undefined;
    /** Stations only TfL's own trains call at (NationalRailSelection.onlyTflModes): left out, as a rail board there repeats the TfL ones. */
    tflOnly?: (railId: string) => boolean;
}
export interface RailIndex { v: 1; count: number; stations: RailIndexRow[] }

export class RailStationService {
    private static byId = new Map<string, RailStation>();
    /** Every member NaPTAN id → canonical id. */
    private static memberToId = new Map<string, string>();
    private static byCrs = new Map<string, string>();
    /** Folded search text per canonical id. */
    private static searchText = new Map<string, string>();
    /** Bumped on every change, so what is built from the stations knows to rebuild. */
    private static version = 0;
    private static indexMemo: { key: string; body: RailIndex } | null = null;

    static put(station: RailStation): void {
        if (!station?.id) return;
        this.version++;
        this.remove(station.id);
        this.byId.set(station.id, station);
        for (const m of station.memberIds?.length ? station.memberIds : [station.id]) this.memberToId.set(m, station.id);
        this.memberToId.set(station.id, station.id);
        if (station.crs) this.byCrs.set(station.crs.toUpperCase(), station.id);
        this.searchText.set(station.id, fold(`${station.shortName} ${station.name} ${station.locality ?? ''}`));
    }

    static remove(id: string): void {
        const old = this.byId.get(id);
        if (!old) return;
        this.version++;
        this.byId.delete(id);
        for (const [m, target] of this.memberToId) if (target === id) this.memberToId.delete(m);
        if (old.crs && this.byCrs.get(old.crs.toUpperCase()) === id) this.byCrs.delete(old.crs.toUpperCase());
        this.searchText.delete(id);
    }

    /** Test and bulk-load hook. */
    static replaceAll(stations: RailStation[]): void {
        this.version++;
        this.byId.clear(); this.memberToId.clear(); this.byCrs.clear(); this.searchText.clear();
        stations.forEach(s => { if (!s.deleted) this.put(s); });
    }

    static size(): number { return this.byId.size; }

    /**
     * Every National Rail station's place, for the home banner's "National Rail
     * near you" (UX and product review, 2026-12-26). The phone finds the nearest
     * itself, so its location never leaves it: a nearby search from home would
     * send it unasked, and the request log keeps query strings. The same for
     * everyone, so it can be cached anywhere. Left out: stations without a place,
     * and those the app shows as TfL (Elizabeth line or Overground only), which
     * are not a National Rail station to someone choosing one. Built once per
     * change to the stations. Rows are [id, name as setup shows it, CRS, lat, lon],
     * the place to 5 decimals (about a metre).
     */
    static index(twins?: RailIndexTwins): RailIndex {
        const key = `${this.version}|${twins?.key ?? ''}`;
        if (this.indexMemo?.key === key) return this.indexMemo.body;
        const round = (n: number) => Math.round(n * 1e5) / 1e5;
        const stations = [...this.byId.values()]
            .filter(s => hasCoords(s) && !s.tflOnly && !twins?.tflOnly?.(s.id))
            .sort((a, b) => a.id.localeCompare(b.id))
            .map(s => {
                const row: RailIndexRow = [s.id, s.shortName || s.name, s.crs, round(s.lat!), round(s.lon!)];
                const ids = twins?.of(s.id);
                return ids && ids.length > 0 ? [...row, ids] as RailIndexRow : row;
            });
        const body: RailIndex = { v: 1, count: stations.length, stations };
        this.indexMemo = { key, body };
        return body;
    }

    /** Changes whenever the stations do: for what is worked out from them. */
    static versionKey(): number { return this.version; }
    /** Whether this worker holds the stations at all: empty is "loading", never "none exist". */
    static loaded(): boolean { return this.byId.size > 0; }
    static all(): RailStation[] { return [...this.byId.values()]; }

    /** Canonical station for a canonical id, any member id, or a CRS. */
    static get(idOrCrs: string | undefined | null): RailStation | undefined {
        if (!idOrCrs) return undefined;
        const key = String(idOrCrs).trim();
        const viaMember = this.memberToId.get(key);
        if (viaMember) return this.byId.get(viaMember);
        if (/^[A-Za-z]{3}$/.test(key)) {
            const id = this.byCrs.get(key.toUpperCase());
            return id ? this.byId.get(id) : undefined;
        }
        return undefined;
    }

    static idForCrs(crs: string | undefined | null): string | undefined {
        if (!crs || crs === '???') return undefined;
        return this.byCrs.get(crs.toUpperCase());
    }

    /**
     * Name / CRS search. Ranking: exact CRS, then a short name starting with
     * the query, then a word starting with it, then any substring. With a
     * location, ties inside a rank go nearest first; otherwise by name.
     */
    /** Within this of the searcher (or of the station being set up), a match is "near" and comes first. */
    static readonly SEARCH_NEAR_M = 16_000;

    /**
     * Stations matching [query], best first (owner, 2026-12-25: "make sure our
     * station selection ... works flawlessly"):
     *   1. how well it matches: its code, then its name starting with the words
     *      ("London Waterloo" starts with "waterloo" too: every London terminus is
     *      named "London ..." and nobody types that), then a word of it, then any part;
     *   2. among equal matches, the near ones first when there is a place to measure from;
     *   3. then the bigger station, by [sizeOf] (so "manchester" leads with Piccadilly
     *      and "clapham" with Clapham Junction, not Clapham in North Yorkshire);
     *   4. then the nearer, then by name.
     */
    static search(query: string, lat?: number, lon?: number, limit = 50, sizeOf?: (s: RailStation) => number): Array<RailStation & { distance?: number }> {
        const q = fold(query);
        if (!q) return [];
        const crsQ = /^[a-z]{3}$/.test(q) ? q.toUpperCase() : null;
        const hasLoc = Number.isFinite(lat) && Number.isFinite(lon);
        const scored: Array<{ s: RailStation; rank: number; distance?: number; near: number; size: number }> = [];
        for (const s of this.byId.values()) {
            const short = fold(s.shortName);
            const text = this.searchText.get(s.id) ?? '';
            // The station's code; then its exact name ("Oxford" before "Oxford
            // Parkway", even where the Parkway is nearer); then a name that
            // starts with it; then a word in it; then anywhere in it. London's
            // termini are found without "London".
            const bare = short.startsWith('london ') ? short.slice(7) : short;
            let rank = -1;
            if (crsQ && s.crs === crsQ) rank = 0;
            else if (short === q || bare === q) rank = 1;
            else if (short.startsWith(q) || bare.startsWith(q)) rank = 2;
            else if (` ${text}`.includes(` ${q}`)) rank = 3;
            else if (text.includes(q)) rank = 4;
            if (rank < 0) continue;
            const distance = hasLoc && hasCoords(s) ? haversineMeters(lat!, lon!, s.lat!, s.lon!) : undefined;
            const near = distance !== undefined && distance <= this.SEARCH_NEAR_M ? 0 : 1;
            scored.push({ s, rank, distance, near, size: sizeOf ? sizeOf(s) : 0 });
        }
        scored.sort((a, b) => a.rank - b.rank
            || (hasLoc ? a.near - b.near : 0)
            || b.size - a.size
            || (hasLoc ? (a.distance ?? Infinity) - (b.distance ?? Infinity) : 0)
            || a.s.shortName.localeCompare(b.s.shortName));
        return scored.slice(0, limit).map(x => (x.distance !== undefined ? { ...x.s, distance: x.distance } : x.s));
    }

    /** Stations within `radiusM`, nearest first. Stations without coordinates are never "nearby". */
    static nearby(lat: number, lon: number, radiusM = railNearbyRadiusM(), limit = railNearbyLimit()): Array<RailStation & { distance: number }> {
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
        const out: Array<RailStation & { distance: number }> = [];
        for (const s of this.byId.values()) {
            if (!hasCoords(s)) continue;
            const distance = haversineMeters(lat, lon, s.lat!, s.lon!);
            if (distance <= radiusM) out.push({ ...s, distance });
        }
        return out.sort((a, b) => a.distance - b.distance).slice(0, limit);
    }
}

const hasCoords = (s: { lat?: number; lon?: number }) =>
    typeof s.lat === 'number' && typeof s.lon === 'number';

/**
 * Lower case, apostrophes and full stops removed, "&" → "and", "saint" → "st",
 * whitespace collapsed. Applied to both the query and the station text, so
 * "kings cross", "King's Cross" and "St. Pancras"/"Saint Pancras" all match.
 */
export function fold(s: string): string {
    return String(s ?? '')
        .toLowerCase()
        .normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/['’`.]/g, '')
        .replace(/&/g, ' and ')
        .replace(/\bsaint\b/g, 'st')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000, toRad = (d: number) => d * Math.PI / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}
