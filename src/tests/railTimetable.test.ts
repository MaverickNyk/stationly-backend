/**
 * Reading National Rail's timetable for what usually runs at a station
 * (railTimetable.ts). Pure: a small file in Darwin's format, no Firestore.
 */
import assert from 'assert';
import { readTimetable, dayType, tagsOf, attr } from '../services/nationalRail/railTimetable';
import { timetableComplete } from '../services/nationalRail/railStationReach';
import { isHolidayService } from '../utils/bankHolidays';

let passed = 0, failed = 0;
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
    pending.push((async () => {
        try { await fn(); passed++; console.log(`  ok  ${name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${name}\n${e?.stack ?? e}`); }
    })());
}

/** Timetable locations to our stations: two codes for X, none for the junction or the depot. */
const STATIONS: Record<string, string> = {
    AAA: 'A', BBB: 'B', CCC: 'C', DDD: 'D', EEE: 'E', FFF: 'F', GGG: 'G', HHH: 'H', III: 'I', KKK: 'K',
    LLL: 'L', MMM: 'M', NNN: 'N', PPP: 'P', QQQ: 'Q', RRR: 'R', XX1: 'X', XX2: 'X',
};
const toStation = (tpl: string) => STATIONS[tpl];

/** An ordinary Monday: no bank holiday, outside Christmas Eve to 2 January. */
const MONDAY = '2027-01-11';
const FILE = `<?xml version="1.0" encoding="utf-8"?>
<PportTimetable xmlns="http://www.thalesgroup.com/rtti/XmlTimetable/v8" timetableID="20270111020500">
  <Journey rid="J1" uid="P1" trainId="1A01" ssd="${MONDAY}" toc="GW" trainCat="XX">
    <OR tpl="AAA" act="TB" ptd="08:00" wtd="08:00" />
    <IP tpl="JCT1" pta="08:05" ptd="08:05" wta="08:05" wtd="08:05" />
    <PP tpl="BBB" wtp="08:10" />
    <IP tpl="CCC" act="T " pta="08:20" ptd="08:21" wta="08:20" wtd="08:21" />
    <IP tpl="DDD" act="D " pta="08:30" wta="08:30" wtd="08:31" />
    <OPIP tpl="GGG" wta="08:35" wtd="08:36" />
    <DT tpl="EEE" act="TF" pta="08:40" wta="08:40" />
  </Journey>
  <Journey rid="J2" uid="P2" trainId="5A02" ssd="${MONDAY}" toc="SW" trainCat="EE" isPassengerSvc="false">
    <OR tpl="AAA" ptd="09:00" wtd="09:00" />
    <DT tpl="FFF" pta="09:30" wta="09:30" />
  </Journey>
  <Journey rid="J3" uid="P3" trainId="0B03" ssd="${MONDAY}" toc="GW" trainCat="BS">
    <OR tpl="AAA" ptd="10:00" wtd="10:00" />
    <DT tpl="GGG" pta="10:30" wta="10:30" />
  </Journey>
  <Journey rid="J4" uid="P4" trainId="2C04" ssd="${MONDAY}" toc="SN" trainCat="OO">
    <OR tpl="AAA" ptd="11:00" wtd="11:00" />
    <IP tpl="BBB" can="true" pta="11:10" ptd="11:11" wta="11:10" wtd="11:11" />
    <IP tpl="XX1" pta="11:20" wta="11:20" wtd="11:21" />
    <IP tpl="XX2" ptd="11:22" wta="11:22" wtd="11:22" />
    <DT tpl="FFF" pta="11:40" wta="11:40" />
  </Journey>
  <Journey rid="J5" uid="P5" trainId="1D05" ssd="${MONDAY}" toc="GW" trainCat="XX">
    <OR tpl="AAA" ptd="12:00" wtd="12:00" />
    <IP tpl="CCC" pta="12:20" ptd="12:21" wta="12:20" wtd="12:21" />
    <IP tpl="HHH" pta="12:40" ptd="12:45" wta="12:40" wtd="12:45" />
    <DT tpl="III" pta="13:00" wta="13:00" />
  </Journey>
  <Journey rid="J6" uid="P6" trainId="1D06" ssd="${MONDAY}" toc="GW" trainCat="XX">
    <OR tpl="HHH" ptd="12:46" wtd="12:46" />
    <DT tpl="KKK" pta="13:10" wta="13:10" />
  </Journey>
  <Journey rid="J7" uid="P7" trainId="2E07" ssd="${MONDAY}" toc="LO" trainCat="OO">
    <OR tpl="LLL" ptd="14:00" wtd="14:00" />
    <DT tpl="MMM" pta="14:20" wta="14:20" />
  </Journey>
  <Journey rid="J8" uid="P8" trainId="2E08" ssd="${MONDAY}" toc="LM" trainCat="OO">
    <OR tpl="NNN" ptd="14:05" wtd="14:05" />
    <IP tpl="MMM" pta="14:21" ptd="14:25" wta="14:21" wtd="14:25" />
    <DT tpl="PPP" pta="14:50" wta="14:50" />
  </Journey>
  <Journey rid="J9" uid="P9" trainId="1F09" ssd="2027-01-10" toc="GW" trainCat="XX">
    <OR tpl="AAA" ptd="23:00" wtd="23:00" />
    <DT tpl="QQQ" pta="23:30" wta="23:30" />
  </Journey>
  <Journey rid="J10" uid="P10" trainId="1F10" ssd="2027-01-12" toc="GW" trainCat="XX">
    <OR tpl="AAA" ptd="00:30" wtd="00:30" />
    <DT tpl="RRR" pta="01:00" wta="01:00" />
  </Journey>
  <Journey rid="J11" uid="P11" trainId="1F11" ssd="${MONDAY}" toc="GW" trainCat="XX" can="true">
    <OR tpl="AAA" ptd="15:00" wtd="15:00" />
    <DT tpl="QQQ" pta="15:30" wta="15:30" />
  </Journey>
  <Journey rid="J12" uid="P12" trainId="1Z12" ssd="${MONDAY}" toc="ZZ" trainCat="OO" isCharter="true">
    <OR tpl="AAA" ptd="16:00" wtd="16:00" />
    <DT tpl="QQQ" pta="18:30" wta="18:30" />
  </Journey>
  <Association tiploc="HHH" category="VV">
    <main rid="J5" wta="12:40" wtd="12:45" pta="12:40" ptd="12:45" />
    <assoc rid="J6" wtd="12:46" ptd="12:46" />
  </Association>
  <Association tiploc="MMM" category="JJ">
    <main rid="J8" wta="14:21" wtd="14:25" pta="14:21" ptd="14:25" />
    <assoc rid="J7" wta="14:20" pta="14:20" />
  </Association>
  <Association tiploc="CCC" category="VV" isDeleted="true">
    <main rid="J1" />
    <assoc rid="J4" />
  </Association>
  <Association tiploc="PPP" category="NP">
    <main rid="J8" />
    <assoc rid="J1" />
  </Association>
</PportTimetable>
`;

const pairs = (r: Awaited<ReturnType<typeof readTimetable>>, from: string) => [...(r.reach.get(from)?.keys() ?? [])].sort();
const ops = (r: Awaited<ReturnType<typeof readTimetable>>, at: string) => [...(r.operators.get(at) ?? [])].sort();

async function readPretty() { return readTimetable(FILE.split('\n'), toStation); }
/** The same file on one line, cut into 7-character pieces: tags split across chunks. */
async function readOneLine() {
    const flat = FILE.replace(/\n\s*/g, '');
    const pieces: string[] = [];
    for (let i = 0; i < flat.length; i += 7) pieces.push(flat.slice(i, i + 7));
    return readTimetable(pieces, toStation);
}

test('only whole days count: the snapshot\'s edges are left out', async () => {
    const r = await readPretty();
    assert.deepStrictEqual(r.days, [MONDAY]);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.trains, d.use]), [['2027-01-10', 1, 'edge'], [MONDAY, 6, 'day'], ['2027-01-12', 1, 'edge']]);
    assert.strictEqual(r.journeys, 6, 'J1, J4, J5, J6, J7, J8');
    assert.ok(!pairs(r, 'A').includes('Q') && !pairs(r, 'A').includes('R'), 'edge-day, cancelled and charter trains add nothing');
});

test('public calls only: passing, operational, cancelled and unknown places are not calls', async () => {
    const r = await readPretty();
    assert.deepStrictEqual(ops(r, 'B'), [], 'B is passed by J1 and cancelled on J4');
    assert.deepStrictEqual(ops(r, 'G'), [], 'G: an operational stop and a bus');
    assert.deepStrictEqual(pairs(r, 'A'), ['C', 'D', 'E', 'F', 'H', 'I', 'K', 'X']);
});

test('board where it picks up, get off where it sets down', async () => {
    const r = await readPretty();
    assert.deepStrictEqual(pairs(r, 'C'), ['D', 'E', 'H', 'I', 'K']);
    assert.deepStrictEqual(pairs(r, 'D'), [], 'D sets down only');
    assert.deepStrictEqual(pairs(r, 'E'), [], 'a terminus');
});

test('one station under two timetable codes in a row is one call', async () => {
    const r = await readPretty();
    assert.deepStrictEqual(pairs(r, 'X'), ['F'], 'boards at XX2, the second code');
    assert.ok(pairs(r, 'A').includes('X'));
    assert.deepStrictEqual(ops(r, 'X'), ['SN']);
});

test('empty trains and buses are left out; operators come from the trains that call', async () => {
    const r = await readPretty();
    assert.deepStrictEqual(ops(r, 'A'), ['GW', 'SN'], 'not SW (empty stock) nor the charter, and the bus is GW anyway');
    assert.deepStrictEqual(ops(r, 'F'), ['SN'], 'not SW');
    assert.deepStrictEqual(ops(r, 'M'), ['LM', 'LO']);
});

test('a train that divides reaches both portions; one that joins carries the portion on', async () => {
    const r = await readPretty();
    assert.ok(pairs(r, 'A').includes('K') && pairs(r, 'C').includes('K'), 'divides at H: K is direct from A and C');
    assert.deepStrictEqual(pairs(r, 'H'), ['I', 'K']);
    assert.deepStrictEqual(pairs(r, 'L'), ['M', 'P'], 'joins at M: P is direct from L');
    assert.deepStrictEqual(pairs(r, 'N'), ['M', 'P'], 'not L: the joining portion is behind it');
    assert.deepStrictEqual(r.associations, { seen: 2, used: 2 }, 'deleted and next-working links are not read');
});

test('trains a day: counted once per train, averaged over the whole days', async () => {
    const r = await readPretty();
    assert.strictEqual(r.reach.get('A')!.get('C'), 2, 'J1 and J5');
    assert.strictEqual(r.reach.get('A')!.get('K'), 1, 'through the divide');
    assert.strictEqual(r.reach.get('H')!.get('K'), 1, 'the portion\'s own pair is not counted again for the divide');
    assert.strictEqual(r.reach.get('L')!.get('M'), 1, 'nor the joining portion\'s');
});

test('a one-line file read in small pieces gives the same answer', async () => {
    const a = await readPretty();
    const b = await readOneLine();
    assert.deepStrictEqual(b.days, a.days);
    assert.strictEqual(b.journeys, a.journeys);
    for (const s of ['A', 'C', 'H', 'L', 'N', 'X']) assert.deepStrictEqual(pairs(b, s), pairs(a, s), s);
    for (const s of ['A', 'F', 'M']) assert.deepStrictEqual(ops(b, s), ops(a, s), s);
    assert.deepStrictEqual(b.associations, a.associations);
});

test('day types and the tag reader', async () => {
    assert.strictEqual(dayType('2026-12-26'), 'saturday');
    assert.strictEqual(dayType('2026-12-27'), 'sunday');
    assert.strictEqual(dayType('2026-12-28'), 'weekday');
    const tags = [];
    for await (const t of tagsOf(['<a x="1"><ns2:b y="2" />', '</a><!-- c --><?pi?>'])) tags.push(t);
    assert.deepStrictEqual(tags.map(t => `${t.closing ? '/' : ''}${t.name}${t.selfClosing ? '/' : ''}`), ['a', 'b/', '/a']);
    assert.strictEqual(attr('tpl="AAA" pta="08:00"', 'pta'), '08:00');
    assert.strictEqual(attr('wta="08:00"', 'ta'), undefined, 'a whole name only');
});

test('"no direct trains" is trusted only with a weekday, a Saturday and a Sunday read within 35 days', () => {
    const now = Date.parse('2027-01-20T12:00:00Z');
    const day = 86_400_000;
    assert.strictEqual(timetableComplete({ weekday: now - day, saturday: now - 4 * day, sunday: now - 3 * day }, now), true);
    assert.strictEqual(timetableComplete({ weekday: now - day, saturday: now - 4 * day }, now), false, 'no Sunday: a Sunday-only train could be missing');
    assert.strictEqual(timetableComplete({ weekday: now - day, saturday: now - 4 * day, sunday: now - 36 * day }, now), false, 'lapses by itself');
    assert.strictEqual(timetableComplete({ weekday: 'x', saturday: now, sunday: now }, now), false);
    assert.strictEqual(timetableComplete(undefined, now), false);
    assert.strictEqual(timetableComplete({ weekday: now + 9 * day, saturday: now, sunday: now }, now), false, 'not from the future');
});

test('a file with no trains reads as nothing, not an error', async () => {
    const r = await readTimetable(['<PportTimetable></PportTimetable>'], toStation);
    assert.deepStrictEqual(r.days, []);
    assert.deepStrictEqual(r.dates, []);
    assert.strictEqual(r.journeys, 0);
    assert.strictEqual(r.reach.size, 0);
});

/** One train from [from] to [to], boarding and alighting only at its ends. */
const trip = (rid: string, ssd: string, from: string, to: string, toc = 'GW') =>
    `<Journey rid="${rid}" uid="U${rid}" trainId="1A00" ssd="${ssd}" toc="${toc}" trainCat="XX"><OR tpl="${from}" ptd="08:00" wtd="08:00" /><DT tpl="${to}" pta="09:00" wta="09:00" /></Journey>`;
const fileOf = (trips: string[]) => ['<PportTimetable>', ...trips, '</PportTimetable>'];
const many = (n: number, prefix: string, ssd: string, from: string, to: string, toc?: string) =>
    Array.from({ length: n }, (_, i) => trip(`${prefix}${i}`, ssd, from, to, toc));

test('a whole Sunday counts beside a weekday, so a train that runs only on Sundays is not missed', async () => {
    const sun = '2027-01-10', mon = '2027-01-11';
    const r = await readTimetable(fileOf([
        ...many(10, 'M', mon, 'AAA', 'CCC'),
        ...many(4, 'S', sun, 'AAA', 'CCC'),
        trip('S9', sun, 'AAA', 'DDD', 'XC'),
    ]), toStation);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.trains, d.use]), [[sun, 5, 'day'], [mon, 10, 'day']],
        'half the Monday\'s trains is a whole Sunday (held against 60% of a weekday it was an edge)');
    assert.deepStrictEqual(r.days, [sun, mon]);
    assert.strictEqual(r.reach.get('A')!.get('D'), 1, 'the Sunday-only train');
    assert.strictEqual(r.reach.get('A')!.get('C'), 7, '14 trains over 2 days, rounded up');
    assert.deepStrictEqual(ops(r, 'D'), ['XC']);
});

test('a partly filled date is still an edge, and adds nothing', async () => {
    const mon = '2027-01-11', tue = '2027-01-12';
    const r = await readTimetable(fileOf([...many(10, 'M', mon, 'AAA', 'CCC'), ...many(3, 'T', tue, 'AAA', 'EEE')]), toStation);
    assert.deepStrictEqual(r.days, [mon]);
    assert.strictEqual(r.dates.find(d => d.ssd === tue)?.use, 'edge');
    assert.ok(!pairs(r, 'A').includes('E'));
});

test('beside an ordinary day, a holiday adds destinations and operators but nothing to the counts', async () => {
    const sat = '2027-05-01', bankHoliday = '2027-05-03';
    const r = await readTimetable(fileOf([
        ...many(6, 'S', sat, 'AAA', 'CCC'),
        ...many(6, 'H', bankHoliday, 'AAA', 'CCC'),
        trip('H9', bankHoliday, 'AAA', 'KKK', 'SN'),
    ]), toStation);
    assert.deepStrictEqual(r.dates.map(d => [d.ssd, d.use]), [[sat, 'day'], [bankHoliday, 'holiday']]);
    assert.deepStrictEqual(r.days, [sat], 'never stands in for a weekday read');
    assert.strictEqual(r.journeys, 6);
    assert.strictEqual(r.reach.get('A')!.get('C'), 6, 'the Saturday\'s six, not twelve');
    assert.strictEqual(r.reach.get('A')!.get('K'), 0, 'reachable, with no usual frequency');
    assert.deepStrictEqual(ops(r, 'K'), ['SN']);
});

test('a file holding only holidays has no day to count', async () => {
    const r = await readTimetable(fileOf([trip('H1', '2026-12-28', 'AAA', 'CCC', 'SN'), trip('H2', '2026-12-29', 'AAA', 'FFF', 'SN')]), toStation);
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
