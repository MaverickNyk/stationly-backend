/**
 * Counting what usually runs at a station from journeys already read
 * (railTimetable.ts, buildRead): whole days, holidays, operators, destinations,
 * divides and joins. Pure: journeys built here, no file, no Firestore.
 * Reading Network Rail's timetable into journeys is railSchedule.test.ts.
 */
import assert from 'assert';
import { buildRead, dayType, Call, Journey, Link, TimetableRead } from '../services/nationalRail/railTimetable';
import { isTflRun, withoutTflRun, TFL_RUN_COMPANIES } from '../services/nationalRail/tflRunTrains';
import { isHolidayService } from '../utils/bankHolidays';

let passed = 0, failed = 0;
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
    pending.push((async () => {
        try { await fn(); passed++; console.log(`  ok  ${name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${name}\n${e?.stack ?? e}`); }
    })());
}

/** A call: [how] b to board, a to alight, ba both, '' neither (a stop kept only to find a divide or join). */
const at = (id: string, how: 'b' | 'a' | 'ba' | '', tpl = id + id + id): Call => ({ id, tpl, board: how.includes('b'), alight: how.includes('a') });

/** An ordinary Monday: no bank holiday, outside Christmas Eve to 2 January. */
const MONDAY = '2027-01-11';

/** A small day: two edges either side, a divide at H and a join at M. */
function sample(): TimetableRead {
    const journeys = new Map<string, Journey>([
        // G is a stop no one boards or leaves at.
        ['J1', { ssd: MONDAY, toc: 'GW', calls: [at('A', 'b'), at('C', 'ba'), at('D', 'a'), at('G', ''), at('E', 'a')] }],
        ['J4', { ssd: MONDAY, toc: 'SN', calls: [at('A', 'b'), at('X', 'ba'), at('F', 'a')] }],
        ['J5', { ssd: MONDAY, toc: 'GW', calls: [at('A', 'b'), at('C', 'ba'), at('H', 'ba'), at('I', 'a')] }],
        ['J6', { ssd: MONDAY, toc: 'GW', calls: [at('H', 'b'), at('K', 'a')] }],
        ['J7', { ssd: MONDAY, toc: 'LE', calls: [at('L', 'b'), at('M', 'a')] }],
        ['J8', { ssd: MONDAY, toc: 'LM', calls: [at('N', 'b'), at('M', 'ba'), at('P', 'a')] }],
        ['J9', { ssd: '2027-01-10', toc: 'GW', calls: [at('A', 'b'), at('Q', 'a')] }],
        ['J10', { ssd: '2027-01-12', toc: 'GW', calls: [at('A', 'b'), at('R', 'a')] }],
    ]);
    const links: Link[] = [
        { tiploc: 'HHH', category: 'VV', main: 'J5', assoc: 'J6' },
        { tiploc: 'MMM', category: 'JJ', main: 'J8', assoc: 'J7' },
    ];
    return buildRead(journeys, new Map([['2027-01-10', 1], [MONDAY, 6], ['2027-01-12', 1]]), links);
}

const pairs = (r: TimetableRead, from: string) => [...(r.reach.get(from)?.keys() ?? [])].sort();
const ops = (r: TimetableRead, here: string) => [...(r.operators.get(here) ?? [])].sort();

/** [n] trains from [from] to [to] on [ssd], keyed [prefix]0.. */
function trips(n: number, prefix: string, ssd: string, from: string, to: string, toc = 'GW'): Array<[string, Journey]> {
    return Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { ssd, toc, calls: [at(from, 'b'), at(to, 'a')] }]);
}
function readTrips(list: Array<[string, Journey]>): TimetableRead {
    const perDay = new Map<string, number>();
    for (const [, j] of list) perDay.set(j.ssd, (perDay.get(j.ssd) ?? 0) + 1);
    return buildRead(new Map(list), perDay, []);
}

test('only whole days count: the edges either side are left out', () => {
    const r = sample();
    assert.deepStrictEqual(r.days, [MONDAY]);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.trains, d.use]), [['2027-01-10', 1, 'edge'], [MONDAY, 6, 'day'], ['2027-01-12', 1, 'edge']]);
    assert.strictEqual(r.journeys, 6);
    assert.deepStrictEqual(pairs(r, 'A'), ['C', 'D', 'E', 'F', 'H', 'I', 'K', 'X'], 'not Q or R: edge days add nothing');
});

test('board where it picks up, get off where it sets down', () => {
    const r = sample();
    assert.deepStrictEqual(pairs(r, 'C'), ['D', 'E', 'H', 'I', 'K']);
    assert.deepStrictEqual(pairs(r, 'D'), [], 'D sets down only');
    assert.deepStrictEqual(pairs(r, 'E'), [], 'a terminus');
    assert.deepStrictEqual(pairs(r, 'X'), ['F']);
});

test('a stop no one boards or leaves at is no company\'s and no destination', () => {
    const r = sample();
    assert.deepStrictEqual(ops(r, 'G'), []);
    assert.ok(!pairs(r, 'A').includes('G'));
    assert.deepStrictEqual(pairs(r, 'G'), []);
});

test('operators come from the trains that call', () => {
    const r = sample();
    assert.deepStrictEqual(ops(r, 'A'), ['GW', 'SN']);
    assert.deepStrictEqual(ops(r, 'F'), ['SN']);
    assert.deepStrictEqual(ops(r, 'X'), ['SN']);
    assert.deepStrictEqual(ops(r, 'M'), ['LE', 'LM']);
});

test('a train that divides reaches both portions; one that joins carries the portion on', () => {
    const r = sample();
    assert.ok(pairs(r, 'A').includes('K') && pairs(r, 'C').includes('K'), 'divides at H: K is direct from A and C');
    assert.deepStrictEqual(pairs(r, 'H'), ['I', 'K']);
    assert.deepStrictEqual(pairs(r, 'L'), ['M', 'P'], 'joins at M: P is direct from L');
    assert.deepStrictEqual(pairs(r, 'N'), ['M', 'P'], 'not L: the joining portion is behind it');
    assert.deepStrictEqual(r.associations, { seen: 2, used: 2 });
});

test('trains a day: counted once per train, averaged over the whole days', () => {
    const r = sample();
    assert.strictEqual(r.reach.get('A')!.get('C'), 2, 'J1 and J5');
    assert.strictEqual(r.reach.get('A')!.get('K'), 1, 'through the divide');
    assert.strictEqual(r.reach.get('H')!.get('K'), 1, 'the portion\'s own pair is not counted again for the divide');
    assert.strictEqual(r.reach.get('L')!.get('M'), 1, 'nor the joining portion\'s');
});

test('a divide whose other train is missing, or that never reaches the place, adds nothing', () => {
    const journeys = new Map<string, Journey>([
        ['J1', { ssd: MONDAY, toc: 'GW', calls: [at('A', 'b'), at('B', 'a')] }],
        ['J2', { ssd: MONDAY, toc: 'GW', calls: [at('H', 'b'), at('K', 'a')] }],
    ]);
    const r = buildRead(journeys, new Map([[MONDAY, 2]]), [
        { tiploc: 'HHH', category: 'VV', main: 'J1', assoc: 'J2' },
        { tiploc: 'HHH', category: 'VV', main: 'J1', assoc: 'GONE' },
    ]);
    assert.deepStrictEqual(pairs(r, 'A'), ['B']);
    assert.deepStrictEqual(r.associations, { seen: 2, used: 0 });
});

test('TfL\'s own trains: their company is kept, their destinations are not (2027-01-01)', () => {
    // Abbey Wood-like: Southeastern to Woolwich Arsenal, the Elizabeth line to
    // Whitechapel; Gunnersbury-like: the Overground and the Tube only.
    const journeys = new Map<string, Journey>([
        ['SE1', { ssd: MONDAY, toc: 'SE', calls: [at('A', 'b'), at('W', 'ba'), at('LB', 'a')] }],
        ['XR1', { ssd: MONDAY, toc: 'XR', calls: [at('A', 'b'), at('WC', 'ba'), at('LB', 'a')] }],
        ['LO1', { ssd: MONDAY, toc: 'LO', calls: [at('G', 'b'), at('R', 'a')] }],
        ['LT1', { ssd: MONDAY, toc: 'LT', calls: [at('G', 'b'), at('R', 'a')] }],
        ['SW1', { ssd: MONDAY, toc: 'SW', calls: [at('R', 'b'), at('WAT', 'a')] }],
        // A TfL train joining a National Rail one (made up: none do today).
        ['LO2', { ssd: MONDAY, toc: 'lo', calls: [at('Z', 'b'), at('R', 'a')] }],
    ]);
    const r = buildRead(journeys, new Map([[MONDAY, 6]]), [{ tiploc: 'RRR', category: 'JJ', main: 'SW1', assoc: 'LO2' }]);
    assert.deepStrictEqual(ops(r, 'A'), ['SE', 'XR'], 'the companies still list the Elizabeth line: the TfL-only rule reads them');
    assert.deepStrictEqual(ops(r, 'G'), ['LO', 'LT']);
    assert.deepStrictEqual(pairs(r, 'A'), ['LB', 'W'], 'not Whitechapel: only the Elizabeth line goes there');
    assert.strictEqual(r.reach.get('A')!.get('LB'), 1, 'Southeastern\'s train alone counts');
    assert.deepStrictEqual(pairs(r, 'G'), [], 'a TfL-only station reaches nothing a rail board shows');
    assert.deepStrictEqual(pairs(r, 'Z'), [], 'nor through a join, in any case of code');
    assert.deepStrictEqual(r.associations, { seen: 1, used: 1 }, 'matched, so the build\'s check still counts it');
    assert.strictEqual(r.journeys, 6, 'every train is still a train of the day');
});

test('TfL\'s own codes: the Overground, the Elizabeth line, the Tube; nothing else', () => {
    assert.deepStrictEqual([...TFL_RUN_COMPANIES].sort(), ['LO', 'LT', 'XR']);
    for (const c of ['LO', 'XR', 'LT', 'lo', ' xr ', 'Lt']) assert.ok(isTflRun(c), c);
    // Merseyrail and the Tyne and Wear Metro are not TfL's; nor Lumo, c2c, Heathrow Express.
    for (const c of ['ME', 'TW', 'LD', 'CC', 'HX', 'GW', '', null, undefined, 'LOX']) assert.ok(!isTflRun(c as any), String(c));
    assert.deepStrictEqual(withoutTflRun(['SE', 'XR', 'TL', 'lo', 'LT']), ['SE', 'TL'], 'in their order');
    assert.deepStrictEqual(withoutTflRun([]), []);
});

test('day types', () => {
    assert.strictEqual(dayType('2026-12-26'), 'saturday');
    assert.strictEqual(dayType('2026-12-27'), 'sunday');
    assert.strictEqual(dayType('2026-12-28'), 'weekday');
});

test('no trains reads as nothing, not an error', () => {
    const r = buildRead(new Map(), new Map(), []);
    assert.deepStrictEqual(r.days, []);
    assert.deepStrictEqual(r.dates, []);
    assert.strictEqual(r.journeys, 0);
    assert.strictEqual(r.reach.size, 0);
});

test('a whole Sunday counts beside a weekday, so a train that runs only on Sundays is not missed', () => {
    const sun = '2027-01-10', mon = '2027-01-11';
    const r = readTrips([
        ...trips(10, 'M', mon, 'A', 'C'),
        ...trips(4, 'S', sun, 'A', 'C'),
        ...trips(1, 'X', sun, 'A', 'D', 'XC'),
    ]);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.trains, d.use]), [[sun, 5, 'day'], [mon, 10, 'day']],
        'half the Monday\'s trains is a whole Sunday (held against 60% of a weekday it was an edge)');
    assert.strictEqual(r.reach.get('A')!.get('D'), 1, 'the Sunday-only train');
    assert.strictEqual(r.reach.get('A')!.get('C'), 7, '14 trains over 2 days, rounded up');
    assert.deepStrictEqual(ops(r, 'D'), ['XC']);
});

test('a partly filled date is still an edge, and adds nothing', () => {
    const mon = '2027-01-11', tue = '2027-01-12';
    const r = readTrips([...trips(10, 'M', mon, 'A', 'C'), ...trips(3, 'T', tue, 'A', 'E')]);
    assert.deepStrictEqual(r.days, [mon]);
    assert.strictEqual(r.dates.find(d => d.ssd === tue)?.use, 'edge');
    assert.ok(!pairs(r, 'A').includes('E'));
});

test('beside an ordinary day, a holiday adds destinations and operators but nothing to the counts', () => {
    const sat = '2027-05-01', bankHoliday = '2027-05-03';
    const r = readTrips([
        ...trips(6, 'S', sat, 'A', 'C'),
        ...trips(6, 'H', bankHoliday, 'A', 'C'),
        ...trips(1, 'K', bankHoliday, 'A', 'K', 'SN'),
    ]);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.use]), [[sat, 'day'], [bankHoliday, 'holiday']]);
    assert.deepStrictEqual(r.days, [sat]);
    assert.strictEqual(r.journeys, 6);
    assert.strictEqual(r.reach.get('A')!.get('C'), 6, 'the Saturday\'s six, not twelve');
    assert.strictEqual(r.reach.get('A')!.get('K'), 0, 'reachable, with no usual frequency');
    assert.deepStrictEqual(ops(r, 'K'), ['SN']);
});

test('only holidays: no day to count', () => {
    const r = readTrips([...trips(1, 'H', '2026-12-28', 'A', 'C', 'SN'), ...trips(1, 'I', '2026-12-29', 'A', 'F', 'SN')]);
    assert.deepStrictEqual(r.days, []);
    assert.deepStrictEqual(r.dates.map(d => d.use), ['holiday', 'holiday']);
    assert.strictEqual(r.journeys, 0);
    assert.strictEqual(r.reach.get('A')!.get('C'), 0);
});

test('holiday service: bank holidays, and Christmas Eve to 2 January', () => {
    for (const d of ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-31', '2027-01-01', '2027-01-02', '2027-03-29', '2027-05-03', '2027-08-30']) {
        assert.ok(isHolidayService(d), d);
    }
    for (const d of ['2026-12-23', '2027-01-03', '2027-01-11', '2027-05-01', '2027-08-29']) assert.ok(!isHolidayService(d), d);
});

Promise.all(pending).then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
});
