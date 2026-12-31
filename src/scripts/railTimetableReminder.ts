/**
 * The National Rail timetable reminder (services/nationalRail/railTimetableReminder.ts),
 * by hand. Run on the server, beside its backend:
 *
 *   node dist/scripts/railTimetableReminder.js                          # status: the timetable's end, whether this server sends, the next email
 *   node dist/scripts/railTimetableReminder.js --send-test [--to <a>]   # sends the email now, subject "[Test]", to support by default
 *
 * The status reads the backend's copy in memory (GET /internal/rail-data), no
 * Firestore. The test send writes no claim, so the real schedule is unchanged.
 */
import * as dotenv from 'dotenv';
import { fromBackend } from './applyRailTimetable';
import { DEFAULT_TO, dueAt, reminderEmail, reminderOn, slotAt, untilDay, untilOf } from '../services/nationalRail/railTimetableReminder';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

async function main() {
    dotenv.config();
    const { there } = await fromBackend();
    const until = untilOf(Object.values(there.railStationReach));
    if (until === null) { console.log('no timetable in the backend\'s copy: no reminder'); return; }
    const now = Date.now();
    const slot = slotAt(until, now);
    const next = dueAt(until, slot === null ? 0 : slot + 1);
    const to = process.env.RAIL_TIMETABLE_REMINDER_TO?.trim() || DEFAULT_TO;
    console.log(`timetable stands until ${untilDay(until)}`);
    console.log(`this server sends reminders: ${reminderOn() ? `yes, to ${to}` : 'no (production only; RAIL_TIMETABLE_REMINDER=on to change)'}`);
    console.log(`email due now: ${slot === null ? 'none yet' : `number ${slot}`}; next: ${new Date(next).toISOString()} (09:00 London)`);
    const email = reminderEmail(until, now, true);
    console.log(`subject: ${email.subject}`);
    if (!process.argv.includes('--send-test')) { console.log('\n' + email.text); return; }
    const address = arg('to') ?? to;
    const { EmailService } = await import('../services/emailService');
    await EmailService.sendInternalEmail('rail_timetable_reminder_test', address, email);
    console.log(`test email sent to ${address}`);
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
