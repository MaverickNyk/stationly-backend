# Store rating ask

The store's own "rate this app" card: Play In-App Review on Android, StoreKit on iOS. Added 2026-12-08 for Android 2.0.1. iOS 1.2 has the same code but stays off until the backend turns it on.

Before this, neither app asked for a rating. The only way in was "Rate Stationly" on Profile, which opens the store page and still does.

## Who decides what

| Part | Where | Decides |
|---|---|---|
| Backend | `src/services/reviewAskService.ts`, served in `/sdui/app/home-config` | On or off per platform, and the numbers |
| App | StationlyUI `composeApp/.../ui/review/ReviewPrompter.kt` | The moment, the rules, the one-ask-a-day rule with support |
| Store | Google Play / Apple | Whether the card actually shows (hidden quota; Apple max 3 a year) |

## The backend keys

Set in `.env.defaults` (not secrets), served per platform by `ReviewAskService.homeConfigKeys(platform)`:

| Env | Default | Served key | Meaning |
|---|---|---|---|
| `REVIEW_ASK_PLATFORMS` | `android,ios` | `home.promo.review.show` | `true` for listed platforms, `false` for every other client. `none` = off everywhere. |
| `REVIEW_ASK_MIN_DAYS` | `4` | `home.promo.review.min_days` | Separate days of use before the first ask |
| `REVIEW_ASK_MIN_BOARDS` | `1` | `home.promo.review.min_boards` | Boards needed |
| `REVIEW_ASK_EVERY_DAYS` | `60` | `home.promo.review.every_days` | Least days between two asks on one device |

A number that is missing, not a number, or below 1 falls back to the default (backend) or to at least 1 (app).

**Why `show` is sent as `false` and not left out:** the app's own default is ON, so a client that is not told anything asks. Sending `false` to every platform not listed is what keeps other clients quiet.

### Common changes

- **Turn it off everywhere:** `REVIEW_ASK_PLATFORMS=none`, deploy the backend.
- **Android only:** `REVIEW_ASK_PLATFORMS=android`. On for iOS from 1.2 (owner, 2026-12-08); 1.1 ignores the keys.
- **Ask sooner or less often:** change `REVIEW_ASK_MIN_DAYS` / `REVIEW_ASK_EVERY_DAYS`.

A change reaches phones the next time they fetch home-config. No app release. App versions before Android 2.0.1 and iOS 1.2 ignore these keys.

## What the app does with them

The app asks on the home screen, 4 seconds after a board shows fresh live times (online, server answering, updated in the last 3 minutes, at least one real departure), when:

- `show` is not `false`, there are at least `min_boards` boards, and
- the home screen was reached on at least `min_days` separate days, or the person paid in support on an earlier day, and
- it has been at least `every_days` days since the last ask on this device, and it has not asked yet in this app run.

**It never collides with the support ask:** one ask per day, of either kind. No rating on a day the support banner was raised, or while the support banner, amounts sheet, thank-you or What's new is on screen. No support banner on a day the rating was asked. If the store could not be asked (app went to the background, no Play Store), the day and the 60 days are given back.

It never shows its own "Do you like Stationly?" question first and never offers a reward. Both stores forbid that.

## Measuring it

The app logs `review.requested` with `trigger` (`home` | `after_support`) and `result` (`requested` | `unavailable`). The admin analytics break it down by `trigger` (`adminInsightsService.ts` `BREAKDOWN`).

This counts **asks, not ratings**: the stores never tell the app whether the card showed or what the person did. Compare with the rating count in Play Console and App Store Connect.

## Testing

- Backend: `src/tests/run.ts`, the two `review ask:` tests.
- App: `composeApp/src/commonTest/kotlin/StoreReviewTest.kt` (16 tests, including both directions of the one-ask-a-day rule).
- On a phone: a build installed from outside the Play Store runs the whole flow, but Play never shows the card. To see it, install through Play internal app sharing (Submit is greyed out there) or the internal testing track. Logcat tag `StoreReview` shows the request was made.
