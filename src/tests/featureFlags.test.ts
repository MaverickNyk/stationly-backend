/**
 * Feature flags: everyone's values, and the accounts an app flag is on for
 * before everyone (owner, 2026-12-25). Pure: no Firestore, no Firebase Auth.
 */
import assert from 'assert';
import { FeatureFlagService, FlagEditError, MAX_FLAG_USERS } from '../services/featureFlagService';
import { optionalUid, resetOptionalUid } from '../middleware/optionalUser';
import { flagsFor, railModeAllowed } from '../services/nationalRailGate';

let passed = 0, failed = 0;
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
    pending.push((async () => {
        try { await fn(); passed++; console.log(`  ok  ${name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${name}\n${e?.stack ?? e}`); }
    })());
}

const ME = 'Uabc123DEF456ghi789JKL012mno3';
const OTHER = 'Zzz999yyy888xxx777www666vvv5';
const ENV = {} as NodeJS.ProcessEnv;

function reset(values: unknown = {}, users: unknown = {}, percent: unknown = {}) {
    FeatureFlagService.adoptLive(values);
    FeatureFlagService.adoptUsers(users);
    FeatureFlagService.adoptPercent(percent);
}

/** Made-up account ids, for counting shares. */
const accounts = (n: number) => Array.from({ length: n }, (_, i) => `acct${i}x${((i * 2654435761) >>> 0).toString(36)}`);

test('a listed account gets an app flag; everyone else does not', () => {
    reset({}, { 'dream.designer': [ME] });
    assert.strictEqual(FeatureFlagService.isOn('dream.designer', 'android', ENV, ME), true);
    assert.strictEqual(FeatureFlagService.isOn('dream.designer', 'ios', ENV, ME), true, 'every app target');
    assert.strictEqual(FeatureFlagService.isOn('dream.designer', 'android', ENV, OTHER), false);
    assert.strictEqual(FeatureFlagService.isOn('dream.designer', 'android', ENV), false, 'nobody signed in');
});

test('a list never turns on a server target', () => {
    reset({}, { 'nationalRail.enabled': [ME] });
    assert.strictEqual(FeatureFlagService.isOn('nationalRail.enabled', 'server', ENV, ME), false);
    assert.strictEqual(FeatureFlagService.isOn('nationalRail.enabled', 'android', ENV, ME), true);
});

test('home-config: on for them, marked as theirs; a server-and-app flag waits for the server', () => {
    reset({}, { 'nationalRail.enabled': [ME], 'dream.designer': [ME] });
    let k = FeatureFlagService.homeConfigKeys('android', ENV, ME);
    assert.strictEqual(k['flag.dream.designer'], 'true');
    assert.strictEqual(k['flag.nationalRail.enabled'], 'false', 'server target off: listing cannot help');
    assert.strictEqual(k['flag._for'], ME);
    assert.strictEqual(k['flag._user'], 'dream.designer');
    reset({ 'nationalRail.enabled': { server: true } }, { 'nationalRail.enabled': [ME] });
    k = FeatureFlagService.homeConfigKeys('ios', ENV, ME);
    assert.strictEqual(k['flag.nationalRail.enabled'], 'true', 'server on, app on for them');
    assert.strictEqual(k['flag._user'], 'nationalRail.enabled');
    const anon = FeatureFlagService.homeConfigKeys('ios', ENV);
    assert.strictEqual(anon['flag.nationalRail.enabled'], 'false');
    assert.strictEqual(anon['flag._for'], undefined, 'no account, no marker');
    assert.strictEqual(anon['flag._off'], '', 'the server side is on');
});

test('home-config: a flag whose server side is off is named off, with or without an account', () => {
    // The kill switch: an app keeping its account's flags through an answer
    // for nobody must drop this one (FeatureFlags.kt).
    reset({ 'nationalRail.enabled': { server: false, android: true } }, { 'nationalRail.enabled': [ME] });
    const anon = FeatureFlagService.homeConfigKeys('android', ENV);
    assert.strictEqual(anon['flag.nationalRail.enabled'], 'false');
    assert.ok(anon['flag._off'].split(',').includes('nationalRail.enabled'));
    const mine = FeatureFlagService.homeConfigKeys('android', ENV, ME);
    assert.ok(mine['flag._off'].split(',').includes('nationalRail.enabled'));
    assert.ok(!mine['flag._off'].split(',').includes('dream.designer'), 'an app-only flag has no server side');
});

test('home-config: on for everyone is not marked as theirs', () => {
    reset({ 'dream.designer': { android: true } }, { 'dream.designer': [ME] });
    const k = FeatureFlagService.homeConfigKeys('android', ENV, ME);
    assert.strictEqual(k['flag.dream.designer'], 'true');
    assert.strictEqual(k['flag._user'], '', 'everyone has it');
});

test('the rail tile follows the caller\'s account', () => {
    reset({ 'nationalRail.enabled': { server: true } }, { 'nationalRail.enabled': [ME], 'nationalRail.mode': [ME] });
    const header = 'android;2.0.1;1';
    const min = { ios: '1.2', android: '2.0' };
    assert.strictEqual(railModeAllowed(header, flagsFor(ME), min), true);
    assert.strictEqual(railModeAllowed(header, flagsFor(OTHER), min), false);
    assert.strictEqual(railModeAllowed(header, flagsFor(undefined), min), false);
    assert.strictEqual(railModeAllowed('android;1.9;1', flagsFor(ME), min), false, 'still needs a build that can show it');
});

test('stored lists: unknown flags, server-only flags, bad ids and repeats are dropped', () => {
    reset({}, {
        'nope.flag': [ME],
        'widget.nudge': [ME],
        'dream.designer': [ME, ME, 'has space', 42, ''],
        'stationStatus.show': 'not a list',
    });
    assert.deepStrictEqual(FeatureFlagService.describe(ENV).find(f => f.key === 'dream.designer')!.users, [ME]);
    assert.deepStrictEqual(FeatureFlagService.describe(ENV).find(f => f.key === 'widget.nudge')!.users, []);
    assert.strictEqual(FeatureFlagService.isOn('widget.nudge', 'server', ENV, ME), false);
});

test('edits: users need a known app flag and real account ids; set and users can go together', () => {
    assert.deepStrictEqual(FeatureFlagService.editErrors({ users: { 'dream.designer': { add: [ME] } }, by: 'x', reason: 'beta' }), []);
    assert.deepStrictEqual(FeatureFlagService.editErrors({ set: { 'dream.designer': true }, users: { 'dream.designer': { remove: [ME] } }, by: 'x', reason: 'all' }), []);
    assert.ok(FeatureFlagService.editErrors({ users: { 'widget.nudge': { add: [ME] } }, by: 'x', reason: 'r' })[0].includes('server flag'));
    assert.ok(FeatureFlagService.editErrors({ users: { 'dream.designer': { add: ['a b'] } }, by: 'x', reason: 'r' })[0].includes('not account ids'));
    assert.ok(FeatureFlagService.editErrors({ users: { 'dream.designer': {} }, by: 'x', reason: 'r' })[0].includes('add or remove'));
    assert.ok(FeatureFlagService.editErrors({ users: { 'dream.designer': { add: [ME] } }, by: 'x', reason: ' ' }).some(e => e.startsWith('reason')));
    assert.ok(FeatureFlagService.editErrors({ by: 'x', reason: 'r' })[0].includes('nothing to change'));
});

test('merging lists: add, remove, empty lists go, and a cap', () => {
    const stored = { 'dream.designer': [OTHER] };
    assert.deepStrictEqual(FeatureFlagService.mergedUsers(stored, { 'dream.designer': { add: [ME] } }), { 'dream.designer': [OTHER, ME] });
    assert.deepStrictEqual(FeatureFlagService.mergedUsers(stored, { 'dream.designer': { remove: [OTHER] } }), {});
    const many = Array.from({ length: MAX_FLAG_USERS + 1 }, (_, i) => `u${i}`);
    assert.throws(() => FeatureFlagService.mergedUsers({}, { 'dream.designer': { add: many } }), (e: any) => e instanceof FlagEditError && /at most/.test(e.message),
        'a FlagEditError, which the admin route answers with 400 (PR #208 review)');
    // Too many in one edit is refused before anything is read.
    const errs = FeatureFlagService.editErrors({ users: { 'dream.designer': { add: many.map((_, i) => `user${String(i).padStart(4, '0')}abcdefghij`) } }, reason: 'test' } as any);
    assert.ok(errs.some(e => /at most/.test(e)), errs.join('; '));
});

test('a share of accounts: none at 0, all at 100, about half at 50, never without an account', () => {
    const all = accounts(2000);
    reset({}, {}, { 'dream.designer': 50 });
    const half = all.filter(u => FeatureFlagService.isOn('dream.designer', 'android', ENV, u)).length;
    assert.ok(half > 850 && half < 1150, `about half: ${half}`);
    assert.strictEqual(FeatureFlagService.isOn('dream.designer', 'android', ENV), false, 'nobody signed in');
    reset({}, {}, { 'dream.designer': 100 });
    assert.ok(all.every(u => FeatureFlagService.isOn('dream.designer', 'ios', ENV, u)));
    reset();
    assert.ok(all.every(u => !FeatureFlagService.isOn('dream.designer', 'ios', ENV, u)));
});

test('a share: an account has one place for every flag, so rollouts nest and flags agree', () => {
    const all = accounts(500);
    reset({}, {}, { 'nationalRail.enabled': 10, 'nationalRail.mode': 10 });
    for (const u of all) {
        assert.strictEqual(
            FeatureFlagService.isOn('nationalRail.enabled', 'android', ENV, u),
            FeatureFlagService.isOn('nationalRail.mode', 'android', ENV, u),
            'the switch and its tile reach the same people',
        );
    }
    const at10 = all.filter(u => FeatureFlagService.isOn('nationalRail.mode', 'android', ENV, u));
    assert.ok(at10.length > 20 && at10.length < 80, `about a tenth: ${at10.length}`);
    reset({}, {}, { 'nationalRail.mode': 50 });
    assert.ok(at10.every(u => FeatureFlagService.isOn('nationalRail.mode', 'android', ENV, u)), 'whoever had it at 10% keeps it at 50%');
    assert.ok(all.every(u => FeatureFlagService.bucket(u) >= 0 && FeatureFlagService.bucket(u) < 100));
    assert.strictEqual(FeatureFlagService.bucket(ME), FeatureFlagService.bucket(ME), 'the same every time');
});

test('a share never turns on a server target, and waits for a server-and-app flag\'s server side', () => {
    reset({}, {}, { 'nationalRail.enabled': 100 });
    assert.strictEqual(FeatureFlagService.isOn('nationalRail.enabled', 'server', ENV, ME), false);
    assert.strictEqual(FeatureFlagService.isOn('nationalRail.enabled', 'android', ENV, ME), true);
    const off = FeatureFlagService.homeConfigKeys('android', ENV, ME);
    assert.strictEqual(off['flag.nationalRail.enabled'], 'false', 'its server side is off');
    assert.ok(off['flag._off'].split(',').includes('nationalRail.enabled'));
    reset({ 'nationalRail.enabled': { server: true } }, {}, { 'nationalRail.enabled': 100 });
    const on = FeatureFlagService.homeConfigKeys('android', ENV, ME);
    assert.strictEqual(on['flag.nationalRail.enabled'], 'true');
    assert.ok(on['flag._user'].split(',').includes('nationalRail.enabled'), 'marked as theirs, as a list is');
});

test('the rail tile follows a share as it follows a list', () => {
    reset({ 'nationalRail.enabled': { server: true } }, {}, { 'nationalRail.enabled': 100, 'nationalRail.mode': 100 });
    const min = { ios: '1.2', android: '2.0' };
    assert.strictEqual(railModeAllowed('android;2.0.1;1', flagsFor(ME), min), true);
    assert.strictEqual(railModeAllowed('android;2.0.1;1', flagsFor(undefined), min), false, 'no account');
    assert.strictEqual(railModeAllowed('android;1.9;1', flagsFor(ME), min), false, 'still needs a build that can show it');
});

test('stored shares: unknown flags, server-only flags and anything but 1 to 100 are dropped', () => {
    reset({}, {}, {
        'dream.designer': 25, 'widget.nudge': 50, 'nope.flag': 10, 'stationStatus.show': 12.5,
        'nationalRail.mode': 0, 'nationalRail.banner': 101, 'nationalRail.walkTime': '50',
    });
    const d = FeatureFlagService.describe(ENV);
    assert.strictEqual(d.find(f => f.key === 'dream.designer')!.percent, 25);
    for (const k of ['widget.nudge', 'stationStatus.show', 'nationalRail.mode', 'nationalRail.banner', 'nationalRail.walkTime']) {
        assert.strictEqual(d.find(f => f.key === k)!.percent, 0, k);
    }
    assert.strictEqual(d.find(f => f.key === 'widget.nudge')!.forSome, false);
    assert.strictEqual(d.find(f => f.key === 'dream.designer')!.forSome, true);
});

test('edits: a share needs a known app flag and a whole number 0 to 100; merging sets and takes away', () => {
    assert.deepStrictEqual(FeatureFlagService.editErrors({ percent: { 'nationalRail.mode': 10 }, by: 'x', reason: 'step one' }), []);
    assert.deepStrictEqual(FeatureFlagService.editErrors({ percent: { 'nationalRail.mode': null }, by: 'x', reason: 'back' }), []);
    assert.ok(FeatureFlagService.editErrors({ percent: { 'widget.nudge': 10 }, by: 'x', reason: 'r' })[0].includes('server flag'));
    assert.ok(FeatureFlagService.editErrors({ percent: { 'nope.flag': 10 }, by: 'x', reason: 'r' })[0].includes('unknown flag'));
    for (const bad of [101, -1, 12.5, '10'] as any[]) {
        assert.ok(FeatureFlagService.editErrors({ percent: { 'nationalRail.mode': bad }, by: 'x', reason: 'r' })[0].includes('whole number'), String(bad));
    }
    assert.ok(FeatureFlagService.editErrors({ percent: [] as any, by: 'x', reason: 'r' })[0].includes('object'));
    assert.deepStrictEqual(FeatureFlagService.mergedPercent({ 'nationalRail.mode': 10, junk: 'x' }, { 'nationalRail.mode': 50 }), { 'nationalRail.mode': 50 });
    assert.deepStrictEqual(FeatureFlagService.mergedPercent({ 'nationalRail.mode': 10 }, { 'nationalRail.mode': 0 }), {});
    assert.deepStrictEqual(FeatureFlagService.mergedPercent({ 'nationalRail.mode': 10 }, { 'nationalRail.banner': null }), { 'nationalRail.mode': 10 });
});

test('optionalUid: a good token is its account, remembered until it expires; anything else is nobody', async () => {
    resetOptionalUid();
    let calls = 0;
    const verify = async (t: string) => {
        calls++;
        if (t === 'good') return { uid: ME, exp: 2_000 };
        throw new Error('bad token');
    };
    const req = (h?: string) => ({ headers: h === undefined ? {} : { authorization: h } }) as any;
    assert.strictEqual(await optionalUid(req('Bearer good'), verify, 1_000_000), ME);
    assert.strictEqual(await optionalUid(req('Bearer good'), verify, 1_500_000), ME);
    assert.strictEqual(calls, 1, 'remembered');
    assert.strictEqual(await optionalUid(req('Bearer good'), verify, 2_000_001), ME, 'expired in memory: verified again');
    assert.strictEqual(calls, 2);
    assert.strictEqual(await optionalUid(req('Bearer forged'), verify), undefined);
    assert.strictEqual(await optionalUid(req(), verify), undefined);
    assert.strictEqual(await optionalUid(req('Basic abc'), verify), undefined);
    assert.strictEqual(await optionalUid(req('Bearer ' + 'x'.repeat(9_000)), verify), undefined);
    resetOptionalUid();
});

Promise.all(pending).then(() => {
    reset();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
});
