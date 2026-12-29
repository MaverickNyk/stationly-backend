import { railModeAllowed } from './nationalRailGate';
import { compareVersions, parseClientIdentity } from './appReleaseService';
import { FeatureFlagService } from './featureFlagService';
import { db } from '../config/firebase';
import { Spec, specValueError } from './notificationPolicyService';

export const RAIL_BANNER_FLAG = 'nationalRail.banner';

/** The banner's own flag, for the caller's platform (`nationalRail.banner`). */
export function bannerFlagOn(clientHeader: string | undefined, uid?: string): boolean {
    const p = parseClientIdentity(clientHeader).platform;
    return (p === 'android' || p === 'ios') && FeatureFlagService.isOn(RAIL_BANNER_FLAG, p, process.env, uid);
}

/**
 * The National Rail banner: "New on Stationly: National Rail", at the top of the home
 * screen and of the "How are you travelling?" step, for everyone whose app can
 * add a rail station, until April 2027 (owner, 2026-12-21: "keep the National
 * rail banners on top for everybody ... just show it till April 2027 and keep
 * it SDUI driven").
 *
 * Not a one-time card. Everyone sees it on every visit until the end date. The
 * home copy has a close button that hides it on that phone for `snooze_days`.
 * The mode screen copy has none, because it only appears while someone is
 * picking a mode.
 *
 * ## Who decides what (owner, 2026-12-25: "controllable, tunable: when, how long, and for what users")
 *
 * WHO, coarsely, is the flag `nationalRail.banner` (admin Flags page): per
 * platform, and for chosen accounts first. It also needs that build to be
 * offered the National Rail tile (`railModeAllowed`: master switch, mode flag,
 * version floor), so a build that cannot add a rail station is never told
 * about one. `show` is that answer, per caller.
 *
 * Everything else is the banner's POLICY below, every value live from
 * `PUT /admin/rail-banner` (Firestore `app_config/rail_banner`, followed by
 * every worker: no deploy, no restart), else the environment, else the
 * default. A bad value is refused at the API and ignored from the
 * environment, loudly, so the banner can never be broken by a typo:
 *   - WHEN: `from` and `until` (London dates). The app checks both too, so a
 *     cached config starts on time and never outlives the end.
 *   - HOW LONG: `snooze_days` after "Hide for now"; `max_days` a phone sees it
 *     at all, counted from the first time it did (0: until the end date).
 *   - FOR WHOM, finely: `audience` (everyone, or only people with no train
 *     station saved yet) and `percent` (a share of phones, each keeping its
 *     place, so a rollout only ever adds people).
 *   - WHERE: `home`, `mode`.
 *   - WHAT IT SAYS: every word.
 */

/** A banner value's shape: the notification policy's shapes, plus dates and short text. */
type BannerSpec = Spec
    /** YYYY-MM-DD, a London day. `allowNone`: "-" for none. */
    | { kind: 'date'; allowNone?: boolean }
    /** Words on screen, at most [max] characters, never an en or em dash. */
    | { kind: 'words'; max: number }
    /** An app version ("2.1.0"), or "-" for any build that is offered National Rail. */
    | { kind: 'version' }
    /** A split of phones between looks: "name:weight,..." adding up to 100, or "-" for none. */
    | { kind: 'split'; values: string[] }
    /** One of [values], or "-" for none. */
    | { kind: 'enum_or_none'; values: string[] };

export interface BannerKey {
    key: string;
    /** Environment override, e.g. RAIL_BANNER_UNTIL. */
    env: string;
    /** The default. */
    value: string;
    spec: BannerSpec;
    about: string;
}

const key = (k: string, value: string, spec: BannerSpec, about: string): BannerKey => ({
    key: k, value, spec, about,
    // rail.banner.snooze_days -> RAIL_BANNER_SNOOZE_DAYS
    env: k.replace(/[.]/g, '_').toUpperCase(),
});
const int = (min: number, max: number): BannerSpec => ({ kind: 'int', min, max });
const words = (max: number): BannerSpec => ({ kind: 'words', max });

export const RAIL_BANNER_DEFAULTS = {
    until: '2027-04-01',
    snoozeDays: 14,
} as const;

/** The five quiet looks (owner, 2026-12-26: the final set). */
const LOOKS = ['tucked', 'row', 'nearby', 'caption', 'capsule'];

export const RAIL_BANNER_KEYS: BannerKey[] = [
    // ── When ─────────────────────────────────────────────────────────────────
    key('rail.banner.from', '-', { kind: 'date', allowNone: true }, 'The first day it shows (London). "-" for no start date.'),
    key('rail.banner.until', RAIL_BANNER_DEFAULTS.until, { kind: 'date' }, 'The first day it no longer shows (London).'),
    // ── How long ─────────────────────────────────────────────────────────────
    key('rail.banner.snooze_days', String(RAIL_BANNER_DEFAULTS.snoozeDays), int(0, 365), 'Days the home banner stays away after "Hide for now". 0: it comes back on the next visit.'),
    key('rail.banner.max_days', '0', int(0, 365), 'Days a phone sees it, counted from the first time it did. 0: every day until the end date.'),
    // ── For whom ─────────────────────────────────────────────────────────────
    key('rail.banner.audience', 'everyone', { kind: 'enum', values: ['everyone', 'no_rail_station'] }, 'everyone, or only people with no train station saved yet.'),
    key('rail.banner.percent', '100', int(0, 100), 'Share of phones that see it. Each phone keeps its place, so raising it only adds people.'),
    key('rail.banner.max_closes', '0', int(0, 50), 'After this many "Hide for now" on home it stays hidden; the last close says "Don\'t show again". 0: no limit.'),
    key('rail.banner.campaign', '1', words(20), 'Which showing this is. A new value shows it afresh on every phone (hidden, closes and first seen all start again); each phone keeps its place in "percent".'),
    // ── Where ────────────────────────────────────────────────────────────────
    key('rail.banner.home', 'true', { kind: 'bool' }, 'Above the boards on the home screen.'),
    key('rail.banner.mode', 'true', { kind: 'bool' }, 'On the "How are you travelling?" step: National Rail as the first tile, full width, with "New".'),
    // Owner, 2026-12-26: once it is no longer new, National Rail is one more mode,
    // first in the grid, left of Bus. Read by this backend (the order of /modes),
    // so it works for every build offered the mode.
    key('rail.mode.first', 'true', { kind: 'bool' }, 'National Rail is the first mode on the "How are you travelling?" step, before Bus, as an ordinary tile once its full-width "New" tile ends (rail.banner.until, rail.banner.mode). false: in the list\'s own order.'),
    // ── Which builds (UX review, round 2) ───────────────────────────────────
    key('rail.banner.min_version_android', '-', { kind: 'version' }, 'Lowest Android build that shows it, on top of the National Rail floor. "-": every build offered National Rail. For keeping a new design off builds that drew the old one.'),
    key('rail.banner.min_version_ios', '-', { kind: 'version' }, 'Lowest iPhone build that shows it, on top of the National Rail floor. "-": every build offered National Rail.'),
    // ── How it looks on home (owner, 2026-12-26: "more subtle") ─────────────
    // Owner, 2026-12-26: the five quiet, Apple-like looks are the final set. Builds
    // from before then knew note, ticket and slot, and show their quiet card for
    // any of these.
    key('rail.banner.look', 'tucked', { kind: 'enum', values: LOOKS }, 'tucked: a slim National Rail card behind the first station, opened with a tap. row: one Settings-style row with an icon and a chevron. nearby: up to four train stations near the phone, one tap starts that station (only where location is already allowed). caption: one line under the Stationly name. capsule: one small centred pill.'),
    // ── What it says (owner, 2026-12-21: a headline, one sentence, one action) ──
    key('rail.banner.title', 'National Rail', words(30), 'Home: the name (note).'),
    key('rail.banner.tag', 'New', words(16), 'The small word beside the name, on home and the mode step.'),
    key('rail.banner.sign', 'Live departures at every station', words(32), 'Home: the line under the name (note, ticket).'),
    key('rail.banner.sign_short', 'Live trains, every station', words(30), 'Home: that line where the long one does not fit (narrow phones, large text).'),
    key('rail.banner.cta', 'Add a train station', words(30), 'Home: the action (ticket, slot).'),
    key('rail.banner.cta_more', 'Add another train station', words(30), 'Home: the action for someone with a train station saved already (ticket, slot).'),
    key('rail.banner.cta_short', 'Add', words(12), 'Home: the action in a word, on the small button (note).'),
    key('rail.banner.slot_body', 'National Rail is new on Stationly', words(40), 'Home: the line under the action (slot).'),
    key('rail.banner.close', 'Hide for now', words(30), 'Home: what the close button is called (screen readers).'),
    key('rail.banner.close_last', "Don't show again", words(30), 'Home: the close\'s name when it is the last allowed (see max_closes).'),
    key('rail.banner.mode_body', 'Live departures at every station in Great Britain.', words(90), 'Mode step: the line under National Rail\'s name.'),
    // ── The five looks: who gets which, and later (product and UX review, 2026-12-26) ──
    key('rail.banner.looks', '-', { kind: 'split', values: LOOKS }, 'A split of phones between looks, to compare them during the rollout, such as row:34,nearby:33,capsule:33 (adding up to 100). Each phone keeps its place. "-": every phone gets rail.banner.look.'),
    key('rail.banner.look_later', 'caption', { kind: 'enum_or_none', values: LOOKS }, 'The quieter look a phone moves to once it has seen the banner for look_later_days, or after its first "Hide for now". "-": none.'),
    key('rail.banner.look_later_days', '7', int(0, 365), 'Days from a phone\'s first sight of the banner to look_later. 0: only after a close.'),
    key('rail.banner.fallback', 'row', { kind: 'enum', values: ['row', 'capsule', 'caption'] }, 'The look for a phone that cannot draw the one it is due: tucked in the carousel layout, nearby without location already allowed or with fewer than two stations, caption or capsule with very large text.'),
    // ── The five looks' own words (2026-12-26) ──────────────────────────────
    key('rail.banner.card_body', 'Live trains from every station in Great Britain.', words(90), 'Home: the line on the tucked card once it is opened.'),
    key('rail.banner.caption', 'National Rail is here', words(30), 'Home: the caption\'s and the capsule\'s words.'),
    key('rail.banner.caption_short', 'National Rail', words(20), 'Home: those words where they do not fit (narrow phones, large text).'),
    key('rail.banner.nearby_title', 'National Rail near you', words(30), 'Home: the heading over the nearby stations.'),
    key('rail.banner.hide_short', 'Hide', words(12), 'Home: the nearby stations\' text button that hides them, and the row\'s swipe action.'),
    key('rail.banner.search', 'Search', words(16), 'Home: the last nearby token, which opens the station list.'),
    key('rail.banner.search_spoken', 'Search train stations', words(40), 'Home: what a screen reader says for that token.'),
    key('rail.banner.token_spoken', 'Add {station}, {distance} away', words(60), 'Home: what a screen reader says for a nearby station. {station} and {distance} are filled in.'),
    key('rail.banner.open_spoken', 'Show more', words(30), 'Home: the tucked card\'s tap, for a screen reader.'),
    key('rail.banner.tuck_spoken', 'Show less', words(30), 'Home: the open card\'s tap on its heading, for a screen reader.'),
    // ── About the phone's own stations (owner, 2026-12-26) ──────────────────
    key('rail.banner.personal', 'twin,nearby', { kind: 'enum', values: ['twin,nearby', 'nearby,twin', 'twin', 'nearby', '-'] },
        'What the banner may say about the phone\'s own stations, first that applies wins. twin: "National Rail at Paddington", in any look, when a saved Tube, DLR, tram, Overground or Elizabeth line board is at a National Rail station; its action opens that station\'s setup. nearby: the nearby look instead of the one due, where location is already allowed and the phone knows where it is (never after it has moved to look_later). "-": neither, every phone sees the look it is due.'),
    key('rail.banner.twin_title', 'National Rail at {station}', words(40), 'Home: the banner\'s heading (and the caption\'s and capsule\'s words) for twin. {station} is the saved board\'s station.'),
    key('rail.banner.twin_body', 'Live trains from {rail}, next to your other boards.', words(90), 'Home: the open tucked card\'s line for twin. {rail} is the National Rail station.'),
    key('rail.banner.twin_cta', 'Add these trains', words(50), 'Home: the action for twin, which opens that station\'s setup. {rail} is the National Rail station.'),
];

/**
 * Whether this caller's build is at least the banner's own floor for its
 * platform ("-": no floor). Only versions: which platforms are offered National
 * Rail at all is `railModeAllowed`'s to say.
 */
export function buildShows(clientHeader: string | undefined, values: Record<string, string>): boolean {
    const client = parseClientIdentity(clientHeader);
    if (client.platform !== 'ios' && client.platform !== 'android') return true;
    const min = (values[`rail.banner.min_version_${client.platform}`] ?? '-').trim();
    if (!min || min === '-') return true;
    return !!client.version && compareVersions(client.version, min) >= 0;
}

/** The first day the banner is no longer shown, as London midnight in ms. */
export function bannerEndsMs(until: string): number | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until.trim());
    if (!m) return null;
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    // Not a real day (2027-02-30): Date would roll it into March.
    if (new Date(ms).getUTCDate() !== Number(m[3])) return null;
    // London is UTC+0 in winter and +1 in summer; the end date is in spring, so
    // take the earlier of the two midnights. An hour early is fine; late is not.
    return ms - 60 * 60 * 1000;
}

/** Why [value] is not acceptable for banner [k], or null when it is. */
export function bannerValueError(k: string, value: unknown): string | null {
    if (typeof value !== 'string') return 'must be a string';
    const v = value.trim();
    if (!v) return 'must not be blank (send null to remove an override)';
    const spec = RAIL_BANNER_KEYS.find(x => x.key === k)?.spec;
    if (!spec) return 'unknown key';
    switch (spec.kind) {
        case 'date':
            if (v === '-') return spec.allowNone ? null : 'needs a date';
            return bannerEndsMs(v) !== null ? null : `must be a date, YYYY-MM-DD${spec.allowNone ? ', or "-" for none' : ''}`;
        case 'words':
            if (/[–—]/.test(v)) return 'no en or em dashes';
            return v.length <= spec.max ? null : `must be at most ${spec.max} characters`;
        case 'version':
            return v === '-' || /^\d+(\.\d+){0,3}$/.test(v) ? null : 'must be a version such as 2.1.0, or "-" for none';
        case 'split': {
            if (v === '-') return null;
            const parts = v.split(',').map(p => p.split(':').map(x => x.trim()));
            if (parts.some(p => p.length !== 2 || !spec.values.includes(p[0]) || !/^\d{1,3}$/.test(p[1]))) {
                return `must be look:weight pairs (${spec.values.join(', ')}), such as row:50,capsule:50, or "-" for none`;
            }
            if (new Set(parts.map(p => p[0])).size !== parts.length) return 'each look at most once';
            const sum = parts.reduce((n, p) => n + Number(p[1]), 0);
            return sum === 100 ? null : `the weights must add up to 100 (they add up to ${sum})`;
        }
        case 'enum_or_none':
            return v === '-' || spec.values.includes(v) ? null : `must be one of ${spec.values.join(', ')}, or "-" for none`;
        default:
            return specValueError(spec, v);
    }
}

export type BannerSource = 'live' | 'env' | 'default';
export interface BannerEdit { set: Record<string, string | null>; by: string; reason: string }

const DOC = () => db.collection('app_config').doc('rail_banner');

export class RailBannerService {
    private static live: Record<string, string> = {};
    private static warned = new Set<string>();

    /** Follow live values. One document, one read per change per worker. */
    static start(): void {
        DOC().onSnapshot(
            doc => this.adoptLive(doc.data()?.values),
            // Keep serving what we have; an errored listener is dead, so follow again.
            err => {
                console.error('RAIL_BANNER: live values unavailable, keeping the last known', err?.message);
                setTimeout(() => this.start(), 30_000).unref();
            },
        );
    }

    /** Adopt stored values, dropping anything that no longer validates. */
    static adoptLive(values: unknown): void {
        const next: Record<string, string> = {};
        for (const [k, value] of Object.entries((values ?? {}) as Record<string, unknown>)) {
            const error = bannerValueError(k, value);
            if (error) console.warn(`RAIL_BANNER: ignoring stored ${k}: ${error}`);
            else next[k] = String(value).trim();
        }
        this.live = next;
        console.log(`RAIL_BANNER: ${Object.keys(next).length} live value(s)`);
    }

    /** What is in force, and why. */
    static effective(env: NodeJS.ProcessEnv = process.env): Record<string, { value: string; source: BannerSource }> {
        const out: Record<string, { value: string; source: BannerSource }> = {};
        for (const p of RAIL_BANNER_KEYS) {
            const fromEnv = (env[p.env] ?? '').trim();
            const envError = fromEnv ? bannerValueError(p.key, fromEnv) : null;
            if (envError && !this.warned.has(p.env)) {
                this.warned.add(p.env);
                console.error(`RAIL_BANNER: ignoring ${p.env}: ${envError}`);
            }
            if (p.key in this.live) out[p.key] = { value: this.live[p.key], source: 'live' };
            else if (fromEnv && !envError) out[p.key] = { value: fromEnv, source: 'env' };
            else out[p.key] = { value: p.value, source: 'default' };
        }
        return out;
    }

    /** Every `rail.banner.*` key for one caller's home-config. */
    static homeConfigKeys(
        clientHeader: string | undefined,
        env: NodeJS.ProcessEnv = process.env,
        nowMs: number = Date.now(),
        allowed: (h: string | undefined) => boolean = railModeAllowed,
        flagOn: (h: string | undefined) => boolean = bannerFlagOn,
    ): Record<string, string> {
        const values = Object.fromEntries(Object.entries(this.effective(env)).map(([k, v]) => [k, v.value]));
        const ends = bannerEndsMs(values['rail.banner.until'])!;
        const off = (env.RAIL_BANNER_OFF ?? '').trim().toLowerCase() === 'true';
        // Not the start date: a config fetched the day before must still start
        // on time, so the app holds it back until `from` itself.
        const show = !off && nowMs < ends && flagOn(clientHeader) && allowed(clientHeader) && buildShows(clientHeader, values);
        return { ...values, 'rail.banner.show': show ? 'true' : 'false' };
    }

    /** Every problem with an edit, so all of them can be fixed in one go. */
    static editErrors(edit: BannerEdit): string[] {
        const entries = Object.entries(edit?.set ?? {});
        if (entries.length === 0) return ['set: nothing to change'];
        const errors = entries.flatMap(([k, value]) => {
            const known = RAIL_BANNER_KEYS.some(x => x.key === k);
            const error = value === null ? (known ? null : 'unknown key') : bannerValueError(k, value);
            return error ? [`${k}: ${error}`] : [];
        });
        // Dates that cross would hide it for good: refuse rather than guess.
        const merged = { ...Object.fromEntries(Object.entries(this.effective()).map(([k, v]) => [k, v.value])) };
        for (const [k, value] of entries) {
            if (value === null) merged[k] = RAIL_BANNER_KEYS.find(x => x.key === k)?.value ?? merged[k];
            else merged[k] = String(value).trim();
        }
        const from = merged['rail.banner.from'], until = merged['rail.banner.until'];
        if (from && from !== '-' && bannerEndsMs(from) !== null && bannerEndsMs(until) !== null && from >= until) {
            errors.push('rail.banner.from: must be before rail.banner.until');
        }
        if (!edit.reason?.trim()) errors.push('reason: required, it is the audit trail');
        return errors;
    }

    /** Store an edit. null removes a live value. All or nothing. */
    static async applyEdit(edit: BannerEdit): Promise<void> {
        const errors = this.editErrors(edit);
        if (errors.length) throw new Error(errors.join('; '));
        await db.runTransaction(async tx => {
            const values = { ...((await tx.get(DOC())).data()?.values ?? {}) } as Record<string, string>;
            for (const [k, value] of Object.entries(edit.set)) {
                if (value === null) delete values[k]; else values[k] = value.trim();
            }
            const record = { by: edit.by, reason: edit.reason.trim().slice(0, 200), at: Date.now(), set: edit.set };
            tx.set(DOC(), { values, last: record });
            tx.set(DOC().collection('history').doc(), record);
        });
    }

    /** For the admin page: every value, where it came from, and what it accepts. */
    static describe(env: NodeJS.ProcessEnv = process.env) {
        const effective = this.effective(env);
        return RAIL_BANNER_KEYS.map(p => ({
            key: p.key, ...effective[p.key], default: p.value, env: p.env, spec: p.spec, about: p.about,
        }));
    }
}

/**
 * The modes in the order the "How are you travelling?" step shows them:
 * National Rail first when `rail.mode.first` is on (owner, 2026-12-26), every
 * other mode where it was. A list without National Rail (a build not offered
 * it) is returned as it came.
 */
export function orderModes<T extends { modeName?: string }>(modes: T[], first: boolean = railModeFirst()): T[] {
    if (!first) return modes;
    const rail = modes.filter(m => isRailModeName(m.modeName));
    if (rail.length === 0) return modes;
    return [...rail, ...modes.filter(m => !isRailModeName(m.modeName))];
}

export function railModeFirst(env: NodeJS.ProcessEnv = process.env): boolean {
    return (RailBannerService.effective(env)['rail.mode.first']?.value ?? 'true').trim().toLowerCase() === 'true';
}

const isRailModeName = (name?: string) => {
    const n = (name ?? '').toLowerCase();
    return n === 'national-rail' || n === 'national_rail';
};
