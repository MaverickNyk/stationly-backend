/**
 * The National Rail timetable reminder (railTimetableReminder.ts): when it
 * sends, that it sends once, what it says, and that it is production only.
 * Pure: a fake store and sender, no Firestore, no email.
 */
import assert from 'assert';
import {
    londonAt, dueAt, slotAt, untilOf, reminderOn, reminderEmail, RailTimetableReminder, ReminderStore,
    FIRST_DAYS_BEFORE, EVERY_DAYS,
} from '../services/nationalRail/railTimetableReminder';

let passed = 0, failed = 0;
// One after another: the reminder keeps what it sent in memory, shared by the tests.
let chain: Promise<void> = Promise.resolve();
function test(name: string, fn: () => void | Promise<void>) {
    chain = chain.then(async () => {
        try { await fn(); passed++; console.log(`  ok  ${name}`); }
        catch (e: any) { failed++; console.log(`  FAIL ${name}\n${e?.stack ?? e}`); }
    });
}

const DAY = 86_400_000;
/** The December 2026 timetable's end, as the build writes it: the Saturday before the change, noon UTC. */
const UNTIL = Date.parse('2027-05-15T12:00:00Z');
const at = (iso: string) => Date.parse(iso);

/** A fake claim store: one record, like app_config/rail_timetable_reminder. */
function fakeStore() {
    let doc: any = null;
    const calls = { claim: 0, release: 0, sent: 0 };
    const store: ReminderStore = {
        async claim(until, slot, now) {
            calls.claim++;
            const had = doc;
            if (had && had.until === until && had.slot >= slot) return { ok: false, previous: had };
            doc = { until, slot, claimedAt: now };
            return { ok: true, previous: had };
        },
        async release(previous) { calls.release++; doc = previous; },
        async sent(until, slot, to, now) { calls.sent++; doc = { ...doc, sentAt: now, to }; },
    };
    return { store, calls, get doc() { return doc; } };
}
const reach = (until: number) => [{ tt: { until } }, { tt: { until } }];

test('09:00 London in winter and in summer', () => {
    assert.strictEqual(new Date(londonAt('2027-01-12', 9)).toISOString(), '2027-01-12T09:00:00.000Z', 'GMT');
    assert.strictEqual(new Date(londonAt('2027-04-24', 9)).toISOString(), '2027-04-24T08:00:00.000Z', 'BST');
});

test('first email 21 days before the end at 09:00 London, then weekly, the day itself included', () => {
    assert.strictEqual(FIRST_DAYS_BEFORE, 21);
    assert.strictEqual(EVERY_DAYS, 7);
    assert.strictEqual(new Date(dueAt(UNTIL, 0)).toISOString(), '2027-04-24T08:00:00.000Z');
    assert.strictEqual(new Date(dueAt(UNTIL, 3)).toISOString(), '2027-05-15T08:00:00.000Z', 'the last day');
    assert.strictEqual(slotAt(UNTIL, at('2027-04-24T07:59:00Z')), null, 'a minute before the first');
    assert.strictEqual(slotAt(UNTIL, at('2027-04-24T08:00:00Z')), 0);
    assert.strictEqual(slotAt(UNTIL, at('2027-04-30T23:00:00Z')), 0);
    assert.strictEqual(slotAt(UNTIL, at('2027-05-01T08:00:00Z')), 1);
    assert.strictEqual(slotAt(UNTIL, at('2027-06-05T09:00:00Z')), 6, 'weekly after the end, until loaded');
    assert.strictEqual(slotAt(UNTIL, at('2027-01-01T00:00:00Z')), null, 'months before: nothing');
});

test('weekly across the change to winter time keeps 09:00 London', () => {
    const autumn = Date.parse('2027-11-13T12:00:00Z');
    assert.strictEqual(new Date(dueAt(autumn, 0)).toISOString(), '2027-10-23T08:00:00.000Z', 'BST');
    assert.strictEqual(new Date(dueAt(autumn, 1)).toISOString(), '2027-10-30T08:00:00.000Z', 'BST, last Saturday of it');
    assert.strictEqual(new Date(dueAt(autumn, 2)).toISOString(), '2027-11-06T09:00:00.000Z', 'GMT');
    assert.strictEqual(slotAt(autumn, at('2027-11-06T08:30:00Z')), 1, '08:30 London: not yet the third');
    assert.strictEqual(slotAt(autumn, at('2027-11-06T09:00:00Z')), 2);
});

test('the end date is the latest any station holds; deleted and broken records count for nothing', () => {
    assert.strictEqual(untilOf([]), null);
    assert.strictEqual(untilOf([{ tt: { until: 5 } }, { tt: { until: 9 } }, { tt: { until: 99 }, deleted: true }, { tt: { until: 'x' } }, {}]), 9);
});

test('production only, unless RAIL_TIMETABLE_REMINDER says', () => {
    assert.strictEqual(reminderOn({ APP_ENV: 'production' }), true);
    assert.strictEqual(reminderOn({ APP_ENV: 'staging' }), false);
    assert.strictEqual(reminderOn({}), false, 'no APP_ENV (a Mac): off');
    assert.strictEqual(reminderOn({ APP_ENV: 'production', RAIL_TIMETABLE_REMINDER: 'off' }), false);
    assert.strictEqual(reminderOn({ APP_ENV: 'staging', RAIL_TIMETABLE_REMINDER: 'on' }), true);
});

test('sends once per email across servers, and nothing before it is due', async () => {
    RailTimetableReminder.reset();
    const f = fakeStore();
    const sent: string[] = [];
    const send = async (to: string, e: { subject: string }) => { sent.push(`${to}|${e.subject}`); };
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-01T09:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'none');
    assert.strictEqual(f.calls.claim, 0, 'not due: no Firestore read');
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-24T09:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'sent');
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-24T10:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'done');
    assert.strictEqual(f.calls.claim, 1, 'sent here: the next hour reads nothing');
    // Another server (fresh memory) finds it taken.
    RailTimetableReminder.reset();
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-24T11:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'taken');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0], /^a@b\|National Rail timetable ends on Saturday 15 May 2027/);
    assert.strictEqual(await RailTimetableReminder.check(at('2027-05-01T08:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'sent', 'a week on: the next one');
    assert.strictEqual(sent.length, 2);
});

test('a failed send is put back and tried again', async () => {
    RailTimetableReminder.reset();
    const f = fakeStore();
    let ok = false;
    const send = async () => { if (!ok) throw new Error('Resend down'); };
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-24T09:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'failed');
    assert.strictEqual(f.doc, null, 'claim put back');
    ok = true;
    assert.strictEqual(await RailTimetableReminder.check(at('2027-04-24T10:00:00Z'), 'a@b', f.store, send, reach(UNTIL)), 'sent');
});

test('a newer timetable stops the reminders until three weeks before its own end', async () => {
    RailTimetableReminder.reset();
    const f = fakeStore();
    const sent: string[] = [];
    const send = async (_: string, e: { subject: string }) => { sent.push(e.subject); };
    await RailTimetableReminder.check(at('2027-05-20T09:00:00Z'), 'a@b', f.store, send, reach(UNTIL));
    const next = Date.parse('2027-12-11T12:00:00Z');
    assert.strictEqual(await RailTimetableReminder.check(at('2027-05-27T09:00:00Z'), 'a@b', f.store, send, reach(next)), 'none');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0], /ended on Saturday 15 May 2027/);
});

test('the email: dated, the steps, the commands, no dashes', () => {
    const before = reminderEmail(UNTIL, at('2027-04-24T08:00:00Z'));
    assert.match(before.subject, /^National Rail timetable ends on Saturday 15 May 2027: load the new one then$/);
    assert.match(before.text, /in 21 days/);
    for (const s of ['raildata.org.uk', 'NWR Schedule', 'CIF_ALL_FULL_DAILY_toc-full.json.gz', 'nr-timetable', 'ops/rail-timetable.sh staging', 'ops/rail-timetable.sh prod', 'notNationalRail.json', 'OPERATIONS.md']) {
        assert.ok(before.text.includes(s), s);
        assert.ok(before.html.includes(s), `html: ${s}`);
    }
    assert.ok(!/[\u2013\u2014]/.test(before.text + before.html + before.subject), 'no en or em dashes (support voice)');
    assert.match(reminderEmail(UNTIL, at('2027-05-15T08:00:00Z')).subject, /ends today/);
    assert.match(reminderEmail(UNTIL, at('2027-05-14T08:00:00Z')).subject, /ends tomorrow/);
    const after = reminderEmail(UNTIL, at('2027-05-22T08:00:00Z'));
    assert.match(after.subject, /ended on Saturday 15 May 2027/);
    assert.match(after.text, /no longer greys out/);
    assert.match(reminderEmail(UNTIL, at('2027-05-22T08:00:00Z'), true).subject, /^\[Test\] /);
    assert.ok(!before.html.includes('<script'), 'plain html');
});

chain.then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
});
