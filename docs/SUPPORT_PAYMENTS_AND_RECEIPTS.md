# Support payments and receipts

How a contribution reaches the backend from each of the three ways people
pay, what is stored where, how the monthly total and the admin summary are
worked out, and how the thank-you email with its receipt is sent.

Branch `dev_support_receipts` (2026-11-28/29). Related:
`docs/SUPPORT_CONTRIBUTIONS.md` (the original feature: Stripe setup, badge,
client UI) and `src/services/supportReceipt/README.md` (the receipt code,
file by file).

## 1. The three rails

| | iOS (App Store) | Android (Google Play) | Website (Stripe) |
|---|---|---|---|
| Entry point | `POST /api/v1/support-money/verify-iap` | `POST /api/v1/support-money/verify-play` | `POST /api/v1/webhooks/stripe` |
| Who calls it | The iOS app after a StoreKit 2 purchase | The Android app after a Play Billing purchase | Stripe, signed |
| Checked by | Firebase sign-in token (account = the token's) + Apple's JWS signature, nothing credited without both; purchase bound to `appleAccountToken(uid)` when the app stamped one (1.2+). Production takes `Production` + `Sandbox`, staging `Sandbox` + `Xcode` | Google's Android Publisher API; purchase bound to `sha256(uid)` | HMAC signature, 5 min replay window, livemode fence |
| Ledger id (`txnId`) | `apple_<originalTransactionId>` | `google_<orderId>` | Checkout Session id `cs_...` |
| Account credited | `users/{uid}.supportMoney` | `users/{uid}.supportMoney` | none (website); an in-app Stripe checkout with `client_reference_id=<uid>` credits that account |
| Account gone | Signed payment booked unlinked (`uid: null`, `note: account_missing:<uid>`) | Not credited, left unconsumed: Google refunds it in 3 days | Saved as a website payment (`account_missing:<uid>`) |
| Accounting entry | `support_payments/{txnId}` | `support_payments/{txnId}` | `support_payments/{txnId}` |
| Thank-you + receipt | Every credited payment (all are signed) | Not for promo codes or rewards | Not for free (100% coupon, £0) checkouts |
| Receipt goes to | The account's email | The account's email | The email typed at checkout (an account payment falls back to the account's email) |

Website payments are never linked to an account, even when the email
matches one (a product decision).

## 2. What is stored (Firestore)

| Collection | What it is | Personal data | On account deletion |
|---|---|---|---|
| `support_payments/{txnId}` | **The accounting ledger. Source of truth for money.** One entry per payment, every rail (section 3) | none (uid only) | kept |
| `users/{uid}.supportMoney` | The account's own list: `txnId`, `atMs`, `amountMinor`, `currency`. Only for the Supporter badge | (the account) | deleted with the account |
| `web_donations/{txnId}` | A website payer's contact: `email`, `name`, amount, currency, `eventId`, `paidAtMs`, `paymentIntent` | email, name | not linked to an account |
| `support_receipts/{txnId}` | The receipt's delivery record (section 5), including the composed email | email, name, the email itself | email, name and stored email cleared; waiting sends stopped |
| `support_meta/receipts` | `sinceMs`: when receipts went live in this environment | none | n/a |
| `emailLogs` | Shared by every email: one row per send outcome (`emailType: 'support_receipt'`) | recipient email | not cleared (all email types) |
| `support_money_txns` | **Retired.** The old monthly-total rows. Nothing writes it; it is read only as a fallback until the backfill has run (section 4) | none | n/a |

**What the apps are sent** (`GET /user/sync/profile` → `supportMoney`,
`projectSupportMoneyForClient`): `isActiveSupporter`, `activeUntilMs`, `count`
and the newest entry only. The server alone decides the badge
(`SUPPORT_MONEY_BADGE_DURATION_DAYS` is never sent). `activeUntilMs` (added
2026-11-30) is the instant the server computed the current badge ends, 0 when
not active: the apps remember it so a failed profile request (a timeout, a 429
on `/user`) does not hide a supporter's badge, and never show it past that
instant. Additive; older apps ignore it.

Card and bank details are never stored: Stripe, Apple and Google hold them.
Locally (SQLite, not Firestore) `stripe_events` remembers which Stripe event
ids were handled.

Every collection here is written by the backend's Admin SDK only. Firestore
security rules must not let the apps or the website read them: see
`docs/FIRESTORE_SECURITY_RULES.md` (deny-all; not yet checked or applied).

## 3. The accounting ledger: `support_payments`

Code: `src/services/supportPayments.ts`.

```
txnId            ledger id (cs_..., apple_<id>, google_<orderId>)
rail             stripe | apple | google
kind             paid | test | promo | unknown
uid              the account credited, or null (website, deleted account)
linkedToAccount  true when an account holds it
amountMinor      what we recorded (Stripe: the charge; stores: our tier price, GBP)
currency
chargedMinor     what the payer was charged, when the rail says (Stripe, Apple), else null
chargedCurrency
storeRef         Stripe payment intent, Apple transaction id, Google order id
productId        store product (Apple, Google)
regionCode       Google: the buyer's country
storeEnvironment Stripe live/test; Apple Production/Sandbox/Xcode;
                 Google purchase/license_tester/promo/rewarded
paidAtMs         when the payer paid (the rail's time)
month            London month of paidAtMs, YYYY-MM (what totals query)
receiptNumber    STN-..., the same number the receipt prints
environment      production | staging (which backend recorded it)
note             null, account_missing:<uid>, backfill, replaced:<kind>[/<note>]
recordedAtMs, schema (1)
```

**Kinds.** `paid` is real money: Stripe live, Apple production with a valid
signature, a normal Google purchase. `test` took no money: Stripe test mode,
Apple sandbox or TestFlight, a Google license tester. `promo` took no money
but granted the badge: a Google promo code or reward, a free Stripe checkout.
`unknown` is a backfilled store payment the old records cannot classify.
Unsigned Apple payloads are refused outright (there is no "unverified" kind).

**Guarantees.**

- Written in the SAME Firestore transaction as the payment:
  `UserService.recordSupportMoney` for an account, `recordWebDonation` for the
  website. A payment on record always has its entry; a failed commit leaves
  neither.
- Append-only (`entryToWrite`): an entry is set only if absent. The one
  exception: a backfilled `unknown` is replaced when a rail vouches for the
  same payment, and the replacement is noted. A repeat of an old payment adds
  its missing entry and never changes an existing one.
- A signed Apple payment whose account no longer exists is still booked
  (`bookUnlinked`): the iOS app has already finished the transaction, so the
  money is taken.
- Only payments a rail vouched for are booked or credited.
- One payment, one account (`claimedByOther`, any rail): if the ledger already
  books a transaction to account A, account B presenting it is refused
  (`claimed_by_other`) and nothing is written. A placeholder or an unlinked
  entry names no owner and blocks no one.
- No email or name, so it is kept when an account is deleted.
- `receiptNumber` uses the same `txnId` and `paidAtMs` as the receipt.

**For bookkeeping.**

- Real income is `kind == 'paid'`.
- For the stores, Apple and Google are the merchant of record: they charge
  the buyer, issue the legal receipt, take their commission (15 to 30%) and
  pay out net, after currency conversion. `amountMinor` is our gross UK tier
  price; the money received is in App Store Connect (Payments and Financial
  Reports) and Play Console (Financial reports). Match by `storeRef`.
- For Stripe we are the merchant. Reconcile with the Stripe dashboard
  (Payments, Payouts) by `storeRef` (payment intent). Stripe's fees are in
  Stripe.
- Our receipt is a thank-you and an acknowledgement of a voluntary
  contribution, not a VAT invoice.
- Refunds are not recorded yet (section 8): a refunded payment stays `paid`.

## 4. Monthly total and admin summary

Both read the ledger: `SupportMoneyStatsService.reader(months)` queries
`support_payments where month in [...]`, keeps `kind == 'paid'`, GBP only.
The app's "running costs" line (`support_money.progress.*`) is this month's
sum, cached in memory and refreshed in the background; a new paid payment
marks it stale on the process that recorded it. The admin support summary
(`GET /api/v1/admin/support/summary`) uses the same rows per month.

**Transition.** Until the backfill has run on a server, the reader also reads
the retired `support_money_txns` for those months and adds rows for payments
the ledger does not have AT ALL: a legacy row is dropped if its payment is in
the ledger in any kind (a promo the old code counted) or in any month (looked
up by id, so a payment is never counted in two months). After the backfill
every legacy row has a ledger entry and the fallback can be deleted
(`LEGACY_COLLECTION` in `supportMoneyStatsService.ts`).

**Backfill**, once per environment, on that environment's server:

```bash
node dist/scripts/support_payments_backfill.js           # dry run: counts only
node dist/scripts/support_payments_backfill.js --apply   # write missing entries
```

It reads `users`, `web_donations`, `support_money_txns` and
`support_payments` once each, and prints counts only. It writes only missing
entries (`create`), from three sources in order: the accounts' own lists
(uid known), `web_donations`, then `support_money_txns` rows for payments
that survive only there (a deleted account; `uid: null`,
`note: backfill:legacy_only`). It adds `month` to entries written before it
existed. Classification is conservative:

- Stripe ids say their mode: `cs_test_` is `test`, `cs_live_` is `paid`.
- Apple is `paid` if it is in `support_money_txns` (the old code wrote only
  signed production payments there), else `unknown`.
- Google is always `unknown`: the old code also wrote promo codes and rewards
  to `support_money_txns`, and nothing kept the purchase type.
- The known Apple amount bug (milliunits stored as pence, £4 as 400000) is
  corrected with the admin console's rule.

## 5. Receipts

### What the person gets

One email from `Stationly <info@stationly.co.uk>`, replies to
`info@stationly.co.uk`, subject "Thank you for supporting Stationly":

1. A genuine thank-you, by first name when there is a real one.
2. For an account payment, a line that the Stationly Supporter badge is on
   their profile.
3. A receipt card: number, date (London), received from, description, how it
   was paid, the store or Stripe reference, total, status (Paid or Test).
4. Who processed the money and how refunds work (Apple: reportaproblem.apple.com;
   Stripe and Google: reply).
5. Signed "Stationly Support", logo card.
6. The same receipt as a PDF: `Stationly-receipt-STN-YYYYMMDD-XXXXXX.pdf`.

Test payments say so (callout, "Test" status, TEST watermark on the PDF).
Sample output for every rail, sending nothing:
`npx ts-node src/scripts/support_receipt_preview.ts <dir>`.

### Who gets one

A payment made **after receipts went live** in that environment:
`paidAtMs >= support_meta/receipts.sinceMs`. The first server start of this
code records `sinceMs` (its start time; `create()` is atomic, so workers
agree). `SUPPORT_RECEIPTS_SINCE` (ISO date) overrides it. One rule, the
payment's own date: a payment from before (a Stripe redelivery, an unconsumed
Play purchase, an unfinished App Store transaction) is never sent a surprise
receipt, however many times it comes back. Payment paths ask on every
delivery and the claim makes repeats no-ops.

Not sent: promo codes, rewards and free checkouts (no money); a transaction
already booked to another account; an account with no email (a `skipped` record says so).

### Numbers, amounts, names

- **Number** `STN-20261128-7KQ2XM`: London date paid, then six Crockford
  base32 characters of `sha256(txnId)`. No counter, no clash between workers,
  stable on retry; about a billion per day.
- **Amount**: Stripe's charge; Apple's charged price in the buyer's currency
  (from the signed payload, milliunits converted); Google our tier price in GBP
  (Google does not return the charged price; outside the UK the receipt says
  so). The PDF prints the ISO code when its font has no symbol (`INR 399.00`).
- **Names** the payer typed appear in "Received from" only if plainly a name:
  letters (any script), spaces, apostrophes, hyphens, up to 80 characters and
  6 words. Anything else, the "Stationly User" placeholder, or a copy of the
  address shows the email instead. Email apps link anything that looks like a
  web address or domain, and this text arrives from our own address. The
  greeting uses the first name only, inserted as a merge token, so it is
  escaped after Markdown.
- **Phones**: the receipt card never makes the email wider than the screen;
  under 620px each row stacks, label above value. Checked at 320 to 760px.

### Sending: exactly once, never silently lost

Code: `src/services/supportReceipt/supportReceiptService.ts`.

1. After the money is recorded, the payment path awaits
   `SupportReceiptService.request(input)`: the date rule, then the claim
   `support_receipts/{txnId}` (`create()`). The send runs in the background.
2. `request` **never throws**. A receipt problem of any kind (Firestore, the
   start time, Resend) cannot fail, block, or refund a payment: Stripe still
   gets its 200, Play purchases are still consumed. A claim that could not be
   written is logged, and the hourly **reconcile** makes up for it: it reads
   the last two days of the ledger (from receipts' start time), and claims a
   receipt for every `paid` or `test` payment older than 10 minutes that has no
   receipt record. `support_receipt_resend <txnId>` does the same by hand.
3. A fresh claim is `pending`, due 15 minutes later if nobody sends it.
4. A **round**: mark `sending` (one attempt, due again in 15 minutes); on the
   first round compose the email and PDF and **store them on the record**
   (`message`) with the Resend idempotency key
   (`support-receipt/<txnId>[/<nonce>]/<hash of the content>`); then up to
   three tries (now, +1s, +4s). Every later round sends the stored bytes under
   the stored key, so if Resend already accepted it, Resend answers with the
   original instead of a second email, whatever was deployed in between.
5. Once Resend accepts, only the bookkeeping write is retried, never the send.
6. A failed round with a retryable error (network, 429, quota, 5xx, 409, and
   our setup problems: a bad or restricted API key, an unverified domain or
   from address) is `failed`, retried after 1h, 2h, 4h, 8h, 12h, 24h, 24h:
   8 rounds over about three days, then `abandoned`.
7. Errors that cannot succeed later (Resend validation of this email, a
   receipt that cannot be built) are `abandoned` at once.
8. The hourly sweep on the leader worker runs the reconcile, then queries
   `nextAttemptAtMs <= now`, oldest first, 50 at a time. Finished records have
   it null and are skipped by the query, so they cannot crowd out due ones.
9. Every write a round makes is skipped (atomically) once the record has been
   scrubbed for a deleted account, and the round stops: no personal data is
   written back, nothing more is sent, the record stays out of the sweep.

| Status | Meaning | `nextAttemptAtMs` |
|---|---|---|
| `pending` | Claimed, send starting | claim + 15 min |
| `sending` | A round in progress | round start + 15 min |
| `sent` | Accepted by Resend | null |
| `failed` | A retry is scheduled | the retry time |
| `abandoned` | Gave up (permanent error, cannot be built, 8 rounds, account deleted) | null |
| `skipped` | No usable email address | null |

Record fields: `txnId`, `receiptNumber`, `status`, `input` (the receipt's
data: rail, uid, email, name, amount, currency, paidAtMs, storeRef, test,
linkedToAccount, regionCode), `attempts`, `createdAtMs`, `updatedAtMs`,
`nextAttemptAtMs`, `sentAtMs`, `resendId`, `error`, `nonce`, `message`,
`scrubbedAtMs`.

Every send outcome is also logged to `emailLogs` and counted against the
Resend quota like every other transactional email.

## 6. Runbook

**Find a payment**: `support_payments/{txnId}`, or search by `receiptNumber`
or `storeRef`. **Find its receipt**: `support_receipts/{txnId}`.

**Logs** (PM2):

- `SUPPORT_MONEY: ✅ website contribution` a website payment saved
- `SUPPORT_MONEY: ❌ UNATTRIBUTED` money with no account and no website marker
- `SUPPORT_RECEIPT: ✅` sent (number, masked email)
- `SUPPORT_RECEIPT: ❌ ... not sent` a failed round, next try or giving up
- `SUPPORT_RECEIPT: ❌ claim not written` the reconcile will pick it up within the hour
- `SUPPORT_RECEIPT: ⚠️ ... claimed by the reconcile` a claim that failed, now made
- `SUPPORT_RECEIPT: ... stopped: the account was deleted` a round cut short by a deletion
- `APPLE_IAP: ❌ ... has no account; booked unlinked` money taken for a missing account
- `SUPPORT_RECEIPT: ⚠️ no usable email` skipped
- `SUPPORT_RECEIPT: receipts live from` the first start in an environment

**Resend one** (asked again, a corrected address, an abandoned one, or one
with no record; with no record it is rebuilt from the ledger, to the address
typed at a Stripe checkout if there is one, else the account's):

```bash
node dist/scripts/support_receipt_resend.js <txnId> [new-email]
```

**Resend every abandoned one** (after a setup problem outlasted three days):

```bash
node dist/scripts/support_receipt_resend.js --abandoned [limit]
```

Both send at once with a fresh key and wait for the log writes. Receipts of
deleted accounts are never resent.

**Prod rollout**: deploy (no new settings), then run the backfill (section 4)
with `--apply`. Receipts start from the first boot.

## 7. Tests

```bash
npm test   # run.ts + email.test.ts + supportReceipt.test.ts
```

No test touches Firestore or Resend: `run.ts` sets
`SupportReceiptService.enabled = false` and spies on `request`;
`supportReceipt.test.ts` uses an in-memory store that behaves like Firestore
(create-if-absent, due query skipping nulls, ordered, limited), a fake
sender, and waits for background sends between tests (`settle`).

- `run.ts`: the ledger (complete entries, kinds, same transaction as the
  payment, nothing on a failed commit or missing account, placeholders
  replaced, nothing else overwritten, website transaction, a deleted account's
  redelivery not booked twice); the monthly total (paid only, legacy rows
  merged once, stale marking, London months, forged dates); every rail's
  request (Apple signed only, with a faked verifier; an Apple payment for a
  missing account booked unlinked); a broken receipt system (start time and
  claims failing) never failing a Stripe webhook or blocking a Play consume;
  free checkouts; backfill classification.
- `supportReceipt.test.ts`: numbers, money, copy rules, escaping and link
  injection, names, PDF (valid, small, deterministic, fonts, currencies),
  phone-safe markup; the service: the date rule, claim, stale and orphaned
  records, one attempt per round, the three-day schedule, abandon rules,
  setup errors, the stored message reused across a "deploy", footer year,
  recorded-sent failures, manual and bulk resend, rebuild from the ledger,
  the reconcile (claims only eligible orphans, idempotent, never before the
  start), account deletion including mid-round, concurrency.

## 8. Known gaps

- **I12-02** (fixed on `dev_iap_verify_auth`, not yet deployed): `verify-iap`
  now needs the sign-in token, credits only the token's account, is rate
  limited, and refuses anything Apple's signature does not vouch for. A 1.1
  purchase sent with no token (token fetch failed) is now refused instead of
  credited by body uid; 1.1 has already finished it, so it is lost to the
  ledger (the money is still taken). Responses: 200 credited; 400 `{ reason,
  final }`, where `final: true` means the app may finish the transaction; 503
  `{ reason }` retry later. Until 1.2 stamps `appAccountToken`, a genuine
  payload could in principle be presented first under another signed-in
  account (it would need the buyer's JWS); `claimedByOther` stops it being
  credited twice.
- **I12-03** the iOS app finishes the StoreKit transaction before the server
  records it: a failed call or a signed-out purchase loses the record (the
  money is still taken). iOS 1.2.
- **Refunds** are not recorded (no Stripe `charge.refunded`, no App Store or
  Play notifications). The right shape is a separate refund entry, never an
  edit of the payment.
- `emailLogs` keeps recipient addresses after an account is deleted (all email
  types; not specific to receipts).
- The admin console shows website payments in totals but not the payer's
  email.
- The `support_money_txns` fallback can now be removed: the prod backfill
  ran on 2026-11-30 (8 entries: 1 Stripe paid, 2 Apple and 5 Google
  unknown) and prod's `support_money_txns` was empty.
- Firestore security rules not yet checked or set to deny-all
  (`docs/FIRESTORE_SECURITY_RULES.md`).
