/**
 * The store rating prompt (I12-09): whether a platform's app may ask, and how
 * patiently. Served in home-config as `review.ask.*`; the app's ReviewPrompt
 * holds the same defaults under them.
 *
 * iOS from 1.2 (StoreKit's prompt, which Apple shows at most three times a
 * year whatever we ask). Android has no prompt wired yet, so it is served off.
 * iOS 1.1 has no code that reads these keys.
 *
 * Env: REVIEW_ASK_IOS_ENABLED (default true), REVIEW_ASK_MIN_DAYS (3),
 * REVIEW_ASK_EVERY_DAYS (120).
 */
export class ReviewAskService {
    static homeConfigKeys(platform?: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
        const p = (platform ?? '').trim().toLowerCase();
        const iosOn = (env.REVIEW_ASK_IOS_ENABLED ?? '').trim().toLowerCase() !== 'false';
        const int = (v: string | undefined, d: number) => {
            const n = Number((v ?? '').trim());
            return (v ?? '').trim() !== '' && Number.isInteger(n) && n > 0 ? n : d;
        };
        return {
            'review.ask.enabled': String(p === 'ios' && iosOn),
            'review.ask.min_days': String(int(env.REVIEW_ASK_MIN_DAYS, 3)),
            'review.ask.every_days': String(int(env.REVIEW_ASK_EVERY_DAYS, 120)),
        };
    }
}
