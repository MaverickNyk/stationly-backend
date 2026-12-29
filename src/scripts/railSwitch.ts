/**
 * The National Rail master switch from a terminal: the same audited edit as
 * `PUT /api/v1/admin/flags` (docs/national-rail/OPERATIONS.md), for when the
 * admin console is not to hand.
 *
 *   FIREBASE_KEY_PATH=<that environment's service account> \
 *     npx ts-node src/scripts/railSwitch.ts status
 *     npx ts-node src/scripts/railSwitch.ts off   --project <id> --reason "why" [--by name]
 *     npx ts-node src/scripts/railSwitch.ts on    --project <id> --reason "why"
 *     npx ts-node src/scripts/railSwitch.ts clear --project <id> --reason "why"   (back to FLAG_NATIONAL_RAIL_ENABLED)
 *
 * `--project` must name the service account's own project, so a key for the
 * wrong environment refuses instead of switching it. Every edit is kept in
 * `app_config/feature_flags/history`. Servers and the Syncer follow in seconds;
 * phones at their next config fetch (a cold start, or the admin's push).
 */
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../config/firebase';
import { FeatureFlagService } from '../services/featureFlagService';
import { NATIONAL_RAIL_ENABLED_FLAG } from '../services/nationalRail/railSwitch';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

function keyProject(): string {
    const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
}

async function status(project: string) {
    const doc = await db.collection('app_config').doc('feature_flags').get();
    const stored = doc.data()?.values?.[NATIONAL_RAIL_ENABLED_FLAG];
    console.log(`project ${project}: ${NATIONAL_RAIL_ENABLED_FLAG} live = ${stored ? JSON.stringify(stored) : 'none (each server uses FLAG_NATIONAL_RAIL_ENABLED, else off)'}`);
}

async function main() {
    const action = process.argv[2];
    const project = keyProject();
    if (action === 'status') return status(project);
    if (!['on', 'off', 'clear'].includes(action)) {
        console.error('usage: railSwitch.ts status | on | off | clear --project <id> --reason "why"');
        process.exit(2);
    }
    if (arg('project') !== project) {
        console.error(`refused: this key is for '${project}'; pass --project ${project} to switch it`);
        process.exit(2);
    }
    const reason = arg('reason') ?? '';
    await FeatureFlagService.applyEdit({
        set: { [NATIONAL_RAIL_ENABLED_FLAG]: action === 'clear' ? null : action === 'on' },
        reason, by: arg('by') ?? 'railSwitch.ts',
    });
    console.log(`project ${project}: ${NATIONAL_RAIL_ENABLED_FLAG} ${action === 'clear' ? 'override removed' : `set ${action} for every target`}`);
    await status(project);
}

main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
