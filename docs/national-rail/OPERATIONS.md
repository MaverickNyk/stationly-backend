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

In this order. **Done 2026-12-31** (owner): the secrets, the backend and
Syncer deploys, the station and mode seeds, the timetable load, and rail on
for one account. **Still to do for the 2027-01-01 change** (TfL trains left
off rail boards): deploy the backend, deploy the Syncer, then
`ops/rail-timetable.sh prod` again ("TfL trains on rail boards" below).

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
   Its pacing is per backend worker (WidgetNudgeService): with one worker a
   phone is nudged at most once per 10 minutes, and each extra worker could
   add one more. Staging runs one (checked 2026-12-31); production's deploy
   starts one (`pm2 start ... -i 1`), not checked on the server.
   Before the first users, load the timetable staging was checked with:
   `ops/rail-timetable.sh prod` ("Station companies and destinations"
   below). It needs the backend deployed (step 3) and the stations seeded
   (step 2), and it arms the reminder email.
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

## Station companies and destinations (Network Rail's full timetable)

A station's companies (station settings, search cards, the TfL pairs in the
station list) and where its trains go directly ("Where are you going?", the
greyed "No direct trains" rows) come from Network Rail's full timetable,
loaded in two steps (owner, 2026-12-31: replaces learning from live boards,
which was removed). The timetable is the plan, so diversions, specials and
holiday changes do not get stored for good, and a station is complete from
the first load.

### The quick way: one command per environment

A reminder email tells support when to do this (below). Then, from your Mac:

1. **Download** on raildata.org.uk: "NWR Schedule" (Network Rail, Open
   Government Licence 3), Data files, the newest
   `CIF_ALL_FULL_DAILY_toc-full.json.gz` (about 140 MB). Take one made on or
   after the day the old timetable ends: the build reads the four weeks
   after the extract was made, so an earlier file still holds the old
   trains. Keep it zipped.
2. **Put it in the folder** `nr-timetable` beside `stationly-backend`
   (`RAIL_TIMETABLE_INBOX` to use another). The newest file there is used.
3. **Staging:** in `stationly-backend`, run

   ```
   ops/rail-timetable.sh staging
   ```

   It compiles and builds the data on the Mac (step 1 below: no Firestore,
   no National Rail calls), runs the station check, uploads the data file
   (about 4 MB) to staging, shows the dry run, asks (`yes`), writes only the
   changed stations, waits until the backend holds them (a second dry run
   finds nothing), copies the server's before-copy back to
   `data/rail-timetable/`, and remembers which data file it loaded
   (`data/rail-timetable/applied-staging.json`). The new build waits as
   `latest-build.json` until it is loaded: a run that stops (new stations,
   a "no") leaves the file staging was loaded with, and what production
   gets, as they were.
4. **Check the staging app:** station settings (companies) and "Where are
   you going?" for a few big stations and one you know changed.
5. **Production:** `ops/rail-timetable.sh prod`. It loads exactly the data
   file staging was loaded with (checked by its SHA-256), with the same dry
   run, question and wait. It refuses if a newer timetable file is waiting
   in the folder than the one staging was loaded with, a production key that
   is not production's, and a staging key that is (the project is read by
   `applyRailTimetable.js --which-project`, the way the write reads it).

Options: `--file <cif>` (staging: a file other than the newest), `--yes`
(no question), `--ignore-new-stations` (load although the station check
found possibly new stations). The ssh key and host come from
`Env/<Staging|Prod>/ssh/connect.sh` beside the repo.

**The station check** (staging, before anything is uploaded). The build
lists places in the timetable that have passengers and a station code but
are not one of our stations, leaving out the ones a person has already judged
not National Rail (`src/data/nationalRail/notNationalRail.json`: Tyne and
Wear Metro, Sheffield Supertram, the Underground's own platforms, Eurostar
stations abroad, heritage lines). If any are left, the script lists them and
stops. For each:

- a real new National Rail station: add it to the station list
  (`refreshRailStations.ts --naptan <file> --add <CRS> --write`), make the
  Syncer's index (`makeRailCrsIndex.ts`), deploy the backend, run
  `seedRailStations.ts --write` on staging and later production, and deploy
  the Syncer (it asks National Rail by these codes);
- not National Rail: add `"9100<TIPLOC>": "<why>"` to `notNationalRail.json`;
- a platform of a station we have, under a code of its own: add it to
  `CRS_ALIAS` (or `TIPLOC_ALIAS`) in `railSchedule.ts`, as Aberdare's second
  platform (XCB, 2026-12-31; its trains also call at Aberdare's main code).

Then run it again. It also lists our stations with no trains in the dates
read (closed for works, seasonal, gone): reported only. A station that has
really closed stays in the list until a person takes it out
(`refreshRailStations.ts --remove-gone`), because people may have it saved.

The 2026-12-22 extract's check, recorded: 59 codes, of which 58 not National
Rail (added to the list) and XCB, Aberdare's second platform (now mapped to
Aberdare; nothing in the data changed, as those trains also call at ABA's main code).

### The reminder email

`services/nationalRail/railTimetableReminder.ts`. Production's backend
(`APP_ENV=production`; `RAIL_TIMETABLE_REMINDER=off` stops it, `=on` turns
it on elsewhere) emails `RAIL_TIMETABLE_REMINDER_TO`, by default
support@stationly.co.uk, through Resend: first 21 days before the timetable's
`until` at 09:00 London, then every 7 days (14 and 7 days before, the day
itself, then weekly) until a newer timetable is loaded on production, which
moves `until`. The email has the steps above. For the December 2026
timetable (until Saturday 15 May 2027): 24 April, 1 and 8 May, 15 May, then
weekly.

Cost: `until` comes from the copy in memory, so the hourly check (leader
worker) reads nothing; when an email is due, one read and one write of
`app_config/rail_timetable_reminder` claim it, so no two servers or workers
both send it. A failed send gives the claim back and is tried the next hour.
Each claim carries a token: giving it back and marking it sent happen in a
transaction, only while the claim is still that sender's, so a slow send
never undoes a newer one. `until` is the date most stations hold (dates
over 240 days ahead left out), so one stray record cannot silence the
email, and a timetable counts as loaded once most stations have it.

By hand, on a server: `node dist/scripts/railTimetableReminder.js` (when the
next email goes, what it says) and `--send-test [--to <address>]` (sends it
now with "[Test]", no claim, the schedule unchanged).

It needs production to hold a timetable (its first `ops/rail-timetable.sh
prod`); before that it has no date and sends nothing. Staging was sent one
test on 2026-12-31.

### When something goes wrong

The command stops at the first problem and says what it was. Nothing is
written before the `yes`.

| What it says | What it means | What to do |
|---|---|---|
| `no CIF_ALL_FULL_DAILY_toc-full*.json.gz in ...` | the folder is empty | download the file into `nr-timetable` |
| `the file is not a whole .gz` | the download was cut short | download it again |
| `the build refused this file` | not a full extract, or too little of it read (the build says which) | download the newest full extract again |
| exits with code 3, lists possibly new stations | the timetable has codes our list does not | decide each one ("The station check" above), then run again |
| `the server's backend has no timetable scripts` | that server runs a backend from before PR #214 | deploy the backend first |
| `the ... server's key is for '...'` | the key does not match the environment named | check `Env/<Staging\|Prod>` and the server's `FIREBASE_KEY_PATH` |
| `refused: the server holds no rail stations` | `railStations` not seeded there | `seedRailStations.ts --write --project <id>` (and `--prod`) first |
| `refused: ... not the server's ...: a different station list` | the data was built against another station list | seed the same station list on that server, or rebuild from this repo |
| `refused: this timetable stood until ...` | the data file is past its date | build from a newer download |
| `... newer than the file staging was loaded with` (prod) | a newer download is waiting | run `ops/rail-timetable.sh staging` first |
| `... changed since staging was loaded` / `is gone` (prod) | the data file staging used was edited or deleted | run staging again |
| `the backend does not hold it all yet after 10 minutes` | the writes are done; the servers are slow to pick them up | run the dry run again later; it should say 0 |

**Undoing a load.** The writes only ever make the stored records match a
data file, so the way back is to apply the right one: rebuild from the file
you meant (or keep the previous `rail-timetable-<date>.json` in
`data/rail-timetable/`, while it is still in date) and run the command
again. Only the stations that differ are written. The `before-` copy on the
Mac shows exactly what each station held, for checking or for putting one
back by hand.

### The two steps the command runs

**Get the file.** As above: `CIF_ALL_FULL_DAILY_toc-full.json.gz`. Keep it zipped.

**Step 1, build** (anywhere; no Firestore, no National Rail calls, about 30 s and 750 MB):

```
node dist/scripts/buildRailTimetable.js --file <CIF_ALL_FULL_DAILY_toc-full.json.gz> [--out <file>]
```

It reads four ordinary weeks from the first Monday after the extract
(holidays left out), takes each train's plan in force per date (a
short-term plan over the permanent one; cancellations, buses, charters and
freight left out), and follows divides and joins (the sleepers at Edinburgh,
Machynlleth's coast portions) through stops no one boards at. Platforms filed
under codes of their own (Elizabeth line at Paddington and Liverpool Street,
HS1 at St Pancras, Ebbsfleet and Stratford International, Worcestershire
Parkway's upper level) count as their station. Out comes one data file
(`data/rail-timetable/rail-timetable-<date>.json` by default) with every
station's record and the date it stands until (`until`: the next timetable
change, from the permanent plans' end dates). It prints big stations' answers,
the stations with no trains and the codes it could not place: check them.
It refuses an extract that is not a full one, under 90% of dates read, too
few trains, under 90% of stations found or under 90% of divides and joins matched.

**Production's deploy** copies `dist/` but not `src/` and clears the
server's `data/` folder (except SQLite) each time: the command uploads the
data file just before applying, and copies the before-copy back to the Mac.

**Step 2, apply** (on the server, beside its backend):

```
node dist/scripts/applyRailTimetable.js --data <file>                                  # dry run
node dist/scripts/applyRailTimetable.js --data <file> --write --project <id> [--prod]
```

What is there comes from the backend's own copy in memory
(`GET /internal/rail-data`, loopback and the ingest secret), so it reads no
Firestore. Only stations whose companies, destinations, trains a day or
`until` changed are written, each whole; stations the timetable does not
have are marked `deleted: true`. Servers pick it up within minutes, no
restart. Before writing it saves what was there beside the data file
(`before-<project>-<time>.json`): a record of the old records, to check
against or to put a station back by hand. It is not a one-step undo (see
"When something goes wrong"). `--baseline-file <json>` compares against a
saved copy instead of the backend's memory (a dry run away from the
server); it writes nothing back by itself. Refused: old or foreign data, a backend not synced, data for another
station list, `--project` not the key's own, production without `--prod`.
Writes are batched by size (`BATCH_FIELDS`), since big stations hold
hundreds of fields.

**Staging, then production.** Apply on staging, check the app, then apply
the same data file on production (owner): production gets exactly what
staging was checked with, and nothing reads staging's database to copy it.
The first apply, over learned records or an empty project, writes every
station (about 5,200 writes, inside the free plan's 20,000 a day); after
that only changes. Production's first apply also arms the reminder email:
until production holds a timetable there is no `until` to remind about.

**When.** At each timetable change (May and December; the reminder email
says when) and, if wanted, monthly for short-term changes. Past `until`, if
no new timetable is applied, the data stays and is still offered, but "no
direct trains" is no longer said: the app goes back to hinting. `until` is at
most 235 days after the extract and trusted at most 240 days ahead: May to
December runs about 210 days (it was 200, which would have cut a May load's
trust a week short).

**How every server holds it** (`railDataReplica.ts`): like TfL's reference
data. The syncing worker reads only records changed since its checkpoint
(`lastUpdatedTime`, stamped by the apply) at boot and listens for more,
keeping them in SQLite (table `rail_learning`, its old name kept so the
checkpoint carries over) and memory; the other workers reread SQLite every
10 minutes, swapping only when a record differs, and never write to it. A
request never reads Firestore and never calls National Rail.

`GET /internal/rail-data` (what the apply compares against) answers 503
until the syncing worker's Firestore sync has succeeded since it started:
after a failed one (quota) its copy may be old, so the apply refuses rather
than compare against it. Restart the backend once Firestore answers again.

While a timetable is being applied, the station list (`/stations/rail-index`)
keeps its last whole TfL pairs until the companies have not changed for 15
minutes (longer than an apply, and than a worker's reread), so a phone
never keeps a half list for its week. On a project's first apply there is no
last list: the plain one is served (phones check it again within the hour).

**Divides and joins** are taken per pair of trains and date like plans: a
short-term one (`O`, `N`) over the permanent one, each place once.

Staging, 2026-12-30 and 31: extract of 22 December, window 3 to 30 January,
`until` 15 May 2027; 623,434 trains, 2,602 stations with trains, 7,983 of
8,182 divides and joins matched. Compared with what learning had: 97.4% of
its links are in the timetable, 23,000 more are, and 40 more stations get
companies (Harrow-on-the-Hill: Chiltern); the rest were learning's mistakes
(sleeper boards, joining portions, football specials). Applied in two runs
(the first ran out of the day's writes, which learning had used), then a dry
run found nothing left. No trains in that window: Barlaston, Deighton
(closed for the TransPennine upgrade), Dunrobin Castle, Manchester United FC,
Norton Bridge, Ravensthorpe, Stanlow & Thornton, Tees-side Airport, Wedgwood.

## TfL trains on rail boards (left out since 2027-01-01)

**Decision (owner, 2027-01-01).** National Rail boards show National Rail
trains only. The selection flow already kept National Rail to National Rail
stations (next section); the boards now match. TfL's own trains in National
Rail's feed are left out: `LO` London Overground, `XR` the Elizabeth line,
`LT` London Underground (the Bakerloo line to Harrow & Wealdstone, the
District line to Richmond and Wimbledon), and any bus replacing one of them.
People see those trains on their Overground, Elizabeth line or Tube boards,
as before.

**Why it cannot reach a TfL customer.** A TfL board and a rail board are
never the same board. Audited 2027-01-01 on staging: all 2,651 rail ids start
`9100`; none of TfL's 20,362 station records has an id starting `9100`; no
rail id or station code equals a TfL id. Each repo tells them apart the same
way (`RailBoardService.isRailId`, the Syncer's rail poller, the app's
`RailMode`), and their push topics are `Station_<id>`, so separate too. TfL
boards come from TfL's feed on the Syncer's TfL path, which this change does
not touch. At Stratford, someone with the Elizabeth line board (`910GSTFD`)
still sees every Elizabeth line train; someone with the National Rail board
(`9100STFD`) sees Greater Anglia and c2c.

**What changes, where (code):**

| Piece | File | What it does now |
|---|---|---|
| The codes, one place per repo | backend `src/services/nationalRail/tflRunTrains.ts`, Syncer `nationalrail/ldbws/TflRunTrains.java` | `LO`, `XR`, `LT`, in any case. Change both together |
| Boards | backend `nationalRailTransform.ts`, Syncer `NationalRailBoardTransform.java` | Drop those trains and buses. No `lineHint` any more |
| Fetching | backend `railBoardService.ts` (`fetchWith`), Syncer `LdbwsRestSource.fetch`, `RailStops.nextToAsk` | A full board with any TfL train also gets the plain board (up to 40 rows), as a busy one does; no stops looked up for TfL trains. Busy and quiet still judged on every row |
| Destinations | backend `railTimetable.ts` (`buildRead`) | A TfL journey adds its company but no destination |
| Company lists sent | backend `stationController.ts` (`/stations/operators`), `nationalRailSelection.ts` (search rows, suggestions) | Without TfL's own; their roundels stay in `alsoHere` |
| Destination search | `nationalRailSelection.ts` (`search` with `from`) | Leaves out stations only TfL trains call at |
| Stored companies | Firestore `railStationOperators` | Unchanged: still list TfL's own, because the TfL-only rule reads them |

**Which boards change.** 56 rail stations have TfL trains and another
company's (timetable 2026-12-22): 35 with the Overground (Clapham Junction,
Crystal Palace, Barking, Cheshunt, Bushey, Watford Junction, Euston...), 23
with the Elizabeth line (Paddington, Ealing Broadway, Reading, Abbey Wood,
Farringdon, Stratford, Liverpool Street, Shenfield, Burnham...), 5 with the
Tube (Richmond, Harrow & Wealdstone, Wembley Central, Elephant & Castle,
Upminster). Wimbledon is not one: National Rail lists only South Western
Railway and Thameslink there; its District line and trams are TfL's feed.
Their boards lose those rows; every other rail board is exactly as before.

**Calls to National Rail.** A board with no TfL train costs what it did. A
full board with some costs one more call (the plain board) and up to three
stop lookups a cycle, as a busy board. Abbey Wood's ten detailed rows were
about five Southeastern and Thameslink trains; now it shows two hours of
them (16 on 1 January evening). The plain board is 40 rows, TfL's among
them, so at a big shared station at the peak (Clapham Junction, Stratford)
it covers less than two hours, as every busy board does. Raising it
(LDBWS allows 150) would be one setting in each repo (backend `numRows=40` in
`railBoardService.ts`, Syncer `MORE_ROWS`), but the backend looks up stops
for every ten rows without them, so it costs calls; not done (PR #219
review, left to the owner). A quiet board shared with TfL (fewer than ten
rows, Ealing Broadway late in the evening) fills up from the two hours after
with its own trains only: counting TfL's, six Elizabeth line trains left
room for two more, and Elizabeth line trains took it (PR #219 review). Only stations someone watches are polled, so
the extra is a handful of calls an hour.

**Empty boards.** At Ealing Broadway nearly every train is the Elizabeth
line's; on 1 January (engineering work out of Paddington) National Rail listed
33 Elizabeth line trains and nothing else there, so the board was empty with
the engineering notice. That is what the empty board is for. Paddington showed
only Heathrow Express that evening for the same reason. An empty board is
checked as any board with no trains, at most every 30 minutes instead of 10
(Syncer `RailCheckSchedule`, judged on the board as shown). It still looks two
hours ahead, so a National Rail train appears long before it leaves, and an
app opening the board fetches it fresh past 2.5 minutes.

**Check it** (staging, header `X-Stationly-Key`):
- `GET /stations/predictions/9100ABWDXR` (and `9100CLPHMJ1`, `9100EALINGB`,
  `9100RICHMND`, `9100STFD`): no row with `operatorCode` `LO`, `XR` or `LT`,
  no `lineHint`.
- `GET /stations/predictions/910GSTFD`, `910GABWDXR`, `940GZZLUKSX`: the TfL
  boards, still full of Elizabeth line, Overground and Tube trains.
- `GET /stations/operators/9100PADTON` → `["GW","HX"]` (no `XR`).
- `GET /stations/search?mode=national-rail&searchKey=Whitechapel&from=9100PADTON` → `[]`.
- `GET /stations/reach/9100PADTON`: 115 destinations, none only the Elizabeth
  line reaches (140 before).
- `GET /api/v1/web/rail/ABW`: the website's board, same rule.
- The Syncer log: `[NR] Cycle #… | … 0 failed`.

**Going to production (owner), in this order:**
1. Deploy the backend (it carries the board rule for REST, the company lists
   and destination search).
2. Deploy the Syncer (the board rule for pushes and the live stream). Until
   it is deployed a push can still carry TfL rows, which the next REST fetch
   or push replaces; nothing breaks either way round.
3. Load the destinations: `ops/rail-timetable.sh prod`. Until it runs, the
   stored destinations still include places only TfL trains reach:
   `GET /stations/reach/…` lists them in `to`, but search (`from=`) and the
   suggestions (`top`) already leave them out, so nothing the app offers
   leads to an empty board. It loads the data file
   staging was loaded with on 2027-01-01 (checked by SHA-256): 151
   destination records change, every change a removal; company lists do not
   change. Dry run first, then type `yes`.
4. Check as above against `https://api.stationly.co.uk/api/v1`.

No app change and no setting: apps in the stores show whatever rows the
board has, and read an absent `lineHint` as no hint.

**Undo.** Revert the change in the files above (both repos) and deploy both.
For the destinations, load a data file built without the rule
(`ops/rail-timetable.sh staging` from the reverted code, then `prod`); the
copy saved before each load (`data/rail-timetable/before-<project>-<time>.json`)
is a record, not an undo.

## Stations only TfL trains call at (hidden for now)

**Decision (owner, 2026-12-31).** Overground, the Elizabeth line and the
Tube are their own modes in Stationly. At a station only their trains call at, a National
Rail board would repeat the TfL board, with worse times. So until the next
app release these stations are **hidden** under National Rail, and people
add them under Overground, Elizabeth line or Tube as before. In the next release
they come back with a card that points to the TfL board.

**Which stations.** Those whose companies in the timetable
(`railStationOperators`) are all `XR` (Elizabeth line), `LO` (Overground) or
`LT` (London Underground: Tube trains on Network Rail track), when TfL has
each of those modes at the station (`NationalRailSelection.onlyTflModes` in
`src/services/nationalRailSelection.ts`). The station's own TfL twin is its
rail stop (`910G…`), which holds the Overground and the Elizabeth line; the
Tube is a separate stop in the same TfL station (same `icsCode`: Gunnersbury
`910GGNRSBRY` and `940GZZLUGBY`), so a mode the twin lacks is looked for
there (`twinGroupModes` in `stationController.ts`).
On the 2026-12-22 timetable that is 95: 67 Overground only (Hackney Central,
Walthamstow Central, Chingford, Watford High Street, Canada Water...), 17
Elizabeth line only (Bond Street, Tottenham Court Road, Canary Wharf,
Woolwich, Ilford, Heathrow Terminal 4, Brentwood...), Whitechapel (both),
and 10 Overground and Tube (added 2026-12-31 after Gunnersbury showed on
production): Gunnersbury and Kew Gardens (District line), Queens Park,
Kensal Green, Willesden Junction, Harlesden, Stonebridge Park, North Wembley,
South Kenton and Kenton (Bakerloo line). The full list is in
`PROJECT_PLAN.md`, log 2026-12-31.

**What stays a rail station:**
- any station another company calls at, however rarely: Stratford, Liverpool
  Street, Clapham Junction, Paddington (55 such stations on the 2026-12-22
  timetable have one of the two lines plus another company), and Richmond,
  Harrow & Wealdstone, Wembley Central, Upminster and Elephant & Castle,
  which have Tube trains plus another company (56 stations in all);
- any station whose companies are not known yet: before a project's first
  timetable load nothing is hidden;
- any station with no TfL twin in that mode, so nothing is left with no board
  at all (none on staging: all 95 have their twin; the 10 with the Tube
  have it at the twin's TfL station, checked 2027-01-01).

**What users see:**

| Where | These 95 stations |
|---|---|
| National Rail station search and nearby | Not listed |
| Home banner ("National Rail near you"), `/stations/rail-index` | Not listed |
| "Where are you going?" (search with `from`) | Not listed since 2027-01-01: rail boards no longer show TfL's trains, so none would call there (next section) |
| Overground, Elizabeth line and Tube search | Listed, as always |
| Boards by id, the website's `/trains/` pages | Unchanged |

`tflOnly` is sent as null everywhere for now: the app's card for it opens at
the top of the station list, out of sight when the list is scrolled, so a tap
looked like nothing happened.

**Cost.** Worked out from the companies each server holds in memory: no
Firestore reads or writes, no National Rail calls. It follows the timetable
by itself: after a load, a station that gains another company comes back,
and one that loses its other companies goes. The station list changes ETag
then, and phones pick it up within their usual week (an hour if it has no
pairs).

**Check it** (staging, with the app key header `X-Stationly-Key`):
- `GET /stations/search?mode=national-rail&searchKey=Hackney%20Central` →
  `[]`; `searchKey=Stratford` → Stratford (London) first.
- `GET /stations/search?mode=national-rail&searchKey=Walthamstow&from=9100LIVST`
  → no Walthamstow Central (not a destination since 2027-01-01).
- `GET /stations/rail-index` → 2,516 stations on the 2026-12-22 timetable
  (2,611 without this rule; 2,526 before the Tube stations, 2026-12-31).
- To see the effect on a phone straight away, clear the app's data: it keeps
  the station list for up to a week.

**Next app release (to do, `PROJECT_PLAN.md` Phase 8):**
1. App: open the `tflOnly` card beside the tapped station (or scroll to it),
   on Android and iOS, in both themes. Decide Whitechapel: a card that offers
   either board, or leave it hidden.
2. Backend: send `tflOnly` from `NationalRailSelection.tflOnlyOf` (one TfL
   mode) in search rows, and stop leaving the stations out of search and
   nearby, but only for app versions with the fixed card (a version floor,
   as `nationalRailGate.ts` does). Older versions keep them hidden.
3. Keep them out of the station list and the banner for every version: a
   rail banner should not suggest an Overground station.
4. Update `CONTRACT.md` §3.2a and this section.

**Undo.** Revert the change in `nationalRailSelection.ts` (`leftToTfl` in
`search`), `railStationService.ts` (`RailIndexTwins.tflOnly`) and
`stationController.ts` (`railIndexTwins` memo), and deploy the backend. No
data to change.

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
2. The timetable loaded in production with `ops/rail-timetable.sh prod`
   ("Station companies and destinations"), so setup's suggestions and
   company lists are complete on launch day, and the reminder email has its
   date.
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
1,500 of the licence's 5,000 for the website and the backend's own fetches.
The website adds up to
`WEB_RAIL_FETCHES_PER_HOUR` per worker on top, and the backend's own fetch adds
a call when a phone asks for a board the cache does not hold.

Station companies and destinations cost no National Rail calls: they come
from the timetable file ("Station companies and destinations"). Learning from
live boards (the round, the sweeps, the looks either side of now), which
spent up to 600 to 3,000 calls an hour, was removed on 2026-12-31.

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
