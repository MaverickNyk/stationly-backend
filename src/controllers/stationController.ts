import { Request, Response } from 'express';
import { db } from '../config/firebase';
import { TflApiClient, UnknownStationError, TflUnavailableError } from '../client/TflApiClient';
import { SubscriptionService } from '../services/subscriptionService';
import { Station, StationPredictionResponse, LinePredictions, DirectionPredictions } from '../models';
import { DataCacheService } from '../services/dataCacheService';
import { isRailMode, RailStation } from '../models/railStation';
import { NationalRailSelection } from '../services/nationalRailSelection';
import { RailBoardService, RailUnavailableError, RailUnknownStationError } from '../services/nationalRail/railBoardService';
import { RailIndexTwins, RailStationService } from '../services/railStationService';
import { RailDataReplica } from '../services/nationalRail/railDataReplica';
import { RailInterchangeIndex, TflStop } from '../services/nationalRail/railInterchange';
import { RailStationOperators } from '../services/nationalRail/railStationOperators';
import { RailStationReach } from '../services/nationalRail/railStationReach';
import { withoutTflRun } from '../services/nationalRail/tflRunTrains';
import { RAIL_OFF_BODY, RailSwitch, RailSwitchedOffError } from '../services/nationalRail/railSwitch';
import { TFL_LINE_COLORS } from '../utils/tflUtils';
import { getIconUrl } from '../utils/formatters';
import { nowMs } from '../utils/timestamps';
import { PredictionSourceFactory } from '../services/predictionSources/PredictionSourceFactory';
import { PredictionCache } from '../services/predictionCache';
import { StationStreamHub } from '../services/stationStreamHub';
import { FeatureFlagService } from '../services/featureFlagService';
import { StationStatusService } from '../services/stationStatusService';
import { parseClientIdentity } from '../services/appReleaseService';
import { optionalUid } from '../middleware/optionalUser';
import { readNaptan, aliasDisplayName } from '../services/predictionSources/predictionUtils';

/** Which rows to mark "Closed now". Costs nothing unless the caller has the feature and something is closed. */
async function closedLabeller(req: Request, res: Response, mode: string | undefined): Promise<(s: any, distance: string | undefined) => string | undefined> {
    const platform = parseClientIdentity(req.headers['x-stationly-client'] as string).platform;
    // The caller's account counted, as every gate does (FEATURE_FLAGS.md, "Some
    // people first"): a listed account sees "Closed now" here as on its boards.
    const uid = await optionalUid(req);
    res.set('Vary', 'Authorization, X-Stationly-Client');
    if (uid) res.set('Cache-Control', 'private, no-cache');
    const closed = FeatureFlagService.isOn('stationStatus.show', platform as any, process.env, uid) ? await StationStatusService.closedIds() : new Set<string>();
    if (closed.size === 0) return (_s, distance) => distance;
    const hubs = new Set([...closed].map(id => DataCacheService.getStationById(id)).filter(Boolean).map(s => DataCacheService.getHubId(s!)));
    return (s, distance) => {
        const hub = DataCacheService.getHubId(s);
        if (!hubs.has(hub)) return distance;
        // Only if every stop here of this mode is: a bus stop's other pole may be open.
        const here = DataCacheService.stationsInGroup(hub).filter(m => !mode || DataCacheService.stationServesMode(m, mode));
        const all = here.length > 0 && here.every(m => closed.has(m.naptanId || (m as any).id));
        return all ? ['Closed now', distance].filter(Boolean).join(' · ') : distance;
    };
}

/** TfL modes served at a TfL doc, for National Rail's "Also here". */
const twinModes = (tflId: string): string[] =>
    Object.keys(DataCacheService.getStationById(tflId)?.modes ?? {});

/**
 * TfL modes served anywhere in a TfL doc's station, for the TfL-only rule:
 * Gunnersbury's rail stop (910GGNRSBRY) and its Tube stop (940GZZLUGBY) share
 * TfL's station code (icsCode 1000094). Not [DataCacheService.stationsInGroup],
 * which goes by each stop's own id first and keeps the two apart. Only asked
 * for stations whose trains are all TfL's, so the scan is rare.
 */
let icsModesMemo: { key: string; modes: Map<string, string[]> } | null = null;
const twinGroupModes = (tflId: string): string[] => {
    const ics = (DataCacheService.getStationById(tflId) as any)?.icsCode;
    if (!ics) return twinModes(tflId);
    // Kept while TfL's stops are the same build; nearby asks again on every request.
    const key = RailInterchangeIndex.builtKey();
    if (icsModesMemo?.key !== key) icsModesMemo = { key, modes: new Map() };
    const held = icsModesMemo.modes.get(ics);
    if (held) return held;
    const modes = new Set<string>();
    for (const t of DataCacheService.getAllStations()) {
        if ((t as any).icsCode === ics) for (const m of Object.keys(t.modes ?? {})) modes.add(m);
    }
    const out = [...modes];
    icsModesMemo.modes.set(ics, out);
    return out;
};

/** TfL's stops as `RailInterchange` needs them: only built every few hours (`RailInterchangeIndex`). */
const tflStops = (): TflStop[] => DataCacheService.getAllStations().map(t => ({
    commonName: t.commonName, lat: t.lat, lon: t.lon, modes: Object.keys(t.modes ?? {}),
    // What a saved board holds: the hub it was picked as, and the stop itself (boards from before hubs).
    ids: [...new Set([DataCacheService.getHubId(t), t.naptanId].filter((id): id is string => typeof id === 'string' && id.length > 0))],
}));

/**
 * The TfL ids at each National Rail station for the station list, worked out
 * once a build of the TfL stops and of the stations (`RailInterchange.twinIds`).
 */
let railTwinsMemo: { key: string; map: Map<string, string[]>; tflOnly: Set<string> } | null = null;

/**
 * How long after a change to the stations' companies the list waits before
 * using them: longer than one timetable apply (seconds to minutes) and than a
 * worker that does not sync takes to reread SQLite (10 minutes). Until then
 * the last whole list is served, or none (PR #214 review: production's first
 * apply comes in several batches, and a phone keeps a list with pairs a week).
 */
export const RAIL_TWINS_SETTLE_MS = 15 * 60_000;

/** Whether the pairs may be worked out again now: no change to the companies for [RAIL_TWINS_SETTLE_MS]. */
export function railTwinsSettled(changedAt: number, now: number): boolean {
    return changedAt === 0 || now - changedAt >= RAIL_TWINS_SETTLE_MS;
}

function railIndexTwins(): RailIndexTwins | undefined {
    const interchange = RailInterchangeIndex.get(tflStops);
    // TfL's stops not loaded yet (a worker starting): the plain list. Phones keep
    // it for a week, so a half one (only the stations' own twins) would hide the
    // Tube's for that long; the plain one is replaced as soon as it changes.
    if (RailInterchangeIndex.builtSize() === 0) return undefined;
    // Nor while no station's companies are held (a worker before its copy is
    // read, a project before its first timetable): every pair would be left
    // out, and phones keep the list (PR #208 review).
    if (RailStationOperators.size() === 0) return undefined;
    const key = `${RailInterchangeIndex.builtKey()}|${RailStationService.versionKey()}|${RailStationOperators.stamp()}`;
    // A timetable being applied: keep the last whole list, or none yet (the
    // plain list, kept five minutes by phones' servers and an hour by phones).
    if (railTwinsMemo?.key !== key && !railTwinsSettled(RailDataReplica.changedAt(), Date.now())) {
        if (!railTwinsMemo) return undefined;
        const held = railTwinsMemo;
        return { key: held.key, of: id => held.map.get(id), tflOnly: id => held.tflOnly.has(id) };
    }
    if (railTwinsMemo?.key !== key) {
        // Only where a company other than TfL's own calls (owner, 2026-12-26):
        // Clapham High Street's trains are all London Overground, so "National
        // Rail at Clapham High Street" would offer the Overground board again.
        // A station whose companies are not known yet is left out until they are.
        // Left out BEFORE pairing, so a stop at such a station can still pair with
        // another within 500 m. Every worker holds the same records, so the
        // same list (one ETag).
        // Each station's companies read once, for the pairs and for the
        // stations left out of the list altogether.
        const withOps = RailStationService.all().map(s => ({ s, ops: RailStationOperators.of(s.id) }));
        const map = interchange.twinIds(withOps.filter(x => hasOwnRailCompany(x.ops)).map(x => x.s));
        const tflOnly = new Set(withOps
            .filter(x => NationalRailSelection.onlyTflModes(x.s, x.ops, twinModes, twinGroupModes) !== null)
            .map(x => x.s.id));
        railTwinsMemo = { key, map, tflOnly };
    }
    const memo = railTwinsMemo;
    return { key, of: id => memo.map.get(id), tflOnly: id => memo.tflOnly.has(id) };
}

/** Whether a company other than TfL's own (tflRunTrains.ts) calls at a station, from its known companies. */
export function hasOwnRailCompany(operators: string[]): boolean {
    return withoutTflRun(operators).length > 0;
}

function formatDistance(meters: number): string {
    const miles = meters / 1609.34;
    return miles < 0.1 ? `${meters}m` : `${miles.toFixed(1)} mi`;
}

function isBusStation(s: any): boolean {
    return s.modes && Object.keys(s.modes).includes('bus');
}

function lineTags(s: any, mode?: string): string[] | undefined {
    const modeData = mode ? s.modes?.[mode] : null;
    if (!modeData?.lines) return undefined;
    const colors = Object.keys(modeData.lines)
        .map((id: string) => TFL_LINE_COLORS[id])
        .filter((c): c is string => Boolean(c));
    return colors.length > 0 ? colors : undefined;
}

export class StationController {
    /**
     * @swagger
     * /stations/resolve:
     *   get:
     *     summary: Resolve exact stop from station group
     *     description: |
     *       Given the representative naptanId of a grouped station, plus a mode / line / direction,
     *       returns the exact physical stop (naptanId) within that group that serves the route.
     *       Used after the user has selected a grouped station, a line, and a direction.
     *     tags: [Stations]
     *     parameters:
     *       - { in: query, name: station,   required: true,  schema: { type: string } }
     *       - { in: query, name: mode,      required: true,  schema: { type: string } }
     *       - { in: query, name: line,      required: true,  schema: { type: string } }
     *       - { in: query, name: direction, required: true,  schema: { type: string } }
     *     responses:
     *       200:
     *         description: "{ naptanId: string }"
     */
    static resolveStation(req: Request, res: Response) {
        const { station, mode, line, direction } = req.query as Record<string, string>;
        if (!station || !mode || !line || !direction) {
            return res.status(400).json({ error: "station, mode, line and direction are required" });
        }
        // National Rail: its own index, one fetchable id per station.
        if (isRailMode(mode)) {
            if (!RailSwitch.on()) return res.status(503).json(RAIL_OFF_BODY);
            // An empty index is a backend still loading its stations, never "no
            // such station": a worker that does not sync can be ready with none
            // (code review, 2026-12-22). Every rail lookup answers 503 then.
            if (!RailStationService.loaded()) {
                return res.status(503).json({ error: "Station cache not ready", message: "Cannot resolve a stop yet. Retry shortly.", station });
            }
            const hit = NationalRailSelection.resolve(station);
            return hit ? res.json(hit) : res.status(404).json({ error: "Station not found", message: `No National Rail station '${station}'.`, station });
        }
        // Refuse to answer from an unloaded cache.
        //
        // Every other station route already guards on `getIsReady` and falls
        // back to Firestore; this one did not, and used to get away with it:
        // `resolveStation` returns its INPUT when it can find no group, and the
        // input was a stop id, so an empty cache produced an accidentally
        // correct answer.
        //
        // That stopped being true when clients started sending the HUB. An
        // empty cache would now return `{ naptanId: "490G00008805" }` with a
        // 200 — not an error the caller can detect, but a confident wrong
        // answer, saved as a board's fetch key and empty forever. A restart is
        // exactly when this window is open, and restarts are routine.
        if (!DataCacheService.getIsReady()) {
            return res.status(503).json({
                error: "Station cache not ready",
                message: "Cannot resolve a stop yet. Retry shortly.",
                station,
            });
        }
        const naptanId = DataCacheService.resolveStation(station, mode, line, direction);
        // Never hand back something that is not a stop. `resolveStation` echoes
        // its input for an id it does not know, which for a hub means a board
        // that can never fetch anything.
        if (naptanId === station && !DataCacheService.stationsInGroup(station)
                .some(m => (m.naptanId || (m as any).id) === naptanId)) {
            return res.status(404).json({
                error: "Station not found",
                message: `No stop found for '${station}' on ${line} ${direction}.`,
                station,
            });
        }
        return res.json({ naptanId });
    }

    /**
     * @swagger
     * /stations/subscribed-ids:
     *   get:
     *     summary: Get Subscribed Station IDs
     *     tags: [Stations]
     *     responses:
     *       200:
     *         description: List of subscribed Naptan IDs
     */
    static getSubscribedStationIds(req: Request, res: Response) {
        if (!SubscriptionService.getIsReady()) {
            console.log("PRED: ⚠️ Subscription registry not yet ready, serving empty list.");
            return res.json([]);
        }
        const ids = SubscriptionService.getSubscribedStationIds();
        return res.json(ids);
    }

    /** Station closures, for our apps. Not @swagger: that would publish it. */
    static async getStationStatus(req: Request, res: Response) {
        const ids = String(req.query.ids ?? '').split(',').map(x => x.trim()).filter(x => /^[A-Za-z0-9]{5,20}$/.test(x)).slice(0, 50);
        return res.json(await StationStatusService.notices([...new Set(ids)]));
    }

    /**
     * The train companies that serve a National Rail station: all of them, not
     * only those on its board right now, for the station's "Companies" choice
     * (RailStationOperators says where the list comes from). Not @swagger: an
     * app endpoint. `{ id, operators: ["GN", "GR", ...] }`.
     */
    static async getStationOperators(req: Request, res: Response) {
        const naptanId = String(req.params.naptanId || '').trim().toUpperCase();
        if (!RailBoardService.isRailId(naptanId)) {
            return res.status(400).json({ error: "Not a National Rail station", naptanId });
        }
        if (!RailSwitch.on()) return res.status(503).json(RAIL_OFF_BODY);
        if (!RailStationService.loaded()) {
            return res.status(503).json({ error: "Station cache not ready", message: "Retry shortly.", naptanId });
        }
        // Caught here: Express 4 drops a rejected handler, and an unhandled
        // rejection ends the worker (backend code review, 2026-12-25).
        try {
            const station = RailStationService.get(naptanId);
            if (!station) return res.status(404).json({ error: "Station not found", message: `No National Rail station '${naptanId}'.`, naptanId });
            // The companies whose trains its board shows: not TfL's own, which
            // rail boards leave out (tflRunTrains.ts), so "Trains to show" never
            // offers one whose trains never come.
            const operators = withoutTflRun(RailStationOperators.of(station.id));
            res.set('Cache-Control', 'private, max-age=600');
            return res.json({ id: station.id, operators });
        } catch (error) {
            console.error('Error reading rail station operators:', error);
            return res.status(500).json({ error: "Could not read the station's operators", naptanId });
        }
    }

    /**
     * Every National Rail station's place (RailStationService.index), for the
     * home banner's nearby stations: the phone works out the nearest itself, so
     * no location is sent. The same for everyone, cached a day; Express answers
     * a matching If-None-Match with 304. Not @swagger: an app endpoint.
     */
    static getRailIndex(req: Request, res: Response) {
        if (!RailSwitch.on()) return res.status(503).json(RAIL_OFF_BODY);
        if (!RailStationService.loaded()) {
            return res.status(503).json({ error: "Station cache not ready", message: "Retry shortly." });
        }
        const twins = railIndexTwins();
        // Without the TfL pairs yet (a worker starting, no timetable applied): kept
        // five minutes, not a day, so the full list follows soon (PR #208 review).
        res.set('Cache-Control', twins ? 'public, max-age=86400' : 'public, max-age=300');
        return res.json(RailStationService.index(twins));
    }

    /**
     * Where a National Rail station's trains go directly, from the timetable
     * rather than the board of the moment (RailStationReach), for the
     * "Where are you going?" step. `confident` says whether a station missing
     * from `to` can be called "no direct trains". Not @swagger: an app endpoint.
     * `{ id, crs, to: ["9100...", ...], top, weights, confident, coverage }`.
     */
    static async getStationReach(req: Request, res: Response) {
        const naptanId = String(req.params.naptanId || '').trim().toUpperCase();
        if (!RailBoardService.isRailId(naptanId)) {
            return res.status(400).json({ error: "Not a National Rail station", naptanId });
        }
        if (!RailSwitch.on()) return res.status(503).json(RAIL_OFF_BODY);
        if (!RailStationService.loaded()) {
            return res.status(503).json({ error: "Station cache not ready", message: "Retry shortly.", naptanId });
        }
        try {
            const station = RailStationService.get(naptanId);
            if (!station) return res.status(404).json({ error: "Station not found", message: `No National Rail station '${naptanId}'.`, naptanId });
            // From the timetable held in memory: no Firestore read, no National Rail call.
            const reach = RailStationReach.get(station.id);
            // The suggestions, as search shows a station (its code, the Tube, an
            // airport, how far), big stations to change at first (owner,
            // 2026-12-25). Ranked from the thirty places the most trains go, not
            // only the busiest twelve, so a big junction fewer trains reach still shows.
            const top = NationalRailSelection.suggestions(station, reach.weights, twinModes, {
                operatorsOf: id => RailStationOperators.of(id),
                modesNear: (st: RailStation) => RailInterchangeIndex.get(tflStops).modesNear(st),
                reachSizeOf: id => RailStationReach.sizeOf(id),
                // Tube-only stations' Tube is at the twin's whole TfL station, as in search.
                groupModes: twinGroupModes,
            });
            res.set('Cache-Control', 'private, max-age=600');
            return res.json({ id: station.id, crs: station.crs, ...reach, top });
        } catch (error) {
            // Express 4 drops a rejected handler, and an unhandled rejection ends the worker.
            console.error('Error reading rail station reach:', error);
            return res.status(500).json({ error: "Could not read where the station's trains go", naptanId });
        }
    }

    /**
     * @swagger
     * /stations/predictions/{naptanId}:
     *   get:
     *     summary: Get Station Predictions
     *     tags: [Stations]
     */
    static async getStationPredictions(req: Request, res: Response) {
        const { naptanId } = req.params;
        const { skipRefresh } = req.query;
        try {
            const predictions = await StationController.fetchPredictions(naptanId, skipRefresh === 'true');
            return res.json(predictions);
        } catch (error) {
            // A bad id is the caller's problem, not ours — 404 it rather than
            // returning 200 with an empty board named "Unknown Station", which
            // is indistinguishable from a real station outside service hours.
            // Nothing was cached, because the throw happened before broadcast().
            if (error instanceof UnknownStationError) {
                return res.status(404).json({
                    error: "Station not found",
                    message: `TfL does not recognise naptanId '${naptanId}'.`,
                    naptanId,
                });
            }
            if (error instanceof RailSwitchedOffError) {
                return res.status(503).json({ ...RAIL_OFF_BODY, naptanId });
            }
            if (error instanceof RailUnknownStationError) {
                return res.status(404).json({
                    error: "Station not found",
                    message: `No National Rail station '${naptanId}'.`,
                    naptanId,
                });
            }
            if (error instanceof RailUnavailableError) {
                return res.status(503).json({
                    error: "Upstream unavailable",
                    message: "Could not reach National Rail for this station. Please retry shortly.",
                    naptanId,
                });
            }
            // Upstream is down — say so, rather than returning 200 with an
            // empty board. An empty board is a CLAIM ("no trains here") and is
            // indistinguishable from a genuinely quiet station at 3am.
            if (error instanceof TflUnavailableError) {
                return res.status(503).json({
                    error: "Upstream unavailable",
                    message: "Could not reach TfL for this station. Please retry shortly.",
                    naptanId,
                });
            }
            console.error(`Error fetching predictions for ${naptanId}:`, error);
            return res.status(500).json({ error: "Failed to fetch predictions" });
        }
    }

    /**
     * Cache-then-TfL tiering for a single station. Public because the WebSocket
     * stream calls it directly to warm a cold station on subscribe — sharing
     * this method (rather than forking the logic) is what makes a stream
     * prefetch and a concurrent REST request collapse into ONE TfL call.
     */
    static async fetchPredictions(naptanId: string, skipRefresh = false): Promise<StationPredictionResponse> {
        // National Rail first: a `9100…` id is always rail and must never reach
        // the TfL tiers below (RailBoardService explains why).
        if (RailBoardService.isRailId(naptanId)) return RailBoardService.board(naptanId, skipRefresh);

        // Tier -1 — a HUB id is not a stop, and must not be answered as one.
        //
        // Clients key a saved board on the StopArea (`490G…`), so a hub id can
        // reach here whenever the per-direction resolve did not happen — the
        // client's `/stations/resolve` call catches its own network errors and
        // falls back to the id it was given.
        //
        // TfL does not 404 a StopArea, so without this the request succeeded
        // and returned a 200 carrying no departures and the name "Unknown
        // Station" — measured. That is the exact failure the 404 branch in
        // `getStationPredictions` exists to prevent: an empty board is a CLAIM
        // ("no trains here") and is indistinguishable from a genuinely quiet
        // stop at 3am, so the board would sit empty forever with nothing
        // logged.
        //
        // A single-member group resolves exactly and is served. A multi-pole
        // group is REFUSED rather than guessed: the poles are opposite sides of
        // one road, and serving the wrong one is worse than serving nothing —
        // it is the precise failure the per-direction naptan exists to prevent.
        const members = DataCacheService.stationsInGroup(naptanId);
        const isStop = members.some(m => (m.naptanId || (m as any).id) === naptanId);
        if (!isStop && members.length === 1) {
            naptanId = members[0].naptanId || (members[0] as any).id || naptanId;
        } else if (!isStop && members.length > 1) {
            throw new UnknownStationError(naptanId);
        }

        // Tier 0 — the negative cache. An id TfL 404'd in the last few minutes
        // is refused from memory. Without this, every repeat of a dead id is a
        // fresh TfL call — the old fake-200 entry used to absorb them by
        // accident. Checked before skipRefresh so a dead id 404s even there.
        if (PredictionCache.isUnknown(naptanId)) throw new UnknownStationError(naptanId);

        // Tier 1 — the SHARED prediction cache. Populated both by our own TfL
        // fetches below AND by the Syncer's pushes (which already pull every
        // subscribed station every ~30s for the FCM/stream fan-out). That's the
        // saving: for any subscribed station, this usually hits and TfL is
        // never called. Freshness is asserted at read time, so a lapsed entry
        // is never served.
        //
        // Replaces the old SQLite `station_preds` table — see
        // services/predictionCache/README.md for why this is memory-only.
        const cached = PredictionCache.getFresh(naptanId);
        if (cached) return cached;

        if (skipRefresh) {
            return {
                stationId: naptanId,
                lines: {},
                lastUpdatedTime: nowMs()
            } as any;
        }

        // Tier 2 — miss or stale → fetch from TfL, write back so the next
        // caller AND any WebSocket subscriber of this station benefit.
        // Stations nobody has subscribed to are only ever populated this way,
        // since the Syncer doesn't poll them.
        //
        // getOrFetch, not a bare fetch: concurrent requests for the same cold
        // station share ONE TfL call instead of each starting their own. That
        // matters precisely when traffic spikes — same single-flight pattern as
        // LineController.inFlightStatusRefresh.
        try {
            return await PredictionCache.getOrFetch(
                naptanId,
                () => StationController.fetchPredictionsFromTfl(naptanId),
            );
        } catch (error) {
            // Feed the negative cache so the next request stops at tier 0.
            // Marked here, not in TflApiClient — the client stays cache-unaware.
            if (error instanceof UnknownStationError) PredictionCache.markUnknown(naptanId);
            throw error;
        }
    }

    private static async fetchPredictionsFromTfl(naptanId: string): Promise<StationPredictionResponse> {
        console.log(`PRED: 📡 Fetching live signals for ${naptanId}...`);

        // 1. Start the countdown arrivals fetch — every source builds from or
        //    falls back to them. Not awaited here: board sources overlap
        //    their own board calls with it.
        // Sources await this promise wherever they consume it, so the fetch
        // overlaps their own board calls — that overlap is why it is passed as a
        // promise rather than awaited here.
        const rawArrivals = TflApiClient.getArrivalsForStation(readNaptan(naptanId));

        // A transient TfL failure is downgraded to an empty list for the SOURCES
        // — ElizabethOvergroundPredictionSource awaits arrivals unconditionally
        // even though its real board comes from ArrivalDepartures, so letting
        // the rejection through would blank a board we successfully built.
        // The failure is remembered instead, and acted on after the build.
        //
        // A 404 still propagates: that one is a fact about the station, not a
        // transport failure.
        let arrivalsFailed = false;
        const arrivalsPromise: Promise<any[]> = rawArrivals.catch((err) => {
            if (err instanceof UnknownStationError) throw err;
            arrivalsFailed = true;
            return [];
        });
        // Without a handler attached at creation, a 404 rejection between here
        // and the `await` below surfaces as an unhandled rejection. This does
        // not swallow it — `await arrivalsPromise` still throws.
        arrivalsPromise.catch(() => { });

        // 2. One source per station, picked from its locally-stored mode set:
        //    pure elizabeth-line/overground stations get the rail-style
        //    departures board, everything else keeps the arrivals path.
        const station = DataCacheService.getStationById(naptanId);
        const source = PredictionSourceFactory.forStation(station);
        console.log(`PRED: 🔀 ${naptanId} → ${source.name} (local modes: ${station ? Object.keys(station.modes || {}).join(',') || 'none' : 'not in local db'})`);
        const lines = await source.buildStationPredictions({ naptanId, station, arrivals: arrivalsPromise });
        const arrivals = await arrivalsPromise;

        // 3. Sort predictions by ETA
        Object.values(lines).forEach((line: LinePredictions) => {
            Object.values(line.dirs).forEach((dir: DirectionPredictions) => {
                dir.preds.sort((a, b) => new Date(a.eta).getTime() - new Date(b.eta).getTime());
            });
        });

        // An error is not data. If TfL never answered AND we built nothing from
        // any other source, there is nothing worth keeping — so refuse before
        // the broadcast below, which would otherwise write an empty board into
        // the shared cache with a fresh `lut` (overwriting good data) and push
        // "no service here" to every subscriber of this station.
        //
        // Guarded on `lines` being empty so a station whose board came from
        // ArrivalDepartures still serves normally when only arrivals failed.
        if (arrivalsFailed && Object.keys(lines).length === 0) {
            throw new TflUnavailableError(naptanId);
        }

        const payload = {
            id: naptanId,
            name: aliasDisplayName(naptanId) || arrivals[0]?.stationName || station?.commonName || "Unknown Station",
            lut: new Date().toISOString(),
            lines
        };
        StationStreamHub.broadcast(naptanId, payload, 'rest');
        return payload;
    }

    /**
     * @swagger
     * /stations/line/{lineId}:
     *   get:
     *     summary: Get Stations by Line
     *     description: Returns all stations on a given line. Served from in-memory cache (backed by SQLite). Falls back to Firestore if cache is not yet ready.
     *     tags: [Stations]
     *     parameters:
     *       - in: path
     *         name: lineId
     *         required: true
     *         schema: { type: string }
     *     responses:
     *       200:
     *         description: List of stations on the line.
     */
    static async getStationsByLine(req: Request, res: Response) {
        const { lineId } = req.params;
        try {
            let stations = DataCacheService.getStationsByLine(lineId);

            // Fallback if cache not ready
            if (stations.length === 0 && !DataCacheService.getIsReady()) {
                const snapshot = await db.collection('stations')
                    .where('searchKeys', 'array-contains', lineId)
                    .get();

                stations = snapshot.docs.map(doc => {
                    const data = doc.data() as any;
                    return {
                        id: doc.id,
                        label: data.commonName || data.name || doc.id,
                        ...data
                    };
                });
            }

            const sduiOptions = stations.map(s => ({
                id: s.id || s.naptanId,
                label: s.commonName || s.label || (s as any).name || s.id,
                iconUrl: (s.modes && Object.keys(s.modes).includes('bus')) ? getIconUrl('bus') : null,
                color: null
            }));

            return res.json(sduiOptions);
        } catch (error) {
            return res.status(500).json({ error: "Failed to fetch stations" });
        }
    }

    /**
     * @swagger
     * /stations/search:
     *   get:
     *     summary: Search or Discover Nearby Stations
     *     description: |
     *       Unified station search endpoint served from the in-memory cache (backed by SQLite).
     *       - **Text search**: Pass `searchKey` to search by name or NaPTAN ID. Supports fuzzy matching.
     *       - **Nearby search**: Pass `lat` + `lon` to get all stations sorted by proximity.
     *         Also aliased at `/stations/nearby`.
     *     tags: [Stations]
     *     parameters:
     *       - in: query
     *         name: searchKey
     *         schema: { type: string }
     *         description: Station name or NaPTAN ID (supports fuzzy spelling).
     *       - in: query
     *         name: lat
     *         schema: { type: number }
     *       - in: query
     *         name: lon
     *         schema: { type: number }
     *       - in: query
     *         name: mode
     *         schema: { type: string }
     *         description: Optional mode filter (e.g. tube, bus).
     *     responses:
     *       200:
     *         description: List of matching stations as SDUI dropdown options.
     */
    static async searchStations(req: Request, res: Response) {
        const { searchKey, lat, lon, mode } = req.query;
        const modeFilter = mode ? String(mode) : undefined;
        // National Rail is a separate provider (CONTRACT.md §3.2): dispatched
        // before any TfL search, so neither side can see the other's stations.
        if (isRailMode(modeFilter)) {
            if (!RailSwitch.on()) return res.status(503).json(RAIL_OFF_BODY);
            // Not "no stations near you": not loaded yet (resolve above).
            if (!RailStationService.loaded()) {
                return res.status(503).json({ error: "Station cache not ready", message: "Cannot search stations yet. Retry shortly." });
            }
            try {
                const rows = NationalRailSelection.search(req.query, twinModes, {
                    operatorsOf: id => RailStationOperators.of(id),
                    groupModes: twinGroupModes,
                    modesNear: st => RailInterchangeIndex.get(tflStops).modesNear(st),
                    reachSizeOf: id => RailStationReach.sizeOf(id),
                });
                return res.json(rows);
            } catch (error) {
                console.error('Error searching rail stations:', error);
                return res.status(500).json([]);
            }
        }

        try {
            const label = await closedLabeller(req, res, modeFilter);
            // ── Text search ────────────────────────────────────────────────────────
            if (searchKey && !String(searchKey).includes('{')) {
                let stations: any[] = DataCacheService.searchStationsByQuery(
                    String(searchKey),
                    modeFilter ? (s => DataCacheService.stationServesMode(s, modeFilter)) : undefined,
                );

                // Apply mode filter so e.g. bus mode doesn't return tube stations
                if (modeFilter) {
                    stations = stations.filter(s => DataCacheService.stationServesMode(s, modeFilter));
                }

                // Cold-start: cache not ready yet — fall back to Firestore
                if (stations.length === 0 && !DataCacheService.getIsReady()) {
                    console.log(`CACHE: ⚪ Cache not ready for '${searchKey}', querying Firestore`);
                    const snapshot = await db.collection('stations')
                        .where('searchKeys', 'array-contains', String(searchKey))
                        .get();
                    stations = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    if (modeFilter) {
                        stations = stations.filter(s => DataCacheService.stationServesMode(s, modeFilter));
                    }
                }

                // Attach distances if caller supplied a location, then sort nearest-first
                const userLat = lat !== undefined ? Number(lat) : NaN;
                const userLon = lon !== undefined ? Number(lon) : NaN;
                // How well each matches first (the station named before one that
                // only contains the letters), then nearest, or A to Z.
                const tier = new Map<any, number>(stations.map(s => [s, DataCacheService.matchTier(s, String(searchKey))]));
                const byTier = (a: any, b: any) => (tier.get(a) ?? 3) - (tier.get(b) ?? 3);
                if (!isNaN(userLat) && !isNaN(userLon)) {
                    stations = stations.map(s => {
                        if (!(s.lat && s.lon)) return s;
                        const withDistance = { ...s, distance: DataCacheService.haversineMeters(userLat, userLon, s.lat, s.lon) };
                        tier.set(withDistance, tier.get(s) ?? 2);
                        return withDistance;
                    });
                    stations.sort((a, b) => byTier(a, b) || (a.distance ?? 999999) - (b.distance ?? 999999));
                } else {
                    stations.sort((a, b) => byTier(a, b) || (a.commonName || '').localeCompare(b.commonName || ''));
                }

                const grouped = DataCacheService.groupStations(stations);
                // The HUB, not the representative pole. `groupStations` already
                // folds the poles into one row; returning the representative's
                // naptan then handed the client an id that (a) is one of its own
                // members, so a board and a stop are indistinguishable, and
                // (b) is not stable — the representative is picked by distance
                // to the caller, so searching the same stop from either side of
                // the road produced a different id and therefore a different
                // saved board. See DataCacheService.getHubId.
                return res.json(grouped.slice(0, 50).map(s => ({
                    id: DataCacheService.getHubId(s),
                    label: s.commonName || s.label || s.id,
                    iconUrl: isBusStation(s) ? getIconUrl('bus') : null,
                    secondaryLabel: label(s, s.distance !== undefined ? formatDistance(s.distance) : undefined),
                    tags: lineTags(s, modeFilter),
                })));
            }

            // ── Nearby search ──────────────────────────────────────────────────────
            if (lat !== undefined && lon !== undefined) {
                const startLat = Number(lat);
                const startLon = Number(lon);
                if (isNaN(startLat) || isNaN(startLon)) return res.json([]);

                console.log(`DATA: 📍 Nearby: lat=${startLat}, lon=${startLon}, mode=${modeFilter ?? 'ANY'}`);

                let stations = DataCacheService.getNearbyStations(startLat, startLon, modeFilter);

                // Cold-start: cache not ready yet — fall back to Firestore
                if (stations.length === 0 && !DataCacheService.getIsReady()) {
                    console.log(`CACHE: ⚪ Cache not ready for nearby search, querying Firestore`);
                    const snapshot = await db.collection('stations').get();
                    snapshot.forEach(doc => {
                        const data = doc.data() as Station;
                        if (!data.lat || !data.lon) return;
                        if (modeFilter && !DataCacheService.stationServesMode(data, modeFilter)) return;
                        stations.push({
                            ...data,
                            id: doc.id,
                            distance: DataCacheService.haversineMeters(startLat, startLon, data.lat, data.lon),
                        });
                    });
                    stations.sort((a, b) => {
                        const d = a.distance - b.distance;
                        return d !== 0 ? d : (a.commonName || '').localeCompare(b.commonName || '');
                    });
                }

                const grouped = DataCacheService.groupStations(stations);
                grouped.sort((a, b) => {
                    const d = (a.distance ?? 999999) - (b.distance ?? 999999);
                    return d !== 0 ? d : (a.commonName || a.label || '').localeCompare(b.commonName || b.label || '');
                });

                return res.json(grouped.slice(0, 25).map(s => ({
                    id: DataCacheService.getHubId(s),
                    label: s.label || s.commonName || s.id,
                    secondaryLabel: label(s, formatDistance(s.distance || 0)),
                    iconUrl: isBusStation(s) ? getIconUrl('bus') : null,
                    tags: lineTags(s, modeFilter),
                })));
            }

            // ── Mode-only fallback (no location) ───────────────────────────────────
            if (modeFilter) {
                const stations = DataCacheService.getAllStations()
                    .filter(s => DataCacheService.stationServesMode(s, modeFilter));
                return res.json(stations.slice(0, 50).map(s => ({
                    id: DataCacheService.getHubId(s),
                    label: s.commonName || (s as any).label || (s as any).id,
                })));
            }

            return res.json([]);
        } catch (error) {
            console.error('Error searching stations:', error);
            return res.status(500).json([]);
        }
    }
}
