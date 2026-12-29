/**
 * The iPhone widget nudge (widgetNudgeService.ts, flag `widget.nudge`).
 *
 *     npx ts-node src/tests/widgetNudge.test.ts     (also part of `npm test`)
 *
 * The brakes are the point: one push a phone per gap, one lookup a station per
 * gap, nothing in the quiet hours, nothing with the flag off. No network, no
 * Firestore: the sender is replaced and the flag comes from the env override.
 */
import assert from 'assert';
import { flagEnv } from '../services/featureFlagService';
import { WidgetNudgeService, WIDGET_NUDGE_FLAG, nudgeConfig, parseQuiet, inQuiet, londonMinutes } from '../services/widgetNudgeService';
import { DevicePushService, type DevicePushOutcome } from '../services/devicePushService';
import { ApnsService } from '../services/apnsService';
import { UserDeviceService } from '../services/userDeviceService';
import { UserWatchIndex } from '../services/userWatchIndex';

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

const ON = { [flagEnv(WIDGET_NUDGE_FLAG)]: 'true' } as NodeJS.ProcessEnv;
const OFF = {} as NodeJS.ProcessEnv;
/** 2026-12-23 08:15 in London (GMT in December). */
const MORNING = Date.parse('2026-12-23T08:15:00Z');
/** 02:30 in London. */
const NIGHT = Date.parse('2026-12-23T02:30:00Z');

/** A fake audience: each station is watched by these devices. */
const WATCHERS: Record<string, string[]> = {
    '940GZZLUOXC': ['phoneA', 'phoneB'],
    '9100STPADOM': ['phoneA'],
    '490008805N': ['phoneC'],
};

let calls: Array<{ stations: string[]; sentTo: string[] }> = [];
function install() {
    calls = [];
    WidgetNudgeService.reset();
    WidgetNudgeService.sender = async (stations, minGapMs, lastAt, now) => {
        const devices = [...new Set(stations.flatMap(s => WATCHERS[s] ?? []))]
            .filter(d => now - (lastAt.get(d) ?? 0) >= minGapMs);
        for (const d of devices) lastAt.set(d, now);
        calls.push({ stations: [...stations].sort(), sentTo: devices.sort() });
        const outcome: DevicePushOutcome = {
            kind: 'widget.refresh', devicesTargeted: devices.length, widgetPushes: devices.length,
            backgroundPushes: 0, delivered: devices.length, failed: 0, pruned: 0, failures: {},
        };
        return outcome;
    };
}

test('off by default: nothing is gathered or sent', async () => {
    install();
    WidgetNudgeService.note('Station_940GZZLUOXC', OFF);
    assert.strictEqual(await WidgetNudgeService.flush(MORNING, OFF), null);
    assert.strictEqual(calls.length, 0);
});

test('a burst of station updates is one lookup, and a phone watching several gets one push', async () => {
    install();
    for (const k of ['Station_940GZZLUOXC', 'Station_9100STPADOM', '490008805N', 'Station_940GZZLUOXC']) WidgetNudgeService.note(k, ON);
    await WidgetNudgeService.flush(MORNING, ON);
    assert.deepStrictEqual(calls, [{ stations: ['490008805N', '9100STPADOM', '940GZZLUOXC'], sentTo: ['phoneA', 'phoneB', 'phoneC'] }]);
});

test('a station is looked up at most once per 5 minutes', async () => {
    install();
    WidgetNudgeService.note('940GZZLUOXC', ON);
    await WidgetNudgeService.flush(MORNING, ON);
    WidgetNudgeService.note('940GZZLUOXC', ON);
    assert.strictEqual(await WidgetNudgeService.flush(MORNING + 4 * 60_000, ON), null, 'four minutes on: not again');
    WidgetNudgeService.note('940GZZLUOXC', ON);
    await WidgetNudgeService.flush(MORNING + 5 * 60_000, ON);
    assert.strictEqual(calls.length, 2, 'five minutes on: looked up again');
});

test('a phone is nudged at most once per 10 minutes, however many of its stations change', async () => {
    install();
    WidgetNudgeService.note('940GZZLUOXC', ON);
    await WidgetNudgeService.flush(MORNING, ON);
    WidgetNudgeService.note('9100STPADOM', ON);
    await WidgetNudgeService.flush(MORNING + 6 * 60_000, ON);
    assert.deepStrictEqual(calls[1].sentTo, [], 'phoneA was nudged six minutes ago');
    WidgetNudgeService.note('940GZZLUOXC', ON);
    await WidgetNudgeService.flush(MORNING + 10 * 60_000, ON);
    assert.deepStrictEqual(calls[2].sentTo, ['phoneA', 'phoneB']);
});

test('nothing in the quiet hours, and the stations are not used up by it', async () => {
    install();
    WidgetNudgeService.note('940GZZLUOXC', ON);
    assert.strictEqual(await WidgetNudgeService.flush(NIGHT, ON), null);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(WidgetNudgeService.stats().quiet, 1);
    WidgetNudgeService.note('940GZZLUOXC', ON);
    await WidgetNudgeService.flush(MORNING, ON);
    assert.strictEqual(calls.length, 1);
});

test('the brakes come from the environment, clamped', () => {
    const d = nudgeConfig({});
    assert.deepStrictEqual([d.deviceMinMs, d.stationMinMs, d.quietStartMin, d.quietEndMin], [600_000, 300_000, 60, 300]);
    const c = nudgeConfig({ WIDGET_NUDGE_DEVICE_MIN: '1', WIDGET_NUDGE_STATION_MIN: '999', WIDGET_NUDGE_QUIET: '23:30-04:45' });
    assert.deepStrictEqual([c.deviceMinMs, c.stationMinMs, c.quietStartMin, c.quietEndMin], [300_000, 3_600_000, 1410, 285]);
    assert.deepStrictEqual(nudgeConfig({ WIDGET_NUDGE_DEVICE_MIN: 'soon', WIDGET_NUDGE_QUIET: 'nonsense' }).deviceMinMs, 600_000);
    const none = nudgeConfig({ WIDGET_NUDGE_QUIET: 'none' });
    assert.strictEqual(inQuiet(150, none.quietStartMin, none.quietEndMin), false);
});

test('quiet hours wrap midnight, and are London time', () => {
    assert.deepStrictEqual(parseQuiet('01:00-05:00'), { start: 60, end: 300 });
    assert.strictEqual(parseQuiet('25:00-05:00'), null);
    assert.strictEqual(inQuiet(23 * 60 + 45, 23 * 60 + 30, 4 * 60 + 45), true);
    assert.strictEqual(inQuiet(5 * 60, 23 * 60 + 30, 4 * 60 + 45), false);
    assert.strictEqual(inQuiet(299, 60, 300), true);
    assert.strictEqual(inQuiet(300, 60, 300), false);
    assert.strictEqual(londonMinutes(Date.parse('2026-07-01T00:30:00Z')), 90, 'BST: 01:30 in London');
    assert.strictEqual(londonMinutes(MORNING), 495);
});

test('device lists are read once an hour, and six hours for an account with no iPhone widget', async () => {
    const svc = DevicePushService as any;
    const saved = {
        uids: UserWatchIndex.uidsForStations, devices: UserDeviceService.devices,
        configured: ApnsService.isConfigured, sendMany: ApnsService.sendMany,
    };
    const ROWS: Record<string, any[]> = {
        iphone: [{ deviceId: 'd1', widgetToken: 'w1', environment: 'sandbox' }],
        android: [{ deviceId: 'd2', fcmToken: 'f2' }],
    };
    const sent: string[] = [];
    (UserWatchIndex as any).uidsForStations = async () => ['iphone', 'android'];
    (UserDeviceService as any).devices = (uid: string) => ({
        get: async () => ({ docs: (ROWS[uid] ?? []).map(r => ({ data: () => r })) }),
    });
    (ApnsService as any).isConfigured = () => true;
    const bodies: string[] = [];
    (ApnsService as any).sendMany = async (targets: Array<{ token: string }>, opts: { payload: unknown }) => {
        sent.push(...targets.map(t => t.token));
        bodies.push(JSON.stringify(opts.payload));
        return targets.map(t => ({ ok: true, token: t.token }));
    };
    try {
        svc.nudgeRows.clear();
        const before = DevicePushService.nudgeAccountReads;
        const reads = () => DevicePushService.nudgeAccountReads - before;
        const lastAt = new Map<string, number>();
        const min = 60_000;
        await DevicePushService.nudgeWidgets(['9100STPADOM'], 10 * min, lastAt, MORNING);
        assert.strictEqual(reads(), 2, 'both accounts read the first time');
        assert.deepStrictEqual(sent, ['w1'], 'only the iPhone widget is nudged');
        await DevicePushService.nudgeWidgets(['9100STPADOM'], 10 * min, lastAt, MORNING + 30 * min);
        assert.strictEqual(reads(), 2, 'half an hour on: both from memory');
        assert.deepStrictEqual(sent, ['w1', 'w1'], 'and the widget still nudged from memory');
        await DevicePushService.nudgeWidgets(['9100STPADOM'], 10 * min, lastAt, MORNING + 61 * min);
        assert.strictEqual(reads(), 3, 'an hour on: the iPhone account is read again, the Android one is not');
        await DevicePushService.nudgeWidgets(['9100STPADOM'], 10 * min, lastAt, MORNING + 6 * 60 * min + 1);
        assert.strictEqual(reads(), 5, 'six hours on: both again');
        // No station ids in the body: a flush holds hundreds (past APNs' 4 KB),
        // and a phone must not learn what other accounts watch.
        assert.ok(bodies.length > 0);
        for (const b of bodies) {
            assert.ok(!b.includes('9100STPADOM') && !b.includes('"stations"'), b);
            assert.ok(b.length < 300, `a small body: ${b.length} bytes`);
        }
    } finally {
        (UserWatchIndex as any).uidsForStations = saved.uids;
        (UserDeviceService as any).devices = saved.devices;
        (ApnsService as any).isConfigured = saved.configured;
        (ApnsService as any).sendMany = saved.sendMany;
        svc.nudgeRows.clear();
    }
});

test('a dead widget token drops only the accounts that held it, not every account remembered (PR #208 review)', () => {
    const svc = DevicePushService as any;
    svc.nudgeRows.clear();
    const now = Date.now();
    svc.nudgeRows.set('u1', { at: now, rows: [{ uid: 'u1', widgetToken: 'dead' }] });
    svc.nudgeRows.set('u2', { at: now, rows: [{ uid: 'u2', widgetToken: 'alive' }] });
    svc.nudgeRows.set('u3', { at: now, rows: [] });
    DevicePushService.forgetTokens(['dead']);
    assert.deepStrictEqual([...svc.nudgeRows.keys()].sort(), ['u2', 'u3']);
    svc.nudgeRows.clear();
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log(`  ✓ ${t.name}`); }
        catch (err) { failed++; console.error(`  ✗ ${t.name}\n    ${(err as Error).message}`); }
    }
    WidgetNudgeService.reset();
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
