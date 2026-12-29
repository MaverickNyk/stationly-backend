/**
 * Tests for the public website feeds: /api/v1/web/strikes and the helpers
 * behind /api/v1/web/lines/status. Same dependency-free style as run.ts.
 *
 *     npx ts-node src/tests/webStatus.test.ts
 */
import assert from 'assert';
import { parseStrikeWindow, extractStrikeWindows, parseTflCmsBlock, parseTflStrikesDocument } from '../services/tflStrikesService';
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

/** A TfL strikes page as Next.js sends it: CMS blocks inline, or "$21" pointing at a text chunk. */
function tflPage(blocks: string[], chunks: Record<string, string> = {}): string {
    const push = (text: string) => `<script>self.__next_f.push([1,${JSON.stringify(text)}])</script>`;
    const texts = Object.entries(chunks).map(([id, html]) => push(`${id}:T${Buffer.byteLength(html).toString(16)},${html}`));
    const body = blocks.map((value) => ({ st_content: { fsType: 'CMS_INPUT_DOM', name: 'st_content', value } }));
    return `<title>Strikes</title>${texts.join('')}${push(`\n5:${JSON.stringify(['$', 'div', null, { body }])}\n`)}`;
}

test('strikes page: short inline blocks are read, so a suspension replaces the old notice', () => {
    const doc = parseTflStrikesDocument(tflPage(
        [
            '<div data-fs-style="format.h2">Piccadilly line strike suspended</div><p>Services will now run as planned.</p>',
            '<div data-fs-style="format.h2">Strike dates</div><p><ul><li>12:00 Wednesday 17 to 11:59 Thursday 18 February 2027</li></ul></p>',
            '$21',
        ],
        { 21: '<div data-fs-style="format.h2">Travel tools</div><p>Plan a journey</p>' },
    ));
    assert.deepStrictEqual(doc?.sections.map((s) => s.heading), ['Piccadilly line strike suspended', 'Strike dates']);
    assert.strictEqual(extractStrikeWindows(doc!.sections).length, 1);
});

test('strikes page: a long block sent as a separate chunk is read, in page order', () => {
    const doc = parseTflStrikesDocument(tflPage(
        ['$1f', '<div data-fs-style="format.h2">Second</div><p>b</p>'],
        { '1f': '<div data-fs-style="format.h2">First</div><p>a</p>' },
    ));
    assert.deepStrictEqual(doc?.sections.map((s) => s.heading), ['First', 'Second']);
});

test('strikes page: two long blocks back to back are both read, with non-ASCII text', () => {
    const doc = parseTflStrikesDocument(tflPage(
        ['$21', '$22'],
        {
            21: '<div data-fs-style="format.h2">New Year’s Eve – suspended</div><p>It’s off</p>',
            22: '<div data-fs-style="format.h2">Strike dates</div><p><ul><li>12:00 Wednesday 17 to 11:59 Thursday 18 February 2027</li></ul></p>',
        },
    ));
    assert.deepStrictEqual(doc?.sections.map((s) => s.heading), ['New Year’s Eve – suspended', 'Strike dates']);
    assert.strictEqual(extractStrikeWindows(doc!.sections).length, 1);
});

test('strikes page: a block whose text is missing fails the parse, so the last good copy stays', () => {
    assert.strictEqual(parseTflStrikesDocument(tflPage(['<div data-fs-style="format.h2">First</div><p>a</p>', '$22'])), null);
});

/** A page from a raw RSC stream, for shapes tflPage can't make (it always writes valid JSON). */
function rawTflPage(stream: string): string {
    return `<title>Strikes</title><script>self.__next_f.push([1,${JSON.stringify(stream)}])</script>`;
}

test('strikes page: a block that is not valid JSON fails the parse, so the last good copy stays', () => {
    const stream = '5:[{"name":"st_content","value":"<div data-fs-style=\\"format.h2\\">First</div><p>a</p>"},'
        + '{"name":"st_content","value":"<p>bad \\q escape</p>"}]\n';
    assert.strictEqual(parseTflStrikesDocument(rawTflPage(stream)), null);
});

test('strikes page: a text row right after a JSON row and its newline is read', () => {
    const html = '<div data-fs-style="format.h2">Strike dates</div><p>b</p>';
    const stream = '5:[{"name":"st_content","value":"$22"}]\n' + `22:T${Buffer.byteLength(html).toString(16)},${html}`;
    assert.deepStrictEqual(parseTflStrikesDocument(rawTflPage(stream))?.sections.map((s) => s.heading), ['Strike dates']);
});

test('strikes page: with no st_content blocks the text chunks are still used, as before', () => {
    const doc = parseTflStrikesDocument(tflPage([], { 21: '<div data-fs-style="format.h2">Strike dates</div><p>a</p>' }));
    assert.deepStrictEqual(doc?.sections.map((s) => s.heading), ['Strike dates']);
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
