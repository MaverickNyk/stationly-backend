import type { RailStation } from '../../models/railStation';

/**
 * The TfL services beside a National Rail station: the Tube, DLR, trams, the
 * Overground and the Elizabeth line, for the roundels on its station row
 * (owner, 2026-12-25: "show other connections from that station").
 *
 * The station's own twins (`tflTwinIds`, the same `910G` stop in TfL's data)
 * only find the services that share the rail stop, so Farringdon came back as
 * Elizabeth line only. TfL lists the Tube station under a different id, and no
 * hub code is kept, so a neighbour is found by place and name instead, once
 * both names lose the words that only say what kind of stop it is ("London",
 * "Underground Station", "DLR", a part in brackets). How far it may be depends
 * on how much of the name it shares ([nameReach]), measured against every
 * London pair on 2026-12-25:
 *  - the same name, up to 400 m: Canary Wharf (305 m), Paddington's second
 *    Tube station (285 m); not Bethnal Green's two stations (463 m apart);
 *  - two or more words of one inside the other, up to 320 m: St Pancras in
 *    King's Cross St. Pancras (306 m), West Hampstead in West Hampstead
 *    Thameslink (211 m);
 *  - one word, up to 220 m: not Euston Square from Euston (311 m), nor
 *    Woolwich Arsenal from Woolwich (269 m), which TfL also treats as a walk.
 *
 * Pure, given the TfL stops; built once and kept, as TfL's stations change a
 * few times a year.
 */

/** A TfL stop as this needs it. */
export interface TflStop {
    commonName: string;
    lat: number;
    lon: number;
    modes: string[];
    /** The ids an app may have saved it under (its NaPTAN id and its hub), for [RailInterchange.twinIds]. */
    ids?: string[];
}

type Stop = TflStop & { words: string[] };

/** Modes worth a roundel. Bus is never one: every station has a bus stop nearby. */
const MODES = new Set(['tube', 'dlr', 'tram', 'overground', 'elizabeth-line']);
/** Words that say what kind of stop it is, not where. */
const NOISE = new Set(['london', 'underground', 'station', 'stations', 'rail', 'dlr', 'tram', 'stop', 'international', 'overground']);
const CELL = 0.01; // degrees, about 1.1 km north to south and 0.7 km east to west in London: 400 m never crosses more than one cell

/** "King's Cross St. Pancras Underground Station" -> ["kings", "cross", "st", "pancras"]. */
export function nameWords(name: string): string[] {
    return name
        .toLowerCase()
        .replace(/\([^)]*\)/g, ' ')
        .replace(/['’.]/g, '')
        .replace(/&/g, ' and ')
        .replace(/\bsaint\b/g, 'st')
        .split(/[^a-z0-9]+/)
        .filter(w => w && !NOISE.has(w));
}

/** Whether every word of the shorter name is in the longer, in order (Farringdon in Farringdon, St Pancras in King's Cross St Pancras). */
export function sharesName(a: string[], b: string[]): boolean {
    if (a.length === 0 || b.length === 0) return false;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    for (let i = 0; i + short.length <= long.length; i++) {
        if (short.every((w, j) => long[i + j] === w)) return true;
    }
    return false;
}

/** How far apart two stops may be and still be one place, by how much of the name they share (metres, 0 for none). */
export function nameReach(a: string[], b: string[]): number {
    if (a.length === 0 || b.length === 0) return 0;
    if (a.length === b.length && a.every((w, i) => w === b[i])) return 400;
    if (!sharesName(a, b)) return 0;
    return Math.min(a.length, b.length) >= 2 ? 320 : 220;
}

function metres(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const r = 6_371_000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * r * Math.asin(Math.sqrt(x));
}

const cellOf = (lat: number, lon: number) => `${Math.floor(lat / CELL)}:${Math.floor(lon / CELL)}`;

export class RailInterchange {
    private grid = new Map<string, Stop[]>();
    private memo = new Map<string, string[]>();

    constructor(stops: Iterable<TflStop>) {
        for (const s of stops) {
            if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
            // The TfL cache's own records: a stop without modes or a name is skipped, never thrown on.
            const modes = (s.modes ?? []).filter(m => MODES.has(m));
            if (modes.length === 0 || typeof s.commonName !== 'string') continue;
            const key = cellOf(s.lat, s.lon);
            const list = this.grid.get(key) ?? [];
            list.push({ ...s, modes, words: nameWords(s.commonName) });
            this.grid.set(key, list);
        }
    }

    /** The TfL stops beside [station], with how much of the name each shares ([nameReach]) and how far it is. */
    private beside(station: Pick<RailStation, 'name' | 'shortName' | 'lat' | 'lon'>): Array<{ stop: Stop; reach: number; metres: number }> {
        const out: Array<{ stop: Stop; reach: number; metres: number }> = [];
        const { lat, lon } = station;
        if (lat === undefined || lon === undefined || !Number.isFinite(lat) || !Number.isFinite(lon)) return out;
        const names = [station.shortName, station.name].filter(Boolean).map(n => nameWords(n!));
        if (names.length === 0) return out;
        const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            for (const s of this.grid.get(`${cy + dy}:${cx + dx}`) ?? []) {
                const reach = Math.max(...names.map(n => nameReach(n, s.words)));
                if (reach === 0) continue;
                const m = metres(lat, lon, s.lat, s.lon);
                if (m <= reach) out.push({ stop: s, reach, metres: m });
            }
        }
        return out;
    }

    /** Every TfL stop within [radiusM] of [station], name or not (at most one grid cell's width, about 700 m). */
    private within(station: Pick<RailStation, 'lat' | 'lon'>, radiusM: number): Array<{ stop: Stop; metres: number }> {
        const out: Array<{ stop: Stop; metres: number }> = [];
        const { lat, lon } = station;
        if (radiusM <= 0 || lat === undefined || lon === undefined || !Number.isFinite(lat) || !Number.isFinite(lon)) return out;
        const cy = Math.floor(lat / CELL), cx = Math.floor(lon / CELL);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            for (const s of this.grid.get(`${cy + dy}:${cx + dx}`) ?? []) {
                const m = metres(lat, lon, s.lat, s.lon);
                if (m <= radiusM) out.push({ stop: s, metres: m });
            }
        }
        return out;
    }

    /** The TfL modes beside [station], sorted; empty without coordinates or a neighbour. */
    modesNear(station: Pick<RailStation, 'id' | 'name' | 'shortName' | 'lat' | 'lon'>): string[] {
        const hit = this.memo.get(station.id);
        if (hit) return hit;
        const out = new Set<string>();
        for (const { stop } of this.beside(station)) stop.modes.forEach(m => out.add(m));
        const modes = [...out].sort();
        this.memo.set(station.id, modes);
        return modes;
    }

    /**
     * For the app's "National Rail at Paddington" (owner, 2026-12-26): the ids
     * of the TfL stops at each National Rail station, so a saved Tube, DLR,
     * tram, Overground or Elizabeth line board can find the National Rail
     * station it stands in. Each stop goes to ONE station, the one it is most
     * clearly part of: the station's own twins (`tflTwinIds`) first, then the
     * most of the name shared, then the nearest (King's Cross St. Pancras
     * Underground to King's Cross, not also St Pancras). Then, for a stop that
     * shares no name with any station, the nearest station within [radiusM]
     * (owner, 2026-12-26: "every train station within 500 m of a station
     * added"). Keyed by station id; stations with none are left out.
     */
    twinIds(stations: Iterable<Pick<RailStation, 'id' | 'name' | 'shortName' | 'lat' | 'lon' | 'tflTwinIds'>>, radiusM: number = twinRadiusM()): Map<string, string[]> {
        const best = new Map<string, { railId: string; reach: number; metres: number }>();
        const offer = (id: string, railId: string, reach: number, m: number) => {
            const held = best.get(id);
            if (!held || reach > held.reach || (reach === held.reach && m < held.metres)) best.set(id, { railId, reach, metres: m });
        };
        for (const st of stations) {
            for (const id of st.tflTwinIds ?? []) offer(id, st.id, OWN_TWIN, 0);
            for (const { stop, reach, metres: m } of this.beside(st)) for (const id of stop.ids ?? []) offer(id, st.id, reach, m);
            for (const { stop, metres: m } of this.within(st, radiusM)) for (const id of stop.ids ?? []) offer(id, st.id, NEAR_ONLY, m);
        }
        const out = new Map<string, string[]>();
        for (const [id, { railId }] of best) {
            const list = out.get(railId) ?? [];
            list.push(id);
            out.set(railId, list);
        }
        for (const list of out.values()) list.sort();
        return out;
    }
}

/** A station's own twin (the same `910G` stop in TfL's data) outranks any match by name. */
const OWN_TWIN = 10_000;
/** A stop near a station without sharing its name: below every match by name, nearest first. */
const NEAR_ONLY = 1;
/**
 * How near a stop must be to pair with a station by place alone
 * (RAIL_TWIN_RADIUS_M, at most 700). Read when asked, not when the module
 * loads: server.ts imports this before dotenv.config(), so an .env value was
 * ignored (PR #208 review).
 */
export function twinRadiusM(env: NodeJS.ProcessEnv = process.env): number {
    return Math.min(700, Math.max(0, Number(env.RAIL_TWIN_RADIUS_M ?? 500) || 0));
}

/**
 * One [RailInterchange] a worker, rebuilt from TfL's stations at most every
 * [EVERY_MS] (they change a few times a year), so a search pays for it once.
 */
export class RailInterchangeIndex {
    static readonly EVERY_MS = 6 * 3_600_000;
    private static built: { at: number; size: number; index: RailInterchange } | null = null;

    static get(stops: () => TflStop[], now: number = Date.now()): RailInterchange {
        const b = this.built;
        if (b && now - b.at < this.EVERY_MS && b.size > 0) return b.index;
        const list = stops();
        const index = new RailInterchange(list);
        this.built = { at: now, size: list.length, index };
        return index;
    }

    /** Which build [get] last returned, so what is worked out from it can be kept until the next. */
    static builtKey(): string { return this.built ? `${this.built.at}:${this.built.size}` : ''; }

    /** How many TfL stops that build was given: 0 while a worker is still loading them. */
    static builtSize(): number { return this.built?.size ?? 0; }

    static reset(): void { this.built = null; }
}
