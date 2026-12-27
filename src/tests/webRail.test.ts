/**
 * Website station pages: GET /api/v1/web/rail/:crs (docs/national-rail/PROJECT_PLAN.md Phase 6).
 *
 *     npx ts-node src/tests/webRail.test.ts     (also part of `npm test`)
 *
 * Same dependency-free runner as the other suites. No network: the rail index is
 * filled with `replaceAll`, the board fetch is stubbed, and time is moved by
 * replacing Date.now.
 */
import assert from 'assert';
import { RailSwitchedOffError } from '../services/nationalRail/railSwitch';
import { RailStationService } from '../services/railStationService';
import { RailStation } from '../models/railStation';
import { PredictionCache } from '../services/predictionCache';
import { RailBoardService } from '../services/nationalRail/railBoardService';
import { RailStationPayload } from '../services/nationalRail/nationalRailTransform';
import { WebRailBudget, WebRailService, budgetPerHour, companyOrder, londonClock, operatorName, splitVia } from '../services/nationalRail/webRailService';
import { WebRailController } from '../controllers/webRailController';
import { flagEnv } from '../services/featureFlagService';
import { displayName, stationSlug, webRailSnapshot } from '../services/nationalRail/webRailStations';
import { buildRailStations } from '../services/railStationBuilder';
import { tflName } from '../scripts/exportWebRailStations';

// National Rail is ON in these suites, as on staging; railSwitch.test.ts covers off.
process.env.FLAG_NATIONAL_RAIL_ENABLED = 'true';

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

const station = (id: string, crs: string, shortName: string): RailStation => ({
    id, stationNaptan: id, crs, tiploc: id.slice(4), name: `${shortName} Rail Station`, shortName,
    memberIds: [id], tflTwinIds: [], tflOnly: null, frequentCallingPoints: [], lastUpdatedTime: 1,
});
const WAT = station('9100WATRLMN', 'WAT', 'London Waterloo');
const BIT = station('9100BCSTRVL', 'BIT', 'Bicester Village');

/** 19 Dec 2026, 10:40 London (GMT). */
const NOW = Date.parse('2026-12-19T10:40:00Z');

function payload(lut: string, preds: any[], extra: Partial<RailStationPayload> = {}): RailStationPayload {
    return {
        id: WAT.id, name: 'London Waterloo', lut,
        lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds } } } },
        ...extra,
    };
}

const TRAINS = [
    {
        destId: '9100PHBR', displayName: 'Portsmouth Harbour via Guildford', platform: '7', eta: '2026-12-19T10:45:00Z',
        std: '2026-12-19T10:45:00Z', status: 'ON_TIME', operator: 'South Western Railway', operatorCode: 'SW', coaches: 10,
        serviceId: 'svc1', stops: [{ name: 'Woking', st: '11:09', et: 'On time' }, { name: 'Guildford', st: '11:20', et: '11:22' }],
    },
    {
        destId: '9100WOKING', displayName: 'Woking', platform: '', eta: '2026-12-19T10:52:00Z',
        std: '2026-12-19T10:48:00Z', status: 'EXPECTED', expected: '2026-12-19T10:52:00Z', uncertain: true,
        reason: 'A fault on this train', operator: 'South Western Railway', operatorCode: 'SW', serviceId: 'svc2',
    },
    {
        destId: '9100RDNGSTN', displayName: 'Reading', platform: '12', eta: '2026-12-19T10:39:00Z',
        std: '2026-12-19T10:39:00Z', status: 'CANCELLED', reason: 'A shortage of train crew',
        operator: 'Great Western Railway', operatorCode: 'GW', serviceId: 'svc3',
        stops: [{ name: 'Clapham Junction', st: '10:46', et: 'Cancelled', cancelled: true }],
    },
    {
        destId: '9100GUILDFD', displayName: 'Guildford', platform: '', eta: '2026-12-19T10:30:00Z',
        std: '2026-12-19T10:30:00Z', status: 'DELAYED', operator: 'South Western Railway', operatorCode: 'SW', serviceType: 'bus',
    },
];

function res() {
    const r: any = { statusCode: 200, body: undefined, headers: {} as Record<string, string> };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (b: any) => { r.body = b; return r; };
    r.set = (k: string, v: string) => { r.headers[k.toLowerCase()] = v; return r; };
    return r;
}

/** Run `fn` with Date.now pinned to `at` (PredictionCache reads Date.now for ages). */
async function at<T>(ms: number, fn: () => T | Promise<T>): Promise<T> {
    const real = Date.now;
    Date.now = () => ms;
    try { return await fn(); } finally { Date.now = real; }
}

/** Swap in a fake board fetch; returns how many times it ran. */
function stubFetch(impl: (id: string) => Promise<any>) {
    const real = RailBoardService.board;
    const calls = { n: 0 };
    (RailBoardService as any).board = async (id: string) => { calls.n++; return impl(id); };
    return { calls, restore: () => { (RailBoardService as any).board = real; } };
}

function fresh() {
    PredictionCache.reset();
    RailStationService.replaceAll([WAT, BIT]);
    WebRailService.budget = new WebRailBudget(600, 30);
}

// ─── pure helpers ────────────────────────────────────────────────────

test('clock: London time in winter and summer, and midnight as 00, never 24', () => {
    assert.strictEqual(londonClock('2026-12-19T10:45:00Z'), '10:45');
    assert.strictEqual(londonClock('2026-07-01T10:45:00Z'), '11:45');
    assert.strictEqual(londonClock('2026-12-19T00:05:00Z'), '00:05');
    assert.strictEqual(londonClock('nonsense'), null);
    assert.strictEqual(londonClock(undefined), null);
});

test('via: split off the last " via ", and a name without one is all destination', () => {
    assert.deepStrictEqual(splitVia('Portsmouth Harbour via Guildford'), { destination: 'Portsmouth Harbour', via: 'via Guildford' });
    assert.deepStrictEqual(splitVia('Reading'), { destination: 'Reading', via: null });
    assert.deepStrictEqual(splitVia('  Brighton  '), { destination: 'Brighton', via: null });
});

test('budget: a burst, then refused, then refilled by the hour', () => {
    let t = 0;
    const b = new WebRailBudget(60, 3, () => t);
    assert.deepStrictEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false]);
    t += 60_000; // one a minute at 60 an hour
    assert.strictEqual(b.take(), true);
    assert.strictEqual(b.take(), false);
    t += 10 * 3_600_000; // never more than the burst saved up
    assert.deepStrictEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false]);
});

test('budget: WEB_RAIL_FETCHES_PER_HOUR, default 600, 0 means cache only', () => {
    assert.strictEqual(budgetPerHour({}), 600);
    assert.strictEqual(budgetPerHour({ WEB_RAIL_FETCHES_PER_HOUR: '120' }), 120);
    assert.strictEqual(budgetPerHour({ WEB_RAIL_FETCHES_PER_HOUR: '0' }), 0);
    assert.strictEqual(budgetPerHour({ WEB_RAIL_FETCHES_PER_HOUR: 'lots' }), 600);
    assert.strictEqual(new WebRailBudget(0, 0, () => 0).take(), false);
    // 0 an hour with the usual burst: still none, from the first view after a start.
    let t = 0;
    const none = new WebRailBudget(0, 30, () => t);
    assert.strictEqual(none.take(), false);
    t += 10 * 3_600_000;
    assert.strictEqual(none.take(), false);
    // A small hour starts with no more than it allows.
    const few = new WebRailBudget(2, 30, () => 0);
    assert.deepStrictEqual([few.take(), few.take(), few.take()], [true, true, false]);
});

// ─── shape ───────────────────────────────────────────────────────────

test('shape: each train as the station shows it, companies busiest first', () => {
    const b = WebRailService.toWeb(WAT, payload('2026-12-19T10:39:30Z', TRAINS, {
        messages: [{ text: ' Lifts out of order ' }, { text: '' }], coversUntil: '2026-12-19T12:40:00Z',
    }), 20_000, NOW);
    assert.deepStrictEqual(b.station, { crs: 'WAT', name: 'London Waterloo' });
    assert.strictEqual(b.asOf, '2026-12-19T10:39:30Z');
    assert.strictEqual(b.ageSeconds, 20);
    assert.strictEqual(b.stale, false);
    assert.strictEqual(b.coversUntil, '2026-12-19T12:40:00Z');
    assert.deepStrictEqual(b.messages, ['Lifts out of order']);
    assert.deepStrictEqual(b.companies, [
        { code: 'SW', name: 'South Western Railway', trains: 3 },
        { code: 'GW', name: 'GWR', trains: 1 },
    ], 'the served name ("GWR"), as on the apps');
    const [a, w, r, g] = b.departures;
    assert.deepStrictEqual(a, {
        id: 'svc1', time: '10:45', status: 'ON_TIME', expected: null, destination: 'Portsmouth Harbour', via: 'via Guildford',
        platform: '7', operator: 'South Western Railway', operatorCode: 'SW', coaches: 10, type: 'train', reason: null,
        stops: [{ name: 'Woking', time: '11:09', expected: 'On time' }, { name: 'Guildford', time: '11:20', expected: '11:22' }],
    });
    assert.strictEqual(w.status, 'EXPECTED');
    assert.strictEqual(w.expected, '10:52');
    assert.strictEqual(w.uncertain, true);
    assert.strictEqual(w.platform, null, 'not announced is null, not ""');
    assert.strictEqual(w.coaches, null);
    assert.strictEqual(w.reason, 'A fault on this train');
    assert.strictEqual(r.status, 'CANCELLED');
    assert.deepStrictEqual(r.stops, [{ name: 'Clapham Junction', time: '10:46', expected: 'Cancelled', cancelled: true }]);
    assert.strictEqual(g.type, 'bus');
    assert.strictEqual(g.status, 'DELAYED');
});

test('shape: past 25 minutes old (the apps\' limit), live words go (but Cancelled), and gone trains leave', () => {
    assert.strictEqual(WebRailService.toWeb(WAT, payload('2026-12-19T10:33:00Z', TRAINS), 7 * 60_000, NOW).stale, false,
        'seven minutes is still live, as on the apps (PR #208 review)');
    const b = WebRailService.toWeb(WAT, payload('2026-12-19T10:33:00Z', TRAINS), 26 * 60_000, NOW);
    assert.strictEqual(b.stale, true);
    // 10:30 (delayed) has gone by the clock; 10:39 is cancelled, so it stays.
    assert.deepStrictEqual(b.departures.map(d => d.time), ['10:45', '10:48', '10:39']);
    assert.deepStrictEqual(b.departures.map(d => d.status), ['NO_REPORT', 'NO_REPORT', 'CANCELLED']);
    assert.strictEqual(b.departures[1].expected, null);
    assert.strictEqual(b.departures[1].uncertain, undefined);
    assert.deepStrictEqual(b.departures[0].stops.map(s => s.expected), [null, null]);
    assert.deepStrictEqual(b.departures[2].stops[0], { name: 'Clapham Junction', time: '10:46', expected: 'Cancelled', cancelled: true });
});

test('shape: never more than 40 trains, and an empty board stays empty', () => {
    const many = Array.from({ length: 55 }, (_, i) => ({ ...TRAINS[0], serviceId: `s${i}` }));
    assert.strictEqual(WebRailService.toWeb(WAT, payload('2026-12-19T10:39:30Z', many), 0, NOW).departures.length, 40);
    const none = WebRailService.toWeb(WAT, payload('2026-12-19T10:39:30Z', []), 0, NOW);
    assert.deepStrictEqual([none.departures, none.companies, none.coversUntil], [[], [], null]);
});

test('companies: the apps\' names, and an order that does not swap on one train', () => {
    assert.strictEqual(operatorName('XR', 'Elizabeth Line'), 'Elizabeth line');
    assert.strictEqual(operatorName('xr', null), 'Elizabeth line');
    assert.strictEqual(operatorName('ZZ', 'New Railway'), 'New Railway', 'unknown code: Darwin\'s name');
    assert.strictEqual(operatorName(null, null), null);
    // Farringdon, 2026-12-18: 19 against 21 is the same two quarters, so by name.
    const order = (a: number, b: number) => companyOrder([
        { code: 'TL', name: 'Thameslink', trains: a }, { code: 'XR', name: 'Elizabeth line', trains: b }]).map(c => c.code);
    assert.deepStrictEqual(order(19, 21), ['XR', 'TL']);
    assert.deepStrictEqual(order(21, 19), ['XR', 'TL']);
    assert.deepStrictEqual(order(29, 11), ['TL', 'XR'], 'a clearly busier company still leads');
});

// ─── where a board comes from ────────────────────────────────────────

test('source: an unknown or malformed code is unknown, and nothing is fetched', async () => {
    fresh();
    const s = stubFetch(async () => { throw new Error('must not fetch'); });
    try {
        assert.strictEqual((await WebRailService.board('ZZZ')).kind, 'unknown');
        assert.strictEqual((await WebRailService.board('WATT')).kind, 'unknown');
        assert.strictEqual((await WebRailService.board('9100WATRLMN')).kind, 'unknown', 'codes only, not ids');
        assert.strictEqual(s.calls.n, 0);
    } finally { s.restore(); }
});

test('source: a fresh board is served as it is, with no fetch', async () => {
    fresh();
    const s = stubFetch(async () => { throw new Error('must not fetch'); });
    try {
        await at(NOW - 100_000, () => PredictionCache.set(WAT.id, payload('2026-12-19T10:38:20Z', TRAINS) as any, 'syncer'));
        const r = await at(NOW, () => WebRailService.board('wat', () => NOW));
        assert.strictEqual(r.kind, 'ok');
        assert.strictEqual(r.kind === 'ok' && r.board.ageSeconds, 100);
        assert.strictEqual(s.calls.n, 0);
    } finally { s.restore(); }
});

test('source: an old board is fetched once however many ask at the same moment', async () => {
    fresh();
    let release!: () => void;
    const gate = new Promise<void>(ok => { release = ok; });
    const s = stubFetch(async (id) => {
        await gate;
        const p = payload('2026-12-19T10:39:50Z', TRAINS);
        PredictionCache.set(id, p as any, 'rest');
        return p;
    });
    try {
        await at(NOW - 400_000, () => PredictionCache.set(WAT.id, payload('2026-12-19T10:33:20Z', TRAINS) as any, 'syncer'));
        WebRailService.budget = new WebRailBudget(600, 1);
        const results = await at(NOW, async () => {
            const all = Promise.all([1, 2, 3].map(() => WebRailService.board('WAT', () => NOW)));
            release();
            return all;
        });
        assert.strictEqual(s.calls.n, 1);
        assert.deepStrictEqual(results.map(r => r.kind), ['ok', 'ok', 'ok'], 'the other two shared the one fetch and its token');
    } finally { s.restore(); }
});

test('source: over budget, the last board held is served stale; with none, unavailable', async () => {
    fresh();
    const s = stubFetch(async () => { throw new Error('must not fetch'); });
    try {
        WebRailService.budget = new WebRailBudget(0, 0);
        await at(NOW - 400_000, () => PredictionCache.set(WAT.id, payload('2026-12-19T10:33:20Z', TRAINS) as any, 'syncer'));
        const r = await at(NOW, () => WebRailService.board('WAT', () => NOW));
        assert.strictEqual(r.kind, 'stale');
        assert.strictEqual(r.kind === 'stale' && r.board.stale, true);
        assert.strictEqual((await at(NOW, () => WebRailService.board('BIT', () => NOW))).kind, 'unavailable');
        assert.strictEqual(s.calls.n, 0);
    } finally { s.restore(); }
});

test('source: switched off while fetching, nothing is served, not even the board held (PR #208 review)', async () => {
    fresh();
    const s = stubFetch(async (id) => {
        process.env.FLAG_NATIONAL_RAIL_ENABLED = 'false';
        throw new RailSwitchedOffError(id);
    });
    try {
        WebRailService.budget = new WebRailBudget(600, 1);
        await at(NOW - 400_000, () => PredictionCache.set(WAT.id, payload('2026-12-19T10:33:20Z', TRAINS) as any, 'syncer'));
        const r = await at(NOW, () => WebRailService.board('WAT', () => NOW));
        assert.strictEqual(r.kind, 'unavailable');
    } finally {
        process.env.FLAG_NATIONAL_RAIL_ENABLED = 'true';
        s.restore();
    }
});

test('source: a failed fetch falls back to the board held, else unavailable', async () => {
    fresh();
    const s = stubFetch(async () => { throw new Error('LDBWS down'); });
    try {
        await at(NOW - 200_000, () => PredictionCache.set(WAT.id, payload('2026-12-19T10:36:40Z', TRAINS) as any, 'syncer'));
        assert.strictEqual((await at(NOW, () => WebRailService.board('WAT', () => NOW))).kind, 'stale');
        assert.strictEqual((await at(NOW, () => WebRailService.board('BIT', () => NOW))).kind, 'unavailable');
        assert.strictEqual(s.calls.n, 2);
    } finally { s.restore(); }
});

// ─── the endpoint ────────────────────────────────────────────────────

test('endpoint: off unless the nationalRail.web flag is on', async () => {
    fresh();
    const key = flagEnv('nationalRail.web');
    assert.strictEqual(key, 'FLAG_NATIONAL_RAIL_WEB');
    const before = process.env[key];
    delete process.env[key];
    try {
        const r = res();
        await WebRailController.getBoard({ params: { crs: 'WAT' } } as any, r);
        assert.strictEqual(r.statusCode, 404);
    } finally { if (before === undefined) delete process.env[key]; else process.env[key] = before; }
});

test('endpoint: codes, caching and failures', async () => {
    fresh();
    const key = flagEnv('nationalRail.web');
    const before = process.env[key];
    process.env[key] = 'true';
    const s = stubFetch(async () => { throw new Error('LDBWS down'); });
    try {
        let r = res();
        await WebRailController.getBoard({ params: { crs: 'W1' } } as any, r);
        assert.strictEqual(r.statusCode, 400);

        r = res();
        await WebRailController.getBoard({ params: { crs: 'ZZZ' } } as any, r);
        assert.strictEqual(r.statusCode, 404);

        PredictionCache.set(WAT.id, payload(new Date().toISOString(), TRAINS) as any, 'syncer');
        r = res();
        await WebRailController.getBoard({ params: { crs: 'wat' } } as any, r);
        assert.strictEqual(r.statusCode, 200);
        assert.strictEqual(r.body.station.crs, 'WAT');
        assert.ok(/s-maxage=30/.test(r.headers['cache-control']));

        r = res();
        await WebRailController.getBoard({ params: { crs: 'BIT' } } as any, r);
        assert.strictEqual(r.statusCode, 503);
        assert.strictEqual(r.headers['cache-control'], 'no-store', 'a failure is never cached');
    } finally {
        s.restore();
        if (before === undefined) delete process.env[key]; else process.env[key] = before;
    }
});

// ─── the station facts snapshot ──────────────────────────────────────

test('snapshot: slugs from short names, apostrophes and "&" handled', () => {
    assert.strictEqual(stationSlug('London Waterloo'), 'london-waterloo');
    assert.strictEqual(stationSlug("London King's Cross"), 'london-kings-cross');
    assert.strictEqual(stationSlug('Newport (S Wales)'), 'newport-s-wales');
    assert.strictEqual(stationSlug('Bat & Ball'), 'bat-and-ball');
    assert.strictEqual(displayName('Coombe Junction Halt (Rail Station)'), 'Coombe Junction Halt');
    assert.strictEqual(displayName('London Waterloo'), 'London Waterloo');
    assert.strictEqual(tflName('Waterloo Underground Station'), 'Waterloo Underground');
    assert.strictEqual(tflName('Hackney Central Rail Station'), 'Hackney Central');
    assert.strictEqual(tflName('Farringdon'), 'Farringdon');
});

test('snapshot: every real station gets its own slug', () => {
    const sources = JSON.parse(require('fs').readFileSync(require('path').resolve(__dirname, '..', 'data', 'nationalRail', 'stations.json'), 'utf8')).stations;
    const { docs } = buildRailStations(sources, null, 1);
    const { snapshot, errors } = webRailSnapshot(docs, [], {}, '2026-12-19');
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(snapshot.count, docs.length);
    assert.strictEqual(new Set(snapshot.stations.map(s => s.slug)).size, docs.length);
    assert.ok(snapshot.stations.every(s => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s.slug)));
});

test('snapshot: nearest stations and TfL within a short walk, lines named once', () => {
    const lines = {
        bakerloo: { name: 'Bakerloo', mode: 'tube', page: 'bakerloo-line' },
        jubilee: { name: 'Jubilee', mode: 'tube', page: 'jubilee-line' },
    };
    const stops = [
        { id: '940GZZLUWLO', name: 'Waterloo Underground', lat: 51.503299, lon: -0.11478, lines: ['jubilee', 'bakerloo', 'unknown-line'] },
        { id: '940GZZLUEMB', name: 'Embankment Underground', lat: 51.507058, lon: -0.122666, lines: ['bakerloo'] },
    ];
    const near = (id: string, crs: string, name: string, lat: number, lon: number) => ({ ...station(id, crs, name), lat, lon });
    const { snapshot } = webRailSnapshot([
        near('9100WATRLMN', 'WAT', 'London Waterloo', 51.50322, -0.11328),
        near('9100WATRLOE', 'WAE', 'London Waterloo East', 51.5041, -0.1089),
        near('9100CHRX', 'CHX', 'London Charing Cross', 51.5080, -0.1247),
        { ...station('9100NOWHERE', 'NOW', 'Nowhere Halt') },
    ], stops, lines, '2026-12-19');
    const wat = snapshot.stations.find(s => s.crs === 'WAT')!;
    assert.deepStrictEqual(wat.near.map(n => n[0]), ['WAE', 'CHX']);
    assert.ok(wat.near[0][1] % 10 === 0, 'metres to the nearest 10');
    assert.deepStrictEqual(wat.tfl, [{ name: 'Waterloo Underground', m: 100, lines: ['bakerloo', 'jubilee'] }], 'Embankment is too far; unknown lines dropped');
    assert.deepStrictEqual(Object.keys(snapshot.lines), ['bakerloo', 'jubilee']);
    const lost = snapshot.stations.find(s => s.crs === 'NOW')!;
    assert.deepStrictEqual([lost.near, lost.tfl, lost.lat], [[], [], undefined], 'no coordinates: no neighbours claimed');
    assert.deepStrictEqual(snapshot.stations.map(s => s.slug), ['london-charing-cross', 'london-waterloo', 'london-waterloo-east', 'nowhere-halt']);
});

async function main() {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log(`  ok  ${t.name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${t.name}\n       ${e?.message ?? e}`); }
    }
    RailStationService.replaceAll([]);
    PredictionCache.reset();
    console.log(`${tests.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}
main();
