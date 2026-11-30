/**
 * The thank-you email with its receipt section. Built as an email-studio
 * document and rendered by the studio's renderer, so it looks like every
 * other Stationly email and gets the same tested markup (tables, inline
 * styles, mobile rules). Pure: same receipt in, same bytes out.
 *
 * Copy rules (owner): genuine and personal, no dashes, no "donate", no
 * "coffee", nobody named, signed "Stationly Support", no invented figures.
 */
import { EmailBlock, EmailDoc } from '../../admin/email/emailDoc';
import { Rendered, renderEmail } from '../../admin/email/emailRender';
import { Receipt, londonDateKey } from './receiptModel';

export const RECEIPT_FROM_NAME = 'Stationly';
export const RECEIPT_REPLY_TO = 'info@stationly.co.uk';
/** The badge's name as the app shows it (support config `badge.label`, without its emoji). */
export const BADGE_NAME = 'Stationly Supporter';

export function receiptDoc(r: Receipt): EmailDoc {
    const i = r.input;
    const blocks: EmailBlock[] = [
        // The name goes in as a merge token, never as text: tokens are filled
        // in after Markdown and escaped, so a name can never become a link.
        { id: 'h', type: 'heading', text: r.firstName ? 'Thank you, {{first_name}}.' : 'Thank you.', accent: 'You made our day.' },
        { id: 't1', type: 'text', text: `We just received your contribution of **${r.amountLabel}**, and we wanted to say thank you properly.` },
        { id: 't2', type: 'text', text: 'Stationly is free, with no ads and nothing locked away. That only works because people choose to chip in, and today you did. Your support goes straight into the servers that keep every departure board live, every minute of the day.' },
    ];
    if (i.linkedToAccount) {
        blocks.push({ id: 't3', type: 'text', text: `Your **${BADGE_NAME}** badge is now on your profile in the app. It is our small way of saying thanks every time you open it.` });
    }
    if (i.test) {
        blocks.push({ id: 'test', type: 'callout', tone: 'warning', title: 'Test purchase', text: 'This was a test purchase, so no money was charged. The receipt below is here to check that receipts work.' });
    }
    const rows: Array<{ label: string; value: string; mono?: boolean }> = [
        { label: 'Date', value: r.dateLabel },
        { label: 'Received from', value: r.payerLabel },
        { label: 'Description', value: 'Voluntary contribution to Stationly' },
        { label: 'Paid with', value: r.methodLabel },
        { label: 'Reference', value: r.referenceLabel, mono: true },
    ];
    blocks.push({
        id: 'receipt', type: 'receipt', title: 'Receipt', number: r.number, status: i.test ? 'Test' : 'Paid',
        rows, total: { label: 'Total', value: r.amountLabel },
        note: [r.amountNote, 'A PDF copy of this receipt is attached.'].filter(Boolean).join(' '),
    });
    blocks.push({ id: 'pay', type: 'text', size: 'sm', tone: 'muted', text: r.paymentNote });
    blocks.push({ id: 'sig', type: 'signoff', text: 'With real thanks,', name: 'Stationly Support', logo: true, url: 'https://www.stationly.co.uk' });

    return {
        subject: 'Thank you for supporting Stationly',
        preheader: `Your receipt for ${r.amountLabel} is inside. It means a lot.`,
        fromName: RECEIPT_FROM_NAME,
        replyTo: RECEIPT_REPLY_TO,
        category: 'service',
        header: { logo: true, accentBars: true },
        blocks,
    };
}

export function renderReceiptEmail(r: Receipt, env: { baseUrl: string; webUrl: string; subjectPrefix?: string }): Rendered {
    return renderEmail(receiptDoc(r), {
        mode: 'direct',
        baseUrl: env.baseUrl,
        webUrl: env.webUrl,
        recipient: { firstName: r.firstName, email: r.input.email },
        subjectPrefix: env.subjectPrefix,
        // The payment's year, not today's: the same receipt renders the same.
        year: Number(londonDateKey(r.input.paidAtMs).slice(0, 4)),
    });
}
