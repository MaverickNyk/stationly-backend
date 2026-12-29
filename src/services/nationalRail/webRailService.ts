/**
 * Live departures for the website's station pages (stationly.co.uk/stations/…),
 * behind `GET /api/v1/web/rail/:crs` (docs/national-rail/PROJECT_PLAN.md Phase 6,
 * docs/WEB_STATUS_API.md).
 *
 * ## A page view must not cost a Darwin call each
 * There is a page for every station (2,605), so crawlers and visitors can ask
 * for any of them. Every answer comes from `PredictionCache`, the board the apps
 * get too:
 *
 *  1. A board younger than `RailBoardService.MAX_AGE_MS` (150 s) is served as
 *     it is. Stations someone follows in the app are kept that fresh by the
 *     Syncer, so they never cost the website anything.
 *  2. Older or missing: ONE fetch per station at a time, and only while this
 *     worker's hourly budget lasts (`WEB_RAIL_FETCHES_PER_HOUR`). The
 *     per-visitor rate limit keys on a header a client can forge, so this
 *     budget is what really caps the cost.
 *  3. Over budget or failed: the last board held, marked stale, while the cache
 *     keeps it (10 min). Otherwise "unavailable", never an empty board, which
 *     would claim there are no trains.
 *
 * ## The licence (NRE Developer Guidelines v06.01)
 * Times are shown as Darwin gives them; nothing here works out a forecast. A
 * board older than `STATUSES_FOR_MS` loses its live words, as the app's boards
 * do (`board.rail.statusMaxAgeMs`), except "Cancelled", and trains whose time
 * has passed leave it (cancellations stay), because an old "On time" is no
 * longer a fact. Same rules as core `RailBoard.rows`.
 */
import { PredictionCache } from '../predictionCache';
import { RailStationService } from '../railStationService';
import { RailBoardService } from './railBoardService';
import { RailSwitch, RailSwitchedOffError } from './railSwitch';
import { RAIL_DIRECTION_ID, RAIL_LINE_ID, RailPredictionItem, RailStationPayload, RailStatus } from './nationalRailTransform';
import { RailStation } from '../../models/railStation';
import { RAIL_OPERATORS } from './railOperators.data';

export interface WebRailStop {
    name: string;
    /** Timetabled, London clock ("10:52"). */
    time: string;
    /** Darwin's live word or time for this stop: "On time", "10:55", "Delayed", "Cancelled". */
    expected: string | null;
    cancelled?: true;
}

export interface WebRailDeparture {
    id: string | null;
    /** Scheduled departure, London clock. */
    time: string;
    status: RailStatus;
    /** London clock, only with EXPECTED. */
    expected: string | null;
    uncertain?: true;
    destination: string;
    via: string | null;
    platform: string | null;
    operator: string | null;
    operatorCode: string | null;
    coaches: number | null;
    type: 'train' | 'bus' | 'ferry';
    reason: string | null;
    stops: WebRailStop[];
}

export interface WebRailBoard {
    station: { crs: string; name: string };
    /** The board's own time (Darwin's `generatedAt`), ISO. */
    asOf: string;
    /** How long ago we stored it, in seconds. */
    ageSeconds: number;
    /** Served from the cache past its freshness window: live times are paused. */
    stale: boolean;
    /** Every train due before this is listed (ISO); null when the list was cut short. */
    coversUntil: string | null;
    messages: string[];
    /** Companies on this board, busiest first (by quarters, as the apps order them). */
    companies: Array<{ code: string; name: string; trains: number }>;
    departures: WebRailDeparture[];
}

export type WebRailResult =
    | { kind: 'ok'; board: WebRailBoard }
    | { kind: 'stale'; board: WebRailBoard }
    | { kind: 'unknown' }
    | { kind: 'unavailable' };

/**
 * A token bucket: `perHour` tokens an hour, at most `burst` saved up. One token
 * is one board fetch (one to five LDBWS calls; see `RailBoardService.fetchWith`).
 */
export class WebRailBudget {
    private tokens: number;
    private last: number;

    constructor(readonly perHour: number, readonly burst: number, private readonly now: () => number = Date.now) {
        // Never more to start with than an hour allows: 0 is cache only, from
        // the first view after a start (code review, 2026-12-22).
        this.tokens = Math.min(burst, perHour);
        this.last = now();
    }

    take(): boolean {
        if (this.perHour <= 0) return false;
        const t = this.now();
        this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 3_600_000) * this.perHour);
        this.last = t;
        if (this.tokens < 1) return false;
        this.tokens -= 1;
        return true;
    }
}

/** `WEB_RAIL_FETCHES_PER_HOUR`, default 600; 0 turns fetching off (cache only). */
export function budgetPerHour(env: NodeJS.ProcessEnv = process.env): number {
    const raw = (env.WEB_RAIL_FETCHES_PER_HOUR ?? '').trim();
    if (!/^\d+$/.test(raw)) return 600;
    return Number(raw);
}

const LONDON_CLOCK = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** An instant as a London clock, "07:05". Null for anything unparseable. */
export function londonClock(iso: string | undefined | null): string | null {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : LONDON_CLOCK.format(d);
}

/** "Portsmouth Harbour via Guildford" → the place and the via. No station name contains " via ". */
export function splitVia(displayName: string): { destination: string; via: string | null } {
    const name = String(displayName ?? '').trim();
    const at = name.lastIndexOf(' via ');
    if (at <= 0) return { destination: name, via: null };
    return { destination: name.slice(0, at).trim(), via: name.slice(at + 1).trim() };
}

/** The served company names (GET /rail/operators), as the apps show them: "Elizabeth line", not Darwin's "Elizabeth Line". */
const OPERATOR_NAMES = new Map(RAIL_OPERATORS.operators.map(o => [o.code.toUpperCase(), o.name]));

export function operatorName(code: string | undefined | null, darwinName: string | undefined | null): string | null {
    const known = code ? OPERATOR_NAMES.get(code.trim().toUpperCase()) : undefined;
    return known ?? (darwinName?.trim() || null);
}

/**
 * Busiest first by the QUARTER of the board each company runs, then by name,
 * then code: core `RailOperators.companies`. By the count itself, two companies
 * running about as many trains swapped places as trains left.
 */
export function companyOrder<T extends { code: string; name: string; trains: number }>(companies: T[]): T[] {
    const total = Math.max(1, companies.reduce((n, c) => n + c.trains, 0));
    const quarters = (n: number) => Math.floor((n * 4 + Math.floor(total / 2)) / total);
    return [...companies].sort((a, b) => quarters(b.trains) - quarters(a.trains) || a.name.localeCompare(b.name) || a.code.localeCompare(b.code));
}

export class WebRailService {
    /**
     * Past this, a board shows no live words but "Cancelled": the app's
     * `board.rail.statusMaxAgeMs` (sduiService), 25 minutes since 2026-12-26,
     * because a rail board is checked every 2 to 10 minutes and an unchanged
     * one sent only every 15. At the old 5 the website called a board stale
     * that every app still showed (PR #208 review).
     */
    static readonly STATUSES_FOR_MS = 25 * 60_000;
    /** The most trains a page gets: LDBWS's own largest board. */
    static readonly MAX_TRAINS = 40;

    /**
     * Built on first use, not when the module loads: server.ts imports this
     * before dotenv.config() runs, so WEB_RAIL_FETCHES_PER_HOUR=0 (cache only)
     * was ignored for the default 600 (PR #208 review, P1). Tests set it.
     */
    private static held: WebRailBudget | null = null;
    static get budget(): WebRailBudget { return this.held ??= new WebRailBudget(budgetPerHour(), 30); }
    static set budget(b: WebRailBudget) { this.held = b; }
    private static pending = new Map<string, Promise<unknown>>();
    static counts = { fresh: 0, fetched: 0, stale: 0, refused: 0, failed: 0, unavailable: 0 };

    static async board(crs: string, now: () => number = Date.now): Promise<WebRailResult> {
        if (!/^[A-Za-z]{3}$/.test(crs)) return { kind: 'unknown' };
        // Not loaded yet is "try again" (no-store), never a 404 the edge keeps for an hour.
        if (!RailStationService.loaded()) { this.counts.unavailable++; return { kind: 'unavailable' }; }
        const station = RailStationService.get(crs.toUpperCase());
        if (!station || station.crs.toUpperCase() !== crs.toUpperCase()) return { kind: 'unknown' };

        // Read without counting: one page view counted as a REST hit and a
        // stream hit, and a miss three times (PR #208 review).
        const served = () => {
            const payload = PredictionCache.peekFresh(station.id, Infinity) as unknown as RailStationPayload | undefined;
            const age = PredictionCache.ageOf(station.id);
            return payload && age !== null ? { payload, age } : null;
        };

        if (PredictionCache.peekFresh(station.id, RailBoardService.MAX_AGE_MS)) {
            const held = served();
            if (held) { this.counts.fresh++; return { kind: 'ok', board: this.toWeb(station, held.payload, held.age, now()) }; }
        }

        const already = this.pending.get(station.id);
        if (already || this.budget.take()) {
            const run = already ?? RailBoardService.board(station.id).finally(() => this.pending.delete(station.id));
            if (!already) this.pending.set(station.id, run);
            try {
                await run;
                const held = served();
                if (held && held.age <= RailBoardService.MAX_AGE_MS) {
                    this.counts.fetched++;
                    return { kind: 'ok', board: this.toWeb(station, held.payload, held.age, now()) };
                }
            } catch (e) {
                // Switched off while asking: refused, not an old board served
                // as if rail were on (PR #208 review).
                if (e instanceof RailSwitchedOffError) { this.counts.unavailable++; return { kind: 'unavailable' }; }
                this.counts.failed++;
            }
        } else {
            this.counts.refused++;
        }
        if (!RailSwitch.on()) { this.counts.unavailable++; return { kind: 'unavailable' }; }

        const held = served();
        if (held) { this.counts.stale++; return { kind: 'stale', board: this.toWeb(station, held.payload, held.age, now(), true) }; }
        this.counts.unavailable++;
        return { kind: 'unavailable' };
    }

    /** Pure: the cached payload in the website's shape. */
    static toWeb(station: RailStation, payload: RailStationPayload, ageMs: number, nowMs: number, stale = false): WebRailBoard {
        const old = ageMs > this.STATUSES_FOR_MS;
        const preds: RailPredictionItem[] = payload?.lines?.[RAIL_LINE_ID]?.dirs?.[RAIL_DIRECTION_ID]?.preds ?? [];
        const departures = preds
            // Once old, the clock decides what has gone; while fresh, the feed does.
            // A cancellation stays, as on the app's boards (core RailBoard.rows).
            .filter(p => !old || p.status === 'CANCELLED' || this.leavesAt(p) >= nowMs - 60_000)
            .slice(0, this.MAX_TRAINS)
            .map(p => this.departure(p, old));

        const byCode = new Map<string, { code: string; name: string; trains: number }>();
        for (const d of departures) {
            if (!d.operatorCode) continue;
            const c = byCode.get(d.operatorCode) ?? { code: d.operatorCode, name: d.operator ?? d.operatorCode, trains: 0 };
            c.trains++;
            byCode.set(d.operatorCode, c);
        }
        const companies = companyOrder([...byCode.values()]);

        return {
            station: { crs: station.crs, name: station.shortName },
            asOf: payload?.lut ?? new Date(nowMs - ageMs).toISOString(),
            ageSeconds: Math.max(0, Math.round(ageMs / 1000)),
            stale: stale || old,
            coversUntil: payload?.coversUntil ?? null,
            messages: (payload?.messages ?? []).map(m => String(m?.text ?? '').trim()).filter(Boolean),
            companies,
            departures,
        };
    }

    private static leavesAt(p: RailPredictionItem): number {
        const t = Date.parse(p.expected ?? p.std ?? p.eta);
        return Number.isNaN(t) ? Infinity : t;
    }

    private static departure(p: RailPredictionItem, old: boolean): WebRailDeparture {
        const { destination, via } = splitVia(p.displayName);
        let status: RailStatus = p.status ?? 'NO_REPORT';
        if (old && status !== 'CANCELLED') status = 'NO_REPORT';
        const out: WebRailDeparture = {
            id: p.serviceId ?? null,
            time: londonClock(p.std ?? p.eta) ?? '',
            status,
            expected: status === 'EXPECTED' ? londonClock(p.expected) : null,
            destination,
            via,
            platform: p.platform ? p.platform : null,
            operator: operatorName(p.operatorCode, p.operator),
            operatorCode: p.operatorCode ? p.operatorCode.trim().toUpperCase() : null,
            coaches: typeof p.coaches === 'number' && p.coaches > 0 ? p.coaches : null,
            type: p.serviceType ?? 'train',
            reason: p.reason ? p.reason : null,
            stops: (p.stops ?? []).map(s => {
                const stop: WebRailStop = { name: s.name, time: s.st, expected: old && !s.cancelled ? null : (s.et ?? null) };
                if (s.cancelled) stop.cancelled = true;
                return stop;
            }),
        };
        if (p.uncertain && !old) out.uncertain = true;
        return out;
    }
}
