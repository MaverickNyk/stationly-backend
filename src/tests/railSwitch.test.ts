/**
 * The National Rail master switch, `nationalRail.enabled` (railSwitch.ts,
 * docs/national-rail/OPERATIONS.md).
 *
 *     npx ts-node src/tests/railSwitch.test.ts     (also part of `npm test`)
 *
 * Every rail entry point, with the switch off and on. Same dependency-free
 * runner as the other suites; no network, no Firestore (the flag comes from
 * the FLAG_ env override, which is how one box is pinned).
 */
import assert from 'assert';
import { FeatureFlagService, flagEnv } from '../services/featureFlagService';
import { NATIONAL_RAIL_ENABLED_FLAG, RAIL_OFF_BODY, RailSwitch, RailSwitchedOffError } from '../services/nationalRail/railSwitch';
import { RailBoardService } from '../services/nationalRail/railBoardService';
import { railModeAllowed, filterModesForClient } from '../services/nationalRailGate';
import { RailStationService } from '../services/railStationService';
import { RailStation } from '../models/railStation';
import { StationController } from '../controllers/stationController';
import { LineController } from '../controllers/lineController';
import { WebRailController } from '../controllers/webRailController';
import { RailBannerService, bannerEndsMs, bannerValueError, RAIL_BANNER_KEYS } from '../services/railBannerService';
import { PredictionCache } from '../services/predictionCache';
import { StationStreamHub } from '../services/stationStreamHub';
import { SduiService } from '../services/sduiService';

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

const ENABLED = flagEnv(NATIONAL_RAIL_ENABLED_FLAG);
const WEB = flagEnv('nationalRail.web');
const MODE = flagEnv('nationalRail.mode');

const WAT: RailStation = {
    id: '9100WATRLMN', stationNaptan: '9100WATRLMN', crs: 'WAT', tiploc: 'WATRLMN', name: 'London Waterloo Rail Station',
    shortName: 'London Waterloo', memberIds: ['9100WATRLMN'], tflTwinIds: [], tflOnly: null, frequentCallingPoints: [], lastUpdatedTime: 1,
};

function board(lut = new Date().toISOString()) {
    return {
        id: WAT.id, name: 'London Waterloo', lut,
        lines: { 'national-rail': { id: 'national-rail', name: 'National Rail', dirs: { all: { preds: [{
            destId: '9100WOKING', displayName: 'Woking', platform: '4', eta: new Date(Date.now() + 600_000).toISOString(),
            std: new Date(Date.now() + 600_000).toISOString(), status: 'ON_TIME', serviceId: 'svc1',
        }] } } } },
    };
}

function res() {
    const r: any = { statusCode: 200, body: undefined, headers: {} as Record<string, string> };
    r.status = (c: number) => { r.statusCode = c; return r; };
    r.json = (b: any) => { r.body = b; return r; };
    r.set = (k: string, v: string) => { r.headers[k.toLowerCase()] = v; return r; };
    return r;
}

/** Run with these FLAG_ env values, restoring whatever was there. */
async function withEnv(values: Record<string, string | undefined>, fn: () => void | Promise<void>) {
    const before: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(values)) {
        before[k] = process.env[k];
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { await fn(); } finally {
        for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}

const off = { [ENABLED]: undefined };
const on = { [ENABLED]: 'true' };

function fresh() {
    PredictionCache.reset();
    RailStationService.replaceAll([WAT]);
}

test('the flag: listed, for server and both apps, OFF unless set, and named as documented', async () => {
    assert.strictEqual(ENABLED, 'FLAG_NATIONAL_RAIL_ENABLED');
    await withEnv(off, () => {
        assert.strictEqual(RailSwitch.on(), false, 'fails closed');
        assert.strictEqual(FeatureFlagService.isOn(NATIONAL_RAIL_ENABLED_FLAG, 'android'), false);
    });
    await withEnv(on, () => {
        for (const t of ['server', 'android', 'ios'] as const) assert.strictEqual(FeatureFlagService.isOn(NATIONAL_RAIL_ENABLED_FLAG, t), true, t);
    });
    await withEnv({ [ENABLED]: 'false' }, () => assert.strictEqual(RailSwitch.on(), false));
});

test('the apps hear it: flag.nationalRail.enabled in home-config, per platform', async () => {
    await withEnv(off, () => {
        assert.strictEqual(FeatureFlagService.homeConfigKeys('android')['flag.nationalRail.enabled'], 'false');
    });
    await withEnv(on, () => {
        assert.strictEqual(FeatureFlagService.homeConfigKeys('android')['flag.nationalRail.enabled'], 'true');
        assert.strictEqual(FeatureFlagService.homeConfigKeys('ios')['flag.nationalRail.enabled'], 'true');
        assert.strictEqual(FeatureFlagService.homeConfigKeys('web')['flag.nationalRail.enabled'], 'false', 'an unknown platform gets every flag off');
    });
    // Only the server switched off (live value): the apps hear off too.
    FeatureFlagService.adoptLive({ 'nationalRail.enabled': { server: false } });
    try {
        await withEnv(on, () => {
            assert.strictEqual(RailSwitch.on(), false, 'live beats env');
            assert.strictEqual(FeatureFlagService.isOn(NATIONAL_RAIL_ENABLED_FLAG, 'android'), true, 'the android value itself is still on');
            assert.strictEqual(FeatureFlagService.homeConfigKeys('android')['flag.nationalRail.enabled'], 'false', 'but the app is told off');
        });
    } finally { FeatureFlagService.adoptLive({}); }
    // An app-only flag is unaffected by the rule.
    await withEnv({ FLAG_DREAM_DESIGNER: 'true' }, () => {
        assert.strictEqual(FeatureFlagService.homeConfigKeys('android')['flag.dream.designer'], 'true');
    });
});

test('mode tile: needs the master switch on the server AND that app, then the mode flag and version', () => {
    const min = { ios: '1.3', android: '2.0' };
    const only = (...keys: string[]) => (k: string, t: string) => keys.includes(`${k}@${t}`);
    const all = only('nationalRail.enabled@server', 'nationalRail.enabled@android', 'nationalRail.mode@android');
    assert.strictEqual(railModeAllowed('android;2.0.1;5', all, min), true);
    assert.strictEqual(railModeAllowed('android;2.0.1;5', only('nationalRail.enabled@android', 'nationalRail.mode@android'), min), false, 'server off');
    assert.strictEqual(railModeAllowed('android;2.0.1;5', only('nationalRail.enabled@server', 'nationalRail.mode@android'), min), false, 'app off');
    assert.strictEqual(railModeAllowed('android;2.0.1;5', only('nationalRail.enabled@server', 'nationalRail.enabled@android'), min), false, 'tile not offered');
    const modes = [{ modeName: 'tube' }, { modeName: 'national-rail' }];
    assert.deepStrictEqual(filterModesForClient(modes, 'android;2.0.1;5', h => railModeAllowed(h, only('nationalRail.mode@android'), min)).map(m => m.modeName), ['tube']);
});

test('boards: off throws a switched-off error, even with a board held; on serves it', async () => {
    fresh();
    PredictionCache.set(WAT.id, board() as any, 'syncer');
    await withEnv(off, async () => {
        await assert.rejects(RailBoardService.board(WAT.id), RailSwitchedOffError);
        const r = res();
        await StationController.getStationPredictions({ params: { naptanId: WAT.id }, query: {} } as any, r);
        assert.strictEqual(r.statusCode, 503);
        assert.strictEqual(r.body.code, 'rail_off');
        assert.strictEqual(r.body.naptanId, WAT.id);
    });
    await withEnv(on, async () => {
        const held = await RailBoardService.board(WAT.id);
        assert.strictEqual((held as any).id, WAT.id);
    });
});

test('selection: search, resolve, lines and route all say switched off', async () => {
    fresh();
    await withEnv(off, async () => {
        let r = res();
        await StationController.searchStations({ query: { searchKey: 'water', mode: 'national-rail' } } as any, r);
        assert.deepStrictEqual([r.statusCode, r.body.code], [503, 'rail_off'], 'search');
        r = res();
        StationController.resolveStation({ query: { station: WAT.id, mode: 'national-rail', line: 'national-rail', direction: 'all' } } as any, r);
        assert.deepStrictEqual([r.statusCode, r.body.code], [503, 'rail_off'], 'resolve');
        r = res();
        await LineController.getLinesByMode({ params: { mode: 'national-rail' }, query: { station: WAT.id } } as any, r);
        assert.deepStrictEqual([r.statusCode, r.body.code], [503, 'rail_off'], 'lines');
        r = res();
        await LineController.getLineRoute({ params: { lineId: 'national-rail' }, query: { station: WAT.id, mode: 'national-rail' } } as any, r);
        assert.deepStrictEqual([r.statusCode, r.body.code], [503, 'rail_off'], 'route');
    });
    await withEnv(on, async () => {
        const r = res();
        await LineController.getLinesByMode({ params: { mode: 'national-rail' }, query: { station: WAT.id } } as any, r);
        assert.strictEqual(r.statusCode, 200, 'lines on');
        const s = res();
        await StationController.searchStations({ query: { searchKey: 'waterloo', mode: 'national-rail' } } as any, s);
        assert.strictEqual(s.statusCode, 200, 'search on');
    });
});

test('TfL is untouched either way', async () => {
    await withEnv(off, async () => {
        const r = res();
        await LineController.getLinesByMode({ params: { mode: 'tube' }, query: {} } as any, r);
        assert.notStrictEqual(r.body?.code, 'rail_off');
    });
});

test('live stream: no rail snapshot while off, TfL snapshots unaffected', async () => {
    fresh();
    PredictionCache.set(WAT.id, board() as any, 'syncer');
    PredictionCache.set('940GZZLUWLO', { id: '940GZZLUWLO', name: 'Waterloo', lut: new Date().toISOString(), lines: {} } as any, 'syncer');
    await withEnv(off, () => {
        assert.strictEqual(StationStreamHub.snapshotFrame(WAT.id), undefined);
        assert.ok(StationStreamHub.snapshotFrame('940GZZLUWLO'), 'a tube station still gets its snapshot');
    });
    await withEnv(on, () => assert.ok(StationStreamHub.snapshotFrame(WAT.id)?.includes('"snapshot"')));
});

test('ingest: an empty batch is the Syncer asking, and the reply carries the switch', async () => {
    fresh();
    FeatureFlagService.setLiveHeard(true);
    const router: any = (await import('../routes/internalRoutes')).default;
    const layer = router.stack.find((l: any) => l.route?.path === '/station-updates');
    const handlers = layer.route.stack.map((s: any) => s.handle);
    const handler = handlers[handlers.length - 1];
    // The Syncer's RailSwitch posts {} while rail is off or not heard yet, so
    // it learns of a switch back on with no rail batches to reply to.
    await withEnv(off, async () => {
        const r = res();
        handler({ body: {} } as any, r);
        assert.deepStrictEqual(r.body, { stations: 0, delivered: 0, skipped: 0, rail: false });
    });
    await withEnv(on, async () => {
        const r = res();
        handler({ body: {} } as any, r);
        assert.deepStrictEqual(r.body, { stations: 0, delivered: 0, skipped: 0, rail: true });
    });
});

test('ingest: a worker that has not read its flags says railPending, not "off" (PR #208 review)', async () => {
    fresh();
    const router: any = (await import('../routes/internalRoutes')).default;
    const { railAnswer } = await import('../routes/internalRoutes');
    const layer = router.stack.find((l: any) => l.route?.path === '/station-updates');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    FeatureFlagService.setLiveHeard(false);
    try {
        await withEnv(off, async () => {
            const r = res();
            handler({ body: {} } as any, r);
            assert.deepStrictEqual(r.body, { stations: 0, delivered: 0, skipped: 0, railPending: true });
        });
        // Pinned in env: an answer from the first moment.
        await withEnv(on, async () => {
            const r = res();
            handler({ body: {} } as any, r);
            assert.strictEqual(r.body.rail, true);
            assert.strictEqual(r.body.railPending, undefined);
        });
        assert.deepStrictEqual(railAnswer(false, true), { rail: false });
        assert.deepStrictEqual(railAnswer(true, false), { railPending: true });
    } finally {
        FeatureFlagService.setLiveHeard(true);
    }
});

test('ingest: rail boards from the Syncer are dropped while off, TfL ones go through, and the reply says so', async () => {
    fresh();
    FeatureFlagService.setLiveHeard(true);
    const router: any = (await import('../routes/internalRoutes')).default;
    const layer = router.stack.find((l: any) => l.route?.path === '/station-updates');
    const handlers = layer.route.stack.map((s: any) => s.handle);
    const handler = handlers[handlers.length - 1];
    const tfl = { id: '940GZZLUWLO', name: 'Waterloo', lut: new Date().toISOString(), lines: {} };
    await withEnv(off, async () => {
        const r = res();
        handler({ body: { Station_9100WATRLMN: board(), Station_940GZZLUWLO: tfl } } as any, r);
        // `rail: false` tells the Syncer to stop asking too (its RailSwitch).
        assert.deepStrictEqual(r.body, { stations: 1, delivered: 0, skipped: 1, rail: false });
        assert.strictEqual(PredictionCache.getLatest(WAT.id), undefined, 'never cached');
    });
    await withEnv(on, async () => {
        const r = res();
        handler({ body: { Station_9100WATRLMN: board() } } as any, r);
        assert.strictEqual(r.body.stations, 1);
        assert.strictEqual(r.body.rail, true, 'the Syncer may ask again');
        assert.ok(PredictionCache.getLatest(WAT.id));
    });
});

test('stream prefetch: a cold rail station is kept while off, fetched and delivered while on, never "unknown"', async () => {
    fresh();
    const { StreamPrefetch } = await import('../services/streamPrefetch');
    const sent: string[] = [];
    const socket: any = { readyState: 1, send: (f: string) => sent.push(f) };
    StationStreamHub.register(socket, 'test-uid');
    StationStreamHub.subscribe(socket, [WAT.id]);
    const realBoard = RailBoardService.board;
    let fetched = 0;
    (RailBoardService as any).board = async () => { fetched++; return board(); };
    try {
        await withEnv(off, async () => {
            const r = StreamPrefetch.request(socket, [WAT.id, '9100NOSUCH'], () => { throw new Error('no failure expected'); });
            assert.deepStrictEqual(r, { unknown: [], throttled: [] }, 'kept, not dropped, while off');
            await new Promise(res => setTimeout(res, 20));
            assert.strictEqual(fetched, 0, 'nothing fetched while off');
        });
        await withEnv(on, async () => {
            const r = StreamPrefetch.request(socket, [WAT.id, '9100NOSUCH'], () => {});
            assert.deepStrictEqual(r.unknown, ['9100NOSUCH'], 'an id the rail index does not know is unknown');
            await new Promise(res => setTimeout(res, 50));
            assert.strictEqual(fetched, 1);
            assert.ok(sent.some(f => f.includes('"update"') && f.includes(WAT.id)), 'the fetched board reached the socket');
        });
    } finally {
        (RailBoardService as any).board = realBoard;
        StationStreamHub.unregister(socket);
    }
});

test('stream prefetch: a rail station is streamed under its own id; another of its ids is unknown, for REST to answer', async () => {
    fresh();
    RailStationService.replaceAll([WAT, { ...WAT, id: '9100CLPHMJN', crs: 'CLJ', tiploc: 'CLPHMJN', memberIds: ['9100CLPHMJN', '9100CLPHMJC'] }]);
    const { StreamPrefetch } = await import('../services/streamPrefetch');
    const socket: any = { readyState: 1, send: () => {} };
    StationStreamHub.register(socket, 'test-uid');
    const realBoard = RailBoardService.board;
    (RailBoardService as any).board = async () => board();
    try {
        await withEnv(on, async () => {
            const r = StreamPrefetch.request(socket, ['9100CLPHMJC', '9100CLPHMJN'], () => {});
            assert.deepStrictEqual(r.unknown, ['9100CLPHMJC'], 'the Syncer pushes, and the cache holds, the canonical id only');
            await new Promise(res => setTimeout(res, 20));
        });
    } finally {
        (RailBoardService as any).board = realBoard;
        StationStreamHub.unregister(socket);
    }
});

test('stations not loaded yet: every rail lookup says try again, never "no such station"', async () => {
    fresh();
    RailStationService.replaceAll([]);
    // A worker that does not sync is ready with none: ready says nothing about rail.
    const { DataCacheService } = await import('../services/dataCacheService');
    const wasReady = (DataCacheService as any).isReady;
    (DataCacheService as any).isReady = true;
    await withEnv({ ...on, [WEB]: 'true' }, async () => {
        let r = res();
        StationController.resolveStation({ query: { station: WAT.id, mode: 'national-rail', line: 'national-rail', direction: 'all' } } as any, r);
        assert.strictEqual(r.statusCode, 503, 'resolve: a client would drop a station it was told does not exist');
        r = res();
        await StationController.searchStations({ query: { mode: 'national-rail', lat: '51.5', lon: '-0.1' } } as any, r);
        assert.strictEqual(r.statusCode, 503, 'search: not "no stations near you"');
        r = res();
        await WebRailController.getBoard({ params: { crs: 'WAT' } } as any, r);
        assert.strictEqual(r.statusCode, 503, 'web: never a 404 the edge keeps for an hour');
        assert.strictEqual(r.headers['cache-control'], 'no-store');
    }).finally(() => { (DataCacheService as any).isReady = wasReady; });
    fresh();
});

test('website: off unless both the web flag and the master switch are on', async () => {
    fresh();
    PredictionCache.set(WAT.id, board() as any, 'syncer');
    await withEnv({ ...off, [WEB]: 'true' }, async () => {
        const r = res();
        await WebRailController.getBoard({ params: { crs: 'WAT' } } as any, r);
        assert.strictEqual(r.statusCode, 404, 'web flag alone is not enough');
    });
    await withEnv({ ...on, [WEB]: undefined }, async () => {
        const r = res();
        await WebRailController.getBoard({ params: { crs: 'WAT' } } as any, r);
        assert.strictEqual(r.statusCode, 404, 'master alone is not enough');
    });
    await withEnv({ ...on, [WEB]: 'true' }, async () => {
        const r = res();
        await WebRailController.getBoard({ params: { crs: 'WAT' } } as any, r);
        assert.strictEqual(r.statusCode, 200);
    });
});

test('the off answer is temporary, coded, and promises saved stations are kept', () => {
    assert.strictEqual(RAIL_OFF_BODY.code, 'rail_off');
    assert.ok(/kept/i.test(RAIL_OFF_BODY.message));
    assert.ok(!/[–—]/.test(RAIL_OFF_BODY.message), 'no en or em dashes');
    assert.ok(Object.isFrozen(RAIL_OFF_BODY));
    void MODE;
});

test('banner: on for a build offered the rail tile, until London midnight of 1 April 2027', () => {
    const yes = () => true, no = () => false;
    const before = Date.UTC(2027, 2, 31, 22, 0), after = Date.UTC(2027, 3, 1, 0, 0);
    assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, before, yes, yes)['rail.banner.show'], 'true');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, after, yes, yes)['rail.banner.show'], 'false');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, before, no, yes)['rail.banner.show'], 'false');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, before, yes, yes)['rail.banner.until'], '2027-04-01');
    // Its own flag off: no banner, whatever else is on.
    assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, before, yes, no)['rail.banner.show'], 'false');
});

test('banner: a build floor per platform keeps it off older builds; "-" is none (UX review, 2026-12-25)', () => {
    const yes = () => true, now = Date.UTC(2026, 11, 26);
    const show = (h: string, env: Record<string, string>) => RailBannerService.homeConfigKeys(h, env, now, yes, yes)['rail.banner.show'];
    assert.strictEqual(show('android;2.0.1;1', {}), 'true', 'no floor by default');
    assert.strictEqual(show('android;2.0.1;1', { RAIL_BANNER_MIN_VERSION_ANDROID: '2.1.0' }), 'false');
    assert.strictEqual(show('android;2.1.0;5', { RAIL_BANNER_MIN_VERSION_ANDROID: '2.1.0' }), 'true');
    assert.strictEqual(show('ios;1.2;3', { RAIL_BANNER_MIN_VERSION_ANDROID: '9.9' }), 'true', 'one platform\'s floor leaves the other alone');
    assert.strictEqual(show('ios;1.2;3', { RAIL_BANNER_MIN_VERSION_IOS: '1.3' }), 'false');
    assert.strictEqual(show('ios;1.2;3', { RAIL_BANNER_MIN_VERSION_IOS: 'soon' }), 'true', 'a bad value is ignored');
    assert.strictEqual(bannerValueError('rail.banner.min_version_ios', '-'), null);
    assert.ok(bannerValueError('rail.banner.min_version_ios', 'v1'));
    assert.ok(bannerValueError('rail.banner.sign', 'x'.repeat(33)), 'the sign line fits in bold on a phone: 32 at most');
});

test('banner: env moves the date, switches it off, and sets the snooze; bad values fall back', () => {
    const yes = () => true, now = Date.UTC(2026, 11, 21);
    assert.strictEqual(RailBannerService.homeConfigKeys('x', { RAIL_BANNER_UNTIL: '2026-12-01' }, now, yes, yes)['rail.banner.show'], 'false');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', { RAIL_BANNER_UNTIL: 'soon' }, now, yes, yes)['rail.banner.until'], '2027-04-01');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', { RAIL_BANNER_OFF: 'true' }, now, yes, yes)['rail.banner.show'], 'false');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', { RAIL_BANNER_SNOOZE_DAYS: '7' }, now, yes, yes)['rail.banner.snooze_days'], '7');
    assert.strictEqual(RailBannerService.homeConfigKeys('x', { RAIL_BANNER_SNOOZE_DAYS: '-1' }, now, yes, yes)['rail.banner.snooze_days'], '14');
    assert.strictEqual(bannerEndsMs('2027-4-1'), null);
});

test('banner policy: every value has a sane default, a matching env name, and passes its own check', () => {
    for (const k of RAIL_BANNER_KEYS) {
        assert.strictEqual(bannerValueError(k.key, k.value), null, `${k.key} default ${k.value}`);
        assert.strictEqual(k.env, k.key.replace(/[.]/g, '_').toUpperCase());
        assert.ok(!/[–—]/.test(k.value), `${k.key}: no en or em dashes`);
    }
    const keys = RAIL_BANNER_KEYS.map(k => k.key);
    for (const k of ['rail.banner.from', 'rail.banner.until', 'rail.banner.snooze_days', 'rail.banner.max_days',
        'rail.banner.audience', 'rail.banner.percent', 'rail.banner.home', 'rail.banner.mode',
        'rail.banner.max_closes', 'rail.banner.campaign', 'rail.banner.look',
        'rail.banner.tag', 'rail.banner.sign', 'rail.banner.sign_short', 'rail.banner.cta_more', 'rail.banner.close_last',
        'rail.banner.cta_short', 'rail.banner.slot_body', 'rail.banner.mode_body',
        'rail.banner.min_version_android', 'rail.banner.min_version_ios']) assert.ok(keys.includes(k), k);
    // The app's defaults (core RailBanner.kt) and these agree, so an unset key means one thing everywhere.
    const d = Object.fromEntries(RAIL_BANNER_KEYS.map(k => [k.key, k.value]));
    assert.strictEqual(d['rail.banner.max_closes'], '0', 'no close limit unless set: shown to everyone until April (owner, 2026-12-21)');
    assert.strictEqual(d['rail.banner.audience'], 'everyone');
    assert.strictEqual(d['rail.banner.look'], 'tucked', 'the tucked card unless set (owner, 2026-12-26: the quiet, Apple-like looks)');
    for (const look of ['tucked', 'row', 'nearby', 'caption', 'capsule']) {
        assert.strictEqual(bannerValueError('rail.banner.look', look), null, `${look} is a look`);
    }
    for (const retired of ['note', 'ticket', 'slot']) {
        assert.notStrictEqual(bannerValueError('rail.banner.look', retired), null, `${retired} is retired`);
    }
    assert.strictEqual(d['rail.banner.cta_short'], 'Add');
    assert.strictEqual(d['rail.banner.slot_body'], 'National Rail is new on Stationly');
    for (const gone of ['rail.banner.reveal_hours', 'rail.banner.lettering', 'rail.banner.eyebrow', 'rail.banner.body', 'rail.banner.mode_title']) {
        assert.ok(!keys.includes(gone), `${gone}: the lit sign and its words are gone`);
    }
    assert.strictEqual(bannerValueError('rail.banner.look', 'sign') !== null, true, 'only the five looks');
    // Product and UX review, 2026-12-26: a split to compare looks, a quieter look later, the row as fallback.
    assert.strictEqual(d['rail.banner.looks'], '-');
    assert.strictEqual(d['rail.banner.look_later'], 'caption');
    assert.strictEqual(d['rail.banner.look_later_days'], '7');
    assert.strictEqual(d['rail.banner.fallback'], 'row');
    assert.strictEqual(bannerValueError('rail.banner.looks', 'row:34,nearby:33,capsule:33'), null);
    assert.strictEqual(bannerValueError('rail.banner.looks', ' row:50 , capsule:50 '), null);
    assert.match(bannerValueError('rail.banner.looks', 'row:50,capsule:40') ?? '', /add up to 100/);
    assert.match(bannerValueError('rail.banner.looks', 'row:50,row:50') ?? '', /at most once/);
    assert.notStrictEqual(bannerValueError('rail.banner.looks', 'note:100'), null, 'only the five looks');
    assert.notStrictEqual(bannerValueError('rail.banner.looks', 'row'), null);
    assert.strictEqual(bannerValueError('rail.banner.look_later', '-'), null);
    assert.strictEqual(bannerValueError('rail.banner.look_later', 'capsule'), null);
    assert.notStrictEqual(bannerValueError('rail.banner.look_later', 'slot'), null);
    assert.notStrictEqual(bannerValueError('rail.banner.fallback', 'tucked'), null, 'tucked and nearby have conditions of their own');
    assert.notStrictEqual(bannerValueError('rail.banner.fallback', 'nearby'), null);
    for (const k of ['rail.banner.card_body', 'rail.banner.caption', 'rail.banner.caption_short', 'rail.banner.nearby_title',
        'rail.banner.hide_short', 'rail.banner.search', 'rail.banner.search_spoken', 'rail.banner.token_spoken',
        'rail.banner.open_spoken', 'rail.banner.tuck_spoken']) assert.ok(keys.includes(k), k);
    assert.ok(d['rail.banner.token_spoken'].includes('{station}') && d['rail.banner.token_spoken'].includes('{distance}'));
    assert.strictEqual(new Set(keys).size, keys.length, 'no key twice');
});

test('banner policy: bad values are refused with a reason, good ones pass', () => {
    assert.strictEqual(bannerValueError('rail.banner.from', '-'), null);
    assert.strictEqual(bannerValueError('rail.banner.from', '2027-01-05'), null);
    assert.ok(bannerValueError('rail.banner.until', '-'));
    assert.ok(bannerValueError('rail.banner.until', '2027-02-30'), 'not a real day');
    assert.ok(bannerValueError('rail.banner.percent', '101'));
    assert.ok(bannerValueError('rail.banner.percent', '-5'));
    assert.strictEqual(bannerValueError('rail.banner.percent', '50'), null);
    assert.ok(bannerValueError('rail.banner.audience', 'some'));
    assert.strictEqual(bannerValueError('rail.banner.audience', 'no_rail_station'), null);
    assert.ok(bannerValueError('rail.banner.title', 'National Rail — now'), 'no em dash');
    assert.ok(bannerValueError('rail.banner.title', 'x'.repeat(31)), 'title budget');
    assert.ok(bannerValueError('rail.banner.nope', 'x'), 'unknown key');
    assert.ok(bannerValueError('rail.banner.home', 'yes'));
    assert.ok(bannerValueError('rail.banner.home', ''), 'blank');
});

test('banner policy: an edit is checked whole: crossing dates and a missing reason are refused', () => {
    assert.deepStrictEqual(RailBannerService.editErrors({ set: { 'rail.banner.percent': '25' }, by: 't', reason: 'trial' }), []);
    const crossed = RailBannerService.editErrors({ set: { 'rail.banner.from': '2027-05-01' }, by: 't', reason: 'x' });
    assert.ok(crossed.some(e => e.startsWith('rail.banner.from')), crossed.join('; '));
    assert.deepStrictEqual(RailBannerService.editErrors({ set: { 'rail.banner.from': '2027-01-10', 'rail.banner.until': '2027-06-01' }, by: 't', reason: 'x' }), []);
    assert.ok(RailBannerService.editErrors({ set: { 'rail.banner.percent': '25' }, by: 't', reason: ' ' }).some(e => e.startsWith('reason')));
    assert.ok(RailBannerService.editErrors({ set: {}, by: 't', reason: 'x' }).length > 0);
    assert.deepStrictEqual(RailBannerService.editErrors({ set: { 'rail.banner.from': null }, by: 't', reason: 'x' }), []);
});

test('banner policy: live beats env beats default; a bad stored value is dropped, not served', () => {
    const yes = () => true, now = Date.UTC(2026, 11, 21);
    try {
        RailBannerService.adoptLive({ 'rail.banner.percent': '30', 'rail.banner.title': 'x'.repeat(40), 'rail.banner.until': '2027-05-01' });
        const keys = RailBannerService.homeConfigKeys('x', { RAIL_BANNER_PERCENT: '60', RAIL_BANNER_MAX_DAYS: '10' }, now, yes, yes);
        assert.strictEqual(keys['rail.banner.percent'], '30', 'live wins');
        assert.strictEqual(keys['rail.banner.max_days'], '10', 'env next');
        assert.strictEqual(keys['rail.banner.title'], 'National Rail', 'bad live value dropped');
        assert.strictEqual(keys['rail.banner.until'], '2027-05-01');
        // A start date is the app's to hold, so a config fetched before it still starts on time.
        RailBannerService.adoptLive({ 'rail.banner.from': '2027-01-10' });
        assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, now, yes, yes)['rail.banner.show'], 'true');
        assert.strictEqual(RailBannerService.homeConfigKeys('x', {}, now, yes, yes)['rail.banner.from'], '2027-01-10');
        const described = RailBannerService.describe({});
        assert.strictEqual(described.find(d => d.key === 'rail.banner.from')?.source, 'live');
        assert.strictEqual(described.find(d => d.key === 'rail.banner.percent')?.source, 'default');
    } finally {
        RailBannerService.adoptLive({});
    }
});

test('banner: the real gate follows the master switch, the mode flag and the version floor', () => {
    const now = Date.UTC(2026, 11, 21);
    const BANNER = flagEnv('nationalRail.banner');
    process.env[ENABLED] = 'true'; process.env[MODE] = 'true'; process.env[BANNER] = 'true';
    const floor = { ios: '999', android: '2.0' };
    const allowed = (h: string | undefined) => railModeAllowed(h, undefined, floor);
    assert.strictEqual(RailBannerService.homeConfigKeys('android;2.0.1;1', {}, now, allowed)['rail.banner.show'], 'true');
    assert.strictEqual(RailBannerService.homeConfigKeys('android;1.9;1', {}, now, allowed)['rail.banner.show'], 'false');
    assert.strictEqual(RailBannerService.homeConfigKeys('ios;1.2;1', {}, now, allowed)['rail.banner.show'], 'false');
    process.env[BANNER] = 'false';
    assert.strictEqual(RailBannerService.homeConfigKeys('android;2.0.1;1', {}, now, allowed)['rail.banner.show'], 'false');
    delete process.env[ENABLED]; delete process.env[MODE]; delete process.env[BANNER];
});

test('About names National Rail and credits it only where the app offers rail', async () => {
    const about = (client?: string) => {
        const layout: any = SduiService.getAboutLayout(client);
        const body = (id: string) => String(layout.components.find((c: any) => c.id === id)?.body ?? '');
        return { about: body('about_info'), credits: body('acknowledgements') };
    };
    const year = String(new Date().getFullYear());
    const on = { [ENABLED]: 'true', [MODE]: 'true', NATIONALRAIL_MIN_VERSION_IOS: '1.2' };
    await withEnv(on, () => {
        const rail = about('ios;1.2;1');
        assert.ok(rail.about.includes('National Rail'), rail.about);
        assert.ok(rail.credits.includes('Train times powered by National Rail Enquiries'), rail.credits);
        assert.ok(rail.credits.includes(year), 'this year, not a fixed one');
        assert.ok(!about('ios;1.1;1').about.includes('National Rail'), 'a build that cannot show rail');
        assert.ok(!about(undefined).credits.includes('National Rail'), 'a caller that does not say what it is');
        for (const text of Object.values(rail)) assert.ok(!/[\u2013\u2014]/.test(text), 'no en or em dashes');
    });
    await withEnv({ ...on, [ENABLED]: 'false' }, () => {
        const off = about('ios;1.2;1');
        assert.ok(!off.about.includes('National Rail') && !off.credits.includes('National Rail'), 'rail switched off');
        assert.ok(off.credits.includes(year));
    });
});

async function main() {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log(`  ok  ${t.name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${t.name}\n       ${e?.stack?.split('\n').slice(0, 3).join('\n       ') ?? e}`); }
    }
    RailStationService.replaceAll([]);
    PredictionCache.reset();
    console.log(`${tests.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}
main();
