# Bus routes with no direction to pick

2026-12-04. Branches `dev_bus_directions` (backend and Syncer) and `dev_android_2_0_fixes` (app).

## What users saw

You pick a bus stop and a route, and the direction step shows either nothing, or a card that says only "Towards" with no stops under it.

## How big it was

We checked staging on 2026-12-04: 60 bus stops in 10 parts of London, 443 stop-and-route pairs. 45 were broken, about 1 in 10.

| Cause | Count | Example |
|---|---|---|
| A. The saved route's destination is older than its stop list | 20 | Route 7 was saved as ending at Oxford Circus, but its stops end at Marble Arch. The card showed a bare "Towards". |
| B. The stop the route leaves from was missing | 13 | Route 111 at Cromwell Road Bus Station: we only had stand A2, where it finishes, not stand A7, where it leaves for Heathrow. |
| C. The stop still listed routes that no longer call there | 12 | County Hall still had the 68 and N68; St Thomas' Hospital still had the 3 and C10. TfL had removed the Cleveland Terrace stop. |

Every case was our saved data being out of date. TfL itself was correct.

## Why it went out of date

- **Bus routes were never rebuilt.** A route document is built the first time someone asks for it. The read order (memory, then SQLite, then Firestore, then TfL) only reaches TfL when there is no saved copy at all, so an old copy was served for ever.
  - The inline enrich in `getLineRoute` refreshed the stop lists and bumped `lastUpdatedTime`, but kept the old destinations. That is how route 7 looked fresh and wasn't.
- **The Syncer stop sync only ever added.**
  - Each run started from the saved stop and added lines and directions to it. Nothing was ever removed.
  - It ran on the first Monday of the month.
- **Bus-station stands were skipped.**
  - The sync kept only TfL stop type `NaptanPublicBusCoachTram`.
  - Stands inside bus stations are `NaptanCoachBay`, so they were dropped.

## The fix

### Backend (`stationly-backend`)

- **`services/routeRefreshService.ts` (new).** Keeps saved bus routes in step with TfL.
  - `fullRefreshMs` marks a full rebuild (directions and stop lists). `lastUpdatedTime` alone does not count.
  - **The sweep** runs on the leader worker only: 5 minutes after boot, then every 6 hours.
    - It rebuilds every bus route that has never been fully rebuilt, or was last rebuilt more than 7 days ago.
    - It does one route at a time, with a 1.5s pause between them.
    - The first sweep after deploy rebuilds every bus route, about 700. That takes around 25 minutes and makes one Firestore write per route.
  - **On use:** opening a stale bus route rebuilds it in the background.
  - **Urgent:** if the saved copy would show no direction at the stop and it is more than 1 day old, it is rebuilt straight away. The request waits at most 8 seconds.
  - **Write only on change:** a rebuild that matches the saved copy (`routeContent`: timestamps and Firestore encoding ignored) is not written to Firestore. It is only marked checked, in memory and the shared SQLite. Other workers learn it the next time they use the route (TfL calls only, no writes).
  - **Limits:** at most one rebuild per route per hour per process. A half-built route (TfL failed on one direction) is thrown away and the old copy kept. A rebuild overwrites the whole document, so old fields cannot survive.
  - `fetchSequences` and `buildRouteFromTfl` moved here from `lineController.ts`, so the controller and the sweep build routes the same way.
- **`GET /lines/{line}/route` (`LineController.directionsFor`, now a pure function).**
  - If the saved destinations don't match where the stop lists end (cause A), the destinations are named from where the stop lists end. This only applies when the old filter would have left nothing.
  - Only bus routes are rebuilt (above). Rail routes are not touched: they were checked stop by stop in `DIRECTION_NAMES.md`.
- **`GET /lines/mode/bus?station=` only offers routes you can board at the stop.**
  - A route is boardable when one of the stop's poles is on its stop list with at least one stop after it.
  - This is judged only on routes rebuilt within the last 7 days. Older ones stay listed (no worse than before) until the sweep reaches them.
  - A bus stop we know with nothing to board (all routes filtered out, or none left after the Syncer removed them) returns an empty list. Before, it fell through to every bus route in London. Rail still falls through: some rail stations lack per-mode line data and rely on it.
  - Bus only. Elizabeth line stop lists use different ids from the station records.
- **SDUI text** in the selection layout. Older apps look text up by id, so they ignore both (checked back to the June Android v1):
  - `dir_none_label`: wording for an empty direction step.
  - `screen_line_empty`: wording for an empty route list.

### Syncer (`StationlySyncer`)

- **`TflUtils.isExpectedStopType`:** bus also accepts `NaptanCoachBay`. Live arrivals at A7 confirmed they work.
- **`StationService` full mode sync:**
  - For a line that TfL answered in full (stop list and both sequences), each stop's directions for that line are rebuilt rather than added to.
  - `pruneGoneLines` removes a line from a stop when either:
    - the line answered in full and the stop wasn't on it, or
    - TfL no longer runs the line at all.
  - Lines TfL failed on are left alone. If fewer than half the lines answered in full, nothing is removed.
  - A stop left with no lines loses the mode but keeps its document, so saved boards keep working.
  - `syncLine` (a single line) still only adds.
- **Default schedule is now weekly:** `0 0 2 ? * MON`.
  - A `STATION_SYNC_CRON` server setting would override this.
  - Prod has none: `deploy-prod.yml` rewrites `prod.env` on every deploy.
  - Staging's monthly override was removed on 2026-12-04. Both now use the weekly default.

### App (`StationlyUI`, shared code, so Android and iOS)

- `SelectionScreen`, wording served with a built-in fallback:
  - a direction step with no directions shows a short message that tells you to untick the route (`dir_none_label`);
  - an empty route list shows a message instead of a blank list (`screen_line_empty`).

## St Pancras: the new stop that never appeared

TfL lists St Pancras International Station Stop Z (`490001276Z`) with no routes. No route's stop list includes it, no buses are due there, and it isn't in the St Pancras stop group. The sync learns stops from each route's stop list, so Stop Z will appear on the first sync after TfL puts a route on it.

Every other stop within 900m that has routes is in our data. If the stop you saw is a different one, it's worth checking by its letter.

## Checking it

- Re-run the sweep: the scratch scripts from 2026-12-04 hit `/stations/search?mode=bus&lat&lon`, then `/lines/mode/bus?station`, then `/lines/{line}/route?station&mode=bus` for each route.
- Backend tests (`src/tests/run.ts`, `bus:`): stale destination, unchanged destinations, last stop and off-route stops, `boardableAt`, staleness.
- Syncer tests (`StationServiceTest`): bus-station stands, pruning, lines TfL failed on, a bad TfL day.

## Impact audit (2026-12-04)

No contract breaks. No field is renamed or removed, and no response shape changes.

| Area | Change | Who reads it | Checked |
|---|---|---|---|
| Firestore `routes` (bus) | Adds `fullRefreshMs`; current content. Full overwrite, same fields. | Backend listener (memory + SQLite); Syncer listener (departing directions, SQLite mirror) | Old code ignores the field. Rail routes are never rebuilt. |
| Firestore `stations` | Routes no longer calling are removed; a stop left empty loses the mode and its search keys; new `NaptanCoachBay` stops | Backend cache, search, line list, `/stations/resolve`; Syncer listener mirror | The Syncer writes whole documents (`batch.set`), so removals reach Firestore. Both mirrors were checked on staging. Apps never read `stopType`. |
| `GET /lines/{line}/route` | Bus: stale destinations fixed; first use of a stale route can wait up to 8s | All apps | Rail: 1180/1180 names correct, 629/629 pairs offer the same directions, no destination from the fallback |
| `GET /lines/mode/bus?station=` | Only boardable routes; a known stop with none returns `[]` | All apps | Current apps show the new message; older apps show an empty list (before, every route in London) |
| `GET /sdui/app/layout` | New text: `dir_none_label`, `screen_line_empty` | All apps | Looked up by id in every version back to June 2026 |
| Live departures | A bus ending its run at a stop goes on the board for the direction it next leaves in, worked out from the route's destinations, which are now current. Saved boards at bus stations can resolve to the stand the route leaves from. | Backend REST, Syncer FCM | Improvement only; same shapes |
| Admin | None | Reads through the backend admin API | `station.modes` keys can be empty: already handled |

**Firestore cost:**
- **First run:** about 700 route checks. Only changed routes are written: on staging, nearly all had changed (old destinations). The Syncer stop sync wrote about 1,200 changed stops.
- **After that:** only real TfL changes are written. Each write costs one read per listener (each backend worker and the Syncer).

## Code review notes

- A TfL error reaches the Syncer as an exception, so that line never counts as answered in full and nothing is removed for it. If fewer than half the lines answer in full, nothing is removed at all.
- `syncLine` (a single line) still only adds. Pruning runs only on a full mode sync.
- The backend's urgent rebuild is limited per route per hour per worker, so a burst of requests for unknown stops can't flood TfL.
- **Known limit:** if a route's saved destinations only partly match its stop lists, the chips show just the matching ones until the next rebuild (at most 7 days). The patterns list already shows every run.

## Full audit against TfL (2026-12-04, evening)

**Method:**
- **TfL's side:** for all 677 bus routes, TfL's stop order (both ways), its stop list, its route sections, and every live arrival at the time.
- **Our side:** the backend's real code (`getLinesByMode`, `directionsFor`) run locally over staging's real data for every pickable bus stop group (11,559).
- **Check on the method:** the local run matched the live staging API exactly on a random sample of 150 stop groups and 342 direction cards.

The first pass found 6 problems. All of them were older than this change:

| # | Problem | Fix |
|---|---|---|
| 1 | The `lines` collection was filled once and never updated, so new routes (10, SL12) were offered nowhere | `RouteRefreshService.addNewLines`: each sweep adds bus routes TfL runs that we lack. It only adds; nothing is removed. |
| 2 | A direction started from whichever stop of the group the Set gave first, so a route calling at two stands of one place could start from the one where it finishes and lose the direction (H2 at Golders Green: offered, no directions; 26 live buses) | `boardingIndex`: board from the first group stop with somewhere outside the group after it, past group stops straight after. Runs that only reach another stand of the same place are not boardable. The direction cards and the route list both use it. |
| 3 | TfL types 75 real bus stops as `NaptanRailAccessArea`; the Syncer skipped them | Bus accepts them when the route's stop order includes them (`TflUtils.isExpectedStopType`) |
| 4 | TfL rate-limited the stop sync (94 calls: 429), leaving 93 routes unrefreshed (all 142 leftover route entries) | The Syncer retries 429 and 5xx after 5s, 15s and 30s (`withTflRetry`) |
| 5 | Bus chips missed a place the stops reach when TfL names the destination by another stand (B11, "St Andrew's Parish Church") | Bus: every terminus the stops reach gets a chip. Rail is unchanged. |
| 6 | Stop lists could start with a stop of your own group | Covered by #2: the list starts where the bus leaves the group |

**Left as TfL data, nothing for the app to show:**
- Hail-and-ride points: on the stop order, but not listed as stops.
- Buses TfL shows at a stop that is not on that route's own stop order (stands).
- Buses finishing their run at a stop: correctly not offered.

### Result after the fixes (staging, 2026-12-04 16:30 UTC)

- **Routes:** 677 of 677 TfL bus routes are in our data, including 10 and SL12.
- **Route lists:** we offer exactly the 34,889 stop and route pairs that TfL's stop orders say you can board. None are missing and none are extra.
- **Direction cards:** 54,219 checked, none wrong.
- **Live buses:** 100,993 checked.
  - 98,644 match a card.
  - 2,219 are buses ending their run there, and are correctly not offered.
  - 72 are at a stop that isn't on that route's own stop order (TfL data).
  - 58 are at 10 stops TfL lists nowhere: in no stop list and on no stop order.
- **Stop-order stops we lack:** 185 in total (49 hail-and-ride, 136 stop pairs that TfL lists in no stop list). Not one had a bus due.
- **Rail:** unchanged.
  - The sync found 0 changes for tube, Overground, Elizabeth line and DLR.
  - 1180/1180 direction names are correct.
  - 629/629 stops offer the same directions as before.
- **Syncer run:** removed 142 stale route entries across 118 stops, and changed 484 bus stops. The TfL retry let every route finish.
