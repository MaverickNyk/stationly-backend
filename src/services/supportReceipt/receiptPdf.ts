/**
 * The receipt as an A4 PDF, attached to the thank-you email.
 *
 * pdfkit with its built-in Helvetica: no font files to ship, about 10 ms a
 * receipt. The creation date is the payment date, so the same receipt always
 * produces the same bytes (a retried send carries an identical attachment,
 * which Resend's idempotency key relies on).
 *
 * Helvetica covers Western European text (WinAnsi). A name in another script
 * cannot be drawn with it, so such a name is left out and the email address
 * is shown instead: see [pdfText].
 */
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { Receipt, formatMoneyCode } from './receiptModel';

const RED = '#DD2C33';
const INK = '#111111';
const BODY = '#444444';
const MUTED = '#888888';
const LINE = '#E5E5E5';
const GREEN = '#15803D';

/** Characters Helvetica (WinAnsi) can draw beyond Latin-1. */
const WINANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•˜™š›œžŸ';

/** True when every character can be drawn with the built-in fonts. */
export function isPdfSafe(s: string): boolean {
    for (const ch of s.normalize('NFC')) {
        const c = ch.codePointAt(0)!;
        if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || WINANSI_EXTRA.includes(ch)) continue;
        return false;
    }
    return true;
}

/** [s] if it can be drawn, else [fallback]. Never draws a broken glyph. */
export function pdfText(s: string, fallback: string): string {
    const v = (s || '').normalize('NFC');
    return v && isPdfSafe(v) ? v : fallback;
}

let logoCache: Promise<Buffer | null> | null = null;

/** The app icon, shrunk once to 160 px (the source is a 330 KB PNG). Null if missing: the PDF still renders. */
function logo(): Promise<Buffer | null> {
    if (!logoCache) {
        logoCache = (async () => {
            try {
                const file = path.join(process.cwd(), 'public', 'assets', 'stationly_logo_final.png');
                if (!fs.existsSync(file)) return null;
                const sharp = (await import('sharp')).default;
                return await sharp(file).resize(160, 160).png().toBuffer();
            } catch (err: any) {
                console.warn('SUPPORT_RECEIPT: ⚠️ logo unavailable for the PDF:', err?.message ?? err);
                return null;
            }
        })();
    }
    return logoCache;
}

/** The amount as the PDF prints it: the symbol when the font has it, else `INR 399.00`. */
export function pdfAmount(r: Receipt): string {
    return isPdfSafe(r.amountLabel) ? r.amountLabel : formatMoneyCode(r.input.amountMinor, r.input.currency);
}

export async function renderReceiptPdf(r: Receipt): Promise<Buffer> {
    const icon = await logo();
    const i = r.input;
    const amount = pdfAmount(r);
    const paidAt = new Date(i.paidAtMs);
    const doc = new PDFDocument({
        size: 'A4',
        margin: 0,
        info: {
            Title: `Stationly receipt ${r.number}`,
            Author: 'Stationly',
            Subject: 'Receipt for a voluntary contribution to Stationly',
            CreationDate: paidAt,
            ModDate: paidAt,
        },
    });
    const chunks: Buffer[] = [];
    const done = new Promise<Buffer>((resolve, reject) => {
        doc.on('data', (c: Buffer) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
    });

    const W = 595.28;
    const L = 56;
    const R = W - 56;
    const CW = R - L;

    // Red bars, top and bottom, as in the emails.
    doc.rect(0, 0, W, 6).fill(RED);
    doc.rect(0, 835.89, W, 6).fill(RED);

    // Header: logo + wordmark, receipt label on the right.
    let y = 48;
    if (icon) doc.image(icon, L, y, { width: 40, height: 40 });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(20).text('Stationly', L + (icon ? 52 : 0), y + 9, { lineBreak: false });
    doc.fillColor(RED).font('Helvetica-Bold').fontSize(9).text('RECEIPT', L, y + 4, { width: CW, align: 'right', characterSpacing: 2 });
    doc.fillColor(INK).font('Courier-Bold').fontSize(11).text(r.number, L, y + 20, { width: CW, align: 'right' });

    // Title.
    y = 128;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(24).text('Thank you for supporting Stationly', L, y, { width: CW });
    y = doc.y + 8;
    doc.fillColor(BODY).font('Helvetica').fontSize(11).text(
        'This receipt confirms your voluntary contribution. Stationly is free, with no ads and nothing locked away, and people like you are the reason it can stay that way.',
        L, y, { width: CW, lineGap: 3 });

    // Two columns: who paid / when and which receipt.
    y = doc.y + 26;
    const col2 = L + CW / 2 + 10;
    const label = (t: string, x: number, yy: number) => doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(8).text(t.toUpperCase(), x, yy, { characterSpacing: 1.2 });
    const value = (t: string, x: number, yy: number, w: number, font = 'Helvetica') => doc.fillColor(INK).font(font).fontSize(11).text(t, x, yy, { width: w });
    // Both run through the font check: an address in another script cannot
    // be drawn either, and then the line says so plainly instead.
    const email = pdfText(i.email, '');
    const payer = pdfText(r.payerLabel, email) || 'See the email this came with';
    label('Received from', L, y);
    value(payer, L, y + 14, CW / 2 - 20);
    if (email && payer !== email) value(email, L, doc.y + 2, CW / 2 - 20);
    const leftBottom = doc.y;
    label('Date paid', col2, y);
    value(r.dateLabel, col2, y + 14, R - col2);
    label('Receipt number', col2, doc.y + 10);
    value(r.number, col2, doc.y + 4, R - col2, 'Courier');
    y = Math.max(leftBottom, doc.y) + 30;

    // Line item table.
    doc.rect(L, y, CW, 26).fill('#F5F5F5');
    doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(8).text('DESCRIPTION', L + 12, y + 9, { characterSpacing: 1.2 });
    doc.text('AMOUNT', L, y + 9, { width: CW - 12, align: 'right', characterSpacing: 1.2 });
    y += 38;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text('Voluntary contribution to Stationly', L + 12, y);
    doc.fillColor(MUTED).font('Helvetica').fontSize(10).text(i.linkedToAccount ? 'One-off contribution, Stationly Supporter badge' : 'One-off contribution', L + 12, doc.y + 3);
    doc.fillColor(INK).font('Helvetica').fontSize(12).text(amount, L, y, { width: CW - 12, align: 'right' });
    y += 46;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.5).strokeColor(INK).stroke();
    y += 12;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text('Total', L + 12, y);
    doc.text(amount, L, y, { width: CW - 12, align: 'right' });
    y += 40;

    // Payment details box.
    const rows: Array<[string, string, boolean]> = [
        ['Paid with', r.methodLabel, false],
        ['Reference', r.referenceLabel, true],
        ['Status', i.test ? 'Test purchase, no money charged' : 'Paid', false],
    ];
    const boxH = 22 + rows.length * 22;
    doc.roundedRect(L, y, CW, boxH, 10).lineWidth(1).strokeColor(LINE).stroke();
    let ry = y + 14;
    for (const [k, v, mono] of rows) {
        doc.fillColor(MUTED).font('Helvetica').fontSize(10).text(k, L + 16, ry);
        const isStatus = k === 'Status';
        doc.fillColor(isStatus ? (i.test ? '#A16207' : GREEN) : INK)
            .font(mono ? 'Courier' : isStatus ? 'Helvetica-Bold' : 'Helvetica').fontSize(mono ? 9 : 10)
            .text(pdfText(v, '-'), L + 120, ry + (mono ? 1 : 0), { width: CW - 136, align: 'right', lineBreak: false, ellipsis: true });
        ry += 22;
    }
    y += boxH + 22;

    // Notes: who processed it, and any caveat about the amount.
    const notes = [r.paymentNote, r.amountNote].filter(Boolean).join(' ');
    doc.fillColor(MUTED).font('Helvetica').fontSize(9.5).text(notes, L, y, { width: CW, lineGap: 2 });
    y = doc.y + 26;

    // Sign-off.
    doc.fillColor(BODY).font('Helvetica').fontSize(11).text('With real thanks,', L, y);
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text('Stationly Support', L, doc.y + 4);
    doc.fillColor(RED).font('Helvetica').fontSize(10).text('stationly.co.uk', L, doc.y + 2, { link: 'https://www.stationly.co.uk', underline: false });

    // A test receipt can never pass for a real one.
    if (i.test) {
        doc.save();
        doc.rotate(-30, { origin: [W / 2, 470] });
        doc.fillColor(RED).opacity(0.08).font('Helvetica-Bold').fontSize(120).text('TEST', 0, 410, { width: W, align: 'center' });
        doc.restore();
    }

    // Footer.
    doc.opacity(1).fillColor(MUTED).font('Helvetica').fontSize(8.5).text(
        'Stationly, London, UK   |   info@stationly.co.uk   |   stationly.co.uk',
        L, 790, { width: CW, align: 'center' });
    doc.text('Contributions are voluntary and keep Stationly free for everyone. Questions about this receipt? Reply to the email it came with.',
        L, 803, { width: CW, align: 'center' });

    doc.end();
    return done;
}
