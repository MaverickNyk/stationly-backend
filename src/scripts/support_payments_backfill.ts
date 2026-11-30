/**
 * Fill the accounting ledger (`support_payments`) with payments recorded
 * before it existed. One-off per environment. Dry run unless `--apply`.
 *
 *     node dist/scripts/support_payments_backfill.js            # report only
 *     node dist/scripts/support_payments_backfill.js --apply    # write missing entries
 *
 * Reads, once: every `users` document, `web_donations`, `support_money_txns`
 * and `support_payments`. Writes only entries that are missing (`create`), so
 * running it twice, or after live traffic has written entries, changes nothing
 * already there. Prints counts only: no names, emails or uids.
 *
 * ## Sources, in order (the first one that has a payment wins)
 *  1. `users/*.supportMoney`: the account's own rows (uid known).
 *  2. `web_donations`: website payments (no account).
 *  3. `support_money_txns`: the retired monthly-total rows, for payments that
 *     survive only there (the account was deleted, or its 500-row list
 *     dropped them). `uid: null`, note `backfill:legacy_only`.
 *
 * ## What it can tell about an old payment
 *  - Stripe ids say their mode: `cs_test_` is test, `cs_live_` is paid.
 *  - Apple: `paid` if the payment is in `support_money_txns` (the old code
 *    wrote only signed production payments there), else `unknown`.
 *  - Google: always `unknown`. The old code also wrote promo codes and rewards
 *    to `support_money_txns`, and nothing kept the purchase type.
 *  - Amounts: the known Apple bug (milliunits stored as pence, £4 as 400000)
 *    is corrected with the same rule the admin console uses.
 * A backfilled `unknown` entry is replaced if the same payment is ever seen
 * again by a rail that can vouch for it.
 *
 * Also adds the `month` field to entries written before it existed.
 */
import 'dotenv/config';
import { db } from '../config/firebase';
import { readSupportMoneyEntries } from '../services/userService';
import { correctedAmount } from '../admin/adminDataService';
import {
    PAYMENTS_COLLECTION, PaymentKind, SupportPayment, londonMonth, paymentDocId, paymentEntry, railOf, stripeKindOf,
} from '../services/supportPayments';

const apply = process.argv.includes('--apply');

function toMs(v: any): number | null {
    if (!v) return null;
    if (typeof v.toMillis === 'function') return v.toMillis();
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/** Exported for the tests: the kind an old payment is booked as. */
export function backfillKind(txnId: string, inLegacyTotal: boolean): PaymentKind {
    const rail = railOf(txnId);
    if (rail === 'stripe') return stripeKindOf(txnId);
    if (rail === 'apple') return inLegacyTotal ? 'paid' : 'unknown';
    return 'unknown';
}

async function main(): Promise<void> {
    const [users, web, txns, existing] = await Promise.all([
        db.collection('users').get(),
        db.collection('web_donations').get(),
        db.collection('support_money_txns').get(),
        db.collection(PAYMENTS_COLLECTION).get(),
    ]);
    const have = new Set(existing.docs.map((d) => d.id));
    const noMonth = existing.docs.filter((d) => !d.data().month && Number.isFinite(Number(d.data().paidAtMs)));
    const legacyIds = new Set(txns.docs.map((d) => d.id));
    const now = Date.now();
    const todo = new Map<string, SupportPayment>();
    const missing = (txnId: string) => !!txnId && !have.has(paymentDocId(txnId)) && !todo.has(txnId);

    for (const u of users.docs) {
        for (const row of readSupportMoneyEntries(u.data().supportMoney)) {
            if (!missing(row.txnId)) continue;
            const rail = railOf(row.txnId);
            todo.set(row.txnId, paymentEntry({
                txnId: row.txnId, rail, kind: backfillKind(row.txnId, legacyIds.has(row.txnId)), uid: u.id, linkedToAccount: true,
                amountMinor: correctedAmount(row.txnId, row.amountMinor), currency: row.currency, paidAtMs: row.atMs,
                storeRef: rail === 'stripe' ? null : row.txnId.replace(/^(apple|google)_/, ''),
                note: 'backfill',
            }, now));
        }
    }
    for (const d of web.docs) {
        const w = d.data();
        const txnId = String(w.txnId || d.id);
        if (!missing(txnId)) continue;
        todo.set(txnId, paymentEntry({
            txnId, rail: 'stripe', kind: stripeKindOf(txnId), uid: null, linkedToAccount: false,
            amountMinor: w.amountMinor, currency: w.currency,
            chargedMinor: w.amountMinor, chargedCurrency: w.currency,
            paidAtMs: toMs(w.paidAtMs) ?? toMs(w.createdAt) ?? now,
            storeRef: w.paymentIntent ?? null, note: 'backfill',
        }, now));
    }
    for (const d of txns.docs) {
        const r = d.data();
        const txnId = String(r.txnId || d.id);
        if (!missing(txnId)) continue;
        const rail = railOf(txnId);
        todo.set(txnId, paymentEntry({
            txnId, rail, kind: backfillKind(txnId, true), uid: null,
            // `stripe` in the old rows meant an account paid in the app; `web` the website.
            linkedToAccount: r.source === 'stripe',
            amountMinor: correctedAmount(txnId, Number(r.amountMinor) || 0), currency: r.currency,
            paidAtMs: toMs(r.atMs) ?? now,
            storeRef: rail === 'stripe' ? null : txnId.replace(/^(apple|google)_/, ''),
            note: 'backfill:legacy_only',
        }, now));
    }

    const tally: Record<string, number> = {};
    for (const p of todo.values()) tally[`${p.rail}/${p.kind}`] = (tally[`${p.rail}/${p.kind}`] ?? 0) + 1;
    console.log(`read: ${users.size} users, ${web.size} web_donations, ${txns.size} support_money_txns, ${existing.size} existing entries`);
    console.log(`missing entries: ${todo.size}`, tally);
    console.log(`entries without a month: ${noMonth.length}`);

    if (!apply) {
        console.log('dry run: nothing written. Re-run with --apply to write.');
        return;
    }
    let written = 0, skipped = 0;
    for (const p of todo.values()) {
        try {
            await db.collection(PAYMENTS_COLLECTION).doc(paymentDocId(p.txnId)).create(p);
            written++;
        } catch (err: any) {
            // 6 = ALREADY_EXISTS: live traffic wrote it meanwhile. Fine.
            if (err?.code === 6) { skipped++; continue; }
            throw err;
        }
    }
    for (const d of noMonth) await d.ref.update({ month: londonMonth(Number(d.data().paidAtMs)) });
    console.log(`written: ${written}, already there: ${skipped}, months added: ${noMonth.length}`);
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch((err) => {
        console.error('backfill failed:', err?.message ?? err);
        process.exit(1);
    });
}
