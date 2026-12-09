import rateLimit from 'express-rate-limit';
import { Request } from 'express';

// Key by the authenticated Firebase UID when available, else by IP.
//
// We deliberately DO NOT key by X-Stationly-Key: every install of the app ships
// the SAME client key, so keying by it makes ONE global bucket shared by all
// users — a single device can then rate-limit everyone (and normal traffic trips
// the strict /user limiter). Per-UID isolates each account; unauthenticated
// public endpoints (no token) fall back to per-IP, which is per-device-ish rather
// than global. Strip the IPv6 ::ffff: prefix to normalise the IP key.
const keyByUidOrIp = (req: Request): string => {
    const uid = (req as any).user?.uid as string | undefined;
    if (uid) return `uid:${uid}`;
    const ip = req.ip?.replace(/^::ffff:/, '') ?? 'unknown';
    return `ip:${ip}`;
};

// Suppress express-rate-limit's IPv6 validation warnings — we normalise the key ourselves.
const validate = { ip: false, keyGeneratorIpFallback: false };

/**
 * RateLimitMiddleware
 * Centralized place for all traffic control policies.
 * Each route group gets its own instance so counters don't bleed across endpoints.
 */
export class RateLimitMiddleware {
    // 300 req / 15 min per client key — enough for normal app usage across all flows
    static modes = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "You've reached the limit for public data. Please contact support for higher limits." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    static lines = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "You've reached the limit for public data. Please contact support for higher limits." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    static stations = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "You've reached the limit for public data. Please contact support for higher limits." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * The public website feeds (/api/v1/web/*). Their own bucket, so website
     * visitors never use up the app's /lines allowance and the app never blocks
     * the website.
     *
     * Keyed by Cloudflare's CF-Connecting-IP when present. nginx sets no real_ip,
     * so req.ip is the Cloudflare edge address, shared by everyone routed through
     * that edge; keying on it would let one busy city block itself. The header
     * can be forged by a client that reaches the origin directly, but these
     * endpoints are read-only and served from memory, so the worst case is a
     * client that dodges this limit, not one that costs us TfL calls.
     *
     * Generous on purpose: a status tab polls about 2 requests a minute.
     */
    static web = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 1500,
        keyGenerator: (req: Request): string => {
            const cf = req.headers['cf-connecting-ip'];
            const ip = (typeof cf === 'string' && cf.trim()) || req.ip?.replace(/^::ffff:/, '') || 'unknown';
            return `web:${ip}`;
        },
        validate,
        message: { error: "Too Many Requests", message: "Too many requests. Please try again in a few minutes." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    static sdui = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 300,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "You've reached the limit for public data. Please contact support for higher limits." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * The App Store payment check, on its own counter (PR #198 review).
     *
     * It must not share `strict`'s budget with `/user/*`: iOS 1.1 finishes a
     * purchase with Apple BEFORE this call and never retries, so a 429 here
     * would lose a payment for good. A purchase is a handful of calls; 1.2
     * also resends unfinished ones at launch and sign-in. Generous, per
     * account, still a ceiling on a script replaying payloads.
     */
    static payments = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 120,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Rate Limit Exceeded", message: "Too many payment checks. Please try again later." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Strict limiter: Protects sensitive user sync endpoints.
     */
    static strict = rateLimit({
        windowMs: 15 * 60 * 1000,
        // Per-UID now (not the shared key), so this can be generous without one
        // user starving others: covers login sync + reconcile + station edits +
        // FCM (un)register + a few foregrounds comfortably.
        max: 60,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Rate Limit Exceeded", message: "To protect user data, syncing is limited. Please try again later." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Activity-batch limiter — deliberately tight, because a correct client
     * barely uses it.
     *
     * The whole design of the activity trail is that a day of app usage costs
     * ONE upload; the foreground fallback adds a handful more on a device whose
     * background wakes never fire. Twelve an hour leaves that enormous headroom
     * while capping the damage from a client stuck in a flush loop — which is
     * the realistic failure here, since a batch that fails validation is
     * dropped rather than retried and a client bug is the only thing that
     * re-sends.
     *
     * Mounted AFTER the `/user/*` strict limiter, so a device burning this
     * budget cannot also spend the one that guards login and board sync.
     */
    static activity = rateLimit({
        windowMs: 60 * 60 * 1000,
        max: 12,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Rate Limit Exceeded", message: "Activity uploads are batched; please try again later." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Developer limiter: For internal/subscribed-ids endpoint.
     */
    static developer = rateLimit({
        windowMs: 1 * 60 * 1000,
        max: 60,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "API Quota Exceeded", message: "Your developer key has hit its per-minute limit." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Verify-send limiter — 5 requests per 15 min per Firebase UID.
     * Caller must already be authenticated (validateUserToken populates req.user.uid).
     * Stops a determined user from spamming the verify endpoint past the client-side
     * 60s cooldown (e.g. by force-stopping and reopening the app).
     */
    static verifyEmail = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 5,
        keyGenerator: (req: Request) =>
            ((req as any).user?.uid as string | undefined) || keyByUidOrIp(req),
        validate,
        message: {
            error: "Rate Limit Exceeded",
            message: "Too many verification emails sent. Please wait a few minutes before trying again.",
        },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Forgot-password limiter — 3 requests per 15 min per email address (lowercased).
     * Public endpoint, no auth header. Per-email keying prevents an attacker from
     * spamming a single victim's inbox or burning through Firebase's daily quota.
     * Falls back to API key + IP for malformed requests.
     */
    static forgotPassword = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 3,
        keyGenerator: (req: Request) => {
            const email = (req.body?.email as string | undefined)?.trim().toLowerCase();
            return email || keyByUidOrIp(req);
        },
        validate,
        message: {
            error: "Rate Limit Exceeded",
            message: "Too many reset attempts. Please wait a few minutes before trying again.",
        },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Stripe webhook limiter — a safety net, not the gate.
     *
     * Signature verification already rejects anything not from Stripe before a
     * single byte is trusted, so this only bounds the cost of a flood of
     * unsigned junk at the endpoint. Generous — a real Stripe event storm
     * (many rapid contributions, or a redelivery backlog) must never be
     * throttled. Keyed per-IP (Stripe posts from a small, published range).
     */
    static webhook = rateLimit({
        windowMs: 5 * 60 * 1000,
        max: 300,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "Webhook rate limit exceeded." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /**
     * Images inside emails. Very generous: image proxies (Gmail, Apple Mail
     * Privacy Protection) fetch for many recipients from few IPs, and the
     * files are immutable, so Cloudflare absorbs most repeats anyway.
     */
    static emailAssets = rateLimit({
        windowMs: 5 * 60 * 1000,
        max: 3000,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "Too many image requests." },
        standardHeaders: true,
        legacyHeaders: false,
    });

    /** The unsubscribe link in emails (signed, so this only stops hammering). */
    static emailUnsubscribe = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 40,
        keyGenerator: keyByUidOrIp,
        validate,
        message: { error: "Too Many Requests", message: "Too many requests. Please try again later." },
        standardHeaders: true,
        legacyHeaders: false,
    });
}
