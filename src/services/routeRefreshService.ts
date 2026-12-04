import { db } from '../config/firebase';
import { TflApiClient } from '../client/TflApiClient';
import { DataCacheService } from './dataCacheService';
import { LocalDbService } from './localDbService';
import { encodeRouteForFirestore, decodeRouteFromFirestore } from '../utils/routeEncoding';
import { viaLabelOf } from '../utils/viaKey';
import { nowMs } from '../utils/timestamps';

/**
 * Keeps saved BUS routes in step with TfL.
 *
 * Why this exists (docs/BUS_DIRECTIONS.md): a route document was built once,
 * the first time anyone asked for it, and never rebuilt. The read cascade
 * (memory → SQLite → Firestore → TfL) only reaches TfL when there is NO saved
 * copy, so an old copy was served for ever. Bus routes change often: route 7
 * was still saved as ending at Oxford Circus months after TfL cut it back to
 * Marble Arch, and the direction picker showed a bare "Towards" with no stops.
 *
 * Three ways a route gets rebuilt from TfL, all through [refresh]:
 *   1. The leader worker's sweep: every bus route whose full rebuild is older
 *      than ROUTE_MAX_AGE_MS, one at a time, gently.
 *   2. In the background when someone opens a stale route.
 *   3. Straight away (bounded wait) when the saved copy would show NO
 *      direction at the chosen stop, at most once an hour per route.
 *
 * Bus only. Rail route documents are stable, were checked stop by stop
 * (docs/DIRECTION_NAMES.md) and carry ids the Syncer reads; rebuilding them is
 * a separate decision.
 *
 * Firestore is written only when TfL's answer differs from the saved copy;
 * an unchanged route is just marked checked (memory + SQLite).
 *
 * `fullRefreshMs` marks a FULL rebuild (directions + stop lists). It is not
 * `lastUpdatedTime`, which the inline sequence enrich bumps while keeping the
 * old destinations: that is how route 7 looked fresh and was not.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** A bus route older than this is rebuilt (sweep, or background on use). */
export const ROUTE_MAX_AGE_MS = 7 * DAY;
/** When the saved copy shows nothing at a stop, rebuild now if older than this. */
export const URGENT_MIN_AGE_MS = DAY;
/** Never try the same route more often than this per process (TfL errors included). */
const MIN_ATTEMPT_GAP_MS = HOUR;
/** How long a request waits for an urgent rebuild before answering anyway. */
const URGENT_WAIT_MS = 8000;
/** Sweep: first run after boot, cadence, and the pause between routes. */
const SWEEP_FIRST_DELAY_MS = 5 * 60 * 1000;
const SWEEP_EVERY_MS = 6 * HOUR;
const SWEEP_PAUSE_MS = 1500;

/** Fetch ordered stop-ID sequences for each direction of a line from TfL. */
export async function fetchSequences(
    lineId: string,
    directions: { direction: string }[]
): Promise<{
    sequences: Record<string, string[][]>;
    sequenceVias: Record<string, (string | null)[]>;
    stationNames: Record<string, string>;
}> {
    const sequences: Record<string, string[][]> = {};
    // Index-aligned with `sequences[direction]`: the "via" half of each ordered
    // route's NAME ("Edgware ↔ Morden via Bank" → "Bank"), or null where TfL
    // gives none. Kept because the naptan list alone cannot tell two branches to
    // the same terminus apart — see utils/viaKey.ts for the whole argument.
    const sequenceVias: Record<string, (string | null)[]> = {};
    const stationNames: Record<string, string> = {};
    for (const dir of directions) {
        try {
            const d = dir.direction.toLowerCase();
            // Map circular/generic TfL directions to standard supported sequence parameters
            const tflDir = (d === 'clockwise' || d === 'all') ? 'inbound' : (d === 'anticlockwise' ? 'outbound' : d);

            const data = await TflApiClient.getLineRouteSequence(lineId, tflDir);
            sequences[dir.direction] = (data.orderedLineRoutes || []).map((r: any) => r.naptanIds || []);
            sequenceVias[dir.direction] = (data.orderedLineRoutes || []).map((r: any) => viaLabelOf(r.name));
            // Populate names from stations array
            (data.stations || []).forEach((s: any) => {
                const id = s.stationId || s.id;
                if (id && s.name) stationNames[id] = s.name;
            });
            // Also populate from stopPointSequences (more reliable ID↔name mapping)
            (data.stopPointSequences || []).forEach((seq: any) => {
                (seq.stopPoint || []).forEach((sp: any) => {
                    const id = sp.id || sp.naptanId;
                    if (id && sp.name && !stationNames[id]) stationNames[id] = sp.name;
                });
            });
        } catch {
            console.warn(`DATA: ⚠️ Could not fetch sequence for ${lineId}/${dir.direction}`);
        }
    }
    return { sequences, sequenceVias, stationNames };
}

/** Build a whole route document from TfL: directions, destinations, stop lists. Null on failure. */
export async function buildRouteFromTfl(lineId: string, mode?: string): Promise<any | null> {
    const raw = await TflApiClient.getLineRoute(lineId);
    const sectionsArray: any[] = Array.isArray(raw) ? raw : (raw?.routeSections || []);

    const dirMap: Record<string, { id: string; name: string }[]> = {};
    sectionsArray.forEach((section: any) => {
        const dir: string = (section.direction || 'outbound').toLowerCase();
        if (!dirMap[dir]) dirMap[dir] = [];
        if (section.destination && !dirMap[dir].find(d => d.id === section.destination)) {
            dirMap[dir].push({ id: section.destination, name: section.destinationName || section.destination });
        }
    });

    const directions = Object.entries(dirMap).map(([direction, destinations]) => ({ direction, destinations }));
    if (directions.length === 0) return null;
    const { sequences, sequenceVias, stationNames } = await fetchSequences(lineId, directions);

    const lineInfo = DataCacheService.getLineById(lineId)
        ?? DataCacheService.getLinesByMode(mode || '').find(l => l.id === lineId);
    const lineName = lineInfo?.name || (lineId.charAt(0).toUpperCase() + lineId.slice(1));
    const now = nowMs();
    return {
        id: lineId,
        name: lineName,
        modeName: mode || lineInfo?.modeName || '',
        directions,
        sequences,
        sequenceVias,
        stationNames,
        lastUpdatedTime: now,
        fullRefreshMs: now,
    };
}

/** JSON with object keys sorted, so two equal routes always compare equal. */
function stableJson(v: any): string {
    if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
    if (v && typeof v === 'object') {
        return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
    }
    return JSON.stringify(v ?? null);
}

/** What a route SAYS, without its timestamps: equal means a rebuild changed nothing. */
export function routeContent(route: any): string {
    const r = decodeRouteFromFirestore(route ? { ...route } : route);
    return stableJson({
        name: r?.name ?? null,
        modeName: r?.modeName ?? null,
        directions: r?.directions ?? [],
        sequences: r?.sequences ?? {},
        sequenceVias: r?.sequenceVias ?? {},
        stationNames: r?.stationNames ?? {},
    });
}

/** Every direction TfL sent has a stop list: a rebuild worth saving over the old copy. */
function complete(route: any): boolean {
    return (route.directions || []).length > 0
        && route.directions.every((d: any) => (route.sequences?.[d.direction] || []).length > 0);
}

/**
 * Where you board [branch] from a stop group [ids]: the index to start the run
 * after, or -1 when you can't board it here.
 *
 * The first group stop with a stop OUTSIDE the group somewhere after it; then
 * past any group stops straight after it, so the run starts where the bus
 * leaves. A branch that only stays in the group (it finishes at another stand
 * of the same place) is not boarded here.
 *
 * Used by the direction cards and the route list, so the two always agree.
 */
export function boardingIndex(branch: string[] | null | undefined, ids: Set<string>): number {
    if (!branch) return -1;
    let lastOutside = -1;
    for (let j = branch.length - 1; j >= 0; j--) if (!ids.has(branch[j])) { lastOutside = j; break; }
    for (let i = 0; i < lastOutside; i++) {
        if (!ids.has(branch[i])) continue;
        let k = i;
        while (k + 1 < branch.length && ids.has(branch[k + 1])) k++;
        return k < lastOutside ? k : -1;
    }
    return -1;
}

export class RouteRefreshService {
    private static inFlight = new Map<string, Promise<any | null>>();
    private static lastAttempt = new Map<string, number>();
    private static sweeping = false;

    static isBus(lineId: string, route?: any, mode?: string): boolean {
        return mode === 'bus' || route?.modeName === 'bus'
            || DataCacheService.getLineById(lineId)?.modeName === 'bus';
    }

    /** True when the route's last FULL rebuild is older than [maxAgeMs] (or never happened). */
    static isStale(route: any, maxAgeMs: number = ROUTE_MAX_AGE_MS): boolean {
        const t = Number(route?.fullRefreshMs) || 0;
        return nowMs() - t > maxAgeMs;
    }

    /**
     * Can you get ON this route at any of [stopIds]? One of them must be on a
     * stop list with a stop outside the group after it ([boardingIndex]): the
     * end of a run, or a run that only reaches another stand of the same place,
     * is where buses finish. Null when the route has no stop lists to judge by.
     */
    static boardableAt(route: any, stopIds: Set<string>): boolean | null {
        const r = decodeRouteFromFirestore(route);
        const seqs: Record<string, string[][]> | undefined = r?.sequences;
        if (!seqs || Object.keys(seqs).length === 0) return null;
        for (const branches of Object.values(seqs)) {
            for (const b of branches || []) if (boardingIndex(b, stopIds) >= 0) return true;
        }
        return false;
    }

    /**
     * Rebuild one route from TfL and save it (memory now; Firestore, whose
     * listener fans it out to SQLite and the other workers). Deduped while one
     * is running and spaced per route. Resolves to the new route, or null when
     * nothing was rebuilt; never throws.
     */
    static refresh(lineId: string, mode?: string): Promise<any | null> {
        const running = this.inFlight.get(lineId);
        if (running) return running;
        const last = this.lastAttempt.get(lineId) || 0;
        if (nowMs() - last < MIN_ATTEMPT_GAP_MS) return Promise.resolve(null);
        this.lastAttempt.set(lineId, nowMs());

        const job = (async () => {
            try {
                const route = await buildRouteFromTfl(lineId, mode);
                // A half-built route (TfL failed one direction) would be worse
                // than the old copy: keep the old one and try again later.
                if (!route || !complete(route)) {
                    console.warn(`DATA: ⚠️ Route rebuild for ${lineId} incomplete; keeping saved copy`);
                    return null;
                }
                const saved = DataCacheService.getRoute(lineId);
                if (saved && routeContent(saved) === routeContent(route)) {
                    // TfL says what we already have. No Firestore write (each one
                    // costs a read in every listener: the backend workers and the
                    // Syncer). Mark it checked here and in the shared SQLite so a
                    // restart doesn't rebuild it again; other workers learn it
                    // the next time they use the route (TfL calls, no writes).
                    // lastUpdatedTime is left alone: it is the listeners' watermark.
                    const checked = { ...saved, fullRefreshMs: route.fullRefreshMs };
                    DataCacheService.setRoute(lineId, checked);
                    await LocalDbService.upsertRoute(lineId, encodeRouteForFirestore(decodeRouteFromFirestore({ ...checked }))).catch(() => {});
                    console.log(`DATA: ✅ Route ${lineId} checked against TfL: unchanged`);
                    return checked;
                }
                DataCacheService.setRoute(lineId, route);
                try {
                    // Full overwrite, not merge: stale fields must not survive.
                    await db.collection('routes').doc(lineId).set(encodeRouteForFirestore(route));
                } catch (e: any) {
                    console.warn(`DATA: ⚠️ Route ${lineId} Firestore write failed: ${e?.message || e}`);
                    await LocalDbService.upsertRoute(lineId, encodeRouteForFirestore(route)).catch(() => {});
                }
                console.log(`DATA: 🔁 Rebuilt route ${lineId} from TfL`);
                return route;
            } catch (e: any) {
                console.warn(`DATA: ⚠️ Route rebuild for ${lineId} failed: ${e?.message || e}`);
                return null;
            } finally {
                this.inFlight.delete(lineId);
            }
        })();
        this.inFlight.set(lineId, job);
        return job;
    }

    /** Rebuild in the background if this is a stale bus route. */
    static refreshIfStale(lineId: string, route: any, mode?: string): void {
        if (!this.isBus(lineId, route, mode) || !this.isStale(route)) return;
        void this.refresh(lineId, 'bus');
    }

    /** Rebuild now, waiting at most URGENT_WAIT_MS. Null if it didn't happen in time. */
    static async refreshNow(lineId: string): Promise<any | null> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), URGENT_WAIT_MS); });
        try {
            return await Promise.race([this.refresh(lineId, 'bus'), timeout]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /** Leader worker only: sweep stale bus routes on a timer. */
    static start(leader: boolean): void {
        if (!leader) return;
        setTimeout(() => { void this.sweep(); }, SWEEP_FIRST_DELAY_MS).unref?.();
        setInterval(() => { void this.sweep(); }, SWEEP_EVERY_MS).unref?.();
    }

    /**
     * Add bus routes TfL runs that our `lines` collection lacks. Nothing else
     * kept that collection current: it was filled once, so routes TfL added
     * later (the 10, the Superloop SL12) were never offered anywhere, though
     * the stop data listed them. Add only: a route TfL drops stays, because
     * saved boards may still name it and stops no longer list it anyway.
     */
    static async addNewLines(): Promise<number> {
        let tflLines: any[] = [];
        try { tflLines = await TflApiClient.getLinesByMode('bus'); } catch { return 0; }
        let added = 0;
        for (const l of tflLines || []) {
            if (!l?.id || DataCacheService.getLineById(l.id)) continue;
            const doc = { id: l.id, name: l.name || l.id, modeName: 'bus', lastUpdatedTime: nowMs() };
            DataCacheService.setLine(l.id, doc);
            try {
                await db.collection('lines').doc(l.id).set(doc, { merge: true });
            } catch (e: any) {
                console.warn(`DATA: ⚠️ Line ${l.id} Firestore write failed: ${e?.message || e}`);
                await LocalDbService.upsertLine(l.id, 'bus', doc).catch(() => {});
            }
            added++;
            console.log(`DATA: ➕ New bus route from TfL: ${l.id}`);
        }
        return added;
    }

    /** One pass over every bus route: add new ones, then rebuild those never rebuilt or older than ROUTE_MAX_AGE_MS. */
    static async sweep(): Promise<{ checked: number; rebuilt: number }> {
        if (this.sweeping) return { checked: 0, rebuilt: 0 };
        this.sweeping = true;
        await this.addNewLines().catch(() => 0);
        // rebuilt = asked TfL (changed or not); see the per-route log lines.
        let checked = 0, rebuilt = 0;
        try {
            const lines = DataCacheService.getLinesByMode('bus');
            for (const line of lines) {
                checked++;
                if (!this.isStale(DataCacheService.getRoute(line.id))) continue;
                if (await this.refresh(line.id, 'bus')) rebuilt++;
                await new Promise(r => setTimeout(r, SWEEP_PAUSE_MS));
            }
            console.log(`DATA: 🔁 Bus route sweep: ${rebuilt} rebuilt of ${checked}`);
        } finally {
            this.sweeping = false;
        }
        return { checked, rebuilt };
    }
}
