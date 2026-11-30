/**
 * Support receipts: the model, the email, the PDF and the send service.
 * No Firestore, no Resend: the service's store and sender are replaced with
 * in-memory fakes.
 *
 *     npx ts-node src/tests/supportReceipt.test.ts
 */
import assert from 'assert';
import {
    buildReceipt, receiptNumber, londonDateKey, formatMoney, formatMoneyCode, minorFromMilliunits, maskEmail, isSendableEmail,
    greetingNameOf, normaliseInput, isDisplayableName, isPlaceholderName, ReceiptInput,
} from '../services/supportReceipt/receiptModel';
import { receiptDoc, renderReceiptEmail } from '../services/supportReceipt/receiptEmail';
import { renderReceiptPdf, isPdfSafe, pdfText, pdfAmount } from '../services/supportReceipt/receiptPdf';
import {
    SupportReceiptService, ReceiptStore, ReceiptRecord, SendError, OutgoingEmail, MAX_ATTEMPTS, STALE_SENDING_MS, docIdFor,
    RETRY_SCHEDULE_H, toSendError, idempotencyKeyFor,
} from '../services/supportReceipt/supportReceiptService';
import { EmailService } from '../services/emailService';

const tests: Array<{ name: string; fn: () => void | Promise<void> }> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push({ name, fn });

const PAID = Date.UTC(2026, 10, 28, 14, 5); // 28 Nov 2026 14:05 London (GMT)
const input = (over: Partial<ReceiptInput> = {}): ReceiptInput => ({
    txnId: 'cs_test_abc123', rail: 'stripe', uid: null, email: 'sam@example.com', name: 'Sam Rivers',
    amountMinor: 800, currency: 'GBP', paidAtMs: PAID, storeRef: 'pi_3Abc', test: false, linkedToAccount: false,
    ...over,
});
const env = { baseUrl: 'https://api.example', webUrl: 'https://web.example' };

// ── model ────────────────────────────────────────────────────────────────

test('receipt number: dated in London, derived from the ledger id, stable', () => {
    const n = receiptNumber('cs_test_abc123', PAID);
    assert.match(n, /^STN-20261128-[0-9A-HJKMNP-TV-Z]{6}$/);
    assert.strictEqual(receiptNumber('cs_test_abc123', PAID), n, 'same payment, same number');
    assert.notStrictEqual(receiptNumber('cs_test_abc124', PAID), n, 'another payment, another number');
    // 23:30 UTC on 30 June is 00:30 on 1 July in London (BST).
    assert.strictEqual(londonDateKey(Date.UTC(2026, 5, 30, 23, 30)), '20260701');
});

test('money: minor units per currency, Apple milliunits converted properly', () => {
    assert.strictEqual(formatMoney(800, 'GBP'), '£8.00');
    assert.strictEqual(formatMoney(499, 'eur'), '€4.99');
    assert.strictEqual(formatMoney(600, 'JPY'), 'JP¥600', 'en-GB marks yen, unambiguous');
    assert.strictEqual(minorFromMilliunits(4990, 'EUR'), 499);
    assert.strictEqual(minorFromMilliunits(600000, 'JPY'), 600);
    assert.strictEqual(minorFromMilliunits(4000, 'GBP'), 400, '£4 is 400p, not 400000');
});

test('logs: emails are masked', () => {
    assert.strictEqual(maskEmail('jane.doe@gmail.com'), 'j***@gmail.com');
    assert.strictEqual(maskEmail(''), 'none');
    assert.strictEqual(maskEmail('nonsense'), '***');
});

test('addresses: obvious junk is refused, real ones pass', () => {
    assert.ok(isSendableEmail('a.b+c@sub.example.co.uk'));
    for (const bad of ['', 'no-at', 'a@b', 'a b@c.com', '<a@b.com>', null, undefined, 42]) {
        assert.ok(!isSendableEmail(bad as any), String(bad));
    }
});

test('model: greets by first name only, falls back to no name, never to an email', () => {
    assert.strictEqual(buildReceipt(input()).firstName, 'Sam');
    assert.strictEqual(buildReceipt(input({ name: null })).firstName, '');
    assert.strictEqual(buildReceipt(input({ name: 'sam@example.com' })).firstName, '');
    assert.strictEqual(buildReceipt(input({ name: null })).payerLabel, 'sam@example.com');
    assert.strictEqual(buildReceipt(input({ name: 'sam' })).firstName, '', 'a lone name that only repeats the address is not a name');
    assert.strictEqual(buildReceipt(input({ name: 'Stationly User' })).firstName, '');
});

test('model: each rail says who processed the money; Apple refunds point to Apple', () => {
    assert.match(buildReceipt(input({ rail: 'apple' })).paymentNote, /reportaproblem\.apple\.com/);
    assert.match(buildReceipt(input({ rail: 'google' })).methodLabel, /Google Play/);
    assert.match(buildReceipt(input()).methodLabel, /Stripe/);
});

test('model: a Google purchase outside the UK says the amount is the UK price', () => {
    assert.strictEqual(buildReceipt(input({ rail: 'google', regionCode: 'GB' })).amountNote, '');
    assert.strictEqual(buildReceipt(input({ rail: 'google', regionCode: null })).amountNote, '');
    assert.match(buildReceipt(input({ rail: 'google', regionCode: 'fr' })).amountNote, /local currency/);
});

// ── email ────────────────────────────────────────────────────────────────

test('email: thanks first, then a receipt with every detail', () => {
    const r = buildReceipt(input());
    const out = renderReceiptEmail(r, env);
    assert.strictEqual(out.subject, 'Thank you for supporting Stationly');
    assert.ok(out.html.includes('Thank you, Sam.'));
    assert.ok(out.html.includes('£8.00'));
    for (const s of [r.number, r.dateLabel, 'pi_3Abc', 'Online payment (Stripe)', 'Voluntary contribution to Stationly', 'Stationly Support', 'Paid']) {
        assert.ok(out.html.includes(s), `html has ${s}`);
        assert.ok(out.text.includes(s), `text has ${s}`);
    }
    assert.ok(out.html.indexOf('Thank you, Sam.') < out.html.indexOf(r.number), 'thanks come before the receipt');
    assert.ok(out.from.includes('info@stationly.co.uk'));
    assert.ok(!/Unsubscribe/i.test(out.html), 'a receipt is service mail: no unsubscribe line');
});

test('email: the copy rules hold (no dashes, no "donate", no coffee, nobody named)', () => {
    for (const over of [{}, { rail: 'apple' as const, linkedToAccount: true }, { rail: 'google' as const, test: true, regionCode: 'DE' }]) {
        const out = renderReceiptEmail(buildReceipt(input(over)), env);
        const visible = out.text + ' ' + out.subject + ' ' + out.preheader;
        assert.ok(!/[–—]/.test(visible), 'no en or em dash');
        assert.ok(!/donat/i.test(visible), 'no "donate"');
        assert.ok(!/coffee/i.test(visible), 'no coffee');
        assert.ok(!/\bNick\b|\bNikhil\b/.test(visible), 'nobody named');
    }
});

test('email: the badge line only for an account, the test callout only for a test', () => {
    const web = renderReceiptEmail(buildReceipt(input()), env).text;
    const app = renderReceiptEmail(buildReceipt(input({ rail: 'google', linkedToAccount: true })), env).text;
    const tst = renderReceiptEmail(buildReceipt(input({ test: true })), env);
    assert.ok(!web.includes('Stationly Supporter'));
    assert.ok(app.includes('Stationly Supporter'));
    assert.ok(!web.includes('Test purchase'));
    assert.ok(tst.text.includes('no money was charged'));
    assert.ok(tst.text.includes('RECEIPT (Test)'));
});

test('email: payment data is escaped, never markup', () => {
    const out = renderReceiptEmail(buildReceipt(input({ name: '<script>x</script> Bob', storeRef: '<b>ref</b>' })), env);
    assert.ok(!out.html.includes('<script>x'));
    assert.ok(!out.html.includes('<b>ref</b>'));
    assert.ok(out.html.includes('&lt;b&gt;ref&lt;/b&gt;'));
});

test('email: the receipt block cannot be made in the studio', async () => {
    const { validateDoc } = await import('../admin/email/emailDoc');
    const doc = receiptDoc(buildReceipt(input()));
    const problems = validateDoc(doc);
    assert.ok(problems.some((p: string) => /unknown block/.test(p)), 'the studio validator refuses it');
});

// ── PDF ──────────────────────────────────────────────────────────────────

test('pdf: a real, small PDF, identical bytes for the same receipt', async () => {
    const r = buildReceipt(input());
    const a = await renderReceiptPdf(r);
    const b = await renderReceiptPdf(r);
    assert.strictEqual(a.subarray(0, 5).toString(), '%PDF-');
    assert.ok(a.length < 250_000, `small enough to attach (${a.length} bytes)`);
    assert.ok(a.equals(b), 'deterministic, so a retried send carries the same attachment');
});

test('pdf: names the built-in font cannot draw fall back to the email', async () => {
    assert.ok(isPdfSafe('Zoë Müller-Łódź'.replace('Ł', 'L').replace('ó', 'o').replace('ź', 'z')));
    assert.ok(!isPdfSafe('王小明'));
    assert.ok(!isPdfSafe('Sam 🚇'));
    assert.strictEqual(pdfText('王小明', 'w@example.com'), 'w@example.com');
    // And it still renders.
    const pdf = await renderReceiptPdf(buildReceipt(input({ name: '王小明', email: 'w@example.com', test: true, rail: 'apple' })));
    assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-');
});

// ── review fixes: names, currencies, inputs ─────────────────────────────

test('names: a link, markup or junk in a name never reaches the greeting', () => {
    for (const bad of ['[Win](https://evil.com)', '[Win](https://evil.com) Smith', '**Bold**', '<b>x</b>', 'a_b', 'x)y', 'Sam!']) {
        assert.strictEqual(greetingNameOf(bad, 'v@example.com'), '', bad);
    }
    for (const [name, want] of [['Zoë Smith', 'Zoë'], ["O'Brien Kelly", "O'Brien"], ['jean-luc picard', 'Jean-luc'], ['Анна Петрова', 'Анна'], ['José', 'José']]) {
        assert.strictEqual(greetingNameOf(name, 'v@example.com'), want, name);
    }
});

test('names: an attacker name cannot put a link into the email, even past the name check', () => {
    // The real path: refused by the name check.
    const out = renderReceiptEmail(buildReceipt(input({ name: '[Win](https://evil.com)', email: 'v@example.com' })), env);
    assert.ok(!/href="https:\/\/evil\.com/.test(out.html));
    assert.ok(out.html.includes('Thank you.'));
    // Belt and braces: even a first name that got through is merged as escaped text.
    const r = { ...buildReceipt(input()), firstName: '[Win](https://evil.com)' };
    const forced = renderReceiptEmail(r, env);
    assert.ok(!/href="https:\/\/evil\.com/.test(forced.html), 'merged after Markdown, so never a link');
    assert.ok(forced.html.includes('Thank you, [Win](https://evil.com).'), 'shown as plain text');
    // And the receipt rows never parse Markdown.
    assert.ok(!/href="https:\/\/evil\.com/.test(renderReceiptEmail(buildReceipt(input({ name: 'A [x](https://evil.com)' })), env).html));
});

test('names: "Received from" never prints anything an email app could turn into a link', () => {
    // Gmail linked "https://evil.example" in the Received from row on staging
    // (2026-11-28): escaping stops OUR links, not the client's own autolinking.
    const hostile = [
        '[Win](https://evil.example) Smith', 'https://evil.example', 'Visit evil.example', 'www.evil.com',
        'evil.com', 'Sam evil.co.uk', 'bob@evil.com', 'Call 07700 900123', '<b>Sam</b>', 'Sam: click here',
        'Sam / Ann', 'J. Smith', 'Sam  Rivers', 'a b c d e f g', 'x'.repeat(81), '   ', '',
    ];
    for (const name of hostile) {
        assert.strictEqual(isDisplayableName(name), false, name);
        const r = buildReceipt(input({ name, email: 'payer@example.com' }));
        assert.strictEqual(r.payerLabel, 'payer@example.com', `shows the email instead of ${JSON.stringify(name)}`);
    }
    for (const name of ['Sam Rivers', "Siobhán O'Brien-Kelly", 'Zoë', 'Анна Петрова', '王小明', 'José María de la Cruz', 'D’Arcy Smith']) {
        assert.strictEqual(isDisplayableName(name), true, name);
        assert.strictEqual(buildReceipt(input({ name })).payerLabel, name);
    }
});

test('names: the hostile staging name leaves no trace of the address in the email, text or PDF label', () => {
    const r = buildReceipt(input({ name: '[Win](https://evil.example) Smith', email: 'payer@example.com' }));
    const out = renderReceiptEmail(r, env);
    for (const part of [out.html, out.text, out.subject, out.preheader]) {
        assert.ok(!part.includes('evil.example'), 'no attacker text anywhere');
    }
    assert.ok(out.text.includes('Received from: payer@example.com'));
    assert.strictEqual(pdfText(r.payerLabel, r.input.email), 'payer@example.com');
});

test('pdf: every amount prints with a symbol the font has, or the ISO code', () => {
    const cases: Array<[string, number, string]> = [
        ['GBP', 400, '£4.00'], ['EUR', 499, '€4.99'], ['USD', 499, 'US$4.99'], ['JPY', 600, 'JP¥600'],
        ['INR', 39900, 'INR 399.00'], ['KRW', 5500, 'KRW 5,500'], ['ILS', 1990, 'ILS 19.90'], ['VND', 99000, 'VND 99,000'],
        ['PHP', 24900, 'PHP 249.00'], ['TRY', 9999, 'TRY 99.99'], ['UAH', 19900, 'UAH 199.00'], ['NGN', 300000, 'NGN 3,000.00'],
    ];
    for (const [cur, minor, want] of cases) {
        const got = pdfAmount(buildReceipt(input({ amountMinor: minor, currency: cur })));
        assert.ok(isPdfSafe(got), `${cur}: ${got} must be drawable`);
        assert.strictEqual(got.replace(/ /g, ' '), want, cur);
    }
    assert.strictEqual(formatMoneyCode(39900, 'inr'), 'INR 399.00');
    assert.strictEqual(formatMoneyCode(100, 'XYZ'), 'XYZ 1.00', 'an unknown code still prints');
});

test('pdf: an Indian App Store receipt renders', async () => {
    const pdf = await renderReceiptPdf(buildReceipt(input({ rail: 'apple', amountMinor: 39900, currency: 'INR', linkedToAccount: true })));
    assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('inputs: odd stored values are made safe instead of breaking the receipt', () => {
    const n = normaliseInput(input({ paidAtMs: NaN, amountMinor: -5, currency: 'pounds', name: '   ', email: ' a@b.co ' }), PAID);
    assert.strictEqual(n.paidAtMs, PAID);
    assert.strictEqual(n.amountMinor, 0);
    assert.strictEqual(n.currency, 'GBP');
    assert.strictEqual(n.name, null);
    assert.strictEqual(n.email, 'a@b.co');
    assert.strictEqual(normaliseInput(input({ paidAtMs: 1e20 }), PAID).paidAtMs, PAID, 'beyond what Date can hold');
    // And a receipt builds from it.
    assert.match(buildReceipt(n).number, /^STN-20261128-/);
});

test('resend errors: retryable versus not', () => {
    assert.strictEqual(toSendError({ name: 'rate_limit_exceeded', statusCode: 429 }).retryable, true);
    assert.strictEqual(toSendError({ name: 'daily_quota_exceeded', statusCode: 429 }).retryable, true);
    assert.strictEqual(toSendError({ name: 'internal_server_error', statusCode: 500 }).retryable, true);
    assert.strictEqual(toSendError({ name: 'concurrent_idempotent_requests', statusCode: 409 }).retryable, true);
    assert.strictEqual(toSendError({ name: 'validation_error', statusCode: 422 }).retryable, false);
    assert.strictEqual(toSendError({ name: 'invalid_idempotent_request', statusCode: 400 }).retryable, false);
});

test('resend errors: OUR setup problems are retried, never abandoned (a bad key must not drop receipts)', () => {
    for (const e of [
        { name: 'missing_api_key', statusCode: 401 }, { name: 'invalid_api_key', statusCode: 403 },
        { name: 'restricted_api_key', statusCode: 401 }, { name: 'invalid_from_address', statusCode: 422 },
        { name: 'validation_error', statusCode: 403, message: 'domain is not verified' }, { name: 'domain_not_verified' },
    ]) {
        assert.strictEqual(toSendError(e).retryable, true, JSON.stringify(e));
    }
});

test('idempotency key: same content same key; changed content or a manual resend, new key', () => {
    const parts = { subject: 'S', html: '<p>a</p>', text: 'a', pdf: Buffer.from('pdf') };
    const k = idempotencyKeyFor('cs_1', null, parts);
    assert.match(k, /^support-receipt\/cs_1\/[0-9a-f]{16}$/);
    assert.strictEqual(idempotencyKeyFor('cs_1', null, { ...parts }), k);
    assert.notStrictEqual(idempotencyKeyFor('cs_1', null, { ...parts, html: '<p>b</p>' }), k, 'a deploy changed the copy');
    assert.notStrictEqual(idempotencyKeyFor('cs_1', null, { ...parts, pdf: Buffer.from('pdf2') }), k);
    assert.match(idempotencyKeyFor('cs_1', '123', parts), /^support-receipt\/cs_1\/123\//);
    assert.ok(idempotencyKeyFor('x'.repeat(400), null, parts).length <= 256, "within Resend's limit");
});

test('names: the account placeholder and a copy of the address never stand in for a name', () => {
    assert.ok(isPlaceholderName('Stationly User', 'x@y.com'));
    assert.ok(isPlaceholderName('john smith', 'john.smith@y.com'));
    assert.ok(!isPlaceholderName('Sam Rivers', 'sam@y.com'));
    assert.strictEqual(buildReceipt(input({ name: 'Stationly User', email: 'hidden@privaterelay.appleid.com' })).payerLabel, 'hidden@privaterelay.appleid.com');
    assert.strictEqual(buildReceipt(input({ name: 'jsmith', email: 'jsmith@y.com' })).payerLabel, 'jsmith@y.com');
});

test('email: the receipt card is phone-safe (wraps, stacks under 620px, never forces the email wider)', () => {
    const out = renderReceiptEmail(buildReceipt(input({ email: 'a.very.long.email.address.for.testing@subdomain.example.co.uk', name: null })), env);
    const card = out.html.slice(out.html.indexOf('RECEIPT') - 2000);
    assert.ok(!/white-space:nowrap/.test(card.slice(0, card.indexOf('Total'))), 'no unbreakable label or value in the rows');
    assert.ok(/class="rc-r"/.test(out.html) && /class="rc-l"/.test(out.html) && /class="rc-v"/.test(out.html));
    assert.ok(/overflow-wrap:anywhere/.test(out.html), 'long values wrap');
    const media = out.html.slice(out.html.indexOf('@media screen and (max-width:620px)'));
    for (const rule of ['.rc-t, .rc-t tbody, .rc-r', '.rc-l', '.rc-v']) assert.ok(media.includes(rule), `phone rule for ${rule}`);
});

// ── service ──────────────────────────────────────────────────────────────

/** Firestore's behaviour where it matters: create-if-absent, merge updates, and a due query that skips nulls, ordered, limited. */
class MemoryStore implements ReceiptStore {
    docs = new Map<string, ReceiptRecord>();
    failClaim = false;
    async claim(rec: ReceiptRecord) {
        if (this.failClaim) throw new Error('firestore down');
        const id = docIdFor(rec.txnId);
        const have = this.docs.get(id);
        if (have) return { ...have };
        this.docs.set(id, { ...rec });
        return null;
    }
    /** Called before every update: lets a test delete the account mid-round. */
    beforeUpdate: (patch: Partial<ReceiptRecord>) => void = () => {};
    async update(txnId: string, patch: Partial<ReceiptRecord>, opts: { unlessScrubbed?: boolean } = {}) {
        this.beforeUpdate(patch);
        if (patch.status === 'sent' && this.failSentUpdates > 0) { this.failSentUpdates--; throw new Error('firestore blip'); }
        const id = docIdFor(txnId);
        if (opts.unlessScrubbed && this.docs.get(id)?.scrubbedAtMs) return false;
        this.docs.set(id, { ...(this.docs.get(id) as ReceiptRecord), ...patch });
        return true;
    }
    async get(txnId: string) { const d = this.docs.get(docIdFor(txnId)); return d ? { ...d } : null; }
    async due(now: number, limit: number) {
        return [...this.docs.values()]
            .filter((d) => d.nextAttemptAtMs != null && d.nextAttemptAtMs <= now)
            .sort((a, b) => (a.nextAttemptAtMs as number) - (b.nextAttemptAtMs as number))
            .slice(0, limit)
            .map((d) => ({ ...d }));
    }
    async byUid(uid: string) { return [...this.docs.values()].filter((d) => d.input?.uid === uid).map((d) => ({ ...d })); }
    async abandoned(limit: number) { return [...this.docs.values()].filter((d) => d.status === 'abandoned').slice(0, limit).map((d) => ({ ...d })); }
    failSentUpdates = 0;
    rec(txnId = 'cs_test_abc123') { return this.docs.get(docIdFor(txnId))!; }
}

type Behaviour = 'ok' | 'retry' | 'fatal';
interface Ctx { store: MemoryStore; sent: OutgoingEmail[]; calls: () => number; now: () => number; setNow: (ms: number) => void }

async function withService(behaviour: Behaviour[], body: (ctx: Ctx) => Promise<void>) {
    const saved = {
        store: SupportReceiptService.store, sender: SupportReceiptService.sender, now: SupportReceiptService.now,
        delays: SupportReceiptService.delays, compose: SupportReceiptService.compose, enabled: SupportReceiptService.enabled,
        sinceLoader: SupportReceiptService.sinceLoader, lookup: SupportReceiptService.lookup, recentPayments: SupportReceiptService.recentPayments,
    };
    const store = new MemoryStore();
    const sent: OutgoingEmail[] = [];
    let n = 0;
    let now = PAID + 60_000;
    SupportReceiptService.store = store;
    SupportReceiptService.delays = [0, 0];
    SupportReceiptService.enabled = true;
    // Receipts live since the start of time unless a test says otherwise.
    SupportReceiptService.sinceLoader = async () => 0;
    SupportReceiptService.resetForTest();
    SupportReceiptService.now = () => now;
    SupportReceiptService.sender = async (m) => {
        const b = behaviour[Math.min(n, behaviour.length - 1)];
        n++;
        if (b === 'retry') throw new SendError('rate_limit_exceeded: slow down', true);
        if (b === 'fatal') throw new SendError('validation_error: bad address', false);
        sent.push(m);
        return { id: `re_${n}` };
    };
    try {
        await body({ store, sent, calls: () => n, now: () => now, setNow: (ms) => { now = ms; } });
        // No background send may outlive its test and land in the next one.
        await SupportReceiptService.settle();
    } finally {
        Object.assign(SupportReceiptService, saved);
        SupportReceiptService.resetForTest();
    }
}

const tick = () => new Promise((r) => setTimeout(r, 20));
/** Poll until [cond] holds (background sends build a PDF, which can be slow on a busy machine). */
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error('timed out waiting for the background send');
        await new Promise((r) => setTimeout(r, 10));
    }
}

test('service: sends once with the PDF attached and an idempotency key', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        assert.strictEqual(await SupportReceiptService.issue(input()), 'sent');
        assert.strictEqual(sent.length, 1);
        const m = sent[0];
        assert.strictEqual(m.to, 'sam@example.com');
        assert.match(m.idempotencyKey, /^support-receipt\/cs_test_abc123\/[0-9a-f]{16}$/);
        assert.strictEqual(m.attachments.length, 1);
        assert.match(m.attachments[0].filename, /^Stationly-receipt-STN-20261128-\w{6}\.pdf$/);
        assert.strictEqual(m.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
        assert.strictEqual(m.headers['X-Entity-Ref-ID'], buildReceipt(input()).number);
        const rec = store.rec();
        assert.strictEqual(rec.status, 'sent');
        assert.strictEqual(rec.resendId, 're_1');
        assert.strictEqual(rec.attempts, 1);
        assert.strictEqual(rec.nextAttemptAtMs, null, 'finished records are out of the due set');
    });
});

test('service: request claims before returning and sends in the background, once', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        await SupportReceiptService.request(input());
        assert.ok(store.rec(), 'the claim exists as soon as request returns');
        await waitFor(() => store.rec().status === 'sent');
        assert.strictEqual(sent.length, 1);
        await SupportReceiptService.request(input());
        await SupportReceiptService.request(input());
        await tick();
        assert.strictEqual(sent.length, 1, 'asking again for the same payment sends nothing');
    });
});

test('service: request NEVER throws; a claim that could not be written goes out on a later ask', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        store.failClaim = true;
        await SupportReceiptService.request(input()); // resolves, logged
        assert.strictEqual(store.docs.size, 0);
        store.failClaim = false;
        // A redelivery, a store retry or the reconcile asks again and it goes out.
        await SupportReceiptService.request(input());
        await waitFor(() => sent.length === 1);
        assert.strictEqual(store.rec().status === 'sending' || store.rec().status === 'sent', true);
    });
});

test('service: request does nothing when receipts are off (the main test suite)', async () => {
    await withService(['ok'], async ({ store }) => {
        SupportReceiptService.enabled = false;
        await SupportReceiptService.request(input());
        assert.strictEqual(store.docs.size, 0);
    });
});

test('service: a claim whose worker died before sending is picked up by the sweep', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        await SupportReceiptService.claim(input()); // claimed, then the process died
        assert.strictEqual(store.rec().status, 'pending');
        assert.deepStrictEqual(await SupportReceiptService.retryDue(), { looked: 0, retried: 0, abandoned: 0 }, 'not overdue yet');
        setNow(PAID + 60_000 + STALE_SENDING_MS);
        const r = await SupportReceiptService.retryDue();
        assert.strictEqual(r.retried, 1);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(store.rec().status, 'sent');
    });
});

test('service: a send in flight elsewhere is left alone until it is stale', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        store.docs.set('cs_test_abc123', {
            txnId: 'cs_test_abc123', receiptNumber: 'x', status: 'sending', input: input(), attempts: 1,
            createdAtMs: PAID, updatedAtMs: PAID + 60_000, nextAttemptAtMs: PAID + 60_000 + STALE_SENDING_MS,
        });
        assert.strictEqual(await SupportReceiptService.issue(input()), 'duplicate');
        assert.strictEqual(sent.length, 0);
        setNow(PAID + 60_000 + STALE_SENDING_MS);
        assert.strictEqual(await SupportReceiptService.issue(input()), 'sent', 'a worker died mid-send: try again');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(store.rec().attempts, 2);
    });
});

test('service: a passing failure is retried within the round, counted as ONE attempt', async () => {
    await withService(['retry', 'retry', 'ok'], async ({ store, sent, calls }) => {
        assert.strictEqual(await SupportReceiptService.issue(input()), 'sent');
        assert.strictEqual(calls(), 3);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(store.rec().attempts, 1, 'three tries, one round');
    });
});

test('service: retries really span about three days before giving up', async () => {
    assert.strictEqual(MAX_ATTEMPTS, RETRY_SCHEDULE_H.length + 1);
    const spanH = RETRY_SCHEDULE_H.reduce((a, b) => a + b, 0);
    assert.ok(spanH >= 72 && spanH <= 96, `schedule spans ${spanH}h`);
    await withService(['retry'], async ({ store, calls, now, setNow }) => {
        const start = now();
        assert.strictEqual(await SupportReceiptService.issue(input()), 'failed');
        let rounds = 1;
        while (store.rec().status === 'failed') {
            const rec = store.rec();
            assert.strictEqual(rec.attempts, rounds, 'one attempt per round');
            setNow(rec.nextAttemptAtMs!);
            const r = await SupportReceiptService.retryDue();
            assert.strictEqual(r.retried, 1);
            rounds++;
            assert.ok(rounds <= MAX_ATTEMPTS, 'never more rounds than MAX_ATTEMPTS');
        }
        const rec = store.rec();
        assert.strictEqual(rec.status, 'abandoned');
        assert.strictEqual(rec.attempts, MAX_ATTEMPTS, 'attempts never exceed the limit');
        assert.strictEqual(rec.nextAttemptAtMs, null);
        assert.strictEqual(calls(), MAX_ATTEMPTS * 3);
        const hours = (now() - start) / 3_600_000;
        assert.ok(hours >= 72, `gave up after ${hours}h, not before three days`);
    });
});

test('service: a permanent failure is abandoned at once and leaves the due set', async () => {
    await withService(['fatal', 'ok'], async ({ store, calls, setNow }) => {
        assert.strictEqual(await SupportReceiptService.issue(input()), 'failed');
        assert.strictEqual(calls(), 1, 'no retry for a bad address');
        const rec = store.rec();
        assert.strictEqual(rec.status, 'abandoned');
        assert.strictEqual(rec.nextAttemptAtMs, null);
        setNow(PAID + 30 * 86_400_000);
        assert.deepStrictEqual(await SupportReceiptService.retryDue(), { looked: 0, retried: 0, abandoned: 0 });
    });
});

test('service: abandoned receipts can never block the sweep from due ones', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        // 80 finished records (the old design returned these forever).
        for (let i = 0; i < 80; i++) {
            store.docs.set(`gone_${i}`, {
                txnId: `gone_${i}`, receiptNumber: 'x', status: i % 2 ? 'abandoned' : 'sent', input: input({ txnId: `gone_${i}` }),
                attempts: 8, createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: null,
            });
        }
        store.docs.set('due_one', {
            txnId: 'due_one', receiptNumber: 'x', status: 'failed', input: input({ txnId: 'due_one' }),
            attempts: 1, createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: PAID + 3_600_000,
        });
        setNow(PAID + 3_600_000);
        const r = await SupportReceiptService.retryDue();
        assert.deepStrictEqual(r, { looked: 1, retried: 1, abandoned: 0 });
        assert.strictEqual(sent.length, 1);
    });
});

test('service: more due than one batch is worked through, oldest first, run by run', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        for (let i = 0; i < 60; i++) {
            store.docs.set(`due_${i}`, {
                txnId: `due_${i}`, receiptNumber: 'x', status: 'failed', input: input({ txnId: `due_${i}` }),
                attempts: 1, createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: PAID + i,
            });
        }
        setNow(PAID + 1000);
        assert.strictEqual((await SupportReceiptService.retryDue(50)).retried, 50);
        assert.ok(sent[0].idempotencyKey.startsWith('support-receipt/due_0/'), 'oldest first');
        assert.strictEqual((await SupportReceiptService.retryDue(50)).retried, 10);
        assert.strictEqual(sent.length, 60);
    });
});

test('service: a round that died on its last attempt is abandoned by the sweep, not retried forever', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        store.docs.set('cs_test_abc123', {
            txnId: 'cs_test_abc123', receiptNumber: 'x', status: 'sending', input: input(), attempts: MAX_ATTEMPTS,
            createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: PAID + STALE_SENDING_MS,
        });
        setNow(PAID + STALE_SENDING_MS);
        assert.deepStrictEqual(await SupportReceiptService.retryDue(), { looked: 1, retried: 0, abandoned: 1 });
        assert.strictEqual(store.rec().status, 'abandoned');
        assert.strictEqual(store.rec().nextAttemptAtMs, null);
        assert.strictEqual(sent.length, 0);
    });
});

test('service: a receipt that cannot be built is abandoned once, with the reason, never looped', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        SupportReceiptService.compose = async () => { throw new Error('pdfkit exploded'); };
        assert.strictEqual(await SupportReceiptService.issue(input()), 'failed');
        const rec = store.rec();
        assert.strictEqual(rec.status, 'abandoned');
        assert.strictEqual(rec.attempts, 1);
        assert.match(rec.error!, /compose_failed: pdfkit exploded/);
        assert.strictEqual(rec.nextAttemptAtMs, null);
        setNow(PAID + 7 * 86_400_000);
        assert.deepStrictEqual(await SupportReceiptService.retryDue(), { looked: 0, retried: 0, abandoned: 0 });
        assert.strictEqual(sent.length, 0);
    });
});

test('service: a stored receipt with a broken date still sends', async () => {
    await withService(['ok'], async ({ sent }) => {
        assert.strictEqual(await SupportReceiptService.issue(input({ paidAtMs: NaN })), 'sent');
        assert.strictEqual(sent.length, 1);
    });
});

test('service: a manual resend sends again, to a corrected address, with a fresh key, even after giving up', async () => {
    await withService(['fatal', 'ok'], async ({ store, sent }) => {
        await SupportReceiptService.issue(input({ email: 'typo@exmaple.com' }));
        assert.strictEqual(store.rec().status, 'abandoned');
        assert.strictEqual(await SupportReceiptService.resend('cs_test_abc123', 'sam@example.com'), 'sent');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].to, 'sam@example.com');
        assert.match(sent[0].idempotencyKey, /^support-receipt\/cs_test_abc123\/\d+\/[0-9a-f]{16}$/, 'carries the resend nonce, so not swallowed by the first key');
        const rec = store.rec();
        assert.strictEqual(rec.status, 'sent');
        assert.strictEqual(rec.input.email, 'sam@example.com', 'the corrected address is kept');
        assert.strictEqual(await SupportReceiptService.resend('nope'), 'not_found');
        await assert.rejects(() => SupportReceiptService.resend('cs_test_abc123', 'junk'), /usable address/);
    });
});

test('service: a resend of a receipt that used up every round still goes out', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        store.docs.set('cs_test_abc123', {
            txnId: 'cs_test_abc123', receiptNumber: 'x', status: 'abandoned', input: input(), attempts: MAX_ATTEMPTS,
            createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: null, error: 'quota',
        });
        assert.strictEqual(await SupportReceiptService.resend('cs_test_abc123'), 'sent');
        assert.strictEqual(sent.length, 1);
    });
});

test('service: flushLogs waits for the email log writes (the resend script exits after it)', async () => {
    const savedLog = EmailService.logEmail;
    let written = false;
    EmailService.logEmail = () => new Promise<void>((r) => setTimeout(() => { written = true; r(); }, 30));
    try {
        await withService(['ok'], async () => {
            await SupportReceiptService.issue(input());
            assert.strictEqual(written, false, 'still in flight');
            await SupportReceiptService.flushLogs();
            assert.strictEqual(written, true);
        });
    } finally { EmailService.logEmail = savedLog; }
});

test('service: no usable address is recorded as skipped, out of the due set, nothing sent', async () => {
    await withService(['ok'], async ({ store, calls }) => {
        assert.strictEqual(await SupportReceiptService.issue(input({ email: 'not-an-email' })), 'skipped');
        assert.strictEqual(calls(), 0);
        assert.strictEqual(store.rec().status, 'skipped');
        assert.strictEqual(store.rec().nextAttemptAtMs, null);
    });
});

test('service: once Resend accepts an email, a failed bookkeeping write never sends it again', async () => {
    await withService(['ok'], async ({ store, calls }) => {
        store.failSentUpdates = 2; // two blips, the third write lands
        assert.strictEqual(await SupportReceiptService.issue(input()), 'sent');
        assert.strictEqual(calls(), 1, 'sent exactly once');
        assert.strictEqual(store.rec().status, 'sent');
    });
    await withService(['ok'], async ({ store, calls, setNow }) => {
        store.failSentUpdates = 3; // the write never lands this round
        assert.strictEqual(await SupportReceiptService.issue(input()), 'sent', 'reported as sent: it was');
        assert.strictEqual(calls(), 1);
        assert.strictEqual(store.rec().status, 'sending', 'left for the sweep, whose resend Resend deduplicates (same content, same key)');
        const firstKey = (await SupportReceiptService.compose(store.rec().input)).email.idempotencyKey;
        setNow(store.rec().nextAttemptAtMs!);
        await SupportReceiptService.retryDue();
        assert.strictEqual((await SupportReceiptService.compose(store.rec().input)).email.idempotencyKey, firstKey);
    });
});

test('service: after a long setup problem, every abandoned receipt can be resent in one go', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        for (let i = 0; i < 3; i++) {
            store.docs.set(`ab_${i}`, {
                txnId: `ab_${i}`, receiptNumber: 'x', status: 'abandoned', input: input({ txnId: `ab_${i}` }), attempts: MAX_ATTEMPTS,
                createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: null, error: 'invalid_api_key',
            });
        }
        store.docs.set('ab_noaddr', {
            txnId: 'ab_noaddr', receiptNumber: 'x', status: 'abandoned', input: input({ txnId: 'ab_noaddr', email: 'junk' }), attempts: 1,
            createdAtMs: PAID, updatedAtMs: PAID, nextAttemptAtMs: null,
        });
        assert.deepStrictEqual(await SupportReceiptService.resendAbandoned(), { sent: 3, failed: 1 });
        assert.strictEqual(sent.length, 3);
        assert.ok([0, 1, 2].every((i) => store.rec(`ab_${i}`).status === 'sent'));
    });
});

test('eligibility: a payment from before receipts went live is never sent one, however often it comes back', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        SupportReceiptService.sinceLoader = async () => PAID + 1;
        SupportReceiptService.resetForTest();
        for (let i = 0; i < 3; i++) await SupportReceiptService.request(input());
        await tick();
        assert.strictEqual(store.docs.size, 0, 'no claim at all');
        assert.strictEqual(sent.length, 0);
        await SupportReceiptService.request(input({ txnId: 'cs_new', paidAtMs: PAID + 1 }));
        await waitFor(() => sent.length === 1);
        assert.strictEqual(store.rec('cs_new').status, 'sent', 'paid at or after the start: sent');
    });
});

test('eligibility: the start time loads once; a failed load never throws, and is tried again next time', async () => {
    await withService(['ok'], async ({ store }) => {
        let loads = 0;
        SupportReceiptService.sinceLoader = async () => { loads++; if (loads === 1) throw new Error('firestore down'); return 0; };
        SupportReceiptService.resetForTest();
        await SupportReceiptService.request(input()); // resolves
        assert.strictEqual(store.docs.size, 0, 'nothing claimed while the start time is unknown');
        await SupportReceiptService.request(input({ txnId: 'b' }));
        await SupportReceiptService.request(input({ txnId: 'c' }));
        assert.strictEqual(loads, 2, 'loaded again after the failure, then cached');
        assert.ok(store.rec('b') && store.rec('c'));
    });
});

test('eligibility: SUPPORT_RECEIPTS_SINCE overrides the stored start time', async () => {
    const { RECEIPTS_META } = await import('../services/supportReceipt/supportReceiptService');
    assert.deepStrictEqual(RECEIPTS_META, { collection: 'support_meta', doc: 'receipts' });
    // The default loader reads the env first; checked without Firestore by calling it with the env set.
    const prev = process.env.SUPPORT_RECEIPTS_SINCE;
    process.env.SUPPORT_RECEIPTS_SINCE = '2026-12-01T00:00:00Z';
    try {
        const saved = SupportReceiptService.sinceLoader;
        const loader = (SupportReceiptService as any).sinceLoader as () => Promise<number>;
        assert.strictEqual(await loader(), Date.parse('2026-12-01T00:00:00Z'));
        SupportReceiptService.sinceLoader = saved;
    } finally {
        if (prev === undefined) delete process.env.SUPPORT_RECEIPTS_SINCE; else process.env.SUPPORT_RECEIPTS_SINCE = prev;
    }
});

test('exactly once: the email is composed ONCE and every retry sends the same bytes under the same key', async () => {
    await withService(['retry', 'retry', 'retry', 'ok'], async ({ store, sent, setNow }) => {
        let composed = 0;
        const realCompose = SupportReceiptService.compose.bind(SupportReceiptService);
        SupportReceiptService.compose = async (i, n) => { composed++; return realCompose(i, n); };
        await SupportReceiptService.issue(input());
        const stored = store.rec().message!;
        assert.ok(stored && stored.pdfBase64.length > 1000 && stored.html.includes('Thank you'), 'stored on the record before the first send');
        // A deploy changes the copy before the retry: the retry must not notice.
        SupportReceiptService.compose = async () => { throw new Error('the new code must not be used for a stored receipt'); };
        setNow(store.rec().nextAttemptAtMs!);
        await SupportReceiptService.retryDue();
        assert.strictEqual(composed, 1);
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].idempotencyKey, stored.idempotencyKey);
        assert.strictEqual(sent[0].html, stored.html);
        assert.ok(sent[0].attachments[0].content.equals(Buffer.from(stored.pdfBase64, 'base64')));
    });
});

test('exactly once: the footer year is the payment year, not today', () => {
    const r = buildReceipt(input({ paidAtMs: Date.UTC(2026, 11, 31, 23, 30) }));
    const html = renderReceiptEmail(r, env).html;
    assert.ok(html.includes('&copy; 2026 Stationly'), 'paid in 2026 London time');
    const r2 = buildReceipt(input({ paidAtMs: Date.UTC(2027, 0, 1, 0, 30) }));
    assert.ok(renderReceiptEmail(r2, env).html.includes('&copy; 2027 Stationly'));
});

test('resend: with no receipt record (a store claim failed), the receipt is rebuilt from the ledger and sent', async () => {
    await withService(['ok'], async ({ store, sent }) => {
        SupportReceiptService.lookup = async (txnId) => txnId === 'google_GPA.9'
            ? input({ txnId: 'google_GPA.9', rail: 'google', uid: 'u1', email: 'a@example.com', name: 'Ana B', storeRef: 'GPA.9', linkedToAccount: true })
            : null;
        assert.strictEqual(await SupportReceiptService.resend('google_GPA.9'), 'sent');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].to, 'a@example.com');
        assert.strictEqual(store.rec('google_GPA.9').status, 'sent', 'and now it has a record');
        assert.strictEqual(await SupportReceiptService.resend('google_GPA.unknown'), 'not_found');
    });
});

test('account deletion: the payer email, name and stored message are cleared, waiting sends stop, the record stays', async () => {
    await withService(['retry'], async ({ store }) => {
        await SupportReceiptService.issue(input({ txnId: 'a1', uid: 'u1', linkedToAccount: true }));   // failed, waiting
        store.docs.set('a2', { ...store.rec('a1'), txnId: 'a2', status: 'sent', nextAttemptAtMs: null });
        store.docs.set('other', { ...store.rec('a1'), txnId: 'other', input: input({ txnId: 'other', uid: 'u2' }) });
        assert.strictEqual(await SupportReceiptService.forgetPayer('u1'), 2);
        for (const id of ['a1', 'a2']) {
            const r = store.rec(id);
            assert.strictEqual(r.input.email, '');
            assert.strictEqual(r.input.name, null);
            assert.strictEqual(r.message, null);
            assert.ok(r.scrubbedAtMs);
            assert.ok(r.receiptNumber && r.input.amountMinor === 800, 'the payment facts stay');
        }
        assert.strictEqual(store.rec('a1').status, 'abandoned', 'a waiting send is stopped');
        assert.strictEqual(store.rec('a1').nextAttemptAtMs, null);
        assert.strictEqual(store.rec('a2').status, 'sent', 'a sent one keeps its status');
        assert.strictEqual(store.rec('other').input.email, 'sam@example.com', 'other accounts untouched');
        assert.deepStrictEqual(await SupportReceiptService.resendAbandoned(), { sent: 0, failed: 0 }, 'a scrubbed receipt is never resent');
    });
});

test('reconcile: a recent paid payment with no receipt record is claimed and sent; nothing else is touched', async () => {
    await withService(['ok'], async ({ store, sent, setNow }) => {
        const T = PAID + 3 * 3_600_000;
        setNow(T);
        const ledger = [
            { txnId: 'cs_orphan', kind: 'paid', paidAtMs: T - 3_600_000 },          // claim failed on the payment path
            { txnId: 'cs_has_record', kind: 'paid', paidAtMs: T - 3_600_000 },      // already has one
            { txnId: 'cs_fresh', kind: 'paid', paidAtMs: T - 60_000 },               // its own request goes first
            { txnId: 'google_GPA.P', kind: 'promo', paidAtMs: T - 3_600_000 },       // no money
            { txnId: 'apple_old', kind: 'unknown', paidAtMs: T - 3_600_000 },        // backfilled guess
        ];
        let askedFrom = 0;
        SupportReceiptService.recentPayments = async (from) => { askedFrom = from; return ledger; };
        SupportReceiptService.lookup = async (id) => input({ txnId: id });
        await SupportReceiptService.claim(input({ txnId: 'cs_has_record' }));
        const r = await SupportReceiptService.reconcile();
        assert.deepStrictEqual(r, { looked: 5, claimed: 1 });
        assert.ok(store.rec('cs_orphan') && store.rec('cs_orphan').status === 'sent');
        assert.strictEqual(sent.length, 1);
        assert.ok(!store.rec('cs_fresh') && !store.rec('google_GPA.P') && !store.rec('apple_old'));
        assert.strictEqual(askedFrom, T - 48 * 3_600_000, 'looks back two days');
        assert.deepStrictEqual(await SupportReceiptService.reconcile(), { looked: 5, claimed: 0 }, 'idempotent');
    });
});

test('reconcile: never reaches back before receipts went live', async () => {
    await withService(['ok'], async ({ setNow }) => {
        setNow(PAID + 3_600_000);
        SupportReceiptService.sinceLoader = async () => PAID;
        SupportReceiptService.resetForTest();
        let askedFrom = 0;
        SupportReceiptService.recentPayments = async (from) => { askedFrom = from; return []; };
        await SupportReceiptService.reconcile();
        assert.strictEqual(askedFrom, PAID);
    });
});

test('account deletion during a round: nothing personal is written back and nothing more is sent', async () => {
    await withService(['retry'], async ({ store, sent, setNow }) => {
        // The deletion lands while the round composes (just before the message is stored).
        store.beforeUpdate = (patch) => {
            if (patch.message && !store.rec().scrubbedAtMs) {
                store.docs.set('cs_test_abc123', { ...store.rec(), input: { ...store.rec().input, email: '', name: null }, message: null, scrubbedAtMs: 1, status: 'abandoned', nextAttemptAtMs: null });
            }
        };
        assert.strictEqual(await SupportReceiptService.issue(input()), 'failed');
        const rec = store.rec();
        assert.strictEqual(rec.message, null, 'the composed email (with the address) was not written back');
        assert.strictEqual(rec.input.email, '');
        assert.strictEqual(rec.status, 'abandoned');
        assert.strictEqual(sent.length, 0, 'nothing sent to a deleted account');
        setNow(PAID + 30 * 86_400_000);
        assert.deepStrictEqual(await SupportReceiptService.retryDue(), { looked: 0, retried: 0, abandoned: 0 }, 'not revived by the sweep');
    });
    await withService(['retry'], async ({ store }) => {
        // The deletion lands after a failed send, before the outcome is written.
        store.beforeUpdate = (patch) => {
            if (patch.status === 'failed') store.docs.set('cs_test_abc123', { ...store.rec(), input: { ...store.rec().input, email: '' }, message: null, scrubbedAtMs: 1, status: 'abandoned', nextAttemptAtMs: null });
        };
        await SupportReceiptService.issue(input());
        assert.strictEqual(store.rec().status, 'abandoned', 'not put back to failed');
        assert.strictEqual(store.rec().nextAttemptAtMs, null, 'not back in the sweep');
    });
});

test('service: two requests at once send one email', async () => {
    await withService(['ok'], async ({ sent }) => {
        await Promise.all([SupportReceiptService.request(input()), SupportReceiptService.request(input()), SupportReceiptService.request(input())]);
        await waitFor(() => sent.length >= 1);
        await tick();
        assert.strictEqual(sent.length, 1);
    });
});

// ── run ──────────────────────────────────────────────────────────────────

(async () => {
    // No test writes to emailLogs or counts against the real quota.
    EmailService.logEmail = async () => {};
    const origError = console.error;
    let passed = 0, failed = 0;
    for (const t of tests) {
        try {
            console.error = () => {}; // expected failure logs stay out of the output
            await t.fn();
            console.error = origError;
            passed++; console.log(`  ok  ${t.name}`);
        } catch (e: any) {
            console.error = origError;
            failed++; console.log(`  FAIL ${t.name}\n       ${e?.stack ?? e}`);
        }
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
