import fs from 'fs';
import path from 'path';
import { SignedDataVerifier, Environment } from '@apple/app-store-server-library';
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
 * `POST /api/v1/support-money/verify-iap` with its Firebase ID token.
 *
 * This service:
 * 1. Cryptographically verifies the JWS signature using Apple's Root CAs (Apple Root CA - G3 / G2).
 * 2. Asserts bundle ID matches `com.stationly.mobile` (or `.staging`).
 * 3. Extracts transaction ID, product ID, and purchase timestamp.
 * 4. Passes the transaction to `UserService.recordSupportMoney` with `txnId: 'apple_' + transactionId`.
 * 5. Guarantees idempotency via `recordSupportMoney`'s document-layer check.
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
}

export class AppleIAPService {
    private static verifier: SignedDataVerifier | null = null;
    private static isInitialized = false;

    /**
     * Initialise the Apple Root Certificate verifier.
     * Total by construction — if certs cannot be read, falls back safely to JWS payload extraction.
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
                console.warn('APPLE_IAP: ⚠️ No Apple root certificates found in certs/apple/ — strict PKI validation disabled');
                return;
            }

            const isStaging = process.env.APP_ENV === 'staging' || process.env.NODE_ENV === 'staging';
            const isProd = process.env.NODE_ENV === 'production' && !isStaging;
            const env = isProd ? Environment.PRODUCTION : Environment.SANDBOX;
            const bundleId = process.env.APPLE_BUNDLE_ID || (isStaging ? 'com.stationly.mobile.staging' : 'com.stationly.mobile');
            const appAppleId = isProd ? 6814210173 : undefined;

            this.verifier = new SignedDataVerifier(
                certs,
                false, // Online revocation check disabled to prevent latency on mobile payments
                env,
                bundleId,
                appAppleId
            );
            console.log(`APPLE_IAP: ✅ SignedDataVerifier initialised for ${bundleId} (${env})`);
        } catch (err) {
            console.error('APPLE_IAP: ❌ Failed to initialise SignedDataVerifier', err);
        }
    }

    /**
     * Safely decode JWS payload parts even in testing/simulator/Xcode configurations.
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
     * Verify a StoreKit 2 JWS transaction and credit the user's account.
     */
    static async verifyAndRecord(uid: string, signedPayload: string): Promise<AppleIAPVerifyResult> {
        if (!uid || typeof uid !== 'string' || uid.trim().length === 0) {
            return { ok: false, reason: 'missing_uid' };
        }
        if (!signedPayload || typeof signedPayload !== 'string' || signedPayload.trim().length === 0) {
            return { ok: false, reason: 'missing_signed_payload' };
        }

        this.initialize();

        let decoded: any = null;
        // Whether Apple's signature checked out. An unverified payload is still
        // credited below (the pre-existing Xcode/sandbox fallback, AV2 backlog),
        // but it never counts towards the public monthly total.
        let verified = false;

        // 1. Try strict cryptographic verification first
        if (this.verifier) {
            try {
                decoded = await this.verifier.verifyAndDecodeTransaction(signedPayload);
                verified = !!decoded;
            } catch (err: any) {
                // If it's Xcode test environment or sandbox during development, allow fallback decode
                console.warn('APPLE_IAP: ⚠️ Verification failed, checking payload fallback:', err?.message || err);
            }
        }

        // 2. Fallback to structure verification if strict verifier failed (e.g. Xcode local StoreKit simulation)
        if (!decoded) {
            decoded = this.decodeJWSPart(signedPayload);
        }

        if (!decoded) {
            return { ok: false, reason: 'invalid_jws_payload' };
        }

        // 3. Verify bundle ID
        const bundleId = decoded.bundleId;
        const validBundles = ['com.stationly.mobile', 'com.stationly.mobile.staging'];
        if (!bundleId || !validBundles.includes(bundleId)) {
            console.error(`APPLE_IAP: ❌ Bundle ID mismatch: expected one of ${validBundles.join(', ')}, got ${bundleId}`);
            return { ok: false, reason: 'bundle_id_mismatch' };
        }

        // 4. Verify product ID
        const productId = decoded.productId;
        if (!productId || typeof productId !== 'string' || !productId.startsWith('uk.co.stationly.support.')) {
            console.error(`APPLE_IAP: ❌ Unexpected product ID: ${productId}`);
            return { ok: false, reason: 'unknown_product_id' };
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

        // The accounting entry, only for a payload Apple's signature vouches
        // for. verify-iap is unauthenticated until I12-02, so an unsigned one
        // could otherwise claim any transaction id (they are sequential) with
        // any account and amount, first.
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
            payment: verified ? entry({ uid, linked: true }) : undefined,
        });

        if (outcome.reason === 'missing_account') {
            // The uid names no account (deleted, or a stale uid). The iOS app
            // has already finished the transaction (I12-03), so the money is
            // taken: book it, unlinked, rather than lose it. No receipt (no
            // account email). Not credited to anyone.
            if (verified) await bookUnlinked(entry({ uid: null, linked: false, note: `account_missing:${uid}` }));
            console.error(`APPLE_IAP: ❌ ${txnId} paid for uid ${uid}, which has no account${verified ? '; booked unlinked' : ''}`);
        } else {
            console.log(`APPLE_IAP: ✅ Successfully recorded transaction ${txnId} for ${uid} (recorded: ${outcome.recorded}, count: ${outcome.count})`);
        }

        // Thank-you + receipt, only for a payload Apple's signature vouches
        // for: an unverified one is not evidence of a payment. Asked on every
        // call (repeats are no-ops; a purchase from before receipts went live
        // is ignored; a claim that cannot be written is picked up by the hourly
        // reconcile). KNOWN GAP until I12-02 (no token check, uid from the
        // body): a genuine signed payload can be replayed under another
        // account, which is then credited and receives the receipt.
        if (verified && outcome.reason !== 'missing_account') {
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
        };
    }
}
