import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { SignedDataVerifier, Environment, VerificationException, VerificationStatus } from '@apple/app-store-server-library';
import { UserService } from './userService';
import { SupportReceiptService } from './supportReceipt/supportReceiptService';
import { minorFromMilliunits } from './supportReceipt/receiptModel';
import { paymentEntry, appleKindOf, safePaidAt, bookUnlinked } from './supportPayments';

/**
 * Apple In-App Purchase verification and contribution processing.
 *
 * ## Architecture
 * When an iOS client completes a StoreKit 2 purchase, it receives a cryptographically
 * signed JWS transaction representation from Apple. The client submits that JWS to
 * `POST /api/v1/support-money/verify-iap` with its Firebase ID token. The route
 * requires the token: the account credited is the one the token proves, never
 * one named in the body (I12-02).
 *
 * This service:
 * 1. Picks the verifier for the App Store environment the payload names, if this
 *    server accepts that environment (see `acceptedEnvironments`).
 * 2. Cryptographically verifies the JWS with Apple's Root CAs. Nothing is
 *    credited unless the signature checks out. There is no unsigned fallback.
 * 3. Asserts bundle ID and our product prefix.
 * 4. Passes the transaction to `UserService.recordSupportMoney` with `txnId: 'apple_' + transactionId`.
 * 5. Guarantees idempotency via `recordSupportMoney`'s document-layer check.
 *
 * ## Environments
 * - Production server: `Production` (real App Store) and `Sandbox` (TestFlight
 *   and App Review, which are signed by Apple too and must keep working, or
 *   review fails). Sandbox purchases are booked as `test` and never count in
 *   the public total (`appleKindOf`).
 * - Staging server: `Sandbox` and `Xcode` (the local StoreKit configuration
 *   file, signed by Xcode, not Apple). Xcode payloads are never accepted in
 *   production: anyone can produce one.
 *
 * ## `final`
 * A refusal carries `final: true` only when sending the same payload again can
 * never succeed (not our product, not a JWS at all, an environment this server
 * never takes). The iOS app finishes the StoreKit transaction on a 2xx or a
 * final refusal, and otherwise keeps it to send again (I12-03). A failed
 * signature check is NOT final: it is what a broken certificate setup on our
 * side looks like too, and finishing would lose a real payment for good.
 */
const TIER_PRICES: Record<string, { minor: number; label: string }> = {
    'uk.co.stationly.support.t4': { minor: 400, label: '1 day live' },
    'uk.co.stationly.support.t8': { minor: 800, label: '3 days live' },
    'uk.co.stationly.support.t12': { minor: 1200, label: '1 week live' },
    'uk.co.stationly.support.t25': { minor: 2500, label: 'Generous supporter' },
    'uk.co.stationly.support.staging.t4': { minor: 400, label: '1 day live' },
    'uk.co.stationly.support.staging.t8': { minor: 800, label: '3 days live' },
    'uk.co.stationly.support.staging.t12': { minor: 1200, label: '1 week live' },
    'uk.co.stationly.support.staging.t25': { minor: 2500, label: 'Generous supporter' },
};

export interface AppleIAPVerifyResult {
    ok: boolean;
    reason?: string;
    transactionId?: string;
    productId?: string;
    amountMinor?: number;
    currency?: string;
    count?: number;
    /** True only the first time this transaction is credited; false on a repeat (no second thank-you). */
    recorded?: boolean;
    /** Sending this payload again can never succeed; the client may finish it. */
    final?: boolean;
    /** Our side could not check it right now (no verifier, Apple unreachable). */
    retryable?: boolean;
}

/** The App Store environments a payload can name (StoreKit `environment`). */
const ENVIRONMENTS: Record<string, Environment> = {
    Production: Environment.PRODUCTION,
    Sandbox: Environment.SANDBOX,
    Xcode: Environment.XCODE,
};

/**
 * The app's Apple ID (App Store Connect record for `com.stationly.mobile`),
 * required by the library for the Production verifier. Only server
 * notifications are checked against it; transactions are checked by bundle and
 * environment. Was 6814210173, which is not our app (EPIC-07 note).
 */
const APP_APPLE_ID = 6799715716;

/** True on the staging server. Anything else is treated as production, the safe direction. */
export function isStagingServer(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.APP_ENV === 'staging' || env.NODE_ENV === 'staging';
}

/**
 * Which App Store environments this server credits. Pure, so tests can pin it.
 * Production never takes `Xcode` (self-signed, anyone can make one); staging
 * never takes `Production` (the staging bundle is not on the App Store).
 */
export function acceptedEnvironments(staging: boolean): Environment[] {
    return staging
        ? [Environment.SANDBOX, Environment.XCODE]
        : [Environment.PRODUCTION, Environment.SANDBOX];
}

/**
 * The StoreKit `appAccountToken` for an account: the first 128 bits of
 * SHA-256(uid) written as a UUID, lowercase. iOS 1.2 sets it on every purchase
 * made while signed in (`StoreKitManager.appAccountToken(for:)` computes the
 * same value, keep the two in lockstep), so a signed transaction names its
 * buyer and cannot be credited to another account. Same idea as Google Play's
 * `obfuscatedExternalAccountId` (`playAccountId`).
 */
export function appleAccountToken(uid: string): string {
    const h = crypto.createHash('sha256').update(uid, 'utf8').digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export class AppleIAPService {
    /** One verifier per accepted environment. Empty if the root certs could not be read. */
    private static verifiers: Map<Environment, SignedDataVerifier> = new Map();
    private static isInitialized = false;

    /**
     * Build a verifier for each environment this server accepts. If the root
     * certificates cannot be read nothing is built, and every payment is
     * refused as retryable (the app keeps the transaction and sends it again)
     * rather than credited unchecked.
     */
    static initialize(): void {
        if (this.isInitialized) return;
        this.isInitialized = true;

        try {
            const certDir = path.join(process.cwd(), 'certs', 'apple');
            const certFiles = [
                'AppleRootCA-G3.cer',
                'AppleRootCA-G2.cer',
                'AppleComputerRootCertificate.cer',
                'AppleIncRootCertificate.cer',
            ];

            const certs: Buffer[] = [];
            for (const file of certFiles) {
                const filePath = path.join(certDir, file);
                if (fs.existsSync(filePath)) {
                    certs.push(fs.readFileSync(filePath));
                }
            }

            if (certs.length === 0) {
                console.error('APPLE_IAP: ❌ No Apple root certificates found in certs/apple/; every Apple payment will be refused (retryable) until they are deployed');
                return;
            }

            const staging = isStagingServer();
            const bundleId = process.env.APPLE_BUNDLE_ID || (staging ? 'com.stationly.mobile.staging' : 'com.stationly.mobile');
            for (const env of acceptedEnvironments(staging)) {
                this.verifiers.set(env, new SignedDataVerifier(
                    certs,
                    false, // Online revocation check disabled to prevent latency on mobile payments
                    env,
                    bundleId,
                    env === Environment.PRODUCTION ? APP_APPLE_ID : undefined,
                ));
            }
            console.log(`APPLE_IAP: ✅ SignedDataVerifier initialised for ${bundleId} (${[...this.verifiers.keys()].join(', ')})`);
        } catch (err) {
            console.error('APPLE_IAP: ❌ Failed to initialise SignedDataVerifier', err);
        }
    }

    /** Test seam: replace the verifiers (each needs only `verifyAndDecodeTransaction`). */
    static setVerifiersForTest(verifiers: Map<Environment, Pick<SignedDataVerifier, 'verifyAndDecodeTransaction'>>): void {
        this.verifiers = verifiers as Map<Environment, SignedDataVerifier>;
        this.isInitialized = true;
    }

    /**
     * Read a JWS payload WITHOUT checking it. Only ever used to learn which
     * environment the payload claims, so the matching verifier can check it.
     * Never a source of anything that is credited.
     */
    static decodeJWSPart(token: string): any {
        try {
            const parts = token.split('.');
            if (parts.length < 2) return null;
            const payloadBase64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            const decodedJson = Buffer.from(payloadBase64, 'base64').toString('utf8');
            return JSON.parse(decodedJson);
        } catch {
            return null;
        }
    }

    /**
     * Verify a StoreKit 2 JWS transaction and credit the account `uid`, which
     * the caller takes from the verified Firebase token only.
     */
    static async verifyAndRecord(uid: string, signedPayload: string): Promise<AppleIAPVerifyResult> {
        if (!uid || typeof uid !== 'string' || uid.trim().length === 0) {
            return { ok: false, reason: 'missing_uid' };
        }
        if (!signedPayload || typeof signedPayload !== 'string' || signedPayload.trim().length === 0) {
            return { ok: false, reason: 'missing_signed_payload', final: true };
        }

        this.initialize();

        // 1. Which environment does it claim? Unchecked; it only picks the verifier.
        const claimed = this.decodeJWSPart(signedPayload);
        if (!claimed || typeof claimed !== 'object') {
            return { ok: false, reason: 'invalid_jws_payload', final: true };
        }
        const env = ENVIRONMENTS[claimed.environment];
        if (this.verifiers.size === 0) {
            return { ok: false, reason: 'verifier_unavailable', retryable: true };
        }
        const verifier = env ? this.verifiers.get(env) : undefined;
        if (!verifier) {
            console.warn(`APPLE_IAP: ⚠️ Refused a payload for environment ${String(claimed.environment)}, which this server does not accept`);
            return { ok: false, reason: 'environment_not_accepted', final: true };
        }

        // 2. Apple's signature (Xcode's, on staging), bundle and environment.
        let decoded: any = null;
        try {
            decoded = await verifier.verifyAndDecodeTransaction(signedPayload);
        } catch (err: any) {
            const status = err instanceof VerificationException ? err.status : undefined;
            if (status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE) {
                console.warn('APPLE_IAP: ⚠️ Verification could not complete, client will retry:', err?.message || err);
                return { ok: false, reason: 'verification_retryable', retryable: true };
            }
            console.error(`APPLE_IAP: ❌ Signature check failed (status ${status ?? 'unknown'}): ${err?.message || err}`);
            return { ok: false, reason: status === VerificationStatus.INVALID_APP_IDENTIFIER ? 'bundle_id_mismatch' : 'signature_unverified' };
        }
        if (!decoded) {
            return { ok: false, reason: 'signature_unverified' };
        }

        // 3. Verify bundle ID (the verifier already pins it; kept as a second lock)
        const bundleId = decoded.bundleId;
        const validBundles = ['com.stationly.mobile', 'com.stationly.mobile.staging'];
        if (!bundleId || !validBundles.includes(bundleId)) {
            console.error(`APPLE_IAP: ❌ Bundle ID mismatch: expected one of ${validBundles.join(', ')}, got ${bundleId}`);
            return { ok: false, reason: 'bundle_id_mismatch', final: true };
        }

        // 4. Verify product ID
        const productId = decoded.productId;
        if (!productId || typeof productId !== 'string' || !productId.startsWith('uk.co.stationly.support.')) {
            console.error(`APPLE_IAP: ❌ Unexpected product ID: ${productId}`);
            return { ok: false, reason: 'unknown_product_id', final: true };
        }

        // 5. The buyer. A purchase made signed in (1.2+) names its account; one
        // made signed out, or by 1.1, names none and goes to the token's account.
        // A mismatch is not final: the app keeps it for the account that bought it.
        const stamped = typeof decoded.appAccountToken === 'string' ? decoded.appAccountToken.toLowerCase() : '';
        if (stamped && stamped !== appleAccountToken(uid)) {
            console.error(`APPLE_IAP: ❌ Account mismatch on transaction ${String(decoded.transactionId)} for ${uid}`);
            return { ok: false, reason: 'account_mismatch' };
        }

        const transactionId = String(decoded.originalTransactionId || decoded.transactionId);
        const txnId = `apple_${transactionId}`;
        // OUR tier price, as Google Play does, never the payload's. Apple's
        // `price` is in MILLIUNITS (£4.00 = 4000); reading it as pounds and
        // multiplying by 100 recorded a £4 tip as 400000 pence. A product we
        // know is credited at its tier; an unknown one under our prefix falls
        // back to the payload converted properly (milliunits / 10 = pence).
        const tierInfo = TIER_PRICES[productId];
        const amountMinor = tierInfo
            ? tierInfo.minor
            : (typeof decoded.price === 'number' && decoded.price > 0 ? Math.round(decoded.price / 10) : 400);
        const currency = tierInfo ? 'GBP' : (decoded.currency || 'GBP');
        const purchaseDateMs = decoded.purchaseDate ? Number(decoded.purchaseDate) : Date.now();

        // What Apple actually charged, in the buyer's currency, when the
        // payload says; our tier price otherwise. Used by the ledger and the receipt.
        const charged = typeof decoded.price === 'number' && decoded.price > 0 && typeof decoded.currency === 'string' && decoded.currency
            ? { minor: minorFromMilliunits(decoded.price, decoded.currency), currency: decoded.currency.toUpperCase() }
            : { minor: amountMinor, currency };
        const paidAtMs = safePaidAt(purchaseDateMs, Date.now());

        // The accounting entry. Every payload that reaches here passed the
        // signature check, so it is evidence of a real store transaction.
        const storeRef = String(decoded.transactionId || transactionId);
        const entry = (owner: { uid: string | null; linked: boolean; note?: string }) => paymentEntry({
            txnId, rail: 'apple', kind: appleKindOf(decoded.environment), uid: owner.uid, linkedToAccount: owner.linked,
            amountMinor, currency, chargedMinor: charged.minor, chargedCurrency: charged.currency, storeRef, productId,
            storeEnvironment: typeof decoded.environment === 'string' ? decoded.environment : null, paidAtMs,
            note: owner.note ?? null,
        });

        // 5. Record transaction in Firestore via UserService
        const outcome = await UserService.recordSupportMoney({
            uid,
            txnId,
            amountMinor,
            currency,
            nowMs: purchaseDateMs,
            payment: entry({ uid, linked: true }),
            refuseIfClaimedByOther: true,
        });

        if (outcome.reason === 'claimed_by_other') {
            // Already credited to the account that bought it. Final: this
            // device may finish it, the payment is safe where it is.
            return { ok: false, reason: 'claimed_by_other', final: true };
        }

        if (outcome.reason === 'missing_account') {
            // The token's uid has no account document (deleted mid-purchase).
            // The money is taken and the app finishes the transaction on our
            // 2xx: book it, unlinked, rather than lose it. No receipt (no
            // account email). Not credited to anyone.
            await bookUnlinked(entry({ uid: null, linked: false, note: `account_missing:${uid}` }));
            console.error(`APPLE_IAP: ❌ ${txnId} paid for uid ${uid}, which has no account; booked unlinked`);
        } else {
            console.log(`APPLE_IAP: ✅ Successfully recorded transaction ${txnId} for ${uid} (recorded: ${outcome.recorded}, count: ${outcome.count})`);
        }

        // Thank-you + receipt. Asked on every call (repeats are no-ops; a
        // purchase from before receipts went live is ignored; a claim that
        // cannot be written is picked up by the hourly reconcile). The account
        // is the token's, and a transaction booked to another account stops
        // above, so a replayed payload never earns anyone a receipt.
        if (outcome.reason !== 'missing_account') {
            await SupportReceiptService.request({
                txnId,
                rail: 'apple',
                uid,
                email: outcome.contact?.email ?? '',
                name: outcome.contact?.displayName ?? null,
                amountMinor: charged.minor,
                currency: charged.currency,
                paidAtMs,
                storeRef,
                test: decoded.environment !== 'Production',
                linkedToAccount: true,
            });
        }

        return {
            ok: true,
            transactionId,
            productId,
            amountMinor,
            currency,
            count: outcome.count,
            recorded: outcome.recorded === true,
        };
    }
}
