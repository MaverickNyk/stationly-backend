import { createHash } from 'crypto';
import { Request } from 'express';
import { auth } from '../config/firebase';

/**
 * Who is asking, when a request says and can prove it: the Firebase account
 * behind `Authorization: Bearer <id token>`, or undefined.
 *
 * For routes that answer everyone and give a signed-in caller a little more:
 * the feature flags turned on for their account first (`FeatureFlagService`,
 * owner 2026-12-25). So it never fails a request and never answers 401: a
 * missing, malformed, expired or forged token is simply nobody.
 *
 * Verified as every Firebase token is (signature, expiry, audience, issuer),
 * without the revocation lookup `AuthMiddleware.validateUserToken` makes for
 * the routes that change an account: this decides what a screen offers, not
 * what anyone may do, and those routes check again for themselves.
 *
 * A verified token is remembered until it expires, by its hash, so a phone
 * asking for its config and its modes in the same second pays once.
 */
const seen = new Map<string, { uid: string; expMs: number }>();
const MAX_SEEN = 5_000;

export type VerifyToken = (token: string) => Promise<{ uid: string; exp: number }>;

const firebaseVerify: VerifyToken = token => auth.verifyIdToken(token);

export async function optionalUid(req: Pick<Request, 'headers'>, verify: VerifyToken = firebaseVerify, now: number = Date.now()): Promise<string | undefined> {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
    const token = header.slice('Bearer '.length).trim();
    // A Firebase ID token is a JWT of about a kilobyte; anything far larger is not one.
    if (!token || token.length > 8_192) return undefined;
    const key = createHash('sha256').update(token).digest('base64');
    const hit = seen.get(key);
    if (hit && hit.expMs > now) return hit.uid;
    if (hit) seen.delete(key);
    try {
        const decoded = await verify(token);
        if (!decoded?.uid) return undefined;
        if (seen.size >= MAX_SEEN) {
            const oldest = seen.keys().next().value;
            if (oldest !== undefined) seen.delete(oldest);
        }
        seen.set(key, { uid: decoded.uid, expMs: decoded.exp * 1000 });
        return decoded.uid;
    } catch {
        return undefined;
    }
}

/** For tests. */
export function resetOptionalUid(): void { seen.clear(); }
