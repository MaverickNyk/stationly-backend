# National Rail: operations

How to turn National Rail on and off, what each switch does, what users see,
how to go live, and what to watch. Written 2026-12-19. Overview and links:
`README.md`. The wire shapes: `CONTRACT.md`. The history: `PROJECT_PLAN.md`.

## The switches

| Switch | Where | Default | What it does |
|---|---|---|---|
| `nationalRail.enabled` | Feature flag: `server`, `android`, `ios` | off | **The master switch.** Off: no live train times anywhere. See "What off does" below |
| `nationalRail.mode` | Feature flag: `android`, `ios` | off | Offer the National Rail tile when adding a station. Needs the master switch on too |
| `nationalRail.web` | Feature flag: `server` | off | Live times on the website's `/trains/<station>/` pages. Needs the master switch on too |
| `NATIONALRAIL_MIN_VERSION_ANDROID`, `_IOS` | Backend env | `999` | The oldest app build offered the tile. `999` means none yet. Staging: Android `2.0`, iOS `1.2` (2026-12-20; the `.env` before it is `.env.bak-20261220-rail-ios`) |
| `NATIONALRAIL_LIVE_API_KEY` | Backend env | none | The Rail Data Marketplace key, for the backend's own fetch when its cache is cold |
| `WEB_RAIL_FETCHES_PER_HOUR` | Backend env | `600` | The website's own budget of National Rail calls, per worker, per hour |
| `RAIL_REACH_FETCHES_PER_HOUR` | Backend env | `300` | Boards "Where are you going?" may fetch for a station not held, per worker, per hour; past it, the answer is what is learned |
| `RAIL_OPERATORS_PROBES_PER_HOUR` | Backend env | `60` | Companies looks (two calls each) a learning server may start an hour from the companies route |
| `RAIL_TWIN_RADIUS_M` | Backend env | `500` (at most 700) | How near a TfL stop must be to pair with a rail station by place alone; read when used, so `.env` counts |
| `nationalrail.live.enabled` | Syncer property (env `NATIONALRAIL_LIVE_ENABLED`) | false | The Syncer may ask National Rail at all. The pinned switch: off, nothing turns it on |
| `nationalrail.live.source` | Syncer property | `ldbws` | `ldbws` (live) or `fixture` (recorded boards, staging only) |
| `nationalrail.live.api-key` | Syncer property | none | The same key, for the Syncer |
| `nationalrail.live.interval-ms` | Syncer property | `30000` | How often it asks |
| `nationalrail.live.max-per-cycle` | Syncer property | `20` | The most stations it asks about in one cycle (it rotates through the rest) |

Flags are edited live in the admin console (Flags page) or with
`PUT /api/v1/admin/flags`; every edit needs a reason and is kept in
`app_config/feature_flags/history`. A live value beats the server's env value
(`FLAG_NATIONAL_RAIL_ENABLED=true`), which beats the default (off). Full guide:
`../FEATURE_FLAGS.md`.

Staging and production are separate Firebase projects (`mindthetimefcm` and
`stationly-prod`), so a flag edit on one never touches the other.

## Turn it off

Fastest: admin console, Flags, `nationalRail.enabled`, off for every target,
with "push" ticked so phones refetch their config.

The same with the API:

```
PUT /api/v1/admin/flags
{ "set": { "nationalRail.enabled": false }, "reason": "why", "by": "name", "push": true }
```

Or from a terminal with the environment's service account (no admin key needed,
same audited edit; `--project` must name the key's own project, so a key for the
wrong environment refuses):

```
FIREBASE_KEY_PATH=<service account> npx ts-node src/scripts/railSwitch.ts off --project <id> --reason "why"
FIREBASE_KEY_PATH=<service account> npx ts-node src/scripts/railSwitch.ts status
```

A live value beats every server's env value, so to keep things off, use the
live value. To stop the Syncer for good, set `NATIONALRAIL_LIVE_ENABLED=false`
and redeploy it.

The Syncer also follows the backend itself. Every reply to a batch of boards
(`POST /internal/station-updates`) carries `rail`: whether this backend takes
rail boards now, its env value included. Once a reply says `false`, the
Syncer makes no calls (`[NR] Switched OFF by the backend`) until a reply says
`true`. So a backend left off by its env, with no live value stored, no
longer has a Syncer spending the quota on boards it drops (code review,
2026-12-22).

A reply with no `rail` at all comes from a backend older than National Rail,
which takes no rail boards, and counts as `false`. So rolling the backend back
alone also stops the Syncer's rail calls at its next batch. Turning the flag
off first is still the clean order: it stops rail everywhere at once and says
why in the log (PR #94 re-review, 2026-12-27). At start, a backend that is not
listening yet is asked again after 10 seconds, not a minute.

A backend worker that has not read its live flags since it started (the first
seconds after a restart) says `railPending: true` instead of `rail`, unless
`FLAG_NATIONAL_RAIL_ENABLED` pins it. The Syncer keeps its last answer then,
and with none yet asks again after 10 seconds. Saying `false` there paused
rail and reset every rail schedule on each backend restart (PR #208 review).

A "no" does not wear off. While rail is off the Syncer sends no rail
batches, so at night, or with only rail stations subscribed, no TfL batch
comes to renew the answer either; an old "no" once counted for nothing and
turned rail back on every few minutes all night (Syncer code review,
2026-12-22). Instead the Syncer asks: while the answer is "no" (or not heard
since it started), it posts an empty batch `{}` once a minute at most, and
the reply carries `rail` like any other. Switched back on, the Syncer resumes
within about a minute. A backend it cannot reach leaves the last answer
standing: off stays off, on stays on. Never heard at all, the flag decides.

### How fast

| Part | Takes effect |
|---|---|
| Backend | Seconds, every worker (Firestore listener) |
| Syncer | Its next cycle, under 30 s. Logs `[NR] Switched OFF by nationalRail.enabled` and makes no more calls |
| Website | Seconds: `/api/v1/web/rail/:crs` answers 404, pages say live times are not available |
| Android, iOS | The next config fetch: a cold start, a background refetch, or minutes after a push. A phone that is off keeps its last value |

Checked on staging 2026-12-19: within one cycle of each edit the Syncer
logged the change (off at 06:35:18, back on at 06:43:48, when it sent all four
boards in that one cycle), and the website endpoint went 404, then 200.

## What off does

| Where | Off |
|---|---|
| Syncer | No calls to National Rail. Back on, every board goes out in the first cycle, not at the next heartbeat |
| Backend boards | `GET /stations/:id/predictions` for a `9100` station: 503 `{ "code": "rail_off" }`, even with a board held. Boards from a Syncer that has not heard yet are dropped at `/internal/station-updates` |
| Backend selection | Rail search, resolve, lines and route: 503 `rail_off`. `/modes` leaves the tile out |
| Live stream (iOS) | No rail snapshot; a rail subscription is kept (not dropped as unknown), so it fills again when switched back on |
| Website | 404 from the board endpoint; the station pages still show the station facts |
| App home board | "Live train times paused", "Your station is saved", the board keeps its rows, footer says "Paused", no strip, no train sheet |
| App status card | "Train times paused", "Your stations are saved", with a pause icon (never a green tick) |
| Widget | The same message and rows, footer "Paused" in grey, redrawn when the flag changes |
| Screensaver | The same message on every rail station; the summary layout's status line says "Live train times paused" |
| App fetching | Rail boards are not asked for, and not counted, so a phone of rail boards never looks offline |
| Banner | Gone: `rail.banner.show` is false unless the switch and the mode tile are on for that account and build, and `nationalRail.banner` is too |
| Setup's operators and suggestions | `GET /stations/operators/:id` and `/stations/reach/:id`: 503 `rail_off` |
| Learning round | Stops (`RailLearnRound` checks the switch as well as `nationalRail.learn`) |
| Fares tile | Kept beside a saved rail station: National Rail's peak and off-peak times are fixed rules, not live data, and need nothing from National Rail |

Off deletes nothing: saved stations, their settings, widgets and FCM topic
subscriptions all stay. TfL is untouched by every switch here.

The app's copy is served: `board.rail.paused`, `board.rail.paused_detail`,
`explore.rail.card.paused`, `explore.rail.card.paused_sub`,
`explore.rail.sheet.paused`, `explore.rail.sheet.paused_station`.

The apps hear `flag.nationalRail.enabled` as off whenever the server target is
off, even if their own target is on (`homeConfigKeys`): a phone never asks for
what the server no longer serves.

## Turn it back on

Android phones redraw as soon as they hear the flag, then fetch every rail
board whole (they fetched none while paused). The Syncer resends every board
in its first cycle.

The same edit with `true`, or remove the live value to go back to each
server's env value:

```
FIREBASE_KEY_PATH=<service account> npx ts-node src/scripts/railSwitch.ts clear --project <id> --reason "why"
```

## Going live in production (owner)

In this order. Nothing here has been done in production.

1. Rail Data Marketplace: a production key for the Live Departure Board
   product, and the quota confirmed (see "Quota").
2. Firestore `stationly-prod`: seed the rail stations
   (`seedRailStations.ts --write --project <id>`, 2,605 docs) and the mode doc
   (`seedNationalRailMode.ts --write --project <id>`; both refuse without
   `--project` naming the key's own project, and production also needs `--prod`). Check `modes/national-rail` has no `deleted`
   field (on staging it carried `deleted: true` from July and had to be
   removed).
3. Backend: GitHub secrets in the backend repo's `production` environment,
   `NATIONALRAIL_LIVE_API_KEY`, `NATIONALRAIL_MIN_VERSION_ANDROID` and
   `NATIONALRAIL_MIN_VERSION_IOS` (the first store build of each app that ships
   rail; unset, each stays at `999` and no build is offered rail).
   `deploy-prod.yml` passes them into `.env.prod` (2026-12-26); never edit the
   server's `.env` by hand, every deploy rewrites it. The `FLAG_NATIONAL_RAIL_*`
   env pins stay unset in production: the flags are switched in Firestore.
   Deploy the backend.
4. Syncer: GitHub secrets in the Syncer repo's `production` environment,
   `NATIONALRAIL_LIVE_ENABLED` (`true`) and `NATIONALRAIL_LIVE_API_KEY` (its
   own key, not staging's: the 5,000 an hour is per key). Its `deploy-prod.yml`
   passes them (Syncer `nationalrail/live/README.md`, "Production"). Deploy the
   Syncer after the backend. Deployed without them it runs with rail off and
   TfL unchanged.
5. Flags: `nationalRail.enabled` on (server, android, ios), then
   `nationalRail.mode` and `nationalRail.banner` on (android, ios) once each
   app's build is in its store, then `nationalRail.web` on when the website
   is. `nationalRail.walkTime` stays off. `widget.nudge` (server, and
   `FLAG_WIDGET_NUDGE=true` in the env, as on staging) only after its cost has
   been watched on staging (`/internal/stream-stats`, `widgetNudge`).
   Its pacing is per backend worker (WidgetNudgeService): staging's several
   workers can nudge a phone up to once each per 10 minutes, production's one
   worker exactly once.
   Learning never runs in production (`RAIL_LEARNING` is off there): copy
   staging's with `copyRailLearning.ts --prod` before the first users, and
   again whenever staging has learned more ("Learning on staging only").
   To try it on your own phone first: turn `nationalRail.enabled` on for the
   server only, then add your account to the app flags' users lists
   (`PUT /api/v1/admin/flags` with `users`, or `flagUsers.js add`; see
   `docs/FEATURE_FLAGS.md` "Some people first"). Then give everyone it in
   steps with a share of accounts ("Launch plan" below). Ship the backend
   before the apps: old apps send no account and are unaffected.
6. Website: Cloudflare cache rule for `/api/v1/web/*`, the NRE logo (needs
   NRE's permission; the words are used until then), links to `/trains/`.
7. iOS ships rail too (tested on staging with `NATIONALRAIL_MIN_VERSION_IOS=1.2`).
   Until its build is in the App Store, leave `NATIONALRAIL_MIN_VERSION_IOS`
   unset in production and the `ios` targets off.

## Learning on staging only (`RAIL_LEARNING`, `copyRailLearning.ts`)

Owner, 2026-12-26: learning costs Firestore reads and writes and National
Rail calls, so only staging learns; production reads what staging learned,
copied by hand.

- `RAIL_LEARNING` (`on` or `off`); unset, it is on only when `APP_ENV` is
  `staging`. Off: no listening to boards, no look either side of now in
  station settings, no learning round, no writes. The server logs
  `RAIL_LEARNING: on` or `off (reads only)` at start.
- To copy, from a machine with both environments' Firebase keys:

```
node dist/scripts/copyRailLearning.js --from-key <staging key> --to-key <target key>          # dry run
node dist/scripts/copyRailLearning.js --from-key <staging key> --to-key <target key> \
     --to-project <target project id> --write --prod [--prune]
```

  It copies `railStationOperators` and `railStationReach` whole (about 5,200
  reads on staging and 5,200 writes on the target, only when run), stamped
  `updatedAt` now, so the target's servers pick them up within 3 hours
  (companies) and 10 minutes (destinations) with no restart. `--prune`
  deletes target records staging does not have. Refused: the same project
  without `--to-prefix`, a source under 200 records, a `--to-project` that
  is not the target key's, a production target without `--prod`.
- On a server that does not learn, the two stores are held like TfL's
  reference data (`railLearningReplica.ts`): the syncing worker reads only
  records changed since its checkpoint (`lastUpdatedTime`, which the copy
  stamps) at boot and listens for more, keeps them in SQLite
  (`rail_learning`) and memory; the other workers reread SQLite every 10
  minutes. Every per-request read (a station's companies, its destinations,
  the sizes search ranks by) is answered from memory. A restart costs about
  two reads (checked on staging with `RAIL_LEARNING=off` for a few minutes,
  then put back). A copy writes only new or changed records, and the target
  reads each once.
- When to copy: before the 10% step, and after any sweep or timetable
  import worth having (say weekly while rolling out).
- Costs now (2026-12-26): the companies index reads only stations changed
  since its last look every 3 hours and everything once a day (was all 2,600
  every 3 hours, about 21,000 reads a day per worker); destination counts
  wait an hour in memory (were written every 5 minutes) and are saved on
  shutdown; the learning round saves its place every 10 minutes (was every
  minute). Checked on staging: a copy into `test_` collections, the guards,
  a second run finding all the same (then deleted).


### Kept for good (owner, 2026-12-30)

Learned companies (`railStationOperators`) and destinations, slots and counts
(`railStationReach`) no longer expire. Until 2026-12-30 each was dropped 35 days
after it was last seen (`KEEP_DAYS = 35`), which would have emptied
production's copy by itself about 35 days after the last copy, since production
never learns. Now `KEEP_DAYS = Infinity` in both stores and `keptSince(now)` is
the one place the cutoff is worked out; set a number there to bring expiry
back. Same code on staging and production.

What follows from it:
- **Learning can stop.** Once a sweep finds almost nothing new, switch off
  `nationalRail.learn` on staging and copy to production one last time. The plan
  (2026-12-30): after the 2027-01-04 sweeps.
- **A company or route that ends is not forgotten by itself.** Remove it by hand
  in the staging record (delete the code from `ops`, or the station from `to`
  and `n`, and set `updatedAt` to now so the companies index notices), then
  copy again. A franchise change is the usual case. Servers drop it within
  about 10 minutes, no restart: a fresh read replaces what a server holds,
  and station search trusts the companies index over a server's older copy
  (PR #211 review).
- **"No direct trains" (`confident`)** still needs slots seen in the last 35
  days (`RailStationReach.CONFIDENT_DAYS`): the slots are kept, the trust in
  them lapses. With learning stopped, the app goes back to hinting a month or
  so later instead of blocking a direct train that started since (PR #211
  review).
- **The timetable import's trust still lapses** 35 days after the last import
  (`TIMETABLE_TRUST_DAYS` in `railStationReach.ts`): that is trust in a file
  that may be out of date, not learned data. What the import wrote stays.

## Quick learning sweep (`learnRailNow.ts`)

Learning from boards people watch, plus the round (about 9 hours at 600
calls an hour), is slow to cover 2,605 stations, and holidays teach nothing.
One sweep looks at every station's live board once, unknown stations first,
and records companies and destinations the same way, in about 2 hours.

```
node dist/scripts/learnRailNow.js                                    # dry run: 10 stations, nothing written
node dist/scripts/learnRailNow.js --crs CLJ,PAD                      # dry run of chosen stations
node dist/scripts/learnRailNow.js --write --project <id>             # every station
  [--only-unknown] [--limit <n>] [--calls-per-hour <n>]              # default 2,000, at most 3,000
```

- Needs the environment's Firebase key and `NATIONALRAIL_LIVE_API_KEY` (from
  `.env` on a server); `--write` must name the key's own project.
- One look sees the next two hours, so run it on a normal service day in the
  daytime, and again on a Sunday for Sunday-only trains. It never decides
  "no direct trains": that comes only from the timetable.
- Budget: with the Syncer's usual 800 an hour and the round's 600, the
  default stays well inside the licence's 5,000. A refused key (401, 403) or
  a quota refusal (a 429 that is not the spike arrest) stops it;
  `--only-unknown` carries on. A server error (5xx) only skips that station:
  GLT gets a 500 every time and stopped both December sweeps early. Five in a
  row stop it (National Rail itself down). Skipped stations are listed at the end.
- Firestore: a sweep reads about 5,000 documents at start (stations, the
  companies index) and saves every 500 stations (was every 50, which rewrote
  big stations dozens of times). A company seen within 3 days is not written
  again, so a sweep the day after another writes much less.
- Staging, 2026-12-26: 533 of 2,605 stations had companies after two
  holiday days. Sweeps are scheduled for Sunday 27 and Tuesday 29 December
  at 10:30 (`~/learn-sweeps.sh`, pid in `~/learn-sweeps.pid`, logs
  `~/learnRailNow-<date>.log`). Both stopped at GLT (see above). On 29
  December 2,559 stations had companies; `~/learn-sweeps.sh` was rewritten
  to sweep at 20:06 that evening, 30 Dec 10:30, Sunday 3 Jan 11:00 and
  Monday 4 Jan 10:30 and 18:00 (logs `~/learnRailNow-<date>-<time>.log`).
  Production: run it once before the 10% step.

## Refreshing the station list (`refreshRailStations.ts`)

`src/data/nationalRail/stations.json` came from NaPTAN area 910 in July 2026,
and nothing refreshed it. To bring it up to date:

1. Download NaPTAN's rail stops (public, Open Government Licence):
   `https://naptan.api.dft.gov.uk/v1/access-nodes?atcoAreaCodes=910&dataFormat=xml`
2. `npx ts-node src/scripts/refreshRailStations.ts --naptan <file.xml>` (dry
   run: candidates, moved over 100 m, renamed, new codes, no longer active,
   new without a code), then `--add <codes> --write` naming the new stations
   to take. Only named ones are added: area 910 also holds heritage lines,
   closed halts, Metro stops and bus links, and National Rail's live service
   knows many of those codes too. Rejected stops go in
   `src/data/nationalRail/notNationalRail.json` with a reason, and are not
   offered again. New codes for stations we have are reported, not taken
   (`--take-codes`): the Low Level and Thameslink platforms have codes of
   their own in NaPTAN but are one station with their main one here.
3. `npx ts-node src/scripts/makeRailCrsIndex.ts --out=<Syncer>/src/main/resources/nationalrail/rail-crs-index.json`
   (the Syncer asks National Rail by code; `nationalRail.test.ts` fails if
   the two drift), then deploy the Syncer.
4. `seedRailStations.ts --write --project <id>` in each environment.

Staging, 2026-12-26 (NaPTAN of that day, 27 MB, stops changed up to 21
December): 24 candidates, 6 added (BBZ Bristol Brabazon, OKI Okehampton
Interchange, BLI Blyth Bebside, NOP Northumberland Park (Tyne & Wear), BGY
Balgray, BUN Butetown), 19 recorded as not National Rail, nothing moved or
renamed, 8 codes reported and not taken, 11 Overground and Elizabeth line
platform entries no longer active in NaPTAN and kept (their stations stay
under their main entry). Now 2,611 stations; Syncer redeployed with the new
codes (backup `~/stationly_syncer.jar.bak-20261226a`). Production: the same
four steps.

New stations get their country from the nearest station. A station no longer
active in NaPTAN is only reported, since people may have it saved
(`--remove-gone` takes them out). A new station without a code is left out.


## Timetable import (what usually runs at each station)

Setup's operator plates, "Where trains from here go" and the greyed "No direct
trains from ..." rows come from what is known about each station. Learning
(railStationOperators.ts, railStationReach.ts, the learning round) only knows
what it has seen run, so a quiet day (Christmas) or a Sunday-only train leaves
gaps. National Rail's timetable fills them at once:

1. raildata.org.uk (the Rail Data Marketplace account), "Darwin Timetable
   Files", Data files: download the newest `PPTimetable_<ts>_v8.xml.gz` and the
   `PPTimetable_<ts>_ref_v99.xml.gz` of the same run. Put both in
   `data/darwin/` (gitignored) on the backend server, or anywhere with `--dir`.
2. Dry run, then write, with that environment's service account:

   ```
   FIREBASE_KEY_PATH=<key> node dist/scripts/importRailTimetable.js
   FIREBASE_KEY_PATH=<key> node dist/scripts/importRailTimetable.js --write --project <id>
   ```

   The dry run lists every service date in the file with its trains and how
   it was read (a file holds about two days, plus a few trains either side):
   - "whole day, counted": compared with the fullest date after scaling each
     by its kind of day (a Saturday runs about 85% of a weekday's trains, a
     Sunday about 60%), so a whole Sunday is never mistaken for a partial one;
   - "holiday": a bank holiday (`src/utils/bankHolidays.ts`, the same list the
     Fares card uses), or any day from Christmas Eve to 2 January. Its trains
     add operators and destinations but it never counts as a weekday,
     Saturday or Sunday read. A file holding only holidays writes nothing;
   - "edge of the snapshot": too few trains to be a whole day; left out.

   It then prints the trains on whole days, how many divides and joins it
   could follow, and a few big stations' operators and destinations (Kings
   Cross, St Pancras, Reading, Manchester Airport, Gatwick, Oxford, Birmingham
   New Street, Bicester Village): check them before `--write`.
3. Do it on three days of an ordinary week: a weekday, a Saturday and a Sunday.
   Until all three are in (within 35 days, `TIMETABLE_TRUST_DAYS`), the import
   only adds operators and
   destinations; with all three, a station missing from where a station's
   trains go means no direct trains, and setup greys it out. That trust lapses
   by itself 35 days after the last import, back to learning's rule (the
   destinations it wrote stay: learned data is kept for good). Top up
   the bank holiday list once a year (it runs to the end of 2027).

It refuses a file with fewer than 12,000 passenger trains per whole weekday
(10,200 per Saturday, 7,200 per Sunday: a broken or partial file), and never
trusts "no direct trains" when it could not follow
the file's divides and joins (a portion's stations would look unreachable) or
found trains at under 90% of stations (its places not matched to ours). It
leaves out charters, buses, ships and empty trains.
A re-run of the same file adds nothing twice. It costs one read per rail
station (2,600) and about 5,200 writes.

Later, automatic: the Syncer's `DarwinTimetableFeedClient` is a stub waiting
for the timetable feed's credentials (`DARWIN_TIMETABLE_FEED_URL`, `_USERNAME`,
`_PASSWORD`); with them, a daily load could run this import every night.

## Launch plan (owner, 2026-12-25)

The owner's plan: send both apps for review (about a week), wait about a week
for people to update, and once about 70% are on a rail build, give National
Rail to everyone, then maybe tell people about it. Every step below is the
owner's to approve; nothing here has been done in production.

**Before review (week 0)**

1. "Going live in production" steps 1 to 4 above: the key and quota, the
   stations seeded, the backend deployed with every rail flag off and
   `NATIONALRAIL_MIN_VERSION_ANDROID` / `_IOS` set to the builds being
   submitted, then the Syncer. Old apps see nothing different: every rail
   gate is closed and they send no account.
2. `nationalRail.learn` (server) on, if the quota allows, so setup's
   suggestions and operator lists are filled in by launch day (it learns every
   station within `RAIL_LEARN_CALLS_PER_HOUR`; a full pass takes days).
3. Your own phone and the testers': `nationalRail.enabled` on for the server
   only, then your accounts added to `nationalRail.enabled`, `nationalRail.mode`
   and `nationalRail.banner` (admin console, Flags, "Before everyone"). The
   review builds can then be tried in production by you, and by nobody else.

**While in review and updating (weeks 1 and 2)**

4. Watch the admin console's Analytics page, "Ready for National Rail": of the
   people active in the last 30 days, how many are on a rail build, per app.
   It counts against the same `NATIONALRAIL_MIN_VERSION_*` floors.

**Launch, in steps (about 70% ready)**

5. Give the three app flags the same share, in steps, a day or two apart:
   `percent` 10, then 50, then turn the app targets on for everyone (and take
   the share away). The same share for all three matters: an account's place is
   the same for every flag, so equal shares reach the same people, and the
   switch and its tile agree.

   ```
   PUT /api/v1/admin/flags
       { "percent": { "nationalRail.enabled": 10, "nationalRail.mode": 10, "nationalRail.banner": 10 },
         "reason": "rail launch step 1", "push": true }
   ```

   At each step, watch before the next: the quota (`[NR] cycle` lines, the
   hourly cap, any `429`), backend errors, `/internal/stream-stats`, and the
   rail rows of the admin's activity (`rail.banner.*`, `board.added` with
   `from=rail_banner`). Going back is the same edit with a smaller share; the
   master switch's server target turns everything off at once ("Turn it off").
6. `nationalRail.web` (server) on when the website's `/trains/` pages are
   linked. `widget.nudge` only after its cost is known.

**Telling people (optional)**

7. The banner already tells everyone who opens the app, until 1 April 2027.
   It speaks about each phone's own stations where it can
   (`rail.banner.personal`, default `twin,nearby`, owner 2026-12-26):
   - **twin**: a saved Tube, DLR, tram, Overground or Elizabeth line board at a
     National Rail station turns the heading into "National Rail at
     Paddington" (`rail.banner.twin_title`, `twin_body`, `twin_cta`) in
     whichever look is due, and its action opens that station's setup. The
     phone pairs them itself from `GET /stations/rail-index`, whose rows carry
     a sixth cell since 2026-12-26: the ids of the TfL stops at that station
     (`RailInterchange.twinIds`, the same place-and-name rule as the "Also
     here" roundels, then the nearest station within 500 m by place alone,
     `RAIL_TWIN_RADIUS_M`, at most 700). Only stations where a company other
     than TfL's own (London Overground, Elizabeth line) is known to call: an
     Overground-only station would repeat the Overground board; read from
     the shared companies index, so every worker sends the same list. No
     location is involved. Right after a start the list has no pairs for
     about 15 s; phones holding a list without pairs fetch it again within
     the hour. Every such board gets its own card, drawn just above it in
     the list or on its page in the carousel; one hide hides them all.
   - **nearby**: otherwise, the nearby look in place of the one due, where
     location is already allowed and the phone has a precise fix (never asked
     for, never sent; at most every 30 minutes). Not once a phone has moved to
     the quieter later look.
   - `-` turns both off. Events carry `personal` (twin, nearby or none), and a
     twin tap is `target=twin`.
   On the "How are you travelling?" step, National Rail is the full-width
   "New" tile while the banner runs (`rail.banner.mode`, until
   `rail.banner.until`, 1 April 2027 by default). After that it is an ordinary
   tile, first in the grid, left of Bus (`rail.mode.first`, default true; the
   server orders `/modes`, so every build offered the mode gets it; false puts
   it back in the list's own order). Builds not offered National Rail get
   their list unchanged.
   A notification or email is a separate decision: draft it and send it to
   yourself first. Nothing is sent automatically. Mind the old builds: the
   admin console's notifications target everyone, a line, a topic, accounts
   or devices, not a build, so a push to everyone also reaches phones that
   cannot show National Rail yet. Either word it as "update to get National
   Rail", or add a build audience to `NotificationService` first (not built).
   An email from the Email studio has the same choice.

## Quota

The licence (NRE Developer Guidelines v06.01): calls should be user driven,
light automated use up to 5,000 requests an hour, charges above 5 million
requests in four weeks.

Measured on staging, 2026-12-19, 4 watched stations (St Pancras, Farringdon,
Waterloo, Bicester Village): about 7 calls a cycle, so about 1.75 calls a
station every 30 s, about 210 a station an hour. A busy board costs more than
one call (its plain board and the stops of its later trains), a quiet one
sometimes a second look two hours ahead.

Measured again 2026-12-23, the same 4 stations: 515 to 870 calls an hour
(fewest overnight, most at the peaks), well inside 5,000.

**Since 2026-12-26 each station is checked on its own schedule**
(`RailCheckSchedule`): every 2 minutes to start, 1.5 times longer after each
check that finds nothing changed, up to 10 minutes (30 with no trains on the
board), and back to 2 on any change. First measure on staging, same 5
stations on Boxing Day evening: 30 calls in the first 17 minutes, against
about 190 at the old fixed 30 s. A busy board changes most checks and stays
near 2 minutes, about a quarter of the old calls; a quiet one costs far less.
Settings: `NATIONALRAIL_LIVE_CHECK_MIN_MS`, `_CHECK_MAX_MS`,
`_CHECK_QUIET_MAX_MS`, `_CHECK_GROWTH`, `_PHONE_HEARTBEAT_MS` (Syncer). The
paragraph below describes the old fixed interval.

At that rate, 5,000 an hour covers about 23 watched stations at the 30 s
interval. `max-per-cycle` 40 could reach about 8,400 an hour. Before
production, pick one of: a longer `interval-ms` for rail (60 s halves the
calls), a lower `max-per-cycle`, or a paid tier.

The Syncer has a ceiling of its own (code review, 2026-12-25): at most
`NATIONALRAIL_LIVE_CALLS_PER_HOUR` calls (`nationalrail.live.calls-per-hour`,
default 3,500, 0 for none) in any 60 minutes, counted per minute. A call
over it is not sent: the station is treated as a refused one (429), so every
board backs off and comes back once the oldest minute drops out. 3,500 leaves
1,500 of the licence's 5,000 for the website, the backend's own fetches and
the learning round. The website adds up to
`WEB_RAIL_FETCHES_PER_HOUR` per worker on top, and the backend's own fetch adds
a call when a phone asks for a board the cache does not hold.

Learning, on top of the watched boards (2026-12-24):

- The learning round (flag `nationalRail.learn`, server only) spends
  `RAIL_LEARN_CALLS_PER_HOUR` (default 600, capped at 3,000) on one plain
  board a station, every station in turn: about 9 hours for all 2,600 (most
  cost two calls), at a different time each day, so every time of day and
  every weekday is seen over the weeks. Stations with a live board held are skipped. A refused key, a quota
  refusal or five server errors in a row pause it for 15 minutes; one
  station's server error only skips that station (`railFailure.ts`, shared
  with the sweep: GLT gets a 500 every time, and until PR #211 the round asked
  it every 15 minutes and never moved on). With the watched boards above
  (up to about 870 an hour for 4 stations), 600 keeps staging under 1,500.
- Operators: one look two hours either side of now, at most once a day per
  station, only for stations whose settings are opened (2 calls).
- `GET /stations/reach` shares the board call the app makes anyway.
- When National Rail's timetable feed is taken (owner: a download and
  credentials), reach and operators come from it and the round can drop to
  a check.

The Syncer logs every cycle:

```
[NR] Cycle #21 | 4 fetched | 2 published | 0 failed | source=ldbws | calls today=167 | last hour=212
```

## Watch

- Syncer: `journalctl -u stationly.service | grep "\[NR\]"`. A 429 that
  names the gateway's spike arrest (`policies.ratelimit.SpikeArrestViolation`,
  100 calls a second shared by every consumer, which RDM support says refuses
  everyone at a busy moment) is asked again once, two or three seconds later; still
  refused, that station is skipped and goes first next cycle, with no pause.
  Any other 429 (a quota, or no reason given) backs off every board
  (`nationalrail.live.backoff-ms`, default 60 s). Each refusal logs the
  gateway's reason. A second try that works logs nothing else, so the cycle
  line counts them: `| spike arrests asked again today=N` (shown once N is
  above 0). An auth failure logs every 10 minutes.
- Why: on staging, 2026-12-22 20:00 to 2026-12-23 16:40, 25 calls of about
  15,500 were refused, 13 of them between 08:26 and 09:00, each at the top of
  an even minute, and each paused every board for a minute at the morning
  peak. The backend's own fetch asks again the same way (`isSpikeArrest`).
- Backend: `pm2 logs stationly-backend`. Flag edits log `FLAGS: ... by <name>`.
- Android FCM size: rail pushes are trimmed under 3,800 bytes
  (`RailFcmTrim`), stops first, then later trains, then messages down to one
  short one. FCM holds a rail push 15 minutes for a phone it cannot reach (TfL:
  90 s), the length of the rail phone heartbeat.
  A trimmed push carries `"trimmed": true`, and the app then refreshes only
  the head of the board it holds. When the trains it holds past a push run
  short, the phone fetches the full board from the backend (at most once per
  station every 10 minutes; served from the cache, so no National Rail call).
  Expect `GET /stations/9100…/predictions` from phones at about that rate
  per busy station.

## Testing the switch

`src/tests/railSwitch.test.ts` covers every entry point off and on. The Syncer
side is in `NationalRailLiveTest` (the switch stops every call; only an
explicit `false` in the flag document stops it). The app side is in
`RailUiTest`, `RailNetworkTest` and `WidgetRailTest`. The staging run above was
checked on a Pixel 10 Pro Fold: home, widget and screensaver paused, then back.
