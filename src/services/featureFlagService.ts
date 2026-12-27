import { createHash } from 'crypto';
import { db } from '../config/firebase';

/**
 * Feature flags: whether a feature is on, and where.
 *
 * Every new feature gets a flag here, DEFAULT OFF, and is turned on (or off
 * again, in seconds) from `PUT /admin/flags`. See docs/FEATURE_FLAGS.md.
 *
 * ## Where a value comes from, first match wins, per target
 *   1. LIVE: Firestore `app_config/feature_flags`, followed by every worker.
 *      No deploy, no restart.
 *   2. ENVIRONMENT (`FLAG_STATION_STATUS_SHOW=true`), for pinning one box.
 *   3. The DEFAULT below.
 *
 * ## It fails closed
 * Anything unreadable, unknown or not exactly true is OFF. Losing Firestore
 * keeps the last known values; a worker that never reached it uses 2 and 3.
 *
 * ## Targets
 * `server` is a flag this backend reads. `android` / `ios` are read by that
 * app, as `flag.<key>` = "true"/"false" in its home-config. A flag lists only
 * the targets that HAVE the feature, so it cannot be turned on anywhere else.
 *
 * ## Some people first (owner, 2026-12-25)
 * A flag can also list Firebase account ids (`users` in the same document):
 * for them its app targets are on wherever the build can show it, while it
 * stays off for everyone else. A feature is tried on chosen accounts in
 * production, then turned on for everyone with the same flag. It only ever
 * adds: it cannot turn on a server target (the work the server does for
 * everyone, such as the Syncer asking National Rail), and a flag that is also
 * a server flag stays off for listed people while its server target is off.
 * The apps prove who they are with their sign-in token (`optionalUid`).
 *
 * ## A share of accounts (owner, 2026-12-25)
 * `percent` in the same document turns an app flag on for that share of
 * accounts (1 to 100), so a feature reaches people in steps (10, then 50,
 * then everyone) while its cost is watched. Like `users`, it only adds, never
 * turns on a server target, and waits for a server-and-app flag's server side.
 * Each account has one place, 0 to 99, from its id ([FeatureFlagService.bucket]),
 * the same for every flag, so rollouts nest: whoever has a flag at 10% keeps it
 * at 50%, and two flags at the same share reach the same people (the National
 * Rail switch and its mode tile must agree). The app needs nothing new: it
 * reads `flag.<key>` worked out for its account, as with `users`.
 */

export type FlagTarget = 'server' | 'android' | 'ios';

export interface FeatureFlag {
    key: string;
    about: string;
    targets: FlagTarget[];
    /** Where the default is on. Empty for a new feature; filled in when it has proved itself. */
    defaultOn?: FlagTarget[];
}

export const FEATURE_FLAGS: FeatureFlag[] = [
    {
        key: 'stationStatus.show',
        about: 'The app shows station closures on its boards. It receives them either way.',
        // iOS from 1.2 (I12-13): board, screensaver and widget, with closures
        // streamed over the live socket since iOS has no FCM topic. 1.1 has no
        // code that reads it. Default off on both.
        targets: ['android', 'ios'],
    },
    {
        key: 'dream.designer',
        about: 'The screensaver designer: more layouts, several stations at once, dimming at night. Off: the two classic layouts.',
        // iOS from 1.2 (owner, 2026-12-08). iOS 1.1 has no designer code and
        // ignores the key. Off on both until turned on.
        targets: ['android', 'ios'],
    },
    {
        key: 'nationalRail.enabled',
        about: 'The master switch for National Rail. Off: no live train times anywhere (the Syncer stops asking National Rail, this backend serves no rail boards, the website shows station facts only), the mode tile is hidden, and the apps show saved rail stations as paused. Saved stations are kept.',
        // docs/national-rail/OPERATIONS.md. nationalRail.mode and
        // nationalRail.web each need this on as well. The Syncer reads the
        // server value from the same document.
        targets: ['server', 'android', 'ios'],
    },
    {
        key: 'nationalRail.mode',
        about: 'Offer the National Rail mode tile. Also needs the build to be at least NATIONAL_RAIL_MIN_VERSION (nationalRailGate.ts).',
        // docs/national-rail/CONTRACT.md §6. Off until rail-aware builds ship.
        targets: ['android', 'ios'],
    },
    {
        key: 'nationalRail.banner',
        about: 'The "New on Stationly: National Rail" banner at the top of the home screen and the mode step, until the end date (RAIL_BANNER_UNTIL, 1 April 2027). Also needs the mode tile to be offered to that build.',
        // RailBannerService. Owner, 2026-12-21: every part of National Rail
        // behind a flag. Off until turned on.
        targets: ['android', 'ios'],
    },
    {
        key: 'nationalRail.walkTime',
        about: 'Station settings\' "Time to get here" for a National Rail station: trains you could not catch come off the board, the widget and the screensaver. Off: the setting is hidden and no train is left off for it; a time someone saved is kept for when it is back on.',
        // Owner, 2026-12-22: behind a flag. Read by the apps only. Off until turned on.
        targets: ['android', 'ios'],
    },
    {
        key: 'widget.nudge',
        about: 'iPhone widgets are told when departures at their stations change, as Android widgets are by FCM, and fetch for themselves: at most once every 10 minutes a phone, never between 01:00 and 05:00. Off: they refresh on their own schedule and when tapped.',
        // Owner, 2026-12-23. WidgetNudgeService. Read by this backend only;
        // the widget needs nothing new. Off until turned on.
        targets: ['server'],
    },
    {
        key: 'nationalRail.learn',
        about: 'The learning round: every National Rail station\'s board is looked at in turn, within RAIL_LEARN_CALLS_PER_HOUR (default 600), so the stations its trains go to and the operators that run there are known for every station, not only those people watch. Off: only watched and opened stations are learned.',
        // Owner, 2026-12-24. RailLearnRound. Read by this backend only. Off until turned on.
        targets: ['server'],
    },
    {
        key: 'nationalRail.web',
        about: 'Live train times on the website\'s station pages (/api/v1/web/rail/:crs). Off: those pages show their station facts only.',
        // docs/national-rail/PROJECT_PLAN.md Phase 6. Read by this backend only.
        targets: ['server'],
    },
];

export type FlagSource = 'live' | 'env' | 'default';
type Values = Record<string, Partial<Record<FlagTarget, boolean>>>;
/** Per flag, the accounts it is on for before everyone. */
type Users = Record<string, string[]>;
/** Per flag, the share of accounts (1 to 100) it is on for before everyone. */
type Percents = Record<string, number>;
export interface FlagEdit {
    /** `true`/`false` sets every target, an object sets some, null removes the override. */
    set?: Record<string, boolean | null | Partial<Record<FlagTarget, boolean | null>>>;
    /** Accounts to add to or take off a flag's list. */
    users?: Record<string, { add?: string[]; remove?: string[] }>;
    /** The share of accounts (0 to 100) an app flag is on for; 0 or null removes it. */
    percent?: Record<string, number | null>;
    by: string;
    reason: string;
}

/** A Firebase account id. */
const UID = /^[A-Za-z0-9_-]{1,128}$/;
/** Accounts a flag may list: plenty for testers, and the one document stays small. */
export const MAX_FLAG_USERS = 500;

/** An edit that only the stored values show is wrong (too many accounts): the caller's mistake, a 400. */
export class FlagEditError extends Error {}
/** The targets a list of accounts applies to: the apps', never the server's. */
const appTargets = (f: FeatureFlag) => f.targets.filter(t => t !== 'server');

const DOC = () => db.collection('app_config').doc('feature_flags');
const find = (key: string) => FEATURE_FLAGS.find(f => f.key === key);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A share of accounts: a whole number from 0 to 100. */
const isShare = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100;

/** stationStatus.show -> FLAG_STATION_STATUS_SHOW */
export const flagEnv = (key: string): string =>
    'FLAG_' + key.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[.-]/g, '_').toUpperCase();

export class FeatureFlagService {
    private static live: Values = {};
    private static users: Users = {};
    private static percents: Percents = {};
    private static heard = false;

    /**
     * Whether the live values have been read at least once since start. Before
     * that a flag reads its env value or OFF, which for `nationalRail.enabled`
     * is not yet an answer worth giving the Syncer (internalRoutes).
     */
    static liveHeard(): boolean { return this.heard; }

    /** For the tests. */
    static setLiveHeard(heard: boolean): void { this.heard = heard; }

    /** Follow live values. One document: one read per change per worker. */
    static start(): void {
        DOC().onSnapshot(
            doc => { this.adoptLive(doc.data()?.values); this.adoptUsers(doc.data()?.users); this.adoptPercent(doc.data()?.percent); this.heard = true; },
            // An errored listener is dead. Keep what we have, and follow again.
            err => {
                console.error('FLAGS: live values unavailable, keeping the last known', err?.message);
                setTimeout(() => this.start(), 30_000).unref();
            },
        );
    }

    /** Adopt stored values, dropping what no flag declares. */
    static adoptLive(values: unknown): void {
        const next: Values = {};
        for (const [key, stored] of Object.entries(isObject(values) ? values : {})) {
            const flag = find(key);
            if (!flag || !isObject(stored)) { console.warn(`FLAGS: ignoring stored ${key}`); continue; }
            for (const target of flag.targets) {
                if (typeof stored[target] === 'boolean') (next[key] ??= {})[target] = stored[target] as boolean;
            }
        }
        this.live = next;
    }

    /** Adopt stored account lists: known app flags only, valid ids only, at most [MAX_FLAG_USERS] each. */
    static adoptUsers(raw: unknown): void {
        const next: Users = {};
        for (const [key, list] of Object.entries(isObject(raw) ? raw : {})) {
            const flag = find(key);
            if (!flag || appTargets(flag).length === 0 || !Array.isArray(list)) { console.warn(`FLAGS: ignoring stored users for ${key}`); continue; }
            const uids = [...new Set(list.filter((u): u is string => typeof u === 'string' && UID.test(u)))].slice(0, MAX_FLAG_USERS);
            if (uids.length > 0) next[key] = uids;
        }
        this.users = next;
    }

    /** Adopt stored shares: known app flags only, whole numbers 1 to 100. */
    static adoptPercent(raw: unknown): void {
        const next: Percents = {};
        for (const [key, value] of Object.entries(isObject(raw) ? raw : {})) {
            const flag = find(key);
            if (!flag || appTargets(flag).length === 0 || !isShare(value) || value === 0) { console.warn(`FLAGS: ignoring stored percent for ${key}`); continue; }
            next[key] = value;
        }
        this.percents = next;
    }

    /** Whether [uid] is on [key]'s list. */
    static listed(key: string, uid: string | undefined): boolean {
        return !!uid && (this.users[key]?.includes(uid) ?? false);
    }

    /**
     * An account's place, 0 to 99: the same for every flag and every server,
     * so rollouts nest and a phone does not flicker between workers.
     */
    static bucket(uid: string): number {
        return createHash('sha256').update(uid).digest().readUInt32BE(0) % 100;
    }

    /** Whether [uid] is within [key]'s share of accounts. */
    static inShare(key: string, uid: string | undefined): boolean {
        const share = this.percents[key] ?? 0;
        return !!uid && share > 0 && this.bucket(uid) < share;
    }

    private static setting(flag: FeatureFlag, target: FlagTarget, env: NodeJS.ProcessEnv): { on: boolean; source: FlagSource } {
        const live = this.live[flag.key]?.[target];
        if (live !== undefined) return { on: live, source: 'live' };
        const fromEnv = (env[flagEnv(flag.key)] ?? '').trim().toLowerCase();
        if (fromEnv === 'true' || fromEnv === 'false') return { on: fromEnv === 'true', source: 'env' };
        return { on: flag.defaultOn?.includes(target) ?? false, source: 'default' };
    }

    /**
     * Whether a feature is on, for everyone or, given the caller's [uid], for
     * them. An unknown key or target is off; a list never turns on a server target.
     */
    static isOn(key: string, target: FlagTarget = 'server', env: NodeJS.ProcessEnv = process.env, uid?: string): boolean {
        const flag = find(key);
        if (!flag || !flag.targets.includes(target)) return false;
        if (this.setting(flag, target, env).on) return true;
        return target !== 'server' && (this.listed(key, uid) || this.inShare(key, uid));
    }

    /**
     * The `flag.*` keys for one app's home-config. A platform we do not know gets every flag off.
     *
     * A flag for the server AND the apps (a feature the server provides and the
     * apps draw) is on for an app only while it is on for the server too: turning
     * just the server off must not leave phones asking for what it no longer serves.
     */
    static homeConfigKeys(platform: string | undefined, env: NodeJS.ProcessEnv = process.env, uid?: string): Record<string, string> {
        const target = (platform ?? '').trim().toLowerCase() as FlagTarget;
        const out: Record<string, string> = {};
        const forThem: string[] = [];
        const serverOff: string[] = [];
        for (const f of FEATURE_FLAGS.filter(f => appTargets(f).length > 0)) {
            const serverOn = !f.targets.includes('server') || this.isOn(f.key, 'server', env);
            const everyone = target !== 'server' && serverOn && this.isOn(f.key, target, env);
            const on = everyone || (target !== 'server' && serverOn && this.isOn(f.key, target, env, uid));
            out[`flag.${f.key}`] = String(on);
            if (on && !everyone) forThem.push(f.key);
            if (!serverOn) serverOff.push(f.key);
        }
        // Off for every account because the server's side is: an app keeping
        // its own account's flags through an answer for nobody (FeatureFlags.kt,
        // the carry) drops these, so the kill switch reaches it at once too
        // (code review, 2026-12-25). Sent with or without an account: an
        // answer for nobody is exactly when it is needed.
        out['flag._off'] = serverOff.join(',');
        // Who these were worked out for, and which are on only because of
        // them, so an app can tell an answer for nobody (its token did not
        // arrive) from one for its own account. `flag._` keys are never flags.
        if (uid) {
            out['flag._for'] = uid;
            out['flag._user'] = forThem.join(',');
        }
        return out;
    }

    /** Every flag, whether it is on, and what says so. */
    static describe(env: NodeJS.ProcessEnv = process.env) {
        return FEATURE_FLAGS.map(f => ({
            key: f.key, about: f.about, env: flagEnv(f.key),
            targets: Object.fromEntries(f.targets.map(t => [t, this.setting(f, t, env)])),
            /** Accounts it is on for before everyone (its app targets only). */
            users: [...(this.users[f.key] ?? [])],
            /** The share of accounts it is on for before everyone, 0 to 100 (its app targets only). */
            percent: this.percents[f.key] ?? 0,
            /** Whether a list or a share can apply: it has an app target. */
            forSome: appTargets(f).length > 0,
        }));
    }

    /** Every problem with an edit, so all of them can be fixed in one go. */
    static editErrors(edit: FlagEdit): string[] {
        const sets = isObject(edit?.set) ? Object.keys(edit.set!).length : 0;
        const lists = isObject(edit?.users) ? Object.keys(edit.users!).length : 0;
        const shares = isObject(edit?.percent) ? Object.keys(edit.percent!).length : 0;
        if ((edit?.set !== undefined && !isObject(edit.set)) || (edit?.users !== undefined && !isObject(edit.users))
            || (edit?.percent !== undefined && !isObject(edit.percent))) {
            return ['set, users and percent: each an object of flags'];
        }
        if (sets + lists + shares === 0) return ['set, users or percent: nothing to change'];
        const errors: string[] = [];
        for (const [key, share] of Object.entries(edit.percent ?? {})) {
            const flag = find(key);
            if (!flag) { errors.push(`${key}: unknown flag`); continue; }
            if (appTargets(flag).length === 0) { errors.push(`${key}: a server flag, it cannot be on for some people only`); continue; }
            if (share !== null && !isShare(share)) errors.push(`${key}.percent: a whole number from 0 to 100, or null`);
        }
        for (const [key, change] of Object.entries(edit.users ?? {})) {
            const flag = find(key);
            if (!flag) { errors.push(`${key}: unknown flag`); continue; }
            if (appTargets(flag).length === 0) { errors.push(`${key}: a server flag, it cannot be on for some people only`); continue; }
            if (!isObject(change) || (change.add === undefined && change.remove === undefined)) { errors.push(`${key}: users needs add or remove`); continue; }
            for (const part of ['add', 'remove'] as const) {
                const list = change[part];
                if (list === undefined) continue;
                if (!Array.isArray(list) || list.length === 0) { errors.push(`${key}.${part}: a list of account ids`); continue; }
                const bad = list.filter(u => typeof u !== 'string' || !UID.test(u));
                if (bad.length) errors.push(`${key}.${part}: not account ids: ${bad.slice(0, 3).map(String).join(', ')}`);
                if (part === 'add' && new Set(list).size > MAX_FLAG_USERS) errors.push(`${key}.add: at most ${MAX_FLAG_USERS} accounts; turn it on for everyone instead`);
            }
        }
        for (const [key, change] of Object.entries(edit.set ?? {})) {
            const flag = find(key);
            if (!flag) { errors.push(`${key}: unknown flag`); continue; }
            if (change === null || typeof change === 'boolean') continue;
            if (!isObject(change) || Object.keys(change).length === 0) { errors.push(`${key}: must be true, false, null or an object of targets`); continue; }
            for (const [target, v] of Object.entries(change)) {
                if (!flag.targets.includes(target as FlagTarget)) errors.push(`${key}: no target ${target} (has ${flag.targets.join(', ')})`);
                else if (v !== null && typeof v !== 'boolean') errors.push(`${key}.${target}: must be true, false or null`);
            }
        }
        if (typeof edit.reason !== 'string' || !edit.reason.trim()) errors.push('reason: required, it is the audit trail');
        return errors;
    }

    /** Stored values with an edit applied. */
    static merged(values: unknown, set: NonNullable<FlagEdit['set']>): Values {
        const next: Values = JSON.parse(JSON.stringify(isObject(values) ? values : {}));
        for (const [key, change] of Object.entries(set)) {
            if (change === null) { delete next[key]; continue; }
            const targets = find(key)?.targets ?? [];
            const parts = typeof change === 'boolean' ? Object.fromEntries(targets.map(t => [t, change])) : change;
            const own = isObject(next[key]) ? next[key] : {};
            for (const [t, v] of Object.entries(parts)) {
                if (v === null) delete own[t as FlagTarget]; else own[t as FlagTarget] = v as boolean;
            }
            if (Object.keys(own).length) next[key] = own; else delete next[key];
        }
        return next;
    }

    /** Stored account lists with an edit applied. Throws past [MAX_FLAG_USERS]. */
    static mergedUsers(stored: unknown, edit: NonNullable<FlagEdit['users']>): Users {
        const next: Users = {};
        for (const [key, list] of Object.entries(isObject(stored) ? stored : {})) {
            if (Array.isArray(list)) next[key] = list.filter((u): u is string => typeof u === 'string');
        }
        for (const [key, change] of Object.entries(edit)) {
            const set = new Set(next[key] ?? []);
            for (const u of change.add ?? []) set.add(u);
            for (const u of change.remove ?? []) set.delete(u);
            if (set.size > MAX_FLAG_USERS) throw new FlagEditError(`${key}: at most ${MAX_FLAG_USERS} accounts; turn it on for everyone instead`);
            if (set.size > 0) next[key] = [...set]; else delete next[key];
        }
        return next;
    }

    /** Stored shares with an edit applied: 0 or null takes a flag's share away. */
    static mergedPercent(stored: unknown, edit: NonNullable<FlagEdit['percent']>): Percents {
        const next: Percents = {};
        for (const [key, value] of Object.entries(isObject(stored) ? stored : {})) {
            if (isShare(value) && value > 0) next[key] = value;
        }
        for (const [key, share] of Object.entries(edit)) {
            if (share === null || share === 0) delete next[key]; else next[key] = share;
        }
        return next;
    }

    /** Store an edit. All or nothing, with who, when and why. */
    static async applyEdit(edit: FlagEdit): Promise<void> {
        const errors = this.editErrors(edit);
        if (errors.length) throw new Error(errors.join('; '));
        await db.runTransaction(async tx => {
            const data = (await tx.get(DOC())).data();
            const values = this.merged(data?.values, edit.set ?? {});
            const users = this.mergedUsers(data?.users, edit.users ?? {});
            const percent = this.mergedPercent(data?.percent, edit.percent ?? {});
            const record: Record<string, unknown> = { by: edit.by, reason: edit.reason.trim().slice(0, 200), at: Date.now(), set: edit.set ?? {} };
            if (edit.users) record.users = edit.users;
            if (edit.percent) record.percent = edit.percent;
            tx.set(DOC(), { values, users, percent, last: record });
            tx.set(DOC().collection('history').doc(), record);
        });
    }
}
