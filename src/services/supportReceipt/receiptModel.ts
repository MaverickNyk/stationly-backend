/**
 * The support receipt as data. Pure: no I/O, no clock reads, so the email, the
 * PDF and every retry of the same payment produce the same receipt.
 *
 * See README.md in this folder for the whole flow.
 */
import crypto from 'crypto';
import { firstNameOf } from '../../admin/email/emailRender';

/** Which payment rail took the money. The ledger id prefix says the same. */
export type ReceiptRail = 'stripe' | 'apple' | 'google';

/** What a payment path hands over. Stored as-is so a retry can rebuild it. */
export interface ReceiptInput {
    /** The ledger id: Stripe Checkout Session, `apple_<id>` or `google_<orderId>`. One receipt per id. */
    txnId: string;
    rail: ReceiptRail;
    /** The account credited, or null for a website payment with no account. */
    uid: string | null;
    /** Where the receipt goes. */
    email: string;
    /** Full name or display name, if we have one. Only the first name is used to greet. */
    name: string | null;
    /** Minor units of [currency] (pence for GBP; whole yen for JPY). */
    amountMinor: number;
    currency: string;
    paidAtMs: number;
    /** What the payer can quote to their store or bank: Apple transaction id, Google order id, Stripe payment id. */
    storeRef: string | null;
    /** Store sandbox, license tester or Stripe test mode: no money changed hands. */
    test: boolean;
    /** True when the payment is on an account, so the Supporter badge is showing. */
    linkedToAccount: boolean;
    /** Google Play: the buyer's country, when it is not the UK the amount is our list price, not theirs. */
    regionCode?: string | null;
}

/** Everything the email and the PDF print, already formatted. */
export interface Receipt {
    input: ReceiptInput;
    number: string;
    /** "Sam", or '' when there is no name worth greeting with. */
    firstName: string;
    /** Name for the "Received from" line: the full name if it is plainly a name ([isDisplayableName]), else the email. */
    payerLabel: string;
    amountLabel: string;
    dateLabel: string;
    methodLabel: string;
    referenceLabel: string;
    /** One honest line about who processed the money and how refunds work. */
    paymentNote: string;
    /** Set when the amount shown may not be what the store charged. */
    amountNote: string;
}

/** Crockford base32: no I, L, O or U, so a number read over the phone is unambiguous. */
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * `STN-20261128-7KQ2XM`: the London date it was paid, then six characters
 * derived from the ledger id. Derived, not counted, so there is no counter to
 * keep, two workers can never hand out the same number, and a retry prints
 * the same number again.
 */
export function receiptNumber(txnId: string, paidAtMs: number): string {
    const digest = crypto.createHash('sha256').update(txnId, 'utf8').digest();
    let suffix = '';
    for (let i = 0; i < 6; i++) suffix += B32[digest[i] % 32];
    return `STN-${londonDateKey(paidAtMs)}-${suffix}`;
}

/** `20261128` in London time. */
export function londonDateKey(ms: number): string {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}${get('month')}${get('day')}`;
}

/** `28 November 2026, 14:05` in London time. */
export function londonDateLabel(ms: number): string {
    const d = new Date(ms);
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
    return `${day}, ${time}`;
}

/** How many minor units a major unit has (2 for GBP, 0 for JPY). Falls back to 2. */
export function currencyDigits(currency: string): number {
    try {
        return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
        return 2;
    }
}

/** `£4.00`, `€4.99`, `¥600`. An unknown code still prints: `4.00 XYZ`. */
export function formatMoney(amountMinor: number, currency: string): string {
    const code = (currency || 'GBP').toUpperCase();
    const digits = currencyDigits(code);
    const major = (Number.isFinite(amountMinor) ? amountMinor : 0) / 10 ** digits;
    try {
        return new Intl.NumberFormat('en-GB', { style: 'currency', currency: code }).format(major);
    } catch {
        return `${major.toFixed(digits)} ${code}`;
    }
}

/** Apple reports prices in milliunits (£4.00 = 4000). This converts to minor units of that currency. */
export function minorFromMilliunits(milli: number, currency: string): number {
    return Math.round((milli / 1000) * 10 ** currencyDigits(currency));
}

/** `j***@gmail.com`, for logs: enough to match a support email, not enough to collect. */
export function maskEmail(email: string | null | undefined): string {
    const e = String(email || '').trim();
    const at = e.indexOf('@');
    if (at < 1) return e ? '***' : 'none';
    return `${e[0]}***${e.slice(at)}`;
}

/** Deliberately loose: Resend is the real judge. This only refuses obvious junk. */
export function isSendableEmail(email: unknown): email is string {
    return typeof email === 'string' && email.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email.trim());
}

const METHOD: Record<ReceiptRail, string> = {
    stripe: 'Online payment (Stripe)',
    apple: 'App Store (Apple)',
    google: 'Google Play',
};

const NOTE: Record<ReceiptRail, string> = {
    stripe: 'Paid securely through Stripe. If anything looks wrong, or you would like a refund, just reply to this email.',
    apple: "Paid through Apple's App Store. Apple processed the payment and sends its own receipt. App Store refunds are handled by Apple at reportaproblem.apple.com.",
    google: 'Paid through Google Play. Google processed the payment and sends its own receipt. If anything looks wrong, or you would like a refund, just reply to this email.',
};

/**
 * The first name to greet with. The studio's rule drops a name that only
 * repeats the email's local part (an auto-filled display name), but a full
 * name like "Sam Rivers" from a card is real even when the address is sam@.
 */
export function greetingNameOf(name: string, email: string): string {
    const full = name.trim();
    const first = full.split(/\s+/).length >= 2 ? firstNameOf(full) : firstNameOf(full, email);
    // Letters (any script), apostrophes and hyphens only. A cardholder or
    // display name can be anything, and this goes into the heading of an
    // email from our own address: "[Win](https://evil.com)" is not a name.
    return /^\p{L}[\p{L}\p{M}'’-]*$/u.test(first) ? first : '';
}

/** `INR 399.00`: the amount with the ISO code instead of a symbol, for fonts without that symbol. */
export function formatMoneyCode(amountMinor: number, currency: string): string {
    const code = (currency || 'GBP').toUpperCase();
    const digits = currencyDigits(code);
    const major = (Number.isFinite(amountMinor) ? amountMinor : 0) / 10 ** digits;
    try {
        // `INR 399.00`, `KRW 5,500`: grouped like the symbol form.
        return new Intl.NumberFormat('en-GB', { style: 'currency', currency: code, currencyDisplay: 'code' }).format(major).replace(/\u00a0/g, ' ');
    } catch {
        return `${code} ${major.toFixed(digits)}`;
    }
}

/**
 * A stored or incoming input made safe to render: a time Date can hold, a
 * whole amount, trimmed text. A receipt must never fail to build because one
 * field was odd.
 */
export function normaliseInput(input: ReceiptInput, nowMs: number): ReceiptInput {
    const at = Number(input.paidAtMs);
    const amount = Number(input.amountMinor);
    return {
        ...input,
        email: String(input.email ?? '').trim(),
        name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : null,
        paidAtMs: Number.isFinite(at) && at > 0 && at < 8.64e15 ? Math.floor(at) : nowMs,
        amountMinor: Number.isFinite(amount) && amount > 0 ? Math.floor(amount) : 0,
        currency: typeof input.currency === 'string' && /^[A-Za-z]{3}$/.test(input.currency) ? input.currency.toUpperCase() : 'GBP',
        storeRef: input.storeRef ? String(input.storeRef).slice(0, 200) : null,
        test: input.test === true,
        linkedToAccount: input.linkedToAccount === true,
    };
}

/**
 * Can this payer-typed name be printed on the receipt as it is?
 *
 * Letters (any script), spaces, apostrophes and hyphens only, up to 80
 * characters and 6 words. No dots, colons, slashes, digits or brackets: email
 * apps such as Gmail turn anything that looks like a web address or a domain
 * into a link themselves, even in plain text, and this text sits in an email
 * from our own address. Anything else is replaced by the payer's email.
 */
export function isDisplayableName(name: string | null | undefined): name is string {
    const n = (name || '').trim();
    return n.length >= 1 && n.length <= 80 && n.split(/\s+/).length <= 6
        && /^\p{L}[\p{L}\p{M}'’ -]*$/u.test(n) && !/\s{2,}/.test(n);
}

/** "Stationly User" (an account with no name), or a name that only repeats the email's local part. */
export function isPlaceholderName(name: string, email: string): boolean {
    const n = name.trim().toLowerCase();
    const local = (email || '').split('@')[0].toLowerCase();
    return n === 'stationly user' || (!!local && n.replace(/\s+/g, '') === local.replace(/[._-]+/g, ''));
}

export function buildReceipt(input: ReceiptInput): Receipt {
    const name = (input.name || '').trim();
    const region = (input.regionCode || '').toUpperCase();
    return {
        input,
        number: receiptNumber(input.txnId, input.paidAtMs),
        firstName: greetingNameOf(name, input.email),
        // Payer-typed text: printed only when it is plainly a name, and not
        // the app's placeholder or a copy of the address's local part.
        payerLabel: isDisplayableName(name) && !isPlaceholderName(name, input.email) ? name : input.email,
        amountLabel: formatMoney(input.amountMinor, input.currency),
        dateLabel: londonDateLabel(input.paidAtMs),
        methodLabel: METHOD[input.rail],
        referenceLabel: input.storeRef || input.txnId,
        paymentNote: NOTE[input.rail],
        amountNote: input.rail === 'google' && region && region !== 'GB'
            ? "This is the UK price of the tier you chose. Google charged you in your local currency, and Google's receipt shows the exact amount."
            : '',
    };
}
