/**
 * The accounting ledger: one entry per contribution, from every rail, in
 * `support_payments/{txnId}`. THE source of truth for money.
 *
 * ## What reads it
 *  - the monthly "supporters have given" total (SupportMoneyStatsService),
 *    summing `kind == 'paid'` entries of the month by their `month` field
 *  - the admin support summary (AdminInsightsService.support)
 *  - bookkeeping: count, sum, and find any payment by receipt number or
 *    store reference
 * The account's own list (`users/{uid}.supportMoney`) is only for the
 * Supporter badge and goes with the account. The retired `support_money_txns`
 * is read only as a fallback until the prod backfill has run.
 *
 * ## Guarantees
 *  - Written in the SAME Firestore transaction as the payment itself
 *    (`UserService.recordSupportMoney` for an account, `recordWebDonation`
 *    for the website), so a payment on record always has its entry.
 *  - Append-only and idempotent: an entry is set only if absent. A retry or
 *    redelivery that finds the payment already recorded writes the entry if it
 *    is missing (payments from before this ledger), and never changes one.
 *  - `receiptNumber` is computed from the same `txnId` + `paidAtMs` the
 *    receipt uses, so the ledger and the receipt always agree.
 *
 * No email or name here: the payer's contact stays where it already was
 * (`web_donations`, the account, the receipt record). Keeping the ledger to
 * money, ids and times is what lets it be kept when an account is deleted.
 */
import { receiptNumber } from './supportReceipt/receiptModel';
import { isStaging } from '../utils/formatters';
import { db } from '../config/firebase';

export const PAYMENTS_COLLECTION = 'support_payments';
export const PAYMENT_SCHEMA = 1;

export type PaymentRail = 'stripe' | 'apple' | 'google';
/**
 *  - `paid`: real money (Stripe live, Apple production with a valid signature, a normal Google purchase)
 *  - `test`: no money (Stripe test mode, Apple sandbox or TestFlight, Google license tester)
 *  - `promo`: no money, badge granted (Google promo code or reward, a free Stripe checkout)
 *  - `unknown`: backfilled from before this ledger, when the old records cannot tell
 * Unsigned Apple payloads are never booked, so there is no "unverified" kind.
 */
export type PaymentKind = 'paid' | 'test' | 'promo' | 'unknown';

export interface SupportPayment {
    txnId: string;
    rail: PaymentRail;
    kind: PaymentKind;
    /** The account credited, or null (website, or an account that no longer existed). */
    uid: string | null;
    linkedToAccount: boolean;
    /** What we recorded, in minor units: Stripe's amount, our tier price for the stores. */
    amountMinor: number;
    currency: string;
    /** What the payer was charged, when the rail tells us (Stripe, Apple); null for Google. */
    chargedMinor: number | null;
    chargedCurrency: string | null;
    /** Stripe payment intent, Apple transaction id, Google order id. */
    storeRef: string | null;
    productId: string | null;
    /** Google only: the buyer's country. */
    regionCode: string | null;
    /** The rail's own environment label: Stripe `live`/`test`, Apple `Production`/`Sandbox`/`Xcode`. */
    storeEnvironment: string | null;
    /** When the payer paid (the rail's time, not ours). */
    paidAtMs: number;
    /** The London calendar month of [paidAtMs], `YYYY-MM`: what monthly totals query. */
    month: string;
    /** The receipt number this payment has, whether or not a receipt was sent. */
    receiptNumber: string;
    /** Which backend recorded it. */
    environment: 'production' | 'staging';
    /** Anything unusual, e.g. `account_missing`, `backfill`. */
    note: string | null;
    recordedAtMs: number;
    schema: number;
}

export type PaymentFacts = Omit<SupportPayment, 'receiptNumber' | 'month' | 'environment' | 'recordedAtMs' | 'schema' | 'note' |
    'chargedMinor' | 'chargedCurrency' | 'productId' | 'regionCode' | 'storeEnvironment' | 'storeRef'> &
    Partial<Pick<SupportPayment, 'note' | 'chargedMinor' | 'chargedCurrency' | 'productId' | 'regionCode' | 'storeEnvironment' | 'storeRef'>>;

/** The London calendar month an instant falls in, as `YYYY-MM`. */
export function londonMonth(ms: number): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London', year: 'numeric', month: '2-digit',
    }).formatToParts(new Date(ms));
    const y = parts.find(p => p.type === 'year')?.value ?? '1970';
    const m = parts.find(p => p.type === 'month')?.value ?? '01';
    return `${y}-${m}`;
}

/** A time Date can hold, or [fallback]. The receipt applies the same rule, so both agree. */
export function safePaidAt(ms: unknown, fallback: number): number {
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 && n < 8.64e15 ? Math.floor(n) : fallback;
}

/** Same rule as the receipts' document ids: Firestore ids cannot contain '/'. */
export const paymentDocId = (txnId: string) => txnId.replace(/\//g, '_').slice(0, 1400);

/** Build a complete, normalised entry. Pure apart from the clock fallback. */
export function paymentEntry(f: PaymentFacts, nowMs = Date.now()): SupportPayment {
    const paidAtMs = safePaidAt(f.paidAtMs, nowMs);
    const int = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
    const cur = (v: unknown) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null);
    return {
        txnId: f.txnId,
        rail: f.rail,
        kind: f.kind,
        uid: f.uid || null,
        linkedToAccount: f.linkedToAccount === true,
        amountMinor: int(f.amountMinor),
        currency: cur(f.currency) ?? 'GBP',
        chargedMinor: f.chargedMinor == null ? null : int(f.chargedMinor),
        chargedCurrency: cur(f.chargedCurrency),
        storeRef: f.storeRef ? String(f.storeRef).slice(0, 200) : null,
        productId: f.productId ? String(f.productId).slice(0, 200) : null,
        regionCode: f.regionCode ? String(f.regionCode).toUpperCase().slice(0, 8) : null,
        storeEnvironment: f.storeEnvironment ? String(f.storeEnvironment).slice(0, 40) : null,
        paidAtMs,
        month: londonMonth(paidAtMs),
        receiptNumber: receiptNumber(f.txnId, paidAtMs),
        environment: isStaging() ? 'staging' : 'production',
        note: f.note ?? null,
        recordedAtMs: nowMs,
        schema: PAYMENT_SCHEMA,
    };
}

/** Kinds that are placeholders, not evidence: a payment a rail vouched for may replace them. */
const PLACEHOLDER_KINDS: PaymentKind[] = ['unknown'];

/**
 * What to write for [incoming] given the entry already stored ([existing],
 * or undefined). Entries are append-only, with one exception: a backfilled
 * `unknown` is replaced by the same payment as a rail now vouches for it
 * (Stripe signature, Apple signature, Google's API), so a guess never stands
 * in for a known payment for ever. Returns null when nothing should be written.
 */
export function entryToWrite(existing: Partial<SupportPayment> | undefined, incoming: SupportPayment): SupportPayment | null {
    if (!existing) return incoming;
    const placeholder = PLACEHOLDER_KINDS.includes(existing.kind as PaymentKind);
    const vouched = !PLACEHOLDER_KINDS.includes(incoming.kind);
    if (!placeholder || !vouched) return null;
    return { ...incoming, note: `replaced:${existing.kind}${existing.note ? `/${existing.note}` : ''}` };
}

/**
 * True when the ledger already books this payment to a DIFFERENT account. A
 * store payment belongs to one buyer; a second account presenting the same
 * transaction (a replayed Apple JWS, say) must not be credited too. A
 * placeholder entry, or one booked unlinked, names no owner and blocks no one.
 */
export function claimedByOther(existing: Partial<SupportPayment> | undefined, uid: string): boolean {
    if (!existing || PLACEHOLDER_KINDS.includes(existing.kind as PaymentKind)) return false;
    return existing.linkedToAccount === true && typeof existing.uid === 'string' && existing.uid !== uid;
}

/** Rail from the ledger id prefix, for backfills. */
export function railOf(txnId: string): PaymentRail {
    if (txnId.startsWith('apple_')) return 'apple';
    if (txnId.startsWith('google_')) return 'google';
    return 'stripe';
}

/** Stripe session ids say their mode: `cs_test_...` / `cs_live_...`. */
export function stripeKindOf(txnId: string): PaymentKind {
    if (txnId.startsWith('cs_test_')) return 'test';
    if (txnId.startsWith('cs_live_')) return 'paid';
    return 'unknown';
}

/** Google's `purchaseType`: unset = normal purchase, 0 tester, 1 promo, 2 rewarded. */
export function googleKindOf(purchaseType: number | null | undefined): PaymentKind {
    if (purchaseType === 0) return 'test';
    if (purchaseType === 1 || purchaseType === 2) return 'promo';
    return 'paid';
}

/** Apple (signed payloads only): the payload's environment. */
export function appleKindOf(environment: unknown): PaymentKind {
    return environment === 'Production' ? 'paid' : 'test';
}

/**
 * Book a payment that no account holds, on its own (the account write did not
 * happen: the uid named no account). Same rules as inside the payment
 * transactions: set if absent, a placeholder replaced. Returns true if written.
 */
export async function bookUnlinked(entry: SupportPayment): Promise<boolean> {
    const ref = db.collection(PAYMENTS_COLLECTION).doc(paymentDocId(entry.txnId));
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const toWrite = entryToWrite(snap.exists ? (snap.data() as Partial<SupportPayment>) : undefined, entry);
        if (toWrite) tx.set(ref, toWrite);
        return !!toWrite;
    });
}
