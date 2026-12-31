import { FeatureFlagService } from './featureFlagService';
import { DevicePushService, DevicePushOutcome } from './devicePushService';

/**
 * Keeps an iPhone widget about as fresh as an Android one, the same way: when
 * a station's departures change, the widgets of the people who saved it are
 * told, and each fetches for itself.
 *
 * ## Why this exists (owner, 2026-12-23)
 * Android's widget is fed by FCM, so it moves with every Syncer cycle. The
 * iPhone widget has no data push (iOS drops silent ones), so between taps it
 * was only as fresh as WidgetKit's own schedule: it asks for a rebuild every 15
 * minutes in the day and iOS runs that late, measured at 20 minutes on the
 * owner's phone at 07:22. Every rebuild already fetches when its board is over
 * two minutes old (`StationlyWidget.staleAfterSeconds`), so the one piece
 * missing was something to make the rebuild happen: a WidgetKit push.
 *
 * ## What it sends
 * A `widget.refresh` straight to the widget extension (iOS 26+), never a
 * background push: the app is not woken, and a phone with no widget token is
 * left to its schedule. Signals only, as every push here (DevicePushService).
 *
 * ## The brakes
 * Apple meters widget pushes on a budget of their own and delivers them when
 * it chooses: an addition to the schedule, never a replacement. So:
 *  - each phone at most once per [config.deviceMinMs] (10 minutes), however
 *    many of its stations change;
 *  - each station looked up at most once per [config.stationMinMs] (5 minutes),
 *    which is what bounds the device-row reads;
 *  - nothing in the quiet hours (01:00 to 05:00 London), when the widget's own
 *    schedule is sparse on purpose and night buses would otherwise keep a
 *    sleeping phone busy;
 *  - one APNs collapse id, so a phone that was offline gets one, not a queue,
 *    and a five-minute expiry, because a late "refresh now" is worth nothing.
 *
 * The pacing is kept in this process's memory. Under PM2 cluster mode each
 * worker keeps its own, and the Syncer's ingest lands on whichever worker the
 * balancer picks, so with N workers a phone can be nudged up to N times per
 * [config.deviceMinMs] (code review, 2026-12-25). Staging runs one worker
 * (checked 2026-12-31); production's deploy starts one (`pm2 start ... -i 1`,
 * live_stream_ws), not checked on the server. Apple's own budget still caps
 * what is delivered.
 *
 * Behind the `widget.nudge` flag, default off.
 */

export const WIDGET_NUDGE_FLAG = 'widget.nudge';

export interface NudgeConfig {
    deviceMinMs: number;
    stationMinMs: number;
    /** Minutes past London midnight; start may be after end (wraps midnight). */
    quietStartMin: number;
    quietEndMin: number;
}

const clampMin = (raw: string | undefined, fallback: number, lo: number, hi: number): number => {
    const n = Number((raw ?? '').trim());
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
};

/** "01:00-05:00" -> minutes past midnight, or null for anything else. */
export function parseQuiet(raw: string | undefined): { start: number; end: number } | null {
    const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(raw ?? '');
    if (!m) return null;
    const [h1, m1, h2, m2] = m.slice(1).map(Number);
    if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return null;
    return { start: h1 * 60 + m1, end: h2 * 60 + m2 };
}

/** The brakes, from the environment, each clamped to something sensible. */
export function nudgeConfig(env: NodeJS.ProcessEnv = process.env): NudgeConfig {
    const quiet = env.WIDGET_NUDGE_QUIET?.trim().toLowerCase() === 'none'
        ? { start: 0, end: 0 }
        : parseQuiet(env.WIDGET_NUDGE_QUIET) ?? { start: 60, end: 300 };
    return {
        deviceMinMs: clampMin(env.WIDGET_NUDGE_DEVICE_MIN, 10, 5, 120) * 60_000,
        stationMinMs: clampMin(env.WIDGET_NUDGE_STATION_MIN, 5, 1, 60) * 60_000,
        quietStartMin: quiet.start,
        quietEndMin: quiet.end,
    };
}

const LONDON = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Minutes past midnight in London at [ms]. */
export function londonMinutes(ms: number): number {
    const parts = LONDON.formatToParts(new Date(ms));
    const h = Number(parts.find(p => p.type === 'hour')?.value ?? 0);
    const m = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
    return h * 60 + m;
}

/** Inside [start, end), wrapping midnight when start > end. Equal means no quiet hours. */
export function inQuiet(minute: number, start: number, end: number): boolean {
    if (start === end) return false;
    return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** How long a burst of ingest posts is gathered into one lookup. */
const FLUSH_MS = 3_000;

/** Entries older than this are dropped from the throttle maps (well past any gap). */
const FORGET_MS = 3 * 60 * 60_000;

type Sender = (stations: string[], minGapMs: number, lastAt: Map<string, number>, now: number) => Promise<DevicePushOutcome>;

export class WidgetNudgeService {
    private static pending = new Set<string>();
    private static timer: NodeJS.Timeout | undefined;
    /** Station id -> when it was last looked up. */
    private static stationAt = new Map<string, number>();
    /** Device -> when its widget was last nudged. */
    private static deviceAt = new Map<string, number>();
    private static counts = { flushes: 0, stations: 0, sent: 0, failed: 0, quiet: 0 };

    /** Replaced in tests. */
    static sender: Sender = (stations, minGapMs, lastAt, now) =>
        DevicePushService.nudgeWidgets(stations, minGapMs, lastAt, now);

    /** A station's departures changed (`/internal/station-updates`). Never throws, never waits. */
    static note(stationKey: string, env: NodeJS.ProcessEnv = process.env): void {
        if (!FeatureFlagService.isOn(WIDGET_NUDGE_FLAG, 'server', env)) return;
        const id = (stationKey ?? '').replace(/^Station_/, '').trim();
        if (!id) return;
        this.pending.add(id);
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.flush().catch(err => console.warn('WIDGET_NUDGE: ⚠️ flush failed', err?.message ?? err));
        }, FLUSH_MS);
        this.timer.unref?.();
    }

    /** Send what is due. Public for tests; [note] schedules it. */
    static async flush(now = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<DevicePushOutcome | null> {
        const batch = [...this.pending];
        this.pending.clear();
        if (!batch.length || !FeatureFlagService.isOn(WIDGET_NUDGE_FLAG, 'server', env)) return null;
        const config = nudgeConfig(env);
        if (inQuiet(londonMinutes(now), config.quietStartMin, config.quietEndMin)) {
            this.counts.quiet++;
            return null;
        }
        const due = batch.filter(id => now - (this.stationAt.get(id) ?? 0) >= config.stationMinMs);
        if (!due.length) return null;
        for (const id of due) this.stationAt.set(id, now);
        this.forget(now);

        const outcome = await this.sender(due, config.deviceMinMs, this.deviceAt, now);
        this.counts.flushes++;
        this.counts.stations += due.length;
        this.counts.sent += outcome.delivered;
        this.counts.failed += outcome.failed;
        if (outcome.widgetPushes || outcome.failed) {
            console.log(`WIDGET_NUDGE: stations=${due.length} widgets=${outcome.widgetPushes} delivered=${outcome.delivered} failed=${outcome.failed}${outcome.pruned ? ` pruned=${outcome.pruned}` : ''}`);
        }
        return outcome;
    }

    /** What it has done since the worker started, for /internal/stream-stats. */
    static stats() {
        return {
            ...this.counts, pending: this.pending.size, stationsTracked: this.stationAt.size, devicesTracked: this.deviceAt.size,
            // The nudge's Firestore cost: accounts whose devices were read.
            accountReads: DevicePushService.nudgeAccountReads,
        };
    }

    /** Tests only. */
    static reset(): void {
        this.pending.clear();
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        this.stationAt.clear();
        this.deviceAt.clear();
        this.counts = { flushes: 0, stations: 0, sent: 0, failed: 0, quiet: 0 };
    }

    private static forget(now: number): void {
        for (const map of [this.stationAt, this.deviceAt]) {
            for (const [key, at] of map) if (now - at > FORGET_MS) map.delete(key);
        }
    }
}
