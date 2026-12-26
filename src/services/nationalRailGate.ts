import { compareVersions, parseClientIdentity } from './appReleaseService';
import { FeatureFlagService, FlagTarget } from './featureFlagService';
import { NATIONAL_RAIL_ENABLED_FLAG } from './nationalRail/railSwitch';
import { isRailMode } from '../models/railStation';

/**
 * Lowest app version that can render a National Rail board
 * (docs/national-rail/CONTRACT.md §6). Set to a version no build has until the
 * first rail-aware build ships, so turning the flag on early shows nothing.
 *
 * The flag alone is not enough: it is per platform, not per version, and an
 * older build that is offered the tile would render cancellations as
 * countdowns.
 */
export const NATIONAL_RAIL_MIN_VERSION: Record<'ios' | 'android', string> = {
    ios: '999',
    android: '999',
};

export const NATIONAL_RAIL_FLAG = 'nationalRail.mode';

/** Flags as they stand for one caller: everyone's, plus those on for their account ([uid], `optionalUid`). */
export const flagsFor = (uid?: string) =>
    (key: string, target: FlagTarget) => FeatureFlagService.isOn(key, target, process.env, uid);

/**
 * The minimum, with a per-environment override: `NATIONALRAIL_MIN_VERSION_IOS` /
 * `NATIONALRAIL_MIN_VERSION_ANDROID`. Staging sets them to its test builds;
 * production leaves them unset, so it stays at {@link NATIONAL_RAIL_MIN_VERSION}
 * until the rail-aware release ships. A blank or non-numeric value is ignored.
 */
export function railMinVersion(env: NodeJS.ProcessEnv = process.env): Record<'ios' | 'android', string> {
    const pick = (v: string | undefined, fallback: string) => (v && /^\d+(\.\d+)*$/.test(v.trim()) ? v.trim() : fallback);
    return {
        ios: pick(env.NATIONALRAIL_MIN_VERSION_IOS, NATIONAL_RAIL_MIN_VERSION.ios),
        android: pick(env.NATIONALRAIL_MIN_VERSION_ANDROID, NATIONAL_RAIL_MIN_VERSION.android),
    };
}

/**
 * Whether this caller may be offered the National Rail mode tile: National Rail
 * on here and in that app (`nationalRail.enabled`, server and platform), the
 * tile offered (`nationalRail.mode`), and a build that can draw it.
 */
export function railModeAllowed(
    clientHeader: string | undefined,
    isOn: (key: string, target: FlagTarget) => boolean = (k, t) => FeatureFlagService.isOn(k, t),
    minVersion: Record<'ios' | 'android', string> = railMinVersion(),
): boolean {
    const client = parseClientIdentity(clientHeader);
    if (client.platform !== 'ios' && client.platform !== 'android') return false;
    if (!isOn(NATIONAL_RAIL_ENABLED_FLAG, 'server') || !isOn(NATIONAL_RAIL_ENABLED_FLAG, client.platform)) return false;
    if (!isOn(NATIONAL_RAIL_FLAG, client.platform)) return false;
    if (!client.version) return false;
    return compareVersions(client.version, minVersion[client.platform]) >= 0;
}

/** `/modes` filter: drops National Rail for callers that cannot render it. */
export function filterModesForClient<T extends { modeName?: string }>(modes: T[], clientHeader: string | undefined,
    allowed: (h: string | undefined) => boolean = railModeAllowed): T[] {
    if (allowed(clientHeader)) return modes;
    return modes.filter(m => !isRailMode(m.modeName));
}

// ── Saved National Rail stations and the builds that cannot show them ────────

const RAIL_ID = /^9100[A-Z0-9]+$/;

/**
 * Whether this build can show a National Rail station saved on another of the
 * account's devices: a rail-aware version (at least {@link railMinVersion}),
 * whatever the flags say; with rail off, such a build shows it paused. Any other
 * build, an older one or one that does not say what it is, would draw its trains
 * as TfL countdowns, cancelled ones included, and subscribe to its pushes. So it
 * never sees one (code review, 2026-12-22). Not the tile's flags: a station
 * already saved is not an offer of the mode.
 */
export function railAwareClient(
    clientHeader: string | undefined,
    minVersion: Record<'ios' | 'android', string> = railMinVersion(),
): boolean {
    const client = parseClientIdentity(clientHeader);
    if (client.platform !== 'ios' && client.platform !== 'android') return false;
    if (!client.version) return false;
    return compareVersions(client.version, minVersion[client.platform]) >= 0;
}

/** A saved station (Android's `stations` list) that is a National Rail one. */
export function isRailStationEntry(s: { id?: string; mode?: string } | null | undefined): boolean {
    return !!s && (isRailMode(s.mode) || RAIL_ID.test(s.id ?? ''));
}

/** A saved board (the `boards` list) that is a National Rail station's. */
export function isRailBoardEntry(
    b: { id?: string; selections?: Array<{ naptanId?: string; mode?: string } | null | undefined> } | null | undefined,
): boolean {
    if (!b) return false;
    return RAIL_ID.test(b.id ?? '') ||
        (b.selections ?? []).some(sel => !!sel && (isRailMode(sel.mode) || RAIL_ID.test(sel.naptanId ?? '')));
}

/** An account as [clientHeader]'s build may see it: without National Rail stations unless it can show them. */
export function profileForClient<T extends { stations?: unknown; boards?: unknown }>(profile: T, clientHeader: string | undefined): T {
    if (!profile || railAwareClient(clientHeader)) return profile;
    const out: T = { ...profile };
    if (Array.isArray(profile.stations)) (out as any).stations = profile.stations.filter((s: any) => !isRailStationEntry(s));
    if (Array.isArray(profile.boards)) (out as any).boards = profile.boards.filter((b: any) => !isRailBoardEntry(b));
    return out;
}

/**
 * A full list from a build that cannot see National Rail stations, with the
 * ones it was never shown kept: it did not leave them out to delete them. Its
 * own rail entries, if it sent any, are not trusted over the stored ones.
 */
export function keepingRail<T>(incoming: T[], stored: T[] | undefined, isRail: (entry: T) => boolean): T[] {
    return [...incoming.filter(e => !isRail(e)), ...(stored ?? []).filter(e => isRail(e))];
}
