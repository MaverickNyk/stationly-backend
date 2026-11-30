import { db } from '../config/firebase';
import { PAYMENTS_COLLECTION, londonMonth, paymentDocId } from './supportPayments';

/**
 * What supporters have given this month, for the "running costs" line in the
 * app (`support_money.progress.*`), and the per-month rows the admin support
 * summary shows.
 *
 * ## Read from the accounting ledger
 * The figure is the sum of this London month's `support_payments` entries
 * with `kind == 'paid'` (real money: no test purchases, promo codes or
 * unverified receipts), GBP only. The ledger is written with every payment in
 * the same transaction (services/supportPayments), so there is no second copy
 * to keep in step. Queried by the entry's `month` field (one field, Firestore's
 * automatic index).
 *
 * ## The retired `support_money_txns`
 * Until 2026-11 each payment also wrote a row here. Nothing writes it now.
 * It is still READ, merged by transaction id, so the figure stays whole on a
 * server where the ledger backfill (scripts/support_payments_backfill.ts) has
 * not run yet. Once it has, the rows are all in the ledger and this fallback
 * (LEGACY_COLLECTION and its two reads) can be deleted.
 *
 * ## Read: cached, never awaited by home-config
 * `homeConfigKeys` is synchronous and serves every app launch, so it reads
 * [current], which answers from memory and refreshes in the background when
 * the figure is older than [TTL_MS]. Under PM2 cluster each process keeps its
 * own copy; they agree within one TTL. A new payment marks the cache stale
 * ([markStale]) on the process that recorded it.
 *
 * Refunds are not reflected yet (see docs/SUPPORT_PAYMENTS_AND_RECEIPTS.md).
 */

export { londonMonth };

export interface SupportMoneyTxnRow {
    txnId: string;
    month: string;
    atMs: number;
    amountMinor: number;
    currency: string;
    source: 'apple' | 'google' | 'stripe' | 'web';
}

export interface SupportMoneyMonth {
    /** London calendar month, `YYYY-MM`. */
    month: string;
    /** Sum of this month's GBP payments, in pence. Gross: before any store's cut. */
    raisedMinor: number;
    /** How many payments make up [raisedMinor]. */
    count: number;
}

const LEGACY_COLLECTION = 'support_money_txns';

/**
 * One payment as the monthly views use it, from a ledger entry or a legacy
 * row. `source` says the route: apple, google, stripe (an account) or web.
 */
export interface MonthRow { txnId: string; month: string; atMs: number; amountMinor: number; currency: string; source: SupportMoneyTxnRow['source'] }

/**
 * The real-money rows for some months: ledger entries with `kind == 'paid'`,
 * plus legacy rows for payments the ledger does not have at all. A legacy row
 * is dropped when its payment is in the ledger in ANY kind (a promo or test
 * the old code counted) or in ANY month ([elsewhere]: ids booked in other
 * months, e.g. a webhook processed after midnight). Pure, for the tests.
 */
export function monthRows(ledger: Array<Record<string, any>>, legacy: Array<Record<string, any>>, elsewhere: Set<string> = new Set()): MonthRow[] {
    const out = new Map<string, MonthRow>();
    const booked = new Set<string>(elsewhere);
    for (const e of ledger) if (e.txnId) booked.add(String(e.txnId));
    for (const e of ledger) {
        if (e.kind !== 'paid' || !e.txnId) continue;
        out.set(String(e.txnId), {
            txnId: String(e.txnId), month: String(e.month), atMs: Number(e.paidAtMs) || 0,
            amountMinor: Number(e.amountMinor) || 0, currency: String(e.currency || 'GBP').toUpperCase(),
            source: e.rail === 'stripe' ? (e.linkedToAccount ? 'stripe' : 'web') : e.rail,
        });
    }
    for (const r of legacy) {
        const id = String(r.txnId ?? '');
        if (!id || booked.has(id)) continue;
        out.set(id, {
            txnId: id, month: String(r.month), atMs: Number(r.atMs) || 0, amountMinor: Number(r.amountMinor) || 0,
            currency: String(r.currency || 'GBP').toUpperCase(), source: (r.source as MonthRow['source']) ?? txnSource(id),
        });
    }
    return [...out.values()];
}

/** Which route a ledger id came from. Store ids carry a prefix; Stripe's are `cs_…`. */
export function txnSource(txnId: string, web = false): SupportMoneyTxnRow['source'] {
    if (web) return 'web';
    if (txnId.startsWith('apple_')) return 'apple';
    if (txnId.startsWith('google_')) return 'google';
    return 'stripe';
}

export class SupportMoneyStatsService {

    /** How stale the served figure may get before a background refresh. */
    static readonly TTL_MS = 10 * 60 * 1000;

    private static cache: { at: number; value: SupportMoneyMonth } | null = null;
    private static inflight: Promise<void> | null = null;

    /** Seam for the tests, which must never reach Firestore: the real-money rows of some months. */
    static reader: (months: string[]) => Promise<MonthRow[]> = async (months) => {
        const ledger = (await db.collection(PAYMENTS_COLLECTION).where('month', 'in', months).get()).docs.map(d => d.data());
        const legacy = (await db.collection(LEGACY_COLLECTION).where('month', 'in', months).get()).docs.map(d => d.data());
        // Legacy rows whose payment is booked in another month: looked up by
        // id, so no payment is counted in two months. Only legacy rows the
        // month's ledger lacks are looked up (none once the backfill has run).
        const inMonth = new Set(ledger.map(e => String(e.txnId)));
        const lookup = legacy.map(r => String(r.txnId ?? '')).filter(id => id && !inMonth.has(id));
        const elsewhere = new Set<string>();
        if (lookup.length) {
            const snaps = await db.getAll(...lookup.map(id => db.collection(PAYMENTS_COLLECTION).doc(paymentDocId(id))));
            for (const snap of snaps) if (snap.exists) elsewhere.add(snap.id);
        }
        return monthRows(ledger, legacy, elsewhere);
    };

    /**
     * A payment of real money was just recorded: the next read re-sums.
     * Marked stale rather than bumped in place: a bump races with a refresh
     * already in flight (which may or may not have seen the payment) and would
     * double count or be overwritten.
     */
    static markStale(): void {
        if (this.cache) this.cache = { ...this.cache, at: 0 };
    }

    /**
     * This month's figure from memory, refreshing in the background when stale.
     *
     * Null until a refresh has succeeded for this month: right after a restart
     * the process does not know the figure, and serving 0 would tell every app
     * that launches in that moment "nothing given yet", which it then caches.
     * The caller hides the line instead.
     */
    static current(nowMs = Date.now()): SupportMoneyMonth | null {
        const month = londonMonth(nowMs);
        const c = this.cache;
        const fresh = c && c.value.month === month && nowMs - c.at < this.TTL_MS;
        const backingOff = nowMs < this.retryAfter;
        if (!fresh && !backingOff) void this.refresh(nowMs);
        return c && c.value.month === month ? c.value : null;
    }

    /** After a failed refresh, no new attempt before this instant. */
    private static retryAfter = 0;
    private static readonly RETRY_MS = 60 * 1000;

    /** Re-sum this month. Single-flight; failures keep the previous figure and back off. */
    static refresh(nowMs = Date.now()): Promise<void> {
        if (this.inflight) return this.inflight;
        const month = londonMonth(nowMs);
        this.inflight = (async () => {
            try {
                const rows = await this.reader([month]);
                let raisedMinor = 0;
                let count = 0;
                for (const r of rows) {
                    if (r.month !== month) continue;
                    if (String(r.currency ?? 'GBP').toUpperCase() !== 'GBP') continue;
                    const amount = Number(r.amountMinor);
                    if (!Number.isFinite(amount) || amount <= 0) continue;
                    raisedMinor += Math.floor(amount);
                    count++;
                }
                this.cache = { at: Date.now(), value: { month, raisedMinor, count } };
                this.retryAfter = 0;
            } catch (err) {
                this.retryAfter = Date.now() + this.RETRY_MS;
                console.warn('SUPPORT_MONEY: ⚠️ monthly total refresh failed:', (err as any)?.message ?? err);
            } finally {
                this.inflight = null;
            }
        })();
        return this.inflight;
    }

    /** Tests only. */
    static resetForTest(): void {
        this.cache = null;
        this.inflight = null;
        this.retryAfter = 0;
    }
}
