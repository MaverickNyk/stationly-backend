/**
 * Turn an app feature on for some accounts before everyone, from a terminal:
 * the same audited edit as `PUT /api/v1/admin/flags` with `users`
 * (docs/FEATURE_FLAGS.md, "Some people first").
 *
 *   FIREBASE_KEY_PATH=<that environment's service account> \
 *     npx ts-node src/scripts/flagUsers.ts list
 *     npx ts-node src/scripts/flagUsers.ts add    <flag> <uid> [<uid>...] --project <id> --reason "why" [--by name]
 *     npx ts-node src/scripts/flagUsers.ts remove <flag> <uid> [<uid>...] --project <id> --reason "why"
 *     npx ts-node src/scripts/flagUsers.ts share  <flag> [<flag>...] <percent> --project <id> --reason "why"
 *
 * `share` gives app flags a share of accounts, 0 to 100 (0 takes it away;
 * docs/FEATURE_FLAGS.md, "A share of accounts"). Name National Rail's flags
 * together so they get the same share and reach the same people.
 * On a server, after a build: `node dist/scripts/flagUsers.js ...`.
 * `--project` must name the service account's own project, so a key for the
 * wrong environment refuses. The account id is the Firebase uid (Firebase
 * console, Authentication, or the admin console's user page). Phones pick it up
 * at their next config fetch; the admin's push makes that now.
 */
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../config/firebase';
import { FEATURE_FLAGS, FeatureFlagService } from '../services/featureFlagService';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

/** The words after the action that are not options or option values. */
function positional(): string[] {
    const out: string[] = [];
    const args = process.argv.slice(3);
    for (let i = 0; i < args.length; i++) {
        if (args[i].startsWith('--')) { i++; continue; }
        out.push(args[i]);
    }
    return out;
}

function keyProject(): string {
    const file = path.resolve(process.env.FIREBASE_KEY_PATH || './serviceAccountKey.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).project_id;
}

async function list(project: string) {
    const data = (await db.collection('app_config').doc('feature_flags').get()).data() ?? {};
    const users = data.users ?? {};
    const percent = data.percent ?? {};
    console.log(`project ${project}:`);
    for (const f of FEATURE_FLAGS.filter(f => f.targets.some(t => t !== 'server'))) {
        const ids: string[] = Array.isArray(users[f.key]) ? users[f.key] : [];
        const share = typeof percent[f.key] === 'number' && percent[f.key] > 0 ? `${percent[f.key]}% of accounts` : 'no share';
        console.log(`  ${f.key}: ${share}; ${ids.length ? ids.join(', ') : 'nobody listed'}`);
    }
}

async function main() {
    const action = process.argv[2];
    const project = keyProject();
    if (action === 'list') return list(project);
    const words = positional();
    const usage = 'usage: flagUsers.ts list | add <flag> <uid>... | remove <flag> <uid>... | share <flag>... <percent> --project <id> --reason "why"';
    if (arg('project') !== project) {
        console.error(`refused: this key is for '${project}'; pass --project ${project}`);
        process.exit(2);
    }
    if (action === 'share') {
        const value = Number(words[words.length - 1]);
        const flags = words.slice(0, -1);
        if (flags.length === 0 || !Number.isInteger(value)) { console.error(usage); process.exit(2); }
        await FeatureFlagService.applyEdit({
            percent: Object.fromEntries(flags.map(f => [f, value])),
            reason: arg('reason') ?? '', by: arg('by') ?? 'flagUsers.ts',
        });
        console.log(`project ${project}: ${flags.join(', ')} ${value > 0 ? `on for ${value}% of accounts` : 'share taken away'}`);
        return list(project);
    }
    const [flag, ...uids] = words;
    if (!['add', 'remove'].includes(action) || !flag || uids.length === 0) {
        console.error(usage);
        process.exit(2);
    }
    await FeatureFlagService.applyEdit({
        users: { [flag]: action === 'add' ? { add: uids } : { remove: uids } },
        reason: arg('reason') ?? '', by: arg('by') ?? 'flagUsers.ts',
    });
    console.log(`project ${project}: ${flag} ${action === 'add' ? 'on for' : 'no longer listed for'} ${uids.length} account(s)`);
    await list(project);
}

main().then(() => process.exit(0)).catch(e => { console.error(e?.message ?? e); process.exit(1); });
