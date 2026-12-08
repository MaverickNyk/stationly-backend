import { NextFunction, Request, Response } from 'express';
import { SupportMoneyConfigService } from '../services/supportMoneyConfigService';
import { parseClientIdentity } from '../services/appReleaseService';

export class SupportMoneyController {
    /**
     * @swagger
     * /sdui/app/support-money-config:
     *   get:
     *     summary: Get the support / contributions card config
     *     description: >
     *       The structured Server-Driven UI payload for the "buy me a coffee"
     *       surfaces — heading, body, tiers, amounts, the reward-screen script,
     *       and the Supporter-badge lifecycle. Platform-neutral: iOS renders it
     *       today, Android and Web render the same object later. The identical
     *       content is also folded into `/sdui/app/home-config` under the
     *       `support_money.card.json` key and the `home.promo.support_money.*` keys, so a
     *       client that already fetches home-config needs no extra call.
     *
     *       `enabled` is `false` unless the server has `SUPPORT_MONEY_ENABLED=true`.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON support-card config
     */
    static getConfig(req: Request, res: Response): void {
        const client = parseClientIdentity(req.headers['x-stationly-client'] as string);
        const platform = (req.query.platform as string) || client.platform;
        res.json(SupportMoneyConfigService.getSupportMoneyConfig(platform));
    }

    /**
     * @swagger
     * /support-money/web:
     *   get:
     *     summary: Support config for the stationly.co.uk /support/ page
     *     description: >
     *       Public and read-only (no API key): the amounts, copy and this
     *       environment's Stripe Payment Links for the website. `enabled` is
     *       false, and every `url` empty, until the web switch is on and all
     *       four links are configured.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON web support config
     */
    static getWebConfig(_req: Request, res: Response): void {
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(SupportMoneyConfigService.getWebConfig());
    }

    /**
     * Log every App Store payment check that does not end in a 2xx (PR #198
     * reviews), with the Apple transaction id: no or expired sign-in token
     * (401), the rate limit (429), Apple's check failing or unavailable
     * (400/503), or an error (500). iOS 1.1 has already finished the purchase
     * with Apple and never sends it again, so this line is the only trace of a
     * payment to credit by hand. The ids are read from the payload WITHOUT
     * checking it, only to find the purchase in App Store Connect; nothing
     * here credits anything. No email, no token.
     */
    static logRefusedIap(req: Request, res: Response, next: NextFunction): void {
        res.on('finish', () => {
            if (res.statusCode < 300) return;
            let txn = 'unknown';
            let env = 'unknown';
            try {
                const part = String(req.body?.signedPayload ?? '').split('.')[1] ?? '';
                const claimed = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
                txn = String(claimed?.transactionId ?? 'unknown');
                env = String(claimed?.environment ?? 'unknown');
            } catch { /* not a JWS: logged as unknown */ }
            const bodyUid = typeof req.body?.uid === 'string' ? req.body.uid : 'none';
            console.error(`APPLE_IAP: ❌ REFUSED (${res.statusCode}) transaction ${txn} (${env}), body uid ${bodyUid}: a 1.1 purchase here is not retried; credit by hand if Apple confirms it`);
        });
        next();
    }

    /**
     * Verify a StoreKit 2 in-app purchase JWS transaction from iOS and credit it.
     * Body: `{ signedPayload }`. Needs the user's Firebase bearer: the account
     * credited is the one the token proves. A `uid` in the body (sent by 1.1)
     * is ignored. See AppleIAPService.
     *
     * - 200 `ok: true`: recorded (or already recorded). The app finishes the
     *   StoreKit transaction.
     * - 400 `{ reason, final }`: refused. `final: true` means sending it again
     *   can never succeed, so the app may finish it; otherwise it keeps the
     *   transaction and sends it again later.
     * - 503 `{ reason }`: we could not check it right now; send it again later.
     */
    static async verifyIAP(req: Request, res: Response): Promise<void> {
        const uid = (req as any).user?.uid;
        if (!uid || typeof uid !== 'string') {
            res.status(401).json({ ok: false, error: 'Unauthorized: missing user uid' });
            return;
        }

        try {
            const { AppleIAPService } = await import('../services/appleIAPService');
            const result = await AppleIAPService.verifyAndRecord(uid, req.body?.signedPayload);

            if (!result.ok) {
                const status = result.retryable ? 503 : 400;
                res.status(status).json({
                    ok: false,
                    reason: result.reason,
                    final: result.final === true,
                    error: result.reason || 'Verification failed',
                });
                return;
            }

            res.json(result);
        } catch (err: any) {
            console.error('SUPPORT_MONEY: ❌ verifyIAP route threw', err);
            res.status(500).json({ ok: false, error: 'Internal server error' });
        }
    }

    /**
     * Verify a Google Play Billing purchase from Android and credit it.
     * Body: `{ productId, purchaseToken }`. See GooglePlayIAPService.
     *
     * 200 with `ok: true` means recorded (or already recorded) and consumed.
     * A 400 carries a `reason`; `purchase_pending` is not a failure, just not
     * yet, and the client keeps the purchase to send again when it completes.
     */
    static async verifyPlay(req: Request, res: Response): Promise<void> {
        const uid = (req as any).user?.uid;
        if (!uid || typeof uid !== 'string') {
            res.status(401).json({ ok: false, error: 'Unauthorized: missing user uid' });
            return;
        }
        const { productId, purchaseToken } = req.body ?? {};
        try {
            const { GooglePlayIAPService } = await import('../services/googlePlayIAPService');
            const result = await GooglePlayIAPService.verifyAndRecord(uid, productId, purchaseToken);
            if (!result.ok) {
                res.status(400).json({ ok: false, reason: result.reason, error: result.reason || 'Verification failed' });
                return;
            }
            res.json(result);
        } catch (err: any) {
            // A summary, never the error object: see describePlayError.
            const { describePlayError } = await import('../services/googlePlayIAPService');
            // A Google HTTP failure gets the one-line summary; anything else (a
            // bug, a Firestore failure) keeps its stack, with tokens masked.
            console.error(err?.response
                ? `SUPPORT_MONEY: ❌ verifyPlay route threw: ${describePlayError(err)}`
                : `SUPPORT_MONEY: ❌ verifyPlay route threw: ${String(err?.stack ?? err).replace(/tokens\/[^\s/?]+/g, 'tokens/***')}`);
            res.status(500).json({ ok: false, error: 'Internal server error' });
        }
    }
}
