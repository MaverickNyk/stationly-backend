import { db } from '../../config/firebase';
import { PredictionCache } from '../predictionCache';
import { RailBoardService } from './railBoardService';
import { RailStationService } from '../railStationService';

/**
 * Which train companies serve a National Rail station: every company seen on
 * its board, ever ([KEEP_DAYS]), so a station's settings can offer all
 * of them and not only the ones running at that moment (owner, 2026-12-24:
 * "the station might serve more trains"). London Kings Cross at 19:10 on
 * Christmas Eve had Great Northern alone on its board; LNER, Hull Trains,
 * Grand Central and Lumo all run there.
 *
 * Learned, because there is no list to read. National Rail's daily timetable
 * would say outright (the Syncer has a loader waiting for that feed), but it is
 * a separate data product we do not take yet. Until then:
 *
 *  - every rail board stored in PredictionCache, the Syncer's and our own
 *    fetches alike, adds its companies to its station and to every station
 *    its trains call at (operatorsByStation). They are kept in Firestore
 *    `railStationOperators/{stationId}` as `ops.{code}: lastSeenMs`, so every
 *    worker and every user's boards add to one list;
 *  - when anyone asks for a station, at most once a day, one plain board for
 *    the two hours before now and one for two to four hours ahead
 *    (RailBoardService.operatorsAround), so the list is wider than the board
 *    in front of the user. Daily, not weekly: a first look on a holiday
 *    evening finds little (Kings Cross on Christmas Eve, 17:40 to 23:40:
 *    Great Northern alone), and the next day's finds the rest.
 *
 * Kept for good (owner, 2026-12-30): learning stops once a sweep finds almost
 * nothing new, and production only gets copies, so a 35-day expiry would have
 * emptied both by itself. A franchise that ends is removed by hand.
 * Writes are batched and at most one per company per station per
 * [REFRESH_SEEN_MS] per worker; reads come from memory for [CACHE_MS].
 */
export interface OperatorsDoc {
    ops: Record<string, number>;
    probedAt: number;
}

export interface OperatorsStore {
    read(stationId: string): Promise<OperatorsDoc | null>;
    /** Merges: the codes given are set, every other code is kept. */
    merge(stationId: string, ops: Record<string, number>, probedAt?: number): Promise<void>;
    /** Every station's companies at once, for the index a search reads (one read a station). */
    all?(): Promise<Map<string, Record<string, number>>>;
    /** Only the stations changed after [ms] (`updatedAt`): an index kept up to date for about one read. */
    since?(ms: number): Promise<{ ops: Map<string, Record<string, number>>; newest: number }>;
}

/** The index as last read, kept on this machine so a restart reads only what changed since. */
export interface IndexSnapshot {
    index: Map<string, Record<string, number>>;
    /** Changes after this (`updatedAt`) are not in it. */
    newest: number;
    /** When it was last read whole. */
    fullAt: number;
}
export interface IndexSnapshotStore {
    load(): Promise<IndexSnapshot | null>;
    save(snapshot: IndexSnapshot): Promise<void>;
}

/** Only real timestamps: a malformed field must not stand for a company. */
export function opsOf(raw: unknown): Record<string, number> {
    const ops: Record<string, number> = {};
    for (const [code, at] of Object.entries((raw as Record<string, unknown>) || {})) {
        if (typeof at === 'number' && Number.isFinite(at)) ops[code] = at;
    }
    return ops;
}

const COLLECTION = 'railStationOperators';

const firestoreStore: OperatorsStore = {
    async read(stationId) {
        const snap = await db.collection(COLLECTION).doc(stationId).get();
        if (!snap.exists) return null;
        const data = snap.data() || {};
        return { ops: opsOf(data.ops), probedAt: typeof data.probedAt === 'number' ? data.probedAt : 0 };
    },
    async all() {
        const snap = await db.collection(COLLECTION).select('ops').get();
        const out = new Map<string, Record<string, number>>();
        for (const doc of snap.docs) out.set(doc.id, opsOf(doc.get('ops')));
        return out;
    },
    async since(ms) {
        const snap = await db.collection(COLLECTION).where('updatedAt', '>', ms).select('ops', 'updatedAt').get();
        const ops = new Map<string, Record<string, number>>();
        let newest = ms;
        for (const doc of snap.docs) {
            ops.set(doc.id, opsOf(doc.get('ops')));
            const at = doc.get('updatedAt');
            if (typeof at === 'number' && at > newest) newest = at;
        }
        return { ops, newest };
    },
    async merge(stationId, ops, probedAt) {
        const body: Record<string, unknown> = { updatedAt: Date.now() };
        // Never an empty `ops`: a merge may take an empty map as the whole
        // value and clear every company already kept.
        if (Object.keys(ops).length > 0) body.ops = ops;
        if (probedAt !== undefined) body.probedAt = probedAt;
        await db.collection(COLLECTION).doc(stationId).set(body, { merge: true });
    },
};

/**
 * The companies a stored board shows serving each station: the board's own
 * station, and every station its trains call at (a Thameslink train on St
 * Pancras's board serves Luton, Bedford and Brighton too). So one watched
 * board teaches the companies of every station down its lines, where the
 * board alone covers two hours at one station.
 */
export function operatorsByStation(boardId: string, payload: unknown): Map<string, string[]> {
    const out = new Map<string, Set<string>>();
    const add = (id: string, code: string) => {
        if (!out.has(id)) out.set(id, new Set());
        out.get(id)!.add(code);
    };
    const lines = (payload as any)?.lines;
    if (!lines || typeof lines !== 'object') return new Map();
    for (const line of Object.values(lines) as any[]) {
        for (const dir of Object.values(line?.dirs || {}) as any[]) {
            for (const pred of (Array.isArray(dir?.preds) ? dir.preds : [])) {
                const code = String(pred?.operatorCode || '').trim().toUpperCase();
                if (!/^[A-Z0-9]{2,3}$/.test(code)) continue;
                add(boardId, code);
                for (const stop of (Array.isArray(pred?.stops) ? pred.stops : [])) {
                    const id = String(stop?.id || '').trim().toUpperCase();
                    if (RailBoardService.isRailId(id)) add(id, code);
                }
            }
        }
    }
    return new Map([...out].map(([id, codes]) => [id, [...codes]]));
}

/** Every company code on a stored board, upper case, each once. */
export function operatorCodesIn(payload: unknown): string[] {
    const codes = new Set<string>();
    const lines = (payload as any)?.lines;
    if (!lines || typeof lines !== 'object') return [];
    for (const line of Object.values(lines) as any[]) {
        for (const dir of Object.values(line?.dirs || {}) as any[]) {
            for (const pred of (Array.isArray(dir?.preds) ? dir.preds : [])) {
                const code = String(pred?.operatorCode || '').trim().toUpperCase();
                if (/^[A-Z0-9]{2,3}$/.test(code)) codes.add(code);
            }
        }
    }
    return [...codes];
}

export class RailStationOperators {
    /**
     * How long a company stays known after it was last seen: for good
     * (owner, 2026-12-30; was 35 days). [keptSince] is the one place it is read.
     */
    static readonly KEEP_DAYS = Infinity;
    /** The oldest last-seen time still kept at [now]: -Infinity while [KEEP_DAYS] is for good. */
    static keptSince(now: number): number {
        return Number.isFinite(this.KEEP_DAYS) ? now - this.KEEP_DAYS * 86_400_000 : -Infinity;
    }
    /** A company already written for a station is written again at most this often. */
    static readonly REFRESH_SEEN_MS = 3 * 86_400_000;
    static readonly PROBE_EVERY_MS = 86_400_000;
    /** After a probe that could not ask (switched off, no answer), try again this soon. */
    static readonly PROBE_RETRY_MS = 30 * 60_000;
    static readonly CACHE_MS = 10 * 60_000;
    static readonly FLUSH_MS = 30_000;

    static store: OperatorsStore = firestoreStore;
    static now: () => number = () => Date.now();

    /** What this worker knows, per station: code → last seen, when probed, when read. */
    private static known = new Map<string, { ops: Record<string, number>; probedAt: number; readAt: number }>();
    /** Waiting to be written, per station. */
    private static pending = new Map<string, Record<string, number>>();
    private static timer: ReturnType<typeof setTimeout> | null = null;
    private static asking = new Map<string, Promise<string[]>>();
    /**
     * Every station's companies, read whole every [INDEX_EVERY_MS], so a
     * station search can name each result's companies (owner, 2026-12-25:
     * "make those cards more helpful") without a read per station, and never
     * a National Rail call. Each worker holds its own; [cached] adds what this
     * worker has read and seen since.
     */
    private static index = new Map<string, Record<string, number>>();
    static readonly INDEX_EVERY_MS = 3 * 3_600_000;
    private static indexTimers: Array<ReturnType<typeof setTimeout>> = [];

    /** For PredictionCache.onStored: memory only, the write comes later in a batch. */
    static observe(stationId: string, payload: unknown): void {
        if (!RailBoardService.isRailId(stationId)) return;
        const now = this.now();
        let added = false;
        // Kept under each station's own id, whichever of its ids it came in under.
        for (const [id, codes] of operatorsByStation(stationId, payload)) {
            const own = RailStationService.get(id)?.id ?? id;
            if (this.note(own, codes, now)) added = true;
        }
        if (added) this.schedule();
    }

    /** Records [codes] as seen at [at]; true when something new needs writing. */
    private static note(stationId: string, codes: string[], at: number): boolean {
        const known = this.known.get(stationId);
        const indexed = this.index.get(stationId);
        const waiting = this.pending.get(stationId) ?? {};
        let added = false;
        for (const code of codes) {
            // The index too: after a restart `known` is empty while the index
            // (read whole at start) has every station's dates, and every pair
            // seen looked new and was written again within 30 s (PR #208 review, P1).
            const last = Math.max(known?.ops[code] ?? 0, indexed?.[code] ?? 0, waiting[code] ?? 0);
            if (at - last < this.REFRESH_SEEN_MS) continue;
            waiting[code] = at;
            added = true;
        }
        if (added) this.pending.set(stationId, waiting);
        return added;
    }

    private static schedule(): void {
        if (this.timer) return;
        this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.FLUSH_MS);
        (this.timer as any)?.unref?.();
    }

    /**
     * Writes what is waiting. A failed write is dropped and NOT counted as
     * known, so the next board seen brings it back (as this said, but known was
     * marked first, and a failed write was not tried again for 3 days: PR #208
     * review).
     */
    static async flush(): Promise<void> {
        const batch = [...this.pending];
        this.pending.clear();
        for (const [stationId, ops] of batch) {
            try {
                await this.store.merge(stationId, ops);
            } catch (e: any) {
                console.warn(`RAIL_OPERATORS: could not save ${stationId}: ${e?.message ?? e}`);
                continue;
            }
            const known = this.known.get(stationId) ?? { ops: {}, probedAt: 0, readAt: 0 };
            for (const [code, at] of Object.entries(ops)) known.ops[code] = Math.max(known.ops[code] ?? 0, at);
            this.known.set(stationId, known);
        }
    }

    /**
     * The companies that serve [stationId], sorted: ever seen ([KEEP_DAYS]),
     * on the board held now, and from a look either side of now when the
     * station has not had one today. Never throws; with nothing known it
     * is the board's own companies, or none.
     */
    static async list(stationId: string, crs: string): Promise<string[]> {
        const running = this.asking.get(stationId);
        if (running) return running;
        const work = this.resolve(stationId, crs).finally(() => this.asking.delete(stationId));
        this.asking.set(stationId, work);
        return work;
    }

    private static async resolve(stationId: string, crs: string): Promise<string[]> {
        const now = this.now();
        let known = this.known.get(stationId);
        if (!known || now - known.readAt > this.CACHE_MS) {
            let doc: OperatorsDoc | null = null;
            let read = false;
            try { doc = await this.store.read(stationId); read = true; }
            catch (e: any) { console.warn(`RAIL_OPERATORS: could not read ${stationId}: ${e?.message ?? e}`); }
            // Read: the stored record replaces this worker's copy, so a company
            // removed by hand (or by a copy) goes within [CACHE_MS], no restart
            // (PR #211 review). It holds everything this worker wrote; what is
            // still waiting is added on the way out. Not read: keep what it had.
            const ops = { ...((read ? doc?.ops : known?.ops) ?? {}) };
            known = { ops, probedAt: Math.max(doc?.probedAt ?? 0, known?.probedAt ?? 0), readAt: now };
            this.known.set(stationId, known);
        }

        const held = PredictionCache.peekFresh(stationId, RailBoardService.MAX_AGE_MS);
        if (held && this.learning) this.note(stationId, operatorCodesIn(held), now);

        if (this.learning && now - known.probedAt > this.PROBE_EVERY_MS && this.takeProbe(now)) {
            const { codes, answered } = await RailBoardService.operatorsAround(crs);
            const retrySoon = now - this.PROBE_EVERY_MS + this.PROBE_RETRY_MS;
            // Asked and answered: not again today. Not asked: soon.
            known.probedAt = answered > 0 ? now : retrySoon;
            this.note(stationId, codes, now);
            if (answered > 0) {
                // What is waiting now is written with the look; anything a board
                // adds during the write stays waiting for the next batch.
                const writing = { ...(this.pending.get(stationId) ?? {}) };
                try { await this.store.merge(stationId, writing, known.probedAt); }
                catch (e: any) {
                    // Not saved: looked at again soon, and what was written stays
                    // waiting (PR #208 review).
                    console.warn(`RAIL_OPERATORS: could not save ${stationId}: ${e?.message ?? e}`);
                    known.probedAt = retrySoon;
                    if (this.pending.has(stationId)) this.schedule();
                    const cutoff = this.keptSince(now);
                    const kept = new Set<string>();
                    for (const [code, at] of Object.entries(known.ops)) if (at >= cutoff) kept.add(code);
                    for (const code of Object.keys(this.pending.get(stationId) ?? {})) kept.add(code);
                    return [...kept].sort();
                }
                const waiting = this.pending.get(stationId);
                for (const [code, at] of Object.entries(writing)) {
                    known.ops[code] = Math.max(known.ops[code] ?? 0, at);
                    if (waiting && waiting[code] === at) delete waiting[code];
                }
                if (waiting && Object.keys(waiting).length === 0) this.pending.delete(stationId);
            }
        }
        if (this.pending.has(stationId)) this.schedule();

        const cutoff = this.keptSince(now);
        const codes = new Set<string>();
        for (const [code, at] of Object.entries(known.ops)) if (at >= cutoff) codes.add(code);
        for (const code of Object.keys(this.pending.get(stationId) ?? {})) codes.add(code);
        return [...codes].sort();
    }

    /**
     * Keeps the index: every station's companies read whole once a day
     * ([FULL_READ_MS]), and in between only the stations changed since
     * (`updatedAt`), so a quiet day costs about one read (2026-12-26: a whole
     * read every 3 hours was about 21,000 reads a day per worker). Returns how
     * many stations it holds.
     */
    static async loadIndex(): Promise<number> {
        if (!this.store.all) return this.index.size;
        const now = this.now();
        // First read since startup: the copy kept on this machine, if read whole
        // within the day, so a restart costs the changes since, not every station
        // (2026-12-27: each staging deploy was about 2,350 reads per worker).
        if (this.indexFullAt === 0 && this.snapshot && this.store.since) {
            const kept = await this.snapshot.load().catch(() => null);
            if (kept && kept.fullAt > 0 && now - kept.fullAt < this.FULL_READ_MS) {
                this.index = kept.index;
                this.indexNewest = kept.newest;
                this.indexFullAt = kept.fullAt;
                this.indexReads++;
                this.lastLoad = 'kept copy';
            }
        }
        if (this.store.since && this.indexFullAt > 0 && now - this.indexFullAt < this.FULL_READ_MS) {
            const { ops, newest } = await this.store.since(this.indexNewest);
            this.lastLoad = `${this.lastLoad === 'kept copy' ? 'kept copy, ' : ''}${ops.size} changed`;
            if (ops.size > 0) {
                const next = new Map(this.index);
                for (const [id, codes] of ops) next.set(id, codes);
                this.index = next;
                this.indexNewest = newest;
                this.indexReads++;
                this.keepSnapshot();
            }
            return this.index.size;
        }
        // Stamped before reading, so a write while it reads is caught by the next look.
        this.indexNewest = now - 60_000;
        this.index = await this.store.all();
        this.indexFullAt = now;
        this.indexReads++;
        this.lastLoad = 'read whole';
        this.keepSnapshot();
        return this.index.size;
    }

    /** How the last look went, for the log: read whole, or the kept copy and how many changed. */
    static lastLoad = '';

    /** Where the index is kept between restarts; none (tests, production's replica) reads it whole. */
    static snapshot: IndexSnapshotStore | null = null;

    private static keepSnapshot(): void {
        if (!this.snapshot) return;
        this.snapshot.save({ index: this.index, newest: this.indexNewest, fullAt: this.indexFullAt })
            .catch((e: any) => console.warn(`RAIL_OPERATORS: could not keep the index: ${e?.message ?? e}`));
    }

    static readonly FULL_READ_MS = 24 * 3_600_000;
    private static indexFullAt = 0;
    private static indexNewest = 0;

    /**
     * Whether this server learns from boards (owner, 2026-12-26: "run the
     * learning on staging only", then copy it with `copyRailLearning.ts`). Off,
     * it only reads what is stored: no board listener, no look either side of
     * now, no writes. Set by the server from [railLearningOn]; on in tests.
     */
    static learning = true;

    private static indexReads = 0;
    /** Changes each time the index is read again: for memos built from [indexed]. */
    static indexStamp(): string { return `${this.indexReads}:${this.index.size}`; }
    /** Whether the index has been read at least once (about 15 s after startup, while National Rail is on). */
    static indexLoaded(): boolean { return this.indexReads > 0; }

    /**
     * Looks (two National Rail calls each) a server may start an hour from the
     * companies route (RAIL_OPERATORS_PROBES_PER_HOUR, default 60, 5 at once):
     * on a learning server anyone with the app's key could ask for station
     * after station (PR #208 review). Not taken: the look waits for a later ask.
     */
    private static probeTokens: number | null = null;
    private static probeAt = 0;
    private static takeProbe(now: number): boolean {
        const raw = Number(process.env.RAIL_OPERATORS_PROBES_PER_HOUR ?? 60);
        const perHour = Number.isFinite(raw) && raw >= 0 ? raw : 60;
        if (perHour <= 0) return false;
        const burst = Math.min(5, perHour);
        if (this.probeTokens === null) { this.probeTokens = burst; this.probeAt = now; }
        this.probeTokens = Math.min(burst, this.probeTokens + ((now - this.probeAt) / 3_600_000) * perHour);
        this.probeAt = now;
        if (this.probeTokens < 1) return false;
        this.probeTokens -= 1;
        return true;
    }
    /** How many stations the index holds. */
    static indexSize(): number { return this.index.size; }

    /**
     * The companies the shared index holds for [stationId]: the same on every
     * worker until the next read, unlike [cached], which adds what this worker
     * has seen since. For answers phones keep, such as the station list's pairs.
     */
    static indexed(stationId: string): string[] {
        const cutoff = this.keptSince(this.now());
        return Object.entries(this.index.get(stationId) ?? {}).filter(([, at]) => at >= cutoff).map(([code]) => code).sort();
    }

    /**
     * The companies that serve [stationId] as far as this worker knows without
     * asking anyone: the index, what it has read or written since the index was
     * read, and what it has seen and not yet written. Sorted codes; empty for a
     * station never seen.
     *
     * This worker's own copy only adds what is newer than the index: its copy
     * refreshes only when the station's settings are opened, so an older entry
     * there may be one removed by hand or by a copy since, and the index (kept
     * up to date every few minutes) is right about it (PR #211 review: a removed
     * company stayed in search for days).
     */
    static cached(stationId: string): string[] {
        const cutoff = this.keptSince(this.now());
        const codes = new Set<string>();
        const indexed = this.index.get(stationId);
        for (const [code, at] of Object.entries(indexed ?? {})) if (at >= cutoff) codes.add(code);
        const newerThan = indexed ? this.indexNewest : -Infinity;
        for (const [code, at] of Object.entries(this.known.get(stationId)?.ops ?? {})) {
            if (at >= cutoff && at > newerThan) codes.add(code);
        }
        for (const code of Object.keys(this.pending.get(stationId) ?? {})) codes.add(code);
        return [...codes].sort();
    }

    /**
     * Keeps the index filled: soon after startup, then every [INDEX_EVERY_MS],
     * and only while [on] (National Rail switched on), so a switched-off
     * feature costs no reads. A failed read keeps the index it had.
     */
    static startIndex(on: () => boolean): void {
        if (this.indexTimers.length > 0) return;
        const run = () => {
            if (!on()) return;
            this.loadIndex()
                .then(n => console.log(`RAIL_OPERATORS: index holds ${n} stations (${this.lastLoad})`))
                .catch((e: any) => console.warn(`RAIL_OPERATORS: index read failed: ${e?.message ?? e}`));
        };
        const first = setTimeout(run, 15_000);
        const every = setInterval(run, this.INDEX_EVERY_MS);
        (first as any).unref?.();
        (every as any).unref?.();
        this.indexTimers.push(first, every);
    }

    private static started = false;

    /**
     * Starts listening to every board stored (server startup). Not done on
     * import, so a test or a script that loads this file writes nothing.
     */
    static start(): void {
        if (this.started || !this.learning) return;
        this.started = true;
        PredictionCache.onStored((id, payload) => this.observe(id, payload));
    }

    /** Tests only. */
    static reset(): void {
        this.probeTokens = null;
        this.probeAt = 0;
        this.known.clear();
        this.pending.clear();
        this.asking.clear();
        this.index.clear();
        this.indexFullAt = 0;
        this.indexNewest = 0;
        for (const t of this.indexTimers) { clearTimeout(t); clearInterval(t); }
        this.indexTimers = [];
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    }
}

/**
 * Learning on this server: `RAIL_LEARNING` on or off, otherwise on only for
 * staging (`APP_ENV`), so production and a laptop only read what staging
 * learned and copied (OPERATIONS.md "Learning on staging only").
 */
export function railLearningOn(env: NodeJS.ProcessEnv = process.env): boolean {
    const set = (env.RAIL_LEARNING ?? '').trim().toLowerCase();
    if (['on', 'true', '1'].includes(set)) return true;
    if (['off', 'false', '0'].includes(set)) return false;
    return env.APP_ENV === 'staging';
}
