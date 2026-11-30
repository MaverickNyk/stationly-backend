# Admin — Agent context

Server-side admin tooling that's intentionally **off the public API**
surface. Everything in this folder is:

- Gated by a **separate auth key** passed via the standard `Authorization: Bearer <key>` protocol, completely isolated from client credentials
- **Excluded from the OpenAPI schema** — no `@swagger` JSDoc on any
  handler in this folder, so the generated `/docs` spec walker
  doesn't surface these endpoints to scanners
- **Mounted at `/api/v1/admin/*`** (not `/admin/*`) because the
  staging/production nginx only forwards `/api/v1/*` to Node

## File layout

```
src/admin/
├── adminAuthMiddleware.ts   Constant-time admin key check + optional
│                            Cloudflare Access JWT check. Reads
│                            STATIONLY_ADMIN_KEY (503 if unset).
├── cfAccess.ts              Verifies Cf-Access-Jwt-Assertion (opt-in
│                            via CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD).
├── adminRoutes.ts           Mounted router; installs the auth
│                            middleware once for all /api/v1/admin/*.
├── notificationController.ts  POST /notifications/send + GET
│                              /notifications/history (local audit log).
├── notificationService.ts     Audience fan-out (token / tokens /
│                              topic / uid / uids / all / line),
│                              payload validation, FCM dispatch.
├── adminUserController.ts   GET /users/:uid/tokens (device COUNT only).
├── adminDataController.ts   GET /stats, /users, /users/:uid,
│                            /waitlist, /subscribed-stations.
├── adminDataService.ts      users/waitlist master→slave→cache
│                            (Firestore master, SQLite slave, in-mem
│                            cache); detail incl. sessions + stations.
├── email/                   Email studio: drafts, audience, preview, test,
│                            send (Resend batch or broadcast), images,
│                            unsubscribe. See email/README.md.
└── CLAUDE.md                  This file.
```

Full reference: see the **`stationly-admin`** repo (its `docs/` — ARCHITECTURE,
API, OPERATIONS — and `CLOUDFLARE_ACCESS.md`). That Next.js console lives in
its own repo and drives these endpoints purely over HTTP (no code coupling).

### Endpoints (all off the OpenAPI docs)
`POST /notifications/send` · `GET /notifications/history` ·
`GET /users` · `GET /users/:uid` · `GET /users/:uid/tokens` ·
`GET /waitlist` · `GET /subscribed-stations` · `GET /stats` ·
`GET|PUT /flags` (docs/FEATURE_FLAGS.md) ·
`GET /station-status` · `GET /station-status/report` (docs/STATION_STATUS.md) ·
`GET /analytics/overview` · `GET /analytics/usage` · `POST /analytics/import-activity` ·
`GET /users/:uid/activity` · `GET /support/summary` · `GET /sync-status`
(adminInsightsService.ts, adminMirror.ts).
`/email/*` (email/README.md): `GET /meta`, campaigns CRUD, `POST /render`,
`POST /audience`, `POST /test`, `POST /campaigns/:id/send`, assets, opt-outs.
Public (mounted in server.ts before `/api/v1`, no key): `GET /api/v1/email-assets/*`,
`GET|POST /api/v1/email/unsubscribe`.

### Keeping the admin copies fresh without re-reading (adminMirror.ts)
- Every write to an account marks the uid in SQLite `admin_dirty_users`, next to
  the write itself in userService (create/update, boards, stations, sessions
  only when they wrote, support, delete, orphan purge), UserDeviceService
  upsert/clearTokens, and the session heal. Marks are due 60s later
  (`MARK_GRACE_MS`) so a sync never reads an account mid-write. A deleted
  account's local activity is dropped (`AdminMirror.forgetUser`).
  A NEW write path to `users/*` must call `AdminMirror.markDirty(uid)` too, or
  the console shows that account stale until the next full resync.
- Hourly on the leader worker (and on the console's "Sync changes"): read only
  the marked accounts (1 doc + devices each). `/users?full=1` is the full read.
- Every stored activity upload is copied into SQLite `activity_mirror` (120
  days). Analytics and the user timeline read only that: 0 Firestore reads.
  `POST /analytics/import-activity` fills history once (one collection-group read).

### Firestore read/write budget (keep it minimal)
Everything here serves from the in-memory cache + SQLite slave. The ONLY
Firestore reads are: `/users?refresh=1` and the hourly sync (changed accounts
only), `/users?full=1` and `/waitlist?refresh=1` (one collection read each),
`/support/summary` (that period's `support_payments` ledger entries, plus legacy
`support_money_txns` rows until the backfill has run), the one-time
activity import, a one-time first load, and a rare single-doc fallback in
`/users/:uid`. The only Firestore writes are
live settings (`PUT /flags`, `PUT /notifications/policy`) — the send-history audit log
and the users/waitlist slaves are written to SQLite (`LocalDbService`).

External integration points:
- `src/server.ts` mounts `app.use('/api/v1/admin', adminRoutes)`
  **before** `app.use('/api/v1', apiRoutes)` so the admin path is
  reached before the client `X-Stationly-Key` middleware fires
- `src/services/userFcmTokenService.ts` — per-uid token registry (5-min
  in-memory TTL cache) the `uid` / `uids` audiences + token-count resolve against
- `src/services/localDbService.ts` — SQLite slaves (`users`, `user_waitlist`)
  + the `admin_notifications` local audit log
- `src/config/firebase.ts` provides the `messaging` instance for FCM

## The notification framework

All push notifications — status changes, marketing pushes, system
notices — flow through `NotificationService.send(audience, payload)`.
One shape, seven audience types, one FCM call.

### Payload shape (`NotificationPayload`)
Mirrors the Kotlin `NotificationPayload` data class at
`StationlyUI/core/src/.../model/notification/NotificationPayload.kt`.
The two sides MUST stay in lockstep — adding a field on one without
the other is the easiest way to silently drop UX.

Key fields:
- `type` — routing key (`line_status_change`, `announcement`,
  `system`, `promo`). Drives channel + default colour on the client.
- `title`, `body` — required text
- `severity` — `"danger"` / `"warning"` / `"success"` / `"info"` /
  `"neutral"`. Drives a coloured emoji glyph prefix in the title on
  the client. Auto-derived from `newStatus` for status-change pushes
  if the caller doesn't set it.
- `color`, `imageUrl`, `largeIconUrl` — visual overrides
- `deepLink`, `actions` — interaction
- `lineId`, `lineName`, `previousStatus`, `newStatus` — status-change
  extras

### Wire format
Posted to FCM as a `data` message with a single field:
```
notification_payload: <JSON string of the full payload>
```
The Android `FcmMessagingService.dispatchRemoteNotification` picks up
that field and hands it to `NotificationDispatcher`. Same dispatch
path the client-side status-change auto-notifications use — so
admin-driven pushes get the same theming / channel / deep-link
treatment for free.

**Why `data` and not FCM's `notification` field?** FCM `notification`
payloads are auto-handled by the system when the app is backgrounded,
bypassing our code path entirely — so we couldn't customise channel /
colour / actions / grouping. `data` payloads always hit
`onMessageReceived`, giving full control.

### Audience types

| `audience.type` | What it does | Firestore reads |
|---|---|---|
| `token` | Single FCM token (testing on your own device) | 0 |
| `tokens` | Up to 500 tokens (FCM multicast cap) | 0 |
| `topic` | Any FCM topic (e.g. `LineStatus_piccadilly`) | 0 |
| `uid` | Firebase user id → resolves to that user's registered tokens | 1 subcollection query |
| `uids` | Batch of UIDs — fans out reads per-UID then multicasts | N queries (small admin sets only) |
| `all` | Everyone via the `stationly_all` FCM topic the app auto-subscribes to | 0 |
| `line` | Everyone subscribed to `LineStatus_<id>` (the Syncer's existing topic) | 0 |

`all` and `line` are zero-read broadcasts — FCM handles fan-out at
delivery time. `uid` / `uids` cost reads proportional to the
audience size and are intended for targeted ops (e.g. "tell this user
their email is verified", "ping these 5 beta testers about the new
build").

### Server-side enrichment (`enrichPayload`)

The service applies defaults so the admin caller doesn't have to
spell out every field:
- If `newStatus` is set and `severity` isn't → derive `severity` via
  `severityFromStatus` (Good Service → success, Severe Delays →
  danger, etc.)
- If `lineId` is set and `color` isn't → look up the TfL line colour
  from the embedded palette

Caller-supplied values always win. We do NOT auto-fill `largeIconUrl`
from `lineId` anymore — the line-coloured roundel competed with the
Stationly small icon visually; the line is conveyed in the title
text + severity glyph.

## The notification policy

Every rule about what phones show is a `notify.*` key in
`services/notificationPolicyService.ts`, served in home-config.
`GET` / `PUT /admin/notifications/policy` reads and changes them LIVE: validated,
all or nothing, with a reason and history, no deploy or restart. `push: true`
(or `POST /admin/config/refresh-push`) tells phones to refetch. Emergency stop:
`notify.line.enabled` or `notify.remote.enabled` = "false" with push. Full guide:
`StationlyUI/docs/LINE_ALERTS.md`. A default changed here must change in the
app's `NotificationPolicy.DEFAULT` too (a core test pins them together).

Line alerts are decided in `services/lineAlertService.ts` (wait, confirm, push;
state in Firestore `line_alert_state`).

All of this reaches ANDROID only (FCM). iOS uses APNs direct, and its alerts must be
decided here: design in `StationlyUI/docs/IOS_NOTIFICATIONS.md`.

`audience: line` resolves to `LineStatus_<mode>_<line>`; without the mode it
reaches nobody. `ttlSeconds` bounds delivery and display.

## Auth model

`AdminAuthMiddleware.validate` checks the standard `Authorization: Bearer <token>` header against `STATIONLY_ADMIN_KEY` env. Three responses:

- **503 Service Unavailable** — env var unset or shorter than 16
  chars (misconfiguration; fail-shut not fail-open)
- **401 Unauthorized** — `Authorization` header missing or invalid Bearer format
- **403 Forbidden** — header present but token doesn't match the expected key

The compare uses `crypto.timingSafeEqual` to avoid byte-by-byte
timing attacks. The length-mismatch branch still runs a sized compare
so timing stays flat across both short-key and full-length-but-wrong
attempts.

### Why a separate key from `X-Stationly-Key`?
- Client keys live in many production apps + are rotated on a
  calendar; they're not designed to gate destructive operations
- Admin keys are single-issuer, kept off OpenAPI docs, revoke-able
  without touching client traffic
- Layered defence: a leaked client key cannot fan-out push
  notifications

### Rotation
Set `STATIONLY_ADMIN_KEY` in the backend `.env`. Keep it long (32+
chars), random. Rotate periodically by deploying a new value;
existing client devices are unaffected (they don't use this key).

## How to send a test notification

```bash
KEY=$(grep STATIONLY_ADMIN_KEY .env | cut -d'"' -f2)

curl -X POST https://staging-api.stationly.co.uk/api/v1/admin/notifications/send \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{
    "audience": { "type": "uid", "value": "FIREBASE_UID_HERE" },
    "payload": {
      "type": "line_status_change",
      "title": "Piccadilly · Severe Delays",
      "body": "Signal failure between Acton Town and Heathrow.",
      "severity": "danger",
      "lineId": "piccadilly",
      "deepLink": "stationly://home"
    }
  }'
```

For broadcasts to all users:
```json
{ "audience": { "type": "all" }, "payload": { ... } }
```

For all Piccadilly subscribers:
```json
{ "audience": { "type": "line", "value": "piccadilly" }, "payload": { ... } }
```

## Architectural invariants (do not break)

**1. No `@swagger` annotations on admin handlers.**
The spec scanner walks `apiRoutes.ts` today but a future scanner
change could pick this folder up too. Keep admin handlers free of
swagger comments as defence-in-depth.

**2. Mount order in `server.ts`: admin BEFORE apiRoutes.**
`apiRoutes.ts` installs `validateApiKey` as a router-level middleware.
If admin were mounted under `/api/v1/admin` AFTER `/api/v1`, the
request would hit the client key check and bounce with `Missing
'X-Stationly-Key'` before reaching admin auth.

**3. Audiences must be additive, never replacing.**
Adding a new audience type to the discriminated union is safe.
Repurposing an existing one (e.g. changing `uid` to mean something
else) breaks the wire format that admin tooling depends on.

**4. Payload validation runs BEFORE FCM call.**
`validatePayload` catches malformed colour hex, oversized action
lists, non-HTTPS image URLs etc. Don't push validation down into the
FCM error path — by the time FCM rejects, we've already paid for the
API call and the per-token failure reasons are less helpful.

**5. Sensitive identifiers stay out of `SendResult.failures`.**
Token strings are NEVER echoed back in failure details — only FCM
error codes. The admin endpoint is privileged but its response
content can flow into logs/dashboards; tokens should not.

## Future audiences worth considering

- **`segment`** — slice of users matching a Firestore query (e.g.
  "all users who selected the Piccadilly line"). Cheaper than
  enumerating UIDs if the segment is big.
- **`scheduled`** — payload + send-at timestamp; queue for delivery.
  Would need a scheduler component, currently out of scope.
- **`silent`** — `data`-only push with no rendering, used to trigger
  a client-side action (e.g. invalidate a cache). Already possible
  via the existing `data` channel; just hasn't been formalised.
