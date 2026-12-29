# Feature flags

Every new feature gets a flag, **default off**, in `FEATURE_FLAGS`
(`src/services/featureFlagService.ts`). It is turned on and off from the admin
API, live, with no deploy or restart.

## Using it

```
GET /api/v1/admin/flags
PUT /api/v1/admin/flags
    { "set": { "stationStatus.show": { "android": true } }, "reason": "internal test", "by": "name", "push": true }
```

| Change | Meaning |
|---|---|
| `true` / `false` | every target of the flag |
| `{ "android": true }` | only that target |
| `null` | remove the override: back to the environment, then the default |

- An edit is all or nothing. `reason` is required; every edit is kept in
  `app_config/feature_flags/history`.
- `"push": true` also tells phones to refetch their config. Only app flags need it.
- Values: live (Firestore) beats environment (`FLAG_STATION_STATUS_SHOW=true`)
  beats default.
- It fails closed: unknown, unreadable or not exactly `true` is off. Losing
  Firestore keeps the last known values.
- The Syncer follows the same document for `nationalRail.enabled` (server
  target): only a stored `false` stops it; with no stored value its own
  `nationalrail.live.enabled` decides.
- Staging and production are separate Firebase projects, so their flags are
  separate too.

## Some people first

An app flag can be on for chosen accounts while it stays off for everyone
else (owner, 2026-12-25): try a feature in production on your own phone and
the testers', then turn it on for everyone with the same flag.

```
PUT /api/v1/admin/flags
    { "users": { "nationalRail.enabled": { "add": ["<firebase uid>"] },
                 "nationalRail.mode":    { "add": ["<firebase uid>"] } },
      "reason": "owner beta", "push": true }
```

or from a terminal on the server, with that environment's key:

```
node dist/scripts/flagUsers.js list
node dist/scripts/flagUsers.js add nationalRail.mode <uid> --project <id> --reason "owner beta"
node dist/scripts/flagUsers.js remove nationalRail.mode <uid> --project <id> --reason "done"
```

- The account id is the Firebase uid (Firebase console, Authentication; or the
  admin console's user page). Up to 500 a flag; past that, turn it on for everyone.
- Lists live in the same document (`users`, beside `values`), are audited the
  same way, and `GET /admin/flags` shows them.
- **Only adds.** A list turns on a flag's app targets (`android`, `ios`) for
  those accounts, nothing else. It never turns on a server target, so the work
  the server does for everyone (the Syncer asking National Rail, the learning
  round) is still decided by everyone's value. A flag that is a server flag and
  an app flag (`nationalRail.enabled`) needs its server target on before a list
  makes any difference to it.
- **Every gate counts it.** The app's `flag.*` keys, the mode list (`/modes`,
  which decides the National Rail tile), the banner and About all read the
  flags for the caller's account.
- **How the server knows who is asking.** Rail-aware apps send their sign-in
  token (`Authorization: Bearer`) with home-config, `/modes` and About.
  `optionalUid` verifies it (signature, expiry; not the revocation lookup, which
  stays on the routes that change an account). A missing or bad token is never
  an error: that request gets everyone's values. Those answers carry
  `Cache-Control: private` and `Vary: Authorization`.
- **The app does not flicker.** home-config says who its flags were worked
  out for (`flag._for`) and which are on only for that account (`flag._user`).
  If an answer comes back for nobody while the app is signed in (its token did
  not arrive), the app keeps the ones that were on for that account for up to a
  day instead of switching them off. Everyone's values, the kill switch
  included, still apply at once. An answer cached for another account loses that
  account's own flags.
- Removing an account takes effect at that phone's next config fetch.
- Older builds send no token and are never on a list.

## A share of accounts

An app flag can also be on for a share of accounts, 1 to 100, while it stays
off for the rest (owner, 2026-12-25): a feature goes out in steps, say 10%,
then 50%, then everyone, while its cost and errors are watched.

```
PUT /api/v1/admin/flags
    { "percent": { "nationalRail.enabled": 10, "nationalRail.mode": 10 },
      "reason": "rail step 1", "push": true }
```

The admin console's Flags page has it under each app flag ("Before everyone"),
with the chosen accounts. `0` or `null` takes a share away. From a terminal:
`node dist/scripts/flagUsers.js share nationalRail.enabled nationalRail.mode nationalRail.banner 10 --project <id> --reason "rail step 1"`.

- **Everything a list does, it does.** It only adds, never turns on a server
  target, waits for a server-and-app flag's server side, counts at every gate,
  and is marked as the account's own (`flag._user`), so the app keeps it through
  an answer for nobody. Signed-out phones are never in a share; every app user
  is signed in.
- **One place per account.** An account's place, 0 to 99, comes from its id
  (`FeatureFlagService.bucket`, SHA-256), the same for every flag and on every
  server. So a share only grows: whoever had a flag at 10% keeps it at 50%. And
  two flags at the same share reach the same people, which matters for National
  Rail: the switch (`nationalRail.enabled`) and its mode tile (`nationalRail.mode`)
  must be given the same share, or only the overlap gets the tile.
- The same accounts are first for every feature. Fine at our size; a per-flag
  salt can come later if that ever matters.
- Lists and shares add up: a flag at 10% is also on for everyone on its list.
- Stored as `percent` in the same document, audited the same way, shown by
  `GET /admin/flags` (`percent`, `forSome`).

## How fast

| Target | On or off takes effect |
|---|---|
| `server` | Seconds, on every worker |
| `android`, `ios` | The app's next config fetch: a cold start (not every time it is opened), a background refetch (`notify.config.maxAgeMs`), or within minutes of a `push`. A phone that is off keeps its last value |

## Adding a feature

1. Add it to `FEATURE_FLAGS` with the targets that HAVE the feature. A target not
   listed cannot be turned on.
2. Server code: `FeatureFlagService.isOn('x.y')`.
   Apps: `flag.x.y` in home-config, "true" or "false" for the platform in
   `X-Stationly-Client` (or `?platform=`). Absent or anything else is off.
   A flag with the `server` target AND an app target (a feature the server
   provides and the apps draw, like `nationalRail.enabled`) is sent to an app
   as on only while the server target is on too.
3. When it has proved itself, set `defaultOn`, and later delete the flag. Only
   delete an app flag when no supported app reads it.

## Flags

| Flag | Targets | What |
|---|---|---|
| `stationStatus.show` | android, ios (1.2+) | The app shows station closures. It receives them either way: STATION_STATUS.md. iOS gets live changes over the WebSocket (`station_status` frame) and REST, not FCM |
| `dream.designer` | android (iOS untested, so not served to it) | The screensaver designer: more layouts, several stations, night. Off: the two classic layouts. App plan: StationlyUI docs/SCREENSAVER_DESIGNER_PLAN.md |
| `nationalRail.enabled` | server, android, ios | **The National Rail master switch.** Off: the Syncer stops asking National Rail, this backend serves no rail boards (503 `rail_off`) and drops any it is sent, the website shows station facts only, the mode tile is hidden, and the apps show saved rail stations as paused. Nothing is deleted. `national-rail/OPERATIONS.md`; also `src/scripts/railSwitch.ts` |
| `nationalRail.mode` | android, ios | Offer the National Rail mode tile, and only to builds at least `NATIONAL_RAIL_MIN_VERSION` (nationalRailGate.ts): national-rail/CONTRACT.md §6. Needs `nationalRail.enabled` too |
| `nationalRail.banner` | android, ios | The "New on Stationly: National Rail" card at the top of home and of the mode step, for every build offered the mode tile, every visit, until `RAIL_BANNER_UNTIL` (default 2027-04-01, London). Home's close hides it on that phone for `RAIL_BANNER_SNOOZE_DAYS` (14). Copy is served (`rail.banner.*`, `railBannerService.ts`). Needs `nationalRail.enabled` and `nationalRail.mode` too |
| `nationalRail.walkTime` | android, ios | Station settings' "Time to get here" for a rail station: trains you could not catch come off the board, the widget and the screensaver. Off: the setting is hidden and no train is left off for it; a time someone saved is kept and applies again when it is back on. Owner, 2026-12-22 |
| `widget.nudge` | server | iPhone widgets are told when departures at their stations change (a WidgetKit push, iOS 26+), as Android widgets are by FCM, and fetch for themselves. At most once every 10 minutes a phone and one lookup a station every 5, nothing 01:00 to 05:00 London; tune with `WIDGET_NUDGE_DEVICE_MIN`, `WIDGET_NUDGE_STATION_MIN`, `WIDGET_NUDGE_QUIET` (`01:00-05:00`, or `none`). Off: widgets refresh on their own schedule and when tapped. `widgetNudgeService.ts`. Owner, 2026-12-23; on for staging only (`FLAG_WIDGET_NUDGE=true`) |
| `nationalRail.learn` | server | The learning round (`railLearnRound.ts`): on one worker, every rail station in turn, one plain board each, within `RAIL_LEARN_CALLS_PER_HOUR` (default 600, at most 3,000), so stations nobody watches still teach where their trains go (`railStationReach`) and who runs them (`railStationOperators`). Skips stations with a live board held now; resumes from `railLearn/round` after a restart; a refusal that is not the spike arrest pauses it 15 minutes. Read for learning only: not stored, served or pushed. Off: only watched boards teach. Owner, 2026-12-24; on for staging only (`FLAG_NATIONAL_RAIL_LEARN=true`) |
| `nationalRail.web` | server | Live times on the website's station pages (`GET /api/v1/web/rail/:crs`). Off: 404, and the pages say live times are not available. Needs `nationalRail.enabled` too. WEB_STATUS_API.md, national-rail/PROJECT_PLAN.md Phase 6 |

## Not here

Percentage rollouts (accounts can be listed instead, above), and `notify.*`, which are settings
rather than features: see `notificationPolicyService.ts`.
