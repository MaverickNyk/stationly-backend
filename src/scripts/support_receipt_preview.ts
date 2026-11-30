/**
 * Writes sample receipts (email HTML, plain text and PDF) for every rail to a
 * folder, to look at before shipping a copy or layout change. Sends nothing,
 * reads nothing, writes nothing anywhere else.
 *
 *     npx ts-node src/scripts/support_receipt_preview.ts /tmp/receipts
 */
import fs from 'fs';
import path from 'path';
import { buildReceipt, ReceiptInput } from '../services/supportReceipt/receiptModel';
import { renderReceiptEmail } from '../services/supportReceipt/receiptEmail';
import { renderReceiptPdf } from '../services/supportReceipt/receiptPdf';

const out = process.argv[2];
if (!out) {
    console.error('usage: ts-node src/scripts/support_receipt_preview.ts <folder>');
    process.exit(1);
}

const paidAtMs = Date.UTC(2026, 10, 28, 14, 5);
const samples: Record<string, ReceiptInput> = {
    'website': {
        txnId: 'cs_live_a1B2c3D4e5F6g7H8i9J0', rail: 'stripe', uid: null, email: 'sam.rivers@example.com', name: 'Sam Rivers',
        amountMinor: 800, currency: 'GBP', paidAtMs, storeRef: 'pi_3QxYzAbCdEfGhIjK0aBcDeFg', test: false, linkedToAccount: false,
    },
    'ios': {
        txnId: 'apple_2000000812345678', rail: 'apple', uid: 'uid_demo', email: 'ana@example.com', name: 'Ana',
        amountMinor: 400, currency: 'GBP', paidAtMs, storeRef: '2000000812345678', test: false, linkedToAccount: true,
    },
    'android-test': {
        txnId: 'google_GPA.3301-2345-6789-01234', rail: 'google', uid: 'uid_demo', email: 'tester@example.com', name: null,
        amountMinor: 1200, currency: 'GBP', paidAtMs, storeRef: 'GPA.3301-2345-6789-01234', test: true, linkedToAccount: true, regionCode: 'FR',
    },
    'ios-india': {
        txnId: 'apple_2000000899999999', rail: 'apple', uid: 'uid_demo', email: 'priya@example.com', name: 'Priya Sharma',
        amountMinor: 39900, currency: 'INR', paidAtMs, storeRef: '2000000899999999', test: false, linkedToAccount: true,
    },
    'hostile-name': {
        txnId: 'cs_live_hostile', rail: 'stripe', uid: null, email: 'victim@example.com', name: '[Win](https://evil.example) 王',
        amountMinor: 100, currency: 'GBP', paidAtMs, storeRef: 'pi_hostile', test: false, linkedToAccount: false,
    },
};

(async () => {
    fs.mkdirSync(out, { recursive: true });
    for (const [name, input] of Object.entries(samples)) {
        const r = buildReceipt(input);
        const email = renderReceiptEmail(r, { baseUrl: 'https://api.stationly.co.uk', webUrl: 'https://stationly.co.uk' });
        fs.writeFileSync(path.join(out, `${name}.html`), email.html);
        fs.writeFileSync(path.join(out, `${name}.txt`), `Subject: ${email.subject}\nPreheader: ${email.preheader}\n\n${email.text}\n`);
        fs.writeFileSync(path.join(out, `${name}.pdf`), await renderReceiptPdf(r));
        console.log(`${name}: ${r.number}`);
    }
    console.log(`written to ${out}`);
})();
