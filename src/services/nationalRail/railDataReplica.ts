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

export class RailDataReplica {
    static readonly docs: Record<RailDataCollection, Map<string, any>> = {
        railStationOperators: new Map(),
        railStationReach: new Map(),
    };
    private static version = 0;

    /** Changes whenever a record does: for memos built from these records. */
    static stamp(): number { return this.version; }

    static async apply(name: RailDataCollection, id: string, data: any): Promise<void> {
        this.docs[name].set(id, data);
        this.version++;
        await LocalDbService.run('INSERT OR REPLACE INTO rail_learning (collection, id, raw_data) VALUES (?, ?, ?)', [name, id, JSON.stringify(data)]);
    }

    static async remove(name: RailDataCollection, id: string): Promise<void> {
        this.docs[name].delete(id);
        this.version++;
        await LocalDbService.run('DELETE FROM rail_learning WHERE collection = ? AND id = ?', [name, id]);
    }

    /** Reads the SQLite copy into memory (boot, and the non-syncing workers every 10 minutes). */
    static async loadLocal(): Promise<number> {
        // Rows only learning kept (its companies index and waiting counts), gone with it.
        await LocalDbService.run(`DELETE FROM rail_learning WHERE collection NOT IN (${RAIL_DATA_COLLECTIONS.map(() => '?').join(', ')})`, [...RAIL_DATA_COLLECTIONS]);
        const rows = await LocalDbService.all<{ collection: string; id: string; raw_data: string }>('SELECT collection, id, raw_data FROM rail_learning');
        const next: Record<RailDataCollection, Map<string, any>> = { railStationOperators: new Map(), railStationReach: new Map() };
        for (const r of rows) {
            const map = (next as any)[r.collection] as Map<string, any> | undefined;
            if (map) map.set(r.id, JSON.parse(r.raw_data));
        }
        // One swap each, so no request sees half a copy.
        for (const name of RAIL_DATA_COLLECTIONS) {
            this.docs[name].clear();
            for (const [id, d] of next[name]) this.docs[name].set(id, d);
        }
        this.version++;
        return rows.length;
    }

    /** Tests only. */
    static reset(): void {
        for (const name of RAIL_DATA_COLLECTIONS) this.docs[name].clear();
        this.version++;
    }
}
