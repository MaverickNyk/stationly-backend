/**
 * National Rail boards for `/stations/predictions/9100…` and the stream's
 * warm-up (docs/national-rail/PROJECT_PLAN.md Phase 3).
 *
 * A `9100…` id is ALWAYS rail here: TfL boards key on `910G…` hubs, and no TfL
 * station in our data uses `9100…`. So a rail id never reaches the TfL path,
 * which would answer it with Overground or Elizabeth line countdowns.
 *
 * Tiers, like TfL:
 *  1. PredictionCache, filled by the Syncer's live stream for every subscribed
 *     rail station. Read with a longer age than TfL: the Syncer re-sends an
 *     unchanged board every 4 cycles (about 2 min), and the board carries its
 *     own `lut`, so the app labels it "as of" honestly.
 *  2. LDBWS directly, only when `NATIONALRAIL_LIVE_API_KEY` is set, through
 *     PredictionCache.getOrFetch so a crowd costs one call.
 *  3. Otherwise 503. Never an empty board: that would claim "no trains".
 */
import axios from 'axios';
import { PredictionCache } from '../predictionCache';
import { RailStationService } from '../railStationService';
import { transformBoard, ahead, minutesAhead, parseInstant, clockToEpoch, LdbwsBoard, LdbwsService } from './nationalRailTransform';
import { StationPredictionResponse } from '../../models';
import { RailSwitch, RailSwitchedOffError } from './railSwitch';

export class RailUnavailableError extends Error {
    /**
     * [busy]: the gateway's spike arrest, refused again after a moment. Every
     * consumer is refused at once in that moment, so it says nothing about our
     * own rate or key: nothing should pause for it (code review, 2026-12-25).
     */
    constructor(public readonly naptanId: string, cause?: string, public readonly busy = false) {
        super(`National Rail unavailable for '${naptanId}'${cause ? `: ${cause}` : ''}`);
        this.name = 'RailUnavailableError';
    }
}

export class RailUnknownStationError extends Error {
    constructor(public readonly naptanId: string) {
        super(`No National Rail station '${naptanId}'`);
        this.name = 'RailUnknownStationError';
    }
}

const DEFAULT_URL = 'https://api1.raildata.org.uk/1010-live-departure-board-dep1_2/LDBWS/api/20220120';

/**
 * The wait before asking again after the gateway's spike arrest: two seconds,
 * and up to one more, past the moment at the top of an even minute when the
 * refusals come (staging, 2026-12-23). Syncer twin: LdbwsRestSource.BUSY_RETRY_MS.
 */
export const BUSY_RETRY_MS = 2000;

/**
 * A 429 that names the gateway's spike arrest ("Spike arrest violation",
 * `policies.ratelimit.SpikeArrestViolation`): its per-second limit, which RDM
 * support says refuses every consumer at once when the gateway is busy
 * (openraildata-talk, January 2026). Asked again once, after a moment. Any other
 * 429 (a quota, or no reason given) is not.
 */
export function isSpikeArrest(status: number, data: unknown): boolean {
    if (status !== 429) return false;
    let body: any = data;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { return false; }
    }
    const code = body?.fault?.detail?.errorcode;
    return typeof code === 'string' && code.includes('SpikeArrest');
}

export class RailBoardService {
    /** Syncer heartbeat (4 × 30 s) plus a cycle of slack. */
    static readonly MAX_AGE_MS = 150_000;

    /**
     * Any case: `9100watrlmn` is the same station, and a check that missed it
     * let the kiosk route reach National Rail with no key and no limit, and let
     * an internal batch skip the rail switch (PR #208 review, P1). Lookups that
     * follow go through RailStationService, which knows the station by its
     * own (upper-case) id, so a lower-case one is unknown there, never fetched.
     */
    static isRailId(id: string | undefined | null): boolean {
        return !!id && /^9100[A-Z0-9]+$/i.test(id);
    }

    static apiKey(): string { return (process.env.NATIONALRAIL_LIVE_API_KEY || '').trim(); }

    static async board(naptanId: string, skipRefresh = false): Promise<StationPredictionResponse> {
        // Switched off: nothing, not even a board already held (RailSwitch).
        if (!RailSwitch.on()) throw new RailSwitchedOffError(naptanId);
        const cached = PredictionCache.getFresh(naptanId, this.MAX_AGE_MS);
        if (cached) return cached;
        const station = RailStationService.get(naptanId);
        if (!station) {
            // An empty index is a backend still loading its stations (a fresh
            // worker, a first deploy), not a station that does not exist. Unknown
            // is permanent to a client: it drops the subscription (code review,
            // 2026-12-22).
            if (RailStationService.size() === 0) throw new RailUnavailableError(naptanId, 'stations not loaded yet');
            throw new RailUnknownStationError(naptanId);
        }
        // Boards are held under the station's own id. Asked by another of its
        // ids (Clapham Junction has five), look there too before saying "not
        // held" (code review, 2026-12-22).
        if (station.id !== naptanId) {
            const held = PredictionCache.getFresh(station.id, this.MAX_AGE_MS);
            if (held) return held;
        }
        // Asked not to fetch, and nothing held: unavailable, never an empty
        // board, which would claim "no trains" (the header above).
        if (skipRefresh) throw new RailUnavailableError(naptanId, 'not held, and asked not to fetch');
        if (!this.apiKey()) throw new RailUnavailableError(naptanId, 'no live source configured');
        return PredictionCache.getOrFetch(station.id, () => this.fetchLive(station.id, station.crs), this.MAX_AGE_MS);
    }

    /** LDBWS → the shared transform. Exported for the tests through `fetchWith`. */
    static async fetchLive(stationId: string, crs: string): Promise<StationPredictionResponse> {
        return this.fetchWith(stationId, crs, async (url, headers) => {
            // No redirects: axios would carry the x-apikey header to wherever
            // one pointed. A 3xx is answered like any other refusal.
            const res = await axios.get(url, { headers, timeout: 6000, maxRedirects: 0, validateStatus: () => true });
            return { status: res.status, data: res.data };
        });
    }

    /**
     * The station's board. One LDBWS answer is ten trains with their stops, or
     * forty without, and looks two hours ahead. So, as the Syncer does
     * (LdbwsRestSource, where the reasons are):
     *
     *  - **Busy** (ten trains in under an hour): the plain board too, merged, and
     *    the stops of its later trains, ten a call, each call from the first
     *    train still without them. Without them "calling at Woking" found the
     *    next few trains and then nothing.
     *  - **Quiet** (fewer than ten): the two hours after, until there are ten, so
     *    a board at 1 am shows the first trains of the day.
     *
     * Only the first call has to work; a board is never lost to an extra one.
     */
    static async fetchWith(
        stationId: string,
        crs: string,
        get: (url: string, headers: Record<string, string>) => Promise<{ status: number; data: any }>,
        wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    ): Promise<StationPredictionResponse> {
        const base = (process.env.NATIONALRAIL_LIVE_LDBWS_URL || DEFAULT_URL).replace(/\/$/, '');
        const call = (op: string, query: string) =>
            get(`${base}/${op}/${encodeURIComponent(crs.toUpperCase())}?${query}&timeWindow=${WINDOW_MIN}`,
                { 'x-apikey': this.apiKey(), Accept: 'application/json' });
        const withStops = (offsetMin = 0) =>
            call('GetDepBoardWithDetails', `numRows=${ROWS}${offsetMin > 0 ? `&timeOffset=${Math.min(offsetMin, FURTHEST_MIN)}` : ''}`);
        const extra = async (answer: Promise<{ status: number; data: any }>): Promise<LdbwsBoard | null> => {
            try {
                const r = await answer;
                return r.status >= 200 && r.status < 300 && r.data && typeof r.data === 'object' ? r.data as LdbwsBoard : null;
            } catch { return null; }
        };

        let res: { status: number; data: any };
        try {
            res = await withStops();
            if (isSpikeArrest(res.status, res.data)) {
                await wait(BUSY_RETRY_MS + Math.floor(Math.random() * (BUSY_RETRY_MS / 2 + 1)));
                res = await withStops();
            }
        } catch (e: any) {
            throw new RailUnavailableError(stationId, e?.code || e?.message || 'request failed');
        }
        if (res.status < 200 || res.status >= 300) {
            throw new RailUnavailableError(stationId, `HTTP ${res.status}`, isSpikeArrest(res.status, res.data));
        }
        const board = res.data as LdbwsBoard;
        // A time the transform cannot read places no train at all: it would be an
        // empty board, cached as "no trains" (code review, 2026-12-22).
        if (!board || typeof board !== 'object' || parseInstant(board.generatedAt) === null) throw new RailUnavailableError(stationId, 'unparseable board');
        const answeredAt = Date.now();

        if (services(board).length < ROWS) {
            if (board.areServicesAvailable !== false) {
                board.coversUntil = ahead(board, WINDOW_MIN);
                const later = await extra(withStops(FURTHEST_MIN));
                if (later) addLater(board, later);
            }
        } else if (isBusy(board, ROWS)) {
            const plain = await extra(call('GetDepartureBoard', 'numRows=40'));
            // Its first ten trains alone, said to be so: published as the whole
            // board they wiped every later train from the cache and the apps
            // (PR #94 re-review, P1).
            if (!plain) board.partial = true;
            if (plain) {
                mergeBoards(board, plain);
                // One after another, each from the first train still without its
                // stops, as the Syncer asks (RailStops.nextToAsk). Late trains
                // still due take rows in every answer they fall in, so ten fixed
                // starts left the last trains of each ten bare, five to fifteen
                // minutes away, where a "calling at" board misses them (measured
                // 2026-12-22). Chained, as many calls leave only the far end
                // bare, which the next fetch reaches. A failed call ends it.
                const bare = () => services(board).filter(s => s.serviceID && !hasStops(s));
                const asked = new Set<string>();
                const most = Math.ceil(bare().length / ROWS);
                for (let i = 0; i < most; i++) {
                    const next = bare().find(s => !asked.has(s.serviceID!));
                    if (!next) break;
                    asked.add(next.serviceID!);
                    const answer = await extra(withStops(stopsOffset(next, board, Date.now() - answeredAt)));
                    if (!answer) break;
                    fillStops(board, [answer]);
                }
            }
        }
        return transformBoard(board, stationId, c => RailStationService.get(c)?.id) as unknown as StationPredictionResponse;
    }

    /**
     * The train companies on [crs]'s board either side of the one in front of
     * the user: the two hours before now and the two to four hours after, one
     * plain board each (up to 150 trains, no stops). For RailStationOperators,
     * so a station's company list starts wider than its current board.
     * `answered` counts the calls that came back, so a caller can tell "no
     * companies" from "could not ask".
     */
    static async operatorsAround(
        crs: string,
        get: (url: string, headers: Record<string, string>) => Promise<{ status: number; data: any }> = async (url, headers) => {
            const res = await axios.get(url, { headers, timeout: 6000, maxRedirects: 0, validateStatus: () => true });
            return { status: res.status, data: res.data };
        },
        wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
    ): Promise<{ codes: string[]; answered: number }> {
        // The switch is the caller's to check, as for fetchWith (board() and
        // the operators endpoint both do).
        if (!this.apiKey()) return { codes: [], answered: 0 };
        const base = (process.env.NATIONALRAIL_LIVE_LDBWS_URL || DEFAULT_URL).replace(/\/$/, '');
        const headers = { 'x-apikey': this.apiKey(), Accept: 'application/json' };
        const codes = new Set<string>();
        let answered = 0;
        // One after the other, and the spike arrest asked again once, as the
        // board itself is (BUSY_RETRY_MS).
        for (const offset of [-WINDOW_MIN, FURTHEST_MIN]) {
            const url = `${base}/GetDepartureBoard/${encodeURIComponent(crs.toUpperCase())}?numRows=150&timeOffset=${offset}&timeWindow=${WINDOW_MIN}`;
            try {
                let res = await get(url, headers);
                if (isSpikeArrest(res.status, res.data)) {
                    await wait(BUSY_RETRY_MS + Math.floor(Math.random() * (BUSY_RETRY_MS / 2 + 1)));
                    res = await get(url, headers);
                }
                if (res.status < 200 || res.status >= 300 || !res.data || typeof res.data !== 'object') continue;
                answered++;
                for (const svc of services(res.data as LdbwsBoard)) {
                    const code = String(svc.operatorCode || '').trim().toUpperCase();
                    if (code) codes.add(code);
                }
            } catch {
                // Not asked this time; the board's own companies still count.
            }
        }
        return { codes: [...codes].sort(), answered };
    }
}

/**
 * Where to start a lookup for [svc]'s stops, in minutes from now, so its ten
 * rows begin at [svc]'s own minute.
 *
 * LDBWS starts a board at offset N one minute before the minute N minutes from
 * its now, and late trains still due come in on top whatever the offset
 * (measured on seven busy boards, 2026-12-22). Rounded up from the board's own
 * time, each lookup began a minute or two early and spent its rows on trains
 * already known: 28 trains of 280 had no stops. This way 19, at no extra calls.
 * The rest are rows the late trains take, which only more calls would buy.
 *
 * Its now is the board's own time plus [sinceMs] since it came, with ten seconds
 * for the request to arrive: never our clock, and never later than LDBWS's own,
 * which would start after the train and leave it out. Syncer twin:
 * LdbwsRestSource.stopsOffset.
 */
export function stopsOffset(svc: LdbwsService, board: LdbwsBoard, sinceMs: number): number {
    const made = parseInstant(board.generatedAt);
    const due = made === null ? null : clockToEpoch(svc.std, made);
    if (made === null || due === null) return 0;
    const nowMin = Math.floor((made + Math.max(0, sinceMs) + 10_000) / 60_000);
    return Math.max(0, Math.floor(due / 60_000) - nowMin + 1);
}

/** Trains in one LDBWS answer that carries stops; how far it looks; and the furthest ahead it will start. */
const ROWS = 10;
const WINDOW_MIN = 120;
const FURTHEST_MIN = 119;

/** Trains, buses and ferries, as the transform and the Syncer's RailStops.services count them (PR #208 review: Ryde, Gourock). */
const services = (b: LdbwsBoard): LdbwsService[] => [...(b.trainServices ?? []), ...(b.busServices ?? []), ...(b.ferryServices ?? [])];
const hasStops = (s: LdbwsService): boolean => (s.subsequentCallingPoints ?? []).length > 0;

/**
 * `board`'s trains that came without stops take theirs from `answers`, by
 * service id. The timetable only (and a stop that is cut): for a train an hour
 * away "On time" at its fifth stop is not news, and would be old when read.
 */
export function fillStops(board: LdbwsBoard, answers: LdbwsBoard[]): void {
    const known = new Map<string, LdbwsService['subsequentCallingPoints']>();
    for (const s of answers.flatMap(services)) if (s.serviceID && hasStops(s)) known.set(s.serviceID, s.subsequentCallingPoints);
    for (const s of services(board)) {
        if (hasStops(s) || !s.serviceID) continue;
        const stops = known.get(s.serviceID);
        if (stops) s.subsequentCallingPoints = stops.map(list => ({
            callingPoint: (list.callingPoint ?? []).map(p => ({
                locationName: p.locationName, crs: p.crs, st: p.st,
                ...(p.isCancelled === true || /^cancelled$/i.test(String(p.et ?? '').trim()) ? { isCancelled: true } : {}),
            })),
        }));
    }
}

/**
 * `later`'s trains due after the two hours `board` covers, until it has ten, and
 * how far ahead it is then complete. Inside the two hours the board itself is the
 * witness: a train it no longer lists has been withdrawn.
 */
export function addLater(board: LdbwsBoard, later: LdbwsBoard): void {
    const here = new Set(services(board).map(s => s.serviceID).filter(Boolean));
    const after = (from: LdbwsService[] | undefined) =>
        (from ?? []).filter(s => minutesAhead(s, board) >= WINDOW_MIN && !(s.serviceID && here.has(s.serviceID)));
    const room = () => Math.max(0, ROWS - services(board).length);
    const trains = after(later.trainServices), buses = after(later.busServices), ferries = after(later.ferryServices);
    // Cut short, here or by LDBWS: what follows the last train is not known.
    const all = trains.length + buses.length + ferries.length <= room() && services(later).length < ROWS;
    // room() again after each, as the Syncer's withLater.
    board.trainServices = [...(board.trainServices ?? []), ...trains.slice(0, room())];
    board.busServices = [...(board.busServices ?? []), ...buses.slice(0, room())];
    if (ferries.length || board.ferryServices) board.ferryServices = [...(board.ferryServices ?? []), ...ferries.slice(0, room())];
    board.coversUntil = all ? ahead(later, FURTHEST_MIN + WINDOW_MIN) : undefined;
}

/** Full and spanning under an hour: the Syncer's `LdbwsRestSource.isBusy`, same numbers. */
export function isBusy(board: LdbwsBoard, rows: number): boolean {
    // Full counts buses too, as the quiet test in fetchWith does: York with
    // nine trains and a replacement bus was neither and stayed at ten rows
    // (2026-12-21).
    if (services(board).length < rows) return false;
    const t = board.trainServices ?? [];
    if (t.length === 0) return false;
    // How far ahead the last train is, from when the board was made. From the
    // first train instead, a late one still on the board (York's 21:38 at
    // 22:01) made ten trains in 38 minutes look like more than an hour.
    if (parseInstant(board.generatedAt) === null) {
        const m = (s?: string) => (s && /^\d{1,2}:\d{2}$/.test(s) ? Number(s.split(':')[0]) * 60 + Number(s.split(':')[1]) : null);
        const a = m(t[0].std), b = m(t[t.length - 1].std);
        return a !== null && b !== null && (((b - a) % 1440) + 1440) % 1440 < 60;
    }
    // A last train with no readable time is not "less than an hour away" (it
    // read as 0 and asked for two more boards): the Syncer's isBusy checks the
    // same first (PR #208 review).
    if (clockToEpoch(t[t.length - 1].std, parseInstant(board.generatedAt)!) === null) return false;
    return minutesAhead(t[t.length - 1], board) < 60;
}

/** Detailed rows first, then every plain row not already there, by service id. */
export function mergeBoards(detailed: LdbwsBoard, plain: LdbwsBoard): void {
    const add = (a: LdbwsService[] | undefined, b: LdbwsService[] | undefined) => {
        const out = [...(a ?? [])];
        const seen = new Set(out.map(s => s.serviceID).filter(Boolean));
        for (const s of b ?? []) if (!s.serviceID || !seen.has(s.serviceID)) { out.push(s); if (s.serviceID) seen.add(s.serviceID); }
        return out;
    };
    detailed.trainServices = add(detailed.trainServices, plain.trainServices);
    detailed.busServices = add(detailed.busServices, plain.busServices);
    if (detailed.ferryServices || plain.ferryServices) detailed.ferryServices = add(detailed.ferryServices, plain.ferryServices);
}
