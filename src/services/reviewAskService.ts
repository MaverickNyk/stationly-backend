/**
 * The store rating ask: when the app shows the store's own "rate this app"
 * card (Play In-App Review on Android, StoreKit on iOS).
 *
 * The app (StationlyUI `ui/review/ReviewPrompter.kt`) reads these keys from
 * home-config. Every key is optional there and falls back to the app's own
 * default (on, 4 days, 1 board, every 60 days), so this service exists to give
 * the operator two things the app cannot have on its own:
 *
 *  - **An off switch.** `show=false` stops the ask on the next home-config
 *    fetch, with no app release.
 *  - **Per-platform rollout.** The app's default is ON, so without this an iOS
 *    build that learned to read the keys would start asking the day it ships.
 *    Only platforms named in REVIEW_ASK_PLATFORMS get `show=true`; every other
 *    client is told `false` explicitly, which is what keeps iOS quiet.
 *
 * The app also never asks on a day the support ask was raised (and the other
 * way round); that rule lives in the app, not here.
 *
 * All values come from env (`.env.defaults`), changed by a commit and a deploy.
 */

/** App defaults, mirrored so the served values match them unless env moves them. */
const DEFAULTS = {
    platforms: 'android,ios',
    minDays: 4,
    minBoards: 1,
    everyDays: 60,
} as const;

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Is the ask on for this client? Comma list in REVIEW_ASK_PLATFORMS; `none` for nobody. */
function askOn(env: NodeJS.ProcessEnv, platform?: string): boolean {
    const raw = (env.REVIEW_ASK_PLATFORMS ?? '').trim();
    const list = (raw === '' ? DEFAULTS.platforms : raw)
        .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const p = (platform ?? '').trim().toLowerCase();
    return p !== '' && list.includes(p);
}

export class ReviewAskService {

    static homeConfigKeys(platform?: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
        return {
            'home.promo.review.show': String(askOn(env, platform)),
            'home.promo.review.min_days': String(envInt(env, 'REVIEW_ASK_MIN_DAYS', DEFAULTS.minDays)),
            'home.promo.review.min_boards': String(envInt(env, 'REVIEW_ASK_MIN_BOARDS', DEFAULTS.minBoards)),
            'home.promo.review.every_days': String(envInt(env, 'REVIEW_ASK_EVERY_DAYS', DEFAULTS.everyDays)),
        };
    }
}
