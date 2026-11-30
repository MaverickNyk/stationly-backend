/**
 * Send a support receipt again, by hand.
 *
 *     node dist/scripts/support_receipt_resend.js <txnId> [new-email]
 *     npx ts-node src/scripts/support_receipt_resend.ts <txnId> [new-email]
 *     node dist/scripts/support_receipt_resend.js --abandoned [limit]
 *
 * <txnId> is the ledger id (the `support_receipts` document id): a Stripe
 * `cs_...` session, `apple_<id>` or `google_<orderId>`. With [new-email] the
 * stored address is corrected first. Uses the environment's Firebase and
 * Resend credentials, so run it on the server for that environment.
 */
import 'dotenv/config';
import { SupportReceiptService } from '../services/supportReceipt/supportReceiptService';
import { maskEmail } from '../services/supportReceipt/receiptModel';

(async () => {
    const args = process.argv.slice(2);
    if (args[0] === '--abandoned') {
        // Every receipt that was given up on (e.g. after a long setup problem).
        const out = await SupportReceiptService.resendAbandoned(Number(args[1]) || 100);
        await SupportReceiptService.flushLogs();
        console.log(`abandoned receipts: ${out.sent} sent, ${out.failed} failed`);
        process.exit(out.failed ? 1 : 0);
    }
    const [txnId, email] = args;
    if (!txnId) {
        console.error('usage: support_receipt_resend <txnId> [new-email] | --abandoned [limit]');
        process.exit(1);
    }
    const out = await SupportReceiptService.resend(txnId, email);
    // The emailLogs row and the quota count are written in the background;
    // exiting now would drop them.
    await SupportReceiptService.flushLogs();
    console.log(`${txnId}: ${out}${email ? ` (to ${maskEmail(email)})` : ''}`);
    process.exit(out === 'sent' ? 0 : 1);
})().catch((err) => {
    console.error(err?.message ?? err);
    process.exit(1);
});
