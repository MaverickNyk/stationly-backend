/**
 * The copy of a rail board that goes down the live socket.
 *
 * Every train on a board carries the stations it calls at (`callsAt`, ids: what
 * a "calling at Woking" board is filtered by) and, longer, each stop with its
 * name and time (`stops`: the train sheet, the "Calling at" line). REST answers
 * are compressed and send both. Socket frames are not, and a busy board goes
 * out again every 30 seconds, so there only the next ten trains carry their
 * times. The app keeps the stops it already has for the others, by service id
 * (SyncPredictionsUseCase.syncRail).
 *
 * Except a train its stops are all there is to place by ([placedByStopsAlone]):
 * a Eurostar, whose stops are all abroad, has no calling point or end of ours,
 * and without its stops the app cannot tell it does not call at Brighton
 * (St Pancras, 2026-12-18). The Syncer's FCM copy keeps them too (RailFcmTrim).
 */
import { RAIL_DIRECTION_ID, RAIL_LINE_ID, RailPredictionItem } from './nationalRailTransform';

/** As many as one LDBWS answer has live times for; after these the times are the timetable's. */
export const STREAM_TRAINS_WITH_STOPS = 10;

/** A train with no calling point and no end of ours: its stops by name are all the app can filter it by. */
export function placedByStopsAlone(t: RailPredictionItem): boolean {
    return !t.callsAt?.length && !t.destId && !t.destinations?.length;
}

/** [payload] as the socket sends it: a TfL board as it is, a rail one lighter. Never changes the payload itself, which REST serves. */
export function forStream<T>(naptanId: string, payload: T): T {
    if (!/^9100/.test(naptanId)) return payload;
    const p = payload as any;
    const line = p?.lines?.[RAIL_LINE_ID];
    const preds: RailPredictionItem[] | undefined = line?.dirs?.[RAIL_DIRECTION_ID]?.preds;
    if (!Array.isArray(preds) || preds.length <= STREAM_TRAINS_WITH_STOPS) return payload;
    const lighter = preds.map((t, i) => {
        if (i < STREAM_TRAINS_WITH_STOPS || !t.stops || placedByStopsAlone(t)) return t;
        const { stops, ...rest } = t;
        return rest;
    });
    return {
        ...p,
        lines: { ...p.lines, [RAIL_LINE_ID]: { ...line, dirs: { ...line.dirs, [RAIL_DIRECTION_ID]: { ...line.dirs[RAIL_DIRECTION_ID], preds: lighter } } } },
    } as T;
}

/** How old a held board may be and still give a trimmed one its later trains. */
export const HELD_TAIL_MAX_AGE_MS = 30 * 60_000;

/**
 * A trimmed rail board joined to the one held: its trains first, then the held
 * trains after the last of them that it does not carry. Only the head of a busy
 * board comes when its full list cannot be fetched (railBoardService,
 * LdbwsRestSource), and stored as the whole board it wiped trains 11 to 40
 * from the cache and from every app it reached (PR #94 re-review, P1).
 *
 * Changes [payload] in place and returns true when joined: it is then a whole
 * board again (no `trimmed`, unless the held one was a head too) and keeps the
 * held `coversUntil`. Called from PredictionCache.set, the one write-through. Left alone
 * (still `trimmed`) when nothing is held, or the held board shares no train
 * with it, as after a long gap.
 */
export function withHeldTail(payload: any, held: any): boolean {
    if (payload?.trimmed !== true) return false;
    const mine: RailPredictionItem[] | undefined = payload?.lines?.[RAIL_LINE_ID]?.dirs?.[RAIL_DIRECTION_ID]?.preds;
    const theirs: RailPredictionItem[] | undefined = held?.lines?.[RAIL_LINE_ID]?.dirs?.[RAIL_DIRECTION_ID]?.preds;
    if (!Array.isArray(mine) || !Array.isArray(theirs) || !mine.length || !theirs.length) return false;
    const ids = new Set(mine.map(t => t.serviceId).filter(Boolean));
    let last = -1;
    theirs.forEach((t, i) => { if (t.serviceId && ids.has(t.serviceId)) last = i; });
    if (last < 0) return false;
    const tail = theirs.slice(last + 1).filter(t => !t.serviceId || !ids.has(t.serviceId));
    payload.lines[RAIL_LINE_ID].dirs[RAIL_DIRECTION_ID].preds = [...mine, ...tail];
    // Whole again only if what was held was whole: two heads joined are still
    // a head (PR #208 re-review).
    if (held?.trimmed !== true) delete payload.trimmed;
    if (held?.coversUntil) payload.coversUntil = held.coversUntil;
    return true;
}
