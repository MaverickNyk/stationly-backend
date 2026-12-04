# Direction names and board bucketing: audit and fixes (2026-12-04)

Record of the direction audit behind branch `dev_direction_labels`, in the backend
and in StationlySyncer, plus `dev_android_2_0_fixes` in StationlyUI. Nothing is committed yet;
backend and Syncer are on STAGING only.

## The problem
1. **Wrong compass words.** The picker turned TfL's `inbound`/`outbound` into one fixed word per
   line. Six lines were fully wrong: Central, Circle, H&C, Jubilee, Piccadilly and W&C, scoring
   0% each. Example: King's Cross H&C showed "Eastbound" on the westbound platform. Jubilee,
   Metropolitan, Circle, DLR, Mildmay and Windrush change words along the line, so one word
   per line can never be right.
2. **Trains on the wrong board.**
   - Trains with no TfL `direction` ("Check Front of Train") defaulted to `outbound`.
   - Trains terminating mid-line took the line's terminus direction.
   - At some Elizabeth line and Overground stations TfL labels *every* train "outbound"
     (Ilford, Seven Kings, Romford, Stratford, and Windrush at Whitechapel and Surrey Quays),
     so Paddington and Shenfield trains shared one board.

## Score: picker words vs TfL's real platform signs (1,180 offered directions, all 20 lines)
| Line | Directions | Before (main) | Now |
|---|---|---|---|
| bakerloo | 48 | 48 | 48 |
| central | 94 | **0** | 94 |
| circle | 71 | **0** | 71 |
| district | 114 | 114 | 114 |
| dlr | 84 | 52 | 84 |
| elizabeth | 79 | 78 | 79 |
| hammersmith-city | 56 | **0** | 56 |
| jubilee | 52 | **0** | 52 |
| liberty | 4 | 0 | 4 |
| lioness | 36 | 36 | 36 |
| metropolitan | 64 | 29 | 64 |
| mildmay | 53 | 43 | 53 |
| northern | 99 | 99 | 99 |
| piccadilly | 102 | **0** | 102 |
| suffragette | 24 | 24 | 24 |
| tram | 69 | 68 | 69 |
| victoria | 30 | 30 | 30 |
| waterloo-city | 2 | 0 | 2 |
| weaver | 46 | 43 | 46 |
| windrush | 53 | 44 | 53 |
| **All** | **1180** | **708 (60%)** | **1180 (100%)** |

Per-row truth, with the source of every word, is in `docs/direction-audit-2026-12-04.csv`.

## How the truth was built (`src/scripts/direction_audit.py`)
The sources, in order of trust:
1. **Live sign:** the compass word in a live `platformName`, where at least 90% of at least 2 trains agree.
2. **Live platform number:** looked up in TfL station data (`Platforms.csv` CardinalDirection). It agreed with source 1 on 548 of 548 checks.
3. **Opposite** of the other direction's word.
4. **Station-data destinations:** the destinations each platform lists, placed on the route sequence.
5. **Only one word** on the line's platforms (termini).
6. **Neighbours** either side on the branch agree.

"Offered" means the picker shows that direction: at a terminus only the departing side.

### Hand-checked overrides (`OVERRIDES` in the script)
- **Emerson Park (Liberty):** one platform. Westbound is towards Romford, Eastbound towards Upminster.
- **High Street Kensington (District):** bay platforms 3/4 split the live vote, so it takes
  the Circle's words on the shared platforms (inbound Westbound, outbound Eastbound).
  **Correction:** the earlier before/after table in chat said HSK District outbound
  "Westbound" was right. It is **Eastbound**.
- **Bayswater and Notting Hill Gate (District):** take the Circle's words on the shared platforms.
- **Chalfont & Latimer (Metropolitan):** Northbound/Southbound from the live survey sign (station data misled source 4).
- **Waterloo (W&C):** terminus; every train leaves towards Bank, which is Eastbound.
- **DLR junctions:** one TfL direction leaves from two signed platforms, one per branch.
  The word is the sign of the platform for the stop the picker's label names
  ("<word> towards <stop>"), so the label reads true:

  | Station | Direction | Word (label) | Other branch |
  |---|---|---|---|
  | Poplar | inbound | Northbound (towards Stratford) | Bank/Tower Gateway: Westbound |
  | Poplar | outbound | Eastbound (towards Beckton) | Canary Wharf: Southbound |
  | West India Quay | inbound | Northbound (towards Stratford) | Bank: Westbound |
  | Stratford | outbound | Southbound (towards Woolwich Arsenal) | Canary Wharf: Westbound |
  | Canning Town | outbound | Eastbound (towards Beckton) | some Woolwich: Southbound |

  Each board row still shows its own platform, for example "Platform 4 (Westbound)".

### TfL data quirks found
- Elizabeth line and Windrush: every train is labelled "outbound" at Ilford, Seven Kings, Romford,
  Stratford, Whitechapel and Surrey Quays. A vote on the labels is a coin toss there (Ilford: 19 v 16).
  The route says Ilford inbound is Eastbound (towards Shenfield).
- About 1 in 10 H&C, District and Metropolitan arrivals have no `direction`.
- "Inner Rail" and "Outer Rail" platform names (Central loop, H&C) carry no compass word.
- H&C trains appear in the arrivals at stations it does not serve, and Bond Street station data has
  its destinations swapped. Both are filtered out by the cross-checks.
- Night-time arrivals are sparse (about 100 vs 4,400 by day). **Run `fetch` in the daytime.**
- One remaining live mislabel at King's Cross (Piccadilly): a Ruislip train labelled inbound on
  Platform 6 (Eastbound).
- **Open check:** West Hampstead (Mildmay). TfL station data names Platform 1 Eastbound and Platform 2
  Westbound, and the live platform numbers put the Stratford direction on Platform 2 (Westbound).
  The seed follows TfL's data. Confirm on site or against a daytime live sign.

## What changed in code
### Backend (`stationly-backend`, branch `dev_direction_labels`)
- **`src/services/directionSignService.ts` (new): `DirectionSignService`.** The word for a
  (line, station, direction) comes from two layers:
  - the stored survey (`app_config/direction_signs`, only what the survey saw: at least 90% of trains);
  - `SEED_SIGNS` underneath it.

  The per-line `fallbackCompass` table is used only for stations in neither.
  - The leader re-surveys the tube and tram every 6 hours.
  - Bumping `NAMING_VERSION` (now `2026-12-04.3`) clears the stored signs and stamps `changedAtMs`.
  - SDUI `station.route_text.valid_after_ms` then makes the apps re-resolve saved boards' names.
  - `directionForSign` maps a sign back to a direction.
- **`src/services/directionSignsSeed.ts` (generated):** 1,180 entries covering every offered direction.
  Never hand-edit it: change the script and run `seed`.
- **`TubeDlrBusTramMixPredictionSource.ts`, `directionInference`:** a train without a direction
  is resolved by the rules below. It used to default to `outbound`.
  1. Another train on the same platform.
  2. Another train on a platform with the same compass word.
  3. The opposite of the direction trains on the opposite word go.
  4. The station's signs.

  Trains terminating here never teach a direction, and they follow their platform. Only at a true
  terminus does a terminating train take the line's departing direction.
- **`predictionUtils.ts` `routeDirectionAhead` + `ElizabethOvergroundPredictionSource.ts`:** a
  train's board is first decided by where its destination lies ahead of this station on the route
  sequences. This is the picker's own rule, so the board and picker cannot disagree. TfL's labels
  are used only when that is ambiguous: loops, off-route destinations, or no cached route.
- **`lineController.ts`, `sduiService.ts`, `server.ts`, `TflApiClient.ts`:** these wire the
  service in: picker `directionName`, SDUI `valid_after_ms`, survey start-up, and line arrivals.
- **Tests (`src/tests/run.ts`):** 336/336, 20/20 and 57/57 pass. They cover the fallback table, the
  seed per line, HSK, the reverse lookup, inference order, terminating trains, and Ilford route
  bucketing.

### Syncer (`StationlySyncer`, branch `dev_direction_labels`)
- **`TubeDlrBusTramMixPredictionSource.inferMissingDirections`** mirrors backend steps 1 to 3 (keep them in lockstep).
- **`RouteDirectionResolver.directionAhead`** mirrors `routeDirectionAhead`.
  - Route sequences are mirrored into SQLite table `route_sequences`.
  - Firestore `sequencesJson` arrives through the existing watermarked listener.
  - On first boot it does a one-time backfill of 7 docs for the Elizabeth line and Overground.
- **`ElizabethOvergroundPredictionSource`** uses `directionAhead` first.
- `ArrivalDeparturesFetchService.ELIZABETH_SOURCE`/`_REPUBLISH` are now public, for the twin ids.
- **Tests:** 211/211 pass, including Ilford `directionAhead`, platform inference and mid-line terminating trains.

### App (`StationlyUI`, branch `dev_android_2_0_fixes`)
- `core/.../util/BoardLabels.kt` `compassFallback` matches the backend table. It is the offline fallback only.
- Its tests are updated. 788 app unit tests pass.

## Re-running the audit
```
W=/some/dir/outside/repo
python3 -I src/scripts/direction_audit.py fetch  $W     # daytime!
python3 -I src/scripts/direction_audit.py build  $W
python3 -I src/scripts/direction_audit.py check  $W     # must print "disagrees on 0"
python3 -I src/scripts/direction_audit.py seed   $W     # if not 0; then bump NAMING_VERSION
STATIONLY_API_KEY=... python3 -I src/scripts/direction_audit.py sweep  $W https://staging-api.stationly.co.uk   # "wrong 0"
STATIONLY_API_KEY=... python3 -I src/scripts/direction_audit.py boards $W https://staging-api.stationly.co.uk   # trains vs picker
```

## Verification on staging (2026-12-04)
- **Picker sweep, before this last round:** 629 station-lines, 1,180 options, **1,180 correct, 0 wrong**.
- **Live boards after the inference fix:** 1,429 trains on the right board and 1 wrong (the King's
  Cross TfL mislabel above).
- **After the final deploy (seed `.3`, route-first bucketing):** sweep **1,179 of 1,180**. The one
  difference was Chalfont & Latimer (Metropolitan) inbound. The live survey read "Northbound" on real
  trains, which matches Chorleywood and Rickmansworth; the audit had said Westbound from station data,
  its weakest source. The live app was right. The audit now overrides it, and the seed and CSV are
  regenerated (`check` = 0). The served value is already correct through the survey layer.
- Syncer on staging loaded route sequences for 7 lines on first boot (one-time backfill).
- Not yet run after the final deploy: `boards` (trains vs picker).

## Code review fixes (2026-12-04, after the audit)
A review of both repos found 8 issues; all fixed, tested (backend 339/339, Syncer 214/214) and deployed to staging.
1. **Same-direction trains split across boards (Elizabeth/Overground).** Route-first placed most rows, but rows
   the route could not place used TfL's raw label, which at Liverpool Street is the reverse of the route's.
   Now `resolveRowDirections` (backend `predictionUtils.ts`, Syncer `ElizabethOvergroundPredictionSource`)
   checks live labels against the route-placed rows per line: agree = used, consistently reversed = flipped,
   mixed (Ilford) = not used (platform / uniformity / terminus passes decide).
2. **REST vs push disagreed for a lone direction-less train.** The backend's 4th inference step (the station's
   sign) had no Syncer twin. The backend leader now publishes the effective signs as `effectiveJson` on
   `app_config/direction_signs` (one write per change, only after the naming stamp); the Syncer follows it
   (`RouteDirectionResolver.directionForSign`) and `inferMissingDirections` has step 4.
3. **"This station" differed.** TfL's Elizabeth sequences use ids like `910GWCHAPXR`, `910GFRNDXR`,
   `910GABWDXR`, `910GWOLWXR`. Backend matched the whole station group, the Syncer only two twins. The Syncer
   now builds the same group (`RouteDirectionResolver.hereIds`, same group key as `DataCacheService.getGroupKey`).
4. **Performance.** The station group and decoded route are computed once per request (`stationHereIds`,
   memoised `cachedSequences`), not once per train.
5. **Survey learned from trains ending their run.** `learnSigns` skips them (as the audit script does).
6. **Failed naming stamp could restore old signs.** The survey is skipped, and the stamp retried, until the
   stamp has landed.
7. **Null branches in route data** are skipped on both sides (no crash).
8. **Syncer overwrote odd non-empty directions.** It now only fills a missing one, like the backend.

## Shipping order
1. Backend first. Its `NAMING_VERSION` bump makes clients re-resolve.
2. Syncer next.
3. App last.

Prod is the owner's call.
