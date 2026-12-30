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
   Station setup offers every company and destination a station has, learned
   over weeks or read from the timetable, so setting up at midnight or on
   Christmas Day still works.
4. **Pure where possible.** Transforms, rules and pairing take data in and
   give data out (no clock, no I/O), so the tests drive them with fixtures.
5. **Firestore is never on a request path in production.** Reference data is
   held like TfL's (Firestore master, SQLite and memory copies,
   `docs/DATA_CACHE_ARCHITECTURE.md`).
6. **Behind flags.** `nationalRail.enabled` (master), `.mode`, `.banner`,
   `.learn`, `.web`, `.walkTime`, plus the version floor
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

### `railBoardService.ts`: boards for the API
- **What:** `/stations/predictions/9100…` and the stream's warm-up. Tiers:
  PredictionCache (filled by the Syncer), else one LDBWS call through
  `getOrFetch` (a crowd costs one call), else 503.
- **Why the longer age (150 s):** the Syncer resends an unchanged board every
  4 cycles, and the board carries its own `lut` so the app labels it honestly.
- **429s:** a refusal naming the gateway's spike arrest is retried once after
  2 to 3 s (it refuses every consumer at once at busy moments, staging
  2026-12-23). Any other 429 is not retried. Syncer twin:
  `LdbwsRestSource.BUSY_RETRY_MS`.
- Also `operatorsAround`: two plain boards (two hours back, two to four ahead)
  at most once a day per station, to widen the companies list.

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

### `railStationOperators.ts`: companies at each station
- **What:** every company ever seen at a station (`KEEP_DAYS`: kept for good
  since 2026-12-30, was 35 days; docs/national-rail/OPERATIONS.md "Kept for
  good"), so settings can offer all of them, not only those running now.
  Kings Cross on Christmas Eve evening showed Great Northern alone, but LNER,
  Hull Trains, Grand Central and Lumo all run there.
- **How it learns:** every board held adds its companies to its station and to
  every station its trains call at. Firestore
  `railStationOperators/{id}` as `ops.{code}: lastSeenMs`.
- **Cost decisions:** writes batched, at most one per company per station per 3
  days per worker; the shared index read whole once a day and by changes
  every 3 hours; per-station reads cached 10 minutes. On staging the index is
  also kept in SQLite (`rail_learning` row `_operatorsIndex`,
  `RailLearningReplica.indexSnapshot`), so a restart reads only the stations
  changed since it (2026-12-27: each deploy was about 2,350 reads per worker;
  now about one per changed station). The log says which:
  `index holds N stations (read whole | kept copy, M changed)`.
- **Staging only:** `learning` is false in production; it then reads from the
  replica (below).
- `indexed(id)` reads only the shared index, so every worker gives the same
  pairing answer (a per-worker answer gave different ETags per request, fixed
  2026-12-26).

### `railStationReach.ts`: where a station's trains go
- **What:** destinations from each station, a count per destination (for
  "Popular from here"), and which two-hour slots of the week have been seen.
- **How it learns:** each train on a board teaches every stop after it, from
  every stop before, so one watched board teaches a whole line.
- **`confident`:** "no direct trains" is trusted only once most two-hour
  slots of every day (04:00 to midnight) have been seen in the last 35 days
  (`CONFIDENT_DAYS`; the slots are kept for good, only the trust lapses), or a
  full week of timetable has been read in the last 35 days
  (`TIMETABLE_TRUST_DAYS`). Until then the app hints and never
  blocks.
- **Cost decisions:** a station that learned a new destination or slot is
  saved within the hour; one with only counts to add waits for the daily write
  (`COUNTS_EVERY_MS`, 2026-12-27: one train adds to every station on its route,
  so the hourly write was 2,000 to 4,500 Firestore writes an hour on staging,
  past the free plan's 20,000 a day). On shutdown what is waiting, the write times
  and the pairs and slots already written are kept in SQLite (`rail_learning` row
  `_reachWaiting`, one local write: PM2 allows about 1.5 s, too little for
  hundreds of Firestore writes) and picked up on the next start, then deleted so
  nothing is added twice. So a restart loses no counts, does not put the daily
  write off, and does not rewrite every station it sees (2026-12-27). Logs:
  `RAIL_REACH: kept N station(s) waiting and M known` / `picked up ...`.
  Each save logs `RAIL_REACH: wrote N station(s) ...`. Reads cached 10 minutes.
- Firestore `railStationReach/{id}`: `to`, `n`, `slots`, `tt`, `updatedAt`.

### `railLearnRound.ts`: the background learning round
- **What:** on one worker, looks at every station in turn, one board each,
  within `RAIL_LEARN_CALLS_PER_HOUR` (600). Behind `nationalRail.learn`.
- **Why:** a station nobody watches would never be learned.
- **Decisions:** stations in id order from a saved place (a restart carries
  on); a station with a live board held is skipped; a round takes about 9
  hours so each station is seen at a different time each day; a refused key,
  a quota refusal or five server errors in a row pause it, one station's
  server error skips it (`railFailure.ts`); the cursor is saved every 10 minutes.
  The board is read for learning only, never stored or pushed.

### `railFailure.ts`: skip or stop after a failed look
- **What:** `afterFailure()`, shared by the sweep (`scripts/learnRailNow.ts`)
  and the background round, so both treat failures alike.
- **Decisions:** one station's 5xx skips that station (GLT gets a 500 every
  time; it stopped both December sweeps and kept the round asking it every 15
  minutes, PR #211 review); five in a row, a refused key (401, 403) or a quota
  429 stop; the gateway's spike arrest only skips.

### `railLearningReplica.ts`: production's copy of the learning
- **What:** on a server with learning off, both stores are held like TfL's
  data: the main worker syncs only records changed since its checkpoint
  (`lastUpdatedTime`) into SQLite `rail_learning` and memory and listens for
  more; other workers reread SQLite every 10 minutes; the stores read from
  memory and write nowhere.
- **Why (2026-12-26):** each station's companies, destinations and search size
  had been one Firestore read per station per worker every 10 minutes or every
  day. Now a restart costs about two reads and a request none.
- **Decision:** not installed on staging (learning on), where its own writes
  would only echo back. The copy script stamps `lastUpdatedTime`; without it
  production never sees a copy.

### `railTimetable.ts`: reading Darwin's timetable
- **What:** streams Darwin's daily timetable file to find, per station, the
  companies that call and the stations reached directly, by kind of day.
- **Decisions:** passenger trains only (no buses, replacement buses, ships or
  charters, nor cancelled services); a call counts only with a public time;
  trains that divide or join count through to each portion; the file covers
  several dates with partial edges, so each date is classed as a whole day, a
  part day or too thin, using `WHOLE_DAY_SHARE` and `USUAL_SHARE`. Writes the
  same maps learning fills, so the two add up. Run by
  `src/scripts/importRailTimetable.ts`; needs the Darwin files (owner).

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
| `../nationalRailSelection.ts` | Search, nearby, resolve, line and direction for `mode=national-rail`, as pure functions; no Firestore; airport and ferry marks by station code; "Also here" TfL modes (never bus). |
| `../railStationService.ts` | In-memory station index (filled by DataCacheService); nearby 30 miles, 20 at most (owner, 2026-12-21); the compact `rail-index` rows. |
| `../railStationBuilder.ts` | Builds station docs from `stations.json`: one doc per CRS code, other NaPTAN entries as `memberIds` (Clapham Junction has five). |
| `../railBannerService.ts` | The banner's served values: defaults, env overrides, the live Firestore document from the admin page, validation (every edit needs a reason). Shown to everyone on every visit until April 2027 (owner, 2026-12-21), not a one-time card. |
| `../../models/railStation.ts` | The station doc. Deliberately not a TfL `Station`. |
| `../../controllers/railOperatorsController.ts`, `webRailController.ts` | Public, read-only endpoints. |
| `../dataCacheService.ts`, `../localDbService.ts` | Replicate `railStations` and, with learning off, the two learning stores. |

## Scripts (`src/scripts/`)

| Script | What | Notes |
|---|---|---|
| `seedRailStations.ts` | Writes `railStations` | Trial run by default; `--prod` needed for production; July docs soft-deleted (a hard delete is invisible to replication) |
| `refreshRailStations.ts` | Compares the list with NaPTAN | Additions by `--add` only; codes reported, never taken |
| `makeRailCrsIndex.ts` | The Syncer's code list | Same builder as the seed; a test fails if the Syncer's copy drifts |
| `learnRailNow.ts` | One-off learning sweep | Staging; unknown stations first |
| `copyRailLearning.ts` | Staging learning to production | Owner runs it; only changed records |
| `importRailTimetable.ts` | Timetable into the learning stores | Needs Darwin files |
| `exportWebRailStations.ts` | Website station facts | Writes into StationlyUI `web/` |
| `railSwitch.ts`, `flagUsers.ts` | Flags from a terminal | `--project` must match the key's project |
| `deriveNationalRailCorridors.ts`, `seedNationalRailMode.ts` | The July 2026 attempt (corridors as lines) | Superseded; kept for the research. The corridor method fragmented in London. The July station seeder (`seedNationalRailStations.ts`) is removed: it wrote TfL-shaped docs to whatever project its key named, with no project check (PR #208 review). `seedRailStations.ts --cleanup-july` removes what it wrote. |

## Tests

`src/tests/nationalRail.test.ts` (91 tests), `railSwitch.test.ts`,
`railTimetable.test.ts`, `webRail.test.ts`, `featureFlags.test.ts`. Run all
with `npm test`.
