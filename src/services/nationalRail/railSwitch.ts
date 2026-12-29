import { FeatureFlagService, FlagTarget } from '../featureFlagService';

/**
 * The master switch for National Rail (docs/FEATURE_FLAGS.md,
 * docs/national-rail/OPERATIONS.md).
 *
 * `nationalRail.enabled`, default OFF, turned on or off in seconds from
 * `PUT /admin/flags` (or `FLAG_NATIONAL_RAIL_ENABLED` to pin one box). Per target:
 *
 *  - **server**: this backend serves rail boards, rail station search and the
 *    website's train times, and takes rail boards from the Syncer. The Syncer
 *    reads the same value (it follows `app_config/feature_flags`) and stops
 *    asking National Rail when it is off, which is what saves the quota.
 *  - **android / ios**: the app fetches and draws rail boards. Off, it keeps
 *    everyone's saved rail stations and shows them as paused.
 *
 * The finer flags sit under it: `nationalRail.mode` (offer the mode tile) and
 * `nationalRail.web` (the website). Either needs this one on as well.
 */
export const NATIONAL_RAIL_ENABLED_FLAG = 'nationalRail.enabled';

/** What every rail endpoint answers while switched off: temporary, and says why. */
export const RAIL_OFF_BODY = Object.freeze({
    error: 'National Rail is switched off',
    code: 'rail_off',
    message: 'Live train times are paused for now. Saved stations are kept.',
});

export class RailSwitchedOffError extends Error {
    constructor(public readonly naptanId?: string) {
        super(`National Rail is switched off${naptanId ? ` (asked for '${naptanId}')` : ''}`);
        this.name = 'RailSwitchedOffError';
    }
}

export const RailSwitch = {
    /** Whether National Rail is on for [target]. Fails closed, like every flag. */
    on(target: FlagTarget = 'server', isOn: (key: string, target: FlagTarget) => boolean = (k, t) => FeatureFlagService.isOn(k, t)): boolean {
        return isOn(NATIONAL_RAIL_ENABLED_FLAG, target);
    },
};
