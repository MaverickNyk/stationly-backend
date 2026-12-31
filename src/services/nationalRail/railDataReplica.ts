/**
 * Each rail station's companies and destinations, from Network Rail's full
 * timetable (scripts/buildRailTimetable.ts, written by
 * scripts/applyRailTimetable.ts), held whole on every server the way TfL's
 * reference data is (docs/DATA_CACHE_ARCHITECTURE.md): Firestore is the
 * master, SQLite and memory the copy. The syncing worker reads only what
 * changed since its checkpoint (`lastUpdatedTime`, stamped by the apply
 * script) at boot and listens for more; the other workers reread SQLite. A
 * restart costs about one read, and a phone's request none.
 *
 * Read only: nothing on a server writes these collections (owner, 2026-12-31:
 * learning from live boards removed; the timetable is the one source).
 * The SQLite table keeps its first name, `rail_learning`, so a server's copy
 * and checkpoint carry over without a full read.
 */
import { LocalDbService } from '../localDbService';

export const RAIL_DATA_COLLECTIONS = ['railStationOperators', 'railStationReach'] as const;
export type RailDataCollection = typeof RAIL_DATA_COLLECTIONS[number];

/** Whether two copies of a collection differ: a record added, gone, or stamped differently. */
export function copyDiffers(held: Map<string, any>, read: Map<string, any>): boolean {
    if (held.size !== read.size) return true;
    for (const [id, d] of read) {
        const h = held.get(id);
        if (!h || h.lastUpdatedTime !== d.lastUpdatedTime || h.deleted !== d.deleted) return true;
    }
    return false;
}

export class RailDataReplica {
    static readonly docs: Record<RailDataCollection, Map<string, any>> = {
        railStationOperators: new Map(),
        railStationReach: new Map(),
    };
    private static version = 0;
    /** When a record last changed after the boot read (0: not since starting). */
    private static changed = 0;

    /** Changes whenever a record does: for memos built from these records. */
    static stamp(): number { return this.version; }

    /**
     * When a record last changed while running (a timetable being applied):
     * 0 when nothing has since this worker started. The copy read at boot was
     * already whole, so it does not count (stationController's rail-index).
     */
    static changedAt(): number { return this.changed; }

    static async apply(name: RailDataCollection, id: string, data: any): Promise<void> {
        this.docs[name].set(id, data);
        this.version++;
        this.changed = Date.now();
        await LocalDbService.run('INSERT OR REPLACE INTO rail_learning (collection, id, raw_data) VALUES (?, ?, ?)', [name, id, JSON.stringify(data)]);
    }

    static async remove(name: RailDataCollection, id: string): Promise<void> {
        this.docs[name].delete(id);
        this.version++;
        this.changed = Date.now();
        await LocalDbService.run('DELETE FROM rail_learning WHERE collection = ? AND id = ?', [name, id]);
    }

    /**
     * Rows only learning kept (its companies index and waiting counts), gone
     * with it. Once, at boot: loadLocal stays read-only, so the workers that
     * reread SQLite never write to it (PR #214 review).
     */
    static async dropLeftovers(): Promise<void> {
        await LocalDbService.run(`DELETE FROM rail_learning WHERE collection NOT IN (${RAIL_DATA_COLLECTIONS.map(() => '?').join(', ')})`, [...RAIL_DATA_COLLECTIONS]);
    }

    /**
     * Reads the SQLite copy into memory: at boot ([boot]), and on the workers
     * that do not sync, every 10 minutes and for `GET /internal/rail-data`.
     * Read-only. Swaps only when something differs (by `lastUpdatedTime`), so
     * an unchanged reread leaves memos and [changedAt] alone. Never called on
     * the syncing worker after boot: its memory is ahead of SQLite while a
     * write is in flight.
     */
    static async loadLocal(boot = false): Promise<number> {
        const rows = await LocalDbService.all<{ collection: string; id: string; raw_data: string }>('SELECT collection, id, raw_data FROM rail_learning');
        const next: Record<RailDataCollection, Map<string, any>> = { railStationOperators: new Map(), railStationReach: new Map() };
        for (const r of rows) {
            const map = (next as any)[r.collection] as Map<string, any> | undefined;
            if (map) map.set(r.id, JSON.parse(r.raw_data));
        }
        if (!RAIL_DATA_COLLECTIONS.some(name => copyDiffers(this.docs[name], next[name]))) return rows.length;
        // One swap each, so no request sees half a copy.
        for (const name of RAIL_DATA_COLLECTIONS) {
            this.docs[name].clear();
            for (const [id, d] of next[name]) this.docs[name].set(id, d);
        }
        this.version++;
        if (!boot) this.changed = Date.now();
        return rows.length;
    }

    /** Tests only. */
    static reset(): void {
        for (const name of RAIL_DATA_COLLECTIONS) this.docs[name].clear();
        this.version++;
        this.changed = 0;
    }
}
