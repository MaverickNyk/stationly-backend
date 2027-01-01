/**
 * LDBWS `GetDepBoardWithDetails` board → our station payload
 * (docs/national-rail/CONTRACT.md §4).
 *
 * ## There are two implementations of this, on purpose
 * The Syncer (Java) runs it on the live path; this one serves cold opens. They
 * are checked against the SAME fixtures and the SAME expected output
 * (`src/tests/fixtures/nationalRail/*.expected.json`, copied byte for byte into
 * StationlySyncer `src/test/resources/nationalrail/`). Change a rule here, change
 * it there, regenerate the expected files, in one change.
 *
 * Pure: no clock, no I/O. `generatedAt` from the board is the only "now".
 */

import { isTflRun } from './tflRunTrains';

export interface LdbwsLocation { locationName?: string; crs?: string; via?: string | null }
export interface LdbwsCallingPoint {
    locationName?: string; crs?: string; st?: string; et?: string | null; at?: string | null;
    isCancelled?: boolean; length?: number;
}
export interface LdbwsService {
    std?: string; etd?: string; platform?: string | null;
    operator?: string; operatorCode?: string;
    isCircularRoute?: boolean; isCancelled?: boolean;
    serviceType?: string; length?: number;
    cancelReason?: string | null; delayReason?: string | null;
    serviceID?: string;
    destination?: LdbwsLocation[];
    subsequentCallingPoints?: Array<{ callingPoint?: LdbwsCallingPoint[] }>;
}
export interface LdbwsBoard {
    generatedAt?: string; locationName?: string; crs?: string;
    areServicesAvailable?: boolean;
    nrccMessages?: Array<{ Value?: string }>;
    trainServices?: LdbwsService[]; busServices?: LdbwsService[]; ferryServices?: LdbwsService[];
    /** Not LDBWS's: every train due before this (epoch ms) is on the board. Set by railBoardService; absent when the list was cut short. */
    coversUntil?: number;
    /**
     * Not LDBWS's: only the first ten trains, because the full list could not be
     * fetched (railBoardService, LdbwsRestSource). The payload then says
     * `trimmed`, so the trains held after these are kept (PR #94 re-review, P1).
     */
    partial?: true;
}

export type RailStatus = 'ON_TIME' | 'EXPECTED' | 'DELAYED' | 'CANCELLED' | 'NO_REPORT';

export interface RailPredictionItem {
    destId: string;
    displayName: string;
    platform: string;
    eta: string;
    std?: string;
    status?: RailStatus;
    expected?: string;
    uncertain?: true;
    reason?: string;
    operator?: string;
    operatorCode?: string;
    coaches?: number;
    serviceType?: 'bus' | 'ferry';
    callsAt?: string[];
    /**
     * Every later stop, in order, as Darwin gave it: name, timetabled "HH:mm",
     * and the live word or time ("On time", "18:14", "Delayed", "Cancelled").
     * Clock strings, not instants: they are only ever shown, never compared.
     * Large, so the FCM copy drops it first (Syncer RailFcmTrim).
     */
    stops?: RailStop[];
    destinations?: Array<{ id: string; name: string }>;
    /**
     * Not sent since 2027-01-01: it marked an Elizabeth line or Overground
     * train, and those are no longer on rail boards (tflRunTrains.ts). Kept in
     * the type because apps in the stores still read it, as absent.
     */
    lineHint?: 'elizabeth-line' | 'overground';
    circular?: true;
    serviceId?: string;
}

export interface RailStop { name: string; id?: string; st: string; et?: string; at?: string; cancelled?: true }

export interface RailStationPayload {
    id: string;
    name: string;
    lut: string;
    lines: Record<string, { id: string; name: string; dirs: Record<string, { preds: RailPredictionItem[] }> }>;
    messages?: Array<{ text: string }>;
    /** Every train due before this is here; absent when the list was cut short. What lets the app say "No more trains tonight" and mean it. */
    coversUntil?: string;
    /**
     * Only the head of the board: the trains after these were not fetched (or,
     * on the Syncer's FCM copy, did not fit). The backend joins it to the board
     * it holds (railStream.withHeldTail); an app keeps the trains it holds after
     * the last one here (RailPush.isPush). Absent on a whole board.
     */
    trimmed?: true;
}

export const RAIL_LINE_ID = 'national-rail';
export const RAIL_DIRECTION_ID = 'all';
const HOUR = 3600_000;

/** CRS → our station id; undefined for anything we do not know (including `???`). */
export type CrsResolver = (crs: string) => string | undefined;

export function transformBoard(board: LdbwsBoard, stationId: string, resolve: CrsResolver): RailStationPayload {
    const generated = parseInstant(board.generatedAt);
    const services: Array<{ svc: LdbwsService; type: 'train' | 'bus' | 'ferry' }> = [];
    if (board.areServicesAvailable !== false) {
        (board.trainServices ?? []).forEach(svc => services.push({ svc, type: 'train' }));
        (board.busServices ?? []).forEach(svc => services.push({ svc, type: 'bus' }));
        (board.ferryServices ?? []).forEach(svc => services.push({ svc, type: 'ferry' }));
    }
    // National Rail trains only: TfL's own (Overground, Elizabeth line, Tube),
    // and the buses replacing them, are on TfL's boards (tflRunTrains.ts).
    // Lockstep with the Syncer's NationalRailBoardTransform.
    const ours = services.filter(({ svc }) => !isTflRun(svc.operatorCode));

    const rows: Array<{ item: RailPredictionItem; sortMs: number }> = [];
    for (const { svc, type } of ours) {
        const stdMs = generated !== null ? clockToEpoch(svc.std, generated) : null;
        if (stdMs === null) continue;                       // no usable time: nothing to show
        const item = transformService(svc, type, stdMs, generated!, stationId, resolve);
        if (item) rows.push({ item, sortMs: stdMs });
    }
    // Ties by service id in plain code-unit order, never localeCompare: ids mix
    // cases and + / =, which a locale orders differently from the Syncer's twin
    // (NationalRailBoardTransform, String.compareTo). Syncer PR #94 review.
    const byId = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    rows.sort((a, b) => a.sortMs - b.sortMs || byId(a.item.serviceId ?? '', b.item.serviceId ?? ''));

    const payload: RailStationPayload = {
        id: stationId,
        name: board.locationName ?? '',
        lut: generated !== null ? isoUtc(generated) : '',
        lines: { [RAIL_LINE_ID]: { id: RAIL_LINE_ID, name: 'National Rail', dirs: { [RAIL_DIRECTION_ID]: { preds: rows.map(r => r.item) } } } },
    };
    const messages = rankNotices((board.nrccMessages ?? []).map(m => stripHtml(m.Value ?? '')).filter(t => t.length > 0));
    if (messages.length) payload.messages = messages.map(text => ({ text }));
    if (board.coversUntil) payload.coversUntil = isoUtc(board.coversUntil);
    if (board.partial) payload.trimmed = true;
    return payload;
}

/**
 * A place National Rail names only by its code, with no CRS: one word of four
 * to eight capitals or digits ("WLSDUDR", "GORGIEJ", "CORWEN"). A junction or
 * depot a train runs to without passengers, or a bus stop given in capitals.
 * Lockstep with `NationalRailBoardTransform.isBareCode` (Syncer).
 */
export function isBareCode(name: string, crs?: string): boolean {
    return !isCrs(crs) && /^[A-Z0-9]{4,8}$/.test(name);
}

/** A real station code: three capitals. National Rail sends "???" for a place without one (Euston, 2026-12-22). */
export function isCrs(crs?: string): boolean {
    return /^[A-Z]{3}$/.test((crs ?? '').trim());
}

/** "CORWEN" -> "Corwen" for a bare code; a code with digits, and every real name, as given. */
export function placeName(name: string, crs?: string): string {
    if (!isBareCode(name, crs) || /\d/.test(name)) return name;
    return name.charAt(0) + name.slice(1).toLowerCase();
}

/**
 * One board row, or null for a service no passenger can ride: its destination
 * is only a code and, though its calls are known, none is at a public station
 * (2026-12-22: "WLSDUDR" at Euston, a charter running to a junction, and
 * "GORGIEJ" at Edinburgh, each calling nowhere on the way). A service whose
 * calls are not known (the plain board) is kept: nothing says where it goes.
 */
function transformService(svc: LdbwsService, type: 'train' | 'bus' | 'ferry', stdMs: number, generated: number,
                          stationId: string, resolve: CrsResolver): RailPredictionItem | null {
    const rawEtd = String(svc.etd ?? '').trim();
    const uncertain = rawEtd.endsWith('*');
    const etd = uncertain ? rawEtd.slice(0, -1).trim() : rawEtd;

    let status: RailStatus;
    let expectedMs: number | null = null;
    if (svc.isCancelled === true || /^cancelled$/i.test(etd)) status = 'CANCELLED';
    else if (/^on time$/i.test(etd)) status = 'ON_TIME';
    else if (/^delayed$/i.test(etd)) status = 'DELAYED';
    else if (/^\d{1,2}:\d{2}$/.test(etd)) {
        expectedMs = clockToEpoch(etd, generated);
        status = expectedMs === null ? 'NO_REPORT' : 'EXPECTED';
    } else status = 'NO_REPORT';

    const named = (svc.destination ?? []).filter(d => (d.locationName ?? '').trim().length > 0);
    const onlyCodes = named.length > 0 && named.every(d => isBareCode((d.locationName ?? '').trim(), d.crs));
    const dests = named
        .map(d => ({ id: d.crs ? resolve(d.crs) : undefined, name: placeName((d.locationName ?? '').trim(), d.crs), via: (d.via ?? '').trim() }));
    const resolvedDests = dests.filter(d => !!d.id) as Array<{ id: string; name: string; via: string }>;
    const via = dests.find(d => d.via)?.via ?? '';
    const baseName = dests.map(d => d.name).join(' & ');

    // A stop the train no longer makes is not a call (a partial cancellation:
    // it will not stop at Woking any more). But a WHOLLY cancelled train keeps
    // its stops, so it shows as "Cancelled" on the boards it was meant for and
    // on no others; with no stops it would fail open onto every filtered board.
    const wholly = status === 'CANCELLED';
    const callsAt: string[] = [];
    const stops: RailStop[] = [];
    let callsKnown = false;
    let callsPublic = false;
    for (const list of svc.subsequentCallingPoints ?? []) {
        for (const cp of list.callingPoint ?? []) {
            callsKnown = true;
            if (isCrs(cp.crs)) callsPublic = true;
            const name = placeName((cp.locationName ?? '').trim(), cp.crs);
            // A blank time is no time, in both twins (Syncer PR #94 review).
            if (name && cp.st && String(cp.st).trim()) {
                const stopId = cp.crs ? resolve(cp.crs) : undefined;
                const stop: RailStop = stopId ? { name, id: stopId, st: String(cp.st).trim() } : { name, st: String(cp.st).trim() };
                const et = String(cp.et ?? '').trim();
                const at = String(cp.at ?? '').trim();
                if (et) stop.et = et;
                if (at) stop.at = at;
                if (cp.isCancelled === true || /^cancelled$/i.test(et)) stop.cancelled = true;
                stops.push(stop);
            }
            // Trimmed, as for the stop above and in the Syncer: "Cancelled " was a
            // cancelled stop still counted as a call (PR #208 review).
            if (!wholly && (cp.isCancelled === true || /^cancelled$/i.test(String(cp.et ?? '').trim()))) continue;
            const id = cp.crs ? resolve(cp.crs) : undefined;
            if (!id || id === stationId || callsAt.includes(id)) continue;
            callsAt.push(id);
        }
    }

    if (onlyCodes && callsKnown && !callsPublic) return null;

    const item: RailPredictionItem = {
        destId: resolvedDests[0]?.id ?? '',
        displayName: via ? `${baseName} ${via}` : baseName,
        platform: platformOf(svc.platform),
        eta: isoUtc(expectedMs ?? stdMs),
        std: isoUtc(stdMs),
        status,
    };
    if (expectedMs !== null) item.expected = isoUtc(expectedMs);
    if (uncertain) item.uncertain = true;
    const reason = (status === 'CANCELLED' ? svc.cancelReason : svc.delayReason) ?? '';
    if (reason.trim()) item.reason = reason.trim();
    if (svc.operator) item.operator = svc.operator;
    if (svc.operatorCode) item.operatorCode = svc.operatorCode;
    if (typeof svc.length === 'number' && svc.length > 0) item.coaches = svc.length;
    if (type !== 'train') item.serviceType = type;
    if (callsAt.length) item.callsAt = callsAt;
    if (stops.length) item.stops = stops;
    if (resolvedDests.length > 1) item.destinations = resolvedDests.map(d => ({ id: d.id, name: d.name }));
    if (svc.isCircularRoute === true) item.circular = true;
    if (svc.serviceID) item.serviceId = svc.serviceID;
    return item;
}

// ── Time ─────────────────────────────────────────────────────────────────────

/** How many minutes after `board` was made a train is due; negative when its time has passed, 0 when either is unknown. */
export function minutesAhead(svc: LdbwsService, board: LdbwsBoard): number {
    const made = parseInstant(board.generatedAt);
    const due = made === null ? null : clockToEpoch(svc.std, made);
    return made === null || due === null ? 0 : Math.ceil((due - made) / 60_000);
}

/** The minute `minutes` after `board` was made, or undefined when it does not say when that was. */
export function ahead(board: LdbwsBoard, minutes: number): number | undefined {
    const made = parseInstant(board.generatedAt);
    return made === null ? undefined : Math.floor(made / 60_000) * 60_000 + minutes * 60_000;
}

export function parseInstant(s: string | undefined): number | null {
    if (!s) return null;
    // Darwin sends 7 fractional digits; trim to milliseconds so every parser agrees.
    const norm = s.replace(/(\.\d{3})\d+/, '$1');
    const ms = Date.parse(norm);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * A UK wall-clock "HH:MM" → epoch ms, on whichever day puts it nearest
 * `generated`: more than 6 h before it is tomorrow (a 00:10 train on a 23:30
 * board), more than 18 h after it is yesterday (a late 23:58 train on a 00:05
 * board). Same rule as the Java twin.
 */
export function clockToEpoch(hhmm: string | undefined, generated: number): number | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    const { y, mo, d } = londonDate(generated);
    let t = londonWallToUtc(y, mo, d, h, min);
    if (t - generated < -6 * HOUR) { const n = addDays(y, mo, d, 1); t = londonWallToUtc(n.y, n.mo, n.d, h, min); }
    else if (t - generated > 18 * HOUR) { const p = addDays(y, mo, d, -1); t = londonWallToUtc(p.y, p.mo, p.d, h, min); }
    return t;
}

const LONDON = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function londonParts(ms: number) {
    const p = Object.fromEntries(LONDON.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute };
}
function londonDate(ms: number) { const { y, mo, d } = londonParts(ms); return { y, mo, d }; }
function addDays(y: number, mo: number, d: number, n: number) {
    const t = new Date(Date.UTC(y, mo - 1, d + n));
    return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
/** London wall time → UTC instant. In the spring-forward gap it moves forward an hour, as Java's ZonedDateTime does. */
function londonWallToUtc(y: number, mo: number, d: number, h: number, mi: number): number {
    const naive = Date.UTC(y, mo - 1, d, h, mi);
    // BST first: in the autumn overlap 01:30 happens twice and Java picks the earlier (BST) one.
    for (const offsetH of [1, 0]) {
        const cand = naive - offsetH * HOUR;
        const p = londonParts(cand);
        if (p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi) return cand;
    }
    return naive;        // in the gap: 01:30 BST does not exist, UTC 01:30 = 02:30 BST
}

/** `yyyy-MM-ddTHH:mm:ssZ`, the exact form the Java twin writes. */
export function isoUtc(ms: number): string {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ── Station messages ─────────────────────────────────────────────────────────

/** A notice about the trains themselves: no service, a strike, disruption, buses instead. */
const SERVICE_NOTICE = /\b(no (train )?services?|no trains|strikes?|industrial action|disrupt\w*|cancel+ed|cancellations?|delay(s|ed)?|suspen\w*|engineering works|replacement bus\w*|buses replace|line (is )?(closed|blocked))\b/i;
/** A notice about the building: a lift, an escalator, the toilets. */
const FACILITY_NOTICE = /\b(lifts?|escalators?|toilets?|ticket offices?|ticket machines?|car parks?|step[- ]free|waiting rooms?|wi-?fi|accessib\w*)\b/i;

/**
 * The station's notices in the order a traveller needs them (UX review,
 * 2026-12-25: on Christmas Day St Pancras led with an escalator while "no
 * service across the network today" waited behind it): notices about the
 * trains first, the building's last, each group in National Rail's order.
 * Lockstep with `NationalRailBoardTransform.rankNotices` (Syncer).
 */
export function rankNotices(texts: string[]): string[] {
    // A notice that opens on the building is about the building, whatever a
    // later sentence says ("Lifts are out of order. ... may experience delays").
    const first = (t: string) => t.split(/(?<=[a-z0-9][a-z0-9][.!]) +/)[0] ?? t;
    const rank = (t: string) => (FACILITY_NOTICE.test(first(t)) ? 2 : SERVICE_NOTICE.test(t) ? 0 : FACILITY_NOTICE.test(t) ? 2 : 1);
    return texts.map((t, i) => ({ t, i, r: rank(t) })).sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.t);
}

/**
 * The platform, or "" until one is announced. Some stations send the words for
 * "not yet" instead of nothing (Birmingham New Street: "TBC"), which a board
 * would show as a platform called TBC. The Syncer's transform does the same.
 */
export function platformOf(raw: unknown): string {
    const p = String(raw ?? '').trim();
    return /^(tbc|tba|unknown|-)$/i.test(p) ? '' : p;
}

/**
 * Darwin messages carry `<p>` and `<a>`; we show plain text. Tags go, then the
 * entities are decoded (`&amp;` last, so "&amp;lt;" stays the words "&lt;"),
 * then tags go again: markup that came escaped ("&lt;b&gt;") is markup once
 * decoded, and nothing leaving here is ever more than words. The Syncer's
 * NationalRailBoardTransform.stripHtml does the same, in lockstep.
 */
export function stripHtml(s: string): string {
    const untagged = (t: string) => t.replace(/<\s*(p|br)\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, '');
    const decoded = untagged(s)
        .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/&amp;/g, '&');
    return untagged(decoded).replace(/\s+/g, ' ').trim();
}
