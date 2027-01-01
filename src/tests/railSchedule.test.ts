/**
 * Network Rail's full timetable (railSchedule.ts) and the two scripts that
 * turn it into station data (buildRailTimetable.ts) and write only what
 * changed (applyRailTimetable.ts). Pure: a small extract, no Firestore.
 */
import assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { readSchedule, windowFrom, pickPlan, runsOn, stationOf, assocsInForce, Plan } from '../services/nationalRail/railSchedule';
import { timetableComplete, MAX_UNTIL_DAYS } from '../services/nationalRail/railStationReach';
import { CRS_ALIAS, MAX_UNTIL_AFTER_EXTRACT_DAYS } from '../services/nationalRail/railSchedule';
import { recordsOf, refusal as buildRefusal, DATA_KIND, RailTimetableData, stationCheck, notRailIds, linesOf } from '../scripts/buildRailTimetable';
import { planFor, shapeOf, refusal as applyRefusal, batchesOf, BATCH_FIELDS } from '../scripts/applyRailTimetable';

let passed = 0, failed = 0;
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
    pending.push((async () => {
        try { await fn(); passed++; console.log(`  ok  ${name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${name}\n${e?.stack ?? e}`); }
    })());
}

const DAY = 86_400_000;
/** Our stations by id or code: A..H, Edinburgh (two locations), Paddington under its own code. */
const OURS: Record<string, string> = {
    '9100AAA': 'A', '9100BBB': 'B', '9100CCC': 'C', '9100DDD': 'D', '9100EEE': 'E', '9100FFF': 'F',
    '9100EDB1': 'EDB', '9100EDB2': 'EDB', PAD: 'PAD', WOP: 'WOP',
};
const find = (k: string) => OURS[k];

const loc = (tiploc: string, o: { dep?: string; arr?: string } = {}) => ({
    location_type: 'LI', tiploc_code: tiploc, public_departure: o.dep ?? null, public_arrival: o.arr ?? null,
});
function schedule(uid: string, o: { stp?: string; start?: string; end?: string; days?: string; toc?: string | null; status?: string; cat?: string; calls: any[] }) {
    return JSON.stringify({ JsonScheduleV1: {
        CIF_stp_indicator: o.stp ?? 'P', CIF_train_uid: uid, atoc_code: o.toc === undefined ? 'GW' : o.toc,
        schedule_days_runs: o.days ?? '1111111', schedule_start_date: o.start ?? '2026-12-13', schedule_end_date: o.end ?? '2027-05-15',
        train_status: o.status ?? 'P', schedule_segment: { CIF_train_category: o.cat ?? 'XX', schedule_location: o.calls },
    } });
}
const tiploc = (code: string, crs: string | null) => JSON.stringify({ TiplocV1: { tiploc_code: code, crs_code: crs } });
/** 2026-12-22 00:31 UTC, a full extract, like the real one. */
const HEADER = JSON.stringify({ JsonTimetableV1: { timestamp: 1797899470, Metadata: { type: 'full' } } });

/** A small extract: one train dividing where no one boards, buses, charters and freight left out. */
function extract(): string[] {
    return [
        HEADER,
        tiploc('AAA', 'AAA'), tiploc('BBB', 'BBB'), tiploc('PADX', 'PDX'), tiploc('WORCPHL', null), tiploc('NOTOURS', 'ZZZ'),
        // T2 divides from T1 at EDB2, where neither takes passengers.
        JSON.stringify({ JsonAssociationV1: { main_train_uid: 'T1', assoc_train_uid: 'T2', assoc_start_date: '2026-12-13T00:00:00Z', assoc_end_date: '2027-05-15T00:00:00Z', assoc_days: '1111111', category: 'VV', date_indicator: 'S', location: 'EDB2', CIF_stp_indicator: 'P' } }),
        // A cancelled divide, and one of another kind: not read.
        JSON.stringify({ JsonAssociationV1: { main_train_uid: 'T1', assoc_train_uid: 'T3', assoc_start_date: '2026-12-13T00:00:00Z', assoc_end_date: '2027-05-15T00:00:00Z', assoc_days: '1111111', category: 'VV', date_indicator: 'S', location: 'EDB2', CIF_stp_indicator: 'C' } }),
        schedule('T1', { calls: [loc('AAA', { dep: '2100' }), loc('BBB', { dep: '2130', arr: '2129' }), loc('EDB2'), loc('CCC', { arr: '0600' })] }),
        schedule('T2', { toc: 'CS', calls: [loc('EDB2'), loc('DDD', { dep: '0700', arr: '0659' }), loc('EEE', { arr: '0800' })] }),
        // Paddington's Elizabeth line platform code (PADX), and Worcestershire Parkway's high level.
        // A made-up Heathrow Express train there: an Elizabeth line one adds no destination since 2027-01-01 (railTimetable.ts).
        schedule('T4', { toc: 'HX', calls: [loc('PADX', { dep: '1000' }), loc('FFF', { arr: '1030' })] }),
        schedule('T5', { toc: 'XC', calls: [loc('WORCPHL', { dep: '1100' }), loc('FFF', { arr: '1130' }), loc('NOTOURS', { arr: '1140' })] }),
        // Not what usually runs: a charter, a bus, freight, and a bus standing in for T6 on Sundays.
        schedule('X1', { toc: 'ZZ', calls: [loc('AAA', { dep: '1200' }), loc('FFF', { arr: '1300' })] }),
        schedule('X2', { cat: 'BR', calls: [loc('AAA', { dep: '1200' }), loc('DDD', { arr: '1300' })] }),
        schedule('X3', { status: 'F', calls: [loc('AAA', { dep: '1200' }), loc('EEE', { arr: '1300' })] }),
        schedule('T6', { toc: 'SW', calls: [loc('BBB', { dep: '1400' }), loc('FFF', { arr: '1500' })] }),
        schedule('T6', { stp: 'O', cat: 'BR', days: '0000001', start: '2027-01-03', end: '2027-01-31', toc: 'SW', calls: [loc('BBB', { dep: '1400' }), loc('DDD', { arr: '1500' })] }),
        // Cancelled on Saturdays for engineering work: still what usually runs.
        schedule('T6', { stp: 'C', days: '0000010', start: '2027-01-03', end: '2027-01-31', calls: [] }),
        JSON.stringify({ EOF: true }),
    ];
}

test('window: four ordinary weeks from the first Monday, holidays left out', () => {
    const w = windowFrom('2026-12-22');
    assert.strictEqual(w.length, 28);
    assert.strictEqual(w[0], '2027-01-03', 'Monday 28 December to Saturday 2 January are holidays');
    assert.strictEqual(w[27], '2027-01-30');
    const ordinary = windowFrom('2027-03-03');
    assert.strictEqual(ordinary[0], '2027-03-08');
    assert.ok(!ordinary.includes('2027-03-29') && ordinary.length === 28, 'Easter Monday left out, the window carries on');
});

test('plan in force: a short-term train plan wins, cancellations and buses do not hide the permanent one', () => {
    const calls = [{ id: 'A', tpl: 'AAA', board: true, alight: false }];
    const p: Plan = { stp: 'P', start: '2027-01-01', end: '2027-05-15', days: '1111100', toc: 'GW', calls };
    const o: Plan = { stp: 'O', start: '2027-01-11', end: '2027-01-11', days: '1000000', toc: 'GW', calls: [...calls] };
    const bus: Plan = { stp: 'O', start: '2027-01-12', end: '2027-01-12', days: '0100000', toc: 'GW', calls: null };
    const c: Plan = { stp: 'C', start: '2027-01-13', end: '2027-01-13', days: '0010000', toc: 'GW', calls: null };
    assert.strictEqual(pickPlan([p, o, bus, c], '2027-01-11'), o, 'Monday 11th: the change');
    assert.strictEqual(pickPlan([p, o, bus, c], '2027-01-12'), p, 'a bus instead is engineering work');
    assert.strictEqual(pickPlan([p, o, bus, c], '2027-01-13'), p, 'so is a cancellation');
    assert.strictEqual(pickPlan([p], '2027-01-16'), undefined, 'not on Saturdays');
    assert.ok(runsOn(p, '2027-01-15') && !runsOn(p, '2027-05-17'));
});

test('station codes: by location, then code, then a platform filed under its own code', () => {
    assert.strictEqual(stationOf(find, 'AAA', 'AAA'), 'A');
    assert.strictEqual(stationOf(find, 'PADX', 'PDX'), 'PAD');
    assert.strictEqual(stationOf(find, 'WORCPHL', undefined), 'WOP');
    assert.strictEqual(stationOf(find, 'NOTOURS', 'ZZZ'), undefined);
});

test('reads the extract: companies, direct destinations across a divide, trains a day', async () => {
    const s = await readSchedule(extract(), find);
    assert.strictEqual(s.type, 'full');
    assert.strictEqual(s.window[0], '2027-01-03');
    const r = s.read;
    assert.strictEqual(r.days.length, 28);
    assert.deepStrictEqual([...r.operators.get('A')!].sort(), ['GW'], 'not the charter, the bus or freight');
    assert.ok(!r.operators.has('EDB'), 'Edinburgh is only where it divides: no one boards there');
    assert.deepStrictEqual([...r.operators.get('D')!], ['CS']);
    // A and B to C on T1; on through the divide to D and E on T2.
    assert.deepStrictEqual([...r.reach.get('A')!.keys()].sort(), ['B', 'C', 'D', 'E']);
    assert.ok(!r.reach.get('B')!.has('A'), 'no train goes back');
    assert.strictEqual(r.associations.used, 28, 'once a day, the cancelled one left out');
    assert.strictEqual(r.reach.get('PAD')!.get('F'), 1, 'one a day');
    assert.strictEqual(r.reach.get('WOP')!.get('F'), 1);
    // T6: B to F every day, the Sunday bus and the Saturday cancellation ignored.
    assert.strictEqual(r.reach.get('B')!.get('F'), 1);
    assert.strictEqual(r.reach.get('B')!.get('D'), 1, 'D only through the divide: the Sunday bus to D is not a train');
    assert.deepStrictEqual(s.unmatched, [['NOTOURS', 1]]);
    assert.strictEqual(new Date(s.until).toISOString().slice(0, 10), '2027-05-15', 'the date the permanent plans end');
});

test('records: every station gets destinations and the trust date, only stations with trains get companies', async () => {
    const s = await readSchedule(extract(), find);
    const rec = recordsOf(s, ['A', 'B', 'C', 'Q']);
    assert.deepStrictEqual(Object.keys(rec.railStationReach), ['A', 'B', 'C', 'Q']);
    assert.deepStrictEqual(rec.railStationReach.Q, { to: {}, n: {}, tt: { until: s.until } }, 'no trains: says so');
    assert.ok(!rec.railStationOperators.Q);
    assert.deepStrictEqual(Object.keys(rec.railStationOperators.A.ops), ['GW']);
    assert.strictEqual(rec.railStationReach.A.n.D, 1);
});

test('build refuses an extract that is not a full one, or too small', async () => {
    const s = await readSchedule(extract(), find);
    assert.match(buildRefusal({ ...s, type: 'update' }, 10)!, /not 'full'/);
    assert.match(buildRefusal(s, 10)!, /trains/, 'a handful of trains is not Great Britain');
});

const data = (over: Partial<RailTimetableData> = {}): RailTimetableData => ({
    kind: DATA_KIND, v: 1, madeAt: 1000, builtAt: 1000, window: ['2027-01-03'], until: Date.now() + 30 * DAY, file: 'x', counts: {},
    railStationOperators: { A: { ops: { GW: 5 } }, B: { ops: { SW: 5 } } },
    railStationReach: { A: { to: { B: 5 }, n: { B: 3 }, tt: { until: 9 } }, B: { to: {}, n: {}, tt: { until: 9 } } },
    ...over,
});

test('apply: only what changed, times left out; learning\'s extra fields replaced; the rest removed', () => {
    const d = data();
    const there = {
        // Same companies, read at another time: the same.
        A: { ops: { GW: 1 }, updatedAt: 1, lastUpdatedTime: 1 },
        // A company more: changed.
        B: { ops: { SW: 1, XC: 1 } },
        // Not in the timetable: removed; one already removed: left.
        C: { ops: { GW: 1 } }, D: { deleted: true },
    };
    const p = planFor('railStationOperators', d.railStationOperators, there, false);
    assert.deepStrictEqual(p, { write: ['B'], same: 1, remove: ['C'] });
    assert.deepStrictEqual(planFor('railStationOperators', d.railStationOperators, there, true).remove, [], '--keep-others');
    const reachThere = {
        A: { to: { B: 77 }, n: { B: 3 }, tt: { until: 9 } },
        // Learning's record: slots and day counts too, so replaced whole.
        B: { to: {}, n: {}, slots: { '1-08': 5 }, tt: { until: 9 } },
    };
    assert.deepStrictEqual(planFor('railStationReach', d.railStationReach, reachThere, false), { write: ['B'], same: 1, remove: [] });
    assert.notStrictEqual(shapeOf('railStationReach', { to: { B: 1 }, n: { B: 2 } }), shapeOf('railStationReach', { to: { B: 1 }, n: { B: 3 } }), 'trains a day count');
    assert.strictEqual(shapeOf('railStationOperators', { deleted: true }), shapeOf('railStationOperators', undefined));
});

test('apply: batches kept small enough for Firestore to finish (big stations hold hundreds of fields)', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `S${i}`);
    const small = batchesOf(ids, () => 5);
    assert.deepStrictEqual(small.map(b => b.length), [400, 400, 200], 'at most 400 records');
    const big = batchesOf(ids.slice(0, 30), () => 700);
    assert.ok(big.every(b => b.length * 700 <= BATCH_FIELDS), 'about 8,000 fields each');
    assert.strictEqual(big.flat().length, 30, 'every record once');
    assert.deepStrictEqual(batchesOf(['huge', 'x'], id => (id === 'huge' ? 50_000 : 1)), [['huge'], ['x']], 'one over the limit goes alone');
});

test('apply refuses old data, another file, or another station list', () => {
    const now = Date.now();
    assert.strictEqual(applyRefusal(data(), ['A', 'B'], now), null);
    assert.match(applyRefusal(data({ until: now - DAY }), ['A', 'B'], now)!, /newer/);
    assert.match(applyRefusal({ ...data(), kind: 'other' } as any, ['A', 'B'], now)!, /not a file/);
    assert.match(applyRefusal(data(), ['X', 'Y'], now)!, /not the server's/);
    assert.match(applyRefusal(data(), [], now)!, /no rail stations/);
});

test('trust: a full timetable stands until its own date, and not past it', () => {
    const now = Date.parse('2027-01-10T12:00:00Z');
    assert.strictEqual(timetableComplete({ until: now + 100 * DAY }, now), true, 'stands until the change');
    assert.strictEqual(timetableComplete({ weekday: now - 100 * DAY, until: now + 100 * DAY }, now), true, 'old fields beside it change nothing');
    assert.strictEqual(timetableComplete({ until: now - DAY }, now), false, 'past the change: back to hinting');
    assert.strictEqual(timetableComplete({ until: now + 400 * DAY }, now), false, 'no timetable runs that long');
    assert.strictEqual(timetableComplete({ weekday: now, saturday: now, sunday: now }, now), false, 'a learned or Darwin-era record without a date: hinting only');
    assert.strictEqual(timetableComplete({ until: 'soon' }, now), false);
    assert.strictEqual(timetableComplete(undefined, now), false);
});

test('a May load is trusted until December: about 210 days fit under the caps (2026-12-31)', () => {
    const now = Date.parse('2027-05-17T12:00:00Z');
    assert.ok(MAX_UNTIL_AFTER_EXTRACT_DAYS >= 215 && MAX_UNTIL_AFTER_EXTRACT_DAYS < MAX_UNTIL_DAYS, 'end date inside the trust');
    assert.strictEqual(timetableComplete({ until: Date.parse('2027-12-11T12:00:00Z') }, now), true, 'May to December');
    assert.strictEqual(timetableComplete({ until: now + (MAX_UNTIL_DAYS + 1) * DAY }, now), false);
});

test("Aberdare's second platform is Aberdare, not a new station", () => {
    assert.strictEqual(CRS_ALIAS.XCB, 'ABA');
    assert.strictEqual(stationOf(k => (k === 'ABA' ? '9100ABDARE' : undefined), 'ABDARAR', 'XCB'), '9100ABDARE');
});

test('station check: new codes a person must look at, known non-rail stops left out, stations with no trains listed', () => {
    const s: any = {
        unmatched: [['METROX', 600], ['NEWSTN', 40]],
        unmatchedInfo: new Map([['METROX', { crs: 'MXX', name: 'METRO X' }], ['NEWSTN', { crs: 'NWS', name: 'NEW STATION' }]]),
        read: { operators: new Map([['9100AAA', new Set(['GW'])]]) },
    };
    const ours = [{ id: '9100AAA', crs: 'AAA', shortName: 'Aa' }, { id: '9100BBB', crs: 'BBB', shortName: 'Bb' }];
    const check = stationCheck(s, ours, new Set(['9100METROX']));
    assert.deepStrictEqual(check.newCodes, [{ tiploc: 'NEWSTN', crs: 'NWS', name: 'NEW STATION', calls: 40 }]);
    assert.deepStrictEqual(check.noTrains, [{ id: '9100BBB', crs: 'BBB', name: 'Bb' }]);
});

test("the not-National-Rail list holds the timetable's Metro, tram, Underground and Eurostar stops, and a missing list fails loudly", () => {
    const ids = notRailIds();
    for (const id of ['9100SGOS', '9100SHEFCAT', '9100TRNHMGN', '9100PARISND', '9100GTHLAND', '9100AIRP']) assert.ok(ids.has(id), id);
    assert.ok(!ids.has('9100ABDARAR'), "Aberdare's platform is ours, not listed");
    assert.throws(() => notRailIds('/nonexistent/notNationalRail.json'));
});

test('divides and joins: a short-term one replaces the permanent one that day, each place once (PR #214 review)', () => {
    const a = (stp: string, tiploc: string, o: { start?: string; end?: string; days?: string } = {}) =>
        ({ stp, tiploc, category: 'VV', nextDay: false, start: o.start ?? '2027-01-01', end: o.end ?? '2027-05-15', days: o.days ?? '1111111' });
    const p = a('P', 'EDB2'), dup = a('P', 'EDB2'), o = a('O', 'EDB1', { start: '2027-01-10', end: '2027-01-16' });
    assert.deepStrictEqual(assocsInForce([p, dup, o], '2027-01-05'), [p], 'the permanent one, once');
    assert.deepStrictEqual(assocsInForce([p, dup, o], '2027-01-12'), [o], 'that week it divides at EDB1 instead');
    assert.deepStrictEqual(assocsInForce([a('N', 'EDB2')], '2027-01-12').length, 1, 'a short-term one with no permanent one');
    assert.deepStrictEqual(assocsInForce([p], '2027-06-01'), [], 'not in force');
});

test('reading: an overlay copying a divide is not counted twice', async () => {
    const lines = extract();
    const overlay = JSON.stringify({ JsonAssociationV1: { main_train_uid: 'T1', assoc_train_uid: 'T2', assoc_start_date: '2026-12-13T00:00:00Z', assoc_end_date: '2027-05-15T00:00:00Z', assoc_days: '1111111', category: 'VV', date_indicator: 'S', location: 'EDB2', CIF_stp_indicator: 'O' } });
    lines.splice(2, 0, overlay);
    const s = await readSchedule(lines, find);
    assert.strictEqual(s.read.associations.seen, 28, 'once a day, as before the overlay');
    assert.strictEqual(s.read.associations.used, 28);
});

test('until: an extract made shortly before a change ends at the change, never weeks past it (PR #214 review)', async () => {
    const lines = [HEADER, tiploc('AAA', 'AAA'), schedule('T1', { end: '2027-01-10', calls: [loc('AAA', { dep: '1000' }), loc('BBB', { arr: '1100' })] }), JSON.stringify({ EOF: true })];
    const s = await readSchedule(lines, find, { window: ['2027-01-04', '2027-01-05'] });
    assert.strictEqual(new Date(s.until).toISOString(), '2027-01-10T12:00:00.000Z', 'the change itself (the old rule held it to 35 days after the extract)');
});

test("the build reads gzipped lines, and a cut-short file is an error the build catches (PR #214 review)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'railtt-'));
    try {
        const whole = path.join(dir, 'whole.json.gz');
        fs.writeFileSync(whole, zlib.gzipSync('one\r\ntwo\nthree'));
        const got: string[] = [];
        for await (const l of linesOf(whole)) got.push(l);
        assert.deepStrictEqual(got, ['one', 'two', 'three']);
        const cut = path.join(dir, 'cut.json.gz');
        const gz = zlib.gzipSync('x'.repeat(100_000) + '\n' + 'y'.repeat(100_000));
        fs.writeFileSync(cut, gz.subarray(0, Math.floor(gz.length / 2)));
        await assert.rejects(async () => { for await (const _ of linesOf(cut)) { /* read */ } }, /unexpected end|incorrect header|Z_BUF_ERROR|end of file/i);
        await assert.rejects(async () => { for await (const _ of linesOf(path.join(dir, 'missing.json.gz'))) { /* read */ } }, /ENOENT/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('build refuses an extract with no date in its header (PR #214 review)', async () => {
    const s = await readSchedule(extract(), find);
    assert.match(buildRefusal({ ...s, madeAt: 0 }, 10)!, /no date/);
});

test("apply: a field beside `until` in `tt` is a change too, as the record's comment says (PR #214 review)", () => {
    assert.notStrictEqual(shapeOf('railStationReach', { to: {}, n: {}, tt: { until: 9, weekday: 3 } }), shapeOf('railStationReach', { to: {}, n: {}, tt: { until: 9 } }));
    assert.strictEqual(shapeOf('railStationReach', { to: {}, n: {}, tt: { until: 9 }, lastUpdatedTime: 1 }), shapeOf('railStationReach', { to: {}, n: {}, tt: { until: 9 }, lastUpdatedTime: 2 }), 'times still left out');
});

Promise.all(pending).then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
});
