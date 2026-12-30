import * as admin from 'firebase-admin';
import { db } from '../../config/firebase';
import { PredictionCache } from '../predictionCache';
import { RailBoardService } from './railBoardService';
import { RailStationService } from '../railStationService';

/**
 * Which stations a rail station's trains go to directly, learned from what the
 * trains do rather than from the board of the moment (owner, 2026-12-24: a
 * station set up at midnight, or a train that runs only on Sundays, must not
 * be missed).
 *
 * Until we hold National Rail's timetable this is learned:
 *  - every rail board stored in PredictionCache gives, for each train, its
 *    station and every stop after it; each stop reaches every later one
 *    (reachPairs). So one watched board teaches every station down its lines.
 *  - each pair is kept for good once seen ([KEEP_DAYS]; owner, 2026-12-30,
 *    was 35 days), so a Sunday-only train stays known once a Sunday has been
 *    watched, and production's copy never empties by itself.
 *  - [confident] says when "not reached" can be trusted: the station's own
 *    board has been seen in most two-hour slots of every day of the week
 *    (04:00 to midnight, Sunday to Saturday) within [CONFIDENT_DAYS]: the data
 *    is kept for good, but the trust it gives lapses, so a station nobody
 *    looks at any more goes back to hinting (PR #211 review). A watched
 *    station gets there in a week; one only looked at by the learning round
 *    (RailLearnRound) takes longer. Until then the app only hints, never blocks.
 *
 * Firestore `railStationReach/{stationId}`: `{ to: { stationId: lastSeenMs },
 * n: { stationId: trainsSeen }, slots: { 'weekday-block': lastSeenMs }, updatedAt }`.
 * `n` ranks the suggestions ("where most trains from here go"); a train is
 * counted once a day per worker, so it is a ranking, not a timetable count.
 *
 * National Rail's timetable (src/scripts/importRailTimetable.ts) writes the
 * same maps, and `tt: { weekday, saturday, sunday }`: when each kind of day's
 * timetable was last read for this station. Read for all three within
 * [TIMETABLE_TRUST_DAYS], "not reached" is trusted at once
 * ([timetableComplete]); it lapses by itself if the import stops. `timetable: true`, written by hand,
 * still counts.
 */

export interface ReachDoc {
    to: Record<string, number>;
    n: Record<string, number>;
    slots: Record<string, number>;
    timetable?: boolean;
}

export interface ReachStore {
    read(stationId: string): Promise<ReachDoc | null>;
    /** Merges: the stations and slots given are set, [counts] are added, everything else is kept. */
    merge(stationId: string, to: Record<string, number>, slots: Record<string, number>, counts: Record<string, number>): Promise<void>;
}

const COLLECTION = 'railStationReach';

/** A stored destination record, malformed fields left out. */
export function reachDocOf(data: any): ReachDoc {
    const to: Record<string, number> = {};
    for (const [id, at] of Object.entries(data.to || {})) {
        if (typeof at === 'number' && Number.isFinite(at)) to[id] = at;
    }
    const n: Record<string, number> = {};
    for (const [id, count] of Object.entries(data.n || {})) {
        if (typeof count === 'number' && Number.isFinite(count)) n[id] = count;
    }
    const slots: Record<string, number> = {};
    for (const [slot, at] of Object.entries(data.slots || {})) {
        if (/^[0-6]-\d{2}$/.test(slot) && typeof at === 'number' && Number.isFinite(at)) slots[slot] = at;
    }
    return { to, n, slots, timetable: data.timetable === true || timetableComplete(data.tt, Date.now()) };
}

const firestoreStore: ReachStore = {
    async read(stationId) {
        const snap = await db.collection(COLLECTION).doc(stationId).get();
        return snap.exists ? reachDocOf(snap.data() || {}) : null;
    },
    async merge(stationId, to, slots, counts) {
        const body: Record<string, unknown> = { updatedAt: Date.now() };
        // Never an empty map: a merge may take it as the whole value.
        if (Object.keys(to).length > 0) body.to = to;
        if (Object.keys(slots).length > 0) body.slots = slots;
        if (Object.keys(counts).length > 0) {
            body.n = Object.fromEntries(Object.entries(counts).map(([id, k]) => [id, admin.firestore.FieldValue.increment(k)]));
        }
        await db.collection(COLLECTION).doc(stationId).set(body, { merge: true });
    },
};

/**
 * How long a timetable read is trusted to say "no direct trains". Not learned
 * data: what was read stays for good ([RailStationReach.KEEP_DAYS]); only the
 * trust lapses if the import stops, since a timetable says nothing about
 * trains added after it.
 */
export const TIMETABLE_TRUST_DAYS = 35;

/**
 * Whether the timetable has been read for every kind of day, a weekday, a
 * Saturday and a Sunday, within [TIMETABLE_TRUST_DAYS] of [now]: only
 * then does a station missing from it mean no direct trains (a Sunday-only
 * train is in Sunday's timetable alone).
 */
export function timetableComplete(tt: unknown, now: number): boolean {
    if (!tt || typeof tt !== 'object') return false;
    const cutoff = now - TIMETABLE_TRUST_DAYS * 86_400_000;
    return (['weekday', 'saturday', 'sunday'] as const).every(k => {
        const at = (tt as Record<string, unknown>)[k];
        return typeof at === 'number' && Number.isFinite(at) && at >= cutoff && at <= now + 86_400_000;
    });
}

/**
 * Every (from, to) a stored board shows a train making directly: the board's
 * station to each stop after it, and each stop to every later one. Stops with
 * no rail id add nothing. A stop cancelled today is still a stop the train
 * makes. Ids as they come; the caller resolves them to each station's own id.
 */
export function reachPairs(boardId: string, payload: unknown): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const { route } of trainRoutes(boardId, payload)) {
        for (let i = 0; i < route.length - 1; i++) {
            let set = out.get(route[i]);
            if (!set) { set = new Set(); out.set(route[i], set); }
            for (let j = i + 1; j < route.length; j++) set.add(route[j]);
        }
    }
    return out;
}

/** How many trains a stored board shows, cancelled ones included. */
export function trainCount(payload: unknown): number {
    const lines = (payload as any)?.lines;
    if (!lines || typeof lines !== 'object') return 0;
    let n = 0;
    for (const line of Object.values(lines) as any[]) {
        for (const dir of Object.values(line?.dirs || {}) as any[]) {
            if (Array.isArray(dir?.preds)) n += dir.preds.length;
        }
    }
    return n;
}

/** Each train on a stored board: a key for it today, and its route from the board on. */
export function trainRoutes(boardId: string, payload: unknown): Array<{ key: string; route: string[] }> {
    const out: Array<{ key: string; route: string[] }> = [];
    const lines = (payload as any)?.lines;
    if (!lines || typeof lines !== 'object') return out;
    for (const line of Object.values(lines) as any[]) {
        for (const dir of Object.values(line?.dirs || {}) as any[]) {
            for (const pred of (Array.isArray(dir?.preds) ? dir.preds : [])) {
                const route = [boardId];
                for (const stop of (Array.isArray(pred?.stops) ? pred.stops : [])) {
                    const id = String(stop?.id || '').trim().toUpperCase();
                    if (RailBoardService.isRailId(id) && !route.includes(id)) route.push(id);
                }
                if (route.length < 2) continue;
                const key = String(pred?.serviceId || `${pred?.destId}|${pred?.std}|${pred?.operatorCode}`);
                out.push({ key: `${boardId}|${key}`, route });
            }
        }
    }
    return out;
}

const LONDON = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hourCycle: 'h23' });
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The two-hour slot of the week [ms] falls in, London time: `weekday-block`, Sunday 0, block 0 for 00:00 to 02:00. */
export function londonSlot(ms: number): string {
    const parts = LONDON.formatToParts(new Date(ms));
    const day = WEEKDAYS.indexOf(parts.find(p => p.type === 'weekday')?.value ?? 'Sun');
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24;
    return `${Math.max(0, day)}-${String(Math.floor(hour / 2)).padStart(2, '0')}`;
}

/** The slots trains run in: 04:00 to midnight, every day. A "no" needs most of them seen. */
export const SERVICE_SLOTS: string[] = [0, 1, 2, 3, 4, 5, 6]
    .flatMap(d => [2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(b => `${d}-${String(b).padStart(2, '0')}`));

/** The share of [SERVICE_SLOTS] seen at or after [cutoff], 0 to 1. */
export function coverageOf(slots: Record<string, number>, cutoff: number): number {
    const seen = SERVICE_SLOTS.filter(s => slots[s] !== undefined && slots[s] >= cutoff).length;
    return seen / SERVICE_SLOTS.length;
}

export interface Reach {
    /** Station ids reached directly, sorted. */
    to: string[];
    /**
     * Where most of the trains seen go, most first, up to [TOP]: for the
     * suggestions. [weight] is how many trains go there next to the busiest of
     * them, 0 to 1 (1 for the busiest), for the bar under each.
     */
    top: Array<{ id: string; name: string; weight: number }>;
    /** The same [weight] for every station reached that trains have been counted to, by id. */
    weights: Record<string, number>;
    /** Whether a station missing from [to] can be called "no direct trains". */
    confident: boolean;
    /** How much of the week this station's own board has been seen in, 0 to 1. */
    coverage: number;
}

type Waiting = { to: Record<string, number>; n: Record<string, number>; slots: Record<string, number> };

/**
 * What the reach store holds in memory between writes, kept on this machine
 * over a restart (2026-12-27). Shutdown has about a second and a half before
 * PM2 stops the process, too little for hundreds of Firestore writes, so the
 * waiting counts went with it; and every restart started the hour and the day
 * over, so on a server restarted often the counts were never written at all.
 */
export interface ReachWaitingStore {
    load(): Promise<ReachWaitingSaved | null>;
    save(saved: ReachWaitingSaved): Promise<void>;
    clear(): Promise<void>;
}
export interface ReachWaitingSaved {
    pending: Record<string, Waiting>;
    countsDueAt: number;
    flushAt: number;
    counted: { day: string; keys: string[] };
    /**
     * The pairs and slots already written, so a restart does not take every
     * station it sees as new and write it again within the hour.
     */
    written?: Record<string, { to: Record<string, number>; slots: Record<string, number> }>;
}

export class RailStationReach {
    /**
     * How long a destination, a slot and a count stay known after last seen:
     * for good (owner, 2026-12-30; was 35 days). [keptSince] is the one place it is read.
     */
    static readonly KEEP_DAYS = Infinity;
    /** The oldest last-seen time still kept at [now]: -Infinity while [KEEP_DAYS] is for good. */
    static keptSince(now: number): number {
        return Number.isFinite(this.KEEP_DAYS) ? now - this.KEEP_DAYS * 86_400_000 : -Infinity;
    }
    /**
     * How recent the slots must be for [confident]: 35 days. Not learned data
     * (the slots stay for good); trust in them. With learning stopped, a
     * station's "no direct trains" would otherwise block for good, even after
     * a new direct train starts (PR #211 review): the app goes back to hinting.
     */
    static readonly CONFIDENT_DAYS = 35;
    /** A pair already written is written again at most this often. */
    static readonly REFRESH_SEEN_MS = 3 * 86_400_000;
    static readonly CACHE_MS = 10 * 60_000;
    /** Nothing here is urgent (each worker answers from memory), so writes are gathered for minutes. */
    /**
     * Writes wait this long, counts added up in memory meanwhile (2026-12-26:
     * every new train adds to every station on its route, so every 5 minutes
     * meant most stations rewritten every 5 minutes on a busy server).
     */
    static readonly FLUSH_MS = 60 * 60_000;
    static readonly TOP = 12;

    /**
     * A slot already written is written again at most this often: 3 days, as a
     * pair ([REFRESH_SEEN_MS]). A slot is kept for good ([KEEP_DAYS]), so nothing
     * is lost, and at 20 hours almost every learning round rewrote its stations' slots,
     * about 6,800 writes a day for slots alone (PR #208 review).
     */
    static readonly REFRESH_SLOT_MS = 3 * 86_400_000;

    /**
     * A station with only train counts to add (nothing new learned) waits this
     * long, its counts added up in memory (2026-12-27: every train adds to
     * every station on its route, so the hourly write rewrote every station
     * any watched train called at, about 2,000 to 4,500 writes an hour on
     * staging while trains ran, past the free plan's 20,000 a day). A station
     * with a new pair or slot is written within the hour, its counts with it.
     * On shutdown what is waiting is kept on this machine (`keepWaiting`) and
     * picked up on the next start (`pickUp`), with when the next writes are due,
     * so a restart neither loses counts nor puts the writes off.
     */
    static readonly COUNTS_EVERY_MS = 24 * 3_600_000;
    private static countsDueAt = 0;
    /** When the hourly write is due (0: nothing waiting). */
    private static flushAt = 0;
    /** Where what is waiting is kept over a restart; null keeps nothing (tests, a server not learning). */
    static keep: ReachWaitingStore | null = null;

    /** Share of the week's slots needed before a "no" is trusted; 0 trusts any (env, for testing). */
    static confidentShare(): number {
        const raw = Number(process.env.RAIL_REACH_CONFIDENT_SHARE);
        return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.9;
    }

    static store: ReachStore = firestoreStore;
    static now: () => number = () => Date.now();

    private static known = new Map<string, { to: Record<string, number>; n: Record<string, number>; slots: Record<string, number>; timetable: boolean; readAt: number }>();
    private static pending = new Map<string, { to: Record<string, number>; n: Record<string, number>; slots: Record<string, number> }>();
    private static timer: ReturnType<typeof setTimeout> | null = null;
    /** Trains already counted today, so a board seen every minute counts each train once. */
    private static counted = { day: '', keys: new Set<string>() };

    private static own(id: string): string {
        return RailStationService.get(id)?.id ?? id;
    }

    /** For PredictionCache.onStored: memory only, the write comes later in a batch. */
    static observe(stationId: string, payload: unknown): void {
        if (!RailBoardService.isRailId(stationId)) return;
        const now = this.now();
        const board = this.own(stationId);
        const day = new Date(now).toISOString().slice(0, 10);
        // The slots the board vouches for: now, and on to the time it says every
        // train before is shown (a quiet board looks two hours further), at most six hours.
        // Not a board with no train at all: that is a day with no service (Christmas
        // Day, a strike, a closure) as often as a quiet hour, and a slot it vouched
        // for would let "no direct trains" be said from a day nothing ran (2026-12-25:
        // 2,601 stations had slots, most from Christmas boards). A station with no
        // trains in some hours is never "confident" then, and greys nothing: the safe way.
        const until = Date.parse(String((payload as any)?.coversUntil ?? ''));
        const end = Number.isFinite(until) ? Math.min(until, now + 6 * 3_600_000) : now;
        let added = false;
        if (trainCount(payload) > 0) {
            for (let t = now; t <= end; t += 2 * 3_600_000) {
                if (this.noteSlot(board, londonSlot(t), now)) added = true;
            }
        }
        for (const [from, tos] of reachPairs(stationId, payload)) {
            const own = this.own(from);
            const ids: string[] = [];
            for (const t of tos) { const o = this.own(t); if (o !== own) ids.push(o); }
            if (this.note(own, ids, now)) added = true;
        }
        if (this.counted.day !== day) this.counted = { day, keys: new Set() };
        for (const { key, route } of trainRoutes(stationId, payload)) {
            if (this.counted.keys.has(key)) continue;
            this.counted.keys.add(key);
            const own = route.map(id => this.own(id));
            for (let i = 0; i < own.length - 1; i++) {
                const w = this.waiting(own[i]);
                for (let j = i + 1; j < own.length; j++) {
                    if (own[j] !== own[i]) w.n[own[j]] = (w.n[own[j]] ?? 0) + 1;
                }
                added = true;
            }
        }
        if (added) this.schedule();
    }

    private static waiting(stationId: string) {
        let w = this.pending.get(stationId);
        if (!w) { w = { to: {}, n: {}, slots: {} }; this.pending.set(stationId, w); }
        return w;
    }

    private static noteSlot(stationId: string, slot: string, at: number): boolean {
        const last = Math.max(this.known.get(stationId)?.slots[slot] ?? 0, this.pending.get(stationId)?.slots[slot] ?? 0);
        if (at - last < this.REFRESH_SLOT_MS) return false;
        this.waiting(stationId).slots[slot] = at;
        return true;
    }

    private static note(stationId: string, ids: string[], at: number): boolean {
        const known = this.known.get(stationId);
        let added = false;
        for (const id of ids) {
            const last = Math.max(known?.to[id] ?? 0, this.pending.get(stationId)?.to[id] ?? 0);
            if (at - last < this.REFRESH_SEEN_MS) continue;
            this.waiting(stationId).to[id] = at;
            added = true;
        }
        return added;
    }

    private static schedule(delayMs = this.FLUSH_MS): void {
        if (this.timer) return;
        this.flushAt = this.now() + delayMs;
        this.timer = setTimeout(() => { this.timer = null; this.flushAt = 0; void this.flush(); }, delayMs);
        (this.timer as any)?.unref?.();
    }

    /** Writes what is waiting. A failed write is dropped: the next board seen brings it back. */
    /** [everything]: counts too, whatever their day (shutdown, so a restart loses none). */
    static async flush(everything = false): Promise<void> {
        const now = this.now();
        if (this.countsDueAt === 0) this.countsDueAt = now + this.COUNTS_EVERY_MS;
        const countsDue = everything || now >= this.countsDueAt;
        if (countsDue) this.countsDueAt = now + this.COUNTS_EVERY_MS;
        const learned = (w: { to: Record<string, number>; slots: Record<string, number> }) =>
            Object.keys(w.to).length > 0 || Object.keys(w.slots).length > 0;
        const batch = [...this.pending].filter(([, w]) => countsDue || learned(w));
        for (const [stationId] of batch) this.pending.delete(stationId);
        // Ten at a time: an hour's stations are written in seconds, as a restart needs.
        for (let i = 0; i < batch.length; i += 10) await Promise.all(batch.slice(i, i + 10).map(([stationId, w]) => this.write(stationId, w)));
        if (batch.length > 0 || this.pending.size > 0) {
            const news = batch.filter(([, w]) => learned(w)).length;
            console.log(`RAIL_REACH: wrote ${batch.length} station(s) (${news} learned something, ${batch.length - news} counts only); ${this.pending.size} counting until the daily write`);
        }
        if (this.pending.size > 0) this.schedule();
    }

    /**
     * Writes one station. Known only once saved: marked first, a failed write
     * was not tried again for 3 days, its counts stayed added here, and
     * `keepWaiting` kept the unsaved pairs across a restart (PR #208 review).
     * A failed write goes back to waiting, with anything noted meanwhile.
     */
    private static async write(stationId: string, w: { to: Record<string, number>; n: Record<string, number>; slots: Record<string, number> }): Promise<void> {
        try {
            await this.store.merge(stationId, w.to, w.slots, w.n);
        } catch (e: any) {
            console.warn(`RAIL_REACH: could not save ${stationId}: ${e?.message ?? e}`);
            const back = this.waiting(stationId);
            for (const [id, at] of Object.entries(w.to)) back.to[id] = Math.max(back.to[id] ?? 0, at);
            for (const [id, k] of Object.entries(w.n)) back.n[id] = (back.n[id] ?? 0) + k;
            for (const [slot, at] of Object.entries(w.slots)) back.slots[slot] = Math.max(back.slots[slot] ?? 0, at);
            return;
        }
        const known = this.known.get(stationId) ?? { to: {}, n: {}, slots: {}, timetable: false, readAt: 0 };
        for (const [id, at] of Object.entries(w.to)) known.to[id] = Math.max(known.to[id] ?? 0, at);
        for (const [id, k] of Object.entries(w.n)) known.n[id] = (known.n[id] ?? 0) + k;
        for (const [slot, at] of Object.entries(w.slots)) known.slots[slot] = Math.max(known.slots[slot] ?? 0, at);
        this.known.set(stationId, known);
    }

    /** Where [stationId]'s trains go directly. Never throws; with nothing known, empty and not confident. */
    static async get(stationId: string): Promise<Reach> {
        const now = this.now();
        let known = this.known.get(stationId);
        if (!known || now - known.readAt > this.CACHE_MS) {
            let doc: ReachDoc | null = null;
            let read = false;
            try { doc = await this.store.read(stationId); read = true; }
            catch (e: any) { console.warn(`RAIL_REACH: could not read ${stationId}: ${e?.message ?? e}`); }
            // Read: the stored record replaces this worker's copy, so a destination
            // removed by hand (or by a copy) goes within [CACHE_MS], no restart
            // (PR #211 review). It holds everything this worker wrote; what is
            // still waiting is added below. Not read: keep what this worker had.
            const from = read ? doc : known;
            known = {
                to: { ...(from?.to ?? {}) },
                n: { ...(from?.n ?? {}) },
                slots: { ...(from?.slots ?? {}) },
                timetable: from?.timetable === true,
                readAt: now,
            };
            this.known.set(stationId, known);
        }
        // The board held now counts too, so a station opened for the first time
        // still answers with its next few hours.
        const held = PredictionCache.peekFresh(stationId, RailBoardService.MAX_AGE_MS);
        if (held && this.learning) this.observe(stationId, held);

        const cutoff = this.keptSince(now);
        const ids = new Set<string>();
        for (const [id, at] of Object.entries(known.to)) if (at >= cutoff) ids.add(id);
        const w = this.pending.get(stationId);
        for (const id of Object.keys(w?.to ?? {})) ids.add(id);
        const slots = { ...known.slots };
        for (const [slot, at] of Object.entries(w?.slots ?? {})) slots[slot] = Math.max(slots[slot] ?? 0, at);
        const coverage = coverageOf(slots, now - this.CONFIDENT_DAYS * 86_400_000);
        const share = this.confidentShare();
        const count = (id: string) => (known!.n[id] ?? 0) + (w?.n[id] ?? 0);
        const counted = [...ids].filter(id => count(id) > 0);
        // Next to the busiest: a share of all trains would need every train
        // counted from the first day, and the counts began before that total.
        const most = counted.reduce((m, id) => Math.max(m, count(id)), 0);
        const weight = (id: string) => most > 0 ? Math.round(count(id) / most * 100) / 100 : 0;
        const top = counted
            .sort((a, b) => count(b) - count(a) || a.localeCompare(b))
            .slice(0, this.TOP)
            .map(id => { const st = RailStationService.get(id); return { id, name: st?.shortName || st?.name || '', weight: weight(id) }; })
            .filter(t => t.name);
        return {
            to: [...ids].sort(),
            top,
            weights: Object.fromEntries(counted.map(id => [id, weight(id)])),
            confident: known.timetable || share === 0 || coverage >= share,
            coverage: Math.round(coverage * 100) / 100,
        };
    }

    /** How many places each station's own trains reach, read once a day (suggestion ranking). */
    private static sizes = new Map<string, { n: number; at: number }>();
    static readonly SIZE_MS = 86_400_000;

    /**
     * How many stations each of [ids]' own trains were counted reaching in the
     * kept days ([KEEP_DAYS], for good), for ranking suggestions: from memory
     * when read in the last day, otherwise one read each, together. A failed read counts 0 and
     * is tried again in ten minutes, never blocking the answer.
     */
    static async reachSizes(ids: string[]): Promise<Record<string, number>> {
        const now = this.now();
        const cutoff = this.keptSince(now);
        const out: Record<string, number> = {};
        const missing: string[] = [];
        for (const id of new Set(ids)) {
            const hit = this.sizes.get(id);
            if (hit && now - hit.at < this.SIZE_MS) out[id] = hit.n;
            else missing.push(id);
        }
        await Promise.all(missing.map(async id => {
            try {
                const doc = await this.store.read(id);
                const n = Object.values(doc?.to ?? {}).filter(at => at >= cutoff).length;
                this.sizes.set(id, { n, at: now });
                out[id] = n;
            } catch (e: any) {
                this.sizes.set(id, { n: 0, at: now - this.SIZE_MS + this.CACHE_MS });
                out[id] = 0;
                console.warn(`RAIL_REACH: could not size ${id}: ${e?.message ?? e}`);
            }
        }));
        return out;
    }

    /** The size [reachSizes] last read for [id], without reading (search ranks with what is known). */
    static cachedSize(id: string): number | undefined {
        const hit = this.sizes.get(id);
        return hit && this.now() - hit.at < this.SIZE_MS ? hit.n : undefined;
    }

    private static started = false;

    /** Whether this server learns from boards (see RailStationOperators.learning). */
    static learning = true;

    /** Starts listening to every board stored (server startup), not on import. */
    static start(): void {
        if (this.started || !this.learning) return;
        this.started = true;
        void this.pickUp();
        PredictionCache.onStored((id, payload) => this.observe(id, payload));
    }

    /**
     * Shutdown: what is waiting, kept on this machine in one local write (fast
     * enough for the moment shutdown has), not written to Firestore. Never throws.
     */
    static async keepWaiting(): Promise<void> {
        if (!this.keep || (this.pending.size === 0 && this.known.size === 0)) return;
        try {
            const written: NonNullable<ReachWaitingSaved['written']> = {};
            for (const [id, k] of this.known) written[id] = { to: k.to, slots: k.slots };
            await this.keep.save({
                pending: Object.fromEntries(this.pending),
                countsDueAt: this.countsDueAt,
                flushAt: this.flushAt,
                counted: { day: this.counted.day, keys: [...this.counted.keys] },
                written,
            });
            console.log(`RAIL_REACH: kept ${this.pending.size} station(s) waiting and ${this.known.size} known on this machine for the next start`);
        } catch (e: any) {
            console.warn(`RAIL_REACH: could not keep what was waiting: ${e?.message ?? e}`);
        }
    }

    /**
     * Start: takes back what the last shutdown kept, deleting the kept copy
     * first so it is never added twice, and keeps the write times it had.
     * Never throws.
     */
    static async pickUp(): Promise<void> {
        if (!this.keep) return;
        let saved: ReachWaitingSaved | null = null;
        try {
            saved = await this.keep.load();
            if (saved) await this.keep.clear();
        } catch (e: any) {
            console.warn(`RAIL_REACH: could not pick up what was waiting: ${e?.message ?? e}`);
            return;
        }
        if (!saved || typeof saved.pending !== 'object') return;
        // What was written before: never read as fresh (readAt 0), so get() still reads the stored doc.
        for (const [id, w] of Object.entries(saved.written ?? {})) {
            const k = this.known.get(id) ?? { to: {}, n: {}, slots: {}, timetable: false, readAt: 0 };
            for (const [to, at] of Object.entries(w?.to ?? {})) k.to[to] = Math.max(k.to[to] ?? 0, at);
            for (const [slot, at] of Object.entries(w?.slots ?? {})) k.slots[slot] = Math.max(k.slots[slot] ?? 0, at);
            this.known.set(id, k);
        }
        let stations = 0;
        for (const [stationId, w] of Object.entries(saved.pending)) {
            const into = this.waiting(stationId);
            for (const [id, at] of Object.entries(w?.to ?? {})) into.to[id] = Math.max(into.to[id] ?? 0, at);
            for (const [id, k] of Object.entries(w?.n ?? {})) into.n[id] = (into.n[id] ?? 0) + k;
            for (const [slot, at] of Object.entries(w?.slots ?? {})) into.slots[slot] = Math.max(into.slots[slot] ?? 0, at);
            stations++;
        }
        const now = this.now();
        if (saved.countsDueAt > 0) this.countsDueAt = saved.countsDueAt;
        if (saved.counted?.day === new Date(now).toISOString().slice(0, 10)) {
            if (this.counted.day !== saved.counted.day) this.counted = { day: saved.counted.day, keys: new Set() };
            for (const key of saved.counted.keys ?? []) this.counted.keys.add(key);
        }
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        if (this.pending.size > 0) this.schedule(Math.max(1000, (saved.flushAt || now + this.FLUSH_MS) - now));
        console.log(`RAIL_REACH: picked up ${stations} station(s) waiting and ${Object.keys(saved.written ?? {}).length} known from before the restart`);
    }

    /** Tests only. */
    static reset(): void {
        this.sizes.clear();
        this.known.clear();
        this.pending.clear();
        this.counted = { day: '', keys: new Set() };
        this.countsDueAt = 0;
        this.flushAt = 0;
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    }
}
