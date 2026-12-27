/**
 * Copies what staging has learned about National Rail to another environment
 * (owner, 2026-12-26: "run the learning on staging only and transfer it to
 * prod via a single script that we can trigger manually").
 *
 * Staging learns (RAIL_LEARNING on there: watched boards, the round, sweeps,
 * the timetable import); production does not (RAIL_LEARNING off by default)
 * and reads only what is copied here:
 *   - `railStationOperators`: the companies that call at each station;
 *   - `railStationReach`: where trains go from each station, how many, when.
 *
 *   node dist/scripts/copyRailLearning.js --from-key <staging key> --to-key <target key>                # dry run
 *   node dist/scripts/copyRailLearning.js --from-key <staging key> --to-key <target key> \
 *        --to-project <target project id> --write [--prune] [--prod]
 *
 * Each new or changed station record is copied whole (the target's copy is
 * replaced; unchanged ones are not written) and stamped `lastUpdatedTime` now:
 * the target's syncing worker hears only those (one read each), keeps them in
 * SQLite and memory, and its other workers reread SQLite within 10 minutes
 * (railLearningReplica.ts). No restart. `--prune` marks target records staging
 * does not have as deleted. A production
 * target needs `--prod`, the source and target must be different projects,
 * and a source with fewer than [MIN_SOURCE] records is refused (an empty or
 * wrong staging). Cost: one read per record on staging, one write per record
 * on the target for each new or changed one (about 5,200 the first time, then
 * only what changed), only when run.
 *
 * `--to-prefix test_` writes to `test_railStationOperators` and
 * `test_railStationReach` instead, for a check within one project.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as admin from 'firebase-admin';
import { batchStamp } from '../utils/batchStamp';

export const COLLECTIONS = ['railStationOperators', 'railStationReach'] as const;
export const MIN_SOURCE = 200;
const BATCH = 400;

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);

function app(keyPath: string, name: string): { db: admin.firestore.Firestore; project: string } {
    const key = JSON.parse(fs.readFileSync(path.resolve(keyPath), 'utf8'));
    const a = admin.initializeApp({ credential: admin.credential.cert(key) }, name);
    return { db: a.firestore(), project: key.project_id };
}

export interface CopyPlan { copy: string[]; same: string[]; prune: string[] }

/** JSON with every object's keys sorted, at every depth: equal records compare equal. */
function stable(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`;
    return JSON.stringify(v);
}

/** What a copy does: [copy] the source records that are new or changed on the target, [same] the rest, [prune] the target's own. */
export function plan(source: Map<string, unknown>, target: Map<string, unknown>): CopyPlan {
    const strip = (v: unknown) => {
        const { updatedAt, lastUpdatedTime, ...rest } = (v ?? {}) as Record<string, unknown>;
        return stable(rest);
    };
    const ids = [...source.keys()].sort();
    const same = ids.filter(id => target.has(id) && strip(target.get(id)) === strip(source.get(id)));
    const sameSet = new Set(same);
    const prune = [...target.keys()].filter(id => !source.has(id) && (target.get(id) as any)?.deleted !== true).sort();
    return { copy: ids.filter(id => !sameSet.has(id)), same, prune };
}

/** The guards, as a reason to refuse or null. */
export function refusal(o: { from: string; to: string; toProject?: string; prefix: string; write: boolean; prod: boolean; sourceSize: number }): string | null {
    // Letters, digits and _ only: `--to-prefix --write` took "--write" as the
    // prefix, passed the same-project check and wrote to "--writerail..." (PR #208 review).
    if (o.prefix && !/^[A-Za-z0-9_]+$/.test(o.prefix)) return `--to-prefix '${o.prefix}': letters, digits and _ only`;
    if (o.from === o.to && !o.prefix) return `source and target are the same project (${o.from}); use --to-prefix for a check`;
    if (o.sourceSize < MIN_SOURCE) return `only ${o.sourceSize} records in the source: is that the learning environment?`;
    if (o.write && o.toProject !== o.to) return `the target key is for '${o.to}': pass --to-project ${o.to}`;
    if (o.write && /prod/i.test(o.to) && !o.prod) return `'${o.to}' looks like production: pass --prod as well`;
    return null;
}

async function readAll(db: admin.firestore.Firestore, name: string): Promise<Map<string, admin.firestore.DocumentData>> {
    const snap = await db.collection(name).get();
    return new Map(snap.docs.map(d => [d.id, d.data()]));
}

async function main() {
    const fromKey = arg('from-key'), toKey = arg('to-key');
    if (!fromKey || !toKey) {
        console.error('usage: copyRailLearning.js --from-key <staging key> --to-key <target key> [--to-project <id> --write] [--prune] [--prod] [--to-prefix test_]');
        process.exit(2);
    }
    const write = has('write'), prefix = arg('to-prefix') ?? '';
    const from = app(fromKey, 'from'), to = app(toKey, 'to');
    console.log(`${from.project} -> ${to.project}${prefix ? ` (collections ${prefix}...)` : ''}: ${write ? 'WRITE' : 'dry run'}`);
    // Every collection is read and checked before any is written: checked one
    // at a time, the first was copied whole before the second was refused
    // (PR #208 review).
    const sources = new Map<string, Map<string, any>>();
    for (const name of COLLECTIONS) {
        const source = await readAll(from.db, name);
        const why = refusal({ from: from.project, to: to.project, toProject: arg('to-project'), prefix, write, prod: has('prod'), sourceSize: source.size });
        if (why) { console.error(`refused (${name}): ${why}`); process.exit(2); }
        sources.set(name, source);
    }
    for (const name of COLLECTIONS) {
        const source = sources.get(name)!;
        const target = await readAll(to.db, prefix + name);
        const p = plan(source, target);
        console.log(`  ${name}: ${source.size} in source, ${target.size} in target; ${p.copy.length} new or changed, ` +
            `${p.same.length} the same, ${p.prune.length} only in target${has('prune') ? ' (deleted)' : ' (kept)'}`);
        if (!write) continue;
        const ref = to.db.collection(prefix + name);
        for (let i = 0; i < p.copy.length; i += BATCH) {
            const batch = to.db.batch();
            // `lastUpdatedTime` is what the target's syncing worker follows
            // (railLearningReplica.ts), past a checkpoint: one stamp a batch,
            // each later than the last (batchStamp).
            const now = batchStamp();
            for (const id of p.copy.slice(i, i + BATCH)) batch.set(ref.doc(id), { ...source.get(id), updatedAt: now, lastUpdatedTime: now });
            await batch.commit();
        }
        if (has('prune')) {
            // Marked, not deleted: the target's syncing worker sees a delete only as a change (`deleted`).
            for (let i = 0; i < p.prune.length; i += BATCH) {
                const batch = to.db.batch();
                const now = batchStamp();
                for (const id of p.prune.slice(i, i + BATCH)) batch.set(ref.doc(id), { deleted: true, lastUpdatedTime: now });
                await batch.commit();
            }
        }
        console.log(`    wrote ${p.copy.length}${has('prune') ? `, deleted ${p.prune.length}` : ''}`);
    }
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
