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
import { RailStationOperators, opsOf } from './railStationOperators';
import { RailStationReach, reachDocOf } from './railStationReach';

export const LEARNING_COLLECTIONS = ['railStationOperators', 'railStationReach'] as const;
export type LearningCollection = typeof LEARNING_COLLECTIONS[number];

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
