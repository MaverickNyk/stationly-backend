/**
 * Tests for the public website feeds: /api/v1/web/strikes and the helpers
 * behind /api/v1/web/lines/status. Same dependency-free style as run.ts.
 *
 *     npx ts-node src/tests/webStatus.test.ts
 */
import assert from 'assert';
import { parseStrikeWindow, extractStrikeWindows, parseTflCmsBlock } from '../services/tflStrikesService';
import { LineSeverityService } from '../services/lineSeverityService';
import { stripLinePrefix } from '../controllers/webStatusController';

let failed = 0;
function test(name: string, fn: () => void) {
    try { fn(); console.log(`  ok  ${name}`); }
    catch (e: any) { failed++; console.error(`  FAIL ${name}\n       ${e?.message || e}`); }
}

console.log('web status');

test('strike window in GMT: 12:00 local is 12:00Z, 11:59 end means up to 12:00', () => {
    const w = parseStrikeWindow('12:00 Thursday 17 to 11:59 Friday 18 December 2026');
    assert.ok(w);
    assert.strictEqual(w!.startsAt, '2026-12-17T12:00:00.000Z');
    assert.strictEqual(w!.endsAt, '2026-12-18T12:00:00.000Z');
});

test('strike window in BST is shifted an hour', () => {
    const w = parseStrikeWindow('12:00 Tuesday 2 to 11:59 Wednesday 3 June 2027');
    assert.strictEqual(w!.startsAt, '2027-06-02T11:00:00.000Z');
});

test('window across a month and a year boundary', () => {
    const w = parseStrikeWindow('12:00 Thursday 31 December to 11:59 Friday 1 January 2027');
    assert.strictEqual(w!.startsAt, '2026-12-31T12:00:00.000Z');
    assert.strictEqual(w!.endsAt, '2027-01-01T12:00:00.000Z');
});

test('missing year comes from the group heading', () => {
    const w = parseStrikeWindow('12:00 Monday 4 to 11:59 Tuesday 5 January', 2027);
    assert.strictEqual(w!.startsAt, '2027-01-04T12:00:00.000Z');
});

test('unrecognised wording is dropped, never guessed', () => {
    assert.strictEqual(parseStrikeWindow('Plan ahead'), null);
    assert.strictEqual(parseStrikeWindow('12:00 Monday 4 to 11:59 Tuesday 5 January'), null);
});

test('extractStrikeWindows reads only the strike dates section, sorted', () => {
    const sections = parseTflCmsBlock(
        '<div data-fs-style="format.h2">Strike dates</div>' +
        '<div data-fs-style="format.h3">January 2027</div><ul><li>12:00 Wednesday 6 to 11:59 Thursday 7 January 2027</li></ul>' +
        '<div data-fs-style="format.h3">December 2026</div><ul><li>12:00 Thursday 17 to 11:59 Friday 18 December 2026</li></ul>' +
        '<div data-fs-style="format.h2">Travel advice</div><ul><li>12:00 Thursday 17 to 11:59 Friday 18 December 2026</li></ul>'
    );
    const ws = extractStrikeWindows(sections);
    assert.strictEqual(ws.length, 2);
    assert.ok(ws[0].startsAt < ws[1].startsAt);
});

test('classify: good service is green and sorts last, unknown is amber', () => {
    assert.strictEqual(LineSeverityService.classify('Good Service').tone, 'green');
    assert.strictEqual(LineSeverityService.classify(undefined).rank, 2000);
    const unknown = LineSeverityService.classify('Something New');
    assert.strictEqual(unknown.tone, 'amber');
    assert.ok(unknown.rank < 2000);
});

test('stripLinePrefix removes the repeated line name only', () => {
    assert.strictEqual(stripLinePrefix('Piccadilly Line: No service between A and B.', 'Piccadilly'), 'No service between A and B.');
    assert.strictEqual(stripLinePrefix('Hammersmith & City Line: Minor delays.', 'Hammersmith & City'), 'Minor delays.');
    assert.strictEqual(stripLinePrefix('Minor delays due to a signal failure.', 'Central'), 'Minor delays due to a signal failure.');
});

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('all passed');
