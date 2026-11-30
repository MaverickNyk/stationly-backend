/**
 * Sends the thank-you email + PDF receipt for a contribution, once.
 *
 * ## Who gets one
 * A payment made after receipts went live in this environment: its
 * `paidAtMs` is at or after `support_meta/receipts.sinceMs`, which the first
 * server start of this code records ([init]). One rule, the payment's own
 * date, so a payment from before (retried by Stripe, the Play app or the App
 * Store after the deploy) is never sent a surprise receipt, however many
 * times it comes back. `SUPPORT_RECEIPTS_SINCE` (ISO date) overrides it.
 * Not for a payment that took no money (promo): callers do not ask.
 *
 * ## Exactly one receipt per payment
 *  1. A Firestore claim: `support_receipts/{txnId}` is CREATED by [request],
 *     which payment paths AWAIT right after recording the money, on every
 *     delivery. A repeat finds the record and sends nothing, unless the
 *     earlier attempt is overdue.
 *  2. The email is composed ONCE and stored on the record (`message`), with
 *     its Resend idempotency key. Every retry sends those exact bytes under
 *     that key, so if Resend already accepted it (the worker died before
 *     recording that), Resend answers with the original instead of a second
 *     email. A deploy or a new year in between changes nothing.
 *
 * ## No receipt is ever silently lost
 * Every record that still needs sending carries `nextAttemptAtMs`: a fresh
 * claim is due STALE_SENDING_MS after it is made, a send in flight is due
 * STALE_SENDING_MS after it starts, a failure is due on the back-off
 * schedule. If the worker dies anywhere along the way, the hourly sweep finds
 * the record by that one field. Finished records (`sent`, `skipped`,
 * `abandoned`) have it null, and Firestore range queries skip nulls, so they
 * can never crowd out due ones. A payment whose claim was never written at
 * all is found by [reconcile]: the hourly pass over the last two days of the
 * ledger, which claims any eligible payment that has no receipt record.
 *
 * ## Never in the payment's way
 * [request] NEVER throws and is the only thing a payment path calls. The
 * claim is one small write; the send runs in the background. A receipt
 * problem of any kind (Firestore, the start time, Resend) cannot fail, delay
 * past one write, refund or block a payment: Stripe still gets its 200 and Play
 * purchases are still consumed. [reconcile] makes up for a claim that failed.
 *
 * ## Retries
 * One "attempt" is one round: up to three tries in a row (now, +1s, +4s) for
 * errors worth retrying. A round that still fails is retried on
 * RETRY_SCHEDULE_H (8 rounds over about three days), then `abandoned`.
 * Errors that cannot succeed later (Resend validation of this email, a
 * receipt that cannot be built) are `abandoned` at once.
 *
 * ## Personal data
 * A record holds the payer's email and name (to resend). [forgetPayer]
 * clears them, and the stored message, when the account is deleted.
 */
import crypto from 'crypto';
import { Resend } from 'resend';
import { db } from '../../config/firebase';
import { getBaseUrl, getWebUrl, isStaging } from '../../utils/formatters';
import { FROM_ADDRESS } from '../../admin/email/emailDoc';
import { EmailService } from '../emailService';
import { isLeaderWorker } from '../../admin/adminMirror';
import { PAYMENTS_COLLECTION, paymentDocId } from '../supportPayments';
import { buildReceipt, isSendableEmail, maskEmail, normaliseInput, ReceiptInput, Receipt } from './receiptModel';
import { renderReceiptEmail, RECEIPT_FROM_NAME, RECEIPT_REPLY_TO } from './receiptEmail';
import { renderReceiptPdf } from './receiptPdf';

export const RECEIPTS_COLLECTION = 'support_receipts';
/** Holds `sinceMs`: when receipts went live in this environment. */
export const RECEIPTS_META = { collection: 'support_meta', doc: 'receipts' };
/** Hours to wait after failed round n (1-based) before round n+1. */
export const RETRY_SCHEDULE_H = [1, 2, 4, 8, 12, 24, 24];
/** Rounds before giving up: the first plus one per scheduled retry. */
export const MAX_ATTEMPTS = RETRY_SCHEDULE_H.length + 1;
/** A claim or a send this old with no outcome is assumed dead and retried. */
export const STALE_SENDING_MS = 15 * 60_000;
/** Waits between the tries inside one round. Short: a worker should not hold a send for long. */
export const QUICK_RETRY_DELAYS_MS = [1_000, 4_000];
/** Records the sweep handles per run. Oldest due first; the rest wait an hour. */
export const SWEEP_BATCH = 50;
/** When this process started: the receipts start time if this is the first start of the code. */
const PROCESS_START_MS = Date.now();

export type ReceiptStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'abandoned' | 'skipped';

/** The composed email, stored so every retry sends the same bytes under the same key. */
export interface StoredMessage {
    from: string;
    to: string;
    replyTo: string;
    subject: string;
    html: string;
    text: string;
    filename: string;
    pdfBase64: string;
    headers: Record<string, string>;
    idempotencyKey: string;
}

export interface ReceiptRecord {
    txnId: string;
    receiptNumber: string;
    status: ReceiptStatus;
    input: ReceiptInput;
    /** Rounds started. */
    attempts: number;
    createdAtMs: number;
    updatedAtMs: number;
    /** When the sweep should next look at this record. Null when nothing more is to be done. */
    nextAttemptAtMs: number | null;
    sentAtMs?: number | null;
    resendId?: string | null;
    error?: string | null;
    /** Set by a manual resend: a fresh Resend idempotency key, so a deliberate resend is not deduplicated away. */
    nonce?: string | null;
    /** Composed on the first round, reused by every retry. Cleared by [forgetPayer] and a manual resend. */
    message?: StoredMessage | null;
    /** Set when the payer's details were cleared (account deleted). */
    scrubbedAtMs?: number | null;
}

/** Where claims live. Firestore in production, replaced in tests. */
export interface ReceiptStore {
    /** Create the record. Returns null when it was created, or the record that already exists. */
    claim(rec: ReceiptRecord): Promise<ReceiptRecord | null>;
    /**
     * Merge [patch]. With `unlessScrubbed`, atomically skip it when the record
     * was scrubbed (account deleted) meanwhile, and return false.
     */
    update(txnId: string, patch: Partial<ReceiptRecord>, opts?: { unlessScrubbed?: boolean }): Promise<boolean>;
    get(txnId: string): Promise<ReceiptRecord | null>;
    /** Records with `nextAttemptAtMs <= now`, oldest first. */
    due(now: number, limit: number): Promise<ReceiptRecord[]>;
    /** Records with status `abandoned`. */
    abandoned(limit: number): Promise<ReceiptRecord[]>;
    /** Records of one account (`input.uid`). */
    byUid(uid: string): Promise<ReceiptRecord[]>;
}

export interface OutgoingEmail {
    from: string;
    to: string;
    replyTo: string;
    subject: string;
    html: string;
    text: string;
    attachments: Array<{ filename: string; content: Buffer }>;
    headers: Record<string, string>;
    idempotencyKey: string;
}

/** Thrown by a sender. `retryable` false means trying again cannot help. */
export class SendError extends Error {
    constructor(message: string, readonly retryable: boolean) { super(message); }
}

export type Sender = (m: OutgoingEmail) => Promise<{ id: string | null }>;

/** Firestore document ids cannot contain '/'. Ledger ids never do; this is a guard, not a rewrite. */
export const docIdFor = (txnId: string) => txnId.replace(/\//g, '_').slice(0, 1400);

class FirestoreReceiptStore implements ReceiptStore {
    private col() { return db.collection(RECEIPTS_COLLECTION); }
    async claim(rec: ReceiptRecord): Promise<ReceiptRecord | null> {
        const ref = this.col().doc(docIdFor(rec.txnId));
        try {
            await ref.create(rec);
            return null;
        } catch (err: any) {
            // 6 = ALREADY_EXISTS. Anything else is a real failure.
            if (err?.code !== 6 && !/already exists/i.test(String(err?.message))) throw err;
            const snap = await ref.get();
            return (snap.data() as ReceiptRecord) ?? rec;
        }
    }
    async update(txnId: string, patch: Partial<ReceiptRecord>, opts: { unlessScrubbed?: boolean } = {}): Promise<boolean> {
        const ref = this.col().doc(docIdFor(txnId));
        if (!opts.unlessScrubbed) {
            await ref.set(patch, { merge: true });
            return true;
        }
        return db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.data()?.scrubbedAtMs) return false;
            tx.set(ref, patch, { merge: true });
            return true;
        });
    }
    async get(txnId: string): Promise<ReceiptRecord | null> {
        const snap = await this.col().doc(docIdFor(txnId)).get();
        return snap.exists ? (snap.data() as ReceiptRecord) : null;
    }
    async abandoned(limit: number): Promise<ReceiptRecord[]> {
        const snap = await this.col().where('status', '==', 'abandoned').limit(limit).get();
        return snap.docs.map((d) => d.data() as ReceiptRecord);
    }
    async byUid(uid: string): Promise<ReceiptRecord[]> {
        const snap = await this.col().where('input.uid', '==', uid).get();
        return snap.docs.map((d) => d.data() as ReceiptRecord);
    }
    async due(now: number, limit: number): Promise<ReceiptRecord[]> {
        // One field, range + order on it: served by Firestore's automatic
        // single-field index, no composite index to deploy. Nulls are skipped.
        const snap = await this.col().where('nextAttemptAtMs', '<=', now).orderBy('nextAttemptAtMs').limit(limit).get();
        return snap.docs.map((d) => d.data() as ReceiptRecord);
    }
}

/**
 * When receipts went live here. `SUPPORT_RECEIPTS_SINCE` if set; else the
 * stored start time, created on first use with THIS process's start time
 * (create() is atomic, so concurrent workers agree on the first one).
 */
async function loadSinceFromFirestore(): Promise<number> {
    const fromEnv = Date.parse(process.env.SUPPORT_RECEIPTS_SINCE || '');
    if (Number.isFinite(fromEnv)) return fromEnv;
    const ref = db.collection(RECEIPTS_META.collection).doc(RECEIPTS_META.doc);
    const snap = await ref.get();
    const stored = Number(snap.data()?.sinceMs);
    if (snap.exists && Number.isFinite(stored)) return stored;
    try {
        await ref.create({ sinceMs: PROCESS_START_MS, createdAtMs: Date.now() });
        console.log(`SUPPORT_RECEIPT: receipts live from ${new Date(PROCESS_START_MS).toISOString()} in this environment`);
        return PROCESS_START_MS;
    } catch (err: any) {
        if (err?.code !== 6 && !/already exists/i.test(String(err?.message))) throw err;
        return Number((await ref.get()).data()?.sinceMs);
    }
}

/**
 * Rebuild a receipt's input from the ledger and the payer's contact, for a
 * payment with no receipt record. The address the payer typed at a Stripe
 * checkout (`web_donations`) first, then the account's. An in-app Stripe
 * checkout keeps no copy of the typed address, so it uses the account's.
 * Null for a payment we hold no entry for, or one that took no money (promo).
 */
async function lookupFromLedger(txnId: string): Promise<ReceiptInput | null> {
    const e = (await db.collection(PAYMENTS_COLLECTION).doc(paymentDocId(txnId)).get()).data();
    if (!e || e.kind === 'promo') return null;
    let email = '';
    let name: string | null = null;
    if (e.rail === 'stripe') {
        const w = (await db.collection('web_donations').doc(txnId).get()).data();
        email = typeof w?.email === 'string' ? w.email : '';
        name = typeof w?.name === 'string' ? w.name : null;
    }
    if (!email && e.uid) {
        const u = (await db.collection('users').doc(e.uid).get()).data();
        email = typeof u?.email === 'string' ? u.email : '';
        name = name ?? (typeof u?.displayName === 'string' ? u.displayName : null);
    }
    return {
        txnId, rail: e.rail, uid: e.uid ?? null, email, name,
        amountMinor: e.chargedMinor ?? e.amountMinor, currency: e.chargedCurrency ?? e.currency,
        paidAtMs: e.paidAtMs, storeRef: e.storeRef ?? null, test: e.kind === 'test',
        linkedToAccount: !!e.linkedToAccount, regionCode: e.regionCode ?? null,
    };
}

/** Ledger entries paid at or after [fromMs] (Firestore's automatic index on paidAtMs). */
async function recentFromLedger(fromMs: number): Promise<Array<{ txnId: string; kind: string; paidAtMs: number }>> {
    const snap = await db.collection(PAYMENTS_COLLECTION).where('paidAtMs', '>=', fromMs).get();
    return snap.docs.map((d) => d.data() as { txnId: string; kind: string; paidAtMs: number });
}

/** How far back [reconcile] looks, and how old a payment must be before it does (its own request goes first). */
export const RECONCILE_WINDOW_MS = 48 * 3_600_000;
export const RECONCILE_MIN_AGE_MS = 10 * 60_000;

let resendClient: Resend | null = null;
const resendSender: Sender = async (m) => {
    resendClient = resendClient ?? new Resend(process.env.RESEND_API_KEY);
    let res: any;
    try {
        res = await resendClient.emails.send({
            from: m.from, to: m.to, replyTo: m.replyTo, subject: m.subject, html: m.html, text: m.text,
            attachments: m.attachments, headers: m.headers,
            tags: [{ name: 'type', value: 'support_receipt' }],
        }, { idempotencyKey: m.idempotencyKey });
    } catch (err: any) {
        // Network or SDK failure: worth another go.
        throw new SendError(err?.message ?? String(err), true);
    }
    if (res?.error) throw toSendError(res.error);
    return { id: res?.data?.id ?? null };
};

/**
 * Which Resend errors can succeed later.
 *
 * Retryable: rate limits and quota (429), Resend's own 5xx, a concurrent send
 * with the same key (409), and OUR setup problems (401/403: a missing,
 * invalid or restricted API key, an unverified sending domain or from
 * address). A setup problem is fixed by a person, after which every receipt
 * waiting on the schedule goes out: giving up on them would silently drop
 * every receipt sent while the key was wrong.
 *
 * Not retryable: what is wrong with THIS email (400/422 validation, such as
 * a malformed recipient), which no amount of waiting fixes.
 */
export function toSendError(e: { name?: string; message?: string; statusCode?: number | null }): SendError {
    const name = String(e?.name || '');
    const code = Number(e?.statusCode || 0);
    const setup = code === 401 || code === 403 || /api_key|restricted|from_address|domain|not_verified|unauthori[sz]ed|forbidden/i.test(name);
    const retryable = setup || code === 429 || code >= 500 || code === 409 || /rate_limit|quota|internal|application_error|concurrent/i.test(name);
    return new SendError(`${name || 'resend_error'}: ${e?.message || ''}`.trim(), retryable);
}

/**
 * Resend's idempotency key: the payment, a manual resend's nonce, and a hash
 * of the exact content. Computed once, when the message is composed, and
 * stored with it.
 */
export function idempotencyKeyFor(txnId: string, nonce: string | null | undefined, parts: { subject: string; html: string; text: string; pdf: Buffer }): string {
    const h = crypto.createHash('sha256').update(parts.subject).update('\0').update(parts.html).update('\0').update(parts.text).update('\0').update(parts.pdf).digest('hex').slice(0, 16);
    return `support-receipt/${txnId}${nonce ? `/${nonce}` : ''}/${h}`.slice(0, 256);
}

const toStored = (m: OutgoingEmail): StoredMessage => ({
    from: m.from, to: m.to, replyTo: m.replyTo, subject: m.subject, html: m.html, text: m.text,
    filename: m.attachments[0]?.filename ?? 'Stationly-receipt.pdf',
    pdfBase64: (m.attachments[0]?.content ?? Buffer.alloc(0)).toString('base64'),
    headers: m.headers, idempotencyKey: m.idempotencyKey,
});
const fromStored = (s: StoredMessage): OutgoingEmail => ({
    from: s.from, to: s.to, replyTo: s.replyTo, subject: s.subject, html: s.html, text: s.text,
    attachments: [{ filename: s.filename, content: Buffer.from(s.pdfBase64, 'base64') }],
    headers: s.headers, idempotencyKey: s.idempotencyKey,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNFINISHED: ReceiptStatus[] = ['pending', 'sending', 'failed'];

type Job = { input: ReceiptInput; attempts: number; nonce?: string | null; message?: StoredMessage | null };

export class SupportReceiptService {
    /** Seams, replaced in tests. */
    static store: ReceiptStore = new FirestoreReceiptStore();
    static sender: Sender = resendSender;
    static now: () => number = () => Date.now();
    static delays: number[] = QUICK_RETRY_DELAYS_MS;
    static sinceLoader: () => Promise<number> = loadSinceFromFirestore;
    static lookup: (txnId: string) => Promise<ReceiptInput | null> = lookupFromLedger;
    static recentPayments: (fromMs: number) => Promise<Array<{ txnId: string; kind: string; paidAtMs: number }>> = recentFromLedger;
    /** Off in the main test suite (run.ts); never off in a real process. */
    static enabled = true;
    /** emailLogs writes still in flight, so a script can wait for them before exiting. */
    private static pendingLogs = new Set<Promise<void>>();
    /** Background sends in flight, so a script or a test can wait for them ([settle]). */
    private static pendingSends = new Set<Promise<unknown>>();
    private static since: number | null = null;

    /** At server start: record when receipts went live here, if this is the first start. Never throws. */
    static init(): void {
        if (!this.enabled) return;
        this.receiptsSince().catch((err) => console.warn('SUPPORT_RECEIPT: ⚠️ receipts start time not loaded yet:', err?.message ?? err));
    }

    /** When receipts went live in this environment (cached after the first load). */
    static async receiptsSince(): Promise<number> {
        if (this.since === null) {
            const v = await this.sinceLoader();
            if (!Number.isFinite(v)) throw new Error('receipts start time is not a number');
            this.since = v;
        }
        return this.since;
    }

    /** Tests only. */
    static resetForTest(): void { this.since = null; }

    /**
     * What payment paths call, right after the money is recorded, on EVERY
     * delivery or retry of the payment (the claim makes repeats no-ops).
     * Awaits only the claim; the send runs in the background. A payment made
     * before receipts went live is ignored. An unusable address leaves a
     * `skipped` record, so the reason is visible.
     *
     * NEVER throws: a receipt must not be able to fail a payment. A claim that
     * cannot be written is logged and made up by the hourly [reconcile].
     */
    static async request(raw: ReceiptInput): Promise<void> {
        if (!this.enabled || !raw?.txnId) return;
        let job: Job | null;
        try {
            const input = normaliseInput(raw, this.now());
            if (input.paidAtMs < await this.receiptsSince()) return;
            job = await this.claim(input);
        } catch (err: any) {
            console.error(`SUPPORT_RECEIPT: ❌ claim not written for ${raw.txnId} (to ${maskEmail(raw.email)}); ` +
                `the hourly reconcile will pick it up: ${err?.message ?? err}`);
            return;
        }
        if (job) this.sendInBackground(job);
    }

    private static sendInBackground(job: Job): void {
        const p = this.send(job).catch((err) =>
            console.error(`SUPPORT_RECEIPT: ❌ unexpected failure for ${job.input.txnId}:`, err?.message ?? err));
        this.pendingSends.add(p);
        p.finally(() => this.pendingSends.delete(p));
    }

    /**
     * Claim a receipt for every recent eligible payment that has none: the
     * ledger's last RECONCILE_WINDOW_MS, from receipts' start time, paid or
     * test, older than RECONCILE_MIN_AGE_MS (its own request goes first). This
     * is what makes a claim that failed on the payment path harmless. Normally
     * reads a handful of ledger entries and their receipt records, and sends
     * nothing.
     */
    static async reconcile(): Promise<{ looked: number; claimed: number }> {
        const now = this.now();
        const since = await this.receiptsSince();
        const entries = await this.recentPayments(Math.max(since, now - RECONCILE_WINDOW_MS));
        let claimed = 0;
        for (const e of entries) {
            try {
                if ((e.kind !== 'paid' && e.kind !== 'test') || e.paidAtMs > now - RECONCILE_MIN_AGE_MS) continue;
                if (await this.store.get(e.txnId)) continue;
                const input = await this.lookup(e.txnId);
                if (!input) continue;
                const job = await this.claim(input);
                claimed++;
                console.warn(`SUPPORT_RECEIPT: ⚠️ ${e.txnId} had no receipt record; claimed by the reconcile`);
                if (job) await this.send(job);
            } catch (err: any) {
                console.error(`SUPPORT_RECEIPT: ❌ reconcile failed for ${e.txnId}:`, err?.message ?? err);
            }
        }
        return { looked: entries.length, claimed };
    }

    /**
     * Claim and send in one go, waiting for the outcome, with no start-time
     * rule. For scripts and tests only; payment paths use [request].
     */
    static async issue(input: ReceiptInput): Promise<'sent' | 'duplicate' | 'skipped' | 'failed'> {
        if (!input?.txnId) return 'skipped';
        if (!isSendableEmail(String(input.email ?? '').trim())) {
            await this.claim(input);
            return 'skipped';
        }
        const job = await this.claim(input);
        if (!job) return 'duplicate';
        return this.send(job);
    }

    /**
     * Write the claim. Returns what to send now: the new input for a fresh
     * claim, the stored job for an existing record that is overdue, or null
     * (already sent, in flight elsewhere, finished, or no usable address).
     */
    static async claim(raw: ReceiptInput): Promise<Job | null> {
        const now = this.now();
        const input = normaliseInput(raw, now);
        const sendable = isSendableEmail(input.email);
        const fresh: ReceiptRecord = {
            txnId: input.txnId,
            receiptNumber: buildReceipt(input).number,
            status: sendable ? 'pending' : 'skipped',
            input,
            attempts: 0,
            createdAtMs: now,
            updatedAtMs: now,
            // Due if nobody gets to send it: the sweep picks it up.
            nextAttemptAtMs: sendable ? now + STALE_SENDING_MS : null,
            error: sendable ? null : 'no_email',
        };
        const existing = await this.store.claim(fresh);
        if (!existing) {
            if (!sendable) console.warn(`SUPPORT_RECEIPT: ⚠️ no usable email for ${input.txnId}; receipt ${fresh.receiptNumber} skipped`);
            return sendable ? { input, attempts: 0 } : null;
        }
        return this.isDue(existing, now) && existing.attempts < MAX_ATTEMPTS
            ? { input: existing.input, attempts: existing.attempts, nonce: existing.nonce, message: existing.message }
            : null;
    }

    /** Does this record still need sending, and is it time? */
    static isDue(rec: ReceiptRecord, now: number): boolean {
        return UNFINISHED.includes(rec.status) && rec.nextAttemptAtMs != null && rec.nextAttemptAtMs <= now;
    }

    /** Build the email and the PDF for [input]. Exposed for the preview script and tests. */
    static async compose(input: ReceiptInput, nonce?: string | null): Promise<{ receipt: Receipt; email: OutgoingEmail }> {
        const receipt = buildReceipt(input);
        const rendered = renderReceiptEmail(receipt, {
            baseUrl: getBaseUrl(), webUrl: getWebUrl(), subjectPrefix: isStaging() ? '[Staging] ' : '',
        });
        const pdf = await renderReceiptPdf(receipt);
        return {
            receipt,
            email: {
                from: `${RECEIPT_FROM_NAME} <${FROM_ADDRESS}>`,
                to: input.email.trim(),
                replyTo: RECEIPT_REPLY_TO,
                subject: rendered.subject,
                html: rendered.html,
                text: rendered.text,
                attachments: [{ filename: `Stationly-receipt-${receipt.number}.pdf`, content: pdf }],
                // Each receipt its own conversation in Gmail, never threaded with the last one.
                headers: { 'X-Entity-Ref-ID': receipt.number },
                idempotencyKey: idempotencyKeyFor(input.txnId, nonce, { subject: rendered.subject, html: rendered.html, text: rendered.text, pdf }),
            },
        };
    }

    /**
     * One round: mark it started, compose and store the message if this is
     * the first round, try up to three times, record the outcome.
     */
    private static async send(job: Job): Promise<'sent' | 'failed'> {
        const started = this.now();
        const input = normaliseInput(job.input, started);
        const attempts = job.attempts + 1;
        // Counted before anything can go wrong, so a round that kills its
        // worker still counts towards MAX_ATTEMPTS.
        // Every write in a round is skipped if the account was deleted (the
        // record scrubbed) meanwhile, and the round stops: no personal data is
        // written back, nothing is sent, the record stays out of the sweep.
        const scrubbed = () => console.log(`SUPPORT_RECEIPT: ${input.txnId} stopped: the account was deleted`);
        if (!await this.store.update(input.txnId, {
            status: 'sending', attempts, updatedAtMs: started, nextAttemptAtMs: started + STALE_SENDING_MS,
        }, { unlessScrubbed: true })) { scrubbed(); return 'failed'; }

        let message = job.message ?? null;
        if (!message) {
            try {
                message = toStored((await this.compose(input, job.nonce)).email);
            } catch (err: any) {
                // Building is deterministic: it will fail the same way next time.
                const msg = `compose_failed: ${err?.message ?? err}`;
                await this.store.update(input.txnId, { status: 'abandoned', updatedAtMs: this.now(), error: msg, nextAttemptAtMs: null }, { unlessScrubbed: true });
                console.error(`SUPPORT_RECEIPT: ❌ receipt for ${input.txnId} could not be built, giving up: ${err?.message ?? err}`);
                return 'failed';
            }
            // Stored BEFORE the first send: from here on every attempt is these bytes.
            if (!await this.store.update(input.txnId, { message }, { unlessScrubbed: true })) { scrubbed(); return 'failed'; }
        }
        const email = fromStored(message);
        const number = buildReceipt(input).number;

        let lastErr: SendError | null = null;
        let resendId: string | null | undefined;
        for (let i = 0; i <= this.delays.length; i++) {
            if (i > 0) await sleep(this.delays[i - 1]);
            try {
                // Only the send is retried here. Once Resend has accepted the
                // email, a failure to RECORD that must never send it again.
                resendId = (await this.sender(email)).id;
                break;
            } catch (err: any) {
                lastErr = err instanceof SendError ? err : new SendError(err?.message ?? String(err), true);
                if (!lastErr.retryable) break;
            }
        }
        if (resendId !== undefined) {
            await this.recordSent(input.txnId, resendId);
            this.trackLog(EmailService.logEmail('support_receipt', email.to, email.subject, 'success'));
            console.log(`SUPPORT_RECEIPT: ✅ ${number} sent to ${maskEmail(email.to)} for ${input.txnId}${input.test ? ' (test)' : ''}`);
            return 'sent';
        }

        const at = this.now();
        const giveUp = !lastErr?.retryable || attempts >= MAX_ATTEMPTS;
        if (!await this.store.update(input.txnId, {
            status: giveUp ? 'abandoned' : 'failed', updatedAtMs: at, error: lastErr?.message ?? 'unknown',
            nextAttemptAtMs: giveUp ? null : at + RETRY_SCHEDULE_H[attempts - 1] * 3_600_000,
        }, { unlessScrubbed: true })) { scrubbed(); return 'failed'; }
        this.trackLog(EmailService.logEmail('support_receipt', email.to, email.subject, 'error', lastErr?.message));
        console.error(`SUPPORT_RECEIPT: ❌ ${number} not sent for ${input.txnId} (round ${attempts}/${MAX_ATTEMPTS})` +
            `${giveUp ? ', giving up' : `, next try in ${RETRY_SCHEDULE_H[attempts - 1]}h`}: ${lastErr?.message}`);
        return 'failed';
    }

    /**
     * Mark a receipt sent, trying the write three times. If it still fails,
     * the record stays `sending` and the sweep retries in 15 minutes with the
     * STORED message and key, which Resend answers with the original email
     * rather than a second one. Logged so it can be checked.
     */
    private static async recordSent(txnId: string, resendId: string | null): Promise<void> {
        for (let i = 0; i < 3; i++) {
            try {
                const at = this.now();
                // A deleted account's record is left as scrubbed (the email went
                // out a moment before the deletion; nothing personal is re-added).
                await this.store.update(txnId, { status: 'sent', sentAtMs: at, updatedAtMs: at, resendId, error: null, nextAttemptAtMs: null }, { unlessScrubbed: true });
                return;
            } catch (err: any) {
                if (i === 2) console.error(`SUPPORT_RECEIPT: ⚠️ ${txnId} was SENT (Resend ${resendId}) but could not be marked sent: ${err?.message ?? err}`);
                else await sleep(this.delays[0] ?? 0);
            }
        }
    }

    /**
     * Send a receipt again, now, whatever its state: a customer asking for it
     * again, a corrected address, an abandoned one once the cause is fixed.
     * With no receipt record (a store route whose claim failed), the receipt
     * is rebuilt from the ledger. A fresh key and a freshly composed message,
     * so it is not deduplicated away. Used by scripts/support_receipt_resend.ts.
     */
    static async resend(txnId: string, email?: string): Promise<'sent' | 'failed' | 'not_found'> {
        let rec = await this.store.get(txnId);
        let input: ReceiptInput;
        if (rec) {
            input = rec.input;
        } else {
            const rebuilt = await this.lookup(txnId);
            if (!rebuilt) return 'not_found';
            input = rebuilt;
        }
        if (email) input = { ...input, email: email.trim() };
        if (!isSendableEmail(input.email)) throw new Error(`not a usable address: ${maskEmail(input.email)}`);
        if (!rec) {
            await this.claim(input);
            rec = await this.store.get(txnId);
        }
        const nonce = String(this.now());
        await this.store.update(txnId, { input: normaliseInput(input, this.now()), nonce, error: null, message: null });
        // A manual resend is never refused for having used up its rounds.
        return this.send({ input, attempts: Math.min(rec?.attempts ?? 0, MAX_ATTEMPTS - 1), nonce, message: null });
    }

    /**
     * Resend every `abandoned` receipt (up to [limit]), e.g. after a setup
     * problem outlasted the retry schedule. Each goes out with a fresh key.
     * Receipts of deleted accounts (scrubbed) are left alone.
     */
    static async resendAbandoned(limit = 100): Promise<{ sent: number; failed: number }> {
        const recs = await this.store.abandoned(limit);
        let sent = 0, failed = 0;
        for (const rec of recs) {
            if (rec.scrubbedAtMs) continue;
            if (!isSendableEmail(rec.input?.email)) { failed++; continue; }
            const out = await this.resend(rec.txnId).catch(() => 'failed' as const);
            if (out === 'sent') sent++; else failed++;
        }
        return { sent, failed };
    }

    /**
     * The account was deleted: clear the payer's email, name and the stored
     * message from its receipt records, and stop any send still waiting. The
     * record itself (number, amount, status) stays, as the payment does.
     */
    static async forgetPayer(uid: string): Promise<number> {
        if (!this.enabled || !uid) return 0;
        const recs = await this.store.byUid(uid);
        const now = this.now();
        for (const rec of recs) {
            await this.store.update(rec.txnId, {
                input: { ...rec.input, email: '', name: null },
                message: null,
                scrubbedAtMs: now,
                updatedAtMs: now,
                ...(UNFINISHED.includes(rec.status) ? { status: 'abandoned' as const, nextAttemptAtMs: null, error: 'account_deleted' } : {}),
            });
        }
        return recs.length;
    }

    /**
     * Handle what is due, oldest first. Called hourly on the leader worker.
     * Every record it reads leaves the due set (sent, rescheduled, in flight
     * with a new deadline, or abandoned), so a stuck record cannot block the
     * rest. Normally reads nothing.
     */
    static async retryDue(limit = SWEEP_BATCH): Promise<{ looked: number; retried: number; abandoned: number }> {
        const now = this.now();
        const due = await this.store.due(now, limit);
        let retried = 0, abandoned = 0;
        for (const rec of due) {
            try {
                if (!UNFINISHED.includes(rec.status) || rec.attempts >= MAX_ATTEMPTS) {
                    // Finished records should not be due; out of rounds (a
                    // worker died mid-round on the last one) means give up.
                    const done = UNFINISHED.includes(rec.status);
                    await this.store.update(rec.txnId, done
                        ? { status: 'abandoned', nextAttemptAtMs: null, updatedAtMs: now, error: rec.error || 'out_of_attempts' }
                        : { nextAttemptAtMs: null, updatedAtMs: now });
                    if (done) abandoned++;
                    continue;
                }
                retried++;
                await this.send({ input: rec.input, attempts: rec.attempts, nonce: rec.nonce, message: rec.message });
            } catch (err: any) {
                console.error(`SUPPORT_RECEIPT: ❌ sweep failed for ${rec.txnId}:`, err?.message ?? err);
            }
        }
        return { looked: due.length, retried, abandoned };
    }

    /** Hourly: [reconcile], then [retryDue]. First run five minutes after start. Leader worker only, so one sweep per server. */
    static startRetrySweep(): void {
        if (!isLeaderWorker() || !this.enabled) return;
        const run = async () => {
            try {
                const { claimed } = await this.reconcile();
                const { retried, abandoned } = await this.retryDue();
                if (claimed || retried || abandoned) console.log(`SUPPORT_RECEIPT: sweep claimed ${claimed}, retried ${retried}, gave up on ${abandoned}`);
            } catch (err: any) {
                console.warn('SUPPORT_RECEIPT: ⚠️ sweep failed:', err?.message ?? err);
            }
        };
        setTimeout(run, 5 * 60_000).unref?.();
        setInterval(run, 60 * 60_000).unref?.();
    }

    private static trackLog(p: Promise<void> | void): void {
        if (!p) return;
        this.pendingLogs.add(p);
        p.finally(() => this.pendingLogs.delete(p));
    }

    /** Wait for every background send (and its log writes) to finish. */
    static async settle(): Promise<void> {
        while (this.pendingSends.size) await Promise.allSettled([...this.pendingSends]);
        await this.flushLogs();
    }

    /** Wait for in-flight email log writes. For scripts that exit right after sending. */
    static async flushLogs(): Promise<void> {
        await Promise.allSettled([...this.pendingLogs]);
    }
}
