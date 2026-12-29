# Public web status API

The three endpoints behind stationly.co.uk/status/, /strikes/ and the line pages.
Written 2026-12-09. The website side is documented in
`StationlyUI/docs/WEB_STATUS_AND_STRIKES.md`.

## Why these exist

The website shows live TfL information so it ranks in searches like "tube status",
"is there a tube strike today" and "is the 214 running". Every page ends with an ask
to install the app. These endpoints are what the pages read.

They are public: no `X-Stationly-Key`, mounted in `src/server.ts` outside the API-key
gate, like the waitlist POST and `/support-money/web`.

## Endpoints

| Endpoint | Source | Browser cache | Rate limit |
|---|---|---|---|
| `GET /api/v1/web/lines/status[?mode=tube]` | Line status cache (60s TfL TTL) | 30s | `RateLimitMiddleware.web` |
| `GET /api/v1/web/bus/status[?route=214][&summary=1]` | Bus status cache, memoised 15s | 30s | `web` |
| `GET /api/v1/web/strikes` | tfl.gov.uk/status-updates/strikes, scraped, cached 1h | 5 min | `web` |
| `GET /api/v1/web/rail/:crs` | `PredictionCache` (the apps' rail board), see below | 30s (15s when paused) | `web` |

`RateLimitMiddleware.web` allows 1500 requests per 15 minutes per visitor, in its
own bucket. The routes first shared the app's `lines` and `sdui` limiters (300).
That meant website traffic used up the app's allowance, and it keyed on `req.ip`,
which behind Cloudflare is the edge address: nginx sets no `real_ip`. So everyone
routed through one Cloudflare location shared one bucket, and about 10 open status
tabs could block a whole city. The web limiter keys on `CF-Connecting-IP`. A
client that reaches the origin directly could fake that header, but that only gets
it past this limit on cheap, cached endpoints. The app's limiters have the same
`req.ip` problem. That is older and is not fixed here.

Code: `src/controllers/webStatusController.ts`, `src/services/tflStrikesService.ts`,
plus `LineSeverityService.classify` and `LinePaletteService.darkHex`.

### lines/status

All rapid-transit modes (tube, elizabeth-line, overground, dlr, tram) or one with
`?mode=`. Each line has `tone` (green, amber, red), `rank` (worst first),
`displayStatus`, `reason`, `color` and `webSlug` (the /lines/ page it links to).

- `reason` is empty for Good Service. LineController puts safety slogans there,
  and those are not notices.
- `reason` has TfL's repeated "Piccadilly Line:" prefix removed (`stripLinePrefix`),
  because the card already shows the name.
- An unknown TfL severity is amber and ranks above Good Service, so a new kind of
  disruption is never buried at the bottom.

### bus/status

- No query: counts plus up to 100 disrupted routes (about 60 KB).
- `?route=214`: up to 12 matches, exact first, then the night route (N214), then
  partial matches. The query is cut to 8 characters.
- `?summary=1`: counts only, a few hundred bytes. The status and strikes pages and
  the London buses page use this. The full list loads only when someone opens the
  Buses tab.

The mapped list of all routes (about 700) is built at most once every 15 seconds
(`BUS_MEMO_MS`), whatever the request rate.

### strikes

TfL's strikes page is a Next.js app. `parseTflStrikesDocument` pulls the CMS
blocks out of the RSC payload, and `parseTflCmsBlock` turns them into sections,
each with paragraphs, groups (h3/h4 with a list) and items.

The response also has `windows`: each strike period with exact UTC times, parsed
from the "Strike dates" section by `parseStrikeWindow`. The website uses them to
answer "is there a strike today?" against the visitor's clock.

- TfL writes "12:00 Thursday 17 to 11:59 Friday 18 December 2026". Times are London
  time (GMT or BST is handled), and 11:59 is read as running to 12:00.
- A missing year comes from the month heading ("January 2027"). A start month
  after the end month means the start is in the previous year.
- Anything that does not match is dropped, never guessed. If TfL changes its
  wording, `windows` goes empty, the site falls back to showing the raw list, and
  the parser needs updating. Check `windows.length` after TfL edits the page.
- `windows` is worked out on every read, not stored, so older cached entries get it too.

Caching and failure handling:

- The cache is held in memory and in SQLite (`sync_metadata`, key
  `web_tfl_strikes_cache`), so a restart does not refetch.
- It refreshes at most hourly (`STRIKES_CACHE_TTL_MS`), with ETag and
  Last-Modified, so an unchanged page costs a 304.
- Single-flight: concurrent requests share one fetch.
- If a fetch fails or parses to nothing, the last good copy is served and TfL is
  not asked again for 5 minutes (`FAILURE_BACKOFF_MS`). Before this backoff, every
  request after the TTL retried TfL one after another, each waiting up to 10 seconds.
- With no copy at all it returns `available: false`, and the site keeps its static text.

### rail/:crs

Live departures for the website's station pages (stationly.co.uk/trains/<slug>/,
StationlyUI `docs/WEB_RAIL_STATIONS.md`). Behind the server flag
`nationalRail.web` (default off: 404). Added 2026-12-19, Phase 6 of
`docs/national-rail/PROJECT_PLAN.md`.

- `:crs` is the three-letter station code (`WAT`); 400 for anything else, 404
  for a code we do not have.
- 200 `{ station, asOf, ageSeconds, stale, coversUntil, messages, companies,
  departures }`. Each departure: `time` and `expected` as London clocks,
  `status` (ON_TIME, EXPECTED, DELAYED, CANCELLED, NO_REPORT), `destination`
  and `via` split from Darwin's name, `platform` (null until announced),
  `operator` (the served company name, as the apps show it), `coaches`,
  `type` (train, bus, ferry), `reason`, `stops`.
- `companies` are ordered as the apps order them (quarters of the board, then
  name), so tabs do not swap when one train leaves.
- Past 5 minutes old (`board.rail.statusMaxAgeMs` in the apps), `stale` is true,
  every live word but "Cancelled" is dropped, and trains whose time has passed
  leave (cancellations stay). Same rules as core `RailBoard.rows`.
- 503 with `no-store` when there is nothing to show. Never an empty board,
  which would claim there are no trains.

**What a page view can cost** (`WebRailService`):
1. A board younger than 150 s (`RailBoardService.MAX_AGE_MS`) is served from
   memory. Stations someone follows in the app are kept that fresh by the
   Syncer, so they cost nothing extra.
2. Older or missing: one LDBWS board fetch per station at a time (shared by
   everyone asking), and only while the worker's hourly budget lasts:
   `WEB_RAIL_FETCHES_PER_HOUR`, default 600, burst 30; `0` means cache only.
   A fetch is one to five LDBWS calls (`RailBoardService.fetchWith`).
3. Over budget, or the fetch failed: the last board held, with `stale: true`,
   while the cache keeps it (10 min). Otherwise 503.

The per-visitor limit keys on `CF-Connecting-IP`, which a client reaching the
origin directly can forge, so the hourly budget is what really caps the cost.
600 an hour is well under the 5,000 requests an hour NRE's Developer
Guidelines allow for light automated use.

**Licence** (NRE Developer Guidelines v06.01): times are passed on as Darwin
gives them, and the page shows "Powered by National Rail Enquiries" with a link
under the board. See StationlyUI `docs/WEB_RAIL_STATIONS.md`.

Code: `src/controllers/webRailController.ts`,
`src/services/nationalRail/webRailService.ts`. Tests:
`src/tests/webRail.test.ts` (in `npm test`). The station facts the pages are
built from come from `src/scripts/exportWebRailStations.ts`
(`webRailStations.ts`).

## Load: what protects the server

1. **TfL is never hit per visitor.** Lines and buses read the shared status cache,
   which the Syncer and the 60s TTL keep warm. Strikes are fetched at most once an
   hour.
2. **The work is small per request.** The bus list is memoised, and the pages
   fetch counts instead of the 60 KB list.
3. **Browsers cache** for 30 seconds (live) or 5 minutes (strikes). The status page
   polls once a minute and only while the tab is visible.
4. **Edge cache (owner step, not done yet).** The headers already include
   `s-maxage` and `stale-if-error`. Cloudflare does not cache JSON by default:
   responses currently show `cf-cache-status: DYNAMIC`. To turn it on, add a
   Cloudflare Cache Rule:
   - When: hostname is `api.stationly.co.uk` and the URI path starts with `/api/v1/web/`
   - Then: Eligible for cache, edge TTL "use cache-control header if present"
   - Cache key: include the query string (`?route=`, `?summary=`, `?mode=` differ)

   After that, a traffic spike reaches the origin about once per 30 seconds per
   Cloudflare location. Check it with
   `curl -sI https://api.stationly.co.uk/api/v1/web/lines/status | grep cf-cache-status`:
   the first request shows MISS, a repeat shows HIT.

## Tests

`src/tests/webStatus.test.ts`, part of `npm test`. It covers the window parser
(GMT, BST, month and year rollover, a year from the heading, refusing bad wording),
section filtering, severity classification and prefix stripping.

## Robustness (final review, 2026-12-09)

- **An empty cache gives 503, not "Good service".** If TfL fails while the cache
  is empty, the endpoint returns 503 with `no-store`. It used to return 200
  saying "Good service on all lines", and that was cached publicly.
- **Missing lines force a refresh.** The web routes pass every known line id to
  `ensureLineStatuses` (as LineAlertService does), so lines missing after a
  restart are fetched. Buses included.
- **No TfL call per visitor during an outage.** After a failed refresh, the web
  routes serve the cache for 60s without calling TfL (`WEB_REFRESH_BACKOFF_MS`).
  `ensureLineStatuses` itself still retries on every call after a failure. That
  is older, and it affects only the app's own routes.
- **An empty bus list is never memoised.**
- **`checkedAt` is sent** with lines/status, so the site can show when the data
  was last checked, not when a status last changed.

## Deploy state (2026-12-09)

- Staging runs this version, deployed from the uncommitted working tree with
  `.scripts/staging_deploy.sh`.
- Production does not have it yet; it returns 401 on these paths. See "Going to
  production" in `StationlyUI/docs/WEB_STATUS_AND_STRIKES.md`.
