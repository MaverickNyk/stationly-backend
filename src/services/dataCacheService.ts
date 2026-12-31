import { db } from '../config/firebase';
import { RailStationService } from './railStationService';
import { RAIL_COLLECTION } from '../models/railStation';
import { RailDataReplica, RAIL_DATA_COLLECTIONS } from './nationalRail/railDataReplica';
import { Station, TransportMode } from '../models';
import { LocalDbService } from './localDbService';
import { LineStatusStreamHub, LineStatusSource } from './lineStatusStreamHub';
import { AuthMiddleware } from '../middleware/authMiddleware';
import { SubscriptionService } from './subscriptionService';
import { nowMs, toEpochMs } from '../utils/timestamps';

export class DataCacheService {
    private static stations: Map<string, Station> = new Map();
    private static modes: Map<string, TransportMode> = new Map();
    private static lines: Map<string, any> = new Map();
    private static routes: Map<string, any> = new Map();
    private static lineStatuses: Map<string, any> = new Map();
    private static isReady = false;

    /**
     * Initializes the cache by first loading from SQLite, then syncing with Firestore.
     */
    static async initialize() {
        console.log("CACHE: 📡 Initializing Data Cache...");

        try {
            // 1. Initialize SQLite
            await LocalDbService.initialize();

            // 2. Initialize Auth & Subscriptions (Persistent)
            await AuthMiddleware.initializeKeyRegistryListener();
            await SubscriptionService.initializeListener();

            const isProductionOrStaging = process.env.APP_ENV === 'production' || process.env.APP_ENV === 'staging';
            const isMasterInstance = process.env.NODE_APP_INSTANCE === undefined || process.env.NODE_APP_INSTANCE === '0';
            const shouldSync = isMasterInstance && isProductionOrStaging;

            // 3. Load Metadata from local DB for immediate response
            await this.loadFromLocal(isMasterInstance);

            if (shouldSync) {
                this.syncs = true;
                try {
                    await this.syncWithFirestore();
                    this.syncedOnce = true;
                    console.log("CACHE: ✅ Delta Sync completed.");
                } catch (syncErr) {
                    console.warn("CACHE: ⚠️ Firestore sync failed (quota likely), continuing with local data.");
                }
                this.isReady = true;
                this.setupRealtimeListeners();
            } else {
                const reason = !isProductionOrStaging ? "Running in local development mode" : `Cluster instance ${process.env.NODE_APP_INSTANCE}`;
                console.log(`CACHE: 🛸 ${reason} - Skipping Firestore sync, running in local read-only mode.`);
                this.isReady = true;
                if (isProductionOrStaging) this.followLocalRail();
            }

        } catch (err) {
            console.error("CACHE: ❌ Initialization failed:", err);
        }
    }

    /** This worker reads Firestore (instance 0 in production and staging). */
    private static syncs = false;
    /** This worker's Firestore sync has succeeded since it started. */
    private static syncedOnce = false;

    /**
     * Whether this worker's rail data is the whole, current copy, for
     * `GET /internal/rail-data`: the syncing worker once its Firestore sync
     * has succeeded (isReady is also true after a failed one, quota for one,
     * which leaves an old copy); another worker once ready, rereading the
     * syncing worker's SQLite first ([railDataFollows]). PR #214 review.
     *
     * Limit: another worker cannot tell whether the syncing worker's sync
     * succeeded, so with several workers it answers from SQLite even after a
     * failed sync. Staging runs one worker (PM2 instances 1, checked
     * 2026-12-31) and production's deploy starts one (`-i 1`; the live stream
     * needs one too), where this cannot happen; give followers a shared
     * marker before running more.
     */
    static railDataSynced(): boolean {
        return this.isReady && (!this.syncs || this.syncedOnce);
    }

    /** Whether this worker follows another's SQLite copy (so rereads it before answering), rather than syncing itself. */
    static railDataFollows(): boolean {
        return !this.syncs;
    }

    /**
     * National Rail stations on a worker that does not sync (PM2 instance 1..N).
     *
     * Such a worker reads SQLite once at boot and never hears Firestore. On a
     * first deploy that read finds the table empty (the syncing worker is still
     * filling it), and a seed later on reaches only the syncing worker, so this
     * one would answer from an empty or old index until a restart (code review,
     * 2026-12-22). It rereads the table the syncing worker keeps: every 30 s
     * until two reads in a row find the same number of stations, every 10
     * minutes after. The syncing worker writes a seed one row at a time, so a
     * read can land half way through one: such a read never shrinks the index
     * and never counts as settled, so the next comes 30 s later, not in 10
     * minutes (code review, 2026-12-22). The swap is one synchronous call, so
     * no request sees half an index.
     */
    private static followLocalRail(): void {
        let last = 0;
        let lastCount = -1;
        let settled = false;
        const timer = setInterval(async () => {
            const now = Date.now();
            if (settled && now - last < 10 * 60_000) return;
            last = now;
            try {
                const rows = await LocalDbService.all<{ raw_data: string }>('SELECT raw_data FROM rail_stations');
                settled = rows.length > 0 && rows.length === lastCount;
                lastCount = rows.length;
                if (rows.length === 0) return;
                const before = RailStationService.size();
                // Fewer than held, and not yet the same twice: a table being
                // rewritten, not stations taken away. Wait for it to settle.
                if (!settled && rows.length < before) return;
                RailStationService.replaceAll(rows.map(r => JSON.parse(r.raw_data)));
                if (before === 0) console.log(`CACHE: 🚆 Rail stations loaded from SQLite: ${RailStationService.size()}`);
                // And each station's companies and destinations, which the syncing worker keeps in SQLite too.
                await RailDataReplica.loadLocal();
            } catch (e: any) {
                settled = false;
                console.warn(`CACHE: ⚠️ Rail stations reread failed: ${e?.message ?? e}`);
            }
        }, 30_000);
        timer.unref?.();
    }

    /** [writer]: this is the one worker that may write SQLite (instance 0, or the only process). */
    private static async loadFromLocal(writer: boolean) {
        const localModes = await LocalDbService.all<{ raw_data: string }>('SELECT raw_data FROM modes');
        localModes.forEach(m => {
            const data = JSON.parse(m.raw_data) as TransportMode;
            this.modes.set(data.modeName, data);
        });

        const localStations = await LocalDbService.all<{ id: string, raw_data: string }>('SELECT id, raw_data FROM stations');
        localStations.forEach(s => {
            const data = JSON.parse(s.raw_data) as Station;
            this.stations.set(s.id, data);
        });

        const localLines = await LocalDbService.all<{ id: string, modeName: string, raw_data: string }>('SELECT id, modeName, raw_data FROM lines');
        localLines.forEach(l => {
            const data = JSON.parse(l.raw_data);
            this.lines.set(l.id, { ...data, id: l.id, modeName: l.modeName });
        });

        const localRoutes = await LocalDbService.all<{ id: string, raw_data: string }>('SELECT id, raw_data FROM routes');
        localRoutes.forEach(r => {
            const data = JSON.parse(r.raw_data);
            this.routes.set(r.id, data);
        });

        // National Rail stations: their own table and index, never `stations`.
        const localRail = await LocalDbService.all<{ id: string, raw_data: string }>('SELECT id, raw_data FROM rail_stations');
        RailStationService.replaceAll(localRail.map(r => JSON.parse(r.raw_data)));
        // Learning's leftover rows: housekeeping only (loadLocal skips them),
        // so only the writing worker drops them, never several at once.
        if (writer) await RailDataReplica.dropLeftovers();
        await RailDataReplica.loadLocal(true);

        // Line statuses are deliberately NOT loaded here: they are memory-only
        // and arrive from the Syncer's push (or the TfL fallback) after boot.
        // Nothing persists them, so there is nothing to read back.

        console.log(`CACHE: 📁 Load from SQLite success. Modes: ${this.modes.size}, Stations: ${this.stations.size}, Lines: ${this.lines.size}, Routes: ${this.routes.size}, Rail stations: ${RailStationService.size()}`);
    }

    /**
     * Collections replicated Firestore (master) → SQLite + memory (slave).
     * Each target owns its `apply` (memory + SQLite upsert) and `remove`
     * (memory + SQLite delete) so the delta + listener code stays generic.
     * `stationPredictions` is deliberately ABSENT — it's ephemeral, local-only.
     */
    private static replicationTargets(): Array<{
        name: string;
        apply: (id: string, data: any) => Promise<void>;
        remove: (id: string) => Promise<void>;
    }> {
        return [
            {
                name: 'modes',
                apply: async (id, data) => { this.modes.set(id, data as TransportMode); await LocalDbService.upsertMode(id, data); },
                remove: async (id) => { this.modes.delete(id); await LocalDbService.run('DELETE FROM modes WHERE id = ?', [id]); },
            },
            {
                name: 'lines',
                apply: async (id, data) => { this.lines.set(id, { ...data, id, modeName: data.modeName }); await LocalDbService.upsertLine(id, data.modeName, data); },
                remove: async (id) => { this.lines.delete(id); await LocalDbService.run('DELETE FROM lines WHERE id = ?', [id]); },
            },
            {
                name: 'routes',
                apply: async (id, data) => { this.routes.set(id, data); await LocalDbService.upsertRoute(id, data); },
                remove: async (id) => { this.routes.delete(id); await LocalDbService.run('DELETE FROM routes WHERE id = ?', [id]); },
            },
            {
                name: 'stations',
                apply: async (id, data) => { const m = { ...data, id: data.naptanId || id }; this.stations.set(id, m as Station); await LocalDbService.upsertStation(id, m); },
                remove: async (id) => { this.stations.delete(id); await LocalDbService.run('DELETE FROM stations WHERE id = ?', [id]); },
            },
            {
                // National Rail (CONTRACT.md §2). Same machinery, its own
                // schema, table and index: nothing here touches `stations`.
                name: RAIL_COLLECTION,
                apply: async (id, data) => { RailStationService.put({ ...data, id }); await LocalDbService.upsertRailStation(id, { ...data, id }); },
                remove: async (id) => { RailStationService.remove(id); await LocalDbService.run('DELETE FROM rail_stations WHERE id = ?', [id]); },
            },
            // Each rail station's companies and destinations, from the timetable
            // (applyRailTimetable.ts): read from Firestore only when changed, never per request.
            ...RAIL_DATA_COLLECTIONS.map(name => ({
                name,
                apply: (id: string, data: any) => RailDataReplica.apply(name, id, data),
                remove: (id: string) => RailDataReplica.remove(name, id),
            })),
            // NOTE: `lineStatuses` is deliberately ABSENT from this list.
            //
            // It used to be replicated like the others, which meant a boot
            // deltaSync read plus a live onSnapshot listener billing a Firestore
            // document read for every status change, on every instance, forever.
            // Statuses now live in memory only, fed by TfL and by the Syncer
            // pushing to POST /internal/line-status-updates — the same shape as
            // station predictions, which have never touched Firestore.
            //
            // Re-adding it here would restore the read cost AND double-deliver
            // every update: the ingest path already broadcasts.
        ];
    }

    private static async syncWithFirestore() {
        for (const t of this.replicationTargets()) {
            await this.deltaSync(t.name, t.apply, t.remove);
        }
    }

    /**
     * Boot delta: fetch everything changed since our integer checkpoint, apply
     * each change (soft-delete aware: `deleted === true` → remove), then advance
     * the checkpoint to the batch MAX in a single atomic write. A null checkpoint
     * means first boot → full load.
     */
    private static async deltaSync(
        name: string,
        apply: (id: string, data: any) => Promise<void>,
        remove: (id: string) => Promise<void>,
    ) {
        const checkpoint = await LocalDbService.getLastSyncTime(name);
        let query: any = db.collection(name);
        if (checkpoint != null) query = query.where('lastUpdatedTime', '>', checkpoint);

        const snapshot = await query.get();
        if (snapshot.empty) {
            console.log(`CACHE: 🏷️  [${name}] already up to date (checkpoint ${checkpoint ?? 'Never'}).`);
            return;
        }
        console.log(`CACHE: 📥 [${name}] ${snapshot.size} changed docs since ${checkpoint ?? 'Never'}.`);

        let maxTs: number | null = checkpoint;
        for (const doc of snapshot.docs) {
            const data = doc.data();
            if (data.deleted === true) await remove(doc.id);
            else await apply(doc.id, data);
            const ts = toEpochMs(data.lastUpdatedTime);
            if (ts != null && (maxTs == null || ts > maxTs)) maxTs = ts;
        }
        // Collections whose docs carry no timestamp: stamp "now" so we don't
        // re-download them on every boot.
        if (maxTs == null) maxTs = nowMs();
        await LocalDbService.updateLastSyncTime(name, maxTs);
    }

    private static setupRealtimeListeners() {
        for (const t of this.replicationTargets()) {
            this.listen(t.name, t.apply, t.remove);
        }
    }

    /**
     * Live listener. Processes each snapshot's changes SEQUENTIALLY (ordered,
     * no race) and advances the checkpoint to the batch MAX in one atomic write
     * — never per-document. Both Firestore `removed` and a soft-delete
     * (`deleted: true`) remove the row locally.
     */
    private static async listen(
        name: string,
        apply: (id: string, data: any) => Promise<void>,
        remove: (id: string) => Promise<void>,
    ) {
        // Baseline = the checkpoint the boot delta just advanced; falls back to
        // "now" so a never-synced collection doesn't full-download on listen.
        const baseline = (await LocalDbService.getLastSyncTime(name)) ?? nowMs();
        db.collection(name)
            .where('lastUpdatedTime', '>', baseline)
            .onSnapshot(async (snapshot) => {
                let maxTs: number | null = null;
                for (const change of snapshot.docChanges()) {
                    const data = change.doc.data();
                    const id = change.doc.id;
                    if (change.type === 'removed' || data.deleted === true) await remove(id);
                    else await apply(id, data);
                    const ts = toEpochMs(data.lastUpdatedTime);
                    if (ts != null && (maxTs == null || ts > maxTs)) maxTs = ts;
                }
                if (maxTs != null) await LocalDbService.updateLastSyncTime(name, maxTs);
            }, (err) => console.error(`CACHE: ❌ Listen failed on ${name}`, err));
    }

    static getIsReady(): boolean {
        return this.isReady;
    }

    static getAllModes(): TransportMode[] {
        return Array.from(this.modes.values());
    }

    static getAllStations(): Station[] {
        return Array.from(this.stations.values());
    }

    /** O(1)-ish station lookup by naptanId/id, built from the in-memory map. */
    static getStationById(id: string): Station | undefined {
        return this.stations.get(id);
    }

    /** Counts for the admin dashboard — all from memory, zero Firestore reads. */
    static counts(): { stations: number; lines: number; modes: number; routes: number; lineStatuses: number } {
        return {
            stations: this.stations.size,
            lines: this.lines.size,
            modes: this.modes.size,
            routes: this.routes.size,
            lineStatuses: this.lineStatuses.size,
        };
    }

    private static levenshtein(a: string, b: string): number {
        const m = a.length, n = b.length;
        const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
        for (let i = 1; i <= m; i++) {
            let prev = dp[0];
            dp[0] = i;
            for (let j = 1; j <= n; j++) {
                const tmp = dp[j];
                dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
                prev = tmp;
            }
        }
        return dp[n];
    }

    /**
     * Search stations by text. Three matching strategies, results unioned:
     *   1. **Exact searchKey** — bus route abbreviations (e.g. "39"), line
     *      IDs, ICS codes. Highest-confidence; surfaced FIRST in the list.
     *   2. **Case-insensitive substring** on commonName / naptanId. Most
     *      typical user typing — "sen" matches "Arsenal", "fie" matches
     *      "Southfields", "kings" matches "King's Cross".
     *   3. **Fuzzy** — small Levenshtein distance against per-word name
     *      tokens. Catches single-character typos ("sotuhfields"). Slowest
     *      and least precise so it runs LAST and only when the first two
     *      sieves yielded fewer than 50 results.
     *
     * The previous implementation early-returned after the searchKey
     * sieve, which silently hid the substring + fuzzy matches if any
     * station happened to use the query as its searchKey — masking valid
     * results like Southfields Underground Station for the query "fie".
     *
     * Output is hard-capped at 50 — anything more isn't actionable in a
     * picker UI. Stations appear at most once even if matched by multiple
     * sieves; dedup is by id+naptanId composite.
     */
    static searchStationsByQuery(query: string, keep?: (s: Station) => boolean): Station[] {
        const q = query.toLowerCase().trim();
        // Punctuation-blind, so "earls", "st pauls" and "kings cross" find
        // Earl's Court, St. Paul's and King's Cross (2026-12-25).
        const nq = this.searchText(query);
        if (!q || !nq) return [];
        const all = this.getAllStations();

        // Track membership by stable id so a station that matches multiple
        // sieves (e.g. searchKey AND substring) only appears once.
        const seen = new Set<string>();
        const exactKey: Station[]   = [];   // sieve 1
        const substring: Station[]  = [];   // sieve 2
        const fuzzy: Station[]      = [];   // sieve 3
        const idKey = (s: Station) => (s.naptanId || (s as any).id || s.commonName || "").toLowerCase();

        // `keep` (the caller's mode) applies inside the sieves: bus stops that
        // match "earls" ("Earlsfield") used to fill the substring sieve, stop
        // the fuzzy one, and then be filtered out by mode, leaving nothing.
        const tryPush = (bucket: Station[], s: Station) => {
            if (keep && !keep(s)) return;
            const k = idKey(s);
            if (!k || seen.has(k)) return;
            seen.add(k);
            bucket.push(s);
        };

        // ── 1. Exact searchKey ─────────────────────────────────────────
        for (const s of all) {
            const keys = (s as any).searchKeys;
            if (Array.isArray(keys) && keys.some((k: string) => k.toLowerCase() === q)) {
                tryPush(exactKey, s);
            }
        }

        // ── 2. Substring on commonName / naptanId ──────────────────────
        // No early-cap here. Otherwise alphabetical iteration through
        // 20k+ stations fills the cap with low-priority bus stops before
        // reaching e.g. Southfields Underground Station, hiding it from
        // results for queries like "fie" or "road".
        for (const s of all) {
            const napt = (s.naptanId || "").toLowerCase();
            if (this.searchName(s).includes(nq) || napt.includes(q)) tryPush(substring, s);
        }

        // ── 3. Fuzzy on name tokens — last-resort when nothing else hit ─
        // Only meaningful for typo recovery; skip if we already have
        // direct matches so fuzzy doesn't pollute the result with
        // tangentially-related stations.
        if (exactKey.length === 0 && substring.length === 0) {
            const qWords = nq.split(" ").filter(w => w.length > 2);
            if (qWords.length > 0) {
                for (const s of all) {
                    const nameWords = this.searchName(s).split(" ");
                    const ok = qWords.some(qw =>
                        nameWords.some(nw => {
                            if (nw.includes(qw) || qw.includes(nw)) return true;
                            const maxDist = qw.length > 5 ? 2 : 1;
                            return this.levenshtein(qw, nw) <= maxDist;
                        })
                    );
                    if (ok) tryPush(fuzzy, s);
                }
            }
        }

        // Rank within each sieve by station type so tube / rail surface
        // ABOVE bus stops with the same key — users typing "road" almost
        // always mean "Holloway Road Underground Station", not a random
        // bus pole on Foo Road.
        const rankSort = (a: Station, b: Station) => stationTypeRank(b) - stationTypeRank(a);
        exactKey.sort(rankSort);
        substring.sort(rankSort);
        fuzzy.sort(rankSort);

        return [...exactKey, ...substring, ...fuzzy].slice(0, 50);
    }

    /**
     * A name or a query as search compares them: lower case, accents,
     * apostrophes and full stops dropped, "&" read as "and", anything else
     * that is not a letter or digit a single space. "St. Paul's" and
     * "st pauls" both become "st pauls"; "Elephant & Castle" matches
     * "elephant and castle".
     */
    static searchText(text: string): string {
        return text
            .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .replace(/['\u2018\u2019`\u00b4.]/g, "")
            .replace(/&/g, " and ")
            .replace(/[^a-z0-9]+/g, " ")
            .trim();
    }

    /** A station's name as [searchText] gives it, worked out once per station object. */
    private static readonly searchNames = new WeakMap<object, string>();
    private static searchName(s: Station): string {
        let n = this.searchNames.get(s as object);
        if (n === undefined) {
            n = this.searchText(s.commonName || "");
            this.searchNames.set(s as object, n);
        }
        return n;
    }

    /**
     * How well a search result matches, for ordering: 0 when its name starts
     * with the query ("greenwich dlr station" in Greenwich DLR Station), 1 when
     * a later word does (it in "Cutty Sark (for Maritime Greenwich) DLR
     * Station", which ranked first A to Z when both were 0: code review,
     * 2026-12-26), 2 when the query sits inside a word or the stop code
     * ("kings" in Barkingside), 3 otherwise (a line's own key, or a typo
     * match). Results are ordered by this first, then by distance, so the
     * station named comes before a nearer one that only contains the letters.
     * A stop whose own key IS the query (bus route "39" in its searchKeys) is 0
     * too, as the search itself puts exact keys first: it ranked below every
     * name that merely contained "39" (PR #208 review).
     */
    static matchTier(s: Station, query: string): number {
        const nq = this.searchText(query);
        if (!nq) return 3;
        const q0 = query.toLowerCase().trim();
        const keys = (s as any).searchKeys;
        if (q0 && Array.isArray(keys) && keys.some((k: string) => typeof k === 'string' && k.toLowerCase() === q0)) return 0;
        const name = this.searchName(s);
        if (name.startsWith(nq)) return 0;
        if (name.includes(" " + nq)) return 1;
        const q = query.toLowerCase().trim();
        if (name.includes(nq) || (q && (s.naptanId || "").toLowerCase().includes(q))) return 2;
        return 3;
    }

    /** Haversine distance in metres between two WGS-84 coordinates. */
    static haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const R = 6371000;
        const dLat = (lat2 - lat1) * (Math.PI / 180);
        const dLon = (lon2 - lon1) * (Math.PI / 180);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
            Math.sin(dLon / 2) ** 2;
        return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
    }

    /**
     * Returns true if a station serves the given mode.
     * Primary check: station.modes keys. Fallback: any line in searchKeys has that modeName.
     * The fallback handles modes like elizabeth-line where stations lack modes metadata.
     */
    static stationServesMode(station: Station, mode: string): boolean {
        const modeLower = mode.toLowerCase();
        if (station.modes && Object.keys(station.modes).some(m => m.toLowerCase() === modeLower)) {
            return true;
        }
        const searchKeys: string[] = (station as any).searchKeys || [];
        return searchKeys.some(key => {
            const line = this.lines.get(key);
            return line?.modeName?.toLowerCase() === modeLower;
        });
    }

    /** Returns all stations with coordinates, sorted nearest-first then A-Z. Optionally filtered by mode. */
    static getNearbyStations(lat: number, lon: number, mode?: string): any[] {
        const results: any[] = [];

        this.stations.forEach((data) => {
            if (!data.lat || !data.lon) return;
            if (mode && !this.stationServesMode(data, mode)) return;

            const stopType = data.stopType || '';
            results.push({
                ...data,
                label: data.commonName,
                isMajor: stopType.includes('MetroStation') || stopType.includes('RailStation'),
                distance: this.haversineMeters(lat, lon, data.lat, data.lon),
            });
        });

        results.sort((a, b) => {
            const d = a.distance - b.distance;
            return d !== 0 ? d : (a.commonName || '').localeCompare(b.commonName || '');
        });

        return results;
    }

    /**
     * Returns the grouping key for a station.
     *
     * Priority: stationNaptan → icsCode → commonName → naptanId.
     *
     * `stationNaptan` leads because it is TfL's own StopArea id and the only
     * candidate that is BOTH stable and an id — Smithwood Close's two poles
     * (490008805N N-bound, 490012211N S-bound) both carry `490G00008805`. It
     * used to sit behind `icsCode`, which groups the same stops but is an
     * Interchange Scheme number (`1008805`), not a naptan: correct for grouping,
     * useless as something to hand back to a client or to TfL.
     *
     * `commonName` is the last-resort fallback for stops carrying neither, and
     * it is a grouping key ONLY — see [getHubId] for why it must never escape
     * as an identity.
     */
    static getGroupKey(station: Station): string {
        return (station as any).stationNaptan || (station as any).icsCode
            || station.commonName?.trim()
            || station.naptanId;
    }

    /**
     * Groups a flat list of stations by their grouping key.
     * The representative (first / closest) is kept as the entry; member naptanIds are collected.
     */
    static groupStations(stations: any[]): any[] {
        const groups = new Map<string, any>();
        for (const s of stations) {
            const key = (s as any).icsCode || (s as any).stationNaptan
                || s.commonName?.trim()
                || s.naptanId;
            const memberId = s.naptanId || s.id;
            if (!groups.has(key)) {
                groups.set(key, { ...s, members: memberId ? [memberId] : [] });
            } else {
                const existing = groups.get(key)!;
                if (memberId && !existing.members.includes(memberId)) {
                    existing.members.push(memberId);
                }
                // Choose the more "discoverable" stop as the representative
                // for a grouped location. Priority order:
                //   1. Closer to the user, if both have GPS distance.
                //   2. Higher rank station type (tube > rail > overground >
                //      … > bus stop). A bus pole at the same TfL ICS code
                //      as Southfields Underground would previously win
                //      because it was added to the map first; now the tube
                //      station always wins because the user typing "south"
                //      almost certainly wants the named station, not its
                //      adjacent bus pole.
                const sCloser = (s.distance ?? Infinity) < (existing.distance ?? Infinity)
                const tied = (s.distance ?? Infinity) === (existing.distance ?? Infinity)
                const sBetterType = tied && stationTypeRank(s) > stationTypeRank(existing)
                if (sCloser || sBetterType) {
                    groups.set(key, { ...s, members: existing.members });
                }
            }
        }
        return Array.from(groups.values());
    }

    /**
     * The id a CLIENT should store for this location — the hub.
     *
     * [getGroupKey] with one guard: a key that is only the common name is a
     * grouping fallback, never an identity. London has 36 stops called "Park
     * Road" and 22 called "Church Road"; handing that back as an id would make
     * them one board, and one saved board would name 36 unrelated places.
     *
     * Where TfL gives a real StopArea (`490G…` on bus, `940G…` on rail) that is
     * what comes back, and it is exactly what a saved board is keyed on. Where
     * it does not, this degrades to the representative stop's own naptan —
     * the behaviour that shipped before, and no worse.
     */
    static getHubId(station: Station): string {
        const key = this.getGroupKey(station);
        const name = station.commonName?.trim();
        if (name && key === name) return station.naptanId || (station as any).id || key;
        return key;
    }

    /**
     * Every stop at one location, given EITHER the hub id or any member naptan.
     *
     * One helper because three call sites used to repeat it — the line list, the
     * direction list and [resolveStation] — each finding a representative by
     * naptan and re-deriving the group. That only ever worked while clients held
     * a POLE id. They hold the hub now, which matches no station's naptanId at
     * all, so every one of those lookups would have silently found nothing and
     * fallen through to its "no cached data" branch.
     *
     * Hub first, member second: the hub is what clients send, and a location
     * whose group key happens to equal a member's naptan (rail, where the
     * StopArea IS the station) resolves identically either way.
     */
    static stationsInGroup(id: string): Station[] {
        if (!id) return [];
        const all = this.getAllStations();
        const byHub = all.filter(s => this.getGroupKey(s) === id);
        if (byHub.length > 0) return byHub;
        const repr = all.find(s => s.naptanId === id || (s as any).id === id);
        if (!repr) return [];
        const key = this.getGroupKey(repr);
        return all.filter(s => this.getGroupKey(s) === key);
    }

    /**
     * Resolve the exact physical stop (naptanId) for a station group + mode + line + direction.
     * Looks through all siblings sharing the same icsCode/stationNaptan and returns the one
     * that serves the requested line in the requested direction.
     * Falls back to the supplied representativeId if no better match is found.
     */
    static resolveStation(hubOrStopId: string, mode: string, lineId: string, direction: string): string {
        const siblings = this.stationsInGroup(hubOrStopId);
        if (siblings.length === 0) return hubOrStopId;

        const dirLower = direction.toLowerCase();
        for (const sib of siblings) {
            const modeData = (sib.modes as any)?.[mode];
            if (!modeData) continue;
            const lineData = modeData.lines?.[lineId];
            if (!lineData) continue;
            const dirs: string[] = lineData.directions || [];
            if (dirs.length === 0 || dirs.some((d: string) => d.toLowerCase() === dirLower)) {
                return sib.naptanId || (sib as any).id || hubOrStopId;
            }
        }

        // No direction matched. Return a MEMBER, never the hub: the caller is
        // asking for the stop to fetch departures from, and a StopArea id is an
        // identity — arrivals for it is a different query returning every pole's
        // departures mixed together, which is precisely the board this schema
        // splits apart.
        return siblings[0].naptanId || (siblings[0] as any).id || hubOrStopId;
    }

    static getStationsByLine(lineId: string): Station[] {
        return this.getAllStations()
            .filter(s => (s.searchKeys || []).includes(lineId));
    }

    static getLinesByMode(mode: string): any[] {
        return Array.from(this.lines.values())
            .filter(l => l.modeName === mode);
    }

    static getLineById(id: string): any | undefined {
        return this.lines.get(id);
    }

    static getRoute(lineId: string): any | null {
        return this.routes.get(lineId) || null;
    }

    /** Put one line in memory now (its Firestore write reaches the other workers by listener). */
    static setLine(id: string, data: any): void {
        this.lines.set(id, { ...data, id, modeName: data.modeName });
    }

    static setRoute(lineId: string, data: any): void {
        this.routes.set(lineId, data);
    }

    static getStationsByMode(mode: string): Station[] {
        return Array.from(this.stations.values())
            .filter(s => s.modes && Object.keys(s.modes).includes(mode));
    }

    static getLineStatuses(mode?: string): any[] {
        const all = Array.from(this.lineStatuses.values());
        if (!mode) return all;
        return all.filter(s => s.mode === mode);
    }

    static getLineStatusById(id: string): any | undefined {
        return this.lineStatuses.get(id);
    }

    /**
     * The single write point for line statuses — the TfL refresh in
     * LineController and the Syncer's ingest both land here. Broadcasting from
     * this one place is what makes the live stream free: every producer fans
     * out without knowing the stream exists.
     *
     * Returns the number of sockets written to, or **-1** when nothing was
     * sent — either the payload was out-of-order or it was identical to the
     * last one broadcast. Callers must test `< 0` explicitly; a bare
     * truthiness check reads -1 as "delivered".
     *
     * Store first, then broadcast, so a subscriber can never receive a status
     * newer than the cache a REST caller would be served in the same tick.
     */
    static setLineStatus(id: string, data: any, source: LineStatusSource = 'syncer'): number {
        // Ordering guard, mirroring PredictionCache.set: a delayed or retried
        // Syncer push must not overwrite a newer status we already hold. Only
        // rejected when BOTH sides carry a comparable timestamp — an
        // unparseable one must never block a write, or a producer that omits
        // the field could never update the cache at all.
        const existing = this.lineStatuses.get(id);
        const incomingTs = toEpochMs(data?.lastUpdatedTime);
        const heldTs = existing ? toEpochMs(existing.lastUpdatedTime) : null;
        if (existing && heldTs != null && incomingTs != null && incomingTs < heldTs) return -1;

        this.lineStatuses.set(id, data);
        return LineStatusStreamHub.broadcast(id, data, source);
    }
}

/**
 * Rank a station by how prominent it should appear in a user's search
 * result. Higher = preferred representative when multiple stations
 * share a `groupStations` key (e.g. a tube station and its adjacent
 * bus stops both keyed by the same TfL ICS code).
 *
 * Heuristic: TfL naptanId prefixes are stable:
 *   - "940GZ..."  → tube (Underground)
 *   - "910G..."   → National Rail / Overground / Elizabeth line
 *   - "9300..."   → Tram
 *   - "490..."    → London bus stop
 *   - "4000..."   → outside-London bus stop
 *
 * Tube and rail stations beat bus stops because users typing a station
 * name almost always mean the named station, not the bus pole outside.
 */
function stationTypeRank(station: any): number {
    const id = String(station?.naptanId || station?.id || "").toUpperCase();
    return when_(id, [
        ["940GZ", 50],   // tube
        ["910G",  40],   // rail / overground / elizabeth
        ["930G",  35],   // DLR
        ["9300",  30],   // tram
        ["490",   10],   // London bus
        ["4000",  8],    // out-of-London bus
        ["1500",  7],    // bus mode misc
    ], 0);
}

function when_<T>(value: string, table: Array<[string, T]>, fallback: T): T {
    for (const [prefix, result] of table) {
        if (value.startsWith(prefix)) return result;
    }
    return fallback;
}


