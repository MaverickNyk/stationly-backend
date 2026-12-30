import axios from 'axios';
import { db } from '../../config/firebase';
import { FeatureFlagService } from '../featureFlagService';
import { PredictionCache } from '../predictionCache';
import { RailStationService } from '../railStationService';
import { RailBoardService } from './railBoardService';
import { afterFailure, isServerError } from './railFailure';
import { RailStationOperators } from './railStationOperators';
import { RailStationReach } from './railStationReach';
import { RailSwitch } from './railSwitch';

/**
 * The learning round (owner, 2026-12-24: "a scheduled learning, like the
 * Syncer's weekly TfL station refresh"). Boards people watch teach
 * RailStationReach and RailStationOperators all day; a station nobody watches
 * would never be learned. So, on one worker, this looks at every rail station
 * in turn, one board each, within a budget of National Rail calls an hour:
 *
 *  - in id order from a saved place, so a restart carries on where it was;
 *  - a station with a live board held now is skipped: watching teaches more;
 *  - one round takes about 9 hours at the default budget (most stations
 *    cost two calls), never a whole day, so each station is seen at a
 *    different time each day: over the weeks, at every time of day and on
 *    every day of the week, Sundays included;
 *  - a refused key or quota, or several server errors in a row, pause the
 *    round; one station's server error skips that station (railFailure.ts:
 *    GLT gets a 500 every time, and the round asked it every 15 minutes and
 *    never moved on, PR #211 review).
 *
 * The board is read for learning only: not stored, not served, not pushed.
 * Flag `nationalRail.learn` (server), off until turned on. Budget:
 * `RAIL_LEARN_CALLS_PER_HOUR` (default 600; the licence allows light automated
 * use up to 5,000 an hour, docs/national-rail/OPERATIONS.md "Quota").
 *
 * National Rail's timetable, when we take it, replaces this for reach and
 * operators; the round would then only keep the timetable honest.
 */
export interface RoundStore {
    read(): Promise<string | null>;
    write(cursor: string): Promise<void>;
}

const DOC = db.collection('railLearn').doc('round');

const firestoreStore: RoundStore = {
    async read() {
        const snap = await DOC.get();
        const cursor = snap.exists ? snap.data()?.cursor : null;
        return typeof cursor === 'string' ? cursor : null;
    },
    async write(cursor) {
        await DOC.set({ cursor, updatedAt: Date.now() }, { merge: true });
    },
};

export class RailLearnRound {
    static readonly FLAG = 'nationalRail.learn';
    static readonly TICK_MS = 60_000;
    /** After a refusal that is not a spike arrest (a quota, an outage). */
    static readonly PAUSE_MS = 15 * 60_000;

    static callsPerHour(): number {
        const raw = Number(process.env.RAIL_LEARN_CALLS_PER_HOUR);
        return Number.isFinite(raw) && raw >= 0 ? Math.min(Math.floor(raw), 3000) : 600;
    }

    static store: RoundStore = firestoreStore;
    static now: () => number = () => Date.now();
    /** One station's board, counting each call made. Replaced in tests. */
    static fetch: (stationId: string, crs: string, onCall: () => void) => Promise<unknown> = (stationId, crs, onCall) =>
        RailBoardService.fetchWith(stationId, crs, async (url, headers) => {
            onCall();
            const res = await axios.get(url, { headers, timeout: 6000, maxRedirects: 0, validateStatus: () => true });
            return { status: res.status, data: res.data };
        });

    private static tokens = 0;
    private static cursor: string | null = null;
    private static cursorRead = false;
    private static running = false;
    private static pausedUntil = 0;
    /** Server errors in a row, across ticks: several mean National Rail is down. */
    private static serverErrorsInRow = 0;
    private static savedAt = 0;
    static readonly SAVE_EVERY_MS = 10 * 60_000;

    /** One minute's share of the round. Returns the stations looked at and the calls made. */
    static async tick(): Promise<{ looked: string[]; calls: number }> {
        const out = { looked: [] as string[], calls: 0 };
        if (this.running) return out;
        const now = this.now();
        if (now < this.pausedUntil) return out;
        if (!RailStationOperators.learning || !FeatureFlagService.isOn(this.FLAG) || !RailSwitch.on() || !RailStationService.loaded() || !RailBoardService.apiKey()) return out;
        this.running = true;
        try {
            const perMinute = this.callsPerHour() / 60;
            // A few minutes' allowance at most, so a pause is not followed by a burst.
            this.tokens = Math.min(this.tokens + perMinute, Math.max(perMinute * 3, 1));
            if (!this.cursorRead) {
                try { this.cursor = await this.store.read(); } catch { this.cursor = null; }
                this.cursorRead = true;
            }
            const ids = RailStationService.all().filter(s => !s.deleted && s.crs).map(s => s.id).sort();
            if (ids.length === 0) return out;
            let i = this.cursor ? ids.findIndex(id => id > this.cursor!) : 0;
            if (i < 0) i = 0;
            for (let visited = 0; visited < ids.length && this.tokens >= 1; visited++, i = (i + 1) % ids.length) {
                const id = ids[i];
                const before = this.cursor;
                this.cursor = id;
                if (PredictionCache.peekFresh(id, RailBoardService.MAX_AGE_MS)) continue;
                const station = RailStationService.get(id);
                if (!station?.crs) continue;
                let calls = 0;
                try {
                    const board = await this.fetch(station.id, station.crs, () => { calls++; });
                    RailStationReach.observe(station.id, board);
                    RailStationOperators.observe(station.id, board);
                    out.looked.push(station.id);
                    this.serverErrorsInRow = 0;
                } catch (e: any) {
                    const why = String(e?.message ?? e);
                    this.serverErrorsInRow = isServerError(why) ? this.serverErrorsInRow + 1 : 0;
                    // The spike arrest, refused twice, is the gateway's busy
                    // moment for everyone, and one station's server error is
                    // that station: either is skipped and the round goes on
                    // (OPERATIONS.md, "Quota"; railFailure.ts).
                    if (afterFailure(why, !!e?.busy, this.serverErrorsInRow) === 'stop') {
                        this.serverErrorsInRow = 0;
                        this.pausedUntil = now + this.PAUSE_MS;
                        // This station again after the pause, not skipped until the
                        // next round, hours away (PR #208 review).
                        this.cursor = before;
                        console.warn(`RAIL_LEARN: paused ${this.PAUSE_MS / 60_000} min after ${station.crs}: ${why}`);
                        this.tokens -= Math.max(1, calls);
                        out.calls += calls;
                        break;
                    }
                    if (isServerError(why)) console.warn(`RAIL_LEARN: skipped ${station.crs}: ${why}`);
                }
                this.tokens -= Math.max(1, calls);
                out.calls += calls;
            }
            // Saved every 10 minutes, not every minute: a restart repeats at most 10 minutes of stations.
            if (this.cursor && now - this.savedAt >= this.SAVE_EVERY_MS) {
                this.savedAt = now;
                try { await this.store.write(this.cursor); } catch (e: any) { console.warn(`RAIL_LEARN: could not save the place: ${e?.message ?? e}`); }
            }
            return out;
        } finally {
            this.running = false;
        }
    }

    private static timer: ReturnType<typeof setInterval> | null = null;

    /** On one worker only (PM2 instance 0, or no cluster). Not on import. */
    static start(): void {
        if (this.timer) return;
        const instance = process.env.NODE_APP_INSTANCE;
        if (instance !== undefined && instance !== '0') return;
        this.timer = setInterval(() => {
            this.tick()
                .then(r => { if (r.looked.length) console.log(`RAIL_LEARN: looked at ${r.looked.length} stations, ${r.calls} calls`); })
                .catch(e => console.warn(`RAIL_LEARN: ${e?.message ?? e}`));
        }, this.TICK_MS);
        (this.timer as any)?.unref?.();
    }

    /** Tests only. */
    static reset(): void {
        this.tokens = 0;
        this.cursor = null;
        this.cursorRead = false;
        this.running = false;
        this.pausedUntil = 0;
        this.serverErrorsInRow = 0;
        this.savedAt = 0;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
    }
}
