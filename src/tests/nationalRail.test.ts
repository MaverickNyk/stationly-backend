/**
 * National Rail tests (docs/national-rail/PROJECT_PLAN.md).
 *
 *     npx ts-node src/tests/nationalRail.test.ts     (also part of `npm test`)
 *
 * Same dependency-free runner style as run.ts. Nothing here touches Firestore,
 * SQLite or the network: the rail index is filled with `replaceAll`, and the
 * TfL cache is stubbed where a controller reads it.
 */
import assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { buildRailStations, pickCanonical, RailStationSource } from '../services/railStationBuilder';
import { RailStationService, fold, railNearbyRadiusM, railNearbyLimit, haversineMeters } from '../services/railStationService';
import { NationalRailSelection, formatDistance, PRINCIPAL_STATIONS } from '../services/nationalRailSelection';
import { SduiService, withoutRailStrings } from '../services/sduiService';
import { railModeAllowed, filterModesForClient, railMinVersion, railAwareClient, isRailStationEntry, isRailBoardEntry, profileForClient, keepingRail } from '../services/nationalRailGate';
import { geoHash } from '../utils/geohash';
import { RailStation } from '../models/railStation';
import { StationController } from '../controllers/stationController';
import { LineController } from '../controllers/lineController';
import { DataCacheService } from '../services/dataCacheService';
import { transformBoard, clockToEpoch, isoUtc, platformOf, stripHtml, isBareCode, placeName, rankNotices } from '../services/nationalRail/nationalRailTransform';
import { RailBoardService, RailUnavailableError, RailUnknownStationError, isBusy, stopsOffset, isSpikeArrest, BUSY_RETRY_MS } from '../services/nationalRail/railBoardService';
import { PredictionCache } from '../services/predictionCache';
import { railCrsIndex } from '../scripts/makeRailCrsIndex';
import { RailInterchange, TflStop, nameReach, nameWords, sharesName } from '../services/nationalRail/railInterchange';
import { RailStationOperators, operatorCodesIn, operatorsByStation, railLearningOn } from '../services/nationalRail/railStationOperators';
import { plan as copyPlan, refusal as copyRefusal } from '../scripts/copyRailLearning';
import { RailLearningReplica } from '../services/nationalRail/railLearningReplica';
import { sweepBudget, sweepOrder, afterFailure, SERVER_ERRORS_IN_A_ROW, SAVE_EVERY } from '../scripts/learnRailNow';
import { parseNaptanRail, refresh, shortNameOf } from '../scripts/refreshRailStations';
import { RailStationReach, reachPairs, londonSlot, coverageOf, SERVICE_SLOTS } from '../services/nationalRail/railStationReach';
import { RailLearnRound } from '../services/nationalRail/railLearnRound';

// National Rail is ON in these suites, as on staging; railSwitch.test.ts covers off.
process.env.FLAG_NATIONAL_RAIL_ENABLED = 'true';

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

const SOURCE: RailStationSource[] = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '..', 'data', 'nationalRail', 'stations.json'), 'utf8')).stations;

const station = (o: Partial<RailStation> & { id: string; crs: string; shortName: string }): RailStation => ({
    stationNaptan: o.id, tiploc: o.id.slice(4), name: `${o.shortName} Rail Station`,
    memberIds: [o.id], tflTwinIds: [], tflOnly: null, frequentCallingPoints: [], lastUpdatedTime: 1, ...o,
});

const FIXTURE: RailStation[] = [
    station({ id: '9100WATRLMN', crs: 'WAT', shortName: 'London Waterloo', lat: 51.50322, lon: -0.11328,
        frequentCallingPoints: [{ id: '9100WOKING', crs: 'WOK', name: 'Woking', perHour: 12 }] }),
    station({ id: '9100WATFDJ', crs: 'WFJ', shortName: 'Watford Junction', lat: 51.6635, lon: -0.3962,
        memberIds: ['9100WATFDJ', '9100WATFJDC'], tflTwinIds: ['910GWATFJDC'] }),
    station({ id: '9100KNGX', crs: 'KGX', shortName: 'London Kings Cross', lat: 51.530883, lon: -0.122926 }),
    station({ id: '9100STPX', crs: 'STP', shortName: 'London St Pancras International', lat: 51.5320, lon: -0.1270,
        memberIds: ['9100STPX', '9100STPADOM', '9100STPXBOX'] }),
    station({ id: '9100WOKING', crs: 'WOK', shortName: 'Woking', lat: 51.3185, lon: -0.5569 }),
    station({ id: '9100PADTON', crs: 'PAD', shortName: 'London Paddington', lat: 51.5160, lon: -0.1762,
        tflTwinIds: ['910GPADTON'] }),
    station({ id: '9100BONDST', crs: 'BDS', shortName: 'Bond Street', lat: 51.5142, lon: -0.1494, tflOnly: 'elizabeth-line' }),
    station({ id: '9100NOCOORD', crs: 'NOC', shortName: 'Nowhere Halt' }),
];
const twinModes = (id: string) => (id === '910GPADTON' ? ['elizabeth-line', 'bus'] : id === '910GWATFJDC' ? ['overground'] : []);

/** Minimal Express response double. */
function res() {
    const r: any = { statusCode: 200, body: undefined };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (b: any) => { r.body = b; return r; };
    return r;
}

// ── The home banner's station places (no location sent) ─────────────────────

test('rail index: every station with a place, TfL-only and placeless ones left out, rebuilt on change', () => {
    RailStationService.replaceAll(FIXTURE);
    const index = RailStationService.index();
    assert.strictEqual(index.v, 1);
    const ids = index.stations.map(r => r[0]);
    assert.ok(ids.includes('9100WATRLMN') && ids.includes('9100STPX'));
    assert.ok(!ids.includes('9100BONDST'), 'Elizabeth line only: a TfL station to the app');
    assert.ok(!ids.includes('9100NOCOORD'), 'no place: nothing to measure from');
    assert.strictEqual(index.count, index.stations.length);
    assert.deepStrictEqual(index.stations.find(r => r[0] === '9100WATRLMN'), ['9100WATRLMN', 'London Waterloo', 'WAT', 51.50322, -0.11328]);
    assert.ok(index.stations.every(r => r.length === 5 && typeof r[3] === 'number' && typeof r[4] === 'number'));
    assert.strictEqual(RailStationService.index(), index, 'built once');
    RailStationService.put(station({ id: '9100ZZNEW', crs: 'ZZN', shortName: 'New Halt', lat: 52.123456789, lon: -1.987654321 }));
    const next = RailStationService.index();
    assert.notStrictEqual(next, index, 'a change rebuilds it');
    assert.deepStrictEqual(next.stations.find(r => r[0] === '9100ZZNEW')?.slice(3), [52.12346, -1.98765], 'five decimals');
    RailStationService.replaceAll(FIXTURE);
});

test('station list refresh: NaPTAN rail stops read, new ones added, moves and renames taken, gone ones kept (2026-12-26)', () => {
    const sp = (id: string, name: string, crs: string, lat: number, lon: number, status = 'active', type = 'RLY') =>
        `<StopPoint CreationDateTime="2024-01-01T00:00:00" Status="${status}"><AtcoCode>${id}</AtcoCode><Descriptor><CommonName>${name}</CommonName></Descriptor>` +
        `<Place><NptgLocalityRef>E1</NptgLocalityRef><Location><Translation><Longitude>${lon}</Longitude><Latitude>${lat}</Latitude></Translation></Location></Place>` +
        `<StopClassification><StopType>${type}</StopType><OffStreet><Rail><AnnotatedRailRef><TiplocRef>${id.slice(4)}</TiplocRef><CrsRef>${crs}</CrsRef>` +
        `<StationName>${name}</StationName></AnnotatedRailRef></Rail></OffStreet></StopClassification></StopPoint>`;
    const xml = '<NaPTAN><StopPoints>' + [
        sp('9100PADTON', 'London Paddington Rail Station', 'PAD', 51.515996, -0.176174),
        sp('9100BRBZON', 'Bristol Brabazon Rail Station', 'BZN', 51.5232, -2.5739),
        sp('9100OLDSTN', 'Old Halt Rail Station', 'OHT', 52, -1, 'inactive'),
        sp('9100MOVED', 'Moved Rail Station', 'MVD', 52.01, -1),
        sp('9100NOCODE', 'Nocode Rail Station', '', 53, -1),
        sp('940GZZLUPAC', 'Paddington', '', 51.5, -0.17, 'active', 'MET'),
    ].join('') + '</StopPoints></NaPTAN>';
    const naptan = parseNaptanRail(xml);
    assert.strictEqual(naptan.length, 5, 'only rail stops');
    assert.strictEqual(naptan.find(n => n.naptanId === '9100OLDSTN')!.active, false);
    const row = (naptanId: string, crs: string, name: string, lat: number, lon: number, country = 'england') =>
        ({ naptanId, tiploc: naptanId.slice(4), crs, name, shortName: shortNameOf(name), locality: shortNameOf(name), country, lat, lon });
    const current = [
        row('9100PADTON', 'PAD', 'London Paddington Rail Station', 51.515996, -0.176174),
        row('9100OLDSTN', 'OHT', 'Old Halt Rail Station', 52, -1),
        row('9100MOVED', 'MVD', 'Moved Rail Station', 52, -1),
        row('9100BRSTLTM', 'BRI', 'Bristol Temple Meads Rail Station', 51.4491, -2.5813),
    ];
    assert.deepStrictEqual(refresh(current, naptan).added, [], 'nothing added unless named');
    assert.deepStrictEqual(refresh(current, naptan).candidates.map(c => c.crs), ['BZN']);
    assert.deepStrictEqual(refresh(current, naptan, { add: new Set(['BZN']), notRail: new Set(['9100BRBZON']) }).added, [], 'a stop judged not rail is never offered');
    const r = refresh(current, naptan, { add: new Set(['BZN']) });
    assert.deepStrictEqual(r.added.map(a => [a.crs, a.shortName, a.country]), [['BZN', 'Bristol Brabazon', 'england']]);
    assert.deepStrictEqual(r.moved.map(m => m.row.crs), ['MVD'], 'about 1.1 km');
    assert.deepStrictEqual(r.gone.map(g => g.crs).sort(), ['BRI', 'OHT'], 'inactive or missing');
    assert.strictEqual(r.rows.length, 5, 'gone ones kept unless asked');
    assert.deepStrictEqual(r.noCode.map(n => n.naptanId), ['9100NOCODE']);
    assert.strictEqual(refresh(current, naptan, { removeGone: true }).rows.length, 2);
    const pad = naptan.find(n => n.naptanId === '9100PADTON')!;
    const recoded = refresh(current, [...naptan.filter(n => n !== pad), { ...pad, crs: 'PDX' }]);
    assert.strictEqual(recoded.recoded.length, 1);
    assert.strictEqual(recoded.rows.find(x => x.naptanId === '9100PADTON')!.crs, 'PAD', 'a new code is reported, not taken');
    assert.deepStrictEqual(r.rows.map(x => x.naptanId), [...r.rows.map(x => x.naptanId)].sort());
});

test('learning on staging only, copied to production by hand (2026-12-26)', async () => {
    assert.strictEqual(railLearningOn({ APP_ENV: 'staging' }), true);
    assert.strictEqual(railLearningOn({ APP_ENV: 'production' }), false);
    assert.strictEqual(railLearningOn({}), false, 'a laptop reads only');
    assert.strictEqual(railLearningOn({ APP_ENV: 'production', RAIL_LEARNING: 'on' }), true);
    assert.strictEqual(railLearningOn({ APP_ENV: 'staging', RAIL_LEARNING: 'off' }), false);

    // Off: a station's companies come from what is stored, with no look either side of now and no write.
    const origStore = RailStationOperators.store, origNow = RailStationOperators.now, origLearn = RailStationOperators.learning;
    const now = Date.UTC(2026, 11, 26, 12);
    const merges: string[] = [];
    RailStationOperators.now = () => now;
    RailStationOperators.store = {
        read: async () => ({ ops: { GW: now - 86_400_000 }, probedAt: 0 }),
        merge: async id => { merges.push(id); },
    };
    try {
        RailStationOperators.learning = false;
        assert.deepStrictEqual(await RailStationOperators.list('9100READONLY', 'ROX'), ['GW']);
        await RailStationOperators.flush();
        assert.deepStrictEqual(merges, [], 'nothing written');
    } finally {
        RailStationOperators.store = origStore; RailStationOperators.now = origNow; RailStationOperators.learning = origLearn;
    }

    // The copy: every record, what is the same counted, target-only ones listed; the guards.
    const src = new Map<string, unknown>([['9100A', { ops: { GW: 1 }, updatedAt: 5 }], ['9100B', { ops: { SW: 2 }, updatedAt: 6 }]]);
    const dst = new Map<string, unknown>([['9100A', { ops: { GW: 1 }, updatedAt: 9 }], ['9100Z', { ops: {} }]]);
    assert.deepStrictEqual(copyPlan(src, dst), { copy: ['9100B'], same: ['9100A'], prune: ['9100Z'] }, 'an unchanged record is not written again');
    assert.deepStrictEqual(copyPlan(new Map([['9100A', { ops: { GW: 1, SW: 2 } }]]), new Map([['9100A', { ops: { SW: 2, GW: 1 }, lastUpdatedTime: 3 }]])).copy, [], 'key order and stamps do not count');
    assert.deepStrictEqual(copyPlan(src, new Map([['9100Z', { deleted: true }]])).prune, [], 'marked deleted already');
    const base = { from: 'mindthetimefcm', to: 'target-live', toProject: 'target-live', prefix: '', write: true, prod: true, sourceSize: 2600 };
    assert.strictEqual(copyRefusal(base), null);
    assert.match(copyRefusal({ ...base, to: 'mindthetimefcm', toProject: 'mindthetimefcm' })!, /same project/);
    assert.strictEqual(copyRefusal({ ...base, to: 'mindthetimefcm', toProject: 'mindthetimefcm', prefix: 'test_' }), null);
    assert.match(copyRefusal({ ...base, to: 'mindthetimefcm', toProject: 'mindthetimefcm', prefix: '--write' })!, /letters, digits/,
        'a flag taken as the prefix is refused (PR #208 review)');
    assert.match(copyRefusal({ ...base, sourceSize: 10 })!, /only 10 records/);
    assert.match(copyRefusal({ ...base, toProject: 'other' })!, /--to-project target-live/);
    assert.match(copyRefusal({ ...base, to: 'app-prod', toProject: 'app-prod', prod: false })!, /--prod/);
    assert.strictEqual(copyRefusal({ ...base, write: false, toProject: undefined }), null, 'a dry run needs no project');
});

test('production reads the copy in memory, never Firestore per request (2026-12-26)', async () => {
    const origOps = RailStationOperators.store, origReach = RailStationReach.store, origNow = RailStationOperators.now;
    const now = Date.UTC(2026, 11, 26, 12);
    RailStationOperators.now = () => now;
    try {
        RailLearningReplica.docs.railStationOperators.set('9100COPYOPS', { ops: { GW: now - 86_400_000, junk: 'x' }, lastUpdatedTime: now });
        RailLearningReplica.docs.railStationReach.set('9100COPYREACH', { to: { '9100PADTON': now - 3_600_000 }, n: { '9100PADTON': 40 }, slots: {}, lastUpdatedTime: now });
        RailLearningReplica.install();
        assert.deepStrictEqual(await RailStationOperators.store.read('9100COPYOPS'), { ops: { GW: now - 86_400_000 }, probedAt: 0 });
        assert.strictEqual(await RailStationOperators.store.read('9100NONE'), null);
        assert.deepStrictEqual((await RailStationReach.store.read('9100COPYREACH'))!.n, { '9100PADTON': 40 });
        assert.strictEqual((await RailStationOperators.store.since!(now - 1)).ops.size, 1, 'changed since');
        assert.strictEqual((await RailStationOperators.store.since!(now)).ops.size, 0);
        await RailStationOperators.store.merge('9100COPYOPS', { XR: now });
        assert.deepStrictEqual(RailLearningReplica.docs.railStationOperators.get('9100COPYOPS').ops.XR, undefined, 'writes go nowhere');
    } finally {
        RailStationOperators.store = origOps; RailStationReach.store = origReach; RailStationOperators.now = origNow;
        (RailLearningReplica as any).installed = false;
        RailLearningReplica.docs.railStationOperators.clear(); RailLearningReplica.docs.railStationReach.clear();
    }
});

test('companies index: a whole read once a day, only changed stations in between (2026-12-26)', async () => {
    const origStore = RailStationOperators.store, origNow = RailStationOperators.now;
    let now = Date.UTC(2026, 11, 26, 12);
    const calls: string[] = [];
    RailStationOperators.now = () => now;
    RailStationOperators.store = {
        read: async () => null, merge: async () => {},
        all: async () => { calls.push('all'); return new Map([['9100PADTON', { GW: now }]]); },
        since: async ms => { calls.push(`since ${ms}`); return { ops: new Map([['9100EUSTON', { VT: now }]]), newest: now }; },
    };
    try {
        await RailStationOperators.loadIndex();
        const stamp = RailStationOperators.indexStamp();
        now += 3 * 3_600_000;
        await RailStationOperators.loadIndex();
        assert.deepStrictEqual(calls.map(c => c.split(' ')[0]), ['all', 'since']);
        assert.deepStrictEqual(RailStationOperators.indexed('9100PADTON'), ['GW']);
        assert.deepStrictEqual(RailStationOperators.indexed('9100EUSTON'), ['VT'], 'the changed station joins');
        assert.notStrictEqual(RailStationOperators.indexStamp(), stamp, 'pairs built from it are rebuilt');
        now += 25 * 3_600_000;
        await RailStationOperators.loadIndex();
        assert.strictEqual(calls[calls.length - 1], 'all', 'a whole read after a day');
    } finally {
        RailStationOperators.store = origStore; RailStationOperators.now = origNow;
    }
});

test('companies index: a restart starts from the copy kept on this machine (2026-12-27)', async () => {
    const origStore = RailStationOperators.store, origNow = RailStationOperators.now, origSnap = RailStationOperators.snapshot;
    let now = Date.UTC(2026, 11, 27, 12);
    const calls: string[] = [];
    let kept: any = null;
    RailStationOperators.now = () => now;
    RailStationOperators.store = {
        read: async () => null, merge: async () => {},
        all: async () => { calls.push('all'); return new Map([['9100PADTON', { GW: now }]]); },
        since: async ms => { calls.push(`since ${ms}`); return { ops: new Map(), newest: ms }; },
    };
    RailStationOperators.snapshot = { load: async () => kept, save: async s => { kept = { ...s, index: new Map(s.index) }; } };
    try {
        RailStationOperators.reset();
        await RailStationOperators.loadIndex();
        await new Promise(r => setImmediate(r));
        assert.ok(kept, 'a whole read is kept');
        // A restart an hour later: no whole read, just the changes since.
        RailStationOperators.reset();
        now += 3_600_000;
        await RailStationOperators.loadIndex();
        assert.deepStrictEqual(calls.map(c => c.split(' ')[0]), ['all', 'since']);
        assert.deepStrictEqual(RailStationOperators.indexed('9100PADTON'), ['GW'], 'the kept stations are there');
        assert.ok(RailStationOperators.indexLoaded());
        // A copy more than a day old is read whole again.
        RailStationOperators.reset();
        now += 24 * 3_600_000;
        await RailStationOperators.loadIndex();
        assert.strictEqual(calls[calls.length - 1], 'all');
        // A broken copy is no copy.
        RailStationOperators.reset();
        RailStationOperators.snapshot = { load: async () => { throw new Error('disk'); }, save: async () => {} };
        await RailStationOperators.loadIndex();
        assert.strictEqual(calls[calls.length - 1], 'all');
    } finally {
        RailStationOperators.store = origStore; RailStationOperators.now = origNow; RailStationOperators.snapshot = origSnap;
        RailStationOperators.reset();
    }
});

test('learning sweep: unknown stations first, a budget within the licence (2026-12-26)', () => {
    const known = new Map<string, unknown>([['9100B', {}], ['9100D', {}]]);
    assert.deepStrictEqual(sweepOrder(['9100D', '9100A', '9100B', '9100C'], known, false), ['9100A', '9100C', '9100B', '9100D']);
    assert.deepStrictEqual(sweepOrder(['9100D', '9100A', '9100B', '9100C'], known, true), ['9100A', '9100C']);
    assert.strictEqual(sweepBudget(undefined), 2000);
    assert.strictEqual(sweepBudget('9000'), 3000);
    assert.strictEqual(sweepBudget('-5'), 2000);
    assert.strictEqual(sweepBudget('1200'), 1200);
});

test('learning sweep: one station\'s server error skips it, a refused key or quota stops the sweep', () => {
    const gone = "National Rail unavailable for '9100GLNRTHS': HTTP 500";
    // GLT gets a 500 every time: both December sweeps stopped there.
    assert.strictEqual(afterFailure(gone, false, 1), 'skip');
    assert.strictEqual(afterFailure(gone, false, SERVER_ERRORS_IN_A_ROW - 1), 'skip');
    // Several in a row looks like National Rail itself being down.
    assert.strictEqual(afterFailure(gone, false, SERVER_ERRORS_IN_A_ROW), 'stop');
    assert.strictEqual(afterFailure('National Rail unavailable: HTTP 401', false, 0), 'stop');
    assert.strictEqual(afterFailure('National Rail unavailable: HTTP 403', false, 0), 'stop');
    assert.strictEqual(afterFailure('National Rail unavailable: HTTP 429', false, 0), 'stop');
    // The spike arrest is busy, not a refusal; timeouts and others skip.
    assert.strictEqual(afterFailure('National Rail unavailable: HTTP 429', true, 0), 'skip');
    assert.strictEqual(afterFailure('timeout after 10000 ms', false, 0), 'skip');
    assert.strictEqual(afterFailure('HTTP 4290', false, 0), 'skip');
    // About 6 saves a sweep of 2,611 stations, not 52 (each can rewrite a big station).
    assert.ok(Math.ceil(2611 / SAVE_EVERY) <= 6);
});

test('twin pairing: the shared companies index only, the same on every worker (2026-12-26)', async () => {
    const origStore = RailStationOperators.store, origNow = RailStationOperators.now;
    const now = Date.UTC(2026, 11, 26, 12);
    RailStationOperators.now = () => now;
    RailStationOperators.store = {
        read: async () => null, merge: async () => {},
        all: async () => new Map([['9100PADTON', { GW: now - 86_400_000, XR: now - 90 * 86_400_000 }]]),
    };
    try {
        await RailStationOperators.loadIndex();
        assert.strictEqual(RailStationOperators.indexLoaded(), true);
        assert.deepStrictEqual(RailStationOperators.indexed('9100PADTON'), ['GW', 'XR'], 'a company not seen for 90 days is still known: kept for good (owner, 2026-12-30)');
        RailStationOperators.observe('9100PADTON', { trainServices: [{ operatorCode: 'HX' }] });
        assert.deepStrictEqual(RailStationOperators.indexed('9100PADTON'), ['GW', 'XR'], 'what one worker has seen since is not in it');
        assert.deepStrictEqual(RailStationOperators.indexed('9100NONE'), []);
    } finally {
        RailStationOperators.store = origStore; RailStationOperators.now = origNow;
    }
});

test('twin pairing: only stations with a company other than TfL\'s own (2026-12-26)', () => {
    const { hasOwnRailCompany } = require('../controllers/stationController');
    assert.strictEqual(hasOwnRailCompany(['LO']), false, 'Clapham High Street: Overground only');
    assert.strictEqual(hasOwnRailCompany(['XR', 'LO']), false);
    assert.strictEqual(hasOwnRailCompany([]), false, 'not known yet: left out');
    assert.strictEqual(hasOwnRailCompany(['GW', 'XR']), true, 'Paddington');
    assert.strictEqual(hasOwnRailCompany(['lo', 'SN']), true);
});

test('mode order: National Rail first, left of Bus, served and switchable (2026-12-26)', () => {
    const { orderModes, railModeFirst } = require('../services/railBannerService');
    const list = [{ modeName: 'bus' }, { modeName: 'dlr' }, { modeName: 'national-rail' }, { modeName: 'tube' }];
    assert.deepStrictEqual(orderModes(list, true).map((m: any) => m.modeName), ['national-rail', 'bus', 'dlr', 'tube']);
    assert.deepStrictEqual(orderModes(list, false).map((m: any) => m.modeName), ['bus', 'dlr', 'national-rail', 'tube'], 'off: the list as it came');
    const noRail = [{ modeName: 'bus' }, { modeName: 'tube' }];
    assert.strictEqual(orderModes(noRail, true), noRail, 'a build not offered National Rail: untouched');
    assert.strictEqual(railModeFirst({} as any), true, 'on by default');
    assert.strictEqual(railModeFirst({ RAIL_MODE_FIRST: 'false' } as any), false);
});

test('rail index endpoint: public and cached, never takes a location', () => {
    RailStationService.replaceAll(FIXTURE);
    const r: any = res();
    const headers: Record<string, string> = {};
    r.set = (k: string, v: string) => { headers[k] = v; return r; };
    StationController.getRailIndex({ query: { lat: '51.5', lon: '-0.1' }, params: {}, headers: {} } as any, r);
    assert.strictEqual(r.statusCode, 200);
    // No TfL stops or companies index loaded here: the plain list, kept five
    // minutes rather than a day so the full one follows soon (PR #208 review).
    assert.strictEqual(headers['Cache-Control'], 'public, max-age=300');
    assert.strictEqual(r.body, RailStationService.index(), 'the same for everyone: a location in the query changes nothing');
    RailStationService.replaceAll([]);
    const empty: any = res(); empty.set = () => empty;
    StationController.getRailIndex({ query: {}, params: {}, headers: {} } as any, empty);
    assert.strictEqual(empty.statusCode, 503, 'not loaded yet is "retry", never an empty list');
    RailStationService.replaceAll(FIXTURE);
});

test('rail index: the TfL ids at a station ride as a sixth cell, only where there are some (2026-12-26)', () => {
    RailStationService.replaceAll(FIXTURE);
    const plain = RailStationService.index();
    const withTwins = RailStationService.index({ key: 't1', of: id => id === '9100WATRLMN' ? ['940GZZLUWLO'] : undefined });
    assert.notStrictEqual(withTwins, plain, 'its own build');
    assert.deepStrictEqual(withTwins.stations.find(r => r[0] === '9100WATRLMN'), ['9100WATRLMN', 'London Waterloo', 'WAT', 51.50322, -0.11328, ['940GZZLUWLO']]);
    assert.ok(withTwins.stations.filter(r => r[0] !== '9100WATRLMN').every(r => r.length === 5), 'five cells elsewhere, as builds from before read');
    assert.strictEqual(RailStationService.index({ key: 't1', of: () => undefined }), withTwins, 'kept while its key is the same');
    assert.deepStrictEqual(RailStationService.index(), plain, 'and the plain list is unchanged');
    RailStationService.replaceAll(FIXTURE);
});

test('interchange: each TfL stop at a rail station goes to one station, for "National Rail at Paddington" (2026-12-26)', () => {
    const stops: TflStop[] = [
        { commonName: 'Paddington Underground Station', lat: 51.51650, lon: -0.17720, modes: ['tube'], ids: ['940GZZLUPAC'] },
        { commonName: 'Paddington (H&C Line)-Underground', lat: 51.51840, lon: -0.17800, modes: ['tube'], ids: ['940GZZLUPAH'] },
        { commonName: 'Paddington', lat: 51.51560, lon: -0.17660, modes: ['elizabeth-line'], ids: ['910GPADTLL'] },
        { commonName: 'Edgware Road (Circle Line) Underground Station', lat: 51.5199, lon: -0.1679, modes: ['tube'], ids: ['940GZZLUERC'] },
        { commonName: 'Paddington Green', lat: 51.5175, lon: -0.1740, modes: ['bus'], ids: ['490000173RF'] },
        { commonName: "King's Cross St. Pancras Underground Station", lat: 51.5308, lon: -0.1238, modes: ['tube'], ids: ['940GZZLUKSX'] },
        { commonName: 'Woolwich Arsenal DLR Station', lat: 51.490073, lon: 0.069387, modes: ['dlr'], ids: ['940GZZDLWLA'] },
    ];
    const ix = new RailInterchange(stops);
    const st = (id: string, name: string, shortName: string, lat: number, lon: number, tflTwinIds: string[] = []) => ({ id, name, shortName, lat, lon, tflTwinIds });
    const twins = ix.twinIds([
        st('9100PADTON', 'London Paddington Rail Station', 'London Paddington', 51.51690, -0.17710, ['910GPADTON']),
        st('9100KNGX', 'London Kings Cross Rail Station', 'London Kings Cross', 51.53200, -0.12330),
        st('9100STPX', 'London St Pancras International', 'St Pancras International', 51.532514, -0.126463),
        st('9100WWA', 'Woolwich Arsenal Rail Station', 'Woolwich Arsenal', 51.48990, 0.06920),
        st('9100BCSTRVG', 'Bicester Village Rail Station', 'Bicester Village', 51.8930, -1.1490),
    ]);
    assert.deepStrictEqual(twins.get('9100PADTON'), ['910GPADTLL', '910GPADTON', '940GZZLUPAC', '940GZZLUPAH'],
        'both Tube stations, the Elizabeth line and its own twin; never the bus stop, nor Edgware Road');
    assert.deepStrictEqual(twins.get('9100KNGX'), ['940GZZLUKSX'], "King's Cross St. Pancras to the nearer of the two it names");
    assert.strictEqual(twins.get('9100STPX'), undefined, 'a stop goes to one station only');
    assert.deepStrictEqual(twins.get('9100WWA'), ['940GZZDLWLA'], 'the DLR too');
    assert.strictEqual(twins.get('9100BCSTRVG'), undefined, 'no TfL stop near: left out');
    assert.deepStrictEqual(ix.modesNear(st('9100PADTON', 'London Paddington Rail Station', 'London Paddington', 51.51690, -0.17710)), ['elizabeth-line', 'tube'],
        'the roundels are unchanged');

    // Within 500 m by place alone (owner, 2026-12-26), below any match by name.
    const near = new RailInterchange([
        { commonName: 'Bank DLR Station', lat: 51.5133, lon: -0.0886, modes: ['dlr'], ids: ['940GZZDLBNK'] },
        { commonName: 'Shadwell DLR Station', lat: 51.5117, lon: -0.0567, modes: ['dlr'], ids: ['940GZZDLSHA'] },
    ]);
    const nearTwins = near.twinIds([st('9100CANONST', 'London Cannon Street Rail Station', 'London Cannon Street', 51.5113, -0.0904)]);
    assert.deepStrictEqual(nearTwins.get('9100CANONST'), ['940GZZDLBNK'], 'Bank, about 260 m away; never Shadwell, 2 km away');
    assert.strictEqual(near.twinIds([st('9100CANONST', 'London Cannon Street Rail Station', 'London Cannon Street', 51.5113, -0.0904)], 200).get('9100CANONST'), undefined,
        'outside the radius: none');
});

// ── Builder (seeder logic) ───────────────────────────────────────────────────

test('board: a replacement bus counts towards a full board (York, 2026-12-21)', () => {
    const at = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const trains = Array.from({ length: 9 }, (_, i) => ({ serviceID: `t${i}`, std: at(21 * 60 + 38 + 7 * i) }));
    const withBus = { trainServices: trains, busServices: [{ serviceID: 'bus', std: '22:10' }] } as any;
    assert.equal(isBusy(withBus, 10), true, 'nine trains and a bus in 56 minutes is busy');
    assert.equal(isBusy({ trainServices: trains } as any, 10), false, 'nine trains alone are not a full board');
});

test('board: busy is measured from when the board was made, not from a late first train', () => {
    // York at 22:01: a 21:38 running late, then nine trains to 22:39.
    const stds = ['21:38', '22:02', '22:05', '22:05', '22:11', '22:23', '22:31', '22:34', '22:39', '22:39'];
    const board = { generatedAt: '2026-12-21T22:01:30+00:00', trainServices: stds.map((std, i) => ({ serviceID: `t${i}`, std })) } as any;
    assert.equal(isBusy(board, 10), true, 'ten trains in the next 38 minutes');
    const later = { ...board, generatedAt: '2026-12-21T21:30:00+00:00' };
    assert.equal(isBusy(later, 10), false, 'the same trains seen at 21:30 reach 69 minutes ahead');
});

test('builder: the real station list gives one station per CRS, with no errors', () => {
    const { docs, errors } = buildRailStations(SOURCE, null, 1);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(docs.length, new Set(SOURCE.map(s => s.crs)).size);
    assert.strictEqual(docs.reduce((n, d) => n + d.memberIds.length, 0), SOURCE.length, 'every source row is a member somewhere');
    const clj = docs.find(d => d.crs === 'CLJ')!;
    assert.strictEqual(clj.memberIds.length, 5);
    assert.strictEqual(clj.memberIds[0], clj.id, 'canonical first');
    assert.ok(docs.every(d => d.stationNaptan === d.id && typeof d.lastUpdatedTime === 'number'));
    assert.ok(docs.every(d => !('modes' in d) && !('searchKeys' in d)), 'no TfL schema');
});

test('builder: canonical member prefers coordinates, then the shortest name', () => {
    const glc = SOURCE.filter(s => s.crs === 'GLC');
    assert.strictEqual(pickCanonical(glc).shortName, 'Glasgow Central');
    const abw = SOURCE.filter(s => s.crs === 'ABW');
    assert.strictEqual(pickCanonical(abw).naptanId, '9100ABWD', 'the Elizabeth line row has no coordinates');
});

test('builder: is stable across runs (re-seeding never moves a board id)', () => {
    const a = buildRailStations(SOURCE, null, 1).docs.map(d => d.id);
    const b = buildRailStations([...SOURCE].reverse(), null, 2).docs.map(d => d.id);
    assert.deepStrictEqual(a, b);
});

test('builder: inherits coordinates from the TfL doc named by coordsFrom, and finds twins', () => {
    const src: RailStationSource[] = [{ naptanId: '9100BONDST', tiploc: 'BONDST', crs: 'BDS', name: 'Bond Street', shortName: 'Bond Street', coordsFrom: '910GBONDST' }];
    const tfl = { get: (id: string) => (id === '910GBONDST' ? { lat: 51.5142, lon: -0.1494 } : undefined) };
    const { docs, warnings } = buildRailStations(src, tfl, 1);
    assert.strictEqual(docs[0].lat, 51.5142);
    assert.deepStrictEqual(docs[0].tflTwinIds, ['910GBONDST']);
    assert.ok(docs[0].geoHash && docs[0].geoHash.length === 9);
    assert.deepStrictEqual(warnings, []);
    const none = buildRailStations(src, null, 1);
    assert.strictEqual(none.docs[0].lat, undefined);
    assert.strictEqual(none.warnings.length, 1);
});

test('builder: rejects ids that are not 9100+TIPLOC and bad CRS codes', () => {
    const { errors } = buildRailStations([
        { naptanId: '9100ABC', tiploc: 'XYZ', crs: 'ABC', name: 'a', shortName: 'a' },
        { naptanId: '9100DEF', tiploc: 'DEF', crs: 'de', name: 'b', shortName: 'b' },
    ], null, 1);
    assert.strictEqual(errors.length, 2);
});

test('geohash: matches the value the Syncer stored for King\'s Cross St Pancras', () => {
    assert.strictEqual(geoHash(51.530663, -0.123194), 'gcpvjhy7c');
});

// ── Index ────────────────────────────────────────────────────────────────────

test('fold: apostrophes, full stops, "Saint" and "&" fold on both sides', () => {
    assert.strictEqual(fold("King's Cross"), fold('kings cross'));
    assert.strictEqual(fold('St. Pancras'), fold('Saint Pancras'));
    assert.strictEqual(fold('Highbury & Islington'), 'highbury and islington');
});

test('index: get by canonical id, any member id, or CRS', () => {
    RailStationService.replaceAll(FIXTURE);
    assert.strictEqual(RailStationService.get('9100STPADOM')?.id, '9100STPX');
    assert.strictEqual(RailStationService.get('stp')?.id, '9100STPX');
    assert.strictEqual(RailStationService.get('9100WATRLMN')?.crs, 'WAT');
    assert.strictEqual(RailStationService.get('910GPADTON'), undefined, 'a TfL id is never a rail station');
    assert.strictEqual(RailStationService.idForCrs('???'), undefined);
});

test('index: put replaces, remove drops members and CRS', () => {
    RailStationService.replaceAll(FIXTURE);
    RailStationService.put({ ...FIXTURE[3], memberIds: ['9100STPX'] });
    assert.strictEqual(RailStationService.get('9100STPADOM'), undefined, 'a member dropped by an update stops resolving');
    RailStationService.remove('9100STPX');
    assert.strictEqual(RailStationService.get('STP'), undefined);
    assert.strictEqual(RailStationService.size(), FIXTURE.length - 1);
});

test('search: an exact CRS ranks first ("wat" is Waterloo, not Watford)', () => {
    RailStationService.replaceAll(FIXTURE);
    const hits = RailStationService.search('wat');
    assert.strictEqual(hits[0].id, '9100WATRLMN');
    assert.ok(hits.some(h => h.id === '9100WATFDJ'));
});

test('search: names match without the apostrophe and on any word', () => {
    RailStationService.replaceAll(FIXTURE);
    assert.strictEqual(RailStationService.search("king's cross")[0].id, '9100KNGX');
    assert.strictEqual(RailStationService.search('pancras')[0].id, '9100STPX');
    assert.strictEqual(RailStationService.search('saint pancras')[0].id, '9100STPX');
});

test('search: with a location, ties go nearest first and carry a distance', () => {
    RailStationService.replaceAll(FIXTURE);
    const hits = RailStationService.search('london', 51.5155, -0.1755);
    assert.strictEqual(hits[0].id, '9100PADTON');
    assert.ok(typeof hits[0].distance === 'number');
});

test('search order: London termini match without "London", near first, then the bigger station (2026-12-25)', () => {
    const extra: RailStation[] = [
        station({ id: '9100WLOO', crs: 'WLO', shortName: 'Waterloo (Merseyside)', lat: 53.4750, lon: -3.0250 }),
        station({ id: '9100CLPHMJN', crs: 'CLJ', shortName: 'Clapham Junction', lat: 51.4642, lon: -0.1703 }),
        station({ id: '9100CLPHMHS', crs: 'CLP', shortName: 'Clapham High Street', lat: 51.4655, lon: -0.1325 }),
        station({ id: '9100CLAPHAM', crs: 'CPY', shortName: 'Clapham (N Yorks)', lat: 54.1060, lon: -2.4100 }),
        station({ id: '9100MNCRPIC', crs: 'MAN', shortName: 'Manchester Piccadilly', lat: 53.4774, lon: -2.2309 }),
        station({ id: '9100MNCRIAP', crs: 'MIA', shortName: 'Manchester Airport', lat: 53.3651, lon: -2.2731 }),
        station({ id: '9100MNCROXR', crs: 'MCO', shortName: 'Manchester Oxford Road', lat: 53.4740, lon: -2.2420 }),
    ];
    RailStationService.replaceAll([...FIXTURE, ...extra]);
    try {
        // Without any size, "London Waterloo" now starts with "waterloo" (it used to rank below Merseyside's).
        assert.deepStrictEqual(RailStationService.search('waterloo').map(s => s.id), ['9100WATRLMN', '9100WLOO']);
        const ids = (q: Record<string, unknown>) => NationalRailSelection.search(q, twinModes).map(o => o.id);
        // Nowhere to measure from: the bigger station first.
        assert.strictEqual(ids({ searchKey: 'clapham' })[0], '9100CLPHMJN', 'Clapham Junction, not North Yorkshire');
        assert.strictEqual(ids({ searchKey: 'manchester' })[0], '9100MNCRPIC', 'Piccadilly, not the airport by the alphabet');
        // In London: the London Claphams first, the junction leading; Yorkshire's last.
        assert.deepStrictEqual(ids({ searchKey: 'clapham', lat: 51.5074, lon: -0.1278 }), ['9100CLPHMJN', '9100CLPHMHS', '9100CLAPHAM']);
        // In the Yorkshire Dales: the Clapham beside you first.
        assert.strictEqual(ids({ searchKey: 'clapham', lat: 54.11, lon: -2.40 })[0], '9100CLAPHAM');
        // From London every Manchester station is far: size, then nearness (the airport mark lifts it over Oxford Road).
        assert.deepStrictEqual(ids({ searchKey: 'manchester', lat: 51.5074, lon: -0.1278 }), ['9100MNCRPIC', '9100MNCRIAP', '9100MNCROXR']);
        // A learned reach lifts a station too: Oxford Road's trains reaching 200 places put it above the airport.
        const lifted = NationalRailSelection.search({ searchKey: 'manchester' }, twinModes, { reachSizeOf: id => (id === '9100MNCROXR' ? 200 : 0) }).map(o => o.id);
        assert.ok(lifted.indexOf('9100MNCROXR') < lifted.indexOf('9100MNCRIAP'));
        // An exact code still beats everything.
        assert.strictEqual(ids({ searchKey: 'cpy' })[0], '9100CLAPHAM');
    } finally {
        RailStationService.replaceAll(FIXTURE);
    }
});

test('search order: the exact name first, even where a longer name is nearer (Bicester Village, 2026-12-25)', () => {
    const extra: RailStation[] = [
        station({ id: '9100OXFD', crs: 'OXF', shortName: 'Oxford', lat: 51.7535, lon: -1.2700 }),
        station({ id: '9100OXFDPKY', crs: 'OXP', shortName: 'Oxford Parkway', lat: 51.8044, lon: -1.2771 }),
        station({ id: '9100MNCROXR2', crs: 'MCO', shortName: 'Manchester Oxford Road', lat: 53.4740, lon: -2.2420 }),
        station({ id: '9100BCSTRVL', crs: 'BIT', shortName: 'Bicester Village', lat: 51.8936, lon: -1.1497 }),
    ];
    RailStationService.replaceAll([...FIXTURE, ...extra]);
    try {
        // Measured from Bicester Village: the Parkway is 8 miles away and Oxford 11 (outside "near").
        const fromBicester = RailStationService.search('oxford', 51.8936, -1.1497).map(s => s.id);
        assert.deepStrictEqual(fromBicester, ['9100OXFD', '9100OXFDPKY', '9100MNCROXR2']);
        // A start of a name still comes before a word inside one.
        assert.deepStrictEqual(RailStationService.search('oxford').map(s => s.id), ['9100OXFD', '9100OXFDPKY', '9100MNCROXR2']);
        // London's termini count as exact without "London".
        assert.strictEqual(RailStationService.search('waterloo')[0].id, '9100WATRLMN');
    } finally {
        RailStationService.replaceAll(FIXTURE);
    }
});

test('principal stations: the busiest stations count 2 more as junctions', () => {
    assert.strictEqual(NationalRailSelection.junctionSize([], [], [], undefined, 'MAN'), 2);
    assert.strictEqual(NationalRailSelection.junctionSize([], [], [], undefined, 'MCO'), 0);
    assert.ok(PRINCIPAL_STATIONS.has('WAT') && PRINCIPAL_STATIONS.has('EDB') && !PRINCIPAL_STATIONS.has('WOK'));
});

test('nearby: within 30 miles (owner, 2026-12-21), nearest first, never a station without coordinates', () => {
    RailStationService.replaceAll(FIXTURE);
    const near = RailStationService.nearby(51.5310, -0.1240);
    assert.deepStrictEqual(near.slice(0, 2).map(s => s.id), ['9100KNGX', '9100STPX']);
    assert.ok(near.some(s => s.id === '9100WOKING'), 'Woking is 25 km away, inside 30 miles');
    assert.ok(!RailStationService.nearby(51.5310, -0.1240, 3000).some(s => s.id === '9100WOKING'), 'and outside 3 km');
    assert.ok(!RailStationService.nearby(0, 0, 1e8).some(s => s.id === '9100NOCOORD'));
});

// ── Selection responses ──────────────────────────────────────────────────────

test('selection: search option shape (CONTRACT §3.2), "Also here" from twins, bus never named', () => {
    RailStationService.replaceAll(FIXTURE);
    const [pad] = NationalRailSelection.search({ searchKey: 'paddington' }, twinModes);
    assert.deepStrictEqual(pad, {
        id: '9100PADTON', label: 'London Paddington', secondaryLabel: 'PAD', iconUrl: null,
        tags: [], crs: 'PAD', alsoHere: ['elizabeth-line'], badges: [], operators: [], tflOnly: null,
    });
    const [bond] = NationalRailSelection.search({ searchKey: 'bond' }, twinModes);
    assert.strictEqual(bond.tflOnly, 'elizabeth-line');
});

test('selection: airport and ferry marks by station code, companies passed through (2026-12-25)', () => {
    RailStationService.replaceAll(FIXTURE);
    const st = (crs: string) => ({ crs } as any);
    assert.deepStrictEqual(NationalRailSelection.badges(st('GTW')), ['airport']);
    assert.deepStrictEqual(NationalRailSelection.badges(st('BHI')), ['airport'], 'Birmingham International, no "airport" in its name');
    assert.deepStrictEqual(NationalRailSelection.badges(st('IVA')), ['airport']);
    assert.deepStrictEqual(NationalRailSelection.badges(st('WMS')), ['ferry'], 'Wemyss Bay');
    assert.deepStrictEqual(NationalRailSelection.badges(st('WMB')), [], 'Wembley Central is not Wemyss Bay');
    assert.deepStrictEqual(NationalRailSelection.badges(st('PAD')), []);
    const [pad] = NationalRailSelection.search({ searchKey: 'paddington' }, twinModes, {
        operatorsOf: id => id === '9100PADTON' ? ['GW', 'HX', 'XR'] : [],
        modesNear: st => st.id === '9100PADTON' ? ['tube', 'bus'] : [],
    });
    assert.deepStrictEqual(pad.operators, ['GW', 'HX', 'XR']);
    assert.deepStrictEqual(pad.alsoHere, ['elizabeth-line', 'tube'], 'the Tube next door joins the twins; never bus');
});

test('interchange: the Tube station beside a rail station, by place and name (2026-12-25)', () => {
    const stops: TflStop[] = [
        { commonName: 'Farringdon Underground Station', lat: 51.5203, lon: -0.1053, modes: ['tube', 'bus'] },
        { commonName: "King's Cross St. Pancras Underground Station", lat: 51.5308, lon: -0.1238, modes: ['tube'] },
        { commonName: 'Euston Square Underground Station', lat: 51.5257, lon: -0.1359, modes: ['tube'] },
        { commonName: 'Euston Underground Station', lat: 51.5282, lon: -0.1337, modes: ['tube'] },
        { commonName: 'Farringdon Road', lat: 51.5205, lon: -0.1050, modes: ['bus'] },
        { commonName: 'Wimbledon Tram Stop', lat: 51.4214, lon: -0.2064, modes: ['tram'] },
        { commonName: 'Barbican Underground Station', lat: 51.5204, lon: -0.0979, modes: ['tube'] },
        { commonName: 'Canary Wharf Underground Station', lat: 51.503585, lon: -0.018582, modes: ['tube'] },
        { commonName: 'Woolwich Arsenal DLR Station', lat: 51.490073, lon: 0.069387, modes: ['dlr'] },
    ];
    const ix = new RailInterchange(stops);
    const st = (id: string, name: string, shortName: string, lat: number, lon: number) => ({ id, name, shortName, lat, lon });
    assert.deepStrictEqual(ix.modesNear(st('9100ZFD', 'Farringdon', 'Farringdon', 51.5202, -0.1052)), ['tube'], 'not Barbican: another name');
    // Staging's own coordinates (2026-12-25).
    assert.deepStrictEqual(ix.modesNear(st('9100STP', 'London St Pancras International', 'St Pancras International', 51.532514, -0.126463)), ['tube'],
        'King\'s Cross St. Pancras, 306 m: two words of the name');
    assert.deepStrictEqual(ix.modesNear(st('9100EUS', 'London Euston', 'London Euston', 51.5281, -0.1339)), ['tube'], 'Euston only: Euston Square is a walk away');
    assert.deepStrictEqual(ix.modesNear(st('9100CWX', 'Canary Wharf', 'Canary Wharf', 51.50607, -0.01892)), ['tube'], 'the same name, 280 m');
    assert.deepStrictEqual(ix.modesNear(st('9100WWC', 'Woolwich', 'Woolwich', 51.49180, 0.07150)), [], 'one word, 250 m: Woolwich Arsenal is another station');
    assert.deepStrictEqual(ix.modesNear(st('9100WIM', 'Wimbledon', 'Wimbledon', 51.4214, -0.2064)), ['tram']);
    assert.deepStrictEqual(ix.modesNear(st('9100BIT', 'Bicester Village', 'Bicester Village', 51.8930, -1.1490)), []);
    assert.deepStrictEqual(ix.modesNear({ id: '9100X', name: 'X', shortName: 'X', lat: undefined, lon: undefined } as any), [], 'no place, nothing claimed');
    assert.deepStrictEqual(nameWords("King's Cross St. Pancras Underground Station"), ['kings', 'cross', 'st', 'pancras']);
    assert.strictEqual(sharesName(['euston'], ['euston', 'square']), true, 'a shared word is a name match; the distance rules out Euston Square');
    assert.strictEqual(sharesName(['farringdon'], ['barbican']), false);
    assert.strictEqual(nameReach(['canary', 'wharf'], ['canary', 'wharf']), 400);
    assert.strictEqual(nameReach(['st', 'pancras'], ['kings', 'cross', 'st', 'pancras']), 320);
    assert.strictEqual(nameReach(['euston'], ['euston', 'square']), 220);
    assert.strictEqual(nameReach(['euston'], ['barbican']), 0);
});

test('operators index: a search reads every station from memory, old companies kept for good (2026-12-30)', async () => {
    const origStore = RailStationOperators.store;
    const origNow = RailStationOperators.now;
    const now = Date.UTC(2026, 11, 25, 12, 0);
    const day = 86_400_000;
    let reads = 0;
    RailStationOperators.store = {
        async read() { reads++; return null; },
        async merge() {},
        async all() {
            return new Map<string, Record<string, number>>([
                ['9100PADTON', { XR: now - day, GW: now - 2 * day, HX: now - 3 * day, OLD: now - 40 * day }],
                ['9100KNGX', { GN: now - day }],
            ]);
        },
    };
    RailStationOperators.now = () => now;
    RailStationOperators.reset();
    try {
        assert.deepStrictEqual(RailStationOperators.cached('9100PADTON'), [], 'nothing before the index is read');
        assert.strictEqual(await RailStationOperators.loadIndex(), 2);
        assert.deepStrictEqual(RailStationOperators.cached('9100PADTON'), ['GW', 'HX', 'OLD', 'XR'], 'sorted; 40 days old is kept (owner, 2026-12-30)');
        assert.strictEqual(RailStationOperators.keptSince(now), -Infinity, 'nothing expires');
        assert.deepStrictEqual(RailStationOperators.indexed('9100PADTON'), ['GW', 'HX', 'OLD', 'XR'], 'the shared index keeps it too');
        assert.deepStrictEqual(RailStationOperators.cached('9100NOPE'), []);
        assert.strictEqual(reads, 0, 'no read a station');
        RailStationOperators.store = { async read() { return null; }, async merge() {}, async all() { throw new Error('quota'); } };
        await assert.rejects(RailStationOperators.loadIndex());
        assert.deepStrictEqual(RailStationOperators.cached('9100KNGX'), ['GN'], 'a failed read keeps the index it had');
    } finally {
        RailStationOperators.store = origStore;
        RailStationOperators.now = origNow;
        RailStationOperators.reset();
    }
});

test('selection: an unfilled {token} is not a query; falls to nearby when there is a location', () => {
    RailStationService.replaceAll(FIXTURE);
    assert.deepStrictEqual(NationalRailSelection.search({ searchKey: '{searchKey}' }, twinModes), []);
    const near = NationalRailSelection.search({ searchKey: '{searchKey}', lat: '51.531', lon: '-0.124' }, twinModes);
    assert.strictEqual(near[0].id, '9100KNGX');
    assert.ok(/ · /.test(near[0].secondaryLabel), 'nearby rows show a distance');
});

test('selection: exactly one line for a known station, none for an unknown one', () => {
    RailStationService.replaceAll(FIXTURE);
    assert.deepStrictEqual(NationalRailSelection.lines('9100WATRLMN').map(l => l.id), ['national-rail']);
    assert.deepStrictEqual(NationalRailSelection.lines('9100NOPE'), [], 'never "every line for the mode"');
});

test('selection: one "all" direction, frequent calling points as chips, rail search flag', () => {
    RailStationService.replaceAll(FIXTURE);
    const [dir, ...rest] = NationalRailSelection.route('9100WATRLMN');
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(dir.id, 'all');
    assert.strictEqual(dir.originStationId, '9100WATRLMN');
    assert.deepStrictEqual(dir.destinations.map(d => d.id), ['9100WOKING']);
    assert.strictEqual(dir.railCallingPointSearch, true);
    assert.deepStrictEqual(NationalRailSelection.route('9100NOPE'), []);
    assert.strictEqual(NationalRailSelection.route('9100STPADOM')[0].originStationId, '9100STPX', 'member id resolves');
});

// ── Controller dispatch: rail never reaches TfL code ─────────────────────────

test('controllers: /stations/search with mode=national-rail answers from the rail index only', async () => {
    RailStationService.replaceAll(FIXTURE);
    const realQ = DataCacheService.searchStationsByQuery;
    (DataCacheService as any).searchStationsByQuery = () => { throw new Error('TfL search must not run'); };
    try {
        const r = res();
        await StationController.searchStations({ query: { searchKey: 'woking', mode: 'national-rail' }, headers: {} } as any, r);
        assert.strictEqual(r.body[0].id, '9100WOKING');
    } finally { (DataCacheService as any).searchStationsByQuery = realQ; }
});

test('controllers: /lines/national-rail/route never touches the TfL route cascade', async () => {
    RailStationService.replaceAll(FIXTURE);
    const realGet = DataCacheService.getRoute;
    (DataCacheService as any).getRoute = () => { throw new Error('TfL route cache must not be read'); };
    try {
        const r = res();
        await LineController.getLineRoute({ params: { lineId: 'national-rail' }, query: { station: '9100WATRLMN', mode: 'national-rail' } } as any, r);
        assert.strictEqual(r.statusCode, 200);
        assert.strictEqual(r.body[0].id, 'all');
        const r2 = res();
        await LineController.getLinesByMode({ params: { mode: 'national-rail' }, query: { station: '9100WATRLMN' } } as any, r2);
        assert.deepStrictEqual(r2.body.map((l: any) => l.id), ['national-rail']);
    } finally { (DataCacheService as any).getRoute = realGet; }
});

test('controllers: /stations/resolve maps a member to the canonical id, 404s an unknown one, 503s a cold index', () => {
    RailStationService.replaceAll(FIXTURE);
    const q = (station: string) => ({ query: { station, mode: 'national-rail', line: 'national-rail', direction: 'all' } } as any);
    const ok = res(); StationController.resolveStation(q('9100STPADOM'), ok);
    assert.deepStrictEqual(ok.body, { naptanId: '9100STPX' });
    const missing = res(); StationController.resolveStation(q('9100NOPE'), missing);
    assert.strictEqual(missing.statusCode, 404);
    RailStationService.replaceAll([]);
    const realReady = DataCacheService.getIsReady;
    (DataCacheService as any).getIsReady = () => false;
    try {
        const cold = res(); StationController.resolveStation(q('9100STPX'), cold);
        assert.strictEqual(cold.statusCode, 503);
    } finally { (DataCacheService as any).getIsReady = realReady; }
});

// ── Mode tile gate ───────────────────────────────────────────────────────────

test('gate: needs the flag for that platform AND the version floor', () => {
    const on = () => true, off = () => false;
    const min = { ios: '1.3', android: '2.1' };
    assert.strictEqual(railModeAllowed('ios;1.3;40', on, min), true);
    assert.strictEqual(railModeAllowed('ios;1.2.9;39', on, min), false, 'old build');
    assert.strictEqual(railModeAllowed('ios;1.3;40', off, min), false, 'flag off');
    assert.strictEqual(railModeAllowed('android;2.1.0;7', on, min), true);
    assert.strictEqual(railModeAllowed('web;1;1', on, min), false);
    assert.strictEqual(railModeAllowed(undefined, on, min), false);
    assert.strictEqual(railModeAllowed('ios;;', on, min), false, 'unreadable version');
    assert.strictEqual(railModeAllowed('ios;5.0;1', on), false, 'the shipped floor (999) admits nothing yet');
});

test('gate: /modes drops national-rail for a caller that cannot render it, keeps every other mode', () => {
    const modes = [{ modeName: 'tube' }, { modeName: 'national-rail' }, { modeName: 'bus' }];
    assert.deepStrictEqual(filterModesForClient(modes, 'ios;1;1', () => false).map(m => m.modeName), ['tube', 'bus']);
    assert.strictEqual(filterModesForClient(modes, 'ios;1;1', () => true).length, 3);
});

// ── Saved rail stations and builds that cannot show them ─────────────────────

test('account: only a rail-aware build is shown saved rail stations, whatever the flags', () => {
    const min = { ios: '1.3', android: '2.1' };
    assert.strictEqual(railAwareClient('ios;1.3;40', min), true);
    assert.strictEqual(railAwareClient('android;2.1.0;7', min), true);
    assert.strictEqual(railAwareClient('ios;1.2;39', min), false, 'the iOS build in the App Store today');
    assert.strictEqual(railAwareClient('android;2.0.4;6', min), false);
    assert.strictEqual(railAwareClient(undefined, min), false, 'a build that does not say what it is');
    assert.strictEqual(railAwareClient('web;9;9', min), false);
    assert.strictEqual(railAwareClient('ios;5.0;1'), false, 'the shipped floor (999) admits nothing yet');
});

test('account: rail entries are told by mode or by a 9100 id, in both lists', () => {
    assert.strictEqual(isRailStationEntry({ id: '9100PADTON', mode: 'national-rail' }), true);
    assert.strictEqual(isRailStationEntry({ id: '9100PADTON', mode: '' }), true);
    assert.strictEqual(isRailStationEntry({ id: '940GZZLUOXC', mode: 'tube' }), false);
    assert.strictEqual(isRailStationEntry({ id: '910GPADTON', mode: 'elizabeth-line' }), false, 'a TfL rail id is not ours');
    assert.strictEqual(isRailStationEntry(null), false);
    assert.strictEqual(isRailBoardEntry({ id: 'HUB', selections: [{ naptanId: '9100PADTON', mode: 'national-rail' }] }), true);
    assert.strictEqual(isRailBoardEntry({ id: '9100CLPHMJN', selections: [] }), true);
    assert.strictEqual(isRailBoardEntry({ id: 'HUBGZZLUKSX', selections: [{ naptanId: '940GZZLUKSX', mode: 'tube' }] }), false);
});

test('account: an older build is sent the account without its rail stations, a new one with them', () => {
    const min = { ios: '1.3', android: '2.1' };
    const profile = {
        uid: 'u',
        stations: [{ id: '940GZZLUOXC', mode: 'tube' }, { id: '9100PADTON', mode: 'national-rail' }],
        boards: [
            { id: 'HUBGZZLUOXC', selections: [{ naptanId: '940GZZLUOXC', mode: 'tube' }] },
            { id: '9100PADTON', selections: [{ naptanId: '9100PADTON', mode: 'national-rail' }] },
        ],
    };
    const env = { ...process.env };
    process.env.NATIONALRAIL_MIN_VERSION_IOS = min.ios;
    try {
        const old = profileForClient(profile, 'ios;1.2;39');
        assert.deepStrictEqual(old.stations.map(s => s.id), ['940GZZLUOXC']);
        assert.deepStrictEqual(old.boards.map(b => b.id), ['HUBGZZLUOXC']);
        assert.strictEqual(old.uid, 'u');
        assert.strictEqual(profile.stations.length, 2, 'the stored copy is not touched');
        assert.strictEqual(profileForClient(profile, 'ios;1.3;40'), profile, 'a rail-aware build gets it as stored');
    } finally { process.env = env; }
});

test('search order: the name that starts with the query first, then a later word, then inside a word (2026-12-26)', () => {
    const st = (commonName: string, naptanId = 'X') => ({ commonName, naptanId }) as any;
    const tier = (name: string, q: string) => DataCacheService.matchTier(st(name), q);
    assert.strictEqual(tier('Greenwich DLR Station', 'Greenwich DLR Station'), 0);
    assert.strictEqual(tier('Cutty Sark (for Maritime Greenwich) DLR Station', 'Greenwich DLR Station'), 1);
    assert.strictEqual(tier("King's Cross St. Pancras Underground Station", 'kings'), 0, 'punctuation-blind');
    assert.strictEqual(tier('Barkingside Underground Station', 'kings'), 2, 'inside a word');
    assert.strictEqual(tier('Bank Station', '940GZZLUBNK'), 3);
    assert.strictEqual(DataCacheService.matchTier(st('Bank Station', '940GZZLUBNK'), '940gzzlubnk'), 2, 'the stop code');
    assert.strictEqual(tier('Anything', '...'), 3, 'nothing to match');
    // A stop whose own key is the query (bus route 39) comes first, as the
    // search itself puts exact keys first (PR #208 review).
    const stop = { commonName: 'Putney Bridge Station', naptanId: '490X', searchKeys: ['39', '14', '22'] } as any;
    assert.strictEqual(DataCacheService.matchTier(stop, '39'), 0);
    assert.strictEqual(DataCacheService.matchTier(stop, '3'), 3, 'only the whole key');
    assert.strictEqual(DataCacheService.matchTier({ commonName: 'Stop 39 Road', naptanId: 'Y' } as any, '39'), 1, 'a name holding it is still after');
});

test('home config: rail wording only for builds that can show it; TfL wording identical for all (2026-12-26)', () => {
    const env = { ...process.env };
    process.env.NATIONALRAIL_MIN_VERSION_IOS = '1.3';
    try {
        const strings = (h?: string) => (SduiService.getHomeConfig('ios', h) as any).strings as Record<string, string>;
        const aware = strings('ios;1.3;40'), old = strings('ios;1.2;39'), none = strings(undefined);
        const railKeys = Object.keys(aware).filter(k => !k.startsWith('flag.') && !k.startsWith('station.mode.') && /rail/i.test(k));
        assert.ok(railKeys.length > 100, 'a rail-aware build gets the rail wording');
        for (const s of [old, none]) {
            assert.ok(!Object.keys(s).some(k => !k.startsWith('flag.') && !k.startsWith('station.mode.') && /rail/i.test(k)), 'none for a build that cannot show rail');
            assert.ok('flag.nationalRail.enabled' in s, 'its flags still go');
            assert.strictEqual(s['station.mode.national-rail'], 'National Rail', 'a key production already served stays');
        }
        // Everything else, TfL's wording included, is the same for every build.
        for (const [k, v] of Object.entries(aware)) if (!railKeys.includes(k)) assert.strictEqual(old[k], v, k);
        assert.strictEqual(Object.keys(old).length, Object.keys(aware).length - railKeys.length);
        assert.deepStrictEqual(withoutRailStrings({ 'empty.title': 'x', 'board.rail.wait': 'y', 'flag.nationalRail.mode': 'false', 'station.mode.national-rail': 'National Rail' }),
            { 'empty.title': 'x', 'flag.nationalRail.mode': 'false', 'station.mode.national-rail': 'National Rail' });
    } finally { process.env = env; }
});

test('account: an older build saving its list keeps the rail stations it was never shown', () => {
    const stored = [{ id: '940GZZLUOXC', mode: 'tube' }, { id: '9100PADTON', mode: 'national-rail' }];
    // It removed Oxford Circus and added Bond Street; Paddington stays.
    const kept = keepingRail([{ id: '940GZZLUBND', mode: 'tube' }], stored, isRailStationEntry);
    assert.deepStrictEqual(kept.map(s => s.id), ['940GZZLUBND', '9100PADTON']);
    // An empty list from it (it sees no stations) clears only what it could see.
    assert.deepStrictEqual(keepingRail([], stored, isRailStationEntry).map(s => s.id), ['9100PADTON']);
    // A rail entry it sent is not trusted over the stored one.
    assert.deepStrictEqual(keepingRail([{ id: '9100KNGX', mode: 'national-rail' }], stored, isRailStationEntry).map(s => s.id), ['9100PADTON']);
    assert.deepStrictEqual(keepingRail([{ id: '940GZZLUBND', mode: 'tube' }], undefined, isRailStationEntry).map(s => s.id), ['940GZZLUBND']);
});

// ── Phase 2: LDBWS board → payload ───────────────────────────────────────────

const FX = path.resolve(__dirname, 'fixtures', 'nationalRail');
const CRS_INDEX: Record<string, string> = JSON.parse(fs.readFileSync(path.join(FX, 'crs-index.json'), 'utf8'));
const board = (name: string) => JSON.parse(fs.readFileSync(path.join(FX, `${name}-board.json`), 'utf8'));
const expected = (name: string) => JSON.parse(fs.readFileSync(path.join(FX, `${name}.expected.json`), 'utf8'));

for (const name of ['wat', 'pad']) {
    test(`transform: ${name} fixture gives exactly the golden payload (the Java twin is held to the same file)`, () => {
        const b = board(name);
        assert.deepStrictEqual(transformBoard(b, CRS_INDEX[b.crs], c => CRS_INDEX[c]), expected(name));
    });
}

test('transform: every status from etd, cancelled wins, "*" is uncertainty not a time', () => {
    const out = transformBoard(board('wat'), '9100WATRLMN', c => CRS_INDEX[c]).lines['national-rail'].dirs.all.preds;
    const by = (id: string) => out.find(p => p.serviceId === id)!;
    assert.strictEqual(by('SVC-WAT-1').status, 'ON_TIME');
    assert.strictEqual(by('SVC-WAT-2').status, 'EXPECTED');
    assert.strictEqual(by('SVC-WAT-2').eta, by('SVC-WAT-2').expected, 'old clients sort on eta: the expected time');
    assert.strictEqual(by('SVC-WAT-3').status, 'CANCELLED');
    assert.strictEqual(by('SVC-WAT-4').status, 'DELAYED');
    assert.strictEqual(by('SVC-WAT-4').eta, by('SVC-WAT-4').std, 'no time known: eta is the scheduled time');
    assert.strictEqual(by('SVC-WAT-5').status, 'NO_REPORT');
    assert.strictEqual(by('SVC-WAT-6').uncertain, true);
    assert.strictEqual(by('SVC-WAT-6').expected, '2026-12-13T00:14:00Z');
});

test('transform: chronological by scheduled time, bus rows merged in, after midnight is tomorrow', () => {
    const out = transformBoard(board('wat'), '9100WATRLMN', c => CRS_INDEX[c]).lines['national-rail'].dirs.all.preds;
    const stds = out.map(p => p.std!);
    assert.deepStrictEqual([...stds].sort(), stds);
    assert.strictEqual(out.find(p => p.serviceType === 'bus')?.std, '2026-12-13T00:05:00Z');
});

test('transform: calling points span every portion of a splitting train, never the board station, never "???"', () => {
    const out = transformBoard(board('wat'), '9100WATRLMN', c => CRS_INDEX[c]).lines['national-rail'].dirs.all.preds;
    const split = out.find(p => p.serviceId === 'SVC-WAT-6')!;
    assert.ok(split.callsAt!.includes('9100SOTON') && split.callsAt!.includes('9100PHBR'));
    assert.deepStrictEqual(split.destinations!.map(d => d.id), ['9100PHBR', '9100SOTON']);
    const loop = out.find(p => p.serviceId === 'SVC-WAT-4')!;
    assert.ok(!loop.callsAt!.includes('9100WATRLMN'), 'a loop back to Waterloo is not "calling at Waterloo"');
    assert.strictEqual(loop.circular, true);
    assert.deepStrictEqual(out.find(p => p.serviceId === 'SVC-WAT-5')!.callsAt, ['9100RDNG4AB'], '"???" dropped');
    assert.deepStrictEqual(out.find(p => p.serviceId === 'SVC-WAT-3')!.callsAt, ['9100WOKING', '9100BSNGSTK'],
        'a wholly cancelled train keeps its stops, so it shows only on the boards it was meant for');
});

test('transform: Elizabeth line trains stay on the board, hinted; platforms blank when not available', () => {
    const out = transformBoard(board('pad'), '9100PADTON', c => CRS_INDEX[c]);
    const preds = out.lines['national-rail'].dirs.all.preds;
    assert.strictEqual(preds.find(p => p.operatorCode === 'XR')?.lineHint, 'elizabeth-line');
    assert.ok(preds.every(p => p.platform === ''));
    assert.deepStrictEqual(out.messages, [{ text: 'Trains to Heathrow may be delayed. Check before you travel.' }]);
});

test('transform: a platform still to be confirmed is no platform', () => {
    for (const raw of ['TBC', 'tbc', ' TBA ', 'Unknown', '-', '', null, undefined]) assert.strictEqual(platformOf(raw), '', String(raw));
    for (const real of ['1', '12D', 'A', '0']) assert.strictEqual(platformOf(real), real);
});

test('transform: no services available gives an empty board but keeps the messages', () => {
    const b = { ...board('wat'), areServicesAvailable: false };
    const out = transformBoard(b, '9100WATRLMN', c => CRS_INDEX[c]);
    assert.deepStrictEqual(out.lines['national-rail'].dirs.all.preds, []);
    assert.strictEqual(out.messages?.length, 1);
});

test('time: rollover both ways around midnight, and BST', () => {
    const gen = Date.parse('2026-12-12T23:31:00Z');
    assert.strictEqual(isoUtc(clockToEpoch('00:10', gen)!), '2026-12-13T00:10:00Z');
    assert.strictEqual(isoUtc(clockToEpoch('23:20', gen)!), '2026-12-12T23:20:00Z', 'just departed stays today');
    const early = Date.parse('2026-12-13T00:05:00Z');
    assert.strictEqual(isoUtc(clockToEpoch('23:58', early)!), '2026-12-12T23:58:00Z', 'a late train from yesterday');
    const summer = Date.parse('2026-07-01T07:00:00Z');            // 08:00 BST
    assert.strictEqual(isoUtc(clockToEpoch('08:15', summer)!), '2026-07-01T07:15:00Z');
    assert.strictEqual(clockToEpoch('25:00', gen), null);
    assert.strictEqual(clockToEpoch('On time', gen), null);
});

test('time: clock-change days match Java (gap moves forward, overlap takes BST)', () => {
    const spring = Date.parse('2026-03-29T00:30:00Z');            // clocks go forward at 01:00 GMT
    assert.strictEqual(isoUtc(clockToEpoch('01:30', spring)!), '2026-03-29T01:30:00Z');
    const autumn = Date.parse('2026-10-25T00:10:00Z');            // 01:10 BST, clocks go back at 02:00 BST
    assert.strictEqual(isoUtc(clockToEpoch('01:30', autumn)!), '2026-10-25T00:30:00Z');
});

test('transform: a stop the train no longer makes is not a call (partial cancellation)', () => {
    const b = { generatedAt: '2026-12-12T08:00:00Z', crs: 'WAT', locationName: 'London Waterloo', trainServices: [{
        std: '08:10', etd: 'On time', serviceID: 'P', destination: [{ locationName: 'Guildford', crs: 'GLD' }],
        subsequentCallingPoints: [{ callingPoint: [
            { crs: 'WOK', st: '08:40', et: 'Cancelled', isCancelled: true }, { crs: 'GLD', st: '08:50', et: 'On time' }] }] }] };
    const [p] = transformBoard(b, '9100WATRLMN', c => CRS_INDEX[c]).lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(p.callsAt, ['9100GUILDFD']);
});

test('transform: a train to a bare code calling nowhere public is dropped; a bus stop in capitals reads as a name', () => {
    const b = { generatedAt: '2026-12-22T13:00:00Z', crs: 'EUS', locationName: 'London Euston', trainServices: [
        // A charter running to a junction: only the code, no stop on the way.
        // As National Rail sends it: "???" where a place has no station code.
        { std: '13:25', etd: 'On time', serviceID: 'C', operatorCode: 'WR', destination: [{ locationName: 'WLSDUDR', crs: '???' }],
          subsequentCallingPoints: [{ callingPoint: [{ locationName: 'WLSDUDR', crs: '???', st: '13:40', et: 'On time' }] }] },
        { std: '13:26', etd: 'On time', serviceID: 'D', destination: [{ locationName: 'GORGIEJ' }],
          subsequentCallingPoints: [{ callingPoint: [{ locationName: 'GORGIEJ', st: '13:50', et: 'On time' }] }] },
        // From the plain board: calls unknown, so kept.
        { std: '13:30', etd: 'On time', serviceID: 'P', destination: [{ locationName: 'GORGIEJ' }] },
        { std: '13:35', etd: 'On time', serviceID: 'T', destination: [{ locationName: 'Guildford', crs: 'GLD' }],
          subsequentCallingPoints: [{ callingPoint: [{ crs: 'GLD', locationName: 'Guildford', st: '14:10', et: 'On time' }] }] },
    ], busServices: [
        { std: '14:05', etd: 'On time', serviceID: 'B', destination: [{ locationName: 'CORWEN' }],
          subsequentCallingPoints: [{ callingPoint: [
              { crs: 'BYC', locationName: 'Betws-y-Coed', st: '14:30', et: 'On time' },
              { locationName: 'CORWEN', crs: '???', st: '15:00', et: 'On time' }] }] },
    ] };
    const preds = transformBoard(b, '9100EUSTON', c => CRS_INDEX[c]).lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(preds.map(p => p.serviceId), ['P', 'T', 'B']);
    assert.strictEqual(preds[0].displayName, 'Gorgiej');
    assert.strictEqual(preds[1].displayName, 'Guildford');
    assert.strictEqual(preds[2].displayName, 'Corwen');
    assert.deepStrictEqual(preds[2].stops!.map(s => s.name), ['Betws-y-Coed', 'Corwen']);
    assert.strictEqual(isBareCode('CORWEN'), true);
    assert.strictEqual(isBareCode('CORWEN', '???'), true);
    assert.strictEqual(isBareCode('CORWEN', 'CWN'), false);
    assert.strictEqual(isBareCode('Corwen'), false);
    assert.strictEqual(isBareCode('Bristol Brabazon'), false);
    assert.strictEqual(placeName('ABC12'), 'ABC12');
    assert.strictEqual(placeName('Paris Nord'), 'Paris Nord');
});

test('parity: the Syncer carries byte-identical fixtures and golden files (skipped when the repo is not beside this one)', () => {
    const syncer = path.resolve(__dirname, '..', '..', '..', 'StationlySyncer', 'src', 'test', 'resources', 'nationalrail');
    if (!fs.existsSync(syncer)) { console.log('       (StationlySyncer not found beside this repo: skipped)'); return; }
    for (const f of fs.readdirSync(FX).filter(f => f.endsWith('.json'))) {
        assert.strictEqual(fs.readFileSync(path.join(syncer, f), 'utf8'), fs.readFileSync(path.join(FX, f), 'utf8'),
            `${f} differs: re-run make-expected.ts and copy the folder to the Syncer`);
    }
});

test('messages: html stripped, entities decoded, empty dropped', () => {
    assert.strictEqual(stripHtml('<p>A &amp; B</p><p>C</p>'), 'A & B C');
    assert.strictEqual(stripHtml('<p> </p>'), '');
    // Escaped markup is markup once decoded: it goes too (security review, 2026-12-22).
    assert.strictEqual(stripHtml('&lt;script&gt;alert(1)&lt;/script&gt; Delays'), 'alert(1) Delays');
    // An escaped entity is decoded once, never twice.
    assert.strictEqual(stripHtml('Fish &amp;lt;3 chips'), 'Fish &lt;3 chips');
    assert.strictEqual(stripHtml('Up to 15 min &lt; usual'), 'Up to 15 min < usual');
});

test('gate: the minimum version can be lowered per environment, never by junk', () => {
    assert.deepStrictEqual(railMinVersion({}), { ios: '999', android: '999' });
    assert.deepStrictEqual(railMinVersion({ NATIONALRAIL_MIN_VERSION_ANDROID: '2.0', NATIONALRAIL_MIN_VERSION_IOS: ' ' }), { ios: '999', android: '2.0' });
    assert.deepStrictEqual(railMinVersion({ NATIONALRAIL_MIN_VERSION_ANDROID: 'yes' }).android, '999');
    const on = () => true;
    assert.ok(railModeAllowed('android;2.0-staging;4', on, railMinVersion({ NATIONALRAIL_MIN_VERSION_ANDROID: '2.0' })));
    assert.ok(!railModeAllowed('android;1.9;3', on, railMinVersion({ NATIONALRAIL_MIN_VERSION_ANDROID: '2.0' })));
});

// ── Phase 3: live boards on the backend ─────────────────────────────────────

test('rail ids: 9100 is rail, TfL hubs are not', () => {
    assert.ok(RailBoardService.isRailId('9100WATRLMN'));
    assert.ok(!RailBoardService.isRailId('910GPADTON'));
    assert.ok(!RailBoardService.isRailId('940GZZLUASL'));
    assert.ok(!RailBoardService.isRailId(undefined));
});

test('rail board: Syncer push served from cache, unknown 404s, no key 503s, never TfL', async () => {
    RailStationService.replaceAll(FIXTURE);
    const saved = process.env.NATIONALRAIL_LIVE_API_KEY;
    delete process.env.NATIONALRAIL_LIVE_API_KEY;
    try {
        const pushed = JSON.parse(fs.readFileSync(path.join(FX, 'pad.expected.json'), 'utf8'));
        pushed.lut = new Date().toISOString();
        PredictionCache.set('9100PADTON', pushed, 'syncer');
        assert.strictEqual(await StationController.fetchPredictions('9100PADTON'), pushed);

        await assert.rejects(StationController.fetchPredictions('9100NOSUCH'), RailUnknownStationError);
        await assert.rejects(StationController.fetchPredictions('9100WOKING'), RailUnavailableError);

        const r = res();
        await StationController.getStationPredictions({ params: { naptanId: '9100WOKING' }, query: {} } as any, r);
        assert.strictEqual(r.statusCode, 503);
        assert.match(r.body.message, /National Rail/);
        const r404 = res();
        await StationController.getStationPredictions({ params: { naptanId: '9100NOSUCH' }, query: {} } as any, r404);
        assert.strictEqual(r404.statusCode, 404);

        // Asked not to fetch, nothing held: unavailable, never an empty board.
        await assert.rejects(StationController.fetchPredictions('9100WOKING', true), RailUnavailableError);

        // Stations not loaded yet (a fresh worker): unavailable, never unknown,
        // which a client takes as final and stops asking.
        RailStationService.replaceAll([]);
        await assert.rejects(StationController.fetchPredictions('9100WOKING'), RailUnavailableError);
    } finally {
        if (saved !== undefined) process.env.NATIONALRAIL_LIVE_API_KEY = saved;
        PredictionCache.reset();
        RailStationService.replaceAll(FIXTURE);
    }
});

test('rail board: an LDBWS answer goes through the same transform as the golden file', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) =>
        station({ id: id as string, crs, shortName: crs })));
    process.env.NATIONALRAIL_LIVE_API_KEY = 'test-key';
    try {
        const board = JSON.parse(fs.readFileSync(path.join(FX, 'wat-board.json'), 'utf8'));
        let seen: { url: string; headers: Record<string, string> } | undefined;
        const out = await RailBoardService.fetchWith('9100WATRLMN', 'wat', async (url, headers) => {
            seen ??= { url, headers };
            return { status: 200, data: board };
        });
        assert.ok(seen!.url.endsWith('/GetDepBoardWithDetails/WAT?numRows=10&timeWindow=120'));
        assert.strictEqual(seen!.headers['x-apikey'], 'test-key');
        // How far it looked is the fetch's to say, not the transform's.
        const { coversUntil, ...transformed } = JSON.parse(JSON.stringify(out));
        assert.ok(coversUntil);
        assert.deepStrictEqual(transformed, JSON.parse(fs.readFileSync(path.join(FX, 'wat.expected.json'), 'utf8')));

        for (const status of [401, 429, 503]) {
            await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => ({ status, data: '' })), RailUnavailableError);
        }
        await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => ({ status: 200, data: '<html>' })), RailUnavailableError);
        // A time it cannot read would place no train: an empty board, cached as "no trains".
        await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => ({ status: 200, data: {
            generatedAt: 'Tuesday', trainServices: [{ std: '12:10', etd: 'On time', serviceID: 'A', destination: [{ locationName: 'Woking', crs: 'WOK' }] }],
        } })), RailUnavailableError);
        await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => { throw new Error('ETIMEDOUT'); }), RailUnavailableError);

        // The gateway's busy moment: asked again once, two or three seconds later.
        const spike = { fault: { faultstring: 'Spike arrest violation. Allowed rate : MessageRate{messagesPerPeriod=100, periodInMicroseconds=1000000, maxBurstMessageCount=10.0}', detail: { errorcode: 'policies.ratelimit.SpikeArrestViolation' } } };
        const quota = { fault: { faultstring: 'Rate limit quota violation. Quota limit exceeded.', detail: { errorcode: 'policies.ratelimit.QuotaViolation' } } };
        assert.ok(isSpikeArrest(429, spike) && isSpikeArrest(429, JSON.stringify(spike)), 'parsed or as text');
        assert.ok(!isSpikeArrest(429, quota) && !isSpikeArrest(429, '') && !isSpikeArrest(503, spike));
        const waits: number[] = [];
        const wait = async (ms: number) => { waits.push(ms); };
        let calls = 0;
        const again = await RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => (++calls === 1 ? { status: 429, data: spike } : { status: 200, data: board }), wait) as any;
        assert.ok(again && typeof again === 'object', 'the second try is the board');
        assert.ok(calls >= 2, `asked again after the refusal: ${calls} calls`);
        assert.strictEqual(waits.length, 1);
        assert.ok(waits[0] >= BUSY_RETRY_MS && waits[0] <= BUSY_RETRY_MS * 1.5, `two to three seconds: ${waits[0]}`);
        calls = 0;
        await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => { calls++; return { status: 429, data: spike }; }, wait), RailUnavailableError);
        assert.strictEqual(calls, 2, 'asked twice, never a third time');
        calls = 0;
        await assert.rejects(RailBoardService.fetchWith('9100WATRLMN', 'WAT', async () => { calls++; return { status: 429, data: quota }; }, wait), RailUnavailableError);
        assert.strictEqual(calls, 1, 'a quota is not asked again');
    } finally {
        delete process.env.NATIONALRAIL_LIVE_API_KEY;
    }
});

/**
 * LDBWS as it behaves: ten trains with stops or forty without, two hours on.
 * Asked for an offset, it starts a minute before that minute (measured on seven
 * busy boards, 2026-12-22).
 */
function fakeLdbws(now: string, trains: Array<{ id: string; std: string; crs: string[]; etd?: string }>) {
    const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const calls: string[] = [];
    const get = async (url: string) => {
        const plain = url.includes('/GetDepartureBoard/');
        const offset = Number(/timeOffset=(\d+)/.exec(url)?.[1] ?? 0);
        calls.push(plain ? 'plain' : `details+${offset}`);
        const from = offset > 0 ? offset - 1 : 0;
        // A late train still due is in every answer its expected time falls in.
        const out = trains.filter(t => (mins(t.std) - mins(now) >= from || (t.etd !== undefined && mins(t.etd) - mins(now) >= from))
                && mins(t.std) - mins(now) <= offset + 120)
            .slice(0, plain ? 40 : 10).map(t => ({
                serviceID: t.id, std: t.std, etd: t.etd ?? 'On time', operatorCode: 'SW', destination: [{ locationName: 'Somewhere', crs: t.crs[t.crs.length - 1] }],
                ...(plain ? {} : { subsequentCallingPoints: [{ callingPoint: t.crs.map(c => ({ crs: c, locationName: c, st: t.std, et: 'On time' })) }] }),
            }));
        return { status: 200, data: { generatedAt: `2026-12-16T${now}:20.1234567+00:00`, locationName: 'London Waterloo', trainServices: out } };
    };
    return { get, calls };
}
const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

test('rail board: at a train a minute, each stop lookup starts at its first train, so none goes without', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) => station({ id: id as string, crs, shortName: crs })));
    const [a] = Object.keys(CRS_INDEX).filter(c => c !== 'WAT');
    // Clapham Junction's pace. Rounded up from the board's time, each lookup
    // began a minute early and left the last train of its ten without stops.
    const api = fakeLdbws('12:00', Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, std: clock(720 + i), crs: [a] })));
    const out = await RailBoardService.fetchWith('9100WATRLMN', 'WAT', api.get) as any;
    const preds = out.lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(api.calls, ['details+0', 'plain', 'details+11', 'details+21', 'details+31']);
    assert.strictEqual(preds.length, 40);
    assert.deepStrictEqual(preds.filter((p: any) => !p.stops?.length).map((p: any) => p.std.slice(11, 16)), []);
});

test('rail board: a late train takes a row in every answer, so the lookups chain and only the far end waits', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) => station({ id: id as string, crs, shortName: crs })));
    const [a] = Object.keys(CRS_INDEX).filter(c => c !== 'WAT');
    const trains = Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, std: clock(720 + i), crs: [a] as string[] }));
    // Due at 11:55, expected at 12:25: in every answer up to then.
    const api = fakeLdbws('12:00', [{ id: 'late', std: '11:55', etd: '12:25', crs: [a] }, ...trains]);
    const out = await RailBoardService.fetchWith('9100WATRLMN', 'WAT', api.get) as any;
    const preds = out.lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(api.calls, ['details+0', 'plain', 'details+10', 'details+19', 'details+28']);
    // Ten fixed starts left 12:18 and 12:28 bare; chained, only the two furthest away.
    assert.deepStrictEqual(preds.filter((p: any) => !p.stops?.length).map((p: any) => p.std.slice(11, 16)), ['12:37', '12:38']);
});

test('rail board: the stop lookup starts at the train, by LDBWS time plus the time since', () => {
    const board = { generatedAt: '2026-12-16T12:00:20.1234567+00:00' } as any;
    const at = (std: string) => ({ std } as any);
    assert.strictEqual(stopsOffset(at('12:10'), board, 0), 11);
    // Forty seconds on, LDBWS is in the next minute: one less.
    assert.strictEqual(stopsOffset(at('12:10'), board, 40_000), 10);
    // Gone: from now.
    assert.strictEqual(stopsOffset(at('11:58'), board, 0), 0);
    assert.strictEqual(stopsOffset(at('12:10'), { generatedAt: 'soon' } as any, 0), 0);
});

test('rail board: every train at a busy station has its stops, so a calling at filter sees them all', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) => station({ id: id as string, crs, shortName: crs })));
    const [a, b] = Object.keys(CRS_INDEX).filter(c => c !== 'WAT');
    const api = fakeLdbws('12:00', Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, std: clock(720 + i * 2), crs: i % 2 ? [a] : [b] })));
    const out = await RailBoardService.fetchWith('9100WATRLMN', 'WAT', api.get) as any;
    const preds = out.lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(api.calls, ['details+0', 'plain', 'details+21', 'details+41', 'details+61']);
    assert.strictEqual(preds.length, 40);
    assert.strictEqual(preds.filter((p: any) => p.callsAt?.includes(CRS_INDEX[b])).length, 20);
    assert.strictEqual(preds[0].stops[0].et, 'On time');
    assert.deepStrictEqual(Object.keys(preds[30].stops[0]), ['name', 'id', 'st'], 'the timetable only, for a train an hour away');

    // The extra answers failing leaves the board, not an error.
    const failing = fakeLdbws('12:00', Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, std: clock(720 + i * 2), crs: [a] })));
    const some = await RailBoardService.fetchWith('9100WATRLMN', 'WAT', async url => {
        if (url.includes('timeOffset')) throw new Error('ETIMEDOUT');
        return failing.get(url);
    }) as any;
    assert.strictEqual(some.lines['national-rail'].dirs.all.preds.length, 40);
});

test('rail board: at night it shows the first trains of the day, and a quiet station looks four hours ahead', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) => station({ id: id as string, crs, shortName: crs })));
    const crs = Object.keys(CRS_INDEX).filter(c => c !== 'WAT').slice(0, 1);
    const night = fakeLdbws('02:10', Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, std: clock(300 + i * 5), crs })));
    const first = (await RailBoardService.fetchWith('9100WATRLMN', 'WAT', night.get) as any).lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(night.calls, ['details+0', 'details+119']);
    assert.strictEqual(first[0].std, '2026-12-16T05:00:00Z');
    assert.strictEqual(first.length, 10, "a board's worth");
    assert.strictEqual((await RailBoardService.fetchWith('9100WATRLMN', 'WAT', night.get) as any).coversUntil, undefined, 'cut short at ten');
    const quiet = fakeLdbws('12:00', Array.from({ length: 8 }, (_, i) => ({ id: `q${i}`, std: clock(730 + i * 30), crs })));
    const few = (await RailBoardService.fetchWith('9100WATRLMN', 'WAT', quiet.get) as any).lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(few.map((p: any) => p.serviceId), ['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
});

test('rail board: it says how far ahead it is complete, and only when it is', async () => {
    RailStationService.replaceAll(Object.entries(CRS_INDEX).map(([crs, id]) => station({ id: id as string, crs, shortName: crs })));
    const crs = Object.keys(CRS_INDEX).filter(c => c !== 'WAT').slice(0, 1);
    const covers = async (get: any) => (await RailBoardService.fetchWith('9100WATRLMN', 'WAT', get) as any).coversUntil;
    const last = fakeLdbws('23:10', [{ id: 'a', std: '23:41', crs }]);
    assert.strictEqual(await covers(last.get), '2026-12-17T03:09:00Z', 'nothing after the 23:41 for four hours');
    assert.strictEqual(await covers(fakeLdbws('00:40', []).get), '2026-12-16T04:39:00Z', 'an empty board too');
    assert.strictEqual(await covers(async (url: string) => {
        if (url.includes('timeOffset')) throw new Error('ETIMEDOUT');
        return last.get(url);
    }), '2026-12-17T01:10:00Z', 'only the two hours it did see');
    const busy = fakeLdbws('12:00', Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, std: clock(720 + i * 2), crs })));
    assert.strictEqual(await covers(busy.get), undefined, 'a busy board is cut at forty trains');
    assert.strictEqual(await covers(async (url: string) => {
        const r = await last.get(url);
        return { ...r, data: { ...r.data, areServicesAvailable: false } };
    }), undefined, 'a station that is not giving its trains claims nothing');
});

test('live stream: a rail board sends stop lists for the next ten trains only, and a TfL board as it is', () => {
    const { forStream } = require('../services/nationalRail/railStream');
    const preds = Array.from({ length: 12 }, (_, i) => ({ serviceId: `s${i}`, callsAt: ['9100WOKING'], stops: [{ name: 'Woking', st: '12:00' }] }));
    const board = { id: '9100WATRLMN', lut: 'x', lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds } } } } };
    const sent = forStream('9100WATRLMN', board);
    const got = sent.lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(got.map((p: any) => !!p.stops), [...Array(10).fill(true), false, false]);
    assert.ok(got.every((p: any) => p.callsAt.length === 1), 'what the filter needs is always there');
    assert.ok(preds.every(p => p.stops), 'the payload REST serves is untouched');
    assert.strictEqual(forStream('940GZZLUASL', board), board);
});

test('live stream: a train its stops are all there is to place by keeps them (a Eurostar at St Pancras)', () => {
    const { forStream } = require('../services/nationalRail/railStream');
    const preds: any[] = Array.from({ length: 12 }, (_, i) => ({ serviceId: `s${i}`, destId: '9100BRGHTN', callsAt: ['9100GTWK'], stops: [{ name: 'Brighton', st: '12:00' }] }));
    preds.push({ serviceId: 'es9024', destId: '', stops: [{ name: 'Paris Nord', st: '13:20' }] });
    const board = { id: '9100STPADOM', lut: 'x', lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds } } } } };
    const got = forStream('9100STPADOM', board).lines['national-rail'].dirs.all.preds;
    assert.deepStrictEqual(got[12].stops, [{ name: 'Paris Nord', st: '13:20' }], 'the app filters it by them');
    assert.ok(!got[11].stops, 'a train with calling points of ours is placed by them');
});

test('parity: the Syncer bundles the full CRS index from the same source (skipped when the repo is not beside this one)', () => {
    const bundled = path.resolve(__dirname, '..', '..', '..', 'StationlySyncer', 'src', 'main', 'resources', 'nationalrail', 'rail-crs-index.json');
    if (!fs.existsSync(bundled)) { console.log('       (StationlySyncer not found beside this repo: skipped)'); return; }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(bundled, 'utf8')), railCrsIndex(),
        'rail-crs-index.json is stale: run npx ts-node src/scripts/makeRailCrsIndex.ts');
});

test('operators: one row per code, every logo file present and recorded with its source', () => {
    const { RAIL_OPERATORS } = require('../services/nationalRail/railOperators.data');
    const codes = RAIL_OPERATORS.operators.map((o: any) => o.code);
    assert.strictEqual(new Set(codes).size, codes.length, 'duplicate operator code');
    for (const o of RAIL_OPERATORS.operators) {
        assert.ok(/^#[0-9A-F]{6}$/i.test(o.color), `${o.code} colour`);
        if (o.plateLogo) assert.ok(fs.existsSync(require('path').join(process.cwd(), 'public', 'icons', 'operators', o.plateLogo)), `${o.code}: ${o.plateLogo} missing`);
        if (!o.logo) continue;
        const file = require('path').join(process.cwd(), 'public', 'icons', 'operators', o.logo);
        assert.ok(fs.existsSync(file), `${o.code}: ${o.logo} missing`);
        const png = fs.readFileSync(file);
        assert.deepStrictEqual([o.logoWidth, o.logoHeight], [png.readUInt32BE(16), png.readUInt32BE(20)], `${o.code}: the size given is the file's`);
        assert.ok(o.logoSource && o.logoLicence, `${o.code}: source and licence`);
        if (o.boardLogo) assert.ok(fs.existsSync(require('path').join(process.cwd(), 'public', 'icons', 'operators', o.boardLogo)), `${o.code}: ${o.boardLogo} missing`);
        assert.ok(o.boardLetters === undefined || (o.boardLetters > 0.3 && o.boardLetters < 1), `${o.code}: letters are a share of the mark's height`);
    }
});

test('nearby: radius and limit come from env, bad values fall back', () => {
    assert.strictEqual(railNearbyRadiusM({}), 48_280);
    assert.strictEqual(railNearbyRadiusM({ RAIL_NEARBY_RADIUS_M: '5000' }), 5000);
    assert.strictEqual(railNearbyRadiusM({ RAIL_NEARBY_RADIUS_M: 'far' }), 48_280);
    assert.strictEqual(railNearbyLimit({ RAIL_NEARBY_LIMIT: '500' }), 50);
    assert.strictEqual(formatDistance(23 * 1609.34), '23 mi');
    assert.strictEqual(formatDistance(6.24 * 1609.34), '6.2 mi');
});

test('companies: read off a stored board, each once, junk ignored', () => {
    const payload = { lines: { 'national-rail': { dirs: {
        all: { preds: [{ operatorCode: 'gn' }, { operatorCode: 'GR' }, { operatorCode: 'GN' }, { operatorCode: '' }, {}, { operatorCode: 'not a code' }] },
        north: { preds: [{ operatorCode: 'HT' }] },
    } } } };
    assert.deepStrictEqual(operatorCodesIn(payload).sort(), ['GN', 'GR', 'HT']);
    assert.deepStrictEqual(operatorCodesIn(null), []);
    assert.deepStrictEqual(operatorCodesIn({ lines: 'x' }), []);
});

test('companies: around the board, two hours before and two to four after, the busy moment asked again', async () => {
    process.env.NATIONALRAIL_LIVE_API_KEY = 'test-key';
    try {
        const urls: string[] = [];
        const spike = { fault: { faultstring: 'Spike arrest violation', detail: { errorcode: 'policies.ratelimit.SpikeArrestViolation' } } };
        let calls = 0;
        const out = await RailBoardService.operatorsAround('kgx', async url => {
            urls.push(url);
            calls++;
            if (calls === 1) return { status: 429, data: spike };
            if (url.includes('timeOffset=-120')) return { status: 200, data: { trainServices: [{ operatorCode: 'GR' }, { operatorCode: 'GN' }] } };
            return { status: 200, data: { trainServices: [{ operatorCode: 'HT' }], busServices: [{ operatorCode: 'GC' }] } };
        }, async () => {});
        assert.deepStrictEqual(out, { codes: ['GC', 'GN', 'GR', 'HT'], answered: 2 });
        assert.ok(urls[0].includes('/GetDepartureBoard/KGX?numRows=150&timeOffset=-120&timeWindow=120'), urls[0]);
        assert.ok(urls[urls.length - 1].includes('timeOffset=119&timeWindow=120'), urls[urls.length - 1]);
        assert.strictEqual(urls.length, 3, 'the refused one asked again, once');

        const half = await RailBoardService.operatorsAround('KGX', async url =>
            url.includes('timeOffset=-120') ? { status: 503, data: '' } : { status: 200, data: { trainServices: [{ operatorCode: 'LD' }] } });
        assert.deepStrictEqual(half, { codes: ['LD'], answered: 1 });
        const none = await RailBoardService.operatorsAround('KGX', async () => { throw new Error('ETIMEDOUT'); });
        assert.deepStrictEqual(none, { codes: [], answered: 0 });
        delete process.env.NATIONALRAIL_LIVE_API_KEY;
        assert.deepStrictEqual(await RailBoardService.operatorsAround('KGX', async () => { throw new Error('asked without a key'); }), { codes: [], answered: 0 });
    } finally {
        delete process.env.NATIONALRAIL_LIVE_API_KEY;
    }
});

test('companies: what a station is known for, a look once a day, old ones kept for good', async () => {
    const DAY = 86_400_000;
    let now = 1_800_000_000_000;
    const saved: Record<string, { ops: Record<string, number>; probedAt: number }> = {
        '9100KNGX': { ops: { GR: now - 3 * DAY, XX: now - 40 * DAY }, probedAt: 0 },
    };
    const writes: Array<{ id: string; ops: Record<string, number>; probedAt?: number }> = [];
    const origAround = RailBoardService.operatorsAround;
    const origStore = RailStationOperators.store;
    const origNow = RailStationOperators.now;
    let looks = 0;
    let answer = { codes: ['GN', 'HT'], answered: 2 };
    (RailBoardService as any).operatorsAround = async () => { looks++; return answer; };
    RailStationOperators.store = {
        async read(id) { return saved[id] ? { ops: { ...saved[id].ops }, probedAt: saved[id].probedAt } : null; },
        async merge(id, ops, probedAt) {
            writes.push({ id, ops: { ...ops }, probedAt });
            saved[id] = { ops: { ...(saved[id]?.ops ?? {}), ...ops }, probedAt: probedAt ?? saved[id]?.probedAt ?? 0 };
        },
    };
    RailStationOperators.now = () => now;
    RailStationOperators.reset();
    try {
        // Kept for good (owner, 2026-12-30): the 40-day-old one stays; a first look adds the rest.
        assert.deepStrictEqual(await RailStationOperators.list('9100KNGX', 'KGX'), ['GN', 'GR', 'HT', 'XX']);
        assert.strictEqual(looks, 1);
        assert.strictEqual(saved['9100KNGX'].probedAt, now, 'the look is remembered');
        assert.ok(saved['9100KNGX'].ops.GN && saved['9100KNGX'].ops.HT, 'and what it found');

        // A board stored later adds its company; the next list has it.
        RailStationOperators.observe('9100KNGX', { lines: { 'national-rail': { dirs: { all: { preds: [{ operatorCode: 'LD' }] } } } } });
        assert.deepStrictEqual(await RailStationOperators.list('9100KNGX', 'KGX'), ['GN', 'GR', 'HT', 'LD', 'XX']);
        await RailStationOperators.flush();
        assert.ok(saved['9100KNGX'].ops.LD, 'written in the next batch');
        assert.strictEqual(looks, 1, 'no second look today');

        // A TfL board is not a rail station's.
        RailStationOperators.observe('940GZZLUKSX', { lines: { x: { dirs: { a: { preds: [{ operatorCode: 'ZZ' }] } } } } });
        await RailStationOperators.flush();
        assert.ok(!saved['940GZZLUKSX']);

        // A day on, another look; one that could not ask is tried again soon, not in a day.
        now += DAY + 60_000;
        RailStationOperators.reset();
        answer = { codes: [], answered: 0 };
        await RailStationOperators.list('9100KNGX', 'KGX');
        assert.strictEqual(looks, 2);
        await RailStationOperators.list('9100KNGX', 'KGX');
        assert.strictEqual(looks, 2, 'not again straight away');
        now += 31 * 60_000;
        await RailStationOperators.list('9100KNGX', 'KGX');
        assert.strictEqual(looks, 3, 'tried again after half an hour');

        // Nothing known, nothing found: an empty list, never a throw.
        assert.deepStrictEqual(await RailStationOperators.list('9100ZZZZ', 'ZZZ'), []);
        RailStationOperators.store = { async read() { throw new Error('firestore down'); }, async merge() { throw new Error('firestore down'); } };
        RailStationOperators.reset();
        answer = { codes: ['GN'], answered: 1 };
        assert.deepStrictEqual(await RailStationOperators.list('9100KNGX', 'KGX'), ['GN'], 'a store that fails still answers');
    } finally {
        (RailBoardService as any).operatorsAround = origAround;
        RailStationOperators.store = origStore;
        RailStationOperators.now = origNow;
        RailStationOperators.reset();
    }
});

test('companies: one seen while the look is being saved is saved in the next batch', async () => {
    const saved: Record<string, Record<string, number>> = {};
    const origAround = RailBoardService.operatorsAround;
    const origStore = RailStationOperators.store;
    (RailBoardService as any).operatorsAround = async () => ({ codes: ['GN'], answered: 2 });
    let firstWrite = true;
    RailStationOperators.store = {
        async read() { return null; },
        async merge(id, ops) {
            if (firstWrite) {
                firstWrite = false;
                // A board arrives mid-write with a company the look did not see.
                RailStationOperators.observe('9100KNGX', { lines: { 'national-rail': { dirs: { all: { preds: [{ operatorCode: 'GR' }] } } } } });
            }
            saved[id] = { ...(saved[id] ?? {}), ...ops };
        },
    };
    RailStationOperators.reset();
    try {
        assert.deepStrictEqual(await RailStationOperators.list('9100KNGX', 'KGX'), ['GN', 'GR']);
        assert.ok(saved['9100KNGX'].GN && !saved['9100KNGX'].GR, 'the look wrote what it had');
        await RailStationOperators.flush();
        assert.ok(saved['9100KNGX'].GR, 'and the one seen during it is written next');
    } finally {
        (RailBoardService as any).operatorsAround = origAround;
        RailStationOperators.store = origStore;
        RailStationOperators.reset();
    }
});

test('companies: a restart does not rewrite what the index already has, and a failed write is tried again (PR #208 review)', async () => {
    const writes: Array<[string, Record<string, number>]> = [];
    let fail = true;
    const origStore = RailStationOperators.store;
    RailStationOperators.store = {
        async read() { return null; },
        async merge(id, ops) { if (fail) throw new Error('unavailable'); writes.push([id, { ...ops }]); },
    };
    RailStationOperators.reset();
    const board = (code: string) => ({ lines: { 'national-rail': { dirs: { all: { preds: [{ operatorCode: code }] } } } } });
    try {
        // As after a restart: the index has Thameslink at King's Cross from yesterday, nothing else known.
        (RailStationOperators as any).index.set('9100KNGX', { TL: Date.now() - 86_400_000 });
        RailStationOperators.observe('9100KNGX', board('TL'));
        assert.strictEqual((RailStationOperators as any).pending.size, 0, 'already in the index: nothing to write');
        // A new company, and the write fails.
        RailStationOperators.observe('9100KNGX', board('GN'));
        await RailStationOperators.flush();
        assert.strictEqual(writes.length, 0);
        // The next board brings it back, and this time it is saved.
        fail = false;
        RailStationOperators.observe('9100KNGX', board('GN'));
        await RailStationOperators.flush();
        assert.strictEqual(writes.length, 1, 'a failed write is not counted as known');
        assert.ok(writes[0][1].GN);
    } finally {
        RailStationOperators.store = origStore;
        RailStationOperators.reset();
    }
});

test('companies: a train teaches its company to every station it calls at', () => {
    const payload = { lines: { 'national-rail': { dirs: { all: { preds: [
        { operatorCode: 'TL', stops: [{ name: 'Luton', id: '9100LUTON', st: '20:30' }, { name: 'Bedford', id: '9100BEDFDM', st: '20:50' }] },
        { operatorCode: 'EM', stops: [{ name: 'Leicester', id: '9100LESTER', st: '21:10', cancelled: true }, { name: 'Somewhere', st: '21:20' }] },
        { operatorCode: 'TL', stops: [{ name: 'Luton', id: '9100LUTON', st: '20:45' }] },
    ] } } } } };
    const by = operatorsByStation('9100STPADOM', payload);
    assert.deepStrictEqual(by.get('9100STPADOM')!.sort(), ['EM', 'TL']);
    assert.deepStrictEqual(by.get('9100LUTON'), ['TL']);
    assert.deepStrictEqual(by.get('9100BEDFDM'), ['TL']);
    assert.deepStrictEqual(by.get('9100LESTER'), ['EM'], 'a stop cancelled today is still served');
    assert.strictEqual(by.size, 4, 'a stop with no id adds nothing');
});

test('reach: each stop reaches every later one, member ids are one station', () => {
    const payload = { lines: { 'national-rail': { dirs: { all: { preds: [
        { serviceId: 'a', stops: [{ name: 'Clapham', id: '9100CLPHMJN', st: '10:05' }, { name: 'Woking', id: '9100WOKING', st: '10:30' }] },
        { serviceId: 'b', stops: [{ name: 'Nowhere', st: '10:40' }] },
    ] } } } } };
    const pairs = reachPairs('9100WATRLMN', payload);
    assert.deepStrictEqual([...pairs.get('9100WATRLMN')!].sort(), ['9100CLPHMJN', '9100WOKING']);
    assert.deepStrictEqual([...pairs.get('9100CLPHMJN')!], ['9100WOKING']);
    assert.strictEqual(pairs.size, 2, 'a train with no known stop teaches nothing');
});

test('reach: a "no" is trusted only once most of every day of the week has been seen', () => {
    // Thursday 24 December 2026, 23:30 in London (GMT) is Thursday block 11.
    assert.strictEqual(londonSlot(Date.UTC(2026, 11, 24, 23, 30)), '4-11');
    // Summer time: 1 July 2026 00:30 UTC is 01:30 in London, Wednesday block 0.
    assert.strictEqual(londonSlot(Date.UTC(2026, 6, 1, 0, 30)), '3-00');
    assert.strictEqual(SERVICE_SLOTS.length, 70);
    const all = Object.fromEntries(SERVICE_SLOTS.map(slot => [slot, 1000]));
    assert.strictEqual(coverageOf(all, 0), 1);
    const noSunday = Object.fromEntries(SERVICE_SLOTS.filter(slot => !slot.startsWith('0-')).map(slot => [slot, 1000]));
    assert.ok(coverageOf(noSunday, 0) < 0.9, 'a week without its Sunday is not enough');
    assert.strictEqual(coverageOf(all, 2000), 0, 'too long ago counts for nothing');
});

test('reach: learned from boards, ranked by trains seen, each train counted once a day', async () => {
    RailStationService.replaceAll(FIXTURE);
    const saved: Record<string, { to: Record<string, number>; n: Record<string, number>; slots: Record<string, number> }> = {};
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    const origEnv = process.env.RAIL_REACH_CONFIDENT_SHARE;
    delete process.env.RAIL_REACH_CONFIDENT_SHARE;
    RailStationReach.store = {
        async read() { return null; },
        async merge(id, to, slots, counts) {
            const d = saved[id] ?? { to: {}, n: {}, slots: {} };
            Object.assign(d.to, to);
            for (const [k, v] of Object.entries(counts)) d.n[k] = (d.n[k] ?? 0) + v;
            Object.assign(d.slots, slots);
            saved[id] = d;
        },
    };
    RailStationReach.now = () => Date.UTC(2026, 11, 24, 12, 0);
    RailStationReach.reset();
    const board = { lines: { 'national-rail': { dirs: { all: { preds: [
        { serviceId: 'w1', stops: [{ name: 'Woking', id: '9100WOKING', st: '12:30' }] },
        { serviceId: 'w2', stops: [{ name: 'Woking', id: '9100WOKING', st: '12:45' }] },
        { serviceId: 'f1', stops: [{ name: 'Watford Junction', id: '9100WATFJDC', st: '13:00' }] },
    ] } } } } };
    try {
        RailStationReach.observe('9100WATRLMN', board);
        RailStationReach.observe('9100WATRLMN', board); // the same board a minute later
        const reach = await RailStationReach.get('9100WATRLMN');
        assert.deepStrictEqual(reach.to, ['9100WATFDJ', '9100WOKING'], 'a member id is its station');
        assert.deepStrictEqual(reach.top.map(t => t.id), ['9100WOKING', '9100WATFDJ'], 'most trains first');
        assert.deepStrictEqual(reach.top.map(t => t.weight), [1, 0.5], 'next to the busiest');
        assert.deepStrictEqual(reach.weights, { '9100WOKING': 1, '9100WATFDJ': 0.5 });
        assert.strictEqual(reach.confident, false, 'one look is not enough to say no');
        assert.strictEqual(reach.coverage, 0.01);
        await RailStationReach.flush();
        assert.deepStrictEqual(saved['9100WATRLMN'].n, { '9100WOKING': 2, '9100WATFDJ': 1 }, 'each train once');
        assert.deepStrictEqual(Object.keys(saved['9100WATRLMN'].slots), ['4-06'], 'Thursday 12:00 to 14:00');
        process.env.RAIL_REACH_CONFIDENT_SHARE = '0';
        assert.strictEqual((await RailStationReach.get('9100WATRLMN')).confident, true);
        assert.deepStrictEqual((await RailStationReach.get('9100KNGX')).to, [], 'nothing known, nothing claimed');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        if (origEnv === undefined) delete process.env.RAIL_REACH_CONFIDENT_SHARE; else process.env.RAIL_REACH_CONFIDENT_SHARE = origEnv;
        RailStationReach.reset();
    }
});

test('reach: counts alone wait a day; a station that learned something is written within the hour (2026-12-27)', async () => {
    RailStationService.replaceAll(FIXTURE);
    const writes: string[] = [];
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    let now = Date.UTC(2026, 11, 24, 12, 0);
    RailStationReach.store = { async read() { return null; }, async merge(id) { writes.push(id); } };
    RailStationReach.now = () => now;
    RailStationReach.reset();
    const board = (id: string) => ({ lines: { 'national-rail': { dirs: { all: { preds: [
        { serviceId: id, stops: [{ name: 'Woking', id: '9100WOKING', st: '12:30' }] },
    ] } } } } });
    try {
        RailStationReach.observe('9100WATRLMN', board('a'));
        await RailStationReach.flush();
        assert.deepStrictEqual(writes, ['9100WATRLMN'], 'new pair and slot: written');
        writes.length = 0;
        // An hour on: a new train, the same pair and slot, so only a count.
        now += 3_600_000;
        RailStationReach.observe('9100WATRLMN', board('b'));
        await RailStationReach.flush();
        assert.deepStrictEqual(writes, [], 'a count alone waits');
        now += RailStationReach.COUNTS_EVERY_MS;
        await RailStationReach.flush();
        assert.deepStrictEqual(writes, ['9100WATRLMN'], 'and is written with the daily write');
        writes.length = 0;
        now += 3_600_000;
        RailStationReach.observe('9100WATRLMN', board('c'));
        await RailStationReach.flush(true);
        assert.deepStrictEqual(writes, ['9100WATRLMN'], 'shutdown writes the waiting counts');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.reset();
    }
});

test('reach: a restart keeps what was waiting and when it was due, and never adds it twice (2026-12-27)', async () => {
    RailStationService.replaceAll(FIXTURE);
    const writes: Array<{ id: string; n: Record<string, number> }> = [];
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    const origKeep = RailStationReach.keep;
    let now = Date.UTC(2026, 11, 24, 12, 0);
    let kept: any = null;
    RailStationReach.store = { async read() { return null; }, async merge(id, _to, _slots, n) { writes.push({ id, n: { ...(n ?? {}) } }); } };
    RailStationReach.now = () => now;
    RailStationReach.keep = {
        async load() { return kept ? JSON.parse(JSON.stringify(kept)) : null; },
        async save(saved) { kept = JSON.parse(JSON.stringify(saved)); },
        async clear() { kept = null; },
    };
    RailStationReach.reset();
    const board = (id: string) => ({ lines: { 'national-rail': { dirs: { all: { preds: [
        { serviceId: id, stops: [{ name: 'Woking', id: '9100WOKING', st: '12:30' }] },
    ] } } } } });
    try {
        RailStationReach.observe('9100WATRLMN', board('a'));
        await RailStationReach.flush();
        writes.length = 0;
        // Counts wait for the day; then the server restarts twice before it comes.
        now += 3_600_000;
        RailStationReach.observe('9100WATRLMN', board('b'));
        await RailStationReach.flush();
        assert.strictEqual(writes.length, 0, 'a count alone waits');
        await RailStationReach.keepWaiting();
        assert.ok(kept?.pending?.['9100WATRLMN'], 'kept on shutdown');
        RailStationReach.reset();
        await RailStationReach.pickUp();
        assert.ok(kept === null, 'the kept copy is deleted once picked up');
        await RailStationReach.pickUp();
        // The same train seen again after the restart is not counted again today.
        RailStationReach.observe('9100WATRLMN', board('b'));
        await RailStationReach.keepWaiting();
        RailStationReach.reset();
        await RailStationReach.pickUp();
        // Not yet a day since the first write: still waiting, the restarts did not put it off.
        now += RailStationReach.COUNTS_EVERY_MS - 3_600_000 - 1;
        await RailStationReach.flush();
        assert.strictEqual(writes.length, 0, 'still waiting just before the day is up');
        now += 2;
        await RailStationReach.flush();
        assert.deepStrictEqual(writes.map(w => w.id), ['9100WATRLMN'], 'written when the first day is up');
        assert.deepStrictEqual(Object.values(writes[0].n), [1], 'one train, counted once over both restarts');
        // Nothing waiting, but what was written is still kept, so the next start knows it.
        await RailStationReach.keepWaiting();
        assert.deepStrictEqual(Object.keys(kept?.pending ?? {}), []);
        assert.ok(kept?.written?.['9100WATRLMN'], 'what was written is kept');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.keep = origKeep;
        RailStationReach.reset();
    }
});

test('reach: a board with no train at all vouches for no slot (Christmas Day is not a quiet hour)', async () => {
    RailStationService.replaceAll(FIXTURE);
    const saved: Record<string, { slots: Record<string, number> }> = {};
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    RailStationReach.store = {
        async read() { return null; },
        async merge(id, _to, slots) { saved[id] = { slots: { ...(saved[id]?.slots ?? {}), ...slots } }; },
    };
    RailStationReach.now = () => Date.UTC(2026, 11, 25, 12, 0);
    RailStationReach.reset();
    try {
        const empty = { coversUntil: new Date(Date.UTC(2026, 11, 25, 16, 0)).toISOString(), lines: { 'national-rail': { dirs: { all: { preds: [] } } } } };
        RailStationReach.observe('9100WATRLMN', empty);
        RailStationReach.observe('9100WATRLMN', { lines: {} });
        await RailStationReach.flush();
        assert.ok(!('9100WATRLMN' in saved), 'nothing vouched, nothing written');
        assert.strictEqual((await RailStationReach.get('9100WATRLMN')).coverage, 0);
        // One train, even a cancelled one with no stops, and the hours it covers count.
        const one = { coversUntil: empty.coversUntil, lines: { 'national-rail': { dirs: { all: { preds: [{ serviceId: 'c1', status: 'cancelled', stops: [] }] } } } } };
        RailStationReach.observe('9100WATRLMN', one);
        await RailStationReach.flush();
        const written = saved['9100WATRLMN'] as { slots: Record<string, number> } | undefined;
        assert.deepStrictEqual(Object.keys(written?.slots ?? {}).sort(), ['5-06', '5-07', '5-08'], 'Friday 12:00 to 18:00');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.reset();
    }
});

test('learning round: every station in turn within the budget, watched ones skipped, carries on after a restart', async () => {
    RailStationService.replaceAll(FIXTURE);
    const env = { ...process.env };
    process.env.FLAG_NATIONAL_RAIL_LEARN = 'true';
    process.env.FLAG_NATIONAL_RAIL_ENABLED = 'true';
    process.env.NATIONALRAIL_LIVE_API_KEY = 'test-key';
    process.env.RAIL_LEARN_CALLS_PER_HOUR = '180'; // 3 a minute
    const origFetch = RailLearnRound.fetch;
    const origStore = RailLearnRound.store;
    const origReachStore = RailStationReach.store;
    const origOpsStore = RailStationOperators.store;
    let place: string | null = null;
    const asked: string[] = [];
    RailLearnRound.store = { async read() { return place; }, async write(c) { place = c; } };
    RailStationReach.store = { async read() { return null; }, async merge() {} };
    RailStationOperators.store = { async read() { return null; }, async merge() {} };
    RailLearnRound.fetch = async (id, _crs, onCall) => {
        onCall();
        asked.push(id);
        return { lines: { 'national-rail': { dirs: { all: { preds: [{ operatorCode: 'SW', serviceId: id, stops: [{ name: 'Woking', id: '9100WOKING', st: '12:00' }] }] } } } } };
    };
    PredictionCache.set('9100KNGX', { id: '9100KNGX', lines: {} } as any, 'syncer');
    RailLearnRound.reset();
    RailStationReach.reset();
    try {
        const first = await RailLearnRound.tick();
        assert.strictEqual(first.calls, 3, 'three calls a minute');
        assert.deepStrictEqual(asked, ['9100BONDST', '9100NOCOORD', '9100PADTON'], 'in id order, King\'s Cross skipped');
        RailLearnRound.reset(); // a restart: the place is read back
        await RailLearnRound.tick();
        assert.deepStrictEqual(asked.slice(3), ['9100STPX', '9100WATFDJ', '9100WATRLMN'], 'on from where it was');
        assert.ok((await RailStationReach.get('9100PADTON')).to.includes('9100WOKING'), 'what it saw is learned');
        // The spike arrest refused twice is the gateway's busy moment for
        // everyone: the station is skipped and the round goes on. Any other
        // refusal pauses it (code review, 2026-12-25).
        RailLearnRound.reset();
        RailLearnRound.fetch = async (id, _crs, onCall) => { onCall(); throw new RailUnavailableError(id, 'HTTP 429', true); };
        assert.strictEqual((await RailLearnRound.tick()).calls, 3, 'busy: every station this minute still asked');
        RailLearnRound.reset();
        const before = place as string | null; // where the round starts: read back from the store
        let refusedAt = '';
        RailLearnRound.fetch = async (id, _crs, onCall) => { onCall(); refusedAt = id; throw new RailUnavailableError(id, 'HTTP 429'); };
        assert.strictEqual((await RailLearnRound.tick()).calls, 1, 'refused: paused after the first');
        // The refused station is asked first after the pause, not skipped (PR #208 review).
        assert.strictEqual((RailLearnRound as any).cursor, before, 'the place stays before the refused station');
        const ids = RailStationService.all().filter(x => !x.deleted && x.crs).map(x => x.id).sort();
        const next = before ? ids.find(id => id > before) : ids[0];
        assert.strictEqual(next, refusedAt);
        process.env.FLAG_NATIONAL_RAIL_LEARN = 'false';
        RailLearnRound.reset();
        assert.strictEqual((await RailLearnRound.tick()).calls, 0, 'off: nothing asked');
    } finally {
        for (const k of ['FLAG_NATIONAL_RAIL_LEARN', 'FLAG_NATIONAL_RAIL_ENABLED', 'NATIONALRAIL_LIVE_API_KEY', 'RAIL_LEARN_CALLS_PER_HOUR']) {
            if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
        }
        RailLearnRound.fetch = origFetch;
        RailLearnRound.store = origStore;
        RailStationReach.store = origReachStore;
        RailStationOperators.store = origOpsStore;
        RailLearnRound.reset();
        RailStationReach.reset();
        RailStationOperators.reset();
    }
});

test('learning round: a station that always gets a 500 is skipped, five server errors in a row pause (PR #211 review)', async () => {
    RailStationService.replaceAll(FIXTURE);
    const env = { ...process.env };
    process.env.FLAG_NATIONAL_RAIL_LEARN = 'true';
    process.env.FLAG_NATIONAL_RAIL_ENABLED = 'true';
    process.env.NATIONALRAIL_LIVE_API_KEY = 'test-key';
    process.env.RAIL_LEARN_CALLS_PER_HOUR = '600'; // 10 a minute
    const origFetch = RailLearnRound.fetch, origStore = RailLearnRound.store;
    const origReachStore = RailStationReach.store, origOpsStore = RailStationOperators.store;
    RailLearnRound.store = { async read() { return null; }, async write() {} };
    RailStationReach.store = { async read() { return null; }, async merge() {} };
    RailStationOperators.store = { async read() { return null; }, async merge() {} };
    const ids = RailStationService.all().filter(x => !x.deleted && x.crs).map(x => x.id).sort()
        .filter(id => !PredictionCache.peekFresh(id, RailBoardService.MAX_AGE_MS));
    const broken = ids[0];
    const asked: string[] = [];
    RailLearnRound.fetch = async (id, _crs, onCall) => {
        onCall();
        asked.push(id);
        if (id === broken) throw new RailUnavailableError(id, 'HTTP 500');
        return { lines: { 'national-rail': { dirs: { all: { preds: [] } } } } };
    };
    RailLearnRound.reset();
    try {
        const first = await RailLearnRound.tick();
        assert.strictEqual(asked[0], broken);
        assert.ok(first.looked.length >= 2 && !first.looked.includes(broken), 'skipped, and the round went on');
        assert.notStrictEqual((RailLearnRound as any).cursor, broken, 'not stuck before it');
        // National Rail itself down: every station a 500.
        RailLearnRound.reset();
        asked.length = 0;
        RailLearnRound.fetch = async (id, _crs, onCall) => { onCall(); asked.push(id); throw new RailUnavailableError(id, 'HTTP 503'); };
        const down = await RailLearnRound.tick();
        assert.strictEqual(down.calls, 5, 'paused at the fifth in a row');
        assert.strictEqual((await RailLearnRound.tick()).calls, 0, 'and stays paused');
    } finally {
        for (const k of ['FLAG_NATIONAL_RAIL_LEARN', 'FLAG_NATIONAL_RAIL_ENABLED', 'NATIONALRAIL_LIVE_API_KEY', 'RAIL_LEARN_CALLS_PER_HOUR']) {
            if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
        }
        RailLearnRound.fetch = origFetch; RailLearnRound.store = origStore;
        RailStationReach.store = origReachStore; RailStationOperators.store = origOpsStore;
        RailLearnRound.reset(); RailStationReach.reset(); RailStationOperators.reset();
    }
});

test('suggestions: big stations to change at first, frequency still counts, distance from the origin', () => {
    RailStationService.replaceAll(FIXTURE);
    const origin = RailStationService.get('9100PADTON')!;
    const weights = { '9100WOKING': 1, '9100WATFDJ': 0.4, '9100NOCOORD': 0.5, '9100KNGX': 0.04, '9100PADTON': 1 };
    const operatorsOf = (id: string) => (id === '9100WATFDJ' ? ['LN', 'SN', 'VT'] : []);
    const rows = NationalRailSelection.suggestions(origin, weights, twinModes, { operatorsOf });
    // Watford Junction: 3 operators + the Overground (an operator too) = 3, + 3 x 0.4.
    // Woking: 0 + 3 x 1. Nowhere Halt: 0 + 3 x 0.5. King's Cross: under 0.05.
    assert.deepStrictEqual(rows.map(r => r.id), ['9100WATFDJ', '9100WOKING', '9100NOCOORD']);
    const woking = rows.find(r => r.id === '9100WOKING')!;
    assert.strictEqual(woking.crs, 'WOK');
    assert.strictEqual(woking.distance, formatDistance(haversineMeters(51.5160, -0.1762, 51.3185, -0.5569)), 'straight line from the origin');
    assert.strictEqual(rows.find(r => r.id === '9100NOCOORD')!.distance, null, 'no coordinates, no distance');
    assert.deepStrictEqual(rows[0].alsoHere, ['overground']);
    assert.ok(!rows.some(r => r.id === origin.id), 'never the origin');
    // A station whose own trains reach 150 places is a bigger junction.
    const bigWoking = NationalRailSelection.suggestions(origin, weights, twinModes, { operatorsOf, reachSizeOf: id => (id === '9100WOKING' ? 160 : undefined) });
    assert.deepStrictEqual(bigWoking.map(r => r.id).slice(0, 2), ['9100WOKING', '9100WATFDJ']);
    assert.strictEqual(NationalRailSelection.suggestions(origin, weights, twinModes, {}, 1).length, 1, 'at most the limit');
});

test('suggestions: junction size counts the Elizabeth line and the Overground once, caps at 3', () => {
    assert.strictEqual(NationalRailSelection.junctionSize(['XR'], ['elizabeth-line'], []), 0, 'one operator');
    assert.strictEqual(NationalRailSelection.junctionSize([], ['overground', 'elizabeth-line'], []), 1, 'two operators from roundels');
    assert.strictEqual(NationalRailSelection.junctionSize(['GW', 'XR'], ['elizabeth-line', 'tube'], ['airport']), 3);
    assert.strictEqual(NationalRailSelection.junctionSize(['A', 'B', 'C', 'D', 'E', 'F'], [], []), 3, 'operators cap at 3');
    assert.strictEqual(NationalRailSelection.junctionSize([], [], [], 74), 0);
    assert.strictEqual(NationalRailSelection.junctionSize([], [], [], 75), 1);
    assert.strictEqual(NationalRailSelection.junctionSize([], [], [], 150), 2);
    assert.strictEqual(NationalRailSelection.junctionSize([], ['dlr'], ['ferry']), 2);
});

test('suggestions: the pool is the 30 most frequent, each at least 0.05, never the origin', () => {
    const weights: Record<string, number> = { ORIGIN: 1 };
    for (let i = 0; i < 40; i++) weights[`S${String(i).padStart(2, '0')}`] = 1 - i * 0.02;
    const pool = NationalRailSelection.suggestionPool('ORIGIN', weights);
    assert.strictEqual(pool.length, 30);
    assert.strictEqual(pool[0], 'S00');
    assert.ok(!pool.includes('ORIGIN'));
    assert.deepStrictEqual(NationalRailSelection.suggestionPool('X', { A: 0.049, B: 0.05 }), ['B']);
});

test('search from a station: distances from there, nearer first among equal matches', () => {
    RailStationService.replaceAll(FIXTURE);
    const fromWoking = NationalRailSelection.search({ searchKey: 'london', from: '9100WOKING' }, twinModes);
    assert.strictEqual(fromWoking[0].id, '9100PADTON', 'the nearest London terminal to Woking first');
    assert.ok(fromWoking.every(o => typeof o.distance === 'string' && o.secondaryLabel.endsWith(o.distance!)));
    const plain = NationalRailSelection.search({ searchKey: 'london' }, twinModes);
    assert.ok(plain.every(o => o.distance === undefined && o.secondaryLabel === o.crs), 'no origin, no distance');
    assert.ok(NationalRailSelection.search({ searchKey: 'london', from: '9100NOWHERE' }, twinModes).every(o => o.distance === undefined));
    assert.ok(NationalRailSelection.search({ searchKey: 'london', from: '{origin}' }, twinModes).every(o => o.distance === undefined));
    // The person's own location still wins when both are sent.
    const mine = NationalRailSelection.search({ searchKey: 'london', from: '9100WOKING', lat: 51.5309, lon: -0.1229 }, twinModes);
    assert.strictEqual(mine[0].id, '9100KNGX');
});

test('learned reach is kept for good: a destination and slots seen 400 days ago are still there (owner, 2026-12-30)', async () => {
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    const now = Date.UTC(2026, 11, 30, 12, 0);
    const longAgo = now - 400 * 86_400_000;
    RailStationReach.store = {
        async read() {
            return { to: { '9100WOKING': longAgo }, n: { '9100WOKING': 3 }, slots: Object.fromEntries(SERVICE_SLOTS.map(k => [k, longAgo])) } as any;
        },
        async merge() { /* not used */ },
    };
    RailStationReach.now = () => now;
    RailStationReach.reset();
    try {
        assert.strictEqual(RailStationReach.keptSince(now), -Infinity, 'nothing expires');
        const reach = await RailStationReach.get('9100WATRLMN');
        assert.deepStrictEqual(reach.to, ['9100WOKING'], 'still a destination');
        // The slots are kept, but "no direct trains" is not trusted on slots
        // older than CONFIDENT_DAYS: the app hints instead of blocking a train
        // that started after learning stopped (PR #211 review).
        assert.strictEqual(reach.coverage, 0, 'old slots give no trust');
        assert.strictEqual(reach.confident, false);
        assert.strictEqual(coverageOf({ '0-02': longAgo }, RailStationReach.keptSince(now)) > 0, true, 'the slot itself is still there');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.reset();
    }
});

test('confident: slots seen within CONFIDENT_DAYS trust "no direct trains", older ones do not (PR #211 review)', async () => {
    const origStore = RailStationReach.store, origNow = RailStationReach.now;
    const origEnv = process.env.RAIL_REACH_CONFIDENT_SHARE;
    delete process.env.RAIL_REACH_CONFIDENT_SHARE;
    const day = 86_400_000;
    let now = Date.UTC(2026, 11, 30, 12, 0);
    const seenAt = now - 10 * day;
    RailStationReach.store = {
        async read() { return { to: { '9100WOKING': seenAt }, n: {}, slots: Object.fromEntries(SERVICE_SLOTS.map(k => [k, seenAt])) } as any; },
        async merge() { /* not used */ },
    };
    RailStationReach.now = () => now;
    RailStationReach.reset();
    try {
        assert.strictEqual((await RailStationReach.get('9100WATRLMN')).confident, true, 'every slot seen 10 days ago');
        now = seenAt + (RailStationReach.CONFIDENT_DAYS + 1) * day;
        RailStationReach.reset();
        const later = await RailStationReach.get('9100WATRLMN');
        assert.strictEqual(later.confident, false, 'a month and more later: back to hinting');
        assert.deepStrictEqual(later.to, ['9100WOKING'], 'the destination itself is kept');
    } finally {
        RailStationReach.store = origStore; RailStationReach.now = origNow;
        if (origEnv === undefined) delete process.env.RAIL_REACH_CONFIDENT_SHARE; else process.env.RAIL_REACH_CONFIDENT_SHARE = origEnv;
        RailStationReach.reset();
    }
});

test('removed by hand or by a copy: a re-read replaces what the server holds, no restart (PR #211 review)', async () => {
    const day = 86_400_000;
    const now = Date.UTC(2026, 11, 30, 12, 0);
    let t = now;
    // Destinations.
    const origReach = RailStationReach.store, origReachNow = RailStationReach.now;
    let reachDoc: any = { to: { '9100WOKING': now - day, '9100WATFDJ': now - day }, n: { '9100WOKING': 4, '9100WATFDJ': 2 }, slots: {} };
    let failRead = false;
    RailStationReach.store = {
        async read() { if (failRead) throw new Error('offline'); return reachDoc; },
        async merge() { /* read only */ },
    };
    RailStationReach.now = () => t;
    RailStationReach.reset();
    // Companies.
    const origOps = RailStationOperators.store, origOpsNow = RailStationOperators.now, origLearn = RailStationOperators.learning;
    let opsDoc: any = { ops: { GW: now - day, XR: now - day }, probedAt: now };
    RailStationOperators.store = { async read() { if (failRead) throw new Error('offline'); return opsDoc; }, async merge() {} };
    RailStationOperators.now = () => t;
    RailStationOperators.learning = false; // production: read only
    RailStationOperators.reset();
    try {
        assert.deepStrictEqual((await RailStationReach.get('9100PADTON')).to, ['9100WATFDJ', '9100WOKING']);
        assert.deepStrictEqual(await RailStationOperators.list('9100PADTON', 'PAD'), ['GW', 'XR']);
        // Watford Junction and XR removed from the stored records.
        reachDoc = { to: { '9100WOKING': now - day }, n: { '9100WOKING': 4 }, slots: {} };
        opsDoc = { ops: { GW: now - day }, probedAt: now };
        t = now + RailStationReach.CACHE_MS + 1;
        assert.deepStrictEqual((await RailStationReach.get('9100PADTON')).to, ['9100WOKING'], 'gone after the next read');
        t = now + RailStationOperators.CACHE_MS + RailStationReach.CACHE_MS + 2;
        assert.deepStrictEqual(await RailStationOperators.list('9100PADTON', 'PAD'), ['GW'], 'gone after the next read');
        // A read that fails keeps what the server had, rather than nothing.
        failRead = true;
        t += Math.max(RailStationReach.CACHE_MS, RailStationOperators.CACHE_MS) + 1;
        assert.deepStrictEqual((await RailStationReach.get('9100PADTON')).to, ['9100WOKING'], 'offline: kept');
        assert.deepStrictEqual(await RailStationOperators.list('9100PADTON', 'PAD'), ['GW'], 'offline: kept');
    } finally {
        RailStationReach.store = origReach; RailStationReach.now = origReachNow; RailStationReach.reset();
        RailStationOperators.store = origOps; RailStationOperators.now = origOpsNow; RailStationOperators.learning = origLearn; RailStationOperators.reset();
    }
});

test('station search: a company removed since is not added back from a worker\'s older copy (PR #211 review)', async () => {
    const origStore = RailStationOperators.store, origNow = RailStationOperators.now, origLearn = RailStationOperators.learning;
    const day = 86_400_000;
    let t = Date.UTC(2026, 11, 30, 12, 0);
    let stored: Record<string, number> = { GW: t - day, XR: t - day };
    RailStationOperators.store = {
        async read() { return { ops: { ...stored }, probedAt: t }; },
        async merge() {},
        async all() { return new Map([['9100PADTON', { ...stored }]]); },
    };
    RailStationOperators.now = () => t;
    RailStationOperators.learning = false;
    RailStationOperators.reset();
    try {
        await RailStationOperators.loadIndex();
        assert.deepStrictEqual(await RailStationOperators.list('9100PADTON', 'PAD'), ['GW', 'XR'], 'settings opened: this worker holds XR');
        // XR removed by hand (or by a copy); the index is read again, settings are not opened.
        stored = { GW: t - day };
        t += 5 * 60_000;
        await RailStationOperators.loadIndex();
        assert.deepStrictEqual(RailStationOperators.cached('9100PADTON'), ['GW'], 'search: gone with the next index read');
        // What this worker read after the index still counts until the index has it.
        t += 60_000;
        stored = { GW: t - day, HX: t };
        t += RailStationOperators.CACHE_MS + 1;
        assert.deepStrictEqual(await RailStationOperators.list('9100PADTON', 'PAD'), ['GW', 'HX']);
        assert.deepStrictEqual(RailStationOperators.cached('9100PADTON'), ['GW', 'HX'], 'newer than the index: shown');
        // A station the index does not hold: this worker's copy is all there is.
        assert.deepStrictEqual(RailStationOperators.cached('9100NOTINDEXED'), []);
    } finally {
        RailStationOperators.store = origStore; RailStationOperators.now = origNow; RailStationOperators.learning = origLearn;
        RailStationOperators.reset();
    }
});

test('reach sizes: one read a day per station, a failed read counts 0 for a while', async () => {
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    let now = Date.UTC(2026, 11, 25, 12, 0);
    const reads: string[] = [];
    RailStationReach.store = {
        async read(id) {
            reads.push(id);
            if (id === 'BAD') throw new Error('offline');
            const old = now - 400 * 86_400_000;
            return { to: { a: now, b: now, c: old }, n: {}, slots: {} } as any;
        },
        async merge() { /* not used */ },
    };
    RailStationReach.now = () => now;
    RailStationReach.reset();
    try {
        assert.deepStrictEqual(await RailStationReach.reachSizes(['A', 'BAD', 'A']), { A: 3, BAD: 0 }, 'a place seen 400 days ago still counts: learned data is kept for good');
        assert.deepStrictEqual(reads, ['A', 'BAD']);
        await RailStationReach.reachSizes(['A', 'BAD']);
        assert.deepStrictEqual(reads, ['A', 'BAD'], 'both remembered');
        now += RailStationReach.CACHE_MS + 1;
        await RailStationReach.reachSizes(['A', 'BAD']);
        assert.deepStrictEqual(reads, ['A', 'BAD', 'BAD'], 'the failure is tried again after ten minutes');
        now += RailStationReach.SIZE_MS;
        await RailStationReach.reachSizes(['A']);
        assert.deepStrictEqual(reads, ['A', 'BAD', 'BAD', 'A'], 'a day later, read again');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.reset();
    }
});

test('notices: about the trains first, the building last, ties in National Rail order (lockstep with the Syncer)', () => {
    const escalator = 'The escalator from platform A to the mezzanine level is currently unavailable.';
    const noService = 'There is no service across the National Rail network today, Friday 25 December.';
    const tickets = 'Advance tickets for the New Year are on sale now.';
    const strike = 'Strike action will affect services on Saturday.';
    assert.deepStrictEqual(rankNotices([escalator, noService, tickets, strike]), [noService, strike, tickets, escalator]);
    assert.deepStrictEqual(rankNotices([tickets, escalator]), [tickets, escalator]);
    assert.deepStrictEqual(rankNotices([]), []);
    const board = transformBoard({
        generatedAt: '2026-12-25T13:00:00Z', locationName: 'London St Pancras International',
        nrccMessages: [{ Value: `<p>${escalator}</p>` }, { Value: noService }],
    } as any, '9100STPX', c => CRS_INDEX[c]);
    assert.deepStrictEqual(board.messages?.map(m => m.text), [noService, escalator], 'the payload carries them ranked');
    // Opening on the building makes it a building notice, though a later sentence says "delays" (UX round 2).
    const lifts = 'Lifts are out of order at this station. Customers needing step-free access may experience delays.';
    const heathrow = 'Trains to Heathrow may be delayed. Check before you travel.';
    assert.deepStrictEqual(rankNotices([lifts, tickets, heathrow]), [heathrow, tickets, lifts]);
});

// ── A board that is only its head keeps the held trains after it (PR #94 re-review, P1) ──

test('trimmed board: joined to the held one, which keeps its later trains (2026-12-27)', () => {
    const { withHeldTail } = require('../services/nationalRail/railStream');
    const pred = (id: string) => ({ destId: 'x', displayName: id, platform: '', eta: '', serviceId: id });
    const board = (ids: string[], extra: any = {}) => ({
        id: '9100WATRLMN', name: 'London Waterloo', lut: 'now',
        lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds: ids.map(pred) } } } },
        ...extra,
    });
    const ids = (b: any) => b.lines['national-rail'].dirs.all.preds.map((p: any) => p.serviceId);
    const held = board(['a', 'b', 'c', 'd', 'e'], { coversUntil: '2026-12-27T22:00:00Z' });

    const head = board(['b', 'c2', 'c'], { trimmed: true });
    assert.strictEqual(withHeldTail(head, held), true, 'joined');
    assert.deepStrictEqual(ids(head), ['b', 'c2', 'c', 'd', 'e'], 'its trains, then the held ones after its last');
    assert.strictEqual(head.trimmed, undefined, 'a whole board again');
    assert.strictEqual(head.coversUntil, '2026-12-27T22:00:00Z', 'with the held reach');

    const stranger = board(['x', 'y'], { trimmed: true });
    assert.strictEqual(withHeldTail(stranger, held), false, 'no train in common: left alone');
    assert.strictEqual(stranger.trimmed, true, 'and still says it is short');
    assert.strictEqual(withHeldTail(board(['b'], { trimmed: true }), undefined), false, 'nothing held: left alone');
    const twoHeads = board(['b', 'q'], { trimmed: true });
    assert.strictEqual(withHeldTail(twoHeads, board(['a', 'b', 'c'], { trimmed: true })), true);
    assert.deepStrictEqual(ids(twoHeads), ['b', 'q', 'c']);
    assert.strictEqual(twoHeads.trimmed, true, 'two heads joined are still a head (PR #208 re-review)');
    const whole = board(['b']);
    assert.strictEqual(withHeldTail(whole, held), false, 'a whole board is never joined');
    assert.deepStrictEqual(ids(whole), ['b']);
});

test('trimmed board: the transform says so when the full list was not fetched (2026-12-27)', () => {
    const b: any = { generatedAt: '2026-12-27T18:00:00Z', crs: 'WAT', locationName: 'London Waterloo', trainServices: [] };
    assert.strictEqual(transformBoard(b, '9100WATRLMN', () => undefined).trimmed, undefined, 'a whole board never does');
    b.partial = true;
    assert.strictEqual(transformBoard(b, '9100WATRLMN', () => undefined).trimmed, true);
});

test('trimmed board: every write to the cache joins it, the backend\'s own fetch included (PR #208 re-review)', () => {
    const pred = (id: string) => ({ destId: 'x', displayName: id, platform: '', eta: '', serviceId: id });
    const board = (lut: string, ids: string[], extra: any = {}) => ({
        id: '9100WATRLMN', name: 'London Waterloo', lut,
        lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds: ids.map(pred) } } } },
        ...extra,
    }) as any;
    const ids = (b: any) => b.lines['national-rail'].dirs.all.preds.map((p: any) => p.serviceId);
    PredictionCache.set('9100WATRLMN', board('2026-12-27T18:00:00Z', ['a', 'b', 'c', 'd']), 'syncer');
    const head = board('2026-12-27T18:01:00Z', ['b', 'c'], { trimmed: true });
    assert.strictEqual(PredictionCache.set('9100WATRLMN', head, 'rest'), true);
    assert.deepStrictEqual(ids(PredictionCache.getLatest('9100WATRLMN')), ['b', 'c', 'd'], 'a REST fetch keeps the later trains too');
    const old = board('2026-12-27T17:00:00Z', ['z'], { trimmed: true });
    assert.strictEqual(PredictionCache.set('9100WATRLMN', old, 'syncer'), false, 'an out-of-order board is refused');
    assert.deepStrictEqual(ids(old), ['z'], 'and never joined');
    // A TfL board is never touched, trimmed or not.
    const tfl: any = { id: '940GZZLUWLO', lut: '2026-12-27T18:01:00Z', trimmed: true, lines: {} };
    PredictionCache.set('940GZZLUWLO', { id: '940GZZLUWLO', lut: '2026-12-27T18:00:00Z', lines: {} } as any, 'syncer');
    PredictionCache.set('940GZZLUWLO', tfl, 'syncer');
    assert.strictEqual(tfl.trimmed, true);
});

test('rail id: any case is a rail id, so no route mistakes a lower-case one for TfL (PR #208 review)', () => {
    assert.strictEqual(RailBoardService.isRailId('9100watrlmn'), true);
    assert.strictEqual(RailBoardService.isRailId('9100WATRLMN'), true);
    assert.strictEqual(RailBoardService.isRailId('940GZZLUWLO'), false);
    assert.strictEqual(RailBoardService.isRailId('910GWATRLMN'), false);
});

test('reach: a failed write is not counted as known, and goes out with the next write (PR #208 review)', async () => {
    RailStationService.replaceAll(FIXTURE);
    const writes: Array<{ id: string; to: string[] }> = [];
    let fail = true;
    const origStore = RailStationReach.store;
    const origNow = RailStationReach.now;
    RailStationReach.store = {
        async read() { return null; },
        async merge(id, to) { if (fail) throw new Error('unavailable'); writes.push({ id, to: Object.keys(to) }); },
    };
    RailStationReach.now = () => Date.UTC(2026, 11, 24, 12, 0);
    RailStationReach.reset();
    try {
        RailStationReach.observe('9100WATRLMN', { lines: { 'national-rail': { dirs: { all: { preds: [
            { serviceId: 'w1', stops: [{ name: 'Woking', id: '9100WOKING', st: '12:30' }] },
        ] } } } } });
        await RailStationReach.flush();
        assert.strictEqual(writes.length, 0);
        assert.strictEqual((RailStationReach as any).known.get('9100WATRLMN')?.to?.['9100WOKING'], undefined, 'not known: it was not saved');
        assert.ok((RailStationReach as any).pending.get('9100WATRLMN')?.to?.['9100WOKING'], 'back to waiting');
        fail = false;
        await RailStationReach.flush();
        assert.deepStrictEqual(writes, [{ id: '9100WATRLMN', to: ['9100WOKING'] }]);
        assert.ok((RailStationReach as any).known.get('9100WATRLMN').to['9100WOKING'], 'known once saved');
    } finally {
        RailStationReach.store = origStore;
        RailStationReach.now = origNow;
        RailStationReach.reset();
    }
});

test('reach route: a cold station is fetched only within the hourly allowance (PR #208 review)', async () => {
    RailStationService.replaceAll(FIXTURE);
    PredictionCache.reset();
    const { setReachFetches } = await import('../controllers/stationController');
    const { WebRailBudget } = await import('../services/nationalRail/webRailService');
    const origBoard = RailBoardService.board;
    const origReachStore = RailStationReach.store;
    let fetched = 0;
    (RailBoardService as any).board = async () => { fetched++; throw new Error('offline'); };
    RailStationReach.store = { async read() { return null; }, async merge() {} };
    RailStationReach.reset();
    try {
        setReachFetches(new WebRailBudget(1, 1));
        const ask = async () => { const r: any = res(); r.set = () => r; await StationController.getStationReach({ params: { naptanId: '9100WATRLMN' } } as any, r); return r; };
        assert.strictEqual((await ask()).statusCode, 200);
        assert.strictEqual(fetched, 1, 'the first is fetched');
        const second = await ask();
        assert.strictEqual(second.statusCode, 200, 'still answered, from what is learned');
        assert.strictEqual(fetched, 1, 'over the allowance: not fetched');
    } finally {
        (RailBoardService as any).board = origBoard;
        RailStationReach.store = origReachStore;
        RailStationReach.reset();
        setReachFetches(null);
    }
});

test('companies: looks around a station are limited per hour (PR #208 review)', async () => {
    const origAround = RailBoardService.operatorsAround;
    const origStore = RailStationOperators.store;
    const env = process.env.RAIL_OPERATORS_PROBES_PER_HOUR;
    process.env.RAIL_OPERATORS_PROBES_PER_HOUR = '2';
    let looks = 0;
    (RailBoardService as any).operatorsAround = async () => { looks++; return { codes: ['SW'], answered: 2 }; };
    RailStationOperators.store = { async read() { return null; }, async merge() {} };
    RailStationOperators.reset();
    try {
        for (const [id, crs] of [['9100WATRLMN', 'WAT'], ['9100PADTON', 'PAD'], ['9100KNGX', 'KGX']]) await RailStationOperators.list(id, crs);
        assert.strictEqual(looks, 2, 'two an hour: the third waits');
    } finally {
        (RailBoardService as any).operatorsAround = origAround;
        RailStationOperators.store = origStore;
        if (env === undefined) delete process.env.RAIL_OPERATORS_PROBES_PER_HOUR; else process.env.RAIL_OPERATORS_PROBES_PER_HOUR = env;
        RailStationOperators.reset();
    }
});

async function main() {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log(`  ok  ${t.name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${t.name}\n       ${e?.message ?? e}`); }
    }
    RailStationService.replaceAll([]);
    console.log(`${tests.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}
main();

