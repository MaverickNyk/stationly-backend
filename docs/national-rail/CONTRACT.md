# National Rail: the contract

Frozen 2026-12-12 (Phase 0). Every repo builds against this file. Change it
first, then the code, and say so in the PROJECT_PLAN log.

## 1. Identifiers

| Thing | Form | Example |
|---|---|---|
| Station id (board id, selection `naptanId`, `destId`, `callsAt` entries) | `9100` + TIPLOC | `9100WATRLMN` |
| CRS | 3 letters, upper case | `WAT` |
| Mode | `national-rail` | |
| Line | `national-rail` (exactly one) | |
| Direction | `all` (exactly one) | |

**One station per CRS.** Darwin boards are keyed by CRS, and 36 CRS codes have
more than one NaPTAN entry (Clapham Junction 5, St Pancras 3, London Bridge,
Victoria, Reading, Glasgow Central and Low Level…). Each CRS becomes ONE rail
station whose id is a canonical member: the first with coordinates, then the
shortest name, then the alphabetically first TIPLOC. The others are kept in
`memberIds`, and any of them resolves to the canonical station.

Ids are never derived from names. CRS → id goes through the `railStations`
index; an unknown CRS (including Darwin's `???`) maps to nothing and the
calling point or destination is dropped, never guessed.

## 2. `railStations/{id}` (Firestore, replicated to SQLite `rail_stations`)

```json
{
  "id": "9100WATRLMN",
  "stationNaptan": "9100WATRLMN",
  "crs": "WAT",
  "tiploc": "WATRLMN",
  "name": "London Waterloo Rail Station",
  "shortName": "London Waterloo",
  "locality": "Waterloo",
  "country": "england",
  "lat": 51.50322, "lon": -0.11328,
  "geoHash": "gcpuvpk3w",
  "lastUpdatedTime": 1797000000000,
  "memberIds": ["9100WATRLMN"],
  "tflOnly": null,
  "tflTwinIds": ["910GWATRLMN"],
  "frequentCallingPoints": []
}
```

- `lastUpdatedTime` is a NUMBER (epoch ms): the replication watermark.
- `lat`/`lon` may be absent (9 Elizabeth line stops; `coordsFrom` in the
  source data names the TfL doc to inherit from). The seeder fills them from
  that doc when it can and otherwise leaves the station out of nearby only.
- `tflOnly`: `"elizabeth-line"` | `"overground"` | null. Never stored (null
  on every doc): which stations only TfL's own trains call at is worked out
  from their companies in memory (§3.2a). A stored value is still honoured.
  Null means "treat as a rail station".
- `memberIds`: every NaPTAN id at this CRS, canonical first.
- `tflTwinIds`: TfL docs at the same place (`910G` + TIPLOC when one exists).
  Used for the "Also here" chips, whose modes are read from the twin docs at
  request time (so they never go stale). Never used to group or merge. Tube
  stations nearby (`940G…`) are not twins and are not shown in v1.
- `frequentCallingPoints`: `[{id, crs, name, perHour}]`, top 8. Empty until the
  timetable job exists; the direction step then falls back to search only.

## 3. Selection endpoints for `mode=national-rail`

Dispatched before any TfL code. TfL responses are unchanged.

### 3.1 `GET /modes`
`national-rail` is included only when flag `nationalRail.mode` is on for the
caller's platform (`X-Stationly-Client`) AND the client version is at least
`NATIONAL_RAIL_MIN_VERSION[platform]`. Unknown platform: never.
When it is included and `rail.mode.first` is on (default), it is first in the
list, every other mode in its usual order (owner, 2026-12-26: "first, left of
Bus"); a list without it is unchanged (`orderModes`, `railBannerService.ts`).

### 3.2 `GET /stations/search?mode=national-rail&searchKey=…&lat=&lon=`
`GET /stations/nearby?mode=national-rail&lat=&lon=`

Same option shape as TfL search:

```json
{ "id": "9100WATRLMN", "label": "London Waterloo",
  "secondaryLabel": "WAT · 0.3 mi", "iconUrl": null,
  "tags": [], "crs": "WAT",
  "alsoHere": ["elizabeth-line"], "badges": [], "operators": ["SW"], "tflOnly": null }
```

- Search matches short name, full name and CRS (exact CRS match ranks first).
  Apostrophes, full stops and "St"/"Saint" are folded on both sides.
- Max 50 results; with lat/lon, nearest first; otherwise exact CRS, then
  prefix matches, then the rest by name.
- Nearby: within 30 miles (`RAIL_NEARBY_RADIUS_M`, owner 2026-12-21), nearest first, max 50 (`RAIL_NEARBY_LIMIT`). Distance wording matches TfL
  search (miles, metres under 0.1 mi).
- `tags` is empty: the picker's line dots tell TfL lines apart, and every rail
  station would carry the same navy one (owner, 2026-12-21).
- `badges` (2026-12-25): what else is at the station, for a mark beside its
  name. `"airport"` for the 14 airport stations and `"ferry"` for the 12 where
  the boat leaves beside the trains, both by CRS (`AIRPORT_CRS`, `FERRY_CRS`
  in `nationalRailSelection.ts`: a name is not enough, Birmingham
  International and Rhoose say no "airport"). A client draws only the marks it
  knows and ignores the rest.
- `operators` (2026-12-25): the train companies that call here, codes
  sorted, from each worker's copy of `railStationOperators` in memory (Network
  Rail's full timetable since 2026-12-31). Never a read or a National Rail call
  per result. Empty for a station with no trains; a client then shows no line.
  **Since 2027-01-01 TfL's own companies are left out** (`LO` Overground, `XR`
  Elizabeth line, `LT` Underground; §4.1): the board shows none of their
  trains, and their roundels are already in `alsoHere`. The stored record keeps
  them, because §3.2a reads them.
- `from=9100…` (2026-12-25, "Where are you going?"): with a search and no
  lat/lon, distances are measured from that rail station instead of the
  person, so equal matches come nearest-the-origin first and each result
  carries `distance`. An unknown id or an unfilled `{…}` token is ignored.
- `distance` (2026-12-25): the distance as `secondaryLabel` writes it ("34
  mi"), present whenever one was measured (from the person, or from `from`),
  so a client can word it itself ("34 mi from PAD") without parsing the label.
- `alsoHere`, `badges`, `operators`, `tflOnly`, `crs`, `distance` are additive
  keys old clients ignore.
- `tflOnly` is always null in answers for now; see §3.2a.

### 3.2a Stations only TfL's own trains call at (2026-12-31, owner)

**Rule.** A station is left to TfL when every company in its
`railStationOperators` record is one of TfL's own, `XR` (Elizabeth line), `LO`
(Overground) or `LT` (Underground: the Bakerloo line to Harrow & Wealdstone,
the District line to Richmond and Wimbledon), and its TfL twins
(`tflTwinIds`) have each of those modes (`NationalRailSelection.onlyTflModes`).
The Tube is looked for at the twins' whole TfL station, by TfL's station code
(`icsCode`): Gunnersbury's rail stop has the Overground, its Tube stop the
District line. Any other company's train, however rare, keeps it a rail
station. So does a station whose companies are not known yet (no timetable
loaded) or with no TfL twin in that mode. 95 stations today (85 Elizabeth line
or Overground only, 10 more with the Tube).

**Now (the app in review cannot change): hidden.** These stations are:
- left out of picking a station: `/stations/search?mode=national-rail` with a
  `searchKey` and no `from`, and nearby (lat/lon, no `searchKey`), both
  before their limit of 50, so the list stays full (around Hackney 29 of the
  50 nearest are Overground only; "park" and "road" match dozens of them);
- left out of `/stations/rail-index` (§3.8), so of the banner's "near you";
- left out of destinations too, since 2027-01-01: a search with `from=9100…`
  ("Where are you going?") no longer returns them, because rail boards no
  longer show TfL's trains (§4.1), so no train on one calls there. (Before,
  Walthamstow Central from Liverpool Street was an Overground train on the
  rail board.) The reach record (§3.7) has none of them either;
- still served everywhere else by id (resolve, boards, the website), and
  still found under their TfL mode (Overground, Elizabeth line, Tube).

**`tflOnly` is not sent.** The app's card for it ("Only Overground trains
call here", "Add as an Overground board") opens at the top of the station
list, out of sight when the list is scrolled, so a tap looked like nothing
happened (owner, 2026-12-31). Hiding avoids that card in the build in review.

**Next app release.** Once the card opens beside the tapped station, the
backend lists these stations again and sends `tflOnly` for those with one
TfL mode (`NationalRailSelection.tflOnlyOf`). Stations with both
(Whitechapel) need a card that offers either board, or stay hidden. Steps in
`OPERATIONS.md`, "Stations only TfL trains call at".

### 3.3 `GET /stations/resolve?station=9100…&mode=national-rail&line=…&direction=…`
Returns `{ "naptanId": "<canonical id>" }`, for the canonical id or any of the
station's other NaPTAN ids. A rail station has one fetchable id, and boards,
pushes and the live stream use only that one (the stream calls any other id
`unknown_station`; REST answers it with the station's board). Unknown id: 404.

**Stations not loaded yet** (a worker still filling its index): resolve and
search answer **503** `{ "error": "Station cache not ready" }`, the board
answer 503, and `GET /web/rail/:crs` 503 with `Cache-Control: no-store`.
Never 404 or `[]`: a client may drop a station it is told does not exist,
and the edge keeps a 404 for an hour.

### 3.4 `GET /lines/mode/national-rail?station=9100…`
`[{ "id": "national-rail", "label": "National Rail", "name": "National Rail",
"modeName": "national-rail", "color": "#1D3E89" }]` for a known station, `[]`
for an unknown one. Never every line. While the station list has not loaded
yet, **503** `{ "error": "Station cache not ready" }`: retry, do not treat the
station as unknown (also `/lines/national-rail/route`).

### 3.5 `GET /lines/national-rail/route?station=9100…&mode=national-rail`
Exactly one direction option. Never touches the TfL route cascade.

```json
[{ "id": "all", "label": "All departures", "directionName": "All departures",
   "towards": null, "secondaryLabel": "",
   "destinations": [{ "id": "9100WOKING", "label": "Woking", "name": "Woking",
                      "upcomingStations": [], "upcomingStops": [] }],
   "patterns": [], "upcomingStations": [], "upcomingStops": [],
   "originStationId": "9100WATRLMN", "railCallingPointSearch": true }]
```

- `destinations` = `frequentCallingPoints` as chips (may be empty).
- `railCallingPointSearch: true` tells a rail-aware client to offer
  "Trains calling at" with search over `/stations/search?mode=national-rail`.

### 3.6 `GET /stations/operators/9100…`
Every train company that serves the station, as codes, for its "Companies"
choice in station settings: not only those on its board right now.

```json
{ "id": "9100EUSTON", "operators": ["LF", "LM", "VT"] }
```

- From Network Rail's full timetable (since 2026-12-31; learned from live
  boards before): every company whose trains pick up or set down here
  (`RailStationOperators`, read from memory, no National Rail call). Sorted;
  empty for a station with no trains in the timetable.
- Without TfL's own (`LO`, `XR`, `LT`) since 2027-01-01 (§4.1): their trains
  are not on the board, so "Trains to show" would offer a company whose
  trains never come. Euston's Overground (the Watford DC line) is on its
  Overground board.
- `id` is the station's own id, whichever of its ids was asked for.
- 400 for an id that is not `9100…`, 503 with the rail switch off or the
  station index still loading, 404 for an unknown station.
- `Cache-Control: private, max-age=600`. Clients name codes from
  `GET /rail/operators` and leave out any they cannot name.

### 3.7 `GET /stations/reach/9100…`
Where the station's trains go directly, for "Going to" in setup and station
settings. From the timetable, as operators are, not the board of the moment.

```json
{ "id": "9100STPADOM", "crs": "STP", "to": ["9100BDFORDM", "9100FRNDNLT", "…"],
  "top": [{ "id": "9100FRNDNLT", "name": "Farringdon", "weight": 1, "crs": "ZFD",
            "distance": "1.0 mi", "distanceMeters": 1590,
            "alsoHere": ["elizabeth-line", "tube"], "badges": [], "operators": ["TL"] }, "…"],
  "weights": { "9100FRNDNLT": 1, "9100BDFORDM": 0.42, "…": 0 },
  "confident": true, "coverage": 1 }
```

- `to`: every station a train boarded here can be left at, through a divide
  or join too, in four ordinary weeks of Network Rail's full timetable
  (since 2026-12-31; learned from live boards before), sorted. National Rail
  trains only since 2027-01-01: a journey by one of TfL's own (`LO`, `XR`,
  `LT`) adds no destination (`railTimetable.ts`), because the board would show
  no train to it (§4.1). Paddington lost 25 places only the Elizabeth line
  reaches, Clapham Junction 33 only the Overground reaches. Each suggestion's
  `operators` leaves TfL's own out, as §3.2.
- `top` (reworked 2026-12-25 after a product and design review; owner: "show
  the popular big junction ones first, be smart about it"): up to 20
  suggestions, best first. The pool is the 30 places the most trains go, each
  at least 0.05 of the busiest (`NationalRailSelection.suggestionPool`),
  leaving out stations only TfL's own trains call at (§3.2a), as destination
  search does. After a timetable load none is in the pool anyway; this keeps
  `top` right before one (PR #219 review).
  Each is scored `size + 3 x weight`, where `size` (`junctionSize`) is a
  point for each operator after the first (at most 3; an Elizabeth line or
  Overground roundel counts as that operator, never twice; `LT` is not
  counted as an operator where the Tube roundel already is), 1 or 2 when the
  station's own trains reach 75 or 150 places (its own `to`,
  `RailStationReach.sizeOf`, from memory), 1 for the Tube, the DLR or a tram,
  1 for an airport or ferry port. Frequency is about a third of the score, so
  it orders stations of a size and a big station few trains reach does not
  lead. Ties: weight, then name. Each carries the station's short name,
  `crs`, `distance` (straight line from this station, search wording; null
  without coordinates; never "by rail", a straight line is shorter than the
  track), `distanceMeters`, and the `alsoHere`, `badges` and `operators` a
  searched station carries (§3.2). The app shows no operators line here: a
  station's operators include ones that never run from this station (Reading's
  CrossCountry from Paddington).
- `weight` and `weights` (2026-12-25): trains a day to a station next to
  the busiest place trains from here go, 0 to 1 with two decimals (1 for the
  busiest). Relative on purpose, so the words read the same at a big station
  and a small one. `weights` covers
  every reached station with a count; the app says it in words under the
  name (`rail.dest.level.3|2|1`: "Lots of trains" at 0.75 and up, "Some
  trains" at 0.35 and up, "Fewer trains" below). Not a three-bar mark: that
  read as phone signal (owner, 2026-12-25).
- `confident`: the timetable the record came from still stands (`tt.until`,
  the next timetable change). Only then may a client say a station is not
  reached; past it, until the next timetable is applied, the app hints.
  `coverage` is 1 while confident, else 0 (it was the share of the week a
  learned station had been watched; kept for builds that read it).
- Answered from memory: no Firestore read and no National Rail call.
- 400 for an id that is not `9100…`, 503 with the rail switch off or the
  station index still loading, 404 for an unknown station.
  `Cache-Control: private, max-age=600`.
- App: "Going to" suggests `top` under "Popular from {station}"
  (`rail.dest.top_label`), 8 at first and "Show {count} more" for the rest
  (`rail.dest.more`); each row reads "RDG · 34 mi from PAD · Lots of trains"
  (`rail.dest.distance_from`). With nothing known it says "No suggestions
  yet. Search for any station." (`rail.dest.none_yet`).
  With `confident`, a searched station not in `to` is greyed, says "No direct
  trains from {station}" and cannot be picked; without it, the row says "No
  direct train from {station} seen yet" and can still be picked. Words served:
  `rail.dest.*`.

### 3.8 `GET /stations/rail-index` (public, no location)
Every National Rail station with a place, for the phone to measure itself
(the banner's "near you") and to pair its own boards ("National Rail at
Paddington"). `{ v: 1, count, stations: [[id, name, crs, lat, lon, tflIds?], ...] }`,
ETag and `Cache-Control: public`. Stations only TfL's own trains call at
(§3.2a, from their companies; 85 on the 2026-12-22 timetable) and stations
without a place are left out. While no companies are held (no timetable yet)
none are left out for that reason.

- `tflIds` (sixth cell, since 2026-12-26, only where there are some): the TfL
  stop ids (NaPTAN and hub) at that station, from `RailInterchange.twinIds`:
  its own twins first, then the most name shared (up to 400 m), then the
  nearest stop within 500 m by place alone (`RAIL_TWIN_RADIUS_M`, at most
  700). Each stop goes to one station. Only stations whose companies
  (`RailStationOperators.of`, the same on every worker) include one other
  than London Overground (`LO`) or the Elizabeth line (`XR`). Until TfL's
  stops and the companies are loaded (seconds after a start; none before the
  first timetable is applied) the list has no sixth cells; the app fetches a
  list without any again within the hour.
- Builds from before read five cells and ignore the sixth.

## 4. Departures payload (`StationPredictions`, all three delivery paths)

### 4.1 National Rail trains only (2027-01-01, owner)

A rail board (`9100…`) shows no train run by TfL: `LO` (London Overground),
`XR` (Elizabeth line) or `LT` (London Underground on Network Rail track), nor
a bus replacing one. National Rail's feed lists them at 56 stations that share
a platform with them (Abbey Wood, Clapham Junction, Ealing Broadway,
Farringdon, Richmond, Harrow & Wealdstone…). They have their own
modes in Stationly, on TfL's boards at TfL's own ids (`910G…`, `940G…`), so a
rail board listing them said the same trains twice and differently.

- **Where:** both transforms, in lockstep: backend
  `nationalRailTransform.ts` and Syncer `NationalRailBoardTransform`, with the
  codes in one place each (`tflRunTrains.ts`, `TflRunTrains.java`). The golden
  files (§7) hold both to it.
- **TfL boards are not touched.** Rail and TfL never share a station id
  (audited 2027-01-01: no TfL id starts `9100`, none of the 2,651 rail ids is a
  TfL id); TfL boards come from TfL's feed on the Syncer's TfL path, which this
  rule is not on. A person with the Elizabeth line board and another with the
  National Rail board at Stratford each get their own.
- **Fetching:** busy and quiet are still judged on every row the feed sends,
  TfL's included, because they say how much of the two hours one answer
  covers. A full board (ten rows) holding any TfL train also gets the plain
  board, as a busy one does (Abbey Wood's ten were five of its own). The
  plain board is 40 rows, TfL's among them: two hours at a station like Abbey
  Wood, less at a big one at the peak (Clapham Junction, Stratford), the same
  limit as every busy board. A quiet board (fewer than ten) filling up from
  the two hours after counts only its own trains and takes none of TfL's. No
  stops are looked up for a TfL train. A board without TfL trains costs what
  it did.
- **Empty boards:** at Ealing Broadway most trains are the Elizabeth line's;
  when none of the rest runs (late evening, engineering work) the board is
  empty, with National Rail's notices, as any empty board, and checked as one
  (every 30 minutes at most, OPERATIONS.md).
- `lineHint` is no longer sent (it marked `XR` and `LO` trains).
- Setup follows: §3.2 and §3.6 leave the companies out, §3.7 the
  destinations, §3.2a the TfL-only stations as destinations.

```
lines["national-rail"].dirs["all"].preds = [PredictionItem…]   chronological by std
messages = [{ "text": "…", "severity": "info" }]               station messages, NR only
coversUntil = "2026-12-17T05:25:00.000Z"                       optional, see below
```

`trimmed` (boolean): `true` on a payload that is only the head of the board.
Two causes:
- a push cut down to fit FCM's 4 KB (Syncer `RailFcmTrim`: stops dropped,
  then the latest trains, then messages down to one short one, never none);
- a busy board whose full list could not be fetched for a while, so only its
  first ten trains came (Syncer `LdbwsRestSource`, backend `railBoardService`).

The app then refreshes the head of the board it holds and keeps the rest; it
never takes such a copy for the whole board. The backend joins the second kind
to the board it holds before caching or streaming it (`railStream.withHeldTail`),
so REST and the live stream normally carry a whole board, and `trimmed` only
when nothing usable was held. Apps that predate the
field guess the same from "no train has stops", except a train placed by its
stops alone (a Eurostar), which keeps its stops in a push.

`coversUntil` (ISO, optional): every train due before it is on the board.
Absent when the list was cut short (a busy board's 40 rows end before
then). It is what lets the app say "No trains until 05:25" or "No more trains
tonight" and mean it, instead of guessing from an empty list. LDBWS answers at
most two hours ahead per call and four hours in all, so a quiet board (under 10
trains) asks for the next two hours as well (Syncer `LdbwsRestSource`, backend
`railBoardService`) and `coversUntil` is at most four hours out.

Existing `PredictionItem` fields keep their meaning, so old code degrades:
- `destId`: id of the (first) destination.
- `displayName`: destination name, plus ` via X` when Darwin gives one.
- `platform`: `""` when not announced, which includes a feed saying "TBC", "TBA" or "Unknown".
- `eta`: ISO of the best known departure time: expected when known, else
  scheduled. Old clients sort on it.

New fields (all optional, omitted when empty):

| Field | Type | Meaning |
|---|---|---|
| `std` | ISO string | scheduled departure |
| `status` | `ON_TIME` \| `EXPECTED` \| `DELAYED` \| `CANCELLED` \| `NO_REPORT` | from `etd` (+ `isCancelled`) |
| `expected` | ISO string | only with `EXPECTED` |
| `uncertain` | true | Darwin appended `*` |
| `reason` | string | cancel reason, else delay reason |
| `operator` / `operatorCode` | string | |
| `coaches` | int | `length`, omitted when 0/unknown |
| `serviceType` | `train` \| `bus` \| `ferry` | omitted for `train` |
| `callsAt` | string[] | ids of every later calling point, all portions, never the board station. A stop the train no longer makes is left out; a WHOLLY cancelled train keeps its stops, so it shows as cancelled on the boards it was meant for and no others |
| `destinations` | `[{id,name}]` | only when a train splits to more than one destination |
| `lineHint` | `elizabeth-line` \| `overground` | not sent since 2027-01-01 (§4.1): it marked operator `XR` / `LO`, whose trains are no longer on rail boards. Apps still read it, as absent |
| `circular` | true | `isCircularRoute` |
| `serviceId` | string | Darwin service id, for the train sheet |
| `stops` | `[{name,id,st,et?,at?,cancelled?}]` | every later stop in order, as Darwin gave it: `st` timetabled `HH:mm`, `et` the live word or time. Clock strings, only ever shown. For EVERY train since 2026-12-17: a busy board fetches the later trains' details (Syncer `RailStops`) |

What each delivery path carries:
- **REST** (`/stations/predictions/…`): everything above.
- **Live socket** (`railStream.forStream`): `stops` on the next 10 trains only
  (frames are uncompressed and go out every 30 s). The app keeps the stops it
  already holds for the others, by `serviceId` (`SyncPredictionsUseCase.syncRail`).
- **FCM**: trimmed to fit 4 KB, `stops` first (Syncer `RailFcmTrim`).
- Both keep the `stops` of a train they are all there is to place by: no
  `callsAt`, no `destId` and no `destinations` (`placedByStopsAlone` in both).
  That is a Eurostar, whose stops are all abroad; without them the app cannot
  tell it does not call at Brighton, and a train it first heard of in a push
  showed on every "calling at" board at St Pancras (2026-12-18).

The app's words for a quiet board are served from `home-config`
(`sduiService.ts`, compiled defaults in the app's `RailQuiet`):
`board.rail.wait` "No trains until {time}", `board.rail.away` "{span} away",
`board.rail.night` "No more trains tonight", `board.rail.none` "No trains in the
next {hours} hours", `board.rail.none_hour` "No trains in the next hour",
`board.rail.next` "The next one will show here". Widget lines are at most 30
characters.

Only builds that can show National Rail get the rail wording in `home-config`
(`railAwareClient`: an iOS or Android build at or above
`NATIONALRAIL_MIN_VERSION_*`). Every other build gets the same config without
its keys containing `rail`, except the `flag.*` keys, which every build reads,
and `station.mode.*` (the mode names, `station.mode.national-rail` among them),
which production served before National Rail and released builds read: a served
key is never taken away (`withoutRailStrings`, 2026-12-26, exception 2026-12-27).
About 220 keys, 11.6 KB of each response, that such a build never reads. TfL's
wording is identical for every build.

Status mapping from `etd`: `"On time"` → ON_TIME; `HH:MM` → EXPECTED;
`"Delayed"` → DELAYED; `"Cancelled"` or `isCancelled` → CANCELLED;
`"No report"`, empty or anything else → NO_REPORT. A trailing `*` sets
`uncertain` and is stripped first. Times are Europe/London; a time more than 6
hours before `generatedAt` belongs to the next day.

## 5. Filter rule (app)

A rail board's selection uses the existing `BoardFilter`:
- `ALL`: every row.
- `VIA` (shown as "Calling at"): `viaIds` are station ids. A row matches when
  `callsAt ∩ viaIds ≠ ∅` OR `destId ∈ viaIds`. The TfL downstream-closure
  resolution is not used for rail.
- `DESTINATIONS`: exact `destId` (or any of `destinations[].id`) match.
- Fail open exactly as today: a row with nothing to judge by (no `callsAt`, no
  destination id and no `stops`) is shown; a filter matching nothing shows
  everything with the existing caption. Stops by name count as something to
  judge by: a Eurostar's only stop is "Paris Nord", which has no id of ours,
  and it used to fail open onto every filtered board at St Pancras (2026-12-18).
  The app also keeps a hidden train's stops when a stop-less push lands, or the
  push would bring it back.

## 6. Feature flags and version floor

- `nationalRail.enabled`, targets `server`, `android`, `ios`, default off: the
  master switch (`OPERATIONS.md`). While the server target is off:
  - `GET /stations/:id/predictions` for a `9100…` id, `GET /stations/search`,
    `/stations/resolve`, `/lines/mode/national-rail` and
    `/lines/national-rail/route` with `mode=national-rail` answer
    **503** `{ "error": "National Rail is switched off", "code": "rail_off",
    "message": "Live train times are paused for now. Saved stations are kept." }`
    (the board answer adds `naptanId`). Temporary: a client keeps the station.
  - `/internal/station-updates` drops `9100…` payloads; the stream sends no
    rail snapshot and keeps rail subscriptions; `GET /web/rail/:crs` is 404.
  - The Syncer makes no National Rail calls. It follows the backend's reply to
    each batch (`POST /internal/station-updates`): `rail: true | false`, or
    `railPending: true` from a worker that has not read its live flags yet
    (the Syncer keeps its last answer). A reply with neither is from a backend
    older than National Rail and counts as `false`.
  - Apps get `flag.nationalRail.enabled = "false"` in home-config (also when
    only the server target is off) and show rail boards as paused.
- `nationalRail.mode`, targets `android`, `ios`, default off: offer the mode
  tile. Needs the master switch on (server and that platform).
- `nationalRail.web`, target `server`, default off: the website's live times.
  Needs the master switch on.
- `NATIONALRAIL_MIN_VERSION_ANDROID` / `_IOS` (backend env, read by
  `nationalRailGate.ts`); until the first rail-aware build exists it is a
  version no build has (`999`), so turning the flags on early shows nothing.
  Staging sets Android `2.0` and iOS `1.2` (2026-12-20); production leaves
  both unset.
- `nationalRail.walkTime`, targets `android`, `ios`, default off: station
  settings' "Time to get here". Off, the setting is hidden and no train comes
  off any board for it; a time already saved is kept for when it is back on.

## 6.1 Saved stations and builds that cannot show them

The version floor above also decides what an account's saved lists look like
to a build (`nationalRailGate.railAwareClient`: iOS or Android at or above the
floor, whatever the flags; no `X-Stationly-Client`, no rail).

- `GET` and `POST /user/sync/profile`, `/user/stations/add` and
  `/user/stations/delete` answer a build below the floor **without** its
  National Rail entries: `stations[]` entries with `mode: "national-rail"` or
  a `9100…` id, and `boards[]` whose id or any selection is one. Such a build
  would draw rail trains as TfL countdowns, cancelled ones included.
- `POST /user/sync/stations` and `/user/sync/boards` from such a build replace
  only what it was shown: the stored rail entries are kept, and any rail entry
  it sends is ignored (`keepingRail`). It cannot delete what it never saw.
- No TfL id begins `9100` (20,362 stations and 699 routes on staging,
  2026-12-22), so TfL lists are never touched.

## 7. Fixtures

`stationly-backend/src/tests/fixtures/nationalRail/*.json` are LDBWS
`GetDepBoardWithDetails` responses CONSTRUCTED from the published schema
(lite.realtime.nationalrail.co.uk/openldbws, schema 2021-11-01), not recorded.
Replace with a recorded board when a key exists and keep the constructed ones
for the edge cases a recording may not contain.

`pad-board.json` holds an Elizabeth line train between two GWR ones:
`pad.expected.json` has the two GWR trains only (§4.1, since 2027-01-01). After
changing a rule, regenerate with `make-expected.ts` and copy the folder to the
Syncer's `src/test/resources/nationalrail/`, as its README says.
