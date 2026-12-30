/**
 * One quick learning sweep (owner, 2026-12-26: "make this learning faster or
 * instant instead of relying on the usage").
 *
 * Looks at every National Rail station's live board once and records the
 * companies and the stations its trains call at, exactly as the learning round
 * and watched boards do (RailStationOperators, RailStationReach), then writes
 * them and stops. The round takes about 9 hours at its 600 calls an hour and
 * runs all the time; this takes about 2 hours at 2,000 an hour and runs once.
 *
 *   node dist/scripts/learnRailNow.js                                   # dry run: 10 stations, nothing written
 *   node dist/scripts/learnRailNow.js --write --project <id>            # every station, unknown ones first
 *   ... --only-unknown        only stations with no company recorded yet
 *   ... --limit <n>           at most n stations
 *   ... --calls-per-hour <n>  default 2,000, at most 3,000
 *   ... --crs PAD,CLJ         only these stations (a check)
 *
 * Needs the environment's Firebase key (FIREBASE_KEY_PATH or
 * ./serviceAccountKey.json) and NATIONALRAIL_LIVE_API_KEY (both read from .env
 * on a server). `--write` must name the key's own project, as the timetable
 * import does.
 *
 * What one look can teach: the trains in about the next two hours. A sweep on a
 * weekday daytime finds most companies; a company that runs only at night or
 * on Sundays needs a sweep then, the round, or the timetable import (complete at
 * once, OPERATIONS.md "Timetable import"). Nothing here is "no direct trains":
 * that is only ever trusted from the timetable.
 *
 * Budget (OPERATIONS.md "Quota"): the licence's light automated use is 5,000
 * calls an hour across everything. The Syncer's watched boards use about 800 on
 * staging, the round 600, so 2,000 leaves room; the Syncer's own ceiling still
 * stops it at 3,500. A refused key (401, 403) or a quota refusal (a 429 that
 * is not the gateway's spike arrest) stops the sweep (run it again with
 * --only-unknown to carry on). A server error (5xx) skips that one station:
 * some codes get a 500 every time (GLT stopped both December sweeps after 70
 * and 24 stations). Only SERVER_ERRORS_IN_A_ROW of them in a row, which looks
 * like National Rail itself being down, stops it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../config/firebase';
import { RAIL_COLLECTION } from '../models/railStation';
import { RailStationService } from '../services/railStationService';
import { RailStationOperators, operatorCodesIn } from '../services/nationalRail/railStationOperators';
import { RailStationReach } from '../services/nationalRail/railStationReach';
import { RailLearnRound } from '../services/nationalRail/railLearnRound';
import { RailBoardService } from '../services/nationalRail/railBoardService';

const WRITE = process.argv.includes('--write');
const ONLY_UNKNOWN = process.argv.includes('--only-unknown');
const TFL_OWN = new Set(['LO', 'XR']);
const FLUSH_EVERY = 50;
/**
 * Stations between saves to Firestore. A big station gains destinations from
 * many boards, so each save could rewrite it again: saving every 50 meant about
 * 52 saves a sweep, thousands of writes against staging's 20,000 a day
 * (2026-12-29). Every 500 means about 6; a crash loses at most 500 looks.
 */
export const SAVE_EVERY = 500;

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

function keyProject(): string {
    const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
}

/** Server errors in a row that mean National Rail is down, not one bad station. */
export const SERVER_ERRORS_IN_A_ROW = 5;

/**
 * What a failed look means for the sweep: 'stop' for a refused key or quota,
 * or for the SERVER_ERRORS_IN_A_ROW-th server error in a row; 'skip' for
 * anything else (the spike arrest, one station's 5xx, a timeout).
 */
export function afterFailure(why: string, busy: boolean, serverErrorsInRow: number): 'stop' | 'skip' {
    if (busy) return 'skip';
    if (/HTTP (401|403|429)\b/.test(why)) return 'stop';
    if (/HTTP 5\d\d\b/.test(why)) return serverErrorsInRow >= SERVER_ERRORS_IN_A_ROW ? 'stop' : 'skip';
    return 'skip';
}

export function sweepBudget(raw: string | undefined): number {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 3000) : 2000;
}

/** Unknown stations first (none of their companies recorded), each group in id order. */
export function sweepOrder(ids: string[], known: Map<string, unknown>, onlyUnknown: boolean): string[] {
    const sorted = [...ids].sort();
    const unknown = sorted.filter(id => !known.has(id));
    return onlyUnknown ? unknown : [...unknown, ...sorted.filter(id => known.has(id))];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;

async function main() {
    const project = keyProject();
    if (WRITE && arg('project') !== project) {
        console.error(`refused: this key is for '${project}'; pass --project ${project}`);
        process.exit(2);
    }
    if (!RailBoardService.apiKey()) {
        console.error('refused: NATIONALRAIL_LIVE_API_KEY is not set');
        process.exit(2);
    }
    const perHour = sweepBudget(arg('calls-per-hour'));
    const gapMs = 3_600_000 / perHour;

    const snap = await db.collection(RAIL_COLLECTION).get();
    RailStationService.replaceAll(snap.docs.map(d => ({ ...(d.data() as any), id: d.id })));
    if (RailStationService.size() < 2000) throw new Error(`only ${RailStationService.size()} rail stations in ${RAIL_COLLECTION}`);

    // What is recorded already, to put the unknown stations first and to count what was learned.
    const before = await RailStationOperators.store.all?.() ?? new Map<string, Record<string, number>>();
    const hasOwn = (ops?: Record<string, number> | string[]) =>
        (Array.isArray(ops) ? ops : Object.keys(ops ?? {})).some(c => !TFL_OWN.has(c));

    if (!WRITE) {
        // A dry run looks and reports, and writes nothing.
        RailStationOperators.store = { ...RailStationOperators.store, merge: async () => {} };
        RailStationReach.store = { ...RailStationReach.store, merge: async () => {} };
    }

    const ids = RailStationService.all().filter(s => !s.deleted && s.crs).map(s => s.id);
    const limit = Number(arg('limit')) || (WRITE ? Infinity : 10);
    const wanted = (arg('crs') ?? '').toUpperCase().split(',').map(c => c.trim()).filter(Boolean);
    const only = wanted.map(c => RailStationService.idForCrs(c)).filter(Boolean) as string[];
    // A code it does not know stops the run: a typo fell back to every station,
    // thousands of calls (PR #208 review).
    const unknownCrs = wanted.filter(c => !RailStationService.idForCrs(c));
    if (process.argv.includes('--crs') && (wanted.length === 0 || unknownCrs.length > 0)) {
        console.error(`refused: --crs ${unknownCrs.length ? `does not know ${unknownCrs.join(', ')}` : 'needs station codes'}`);
        process.exit(2);
    }
    const order = (only.length ? only : sweepOrder(ids, before, ONLY_UNKNOWN)).slice(0, limit);
    console.log(`project ${project}, ${WRITE ? 'WRITE' : 'dry run'}: ${order.length} of ${ids.length} stations, ` +
        `${before.size} with companies recorded, ${perHour} calls an hour (about ${mins(order.length * 2 * gapMs)})`);

    const started = Date.now();
    let calls = 0, looked = 0, withTrains = 0, learned = 0, failed = 0, serverErrorsInRow = 0;
    // The count last saved and logged at: a failed station leaves [looked] where
    // it was, which must not save or log the same round number again.
    let savedAt = 0, loggedAt = 0;
    const skipped: string[] = [];
    for (const id of order) {
        const station = RailStationService.get(id)!;
        let used = 0;
        try {
            const board = await RailLearnRound.fetch(station.id, station.crs!, () => { used++; });
            RailStationReach.observe(station.id, board);
            RailStationOperators.observe(station.id, board);
            const seen = operatorCodesIn(board);
            looked++;
            if (seen.length) withTrains++;
            if (!hasOwn(before.get(id)) && hasOwn(seen)) learned++;
            serverErrorsInRow = 0;
            if (!WRITE) console.log(`  ${station.crs} ${station.shortName || station.name}: ${seen.sort().join(' ') || 'no trains now'}`);
        } catch (e: any) {
            const why = String(e?.message ?? e);
            serverErrorsInRow = /HTTP 5\d\d\b/.test(why) ? serverErrorsInRow + 1 : 0;
            if (afterFailure(why, !!e?.busy, serverErrorsInRow) === 'stop') {
                console.error(`stopped at ${station.crs} after ${looked} stations: ${why}. Run again with --only-unknown to carry on.`);
                break;
            }
            failed++;
            skipped.push(station.crs!);
        }
        calls += Math.max(1, used);
        if (WRITE && looked > savedAt && looked % SAVE_EVERY === 0) {
            savedAt = looked;
            await RailStationOperators.flush();
            await RailStationReach.flush();
        }
        if (WRITE && looked > loggedAt && looked % FLUSH_EVERY === 0) {
            loggedAt = looked;
            const left = order.length - looked - failed;
            console.log(`  ${looked} looked, ${withTrains} with trains, ${learned} newly known, ${calls} calls, about ${mins(left * (calls / looked) * gapMs)} left`);
        }
        await sleep(Math.max(1, used) * gapMs);
    }
    await RailStationOperators.flush();
    // Everything, counts too: the process ends here, and counts waiting for the
    // daily write were dropped (PR #208 review).
    await RailStationReach.flush(true);
    console.log(`done in ${mins(Date.now() - started)}: ${looked} stations looked at, ${withTrains} with trains, ` +
        `${learned} with a company for the first time, ${failed} failed, ${calls} calls${WRITE ? '' : ' (nothing written)'}`);
    if (skipped.length) console.log(`skipped (failed once each): ${skipped.slice(0, 40).join(' ')}${skipped.length > 40 ? ` and ${skipped.length - 40} more` : ''}`);
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
