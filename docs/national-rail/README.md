# National Rail in Stationly

Live National Rail departure boards beside the TfL ones: in the Android app
(home board, train view, widget, screensaver), on the website
(`/trains/<station>/`), and behind one master switch. Built from 2026-12-12;
merged and deployed to production with every rail flag off, so production
users see nothing yet. Station companies and destinations come from Network
Rail's full timetable (PR #214).

**Twice a year (May and December): load the new timetable.** A reminder
email tells support when; the steps are one command per environment,
`ops/rail-timetable.sh staging` then `prod` (`OPERATIONS.md`, "Station
companies and destinations").

## Where to read

| Doc | What |
|---|---|
| `HANDOVER.md` | **Start here**: every part, its files, state, settings, costs and traps (2026-12-26) |
| `PROJECT_PLAN.md` | The tracker: every phase, task, exit check, result, finding and the dated log |
| `CONTRACT.md` | The exact shapes: ids, endpoints, the payload, the filter rule, flags |
| `OPERATIONS.md` | The switches, turning it off and on, what users see, going live, quota, what to watch, loading the timetable and its reminder |
| `../NATIONAL_RAIL_V2_PLAN.md` | Why, and the plan of record (2026-12-11) |
| `../FEATURE_FLAGS.md` | The flag system and the three rail flags |
| `../WEB_STATUS_API.md` | `GET /api/v1/web/rail/:crs`, the website's feed |
| StationlyUI `docs/NATIONAL_RAIL.md` | The app: every surface, the rules, the files, the tests |
| StationlyUI `docs/WEB_RAIL_STATIONS.md` | The website pages: build, data, deploy |
| StationlyUI `android/.../widget/CLAUDE.md` | The widget's rail rules |
| StationlySyncer `docs/national-rail/README.md` | Pointer, plus the Syncer's rail files |

## Status (2026-12-31)

| Part | State |
|---|---|
| Station list (2,611 stations, NaPTAN refresh 2026-12-26) | Done, on staging |
| Selection (search, nearby 30 miles, companies, destinations) | Done, on staging |
| Stations only Elizabeth line / Overground trains call at (85) | Hidden from rail search, nearby and the banner on staging (uncommitted, 2026-12-31); shown again with a redirect card in the next app release (`CONTRACT.md` §3.2a) |
| Live boards (Syncer, LDBWS) | Done, on staging with the live key |
| Companies and destinations from the timetable (PR #214; learning removed) | Loaded on staging (until 15 May 2027); production loads with `ops/rail-timetable.sh prod` |
| Timetable reminder email (production only) | Built; starts after production's first load |
| App: board, train view, widget, screensaver, settings, banner | Done on Android and iOS staging builds |
| Website pages, admin pages | Done; admin not deployed |
| Production | Owner steps in `OPERATIONS.md` |

## How it fits together

```
National Rail (Darwin, LDBWS on the Rail Data Marketplace)
        │  every 2 min, backing off to 10 (30 when quiet), only stations someone has saved
        ▼
Syncer  NationalRailLivePoller ─ LdbwsRestSource ─ NationalRailBoardTransform
        │  change detection, phones refreshed at least every 15 min, RailSwitch (the master switch)
        ├─► FCM topic Station_9100…   trimmed under 3,800 bytes, "trimmed": true
        │        └─► Android: SyncPredictionsUseCase.syncRail → SQLite → home, widget, screensaver
        └─► backend POST /internal/station-updates  (dropped while switched off)
                 └─► PredictionCache ─► WebSocket (iOS), REST, website
Backend REST for a cold station: RailBoardService (cache 150 s, then LDBWS direct)
```

- A rail station is one board with one direction (`national-rail`, `all`),
  ids `9100…` (CONTRACT §1). It never reaches TfL code: every TfL path is
  dispatched by mode in front of it.
- The rail station index (2,605 stations) is Firestore `railStations`,
  replicated to SQLite `rail_stations` and memory (the three-layer cache).
- The app keeps the stops it already has when a lighter copy of a board
  arrives (a push has no stops), and a push refreshes only the head of the
  board it holds.

## Where the code is

**Backend** (`src/`): `services/nationalRail/` (`railBoardService.ts`,
`nationalRailTransform.ts`, `railStream.ts`, `railSwitch.ts`,
`railOperators.data.ts`, `webRailService.ts`, `webRailStations.ts`),
`services/railStationService.ts`, `services/railStationBuilder.ts`,
`services/nationalRailSelection.ts`, `services/nationalRailGate.ts`,
`models/railStation.ts`, `controllers/webRailController.ts`,
`controllers/railOperatorsController.ts`, the rail branches in
`stationController.ts` and `lineController.ts`, `routes/internalRoutes.ts`
(ingest), `services/stationStreamHub.ts` and `streamPrefetch.ts` (stream).
Scripts: `seedRailStations.ts`, `seedNationalRailMode.ts`,
`makeRailCrsIndex.ts`, `exportWebRailStations.ts`,
`deriveNationalRailCorridors.ts`, `railSwitch.ts`. Tests:
`tests/nationalRail.test.ts`, `webRail.test.ts`, `railSwitch.test.ts`.

**Syncer** (`src/main/java/com/stationly/backend/nationalrail/`): `live/`
(`NationalRailLivePoller`, `LdbwsRestSource`, `FixtureRailSource`,
`RailStops`, `RailPollPlan`, `RailFanOut`, `RailFcmTrim`, `RailSwitch`,
`RailCrsIndex`), `ldbws/` (`NationalRailBoardTransform`, `LdbwsBoard`,
`RailStationPayload`, `RailPredictionItem`), and `sync/FirestoreDatabaseSyncer`
(follows `app_config/feature_flags`). Tests: `NationalRailLiveTest` and the
transform tests.

**App and website**: StationlyUI `docs/NATIONAL_RAIL.md`.

## Rules that hold everywhere

- TfL is never touched by rail code or switches.
- Fails closed: every flag is off unless set; the app treats a flag it has not
  heard as off.
- Nothing is invented: times are Darwin's, the train view shows what Darwin
  sends, a board says "no trains" only for as far ahead as it was read
  (`coversUntil`).
- The NRE credit ("Powered by National Rail Enquiries") is shown wherever their
  data is.
- Copy: plain words, no en or em dashes, widget lines within 30 characters.
