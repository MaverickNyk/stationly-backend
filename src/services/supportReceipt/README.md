# supportReceipt

The thank-you email + PDF receipt sent once for every contribution, from any
rail (App Store, Google Play, Stripe). Full story, data model and runbook:
`docs/SUPPORT_PAYMENTS_AND_RECEIPTS.md`.

| File | Job | Pure? |
|---|---|---|
| `receiptModel.ts` | `ReceiptInput` → `Receipt`: number, dates (London), money, names, wording per rail | yes |
| `receiptEmail.ts` | The email as an email-studio document, rendered by `admin/email/emailRender.ts` | yes |
| `receiptPdf.ts` | The A4 PDF (pdfkit, built-in Helvetica), byte-identical for the same receipt | yes (reads the logo once) |
| `supportReceiptService.ts` | Date rule, claim, compose-once, send, retry, reconcile, sweep, resend, account deletion | no |

Callers, each after the money is recorded, on every delivery or retry:

- `services/supportMoneyService.ts` (Stripe webhook)
- `services/googlePlayIAPService.ts`
- `services/appleIAPService.ts` (signed payloads only)
- `services/userService.ts` `deleteAccount` → `forgetPayer`

Rules:

- `await SupportReceiptService.request(input)`. It never throws, awaits only
  the claim write and ignores payments made before receipts went live, so
  callers need no "is this new?" logic and a receipt can never block a
  payment. The hourly reconcile makes up for a claim that failed.
- Names go into the email only as the `{{first_name}}` merge token, never as
  text; payer-typed names are printed only if `isDisplayableName`.
- The PDF has no glyphs beyond WinAnsi: text through `pdfText`, amounts
  through `pdfAmount`.
- A receipt is composed once and stored on its record; retries resend the
  stored bytes. Never recompose a record that has a `message`.
- The `receipt` email block is internal: not in the studio's `BLOCK_TYPES`.
- Copy: no dashes, no "donate", no "coffee", nobody named, signed
  "Stationly Support". `supportReceipt.test.ts` checks it. Preview with
  `npx ts-node src/scripts/support_receipt_preview.ts <dir>`.
