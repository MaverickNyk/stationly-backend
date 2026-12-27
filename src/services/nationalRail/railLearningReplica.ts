/**
 * What staging learned, held whole on a server that does not learn
 * (production: `RAIL_LEARNING` off), the way TfL's reference data is held
 * (docs/DATA_CACHE_ARCHITECTURE.md): Firestore is the master, SQLite and memory
 * the copy. The syncing worker reads only what changed since its checkpoint
 * (`lastUpdatedTime`, stamped by `copyRailLearning.ts`) at boot and listens for
 * more; the other workers reread SQLite. A restart costs about one read, and
 * a phone's request none: the two stores read from here instead of Firestore
 * (2026-12-26: each station's companies, destinations and search size used to
 * be one read per station per worker every 10 minutes or every day).
 *
 * On a server that learns (staging) none of this is installed: its stores
 * read and write Firestore as before, and its own writes would only echo back.
 */
import { LocalDbService } from '../localDbService';
import { RailStationOperators, opsOf, IndexSnapshotStore } from './railStationOperators';
import { RailStationReach, reachDocOf, ReachWaitingStore, ReachWaitingSaved } from './railStationReach';

export const LEARNING_COLLECTIONS = ['railStationOperators', 'railStationReach'] as const;
export type LearningCollection = typeof LEARNING_COLLECTIONS[number];
const INDEX_ROW = '_operatorsIndex';
/** The reach store's waiting counts, kept over a restart. */
const WAITING_ROW = '_reachWaiting';

export class RailLearningReplica {
    static readonly docs: Record<LearningCollection, Map<string, any>> = {
        railStationOperators: new Map(),
        railStationReach: new Map(),
    };
    private static installed = false;

    /** Points both stores at the copy held here: reads from memory, writes nowhere. */
    static install(): void {
        if (this.installed) return;
        this.installed = true;
        const ops = this.docs.railStationOperators, reach = this.docs.railStationReach;
        const stamp = (d: any) => (typeof d?.lastUpdatedTime === 'number' ? d.lastUpdatedTime : 0);
        RailStationOperators.store = {
            read: async id => {
                const d = ops.get(id);
                return d ? { ops: opsOf(d.ops), probedAt: typeof d.probedAt === 'number' ? d.probedAt : 0 } : null;
            },
            merge: async () => {},
            all: async () => new Map([...ops].map(([id, d]) => [id, opsOf(d.ops)])),
            since: async ms => {
                const out = new Map<string, Record<string, number>>();
                let newest = ms;
                for (const [id, d] of ops) if (stamp(d) > ms) { out.set(id, opsOf(d.ops)); newest = Math.max(newest, stamp(d)); }
                return { ops: out, newest };
            },
        };
        RailStationReach.store = {
            read: async id => (reach.has(id) ? reachDocOf(reach.get(id)) : null),
            merge: async () => {},
        };
    }

    /**
     * The operators index kept in SQLite on a server that learns (staging), so a
     * restart reads only the stations changed since (2026-12-27). One row in
     * `rail_learning` under its own collection name, which [loadLocal] skips.
     */
    static readonly indexSnapshot: IndexSnapshotStore = {
        load: async () => {
            const row = await LocalDbService.get<{ raw_data: string }>(
                'SELECT raw_data FROM rail_learning WHERE collection = ? AND id = ?', [INDEX_ROW, INDEX_ROW]);
            if (!row) return null;
            const d = JSON.parse(row.raw_data);
            if (typeof d?.newest !== 'number' || typeof d?.fullAt !== 'number' || typeof d?.index !== 'object') return null;
            return { index: new Map(Object.entries(d.index as Record<string, Record<string, number>>)), newest: d.newest, fullAt: d.fullAt };
        },
        save: async ({ index, newest, fullAt }) => {
            await LocalDbService.run('INSERT OR REPLACE INTO rail_learning (collection, id, raw_data) VALUES (?, ?, ?)',
                [INDEX_ROW, INDEX_ROW, JSON.stringify({ index: Object.fromEntries(index), newest, fullAt })]);
        },
    };

    /** The reach store's waiting counts over a restart (learning servers): one row, read once and deleted. */
    static readonly reachWaiting: ReachWaitingStore = {
        load: async () => {
            const row = await LocalDbService.get<{ raw_data: string }>(
                'SELECT raw_data FROM rail_learning WHERE collection = ? AND id = ?', [WAITING_ROW, WAITING_ROW]);
            return row ? JSON.parse(row.raw_data) as ReachWaitingSaved : null;
        },
        save: async saved => {
            await LocalDbService.run('INSERT OR REPLACE INTO rail_learning (collection, id, raw_data) VALUES (?, ?, ?)',
                [WAITING_ROW, WAITING_ROW, JSON.stringify(saved)]);
        },
        clear: async () => {
            await LocalDbService.run('DELETE FROM rail_learning WHERE collection = ? AND id = ?', [WAITING_ROW, WAITING_ROW]);
        },
    };

    static async apply(name: LearningCollection, id: string, data: any): Promise<void> {
        this.docs[name].set(id, data);
        await LocalDbService.run('INSERT OR REPLACE INTO rail_learning (collection, id, raw_data) VALUES (?, ?, ?)', [name, id, JSON.stringify(data)]);
    }

    static async remove(name: LearningCollection, id: string): Promise<void> {
        this.docs[name].delete(id);
        await LocalDbService.run('DELETE FROM rail_learning WHERE collection = ? AND id = ?', [name, id]);
    }

    /** Reads the SQLite copy into memory (boot, and the non-syncing workers every 10 minutes). */
    static async loadLocal(): Promise<number> {
        const rows = await LocalDbService.all<{ collection: string; id: string; raw_data: string }>('SELECT collection, id, raw_data FROM rail_learning');
        const next: Record<LearningCollection, Map<string, any>> = { railStationOperators: new Map(), railStationReach: new Map() };
        for (const r of rows) {
            const map = (next as any)[r.collection] as Map<string, any> | undefined;
            if (map) map.set(r.id, JSON.parse(r.raw_data));
        }
        // One swap each, so no request sees half a copy.
        for (const name of LEARNING_COLLECTIONS) {
            this.docs[name].clear();
            for (const [id, d] of next[name]) this.docs[name].set(id, d);
        }
        return rows.length;
    }
}
