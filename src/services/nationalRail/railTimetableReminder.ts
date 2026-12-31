/**
 * Emails support when the National Rail timetable needs loading again (owner,
 * 2026-12-31: "when it expires we schedule an email to just be a reminder to
 * us").
 *
 * Each station's destinations are trusted until `tt.until`, the next
 * timetable change (railStationReach.ts). Past it, if no newer timetable is
 * loaded, the app stops greying out "No direct trains" and only hints. So:
 *
 *  - the first email goes 21 days before `until` at 09:00 London, then one a
 *    week (14 and 7 days before, the day itself, then weekly after) until a
 *    newer timetable is applied: that moves `until`, and the next email waits
 *    for 21 days before the new one;
 *  - production only: on when APP_ENV is `production`, unless
 *    RAIL_TIMETABLE_REMINDER is `off` (or `on` to test elsewhere). Staging
 *    holds the same `until`, so it would otherwise send the same email;
 *  - to RAIL_TIMETABLE_REMINDER_TO, by default support@stationly.co.uk.
 *
 * Cost: `until` comes from the copy every server holds in memory
 * (RailDataReplica), so a check reads nothing. Only when an email is due is
 * one Firestore document read and written (`app_config/rail_timetable_reminder`,
 * a claim, so two servers or workers never both send it), then nothing until
 * the next one is due. Checked hourly on the leader worker.
 *
 * The steps the email gives are docs/national-rail/OPERATIONS.md, "Station
 * companies and destinations", and ops/rail-timetable.sh.
 */
import { randomUUID } from 'crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { RailDataReplica } from './railDataReplica';
import { MAX_UNTIL_DAYS } from './railStationReach';

const DAY_MS = 86_400_000;
/** Days before `until` the first email goes. */
export const FIRST_DAYS_BEFORE = 21;
/** Days between emails. */
export const EVERY_DAYS = 7;
/** London hour the emails go at. */
export const SEND_HOUR = 9;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
export const DEFAULT_TO = 'support@stationly.co.uk';
const DOC = { collection: 'app_config', id: 'rail_timetable_reminder' } as const;

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => ymd(Date.parse(`${d}T12:00:00Z`) + n * DAY_MS);

/** The instant it is [hour]:00 in London on [day] ('YYYY-MM-DD'), summer time included. */
export function londonAt(day: string, hour: number): number {
    const guess = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`);
    const shown = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23' }).format(new Date(guess)));
    // London is UTC or UTC+1: shown is hour or hour + 1.
    return guess - (shown - hour) * 3_600_000;
}

/** The date in London at [ms] ('YYYY-MM-DD'). */
export const londonDay = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

/** The day the timetable stands until, as a date ('YYYY-MM-DD'). */
export const untilDay = (until: number) => ymd(until);

/** When email [slot] (0 the first) for a timetable standing until [until] goes. */
export function dueAt(until: number, slot: number): number {
    return londonAt(addDays(untilDay(until), -FIRST_DAYS_BEFORE + slot * EVERY_DAYS), SEND_HOUR);
}

/** The latest email due at [now] (0 the first), or null before the first. */
export function slotAt(until: number, now: number): number | null {
    if (!(until > 0) || now < dueAt(until, 0)) return null;
    let slot = Math.floor((now - dueAt(until, 0)) / (EVERY_DAYS * DAY_MS));
    // Summer time moves 09:00 by an hour either way: settle on the right side.
    while (slot > 0 && dueAt(until, slot) > now) slot--;
    while (dueAt(until, slot + 1) <= now) slot++;
    return slot;
}

/**
 * The timetable's `until` in the copy in memory: the one most stations hold
 * (the later on a tie), or null when there is none. Most, not the latest, so
 * one stray record cannot silence the reminder, and a timetable half applied
 * (the first batches written, the rest not) does not count as loaded until
 * most stations have it. Dates over [MAX_UNTIL_DAYS] past [now] are left out,
 * as timetableComplete leaves them out (PR #214 review).
 */
export function untilOf(reach: Iterable<any>, now: number = Date.now()): number | null {
    const counts = new Map<number, number>();
    const furthest = now + MAX_UNTIL_DAYS * DAY_MS;
    for (const doc of reach) {
        if (doc?.deleted === true) continue;
        const u = Number(doc?.tt?.until);
        if (Number.isFinite(u) && u > 0 && u <= furthest) counts.set(u, (counts.get(u) ?? 0) + 1);
    }
    let best: number | null = null, most = 0;
    for (const [u, n] of counts) if (n > most || (n === most && best !== null && u > best)) { best = u; most = n; }
    return best;
}

/** Whether this server sends the reminder (production only, unless RAIL_TIMETABLE_REMINDER says). */
export function reminderOn(env: NodeJS.ProcessEnv = process.env): boolean {
    const set = (env.RAIL_TIMETABLE_REMINDER ?? '').trim().toLowerCase();
    if (set === 'on') return true;
    if (set === 'off') return false;
    return env.APP_ENV === 'production';
}

export interface ReminderEmail { subject: string; html: string; text: string }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 'Saturday 15 May 2027', the same on every server (not left to the locale data). */
const longDate = (day: string) => { const d = new Date(`${day}T12:00:00Z`); return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };

/** The email for a timetable standing until [until], sent at [now]. */
export function reminderEmail(until: number, now: number, test = false): ReminderEmail {
    const day = untilDay(until), when = longDate(day);
    // Whole days from today in London to the timetable's last day.
    const today = londonDay(now);
    const daysLeft = Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / DAY_MS);
    const ended = daysLeft < 0;
    const inWords = daysLeft === 0 ? 'today' : daysLeft === 1 ? 'tomorrow' : `in ${daysLeft} days`;
    const subject = `${test ? '[Test] ' : ''}${ended
        ? `National Rail timetable ended on ${when}: load the new one`
        : daysLeft <= 1 ? `National Rail timetable ends ${inWords}: load the new one` : `National Rail timetable ends on ${when}: load the new one then`}`;
    const lead = ended
        ? `The National Rail timetable Stationly reads ended on ${when}. Until the new one is loaded, the app no longer greys out stations as "No direct trains" in "Where are you going?", and only hints.`
        : `The National Rail timetable Stationly reads ends on ${when}, ${inWords}. Load the new one on or soon after that day: a file downloaded before then still holds the old timetable's trains.`;
    const steps: Array<[string, string]> = [
        ['Download the timetable', `On raildata.org.uk, open "NWR Schedule" (Network Rail), then Data files, and download the newest CIF_ALL_FULL_DAILY_toc-full.json.gz (about 140 MB). Take one made on or after ${when}: it reads the four weeks after the day it was made. Keep it zipped.`],
        ['Put it in the folder', 'Move it into the nr-timetable folder next to the stationly-backend folder (Stationly/nr-timetable). The newest file there is the one used.'],
        ['Load it on staging', 'In stationly-backend, run: ops/rail-timetable.sh staging. It builds the data on your Mac (no Firestore, no National Rail calls), checks the stations, uploads it, shows what would change and asks before writing. Only stations that changed are written.'],
        ['If it stops for new stations', 'It lists codes the timetable has that our station list does not. For a real new station: add it with refreshRailStations.ts --add <code>, then makeRailCrsIndex.ts for the Syncer, deploy the backend, run seedRailStations.ts --write on each environment, and deploy the Syncer. For a stop that is not National Rail (Metro, tram, heritage): add it to src/data/nationalRail/notNationalRail.json. Then run the load again.'],
        ['Check the staging app', 'Station settings show each station\'s companies, and "Where are you going?" suggests where its trains go. Try a few big stations and one you know changed.'],
        ['Load it on production', 'Run: ops/rail-timetable.sh prod. It applies exactly the data staging was checked with, again only the stations that changed. Then this reminder stops until three weeks before the next timetable change.'],
    ];
    const text = [
        lead, '',
        ...steps.map(([t, d], i) => `${i + 1}. ${t}: ${d}`), '',
        'Full steps: stationly-backend docs/national-rail/OPERATIONS.md, "Station companies and destinations".',
        `This email repeats every ${EVERY_DAYS} days until the new timetable is loaded on production.`,
    ].join('\n');
    const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:620px">
<p>${esc(lead)}</p>
<ol style="padding-left:20px">${steps.map(([t, d]) => `<li style="margin-bottom:10px"><strong>${esc(t)}.</strong> ${esc(d)}</li>`).join('')}</ol>
<p style="color:#555">Full steps: stationly-backend <code>docs/national-rail/OPERATIONS.md</code>, "Station companies and destinations".<br>This email repeats every ${EVERY_DAYS} days until the new timetable is loaded on production.</p>
</div>`;
    return { subject, html, text };
}

/** A claim taken: [token] names it, so only its taker gives it back or marks it sent. */
export interface ReminderClaim { ok: boolean; token: string; previous: any }

/** Where the claim is kept: Firestore in the server, a fake in tests. */
export interface ReminderStore {
    /** Takes email [slot] for [until]; ok false when it is already taken. Returns what was there, to put back if the send fails. */
    claim(until: number, slot: number, now: number): Promise<ReminderClaim>;
    /** Puts back what was there before a failed send, only if the claim is still [claim]'s (a newer one is left alone). */
    release(claim: ReminderClaim): Promise<void>;
    /** Records the send on [claim], only if the claim is still its own. */
    sent(claim: ReminderClaim, to: string, now: number): Promise<void>;
}

/** Whether the stored claim [had] is still the one [token] took. */
export const stillMine = (had: any, token: string) => !!had && had.token === token;

export function firestoreStore(): ReminderStore {
    // Imported here so tests and offline scripts never load Firebase.
    const db = () => require('../../config/firebase').db as Firestore;
    const ref = () => db().collection(DOC.collection).doc(DOC.id);
    return {
        claim: (until, slot, now) => db().runTransaction(async (tx: Transaction) => {
            const snap = await tx.get(ref());
            const had = snap.exists ? snap.data() : null;
            if (had && had.until === until && Number(had.slot) >= slot) return { ok: false, token: '', previous: had };
            const token = randomUUID();
            tx.set(ref(), { until, slot, claimedAt: now, token });
            return { ok: true, token, previous: had };
        }),
        // Both in a transaction and only on the claim this caller took: a slow
        // send must not undo or roll back a newer claim (PR #214 review).
        release: claim => db().runTransaction(async (tx: Transaction) => {
            const snap = await tx.get(ref());
            if (!stillMine(snap.exists ? snap.data() : null, claim.token)) return;
            if (claim.previous) tx.set(ref(), claim.previous); else tx.delete(ref());
        }),
        sent: (claim, to, now) => db().runTransaction(async (tx: Transaction) => {
            const snap = await tx.get(ref());
            if (!stillMine(snap.exists ? snap.data() : null, claim.token)) return;
            tx.set(ref(), { sentAt: now, to }, { merge: true });
        }),
    };
}

export type SendEmail = (to: string, email: ReminderEmail) => Promise<void>;

export class RailTimetableReminder {
    private static timer: NodeJS.Timeout | null = null;
    /** `${until}:${slot}` done here (sent or seen taken): no Firestore read for it again. */
    private static done = '';

    /** Starts the hourly check on the leader worker of a server that sends reminders. */
    static start(leader: boolean, env: NodeJS.ProcessEnv = process.env): void {
        if (!leader || !reminderOn(env) || this.timer) return;
        const to = env.RAIL_TIMETABLE_REMINDER_TO?.trim() || DEFAULT_TO;
        const send: SendEmail = (address, email) => require('../emailService').EmailService.sendInternalEmail('rail_timetable_reminder', address, email);
        const run = () => {
            this.check(Date.now(), to, firestoreStore(), send).catch(e => console.warn(`RAIL_TT_REMINDER: ⚠️ check failed: ${e?.message ?? e}`));
        };
        setTimeout(run, FIRST_CHECK_MS).unref?.();
        this.timer = setInterval(run, CHECK_EVERY_MS);
        this.timer.unref?.();
        console.log(`RAIL_TT_REMINDER: on, to ${to}`);
    }

    /**
     * One check: sends the email due now, if any, once across every server.
     * Returns what it did (tests). [reach] defaults to the copy in memory.
     */
    static async check(now: number, to: string, store: ReminderStore, send: SendEmail,
        reach: Iterable<any> = RailDataReplica.docs.railStationReach.values()): Promise<'none' | 'done' | 'taken' | 'sent' | 'failed'> {
        const until = untilOf(reach, now);
        if (until === null) return 'none';
        const slot = slotAt(until, now);
        if (slot === null) return 'none';
        const key = `${until}:${slot}`;
        if (this.done === key) return 'done';
        const claim = await store.claim(until, slot, now);
        if (!claim.ok) { this.done = key; return 'taken'; }
        try {
            await send(to, reminderEmail(until, now));
        } catch (e: any) {
            await store.release(claim).catch(() => undefined);
            console.warn(`RAIL_TT_REMINDER: ⚠️ email ${slot} for ${untilDay(until)} not sent, retried next hour: ${e?.message ?? e}`);
            return 'failed';
        }
        await store.sent(claim, to, now).catch(() => undefined);
        this.done = key;
        console.log(`RAIL_TT_REMINDER: sent email ${slot} (timetable until ${untilDay(until)}) to ${to}`);
        return 'sent';
    }

    /** Tests only. */
    static reset(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.done = '';
    }
}
