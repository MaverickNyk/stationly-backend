/**
 * The one-time "What's new" screen an Android user sees after updating from
 * the first Android release (versionCode 2) to 2.0.
 *
 * Only a device that ran the v1 database migration ever shows it (the client
 * marks that moment in `V1Upgrade`), so a fresh install and every later update
 * never see it.
 *
 * iOS (from 1.2): the iPhone marks the same moment when it upgrades a 1.0/1.1
 * database (`IosV1Restamp`), and gets ITS OWN copy below, because an iPhone
 * user already had four stations, filters and widgets in 1.1. Same keys, so the
 * one shared screen reads either. iOS 1.1 has no code for these keys.
 *
 * Served so the words can change without a release; the app carries the same
 * copy as its fallback (`WhatsNewCopy` in composeApp). House rules for every
 * string here: no en or em dashes, no "donate", no coffee.
 */
export class WhatsNewService {

    static homeConfigKeys(env: NodeJS.ProcessEnv = process.env, platform?: string): Record<string, string> {
        if ((platform ?? '').trim().toLowerCase() === 'ios') return this.iosKeys(env);
        const show = (env.WHATS_NEW_V2_ENABLED ?? '').trim().toLowerCase() !== 'false';
        return {
            'whats_new.v2.show': String(show),
            'whats_new.v2.title': "What's new in Stationly",
            'whats_new.v2.subtitle': 'Your stations and widgets came across with you. Here is what changed.',
            // A JSON list so the number of rows can change without a release.
            // `icon` is a token the client maps to its own glyphs: boards,
            // filter, widget, sync, alert. An unknown token draws a plain dot.
            'whats_new.v2.items.json': JSON.stringify([
                {
                    icon: 'boards',
                    title: 'Up to four stations',
                    body: 'Keep a board for each station you use. Swipe between them, or see them all in a list.',
                },
                {
                    icon: 'filter',
                    title: 'Only the trains you want',
                    body: 'Filter a board to the destinations or stops you care about, and hide the rest.',
                },
                {
                    icon: 'widget',
                    title: 'A widget for each station',
                    body: 'Every widget on your home screen can show its own station.',
                },
                {
                    icon: 'sync',
                    title: 'The same boards everywhere',
                    body: 'Sign in on your phone and your iPhone or tablet, and your boards follow you.',
                },
            ]),
            'whats_new.v2.support':
                'Stationly is free, with no adverts and nothing locked away. ' +
                'It is kept running by the people who use it. If it makes your journey easier, ' +
                'you can support it here or from your profile, whenever suits you.',
            'whats_new.v2.cta': 'Support Stationly',
            'whats_new.v2.done': 'Got it',
        };
    }

    /**
     * The iPhone's What's new for 1.2 (updating from 1.0/1.1). Only what is
     * really new on an iPhone; everything 1.1 already had is left out.
     * Switch: shown only with WHATS_NEW_IOS_ENABLED=true; unset or anything
     * else hides it. Off (owner, 2026-12-08): 1.2 is too small an update for
     * the screen; turn it on for a bigger iPhone release. Draft copy (2026-11-30),
     * for the owner to read before release; it is served, so it can change
     * without one.
     */
    private static iosKeys(env: NodeJS.ProcessEnv): Record<string, string> {
        const show = (env.WHATS_NEW_IOS_ENABLED ?? '').trim().toLowerCase() === 'true';
        return {
            'whats_new.v2.show': String(show),
            'whats_new.v2.title': "What's new in Stationly",
            'whats_new.v2.subtitle': 'Thanks for updating. Here is what changed on your iPhone.',
            'whats_new.v2.items.json': JSON.stringify([
                {
                    icon: 'boards',
                    title: 'Bus stops that say where they go',
                    body: 'Each side of a bus stop now shows where its buses are heading, so the two are easy to tell apart.',
                },
                {
                    icon: 'filter',
                    title: 'Every train, in a steady order',
                    body: 'Platforms keep their place, and two trains leaving a minute apart both show.',
                },
                {
                    icon: 'sync',
                    title: 'Your boards, kept safe',
                    body: 'Adding a board on another device no longer disturbs the ones on this iPhone.',
                },
            ]),
            'whats_new.v2.support':
                'Stationly is free, with no adverts and nothing locked away. ' +
                'It is kept running by the people who use it. If it makes your journey easier, ' +
                'you can support it here or from your profile, whenever suits you.',
            'whats_new.v2.cta': 'Support Stationly',
            'whats_new.v2.done': 'Got it',
        };
    }
}
