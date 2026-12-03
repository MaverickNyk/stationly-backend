/**
 * I12-12 backfill: accounts stored `emailVerified: false` whose Firebase Auth
 * record says verified (the stale-token bug). Corrects the flag and marks the
 * welcome email as already sent, so nobody gets a "welcome" weeks late (the
 * plan's default; pass --send-welcome to leave welcomeSent alone instead, and
 * the next profile sync sends it).
 *
 *   node src/scripts/backfill_email_verified.cjs --key=<sa> --dry-run   # predict
 *   node src/scripts/backfill_email_verified.cjs --key=<sa>             # WRITES
 *
 * ALWAYS --dry-run first. Reads only users stored unverified. Prints counts and
 * uids, never emails.
 */
const path = require('path');
const admin = require('firebase-admin');

const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=')[1];
const DRY = process.argv.includes('--dry-run');
const SEND_WELCOME = process.argv.includes('--send-welcome');
const keyArg = arg('key');
if (!keyArg) { console.error('usage: --key=<service account json> [--dry-run] [--send-welcome]'); process.exit(2); }
const sa = require(path.resolve(process.cwd(), keyArg));
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();

(async () => {
    console.log(`project ${sa.project_id} ${DRY ? '(DRY RUN, nothing written)' : '(WRITING)'}`);
    const snap = await db.collection('users').where('emailVerified', '==', false).get();
    let fixed = 0, still = 0, gone = 0;
    for (const doc of snap.docs) {
        let record;
        try { record = await admin.auth().getUser(doc.id); } catch { gone++; continue; }
        if (!record.emailVerified) { still++; continue; }
        fixed++;
        console.log(`  verified in Auth, stored unverified: ${doc.id}`);
        if (!DRY) {
            const update = { emailVerified: true };
            if (!SEND_WELCOME) update.welcomeSent = true;
            await doc.ref.update(update);
        }
    }
    console.log(`stored unverified: ${snap.size}; ${DRY ? 'would fix' : 'fixed'}: ${fixed}; really unverified: ${still}; no Auth record: ${gone}`);
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
