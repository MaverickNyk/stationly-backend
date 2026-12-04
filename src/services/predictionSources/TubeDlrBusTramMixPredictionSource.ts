import { LinePredictions, Station } from '../../models';
import { formatPlatform } from '../../utils/formatters';
import { PredictionSource, StationPredictionContext } from './PredictionSource';
import {
    cleanDestinationName,
    isFarFutureUnassigned,
    isLongDeparted,
    resolveDepartingDirection,
} from './predictionUtils';
import { compassFromPlatformName, DirectionSignService } from '../directionSignService';

/**
 * Source for every station that is NOT purely elizabeth-line/overground:
 * tube, DLR, bus and tram stops, and mixed stations where those modes
 * share a naptanId with rail services (the factory also uses it as the
 * universal fallback for naptanIds missing from our local station DB).
 *
 * Reads TfL's Countdown arrivals feed (/StopPoint/{id}/Arrivals):
 * signalling-based arrival predictions, the same data the physical
 * platform signs show, and the only live product for these modes. The
 * arrivals carry their own modeName, so one pass handles a mixed
 * station's tube + overground + bus rows exactly like the pre-factory
 * controller did.
 *
 * Limitation this source cannot escape (and why the departure-board
 * source exists): at a terminus the feed only sees the inbound working —
 * arrival times and "destination = this station" — so terminating trains
 * surface as "Check Front of Train" at their ARRIVAL time, not their
 * departure.
 */
const OPPOSITE_SIGN: Record<string, string> = {
    Northbound: 'Southbound', Southbound: 'Northbound', Eastbound: 'Westbound', Westbound: 'Eastbound',
};

/**
 * The direction of an arrival TfL sent WITHOUT one: on the tube these are the
 * "Check Front of Train" workings, about 1 in 10 Hammersmith & City, District
 * and Metropolitan arrivals at the evening peak. They used to default to
 * `outbound`, which put a westbound train on the eastbound board (140 of them
 * across the network in the 2026-12-03 sample).
 *
 * In order, per line at this station (each map conflict-dropped: a key seen
 * with both directions teaches nothing):
 *   1. another train on the same platform;
 *   2. another train on a platform with the same compass word;
 *   3. the opposite of the direction trains on the opposite word go;
 *   4. the station's known platform signs ([DirectionSignService.directionForSign]).
 * Null when none applies; the caller keeps its old default.
 *
 * Also used for trains ending their run here ("Check Front of Train" at a
 * reversing point: Earl's Court, Rayners Lane, Woodford, Baker Street). Their
 * platform says which way they would leave. Before 2026-12-04.2 they all took
 * the line's single departing direction, which is right at a true terminus
 * (Morden: no through trains, so steps 1-3 find nothing and step 4 gives the
 * departing direction) but put them on the wrong board mid-line.
 *
 * ⚠️ Steps 1-3 are mirrored in the Syncer (TubeDlrBusTramMixPredictionSource.java,
 * `inferMissingDirections`). Change both together.
 */
export function directionInference(arrivals: any[], naptanId: string): (arrival: any) => string | null {
    const byPlatform = new Map<string, string>();
    const byWord = new Map<string, string>();
    const put = (m: Map<string, string>, k: string, d: string) => {
        const seen = m.get(k);
        m.set(k, seen === undefined || seen === d ? d : '');
    };
    for (const a of arrivals) {
        const dir = String(a?.direction || '').toLowerCase();
        if (dir !== 'inbound' && dir !== 'outbound') continue;
        // A train ending its run here carries the direction it ARRIVED in, not
        // the one its platform departs in: only through trains teach.
        if (a.destinationNaptanId && a.destinationNaptanId === naptanId) continue;
        const line = String(a.lineId || '').toLowerCase();
        const plat = String(a.platformName || '').trim();
        if (plat && !/unknown/i.test(plat)) put(byPlatform, `${line}|${plat}`, dir);
        const word = compassFromPlatformName(plat);
        if (word) put(byWord, `${line}|${word}`, dir);
    }
    return (a: any) => {
        const line = String(a.lineId || '').toLowerCase();
        const plat = String(a.platformName || '').trim();
        const word = compassFromPlatformName(plat);
        const samePlatform = plat && !/unknown/i.test(plat) ? byPlatform.get(`${line}|${plat}`) : undefined;
        if (samePlatform) return samePlatform;
        if (!word) return null;
        const sameWord = byWord.get(`${line}|${word}`);
        if (sameWord) return sameWord;
        const oppositeWord = byWord.get(`${line}|${OPPOSITE_SIGN[word]}`);
        if (oppositeWord) return oppositeWord === 'inbound' ? 'outbound' : 'inbound';
        return DirectionSignService.directionForSign(line, naptanId, word);
    };
}

export class TubeDlrBusTramMixPredictionSource implements PredictionSource {
    readonly name = 'tube-dlr-bus-tram-mix';

    supports(_station: Station | undefined): boolean {
        return true; // universal fallback — factory consults it last
    }

    private formatDisplayName(arrival: any): string {
        // iBus sends the literal string "null" in `towards` for buses while the
        // real destination sits in destinationName — treat it as absent.
        const towards = (arrival.towards || '').trim();
        const raw = (towards && towards.toLowerCase() !== 'null')
            ? towards
            : (arrival.destinationName || '');
        return cleanDestinationName(raw);
    }

    async buildStationPredictions(ctx: StationPredictionContext): Promise<Record<string, LinePredictions>> {
        const { naptanId } = ctx;
        const arrivals = await ctx.arrivals;
        const lines: Record<string, LinePredictions> = {};

        // Departing direction is identical for every self-terminating arrival
        // on the same line — resolve once per line, not per arrival.
        const departingDirByLine = new Map<string, string | null>();

        const missingDirection = directionInference(arrivals, naptanId);

        arrivals.forEach(arrival => {
            const lineId = arrival.lineId.toLowerCase();
            const modeName = (arrival.modeName || '').toLowerCase();
            const rawPlatform = arrival.platformName || '';
            const platform = formatPlatform(modeName, rawPlatform);
            const eta = arrival.expectedArrival || '';

            // Overground/DLR/Elizabeth line: TfL doesn't assign platforms until ~5–15 min before
            // departure — skip far-future unplatformed arrivals before they enter the response.
            if (isFarFutureUnassigned(modeName, platform, eta)) return;

            // Drop trains TfL should have expired: >2 min past expectedArrival.
            if (isLongDeparted(eta)) return;

            // Terminus rule (mirrors tfl.gov.uk): a train whose destination is
            // this very station is arriving to turn around. It IS a future
            // departure, but its outbound destination is unknown until TfL
            // assigns the return working at the platform — so show it as
            // "Check Front of Train" (never drop it; keyed on the naptanId, not
            // the name). The raw entry carries no direction: its platform
            // decides ([directionInference]), else the line's single departing
            // direction (a true terminus).
            const isSelfTerminating = !!arrival.destinationNaptanId && arrival.destinationNaptanId === naptanId;

            const inferred = arrival.direction ? null : missingDirection(arrival);
            let direction = arrival.direction
                || inferred
                || (rawPlatform.toLowerCase().includes('inbound') ? 'inbound' : 'outbound');
            if (isSelfTerminating && !arrival.direction && !inferred) {
                if (!departingDirByLine.has(lineId)) {
                    departingDirByLine.set(lineId, resolveDepartingDirection(naptanId, lineId));
                }
                direction = departingDirByLine.get(lineId) || direction;
            }

            if (!lines[lineId]) {
                lines[lineId] = {
                    id: arrival.lineId,
                    name: arrival.lineName,
                    dirs: {}
                };
            }

            if (!lines[lineId].dirs[direction]) {
                lines[lineId].dirs[direction] = { preds: [] };
            }

            lines[lineId].dirs[direction].preds.push({
                destId: isSelfTerminating ? 'unknown' : (arrival.destinationNaptanId || 'unknown'),
                platform,
                eta,
                displayName: isSelfTerminating ? 'Check Front of Train' : this.formatDisplayName(arrival),
                // NOTE: `viaKey` is deliberately NOT set here.
                //
                // It is stamped once for every producer at PredictionCache.set,
                // derived from `displayName` above. Setting it here as well
                // would be a second implementation of the same rule that only
                // covered our own payloads — the Java Syncer's are stored
                // verbatim — and two implementations of one rule drift.
            });
        });

        return lines;
    }
}
