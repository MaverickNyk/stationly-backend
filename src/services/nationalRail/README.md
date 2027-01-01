# `src/services/nationalRail/`: National Rail on the backend

Everything the backend does for National Rail that is not TfL code. Start with
`docs/national-rail/HANDOVER.md` for the whole picture across the repos; this
file explains each module here, why it is built the way it is, and the
decisions behind it. Exact shapes are in `docs/national-rail/CONTRACT.md`.

## The principles every module follows

1. **Rail is a separate provider.** A `9100…` id is always rail and never
   reaches a TfL path (TfL boards key on `910G…`). Controllers dispatch by
   mode before any TfL code. Why: the TfL route cascade, the "every line for
   the mode" fallback and name grouping all gave wrong answers for rail in the
   July 2026 attempt (`docs/NATIONAL_RAIL_V2_PLAN.md` §9).
2. **Never an empty board.** With nothing to show the answer is 503 or
   "unavailable", because an empty board claims "no trains".
3. **Show what usually runs, not what runs right now** (owner, 2026-12-24/25).
   Station setup offers every company and destination a station has, read
   from Network Rail's full timetable, so setting up at midnight or on
   Christmas Day still works.
4. **Pure where possible.** Transforms, rules and pairing take data in and
   give data out (no clock, no I/O), so the tests drive them with fixtures.
5. **Firestore is never on a request path.** Reference data is
   held like TfL's (Firestore master, SQLite and memory copies,
   `docs/DATA_CACHE_ARCHITECTURE.md`).
6. **Behind flags.** `nationalRail.enabled` (master), `.mode`, `.banner`,
   `.web`, `.walkTime`, plus the version floor
   (`../nationalRailGate.ts`).

## Modules in this folder

### `nationalRailTransform.ts`: board to payload
- **What:** turns an LDBWS `GetDepBoardWithDetails` answer into our station
  payload (CONTRACT §4): trains, statuses, platforms, calling points, and
  station notices ranked so ones about trains come first.
- **Why two copies:** the Syncer runs the Java twin on the live path; this one
  serves cold opens. Both are checked against the same fixtures and expected
  output (`src/tests/fixtures/nationalRail/*.expected.json`, copied byte for
  byte into the Syncer's test resources). **Change a rule in both, regenerate
  the expected files, in one change.**
- **Decision:** pure; the board's own `generatedAt` is the only "now".
- **National Rail trains only (owner, 2027-01-01):** services run by TfL
  (`LO`, `XR`, `LT`, `tflRunTrains.ts`), buses replacing them too, are left
  out; they are on TfL's own boards. No `lineHint` is set any more.
  CONTRACT §4.1.

### `tflRunTrains.ts`: TfL's own trains
- **What:** the codes (`LO` Overground, `XR` Elizabeth line, `LT` London
  Underground on Network Rail track), `isTflRun` and `withoutTflRun`.
- **Used by:** the transform (boards), `railBoardService.ts` (a full board
  holding them gets the plain board; no stop lookups for them),
  `railTimetable.ts` (no destinations from them), the controller and
  `nationalRailSelection.ts` (company lists sent without them;
  `hasOwnRailCompany`). The stored companies keep them, for
  `onlyTflModes`.
- **Lockstep:** the Syncer's `TflRunTrains.java` has the same codes. Change
  both, with the golden files.

### `railBoardService.ts`: boards for the API
- **What:** `/stations/predictions/9100…` and the stream's warm-up. Tiers:
  PredictionCache (filled by the Syncer), else one LDBWS call through
  `getOrFetch` (a crowd costs one call), else 503.
- **Why the longer age (150 s):** the Syncer resends an unchanged board every
  4 cycles, and the board carries its own `lut` so the app labels it honestly.
- **Shared with TfL:** a full board (ten rows) with any TfL train takes the
  busy path (plain board, stop lookups), because the transform leaves those
  rows out and ten could be five. Busy and quiet are still judged on every row.
  The plain board is 40 rows, TfL's among them: two hours at Abbey Wood, less
  at a big station at the peak. A quiet board fills up from the two hours
  after with its own trains only (`addLater`; PR #219 review).
- **429s:** a refusal naming the gateway's spike arrest is retried once after
  2 to 3 s (it refuses every consumer at once at busy moments, staging
  2026-12-23). Any other 429 is not retried. Syncer twin:
  `LdbwsRestSource.BUSY_RETRY_MS`.

### `railStream.ts`: the socket copy
- **What:** a lighter copy of a rail board for the WebSocket: only the next 10
  trains keep their full stop list.
- **Why:** socket frames aren't compressed and a busy board goes out every 30
  s. The app keeps stops it already has, by service id.
- **Exception:** a train whose stops are its only way to be placed (a
  Eurostar: every stop is abroad) keeps them, or the app can't tell it
  doesn't call at Brighton (St Pancras, 2026-12-18).

### `railSwitch.ts`: the master switch
- **What:** `nationalRail.enabled`, default off. Off: this backend serves no
  rail boards, search or website times and drops the Syncer's rail updates;
  the Syncer stops calling National Rail (that is what saves the quota); apps
  keep saved rail stations and show them paused.
- **Decision:** every rail endpoint answers `RAIL_OFF_BODY` (temporary, says
  why) rather than an error or nothing.

### `railInterchange.ts`: TfL stations beside a rail station
- **What:** pairs a rail station with nearby Tube, DLR, tram, Overground and
  Elizabeth line stops, for roundels on station rows and for the banner's
  "National Rail at Paddington" cards.
- **Why by place and name:** TfL lists the Tube station under a different id
  and no hub code is kept, so Farringdon came back as Elizabeth line only.
- **Decision (measured on every London pair, 2026-12-25):** how far apart two
  stops may be depends on how much of the name they share: the same name up to
  400 m, two or more words 320 m, one word 220 m. Generic words ("London",
  "Underground Station", "DLR", brackets) are dropped first. The banner uses a
  stricter radius, `RAIL_TWIN_RADIUS_M` (500, cap 700), and leaves out stations
  where only Overground or Elizabeth line trains stop (a National Rail board
  there would only repeat the TfL board).
- Built once and kept; TfL stations change a few times a year.

### `railStationOperators.ts`, `railStationReach.ts`: companies and destinations
- **What:** each station's companies (`of(id)`) and where its trains go
  directly (`get(id)`: `to`, the busiest as `top` and `weights`,
  `confident`), and how many places a station reaches (`sizeOf`, for
  ranking). Read-only views of `railDataReplica.ts`.
- **Where from:** Network Rail's full timetable, built and applied by
  `scripts/buildRailTimetable.ts` and `scripts/applyRailTimetable.ts`
  (docs/national-rail/OPERATIONS.md "Station companies and destinations").
  Kings Cross on Christmas Eve evening showed Great Northern alone on its
  board; the timetable gives all six companies.
- **`confident`:** "no direct trains" is said only while the timetable a
  record came from stands (`tt.until`, the next timetable change, at most
  240 days off) or the record has `timetable: true` (by hand). Otherwise the
  app hints and never blocks.
- **Why not learned any more (owner, 2026-12-31):** learning from live boards
  (a background round, sweeps, a look either side of now) took weeks, cost
  thousands of National Rail calls and over 20,000 Firestore writes a day,
  and stored diversions and specials for good. The timetable gave 97% of what
  it had found and a third more, in one load.
- Firestore `railStationOperators/{id}`: `ops.{code}: madeAt`;
  `railStationReach/{id}`: `to`, `n` (trains a day), `tt.until`, `updatedAt`,
  `lastUpdatedTime`.

### `railDataReplica.ts`: every server's copy
- **What:** both collections held like TfL's reference data: the main worker
  syncs only records changed since its checkpoint (`lastUpdatedTime`) into
  SQLite and memory and listens for more; other workers reread SQLite every
  10 minutes. Nothing on a server writes them.
- **Why (2026-12-26):** each station's companies, destinations and search size
  had been one Firestore read per station per worker. Now a restart costs
  about one read and a request none.
- **Decision:** the SQLite table keeps its first name, `rail_learning`, so each
  server's copy and checkpoint carry over without a full read.
  `GET /internal/rail-data` hands the copy to the apply script, only once the
  syncing worker's Firestore sync has succeeded (503 after a failed one).
- **PR #214 review:** the reread (`loadLocal`) is read-only (learning's
  leftover rows are dropped once at boot) and swaps only when a record
  differs (`copyDiffers`); the syncing worker never rereads after boot, as
  its memory is ahead of SQLite while a write is in flight. `changedAt`
  (changes after boot) lets the station list keep its last whole TfL pairs
  for 15 minutes after a change (`RAIL_TWINS_SETTLE_MS`).

### `railSchedule.ts`, `railTimetable.ts`: reading the timetable
- **What:** `railSchedule.ts` reads Network Rail's full CIF extract (JSON):
  four ordinary weeks, the plan in force per train and date, calls at our
  stations, divides and joins. `railTimetable.ts` (`buildRead`) counts per
  station the companies that call and the stations reached directly, with
  trains a day.
- **Decisions:** passenger trains only (no buses, replacement buses, ships,
  charters or freight); a call counts only where people can board or leave;
  stops no one boards at are kept only to follow a divide or join (the
  sleepers at Edinburgh), and add no company; each date is a whole day, a
  holiday or an edge (`WHOLE_DAY_SHARE`, `USUAL_SHARE`), so a Sunday-only
  train is not missed and holidays add places but no counts. A platform
  filed under a code of its own counts as its station (`CRS_ALIAS`,
  `TIPLOC_ALIAS`: Elizabeth line, HS1, Worcestershire Parkway, Aberdare's
  second platform). Places with passengers that are not ours are listed
  (`unmatched`) for the build's station check, which leaves out
  `src/data/nationalRail/notNationalRail.json`.
- **TfL's own trains (2027-01-01):** an `LO`, `XR` or `LT` journey adds its
  company (the TfL-only rule needs it) but no destination, since rail boards
  do not show it; a divide or join with one counts as matched and adds
  nothing. On the 2026-12-22 timetable that removed 151 stations' worth of
  destinations (Paddington 140 to 115), and no company.

### `railTimetableReminder.ts`: when to load the next timetable
- **What:** production's backend emails support 21 days before the
  timetable's `until` (09:00 London), then weekly until a newer one is
  loaded (docs/national-rail/OPERATIONS.md, "The reminder email").
- **Decisions:** production only (`APP_ENV`, `RAIL_TIMETABLE_REMINDER`);
  `until` from the copy in memory, so a check reads nothing; one read and
  one write of `app_config/rail_timetable_reminder` claim each email, so no
  two servers send it, and each claim's token lets only its sender give it
  back or mark it sent; a failed send is tried again the next hour. `until`
  is the date most stations hold. It starts once production holds a
  timetable (the first `ops/rail-timetable.sh prod`); before that there is
  no date.

### `railOperators.data.ts`: the companies list
- **What:** code, name, livery colour, logo file and size, and `compact` (can
  be drawn as a one-colour outline) for every company, served by
  `GET /api/v1/rail/operators`.
- **Decisions:** compiled in, because deploys ship `dist/` not `src/data`.
  Logos are files in `public/icons/operators/`; bump `version` when one
  changes. Riders never see two-letter codes. Each logo records its source.

### `webRailService.ts`, `webRailStations.ts`: the website
- **What:** live departures for `stationly.co.uk/trains/<slug>/`
  (`GET /api/v1/web/rail/:crs`) and the station facts snapshot the static site
  builds from (`exportWebRailStations.ts`).
- **Decision:** a page view must not cost a National Rail call. Fresh boards
  come from PredictionCache; otherwise one fetch per station at a time within
  an hourly budget per worker; otherwise the last board marked stale. Old
  statuses lose their live words, as in the app (licence: times shown as
  Darwin gives them).

## Related modules outside this folder

| File | What and why |
|---|---|
| `../nationalRailGate.ts` | Version floor per platform (`NATIONALRAIL_MIN_VERSION_*`), set above any build until the rail build ships, because the flag is per platform not per version and an old build would draw cancellations as countdowns. Strips rail from old builds' profiles and keeps it on save (`keepingRail`), so an old phone never deletes a station added on a new one. |
| `../nationalRailSelection.ts` | Search, nearby, resolve, line and direction for `mode=national-rail`, as pure functions; no Firestore; airport and ferry marks by station code; "Also here" TfL modes (never bus). Stations only TfL's own trains call at (`onlyTflModes`: companies all `XR`/`LO`/`LT`, TfL has each mode at the station) are left out of picking a station, of destination search and of suggestions (since 2027-01-01, as rail boards leave TfL's trains out); `tflOnly` not sent until the app's card is fixed (CONTRACT §3.2a, 2026-12-31). |
| `../railStationService.ts` | In-memory station index (filled by DataCacheService); nearby 30 miles, 50 at most (owner, 2026-12-21; was 20); the compact `rail-index` rows, leaving out the TfL-only stations the controller's memo names (`RailIndexTwins.tflOnly`). |
| `../railStationBuilder.ts` | Builds station docs from `stations.json`: one doc per CRS code, other NaPTAN entries as `memberIds` (Clapham Junction has five). |
| `../railBannerService.ts` | The banner's served values: defaults, env overrides, the live Firestore document from the admin page, validation (every edit needs a reason). Shown to everyone on every visit until April 2027 (owner, 2026-12-21), not a one-time card. |
| `../../models/railStation.ts` | The station doc. Deliberately not a TfL `Station`. |
| `../../controllers/railOperatorsController.ts`, `webRailController.ts` | Public, read-only endpoints. |
| `../dataCacheService.ts`, `../localDbService.ts` | Replicate `railStations`, `railStationOperators` and `railStationReach`. |

## Scripts (`src/scripts/`)

| Script | What | Notes |
|---|---|---|
| `seedRailStations.ts` | Writes `railStations` | Trial run by default; `--prod` needed for production; July docs soft-deleted (a hard delete is invisible to replication) |
| `refreshRailStations.ts` | Compares the list with NaPTAN | Additions by `--add` only; codes reported, never taken |
| `makeRailCrsIndex.ts` | The Syncer's code list | Same builder as the seed; a test fails if the Syncer's copy drifts |
| `buildRailTimetable.ts` | Network Rail's full timetable to one data file | No Firestore, no National Rail calls |
| `applyRailTimetable.ts` | That file to one project, changes only | Dry run by default; reads what is there from the backend's memory; `--prod` for production; `--which-project` names the key's project |
| `ops/rail-timetable.sh` (repo root) | Both steps from the Mac, `staging` then `prod` | Station check, dry run, asks, waits; production gets the file staging was loaded with |
| `railTimetableReminder.ts` | The reminder by hand | Status, or `--send-test` |
| `exportWebRailStations.ts` | Website station facts | Writes into StationlyUI `web/` |
| `railSwitch.ts`, `flagUsers.ts` | Flags from a terminal | `--project` must match the key's project |
| `deriveNationalRailCorridors.ts`, `seedNationalRailMode.ts` | The July 2026 attempt (corridors as lines) | Superseded; kept for the research. The corridor method fragmented in London. The July station seeder (`seedNationalRailStations.ts`) is removed: it wrote TfL-shaped docs to whatever project its key named, with no project check (PR #208 review). `seedRailStations.ts --cleanup-july` removes what it wrote. |

## Tests

`src/tests/nationalRail.test.ts` (83 tests), `railSwitch.test.ts`,
`railSchedule.test.ts`, `railTimetable.test.ts`, `railTimetableReminder.test.ts`, `webRail.test.ts`,
`featureFlags.test.ts`. Run all with `npm test`.
