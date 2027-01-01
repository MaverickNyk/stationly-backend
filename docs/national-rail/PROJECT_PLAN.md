# National Rail: project plan

Started 2026-12-12. Companion to `../NATIONAL_RAIL_V2_PLAN.md` (the why) and
`CONTRACT.md` (the exact shapes every phase builds against). This file is the
tracker: each phase has a goal, its tasks, and an exit check that is a command,
not an opinion. A phase is DONE only when its exit check passes.

Canonical copy lives here in `stationly-backend`. `StationlySyncer` and
`StationlyUI` carry a pointer (`docs/national-rail/README.md`).

## Ground rules

- **Branch:** `dev_national_rail_integration` in `stationly-backend`,
  `StationlySyncer` and `StationlyUI`. **Nothing is committed** until the owner
  says so.
- **No device.** Everything is verified by tests, type-checks, builds and local
  runs. Phases that genuinely need a phone or a Darwin key are marked
  **OWNER-GATED** and stop at a clean hand-off.
- **No writes to shared environments** (staging Firestore, staging servers)
  without the owner's go-ahead. Seeders default to dry run.
- **TfL paths are untouched.** National Rail is dispatched by mode in front of
  existing code (`V2_PLAN §9`). A TfL regression is a phase failure even if NR works.
- **Test loop per task:** write the test with the change, run the repo's suite,
  fix, re-run until green. Baseline (2026-12-12): backend `npm test` all passed,
  Syncer `mvn -o test` passed, app `:core:testDebugUnitTest` passed.

## Phases at a glance

| # | Phase | Repos | Gate | Status |
|---|---|---|---|---|
| 0 | Contract and fixtures | backend (docs), all (fixtures) | none | **DONE 2026-12-12** |
| 1 | Rail stations and the selection API | backend | none | **DONE 2026-12-12** (code + tests; staging seed OWNER-GATED) |
| 2 | Darwin board parsing and the shared transform | Syncer, backend | none (fixtures) | **DONE 2026-12-12** |
| 3 | Live fetch and delivery | Syncer, backend | Darwin key (OWNER) for live runs | **DONE** (live LDBWS on staging, `source=ldbws`; prod key and quota OWNER) |
| 4 | App core: rail rows, board, filter, staleness | StationlyUI `core` + Swift widget twin | none | **DONE 2026-12-12** |
| 5 | App UI: selection, board, train sheet, gating | StationlyUI `composeApp`, iOS | device QA (OWNER) | **DONE 2026-12-12** (builds + tests; rail pixels wait on Phase 3) |
| 6 | Web departures pages | backend web feeds, StationlyUI `web` | none | **DONE 2026-12-19** (on staging, with the apps' NRE credit 6.5; prod OWNER) |
| 7 | Staging rollout and QA | all | OWNER | **IN PROGRESS** (live on staging; device passes on Android (Pixel, Fold, tablet) and iPhone; master switch tested; code reviews of app, backend and Syncer 2026-12-22; prod OWNER) |
| 8 | Later: track a train, alerts, Delay Repay, Push Port mirror | all | product | not started |

---

## Phase 0: Contract and fixtures

**Goal.** Freeze the shapes before code, so backend, Syncer and app can be built
in any order without drifting.

- [x] `CONTRACT.md`: `railStations` doc, each selection endpoint's NR response,
      the NR fields on `PredictionItem`, the filter rule, station messages,
      feature flag, ids.
- [x] LDBWS fixtures in `stationly-backend/src/tests/fixtures/nationalRail/`
      (constructed from the documented schema, labelled as such; replaced with a
      real recorded board once a key exists).

**Exit:** both files exist and Phase 1 builds against them.

## Phase 1: Rail stations and the selection API (backend)

**Goal.** Every selection step works for `mode=national-rail` from a separate
`railStations` store, with TfL code unchanged.

- [x] `RailStation` model (`src/models/railStation.ts`).
- [x] `RailStationService`: in-memory index, search (name, short name, CRS,
      apostrophes and "St"/"Saint" folded), nearby, get by id or CRS.
- [x] Replication: `railStations` target in `DataCacheService.replicationTargets()`
      + SQLite table `rail_stations` (raw JSON).
- [x] Mode dispatch, NR first, in: `/stations/search`, `/stations/nearby`,
      `/stations/resolve`, `/lines/mode/:mode`, `/lines/:lineId/route`.
      `/lines/national-rail/route` must never reach the TfL route cascade.
- [x] `/modes`: `national-rail` served only when flag `nationalRail.mode` is on
      for the caller's platform.
- [x] Seeder rewrite `seedRailStations.ts` → `railStations` (dry run default,
      prints sample docs + checks; `--write` refuses prod unless `--prod`).
- [x] Tests in `src/tests/run.ts` (search, CRS, apostrophes, nearby, resolve,
      line/route shapes, no TfL fallback, flag gating, seeder doc shape).

**Exit:** `npx tsc --noEmit` clean, `npm test` all passed, seeder dry run 0 errors.
**Result 2026-12-12:** tsc clean; `npm test` all suites passed (364 + 20 + 57 +
all + 22 new in `src/tests/nationalRail.test.ts`); dry run: 2,645 source rows →
**2,605 stations** (one per CRS, 36 multi-member), 2,605 with coordinates, 150
with a TfL twin, 0 errors, 0 warnings.

Findings while building:
- **One station per CRS.** 36 CRS codes have several NaPTAN rows (Clapham
  Junction 5, St Pancras 3). July would have shown five Clapham Junctions.
  `memberIds` keeps them; any member resolves to the canonical id.
- **July clean-up must be a soft delete** (`deleted: true` + fresh
  `lastUpdatedTime`). The replication listener only sees docs newer than its
  checkpoint, so a hard delete of the old July docs would leave every backend
  serving them from SQLite. `--cleanup-july` does this.
- **Staging already shows the July NR tile** (`modes/national-rail` was seeded in
  July). `/modes` now hides it unless flag + version allow.
- `/stations/nearby` cold-start fallback reads the WHOLE `stations` collection
  from Firestore (pre-existing, TfL path, not changed). Noted for later.

Files: `src/models/railStation.ts`, `src/utils/geohash.ts`,
`src/services/{railStationBuilder,railStationService,nationalRailSelection,nationalRailGate}.ts`,
`src/scripts/seedRailStations.ts`, `src/tests/nationalRail.test.ts`,
`src/tests/fixtures/nationalRail/*`; edited `dataCacheService.ts`,
`localDbService.ts`, `featureFlagService.ts`, `stationController.ts`,
`lineController.ts`, `modeController.ts`, `package.json` (test script).
**OWNER-GATED:** on staging, `seedRailStations.ts --write` then
`--cleanup-july` (soft-deletes the July `9100…` docs in `stations` and
`lines/national-rail`). Deploy the backend to staging first so the new
replication target exists.

## Phase 2: Darwin board parsing and the shared transform

**Goal.** Turn an LDBWS `GetDepBoardWithDetails` board into our
`StationPredictions` payload, identically in Java (Syncer, the live path) and
TypeScript (backend, cold opens), driven by the same fixtures.

- [x] Syncer: `nationalrail/ldbws/` — `LdbwsBoard` (DTOs, unknown fields
      ignored), `NationalRailBoardTransform`, `RailPredictionItem`,
      `RailStationPayload`. CRS resolution is a function argument; Phase 3 feeds
      it from `railStations`.
- [x] Backend: `src/services/nationalRail/nationalRailTransform.ts`, same rules.
- [x] Rules: all five statuses, `*` uncertainty, day rollover both ways, BST and
      both clock-change edge cases (gap moves forward, overlap takes BST, as
      Java's `ZonedDateTime`), bus/ferry rows merged chronologically, circular
      routes (`via` in the name, board station never in `callsAt`), splits
      (every portion's stops, `destinations` for each end), `???` dropped,
      operator `XR`/`LO` → `lineHint`, station messages with HTML stripped.
- [x] Parity: `make-expected.ts` writes `*.expected.json` + `crs-index.json`;
      the backend test and the Java test both assert against them (Java also
      byte-for-byte after serialising); a backend test fails if the Syncer's
      copy of the fixture folder drifts.

**Exit:** `mvn -o test` and `npm test` green, golden parity test passing.
**Result 2026-12-12:** Syncer 227 tests, 0 failures (7 new in
`NationalRailBoardTransformTest`); backend all suites passed, 34 rail tests.

Findings while building:
- **A wholly cancelled train keeps its calling points** in `callsAt`, or it
  would fail open onto every filtered board. A stop dropped from a running
  train is removed. (Contract §4 updated.)
- **Payload size: about 370 bytes per departure.** Android FCM data is capped
  at 4 KB, so roughly 9 to 10 departures fit. Phase 3 must cap or trim the
  Android copy; the WebSocket and REST copies are not capped.
- **LDBWS `GetDepBoardWithDetails` allows at most 9 rows** per call (official
  OpenLDBWS docs: numRows "between 0 and 10 exclusive"; confirm on the RDM REST
  product). Calling points only come with details, so at a busy station (Clapham
  Junction, about 40 trains an hour) one call covers about 13 minutes, and a
  "calling at Woking" board may see only two or three matching trains. Phase 3
  must choose: (a) `filterCrs` calls per active filter, (b) `GetDepartureBoard`
  (no details, up to 150 rows) for the list plus a details call, or (c) both,
  budgeted. Needs the key to measure. This is the main open design question.

## Phase 3: Live fetch and delivery

- [x] Syncer `LdbwsRestSource` (RDM REST, `x-apikey`, 6 s timeout, one retry on
      timeout/5xx only, 401/403 → AUTH, 429 → RATE_LIMITED back-off). URL is
      `nationalrail.live.ldbws-url` (default `https://api1.raildata.org.uk/1010-live-departure-board-dep/LDBWS/api/20220120`);
      confirm it on the RDM product page. numRows capped at 9.
- [x] `NationalRailLivePoller` (`nationalrail/live/`): the subscribed `9100…`
      ids from the same `metadata/subscribed_stations` set, `max-per-cycle`
      budget with rotation (`RailPollPlan`), nothing watched = no calls. Kill
      switch `nationalrail.live.enabled` (default false), separate from the July
      `nationalrail.enabled`.
- [x] `RailCrsIndex`: full CRS ↔ id index bundled as
      `src/main/resources/nationalrail/rail-crs-index.json` (2,605), generated by
      backend `src/scripts/makeRailCrsIndex.ts` from the seed's own source; a
      backend parity test fails if it drifts. No Firestore reads.
- [x] Publish through `RailFanOut` → `FcmService` + `LiveStreamPublisher`.
      Own change detection (everything but `lut`) + heartbeat every 4 cycles.
      `RailFcmTrim`: Android copy under 3,800 bytes (messages cut to one short
      one, then latest trains dropped); the live stream gets the full payload.
- [x] `FixtureRailSource` (`nationalrail.live.source=fixture`, STAGING ONLY):
      replays the recorded WAT/PAD boards shifted to now, so the whole pipeline
      runs before the key exists. Other stations get nothing.
- [x] Backend `RailBoardService`: a `9100…` id never reaches the TfL tiers.
      Cache (Syncer push, 150 s) → LDBWS direct only when
      `NATIONALRAIL_LIVE_API_KEY` is set → else 503 "Could not reach National
      Rail". Unknown rail id 404s.
- [x] Station messages ride on the payload (`messages`); the app shows them
      (Phase 5). Not mapped onto the TfL station-notice system (see findings).
- [x] July mirror classes untouched, still behind `nationalrail.enabled`.
- [x] Backend gate: `NATIONALRAIL_MIN_VERSION_ANDROID/IOS` env override
      (default 999) so staging can open the tile to test builds.

**Exit:** unit tests with a stub client green. **Met.**
**Result (2026-12-12):** Syncer `mvn test` 235 (new `NationalRailLiveTest` 8:
bundled index vs golden subset, fixture shift, shifted board = golden board
later, plan rotation, FCM trim, REST status mapping, poller publish/heartbeat,
back-off and keyless). Backend `npm test` all suites, rail 39 (new: rail ids,
cache/404/503 never TfL, LDBWS answer = golden file, index parity, min-version
override). The Spring context test caught two-constructor beans that would
have stopped the Syncer starting.

**Staging (2026-12-12):** backend deployed with
`NATIONALRAIL_MIN_VERSION_ANDROID=2.0` and `FLAG_NATIONAL_RAIL_MODE=true`
(env, no Firestore flag write); Syncer deployed with
`nationalrail.live.enabled=true`, `source=fixture`: started, "Live boards ON".
Owner approved staging (prod untouched): `seedRailStations.ts --write` →
2,605 docs, replicated to the backend (2,605 in `rail_stations`). The July
`modes/national-rail` doc still carried `deleted: true`, so
`seedNationalRailMode.ts` (a merge) left it deleted and `/modes` never offered
the tile; fixed on staging with `FieldValue.delete()` on `deleted`. July
clean-up NOT run.

**Device test (2026-12-12, Pixel 10 Pro Fold, staging debug 2.0):** rail tile
offered (iOS 1.2 still hidden) → search "Waterloo" (WLO/WAT/WAE with CRS) →
London Waterloo → "Where are you going?" → search "Woking" → save. Syncer cycle
fetched and published WAT; FCM reached the phone; the board drew the station
message banner, a cancelled train struck through, a BUS row, "Exp" times,
platforms, the Woking filter. Train sheet: two-destination train, operator and
coaches, "Expected 13:47, 4 min late", uncertain note, platform, calls at your
stop. Settings: TfL sections hidden, "Where you're going" row; edit reopens
with Woking ticked; switching to All departures widened the board.

Found on the device and fixed: the fixture shift only moved forward
(wat-board.json is stamped 23:31, so the board showed tonight's times); TIME
column 48 dp wrapped "00:05" (now 56 dp, no wrap; PLAT 38 dp); the line chip
was TfL amber (palette now has `national-rail` #1D3E89 / dark #5B7FD6).

**OWNER-GATED:** RDM account + "Live Departure Board" subscription + key
(Syncer `STAGING_NATIONALRAIL_LIVE_API_KEY` and source `ldbws`; backend
`NATIONALRAIL_LIVE_API_KEY`); then a recorded real board replacing the
constructed fixtures; quota confirmed.

**Findings:**
- Mockito cannot mock classes on the local Java 25, so the poller publishes
  through a `RailPublisher` interface (cleaner anyway).
- The test resources already had a fixture-subset `nationalrail/crs-index.json`
  that would shadow a same-named main resource in tests; the bundle is
  `rail-crs-index.json`.
- `release_staging` has the same tree as `main` in both server repos, so a
  branch deploy does not roll staging back.
- Station messages are not yet station notices: Android's notice path and iOS
  APNs would need the rail id mapped in `StationNoticeService`. The app reads
  them from the payload today.
- The Syncer staging deploy script holds a TfL app key in plain text
  (pre-existing, not changed).
- **One future-dated push freezes a station's backend cache for ~10 min.**
  `PredictionCache.set` refuses a payload whose `lut` is older than the held
  one; the pre-fix fixture pushed `lut` 23:31, so every correct push after it
  was refused until the entry was evicted, and REST served 503. Real LDBWS
  times are current, but a guard against a `lut` far in the future would make
  the cache robust to any skewed source. Not changed (shared TfL code).
- **Per-process cache.** Under PM2 cluster each worker holds its own
  PredictionCache and a Syncer push lands on one worker. Staging runs one
  worker; on a multi-worker host rail REST misses need the LDBWS key (tier 2)
  or a shared cache, or they 503.
- "Also here" only knows TfL rail twins (`910G…`), so London Waterloo shows no
  "Also here: Tube". Needs Tube/DLR twins in the seed (`tflTwinIds`).

## Phase 4: App core (`StationlyUI/core`)

- [x] `PredictionItem` NR fields (all defaulted, additive) and
      `PredictionsPayload.messages`.
- [x] `RailInfo` (stored with the row) and `RailRow` (display model): clock
      time, status label, platform, operator, coaches, bus/ferry, line hint,
      "in N min" hint. `core/model/RailInfo.kt`, `core/util/RailBoard.kt`.
- [x] Board rules in `RailBoard.rows`: one list, scheduled order, the feed
      decides what has gone while fresh, the clock once stale, row cap.
- [x] Filter `RailFilter.matches`: VIA on `callsAt`, DESTINATIONS on either end
      of a split, fail open. Ingest (`SyncPredictionsUseCase.syncRail`) and
      re-apply (`SqlStorage.reapplyFilter`, both callers) share
      `RailFilter.allowedFor`.
- [x] Staleness: `board.rail.statusMaxAgeMs` (served, default 5 min) withdraws
      every status except "Cancelled"; plus `board.rail.staleDepartedGraceMs`
      and `board.rail.rowCap`, all in `BoardPolicy`/`BoardPolicyStore`.
- [x] Storage: schema v4 (`migrations/3.sqm`). `PredictionEntity` gains `rail`
      (JSON) and `serviceId` in the key (rebuild, cache only);
      `SyncStatusEntity` gains `messages` (ALTER, stamps survive).
- [x] Swift twin: `RailDetail` + `RailTick` in `AppGroupStorage.swift` (decode,
      tick, filter), rail policy in `BoardFallback.swift`, the widget's own
      refresh path (`WidgetRefreshService.swift`: rail fields, rail filter, one
      block). Kotlin side: `Platform.ios.kt` writes one rail block, served rail
      policy, and the station message as the status strip.
- [x] Old builds: checked, nothing to build (see findings).

**Exit:** `:core:testDebugUnitTest` green, iOS widget target compiles.
**Result 2026-12-12:** core 683 tests, 0 failures (new: `RailCoreTest` 14,
`MigrationTest` +2, schema version tripwire bumped to 4); composeApp 227 and
Android app 150, 0 failures; `:core:compileKotlinIosArm64` clean; widget target
`xcodebuild` (Debug Staging, iphoneos, unsigned) BUILD SUCCEEDED; Swift rail
rules 13/13 via `iosApp/RailTickCheck/run.sh` (cuts the real source, no
device).

Findings while building:
- **Two trains, one row.** At Paddington an Elizabeth line and a GWR train to
  Reading can leave in the same minute with no platform yet; the v3 key would
  have kept one. `serviceId` joined the key, which forced a table rebuild.
- **Storage order is not rail order.** `getPredictions` sorts by expected time
  for every board. Rail order belongs to `RailBoard` (and `RailTick`); no
  surface may draw rail rows straight from the table. Caught by a failing test.
- **A rail widget would have said "Good Service".** The widget strip reads the
  line status, and a rail board has no line. It now shows the station's first
  message, or nothing.
- **TfL's 25-character destination trim** would cut "Portsmouth Harbour &
  Southampton Central"; rail rows keep the full name (render truncates).
- **Older builds keep rail boards.** No mode allowlist exists anywhere, and the
  background route refresh only rewrites label text, never the filter. An old
  phone on the same account shows a synced rail board TfL-style (platform
  blocks, countdowns); its filter matches destination ids only, so a
  "calling at Woking" board shows Woking terminators or, failing open, all
  trains. Degraded, never dropped or corrupted.
- **Pre-existing, not changed:** Swift's synthesised `Decodable` ignores
  property defaults, so `BoardFallbackTable` fails WHOLE on any missing key and
  falls back to compiled values (losing served copy too). Its comment says
  otherwise. The new rail keys are Optional to avoid this.

## Phase 5: App UI

- [x] Mode tile: served by `/modes` behind flag + version (Phase 1), so the
      app adds nothing. Station step shows "Also here: Elizabeth line, Tube"
      under the name; a `tflOnly` station opens a card offering that TfL board
      (switches mode and searches the name) instead of being picked.
      **2026-12-31:** the card opens at the top of the list, out of sight when
      scrolled; the backend hides these stations instead and sends no
      `tflOnly` until the next app release (CONTRACT §3.2a).
- [x] "Where are you going?" replaces the line/direction step for rail
      (`RailDestinationScreen`): "All departures", chips from the direction's
      `destinations` (frequentCallingPoints), and search over any rail station
      (origin and repeats dropped). Line `national-rail` / direction `all` are
      picked automatically. Several stations may be chosen; any match shows.
- [x] Saving bypasses `BoardFilterResolver` (`RailSelection.store`): the chosen
      ids go to BOTH `viaStationIds` and `destinationIds`, mode VIA; none is ALL.
      Through the resolver a rail VIA would have saved as "All departures".
- [x] Rail board card (`RailBoardCard.kt`, dispatched from `StationBoard`):
      subtitle, "as of" header from the REAL sync time, collapsed next-train
      line, station message banner, TIME/TO/PLAT/STATUS rows, BUS/FERRY tags,
      line-hint dot, stale note, fail-open note.
- [x] Train detail sheet: status, platform, reason, operator and coaches,
      "calls at your stop", loop. Copy in `RailCopy.kt`.
- [x] Line features off for rail: no line-status requests
      (`DepartureRepository.refreshBoards`); station settings hide the layout,
      arrangement and line sections and show one "Where you're going" row.
      Explore and fares are network-wide (driven by tracked TfL lines), so a
      rail board adds nothing to them. Line alerts are per TfL line, ditto.
- [x] Builds and tests green.

**Exit:** builds + unit tests green. **Met.**
**OWNER-GATED:** on-device QA of rail boards (needs Phase 3 data on staging),
iOS widget pixels.

**Result (2026-12-12):** `:composeApp:testDebugUnitTest` 236 (new `RailUiTest`
9: storage rule, Also here, TfL-only copy, search filtering, URL encoding,
subtitle and fail-open copy, train-sheet words, no dash punctuation, backend
JSON shapes decode). `:core:testDebugUnitTest` 683, `:android:app:
testStagingDebugUnitTest` 150, `:composeApp:compileKotlinIosArm64` clean.
Device: staging debug installed over a real v3 database on a Pixel 10 Pro
Fold: migrated to v4, 11 boards and all sync stamps kept, new columns present,
app opens and draws its offline board with no crash. The phone had no network,
so no live render.

**Findings:**
- The train sheet's full calling pattern needs a service-details endpoint
  (Phase 3); today it shows "calls at your stop" from `callsAt` only.
- The destination step's "preview of the next trains" from the wireframe is
  deferred: it needs live data for an unsaved board.
- Chips are empty until `frequentCallingPoints` is derived (Phase 3 data);
  search covers it meanwhile.
- composeApp commonMain has no URL encoder; `RailSelection.urlEncode` exists
  for the station search ("King's Cross").
- TfL boards on Android still show "0:00 ago" while offline (they use "now",
  pre-existing). Rail uses the real sync time on every platform.
- FIXED (Android device test, 2026-12-12): the app's `getPredictions` decoded
  a 503 body into an empty payload (`expectSuccess = false`), so a failed
  refresh stamped "0:00 ago" and wiped the board. It now throws on non-2xx, and
  a rail payload with no rail line keeps the cached rows and stamps nothing. A
  never-synced rail board says "Waiting for live times".
- FIXED: the Android widget and the screensaver draw countdowns only, so rail
  boards are kept out of them (`railWidgetSupported` is false on Android, true
  on iOS; `dreamSelections()` drops rail). Android rail widget rows are later
  work.
- Stations with no fixture (Bicester Village) stay empty on staging until the
  RDM key is set and the Syncer source is `ldbws`.

## Phase 6: Web

**Goal.** A live departures page on stationly.co.uk for every National Rail
station, so people searching "London Waterloo departures" or "trains from
Bicester Village" land on a useful board and then install the app. Started
2026-12-19.

**What the licence asks** (NRE Terms v3.0 and Developer Guidelines v06.01, read
2026-12-19 from nationalrail.co.uk/developers):
- Credit NRE as the source: a link to the NRE website and the "Powered by
  National Rail Enquiries" logo, shown directly alongside, above or underneath
  the board where the feed is the main thing on the page. On a dot-matrix
  screen, the words as static or scrolling text. The logo files come in NRE's
  brand pack, whose use is "subject to permission", so the pages use the words
  and a link until the owner has the logo (owner step).
- Forecasts must match Darwin's. Our boards show `etd` as given; no times are
  invented. Platforms NRE has not released yet are already left out of the
  public LDBWS answer.
- Nothing may suggest NRE endorses us or that we are official.
- Free to use commercially. Web service calls should be user driven; light
  automated use up to 5,000 requests an hour. Charges start above 5 million
  requests per four weeks.

**Design.**
- Pages at `/trains/<slug>/` (slug from the station's short name, no
  collisions across all 2,605 CRS codes), a hub at `/trains/` with search and
  every station A to Z, and `sitemap-trains.xml`. Not `/stations/`: `master`
  already has TfL station pages there (13 London hubs).
- Each page ships real text (name, code, area, nearest stations, Tube and other
  TfL stations within a short walk), then draws the live board in the browser
  from `GET /api/v1/web/rail/:crs`, like the status pages.
- Pages are made after `vite build` from one built template, so Vite hashes the
  assets once and 2,605 pages take under a second. The station facts are a
  snapshot checked into the website (`web/src/data/rail-stations.json`),
  exported from this repo's station list, so the prod build needs nothing from
  here.
- The endpoint reads `PredictionCache` through `RailBoardService` (150 s, the
  same board the apps get). A page view can start an LDBWS fetch only when the
  cache is older than that, one per station at a time, and only within a
  per-worker hourly budget (`WEB_RAIL_FETCHES_PER_HOUR`, default 600). Over
  budget it serves the last board it has, marked stale, or says live times are
  unavailable. The per-visitor rate limit can be dodged with a forged header,
  so the budget is what really protects the quota.
- Behind a new server flag, `nationalRail.web`, default off.

**Tasks.**
- [x] 6.1 Backend: `webRailController` + `webRailService` (shape, budget,
      stale serving, flag, Cache-Control, the apps' company names and order),
      mounted with the web routes, `src/tests/webRail.test.ts`.
- [x] 6.2 Backend: `exportWebRailStations` script writes the snapshot
      (`webRailStations.ts`, tested).
- [x] 6.3 Website: station template, hub, generator, sitemap, robots line,
      dev-server pages.
- [x] 6.4 Website: the board script and styles (amber on black, like the app),
      company tabs, notices, calling points, quiet and failure states, the
      NRE credit under the board; `web/scripts/test-train-pages.mjs`.
- [x] 6.5 Apps: the NRE credit on rail boards. The guidelines ask for
      "Powered by National Rail Enquiries" alongside the board, or as static
      or scrolling text on a dot-matrix display. Built 2026-12-19 (owner: build
      what remains): the words at the foot of the train view, and the last
      entry of the scrolling strip on the home board, widget and screensaver,
      once the board has live data. Seen on the Fold.
- [x] 6.6 Docs: `WEB_STATUS_API.md` (rail/:crs), StationlyUI
      `docs/WEB_RAIL_STATIONS.md`, `FEATURE_FLAGS.md`.
- [x] 6.7 Staging: backend with the flag on, the new website files only (see
      WEB_RAIL_STATIONS.md "Staging"), checked at 1280 and 390 px wide.

**Exit:** backend `npx tsc --noEmit` and `npm test` green with the new tests;
`npm run build` in `web/` makes one page per station plus the hub and sitemap;
the board renders from staging data at 1280 px and 390 px wide. **Met
2026-12-19**; 6.5 built later the same day.

**Result (2026-12-19):** backend tsc clean, `npm test` all green (run.ts 364,
email 20, receipts 57, web status, rail 46, web rail 18). Website: build makes
2,605 station pages (about 42 MB, 16 KB each before gzip) plus the hub and
sitemap in under a second; `npm test` 14 passed. On staging the endpoint
answers WAT, BIT, STP and ZFD in about 1 s cold and from memory after; 400 for
`W1`, 404 for `ZZZ`. Pages checked in headless Chrome against staging data:
Waterloo, St Pancras (tabs, five notices, a cancellation, a delayed train
opened to its stops), Farringdon, Bicester Village, and the hub search.

**Findings:**
- A train's company came out in Darwin's spelling ("Elizabeth Line") while the
  apps show the served name ("Elizabeth line", "GWR"). The feed now uses the
  served names and the apps' tab order.
- The first build's board never started: `start()` ran before a `const` further
  down the module was set (a temporal dead zone error in the bundle). Fixed by
  starting last; caught only by a real browser run, not by the build.
- `[hidden]` lost to the board's own `display` rules (an empty "show more"
  button and tab row showed). The page now forces `[hidden]`.
- Two source names end in "(Rail Station)" (Coombe Junction Halt, St Keyne
  Wishing Well Halt); the snapshot drops it.
- The staging website carries `master`'s newer pages, which this branch does
  not have, so only the new files were deployed. Merging this branch with
  `master` will touch `web/vite.config.js` in both (master adds `line-` and
  `station-` inputs there).

**OWNER-GATED:** the flag in production, the Cloudflare cache rule for
`/api/v1/web/*` (already listed in `WEB_STATUS_API.md`), the NRE logo, links
to `/trains/` from the top menu or home page, Search Console, and the app
release first: the pages ask visitors to add the station in the app.

## Phase 7: Staging rollout (OWNER)

Seed staging, enable flag for internal testers, run both apps on devices, check
Android FCM payload sizes in logs, check quota usage, then decide prod.

Done on staging: stations seeded, the live key on backend and Syncer, all three
rail flags on, phone passes on Android (see the log), the master switch tested
off and on, quota measured (`OPERATIONS.md` "Quota"). Left: iOS, the quota
decision, and the production steps in `OPERATIONS.md` "Going live".

## Phase 8: Later

Track a train, per-train alerts, Delay Repay reminders, morning/evening flip,
merged Tube + rail boards, Push Port mirror (July module revived).

- [ ] **Next app release: TfL-only stations back, with the card in view**
      (owner, 2026-12-31). App: open the `tflOnly` card beside the tapped
      station (or scroll to it), Android and iOS, both themes; decide
      Whitechapel (both lines: a card offering either board, or stay hidden).
      Backend: send `tflOnly` from `NationalRailSelection.tflOnlyOf` and stop
      hiding, only for app versions with the fixed card (version floor, like
      `nationalRailGate.ts`); older versions keep them hidden. Steps:
      `OPERATIONS.md`, "Stations only TfL trains call at".

---

## Log

- 2026-12-12: plan written; baselines green in all three repos; Phases 0, 1
  and 2 built and tested (see each phase's results and findings). Nothing
  committed.
- 2026-12-12: Phase 4 (app core + Swift widget twin) built and tested, see its
  result. Next: Phase 5 (app UI) or Phase 3 against a stub client.
- 2026-12-12: Phase 3 built against stubs and fixtures; backend and Syncer on
  staging (fixture source); staging seed waits on the owner.
- 2026-12-12: Phase 5 (app UI) built and tested, see its result; device check
  of the migration on a real database. Next: Phase 3 (live fetch), which needs
  the Darwin key for live runs but can be built against a stub client.
- 2026-12-12: Android device pass on staging: Waterloo All departures board with
  current times, blue National Rail chip, rail settings. Fixed the 503-as-empty
  board bug and gated rail out of the Android widget and screensaver.
- 2026-12-14: LIVE on staging with the owner's RDM key (Live Departure Board,
  base `.../1010-live-departure-board-dep1_2/LDBWS/api/20220120`, `x-apikey`).
  Any station answers in about 1 s with no subscriber; Syncer source `ldbws`.
  Max 9 rows with details is the API's own limit.
- 2026-12-14: Board redesign from owner review on a Pixel: direction sections
  when the split is clear (shared later stops, measured on 5 live boards),
  operator code badges in approximate livery colours (no logos: trademarks),
  quiet "On time", UK clock, the scrolling strip restored (messages, then the
  next train announced with "Calling at"), the banner removed, an optional
  large lead train (`BoardConfig.railLead`, OFF by default by owner rule),
  and a railway-styled train sheet (company ticket, status pill, platform and
  coach tiles, formation, full route with live stop times).
- 2026-12-14: Payload gains `stops` (name, st, et, at, cancelled) in both
  transforms; goldens regenerated; RailFcmTrim drops stops before any train;
  the app keeps known stops when a stop-less push lands.

### 2026-12-15: board design pass with the owner (staging, Android)

- **Theme:** the rail board stays amber on black like the TfL board. Company marks are drawn in their own lettering but recoloured: amber on black, black on amber when selected. No white plates on the board. The real colours stay only on the card header and the train sheet's ticket.
- **Rows:** one line, TfL height (24 dp), no letter badges (station boards never show codes). On the HOME board, at stations with more than one company and with "All" picked, the company sits under the destination: its wordmark in amber where it reads at about 11 dp (server flag `compact`), else its name in bold.
- **Widget and screensaver (not built yet on Android):** rows stay ONE line with no company line, because space is tight there. They say the company by PAGE instead: the Pages mode (the default there) turns All, then each company, every 10 s, with the company's amber mark heading the page.
- **Company tabs:** shown from two companies up, like TfL's line pills. The selected one slides to the centre. The board keeps its tallest height, with unlit rows below a short list. Tabs (default on the board) or Pages, set per station.
- **"Trains to show"** (station settings only, never in board setup): pick companies, for example the Elizabeth line only. Offered only where more than one company runs, using the device's stored board. Stored in `BoardConfig.railCompanies` (empty means all).
- **Logos:** `GET /api/v1/rail/operators` (public), with files in `public/icons/operators`. 21 of 29 companies have a logo from Wikimedia, with source and licence recorded. The app caches them on the device, fetches 4 at a time and retries. Still missing: SWR, Great Northern, CrossCountry, Grand Central, Caledonian Sleeper, Heathrow Express, Island Line. Wikimedia has no files for these, so the next source is the companies' own sites.
- **Push merge:** a trimmed FCM push (under 4 KB, no stops) refreshes only the head of the board. The held trains after it stay, so busy boards no longer collapse every 30 s.

### 2026-12-16 to 18: device pass on a Pixel Fold, then quiet boards (staging, Android)

- **Device pass** (owner's Fold, 4 rail stations, Carousel): headers, logos,
  Elizabeth line sections and the train sheet reviewed and fixed on hardware.
- **Directions:** a heading is true of EVERY train under it ("To" = all end
  there, "Towards" = all go that way). Where a line forks both ends are named
  ("To Abbey Wood and Shenfield"); an airport's terminals are one place ("To
  Heathrow Airport and Reading" at Paddington); three ways need 3 trains each;
  the leftover is named for its place when it is one ("To Brussels Midi"),
  else "Other trains". Checked on 12 live boards on 2026-12-18.
- **Every train has its stops:** the Syncer fetches the later trains' details
  (`RailStops`); about 4,900 LDBWS calls by 07:23 GMT for 4 stations.
- **Quiet and night boards** (owner: "middle of the night ... how'd we show
  that nicely"): the payload's `coversUntil` (CONTRACT §4) lets the app say
  "No trains until 05:05  ·  3h 40m away", "No more trains tonight" and "No
  trains in the next 4 hours" (served `board.rail.*`). Notes sit among the
  trains on home, widget and screensaver, centred on the widget.
- **An empty board keeps its shape** (owner: Bicester Village "shrinks to one
  or two rows"): home keeps 6 lines, the widget and screensaver fill their
  pages with unlit rows, as the TfL board does.
- **Long waits in hours, every board** (owner: "160 mins", "120 mins"): one
  core rule, `StationlyFormatters.formatMinutes` ("59 min", "1h", "2h 40m"),
  used by the TfL tick, the heroes and the rail notes; `parseMinutes` reads
  every form back. Served copy, backend and Syncer write no minute labels.
- **Not yet seen on the phone:** the quiet and night notes, the unlit rows, the
  hours labels and the leftover naming. Next: a phone check, then Phase 6/7.

### 2026-12-18: phone pass on a Pixel 11 Pro and the Fold (staging, Android)

- **Eurostar on "Calling at Brighton"** (St Pancras): a Eurostar's only stop,
  Paris Nord, has no id of ours, so it failed open onto every filtered board.
  Three fixes: stops by name count as something to judge by (`RailFilter`);
  the app keeps a hidden train's stops when a stop-less push lands
  (`getAllPredictions` in `syncRail`); and the push and the live socket keep
  the stops of a train they are all there is to place by (`placedByStopsAlone`
  in Syncer `RailFcmTrim` and backend `railStream.ts`, CONTRACT §4). Syncer and
  backend deployed to staging.
- **No "All trains" page on the widget and screensaver** (owner: "no need ...
  All trains should only be an option like on the home screen"): pages are
  each company, or each direction. "All" stays the home board's tab.
- **Company order holds still:** companies about as busy as each other
  (Farringdon, Thameslink 17 to 19 and Elizabeth line 18 to 21) swapped places
  every few minutes; they now sort by quarters of the board, then name, and a
  board on screen keeps the order it first showed.
- **Widget:** a compact header no longer pushes the station off the left edge
  (`StationLockup`); a one-page rail widget wears the page bar with its
  company's mark, like the paged ones, with no arrows (not yet seen on a
  device); "X ago" reads in hours past an hour ("23h 2m ago", was
  "1382:14 ago"), on home and the screensaver too.
- **Screensaver:** "One big, two small" on its side made the big board half the
  height of the two beside it; a spanning board now matches the stack. A busy
  rail station on its own (One board) takes the lines its trains fill, up to
  14 on a phone, instead of 8 in a dark screen; a quiet one stays a 6-line sign.
  Both not yet seen on a device.
- **Seen on the phones:** the four home boards, the three widgets on the Fold
  (St Pancras, Bicester Village, Waterloo), widget sizes from 2x2 to full width
  on the Pixel 11 Pro, the screensaver carousel and the real Four layout on the
  Fold. Rows, columns, headings and logos lined up.

### 2026-12-19: Phase 6, train times on the website (staging)

Pages for all 2,605 National Rail stations at `/trains/<slug>/` with a live
board, a hub with search and the A to Z, and a sitemap; a public endpoint,
`/api/v1/web/rail/:crs`, behind the `nationalRail.web` flag, that serves the
apps' cached boards and caps what page views can cost. Read NRE's Terms and
Developer Guidelines for the credit rule. On staging: backend with the flag on,
and the new website files only. Nothing committed; prod untouched. The app's
own NRE credit (6.5) was built later the same day (next entry).

### 2026-12-19: train view, the master switch, the NRE credit (staging, Android)

- **Train view redesigned** (owner: it "looks quite huge and not very
  subtle"). Now compact: the company's mark, "06:50 Brighton" as a board
  writes it, one status line ("Expected 06:52, 2 min late"), one card of facts
  (Platform, Leaves, Coaches with a bar per coach), the calling points with the
  long middle folded into "10 more stops" (`RouteFold`), the NRE credit at the
  foot. The sheet opens at full height and stays there when stops unfold (it
  dropped to half height). Same design on the website's train view. Seen on
  the Fold: on time, late, and the fold opened.
- **Push bug: "Calling at Brighton" at St Pancras dropped to one train after
  every push.** The push kept a Eurostar's stops (it is placed by stops alone),
  so the app's guess "no train has stops means a push" failed and the cut-down
  push replaced the board. The Syncer now marks a cut-down push
  `"trimmed": true` (CONTRACT §4) and the app treats that, or a push where
  only stops-only trains carry stops, as a push. Seen on the Fold: three trains
  kept through pushes.
- **Master switch `nationalRail.enabled`** (owner: put the whole feature
  "behind flags so that we can turn it on and off"). One flag (server,
  android, ios; default off) above `nationalRail.mode` and `nationalRail.web`.
  Off: the Syncer stops calling National Rail within a cycle and sends every
  board at once when back on; the backend answers rail requests 503
  `rail_off`, drops rail boards at ingest, sends no rail stream snapshot and
  404s the website feed; the apps show every rail station paused (rows kept,
  "Live train times paused", footer "Paused") and stop asking for rail boards.
  Nothing is deleted. Home-config sends a server-and-app flag to an app as on
  only while the server target is on. Ops: admin Flags page, or
  `src/scripts/railSwitch.ts`. Runbook: `OPERATIONS.md`.
- **Staging test end to end, on the Fold.** Off: the Syncer logged "Switched
  OFF" at 06:35:18 and made no more calls; the website feed answered 404; after
  a cold start the home board, status card ("Train times paused", pause icon),
  widget and screensaver all showed paused. Back on (live value cleared): the
  Syncer resumed at 06:43:48 and sent all four boards in that cycle; the feed
  answered 200; trains back on the phone, with a late train shown correctly in
  the train view. Not checked: the add-station picker (the account is at its
  4-station limit; no station was deleted).
- **Phones that only hear pushes ran short.** After the switch came back
  on, the Fold's widget showed one "calling at Brighton" train while the feed
  had three (07:20, 07:50, 08:20): the phone held 23 trains ending at 07:48.
  Two causes. The cold start read the cached "off" and skipped the full
  fetch, so only pushes arrived; and a push reaches only about 50 minutes, so
  any phone that only hears pushes (widget, app closed) runs down to that.
  Fixes: the switch coming back on fetches every rail board
  (`StationlyApplication`); a refresh reads the cached config before deciding
  "paused"; and after a push, when the trains held past it run out within 15
  minutes, the phone fetches the full board from the backend's cache, once
  per station per 10 minutes (`RailPush.topUpDue`,
  `FcmMessagingService.topUpRail`). Seen on the Fold: Farringdon and Bicester
  Village topped up on the first push after install. Core tests 749.
- **Status card while paused** first showed a green tick and "Trains delayed
  at Waterloo" from old boards; it now says paused, with a pause icon.
- **Live stream (iOS), found while documenting.** A rail station subscribed
  over the WebSocket with no board in the cache was answered
  `unknown_station` (the prefetch looked in TfL's station table), which a
  client takes as permanent. The prefetch now looks in the rail index, fetches
  the board and sends it to the room; while switched off it keeps the
  subscription. Android does not use the stream. Tested
  (`railSwitch.test.ts`), deployed to staging.
- **Quota measured:** about 7 LDBWS calls per 30 s cycle for 4 stations
  (about 840 an hour). At that rate the licence's 5,000 an hour covers about 23
  watched stations; prod needs a longer rail interval, a lower
  `max-per-cycle`, or a paid tier (`OPERATIONS.md` "Quota").
- **Docs:** new `README.md` and `OPERATIONS.md` here; CONTRACT §4 (`trimmed`)
  and §6 (the three flags); `../FEATURE_FLAGS.md`; StationlyUI
  `docs/NATIONAL_RAIL.md` (new) and the widget's `CLAUDE.md`; pointers in the
  Syncer and app repos.
- **Results:** Syncer `mvn -o test` 251, 0 failures (the switch tests and the
  trimmed copy added). Backend `npx tsc --noEmit` clean; `npm test` all green
  (run.ts 364, email 20, receipts 57, web status, rail 46, web rail 18, switch
  11). App: core 749, composeApp 262, Android 161, 0 failures. Backend and
  Syncer deployed to staging. Nothing committed; prod untouched.

### 2026-12-21: banner, flags, nearby radius, Fold pass (staging, Android)

- **National Rail banner** (owner: on top for everybody, not only the first
  time, until April 2027, SDUI driven, behind a flag). Home: a card above the
  boards, "New on Stationly / National Rail / Live departures, platforms and
  delays at every station in Great Britain. / Add a train station", with a
  close that hides it on that phone for 14 days. Mode step: the same message
  as a full-width tile above the mode tiles; one tap picks National Rail.
  "Add a train station" opens the picker on the National Rail station step
  (back reaches the mode step), or the station-limit dialog when full. Copy,
  end date, snooze and per-place switches are served (`rail.banner.*`,
  `railBannerService.ts`); the app's `RailBanner` (core) also stops at the end
  date by itself. Gated three ways: flag `nationalRail.banner`, the rail tile
  being offered to that build (`railModeAllowed`), and the app's own
  `flag.nationalRail.enabled` + `flag.nationalRail.banner`. Three passes with
  the owner on the Fold: a tall card with a little board (too long), a single
  slim row (too slim), then headline, one sentence and one action (kept).
  Both themes checked; the first mode-step version had white text on the
  light theme, now drawn from the mode screen's own tokens.
- **Flag tested on staging**: `FLAG_NATIONAL_RAIL_BANNER=false`, reload, two
  cold starts: no banner. Back to true: banner back. Close: hidden after a
  relaunch.
- **Nearby radius 30 miles** (owner): `RailStationService.nearby` now looks
  48.3 km out (was 3 km), nearest first, at most 50 (was 20); env
  `RAIL_NEARBY_RADIUS_M` / `RAIL_NEARBY_LIMIT`. Distances from 10 mi up are in
  whole miles ("23 mi"). CONTRACT §3 updated.
- **Wrong clock**: the Fold arrived set to 2 January 2020 and its board said
  "No trains until 13:20, 61031h 52m away". `RailQuiet` now ignores waits over
  a day (a wrong clock or a board from another day).
- **Logos**: every operator checked for one-line use. Great Northern,
  Southern, ScotRail and Gatwick Express cropped to their one-line wordmark,
  Merseyrail marked as one line; list version 5. Stacked logos and roundels
  keep the company name. No logo held for Greater Anglia, CrossCountry, Island
  Line (owner to decide on fetching them).
- **Open, for the owner**: (1) the carousel keeps every page one height, so
  a quiet board leaves space below it; option: boards fill their page with
  blank rows, like a real sign. (2) The station picker shows each station's
  code ("ZFD" for Farringdon); keep, or show only distance and "Also here".
  (3) Section labels on the picker are still upper case ("RESULTS", "TRAINS
  CALLING AT"); settings moved to sentence case.
- Not yet checked: the Fold's inner screen, widgets and the screensaver after
  today's changes, iOS.


### 2026-12-21 (night): full audit on the Fold, every surface (staging)

Walked every rail touch point on the Fold's cover screen in both themes: home
boards (3 stations), train sheet (on time, late, cancelled), station settings
(every option tried and put back), widget and its settings, screensaver,
station picker and destination step, Home settings, a quiet station (Dent,
added and deleted). Data checked straight from staging for 12 stations.

**Fixed**
- **Board stopped at ten rows** (backend + Syncer, lockstep): the busy test
  counted trains only while the quiet test counted trains and buses, so York
  (nine trains and a replacement bus) was neither and never got the plain
  board. It also measured from the first train, and a late one still listed
  (York's 21:38 at 22:01) made ten trains in 38 minutes look like an hour. Now
  both count buses, and busy is measured from the board's own time. York: 10
  rows to 19. Tests on both sides; backend and Syncer deployed to staging.
- **Departed trains left on the board** (app, all surfaces): Darwin can miss
  a departure report (Elizabeth line core) and keep a train "On time" with its
  next stop already "Departed". A train with an actual time at a later stop is
  now dropped (`RailBoard.hasLeft`). Test in RailCoreTest.
- **Picker dot**: rail stations no longer send the navy line dot (`tags: []`);
  the app also skips it in widget settings and the station order chips. TfL
  keeps its dots.
- **Nearby list** up to 50 stations (was 20). Location arrow shown only beside
  distances, not beside "12 trains in the next 2 hours". "Find stations near
  me" retry under "Couldn't find your location" (served key
  `selection.nearby.retry`).
- **Widget settings**: the "By itself" drawing was an empty board on phones
  with animations off (it rested on the dark instant between pages); now it
  shows its first page lit when not moving.
- **Train sheet**: no train icon on every train (only bus and ferry, with the
  right icon); no "Departs here" on a cancelled train.
- Carousel note in station settings rewritten shorter.
- **No logos on iPhone, ever** (app, iOS): iOS wraps the API in
  `StreamBackedTflApiService`, which never passed on `getRailOperators` or
  `getBytes`, so both fell to the interface's do-nothing defaults: an empty
  list and no pictures. The same trap as closures (I12-13). Both are now
  abstract (a wrapper that forgets them does not compile) and passed through.
  iOS also keeps the logos on disk now (Caches), as Android does, instead of
  downloading every one again on each launch. Compiled, NOT yet seen on the
  iPhone (it was in use).
- **Widget settings saved onto the wrong widget** (Android): the settings
  screen lives in its own task (`taskAffinity=""`); left open with Home, the
  next "Settings" on another widget brought that task back as it was, still
  holding the first widget's id. It now closes when the user leaves it
  (`onUserLeaveHint`). Verified: open 7, Home, open 8 starts fresh.
- **Screen readers** (app): each rail row is now one sentence ("22:38 to
  Shenfield, Elizabeth line, platform A, due") with the action "Train
  details", instead of five loose texts read with no sense of which number
  is the time. Seen in the Fold's accessibility tree.
- **Destination step at a quiet station** (app): with no trains in the next
  few hours there is nothing to suggest, and it now says so instead of only
  "Search for the station you are going to".
- **Wording served** (backend): the rail and widget words the apps already
  had built in but the server never sent (widget "How it moves" and its
  sentences, paused-board words, Find stations near me, destination hints)
  are now in home-config, so they can be changed without a release. Checked
  in staging home-config.
- Website rail feed (`/api/v1/web/rail/:crs`) answers for York (14), Drayton
  Park (34) and Dent (0, quiet). The staging site itself is behind a
  password, so its pages were not looked at tonight.

**Checked and good**: cancellations (red, reason, stops struck through),
Large next train, Pages turning every 10 s with direction groups, quiet board
("No more trains tonight", fixed rows), widget turning pages by itself, live
preview in widget settings, light theme everywhere.

**Open, for the owner**
1. Screensaver with three boards stacked: rows are 5, 4 and 3 with space to
   spare (the Dec 5 rule spends lines only when a station needs them).
   Option: equal rows per board so the stack is even and fills the screen.
2. Destination suggestions at a quiet station (or any station at night) are
   empty: `frequentCallingPoints` is still never filled, and the staging
   timetable mirror is empty (24 KB). Needs the timetable loaded first.
3. "No more trains tonight" could name the first train in the morning; same
   dependency on the timetable.
4. King's Cross style boards (ten trains reaching 60 to 120 minutes ahead)
   stay at ten rows; topping them up costs one more call per cycle.
5. The widget says "01:11 ago" (Android's own timer, minutes always two
   digits) where home says "0:05 ago".

## 2026-12-22: iPhone pass and owner changes (staging, uncommitted)

Seen on the iPhone 11 with the rail screenshot tours (`scripts/ios-uitest.sh --only RailShotsTests/...`: testRailSurfaces, testRailTour, testRailPickerTour, testRailCollapsedTour).

- **Text looked loose on iPhone** ("fonts not as on Android"): Skia draws San Francisco without UIKit's size-specific tracking, and Material's +0.5 sp went on top. `systemFaceTracking` (iOS -0.02 em, Android unchanged) on the whole typography and the Classic board.
- **Logos on iPhone**: confirmed (Chiltern, Thameslink, EMR, Southeastern, Eurostar).
- **"Calling at:"**: a fixed gap in whole dots; the trailing space was clipped differently on iOS.
- **Recent stations**: drawn from the current answer, not the saved row (St Pancras read "4479.5 mi" with the old rail dot).
- **Collapsed card** (owner): like a collapsed TfL card, a few short rows on the card in the phone's face: a dot in the company colour, "Plat 1 · Oxford", a late or cancelled note, the time. Next train each way where the board splits, else the next three.
- **Next train Large by default** (owner, replaces 2026-12-14 off). The board now reads settings through the defaults (a station never set up has no entry and read Large as off).
- **No "7 more" row** (owner): station settings has "Up to N trains each way" (2 to 8, default 4), the TfL departures slider. Applies where the board splits by direction; one list shows every train.
- **iPhone widget pages turn by themselves** (owner: like Android). Edit Widget has "Turn pages by themselves", on by default (old widgets read the default). The timeline gets one entry per turn for 3 minutes after each build, every `board.widget.turnMs` (8 s, served, through the App Group table as `widgetTurnMs`), then rests. Turns are counted on the clock from the last arrow press plus 30 s (or 1970), so a rebuild mid-turn carries on rather than jumping back. Held still under VoiceOver, as Android under TalkBack. Built, not yet seen on the phone.
- **Rail station settings redesigned** (owner: beautiful, understandable). The station's own board sits at the top, live, and stays put while the settings scroll: every choice shows its effect there. Order: Where you're going, Trains to show, Next train (Large first), Up to N trains each way (only where the board has sections), Train companies (only where more than one company runs), then Home screen and How this station opens. The header is compact on rail, as the preview names the station.
- **Company lettering everywhere** (owner: "the text style you have for different train companies", not the full-colour logos): the one-colour marks of the company tabs now also on the iPhone widget's page header (copied to the App Group by `RailLogoDisk.shareMarks`, `rail_marks/` + `marks.json`, read by `RailMarkProvider`), the screensaver's station label (sole company), the screensaver's next train (where several companies run), and under each train on the home board. Companies whose mark does not read small keep their name. The Android widget's page bar had it already.

## 2026-12-22: code review of all three repos, fixes (staging, uncommitted)

Automated reviews (high) of StationlyUI, the backend and the Syncer; every
finding below was checked against the code, fixed and tested. Backend and
Syncer fixes are deployed to staging (files backed up in the box's `/tmp`,
Syncer jar `~/stationly_syncer.jar.bak-20261222`).

**App**
- Widget pages keep their places while the busiest company changes
  (`RailPageOrder`, kept per station in the app's storage): pages turn by
  position on both phones, so a new busiest order showed another company
  mid-turn. New pages go last, gone pages are forgotten.
- iPhone widget refresh: trains of companies left out of "Trains to show"
  stayed off only by luck; the app now writes the picked companies
  (`railPicked`) and the refresh filters by them, and on company pages a train
  is never placed by its destination.
- "Trains to show" saves exactly what was picked; picking every company on the
  list no longer turns into "All trains" (the list is who runs now).
- iPhone widget header: the shorter station names were dropped by every
  timeline entry after the first.
- Android widget: the refresh tap area no longer covers a turning page's next
  arrow; widget settings opened from the app no longer close the app on Home.

**Backend**
- The kiosk (café board) routes refuse rail ids: they have no key and no rate
  limit, and each cold rail id cost National Rail calls.
- A worker whose rail stations have not loaded answers 503, not "unknown"
  (clients drop an unknown station for good); stream prefetch treats it as
  throttled.
- `skipRefresh` with nothing held: 503, never an empty board.
- `WEB_RAIL_FETCHES_PER_HOUR=0` now means none, from the first view.
- `seedRailStations.ts`: the prod guard checks the project the key names, and
  the July clean-up commits in batches of 400.
- `/internal/station-updates` replies with `rail` (see OPERATIONS.md).

**Syncer**
- Rail cycles run on their own thread: on Spring's one scheduler thread they
  held TfL's arrival and status polls back.
- A refused key stops the cycle and waits 10 minutes; too many calls on an
  extra call (plain board, stops, look-ahead) now reaches the back-off; a
  failed look-ahead waits 5 minutes like a good one.
- Stops are kept only for busy boards, the only ones pruned (memory grew
  without end).
- Follows the backend's `rail` reply (OPERATIONS.md).

Tests: core 764, shared UI 264, Android 161, backend every suite, Syncer 257.


## 2026-12-22 (later): security review and hardening

A security review of the backend change (every new endpoint, the ingest, the
National Rail key, static logos, flags, SQLite, error bodies) found nothing
exploitable. Three small hardening points from it, and two in the app, all done:

**Backend** (staging 2026-12-22, backups `/tmp/*.bak-20261222c`)
- `stripHtml`: escaped markup in a station message ("&lt;b&gt;") is taken out
  after decoding too, and `&amp;` is decoded last, so nothing is decoded twice.
  Every client draws these as text already; this keeps them plain words at the
  source.
- The LDBWS fetch follows no redirects (`maxRedirects: 0`): axios would carry
  the `x-apikey` header to wherever one pointed.
- `.env.remote` checked: every added line is a name with no value.

**Syncer** (staging 2026-12-22, jar backup `~/stationly_syncer.jar.bak-20261222c`)
- The same `stripHtml` change, in lockstep. Java's HttpClient follows no
  redirects by default, so its key was never at risk.

**App**
- Logo downloads only go to our own server (`isOwnServer`): the shared HTTP
  client puts the app key on every request, so a logo link to any other host is
  not fetched.
- A train company code is only used in a file name when it is plain letters and
  digits (up to six), so an odd code from the server can never write outside
  the logo folder.

Tests: core 769 (5 new), shared UI 264, Android 161, backend every suite
(nationalRail 49), Syncer 257.

## 2026-12-22 (later): polish, checked on the iPhone

- Rail card header: the station name and its "Calling at" line say it the
  fullest way that fits ("Calling at Marylebone or 2 more"), never cut mid-word.
  A shut card keeps its "as of 12:12" (its only word on how old its times are):
  the places go before the stamp does.
- Settings tiles: "St Pancras International", where "London St Pancras Int..."
  was all that showed.
- Home chip: "At both stations" for two (client fallback and served
  `explore.rail.card.at_both`, on staging).
- iPhone widget: Edit Widget's description says a busy station's pages take
  turns (it sits above the "Turn pages by themselves" switch, which shows on by
  default); its arrows are read aloud as "Next page"/"Previous page" at a rail
  station, as on Android ("platform" stays for TfL).
- Dark theme on every rail screen: home, train sheet, station settings, the
  banner on the mode step, the nearby list. All read well; the app's theme was
  put back to System.
- Screen reader: each train reads "13:08 to London Marylebone, Chiltern
  Railways, platform 2, on time"; each card's settings button names its station.
- Widget arrow speed, measured on the iPhone 11: about 1.7 to 2.2 s from tap to
  the next page with turning on, the same with it off (1.7 to 1.8 s), so the
  turning entries cost nothing; the rest is WidgetKit redrawing after a tap.
- The rail card returns early on an empty board instead of crashing on it.

New iPhone tours (look-only unless stated): testHomeSettingsTour,
testRailDarkTour (restores System), testWidgetEditSheet, testRailSpoken,
testWidgetArrowSpeed, testWidgetArrowSpeedWithoutTurning (switches turning off
and back on, restored in teardown).
- "Where are you going?": a board holds at most 40 trains (the plain board
  asks for 40), so at a busy station the count said a total it did not know
  ("Leeds: 40 trains in the next 2 hours"). A full board now says "40 or more
  trains in the next 2 hours", and its popular places "7 of the next 40 trains".
- Served wording without prose em dashes (owner's rule), meaning unchanged:
  the two fares dialogs, "Status unavailable. Pull down to retry", and the
  widget promo subtitle (staging, backup `/tmp/services_sduiService.js.bak-20261222d`).
  Ranges keep their en dashes ("Mon–Fri", "06:30–09:30").

Tests: core 769, shared UI 268, Android 161, backend every suite, Syncer 257.
- iPhone widget arrows: the first press after a quiet spell (board over two
  minutes old) fetched before drawing, and the fresh board then looked newer
  than the press, so the widget relit in place instead of sliding to the next
  page. An arrow press's own build now draws from the board it holds; the next
  scheduled build, a push or the refresh button fetches (Android's arrows do
  not fetch either). Checked with the widget's own trace: the three presses on
  a three-minute-old board built in 0 to 3 ms with no fetch. A press still
  takes about 1.7 to 2.2 s on an iPhone 11 end to end; the build is a few ms of
  that, the rest is WidgetKit (new tour testWidgetArrowSpeedStale).

## 2026-12-22 (later): live data sweep and the app code review

### Sweep of 66 staging boards (1,821 trains, every company)

Checked for blank or odd destinations, odd platforms, duplicates, unknown
companies, markup in messages and trains long gone. Found and fixed (backend
and Syncer in lockstep, both on staging):

- A train to a place with no station code and no public stop on the way is
  dropped: a charter to "WLSDUDR" from Euston platform 16 and a working to
  "GORGIEJ" at Edinburgh printed those codes as destinations. National Rail
  sends "???" as the code of such a place, so only three capitals count as a
  station code (`isCrs`). A service whose calls are not known (the plain
  board) is kept.
- A place named only in capitals on a service that does call at public
  stations reads as a name: Transport for Wales's bus to "CORWEN" is
  "Corwen". Checked on staging's live boards: Euston and Edinburgh lost the
  two workings, Bangor shows "Corwen 14:05".
- Lumo's London to Stirling trains run under their own code, LF ("Lumo
  Stirling"), which the company list did not have: added with Lumo's mark.

Left as they are: boards sorted by scheduled time (as real boards), "&" in
real names, a Delayed train past its time, Eurostar, ferry and bus ends with
no station of ours. Not fixed, owner step: the station list is from July 2026
and lacks stations opened since (Bristol Brabazon: trains to it show, it
cannot be added). Needs a refresh of stations.json from NaPTAN and the
seeder (docs/national-rail/OPERATIONS.md).

### App code review (high), 7 findings

Fixed (app tests: core 769, shared UI 268, Android 161):

1. iPhone widget's rail rules lagged the app's (`RailTick`): a train with an
   actual time at a later stop is gone; the feed decides only within
   `railFeedTrustMs` (150 s, now carried to the widget like the other
   policies); "On time" a minute past is "Due"; a stale cancelled train goes
   with the clock like the rest.
2. The widget's own refresh let Eurostars onto "calling at Brighton": its
   filter failed open on any train without ends or calls; now only when it
   has no stops either (as `RailFilter.matches`).
3. "Time to get here" was applied only when the app wrote the board: the
   widget now gets `railWalkMin` and hides a train once it is too soon to
   catch, entry by entry.
4. Two rail syncs of one board at once could save a push's few trains over a
   full board just fetched: one lock per board for the whole process
   (`RailSyncLocks`), the sync stamped inside it.
6. A rail board restored with a blank mode was ticked as TfL by the widget:
   the app writes the rail mode, and the widget checks the line too.
7. On a cold start the mode picker could drop National Rail before the
   config loaded (flags read off until then): the saved config is loaded
   first, and the app's own check applies only once a config is known (the
   server already leaves rail out when it is switched off).

Not a bug: 5 (the iPhone never tops up a push-fed board). The iPhone gets
no data pushes (APNs signals trigger full fetches), and live socket frames
carry every train, so they never count as a trimmed push.

### Backend code review (high), 4 findings, all fixed and on staging

1. **An empty rail index answered "no such station".** A PM2 worker that does
   not sync (instance 1..N) reads SQLite once at boot: on a first deploy the
   table is still empty, and a later seed reaches only the syncing worker.
   Resolve gave 404 (a client may drop the board), search gave `[]` ("no
   stations near you") and the website 404, which the edge keeps an hour.
   Now every rail lookup answers 503 while `RailStationService.loaded()` is
   false, and a non-syncing worker rereads `rail_stations` from SQLite every
   30 s while empty, every 10 minutes after (`followLocalRail`). Staging runs
   one worker (`-i max` on 1 vCPU), so it never showed there; the live
   stream needs one worker anyway (LIVE_STREAM_HANDOVER.md).
2. **Trains at busy stations went without their stops.** Measured on staging,
   2026-12-22 (seven to ten busy boards, LDBWS answers printed): LDBWS starts
   a board at offset N one minute before the minute N minutes from its now,
   and a late train still due is in every answer its expected time falls in.
   Rounded up from the board's time, each lookup began a minute or two early
   and spent rows on trains already known (the review's suggestion, a minute
   earlier still, measured worse at every station). Now `stopsOffset`: the
   train's own minute, from LDBWS's clock (the board's time plus the time
   since, ten seconds of margin). 28 trains of 280 without stops became 19 at
   the same calls. The rest are rows the late trains take; only more calls
   buy them back (quota: about 23 busy stations at 5,000 calls an hour). So the
   lookups now chain, each from the first train still without its stops, as
   the Syncer's do: about as many trains wait (23 vs 26 of 400, back to back),
   but the first gap moved from 5 to 8 minutes away to 18 to 19 at London
   Bridge and Clapham Junction, and the far end is what the next fetch
   reaches. Syncer: the same minute rule (`LdbwsRestSource.stopsOffset`); it
   already chained. Both test fakes now start a minute early and carry late
   trains, as LDBWS does.
3. **A board time that does not parse became an empty board** cached as "no
   trains". Now refused as unavailable (backend) and a bad answer (Syncer).
4. **A socket subscribed by a rail station's other id froze** after its first
   board (the Syncer pushes, the cache holds, the canonical id). The stream
   now calls such an id unknown, and the client's REST fallback answers any of
   a station's ids with its board. Our apps only ever hold canonical ids (the
   picker and `/stations/resolve` hand out nothing else).

Tests: backend all suites (rail 53, switch 16), Syncer 261.

### Syncer code review (high), 3 findings

1. **Rail switched off on the backend came back on every few minutes at
   night.** The backend's "no" counted for 3 minutes, and only the reply to a
   batch renewed it; with rail paused there are no rail batches, and with no
   TfL board changing (at night, or only rail subscribed) there are none at
   all. So an off backend saw up to 40 LDBWS calls and direct FCM rail pushes
   about every 3 minutes all night. Now the last answer stands until the next
   one, and while it is "no" (or not heard yet) `RailSwitch` asks with an
   empty batch once a minute at most (`askWith`, wired by
   `LiveStreamPublisher`). Fixed, on staging (jar backup `.bak-20261222h`).
2. **A slow board was thrown away, and its fetch kept calling.** Each board
   had 15 s, less than the source's own worst case (two calls, each two
   6-second attempts, about 40 s), and a board past it was neither used nor
   stopped. Now one deadline per cycle, 45 s from when the boards are asked
   for: a board back by then is used, one still out is cancelled (its thread
   interrupted, so no more calls) and fetched next cycle. Fixed, on staging.
3. **Darwin delta times after midnight land a day early** (the July Push
   Port module: `NationalRailDeltaApplier` uses the service start date for
   every call, `NationalRailBoardEngine` asks only today's service date).
   Real, but that module never runs: `nationalrail.enabled` is false on
   staging and by default, and staging logs show no Darwin activity in 48
   hours. Not changed. **Fix before anyone turns `nationalrail.enabled` on:**
   roll the day forward in the delta paths as the baseline loader does, and
   query today and yesterday by effective time.

Tests: Syncer 264 (3 new: a "no" lasts six quiet hours, the ask cadence, a
board cut at the deadline is stopped), backend switch 17 (an empty batch is
answered with the switch).

### "Time to get here" had no control

Every surface left off trains too soon to catch (`BoardConfig.railWalkMin`:
home, screensaver, both widgets, the card's "10 min away", the "You are 10
min from here" board), but nothing in the app could set it: the plan's
"Off/5/10/15/20 min, UI and setter still to build" was never built. Now a
slider in station settings, after "Trains to show" (which trains first, then
how they look): Off, 5, 10 ... 30 min, the heading reads the value ("10 min
to get here"), as "Up to 4 trains each way" does. `DepthSlider` takes stop
names and a spoken value ("10 minutes"), its words centred on their stops.

And closing station settings refreshed the widgets only for TfL's rows and
pin. Both widgets also draw the companies picked and the walk time, so a
change to either now refreshes them on the way out too; before, they waited
for the widget's next refresh.

Checked on the iPhone (2026-12-22, `RailShotsTests/testRailWalkTime`): at
10 min, St Pancras's board started 12 minutes out and showed 31 trains of 40,
the card read "All departures · 10 min away", and the widget's pages dropped
the trains too soon; Off brought all 40 back (14:45 Corby "Due"). Android's
widget draws `RailStation.rows`, which applies the same rule; not seen on a
device today (the Fold was not connected).

### The company plates on the board, for a screen reader

A plate read as its lettering and a bare number ("Thameslink, 27"), and
nothing said which one was lit. Now each says "Thameslink, 27 trains" ("All
companies, 40 trains"), with the tab role and its selected state. And the
board tour had never tapped one: it looked for the plates on the first card
(Bicester, one company, no plates). It now goes to St Pancras first.
Checked on the iPhone (testRailTour, testRailSpoken): each plate found,
tapped and lit in turn, and each filtered the board to its company.

## 2026-12-22 (evening): live check at the evening peak, staging logs

- **Evening boards**: 25 of the busiest stations at 19:50 (874 trains, 31
  cancelled, 7 delayed, "Expected" times at most of them). No blank or
  code-like destinations, no duplicates, no markup, every train has its
  company; every status (`ON_TIME`, `EXPECTED`, `DELAYED`, `CANCELLED`) has
  its words on every surface. A Delayed train past its time stays, as on the
  real boards (decided earlier). The first train without calling points at the
  London termini is 18 to 42 minutes out.
- **Staging logs since the afternoon deploys**: rail cycles all "0 failed";
  two LDBWS 429s at 17:50 were taken by the back-off. TfL's bus-route 404s
  (326, 349, 472, 533) and one bus poll timeout are TfL's, not ours.
- **Live updates dropped 5 to 15 times a day** (since at least 2026-12-18,
  so older than rail): the Syncer's batch to the backend failed with
  "Connection prematurely closed BEFORE response". Node closes an idle
  keep-alive socket after 5 s, and Reactor Netty's shared pool keeps idle
  connections for ever, so now and then a batch went out on a socket the
  backend was closing. The live-stream client now has its own pool that
  retires idle connections at 4 s (`LiveStreamPublisher.INGEST_MAX_IDLE`); the
  TfL calls keep the shared one. Still no retries. On staging 19:56 (jar
  backup `~/stationly_syncer.jar.bak-20261222i`); the drops came about one
  every 1.5 to 2 hours, so a day of logs will tell
  (`journalctl -u stationly.service | grep -c "Dispatch failed"`).

Tests: Syncer 264.

### Station settings wording, served

The owner's rule is "SDUI driven". The rail part of station settings and the
company plates' spoken labels were compiled-in words: they now go through
`SduiConfig.text` as `rail.settings.*` (33 keys) and `rail.board.tab.*` (3),
served by `sduiService.ts` with the same words, which the app keeps as its
fallback ({count}, {company}, {min}, {name} filled in). Rewording is now a
backend change. On staging 2026-12-22 (backup
`/tmp/services_sduiService.js.bak-20261222i`); `docs/CONFIG_KEYS.md`
regenerated (`scripts/sdui_keys.py --check`: none removed).

### Owner: no coaches on the board, a smaller "Calling at" (2026-12-22)

- **Coaches off every board**: the next train's block no longer says "8
  coaches" under its stops, and the scrolling strips (home, both widgets'
  strip, the screensaver) no longer end with "8 coaches." or "This train is
  formed of 8 coaches." (`RailCopy.announcement`, `stripLine`). The train's
  sheet keeps "Coaches 12" and the drawing of the train.
- **"Calling at" a little smaller** than the train above it: 13 sp against the
  rows' 15 sp in the phone's lettering (`LedGrid.small`), on the same row
  height so the board keeps its rows. Dot matrix keeps its one lamp size.
- **The company plates keep their own flicks** (`rowScrollOwnership`, the
  sideways twin of the board rows' rule): a quick flick back to "All" ran
  past it into the carousel and showed the previous station. Found by the
  iPhone tour, which now taps whichever plates there are (no Eurostar by
  evening) and ends on All.

Checked on the iPhone (testRailTour, 20:57): every plate lit in turn and
filtered, All again at the end, the board never left St Pancras; the sheet
shows 12 coaches. Tests: core 769, shared UI 268, Android 161.

## 2026-12-22 (night): owner's board asks, then the full review's findings

### Owner asks

- **"On time" kept** (owner: "I like the on time thing"): the closed card now
  uses the board's own label (`RailRow.statusLabel`), so it says "On time"
  quietly and drops a stale "Exp" or "Delayed", as the board does.
- **Company line in line with the destination, everywhere**: the next train's
  company now starts under its destination, like the rows below.
- **"To Moorgate" stands out from the trains**: the direction headings are
  larger (17 sp, bold, in the phone's lettering), centred, with a thin rule
  each side (lit lamps in Dot matrix), and read as headings to VoiceOver and
  TalkBack. Checked on the iPhone at Drayton Park (added, then deleted):
  "To Moorgate" and "Towards Stevenage and Welwyn Garden City".
- **"On time" and the platform on the iPhone widget**: medium and large rows
  are time, destination, "Plat 1", then the status, quiet when on time, red
  when cancelled. The small widget keeps one note. Checked on the iPhone
  (Bicester Village widget).
- **"Time to get here" behind a flag**: `nationalRail.walkTime`, off. Off, the
  setting is hidden on both apps and no train leaves a board, widget or
  screensaver for it (`RailBoard.walkMin`); a saved time is kept. Checked on
  the iPhone: Bicester's settings no longer show it.

### Review findings fixed

Backend (on staging 23:31, backups `/tmp/dist_*.bak-20261222j`):
- **Rail stations reached older builds through account sync**: a station
  added on a rail-aware phone was sent to the same account's older builds,
  which would draw its trains as TfL countdowns. Those builds now get the
  account without rail entries, and their full-list saves keep the rail
  entries they never saw (`CONTRACT.md` 6.1).
- **A partly loaded station list**: an extra server copy now rereads the
  local list every 30 s until two reads agree, then every 10 minutes, and
  never shrinks it before that.
- **Line lists answered empty while the station list loaded**: now 503,
  retry.
- **A board asked for by one of a station's other ids missed the cache**:
  now served from the station's own copy.

Syncer (on staging 23:33, backup `~/stationly_syncer.jar.bak-20261222j`):
- **A 429 left the queued calls running**: they are stopped; boards already
  back still go out.
- **The heartbeat went by cycles**: four slow cycles could pass the backend's
  150-second limit, after which it fetched the board itself. Now by time,
  every 90 s (`HEARTBEAT_MS`).
- **The same boards were cut every slow cycle**: boards not back in time (or
  stopped after a 429) go first next cycle, taking at most half the budget
  when there are more stations than the budget (`RailPollPlan.late`).
- **The 429 and refused-key pauses ran from the start of the cycle**, which
  can wait 45 s: now from when the refusal was seen.

Looked at, left as they are:
- **iPhone widget pages turn by default for TfL too**: as the owner decided
  ("default will be that"). On iPhone there was never a choice before (arrows
  only), so no setting anyone made is overridden; Android keeps existing
  widgets as they were set.
- **Android TfL turning pages could reorder**: TfL pages already keep the
  home board's fixed platform order; only a platform whose last train has
  gone moves to the end, as it does on home.

Tests: core 769, shared UI 268, Android 161; backend every suite (rail 57,
four new); Syncer 268 (four new); iPhone tours testRailHeadings,
testBicesterSettings, testRailTour, testHomePages.


## 2026-12-23 (morning): widget freshness, iPhone widget notes

### Owner: "the iPhone widget hasn't updated since 19 mins"

Trace: a refresh at 07:02, then nothing until 07:32. The widget asks iOS for
a rebuild every 15 minutes (tier P1) and fetches when its board is older than
two minutes, but iOS ran that rebuild half an hour late, and the backend only
pushed the widget on a line's disruption changing.

- **Departure nudges** (`widgetNudgeService.ts`, flag `widget.nudge`, server,
  default off; on for staging only via `FLAG_WIDGET_NUDGE=true`): every station
  the Syncer posts to `/internal/station-updates` is collected for 3 s, then
  each iPhone widget watching one (`UserWatchIndex`) gets a widget-only
  `widget.refresh` push (WidgetKit push, iOS 26+; never wakes the app), at
  most once every 10 minutes a phone, one lookup a station every 5, nothing
  01:00 to 05:00 London. Knobs: `WIDGET_NUDGE_DEVICE_MIN`,
  `WIDGET_NUDGE_STATION_MIN`, `WIDGET_NUDGE_QUIET`. Counted per
  widget token, not per device row: one phone holding an old and a new session
  was nudged twice a minute apart. Cost: each account watching a changed
  station has its devices read at most once an hour, and once every six hours
  when it has no iPhone widget (every Android-only account is looked up too);
  at ten minutes, 2,000 accounts would have been over 200,000 Firestore reads a
  day. `accountReads` in `/internal/stream-stats` counts them. Eight tests. Checked on the iPhone: nudges at 07:32 and
  07:42 each rebuilt the widget, which fetched in 958 ms and 121 ms.
- **A self-fetch counted as a tap**: a rebuild that fetched for itself read
  its own fresh refresh time as a press, built 18 entries (8 dense minutes)
  and never turned pages. Two causes: the build read the time after its own
  fetch (fixed in `StationlyWidget.swift`), and the fetch then wrote the
  press's time and asked iOS for another build, which ran a second later, read
  as a tap and replaced the full timeline (08:02:53 quiet, 08:02:54 "tap").
  A build's own fetch now does neither (`refresh(forTimeline:)`); a press
  still does both.
- **Same principle, both phones**: a push says when, the widget fetches for
  itself. Android: FCM, plus a fetch of every saved station on screen on and
  unlock (`StationlyApplication.screenReceiver`), plus taps. iPhone: nudges,
  plus a fetch whenever iOS rebuilds a board older than two minutes, plus taps.

### iPhone widget: the board's own words among its trains

As Android's widget and the home board (`RailPages.lines`, `RailQuiet`):
"No trains until 05:05" above the train that ends a long wait, and "No more
trains tonight" (dim) under the last train of a page that holds every train
it has. The extension says them itself, on each entry's clock, so they stay
right as the minutes pass: a Swift port of `RailQuiet` in
`AppGroupStorage.swift`, with the coverage time from the app
(`WidgetBoard.railCoversUntilMs`) or from its own fetch (`coversUntil`), the
backend's words (`WidgetFallbackTable.railCopy`), and whether a page was cut
(`RailPages.WidgetPage.complete`, `WidgetGroup.railComplete`). An empty rail
widget says why ("No trains in the next 4 hours"). 34 Swift checks mirror the
Kotlin tests (`iosApp/RailTickCheck`).

### Wording

No served line has an en or em dash now (457 checked): the first-run line
("live departures, just like the real board") and the two fares lines
("Monday to Friday, 06:30 to 09:30").

### iPhone checked (09:08 to 09:16)

Tours `testWidgetTurns`, `testRailTour`, `testRailCollapsedTour`,
`testHomeSettingsTour` passed and their pictures were looked at: the widget's
rows on one grid with "Plat A" and "On time"; a train 33 minutes late with its
reason and the stops it no longer calls at struck through; St Pancras's
settings (live board on top, "Trains to show" with the Thameslink lettering);
closed cards with the next train each way; Board text Classic.

- **The closed-card tour put back Carousel, not what it found**: the owner's
  phone was on List (set by the owner; layout and appearance are device-only).
  Put back to List (`testRestoreListLayout`); the tour now reads the layout
  first and restores it.
- **Picker tiles said nothing about which was chosen**: List/Carousel, Classic/
  Dot matrix and Large/In the list read the same to VoiceOver and TalkBack
  chosen or not. `PickerTile` now says it is one of a set and whether it is
  chosen (role radio button, selected), as the board chips do.

### Android checked on the Fold (09:33 to 10:00, folded, on its side)

Latest staging build installed. Checked: direction headings ("To London
Marylebone" between rules), the smaller "Calling at" line, no coaches on the
board or the widget, the closed cards in List ("Plat 3 · Horsham, Exp 10:02",
Elizabeth line purple), the train sheet (36 min late, reason, stops it no
longer calls at struck through), "Time to get here" hidden (flag off), the
widget (platform and "On time", pages turning by themselves), the screensaver
(four boards, company lettering as page titles), dark theme. Fixed:

- **Station settings on a wide window**: the held board took two thirds of a
  phone on its side, leaving the settings a strip one row high and the board
  one train with its "Calling at" line cut to 3 px. Wide windows (600 dp and
  up: a phone on its side, a tablet, a Fold opened) now have the board beside
  the settings at full height; short upright ones (split screen) have it lead
  the settings and scroll away. Upright phones unchanged.
- **The widget's shared line named no train**: pages that turn by themselves
  share one line (a line restarted every page is never read to its end), and
  on "To Oxford" it said "The 10:08 calls at High Wycombe", the Marylebone
  train's stops. Shared, it now says "The 10:08 to London Marylebone calls
  at ...". Arrow pages and the screensaver keep a line per page.
- **Light / Dark / System and the other segmented choices** said nothing about
  which was chosen to TalkBack and VoiceOver: `SegmentedRow` now has the same
  role and selected state as `PickerTile`.

Put back after the checks: layout Carousel, the three rail cards open, and
the Fold's Appearance Dark (it had been set to Light for testing earlier).

### Spike arrest refusals (2026-12-23, 16:40 to 17:20)

The live-update fix of 2026-12-22 held: no dispatch failed and no connection
closed early in the 20.7 hours after it (one every 1.5 to 2 hours before).

The same logs showed 25 National Rail calls refused (HTTP 429) of about 15,500,
13 of them between 08:26 and 09:00, each at the top of an even minute. Our
rate was 515 to 870 calls an hour, far inside the licence's 5,000. A forum
thread (openraildata-talk, December 2025 to January 2026) has the gateway's
body for these: "Spike arrest violation", 100 calls a second shared by every
consumer, and RDM support saying it refuses everyone at a busy moment. The
Syncer treated any 429 as a quota: it stopped the cycle and paused every board
for a minute, so the morning peak lost about 13 minutes of updates in 34.

- **Syncer** (`LdbwsRestSource`, `NationalRailLivePoller`): a 429 naming the
  spike arrest (`policies.ratelimit.SpikeArrestViolation`) is `BUSY`: asked
  again once, two or three seconds later; still refused, that station is
  skipped, goes first next cycle, and no other board waits. Any other 429 (a
  quota, or no reason given) still pauses for `backoff-ms`. Every call sent
  counts in "calls today", second tries too. The refusal's reason is logged
  (letters, digits, dots and dashes only).
- **Backend** (`RailBoardService.fetchWith`): its first call asks again the
  same way (`isSpikeArrest`), so a phone's first open of a station, or the
  website, gets the board instead of "unavailable".
- Tests: Syncer 270 (2 new), backend every suite (rail 57). Deployed to
  staging (backups `/tmp/bak-20261223b/`, `~/stationly_syncer.jar.bak-20261223b`).
- Not seen yet: a refusal under the new code. The next one logs its reason,
  which says whether ours are the spike arrest. If they are something else,
  the old pause still applies.

OPERATIONS.md: launch steps now cover iOS (`NATIONALRAIL_MIN_VERSION_IOS`, the
`ios` targets, the banner, `widget.nudge` last), the 2026-12-23 call rates,
and the 429 handling.

Checked for production users with every rail flag off: the shared backend
changes (station, line, mode and user controllers, caches, the live socket,
flags) leave TfL answers as they were; the production Syncer reads the
station-updates reply as text, so its new `rail` field is safe; the flag rule
"server and app" changes no flag that exists in production. Five served lines
every app already shows change wording when the backend deploys (dashes taken
out): `empty.subtitle`, both fares dialog bodies, `board.status_failed_label`,
`home.promo.widget.subtitle`.

### iPhone (2026-12-24, 10:20 to 11:05)

- **No spike arrest since the fix**: 2,046 of 2,047 Syncer cycles clean in
  the 17 hours after it (the morning peak included); the one bad cycle was
  every board timing out at 02:01, as the night before (upstream nightly
  work). A second try that works logged nothing, so the cycle line now counts
  them (`spike arrests asked again today=N`). Deployed to staging.
- **The iPhone widget's rail line broke at a time**: a rail board's bottom
  line is a station message or National Rail's credit, but it went through
  the TfL status split at the first colon, so "Services end at 20:00" read
  "Services end at 20" in bold, then ": 00". Rail boards now show the line
  whole, with the warning sign for a message (the Android widget's
  `ic_board_warning`), plain for the credit (`WidgetRefreshService.railCredit`).
  Type-checked, RailTickCheck all passed, installed by the test run below;
  not yet seen on the home screen.
- **Smoothness, measured** (`XCTHitchMetric`, iOS 26, three runs each, new
  tests `testSmoothHomeList`, `testSmoothCarousel`, `testSmoothRailBoard`,
  `testSmoothStationSettings`): 0 hitches and a hitch time ratio of 0 ms per
  second in every run, on the iPhone 11. Not yet proven that the metric sees
  Compose's frames: `testSmoothOpenSettings` (opening a whole screen, which
  should register something) could not run, the phone left the network.
- Station messages today are well targeted (each station gets notices for
  trains that call there: Birmingham New Street closed 24 to 28 December,
  TransPennine strike, Truro to Penzance at stations with CrossCountry trains
  to Cornwall), plain text, shown first in the board's strip, on both widgets
  and the screensaver, also when no trains run.

### Widget "On time" column, station settings polish (2026-12-24, afternoon)

- **The iPhone widget's status column emptied for half of every gap.** A rail
  row withdraws "On time", "Exp", "Due" and "Delayed" once its data is older
  than `board.rail.statusMaxAgeMs` (5 min); the iPhone widget is updated every
  10 to 15 minutes (iOS's schedule, the 10-minute nudge, opening the app), so
  from 5 minutes after each update every company page lost the column at once
  (owner's screenshot, St Pancras EMR page, "7:59 ago"). The widgets now use
  their own age, `BoardPolicy.railWidgetStatusMaxAgeMs` = 15 min, served as
  `board.rail.widgetStatusMaxAgeMs` (1 to 30 min) and live on staging; the
  home board and the screensaver keep 5. Android's widget reads it through
  `RailStation.of(boards, policy.forWidget())`; the iPhone app writes it into
  the widget's App Group policy under the name the extension already reads, and
  the extension's compiled fallback is 15 min too. Tests: core
  `RailWidgetStatusAgeTest` (4), RailTickCheck (2 new cases).
- **Station settings** (owner, same day):
  - the held board is labelled "Preview" and gives way as the settings scroll
    (nested scroll: the board first, down to its header, plates and next train,
    170 dp; back up at the top; settles when let go; "See the whole board"
    grows it back). Only the clip moves, the board is laid out once;
  - "Trains to show" is a wrap of the board's own plates (amber on black, a
    tick and an amber ring when lit, the count on the plate) in place of a
    list of rows;
  - "Done" at the end of every station's settings: the tick draws itself, the
    word becomes "Saved", and the page goes back. Words served:
    `settings.done`, `settings.saved`, `rail.settings.preview.label`,
    `rail.settings.preview.expand`.

### Station settings redesign (2026-12-24, evening)

Owner asks, in order: a board preview that shrinks "as WhatsApp shrinks your profile picture"; a rethink of the whole page from wireframes; Done always visible; the widget row on top; no button to grow the board back; no progress bar under the board's company plates.

- **Wireframes:** claude.ai Design artifact "Station settings rethink" (four frames: at rest, scrolled, end of page, every setting top to bottom). Owner: "looks good neat", then "go ahead and implement it".
- **The held board** (`StationSettingsScreen` `PreviewCollapse`) now scales whole, around its top, to 46% as the settings scroll, instead of clipping (the clip cut text mid-line). Arriving at the top on the way up always settles to the whole board; "See the whole board" and the tap to expand are gone (`rail.settings.preview.expand` is still served but unused).
- **Done** is a bottom bar on every station's settings (TfL too), hidden while a delete is running. `settings.done.placement` = `pinned` (served; `end` puts it back after Delete).
- **Widget row first** on every station (Android; iOS has no row, as before).
- **Rail page in two cards:** "Which trains" (Going to; Companies as `All trains | Choose`, company plates only under Choose, All clears and remembers the picks for Choose) and "The board" (Next train; Trains each way with a slider and a rolling "Up to N"; Companies shown as). Rows that would change nothing are hidden: Companies shown as needs two companies on the board, Trains each way shows when the whole board or any one company's page splits by direction (Thameslink at St Pancras).
- **Board:** the 10-second page timer under the lit company plate is removed completely; Pages still turns every 10 s.
- **Served wording added:** `rail.settings.group.trains`, `.group.board`, `.dest.label`, `.companies.label`, `.companies.choose`, `.companies.caption_all`, `.companies.caption_all_plain`, `.companies.caption_choose`, `.companies.caption_picked`, `.each_way.value`, `.pages.label`, `settings.done.placement`. Deployed to staging (backup `/tmp/bak-20261224b/`).
- **Checked on the iPhone** (`RailShotsTests/testStationSettingsPolish`): Done reachable at the top and the end, the board shrinks and is whole again at the top, Choose shows the plates, a plate lights and goes back, All trains restores the owner's choice.
- **Open:** TfL keeps its own page apart from the pinned Done; moving it to the same grouped cards is the next step if wanted.

### Later on 2026-12-24

- **Board page timer removed** (owner: "remove that progress bar completely"): the 2 dp bar under the lit company plate, and the room kept for it under every plate, are gone from `RailBoardCard` (home board and the settings preview; the widgets and screensaver never had one). Pages still turns every 10 s.
- **Profile About is rail-aware** (`SduiService.getAboutLayout(clientHeader)`): where `railModeAllowed` holds, the first line names National Rail and the credits add "Train times powered by National Rail Enquiries"; the Crown copyright year is the current year, not 2025. The app's own fallback uses the current year too. Test: `railSwitch.test.ts`. Deployed to staging (backup `/tmp/bak-20261224c/`); checked for `ios;1.2`, `android;2.0.1` (rail) and `ios;1.1` (no rail).
- **Add station, mode step:** a hairline under the heading fades in once the tiles scroll under it.
- **iPhone tours** now swipe the carousel to the station they need (`HomeScreen.openStationSettings`), as home may open on any card; `testTflSettingsPinnedDone` checks Done on an existing TfL station (Bank) without adding one.

### Evening of 2026-12-24: smaller foot line, logo plates, a switch for pages

Owner asks: the board's bottom marquee smaller "as it's done for TfL boards"; the real company logos when choosing companies, with no "7" or "2" counts; a toggle in place of "Tabs | Pages"; settings and other pages "authentically looking"; the board simplified.

- **Foot line** (`ClassicTicker`, `CLASSIC_TICKER_TEXT` = 12 sp, the TfL status line's size): Classic only. Dot matrix keeps its lamp lettering, which cannot get smaller without falling between the lamps.
- **Company plates in settings** (`RailCompanyPlates`, `CompanyPlate`): the company's own logo on a white plate (its name in bold where we hold no logo), a ring and a tick when picked, the others fade while any is picked. No counts.
- **Board tabs:** the counts are gone from the company tabs too; a screen reader still says "Thameslink, 26 trains".
- **"Show each company in turn"** (`RailToggleRow`): a switch, off "The board stays on All...", on "The board turns to each company every 10 seconds, like a station display." Shown only where two companies will show. The switch keeps one white knob size either way, amber track when on. Words served: `rail.settings.pages.toggle`, `.pages.caption_on`, `.pages.caption_off`.
- **Going to** names the places alone: "Luton", "Marylebone or Oxford", "Woking or 2 more", "Ends at Brighton", "Anywhere" (`RailCopy.goingTo`; `rail.settings.dest.anywhere`, `rail.settings.dest.ends_at`).
- **Train sheet words served** (`rail.sheet.*`, 41 keys: headings, facts, stop notes, status lines, "N more stops"); the app's compiled words are unchanged.
- **Home settings, Your stations:** a tile's name runs across the whole tile on up to two lines, the fullest way that fits ("King's Cross St. Pancras", "Bicester Village"), where one line beside the roundel showed "King's Cro...". The roundel and its lines sit above it. TfL tiles too.
- **Android Widgets page:** a widget whose station was deleted is listed as "Station removed / Choose another station for it", as the widget itself says, not "Not set up yet"; the caption repeating the heading is gone; the doubled status-bar gap above the heading is gone (`consumeWindowInsets`). A widget's own settings now point to "Companies" (it said "Trains to show", renamed since; served `widget.paging.companies_hint`) and end with the station settings' drawn-tick Done.
- **London Victoria** (found 18:30): National Rail's gateway answers HTTP 500 to Victoria's plain board at 20, 30 or 40 rows, and to its detailed board at offsets 17 and 40; 11 rows work, and Clapham Junction and London Bridge are fine. The board keeps the first 10 trains with their stops, as designed ("only the first call has to work"). By 18:55 every call for VIC (plain at 5 rows, detailed at 10, arrivals and departures, filtered to Brighton) answered `500 {"Message":"The service is currently unavailable"}`: an outage for that station at National Rail. Our API answers 503 "Upstream unavailable" and the app shows its unavailable state. Nothing to change our side.
- **Checked:** the Fold in light and dark, Classic and Dot matrix (put back to Dark and Classic), a late train's sheet ("Expected 18:45, 2 min late", the reason, the old time struck through), widget settings and the Widgets page; the iPhone settings and board tours.

### Later on 2026-12-24: every company that serves a station, quicker deletes, clearer words

Owner ask: "the company selection should show all the trains that possibly go from that station, not the ones that are currently going ... the station might serve more trains".

- **Every company that serves a station** (backend `RailStationOperators`, `GET /api/v1/stations/operators/{id}` behind the app key, the rail switch and a loaded station index; `{ id, operators: ["GN", ...] }`):
  - There is no list to read: National Rail's daily timetable would say outright, but it is a separate data product we do not take (the Syncer's timetable loader is still a stub). So it is learned. `PredictionCache.onStored` (new, called after every stored payload from both producers) hands every rail board to `RailStationOperators.observe`, which keeps each company's last-seen time per station in Firestore `railStationOperators/{stationId}` (`ops.{code}: ms`, merged, batched every 30 s, a company rewritten at most every 20 h per worker). Kept 35 days, so a holiday gap or a strike drops nothing.
  - When a station's list is asked for, at most once a day, one plain board for the two hours before now and one for two to four hours ahead (`RailBoardService.operatorsAround`, `GetDepartureBoard` at `timeOffset=-120` and `119`, 150 rows, the spike arrest asked again once). Two calls per station per day, only for stations whose settings are opened. Daily, not weekly, because a first look on a holiday evening finds little.
  - Started at server start (`RailStationOperators.start()`), not on import, so scripts and tests write nothing.
  - App: `StationSettingsViewModel.railChoices` = the board's companies (busiest first) + any picked + the rest the backend knows, by name, added after so nothing waits on the call (`RailStationCompanies`, held 10 minutes; `TflApiService.getRailStationOperators`, passed on by iOS's `StreamBackedTflApiService`). Codes we cannot name are left out. The Companies row and the "Show each company in turn" switch now count every company that serves the station, so King's Cross shows them at night too.
  - Measured on staging, 19:35: Euston `LF, LM, LO, VT` (Lumo had left before the board in front of the user began); King's Cross `GN` only, and rightly: LDBWS shows Great Northern alone from 17:42 to 23:40 on Christmas Eve. Its list fills in on the first normal day. Fold: Euston's plates show London Overground, West Midlands Railway, Avanti West Coast and Lumo; picking only Lumo gives "No Lumo trains / The next one will show here" with its logo in the header.
  - Tests: `operatorCodesIn`, `operatorsAround` (offsets, the busy retry, half and no answers, no key), and `list` (kept for good since 2026-12-30, was a 35-day expiry; the daily look, half an hour after a look that could not ask, a failing store still answers).
  - Owner action for the complete list on day one: National Rail's timetable feed (a download and credentials).
- **Deleting a station no longer hangs** (Android `AndroidNotificationManager.settle`): FCM topic changes wait at most 3 s (`TOPIC_WAIT_MS`). Deleting Bicester Village waited 31 s on an FCM `SERVICE_NOT_AVAILABLE` retry; FCM keeps trying in the background and the next reconcile asks again.
- **Direction cards say "selected"** to TalkBack and VoiceOver (`DirChoiceCard`, `semantics { selected }`). The iPhone station tests tapped every direction card, which unticked a terminus's one auto-ticked direction (Bank DLR); they now tap only unticked cards.
- **Limits wording** (served `limits.boards.reached.*`, `limits.lines.reached.*`, app defaults in `BoardPolicy`): "Station limit reached / You can keep up to 4 stations. Delete one to add another." and "Line limit reached / You can pick up to 4 lines at a station. Untick one to choose another."
- **Saving a new station** says "Setting up your board" over the animated "Connecting..." (served `loadingMessage`, was "Configuring layout..."; app fallback was "Preparing Your Live Board").
- **Staging deploys:** `PredictionCache.js`, `railBoardService.js`, `railStationOperators.js` (new), `stationController.js`, `apiRoutes.js`, `server.js`, `sduiService.js`; backups in `/tmp/bak-20261224f` on the server.
- **Learned from calling points too** (`operatorsByStation`): a train on any stored board adds its company to every station it calls at, so one watched board teaches the stations down its lines (staging within minutes: Reading GW, SW, XC, XR; Bedford EM, LM, TL; Brighton GX, SN, TL; Milton Keynes LF, LM, VT). A company is rewritten at most every 3 days per station per worker (was 20 h), kept 35 days. LDBWS arrivals (`GetArrivalBoard`, `GetArrivalDepartureBoard`) answer 500 on our product, so arrivals are not an option. Still the honest gap: a company with no train in any watched board or in the six hours around a look (King's Cross on Christmas Eve) appears once it runs; the timetable feed closes it.
- **Company plates smaller** (owner: "quite big"): logos 18 dp high (were 30), plates 40 dp, 6 dp apart, so St Pancras's three sit on one row.
- **Busy note** no longer calls few trains busy: under 20 trains with three or more companies it reads "Trains from 3 companies leave here. Pick where you're going for a clearer board." Words served: `rail.dest.busy`, `rail.dest.busy_companies`, `rail.dest.mixed`.
- **Cancelled train sheet:** no "Platform TBC" when a cancelled train has no platform; a platform it had stays, dimmed.
- **Races fixed:** a company seen while a look is being saved stays waiting for the next batch (test); the settings screen cancels an older company read when a newer one starts, and holds an empty answer a minute.
- **"Operators", not "companies"** (owner: not a train-world word): every served and built-in phrase a passenger reads now says operator ("Operators", "All operators", "Show each operator in turn", "Trains from 3 operators leave here"). Keys unchanged.
- **Operator plates look tickable:** an empty circle on each, filled with the tick when picked.
- **Eurostar (corrected the same evening):** it is in LDBWS and showed at St Pancras earlier in the day; the check that found none ran after the last Eurostar had gone. That is the setup problem itself (live boards say what runs now), fixed by the learned reach and operators below.

### Night of 2026-12-24: setup from what usually runs, page dots, search fields

Owner asks: setup and filtering must rely on what usually runs from a station, not the board of the moment ("a train company that only runs on Sunday", "setting up the station in the middle of the night"); in "Going to", a station with no direct trains shows but cannot be picked; smaller operator plates; a scheduled learning "like the Syncer's weekly TfL station refresh"; a subtle page dot indicator wherever pages turn by themselves; search fields must rise above the keyboard ("a common bad pattern that can happen anywhere").

- **Learned reach** (backend `RailStationReach`, `GET /stations/reach/{id}`, CONTRACT §3.7): every stored board teaches where its trains go (each stop reaches every later one), kept for good since 2026-12-30 (was 35 days), with counts for ranking and the week's two-hour slots seen. `confident` needs 90% of those slots, so about a week for a watched station. Firestore `railStationReach/{id}`, merged every 5 minutes.
- **Learning round** (`RailLearnRound`, flag `nationalRail.learn`, server, on for staging only): every station in turn, one plain board each, 600 calls an hour by default, a little earlier each day so all times and weekdays are seen. About 9 hours for all 2,600 stations, as most cost two calls (a busy board's stops, or a quiet one's second look). Cursor in `railLearn/round`.
- **Going to** (setup and station settings): "Where trains from here go most" from `top`; with `confident`, a searched station not reached is greyed with "No direct trains from London St Pancras International" and a tap does nothing; without it, "No direct train from London Paddington seen yet" and it can still be picked. Live departures stay the only thing read live.
- **Operator plates** smaller again (owner), with the tick circle.
- **Page dots** (`BoardPageDots`, shared with the screensaver; 5 dp on the home board): home board under the operator plates when "Show each operator in turn" is on (off by default, so most boards show none); Android widget header (`WidgetDots`, up to 8 pages, "2/9" beyond); iPhone widget header (`PageDots`, up to 8); screensaver unchanged. A screen reader says "Page 2 of 3". Checked: Fold home board (Paddington, 3 pages), Android TfL widget (King's Cross, 3 platforms), Android rail widget and screensaver (Paddington: GWR, Elizabeth line), iPhone widget (Paddington, 2 pages, turning by itself).
- **iPhone widget logo width** (`RailMarkProvider.Mark.width(for:)`): the mark is drawn at its own width, so the dots sit beside "GWR" instead of 110 points away from it.
- **Search fields rise above the keyboard** (now a standing rule):
  - the station step folds its heading while searching, and Set Up My Board hides while the keyboard is up;
  - "Going to" puts its search at the top, and dragging the list puts the keyboard away;
  - the TfL "Which departures?" sheet lifts its field and scrolls the row with the found stop above the keyboard (Earl's Court westbound, "Rich" shows the Richmond branch ringed);
  - the map's search ignores punctuation (`SearchText`, core), so "st james" finds St. James's Park.
- **TfL station search** (backend `DataCacheService.searchStationsByQuery`, found while testing; the bug is in production, the fix only on staging):
  - "Earls", "earls court", "St Pauls" and "Shepherds Bush" found nothing, because names keep their apostrophes and full stops; bus stops named "Earlsfield" filled the first sieve, stopping the typo sieve, and were then dropped by the Tube filter.
  - Now names and queries are read without punctuation (`searchText`, "&" as "and"), the mode filter applies inside the sieves, and results are ordered by how they match (the named station, then letters inside a word) before distance.
  - Staging: "Kings Cross" gives King's Cross St. Pancras alone (was 6 loose matches); "kings" gives King's Cross, Kingsbury, then Barkingside, though Barkingside was nearest to the location asked for. Bus searches still find their stops. Test in `run.ts`.
  - Rail search already matched these names (stored without punctuation).
- **Recent and Nearby:** a station listed under Recent is no longer repeated under Nearby.
- **Wording:** the train sheet's line under an unknown platform says "Platform not announced yet" (was "Not announced yet", which read as the train itself); served `rail.sheet.platform_none`.
- **Checked:** iPhone regression (16 of 16 over two runs: navigation, profile, smoke, add and delete a station, backing out, search, support sheet); iPhone reach, station settings and Paddington widget tours; Fold search, filter sheet, train sheet, collapsed card, both widgets and the screensaver preview. App units: core 776, shared UI 270, Android 161. Backend: 365 in `run.ts`, rail suite 66.
- **Temporary on staging, to undo when testing ends:** the Syncer replays recorded Paddington and Waterloo boards (`/etc/stationly/fixture.env` with a drop-in), because nothing runs on Christmas Day; `railStationReach/9100STPADOM` was seeded with St Pancras's real destinations to test the greyed rows.

### 2026-12-25: per-account flags, destination suggestions, UX review rounds 1 and 2

Owner asks: flags per user id as well as for everyone; "Where trains from here go" should look nice (name, the connections as roundels, distance, code) with the big junctions first, reviewed by a product reviewer and a UX designer; a UX researcher to review every page, then fix and re-check in a loop; then a final code review.

- **Per-account flags** (backend `FeatureFlagService` users lists, `optionalUid`; app carry-over in `FeatureFlags`): see `docs/FEATURE_FLAGS.md` "Some people first" and the launch steps in `OPERATIONS.md`.
- **Destination suggestions** (backend `NationalRailSelection.suggestions`, served as `top` in `GET /stations/reach/{id}`, CONTRACT §3.7): a pool of the 30 most frequent destinations, ranked by junction size (operators, its own reach, Tube/DLR/tram, airport or ferry) plus how often trains go there. Rows: name with inline roundels (Tube, Elizabeth line, Overground, DLR, tram, then plane or boat), "RDG · 34 mi from PAD · Lots of trains", first 8 then "Show {count} more". Search measures from the origin (`from=`). No operators line (CrossCountry "at Reading" from Paddington would mislead).
- **UX review round 1** (`StationlyUI/docs/ux-review/2026-12-25-round-1.md`, 14 findings) and fixes:
  - Empty rail boards say why: the first notice about trains (no service, strike, disruption, buses; `RailNotice`, core) goes under the title when its first sentence fits the rows (home and screensaver). Widgets keep "The next one will show here" and their strip. Notices ranked trains-first, lifts and escalators last (`rankNotices`, backend and Syncer, lockstep).
  - Train sheet: "Delayed, no new time yet", and the time is "Timetabled" (`rail.sheet.timetabled`).
  - Setup: step bars lit up to the step on screen; new or edit settled before saving; editing says "Save changes" (`selection.cta.save`); sentence-case titles; one back arrow (the standard one) in setup and profile; mode tiles 1.25 wide to tall so all six and the banner fit.
  - Words: delete dialog "Its board is removed from the app..." (`settings.delete.body_one`, `_many`); board text caption "For every board in the app."; beside rail stations "{n} TfL lines affected" and "TfL Peak / TfL Off-Peak", and no fares tile on a rail-only home; "Only Thameslink, Southeastern and 1 more", shorter on narrow headers ("Only Thameslink and 2 more", "Only 3 operators").
  - Not changed, with reasons in round 2: the settings preview's cut last row (snapping fights the fixed board height), plates from current trains, "Large", the TfL-wide "0:09 ago" and mid-word TfL names (both change every TfL board).
- **Data check:** the 9 Elizabeth line ids without coordinates in `stations.json` are filled or merged on staging (Abbey Wood, Farringdon, Whitechapel live under their main ids).
- **Checked:** Fold (dark and light), iPhone home after install. Backend all suites; Syncer 271; app core 786, shared UI 270, Android 161. Staging deploys: `sduiService.js`, `nationalRailTransform.js` (backups `/tmp/bak-20261225f`), Syncer jar (backup `~/stationly_syncer.jar.bak-20261225a`).
- **UX review round 2** (`StationlyUI/docs/ux-review/2026-12-25-round-2.md`: no P0 or P1 left, four P2s) and fixes:
  - Android widget: an empty rail board fits the station's notice into its rows as a closure's are (`DepartureWidgetProvider`, rail branch), so home and widget say the same. iPhone widget unchanged: its empty board has one message row of 20 to 34 characters, so a notice rarely fits; its strip carries it.
  - Settings preview (and any board held to a height): the rows stop at the end of a whole row (`BoardRows`, `wholeRows` in RailBoardCard.kt), never through a train.
  - Light theme: setup's secondary text is 65% (`Muted`, was 55%: 3.8:1 on cream); the search's clear button too.
  - Notices on an empty board (`RailNotice`, core): not one that opens on the building ("Lifts are out of order... may experience delays"), not one naming another day ("This takes place on Sunday 3 January"); the sentence said is its first about the trains (`news`). "delayed" and "suspended" are train words. The backend's and the Syncer's `rankNotices` rank a notice that opens on the building last (lockstep, tests in all three).
  - Smaller: the rail chevron wears TfL's "opens expanded" disc and says it aloud; the save screen is still (no glow, slide or "Connecting…"), "Saving your changes" when editing (`selection.saving.edit`); "Set up my board"; delete row "Removes its board. You can add it back any time." (`settings.delete.row_sub`, `_many`); Large caption "The next train leads in bold..."; alerts caption "on your TfL lines"; mode name "Elizabeth line" (`DISPLAY_NAME_MAP`).
  - Not changed: dim plates for an operator with no train now (P3, accepted), the TfL-wide age format and names (owner decision).
  - Checked on the Fold (dark and light, add flow by deleting and re-adding Paddington, restored). Tests: backend all suites, Syncer 271, app core 790, shared UI 270, Android 161. Staging: `sduiService.js`, `tflUtils.js`, `notificationPolicyService.js`, `nationalRailTransform.js` (backup `/tmp/bak-20261225g`), Syncer jar (backup `~/stationly_syncer.jar.bak-20261225b`).
- **UX review round 3** (`StationlyUI/docs/ux-review/2026-12-25-round-3.md`): "Top quality: yes" for the Android rail flows, no P0, P1 or P2 left in them. Fixed from it: the Elizabeth line mode tile says "Elizabeth line" (UX-12, `formatModeLabel`), the delete dialog has the settings sheet's surface (UX-17), and an empty board's notice is judged by its sentence and its day (UX-18, `RailNotice`: only a notice saying trains are not running stands under the title, never a "may", a span of dates that holds today counts as today, an end date is not the day it names). A held board never ends on a direction heading (`KEEP_WITH_NEXT`, `RowEnds.cuttable`). Open: the iPhone large widget should show the notice sentence where it fits, as Android does (UX-01, P2): it needs UI automation on the iPhone to see it, so it waits for the iPhone pass.
- **Final code review, all three repos (2026-12-25)**, fixed and tested:
  - Syncer: a key a header cannot carry is refused without being logged; an hourly ceiling on National Rail calls (`NATIONALRAIL_LIVE_CALLS_PER_HOUR`, default 3,500, OPERATIONS.md "Quota"), with "last hour=" on the cycle line; the day counters are synchronised; a busy board whose full list failed is skipped once, not published as its first ten trains (failing again within 5 minutes, the ten are published, so a list that keeps failing never leaves a board dark); minutes ahead are real minutes on the nights the clocks change (as the backend's twin); one board that cannot be built is skipped, not the whole cycle's publish.
  - Backend: the operators, reach and rail search handlers catch their own errors (an unhandled rejection ends the worker); a TfL stop without modes or a name is skipped by the interchange index; "Closed now" in search counts the caller's account (`optionalUid`, `Vary: Authorization`, private when signed in); a spike arrest refused twice no longer pauses the learning round; the server's own cache looks (`peekFresh`) no longer count as phone misses; the widget nudge carries no station ids; `flag._off` names the flags whose server side is off, so the app's 24-hour carry of an account's own flags never undoes the kill switch; nudge pacing is per worker (documented).
  - App: the setup screen's save guard resets after a failed save; no operators call while rail is paused; operator plates tell screen readers ticked or not; the railway day ends at 3 by the London clock on the nights the clocks change (Kotlin and the iPhone widget's twin); two regexes built once; the old screensaver says nothing, not "490,000h ago", for a board never synced; every search field's clear button is named "Clear search" (`search.clear`); an Android subscribe with no answer in time is kept apart (`fcm_topics_pending`) and released once no board wants it, and sign-out clears it too; the iPhone widget measures its rail columns once per size; an iPhone widget paused by the app stays paused; "Terminating at" filters hold on the iPhone widget.
  - Left as notes: iPhone pages after an arrow press stay on the chosen page until WidgetKit's next build (15 to 45 minutes) where Android turns again after 30 s (said in the code; adding entries to a tap's build would slow every tap); `source=fixture` has no environment guard.
  - Checks: backend every suite (365 in the main one), Syncer 276, app core 798, shared UI 270, Android 161, iPhone widget rule checks, iPhone build. On devices: the Fold (plates expose their state, settings preview whole and shrunk, no subscription calls on open), the iPhone app (opens, empty boards say why). Staging: backend dist (12 files, backup `/tmp/bak-20261225h`), Syncer jar (backups `~/stationly_syncer.jar.bak-20261225c`, then `d` for the redeploy with the bounded skip).

### 2026-12-25 (evening): banner redesign, rail fares, search order, a share of accounts, launch plan

Owner asks: a "more visually attractive and sparkly" banner, reviewed by a UX reviewer, tunable (when, how long, for whom); flawless station and destination lists; touch-and-scroll from the settings preview; Peak and Off-Peak for National Rail; every rail piece controllable from the backend, when and for whom; the launch plan (a week in review, a week to update, everyone once about 70% are on a rail build, maybe a message).

- **Banner as a platform sign** (`RailBanners.kt`; served words and policy in `RailBannerService`): a navy rail, the white double-arrow roundel, "National Rail" with a New tag, and the line on an amber dot-matrix panel that lights left to right once, 180 ms in and over 600 ms (skipped with Reduce Motion or animations off). The line drops to `sign_short` unless it fits with 12 dots to spare. Home: the action row ("Add a train station", or `cta_more` for someone who already has one) and "Hide for now"; the last close of `max_closes` says "Don't show again". Mode step: the same card as a tile.
- **Policy keys** (`rail_banner` in Firestore, then env, then default; admin page `/rail-banner`, `GET/PUT /admin/rail-banner`): `until`, `snooze_days`, `audience` and `percent`, `max_closes`, `campaign` (a new one starts every phone afresh), `reveal_hours`, `lettering`, `min_version_android` / `_ios` (folded into `rail.banner.show`), and the words (`tag`, `sign` up to 32, `sign_short`, `cta_more`, `close_last`).
- **No pop-in:** the banner's memory is read as the process starts (Android Application, iPhone host) and the decision is settled when the banner is first due: shown only if home has not been placed yet, otherwise held until home is next opened, so a board on screen never moves. "Hide for now" and the close count live in the phone's own storage (they outlive signing out; older builds' values move over once). A memory read never clears anything; a campaign switch waits for the served campaign. A close holds for the rest of the visit even with `snooze_days` 0.
- **Attribution:** `board.added` carries `from=rail_banner`, `banner_place` and `banner_campaign` when a banner tap started the add (the first rail board of that save, within 30 minutes, once). Activity: `rail.banner.shown`, `.tapped`, `.hidden`.
- **Rail fares** (`RailFares.kt`, `FareSheet.kt`, `ExploreSection.kt`): the home fares tile and sheet follow National Rail's weekday morning peak when the home has rail stations, with bank holidays.
- **Search order** (`RailStationService.search`): the code, then the exact name (or the name after "London "), then names starting with the words, then any word, then anywhere; ties by size and distance. "oxford" puts Oxford before Oxford Parkway and Manchester Oxford Road.
- **Settings preview:** a drag that starts on the preview scrolls the page.
- **A share of accounts** (`FeatureFlagService`, `percent`; admin Flags page "Before everyone", with the chosen accounts; `flagUsers.ts share`): an app flag on for 1 to 100% of accounts, by one SHA-256 place per account shared by every flag, so rollouts nest and National Rail's switch, tile and banner reach the same people at the same share. Only adds, never a server target, counted as the account's own (`flag._user`). `docs/FEATURE_FLAGS.md` "A share of accounts".
- **Launch plan** written into `OPERATIONS.md` ("Launch plan"): what to do before review, the "Ready for National Rail" card while people update, 10% then 50% then everyone, what to watch at each step, and that admin notifications cannot target a build yet.
- **UX review of the banner** (three rounds): round 3 passed everything on the Fold (sign spacing, no pop-in in two timed cold starts, padding, storage, timing, floors, attribution). Still to check on the iPhone: light and dark, Reduce Motion, the short line on a 375-point screen, and VoiceOver (TalkBack on the Fold: two stops, the card and "Hide for now").
- **Checks:** backend banner tests 23, rail 79, flags 16; app attribution 3. Staging: `railBannerService.js` (`/tmp/bak-20261225o`, `q`), `railStationService.js` (`p`).
- **Timetable import** (`railTimetable.ts`, `scripts/importRailTimetable.ts`, OPERATIONS.md "Timetable import"): reads Darwin's daily timetable file (passenger trains, public calls, whole days only, divides and joins both ways round) into the operators and reach stores learning fills, so setup knows what usually runs at a station even on a quiet day. "No direct trains" is trusted only after a weekday, a Saturday and a Sunday within 35 days (`tt`, `timetableComplete`), and never if the divides and joins could not be followed. Tests: `railTimetable.test.ts` 11. Waiting on the two files from raildata.org.uk (the owner's account); the July copies are gone.
- **2026-12-26 early:** importer leaves out charters (`isCharter`), reads a full-size file (40,000 trains) in 1.5 s and 139 MB (pair lists kept only for trains that divide or join). "Popular from {from}" is now "Popular from here" (`rail.dest.popular_label`; the full station name in capitals repeated the line above and would wrap on a small iPhone). Staging Syncer back on live data (`source=ldbws`; fixture files moved to `/tmp/fixture-off-20261226/`). Checked on the Fold in dark and light: station search (logo plates, roundels, airport marks, code and distance), destination step (suggestions, "Show 12 more"), greyed "No direct trains" row, search field above the keyboard. Operator plates are thin until the timetable is imported (Kings Cross: Great Northern only; Manchester Airport, New Street, Heyford, Tackley: none).
- **2026-12-26, banner redone quieter** (owner: "more subtle nice representative"): the light-up sign is gone (app, backend, tests, docs: `reveal_hours`, `lettering`, `eyebrow`, `body`, `mode_title`, the lit-at memory). Home has three looks served by `rail.banner.look` (`note` default, `ticket`, `slot`; new words `cta_short`, `slot_body`); the Mode page has no banner, National Rail is its first full-width tile with "New". Waiting on the owner's pick of the three; the other two go once chosen.
- **2026-12-26, live Boxing Day tests on the Fold:** Clapham Junction (Southern and Overground, 31 trains) through search, "Popular from here" (Victoria with its Tube mark, Gatwick with the airport mark), All departures, Going to London Victoria, the board, train sheets (running, Due now, platform not yet given, cancelled with a reason), the screensaver (rows change one at a time when a page turns; a capture mid-turn had looked like a mixed page, it is not) and station settings. Fixes: a long direction heading drew a stray dash of rule on one side, now both rules or neither (`HEADING_RULE_LEAST_DOTS` 8); a cancelled train's sheet repeated "Cancelled" in a facts box, now a cancelled train has no facts box (struck time, red line and reason say it). Bicester North from Clapham shows "No direct train from Clapham Junction seen yet" and stays selectable until the timetable is in. Clapham's South Western Railway is missing (no trains on Boxing Day, never on a board here before): the timetable import or learning from 27 December fills it.
- **2026-12-26, timetable whole-day rule made safe:** a date counted only with 60% of the fullest date's trains, and a whole Sunday (about 60% of a weekday) could fall just under: never counted, so Sunday-only trains missed and greying never switched on (it needs a weekday, a Saturday and a Sunday read). Now each date is scaled by its kind of day (`USUAL_SHARE`: weekday 1, Saturday 0.85, Sunday 0.6) before the 60% test; bank holidays (`src/utils/bankHolidays.ts`, the list the Fares card already served, now in one place) and Christmas Eve to 2 January are holidays: their trains add operators and destinations (count 0, so no frequency label) but never count as a day read; a file of only holidays writes nothing. The dry run lists every date with its trains and how it was read. The minimum-trains check scales the same way (12,000 a weekday, 10,200 a Saturday, 7,200 a Sunday). Tests 16 (5 new); the sample file moved off 28 December, a bank holiday. Backend `npm test` all passed. Staging: `bankHolidays.js` (new), `sduiService.js` (served value byte-identical, checked), `railTimetable.js`, `importRailTimetable.js` (backup `/tmp/bak-20261226c`).

### 2026-12-26 (afternoon and evening): the banner made final, personal cards, mode order, final review

Owner asks: take the five quiet, Apple-like looks as final, with a UX and a product designer reviewing; show "Paddington has National Rail too" and "near you"; keep the station limit at 4; National Rail first, left of Bus, once its "New" tile ends, controlled from the backend; the card beside its own board (just above it in the list, on its page in the carousel), for every train station within 500 m of a saved board; a visible ✕ on the line under the name instead of the hold menu.

- **Five looks built** (`RailBanners.kt`): tucked (default), row, nearby, caption, capsule; `rail.banner.look`, `looks` (a split), `look_later` + `look_later_days`, `fallback`. Two designer rounds; their fixes: "New" stays on the opened card, nearby search no longer cancelled half-way, nearby names on one line, the tucked arrow not beside the close, a row swipe springs back short of the hide point, a fast flick no longer hides from a short swipe, "Don't show again" on the last allowed close, Reduce Motion fades. iOS start-up flake fixed: the cached config is adopted at process start (`warmStartApp`), so 5 of 5 fresh opens showed the banner.
- **Personal cards** (`rail.banner.personal`, default `twin,nearby`; `twin_title`, `twin_body`, `twin_cta` "Add these trains"): pairs from the station list's sixth cell (CONTRACT §3.8). One card per paired board, placed beside it (`railBannerBlock` in `SummaryScreen.kt`); one hide hides all, recorded once. The visit waits for the phone's copy of the list (milliseconds) so it is not settled as "near you" first. Events carry `personal`.
- **Pairing rules** (`RailInterchange.twinIds`, `stationController.railIndexTwins`): own twins, then name (up to 400 m), then nearest within 500 m. Overground-only and unknown stations left out (`hasOwnRailCompany`): Clapham High Street had offered "National Rail" for Overground trains only. 47 stations paired on staging; Liverpool Street and Cannon Street wait for their companies to be learned or imported.
- **Mode order** (`rail.mode.first`, default true, `orderModes`): National Rail first in `/modes` for builds offered it; builds not offered it get the list unchanged. The "New" tile still runs until `rail.banner.until` (`rail.banner.mode` ends it sooner).
- **Caption close:** a small ✕ after the line (24 dp: the bar is 64 dp; screen readers get the Hide action); the hold menu is gone.
- **Final review of this work**, fixed: pairs read each worker's own company memory, so workers sent different lists (different ETags) and a memo went stale; now the shared index only (`RailStationOperators.indexed`), one ETag across workers (checked, 4 requests). Overground-only stations were removed after pairing, losing a stop's next-nearest station; now removed before. In the first 15 s after a start every pair was dropped and phones kept that list a week; now the plain list then, and the app fetches a pair-less list again within the hour. A card's name matched by substring ("Bank" in "Banking"); now whole words. Left as notes: the first board's height budget does not count a card above it in the list (the page scrolls); the caption ✕ is a small target.
- **Checked on the Fold:** carousel cards on their pages (Farringdon, Paddington), list tucked strip above its board (open, tuck, ✕), swipe-to-hide in the carousel without turning the page, caption tap and ✕, capsule ✕, nearby, mode step with the tile off (National Rail first), three cold starts. Not yet: two cards hiding at once, the 4-station limit tap, dark mode, very large text, Reduce Motion, and the iPhone screen (installed; screenshots need the passcode).
- **Tests:** backend every suite (rail 86), app core 820, shared UI 283, Android 161, iPhone compile. Staging backend backups `/tmp/bak-20261226e` to `i`; `.env` backups `/tmp/env.bak-20261226-snooze` (snooze 0 for testing, to undo) and `-capsule` (restored).


### 2026-12-26 (night): learning at once, a refreshable station list

Owner asks: bring the station list up to date and make learning fast instead of relying on use; staging only, production later.

- **`learnRailNow.ts`**: one sweep of every station's live board (unknown first, 2,000 calls an hour by default, at most 3,000), recording companies and destinations as the round does; dry run, `--crs`, `--only-unknown`, `--limit`; `--write` names the key's project. Checked on staging (dry runs: Clapham Junction "LO SN"; Wales and the London termini had no trains on Boxing Day evening). Sweeps scheduled on staging for 27 and 29 December at 10:30. Staging had 533 of 2,605 stations with companies before.
- **`refreshRailStations.ts`**: reads NaPTAN's area 910 XML and updates `stations.json`, keeping the file's layout. Run on 2026-12-26 (owner approved the download): of 24 new stops only 6 are National Rail stations (Bristol Brabazon, Okehampton Interchange, Blyth Bebside, Northumberland Park (Tyne & Wear), Balgray, Butetown); the rest are heritage lines, closed halts, a Metro stop and bus links, many of which National Rail's live service still knows, so additions are named by hand (`--add`) and rejections kept in `notNationalRail.json`. New codes for existing stations (St Pancras Thameslink SPL, Glasgow Low Levels...) would split stations kept together, so they are reported, not taken. Staging: 2,611 stations seeded, the six found by search, Syncer rebuilt with the new code list and deployed (rail polling checked after restart).
- Tests: rail 88 (2 new). OPERATIONS.md "Quick learning sweep" and "Refreshing the station list".
- **Learning on staging only** (owner: the learning is expensive; learn on staging, copy to production by a script run by hand): `RAIL_LEARNING` (unset: on only for `APP_ENV=staging`; off reads only), `copyRailLearning.ts` (copies `railStationOperators` and `railStationReach` whole, dry run by default, guards for the same project, an empty source, the wrong project and production without `--prod`). Cheaper meanwhile: the companies index reads only changed stations between daily whole reads, destination counts written hourly (and on shutdown, ten at a time), the round's place saved every 10 minutes. Tests: rail 90. Staging: backend reloaded with learning on; the copy checked into `test_` collections and removed.
- **Sweep run at once** (owner asked, 26 December 17:19): Boxing Day evening, so the stations with nothing learned (which go first) mostly had no trains; Stopped by the owner after 250 stations (1 with trains, 501 calls); Sunday's and Tuesday's sweeps fill them.
- **Firestore audit of the National Rail work** (owner: find any other overuse, as TfL's data is optimised): per-request reads were the rest (a station's companies and destinations every 10 minutes per worker, one read per station search ranks, cached a day). A server that does not learn now holds both stores like TfL's reference data (`railLearningReplica.ts`, SQLite `rail_learning`, delta by `lastUpdatedTime` on the syncing worker, SQLite reread on the others): no per-request reads, about two reads a restart. The copy writes only new or changed records and marks pruned ones `deleted`. Unchanged and fine: the flags and banner documents (one listener each), app events (the existing daily batched documents), the Syncer (one flags listener, the shared subscription list), TfL's cold-start fallbacks. Tests: rail 91. Checked on staging in read-only mode, then learning restored.
- **Handover written** (owner: document every section in detail for the next agent): `docs/national-rail/HANDOVER.md` is the start-here across the four repos, linked from each repo's rail readme; README status brought up to date; stationly-admin gained `docs/NATIONAL_RAIL.md`.
- **Module docs** (owner: a doc in every folder, what each module does, the rationale and the decisions): READMEs in backend `src/services/nationalRail/` and `src/data/nationalRail/`, Syncer `nationalrail/` (two parts mapped), `live/` and `ldbws/`, app `core/util`, `composeApp/ui`, the Android and iPhone widget folders, plus admin `docs/NATIONAL_RAIL.md`; indexed in `HANDOVER.md`. Corrected on the way: the app doc said next train large was off by default (it is on) and that the iPhone widget lacked quiet-board notes (it has them); the widget doc's heading still said Android only.

### 2026-12-26 (evening): full test on the Fold, two fixes

Owner asked for one more test of every flow on the Fold, then to fix what it found.

- **Passed:** the per-board cards (both shown, open, "Station limit reached" at 4, one ✕ hides both and counts one close, the caption the next visit); mode step with National Rail first; nearby closest first; search rises above the keyboard; Reading with its Elizabeth line roundel and logos; "No direct train from Reading seen yet" while learning is thin, still pickable; settings (preview shrinks, company chips with dots, "GWR only", Done); the status and fares sheets' National Rail parts; carousel and dots; screensaver (through Android's own preview: `cmd dreams` now needs root); widget with platform and "On time", refresh fetches; dark mode; reduced motion (the owner's animations are off); the train sheet; the collapsed card. Reading had no trains on Boxing Day (GWR runs none), checked against the live board.
- **Fixed: very large text squeezed the rail board** (160%: "Maryleb...", "Destinati..."). The lamp size was capped by the screen's width, but a rail row (time, destination, platform, status) needs more dots than a TfL row. `LedBoard` takes the board's own width and a least number of dots across (`LEAST_ACROSS` 180 for rail); below it the lamps get smaller, and the phone's lettering shrinks with them (`LedGrid.shrink`). At usual sizes every phone's board is wider, so nothing changes there (checked on the Fold at 110%). Test: `LedGridFitTest`.
- **Fixed: the status sheet with National Rail had only TfL's link.** Each part now has its own, as on the fares sheet ("See full status on TfL" after TfL's lines, "See full status on National Rail" after the stations; served `explore.rail.sheet.link`).
- **Noted, not fixed:** on rail boards the accessibility tree places rows a line higher than drawn after the header's logo loads (taps are right; TalkBack's highlight would be a line off). TfL boards are right. Likely Compose not refreshing bounds after a layout-only change.
- **Waiting on data or the owner:** "Popular from here" and some stations' logos are thin until the learning sweeps (27 and 29 December); no logos held for CrossCountry, Greater Anglia, Island Line.
- Tests: shared UI 286, Android 161, core 820; iPhone compiles.

### 2026-12-26 (night): rail boards checked less often

Owner: "start with every 2 minutes and keep increasing; trains are not like
TfL; the update can go after a few checks." 20 watched stations at the old
fixed 30 s would have cost about 4,200 calls an hour.

- **Syncer:** `RailCheckSchedule` (2 min, x1.5 while unchanged, up to 10 min,
  30 with no trains, back to 2 on a change). Every check to the live stream;
  to phones only on a change or every 15 min (was every 90 s). Settings in
  `application.properties`. Tests: 4 new, 59 rail tests pass. Deployed to
  staging 21:46 (backup `~/stationly_syncer.jar.bak-20261226b`). First 17
  minutes: 30 calls for 5 stations, against about 190 before.
- **Backend:** unchanged fetch rule (owner: a user's own request may fetch
  when the copy is over 2.5 minutes old). Served keys changed in
  `sduiService.ts` (`board.rail.statusMaxAgeMs` and `widgetStatusMaxAgeMs`
  25 min, new `board.rail.freshMs` 15 min, `board.rail.staleMs` 40 min), **not
  deployed yet**: staging's Firestore daily quota ran out today (62K reads on
  Spark), and a reload re-reads from Firestore. Deploy after it resets; the
  apps carry the same numbers built in until then, except the widget status
  age, which staging still serves as 15 min.
- **Apps:** rail statuses kept 25 min (were 5 home, 15 widget); rail "ago"
  ladder grey 15 min, red 40 (TfL stays 1 and 3), on the Android widget,
  iPhone widget and screensaver (the home board's footer is not coloured).
  Core, shared UI and Android tests pass; iOS compiles. On the Fold and the
  iPhone. Checked on the Fold: Bicester Village widget "01:26 ago" in amber.

### 2026-12-26 (night): July Push Port module removed from the Syncer

Owner: "delete it for now but document it". 36 files (`client/` to `util/`
under `nationalrail/`), its settings (`nationalrail.enabled`, `darwin.*` and the
rest), `spring-kafka` and the unused `Station.crs`. `pom.xml` and
`Station.java` now match `main`. Nothing used them; 279 Syncer tests pass. In
git at commit `1b8b349`; the Syncer's `nationalrail/README.md` says what it was,
why polling came first, when to build the Push Port (about 150 to 200 saved
stations), and what to reuse. Not deployed: staging's running jar never
switched it on, so nothing there changes until the next Syncer deploy.


### 2026-12-26 (night): Syncer review for commit

Whole Syncer branch reviewed (live/, ldbws/, publisher, flag listener,
properties, tests, docs). No bugs found. Cleaned: the unused
`NationalRailLivePoller.sourceName()`; the cycle log now counts rail stations,
not every subscribed station; fixture wording (constructed, not recorded); the
duplicate wireframes removed from the Syncer (they stay in the backend). Checked
safe for production: blank `nationalrail.live.*` in `application-remote.properties`
only override when a secret exists, so rail stays off. 279 Syncer tests pass;
the backend's parity tests pass. Noted, not changed: with many stations due at
once the plan's rotation is approximate (most overdue first would be fairer).

### 2026-12-26 (night): backend review for commit (TfL first)

Read every change to code TfL users run: station search and listing, the
live stream and its ingest, the board cache, sign-in, home config, the About
page, modes, lines and wording. Rail additions are behind `RailSwitch`, the
version floor or `isRailId`, and no rail text reaches a TfL-only account.
- **Fixed, search order:** the branch's punctuation-blind search ranked
  "Cutty Sark (for Maritime Greenwich) DLR Station" above Greenwich DLR
  Station for "Greenwich DLR Station" (both tier 0, then A to Z).
  `matchTier` now has four tiers: name starts with the query, a later word
  does, inside a word or the code, other. Checked against `main` on all
  20,208 TfL stations (about 5,000 queries): no station lost bar the 50-result
  cap on broad queries ("King's"), and the named station first for every
  query compared ("kings cross" on `main` led with Bank and Barkingside).
- **Optimised:** `home-config` sends the ~220 rail keys (11.6 KB of 36 KB) only
  to rail-aware builds (`withoutRailStrings`); test checks TfL's wording is
  identical for every build.
- **Production deploy:** `deploy-prod.yml` passes `NATIONALRAIL_LIVE_API_KEY`
  and both `NATIONALRAIL_MIN_VERSION_*`; absent, nothing changes.
- **Unused code:** none added on this branch (the unused names found were
  already unused on `main`; left alone).
- **Copy changes TfL users see (intended):** "Elizabeth line" as TfL writes it;
  no dashes in the home and limit messages; "Setting up your board".
- Tests: all pass except two that reach staging Firestore, whose daily quota is
  spent (`RESOURCE_EXHAUSTED`): Apple IAP and a receipt resend. Re-run after
  the 08:00 reset.

### 2026-12-27: plate pictures for the two-line logos (staging)

- **Owner:** "why no icons for CrossCountry and Northern; make sure all train companies' icons load well".
- Two-line logos read as a smudge on the 22 dp company plates, so they showed as names. Each now has a plate picture cut from its own logo (`public/icons/operators/*-plate.png`, `plateLogo` in `railOperators.data.ts`, `plateLogoUrl` served, list version 6): Northern's one-line wordmark (without "GBR" and its grey box; also its amber board lettering now), and the symbol beside the name for TransPennine, Avanti, West Midlands, South Western, Transport for Wales, Caledonian Sleeper and Heathrow Express. Island Line uses SWR's arrow.
- Still names: Grand Central (its logo file is too small for a clean roundel), CrossCountry and Greater Anglia (not on Wikimedia; their own sites answer 403 to automated requests, so the files need to be supplied by hand).


### 2026-12-30 and 31: companies and destinations from Network Rail's timetable; learning removed

- **Owner:** "on a clean slate it's better to do it from this data rather than
  learning", then "keep cleaning out all the learning codes ... those are not
  needed after that".
- **Why:** four weeks of Network Rail's full timetable (NWR Schedule, CIF
  JSON) hold 97.4% of the 70,344 station-to-station links learning had found
  and 23,000 more, and companies for 40 stations learning never placed
  (Harrow-on-the-Hill). Learning's extra links were its mistakes: sleeper
  boards listing every portion's stops (Aviemore "to" Aberdeen), joining
  portions (Aberystwyth "to" Barmouth), football specials (Bordesley). It cost
  over 20,000 Firestore writes a day on staging and thousands of National
  Rail calls on the key production shares.
- **Added:** `railSchedule.ts` (reads the extract: window, plan in force,
  calls, divides and joins, platform codes of their own),
  `buildRailTimetable.ts` (one data file, refusals), `applyRailTimetable.ts`
  (changes only, baseline from the backend's memory via
  `GET /internal/rail-data`, batches by size, a before-copy, `--prod`),
  trust until `tt.until` in `railStationReach.ts`.
- **Removed:** learning from boards in both stores (listeners, looks either
  side of now, slots, counts, waiting writes, the companies index and its
  snapshot), `railLearnRound.ts` and the `nationalRail.learn` flag,
  `railFailure.ts`, `learnRailNow.ts`, `copyRailLearning.ts`, the Darwin
  two-day importer (`importRailTimetable.ts` and the Darwin reader in
  `railTimetable.ts`, which keeps the shared counting), `RAIL_LEARNING`,
  `RAIL_OPERATORS_PROBES_PER_HOUR`, `RAIL_REACH_CONFIDENT_SHARE`,
  `RAIL_REACH_FETCHES_PER_HOUR` (the reach route no longer fetches a board),
  `RailBoardService.operatorsAround`, `PredictionCache.onStored`.
  `railLearningReplica.ts` is now `railDataReplica.ts`, always on; its SQLite
  table keeps the name `rail_learning` so copies and checkpoints carry over.
- **Unchanged for the apps:** the operators and reach routes keep their
  shapes; `coverage` is 1 while the timetable stands, else 0.
- **Staging:** learning off and the January sweeps stopped (30 Dec); applied
  in two runs, the second at 08:15 on 31 Dec after the day's writes ran out;
  a dry run then found nothing to change. Checked on the staging API: King's
  Cross six companies and 112 destinations, Paddington, Harrow-on-the-Hill,
  Aviemore, Edinburgh, Deighton (closed, none).
- Tests: `railSchedule.test.ts` (10), `railTimetable.test.ts` rewritten on
  journeys (14), `nationalRail.test.ts` 83 (learning tests removed, read
  tests rewritten); full `npm test` passes.

### 2026-12-31: stations only TfL's own trains call at, hidden (staging, PR #215)

- **Why (owner):** Overground and Elizabeth line are their own modes, so a
  National Rail board at a station only their trains call at repeats a TfL
  board with worse times. The redirect card the app already has opens at the
  top of the station list, out of sight when scrolled, and the app in review
  cannot change, so hide them for now and show them with the card later.
- **Rule:** `NationalRailSelection.onlyTflModes`: every company in the
  timetable is `XR` or `LO`, and the station's own TfL twins have each mode.
  From memory; no Firestore; follows each timetable load.
- **Counted on the 2026-12-22 timetable:** 85 stations, every one with its
  TfL twin in the same mode on staging. Overground only (67), for example
  Hackney Central, Walthamstow Central, Chingford, Enfield Town, Watford High
  Street, Canada Water, Shoreditch High Street, Clapham High Street.
  Elizabeth line only (17): Acton Main Line, Bond Street, Brentwood, Canary
  Wharf, Chadwell Heath, Custom House, Forest Gate, Gidea Park, Goodmayes,
  Hanwell, Harold Wood, Heathrow Terminal 4, Ilford, Manor Park, Maryland,
  Tottenham Court Road, Woolwich. Both (1): Whitechapel. Another 65 have
  either line plus another company (Stratford, Liverpool Street, Clapham
  Junction, Paddington) and stay.
- **Where:** left out of rail station search and nearby (`search`, not with
  `from`), and of `/stations/rail-index` (`railIndexTwins` memo, the same
  companies and settle rule as the pairs). Kept as destinations. `tflOnly`
  not sent (it was briefly, and the card showed out of sight on the Pixel).
- **Staging check:** rail search for Hackney Central, Bond Street and
  Whitechapel finds nothing; Stratford, Clapham Junction, Paddington and
  Liverpool Street as before; nearby around Hackney without Hackney Central;
  station list 2,611 to 2,526, pairs 107 unchanged; Walthamstow Central still
  a destination from Liverpool Street; Overground search and the Hackney
  Central and King's Cross TfL boards normal. Backup of the three files on
  the server: `/tmp/bak-20261231-tflonly`.
- **Cost of the choice:** a search for "Bond Street" under National Rail
  finds nothing, with no hint to look under Elizabeth line, until the card is
  back. Whitechapel needs two TfL boards instead of one rail board with both.
- **Code review fix:** nearby left them out after its limit of 50, so around
  Hackney (29 of the 50 nearest are Overground only) the list fell to 21; now
  they are left out first and the list stays at 50. Docs that still said
  nearby shows 20 corrected to 50 (the code's default since 2026-12-21).
- **Tube trains too (later 2026-12-31, after Gunnersbury showed on
  production):** District and Bakerloo trains on Network Rail track are in the
  timetable as company `LT`, which the rule took for a train company, so 10
  stations whose trains are all Overground and Tube stayed listed: Gunnersbury,
  Kew Gardens, Queens Park, Kensal Green, Willesden Junction, Harlesden,
  Stonebridge Park, North Wembley, South Kenton, Kenton. `LT` is now TfL's
  (mode `tube`, also in `hasOwnRailCompany`, so no "National Rail at" pairing
  for them either). The Tube is not on the station's TfL twin (the `910G`
  rail stop) but on a separate stop with the same `icsCode`, so the rule looks
  there (`twinGroupModes`, remembered per TfL stops build).
  `DataCacheService.stationsInGroup` was tried first and did nothing: it goes
  by each stop's own id first. `tflOnlyOf` never sends `tube` (the app's card
  names the two rail lines only). Staging: station list 2,526 to 2,516, exactly
  those 10, no other row changed; Richmond, Wimbledon, Harrow & Wealdstone,
  Wembley Central, Upminster, Stratford and Paddington unchanged; Tube and
  Overground search and the TfL Gunnersbury board normal. Tests: "twin
  pairing…" (Gunnersbury, Richmond) and "TfL only: Tube trains on Network Rail
  track…" (both fail on the old code). Backup of the two files on the server:
  `/tmp/tubeonly-bak`.
- **Tests:** `nationalRail.test.ts` "TfL only: …" (rule, both lines, unknown
  companies, no twin, search, nearby and its limit, destinations, the station list),
  "rail index endpoint: stations only TfL trains call at are left out" (the
  controller with TfL stops and companies held; fails with the filter off),
  and the search option shape test; full `npm test` passes.
- **PR #215 review:** text search also left them out after its limit of 50,
  so broad London searches ("park", "road", "hill" from Hackney) lost rail
  stations past rank 50; now left out first, as nearby. Each station's
  companies are read once per station list rebuild.
- **Second review:** callers traced in every repo. Only the app's National
  Rail picker and banner use these answers: the admin health probe searches
  TfL, and neither the Syncer nor the website reads them. A station picked
  before (the app's three recent stations, kept on the phone) can still be
  tapped from recents; only staging testers have rail recents.

### 2027-01-01: National Rail boards show National Rail trains only (staging)

- **Decision (owner):** "for national rails we are blocking users in the
  selection flow to only select national rail lines and not tfl overlapping
  lines so then should we also block when fetching departures". Yes: rail
  boards leave out TfL's own trains, `LO` (Overground), `XR` (Elizabeth line)
  and `LT` (Tube on Network Rail track), and buses replacing them, in the
  backend and the Syncer alike. Full write-up: `OPERATIONS.md`, "TfL trains on
  rail boards"; contract: `CONTRACT.md` §4.1.
- **Audit first (the owner's worry: "the station code might be shared, user A
  wants TfL Elizabeth and user B wants National Rail"):** staging, 31 December
  exports. All 2,651 rail ids start `9100`; none of 20,362 TfL station records
  has an id, NaPTAN id, station NaPTAN or hub code starting `9100`; no rail id
  or CRS equals a TfL id. TfL ids are `490…`/`4900…` (bus), `940G` (Tube, DLR),
  `910G` (Overground, Elizabeth line). Backend, Syncer and app all test for
  `9100`; push topics are `Station_<id>`. Ten TfL ids serve more than one TfL
  mode (`910GSTFD`, `910GLIVST`...): TfL's own sharing, split by line as
  always, untouched. The overlap is the platform, not the id: 56 rail
  stations list TfL trains next to another company's, 95 list only TfL's.
- **Code:**
  - one list of codes per repo: backend `tflRunTrains.ts`, Syncer
    `TflRunTrains.java`;
  - boards: both transforms drop the services; `lineHint` is no longer set
    (kept in the types: apps read it, as absent); golden file `pad.expected.json`
    lost its Elizabeth line train and nothing else, copied to the Syncer;
  - fetching: busy and quiet still judged on every row; a full board with a
    TfL train takes the busy path (plain board plus stop lookups), so a shared
    station keeps two hours of its own trains; stop lookups skip TfL trains
    (backend `bare()`, Syncer `RailStops.nextToAsk`);
  - destinations: `railTimetable.ts` adds a TfL journey's company but no
    destination; a divide or join with a TfL train counts as matched (the
    build's 90% check) and adds nothing;
  - company lists sent to the app (`/stations/operators`, search rows,
    suggestions) leave TfL's own out; the stored record keeps them for the
    TfL-only rule; `hasOwnRailCompany` now uses the shared list;
  - destination search (`from=`) leaves out TfL-only stations too (they were
    kept because a rail board elsewhere showed their trains; none does now).
- **Tests:** backend `nationalRail.test.ts`: "transform: TfL's own trains, and
  buses replacing them, are left off…", "rail board: a full board shared with
  TfL gets the longer list, and no stops are asked for TfL trains" (one
  lookup, at offset 110 for GWR's 09:20, none at 105 for the Elizabeth line's
  09:15; a board without TfL trains is still one call), the operators route
  (Paddington `GW`, `HX`), updated: Elizabeth line transform, companies
  passed through, destinations in the two TfL-only tests and the
  fifty-"Park" limit test. `railTimetable.test.ts`: "TfL's own trains: their
  company is kept, their destinations are not", the codes test; the join
  sample's placeholder company `LO` became `LE`, and `railSchedule.test.ts`'s
  platform sample `XR` became `HX` (both tested something else). Syncer:
  `leavesOffTflsOwnTrainsAndTheBusesReplacingThem`,
  `tflsOwnCodesAreTheOvergroundTheElizabethLineAndTheTube`,
  `aFullBoardSharedWithTflGetsTheLongerListAndItsOwnTrainsStops` (fails on the
  old code: one call), `noStopsAreLookedUpForTflsOwnTrains`,
  `aBoardWithoutTflTrainsCostsWhatItDid`. Full suites: backend `npm test`
  passes, Syncer 291 tests pass.
- **Staging (1 January, 19:35 to 19:50):** backend dist files (backup
  `/tmp/bak-20270101-notfl`), Syncer jar (backup in the same folder),
  timetable rebuilt and loaded: 151 destination records written, all
  removals (Paddington 140 to 115, Clapham Junction 336 to 303), no company
  list changed. Rail boards at Abbey Wood, Ealing Broadway, Clapham Junction,
  Farringdon, Stratford, Liverpool Street, Richmond, Wimbledon, Harrow &
  Wealdstone, Paddington, Elephant & Castle, Shenfield, Watford Junction and
  King's Cross: no `LO`, `XR` or `LT` row, no hint. Abbey Wood 16 rows (SE 8,
  TL 8) to 21:37. Paddington showed Heathrow Express only and Ealing Broadway
  nothing: National Rail itself listed no GWR trains there (engineering work
  out of Paddington, notice on both boards). TfL boards at Stratford,
  Liverpool Street, Abbey Wood, Ealing Broadway, Clapham Junction, Richmond,
  King's Cross, Paddington (Tube) and Stratford DLR full as before. Company
  lists, search rows, destination search, suggestions and the website's
  `/web/rail/` boards checked. Syncer cycles with 0 failures; no backend
  errors.
- **Production (owner):** backend, then Syncer, then `ops/rail-timetable.sh
  prod` (the same data file, 151 writes). No app change.

### 2027-01-01: review of the National Rail trains only change (PR #219, Syncer #98)

- **Quiet boards shared with TfL** (P3, fixed): a board with fewer than ten
  rows fills up from the two hours after; the room was counted with TfL's
  trains and TfL's later trains could take it (Ealing Broadway late in the
  evening: six Elizabeth line and two GWR trains left room for two, and two
  Elizabeth line trains took it). Backend `addLater` and Syncer `withLater`
  now count only the board's own trains and skip TfL's. Tests: backend "rail
  board: a quiet board shared with TfL fills up with its own trains…", Syncer
  `aQuietBoardSharedWithTflFillsUpWithItsOwnTrainsNotTfls` (both fail on the
  old code).
- **Longer list failing on a shared board** (P3, pinned): it takes the busy
  board's path, so it is skipped, then published said to be short
  (`trimmed`). Tests: backend "…whose longer list fails says it is short",
  Syncer `aFullBoardSharedWithTflWhoseFullListFailsIsNotPublishedShort`.
- **"Two hours of its own trains"** (P2, wording fixed): the plain board is
  40 rows, TfL's among them, so at a big shared station at the peak it
  covers less than two hours, as every busy board. Comments and CONTRACT §4.1,
  OPERATIONS corrected. Raising it (LDBWS allows 150) is left to the owner:
  the backend looks up stops for every ten rows without them, so more rows
  cost calls.
- **Suggestions before the timetable load** (fixed): `top` in
  `/stations/reach` now leaves out stations only TfL trains call at, as
  destination search does, so the order of the production steps no longer
  matters for what the app offers. `to` still lists them until
  `ops/rail-timetable.sh prod`; search already leaves them out. Test:
  "suggestions: a station only TfL's own trains call at is not suggested".
- **The Tube counted twice in ranking** (P3, pre-existing, fixed): `LT` among
  the companies and the Tube roundel both counted in `junctionSize`
  (Richmond, Harrow & Wealdstone). `LT` is dropped where the roundel counts.
  Test in "suggestions: junction size…".
- **Counts in the docs** (rechecked on the 2026-12-22 timetable): 56 stations
  have TfL trains and another company's: 35 Overground, 23 Elizabeth line,
  5 Tube (Richmond, Harrow & Wealdstone, Wembley Central, Elephant & Castle,
  Upminster; not Wimbledon, where National Rail lists only South Western and
  Thameslink); 55 have the Overground or the Elizabeth line plus another
  company (the older "65" was out of date); 95 stations only TfL trains call
  at, every one with its TfL twin (the 10 with the Tube at the twin's TfL
  station); station list 2,516.
