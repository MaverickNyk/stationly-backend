import { RailStation, RAIL_DIRECTION, RAIL_LINE, RAIL_MODE, RAIL_TINT } from '../models/railStation';
import { RailStationService, haversineMeters, railNearbyLimit, railNearbyRadiusM } from './railStationService';
import { withoutTflRun } from './nationalRail/tflRunTrains';

/**
 * The selection steps (search, nearby, resolve, line, direction) for
 * `mode=national-rail`, as pure functions returning the response body.
 *
 * Controllers dispatch here BEFORE any TfL code (docs/national-rail/CONTRACT.md
 * §3), so the TfL paths are untouched and a rail id can never fall into the TfL
 * route cascade, the "every line for the mode" fallback, or name grouping.
 *
 * Nothing here reads Firestore. TfL twin modes come in through `twinModes`, so
 * tests pass a stub and the controller passes the TfL cache.
 */
export type TwinModes = (tflId: string) => string[];

/** A TfL mode whose trains are also in the National Rail timetable. */
export type TflRailMode = 'elizabeth-line' | 'overground' | 'tube';

/**
 * TfL's own train companies, by code, and the TfL mode each one is. London
 * Underground (LT) is there because Tube trains on Network Rail track are in
 * the timetable: the District line at Gunnersbury and Kew Gardens, the
 * Bakerloo line from Queens Park to Kenton (owner, 2026-12-31).
 */
const TFL_RAIL_MODES: Record<string, TflRailMode> = { XR: 'elizabeth-line', LO: 'overground', LT: 'tube' };

/** TfL modes worth naming in "Also here". Bus is never a twin of a rail station. */
const ALSO_HERE_MODES = new Set(['elizabeth-line', 'overground', 'tube', 'dlr', 'tram']);

/**
 * Stations that serve an airport, by code (checked against the station list,
 * 2026-12-25): the three Heathrow stations, Gatwick, Stansted, Luton Airport
 * Parkway, Southend, Birmingham International, Manchester, Prestwick,
 * Southampton Airport Parkway, Teesside, Rhoose (Cardiff Airport) and Inverness
 * Airport. A name is not enough: Birmingham International and Rhoose say no
 * "airport".
 */
const AIRPORT_CRS = new Set(['HXX', 'HAF', 'HWV', 'GTW', 'SSD', 'LTN', 'SIA', 'BHI', 'MIA', 'PRA', 'SOA', 'TEA', 'RIA', 'IVA']);

/**
 * Stations at a ferry terminal: Harwich International, Holyhead, Fishguard
 * Harbour, Portsmouth Harbour, Ryde Pier Head, Lymington Pier, Oban, Mallaig,
 * Ardrossan Harbour, Wemyss Bay, Gourock and Pembroke Dock. Only where the boat
 * leaves beside the trains, not a bus ride away (Dover Priory, Newhaven).
 */
const FERRY_CRS = new Set(['HPQ', 'HHD', 'FGH', 'PMH', 'RYP', 'LYP', 'OBN', 'MLG', 'ADS', 'WMS', 'GRK', 'PMD']);

/** A station's train companies (codes, sorted), from memory only: no read, no National Rail call. */
export type OperatorsOf = (stationId: string) => string[];

/** TfL modes beside a station that its twins miss (`RailInterchange`: the Tube station next door). */
export type ModesNear = (s: RailStation) => string[];

/** What a station row can say beyond the station itself, each from memory only. */
export interface RowExtras {
    operatorsOf?: OperatorsOf;
    modesNear?: ModesNear;
    /** TfL modes at a twin's whole TfL station ([NationalRailSelection.onlyTflModes]). */
    groupModes?: TwinModes;
}

export interface RailOption {
    id: string;
    label: string;
    secondaryLabel: string;
    iconUrl: null;
    tags: string[];
    crs: string;
    alsoHere: string[];
    /** What else is at the station, for a mark beside its name: "airport", "ferry". */
    badges: string[];
    /** The companies whose trains call here, as far as is known (codes, sorted). */
    operators: string[];
    tflOnly: RailStation['tflOnly'];
    /** How far, as [secondaryLabel] writes it ("34 mi"): from the person, or from `from` when a search gives one. */
    distance?: string;
}

/**
 * A place trains from a station go, as the "Where are you going?" step lists it
 * (owner, 2026-12-25: "show the station name, what serves there in icons,
 * then distance and also station code ... the popular big junction ones first").
 */
export interface DestSuggestion {
    id: string;
    name: string;
    /** Trains counted there next to the busiest place trains from here go, 0 to 1. */
    weight: number;
    crs: string;
    /** From the station being set up, as search writes it ("36 mi"); null without coordinates. */
    distance: string | null;
    distanceMeters: number | null;
    alsoHere: string[];
    badges: string[];
    operators: string[];
}

/**
 * Great Britain's principal stations, by code: the London termini and the big
 * interchanges around them, and the main station of each large city. A station
 * here counts 2 more in [NationalRailSelection.junctionSize], so a search for
 * "manchester" leads with Piccadilly and "birmingham" with New Street even
 * before the learned operators and reach have reached them (Christmas 2026:
 * boards were empty for days, so most stations had learned nothing yet).
 * Chosen from Office of Rail and Road station usage, by hand: the busiest
 * stations change slowly, and a missing one only loses this small lift.
 */
export const PRINCIPAL_STATIONS: ReadonlySet<string> = new Set([
    // London termini and big London interchanges
    'WAT', 'VIC', 'LST', 'LBG', 'PAD', 'EUS', 'KGX', 'STP', 'CHX', 'CST', 'FST', 'MYB', 'BFR',
    'CLJ', 'SRA', 'ECR', 'ZFD', 'WIM',
    // England's big city stations and junctions
    'BHM', 'MAN', 'MCV', 'LDS', 'BRI', 'LIV', 'NCL', 'SHF', 'NOT', 'YRK', 'RDG', 'BTN', 'GTW',
    'CBG', 'OXF', 'SOU', 'LEI', 'CRE', 'PRE', 'MKC', 'COV', 'WVH', 'DBY', 'PBO', 'DON', 'NRW',
    'EXD', 'PLY',
    // Scotland and Wales
    'GLC', 'GLQ', 'EDB', 'ABD', 'DEE', 'INV', 'CDF', 'SWA',
]);

/** What the suggestions are ranked on beyond what memory holds: how many stations a station's own trains reach. */
export type ReachSizeOf = (stationId: string) => number | undefined;

export class NationalRailSelection {

    static alsoHere(s: RailStation, twinModes: TwinModes, modesNear: ModesNear = () => []): string[] {
        const modes = new Set<string>();
        for (const id of s.tflTwinIds ?? []) for (const m of twinModes(id)) if (ALSO_HERE_MODES.has(m)) modes.add(m);
        for (const m of modesNear(s)) if (ALSO_HERE_MODES.has(m)) modes.add(m);
        return [...modes].sort();
    }

    /**
     * The TfL mode of a station whose only trains are one of TfL's own
     * companies (Hackney Central: Overground; Bond Street: Elizabeth line), so
     * the app offers that TfL board instead of a rail board repeating it
     * (CONTRACT §3 `tflOnly`, owner 2026-12-31). From the station's companies in
     * the timetable: any other company's train, however rare, keeps it a rail
     * station, and so do stations with both (Whitechapel: one rail board shows
     * the two together) and stations whose companies are not known yet. Only
     * when one of the station's own TfL twins is in that mode, as the app looks
     * the station up there by name. Since 2027-01-01 destinations ("Where are
     * you going?") leave them out too: rail boards no longer show TfL's trains
     * (tflRunTrains.ts), so none calls there.
     *
     * Not sent as `tflOnly` yet: the app's card for it opens at the top of the
     * station list, out of sight when the list is scrolled, and the app cannot
     * change before its next release (owner, 2026-12-31). Until then these
     * stations, and those with both lines ([onlyTflModes]), are left out of
     * picking a station ([search]) and the station list
     * (`/stations/rail-index`) instead; the owner's plan is to show them with
     * the card in a later app release.
     */
    static tflOnlyOf(s: RailStation, operators: string[], twinModes: TwinModes): RailStation['tflOnly'] {
        const modes = this.onlyTflModes(s, operators, twinModes);
        // The app's card names the Elizabeth line or the Overground only.
        const one = modes?.length === 1 ? modes[0] : null;
        return one === 'tube' ? null : one;
    }

    /**
     * The TfL modes of a station whose only trains are TfL's own (Elizabeth
     * line, Overground, Tube, or more than one: Whitechapel, Gunnersbury),
     * when the station's own TfL twins have every one of them, so each train
     * is on a TfL board to add instead. Null when any other company calls or
     * its companies are not known yet.
     *
     * A twin is TfL's rail stop (910G…), which holds the Overground and the
     * Elizabeth line but not the Tube: Gunnersbury's District line is its own
     * stop in the same TfL station. So a mode the twins lack is looked for at
     * the twins' whole TfL station, [groupModes], when given.
     */
    static onlyTflModes(s: RailStation, operators: string[], twinModes: TwinModes, groupModes?: TwinModes): TflRailMode[] | null {
        if (operators.length === 0) return null;
        const modes = new Set<TflRailMode>();
        for (const code of operators) {
            const mode = TFL_RAIL_MODES[code.toUpperCase()];
            if (!mode) return null;
            modes.add(mode);
        }
        const ids = s.tflTwinIds ?? [];
        const twin = new Set(ids.flatMap(id => twinModes(id)));
        if (groupModes && ![...modes].every(m => twin.has(m))) for (const id of ids) for (const m of groupModes(id)) twin.add(m);
        return [...modes].every(m => twin.has(m)) ? [...modes].sort() : null;
    }

    /** The most results a text search gives (CONTRACT §3.2). */
    static readonly SEARCH_LIMIT = 50;

    /** Whether picking a station leaves [s] to its TfL boards ([onlyTflModes]), from the companies in [extras]. */
    private static leftToTfl(s: RailStation, twinModes: TwinModes, extras: RowExtras): boolean {
        return !!s.tflOnly || (!!extras.operatorsOf && this.onlyTflModes(s, extras.operatorsOf(s.id), twinModes, extras.groupModes) !== null);
    }

    static badges(s: RailStation): string[] {
        const out: string[] = [];
        if (AIRPORT_CRS.has(s.crs)) out.push('airport');
        if (FERRY_CRS.has(s.crs)) out.push('ferry');
        return out;
    }

    /** Below this share of the busiest destination a place is not "popular from here". */
    static readonly SUGGEST_MIN_WEIGHT = 0.05;
    /** The most frequent places considered, then ranked; the most sent back. */
    static readonly SUGGEST_POOL = 30;
    static readonly SUGGEST_LIMIT = 20;

    /** The places worth ranking: the [SUGGEST_POOL] most frequent, each at least [SUGGEST_MIN_WEIGHT]. */
    static suggestionPool(originId: string, weights: Record<string, number>): string[] {
        return Object.entries(weights)
            .filter(([id, w]) => id !== originId && w >= this.SUGGEST_MIN_WEIGHT)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, this.SUGGEST_POOL)
            .map(([id]) => id);
    }

    /**
     * How big a station is to change at (product review, 2026-12-25): a point
     * for each operator after the first (at most 3; the Elizabeth line and the
     * Overground are operators, so their roundels count here and not twice),
     * 1 or 2 for a station whose own trains reach 75 or 150 places, 1 for the
     * Tube, the DLR or a tram, 1 for an airport or a ferry port.
     */
    static junctionSize(operators: string[], alsoHere: string[], badges: string[], reachSize?: number, crs?: string): number {
        const ops = new Set(operators);
        if (alsoHere.includes('elizabeth-line')) ops.add('XR');
        if (alsoHere.includes('overground')) ops.add('LO');
        // The Tube counts once, as the roundel below: LT among the companies
        // as well counted it twice at Richmond and Harrow & Wealdstone (PR #219 review).
        if (alsoHere.includes('tube')) ops.delete('LT');
        const reach = reachSize ?? 0;
        return Math.min(3, Math.max(0, ops.size - 1))
            + (reach >= 150 ? 2 : reach >= 75 ? 1 : 0)
            + (alsoHere.some(m => m === 'tube' || m === 'dlr' || m === 'tram') ? 1 : 0)
            + (badges.length > 0 ? 1 : 0)
            + (crs && PRINCIPAL_STATIONS.has(crs) ? 2 : 0);
    }

    /**
     * The "Where are you going?" suggestions (owner, 2026-12-25: "the popular
     * big junction ones first, be smart about it"): from the most frequent
     * places trains from [origin] were counted going, each scored by how big
     * a station it is to change at plus three times how often trains go
     * there, so frequency still orders stations of a size and a big station
     * few trains reach does not come first. Each row carries what search
     * shows for a station, and how far it is from [origin] in a straight line.
     */
    static suggestions(
        origin: RailStation,
        weights: Record<string, number>,
        twinModes: TwinModes,
        extras: RowExtras & { reachSizeOf?: ReachSizeOf } = {},
        limit = this.SUGGEST_LIMIT,
    ): DestSuggestion[] {
        const rows: Array<DestSuggestion & { score: number }> = [];
        for (const id of this.suggestionPool(origin.id, weights)) {
            const st = RailStationService.get(id);
            if (!st || st.id === origin.id) continue;
            // Only TfL's own trains call there, and rail boards leave them out:
            // as destination search does. After a timetable load no destination
            // is one; before it (the first deploy, until ops/rail-timetable.sh)
            // the stored record still had them (PR #219 review).
            if (this.leftToTfl(st, twinModes, extras)) continue;
            const weight = weights[id];
            const meters = hasCoords(origin) && hasCoords(st) ? haversineMeters(origin.lat!, origin.lon!, st.lat!, st.lon!) : null;
            const alsoHere = this.alsoHere(st, twinModes, extras.modesNear);
            const badges = this.badges(st);
            const operators = extras.operatorsOf?.(st.id) ?? [];
            const size = this.junctionSize(operators, alsoHere, badges, extras.reachSizeOf?.(st.id), st.crs);
            rows.push({
                id: st.id, name: st.shortName || st.name, weight, crs: st.crs,
                distance: meters === null ? null : formatDistance(meters),
                distanceMeters: meters === null ? null : Math.round(meters),
                // Shown: the companies on its board, not TfL's own (tflRunTrains.ts).
                // Ranked above with them, as their roundels would count anyway.
                alsoHere, badges, operators: withoutTflRun(operators),
                score: size + 3 * weight,
            });
        }
        return rows
            .sort((a, b) => b.score - a.score || b.weight - a.weight || a.name.localeCompare(b.name))
            .slice(0, limit)
            .map(({ score, ...row }) => row);
    }

    static toOption(s: RailStation & { distance?: number }, twinModes: TwinModes, extras: RowExtras = {}): RailOption {
        const parts = [s.crs];
        if (s.distance !== undefined) parts.push(formatDistance(s.distance));
        return {
            id: s.id,
            label: s.shortName || s.name,
            secondaryLabel: parts.join(' · '),
            iconUrl: null,
            // No line dot: the picker's dots tell TfL lines apart, and every rail
            // station would carry the same one (owner, 2026-12-21).
            tags: [],
            crs: s.crs,
            alsoHere: this.alsoHere(s, twinModes, extras.modesNear),
            badges: this.badges(s),
            // The companies whose trains its board shows: TfL's own are on TfL's
            // boards (tflRunTrains.ts); their roundels are in alsoHere.
            operators: withoutTflRun(extras.operatorsOf?.(s.id) ?? []),
            tflOnly: s.tflOnly ?? null,
            ...(s.distance !== undefined ? { distance: formatDistance(s.distance) } : {}),
        };
    }

    /** `/stations/search?mode=national-rail`: text search when a query is given, else nearby. */
    static search(query: { searchKey?: unknown; lat?: unknown; lon?: unknown; from?: unknown }, twinModes: TwinModes, extras: RowExtras & { reachSizeOf?: ReachSizeOf } = {}): RailOption[] {
        let lat = query.lat !== undefined ? Number(query.lat) : NaN;
        let lon = query.lon !== undefined ? Number(query.lon) : NaN;
        const key = query.searchKey !== undefined ? String(query.searchKey) : '';
        // `{…}` is an unfilled SDUI template token, not a query (same rule as TfL search).
        if (key && !key.includes('{')) {
            // "Where are you going?" searches from the station being set up:
            // how far each result is from there, nearer first among equal matches.
            const from = typeof query.from === 'string' && !query.from.includes('{') ? RailStationService.get(query.from) : undefined;
            if (from && hasCoords(from) && !(Number.isFinite(lat) && Number.isFinite(lon))) { lat = from.lat!; lon = from.lon!; }
            const sizeOf = (st: RailStation) => this.junctionSize(
                extras.operatorsOf?.(st.id) ?? [], this.alsoHere(st, twinModes, extras.modesNear),
                this.badges(st), extras.reachSizeOf?.(st.id), st.crs);
            // Not a station only TfL's own trains call at, left out before the
            // limit of 50 so a broad London search ("park", "road") still fills
            // it with rail stations (PR #215 review). Picking a station: the TfL
            // board is the one to add. Picking where you are going too, since
            // 2027-01-01: rail boards show no TfL train (tflRunTrains.ts), so no
            // train on the board would call there.
            const found = RailStationService.search(key, lat, lon, Number.MAX_SAFE_INTEGER, sizeOf)
                .filter(s => !this.leftToTfl(s, twinModes, extras))
                .slice(0, this.SEARCH_LIMIT);
            return found.map(s => this.toOption(s, twinModes, extras));
        }
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
            // Left out before the limit, so east London still gets its full list.
            return RailStationService.nearby(lat, lon, railNearbyRadiusM(), Number.MAX_SAFE_INTEGER)
                .filter(s => !this.leftToTfl(s, twinModes, extras))
                .slice(0, railNearbyLimit())
                .map(s => this.toOption(s, twinModes, extras));
        }
        return [];
    }

    /** `/stations/resolve`: a rail station has exactly one fetchable id, its canonical one. */
    static resolve(station: string): { naptanId: string } | null {
        const s = RailStationService.get(station);
        return s ? { naptanId: s.id } : null;
    }

    /** `/lines/mode/national-rail?station=…`: the single line, or nothing for an unknown station. */
    static lines(station: string | undefined) {
        const known = station && !station.includes('{') ? RailStationService.get(station) : undefined;
        if (station && !known) return [];
        return [{
            id: RAIL_LINE,
            label: 'National Rail',
            name: 'National Rail',
            modeName: RAIL_MODE,
            color: RAIL_TINT,
        }];
    }

    /** `/lines/national-rail/route?station=…`: exactly one direction, never the TfL cascade. */
    static route(station: string | undefined) {
        const s = station ? RailStationService.get(station) : undefined;
        if (!s) return [];
        const destinations = (s.frequentCallingPoints ?? []).map(cp => ({
            id: cp.id,
            label: cp.name,
            name: cp.name,
            upcomingStations: [] as string[],
            upcomingStops: [] as Array<{ id: string; name: string }>,
        }));
        return [{
            id: RAIL_DIRECTION,
            label: 'All departures',
            directionName: 'All departures',
            towards: null,
            secondaryLabel: '',
            destinations,
            patterns: [],
            upcomingStations: [],
            upcomingStops: [],
            originStationId: s.id,
            railCallingPointSearch: true,
        }];
    }
}

/** Both coordinates present and finite. */
function hasCoords(s: { lat?: number; lon?: number }): boolean {
    return Number.isFinite(s.lat) && Number.isFinite(s.lon);
}

/** Same wording as TfL search (miles; metres under 0.1 mi). */
export function formatDistance(meters: number): string {
    const miles = meters / 1609.34;
    // "0.4 mi", "6.2 mi", then whole miles once the tenths say nothing: "23 mi".
    return miles < 0.1 ? `${Math.round(meters)}m` : miles >= 10 ? `${Math.round(miles)} mi` : `${miles.toFixed(1)} mi`;
}
