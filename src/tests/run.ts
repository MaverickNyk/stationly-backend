/**
 * Regression tests for the shared prediction cache and the WebSocket fan-out hub.
 *
 * Deliberately dependency-free: a ~40-line runner over Node's `assert`, run with
 * the ts-node already in devDependencies. Adding jest/vitest to a repo with no
 * existing test setup is a bigger decision than these tests are worth, and the
 * value here is having ANY regression protection on two modules that currently
 * have none.
 *
 *     npm test
 *
 * Covers the invariants that are (a) load-bearing and (b) silent when broken —
 * single-flight, out-of-order rejection, the REST/stream metric split, room
 * cleanup, and the register-idempotency that protects the routing table.
 *
 * Nothing here imports stationStreamServer: that pulls in config/firebase, which
 * initialises the Admin SDK and needs real credentials. The hub is where the
 * logic worth testing lives; the server is thin protocol glue over it.
 *
 * StreamPrefetch is the exception — it reaches config/firebase transitively via
 * DataCacheService and StationController. That turns out to be safe: the Admin
 * SDK's initializeApp() and firestore() are lazy, so nothing connects or
 * authenticates at import time. Both of its edges are stubbed below, so no test
 * here touches Firestore, SQLite or TfL.
 */
import assert from 'assert';
import type { WebSocket } from 'ws';
import { PredictionCache } from '../services/predictionCache';
import { StationStreamHub } from '../services/stationStreamHub';
import { StreamPrefetch } from '../services/streamPrefetch';
import { LineStatusStreamHub } from '../services/lineStatusStreamHub';
import { DataCacheService } from '../services/dataCacheService';
import { LineController } from '../controllers/lineController';
import { StationController } from '../controllers/stationController';
import { TflApiClient, UnknownStationError, TflUnavailableError } from '../client/TflApiClient';
import { compassFromPlatformName, learnSigns, mergeSigns, fallbackCompass, compassDirection, DirectionSignService } from '../services/directionSignService';
import { directionInference, TubeDlrBusTramMixPredictionSource } from '../services/predictionSources/TubeDlrBusTramMixPredictionSource';
import { resolveRowDirections, routeDirectionAhead } from '../services/predictionSources/predictionUtils';
import { encodeRouteForFirestore } from '../utils/routeEncoding';
import { RouteRefreshService, routeContent, boardingIndex } from '../services/routeRefreshService';
import { StationPredictionResponse } from '../models';
import { DeviceLifecycleService } from '../services/deviceLifecycleService';
import { UserFcmTokenService } from '../services/userFcmTokenService';
import { UserService, PROTECTED_PROFILE_FIELDS, projectSupportMoneyForClient, readSupportMoneyEntries } from '../services/userService';
import { verifyStripeSignature, signPayloadForTest } from '../utils/stripeSignature';
import { SupportMoneyConfigService, SupportMoneyCardConfig } from '../services/supportMoneyConfigService';
import { SupportMoneyStatsService, londonMonth, txnSource } from '../services/supportMoneyStatsService';
import { WhatsNewService } from '../services/whatsNewService';
import { ReviewAskService } from '../services/reviewAskService';
import {
    SupportMoneyService, StripeEventLedger, txnIdFor, isUsableUid,
} from '../services/supportMoneyService';
import { SubscriptionService } from '../services/subscriptionService';
import { UserRevLedger } from '../services/userRevLedger';
import { UserDeviceService } from '../services/userDeviceService';
import { DevicePushService } from '../services/devicePushService';
import { LocalDbService } from '../services/localDbService';
import { EmailService } from '../services/emailService';
import { SupportReceiptService } from '../services/supportReceipt/supportReceiptService';
import { paymentEntry, safePaidAt, railOf, stripeKindOf, googleKindOf, appleKindOf, PAYMENTS_COLLECTION, londonMonth as ledgerMonth } from '../services/supportPayments';
import { buildReceipt, receiptNumber } from '../services/supportReceipt/receiptModel';
import { LinePaletteService } from '../services/linePaletteService';
import {
    AppReleaseService, ReleasePolicy, compareVersions, isVersionBelow, parseClientIdentity,
} from '../services/appReleaseService';
import {
    evaluateRequest, enforcementEnabled, EXEMPT_PREFIXES,
} from '../middleware/versionGateMiddleware';
import { SduiService } from '../services/sduiService';
import { LineIconService } from '../services/lineIconService';
import { RELEASE_FLAGS } from '../services/sessionMaintenanceService';
import { db, auth } from '../config/firebase';
import { sanitizeDisplayName, getGreetingName, formatModeLabel } from '../utils/formatters';
import { buildSpecs, buildPublicSpec } from '../config/openapi';
import { buildPlatformOverview, aggregateUsage, summariseSupportTxns, paymentPlatform, AdminInsightsService } from '../admin/adminInsightsService';

// ─── tiny runner ─────────────────────────────────────────────────────────────

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];
const test = (name: string, fn: TestFn) => tests.push({ name, fn });

async function main(): Promise<void> {
    // No test may reach the real monthly-total collection. The webhook tests
    // run the web-donation path end to end, and with credentials on the
    // machine that wrote a fake payment into staging's support_money_txns
    // (2026-11-26). Tests that need a reader or writer install their own and
    // restore these.
    SupportMoneyStatsService.reader = async () => [];
    // The same for the website's donation record: the webhook tests drive the
    // web path end to end and used to write fake `web_donations` rows into
    // whatever project the local key points at. The anonymous-donation test
    // installs its own recorder and restores this one.
    SupportMoneyService.recordWebDonation = async () => ({ isNew: true });
    // And no test sends a real receipt through Resend or claims one in Firestore.
    // Tests that check a receipt was asked for spy on SupportReceiptService.request.
    SupportReceiptService.enabled = false;

    let passed = 0;
    const failures: Array<{ name: string; err: unknown }> = [];

    for (const { name, fn } of tests) {
        try {
            // Both modules are process-global statics, so without this a leaked
            // room or a stray counter from one test shows up as a failure in an
            // unrelated one — which is exactly how the register-idempotency bug
            // presented before it was fixed.
            PredictionCache.reset();
            StationStreamHub.closeAll();
            StreamPrefetch.reset();
            LineStatusStreamHub.reset();
            await fn();
            passed++;
            console.log(`  ✓ ${name}`);
        } catch (err) {
            failures.push({ name, err });
            console.log(`  ✗ ${name}`);
        }
    }

    console.log(`\n${passed}/${tests.length} passed`);
    if (failures.length) {
        for (const { name, err } of failures) {
            console.log(`\n─── ${name}\n${err instanceof Error ? err.stack : String(err)}`);
        }
        process.exit(1);
    }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

const payload = (id: string, lut: string): StationPredictionResponse =>
    ({ id, name: id, lut, lines: {} } as StationPredictionResponse);

const ISO_NOW = new Date().toISOString();
const ISO_OLDER = new Date(Date.now() - 60_000).toISOString();
const ISO_NEWER = new Date(Date.now() + 60_000).toISOString();

/** Minimal stand-in for a ws socket — only the members the hub actually touches. */
function fakeSocket(): WebSocket & { sent: string[]; closed: boolean } {
    const s = {
        readyState: 1, // WebSocket.OPEN
        sent: [] as string[],
        closed: false,
        send(frame: string) { s.sent.push(frame); },
        ping() { /* no-op */ },
        terminate() { s.closed = true; },
        close() { s.closed = true; },
    };
    return s as unknown as WebSocket & { sent: string[]; closed: boolean };
}

// ─── PredictionCache ─────────────────────────────────────────────────────────

test('a mode label: DLR is initials, the Elizabeth line as TfL writes it, the rest are words', () => {
    assert.deepStrictEqual(['dlr', 'tube', 'overground', 'elizabeth-line', 'bus', 'river-bus', ''].map(formatModeLabel),
        ['DLR', 'Tube', 'Overground', 'Elizabeth line', 'Bus', 'River Bus', '']);
});

test('getFresh misses on an empty cache and counts a restMiss', () => {
    assert.strictEqual(PredictionCache.getFresh('940GZZDLTWG'), undefined);
    assert.strictEqual(PredictionCache.stats().restMisses, 1);
});

test('set then getFresh serves the payload and counts a restHit', () => {
    PredictionCache.set('940GZZDLTWG', payload('940GZZDLTWG', ISO_NOW), 'syncer');
    assert.strictEqual(PredictionCache.getFresh('940GZZDLTWG')?.id, '940GZZDLTWG');
    assert.strictEqual(PredictionCache.stats().restHits, 1);
});

test('a lapsed entry is not served and counts as a staleMiss, not a miss', () => {
    PredictionCache.set('940GZZDLTWG', payload('940GZZDLTWG', ISO_NOW), 'syncer');
    // -1 forces "older than the window" without sleeping.
    assert.strictEqual(PredictionCache.getFresh('940GZZDLTWG', -1), undefined);
    const s = PredictionCache.stats();
    assert.strictEqual(s.restStaleMisses, 1);
    assert.strictEqual(s.restMisses, 0);
});

test('getLatest serves a lapsed entry at any age — the stream contract', () => {
    PredictionCache.set('940GZZDLTWG', payload('940GZZDLTWG', ISO_OLDER), 'syncer');
    assert.strictEqual(PredictionCache.getLatest('940GZZDLTWG')?.id, '940GZZDLTWG');
    assert.strictEqual(PredictionCache.stats().streamHits, 1);
});

test('an older lut is rejected; a newer one is accepted', () => {
    assert.strictEqual(PredictionCache.set('X', payload('X', ISO_NOW), 'syncer'), true);
    assert.strictEqual(PredictionCache.set('X', payload('X', ISO_OLDER), 'syncer'), false);
    assert.strictEqual(PredictionCache.set('X', payload('X', ISO_NEWER), 'syncer'), true);
    assert.strictEqual(PredictionCache.stats().rejectedOutOfOrder, 1);
    assert.strictEqual(PredictionCache.getLatest('X')?.lut, ISO_NEWER);
});

test('re-storing the identical payload counts as one write, not two', () => {
    // The REST path stores the same object twice — once via broadcast() inside
    // fetchPredictionsFromTfl, once when getOrFetch resolves — which made
    // writes.rest read 2x reality.
    const p = payload('A', ISO_NOW);
    assert.strictEqual(PredictionCache.set('A', p, 'rest'), true);
    assert.strictEqual(PredictionCache.set('A', p, 'rest'), true, 'must still report accepted');
    assert.strictEqual(PredictionCache.stats().writes.rest, 1, 'one fetch is one write');
});

test('a TfL-404 is remembered, counted, and expires', () => {
    PredictionCache.markUnknown('DEADID');
    assert.strictEqual(PredictionCache.isUnknown('DEADID'), true);
    assert.strictEqual(PredictionCache.stats().negativeHits, 1);

    PredictionCache.markUnknown('GONE', -1); // TTL already elapsed
    assert.strictEqual(PredictionCache.isUnknown('GONE'), false, 'expired entries drop on read');
    assert.strictEqual(PredictionCache.stats().unknownIds, 1);
});

test('an unparseable lut never blocks a write', () => {
    PredictionCache.set('X', payload('X', ISO_NOW), 'syncer');
    assert.strictEqual(PredictionCache.set('X', payload('X', 'not-a-date'), 'syncer'), true);
    assert.strictEqual(PredictionCache.stats().rejectedOutOfOrder, 0);
});

test('the Station_ topic prefix normalises to the bare naptanId', () => {
    PredictionCache.set('Station_940GZZDLTWG', payload('940GZZDLTWG', ISO_NOW), 'syncer');
    assert.ok(PredictionCache.getFresh('940GZZDLTWG'), 'bare id should hit');
    assert.strictEqual(PredictionCache.stats().size, 1, 'must not keep two entries');
});

test('single-flight: concurrent misses share ONE fetch', async () => {
    let calls = 0;
    const fetcher = async () => { calls++; await new Promise(r => setTimeout(r, 10)); return payload('Y', ISO_NOW); };

    const results = await Promise.all(Array.from({ length: 5 }, () => PredictionCache.getOrFetch('Y', fetcher)));

    assert.strictEqual(calls, 1, 'TfL should be called once, not five times');
    assert.strictEqual(PredictionCache.stats().coalesced, 4);
    for (const r of results) assert.strictEqual(r.id, 'Y');
});

test('a failed fetch does not poison the station — the next caller retries', async () => {
    await assert.rejects(PredictionCache.getOrFetch('Z', async () => { throw new Error('TfL 429'); }));
    // Must not inherit the rejected promise forever.
    const ok = await PredictionCache.getOrFetch('Z', async () => payload('Z', ISO_NOW));
    assert.strictEqual(ok.id, 'Z');
});

test('getOrFetch writes back, tagged as a rest write', async () => {
    await PredictionCache.getOrFetch('W', async () => payload('W', ISO_NOW));
    const s = PredictionCache.stats();
    assert.strictEqual(s.writes.rest, 1);
    assert.strictEqual(s.writes.syncer, 0);
    assert.ok(PredictionCache.getFresh('W'), 'the fetched value should now be cached');
});

test('stream reads are excluded from restHitRate', () => {
    PredictionCache.set('A', payload('A', ISO_NOW), 'syncer');
    PredictionCache.getFresh('A');            // 1 REST hit
    PredictionCache.getFresh('B');            // 1 REST miss
    for (let i = 0; i < 50; i++) PredictionCache.getLatest('A'); // stream reads

    const s = PredictionCache.stats();
    assert.strictEqual(s.restHitRate, 0.5, 'must stay 1 hit / 2 REST reads');
    assert.strictEqual(s.streamHits, 50, 'stream reads still counted separately');
});

test('sweep drops entries past retainForMs', () => {
    PredictionCache.set('A', payload('A', ISO_NOW), 'syncer');
    PredictionCache.configure({ retainForMs: -1 }); // everything is past retention
    assert.strictEqual(PredictionCache.sweep(), 1);
    assert.strictEqual(PredictionCache.stats().size, 0);
    PredictionCache.configure({ retainForMs: 10 * 60_000 }); // restore the default
});

test('maxEntries evicts the oldest entry', () => {
    PredictionCache.configure({ maxEntries: 2 });
    PredictionCache.set('first', payload('first', ISO_NOW), 'syncer');
    PredictionCache.set('second', payload('second', ISO_NOW), 'syncer');
    PredictionCache.set('third', payload('third', ISO_NOW), 'syncer');

    assert.strictEqual(PredictionCache.stats().size, 2);
    assert.strictEqual(PredictionCache.getLatest('first'), undefined, 'oldest should go');
    assert.ok(PredictionCache.getLatest('third'), 'newest should stay');
    PredictionCache.configure({ maxEntries: 500 }); // restore the default
});

// ─── StationStreamHub ────────────────────────────────────────────────────────

test('broadcast reaches subscribers and only subscribers', () => {
    const watcher = fakeSocket();
    const bystander = fakeSocket();
    StationStreamHub.register(watcher, 'uid-1');
    StationStreamHub.register(bystander, 'uid-2');
    StationStreamHub.subscribe(watcher, ['940GZZDLTWG']);

    const sent = StationStreamHub.broadcast('940GZZDLTWG', payload('940GZZDLTWG', ISO_NOW), 'syncer');

    assert.strictEqual(sent, 1);
    assert.strictEqual(watcher.sent.length, 1);
    assert.strictEqual(bystander.sent.length, 0);
    assert.ok(watcher.sent[0].includes('"type":"update"'));

    StationStreamHub.unregister(watcher);
    StationStreamHub.unregister(bystander);
});

test('the Station_ prefix routes to bare-id subscribers', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['940GZZDLTWG']);

    StationStreamHub.broadcast('Station_940GZZDLTWG', payload('940GZZDLTWG', ISO_NOW), 'syncer');

    assert.strictEqual(sock.sent.length, 1);
    StationStreamHub.unregister(sock);
});

test('broadcast returns -1 and sends nothing when the payload is out-of-order', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['S']);

    StationStreamHub.broadcast('S', payload('S', ISO_NOW), 'syncer');
    const second = StationStreamHub.broadcast('S', payload('S', ISO_OLDER), 'syncer');

    assert.strictEqual(second, -1, 'callers distinguish this from "0 sockets"');
    assert.strictEqual(sock.sent.length, 1, 'must not re-broadcast older data');
    StationStreamHub.unregister(sock);
});

test('unregister removes the socket from every room it joined', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['A', 'B', 'C']);
    assert.strictEqual(StationStreamHub.stats().rooms, 3);

    StationStreamHub.unregister(sock);

    assert.strictEqual(StationStreamHub.stats().rooms, 0, 'empty rooms must be deleted, not left behind');
    assert.strictEqual(StationStreamHub.stats().connections, 0);
});

test('unsubscribe drops the room once its last subscriber leaves', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['A']);
    StationStreamHub.unsubscribe(sock, ['A']);

    assert.strictEqual(StationStreamHub.stats().rooms, 0);
    assert.strictEqual(StationStreamHub.broadcast('A', payload('A', ISO_NOW), 'syncer'), 0);
    StationStreamHub.unregister(sock);
});

test('register is idempotent — a second call must not wipe the station set', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['A']);

    StationStreamHub.register(sock, 'uid'); // e.g. a racing second auth frame
    StationStreamHub.unregister(sock);

    // If the second register had installed a fresh empty state, unregister
    // would have had nothing to iterate and room 'A' would be stranded.
    assert.strictEqual(StationStreamHub.stats().rooms, 0, 'routing table must not leak');
});

test('subscriptions past the per-client limit are reported, not silently dropped', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');

    const ids = Array.from({ length: 30 }, (_, i) => `STN${i}`);
    const { subscribed, rejected } = StationStreamHub.subscribe(sock, ids);

    assert.strictEqual(subscribed.length, 25);
    assert.strictEqual(rejected.length, 5);
    StationStreamHub.unregister(sock);
});

test('re-sending an existing subscription at the limit is idempotent', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');

    const ids = Array.from({ length: 25 }, (_, i) => `STN${i}`);
    StationStreamHub.subscribe(sock, ids);
    const again = StationStreamHub.subscribe(sock, ids);

    assert.strictEqual(again.rejected.length, 0, 'already-subscribed ids must not be rejected');
    assert.strictEqual(again.subscribed.length, 25);
    assert.strictEqual(StationStreamHub.stats().rooms, 25);
    StationStreamHub.unregister(sock);
});

test('a snapshot costs exactly one stream read', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    PredictionCache.set('A', payload('A', ISO_NOW), 'syncer');

    const { subscribed } = StationStreamHub.subscribe(sock, ['A']);
    for (const id of subscribed) StationStreamHub.snapshotFrame(id);

    // Regression: subscribe() used to pre-test the cache with its own
    // getLatest, making streamHits exactly 2x reality.
    assert.strictEqual(PredictionCache.stats().streamHits, 1);
    StationStreamHub.unregister(sock);
});

test('snapshotFrame returns undefined when the cache holds nothing', () => {
    assert.strictEqual(StationStreamHub.snapshotFrame('NOPE'), undefined);
    assert.strictEqual(PredictionCache.stats().streamMisses, 1);
});

test('the update frame is serialised once and shared by every socket', () => {
    const a = fakeSocket();
    const b = fakeSocket();
    StationStreamHub.register(a, 'uid-a');
    StationStreamHub.register(b, 'uid-b');
    StationStreamHub.subscribe(a, ['A']);
    StationStreamHub.subscribe(b, ['A']);

    const sent = StationStreamHub.broadcast('A', payload('A', ISO_NOW), 'syncer');

    assert.strictEqual(sent, 2);
    assert.strictEqual(a.sent[0], b.sent[0], 'both sockets should get the identical string');
    StationStreamHub.unregister(a);
    StationStreamHub.unregister(b);
});

test('a closed socket is skipped rather than throwing mid-fan-out', () => {
    const live = fakeSocket();
    const dead = fakeSocket();
    StationStreamHub.register(live, 'uid-1');
    StationStreamHub.register(dead, 'uid-2');
    StationStreamHub.subscribe(live, ['A']);
    StationStreamHub.subscribe(dead, ['A']);
    (dead as any).readyState = 3; // CLOSED

    assert.strictEqual(StationStreamHub.broadcast('A', payload('A', ISO_NOW), 'syncer'), 1);
    assert.strictEqual(dead.sent.length, 0);

    StationStreamHub.unregister(live);
    StationStreamHub.unregister(dead);
});

test('a socket that misses two pings is terminated', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');

    StationStreamHub.sweep();              // arms awaitingPong
    assert.strictEqual(sock.closed, false);
    StationStreamHub.sweep();              // no pong arrived → terminate
    assert.strictEqual(sock.closed, true);

    StationStreamHub.unregister(sock);
});

test('a pong clears the strike so the socket survives', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');

    StationStreamHub.sweep();
    StationStreamHub.markPong(sock);
    StationStreamHub.sweep();

    assert.strictEqual(sock.closed, false);
    StationStreamHub.unregister(sock);
});

// ─── negative cache, end to end ──────────────────────────────────────────────

test('a dead id costs ONE TfL call; repeats are refused from memory', async () => {
    // Stub the one TfL edge an unknown id reaches. Permanent for the rest of
    // the run — no later test calls TfL (StreamPrefetch tests stub the whole
    // controller anyway).
    let calls = 0;
    (TflApiClient as any).getArrivalsForStation = async (id: string) => {
        calls++;
        throw new UnknownStationError(id);
    };

    await assert.rejects(StationController.fetchPredictions('910GNOWHERE'), UnknownStationError);
    assert.strictEqual(PredictionCache.isUnknown('910GNOWHERE'), true, 'the 404 must be remembered');

    await assert.rejects(StationController.fetchPredictions('910GNOWHERE'), UnknownStationError);
    assert.strictEqual(calls, 1, 'the repeat must be served by the negative cache, not TfL');
});

test('a TfL outage never overwrites good cached data', async () => {
    // The bug this pins: on a TfL 5xx the arrivals call used to flatten to [],
    // an empty board was built with a FRESH lut, and that was cached (beating
    // the ordering guard, since its timestamp was newest) and broadcast — so one
    // failed fetch replaced a good board with "no service" for every subscriber.
    const good = payload('940GZZLUOXC', ISO_NOW);
    PredictionCache.set('940GZZLUOXC', good, 'rest');

    // Force the entry past its REST freshness window so the fetch is actually
    // attempted, while it stays RETAINED — exactly the state an outage finds.
    PredictionCache.configure({ freshForMs: -1 });
    (TflApiClient as any).getArrivalsForStation = async (id: string) => {
        throw new TflUnavailableError(id, 'connect ETIMEDOUT');
    };

    try {
        await assert.rejects(
            StationController.fetchPredictions('940GZZLUOXC', false),
            TflUnavailableError,
            'an unreachable upstream must surface, not masquerade as an empty board',
        );

        assert.strictEqual(
            PredictionCache.getLatest('940GZZLUOXC'),
            good,
            'the previously-good payload must survive the failed fetch',
        );
        // A network failure is a fact about the network, not the station.
        // Blacklisting here would take out every station an outage touched.
        assert.strictEqual(PredictionCache.isUnknown('940GZZLUOXC'), false);
    } finally {
        PredictionCache.configure({ freshForMs: 60_000 });
    }
});

// ─── StreamPrefetch ──────────────────────────────────────────────────────────

/**
 * Stub both edges of the prefetch path: station existence (normally the
 * SQLite-backed station cache) and the fetch itself (normally a live TfL call).
 *
 * Both are statics on imported classes, so assigning to them is seen by
 * StreamPrefetch without needing any injection seam in production code. Not
 * restored afterwards — these are the only tests that touch either class, and
 * they run last.
 *
 * Returns the array of naptanIds the fetcher was actually called with, which is
 * the assertion that matters: everything here is ultimately about what does and
 * does not reach TfL.
 */
function stubPrefetch(opts: {
    known?: (naptanId: string) => boolean;
    fetch?: (naptanId: string) => Promise<StationPredictionResponse>;
} = {}): string[] {
    const calls: string[] = [];
    (DataCacheService as any).getStationById = (id: string) =>
        (opts.known ? opts.known(id) : true) ? { id } : undefined;
    (StationController as any).fetchPredictions = (id: string) => {
        calls.push(id);
        return opts.fetch ? opts.fetch(id) : Promise.resolve(payload(id, ISO_NOW));
    };
    return calls;
}

const ids = (n: number, prefix = 'S') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

test('a naptanId absent from the local station table never reaches TfL', () => {
    const calls = stubPrefetch({ known: (id) => id !== 'ASDF1' });
    const sock = fakeSocket();

    const { unknown } = StreamPrefetch.request(sock, ['940GZZDLTWG', 'ASDF1'], () => { });

    assert.deepStrictEqual(unknown, ['ASDF1'], 'the client must be told which id was junk');
    assert.deepStrictEqual(calls, ['940GZZDLTWG'], 'a junk id must not become an outbound TfL call');
});

test('a socket cannot exceed its prefetch budget however it splits the requests', () => {
    const calls = stubPrefetch({ fetch: () => new Promise(() => { }) }); // never settles
    const sock = fakeSocket();

    // 25 + 25 across two subscribes — under the per-subscribe cap both times,
    // which is exactly the loop the concurrent subscription limit cannot catch.
    const first = StreamPrefetch.request(sock, ids(25, 'A'), () => { });
    const second = StreamPrefetch.request(sock, ids(25, 'B'), () => { });

    assert.strictEqual(first.throttled.length, 0, 'the first 25 are within budget');
    assert.strictEqual(second.throttled.length, 10, '40 allowed per window, so 10 of the next 25 are refused');
    assert.strictEqual(calls.length + StreamPrefetch.stats().queued, 40, 'exactly the budget may be admitted');
});

test('a separate socket gets its own budget', () => {
    stubPrefetch({ fetch: () => new Promise(() => { }) });
    const greedy = fakeSocket();
    const innocent = fakeSocket();

    StreamPrefetch.request(greedy, ids(50, 'A'), () => { });
    const { throttled } = StreamPrefetch.request(innocent, ids(5, 'B'), () => { });

    assert.strictEqual(throttled.length, 0, 'one abusive socket must not throttle everyone else');
});

test('outbound TfL fetches are capped, and the queue drains as slots free', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls = stubPrefetch({ fetch: async (id) => { await gate; return payload(id, ISO_NOW); } });
    const sock = fakeSocket();

    StreamPrefetch.request(sock, ids(20), () => { });

    assert.strictEqual(calls.length, 4, 'must not fire all 20 at TfL at once');
    assert.strictEqual(StreamPrefetch.stats().active, 4);
    assert.strictEqual(StreamPrefetch.stats().queued, 16);

    release();
    for (let i = 0; i < 200 && StreamPrefetch.stats().queued > 0; i++) {
        await new Promise((r) => setImmediate(r));
    }
    assert.strictEqual(calls.length, 20, 'every queued station must eventually be fetched');
});

test('two sockets cold on the same station share ONE TfL fetch', () => {
    const calls = stubPrefetch({ fetch: () => new Promise(() => { }) });
    const a = fakeSocket();
    const b = fakeSocket();

    StreamPrefetch.request(a, ['940GZZDLTWG'], () => { });
    StreamPrefetch.request(b, ['940GZZDLTWG'], () => { });

    // The second socket is still served — it is in the room, so the in-flight
    // fetch's broadcast reaches it — but it must not cost a second slot.
    assert.deepStrictEqual(calls, ['940GZZDLTWG']);
});

test('a shared in-flight failure notifies EVERY waiting socket', async () => {
    // Regression guard: with a bare pending Set only the FIRST requester's
    // callback survived, so a TfL-404 on a shared cold station left every later
    // subscriber holding a dead subscription with no unknown_station frame to
    // explain it.
    stubPrefetch({ fetch: async (id) => { throw new UnknownStationError(id); } });
    const a = fakeSocket();
    const b = fakeSocket();
    const notified: string[] = [];

    StreamPrefetch.request(a, ['940GZZDLTWG'], (_id, permanent) => notified.push(`a:${permanent}`));
    StreamPrefetch.request(b, ['940GZZDLTWG'], (_id, permanent) => notified.push(`b:${permanent}`));

    for (let i = 0; i < 50 && notified.length < 2; i++) {
        await new Promise((r) => setImmediate(r));
    }
    assert.deepStrictEqual(notified.sort(), ['a:true', 'b:true']);
});

test('a failed fetch notifies the requesting socket rather than dying silently', async () => {
    stubPrefetch({ fetch: async () => { throw new Error('TfL 503'); } });
    const sock = fakeSocket();
    const notified: Array<[string, boolean]> = [];

    StreamPrefetch.request(sock, ['940GZZDLTWG'], (id, permanent) => notified.push([id, permanent]));

    for (let i = 0; i < 50 && notified.length === 0; i++) {
        await new Promise((r) => setImmediate(r));
    }
    // A 503 is the service, not the id: reported as TRANSIENT so the client
    // keeps the subscription and the board fills on the next push.
    assert.deepStrictEqual(notified, [['940GZZDLTWG', false]]);
    assert.strictEqual(StreamPrefetch.stats().failed, 1);
    assert.strictEqual(StreamPrefetch.stats().rejectedByTfl, 0);
});

test('a station TfL 404s is reported as permanent, not as a transient failure', async () => {
    // The case the local table CANNOT catch: an id we still list, but which TfL
    // has retired or renamed. Miscategorising it would leave the client retrying
    // a dead station forever.
    stubPrefetch({ fetch: async (id) => { throw new UnknownStationError(id); } });
    const sock = fakeSocket();
    const notified: Array<[string, boolean]> = [];

    StreamPrefetch.request(sock, ['940GZZDLTWG'], (id, permanent) => notified.push([id, permanent]));

    for (let i = 0; i < 50 && notified.length === 0; i++) {
        await new Promise((r) => setImmediate(r));
    }
    assert.deepStrictEqual(notified, [['940GZZDLTWG', true]]);
    assert.strictEqual(StreamPrefetch.stats().rejectedByTfl, 1);
});

// ─── LineStatusStreamHub ─────────────────────────────────────────────────────

const status = (id: string, severity: string) =>
    ({ id, name: id, statusSeverityDescription: severity, mode: 'tube', lastUpdatedTime: Date.now() });

test('a line status reaches subscribers and only subscribers', () => {
    const watcher = fakeSocket();
    const bystander = fakeSocket();
    LineStatusStreamHub.subscribe(watcher, ['victoria']);
    LineStatusStreamHub.subscribe(bystander, ['central']);

    const sent = LineStatusStreamHub.broadcast('victoria', status('victoria', 'Good Service'));

    assert.strictEqual(sent, 1);
    assert.strictEqual(watcher.sent.length, 1);
    assert.strictEqual(bystander.sent.length, 0, 'a line room must not leak to other lines');
    const frame = JSON.parse(watcher.sent[0]);
    assert.strictEqual(frame.type, 'update');
    assert.strictEqual(frame.line, 'victoria', 'line frames key on `line`, not `station`');
});

test('an identical status is suppressed rather than re-sent', () => {
    // Guards a GUARANTEED duplicate: refreshLineStatusesFromTfl writes to
    // Firestore, and that write echoes back through this instance's own
    // snapshot listener, calling setLineStatus a second time with the same data.
    const sock = fakeSocket();
    LineStatusStreamHub.subscribe(sock, ['victoria']);
    const payload = status('victoria', 'Good Service');

    assert.strictEqual(LineStatusStreamHub.broadcast('victoria', payload), 1);
    assert.strictEqual(LineStatusStreamHub.broadcast('victoria', { ...payload }), -1, 'echo must be suppressed');
    assert.strictEqual(sock.sent.length, 1, 'the client must see the change once');
    assert.strictEqual(LineStatusStreamHub.stats().suppressedDuplicates, 1);
});

test('a genuine status change after a suppressed echo still gets through', () => {
    const sock = fakeSocket();
    LineStatusStreamHub.subscribe(sock, ['victoria']);
    const good = status('victoria', 'Good Service');

    LineStatusStreamHub.broadcast('victoria', good);
    LineStatusStreamHub.broadcast('victoria', { ...good });          // echo
    LineStatusStreamHub.broadcast('victoria', status('victoria', 'Severe Delays'));

    assert.strictEqual(sock.sent.length, 2, 'suppression must not swallow a real change');
    assert.strictEqual(JSON.parse(sock.sent[1]).payload.statusSeverityDescription, 'Severe Delays');
});

test('forget() frees every line room the socket joined', () => {
    // The leak this guards is specific to this hub: it has no lifecycle of its
    // own, so it is only cleaned because the socket's close handler calls it.
    const sock = fakeSocket();
    LineStatusStreamHub.subscribe(sock, ['victoria', 'central', 'northern']);
    assert.strictEqual(LineStatusStreamHub.stats().rooms, 3);

    LineStatusStreamHub.forget(sock);

    assert.strictEqual(LineStatusStreamHub.stats().rooms, 0, 'empty rooms must be deleted, not left behind');
    assert.strictEqual(LineStatusStreamHub.stats().subscribers, 0);
    assert.strictEqual(LineStatusStreamHub.broadcast('victoria', status('victoria', 'Minor Delays')), 0);
});

test('unsubscribe drops the room once its last subscriber leaves', () => {
    const sock = fakeSocket();
    LineStatusStreamHub.subscribe(sock, ['victoria']);
    LineStatusStreamHub.unsubscribe(sock, ['victoria']);

    assert.strictEqual(LineStatusStreamHub.stats().rooms, 0);
    assert.strictEqual(LineStatusStreamHub.stats().subscribers, 0);
});

test('re-subscribing at the line limit is idempotent, and excess is reported', () => {
    const sock = fakeSocket();
    const many = Array.from({ length: 35 }, (_, i) => `line-${i}`);

    const first = LineStatusStreamHub.subscribe(sock, many);
    assert.strictEqual(first.subscribed.length, 30);
    assert.strictEqual(first.rejected.length, 5, 'over-limit lines are reported, not silently dropped');

    const again = LineStatusStreamHub.subscribe(sock, many.slice(0, 30));
    assert.strictEqual(again.rejected.length, 0, 're-sending an existing list must not trip the limit');
});

test('writes are attributed by producer, so a dead Syncer push is visible', () => {
    // The Syncer's push is the ONLY live source of line status. If it stops,
    // the TfL fallback keeps the cache warm and nothing looks broken — a flat
    // writes.syncer is the only signal, so it must actually be tracked.
    LineStatusStreamHub.broadcast('victoria', status('victoria', 'Good Service'), 'syncer');
    LineStatusStreamHub.broadcast('central', status('central', 'Minor Delays'), 'tfl');

    assert.deepStrictEqual(LineStatusStreamHub.stats().writes, { syncer: 1, tfl: 1 });
});

// (The root-collection `DeviceRegistryService` and its DeviceLifecycleService
// tests were deleted with the service. Addressing a device for push is now
// `UserDeviceService` + `DevicePushService.resolveAudience`, and RELEASING one
// is no longer a separate step at all — the device row IS the session, so
// `endSession`'s transaction deletes the push address atomically with it.
//
// What survives from that suite is the one rule the merge could not absorb, and
// it is kept below: the legacy `fcm_tokens` store is keyed by TOKEN and carries
// no device id, so it can only be purged on the last device out.)

test('the legacy FCM purge fires ONLY when the last device signs out', async () => {
    // All-or-nothing by necessity, and the reason must not be lost: the frozen
    // APK's `/user/fcm/register` never sent a deviceId and never will, so the
    // backend cannot tell which token document belongs to the device that just
    // left. Purging on any single logout would mute push on the user's OTHER
    // phones — including the `reason=deleted` signal that tells a client to tear
    // its session down.
    const anyFcm = UserFcmTokenService as any;
    const saved = anyFcm.purgeAllForUid;
    const purged: string[] = [];
    anyFcm.purgeAllForUid = async (uid: string) => { purged.push(uid); return 1; };
    try {
        await DeviceLifecycleService.release('uid-1', 'device-A', false);
        assert.deepStrictEqual(purged, [], 'another device is still signed in');

        await DeviceLifecycleService.release('uid-1', 'device-B', true);
        assert.deepStrictEqual(purged, ['uid-1']);
    } finally { anyFcm.purgeAllForUid = saved; }
});

test('a failing FCM purge never throws out of release', async () => {
    // `release` is awaited by `logOut`, whose 200 the client reads as "this
    // device is signed out everywhere it matters". A throw here would turn a
    // best-effort cleanup into a failed logout.
    const anyFcm = UserFcmTokenService as any;
    const saved = anyFcm.purgeAllForUid;
    anyFcm.purgeAllForUid = async () => { throw new Error('firestore unavailable'); };
    try {
        await DeviceLifecycleService.release('uid-1', 'device-A', true);
    } finally { anyFcm.purgeAllForUid = saved; }
});
/**
 * Run [body] with `db.runTransaction` swapped for one fake SUBSCRIPTION registry
 * document (`metadata/subscribed_stations`) — not the retired device registry.
 */
async function withRegistry(
    stored: { stationCounts?: Record<string, number>; lastUpdatedTime?: number } | null,
    body: (written: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
    const written: Record<string, unknown>[] = [];
    const anyDb = db as any;
    const saved = anyDb.runTransaction;

    anyDb.runTransaction = async (fn: (tx: unknown) => Promise<void>) => {
        await fn({
            get: async () => ({ exists: stored !== null, data: () => stored ?? undefined }),
            update: (_ref: unknown, patch: Record<string, unknown>) => { written.push(patch); },
            set: (_ref: unknown, doc: Record<string, unknown>) => { written.push(doc); },
        });
    };
    try { await body(written); } finally { anyDb.runTransaction = saved; }
}

// (The `isSessionLive` tests were deleted with the predicate. It answered the
// 90-day TTL question against ISO strings in the retired `users.sessions` map;
// the merged device row stores epoch ms and `UserDeviceService.isRowLive` is
// its replacement — covered by its own tests above, INCLUDING the detached-
// receiver case, which is the trap that survives the move.)

test('reconcileCounts skips entirely when the registry moved during the scan', async () => {
    await withRegistry({ stationCounts: { A: 1 }, lastUpdatedTime: 5_000 }, async written => {
        // Baseline BEFORE the stored stamp: somebody wrote the registry after
        // this run's snapshot was taken, so the snapshot is stale and acting on
        // it could undo their increment.
        const r = await SubscriptionService.reconcileCounts({ A: 9 }, 4_000);
        assert.strictEqual(r.skippedDueToRace, true);
        assert.deepStrictEqual(written, []);
    });
});

test('reconcileCounts refuses to drain a non-empty registry from an empty target', async () => {
    await withRegistry({ stationCounts: { A: 1, B: 2 }, lastUpdatedTime: 1_000 }, async written => {
        // An empty target is far likelier a failed scan than a real "nobody is
        // subscribed to anything". Writing it would stop the Syncer polling
        // every station in the system, silently.
        const r = await SubscriptionService.reconcileCounts({}, 2_000);
        assert.strictEqual(r.changed, 0);
        assert.strictEqual(r.deleted, 0);
        assert.deepStrictEqual(written, []);
    });
});

test('reconcileCounts writes only the differing keys, and deletes at zero', async () => {
    await withRegistry({ stationCounts: { keep: 3, drop: 1, bump: 1 }, lastUpdatedTime: 1_000 }, async written => {
        const r = await SubscriptionService.reconcileCounts({ keep: 3, bump: 4, fresh: 1 }, 2_000);

        assert.strictEqual(written.length, 1);
        const patch = written[0];

        // `keep` matched, so it is absent entirely — a station present before
        // and after is never touched.
        assert.ok(!('stationCounts.keep' in patch));
        assert.strictEqual(patch['stationCounts.bump'], 4);
        assert.strictEqual(patch['stationCounts.fresh'], 1);

        // Removal must be an explicit FieldValue.delete(), never an omission or
        // a stored zero: a merge ignores absent keys, so a delete by omission
        // simply vanishes, and a key at 0 keeps the station polled anyway.
        assert.strictEqual(typeof patch['stationCounts.drop'], 'object');
        assert.ok(patch['stationCounts.drop'] !== null);
        assert.ok('lastUpdatedTime' in patch);

        assert.strictEqual(r.changed, 2);
        assert.strictEqual(r.deleted, 1);
        assert.strictEqual(r.skippedDueToRace, false);
    });
});

test('reconcileCounts creates the registry when it does not exist yet', async () => {
    await withRegistry(null, async written => {
        const r = await SubscriptionService.reconcileCounts({ A: 2 }, Date.now());
        // .update() throws NOT_FOUND against a missing document, so this path
        // must set the whole thing — the same branch updateCount already has.
        assert.deepStrictEqual((written[0] as any).stationCounts, { A: 2 });
        assert.strictEqual(r.changed, 1);
    });
});

// ─── P1: the stateRev ledger ─────────────────────────────────────────────────
//
// The ledger is a cache in front of Firestore, and the property that makes it
// SAFE rather than merely fast is that it only ever holds a value someone read
// out of the master. These tests pin that property, the monotonicity that
// protects it from out-of-order callbacks, and the read budget it exists for.

/** Run [body] with LocalDbService swapped for one in-memory `user_revs` table. */
async function withRevTable(
    seed: Record<string, number>,
    body: (rows: Record<string, number>, reads: { count: number }) => Promise<void>,
): Promise<void> {
    const rows: Record<string, number> = { ...seed };
    const anyLocal = LocalDbService as any;
    const savedGet = anyLocal.get;
    const savedRun = anyLocal.run;

    anyLocal.get = async (_q: string, params: any[]) => {
        const uid = params[0];
        return uid in rows ? { rev: rows[uid] } : undefined;
    };
    anyLocal.run = async (q: string, params: any[]) => {
        if (q.startsWith('DELETE')) { delete rows[params[0]]; return; }
        const [uid, rev] = params;
        // Mirrors the conditional upsert's WHERE clause.
        if (!(uid in rows) || rev > rows[uid]) rows[uid] = rev;
    };

    const anyDb = db as any;
    const savedCollection = anyDb.collection;
    const reads = { count: 0 };
    anyDb.collection = () => ({
        doc: (uid: string) => ({
            get: async () => {
                reads.count++;
                return { exists: true, data: () => ({ stateRev: MASTER[uid] ?? 0 }) };
            },
        }),
    });

    try { await body(rows, reads); } finally {
        anyLocal.get = savedGet;
        anyLocal.run = savedRun;
        anyDb.collection = savedCollection;
    }
}

/** What "Firestore" holds for the duration of a withRevTable block. */
const MASTER: Record<string, number> = {};

test('rev ledger: a warm hit costs ZERO Firestore reads', async () => {
    MASTER['u'] = 7;
    await withRevTable({ u: 7 }, async (_rows, reads) => {
        assert.strictEqual(await UserRevLedger.resolve('u'), 7);
        assert.strictEqual(await UserRevLedger.resolve('u'), 7);
        // This is the entire point of P1. If this ever becomes non-zero, the
        // ~20-reads-a-day-per-user the design set out to remove are back.
        assert.strictEqual(reads.count, 0);
    });
});

test('rev ledger: a cold miss reads the master exactly once, then is warm', async () => {
    MASTER['cold'] = 3;
    await withRevTable({}, async (rows, reads) => {
        assert.strictEqual(await UserRevLedger.resolve('cold'), 3);
        assert.strictEqual(reads.count, 1);
        assert.strictEqual(rows['cold'], 3);
        // Warm now — a second call must not go back to Firestore.
        assert.strictEqual(await UserRevLedger.resolve('cold'), 3);
        assert.strictEqual(reads.count, 1);
    });
});

test('rev ledger: observe is monotonic and never walks backwards', async () => {
    await withRevTable({ u: 5 }, async rows => {
        // A refresh issued first but completing second must not undo a newer
        // value. Without the WHERE on the upsert the ledger would under-report
        // until the next content write, and a client sitting on the higher rev
        // would stop fetching.
        await UserRevLedger.observe('u', 9);
        assert.strictEqual(rows['u'], 9);
        await UserRevLedger.observe('u', 6);
        assert.strictEqual(rows['u'], 9);
        await UserRevLedger.observe('u', 9);
        assert.strictEqual(rows['u'], 9);
    });
});

test('rev ledger: observe rejects values that are not usable revisions', async () => {
    await withRevTable({}, async rows => {
        await UserRevLedger.observe('', 4);
        await UserRevLedger.observe('u', Number.NaN);
        await UserRevLedger.observe('u', -1);
        // None of these are revisions, and writing any of them would put the
        // ledger into a state no read of the master could have produced.
        assert.deepStrictEqual(rows, {});
    });
});

test('rev ledger: a refresh failure answers 0 rather than throwing', async () => {
    await withRevTable({}, async () => {
        const anyDb = db as any;
        const saved = anyDb.collection;
        anyDb.collection = () => ({ doc: () => ({ get: async () => { throw new Error('firestore down'); } }) });
        try {
            // Every caller is either a fire-and-forget push callback or the rev
            // endpoint. A throw would turn a Firestore blip into a failed user
            // request; 0 reads as "nothing newer than you have" and is inert.
            assert.strictEqual(await UserRevLedger.refreshFromMaster('u'), 0);
        } finally { anyDb.collection = saved; }
    });
});

test('rev ledger: forget removes the watermark so a reused uid starts clean', async () => {
    await withRevTable({ gone: 12 }, async rows => {
        await UserRevLedger.forget('gone');
        assert.strictEqual('gone' in rows, false);
    });
});

test('stateRev is protected from the profile sync', () => {
    // `POST /user/sync/profile` spreads unknown body keys straight onto the
    // document. Without this membership a client could post `stateRev: 0` and
    // RESET the account's counter — after which every device holding a higher
    // localRev stops fetching until the counter climbs back past where it was.
    // Silent, account-wide, and self-inflicted.
    assert.ok(PROTECTED_PROFILE_FIELDS.has('stateRev'));

    // The rest of the guard list, so a careless edit to it is caught here
    // rather than by a user losing their boards to a display-name update.
    for (const f of ['boards', 'boardsUpdatedAt', 'stations', 'sessions', 'loggedIn', 'supportMoney']) {
        assert.ok(PROTECTED_PROFILE_FIELDS.has(f), `${f} must stay protected`);
    }
});

// ─── SUPPORT_MONEY: Stripe signature verification ─────────────────────────────────
//
// The gate on every pound of contribution money. Hand-rolled (see the header of
// stripeSignature.ts), so every branch is pinned here — a bug in this file is a
// bug that lets a forged event mint Supporter status or credit the wrong uid.

const SUP_SECRET = 'mock_webhook_secret_for_unit_testing_only';
const SUP_BODY = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
const nowSec = () => Math.floor(Date.now() / 1000);

test('stripe sig: a correctly signed body verifies', () => {
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec());
    const r = verifyStripeSignature(SUP_BODY, header, SUP_SECRET);
    assert.strictEqual(r.ok, true);
});

test('stripe sig: verifies against a Buffer body identically to a string', () => {
    const ts = nowSec();
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, ts);
    assert.strictEqual(verifyStripeSignature(Buffer.from(SUP_BODY, 'utf8'), header, SUP_SECRET).ok, true);
});

test('stripe sig: a multibyte (unicode) body still verifies', () => {
    const body = JSON.stringify({ note: 'thank you ☕ — £5' });
    const header = signPayloadForTest(body, SUP_SECRET, nowSec());
    assert.strictEqual(verifyStripeSignature(body, header, SUP_SECRET).ok, true);
});

test('stripe sig: multiple v1 entries pass if ANY matches', () => {
    const ts = nowSec();
    const good = signPayloadForTest(SUP_BODY, SUP_SECRET, ts).split(',')[1]; // "v1=<hex>"
    const header = `t=${ts},v1=${'0'.repeat(64)},${good}`;
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, SUP_SECRET).ok, true);
});

test('stripe sig: a tampered body is rejected', () => {
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec());
    const r = verifyStripeSignature(SUP_BODY + ' ', header, SUP_SECRET);
    assert.strictEqual(r.ok, false);
});

test('stripe sig: the wrong secret is rejected', () => {
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec());
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, 'wrong_mock_secret').ok, false);
});

test('stripe sig: a missing header is rejected', () => {
    assert.strictEqual(verifyStripeSignature(SUP_BODY, undefined, SUP_SECRET).ok, false);
    assert.strictEqual(verifyStripeSignature(SUP_BODY, '', SUP_SECRET).ok, false);
});

test('stripe sig: an unconfigured secret is rejected (fail closed)', () => {
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec());
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, undefined).ok, false);
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, '').ok, false);
});

test('stripe sig: a header with no timestamp is rejected', () => {
    const v1 = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec()).split(',')[1];
    assert.strictEqual(verifyStripeSignature(SUP_BODY, v1, SUP_SECRET).ok, false);
});

test('stripe sig: a header with no v1 is rejected', () => {
    assert.strictEqual(verifyStripeSignature(SUP_BODY, `t=${nowSec()}`, SUP_SECRET).ok, false);
});

test('stripe sig: a non-numeric timestamp is rejected', () => {
    const v1 = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec()).split(',')[1];
    assert.strictEqual(verifyStripeSignature(SUP_BODY, `t=abc,${v1}`, SUP_SECRET).ok, false);
});

test('stripe sig: a stale timestamp is rejected (replay protection)', () => {
    const old = nowSec() - 600; // 10 min > 300s default tolerance
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, old);
    const r = verifyStripeSignature(SUP_BODY, header, SUP_SECRET);
    assert.strictEqual(r.ok, false);
    assert.ok(!r.ok && /tolerance/.test(r.reason));
});

test('stripe sig: a far-future timestamp is rejected too', () => {
    const future = nowSec() + 600;
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, future);
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, SUP_SECRET).ok, false);
});

test('stripe sig: a stale timestamp passes when tolerance is widened', () => {
    const old = nowSec() - 600;
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, old);
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, SUP_SECRET, { toleranceSec: 1200 }).ok, true);
});

test('stripe sig: a v0 scheme signature does not satisfy the v1 requirement', () => {
    const header = signPayloadForTest(SUP_BODY, SUP_SECRET, nowSec(), 'v0');
    assert.strictEqual(verifyStripeSignature(SUP_BODY, header, SUP_SECRET).ok, false);
});

test('stripe sig: an empty body is rejected', () => {
    const header = signPayloadForTest('', SUP_SECRET, nowSec());
    assert.strictEqual(verifyStripeSignature('', header, SUP_SECRET).ok, false);
});

test('stripe sig: a non-hex v1 value is rejected, not thrown', () => {
    const header = `t=${nowSec()},v1=not-hex-at-all`;
    const r = verifyStripeSignature(SUP_BODY, header, SUP_SECRET);
    assert.strictEqual(r.ok, false);
});

// ─── SUPPORT_MONEY: config service ───────────────────────────────────────────────

test('support config: per-platform defaults (iOS enabled by default, Android and Web disabled)', () => {
    const savedIos = process.env.SUPPORT_MONEY_IOS_ENABLED;
    const savedAndroid = process.env.SUPPORT_MONEY_ANDROID_ENABLED;
    const savedWeb = process.env.SUPPORT_MONEY_WEB_ENABLED;
    const savedMaster = process.env.SUPPORT_MONEY_ENABLED;
    delete process.env.SUPPORT_MONEY_IOS_ENABLED;
    delete process.env.SUPPORT_MONEY_ANDROID_ENABLED;
    delete process.env.SUPPORT_MONEY_WEB_ENABLED;
    delete process.env.SUPPORT_MONEY_ENABLED;
    try {
        assert.strictEqual(SupportMoneyConfigService.isIosEnabled(), true);
        assert.strictEqual(SupportMoneyConfigService.isAndroidEnabled(), false);
        assert.strictEqual(SupportMoneyConfigService.isWebEnabled(), false);

        assert.strictEqual(SupportMoneyConfigService.enabled('ios'), true);
        assert.strictEqual(SupportMoneyConfigService.enabled('android'), false);
        assert.strictEqual(SupportMoneyConfigService.enabled('web'), false);

        // iOS config has enabled: true and empty Stripe URLs (only apple_product_id)
        const iosCfg = SupportMoneyConfigService.getSupportMoneyConfig('ios');
        assert.strictEqual(iosCfg.enabled, true);
        assert.strictEqual(iosCfg.tiers[0].url, '');
        assert.ok(iosCfg.tiers[0].apple_product_id);
        assert.strictEqual(iosCfg.cta.url_oneoff, '');

        // Android config has enabled: false
        const androidCfg = SupportMoneyConfigService.getSupportMoneyConfig('android');
        assert.strictEqual(androidCfg.enabled, false);

        // Web config has enabled: false
        const webCfg = SupportMoneyConfigService.getSupportMoneyConfig('web');
        assert.strictEqual(webCfg.enabled, false);
    } finally {
        if (savedIos !== undefined) process.env.SUPPORT_MONEY_IOS_ENABLED = savedIos;
        if (savedAndroid !== undefined) process.env.SUPPORT_MONEY_ANDROID_ENABLED = savedAndroid;
        if (savedWeb !== undefined) process.env.SUPPORT_MONEY_WEB_ENABLED = savedWeb;
        if (savedMaster !== undefined) process.env.SUPPORT_MONEY_ENABLED = savedMaster;
    }
});

test('support config: per-platform toggles are authoritative and SUPPORT_MONEY_ENABLED is deprecated', () => {
    const savedMaster = process.env.SUPPORT_MONEY_ENABLED;
    const savedIos = process.env.SUPPORT_MONEY_IOS_ENABLED;
    const savedAndroid = process.env.SUPPORT_MONEY_ANDROID_ENABLED;
    try {
        // Even with deprecated SUPPORT_MONEY_ENABLED=false, platform toggles decide
        process.env.SUPPORT_MONEY_ENABLED = 'false';
        process.env.SUPPORT_MONEY_IOS_ENABLED = 'true';
        process.env.SUPPORT_MONEY_ANDROID_ENABLED = 'false';
        assert.strictEqual(SupportMoneyConfigService.enabled('ios'), true);
        assert.strictEqual(SupportMoneyConfigService.enabled('android'), false);

        process.env.SUPPORT_MONEY_IOS_ENABLED = 'false';
        assert.strictEqual(SupportMoneyConfigService.enabled('ios'), false);

        process.env.SUPPORT_MONEY_ANDROID_ENABLED = 'true';
        assert.strictEqual(SupportMoneyConfigService.enabled('android'), true);
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('android')['home.promo.support_money.show'], 'true');
    } finally {
        if (savedMaster === undefined) delete process.env.SUPPORT_MONEY_ENABLED;
        else process.env.SUPPORT_MONEY_ENABLED = savedMaster;
        if (savedIos === undefined) delete process.env.SUPPORT_MONEY_IOS_ENABLED;
        else process.env.SUPPORT_MONEY_IOS_ENABLED = savedIos;
        if (savedAndroid === undefined) delete process.env.SUPPORT_MONEY_ANDROID_ENABLED;
        else process.env.SUPPORT_MONEY_ANDROID_ENABLED = savedAndroid;
    }
});

test('support config: badge duration defaults to 30 days and is env-overridable', () => {
    const saved = process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS;
    delete process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS;
    try {
        assert.strictEqual(SupportMoneyConfigService.badgeDurationDays(), 30);
        assert.strictEqual(SupportMoneyConfigService.badgeDurationMs(), 30 * 86_400_000);
        process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS = '14';
        assert.strictEqual(SupportMoneyConfigService.badgeDurationDays(), 14);
        process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS = 'garbage';
        assert.strictEqual(SupportMoneyConfigService.badgeDurationDays(), 30, 'garbage falls back to the default');
    } finally {
        if (saved === undefined) delete process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS;
        else process.env.SUPPORT_MONEY_BADGE_DURATION_DAYS = saved;
    }
});

test('support config: home-config carries support_money.card.json that round-trips', () => {
    const keys = SupportMoneyConfigService.homeConfigKeys();
    assert.ok(typeof keys['support_money.card.json'] === 'string');
    const parsed = JSON.parse(keys['support_money.card.json']) as SupportMoneyCardConfig;
    assert.deepStrictEqual(parsed, SupportMoneyConfigService.getSupportMoneyConfig());
    assert.strictEqual(parsed.type, 'support_money_card');
});

test('support config: every home-config key is a string (the flat-map contract)', () => {
    for (const [k, v] of Object.entries(SupportMoneyConfigService.homeConfigKeys())) {
        assert.strictEqual(typeof v, 'string', `${k} must be a string`);
    }
});

test('support config: every tier has an integer amount_minor and the default id exists', () => {
    const cfg = SupportMoneyConfigService.getSupportMoneyConfig();
    assert.ok(cfg.tiers.length >= 1);
    for (const t of cfg.tiers) {
        assert.ok(Number.isInteger(t.amount_minor) && t.amount_minor > 0, `${t.id} amount`);
    }
    assert.ok(cfg.tiers.some(t => t.id === cfg.default_tier_id), 'default_tier_id must name a real tier');
});

test('support config: every tier carries its own checkout url field', () => {
    // Stripe prices a Payment Link, not a request — so each fixed amount needs
    // its own link. The field must always be a string (unset = "", which the
    // client falls back to cta.url_oneoff for), never undefined.
    const cfg = SupportMoneyConfigService.getSupportMoneyConfig();
    for (const t of cfg.tiers) {
        assert.strictEqual(typeof t.url, 'string', `${t.id} must carry a url string`);
    }
    const ids = cfg.tiers.map(t => t.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'tier ids must be unique');
});

test('support config: the voice rules hold across every user-visible string', () => {
    // Three rules the owner set, and all three had already been broken once by
    // copy that read fine in isolation:
    //
    //  1. No "buy me a coffee". The metaphor made a request to cover running
    //     costs sound like a novelty purchase, and it put a drink between the
    //     reader and what the money is actually for.
    //  2. No "donation" or "donate". Stationly is not a registered charity and
    //     the word carries a legal meaning it cannot claim.
    //  3. No en or em dashes. House voice for this surface is plain sentences;
    //     a dash is where a sentence that should have been two gets stitched
    //     into one, and this is the one place in the app that has to read like
    //     a person wrote it rather than a product did.
    //
    // Asserted over the WHOLE payload plus the flat keys, because the copy is
    // spread over a structured card and eighteen loose strings and a rule that
    // only covers half of them is a rule that gets broken in the other half.
    const strings = [
        JSON.stringify(SupportMoneyConfigService.getSupportMoneyConfig()),
        ...Object.entries(SupportMoneyConfigService.homeConfigKeys())
            // The card key is the JSON above; re-checking it would double-count
            // and its escaping would hide nothing.
            .filter(([k]) => k !== 'support_money.card.json')
            .map(([, v]) => v),
    ];
    for (const raw of strings) {
        assert.ok(!/coffee/i.test(raw), `no "coffee" in support copy: ${raw.slice(0, 120)}`);
        assert.ok(!/donat(e|ion)/i.test(raw), `no "donation" in support copy: ${raw.slice(0, 120)}`);
        assert.ok(!/[\u2013\u2014]/.test(raw), `no en/em dash in support copy: ${raw.slice(0, 120)}`);
    }
});

/** Run [body] with some env vars set (undefined = unset), restoring them after. */
async function withEnvVars(vars: Record<string, string | undefined>, body: () => void | Promise<void>): Promise<void> {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(vars)) {
        saved[k] = process.env[k];
        if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k];
    }
    try { await body(); } finally {
        for (const k of Object.keys(saved)) {
            if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
        }
    }
}

test('review ask: served on for Android and iOS by default, explicit off for everyone else', () => {
    const k = ReviewAskService.homeConfigKeys('android', {});
    assert.deepStrictEqual(k, {
        'home.promo.review.show': 'true',
        'home.promo.review.min_days': '4',
        'home.promo.review.min_boards': '1',
        'home.promo.review.every_days': '60',
    });
    // iOS from 1.2 (1.1 has no code that reads it). The app defaults to ON, so
    // unknown clients must be told off.
    assert.strictEqual(ReviewAskService.homeConfigKeys('ios', {})['home.promo.review.show'], 'true');
    assert.strictEqual(ReviewAskService.homeConfigKeys('unknown', {})['home.promo.review.show'], 'false');
    assert.strictEqual(ReviewAskService.homeConfigKeys(undefined, {})['home.promo.review.show'], 'false');
});

test('review ask: env moves the switch and the numbers; bad numbers fall back', () => {
    assert.strictEqual(ReviewAskService.homeConfigKeys('android', { REVIEW_ASK_PLATFORMS: 'none' })['home.promo.review.show'], 'false');
    assert.strictEqual(ReviewAskService.homeConfigKeys('ios', { REVIEW_ASK_PLATFORMS: 'android, iOS' })['home.promo.review.show'], 'true');
    const k = ReviewAskService.homeConfigKeys('android', {
        REVIEW_ASK_MIN_DAYS: '7', REVIEW_ASK_MIN_BOARDS: '2', REVIEW_ASK_EVERY_DAYS: 'soon',
    });
    assert.strictEqual(k['home.promo.review.min_days'], '7');
    assert.strictEqual(k['home.promo.review.min_boards'], '2');
    assert.strictEqual(k['home.promo.review.every_days'], '60');
    assert.strictEqual(ReviewAskService.homeConfigKeys('android', { REVIEW_ASK_EVERY_DAYS: '0' })['home.promo.review.every_days'], '60');
});

test('support reach: the on-open ask is served to Android and iOS by default (iOS 1.2+ reads it; 1.1 has no code for it)', async () => {
    // Owner, 2026-11-30: iOS 1.2 gets the same prompts as Android 2.0. Safe for
    // the live iOS 1.1, which has no code that reads these keys. Unknown or
    // unnamed clients (the website, old builds) still never get it.
    await withEnvVars({
        SUPPORT_MONEY_ASK_ON_OPEN_PLATFORMS: undefined,
        SUPPORT_MONEY_ASK_MIN_DAYS: undefined,
        SUPPORT_MONEY_ASK_EVERY_DAYS: undefined,
    }, () => {
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('android')['home.promo.support_money.ask_on_open'], 'true');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('ios')['home.promo.support_money.ask_on_open'], 'true');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('unknown')['home.promo.support_money.ask_on_open'], 'false');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys(undefined)['home.promo.support_money.ask_on_open'], 'false');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('android')['home.promo.support_money.ask_min_days'], '2');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('ios')['home.promo.support_money.ask_every_days'], '2');
    });
    await withEnvVars({ SUPPORT_MONEY_ASK_ON_OPEN_PLATFORMS: 'none' }, () => {
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('android')['home.promo.support_money.ask_on_open'], 'false');
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('ios')['home.promo.support_money.ask_on_open'], 'false');
    });
    await withEnvVars({ SUPPORT_MONEY_ASK_ON_OPEN_PLATFORMS: 'android' }, () => {
        assert.strictEqual(SupportMoneyConfigService.homeConfigKeys('ios')['home.promo.support_money.ask_on_open'], 'false', 'the switch still turns iOS off');
    });
    const defaults = require('fs').readFileSync('.env.defaults', 'utf8');
    assert.match(defaults, /^SUPPORT_MONEY_ASK_ON_OPEN_PLATFORMS=android,ios$/m, '.env.defaults agrees with the code default');
});

test('support reach: the running costs line is off until a monthly cost is set', async () => {
    await withEnvVars({ SUPPORT_MONEY_MONTHLY_COST_MINOR: undefined }, () => {
        const keys = SupportMoneyConfigService.homeConfigKeys('android');
        assert.strictEqual(keys['support_money.progress.show'], 'false');
        assert.strictEqual(keys['support_money.progress.cost_minor'], undefined, 'no figures served with it off');
    });
});

test('support reach: the running costs line serves this month from the cached total', async () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const savedReader = SupportMoneyStatsService.reader;
    SupportMoneyStatsService.resetForTest();
    SupportMoneyStatsService.reader = async (months) => {
        assert.deepStrictEqual(months, ['2026-12']);
        return [
            { txnId: 'a', month: '2026-12', amountMinor: 800, currency: 'GBP' },
            { txnId: 'b', month: '2026-12', amountMinor: 400, currency: 'gbp' },
            { txnId: 'c', month: '2026-12', amountMinor: 999, currency: 'USD' },   // not summed into a £ figure
            { txnId: 'd', month: '2026-12', amountMinor: 'x', currency: 'GBP' },   // malformed row ignored
            { txnId: 'e', month: '2026-11', amountMinor: 500, currency: 'GBP' },   // another month ignored
        ] as any;
    };
    try {
        await SupportMoneyStatsService.refresh(now);
        await withEnvVars({ SUPPORT_MONEY_MONTHLY_COST_MINOR: '60000', SUPPORT_MONEY_SHOW_RAISED_FROM_MINOR: undefined }, () => {
            const keys = SupportMoneyConfigService.progressKeys(now);
            assert.strictEqual(keys['support_money.progress.show'], 'true');
            assert.strictEqual(keys['support_money.progress.cost_minor'], '60000');
            assert.strictEqual(keys['support_money.progress.raised_minor'], '1200');
            assert.strictEqual(keys['support_money.progress.count'], '2');
            assert.strictEqual(keys['support_money.progress.month'], 'December');
            assert.strictEqual(keys['support_money.progress.show_raised_from_minor'], '10000', 'figure hidden below £100 by default');
            assert.ok(!/nobody/i.test(keys['support_money.progress.empty']), 'the low-total line never says nobody has given');
            for (const k of ['text', 'empty', 'met']) {
                const v = keys[`support_money.progress.${k}`];
                assert.ok(v && !/[–—]/.test(v) && !/donat|coffee/i.test(v), `${k} follows the voice rules`);
            }
            assert.ok(!/covered/i.test(keys['support_money.progress.text']), 'gross figure: says "given", never "covered"');
        });
    } finally {
        SupportMoneyStatsService.reader = savedReader;
        SupportMoneyStatsService.resetForTest();
    }
});

test('support reach: a new payment marks the month stale; the next read re-sums', async () => {
    // The real clock: the cache stamps it, so a fake date would always read stale.
    const now = Date.now();
    const month = ledgerMonth(now);
    const savedReader = SupportMoneyStatsService.reader;
    let rows: any[] = [];
    SupportMoneyStatsService.resetForTest();
    SupportMoneyStatsService.reader = async () => rows;
    try {
        await SupportMoneyStatsService.refresh(now);
        assert.strictEqual(SupportMoneyStatsService.current(now)?.raisedMinor, 0);
        rows = [{ txnId: 'google_GPA.1', month, amountMinor: 800, currency: 'GBP' }];
        assert.strictEqual(SupportMoneyStatsService.current(now)?.raisedMinor, 0, 'fresh cache: not re-read yet');
        SupportMoneyStatsService.markStale();
        SupportMoneyStatsService.current(now); // starts the re-sum
        await SupportMoneyStatsService.refresh(now);
        assert.strictEqual(SupportMoneyStatsService.current(now)?.raisedMinor, 800);
    } finally {
        SupportMoneyStatsService.reader = savedReader;
        SupportMoneyStatsService.resetForTest();
    }
});

test('support reach: only PAID ledger entries count; legacy rows fill gaps and are never counted twice', async () => {
    const { monthRows } = await import('../services/supportMoneyStatsService');
    const ledger = [
        { txnId: 'cs_live_a', rail: 'stripe', kind: 'paid', linkedToAccount: false, month: '2026-12', paidAtMs: 1, amountMinor: 800, currency: 'GBP' },
        { txnId: 'cs_live_b', rail: 'stripe', kind: 'paid', linkedToAccount: true, month: '2026-12', paidAtMs: 2, amountMinor: 400, currency: 'GBP' },
        { txnId: 'google_GPA.T', rail: 'google', kind: 'test', month: '2026-12', amountMinor: 800, currency: 'GBP' },
        { txnId: 'google_GPA.P', rail: 'google', kind: 'promo', month: '2026-12', amountMinor: 800, currency: 'GBP' },
        { txnId: 'google_GPA.P2', rail: 'google', kind: 'promo', month: '2026-12', amountMinor: 800, currency: 'GBP' },
        { txnId: 'apple_K', rail: 'apple', kind: 'unknown', month: '2026-12', amountMinor: 400, currency: 'GBP' },
    ];
    const legacy = [
        { txnId: 'cs_live_a', month: '2026-12', amountMinor: 800, currency: 'GBP', source: 'web' },   // already in the ledger
        { txnId: 'apple_OLD', month: '2026-12', amountMinor: 400, currency: 'GBP', source: 'apple' }, // not yet backfilled
        { txnId: 'google_GPA.P', month: '2026-12', amountMinor: 800, currency: 'GBP', source: 'google' }, // the old code counted a promo
        { txnId: 'cs_live_late', month: '2026-12', amountMinor: 500, currency: 'GBP', source: 'web' }, // booked in November
    ];
    const rows = monthRows(ledger, legacy, new Set(['cs_live_late']));
    assert.deepStrictEqual(rows.map(r => [r.txnId, r.source]).sort(), [['apple_OLD', 'apple'], ['cs_live_a', 'web'], ['cs_live_b', 'stripe']]);
    assert.strictEqual(rows.reduce((t, r) => t + r.amountMinor, 0), 1600, 'the promo is not counted via its old row, the late one not counted twice');
});

test('support reach: a forged purchase date cannot crash anything: it is filed under now', () => {
    for (const bad of [1e16, NaN, -1]) {
        const e = entry({ paidAtMs: bad });
        assert.match(e.month, /^\d{4}-\d{2}$/);
        assert.strictEqual(e.paidAtMs, PAID_AT + 1000);
    }
});

test('support reach: the line is hidden until the month has been summed, and the threshold never exceeds the cost', async () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const savedReader = SupportMoneyStatsService.reader;
    SupportMoneyStatsService.resetForTest();
    let resolveRead: (v: any[]) => void = () => {};
    SupportMoneyStatsService.reader = () => new Promise(r => { resolveRead = r as any; });
    try {
        await withEnvVars({ SUPPORT_MONEY_MONTHLY_COST_MINOR: '6000', SUPPORT_MONEY_SHOW_RAISED_FROM_MINOR: undefined }, async () => {
            assert.strictEqual(SupportMoneyConfigService.progressKeys(now)['support_money.progress.show'], 'false',
                'just restarted: not a zero the app would cache');
            resolveRead([{ txnId: 'a', month: '2026-12', amountMinor: 5900, currency: 'GBP' }]);
            await SupportMoneyStatsService.refresh(now);
            const keys = SupportMoneyConfigService.progressKeys(now);
            assert.strictEqual(keys['support_money.progress.show'], 'true');
            assert.strictEqual(keys['support_money.progress.show_raised_from_minor'], '6000', 'clamped to the cost');
        });
        await withEnvVars({ SUPPORT_MONEY_MONTHLY_COST_MINOR: '60000', SUPPORT_MONEY_SHOW_RAISED_FROM_MINOR: '0' }, () => {
            assert.strictEqual(SupportMoneyConfigService.progressKeys(now)['support_money.progress.show_raised_from_minor'], '0',
                '0 means always show the figure');
        });
    } finally {
        SupportMoneyStatsService.reader = savedReader;
        SupportMoneyStatsService.resetForTest();
    }
});

test('support reach: only a paid payment marks the total stale; a test purchase is booked but not counted', async () => {
    const saved = SupportMoneyStatsService.markStale;
    let stale = 0;
    SupportMoneyStatsService.markStale = () => { stale++; };
    try {
        await withSupportMoneyUserDoc({ stateRev: 1 }, async () => {
            const r = await UserService.recordSupportMoney({ uid: 'u', txnId: 'google_GPA.T', amountMinor: 800, nowMs: PAID_AT, payment: entry({ txnId: 'google_GPA.T', rail: 'google', kind: 'test' }) });
            assert.strictEqual(r.recorded, true, 'the account row is still written');
            assert.strictEqual(stale, 0);
            await UserService.recordSupportMoney({ uid: 'u', txnId: 'google_GPA.R', amountMinor: 800, nowMs: PAID_AT, payment: entry({ txnId: 'google_GPA.R', rail: 'google', kind: 'paid' }) });
            assert.strictEqual(stale, 1);
        });
    } finally { SupportMoneyStatsService.markStale = saved; }
});

test('support reach: months are London months, and sources come from the ledger id', () => {
    // 00:30 on 1 July in London is still 30 June in UTC.
    assert.strictEqual(londonMonth(Date.parse('2026-06-30T23:30:00Z')), '2026-07');
    // 00:30 on 1 December in London is 1 December in UTC too (GMT).
    assert.strictEqual(londonMonth(Date.parse('2026-11-30T23:30:00Z')), '2026-11');
    assert.strictEqual(txnSource('apple_200001'), 'apple');
    assert.strictEqual(txnSource('google_GPA.3301'), 'google');
    assert.strictEqual(txnSource('cs_live_abc'), 'stripe');
    assert.strictEqual(txnSource('cs_live_abc', true), 'web');
});

test('google play: a refused call is logged without the purchase token', async () => {
    const { describePlayError } = await import('../services/googlePlayIAPService');
    const err: any = new Error('Request failed with status code 401');
    err.config = { url: 'https://androidpublisher.googleapis.com/x/purchases/products/p/tokens/SECRET_TOKEN_123' };
    err.response = { status: 401, data: { error: { message: 'insufficient permissions', errors: [{ reason: 'permissionDenied' }] } } };
    const line = describePlayError(err);
    assert.strictEqual(line, 'HTTP 401 permissionDenied insufficient permissions');
    assert.ok(!line.includes('SECRET_TOKEN_123'));
    assert.ok(!describePlayError(new Error('GET .../tokens/SECRET_TOKEN_123 failed')).includes('SECRET_TOKEN_123'));
});

test('profile sync I12-12: a stale "not verified" token is checked against Firebase Auth, for email accounts only', async () => {
    const { UserController } = await import('../controllers/userController');
    const calls: string[] = [];
    const auth = (verified: boolean | Error) => async (uid: string) => { calls.push(uid); if (verified instanceof Error) throw verified; return { emailVerified: verified }; };
    assert.strictEqual(await UserController.verifiedNow({ uid: 'a', emailVerified: true, signInProvider: 'password' }, auth(false)), true, 'the token saying yes is enough');
    assert.strictEqual(calls.length, 0, 'and costs no lookup');
    assert.strictEqual(await UserController.verifiedNow({ uid: 'a', emailVerified: false, signInProvider: 'password' }, auth(true)), true, 'stale token, verified record: verified');
    assert.strictEqual(await UserController.verifiedNow({ uid: 'a', emailVerified: false, signInProvider: 'password' }, auth(false)), false);
    assert.strictEqual(await UserController.verifiedNow({ uid: 'a', emailVerified: false, signInProvider: 'password' }, auth(new Error('down'))), false, 'a failed lookup keeps the token');
    calls.length = 0;
    assert.strictEqual(await UserController.verifiedNow({ uid: 'a', emailVerified: false, signInProvider: 'google.com' }, auth(true)), false, 'never for other providers');
    assert.strictEqual(await UserController.verifiedNow(undefined, auth(true)), false);
    assert.strictEqual(calls.length, 0, 'no lookup for those');
});

test('whats new: Android copy is unchanged by the platform split; iPhone gets its own, house rules hold', () => {
    const plain = WhatsNewService.homeConfigKeys({});
    assert.deepStrictEqual(WhatsNewService.homeConfigKeys({}, 'android'), plain, 'Android 2.0 sees exactly what it saw before');
    assert.deepStrictEqual(WhatsNewService.homeConfigKeys({}, undefined), plain);
    const ios = WhatsNewService.homeConfigKeys({}, 'ios');
    assert.deepStrictEqual(Object.keys(ios).sort(), Object.keys(plain).sort(), 'same keys: one shared screen reads both');
    assert.notStrictEqual(ios['whats_new.v2.items.json'], plain['whats_new.v2.items.json']);
    const iosItems = JSON.parse(ios['whats_new.v2.items.json']);
    assert.ok(!iosItems.some((i: any) => /four stations|widget for each/i.test(i.title)), 'nothing an iPhone already had in 1.1');
    for (const v of Object.values(ios)) {
        assert.ok(!/[\u2013\u2014]/.test(v) && !/donat|coffee/i.test(v), `house rules: ${v}`);
    }
    assert.strictEqual(ios['whats_new.v2.show'], 'false', 'off unless switched on (owner, 2026-12-08)');
    assert.strictEqual(WhatsNewService.homeConfigKeys({ WHATS_NEW_IOS_ENABLED: 'true' }, 'ios')['whats_new.v2.show'], 'true');
    assert.strictEqual(WhatsNewService.homeConfigKeys({ WHATS_NEW_IOS_ENABLED: 'false' }, 'ios')['whats_new.v2.show'], 'false');
    assert.strictEqual(WhatsNewService.homeConfigKeys({ WHATS_NEW_IOS_ENABLED: 'false' }, 'android')['whats_new.v2.show'], 'true', 'the iOS switch never touches Android');
    assert.strictEqual(WhatsNewService.homeConfigKeys({}, 'android')['whats_new.v2.show'], 'true', 'Android keeps its screen');
});

test("support reach: What's new follows the voice rules and parses", () => {
    const keys = WhatsNewService.homeConfigKeys({});
    assert.strictEqual(keys['whats_new.v2.show'], 'true');
    assert.strictEqual(WhatsNewService.homeConfigKeys({ WHATS_NEW_V2_ENABLED: 'false' })['whats_new.v2.show'], 'false');
    const items = JSON.parse(keys['whats_new.v2.items.json']);
    assert.ok(Array.isArray(items) && items.length >= 3);
    for (const it of items) assert.ok(it.icon && it.title && it.body, 'every row has icon, title, body');
    for (const v of Object.values(keys)) {
        assert.ok(!/[–—]/.test(v), `no en/em dash: ${v.slice(0, 80)}`);
        assert.ok(!/donat|coffee/i.test(v), `no donate/coffee: ${v.slice(0, 80)}`);
    }
});

test('support config: every tier says what that amount does, and thanks you for it', () => {
    // The ladder is £4 / £8 / £12 and the numbers alone say nothing. Each rung
    // names something REAL the money does, because "why is this one more than
    // that one" is the question a chip with only a price on it leaves the reader
    // holding. And each carries its own thank-you, because gratitude lands
    // harder when it names the specific thing the specific amount paid for.
    const cfg = SupportMoneyConfigService.getSupportMoneyConfig();
    for (const t of cfg.tiers) {
        assert.ok(t.label.trim().length > 0, `${t.id} needs a chip label`);
        assert.ok(t.hint.trim().length > 20, `${t.id} needs a real sentence, not a category`);
        assert.ok(t.thanks.trim().length > 20, `${t.id} needs its own thank-you`);
        assert.ok(t.thanks.includes('{amount}'), `${t.id} thanks must name the amount`);
    }
});

test('support config: nobody is named, and nobody is a lone hero', () => {
    // Two things the appeal must never lean on. A NAME turns a thank-you from
    // the app into a note from a stranger, and makes the whole feature read as a
    // favour to a person rather than as keeping a thing the reader uses alive.
    // "Built by one person" is the same move in the other direction: asking for
    // sympathy for the maker instead of for the product.
    const strings = [
        JSON.stringify(SupportMoneyConfigService.getSupportMoneyConfig()),
        ...Object.entries(SupportMoneyConfigService.homeConfigKeys())
            .filter(([k]) => k !== 'support_money.card.json')
            .map(([, v]) => v),
    ];
    for (const raw of strings) {
        assert.ok(!/\bNikhil\b|\bNick\b/i.test(raw), `no personal name in support copy: ${raw.slice(0, 120)}`);
        assert.ok(!/one person|single developer|solo dev/i.test(raw),
            `no lone-maker appeal in support copy: ${raw.slice(0, 120)}`);
    }
});

test('support config: the reward screen carries no status label', () => {
    // A SUPPORTER pill and a "for the next 30 days" line is a label where a
    // thank-you belongs. Someone who has just given money does not need to be
    // told what they now count as.
    const keys = SupportMoneyConfigService.homeConfigKeys();
    assert.strictEqual(keys['support_money.thanks.supporter'], undefined);
    assert.strictEqual(keys['support_money.thanks.dismiss'], undefined, 'the way out is an icon, not a worded button');
    assert.ok(keys['support_money.thanks.close'], 'but the close control still needs a label for screen readers');
});

test('support config: the badge names the app and thanks the person', () => {
    // "Supporter" alone could be a supporter of anything.
    const badge = SupportMoneyConfigService.getSupportMoneyConfig().badge;
    assert.ok(/Stationly/i.test(badge.label), 'the badge names the app');
    assert.ok(/\p{Extended_Pictographic}/u.test(badge.label), 'and carries the thank-you glyph');
});

test('support config: the thank-you says something, and says nothing meaningless', () => {
    // `board_lines` used to read "The board stays lit / +1 day" and
    // "Supporter / 30 days" — a receipt for something nobody bought. The
    // reward screen's job is a sentence about what the money does, which is
    // `note`; if a future operator puts figures back they must be real, so the
    // field survives while the default is empty.
    const thanks = SupportMoneyConfigService.getSupportMoneyConfig().thanks;
    assert.deepStrictEqual(thanks.board_lines, [], 'no invented figures on the reward screen');
    assert.ok(thanks.title_lines.length >= 1, 'the reward screen needs a headline');
    assert.ok(thanks.note.length > 80, 'the thank-you has to be a real note, not a label');
    assert.strictEqual(thanks.confetti, true);
});

test('support config: the badge window is NOT served to the client', () => {
    // The client does not decide who is a supporter — `supportMoney.isActiveSupporter`
    // on the profile response does, computed server-side. Serving the window as
    // well would hand out a second copy of a decision only one side makes, and
    // the two would disagree the moment an operator moved it.
    const raw = JSON.stringify(SupportMoneyConfigService.getSupportMoneyConfig());
    assert.ok(!/duration_days/.test(raw), 'no badge window in the payload');
    assert.ok(!/\{days\}/.test(raw), 'and no copy that would need one to interpolate');
    for (const [k, v] of Object.entries(SupportMoneyConfigService.homeConfigKeys())) {
        if (k === 'support_money.card.json') continue;
        assert.ok(!/\{days\}/.test(v), `${k} must not interpolate a day count`);
    }
    // The env var still exists — it is what `isActiveSupporter` is measured
    // against. It just never leaves the server.
    assert.strictEqual(SupportMoneyConfigService.badgeDurationDays(), 30);
});

test('support config: the badge shows on home as well as profile', () => {
    // One mark on the avatar the user already looks at. It is the only place
    // the thank-you is visible without opening Profile, and it is a mark rather
    // than a banner precisely so it can live there permanently.
    assert.strictEqual(SupportMoneyConfigService.getSupportMoneyConfig().badge.show_on_home, true);
});

test('support config: the payment method token is platform-neutral', () => {
    // A regression guard for the "platform flexible" requirement — the SDUI
    // payload must never name an iOS-only mechanism.
    const raw = JSON.stringify(SupportMoneyConfigService.getSupportMoneyConfig());
    for (const banned of [/apple ?pay/i, /google ?pay/i, /face ?id/i, /touch ?id/i, /storekit/i]) {
        assert.ok(!banned.test(raw), `no ${banned} literal in the payload`);
    }
    assert.strictEqual(SupportMoneyConfigService.getSupportMoneyConfig().cta.method, 'native_pay');
});

// ─── SUPPORT_MONEY: pure helpers ────────────────────────────────────────────────

test('support: txnIdFor prefers the checkout session over the event', () => {
    // The session is the unit of "a payment". One session can emit TWO
    // crediting events (`completed` while a delayed method is unpaid, then
    // `async_payment_succeeded` when it settles), so keying the ledger on the
    // event id would let a single payment land twice.
    assert.strictEqual(txnIdFor({ id: 'cs_test_abc' }, 'evt_1'), 'cs_test_abc');
    assert.strictEqual(txnIdFor({ id: 'cs_test_abc' }, 'evt_2'), 'cs_test_abc',
        'the same session under a different event is the same transaction');
});

test('support: txnIdFor falls back to the event id rather than an empty key', () => {
    // An empty key would make every unidentifiable payment collide with every
    // other one, so the SECOND unattributable payment would look like a
    // duplicate of the first and be silently dropped.
    assert.strictEqual(txnIdFor({}, 'evt_9'), 'evt_9');
    assert.strictEqual(txnIdFor(undefined, 'evt_9'), 'evt_9');
    assert.strictEqual(txnIdFor({ id: '' }, 'evt_9'), 'evt_9');
});

test('support web config: closed until the switch is on and all four links are Stripe links', () => {
    const keys = ['T4', 'T8', 'T12', 'CUSTOM'].map((k) => `SUPPORT_MONEY_WEB_PAYMENT_URL_${k}`);
    const saved = Object.fromEntries([...keys, 'SUPPORT_MONEY_WEB_ENABLED'].map((k) => [k, process.env[k]]));
    const setLinks = (fn: (k: string) => string) => keys.forEach((k) => { process.env[k] = fn(k); });
    try {
        process.env.SUPPORT_MONEY_WEB_ENABLED = 'true';
        keys.forEach((k) => delete process.env[k]);
        let cfg = SupportMoneyConfigService.getWebConfig();
        assert.strictEqual(cfg.enabled, false, 'no links -> closed');
        assert.ok(cfg.tiers.every((t) => t.url === ''));

        // One non-Stripe link closes the whole ladder, and no url leaks out.
        setLinks((k) => (k.endsWith('T8') ? 'https://evil.example/pay' : `https://buy.stripe.com/test_${k}`));
        cfg = SupportMoneyConfigService.getWebConfig();
        assert.strictEqual(cfg.enabled, false, 'foreign host -> closed');
        assert.ok(cfg.tiers.every((t) => t.url === ''));

        setLinks((k) => (k.endsWith('T8') ? 'http://buy.stripe.com/test_x' : `https://buy.stripe.com/test_${k}`));
        assert.strictEqual(SupportMoneyConfigService.getWebConfig().enabled, false, 'http -> closed');

        // All valid: open, tagged as web, any pre-set reference overwritten.
        setLinks((k) => `https://buy.stripe.com/test_${k}?client_reference_id=someone`);
        cfg = SupportMoneyConfigService.getWebConfig();
        assert.strictEqual(cfg.enabled, true);
        assert.deepStrictEqual(cfg.tiers.map((t) => t.id), ['t4', 't8', 't12', 'custom']);
        assert.deepStrictEqual(cfg.tiers.map((t) => t.display), ['£4', '£8', '£12', 'Your call']);
        for (const t of cfg.tiers) {
            const u = new URL(t.url);
            assert.strictEqual(u.hostname, 'buy.stripe.com');
            assert.strictEqual(u.searchParams.get('client_reference_id'), 'web');
        }
        assert.ok(cfg.thanks.title && cfg.thanks.note);

        process.env.SUPPORT_MONEY_WEB_ENABLED = 'false';
        cfg = SupportMoneyConfigService.getWebConfig();
        assert.strictEqual(cfg.enabled, false, 'switch off -> closed');
        assert.ok(cfg.tiers.every((t) => t.url === ''));

        // Voice rules hold for the website copy too.
        const copy = JSON.stringify(SupportMoneyConfigService.getWebConfig());
        assert.ok(!/[\u2013\u2014]/.test(copy), 'no en or em dashes');
        assert.ok(!/coffee|donat|subscri/i.test(copy), 'no coffee, donate or subscribe');
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test('support: isUsableUid rejects the un-attributable', () => {
    assert.strictEqual(isUsableUid('abc123'), true);
    assert.strictEqual(isUsableUid(''), false);
    assert.strictEqual(isUsableUid(undefined), false);
    assert.strictEqual(isUsableUid(null), false);
    assert.strictEqual(isUsableUid(123 as unknown), false);
    assert.strictEqual(isUsableUid('x'.repeat(129)), false);
    // The website's marker is not an account, it is the web contribution path.
    assert.strictEqual(isUsableUid('web'), false);
});

// ─── SUPPORT_MONEY: projectSupportMoneyForClient (the read projection) ───────

const WINDOW = 30 * 86_400_000;

test('support view: a contribution inside the window is an active supporter', () => {
    const now = 2_000_000_000_000;
    const view = projectSupportMoneyForClient(
        [{ txnId: 'cs_1', atMs: now - 86_400_000, amountMinor: 800, currency: 'GBP' }],
        now, WINDOW,
    );
    assert.strictEqual(view.isActiveSupporter, true);
    assert.strictEqual(view.count, 1);
    assert.strictEqual(view.entries.length, 1);
    assert.strictEqual(view.entries[0].txnId, 'cs_1');
});

test('support view: activeUntilMs is the end of the window while active, 0 otherwise', () => {
    // What lets the app keep a supporter's badge through a failed request
    // without ever showing it past the server's own end (the app shows a
    // remembered answer only while now < activeUntilMs).
    const now = 2_000_000_000_000;
    const at = now - 86_400_000;
    const active = projectSupportMoneyForClient(
        [{ txnId: 'cs_1', atMs: at, amountMinor: 800, currency: 'GBP' }], now, WINDOW);
    assert.strictEqual(active.activeUntilMs, at + WINDOW);
    const lapsed = projectSupportMoneyForClient(
        [{ txnId: 'cs_1', atMs: now - WINDOW, amountMinor: 800, currency: 'GBP' }], now, WINDOW);
    assert.strictEqual(lapsed.isActiveSupporter, false);
    assert.strictEqual(lapsed.activeUntilMs, 0, 'no end to remember for a badge that is not showing');
    assert.strictEqual(projectSupportMoneyForClient(undefined, now, WINDOW).activeUntilMs, 0, 'never contributed');
});

test('support view: the badge lapses on its own the instant the window passes', () => {
    const now = 2_000_000_000_000;
    const rows = [{ txnId: 'cs_1', atMs: now - WINDOW, amountMinor: 800, currency: 'GBP' }];
    assert.strictEqual(projectSupportMoneyForClient(rows, now, WINDOW).isActiveSupporter, false);
    assert.strictEqual(projectSupportMoneyForClient(rows, now - 1, WINDOW).isActiveSupporter, true,
        'one millisecond earlier it is still active');
    // Derived from the clock, so there is no expiry job and no stored state to
    // go stale: a phone offline for the whole month comes back to the truth.
});

test('support view: only the NEWEST row is served, however many are stored', () => {
    // The store keeps everything because reconciling against Stripe needs it.
    // The client needs exactly one. Serving the rest would be building a
    // transaction history by accident — the one thing this feature has said
    // from the start it will never have.
    const now = 2_000_000_000_000;
    const view = projectSupportMoneyForClient([
        { txnId: 'cs_old', atMs: now - 200 * 86_400_000, amountMinor: 400, currency: 'GBP' },
        { txnId: 'cs_new', atMs: now - 86_400_000, amountMinor: 1200, currency: 'GBP' },
        { txnId: 'cs_mid', atMs: now - 90 * 86_400_000, amountMinor: 800, currency: 'GBP' },
    ], now, WINDOW);
    assert.strictEqual(view.entries.length, 1, 'never more than the latest');
    assert.strictEqual(view.entries[0].txnId, 'cs_new');
    assert.strictEqual(view.count, 3, 'but the count still sees all of them');
    assert.strictEqual(view.isActiveSupporter, true);
});

test('support view: the badge window can only move FORWARD, structurally', () => {
    // The old model enforced this by hand as `until = max(existing, new)`. It
    // is now impossible to violate: the window is measured from the LATEST row,
    // and a later row is by definition later. A £4 top-up cannot shorten a
    // badge a £12 contribution bought, because there is no stored `until` for
    // it to shorten.
    const now = 2_000_000_000_000;
    const big = { txnId: 'cs_big', atMs: now - 10 * 86_400_000, amountMinor: 1200, currency: 'GBP' };
    const topUp = { txnId: 'cs_small', atMs: now, amountMinor: 400, currency: 'GBP' };
    const after = projectSupportMoneyForClient([big, topUp], now + 25 * 86_400_000, WINDOW);
    assert.strictEqual(after.isActiveSupporter, true,
        'the £4 top-up EXTENDED the badge past where the £12 alone would have ended');
});

test('support view: an absent, empty, or malformed record is a well-formed non-supporter', () => {
    const now = Date.now();
    const none = { isActiveSupporter: false, activeUntilMs: 0, count: 0, entries: [] };
    assert.deepStrictEqual(projectSupportMoneyForClient(undefined, now, WINDOW), none);
    assert.deepStrictEqual(projectSupportMoneyForClient([], now, WINDOW), none);
    // Never a fabricated £0 row: a sentinel would be a lie in the data, and
    // `isActiveSupporter` already answers what it would have been invented for.
    assert.deepStrictEqual(projectSupportMoneyForClient({ status: 'active' }, now, WINDOW), none,
        'the OLD object shape reads as no contributions, rather than throwing');
    assert.deepStrictEqual(projectSupportMoneyForClient('nonsense', now, WINDOW), none);
});

test('support view: rows missing a usable timestamp are dropped, not counted', () => {
    // A row with no `atMs` cannot be dated, so it can neither hold the badge
    // open nor be trusted as "the latest". Counting it would inflate the copy
    // ("you have done this 3 times") off a row nothing else can use.
    const now = 2_000_000_000_000;
    const view = projectSupportMoneyForClient([
        { txnId: 'cs_ok', atMs: now, amountMinor: 800, currency: 'GBP' },
        { txnId: 'cs_broken', amountMinor: 800, currency: 'GBP' },
        { txnId: 'cs_zero', atMs: 0, amountMinor: 800, currency: 'GBP' },
        null,
    ], now, WINDOW);
    assert.strictEqual(view.count, 1);
    assert.strictEqual(view.entries[0].txnId, 'cs_ok');
});

test('support view: stored rows are read newest-first regardless of stored order', () => {
    const now = 2_000_000_000_000;
    const rows = readSupportMoneyEntries([
        { txnId: 'a', atMs: 100, amountMinor: 1, currency: 'gbp' },
        { txnId: 'c', atMs: 300, amountMinor: 1, currency: 'gbp' },
        { txnId: 'b', atMs: 200, amountMinor: 1, currency: 'gbp' },
    ]);
    assert.deepStrictEqual(rows.map(r => r.txnId), ['c', 'b', 'a']);
    assert.strictEqual(rows[0].currency, 'GBP', 'currency is normalised uppercase');
});

// ─── SUPPORT_MONEY: SupportMoneyService event handling + idempotency ────────────────

/** Run [body] with an in-memory `stripe_events` table behind LocalDbService. */
async function withStripeEventLedger(body: (seen: Set<string>) => Promise<void>): Promise<void> {
    const anyLocal = LocalDbService as any;
    const savedGet = anyLocal.get;
    const savedRun = anyLocal.run;
    const seen = new Set<string>();
    anyLocal.get = async (q: string, params: any[]) => {
        if (/stripe_events/.test(q)) return seen.has(params[0]) ? { event_id: params[0] } : undefined;
        return savedGet ? savedGet.call(LocalDbService, q, params) : undefined;
    };
    anyLocal.run = async (q: string, params: any[]) => {
        if (/stripe_events/.test(q)) { seen.add(params[0]); return; }
        return savedRun ? savedRun.call(LocalDbService, q, params) : undefined;
    };
    try { await body(seen); } finally {
        anyLocal.get = savedGet;
        anyLocal.run = savedRun;
    }
}

/** Swap UserService.recordSupportMoney for a recorder that never touches Firestore. */
async function withRecordSupportMoneySpy(
    impl: (input: any) => Promise<{ recorded: boolean; reason?: string; count: number }>,
    body: (calls: any[]) => Promise<void>,
): Promise<void> {
    const anyUS = UserService as any;
    const saved = anyUS.recordSupportMoney;
    const calls: any[] = [];
    anyUS.recordSupportMoney = async (input: any) => { calls.push(input); return impl(input); };
    try { await body(calls); } finally { anyUS.recordSupportMoney = saved; }
}

const checkoutEvent = (over: Record<string, unknown> = {}) => ({
    id: 'evt_' + Math.random().toString(36).slice(2),
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: {
        id: 'cs_test_1',
        client_reference_id: 'uid-alice',
        amount_total: 300,
        currency: 'gbp',
        mode: 'payment',
        payment_status: 'paid',
        ...over,
    } },
});

test('support service: a delayed payment settling later still credits the account', async () => {
    // Card / Apple Pay complete already `paid`. Bank debits and some wallets
    // complete `unpaid` and settle minutes-to-days later, when Stripe sends
    // `checkout.session.async_payment_succeeded`. Handling only `completed`
    // took the money and never granted the badge.
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const ev = checkoutEvent();
                (ev as any).type = 'checkout.session.async_payment_succeeded';
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'recorded');
                assert.strictEqual(calls.length, 1, 'the settled payment credited the account');
                assert.ok(seen.has(ev.id));
            },
        );
    });
});

test('support service: the unpaid half of a delayed payment is ignored, not credited', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const out = await SupportMoneyService.processStripeEvent(
                    checkoutEvent({ payment_status: 'unpaid' }),
                );
                assert.strictEqual(out.status, 'ignored');
                assert.strictEqual(calls.length, 0, 'nothing credited until it settles');
            },
        );
    });
});

test('support service: a ledger read failure asks Stripe to retry rather than answering handled', async () => {
    // The dangerous shape: if a SQLite read failure were treated as "already
    // seen", the route would answer 200, Stripe would never redeliver, and a
    // real contribution would be gone with no trace but a warning line.
    const anyLocal = LocalDbService as any;
    const savedGet = anyLocal.get;
    anyLocal.get = async () => { throw new Error('sqlite unavailable'); };
    try {
        await assert.rejects(
            () => SupportMoneyService.processStripeEvent(checkoutEvent()),
            /sqlite unavailable/,
            'the failure propagates, so the route can 500 and Stripe retries',
        );
    } finally {
        anyLocal.get = savedGet;
    }
});

test('support service: a payment for an account that no longer exists is unattributed, not duplicate', async () => {
    // `recorded:false` used to mean both "Stripe redelivered" and "nobody was
    // credited". The second is money on the floor and must be distinguishable.
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: false, reason: 'missing_account', count: 0 }),
            async () => {
                const out = await SupportMoneyService.processStripeEvent(checkoutEvent());
                assert.strictEqual(out.status, 'unattributed');
            },
        );
    });
});

test('support service: a genuine redelivery caught by the document guard is still a duplicate', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: false, reason: 'duplicate_txn', count: 0 }),
            async () => {
                const out = await SupportMoneyService.processStripeEvent(checkoutEvent());
                assert.strictEqual(out.status, 'duplicate');
            },
        );
    });
});

test('support config: every checkout url carries the {uid} attribution placeholder', () => {
    // A checkout opened without `client_reference_id` reaches the webhook with
    // nobody to credit and can only be fixed by hand. Serving the placeholder
    // in the URL makes attribution the same `{uid}` substitution every other
    // field uses, so no client can forget the parameter name.
    const prev = { ...process.env };
    process.env.SUPPORT_MONEY_PAYMENT_URL_T4 = 'https://buy.stripe.com/test_A';
    process.env.SUPPORT_MONEY_PAYMENT_URL_T8 = 'https://buy.stripe.com/test_B?locale=en';
    process.env.SUPPORT_MONEY_PAYMENT_URL_T12 = 'https://buy.stripe.com/test_C?client_reference_id={uid}';
    process.env.SUPPORT_MONEY_PAYMENT_URL_ONEOFF = 'https://buy.stripe.com/test_D';
    try {
        const cfg = SupportMoneyConfigService.getSupportMoneyConfig();
        const byId = Object.fromEntries(cfg.tiers.map(t => [t.id, t.url]));
        assert.strictEqual(byId.t4, 'https://buy.stripe.com/test_A?client_reference_id={uid}');
        assert.strictEqual(byId.t8, 'https://buy.stripe.com/test_B?locale=en&client_reference_id={uid}',
            'an existing query string keeps its parameters');
        assert.strictEqual(byId.t12, 'https://buy.stripe.com/test_C?client_reference_id={uid}',
            'a link the operator already templated is left alone');
        assert.strictEqual(cfg.cta.url_oneoff, 'https://buy.stripe.com/test_D?client_reference_id={uid}');
    } finally {
        process.env = prev;
    }
});

test('support config: an unset checkout url stays empty rather than becoming a bare query string', () => {
    const prev = { ...process.env };
    for (const k of ['T4', 'T8', 'T12', 'ONEOFF', 'MONTHLY']) delete process.env[`SUPPORT_MONEY_PAYMENT_URL_${k}`];
    try {
        const cfg = SupportMoneyConfigService.getSupportMoneyConfig();
        for (const t of cfg.tiers) assert.strictEqual(t.url, '', `${t.id} is inert, not broken`);
        assert.strictEqual(cfg.cta.url_oneoff, '');
        assert.strictEqual(cfg.cta.url_monthly, '');
    } finally {
        process.env = prev;
    }
});

test('support service: a paid checkout records a contribution and marks the event', async () => {
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const ev = checkoutEvent();
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'recorded');
                assert.strictEqual(calls.length, 1);
                assert.strictEqual(calls[0].uid, 'uid-alice');
                assert.strictEqual(calls[0].txnId, 'cs_test_1', 'keyed on the checkout session');
                assert.strictEqual(calls[0].amountMinor, 300);
                assert.strictEqual(calls[0].currency, 'GBP');
                assert.strictEqual(calls[0].tier, undefined, 'no tier is stored any more');
                assert.ok(seen.has(ev.id), 'event id is in the ledger after processing');
            },
        );
    });
});

test('support service: a redelivered event is a no-op duplicate (does not re-credit)', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const ev = checkoutEvent();
                await SupportMoneyService.processStripeEvent(ev);
                const second = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(second.status, 'duplicate');
                assert.strictEqual(calls.length, 1, 'recordSupportMoney called exactly once across two deliveries');
            },
        );
    });
});

test('support service: a subscription checkout records the same row a one-off does', async () => {
    // There is no tier distinction left to get wrong. Under the ledger model a
    // renewal would simply be another row, so a recurring supporter keeps the
    // badge by paying rather than by a subscription-shaped special case — which
    // is what the old "grant a conservative 31 days" branch was standing in for.
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                await SupportMoneyService.processStripeEvent(
                    checkoutEvent({ mode: 'subscription', amount_total: 249 }),
                );
                assert.strictEqual(calls[0].amountMinor, 249);
                assert.strictEqual(calls[0].txnId, 'cs_test_1');
            },
        );
    });
});

test('support service: a missing client_reference_id is unattributed, not credited', async () => {
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const ev = checkoutEvent({ client_reference_id: undefined });
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'unattributed');
                assert.strictEqual(calls.length, 0, 'no account was credited');
                assert.ok(seen.has(ev.id), 'still marked so Stripe stops retrying a payment that can never attach');
            },
        );
    });
});

/** Capture receipt requests instead of sending them. */
async function withReceiptSpy(body: (issued: any[]) => Promise<void>): Promise<void> {
    const saved = SupportReceiptService.request;
    const issued: any[] = [];
    SupportReceiptService.request = async (input: any) => { issued.push(input); };
    try { await body(issued); } finally { SupportReceiptService.request = saved; }
}

/**
 * Run [body] with the REAL receipt service switched on and broken underneath:
 * the start time cannot be loaded and no claim can be written (a Firestore
 * outage, a bad `support_meta` document). Errors it logs are collected.
 */
async function withBrokenReceipts(body: (logged: string[]) => Promise<void>): Promise<void> {
    const anyR = SupportReceiptService as any;
    const saved = { enabled: anyR.enabled, since: anyR.sinceLoader, store: anyR.store, error: console.error };
    const logged: string[] = [];
    anyR.enabled = true;
    anyR.sinceLoader = async () => { throw new Error('support_meta unreadable'); };
    anyR.store = { claim: async () => { throw new Error('claim write failed'); } };
    SupportReceiptService.resetForTest();
    console.error = (...a: any[]) => { logged.push(a.map(String).join(' ')); };
    try { await body(logged); } finally {
        console.error = saved.error;
        anyR.enabled = saved.enabled; anyR.sinceLoader = saved.since; anyR.store = saved.store;
        SupportReceiptService.resetForTest();
    }
}

/** Swap the web_donations writer. A boolean result means { isNew: b }. */
async function withWebDonations(impl: (d: any) => Promise<boolean | { isNew: boolean; onAccount?: boolean }>, body: (saved: any[]) => Promise<void>): Promise<void> {
    const savedFn = SupportMoneyService.recordWebDonation;
    const saved: any[] = [];
    SupportMoneyService.recordWebDonation = async (d) => {
        saved.push(d);
        const r = await impl(d);
        return typeof r === 'boolean' ? { isNew: r } : r;
    };
    try { await body(saved); } finally { SupportMoneyService.recordWebDonation = savedFn; }
}

test('support service: a website payment is saved and sent one receipt', async () => {
    await withStripeEventLedger(async seen => {
        await withWebDonations(async () => true, async saved => {
            await withReceiptSpy(async issued => {
                const ev = checkoutEvent({
                    client_reference_id: 'web',
                    customer_details: { email: 'Donor@Example.com ', name: 'Kind Supporter' },
                    amount_total: 800, currency: 'gbp', payment_intent: 'pi_123',
                });
                (ev as any).created = 1_790_000_000;
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'web');
                assert.strictEqual(saved.length, 1);
                assert.strictEqual(saved[0].email, 'donor@example.com');
                assert.strictEqual(saved[0].amountMinor, 800);
                assert.ok(seen.has(ev.id));
                assert.strictEqual(issued.length, 1);
                const r = issued[0];
                assert.strictEqual(r.rail, 'stripe');
                assert.strictEqual(r.email, 'donor@example.com');
                assert.strictEqual(r.name, 'Kind Supporter');
                assert.strictEqual(r.uid, null);
                assert.strictEqual(r.linkedToAccount, false);
                assert.strictEqual(r.storeRef, 'pi_123');
                assert.strictEqual(r.paidAtMs, 1_790_000_000_000, 'the time Stripe took the payment');
                assert.strictEqual(r.test, true, 'livemode:false is a test payment');
            });
        });
    });
});

test('support service: a website payment redelivered asks for its receipt again (the claim stops a second email)', async () => {
    // Asking again is what heals a first delivery whose claim failed: that
    // delivery answered 500, and this redelivery finds the payment saved.
    await withStripeEventLedger(async seen => {
        await withWebDonations(async () => ({ isNew: false }), async () => {
            await withReceiptSpy(async issued => {
                const ev = checkoutEvent({ client_reference_id: 'web', customer_details: { email: 'd@example.com' } });
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'web');
                assert.strictEqual((out as any).duplicate, true);
                assert.strictEqual(issued.length, 1);
                assert.strictEqual(issued[0].txnId, 'cs_test_1');
                assert.ok(seen.has(ev.id));
            });
        });
    });
});

test('support service: a broken receipt system NEVER fails the webhook: the payment is recorded, the event marked', async () => {
    await withStripeEventLedger(async seen => {
        await withBrokenReceipts(async logged => {
            await withWebDonations(async () => true, async saved => {
                const ev = checkoutEvent({ client_reference_id: 'web', customer_details: { email: 'd@example.com' } });
                const out = await SupportMoneyService.processStripeEvent(ev);
                assert.strictEqual(out.status, 'web', 'Stripe gets its 200');
                assert.strictEqual(saved.length, 1);
                assert.ok(seen.has(ev.id), 'marked: Stripe is not made to retry for a receipt');
            });
            await withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any), async () => {
                const ev = checkoutEvent();
                assert.strictEqual((await SupportMoneyService.processStripeEvent(ev)).status, 'recorded');
                assert.ok(seen.has(ev.id));
            });
            assert.ok(logged.some(l => /the hourly reconcile will pick it up/.test(l)), 'logged as a receipt problem');
            assert.ok(!logged.some(l => /recording failed/.test(l)), 'never as a failed payment');
        });
    });
});

test('support service: a website payment that fails to save makes Stripe retry, unmarked', async () => {
    await withStripeEventLedger(async seen => {
        await withWebDonations(async () => { throw new Error('firestore down'); }, async () => {
            await withReceiptSpy(async issued => {
                const ev = checkoutEvent({ client_reference_id: 'web', customer_details: { email: 'd@example.com' } });
                await assert.rejects(() => SupportMoneyService.processStripeEvent(ev), /firestore down/);
                assert.ok(!seen.has(ev.id), 'not marked: the redelivery must save it');
                assert.strictEqual(issued.length, 0, 'no receipt for a payment we have not saved');
            });
        });
    });
});

test('support service: an account payment sends a linked receipt, falling back to the account email', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1, contact: { email: 'alice@example.com', displayName: 'Alice Smith' } } as any),
            async () => {
                await withReceiptSpy(async issued => {
                    await SupportMoneyService.processStripeEvent(checkoutEvent());
                    assert.strictEqual(issued.length, 1);
                    assert.strictEqual(issued[0].email, 'alice@example.com');
                    assert.strictEqual(issued[0].name, 'Alice Smith');
                    assert.strictEqual(issued[0].uid, 'uid-alice');
                    assert.strictEqual(issued[0].linkedToAccount, true);
                    await SupportMoneyService.processStripeEvent(checkoutEvent({ customer_details: { email: 'card@example.com', name: 'A S' } }));
                    assert.strictEqual(issued[1].email, 'card@example.com', 'the address typed at checkout wins');
                });
            },
        );
    });
});

test('support service: a duplicate account payment asks again and is still a duplicate', async () => {
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: false, reason: 'duplicate_txn', count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
            async () => {
                await withReceiptSpy(async issued => {
                    const ev = checkoutEvent({ customer_details: { email: 'a@example.com' } });
                    const out = await SupportMoneyService.processStripeEvent(ev);
                    assert.strictEqual(out.status, 'duplicate');
                    assert.strictEqual(issued.length, 1, 'the claim decides; a second email is not sent there');
                    assert.ok(seen.has(ev.id));
                });
            },
        );
    });
});

test('support service: a payment for a deleted account is kept as a website payment with an unlinked receipt', async () => {
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: false, reason: 'missing_account', count: 0 }),
            async () => {
                await withWebDonations(async () => true, async saved => {
                    await withReceiptSpy(async issued => {
                        const ev = checkoutEvent({ customer_details: { email: 'gone@example.com' } });
                        const out = await SupportMoneyService.processStripeEvent(ev);
                        assert.strictEqual(out.status, 'unattributed');
                        assert.strictEqual(saved.length, 1);
                        assert.ok(seen.has(ev.id));
                        assert.strictEqual(issued.length, 1);
                        assert.strictEqual(issued[0].linkedToAccount, false, 'no badge to promise');
                    });
                });
            },
        );
    });
});

test('support service: the unattributed log masks the payer email', async () => {
    await withStripeEventLedger(async () => {
        const logged: string[] = [];
        const orig = console.error;
        console.error = (...a: any[]) => { logged.push(a.join(' ')); };
        try {
            await SupportMoneyService.processStripeEvent(checkoutEvent({
                client_reference_id: undefined, customer_details: { email: 'private.person@example.com' },
            }));
        } finally { console.error = orig; }
        const line = logged.find(l => l.includes('UNATTRIBUTED')) ?? '';
        assert.ok(line, 'still logged loudly');
        assert.ok(!line.includes('private.person@'), 'the address is masked');
        assert.ok(line.includes('p***@example.com'));
    });
});

test('support service: an unpaid completed session is ignored', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                const out = await SupportMoneyService.processStripeEvent(checkoutEvent({ payment_status: 'unpaid' }));
                assert.strictEqual(out.status, 'ignored');
                assert.strictEqual(calls.length, 0);
            },
        );
    });
});

test('support service: subscription lifecycle events are acknowledged but not applied (Phase 2)', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1 }),
            async calls => {
                for (const t of ['customer.subscription.updated', 'customer.subscription.deleted']) {
                    const out = await SupportMoneyService.processStripeEvent({ id: 'evt_' + t, type: t, livemode: false });
                    assert.strictEqual(out.status, 'ignored');
                }
                assert.strictEqual(calls.length, 0);
            },
        );
    });
});

test('support service: an unknown event type is ignored', async () => {
    await withStripeEventLedger(async () => {
        const out = await SupportMoneyService.processStripeEvent({ id: 'evt_x', type: 'invoice.paid', livemode: false });
        assert.strictEqual(out.status, 'ignored');
    });
});

test('support service: a genuine recordSupportMoney failure propagates (so the webhook 500s and Stripe retries)', async () => {
    await withStripeEventLedger(async seen => {
        await withRecordSupportMoneySpy(
            async () => { throw new Error('firestore down'); },
            async () => {
                const ev = checkoutEvent();
                await assert.rejects(() => SupportMoneyService.processStripeEvent(ev), /firestore down/);
                assert.ok(!seen.has(ev.id), 'NOT marked processed — the retry must be able to apply it');
            },
        );
    });
});

test('support service: recordSupportMoney returning {recorded:false} is treated as a duplicate', async () => {
    await withStripeEventLedger(async () => {
        await withRecordSupportMoneySpy(
            async () => ({ recorded: false, count: 0 }),
            async () => {
                const out = await SupportMoneyService.processStripeEvent(checkoutEvent());
                assert.strictEqual(out.status, 'duplicate');
            },
        );
    });
});

// ─── SUPPORT_MONEY: UserService.recordSupportMoney (the Firestore transaction) ──────────

/** Run [body] with `db.runTransaction` backed by one fake `users/{uid}` doc. */
async function withSupportMoneyUserDoc(
    stored: Record<string, unknown> | null,
    body: (written: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
    const written: Record<string, unknown>[] = [];
    const anyDb = db as any;
    const savedTx = anyDb.runTransaction;
    const anyUS = UserService as any;
    const savedCollection = anyUS.collection;
    const savedAfter = anyUS.afterContentWrite;
    let afterCalls = 0;

    anyUS.collection = { doc: () => ({}) };
    anyUS.afterContentWrite = () => { afterCalls++; };
    anyDb.runTransaction = async (fn: (tx: unknown) => Promise<unknown>) => {
        return fn({
            get: async () => ({ exists: stored !== null, data: () => stored ?? undefined }),
            update: (_ref: unknown, patch: Record<string, unknown>) => { written.push(patch); },
        });
    };
    try {
        await body(written);
        (body as any).afterCalls = afterCalls;
    } finally {
        anyDb.runTransaction = savedTx;
        anyUS.collection = savedCollection;
        anyUS.afterContentWrite = savedAfter;
    }
}

test('recordSupportMoney: a first contribution appends a row, bumps stateRev, fans out', async () => {
    const now = 3_000_000_000_000;
    await withSupportMoneyUserDoc({ stateRev: 5 }, async written => {
        const r = await UserService.recordSupportMoney({
            uid: 'u', txnId: 'cs_a', amountMinor: 500, currency: 'gbp', nowMs: now,
        });
        assert.strictEqual(r.recorded, true);
        assert.strictEqual(r.count, 1);
        assert.strictEqual(written.length, 1);
        const patch: any = written[0];
        assert.deepStrictEqual(patch.supportMoney, [
            { txnId: 'cs_a', atMs: now, amountMinor: 500, currency: 'GBP' },
        ], 'four fields, nothing derived, nothing spare');
        // stateRev bump is a FieldValue sentinel — present and not a plain number.
        assert.ok(patch.stateRev && typeof patch.stateRev === 'object');
    });
});

test('recordSupportMoney: a second contribution APPENDS rather than overwriting', async () => {
    const now = 3_000_000_000_000;
    const first = { txnId: 'cs_a', atMs: now - 5 * 86_400_000, amountMinor: 1200, currency: 'GBP' };
    await withSupportMoneyUserDoc({ stateRev: 5, supportMoney: [first] }, async written => {
        const r = await UserService.recordSupportMoney({
            uid: 'u', txnId: 'cs_b', amountMinor: 300, nowMs: now,
        });
        const patch: any = written[0];
        assert.strictEqual(r.count, 2);
        assert.strictEqual(patch.supportMoney.length, 2);
        assert.strictEqual(patch.supportMoney[0].txnId, 'cs_b', 'newest first, matching the read order');
        assert.strictEqual(patch.supportMoney[1].txnId, 'cs_a', 'the older row is kept, for reconciliation');
    });
});

test('recordSupportMoney: the SAME txnId already on the doc is a no-op', async () => {
    const now = 3_000_000_000_000;
    await withSupportMoneyUserDoc(
        { supportMoney: [{ txnId: 'cs_dup', atMs: now - 1000, amountMinor: 800, currency: 'GBP' }] },
        async written => {
            const r = await UserService.recordSupportMoney({
                uid: 'u', txnId: 'cs_dup', amountMinor: 800, nowMs: now,
            });
            assert.strictEqual(r.recorded, false);
            assert.strictEqual(r.reason, 'duplicate_txn', 'a replay, not lost money');
            assert.strictEqual(written.length, 0, 'no write on a replay');
        },
    );
});

test('recordSupportMoney: an OLD row still guards, which lastEventId could not do', async () => {
    // The guard this replaces only ever remembered the most recent event, so a
    // redelivery of anything older than the last one walked straight past it
    // and credited the account twice. Every transaction is a guard now.
    const now = 3_000_000_000_000;
    await withSupportMoneyUserDoc(
        {
            supportMoney: [
                { txnId: 'cs_recent', atMs: now - 1000, amountMinor: 400, currency: 'GBP' },
                { txnId: 'cs_ancient', atMs: now - 400 * 86_400_000, amountMinor: 800, currency: 'GBP' },
            ],
        },
        async written => {
            const r = await UserService.recordSupportMoney({
                uid: 'u', txnId: 'cs_ancient', amountMinor: 800, nowMs: now,
            });
            assert.strictEqual(r.recorded, false);
            assert.strictEqual(r.reason, 'duplicate_txn');
            assert.strictEqual(written.length, 0);
        },
    );
});

test('recordSupportMoney: the two crediting events of ONE session cannot double-credit', async () => {
    // A delayed payment method completes `unpaid` and settles later, so Stripe
    // sends `checkout.session.completed` and then
    // `checkout.session.async_payment_succeeded` — different event ids, the
    // same session, the same money. Keyed on the session, the second is a
    // duplicate by construction.
    const now = 3_000_000_000_000;
    await withSupportMoneyUserDoc({ stateRev: 1 }, async written => {
        await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_delayed', amountMinor: 800, nowMs: now });
        assert.strictEqual(written.length, 1);
    });
    await withSupportMoneyUserDoc(
        { supportMoney: [{ txnId: 'cs_delayed', atMs: now, amountMinor: 800, currency: 'GBP' }] },
        async written => {
            const r = await UserService.recordSupportMoney({
                uid: 'u', txnId: 'cs_delayed', amountMinor: 800, nowMs: now + 60_000,
            });
            assert.strictEqual(r.recorded, false);
            assert.strictEqual(written.length, 0);
        },
    );
});

test('recordSupportMoney: a payment for a deleted account writes nothing and does not throw', async () => {
    await withSupportMoneyUserDoc(null, async written => {
        const r = await UserService.recordSupportMoney({
            uid: 'ghost', txnId: 'cs_ghost', amountMinor: 300,
        });
        assert.strictEqual(r.recorded, false);
        assert.strictEqual(r.reason, 'missing_account',
            'the caller must be able to tell this from a benign redelivery');
        assert.strictEqual(written.length, 0);
    });
});

test('recordSupportMoney: a missing amount writes 0 rather than undefined (Firestore rejects undefined)', async () => {
    await withSupportMoneyUserDoc({ stateRev: 1 }, async written => {
        await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_noamt' });
        const row: any = (written[0] as any).supportMoney[0];
        assert.strictEqual(row.amountMinor, 0);
        assert.strictEqual(row.currency, 'GBP', 'and a default currency, never undefined');
        for (const v of Object.values(row)) assert.notStrictEqual(v, undefined);
    });
});

test('recordSupportMoney: a garbage stored field is replaced rather than crashing the write', async () => {
    // The old OBJECT shape sitting on a document from before this model. There
    // is no migration by design (pre-launch), so the read has to treat it as
    // "no contributions" and the write has to leave a well-formed array.
    await withSupportMoneyUserDoc(
        { supportMoney: { status: 'active', until: 9_999_999_999_999, count: 7 } },
        async written => {
            const r = await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_new', amountMinor: 400 });
            assert.strictEqual(r.recorded, true);
            const rows: any = (written[0] as any).supportMoney;
            assert.ok(Array.isArray(rows) && rows.length === 1);
            assert.strictEqual(rows[0].txnId, 'cs_new');
        },
    );
});

// ─── SUPPORT PAYMENTS: the accounting ledger ────────────────────────────────

// Captured before main() replaces it with a no-op for the other tests.
const realRecordWebDonation = SupportMoneyService.recordWebDonation.bind(SupportMoneyService);

/**
 * A fake Firestore transaction over named documents (`users/u`,
 * `support_payments/x`, `web_donations/x`), recording every write.
 */
async function withFakeTx(
    docs: Record<string, any>,
    body: (writes: Array<{ op: 'set' | 'update'; path: string; data: any }>) => Promise<void>,
    opts: { failCommit?: boolean } = {},
): Promise<void> {
    const anyDb = db as any;
    const anyUS = UserService as any;
    const saved = { tx: anyDb.runTransaction, collection: anyUS.collection, after: anyUS.afterContentWrite, stale: SupportMoneyStatsService.markStale };
    const writes: Array<{ op: 'set' | 'update'; path: string; data: any }> = [];
    const pathOf = (ref: any) => ref?.path ?? ref?._fakePath;
    anyUS.collection = { doc: (id: string) => ({ _fakePath: `users/${id}` }) };
    anyUS.afterContentWrite = () => {};
    SupportMoneyStatsService.markStale = () => {};
    anyDb.runTransaction = async (fn: (tx: unknown) => Promise<unknown>) => {
        const pending: typeof writes = [];
        const out = await fn({
            get: async (ref: any) => { const d = docs[pathOf(ref)]; return { exists: d !== undefined, data: () => d }; },
            set: (ref: any, data: any) => { pending.push({ op: 'set', path: pathOf(ref), data }); },
            update: (ref: any, data: any) => { pending.push({ op: 'update', path: pathOf(ref), data }); },
        });
        if (opts.failCommit) throw new Error('commit failed');
        writes.push(...pending); // all or nothing, like a commit
        return out;
    };
    try { await body(writes); } finally {
        anyDb.runTransaction = saved.tx;
        anyUS.collection = saved.collection;
        anyUS.afterContentWrite = saved.after;
        SupportMoneyStatsService.markStale = saved.stale;
    }
}

const PAID_AT = Date.UTC(2026, 10, 28, 14, 5);
const entry = (over: Record<string, unknown> = {}) => paymentEntry({
    txnId: 'cs_live_x', rail: 'stripe', kind: 'paid', uid: 'u', linkedToAccount: true, amountMinor: 800, currency: 'gbp',
    chargedMinor: 800, chargedCurrency: 'gbp', storeRef: 'pi_1', paidAtMs: PAID_AT, ...over,
} as any, PAID_AT + 1000);

test('payments ledger: an entry is complete, normalised, and carries the receipt number the receipt will print', () => {
    const e = entry();
    assert.strictEqual(e.currency, 'GBP');
    assert.strictEqual(e.chargedCurrency, 'GBP');
    assert.strictEqual(e.receiptNumber, receiptNumber('cs_live_x', PAID_AT));
    assert.strictEqual(e.recordedAtMs, PAID_AT + 1000);
    assert.strictEqual(e.schema, 1);
    assert.ok(e.environment === 'production' || e.environment === 'staging');
    for (const k of ['txnId', 'rail', 'kind', 'uid', 'linkedToAccount', 'amountMinor', 'currency', 'chargedMinor', 'chargedCurrency',
        'storeRef', 'productId', 'regionCode', 'storeEnvironment', 'paidAtMs', 'receiptNumber', 'environment', 'note', 'recordedAtMs', 'schema']) {
        assert.ok(k in e, `has ${k}`);
        assert.notStrictEqual((e as any)[k], undefined, `${k} is never undefined (Firestore rejects undefined)`);
    }
    assert.ok(!('email' in e) && !('name' in e), 'no contact details: the ledger outlives accounts');
    const odd = entry({ amountMinor: -3, currency: 'pounds', paidAtMs: NaN, chargedMinor: null, chargedCurrency: undefined });
    assert.strictEqual(odd.amountMinor, 0);
    assert.strictEqual(odd.currency, 'GBP');
    assert.strictEqual(odd.paidAtMs, PAID_AT + 1000, 'a broken time falls back to now');
    assert.strictEqual(odd.chargedMinor, null);
    assert.strictEqual(odd.chargedCurrency, null);
    assert.strictEqual(safePaidAt('1700000000000', 1), 1700000000000);
    assert.strictEqual(safePaidAt(1e20, 7), 7);
});

test('payments ledger: kinds per rail', () => {
    assert.deepStrictEqual([undefined, null, 0, 1, 2].map(t => googleKindOf(t as any)), ['paid', 'paid', 'test', 'promo', 'promo']);
    assert.strictEqual(appleKindOf('Production'), 'paid');
    assert.strictEqual(appleKindOf('Sandbox'), 'test');
    assert.strictEqual(appleKindOf('Xcode'), 'test');
    assert.strictEqual(stripeKindOf('cs_test_a'), 'test');
    assert.strictEqual(stripeKindOf('cs_live_a'), 'paid');
    assert.strictEqual(stripeKindOf('evt_a'), 'unknown');
    assert.deepStrictEqual(['apple_1', 'google_GPA.1', 'cs_live_1'].map(railOf), ['apple', 'google', 'stripe']);
});

test('payments ledger: written in the same transaction as a new account payment', async () => {
    await withFakeTx({ 'users/u': { stateRev: 1 } }, async writes => {
        const e = entry();
        const r = await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_live_x', amountMinor: 800, currency: 'GBP', nowMs: PAID_AT, payment: e });
        assert.strictEqual(r.recorded, true);
        assert.deepStrictEqual(writes.map(w => `${w.op} ${w.path}`), [`set ${PAYMENTS_COLLECTION}/cs_live_x`, 'update users/u']);
        assert.deepStrictEqual(writes[0].data, e);
    });
});

test('payments ledger: nothing is written when the account write would not happen (failed commit, missing account)', async () => {
    await withFakeTx({ 'users/u': { stateRev: 1 } }, async writes => {
        await assert.rejects(() => UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_live_x', amountMinor: 800, nowMs: PAID_AT, payment: entry() }), /commit failed/);
        assert.strictEqual(writes.length, 0, 'the entry and the payment commit together or not at all');
    }, { failCommit: true });
    await withFakeTx({}, async writes => {
        const r = await UserService.recordSupportMoney({ uid: 'gone', txnId: 'cs_live_x', amountMinor: 800, nowMs: PAID_AT, payment: entry() });
        assert.strictEqual(r.reason, 'missing_account');
        assert.strictEqual(writes.length, 0, 'the caller records it as a website payment instead');
    });
});

test('payments ledger: a duplicate heals a missing entry and never changes an existing one', async () => {
    const user = { supportMoney: [{ txnId: 'cs_live_x', atMs: PAID_AT, amountMinor: 800, currency: 'GBP' }] };
    await withFakeTx({ 'users/u': user }, async writes => {
        const r = await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_live_x', amountMinor: 800, nowMs: PAID_AT, payment: entry() });
        assert.strictEqual(r.reason, 'duplicate_txn');
        assert.deepStrictEqual(writes.map(w => `${w.op} ${w.path}`), [`set ${PAYMENTS_COLLECTION}/cs_live_x`], 'healed, account untouched');
    });
    await withFakeTx({ 'users/u': user, [`${PAYMENTS_COLLECTION}/cs_live_x`]: { kind: 'paid' } }, async writes => {
        await UserService.recordSupportMoney({ uid: 'u', txnId: 'cs_live_x', amountMinor: 800, nowMs: PAID_AT, payment: entry({ kind: 'test' }) });
        assert.strictEqual(writes.length, 0, 'an existing entry is never overwritten');
    });
});

test('payments ledger: a website payment and its entry are one transaction; a redelivery only heals', async () => {
    const e = entry({ uid: null, linkedToAccount: false });
    let stale = 0;
    await withFakeTx({}, async writes => {
        SupportMoneyStatsService.markStale = () => { stale++; };
        const r = await realRecordWebDonation({ txnId: 'cs_live_x', eventId: 'evt_1', email: 'a@example.com', name: null,
            amountMinor: 800, currency: 'GBP', paidAtMs: PAID_AT, paymentIntent: 'pi_1', payment: e });
        assert.deepStrictEqual(r, { isNew: true });
        assert.deepStrictEqual(writes.map(w => `${w.op} ${w.path}`), [`set ${PAYMENTS_COLLECTION}/cs_live_x`, 'set web_donations/cs_live_x']);
        assert.strictEqual(writes[1].data.paidAtMs, PAID_AT);
        assert.strictEqual(writes[1].data.paymentIntent, 'pi_1');
        assert.ok(!('payment' in writes[1].data), 'the entry is not copied into web_donations');
        assert.strictEqual(stale, 1, 'a paid payment: the monthly total re-sums');
        assert.strictEqual(writes[0].data.month, londonMonth(PAID_AT), 'filed under the month Stripe took it');
    });
    await withFakeTx({ 'web_donations/cs_live_x': { amountMinor: 800 } }, async writes => {
        const r = await realRecordWebDonation({ txnId: 'cs_live_x', eventId: 'evt_2', email: null, name: null, amountMinor: 800, currency: 'GBP', payment: e });
        assert.deepStrictEqual(r, { isNew: false, onAccount: false });
        assert.deepStrictEqual(writes.map(w => `${w.op} ${w.path}`), [`set ${PAYMENTS_COLLECTION}/cs_live_x`], 'only the missing entry');
    });
    await withFakeTx({}, async () => {
        await assert.rejects(() => realRecordWebDonation({ txnId: 'cs_live_y', eventId: 'e', email: null, name: null, amountMinor: 1, currency: 'GBP', payment: e }), /commit failed/);
    }, { failCommit: true });
    // An earlier delivery booked it to an account, since deleted: not a second, website, payment.
    await withFakeTx({ [`${PAYMENTS_COLLECTION}/cs_live_z`]: { kind: 'paid', uid: 'gone', linkedToAccount: true } }, async writes => {
        const r = await realRecordWebDonation({ txnId: 'cs_live_z', eventId: 'e', email: null, name: null, amountMinor: 800, currency: 'GBP', payment: entry({ txnId: 'cs_live_z', uid: null, linkedToAccount: false }) });
        assert.deepStrictEqual(r, { isNew: false, onAccount: true });
        assert.strictEqual(writes.length, 0, 'no web_donations record, no change to the entry');
    });
});

test('payments ledger: a test-mode website payment is booked but does not touch the monthly total', async () => {
    let stale = 0;
    await withFakeTx({}, async () => {
        SupportMoneyStatsService.markStale = () => { stale++; };
        await realRecordWebDonation({ txnId: 'cs_test_x', eventId: 'e', email: null, name: null, amountMinor: 800, currency: 'GBP',
            payment: entry({ txnId: 'cs_test_x', kind: 'test', uid: null }) });
        assert.strictEqual(stale, 0);
    });
});

test('payments ledger: the Stripe webhook hands over a full entry whose receipt number matches the receipt', async () => {
    await withStripeEventLedger(async () => {
        // Website.
        await withWebDonations(async () => true, async saved => {
            await withReceiptSpy(async issued => {
                const ev: any = checkoutEvent({ client_reference_id: 'web', customer_details: { email: 'd@example.com' }, payment_intent: 'pi_9' });
                ev.created = 1_790_000_000;
                await SupportMoneyService.processStripeEvent(ev);
                const p = saved[0].payment;
                assert.strictEqual(p.rail, 'stripe');
                assert.strictEqual(p.kind, 'test', 'livemode:false');
                assert.strictEqual(p.uid, null);
                assert.strictEqual(p.storeRef, 'pi_9');
                assert.strictEqual(p.paidAtMs, 1_790_000_000_000);
                assert.strictEqual(saved[0].paidAtMs, 1_790_000_000_000);
                assert.strictEqual(p.receiptNumber, buildReceipt(issued[0]).number, 'ledger and receipt agree');
            });
        });
        // Account.
        await withRecordSupportMoneySpy(
            async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
            async calls => {
                await withReceiptSpy(async issued => {
                    const ev: any = checkoutEvent({ livemode: true });
                    ev.livemode = true;
                    await SupportMoneyService.processStripeEvent(ev);
                    const p = calls[0].payment;
                    assert.strictEqual(p.kind, 'paid');
                    assert.strictEqual(p.uid, 'uid-alice');
                    assert.strictEqual(p.linkedToAccount, true);
                    assert.strictEqual(p.receiptNumber, buildReceipt(issued[0]).number);
                });
            });
        // Account missing: kept as a website payment, noted.
        await withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'missing_account', count: 0 }), async () => {
            await withWebDonations(async () => true, async saved => {
                await withReceiptSpy(async () => {
                    await SupportMoneyService.processStripeEvent(checkoutEvent({ customer_details: { email: 'g@example.com' } }));
                    assert.strictEqual(saved[0].payment.uid, null);
                    assert.strictEqual(saved[0].payment.note, 'account_missing:uid-alice');
                });
            });
        });
    });
});

// ─── APPLE IAP: AppleIAPService ──────────────────────────────────────────────

/** A StoreKit-shaped JWS whose payload is [claims]. The signature part is junk: only a verifier decides. */
function appleJws(claims: Record<string, unknown>): string {
    return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig';
}

/**
 * Run [body] with Apple's verifiers replaced, as a PRODUCTION server has them
 * (Production + Sandbox) unless [envs] says otherwise. Each "verifies" any
 * payload as [decoded], or runs [decoded] if it is a function (to throw).
 */
async function withVerifiedApple(
    decoded: Record<string, unknown> | (() => Promise<any>),
    body: () => Promise<void>,
    envs?: string[],
): Promise<void> {
    const { AppleIAPService, acceptedEnvironments } = await import('../services/appleIAPService');
    const anyA = AppleIAPService as any;
    const saved = { verifiers: anyA.verifiers, init: anyA.isInitialized };
    const fake = { verifyAndDecodeTransaction: typeof decoded === 'function' ? decoded : async () => decoded };
    const list = envs ?? acceptedEnvironments(false);
    AppleIAPService.setVerifiersForTest(new Map(list.map(e => [e as any, fake])));
    try { await body(); } finally { anyA.verifiers = saved.verifiers; anyA.isInitialized = saved.init; }
}

const APPLE_T8 = {
    bundleId: 'com.stationly.mobile', productId: 'uk.co.stationly.support.t8', transactionId: '987654321',
    originalTransactionId: '987654321', purchaseDate: 1700000000000, currency: 'GBP', environment: 'Production',
};

test('apple iap: rejects missing uid or missing payload', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const r1 = await AppleIAPService.verifyAndRecord('', 'payload');
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.reason, 'missing_uid');

    const r2 = await AppleIAPService.verifyAndRecord('u', '');
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.reason, 'missing_signed_payload');
    assert.strictEqual(r2.final, true);
});

test('apple iap: rejects invalid bundle id or unknown product id (final: sending again never helps)', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const wrongBundle = { ...APPLE_T8, bundleId: 'com.other.app' };
    await withVerifiedApple(wrongBundle, async () => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(wrongBundle));
        assert.strictEqual(r.reason, 'bundle_id_mismatch');
        assert.strictEqual(r.final, true);
    });
    const wrongProduct = { ...APPLE_T8, productId: 'com.something.else' };
    await withVerifiedApple(wrongProduct, async () => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(wrongProduct));
        assert.strictEqual(r.reason, 'unknown_product_id');
        assert.strictEqual(r.final, true);
    });
    const r3 = await AppleIAPService.verifyAndRecord('u', 'not-a-jws');
    assert.strictEqual(r3.reason, 'invalid_jws_payload');
    assert.strictEqual(r3.final, true);
});

test('apple iap: records verified transaction and credits user', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    await withVerifiedApple(APPLE_T8, () => withReceiptSpy(async () => {
        await withSupportMoneyUserDoc({ stateRev: 1 }, async written => {
            const r = await AppleIAPService.verifyAndRecord('u', appleJws(APPLE_T8));
            assert.strictEqual(r.ok, true);
            assert.strictEqual(r.transactionId, '987654321');
            assert.strictEqual(r.amountMinor, 800);
            assert.strictEqual(r.recorded, true, 'first time: the app shows the thank-you');
            assert.strictEqual(written.length, 1);
            const patch: any = written[0];
            assert.strictEqual(patch.supportMoney[0].txnId, 'apple_987654321');
            assert.strictEqual(patch.supportMoney[0].amountMinor, 800);
        });
    }));
});

test('apple iap I12-02: an unsigned (forged) payload is refused, nothing credited, nothing booked, no email', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const { VerificationException, VerificationStatus } = await import('@apple/app-store-server-library');
    const fail = async () => { throw new VerificationException(VerificationStatus.VERIFICATION_FAILURE); };
    await withVerifiedApple(fail, () => withRecordSupportMoneySpy(
        async () => ({ recorded: true, count: 1, contact: { email: 'victim@example.com', displayName: null } } as any),
        calls => withReceiptSpy(async issued => {
            const r = await AppleIAPService.verifyAndRecord('u', appleJws(APPLE_T8));
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.reason, 'signature_unverified');
            assert.notStrictEqual(r.final, true, 'not final: a broken cert setup on our side looks the same, and finishing would lose a real payment');
            assert.strictEqual(calls.length, 0, 'never reaches the account');
            assert.strictEqual(issued.length, 0);
        })));
});

test('apple iap I12-02: environments. Production server takes Production + Sandbox (App Review), never Xcode; staging takes Sandbox + Xcode', async () => {
    const { AppleIAPService, acceptedEnvironments, isStagingServer } = await import('../services/appleIAPService');
    assert.deepStrictEqual(acceptedEnvironments(false), ['Production', 'Sandbox']);
    assert.deepStrictEqual(acceptedEnvironments(true), ['Sandbox', 'Xcode']);
    assert.strictEqual(isStagingServer({} as any), false, 'unset is production, the safe direction');
    assert.strictEqual(isStagingServer({ APP_ENV: 'staging' } as any), true);

    const xcode = { ...APPLE_T8, environment: 'Xcode' };
    await withVerifiedApple(xcode, () => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1 } as any), async calls => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(xcode));
        assert.strictEqual(r.reason, 'environment_not_accepted');
        assert.strictEqual(r.final, true);
        assert.strictEqual(calls.length, 0);
    }));
    const sandbox = { ...APPLE_T8, environment: 'Sandbox' };
    await withVerifiedApple(sandbox, () => withReceiptSpy(() => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: null, displayName: null } } as any), async calls => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(sandbox));
        assert.strictEqual(r.ok, true, 'App Review and TestFlight purchases still work in production');
        assert.strictEqual(calls[0].payment.kind, 'test', 'and never count in the public total');
    })));
});

test('apple iap I12-02: no verifier, or Apple unreachable, is retryable (503), never credited unchecked', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const { VerificationException, VerificationStatus } = await import('@apple/app-store-server-library');
    await withVerifiedApple(APPLE_T8, async () => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(APPLE_T8));
        assert.strictEqual(r.reason, 'verifier_unavailable');
        assert.strictEqual(r.retryable, true);
    }, []);
    const retry = async () => { throw new VerificationException(VerificationStatus.RETRYABLE_VERIFICATION_FAILURE); };
    await withVerifiedApple(retry, async () => {
        const r = await AppleIAPService.verifyAndRecord('u', appleJws(APPLE_T8));
        assert.strictEqual(r.reason, 'verification_retryable');
        assert.strictEqual(r.retryable, true);
    });
});

test('apple iap I12-02: a purchase stamped with an appAccountToken is credited only to that account', async () => {
    const { AppleIAPService, appleAccountToken } = await import('../services/appleIAPService');
    // Lockstep with iOS StoreKitManager.appAccountToken(for:): first 128 bits of SHA-256(uid) as a UUID.
    assert.strictEqual(appleAccountToken('uid_a'), (() => {
        const h = require('crypto').createHash('sha256').update('uid_a').digest('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    })());
    assert.match(appleAccountToken('x'), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const stamped = { ...APPLE_T8, appAccountToken: appleAccountToken('uid_a').toUpperCase() };
    await withVerifiedApple(stamped, () => withReceiptSpy(() => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: null, displayName: null } } as any), async calls => {
        const other = await AppleIAPService.verifyAndRecord('uid_b', appleJws(stamped));
        assert.strictEqual(other.reason, 'account_mismatch');
        assert.notStrictEqual(other.final, true, 'kept on the device for the account that bought it');
        assert.strictEqual(calls.length, 0);
        const own = await AppleIAPService.verifyAndRecord('uid_a', appleJws(stamped));
        assert.strictEqual(own.ok, true, 'case does not matter');
        assert.strictEqual(calls[0].uid, 'uid_a');
    })));
});

test('apple iap I12-02: a transaction already booked to another account is not credited again (final)', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    await withVerifiedApple(APPLE_T8, () => withReceiptSpy(async issued => {
        await withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'claimed_by_other', count: 0 } as any), async () => {
            const r = await AppleIAPService.verifyAndRecord('uid_b', appleJws(APPLE_T8));
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.reason, 'claimed_by_other');
            assert.strictEqual(r.final, true);
            assert.strictEqual(issued.length, 0, 'no receipt for a replay');
        });
    }));
});

test('recordSupportMoney: an Apple payment booked to account A is never credited to account B; other rails keep their old behaviour', async () => {
    const { claimedByOther } = await import('../services/supportPayments');
    const booked = entry({ txnId: 'apple_42', rail: 'apple', uid: 'uid_a' });
    assert.strictEqual(claimedByOther(undefined, 'uid_b'), false);
    assert.strictEqual(claimedByOther(booked, 'uid_a'), false, 'the owner may present it again');
    assert.strictEqual(claimedByOther(booked, 'uid_b'), true);
    assert.strictEqual(claimedByOther({ ...booked, kind: 'unknown' } as any, 'uid_b'), false, 'a placeholder names no owner');
    assert.strictEqual(claimedByOther({ ...booked, uid: null, linkedToAccount: false } as any, 'uid_b'), false, 'booked unlinked: the first real account may take it');
    await withFakeTx({ 'users/uid_b': { supportMoney: [] }, [`${PAYMENTS_COLLECTION}/apple_42`]: booked }, async writes => {
        const r = await UserService.recordSupportMoney({ uid: 'uid_b', txnId: 'apple_42', amountMinor: 800, nowMs: PAID_AT, payment: entry({ txnId: 'apple_42', rail: 'apple', uid: 'uid_b' }), refuseIfClaimedByOther: true });
        assert.strictEqual(r.recorded, false);
        assert.strictEqual(r.reason, 'claimed_by_other');
        assert.strictEqual(writes.length, 0, 'neither the account nor the ledger is touched');
    });
    // Google / Stripe do not ask for it (PR #198 review): a Play purchase
    // refused here would stay unconsumed and Google would refund it.
    const play = entry({ txnId: 'google_GPA.1', rail: 'google', uid: 'uid_a' });
    await withFakeTx({ 'users/uid_b': { supportMoney: [] }, [`${PAYMENTS_COLLECTION}/google_GPA.1`]: play }, async () => {
        const r = await UserService.recordSupportMoney({ uid: 'uid_b', txnId: 'google_GPA.1', amountMinor: 800, nowMs: PAID_AT, payment: entry({ txnId: 'google_GPA.1', rail: 'google', uid: 'uid_b' }) });
        assert.notStrictEqual(r.reason, 'claimed_by_other', 'not refused on the Play rail');
    });
});

test('Apple is the only rail that asks recordSupportMoney to refuse a payment claimed by another account', () => {
    const src = (p: string) => require('fs').readFileSync(require('path').join(__dirname, '..', p), 'utf8');
    assert.ok(src('services/appleIAPService.ts').includes('refuseIfClaimedByOther: true'));
    assert.ok(!src('services/googlePlayIAPService.ts').includes('refuseIfClaimedByOther'));
    assert.ok(!src('services/supportMoneyService.ts').includes('refuseIfClaimedByOther'));
});

test('verify-iap route I12-02: needs the user token and its own rate limit (not the /user one), refusals logged first', async () => {
    const router = (await import('../routes/apiRoutes')).default as any;
    const { AuthMiddleware } = await import('../middleware/authMiddleware');
    const { RateLimitMiddleware } = await import('../middleware/rateLimitMiddleware');
    const layer = router.stack.find((l: any) => l.route?.path === '/support-money/verify-iap');
    assert.ok(layer, 'route exists');
    const handles = layer.route.stack.map((s: any) => s.handle);
    const { SupportMoneyController } = await import('../controllers/supportMoneyController');
    assert.strictEqual(handles[0], SupportMoneyController.logRefusedIap, 'a 401/429 is logged with the transaction id');
    assert.strictEqual(handles[1], AuthMiddleware.validateUserToken, 'token checked before anything is read');
    assert.ok(handles.includes(RateLimitMiddleware.payments), 'rate limited');
    assert.ok(!handles.includes(RateLimitMiddleware.strict), 'not on the /user budget: a 1.1 purchase refused there is lost');
});

test('verify-iap refusal log: every non-2xx names the Apple transaction, a 200 logs nothing', async () => {
    const { SupportMoneyController } = await import('../controllers/supportMoneyController');
    const jws = (o: any) => `h.${Buffer.from(JSON.stringify(o)).toString('base64url')}.s`;
    const run = (status: number) => {
        const handlers: Function[] = [];
        const res: any = { statusCode: status, on: (_: string, f: Function) => handlers.push(f) };
        let nexted = false;
        SupportMoneyController.logRefusedIap({ body: { uid: 'u1', signedPayload: jws({ transactionId: '380002674219638', environment: 'Production' }) } } as any, res, () => { nexted = true; });
        const lines: string[] = [];
        const saved = console.error;
        console.error = (m: string) => lines.push(m);
        try { handlers.forEach(h => h()); } finally { console.error = saved; }
        return { nexted, lines };
    };
    const refused = run(401);
    assert.ok(refused.nexted);
    assert.strictEqual(refused.lines.length, 1);
    assert.ok(refused.lines[0].includes('380002674219638') && refused.lines[0].includes('Production'));
    assert.strictEqual(run(200).lines.length, 0);
    for (const status of [400, 403, 429, 500, 503]) {
        const r = run(status);
        assert.strictEqual(r.lines.length, 1, `${status} logged`);
        assert.ok(r.lines[0].includes('380002674219638'), `${status} names the transaction`);
    }
    assert.strictEqual(run(201).lines.length, 0);
});

test('verify-iap controller I12-02: credits the token\'s account, ignores a body uid, maps refusals to 400/503 with final', async () => {
    const { SupportMoneyController } = await import('../controllers/supportMoneyController');
    const { AppleIAPService } = await import('../services/appleIAPService');
    const call = async (req: any) => {
        const out: any = { status: 200 };
        const res: any = { status(c: number) { out.status = c; return res; }, json(b: any) { out.body = b; return res; } };
        await SupportMoneyController.verifyIAP(req, res);
        return out;
    };
    const anyA = AppleIAPService as any;
    const saved = anyA.verifyAndRecord;
    const seen: string[] = [];
    try {
        anyA.verifyAndRecord = async (uid: string) => { seen.push(uid); return { ok: true }; };
        assert.strictEqual((await call({ body: { uid: 'B', signedPayload: 'x' } })).status, 401, 'no token, no account');
        assert.strictEqual(seen.length, 0);
        assert.strictEqual((await call({ user: { uid: 'A' }, body: { uid: 'B', signedPayload: 'x' } })).status, 200);
        assert.deepStrictEqual(seen, ['A'], 'the token\'s account, never the body\'s');

        anyA.verifyAndRecord = async () => ({ ok: false, reason: 'unknown_product_id', final: true });
        const refused = await call({ user: { uid: 'A' }, body: { signedPayload: 'x' } });
        assert.strictEqual(refused.status, 400);
        assert.strictEqual(refused.body.final, true);
        assert.strictEqual(refused.body.reason, 'unknown_product_id');

        anyA.verifyAndRecord = async () => ({ ok: false, reason: 'signature_unverified' });
        assert.strictEqual((await call({ user: { uid: 'A' }, body: { signedPayload: 'x' } })).body.final, false);

        anyA.verifyAndRecord = async () => ({ ok: false, reason: 'verifier_unavailable', retryable: true });
        assert.strictEqual((await call({ user: { uid: 'A' }, body: { signedPayload: 'x' } })).status, 503);
    } finally { anyA.verifyAndRecord = saved; }
});


test('LOGIN CONTRACT: the stored ledger is projected on the login response, not spread raw', async () => {
    const now = Date.now();
    await withSyncableUserDoc(
        {
            uid: 'u', email: 'a@b.c', displayName: 'NAME', stations: [], boards: [], stateRev: 3,
            supportMoney: [
                { txnId: 'cs_new', atMs: now - 1000, amountMinor: 500, currency: 'GBP' },
                { txnId: 'cs_old', atMs: now - 400 * 86_400_000, amountMinor: 800, currency: 'GBP' },
            ],
        },
        async () => {
            const wire = JSON.parse(JSON.stringify(await UserService.createOrUpdateUser(
                'u', 'a@b.c', {}, false, undefined, undefined,
            )));
            assert.ok(wire.supportMoney, 'supportMoney is on the login response');
            assert.strictEqual(wire.supportMoney.isActiveSupporter, true);
            assert.strictEqual(wire.supportMoney.count, 2, 'the count sees every row');
            assert.strictEqual(wire.supportMoney.entries.length, 1, 'but only the newest is served');
            assert.strictEqual(wire.supportMoney.entries[0].txnId, 'cs_new');
            // The login response spreads the stored document, so without the
            // projection the WHOLE ledger would ride out on it — every
            // transaction the account has ever made, on every login.
            assert.ok(!Array.isArray(wire.supportMoney), 'the raw array must not reach the client');
        },
    );
});

test('LOGIN CONTRACT: an account with no support record gets no support key', async () => {
    await withSyncableUserDoc(
        { uid: 'u', email: 'a@b.c', displayName: 'NAME', stations: [], boards: [], stateRev: 3 },
        async () => {
            const wire = JSON.parse(JSON.stringify(await UserService.createOrUpdateUser(
                'u', 'a@b.c', {}, false, undefined, undefined,
            )));
            assert.ok(!('supportMoney' in wire), 'no new key for the current user base');
        },
    );
});


// ─── P4: the socket tier ─────────────────────────────────────────────────────
//
// The third and fastest delivery tier. What matters is that it reaches exactly
// the account it was meant for and nobody else — a frame leaking to the wrong
// uid would hand one user a signal to reconcile against another's account.

test('sendToUid reaches only the sockets belonging to that account', () => {
    const mine1 = fakeSocket();
    const mine2 = fakeSocket();
    const theirs = fakeSocket();
    StationStreamHub.register(mine1, 'uid-me');
    StationStreamHub.register(mine2, 'uid-me');
    StationStreamHub.register(theirs, 'uid-them');

    const sent = StationStreamHub.sendToUid('uid-me', { type: 'user_sync', reason: 'boards', rev: 4 });

    assert.strictEqual(sent, 2);
    assert.strictEqual(mine1.sent.length, 1);
    assert.strictEqual(mine2.sent.length, 1);
    // The whole point. A cross-account leak would tell somebody else's device to
    // reconcile against an account it is not signed into.
    assert.strictEqual(theirs.sent.length, 0);

    const frame = JSON.parse(mine1.sent[0]);
    assert.strictEqual(frame.type, 'user_sync');
    assert.strictEqual(frame.reason, 'boards');
    assert.strictEqual(frame.rev, 4);

    StationStreamHub.unregister(mine1);
    StationStreamHub.unregister(mine2);
    StationStreamHub.unregister(theirs);
});

test('sendToUid skips sockets that are not open', () => {
    const open = fakeSocket();
    const closing = fakeSocket();
    (closing as any).readyState = 2; // CLOSING
    StationStreamHub.register(open, 'uid');
    StationStreamHub.register(closing, 'uid');

    assert.strictEqual(StationStreamHub.sendToUid('uid', { type: 'user_sync' }), 1);
    assert.strictEqual(closing.sent.length, 0);

    StationStreamHub.unregister(open);
    StationStreamHub.unregister(closing);
});

test('sendToUid is a no-op for an account with nothing connected', () => {
    const other = fakeSocket();
    StationStreamHub.register(other, 'somebody-else');
    // Must not throw and must not write. A user with no foregrounded device is
    // the normal case, and the push tiers cover them.
    assert.strictEqual(StationStreamHub.sendToUid('nobody-here', { type: 'user_sync' }), 0);
    assert.strictEqual(StationStreamHub.sendToUid('', { type: 'user_sync' }), 0);
    assert.strictEqual(other.sent.length, 0);
    StationStreamHub.unregister(other);
});

test('sendToUid survives a socket that throws mid-write', () => {
    const bad = fakeSocket();
    const good = fakeSocket();
    (bad as any).send = () => { throw new Error('EPIPE'); };
    StationStreamHub.register(bad, 'uid');
    StationStreamHub.register(good, 'uid');

    // One dead connection must not stop the user's other devices being told.
    // Cleanup is the close handler's job, not this function's.
    assert.strictEqual(StationStreamHub.sendToUid('uid', { type: 'user_sync' }), 1);
    assert.strictEqual(good.sent.length, 1);

    StationStreamHub.unregister(bad);
    StationStreamHub.unregister(good);
});

test('sendToUid does not disturb the station routing table', () => {
    const sock = fakeSocket();
    StationStreamHub.register(sock, 'uid');
    StationStreamHub.subscribe(sock, ['940GZZLUKSX']);

    StationStreamHub.sendToUid('uid', { type: 'user_sync' });

    // An account frame is not a departures frame: it must not touch
    // PredictionCache, and the socket must still be in its station room.
    sock.sent.length = 0;
    StationStreamHub.broadcast('940GZZLUKSX', { id: '940GZZLUKSX', lines: {} }, 'rest');
    assert.strictEqual(sock.sent.length, 1);
    assert.strictEqual(JSON.parse(sock.sent[0]).type, 'update');

    StationStreamHub.unregister(sock);
});

// ─── The frozen Android APK's wire contract ──────────────────────────────────
//
// Android is live on the Play Store at versionCode 2 and NO new APK is being
// built. It therefore cannot be fixed if the backend breaks it, which makes the
// four fields below a hard contract rather than a convention.
//
// At the released client's commit, `UserProfileResponse` declares:
//
//     uid: String              REQUIRED — no default
//     email: String            REQUIRED — no default
//     displayName: String      REQUIRED — no default
//     photoURL: String?  = null
//     address: String?   = null
//     stations: List<SubscribedStation>   REQUIRED — NO DEFAULT
//
// Its Ktor JSON is `ignoreUnknownKeys = true`, so ADDING fields is safe and has
// been proven so in production (`boards`, `boardsUpdatedAt`, and now `stateRev`
// all arrive and are silently discarded). REMOVING one, or sending null for
// one, throws MissingFieldException on EVERY LOGIN — a hard failure, not a
// degraded one. `coerceInputValues` does not save `stations`, because coercion
// falls back to a DEFAULT and `stations` has none.
//
// `stations` is the sharp one: it is the legacy v1 board list, exactly the kind
// of field a later cleanup deletes. These tests are what stands between that
// cleanup and every Android user being locked out.

/**
 * Run [body] with the users collection stubbed to return one document.
 *
 * Replaces `UserService.collection`, NOT `db.collection`. The service binds its
 * collection reference once, as a static initialiser (`private static
 * collection = db.collection('users')`), so swapping `db.collection` afterwards
 * changes nothing and every call still reaches real Firestore.
 */
async function withUserDoc(doc: Record<string, unknown> | null, body: () => Promise<void>): Promise<void> {
    const anyUserService = UserService as any;
    const saved = anyUserService.collection;
    anyUserService.collection = {
        doc: () => ({
            get: async () => ({ exists: doc !== null, data: () => doc ?? undefined }),
        }),
    };
    try { await body(); } finally { anyUserService.collection = saved; }
}

test('ANDROID CONTRACT: the four required fields survive a minimal document', async () => {
    await withUserDoc({ uid: 'u', email: 'a@b.c', displayName: 'A' }, async () => {
        const p: any = await UserService.getUserProfile('u');
        for (const field of ['uid', 'email', 'displayName', 'stations']) {
            assert.ok(field in p, `${field} must be present — the released APK has no default for it`);
            assert.notStrictEqual(p[field], null, `${field} must never be null`);
            assert.notStrictEqual(p[field], undefined, `${field} must never be undefined`);
        }
    });
});

test('ANDROID CONTRACT: stations is always an array even when absent from the document', async () => {
    // The document genuinely has no `stations` — an iOS-only account. The APK
    // still requires the key, so this must not become `undefined` and must not
    // be dropped from the JSON.
    await withUserDoc({ uid: 'u', email: 'a@b.c', displayName: 'A', boards: [] }, async () => {
        const p: any = await UserService.getUserProfile('u');
        assert.ok(Array.isArray(p.stations));
        // And it must survive serialisation — `undefined` vanishes through
        // JSON.stringify, which is how a required key goes missing on the wire
        // without anything on this side looking wrong.
        assert.ok('stations' in JSON.parse(JSON.stringify(p)));
    });
});

test('ANDROID CONTRACT: stateRev is ADDITIVE and never displaces a required field', async () => {
    await withUserDoc({ uid: 'u', email: 'a@b.c', displayName: 'A', stations: [], stateRev: 42 }, async () => {
        const wire = JSON.parse(JSON.stringify(await UserService.getUserProfile('u')));
        assert.strictEqual(wire.stateRev, 42);
        // The APK ignores unknown keys, so stateRev riding along is free — but
        // only while everything it needs is still there beside it.
        assert.strictEqual(wire.uid, 'u');
        assert.strictEqual(wire.email, 'a@b.c');
        assert.strictEqual(wire.displayName, 'A');
        assert.ok(Array.isArray(wire.stations));
    });
});

test('ANDROID CONTRACT: a document predating stateRev reads as 0 not undefined', async () => {
    await withUserDoc({ uid: 'u', email: 'a@b.c', displayName: 'A', stations: [] }, async () => {
        const wire = JSON.parse(JSON.stringify(await UserService.getUserProfile('u')));
        // Zero, not a missing key. `undefined` would vanish through
        // JSON.stringify and the iOS client would decode its default — which is
        // also 0, so this is belt and braces, but it keeps the wire honest and
        // means the field can never be "sometimes there".
        assert.strictEqual(wire.stateRev, 0);
    });
});

test('ANDROID CONTRACT: the legacy stations list is never replaced by boards', async () => {
    const legacy = [{ id: '940GZZLUKSX', line: 'victoria', direction: 'inbound', mode: 'tube' }];
    await withUserDoc(
        { uid: 'u', email: 'a@b.c', displayName: 'A', stations: legacy, boards: [{ id: 'b1', selections: [] }] },
        async () => {
            const p: any = await UserService.getUserProfile('u');
            // Two lists, deliberately. Android reads `stations`; iOS reads
            // `boards`. Collapsing them is what the split exists to prevent, and
            // it would take every Android user's board with it.
            assert.deepStrictEqual(p.stations, legacy);
            assert.strictEqual(p.boards.length, 1);
        },
    );
});

/**
 * `createOrUpdateUser` against a fake user document, for the POST half of the
 * contract. Separate from [withUserDoc] because this path WRITES, so the stub
 * needs an `update`, and `startSession` has to be held off — it is covered by
 * its own tests and would otherwise drag the whole transaction fake in here.
 */
async function withSyncableUserDoc(
    doc: Record<string, unknown> | null,
    body: () => Promise<void>,
): Promise<void> {
    const anyUserService = UserService as any;
    const savedCollection = anyUserService.collection;
    const savedStart = anyUserService.startSession;
    const savedAfter = anyUserService.afterContentWrite;
    anyUserService.startSession = async () => {};
    anyUserService.afterContentWrite = () => {};
    anyUserService.collection = {
        doc: () => ({
            get: async () => ({ exists: doc !== null, data: () => doc ?? undefined }),
            update: async () => {},
            set: async () => {},
        }),
    };
    try { await body(); } finally {
        anyUserService.collection = savedCollection;
        anyUserService.startSession = savedStart;
        anyUserService.afterContentWrite = savedAfter;
    }
}

test('ANDROID CONTRACT: the LOGIN response carries the four required fields too', async () => {
    // ⚠️ The other four ANDROID CONTRACT tests all exercise `getUserProfile`,
    // i.e. GET /user/sync/profile. The released APK ALSO decodes
    // `UserProfileResponse` from the POST — `syncProfile(...).body()`, verified
    // at commit 1a6c846 — and that is the login path, the one a failure locks
    // every Android user out of.
    //
    // It is also the response that has actually shipped broken once: the
    // Firestore-sentinel bug lived here, not on the GET. The test that pins that
    // bug asserts only `stateRev`, so until now nothing checked that the four
    // fields the APK cannot survive losing were still beside it.
    //
    // A CHANGED display name, because that is the branch that builds a non-empty
    // `updateData` and therefore the one that can drop or overwrite a key.
    await withSyncableUserDoc(
        { uid: 'u', email: 'a@b.c', displayName: 'OLD', stations: [{ id: 'A', line: 'victoria' }], stateRev: 3 },
        async () => {
            const profile: any = await UserService.createOrUpdateUser(
                'u', 'a@b.c', { displayName: 'NEW' }, false, undefined, undefined,
            );
            // Through JSON, which is what actually reaches the client. An
            // `undefined` vanishes silently here, and that is precisely how a
            // required key goes missing on the wire while the object on this
            // side still looks correct in a debugger.
            const wire = JSON.parse(JSON.stringify(profile));
            for (const field of ['uid', 'email', 'displayName', 'stations']) {
                assert.ok(field in wire, `${field} must survive the login response — the APK has no default for it`);
                assert.notStrictEqual(wire[field], null, `${field} must never be null`);
            }
            assert.strictEqual(wire.displayName, 'NEW', 'the changed field must be the NEW value');
            assert.ok(Array.isArray(wire.stations));
            assert.strictEqual(wire.stations.length, 1, 'the legacy list must not be emptied by a profile sync');
        },
    );
});

test('ANDROID CONTRACT: a login response never carries a Firestore sentinel in ANY field', async () => {
    // The generalisation of the bug that shipped. Pinning `stateRev` alone
    // guards the one field that has already bitten; the rule is broader and the
    // next violation will be a different field — a `serverTimestamp()` on
    // `updatedAt`, an `arrayUnion` on a list.
    //
    // A sentinel survives JSON.stringify as an opaque OBJECT where the client
    // expects a scalar, so the check is structural rather than by name: no value
    // in this response may be a non-array object unless the schema says so.
    await withSyncableUserDoc(
        { uid: 'u', email: 'a@b.c', displayName: 'OLD', stations: [], boards: [], stateRev: 3 },
        async () => {
            const wire = JSON.parse(JSON.stringify(await UserService.createOrUpdateUser(
                'u', 'a@b.c', { displayName: 'NEW' }, false, undefined, undefined,
            )));
            const structural = new Set(['stations', 'boards', 'preferences', 'sessions']);
            for (const [k, v] of Object.entries(wire)) {
                if (structural.has(k)) continue;
                assert.ok(
                    v === null || typeof v !== 'object' || Array.isArray(v),
                    `${k} serialised as an object (${JSON.stringify(v)}) — a Firestore sentinel reached the wire`,
                );
            }
            assert.strictEqual(typeof wire.stateRev, 'number');
        },
    );
});

// ─── P2: the merged device row ───────────────────────────────────────────────
//
// `rowFrom` is the whole of the storage migration's data mapping, and it is pure
// — so the rules that decide whether a user keeps their push tokens are testable
// without Firestore. Losing a token here is SILENT in production: the device
// simply stops receiving pushes and nothing errors.

const ISO = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

test('rowFrom merges what a device IS with how to REACH it', () => {
    const row = UserDeviceService.rowFrom(
        'dev-1',
        { platform: 'ios', model: 'iPhone', osVersion: 'iOS 26.6', appVersion: '1.0',
          firstSeen: ISO(86400000), lastSeen: ISO(0) },
        { environment: 'production', appToken: 'a'.repeat(64), widgetToken: 'w'.repeat(64), iosVersion: 'IGNORED' },
    );
    // The session says what it is; only the sessions map ever had platform and
    // model, which is why the push registry alone cannot describe a device.
    assert.strictEqual(row.platform, 'ios');
    assert.strictEqual(row.model, 'iPhone');
    // The session's osVersion WINS over the registry's iosVersion when both exist.
    assert.strictEqual(row.osVersion, 'iOS 26.6');
    // The registry says how to reach it.
    assert.strictEqual(row.environment, 'production');
    assert.strictEqual(row.appToken, 'a'.repeat(64));
    assert.strictEqual(row.widgetToken, 'w'.repeat(64));
});

test('rowFrom renames iosVersion to osVersion when only the registry has it', () => {
    const row = UserDeviceService.rowFrom('dev-1', undefined, { iosVersion: 'iOS 26.3', environment: 'sandbox' });
    assert.strictEqual(row.osVersion, 'iOS 26.3');
    // The old spelling must not survive: the merged row is cross-platform and
    // an iOS-specific name was about to describe Android and web devices.
    assert.strictEqual((row as any).iosVersion, undefined);
});

test('rowFrom carries NO uid and NO stations/lines', () => {
    const row: any = UserDeviceService.rowFrom(
        'dev-1',
        { platform: 'ios', firstSeen: ISO(0), lastSeen: ISO(0) },
        { uid: 'someone', stations: ['940GZZLUKSX'], lines: ['victoria'], environment: 'production' },
    );
    // The parent document IS the uid — storing it again is a second copy that
    // can drift from the path holding it.
    assert.strictEqual(row.uid, undefined);
    // Named like device data, holds ACCOUNT data. Dropping them is what stops a
    // board edit rewriting the row on every one of the user's devices.
    assert.strictEqual(row.stations, undefined);
    assert.strictEqual(row.lines, undefined);
});

test('rowFrom converts ISO timestamps to epoch ms', () => {
    const first = ISO(2 * 86400000);
    const last = ISO(86400000);
    const row = UserDeviceService.rowFrom('dev-1', { platform: 'ios', firstSeen: first, lastSeen: last }, undefined);
    // Epoch ms, never ISO — the sweep's range query needs a number, and the
    // house convention for a watermark is an integer.
    assert.strictEqual(typeof row.firstSeen, 'number');
    assert.strictEqual(typeof row.lastSeen, 'number');
    assert.strictEqual(row.firstSeen, Date.parse(first));
    assert.strictEqual(row.lastSeen, Date.parse(last));
});

test('rowFrom never lets lastSeen precede firstSeen', () => {
    // The two sources were written by different paths at different times and can
    // genuinely disagree. A row whose lastSeen is older than its firstSeen would
    // read as impossibly stale to the sweep.
    const row = UserDeviceService.rowFrom(
        'dev-1',
        { platform: 'ios', firstSeen: ISO(0), lastSeen: ISO(10 * 86400000) },
        undefined,
    );
    assert.ok(row.lastSeen >= row.firstSeen);
});

test('rowFrom omits absent fields rather than writing null', () => {
    const row: any = UserDeviceService.rowFrom(
        'dev-1',
        { platform: 'ios', firstSeen: ISO(0), lastSeen: ISO(0) },
        { environment: 'production', appToken: null, widgetToken: null },
    );
    // Firestore rejects `undefined` anywhere in the graph, and a NULL token is
    // worse than an absent one: a row that HAS the field can join a push
    // audience and then be undeliverable.
    assert.ok(!('appToken' in row));
    assert.ok(!('widgetToken' in row));
    assert.ok(!('model' in row));
});

test('rowFrom survives a registry row with no session, and vice versa', () => {
    // Registry only: a device that registered for push while signed out, or one
    // whose session was pruned. Platform is inferred, because the registry never
    // stored one and every row in the field was written by an iOS build.
    const registryOnly = UserDeviceService.rowFrom('dev-1', undefined, { environment: 'sandbox', updatedAt: 1_700_000_000_000 });
    assert.strictEqual(registryOnly.platform, 'ios');
    assert.strictEqual(registryOnly.firstSeen, 1_700_000_000_000);

    // Session only: signed in but never registered for push. No tokens, and that
    // is correct — it has none.
    const sessionOnly: any = UserDeviceService.rowFrom('dev-2', { platform: 'android', firstSeen: ISO(0), lastSeen: ISO(0) }, undefined);
    assert.strictEqual(sessionOnly.platform, 'android');
    assert.ok(!('appToken' in sessionOnly));
    assert.ok(!('environment' in sessionOnly));
});

test('rowFrom always stores deviceId as a FIELD', () => {
    // A collection-group query cannot filter on document id across unknown
    // parents, and the login steal check is exactly such a query. Losing this
    // makes the steal check silently match nothing.
    assert.strictEqual(UserDeviceService.rowFrom('dev-xyz', undefined, undefined).deviceId, 'dev-xyz');
});

// ─── P2c: the audience derivation ────────────────────────────────────────────
//
// After §3.1 took `stations[]` and `lines[]` off the device row, THIS is the
// only place the disruption audience is derived from. Getting it wrong sends
// somebody else's disruption notifications, or none.

test('effectiveLineIds unions both board lists and lower-cases', () => {
    const lines = UserService.effectiveLineIds({
        stations: [{ id: 'a', line: 'Victoria' }],
        boards: [{ id: 'b', selections: [{ naptanId: 'n1', line: 'DISTRICT' }, { naptanId: 'n2', line: 'victoria' }] }],
    });
    // TfL line ids arrive in mixed case across the two lists. A case-sensitive
    // index silently splits one line into two audiences, each getting half the
    // notifications — and nothing errors.
    assert.deepStrictEqual(lines.sort(), ['district', 'victoria']);
});

test('effectiveLineIds tolerates absent and malformed lists', () => {
    assert.deepStrictEqual(UserService.effectiveLineIds(undefined), []);
    assert.deepStrictEqual(UserService.effectiveLineIds({}), []);
    assert.deepStrictEqual(UserService.effectiveLineIds({ boards: 'not an array' as any }), []);
    // A selection with no line contributes nothing rather than an empty-string
    // audience key that would match every other line-less selection.
    assert.deepStrictEqual(UserService.effectiveLineIds({ boards: [{ id: 'b', selections: [{ naptanId: 'n' }] }] }), []);
});

test('effectiveStationIds still collects per-SELECTION naptans not board ids', () => {
    // Regression guard on the trap called out in its own comment: a v2 board's
    // `id` is the HUB, not a naptan anything is fetched from. On a bus hub the
    // pollable ids hang off each direction and differ per pole. Collecting
    // board.id would leave every bus board silently empty while the client's
    // subscription still succeeded.
    const ids = UserService.effectiveStationIds({
        boards: [{ id: '490G00008805', selections: [
            { naptanId: '490008805N' }, { naptanId: '490012211N' },
        ] }],
    });
    assert.deepStrictEqual(ids.sort(), ['490008805N', '490012211N']);
    assert.ok(!ids.includes('490G00008805'));
});

test('isRowLive reads epoch ms and rejects the old ISO shape', () => {
    const DAY = 86400000;
    assert.strictEqual(UserDeviceService.isRowLive({ lastSeen: Date.now() }), true);
    assert.strictEqual(UserDeviceService.isRowLive({ lastSeen: Date.now() - 89 * DAY }), true);
    assert.strictEqual(UserDeviceService.isRowLive({ lastSeen: Date.now() - 91 * DAY }), false);
    // The merged row stores epoch ms where the sessions map stored ISO. An ISO
    // string reaching here means a row was written by the wrong path, and
    // treating it as live would pin the account's holds open forever.
    assert.strictEqual(UserDeviceService.isRowLive({ lastSeen: new Date().toISOString() as any }), false);
    assert.strictEqual(UserDeviceService.isRowLive({}), false);
    assert.strictEqual(UserDeviceService.isRowLive(undefined), false);
});

test('isRowLive survives being passed detached', () => {
    // Called as `docs.some(d => …)` and `.filter(…)` in three places. If TTL_MS
    // is ever read through `this` instead of the class name, this is the only
    // thing that notices — and the failure is a 3am cron throwing, or worse,
    // silently deciding every device is dead.
    const rows = [{ lastSeen: Date.now() }];
    assert.strictEqual(rows.some(UserDeviceService.isRowLive), true);
    assert.strictEqual([undefined].some(UserDeviceService.isRowLive), false);
});

test('a device row with no push token never joins an audience', async () => {
    // Regression guard on a bug this cutover INTRODUCED and staging caught.
    //
    // Under the old root collection a row was created by /device/register, so a
    // row implied a token. Under the merged shape the row is the SESSION —
    // login creates it and deliberately writes no token — so a signed-in device
    // that has not registered for push has a row with no way to reach it.
    //
    // Observed on staging as `APNs → 0/2 device(s)` where the honest count was
    // 1. That inflated `devicesTargeted`, which is precisely the number the
    // design's verification advice ("assert the audience is non-empty, verify
    // the audience, never the send") relies on.
    const anyPush = DevicePushService as any;
    const env = 'production';
    assert.strictEqual(anyPush.isReachable({ deviceId: 'a', appToken: 'x', environment: env }), true);
    assert.strictEqual(anyPush.isReachable({ deviceId: 'b', widgetToken: 'y', environment: env }), true);
    assert.strictEqual(anyPush.isReachable({ deviceId: 'c', environment: env }), false);
    assert.strictEqual(anyPush.isReachable({ deviceId: 'd', appToken: '', widgetToken: '', environment: env }), false);

    // An ENVIRONMENT is as necessary as a token. An APNs token is valid against
    // exactly one host, and guessing is the trap the field exists to prevent: a
    // sandbox token sent to the production gateway comes back BadDeviceToken,
    // which is indistinguishable from a dead token — so the device gets pruned
    // from its own audience for being addressed wrongly.
    assert.strictEqual(anyPush.isReachable({ deviceId: 'e', appToken: 'x' }), false);
});

// ─── The cutover trap: a superseded store that is still readable ─────────────

test('the login short-circuit consults the device ROW not the legacy map', async () => {
    // The bug this pins was found on a real iPhone, not by a test, and nothing
    // errored while it was live.
    //
    // P2c stopped WRITING `users.sessions` but did not DELETE it. The guard that
    // decides whether to run `startSession` was still reading that frozen map,
    // so after a sign-out had deleted the device row the map still showed the
    // device as active — the guard short-circuited, `startSession` never ran,
    // and THE ROW WAS NEVER RECREATED ON SIGN-IN. The device silently dropped
    // out of its own account's push audience while `loggedIn` stayed true on the
    // strength of the account's other devices. Every request returned 200.
    //
    // The general rule: while a superseded store is still readable, "stopped
    // writing it" is not the same as "nothing reads it".
    const anyUds = UserDeviceService as any;
    const savedGet = anyUds.get;
    const asked: string[] = [];
    anyUds.get = async (_uid: string, deviceId: string) => { asked.push(deviceId); return null; };

    const anyUserService = UserService as any;
    const savedCollection = anyUserService.collection;
    let startedFor: string | null = null;
    const savedStart = anyUserService.startSession;
    anyUserService.startSession = async (_uid: string, deviceId: string) => { startedFor = deviceId; };

    // A user document that still carries a STALE sessions map naming the device
    // — precisely the state every account was in immediately after the cutover.
    anyUserService.collection = {
        doc: () => ({
            get: async () => ({
                exists: true,
                data: () => ({
                    uid: 'u', email: 'a@b.c', displayName: 'A', loggedIn: true,
                    sessions: { 'dev-1': { lastSeen: new Date().toISOString() } },
                }),
            }),
            update: async () => {},
        }),
    };

    try {
        await UserService.createOrUpdateUser('u', 'a@b.c', { displayName: 'A' }, false, 'dev-1', undefined);
        // It must have LOOKED at the row…
        assert.ok(asked.includes('dev-1'), 'must consult the device row');
        // …and, finding none, must have run the transaction that recreates it.
        assert.strictEqual(startedFor, 'dev-1', 'a missing row must trigger startSession');
    } finally {
        anyUds.get = savedGet;
        anyUserService.collection = savedCollection;
        anyUserService.startSession = savedStart;
    }
});

test('SIGNUP creates the device row, in the same one place a re-login does', async () => {
    // The new-account branch used to `return newUser` before reaching
    // `startSession`, and its only device work was `DeviceLifecycleService.bind`
    // — a named no-op since P2. So a brand-new account sat at `loggedIn: true`
    // with ZERO device rows, which is precisely the state the nightly sweep
    // reads as "every session on this account has ended".
    //
    // Sign up in the evening, save a station, close the app, and at 03:00 the
    // sweep released the subscription holds and purged the FCM tokens. Silent,
    // and only self-healing on the account's SECOND app open.
    //
    // A comment three lines above the return claimed the branch "falls through
    // to `startSession` below". It did not. That is the shape worth pinning: the
    // code and the comment disagreed, and the comment was the more convincing of
    // the two.
    const anyUserService = UserService as any;
    const savedCollection = anyUserService.collection;
    const savedStart = anyUserService.startSession;
    const savedGetUser = (auth as any).getUser;
    const savedWelcome = (EmailService as any).sendWelcomeEmail;

    let startedFor: string | null = null;
    anyUserService.startSession = async (_uid: string, deviceId: string) => { startedFor = deviceId; };
    (auth as any).getUser = async () => ({ uid: 'new-1' });
    (EmailService as any).sendWelcomeEmail = async () => {};
    anyUserService.collection = {
        doc: () => ({
            // The whole point of this branch: no document yet.
            get: async () => ({ exists: false, data: () => undefined }),
            set: async () => {},
            update: async () => {},
        }),
        // purgeOrphanDocsForEmail runs on this path.
        where: () => ({ get: async () => ({ docs: [] }) }),
    };

    try {
        await UserService.createOrUpdateUser(
            'new-1', 'new@b.c', { displayName: 'New' }, false, 'dev-1', { platform: 'ios' } as any,
        );
        assert.strictEqual(
            startedFor, 'dev-1',
            'a signup must reach startSession — otherwise the account has loggedIn:true and no rows',
        );
    } finally {
        anyUserService.collection = savedCollection;
        anyUserService.startSession = savedStart;
        (auth as any).getUser = savedGetUser;
        (EmailService as any).sendWelcomeEmail = savedWelcome;
    }
});

test('the login short-circuit does NOT skip a row /device/register created', async () => {
    // The second half of the elision race, and the one that made the first fix
    // useless. `startSession` was taught that a row with no `firstSeen` still
    // needs its login write — and nothing changed on the device, because THIS
    // guard has its own copy of the same question and answered first, so the
    // transaction never ran at all.
    //
    // Both now go through `UserService.rowNeedsLoginWrite`. This pins the caller
    // side: a fresh-looking row that login has never written must NOT
    // short-circuit.
    const anyUds = UserDeviceService as any;
    const savedGet = anyUds.get;
    // Exactly what `/device/register`'s upsert leaves behind when it wins the
    // race: reachable, recently seen, and missing everything login owns.
    anyUds.get = async () => ({
        deviceId: 'dev-1', platform: 'ios', lastSeen: Date.now() - 2000,
        appToken: 'a'.repeat(64), environment: 'production',
    });

    const anyUserService = UserService as any;
    const savedCollection = anyUserService.collection;
    const savedAfter = anyUserService.afterContentWrite;
    let started = false;
    const savedStart = anyUserService.startSession;
    anyUserService.startSession = async () => { started = true; };
    anyUserService.afterContentWrite = () => {};
    anyUserService.collection = {
        doc: () => ({
            get: async () => ({
                exists: true,
                data: () => ({ uid: 'u', email: 'a@b.c', displayName: 'A', loggedIn: true, stations: [] }),
            }),
            update: async () => {},
        }),
    };

    try {
        await UserService.createOrUpdateUser('u', 'a@b.c', { displayName: 'A' }, false, 'dev-1', undefined);
        assert.ok(started, 'a row login has never written must still reach startSession');
    } finally {
        anyUds.get = savedGet;
        anyUserService.collection = savedCollection;
        anyUserService.startSession = savedStart;
        anyUserService.afterContentWrite = savedAfter;
    }
});

test('rowNeedsLoginWrite: one predicate, and it reads firstSeen not just freshness', () => {
    const now = Date.now();
    assert.strictEqual(UserService.rowNeedsLoginWrite(undefined, now), true, 'no row at all');
    assert.strictEqual(
        UserService.rowNeedsLoginWrite({ lastSeen: now - 2000, appToken: 'x' }, now), true,
        'a /device/register row is fresh but login has never written it',
    );
    assert.strictEqual(
        UserService.rowNeedsLoginWrite({ firstSeen: now - 86_400_000, lastSeen: now - 60_000 }, now), false,
        'a warm row login owns is left alone — the elision still has to work',
    );
    assert.strictEqual(
        UserService.rowNeedsLoginWrite({ firstSeen: 1, lastSeen: now - 200 * 86_400_000 }, now), true,
        'past the refresh window',
    );
    assert.strictEqual(
        UserService.rowNeedsLoginWrite({ firstSeen: 1, lastSeen: 'nope' as any }, now), true,
        'a non-numeric lastSeen is not a freshness claim',
    );
});

test('the profile sync response never leaks a Firestore sentinel', async () => {
    // This shipped and broke login on the device. `createOrUpdateUser` returned
    // `{...existingData, ...updateData}`, and `updateData` carries
    // `stateRev: FieldValue.increment(1)` — a WRITE INSTRUCTION, not a value.
    // Serialised to JSON it becomes an opaque object; iOS declares
    // `stateRev: Long` and threw; `LoginViewModel` catches, rolls back and signs
    // the user out. The POST returned 200 the whole time.
    //
    // Intermittent in the most misleading way: it only fired when a profile
    // field had actually changed, so the immediate retry wrote nothing, carried
    // no sentinel, and worked.
    const anyUserService = UserService as any;
    const savedCollection = anyUserService.collection;
    const savedStart = anyUserService.startSession;
    anyUserService.startSession = async () => {};
    anyUserService.collection = {
        doc: () => ({
            get: async () => ({
                exists: true,
                data: () => ({ uid: 'u', email: 'a@b.c', displayName: 'OLD', stations: [], stateRev: 4 }),
            }),
            update: async () => {},
        }),
    };
    try {
        // A CHANGED display name, so updateData is non-empty — the only case
        // that ever carried the sentinel.
        const profile: any = await UserService.createOrUpdateUser(
            'u', 'a@b.c', { displayName: 'NEW' }, false, undefined, undefined,
        );
        assert.strictEqual(typeof profile.stateRev, 'number', 'stateRev must be a number on the wire');
        // Optimistic next value: it may undershoot under concurrency, never exceed.
        assert.strictEqual(profile.stateRev, 5);
        // And the whole response must survive a JSON round trip, which is what
        // actually reaches the client.
        assert.strictEqual(JSON.parse(JSON.stringify(profile)).stateRev, 5);
    } finally {
        anyUserService.collection = savedCollection;
        anyUserService.startSession = savedStart;
    }
});


// ─── P2: the session transactions ────────────────────────────────────────────
//
// `startSession` and `endSession` are the riskiest code in this migration and
// had NO tests at all — they appeared in this file only as stubs being replaced
// by the two tests above. What is uncovered by that is exactly what is hardest
// to see in review and impossible to see in production:
//
//   - the per-attempt flag reset. Firestore RETRIES a transaction callback on
//     contention, and the result flags live outside it. The comment in
//     `startSession` says this was "already bitten once"; nothing stopped it
//     being bitten twice.
//   - all reads before any writes. Firestore rejects a read after a write, and
//     the steal reads documents whose identity is only known after a query
//     returns — so the ordering is load-bearing and easy to break by adding one
//     innocent-looking read.
//   - the steal itself: victim selection, the root-collection skip, and the
//     victim's last-out transition.
//   - retry idempotence of the whole thing.
//
// The harness below is the same shape as `withRegistry` above: swap
// `db.runTransaction` for a fake over an in-memory world. It is more machinery
// than that one because these transactions read three different SHAPES — a
// document, a subcollection, and a collection-group query — and the difference
// between them is where the bugs live.

/** One account in the fake world. */
interface FakeAccount {
    doc: Record<string, any> | null;
    devices: Record<string, Record<string, any>>;
}

/** A row sitting in the RETIRED root `devices` collection, which a group query also matches. */
interface FakeRootRow { id: string; data: Record<string, any>; }

interface SessionWorld {
    accounts: Record<string, FakeAccount>;
    rootRows: FakeRootRow[];
    /** Every write the transaction issued, in order. */
    writes: Array<{ op: 'update' | 'set' | 'delete'; path: string; patch?: Record<string, any>; merge?: boolean }>;
    /** Read/write opcodes in order, so "all reads before writes" is assertable. */
    ops: string[];
    /** `applySubscriptionDelta(before, after)` calls, post-transaction. */
    deltas: Array<{ before: string[]; after: string[] }>;
    /** `DeviceLifecycleService.release(uid, deviceId, lastOut)` calls. */
    releases: Array<{ uid: string; deviceId?: string; lastOut: boolean }>;
    /** Attempts the transaction callback actually ran. */
    attempts: number;
}

/**
 * Run [body] against a fake Firestore built from [accounts].
 *
 * [onAttempt] is called before each transaction attempt with the attempt number
 * (1-based) and the world, so a test can MUTATE the world between attempts —
 * which is how a contention retry is simulated. Return the number of attempts
 * to run; anything above 1 exercises the retry path. Only the final attempt's
 * writes are kept, because that is what Firestore does with a losing attempt.
 */
async function withSessionWorld(
    accounts: Record<string, FakeAccount>,
    body: (w: SessionWorld) => Promise<void>,
    opts: { rootRows?: FakeRootRow[]; attempts?: number; beforeAttempt?: (n: number, w: SessionWorld) => void } = {},
): Promise<void> {
    const world: SessionWorld = {
        accounts,
        rootRows: opts.rootRows ?? [],
        writes: [], ops: [], deltas: [], releases: [], attempts: 0,
    };

    const anyDb = db as any;
    const anyUser = UserService as any;
    const anyDevices = UserDeviceService as any;
    const anyLifecycle = DeviceLifecycleService as any;

    const savedRunTx = anyDb.runTransaction;
    const savedGroup = anyDb.collectionGroup;
    const savedCollection = anyUser.collection;
    const savedDevices = anyDevices.devices;
    const savedDelta = anyUser.applySubscriptionDelta;
    const savedRelease = anyLifecycle.release;

    // A document handle carries its own path so writes are attributable.
    const userDoc = (uid: string) => ({ __kind: 'userDoc', uid, path: `users/${uid}` });
    const deviceDoc = (uid: string, id: string) =>
        ({ __kind: 'deviceDoc', uid, id, path: `users/${uid}/devices/${id}` });
    const devicesCol = (uid: string) => ({
        __kind: 'devicesCol', uid,
        doc: (id: string) => deviceDoc(uid, id),
    });

    /** A subcollection row's `.ref.parent.parent` is its ACCOUNT document. */
    const subRowSnap = (uid: string, id: string, data: Record<string, any>) => ({
        id, data: () => data,
        ref: { ...deviceDoc(uid, id), parent: { parent: { id: uid } } },
    });
    /** A ROOT-collection row's is null — the whole basis of the parent filter. */
    const rootRowSnap = (r: FakeRootRow) => ({
        id: r.id, data: () => r.data,
        ref: { __kind: 'rootDoc', id: r.id, path: `devices/${r.id}`, parent: { parent: null } },
    });

    anyUser.collection = { doc: userDoc };
    anyDevices.devices = devicesCol;
    anyDb.collectionGroup = (name: string) => ({
        where: (field: string, _op: string, value: unknown) =>
            ({ __kind: 'groupQuery', name, field, value }),
    });
    anyUser.applySubscriptionDelta = (before: string[], after: string[]) => {
        world.deltas.push({ before, after });
    };
    anyLifecycle.release = async (uid: string, deviceId: string | undefined, lastOut: boolean) => {
        world.releases.push({ uid, deviceId, lastOut });
    };

    anyDb.runTransaction = async (fn: (tx: any) => Promise<void>) => {
        const total = opts.attempts ?? 1;
        for (let n = 1; n <= total; n++) {
            world.attempts = n;
            opts.beforeAttempt?.(n, world);
            // A losing attempt's writes are DISCARDED by Firestore. Modelling
            // that is the whole point: it is what makes a leaked result flag
            // observable, because the flag survives while the writes do not.
            world.writes = [];
            world.ops = [];

            // Writes land in the world, not just in the log.
            //
            // Every test here used to assert on the WRITE LIST, which answers
            // "what did this transaction do" and cannot answer "what does the row
            // look like once two different writers have both had a go". That
            // second question is the one the sign-in race turned on, and it was
            // unaskable — which is why the race was found on a phone instead.
            //
            // Merge semantics, because that is what `tx.set(..., {merge:true})`
            // does; a wholesale replace here would make the merge tests pass for
            // the wrong reason.
            // ⚠️ HONOURS the merge flag. `set(ref, data)` REPLACES in Firestore;
            // only `set(ref, data, {merge:true})` merges.
            //
            // Modelling both as a merge made the harness kinder than the database
            // and cost a real assertion: a mutant that dropped `{merge:true}` from
            // login's row write — which in production would wipe the push tokens
            // `/device/register` had just written — passed the whole suite. A fake
            // that is more forgiving than the thing it stands in for does not test
            // the code, it tests the fake.
            const apply = (ref: any, patch: Record<string, any>, merge: boolean) => {
                const acct = world.accounts[ref.uid];
                if (!acct) return;
                if (ref.__kind === 'deviceDoc') {
                    const prev = merge ? (acct.devices[ref.id] ?? {}) : {};
                    acct.devices[ref.id] = { ...prev, ...patch };
                } else if (ref.__kind === 'userDoc' && acct.doc) {
                    // `tx.update` is always a merge of the named fields.
                    acct.doc = { ...acct.doc, ...patch };
                }
            };

            const tx = {
                get: async (target: any) => {
                    if (target.__kind === 'userDoc') {
                        world.ops.push(`read:users/${target.uid}`);
                        const acct = world.accounts[target.uid];
                        const data = acct?.doc ?? null;
                        return { exists: data !== null, data: () => data ?? undefined };
                    }
                    if (target.__kind === 'devicesCol') {
                        world.ops.push(`read:users/${target.uid}/devices`);
                        const rows = world.accounts[target.uid]?.devices ?? {};
                        const docs = Object.entries(rows).map(([id, d]) => subRowSnap(target.uid, id, d));
                        return { docs, size: docs.length };
                    }
                    if (target.__kind === 'groupQuery') {
                        world.ops.push(`read:group:${target.field}=${String(target.value)}`);
                        const docs: any[] = [];
                        for (const [uid, acct] of Object.entries(world.accounts)) {
                            for (const [id, d] of Object.entries(acct.devices)) {
                                if (d[target.field] === target.value) docs.push(subRowSnap(uid, id, d));
                            }
                        }
                        // The retired root collection matches the SAME group query.
                        for (const r of world.rootRows) {
                            if (r.data[target.field] === target.value) docs.push(rootRowSnap(r));
                        }
                        return { docs, size: docs.length };
                    }
                    throw new Error(`unexpected tx.get target ${JSON.stringify(target)}`);
                },
                update: (ref: any, patch: Record<string, any>) => {
                    world.ops.push(`write:${ref.path}`);
                    world.writes.push({ op: 'update', path: ref.path, patch });
                    apply(ref, patch, true);
                },
                set: (ref: any, patch: Record<string, any>, options?: { merge?: boolean }) => {
                    world.ops.push(`write:${ref.path}`);
                    world.writes.push({ op: 'set', path: ref.path, patch, merge: options?.merge === true });
                    apply(ref, patch, options?.merge === true);
                },
                delete: (ref: any) => {
                    world.ops.push(`write:${ref.path}`);
                    world.writes.push({ op: 'delete', path: ref.path });
                    if (ref.__kind === 'deviceDoc') delete world.accounts[ref.uid]?.devices[ref.id];
                },
            };
            await fn(tx);
        }
    };

    try {
        await body(world);
        // ⚠️ Drain the deferred work into THIS world before the stubs come down.
        //
        // `startSession` fires the victim's FCM release from a `setImmediate`, so
        // it is still queued when `body` returns. Without this it lands during
        // some LATER test, whose harness has re-stubbed the same method — and
        // because these tests reuse account names, the stray call is
        // indistinguishable from that test's own. It cost a confusing
        // double-count before this line existed; leaving it out makes every test
        // here quietly non-hermetic.
        await new Promise(resolve => setImmediate(resolve));
    } finally {
        anyDb.runTransaction = savedRunTx;
        anyDb.collectionGroup = savedGroup;
        anyUser.collection = savedCollection;
        anyDevices.devices = savedDevices;
        anyUser.applySubscriptionDelta = savedDelta;
        anyLifecycle.release = savedRelease;
    }
}

const FRESH = () => Date.now() - 1000;
const ANCIENT = () => Date.now() - 200 * 24 * 60 * 60 * 1000;

/** Assert no read was issued after the first write — Firestore forbids it outright. */
function assertReadsBeforeWrites(ops: string[]) {
    const firstWrite = ops.findIndex(o => o.startsWith('write:'));
    if (firstWrite === -1) return;
    const lateRead = ops.slice(firstWrite).find(o => o.startsWith('read:'));
    assert.strictEqual(
        lateRead, undefined,
        `a read (${lateRead}) was issued after the first write — Firestore rejects this at runtime:\n  ${ops.join('\n  ')}`,
    );
}

test('startSession: all reads happen before any write, steal included', async () => {
    // The steal reads documents whose identity is only known once the
    // collection-group query has returned, so the victim reads MUST still be
    // gathered above the write section. This is the constraint most easily
    // broken by adding one reasonable-looking read.
    await withSessionWorld({
        me:     { doc: { loggedIn: false, stations: [] }, devices: {} },
        victim: { doc: { loggedIn: true, stations: [] }, devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() } } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assertReadsBeforeWrites(w.ops);
        // And prove the victim really was read, so the assertion above is not
        // passing merely because the steal never ran.
        assert.ok(w.ops.includes('read:users/victim'), 'the victim account must be read');
        assert.ok(w.ops.includes('read:users/victim/devices'), "the victim's devices must be read");
    });
});

test('startSession: a retry does NOT double-count the activation', async () => {
    // THE bug the code comment calls "already bitten once".
    //
    // Attempt 1 reads `loggedIn: false` and decides this is an activation.
    // Another device wins the race and the account is now logged in. Attempt 2
    // reads `loggedIn: true` and correctly decides NOT to activate — but if
    // `didActivate` is only ever set to true, the flag survives from attempt 1
    // and every saved station on the account is counted TWICE for one logical
    // activation. An inflated count never self-corrects: `updateCount` releases
    // a station only at 0, so the Syncer polls TfL for it forever.
    await withSessionWorld({
        me: { doc: { loggedIn: false, stations: [{ id: 'A', line: 'victoria' }] }, devices: {} },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.strictEqual(w.attempts, 2, 'the harness must have retried');
        assert.deepStrictEqual(w.deltas, [], 'attempt 2 saw an active account — nothing to activate');
    }, {
        attempts: 2,
        beforeAttempt: (n, w) => {
            // Between the attempts, another device signs in.
            if (n === 2) w.accounts.me.doc!.loggedIn = true;
        },
    });
});

test('startSession: a retry does NOT re-release a victim that came back', async () => {
    // The same hazard on the more dangerous flag. `deactivated` accumulates
    // victims, and a stale entry DECREMENTS an account that is still signed in
    // — which can take a live station away from every other user watching it.
    await withSessionWorld({
        me:     { doc: { loggedIn: true, stations: [] }, devices: {} },
        victim: { doc: { loggedIn: true, stations: [{ id: 'VIC', line: 'victoria' }] },
                  devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() } } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.strictEqual(w.attempts, 2);
        // On attempt 2 the victim has a SECOND device, so it is not their last
        // one out and nothing may be released. If `deactivated` were not reset,
        // attempt 1's entry would still be there and VIC would be decremented.
        assert.deepStrictEqual(w.deltas, []);
        assert.deepStrictEqual(w.releases, []);
    }, {
        attempts: 2,
        beforeAttempt: (n, w) => {
            if (n === 2) w.accounts.victim.devices['dev-2'] = { deviceId: 'dev-2', lastSeen: FRESH() };
        },
    });
});

test('startSession: the steal deletes the other account\'s row and runs its last-out transition', async () => {
    await withSessionWorld({
        me:     { doc: { loggedIn: true, stations: [] }, devices: {} },
        victim: { doc: { loggedIn: true, stations: [{ id: 'VIC', line: 'victoria' }] },
                  devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() } } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);

        // The victim's row is gone…
        assert.ok(w.writes.some(x => x.op === 'delete' && x.path === 'users/victim/devices/dev-1'),
            'the stolen row must be deleted');
        // …their flag is down…
        const flag = w.writes.find(x => x.path === 'users/victim' && x.op === 'update');
        assert.strictEqual(flag?.patch?.loggedIn, false);
        // …and their hold is released exactly once, for the stations they held.
        assert.deepStrictEqual(w.deltas, [{ before: ['VIC'], after: [] }]);
        // The legacy FCM store is keyed by token and can only be cleared on the
        // last-device-out gate, so the steal has to fire it for the victim.
        //
        // Deferred by a `setImmediate` in the source — deliberately, so a slow
        // Firestore delete cannot hold up the login that triggered it. Drained
        // here because this assertion is inside `body`, which runs before the
        // harness's own drain.
        await new Promise(resolve => setImmediate(resolve));
        assert.deepStrictEqual(w.releases, [{ uid: 'victim', deviceId: undefined, lastOut: true }]);
    });
});

test('startSession: a victim with another device is NOT signed out', async () => {
    await withSessionWorld({
        me:     { doc: { loggedIn: true, stations: [] }, devices: {} },
        victim: { doc: { loggedIn: true, stations: [{ id: 'VIC', line: 'victoria' }] },
                  devices: {
                      'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() },
                      'dev-2': { deviceId: 'dev-2', lastSeen: FRESH() },
                  } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        // Their phone is taken; their tablet is not. The row goes, the account stays.
        assert.ok(w.writes.some(x => x.op === 'delete' && x.path === 'users/victim/devices/dev-1'));
        assert.ok(!w.writes.some(x => x.path === 'users/victim' && x.patch?.loggedIn === false),
            'an account with a live device must never be deactivated');
        assert.deepStrictEqual(w.deltas, [], 'nothing may be released while they still hold a session');
    });
});

test('startSession: a ROOT-collection row is never mistaken for a session to steal', async () => {
    // ⚠️ The parent filter. A collection GROUP matches every collection of that
    // name at any depth, INCLUDING the retired root `devices`. A stale root row
    // read as a live session would make login "steal" a session that does not
    // exist — signing a real user out of a device they are still using.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [] }, devices: {} },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.deepStrictEqual(w.deltas, [], 'a root row must release nobody');
        assert.deepStrictEqual(w.releases, []);

        // The strong form: a skipped row must never become a VICTIM, and a
        // victim is read before it is written. So no account other than our own
        // may be read at all.
        //
        // Asserting only "no delete under devices/" was too weak to catch this:
        // a filter that mis-derives the parent writes to `users/<whatever>/…`,
        // not to the root path, so the narrower check passed against a mutant
        // that had genuinely broken the rule.
        const foreignReads = w.ops.filter(o => o.startsWith('read:users/') && !o.startsWith('read:users/me'));
        assert.deepStrictEqual(foreignReads, [], `a root row must never be resolved to an account: ${foreignReads}`);
        const foreignWrites = w.writes.filter(x => !x.path.startsWith('users/me'));
        assert.deepStrictEqual(foreignWrites, [], 'nothing outside this account may be written');
    }, {
        // The shape staging really had: a retired root row for the same device.
        rootRows: [{ id: 'dev-1', data: { deviceId: 'dev-1', uid: 'someone-else', lastSeen: FRESH() } }],
    });
});

test('startSession: your own row is not a theft', async () => {
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [{ id: 'A', line: 'victoria' }] },
              devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: ANCIENT() } } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.deepStrictEqual(w.deltas, [], 'signing in again must not release your own hold');
        assert.ok(!w.writes.some(x => x.op === 'delete' && x.path === 'users/me/devices/dev-1'),
            'the row being refreshed must never be deleted as a steal');
    });
});

test('startSession: the login write never invents a token field', async () => {
    // Only /device/register supplies tokens. A login that wrote one — or wrote
    // `undefined` into one — would put a token-less phantom into the broadcast
    // audience, which is the trap the old root-collection `bind` was bitten by.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [] }, devices: {} },
    }, async w => {
        // The deviceInfo deliberately CARRIES token fields. A client can put
        // anything in this object, and the rule is that login ignores them
        // whatever arrives — so a test passing a clean deviceInfo proves
        // nothing, because the forbidden keys would be absent either way.
        await UserService.startSession('me', 'dev-1', {
            platform: 'ios', model: 'iPhone12,1',
            appToken: 'a'.repeat(64), widgetToken: 'w'.repeat(64),
            fcmToken: 'fcm-token', environment: 'production',
        } as any);
        const row = w.writes.find(x => x.path === 'users/me/devices/dev-1' && x.op === 'set');
        assert.ok(row, 'the device row must be written');
        for (const forbidden of ['appToken', 'widgetToken', 'fcmToken', 'environment']) {
            assert.ok(!(forbidden in row!.patch!),
                `login must not write ${forbidden}, even when the client sends it`);
        }
        // And no undefined anywhere: Firestore rejects the whole write.
        for (const [k, v] of Object.entries(row!.patch!)) {
            assert.notStrictEqual(v, undefined, `${k} must be stripped, not written as undefined`);
        }
        assert.strictEqual(row!.patch!.deviceId, 'dev-1', 'deviceId must be stored as a FIELD');
    });
});

test('startSession: a warm re-open writes nothing at all', async () => {
    // The write-elision that keeps the hot user document off the per-open path.
    //
    // `firstSeen` is present because a row LOGIN has written always has one —
    // leaving it out made this fixture describe a row only `/device/register`
    // could have produced, which is a different case entirely and now has its own
    // test above.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [] },
              devices: { 'dev-1': {
                  deviceId: 'dev-1', platform: 'ios',
                  firstSeen: Date.now() - 86_400_000, lastSeen: Date.now() - 60_000,
              } } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.deepStrictEqual(w.writes, [], 'an unchanged re-open inside the refresh window must be free');
    });
});

test('startSession: a row created by /device/register still gets its login fields', async () => {
    // The elision race, measured on the connected iPhone rather than imagined.
    //
    // Once iOS started registering for push at sign-in, `/device/register` began
    // WINNING the race against `/user/sync/profile`: three registrations landed
    // between the logout and the profile POST. `upsert` creates the row, so by
    // the time this transaction ran there was an `existing` row with a `lastSeen`
    // two seconds old — and the freshness elision skipped the whole write.
    //
    // The result was a row with tokens but no `firstSeen` and no `model`, and it
    // was PERMANENT: every subsequent login took the same short-circuit, because
    // the field that made the row look fresh was refreshed by the one path that
    // cannot supply what was missing.
    await withSessionWorld({
        me: {
            doc: { loggedIn: true, stations: [] },
            devices: {
                // Exactly what `/device/register` leaves behind: reachable, and
                // missing everything only login writes.
                'dev-1': {
                    deviceId: 'dev-1', platform: 'ios', lastSeen: Date.now() - 2000,
                    appToken: 'a'.repeat(64), widgetToken: 'w'.repeat(64),
                    environment: 'production',
                },
            },
        },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios', model: 'iPhone12,1' } as any);

        const row = w.writes.find(x => x.path === 'users/me/devices/dev-1' && x.op === 'set');
        assert.ok(row, 'a row with no firstSeen must NOT be treated as fresh — login has never written it');
        assert.strictEqual(typeof row!.patch!.firstSeen, 'number', 'firstSeen must be filled in');
        assert.strictEqual(row!.patch!.model, 'iPhone12,1', 'model is login-owned and must be written');
        // And it still must not touch the tokens the registration just wrote.
        for (const forbidden of ['appToken', 'widgetToken', 'environment']) {
            assert.ok(!(forbidden in row!.patch!), `login must not write ${forbidden}`);
        }
    });
});

test('startSession: stale sibling rows are pruned lazily', async () => {
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [] },
              devices: {
                  'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() },
                  'old-1': { deviceId: 'old-1', lastSeen: ANCIENT() },
              } },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios' } as any);
        assert.ok(w.writes.some(x => x.op === 'delete' && x.path === 'users/me/devices/old-1'),
            'a row past the TTL must be pruned by the account\'s next login');
        assert.ok(!w.writes.some(x => x.op === 'delete' && x.path === 'users/me/devices/dev-1'));
    });
});

// ─── The sign-in RACE, both orderings ────────────────────────────────────────
//
// `/device/register` and `/user/sync/profile` both write
// `users/{uid}/devices/{deviceId}`, they own DIFFERENT fields, and since iOS
// began registering at sign-in they arrive in either order within a few hundred
// milliseconds. This is the seam that broke twice in one afternoon, and both
// times it was found on a device because every test here exercised one path at
// a time.
//
// The invariant, stated once: whichever writer lands first, the finished row
// carries the UNION — login's identity fields AND registration's push address.
// Neither writer may erase or suppress the other's half.

/** What `/device/register`'s `UserDeviceService.upsert` leaves on the row. */
const REGISTRATION_WRITE = {
    deviceId: 'dev-1',
    platform: 'ios' as const,
    appToken: 'a'.repeat(64),
    widgetToken: 'w'.repeat(64),
    environment: 'production' as const,
    osVersion: 'iOS 26.3',
    appVersion: '1.0',
};

test('sign-in race: registration lands FIRST, login still adds its own fields', async () => {
    // The ordering actually measured on the connected iPhone: three
    // registrations between the logout and the profile sync. The row exists and
    // looks fresh before login ever runs.
    await withSessionWorld({
        me: {
            doc: { loggedIn: true, stations: [] },
            devices: { 'dev-1': { ...REGISTRATION_WRITE, lastSeen: Date.now() - 2000 } },
        },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios', model: 'iPhone12,1' } as any);

        const row = w.accounts.me.devices['dev-1'];
        // Login's half — the fields that went missing in production.
        assert.strictEqual(typeof row.firstSeen, 'number', 'firstSeen must be filled in');
        assert.strictEqual(row.model, 'iPhone12,1', 'model is login-owned');
        // Registration's half must SURVIVE. A login that clobbered these would
        // silently unreachable the device, which is the same outcome by the
        // opposite route.
        assert.strictEqual(row.appToken, REGISTRATION_WRITE.appToken);
        assert.strictEqual(row.widgetToken, REGISTRATION_WRITE.widgetToken);
        assert.strictEqual(row.environment, 'production');
    });
});

test('sign-in race: login lands FIRST, registration still adds the push address', async () => {
    // The other ordering, and the one that looks obviously fine — which is
    // exactly why it is worth pinning. Login creates the row with no tokens by
    // design; the registration that follows must be able to merge them on.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [] }, devices: {} },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios', model: 'iPhone12,1' } as any);

        const afterLogin = w.accounts.me.devices['dev-1'];
        assert.ok(afterLogin, 'login must create the row');
        assert.strictEqual(afterLogin.appToken, undefined, 'login must NOT invent a token');

        // Now the registration merges in, exactly as `upsert` does.
        w.accounts.me.devices['dev-1'] = { ...afterLogin, ...REGISTRATION_WRITE };

        const row = w.accounts.me.devices['dev-1'];
        assert.strictEqual(typeof row.firstSeen, 'number', "login's firstSeen must survive the merge");
        assert.strictEqual(row.model, 'iPhone12,1', "login's model must survive the merge");
        assert.strictEqual(row.appToken, REGISTRATION_WRITE.appToken);
    });
});

test('sign-in race: a SECOND login does not re-elide a row already made whole', async () => {
    // The permanence half of the bug. Once the row has both halves, the elision
    // must go back to doing its job — otherwise the fix for the race would turn
    // every warm re-open back into a write, which is the cost the elision exists
    // to remove.
    const now = Date.now();
    await withSessionWorld({
        me: {
            doc: { loggedIn: true, stations: [] },
            devices: { 'dev-1': {
                ...REGISTRATION_WRITE,
                model: 'iPhone12,1',
                firstSeen: now - 86_400_000,
                lastSeen: now - 60_000,
            } },
        },
    }, async w => {
        await UserService.startSession('me', 'dev-1', { platform: 'ios', model: 'iPhone12,1' } as any);
        assert.deepStrictEqual(w.writes, [], 'a complete, warm row must still cost nothing');
    });
});

test('endSession: a retry does NOT decrement an account that signed back in', async () => {
    // The more dangerous direction of the same reset rule. `updateCount` deletes
    // a station at 0, so a decrement that should not have happened can take a
    // live station away from every OTHER user watching it.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [{ id: 'A', line: 'victoria' }] }, devices: {} },
    }, async w => {
        await UserService.endSession('me', 'dev-1');
        assert.strictEqual(w.attempts, 2);
        assert.deepStrictEqual(w.deltas, [], 'attempt 2 found a live device — nothing to release');
        assert.deepStrictEqual(w.releases, [{ uid: 'me', deviceId: 'dev-1', lastOut: false }]);
    }, {
        attempts: 2,
        beforeAttempt: (n, w) => {
            if (n === 2) w.accounts.me.devices['dev-2'] = { deviceId: 'dev-2', lastSeen: FRESH() };
        },
    });
});

test('endSession: the last device out releases the union of BOTH board lists', async () => {
    await withSessionWorld({
        me: {
            doc: {
                loggedIn: true,
                // Android's legacy list and an iOS board, which are different
                // stations. Releasing only one list would strand the other.
                stations: [{ id: 'LEGACY', line: 'victoria' }],
                // naptanId, not id: a board's `id` is the HUB and is not a
                // stop anything is fetched from. See `effectiveStationIds`.
                boards: [{ id: 'b1', selections: [{ naptanId: 'V2', line: 'central' }] }],
            },
            devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() } },
        },
    }, async w => {
        await UserService.endSession('me', 'dev-1');
        assert.ok(w.writes.some(x => x.op === 'delete' && x.path === 'users/me/devices/dev-1'));
        assert.strictEqual(w.deltas.length, 1, 'exactly one delta, never two');
        assert.deepStrictEqual([...w.deltas[0].before].sort(), ['LEGACY', 'V2']);
        assert.deepStrictEqual(w.deltas[0].after, []);
        assert.deepStrictEqual(w.releases, [{ uid: 'me', deviceId: 'dev-1', lastOut: true }]);
    });
});

test('endSession: one device out of two releases nothing', async () => {
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [{ id: 'A', line: 'victoria' }] },
              devices: {
                  'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() },
                  'dev-2': { deviceId: 'dev-2', lastSeen: FRESH() },
              } },
    }, async w => {
        await UserService.endSession('me', 'dev-1');
        assert.ok(w.writes.some(x => x.op === 'delete' && x.path === 'users/me/devices/dev-1'));
        assert.ok(!w.writes.some(x => x.path === 'users/me' && x.op === 'update'),
            'loggedIn must not move while another device holds a session');
        assert.deepStrictEqual(w.deltas, []);
        assert.deepStrictEqual(w.releases, [{ uid: 'me', deviceId: 'dev-1', lastOut: false }]);
    });
});

test('endSession: a replayed logout cannot touch a session that moved accounts', async () => {
    // The replay-safety argument, made executable. `PendingOps` queues a logout
    // durably and can replay it long afterwards; the guarantee is that it
    // addresses `users/{uid}/devices/{deviceId}`, a path that NAMES the account.
    // If B has since signed in on that device, B's row is under a different
    // parent and A's replay cannot see it.
    await withSessionWorld({
        A: { doc: { loggedIn: false, stations: [{ id: 'A1', line: 'victoria' }] }, devices: {} },
        B: { doc: { loggedIn: true, stations: [{ id: 'B1', line: 'central' }] },
             devices: { 'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() } } },
    }, async w => {
        await UserService.endSession('A', 'dev-1');
        // Nothing of B's may be written, at all.
        assert.ok(!w.writes.some(x => x.path.startsWith('users/B')),
            "a replayed logout for A must never write anything under B");
        assert.deepStrictEqual(w.deltas, [], "B's hold must survive A's replay");
    });
});

test('endSession: loggedIn true with zero rows self-heals', async () => {
    // Repairs the `loggedIn: true, sessions: {}` artefact the old shape could
    // produce, and is what the drift cron's true→false heal delegates to.
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [{ id: 'A', line: 'victoria' }] }, devices: {} },
    }, async w => {
        await UserService.endSession('me');
        const flag = w.writes.find(x => x.path === 'users/me' && x.op === 'update');
        assert.strictEqual(flag?.patch?.loggedIn, false);
        assert.deepStrictEqual(w.deltas, [{ before: ['A'], after: [] }]);
    });
});

test('endSession: sign-out-everywhere takes every row, and reads before writes', async () => {
    await withSessionWorld({
        me: { doc: { loggedIn: true, stations: [{ id: 'A', line: 'victoria' }] },
              devices: {
                  'dev-1': { deviceId: 'dev-1', lastSeen: FRESH() },
                  'dev-2': { deviceId: 'dev-2', lastSeen: FRESH() },
                  'old-1': { deviceId: 'old-1', lastSeen: ANCIENT() },
              } },
    }, async w => {
        await UserService.endSession('me');
        assertReadsBeforeWrites(w.ops);
        for (const id of ['dev-1', 'dev-2', 'old-1']) {
            assert.ok(w.writes.some(x => x.op === 'delete' && x.path === `users/me/devices/${id}`), id);
        }
        assert.deepStrictEqual(w.deltas, [{ before: ['A'], after: [] }]);
    });
});

test('endSession: a missing account writes nothing and releases nothing', async () => {
    await withSessionWorld({
        me: { doc: null, devices: {} },
    }, async w => {
        await UserService.endSession('me', 'dev-1');
        assert.deepStrictEqual(w.writes, []);
        assert.deepStrictEqual(w.deltas, []);
    });
});

// ─── SDUI: Line palette consolidation ────────────────────────────────────────

test('LINE PALETTE CONTRACT: linePaletteService and lineIconService carry identical brand hex for every line', () => {
    const brand = LinePaletteService.brand();
    const lineIds = Object.keys(brand);
    assert.strictEqual(lineIds.length, 21, 'brand palette must contain 21 lines');
    for (const id of lineIds) {
        const brandHex = brand[id];
        const iconHex = LineIconService.colorFor(id);
        assert.ok(iconHex !== null, `lineIconService must recognise line ${id}`);
        assert.strictEqual(
            brandHex.toUpperCase(),
            iconHex!.toUpperCase(),
            `linePaletteService and lineIconService must have identical hex for ${id} (palette=${brandHex}, icon=${iconHex})`,
        );
    }
});

test('LINE PALETTE CONTRACT: homeConfigKeys generates all key families with valid hex strings', () => {
    const keys = LinePaletteService.homeConfigKeys();
    const hexPattern = /^#[0-9A-Fa-f]{6}$/;

    // Brand keys (21)
    const brandKeys = Object.keys(keys).filter(k => k.startsWith('line.color.') && !k.startsWith('line.color.dark.') && !k.startsWith('line.color.light.'));
    assert.strictEqual(brandKeys.length, 21, 'must have 21 brand keys');

    // Dark override keys (9)
    const darkKeys = Object.keys(keys).filter(k => k.startsWith('line.color.dark.'));
    assert.strictEqual(darkKeys.length, 9, 'must have 9 dark override keys');

    // Light override keys (3)
    const lightKeys = Object.keys(keys).filter(k => k.startsWith('line.color.light.'));
    assert.strictEqual(lightKeys.length, 3, 'must have 3 light override keys');

    // Mode keys (8)
    const modeKeys = Object.keys(keys).filter(k => k.startsWith('mode.color.') && k !== 'mode.color.default');
    assert.strictEqual(modeKeys.length, 8, 'must have 8 mode keys');

    // Mode default key (1)
    assert.ok('mode.color.default' in keys, 'must have mode.color.default key');

    // Total: 21 + 9 + 3 + 8 + 1 = 42 keys
    assert.strictEqual(Object.keys(keys).length, 42, 'must have 42 total palette keys');

    // All values must be valid #RRGGBB hex
    for (const [k, v] of Object.entries(keys)) {
        assert.ok(hexPattern.test(v), `key ${k} value ${v} must match #RRGGBB hex pattern`);
    }
});


// ──────────────────────────────────────────────────────────────────────────
// App release policy / version gate
//
// The gate decides whether an app opens at all, and both of its failure
// directions are silent: a floor that never fires looks exactly like a healthy
// fleet, and a floor that fires wrongly looks exactly like an outage. Neither
// is reproducible against the real backend without shipping a bad config, so
// everything load-bearing is asserted here.
// ──────────────────────────────────────────────────────────────────────────

test('VERSION COMPARE: missing segments read as zero, so 1.2 == 1.2.0', () => {
    assert.strictEqual(compareVersions('1.2', '1.2.0'), 0);
    assert.strictEqual(compareVersions('1.2.0', '1.2'), 0);
    assert.strictEqual(compareVersions('1', '1.0.0'), 0);
});

test('VERSION COMPARE: ordering is numeric per segment, not lexicographic', () => {
    // The one every string-compare implementation gets wrong.
    assert.ok(compareVersions('1.10.0', '1.9.0') > 0, '1.10 must be NEWER than 1.9');
    assert.ok(compareVersions('2.0.0', '10.0.0') < 0);
    assert.ok(compareVersions('1.0.1', '1.0.0') > 0);
});

test('VERSION COMPARE: non-numeric segments are dropped, so a staging suffix is not older', () => {
    // Android appends "-staging" to versionName. Parsing that as a lower
    // version would gate every staging build against its own floor.
    assert.strictEqual(compareVersions('1.0-staging', '1.0'), 0);
    assert.strictEqual(compareVersions('1.2.3-rc1', '1.2.3'), 0);
});

test('VERSION COMPARE: garbage compares as 0.0.0 and is therefore below any real floor', () => {
    assert.ok(isVersionBelow('', '1.0'));
    assert.ok(isVersionBelow('not-a-version', '1.0'));
    // ...but equal to a 0 floor, which is what an ungated platform looks like.
    assert.ok(!isVersionBelow('', '0'));
});

test('CLIENT IDENTITY: a well-formed header parses into platform, version and build', () => {
    const id = parseClientIdentity('ios;1.2.0;47');
    assert.strictEqual(id.platform, 'ios');
    assert.strictEqual(id.version, '1.2.0');
    assert.strictEqual(id.build, '47');
});

test('CLIENT IDENTITY: anything unreadable resolves to unknown, never to a blocked client', () => {
    // The safety posture: a stripped or malformed header must not be able to
    // lock a current client out of the app.
    for (const raw of [undefined, '', '   ', 'garbage', ';;', 'windows;1.0;1']) {
        const id = parseClientIdentity(raw as any);
        assert.strictEqual(AppReleaseService.verdictFor(id), 'ok', `header ${JSON.stringify(raw)} must pass`);
    }
});

test('CLIENT IDENTITY: client-controlled fields are length-capped before they reach a log or a 426 body', () => {
    const id = parseClientIdentity(`ios;${'9'.repeat(500)};${'8'.repeat(500)}`);
    assert.strictEqual(id.version.length, 32);
    assert.strictEqual(id.build.length, 32);
});

test('VERDICT: the two thresholds produce three distinct outcomes', () => {
    const policy: ReleasePolicy = JSON.parse(JSON.stringify(AppReleaseService.getReleasePolicy()));
    policy.gateEnabled = true;
    policy.ios = { ...policy.ios, minimumVersion: '2.0', recommendedVersion: '3.0', latestVersion: '3.0' };
    AppReleaseService.assertSafe(policy);

    const verdict = (v: string) =>
        AppReleaseService.verdictFor({ platform: 'ios', version: v, build: '1' }, policy);
    assert.strictEqual(verdict('1.9'), 'blocked');
    assert.strictEqual(verdict('2.0'), 'nudge', 'AT the floor is not blocked — the floor is inclusive');
    assert.strictEqual(verdict('2.5'), 'nudge');
    assert.strictEqual(verdict('3.0'), 'ok');
    assert.strictEqual(verdict('3.1'), 'ok', 'a client NEWER than latest is never nudged');
});

test('VERDICT: platforms are gated independently', () => {
    // The whole reason app.minVersion could not be raised: one number for two
    // platforms meant orphaning an old iOS build nudged every Android user.
    const p = AppReleaseService.getReleasePolicy();
    assert.notStrictEqual(p.ios.storeUrl, p.android.storeUrl, 'iOS must not be sent to Google Play');
    assert.ok(p.ios.storeUrl.startsWith('itms-apps://'), 'iOS deep link opens the App Store app directly');
    assert.ok(p.ios.storeUrlWeb.startsWith('https://apps.apple.com/'));
    assert.ok(p.android.storeUrlWeb.startsWith('https://play.google.com/'));
});

test('SAFETY: a minimumVersion above latestVersion is refused (the phased-release lockout)', () => {
    // Apple rolls automatic updates out over 7 days. A floor set to a build
    // that has not finished rolling out tells users to update and then offers
    // them a store page with no Update button.
    const policy: ReleasePolicy = JSON.parse(JSON.stringify(AppReleaseService.getReleasePolicy()));
    policy.ios = { ...policy.ios, minimumVersion: '9.9', latestVersion: '1.0', recommendedVersion: '1.0' };
    assert.throws(() => AppReleaseService.assertSafe(policy), /minimumVersion/);
});

test('SAFETY: a recommendedVersion above latestVersion is refused (an unsatisfiable nudge)', () => {
    const policy: ReleasePolicy = JSON.parse(JSON.stringify(AppReleaseService.getReleasePolicy()));
    policy.android = { ...policy.android, recommendedVersion: '9.9', latestVersion: '1.0' };
    assert.throws(() => AppReleaseService.assertSafe(policy), /recommendedVersion/);
});

test('SAFETY: the shipped policy satisfies its own invariants', () => {
    assert.doesNotThrow(() => AppReleaseService.assertSafe());
});

const gatePolicy = (over: Partial<{ ios: any; android: any; gateEnabled: boolean }> = {}): ReleasePolicy => {
    const base = AppReleaseService.getReleasePolicy();
    return {
        ...base,
        gateEnabled: over.gateEnabled ?? base.gateEnabled,
        ios: { ...base.ios, ...(over.ios ?? {}) },
        android: { ...base.android, ...(over.android ?? {}) },
    };
};

/** A floor high enough that the resting 1.0 client is below it. */
const gatedIos = () => gatePolicy({
    gateEnabled: true,
    ios: { minimumVersion: '2.0', recommendedVersion: '2.0', latestVersion: '2.0' },
});

test('GATE: dormant enforcement passes every request through', () => {
    assert.strictEqual(
        evaluateRequest('/stations/search', 'ios;0.0.1;1', gatedIos(), false),
        null,
        'a dormant gate passes every request through',
    );
});

test('GATE: the routes a blocked client still needs are never gated', () => {
    // Gating any of these makes the block unrecoverable: the client cannot learn
    // why it was refused, or draws its blocking screen with no copy.
    const exempt = [
        '/sdui/app/release-policy',
        '/sdui/app/home-config',
        '/sdui/app/theme-tokens',
        '/auth/forgot-password',
    ];
    for (const path of exempt) {
        assert.strictEqual(
            evaluateRequest(path, 'ios;0.0.1;1', gatedIos(), true),
            null,
            `${path} must never be gated`,
        );
    }
});

test('GATE: EXEMPT_PREFIXES has no entry that would gate a whole family by accident', () => {
    // A bare '/sdui/' here would exempt every SDUI route including ones a
    // blocked client has no business reaching. Each entry must name a specific
    // document, or be the auth namespace.
    for (const p of EXEMPT_PREFIXES) {
        assert.ok(
            p === '/auth/' || p.startsWith('/sdui/app/'),
            `unexpectedly broad exemption: ${p}`,
        );
    }
});

test('GATE: a blocked client gets a rejection carrying the remedy, not a bare status', () => {
    const r = evaluateRequest('/stations/search', 'ios;1.0;4', gatedIos(), true);
    assert.ok(r, 'a client below the floor must be rejected');
    assert.strictEqual(r!.code, 'client_too_old');
    // The body has to be enough to draw the screen on its own: a client that has
    // never fetched the policy document still gets a correct blocking screen.
    assert.ok(r!.title && r!.message && r!.cta, 'the rejection carries its own copy');
    assert.ok(r!.storeUrl!.startsWith('itms-apps://'), 'an iPhone must not be sent to Google Play');
    assert.strictEqual(r!.minimumVersion, '2.0');
});

test('GATE: an up-to-date client and an unknown platform both pass', () => {
    for (const header of ['ios;2.0;9', 'ios;3.0;9', undefined, 'curl', 'android;1.0;2']) {
        assert.strictEqual(
            evaluateRequest('/stations/search', header, gatedIos(), true),
            null,
            `client ${header} must pass`,
        );
    }
});

test('GATE: the DEPLOYED Android client is unaffected by an iOS floor', () => {
    // The contract that matters most. The shipped Android binary sends no
    // X-Stationly-Client header at all, and Android is gated by its own half of
    // the document — so raising the iOS floor must be invisible to it. Both the
    // header-less case and an explicit Android client are checked.
    const p = gatedIos();
    assert.strictEqual(evaluateRequest('/stations/search', undefined, p, true), null);
    assert.strictEqual(evaluateRequest('/user/sync/profile', undefined, p, true), null);
    assert.strictEqual(evaluateRequest('/stations/search', 'android;1.0;2', p, true), null);
});

test('GATE: enforcementEnabled reads the env per call rather than caching it', () => {
    const prev = process.env.VERSION_GATE_ENABLED;
    try {
        delete process.env.VERSION_GATE_ENABLED;
        assert.strictEqual(enforcementEnabled(), false, 'absent env means dormant');
        process.env.VERSION_GATE_ENABLED = 'true';
        assert.strictEqual(enforcementEnabled(), true, 'the switch must take effect without a restart');
        process.env.VERSION_GATE_ENABLED = 'TRUE';
        assert.strictEqual(enforcementEnabled(), true, 'case-insensitive');
        process.env.VERSION_GATE_ENABLED = 'yes';
        assert.strictEqual(enforcementEnabled(), false, 'only the literal true enables it');
    } finally {
        if (prev === undefined) delete process.env.VERSION_GATE_ENABLED;
        else process.env.VERSION_GATE_ENABLED = prev;
    }
});

test('NOINDEX: every response carries X-Robots-Tag noindex, including errors and redirects', async () => {
    // The API host must never appear in Google. Checked through a real server
    // because the header only matters on the wire.
    const express = require('express');
    const { noIndex } = require('../middleware/noIndexMiddleware');
    const app = express();
    app.use(noIndex);
    app.get('/ok', (_req: any, res: any) => res.json({ ok: true }));
    app.get('/moved', (_req: any, res: any) => res.redirect(302, '/ok'));
    const server = await new Promise<any>(resolve => { const s = app.listen(0, () => resolve(s)); });
    try {
        const port = server.address().port;
        for (const [path, status] of [['/ok', 200], ['/moved', 302], ['/missing', 404]] as const) {
            const res = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });
            assert.strictEqual(res.status, status, path);
            assert.strictEqual(res.headers.get('x-robots-tag'), 'noindex, nofollow', path);
        }
    } finally {
        server.close();
    }
});

test('GATE TRANSPORT: req.path inside the router is stripped of the /api/v1 mount prefix', async () => {
    // The one assumption EXEMPT_PREFIXES rests on, and the one a unit test
    // cannot see. If Express handed the middleware the full '/api/v1/sdui/...'
    // instead, every prefix would silently stop matching and a blocked client
    // could never fetch the document explaining its block.
    const express = require('express');
    const app = express();
    const router = express.Router();
    const seen: string[] = [];
    router.use((req: any, _res: any, next: any) => { seen.push(req.path); next(); });
    router.get('/sdui/app/home-config', (_req: any, res: any) => res.json({ ok: true }));
    app.use('/api/v1', router);

    const server = await new Promise<any>(resolve => {
        const s = app.listen(0, () => resolve(s));
    });
    try {
        const port = server.address().port;
        const res = await fetch(`http://127.0.0.1:${port}/api/v1/sdui/app/home-config`);
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(seen, ['/sdui/app/home-config'],
            'router-level middleware sees the path WITHOUT the mount prefix');
        assert.ok(EXEMPT_PREFIXES.some(p => seen[0].startsWith(p)),
            'and that path matches the exempt list as written');
    } finally {
        server.close();
    }
});

test('LEGACY CONFIG: the two keys the shipped Android binary reads are still served, unchanged', () => {
    // Additive rule. Removing or repurposing either bricks the update nudge on
    // a binary that is already in the world and cannot be patched.
    const strings = (SduiService.getHomeConfig() as any).strings;
    assert.strictEqual(strings['app.minVersion'], '1.0');
    assert.ok(String(strings['app.storeUrl']).startsWith('https://play.google.com/'));
    // ...and the platform-correct additions sit alongside them.
    assert.ok(String(strings['app.ios.storeUrl']).startsWith('itms-apps://'));
});

test('widget.state: Android gets short taps, iOS keeps its gesture copy, same keys', () => {
    const android = (SduiService.getHomeConfig('android') as any).strings;
    const ios = (SduiService.getHomeConfig('ios') as any).strings;
    const keys = Object.keys(ios).filter((k) => k.startsWith('widget.state.'));
    assert.strictEqual(keys.length, 8);
    assert.deepStrictEqual(Object.keys(android).filter((k) => k.startsWith('widget.state.')).sort(), keys.sort());
    for (const k of keys.filter((k) => k.endsWith('.detail'))) {
        assert.ok(android[k].length <= 30, `${k} over the widget budget: ${android[k]}`);
        assert.ok(!/touch and hold/i.test(android[k]), `${k} is an iOS gesture on Android`);
        assert.ok(!/[\u2013\u2014]/.test(android[k]), `${k} has a dash`);
    }
    // iOS is untouched by this change.
    assert.strictEqual(ios['widget.state.needs_station.detail'], 'Touch and hold, then tap Edit Widget');
    assert.strictEqual(ios['widget.state.removed.detail'], 'Not in your stations. Touch and hold, then tap Edit Widget');
});

test('LIMITS CONFIG: all limits.* keys are served in getHomeConfig() with valid values', () => {
    const strings = (SduiService.getHomeConfig() as any).strings;
    assert.strictEqual(strings['limits.boards.max'], '4');
    assert.strictEqual(strings['limits.boards.reached.title'], 'Station limit reached');
    assert.strictEqual(strings['limits.boards.reached.message'], 'You can keep up to 4 stations. Delete one to add another.');
    assert.strictEqual(strings['limits.boards.reached.cta'], 'Got it');
    assert.strictEqual(strings['limits.lines_per_board.max'], '4');
    assert.strictEqual(strings['limits.lines.reached.title'], 'Line limit reached');
    assert.strictEqual(strings['limits.lines.reached.message'], 'You can pick up to 4 lines at a station. Untick one to choose another.');

    // TWO limits, no third. A row ceiling was served here briefly; nothing
    // reads it and nothing should serve it. Asserted as absent so a re-add
    // fails loudly rather than quietly resurrecting a cap that can only
    // refuse boards the line limit calls legal.
    assert.strictEqual(strings['limits.rows_per_board.max'], undefined);
    assert.strictEqual(strings['limits.rows.reached.message'], undefined);
});

/* ── The widget guide payload ─────────────────────────────────────────────
   These assert the RULES, not the prose. Copy is meant to change without a
   test failing; what must not change is that a device which cannot run the
   widget is never walked through adding one.

   `reachable` mirrors the client's `visibleFor`: it descends into every
   container INCLUDING tab panes, and drops a subtree the moment an ancestor's
   condition fails. Asserting on the flat top-level list would have missed the
   move of the walkthrough inside a tab, where its gate is now its parent's.   */

function sduiSatisfied(cond: any, facts: Record<string, string>): boolean {
    if (!cond) return true;
    const v = (facts[cond.dependsOn] ?? '').trim();
    const n = (x: any) => { const p = parseFloat(x); return isNaN(p) ? null : p; };
    switch (cond.operator) {
        case 'not_empty':  return v.length > 0;
        case 'empty':      return v.length === 0;
        case 'equals':     return v === cond.value;
        case 'not_equals': return v !== cond.value;
        case 'gte':        return n(v) !== null && n(cond.value) !== null && n(v)! >= n(cond.value)!;
        case 'lte':        return n(v) !== null && n(cond.value) !== null && n(v)! <= n(cond.value)!;
        default:           return true;
    }
}

function sduiReachable(list: any[], facts: Record<string, string>): any[] {
    const out: any[] = [];
    for (const c of list ?? []) {
        if (!sduiSatisfied(c.condition, facts)) continue;
        out.push(c);
        out.push(...sduiReachable(c.components ?? [], facts));
        for (const t of c.tabs ?? []) out.push(...sduiReachable(t.components ?? [], facts));
    }
    return out;
}

const IOS26 = { 'widget.supported': 'yes', 'widget.count': '0', 'os.major': '26' };
const IOS18 = { 'widget.supported': '',    'widget.count': '0', 'os.major': '18' };

test('WIDGET GUIDE: nothing at the top level is ungated', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    const ungated = layout.components.filter((c: any) => !c.condition);
    assert.deepStrictEqual(ungated.map((c: any) => c.id), [],
        'an ungated top-level block reaches devices where the widget does not exist');
});

test('WIDGET GUIDE: an iPhone that cannot run the widget is shown one card and nothing else', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    const seen = sduiReachable(layout.components, IOS18);
    assert.deepStrictEqual(seen.map((c: any) => c.id), ['unsupported'],
        'the only thing an old iPhone gets is the card explaining why');
    // Said twice on purpose: this is the whole reason the screen exists.
    for (const type of ['steps', 'demo', 'image', 'tabs', 'stat_row']) {
        assert.strictEqual(seen.filter((c: any) => c.type === type).length, 0,
            `a ${type} reached a device with no widget in its gallery`);
    }
});

test('WIDGET GUIDE: a supported iPhone gets the walkthrough and never the unsupported card', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    const seen = sduiReachable(layout.components, IOS26);
    const steps = seen.filter((c: any) => c.type === 'steps');
    assert.ok(steps.length >= 1, 'a supported device is shown how to add one');
    assert.ok(steps[0].steps.length >= 3, 'a walkthrough shorter than three steps is a sentence');
    assert.strictEqual(seen.filter((c: any) => c.id === 'unsupported').length, 0,
        'the "needs iOS 26" card must never reach a phone running iOS 26');
});

test('WIDGET GUIDE: the add-a-widget tab comes first', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    const tabs = layout.components.find((c: any) => c.type === 'tabs');
    assert.ok(tabs && tabs.tabs.length >= 2, 'the guide is tabbed');
    // The client always opens on tab 0 and never restores a previous choice, so
    // the payload's first tab IS the landing screen. Adding a widget is what
    // somebody arrives wanting.
    const first = tabs.tabs[0];
    assert.ok(first.components.some((c: any) => c.type === 'steps'),
        'the first tab must lead with the walkthrough');
});

test('WIDGET GUIDE: every media block declares an aspect ratio and an absolute URL', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    // The client reserves the media box at the declared ratio BEFORE the image
    // arrives. Missing or zero means the screen jumps when it lands.
    const media = sduiReachable(layout.components, IOS26)
        .filter((c: any) => c.type === 'demo' || c.type === 'image');
    assert.ok(media.length > 0, 'the guide shows the widget');
    for (const m of media) {
        assert.ok(typeof m.aspectRatio === 'number' && m.aspectRatio > 0,
            `${m.id} must declare a positive aspectRatio`);
        const src = String(m.url ?? m.imageUrl);
        assert.ok(src.startsWith('http'),
            `${m.id} must serve an absolute URL; a relative one resolves against nothing on device`);
        // The device caches on the FULL url and never re-checks it, so an
        // unversioned asset would be downloaded once and then frozen on every
        // phone forever. See assetVersionService.
        assert.match(src, /\?v=[0-9a-f]{8}$/,
            `${m.id} must carry a content-hash version, or a replaced asset never reaches a device that already cached it`);
        // The screenshot carries its own rounded corners. A shallower container
        // radius leaves them peeking out inside a second, differently-shaped
        // curve, which is what this value exists to prevent.
        assert.ok((m.corner ?? 0) >= 20,
            `${m.id} needs a corner radius deep enough to swallow the screenshot's own`);
    }
});

test('WIDGET GUIDE: the stat row covers all three plural cases', () => {
    const layout = SduiService.getWidgetGuideLayout() as any;
    const stat = layout.components.find((c: any) => c.type === 'stat_row');
    assert.ok(stat, 'the guide opens with what the reader already has');
    assert.strictEqual(stat.fact, 'widget.count');
    for (const key of ['zero', 'one', 'many']) {
        assert.ok(stat[key] && String(stat[key]).trim().length > 0,
            `${key} must not be blank; the client renders nothing for a blank template`);
    }
    assert.ok(String(stat.many).includes('{count}'),
        'the plural form has to interpolate the number it is describing');
});

// ─── release-flag pins (plan task A9) ────────────────────────────────────────
//
// These two constants are the most consequential values in the repo: each one,
// set wrong, releases every account on the platform in a single scheduled run —
// silently, exit 0, because `loggedIn` is a server flag no client reads. See
// docs/PROD_CUTOVER_PLAN.md §2 invariants 2 and 3.
//
// HEAL_TRUE_TO_FALSE reached this branch set to `true`, left over from the
// staging enablement on 2026-08-25, with nothing but human review between it
// and production. That is the regression these tests exist to make impossible.
//
// They are deliberately just an equality assertion. The point is not to verify
// behaviour — it is to make re-enabling either flag a DELIBERATE act, where the
// person flipping it must also come here and change the expected value. If you
// are here because a test failed after flipping one: that is the test working.
// Turning them back on is plan task G2 (heal) and G5 (sweep), and each has
// per-environment preconditions listed at the constant's own definition. Check
// those hold for the environment you are shipping to, then update these.
//
// They are read through the frozen `RELEASE_FLAGS` object rather than imported
// directly, and that is deliberate: exporting the constants individually makes
// tsc compile every use site in the service to a mutable `exports.X` lookup,
// which is the very thing invariant 3 promises cannot happen. See the comment
// on RELEASE_FLAGS. Do not "simplify" this back to named imports.

test('RELEASE FLAG: HEAL_TRUE_TO_FALSE is off', () => {
    assert.strictEqual(RELEASE_FLAGS.HEAL_TRUE_TO_FALSE, false,
        'the reconcile true->false heal releases every account with no device row. '
        + 'It stays false until the legacy stores are deleted — plan task G2.');
});

test('RELEASE FLAG: SWEEP_ENABLED is off', () => {
    assert.strictEqual(RELEASE_FLAGS.SWEEP_ENABLED, false,
        'sweep releases on a 90-day lastSeen that the shipped Android build only '
        + 'refreshes on explicit sign-in, so it would release daily users — plan task G5.');
});

// ─── The published API surface (what third-party developers can see) ─────────
//
// `/openapi.json` and `/docs` are a SECURITY BOUNDARY, not a nicety: whatever
// appears there is advertised to anyone holding an `X-Stationly-Key`. The
// boundary is enforced by `buildPublicSpec`, and until these tests existed it
// was enforced by nobody checking.
//
// It had already failed. The filter was written in June as a DENY-LIST of
// internal tags, which can only hide the categories it was told about. The
// August widget-push work added two tags it had never heard of — `Widget Push`
// and `Admin` — and four operations published themselves: `/device/register`,
// `/device/unregister`, and the two `/admin/device-push/*` ADMIN routes. Nobody
// made a mistake; the default did it, and it sat there for a month.
//
// So the tests below deliberately assert two different things. The exact-set
// test pins today's inventory. The property tests pin the RULE — a spec with a
// brand-new unknown tag must stay hidden — and that is the half that would have
// caught August before it shipped. Keep both: an inventory test alone goes
// stale, a property test alone lets a real endpoint slip in unnoticed.

/** The complete published surface. Changing this list is a publishing decision. */
const PUBLIC_SURFACE = [
    '/lines/mode/{mode}',
    '/lines/status',
    '/lines/{lineId}/route',
    '/modes',
    '/stations/line/{lineId}',
    '/stations/predictions/{naptanId}',
    '/stations/resolve',
    '/stations/search',
].sort();

const SPEC_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'trace'] as const;

/** Every [route, method, operation] triple in a spec. */
function operationsOf(spec: any): Array<{ route: string; method: string; op: any }> {
    const out: Array<{ route: string; method: string; op: any }> = [];
    for (const [route, item] of Object.entries<any>(spec.paths ?? {})) {
        for (const method of SPEC_METHODS) {
            if (item[method]) out.push({ route, method, op: item[method] });
        }
    }
    return out;
}

test('published spec is EXACTLY the eight transport endpoints', () => {
    const { published } = buildSpecs();
    assert.deepStrictEqual(
        Object.keys(published.paths ?? {}).sort(),
        PUBLIC_SURFACE,
        'the published API surface changed. If you added a public transport endpoint, '
        + 'add it to PUBLIC_SURFACE. If you did NOT expect a change, something '
        + 'internal just leaked onto /docs — read the note above this test.',
    );
});

test('no private, app-only or admin route is published', () => {
    const { published } = buildSpecs();
    const forbidden = Object.keys(published.paths ?? {}).filter((route) =>
        /^\/(admin|device|user|sdui|waitlist)\b/.test(route) || route.startsWith('/stations/subscribed-ids'));
    assert.deepStrictEqual(forbidden, [],
        `these are not third-party endpoints and must never be advertised: ${forbidden.join(', ')}`);
});

test('every published operation carries a public tag and no internal tag', () => {
    const PUBLIC = new Set(['Stations', 'Modes', 'Lines']);
    const INTERNAL = new Set(['Users', 'User', 'SDUI', 'Auth', 'Theme', 'Waitlist', 'Widget Push', 'Admin']);
    for (const { route, method, op } of operationsOf(buildSpecs().published)) {
        const tags: string[] = op.tags ?? [];
        assert.ok(tags.some((t) => PUBLIC.has(t)),
            `${method.toUpperCase()} ${route} is published with tags [${tags}] — none of them public`);
        assert.ok(!tags.some((t) => INTERNAL.has(t)),
            `${method.toUpperCase()} ${route} is published despite the internal tag in [${tags}]`);
    }
});

test('the app-only endpoints still exist in the FULL spec — hidden, not deleted', () => {
    // The annotations stay in code as a contract for the in-house app team;
    // only the published copy is filtered. If these vanish from the full spec
    // someone deleted documentation rather than hiding it.
    const routes = new Set(Object.keys(buildSpecs().full.paths ?? {}));
    for (const route of ['/device/register', '/user/sync/profile', '/sdui/app/layout']) {
        assert.ok(routes.has(route), `${route} disappeared from the full spec entirely`);
    }
});

test('FAIL CLOSED: an operation with an unrecognised tag is not published', () => {
    // The exact regression that shipped in August, as a property. A tag the
    // filter has never heard of must default to HIDDEN.
    const published = buildPublicSpec({
        paths: { '/experimental/thing': { get: { tags: ['Something Brand New'], summary: 'x' } } },
    });
    assert.deepStrictEqual(Object.keys(published.paths ?? {}), [],
        'a brand-new tag was published by default — the filter is a deny-list again, '
        + 'and the next feature to invent a tag will leak exactly as widget-push did');
});

test('FAIL CLOSED: an operation with no tags at all is not published', () => {
    const published = buildPublicSpec({
        paths: { '/experimental/untagged': { get: { summary: 'x' } } },
    });
    assert.deepStrictEqual(Object.keys(published.paths ?? {}), [],
        'an untagged operation was published');
});

test('an internal tag beats a public one: [Stations, Users] stays hidden', () => {
    // An allow-list alone asks "is this transport data?", never "is this ALSO
    // someone's private data?". /stations/subscribed-ids is exactly that shape.
    const published = buildPublicSpec({
        paths: { '/stations/mine': { get: { tags: ['Stations', 'Users'], summary: 'x' } } },
    });
    assert.deepStrictEqual(Object.keys(published.paths ?? {}), [],
        'a user-private endpoint was published because it also carried a transport tag');
});

test('buildPublicSpec does not mutate the spec it is given', () => {
    // It is publish-only. If it mutated in place, filtering the docs would edit
    // the very object the in-house contract is read from.
    const input = {
        paths: {
            '/modes': { get: { tags: ['Modes'] } },
            '/user/logout': { post: { tags: ['Users'] } },
        },
    };
    const snapshot = JSON.stringify(input);
    buildPublicSpec(input);
    assert.strictEqual(JSON.stringify(input), snapshot, 'buildPublicSpec mutated its input');
});

test('every $ref in the published spec resolves to a kept schema', () => {
    // Schema pruning walks refs transitively; if it ever over-prunes, /docs
    // renders broken models rather than failing loudly.
    const { published } = buildSpecs();
    const kept = new Set(Object.keys(published.components?.schemas ?? {}));
    const refs = JSON.stringify(published.paths ?? {}).match(/#\/components\/schemas\/[A-Za-z0-9_.-]+/g) ?? [];
    for (const ref of refs) {
        const name = ref.split('/').pop()!;
        assert.ok(kept.has(name), `${ref} is referenced by a published path but was pruned from components.schemas`);
    }
});

test('no admin operation is annotated anywhere the spec scanner can see it', () => {
    // adminRoutes.ts states this rule, and the August leak is what broke it.
    // DevicePushController lives in src/controllers/ — inside the scanner's
    // glob — while two of its handlers are mounted on the ADMIN router, so an
    // @swagger block there published an admin operation to /docs.
    //
    // Asserted against the FULL spec rather than by grepping the source: it is
    // the scanner's own view, it covers every controller rather than the one
    // that happened to fail, and it cannot be fooled by a comment that merely
    // discusses @swagger and /admin/ in prose (an earlier version of this test
    // was, by the comment above).
    const adminPaths = Object.keys(buildSpecs().full.paths ?? {}).filter((r) => r.startsWith('/admin'));
    assert.deepStrictEqual(adminPaths, [],
        `these admin operations are annotated with @swagger and reachable by the spec `
        + `scanner: ${adminPaths.join(', ')}. Admin handlers get plain JSDoc, never @swagger.`);
});

test('sanitizeDisplayName rejects Null Null, undefined, and dummy placeholders', () => {
    assert.strictEqual(sanitizeDisplayName('Null Null'), null);
    assert.strictEqual(sanitizeDisplayName('null null'), null);
    assert.strictEqual(sanitizeDisplayName('null'), null);
    assert.strictEqual(sanitizeDisplayName('undefined'), null);
    assert.strictEqual(sanitizeDisplayName('Stationly User'), null);
    assert.strictEqual(sanitizeDisplayName('stationly user'), null);
    assert.strictEqual(sanitizeDisplayName(''), null);
    assert.strictEqual(sanitizeDisplayName('   '), null);
    assert.strictEqual(sanitizeDisplayName(null), null);
    assert.strictEqual(sanitizeDisplayName(undefined), null);
});

test('sanitizeDisplayName rejects Apple private relay hashes matching prefix', () => {
    const relayEmail = 'k4zsf776j5@privaterelay.appleid.com';
    assert.strictEqual(sanitizeDisplayName('k4zsf776j5', relayEmail), null);
    assert.strictEqual(sanitizeDisplayName('a9b8c7d6e5', 'a9b8c7d6e5@private.icloud.com'), null);
    // Real names are preserved even for private relay users
    assert.strictEqual(sanitizeDisplayName('Fatema Kapadia', relayEmail), 'Fatema Kapadia');
    assert.strictEqual(sanitizeDisplayName('Alexander', relayEmail), 'Alexander');
    assert.strictEqual(sanitizeDisplayName('Na'), 'Na');
});

test('getGreetingName extracts first name and capitalizes properly', () => {
    const relayEmail = 'k4zsf776j5@privaterelay.appleid.com';
    assert.strictEqual(getGreetingName('Fatema Kapadia'), 'Fatema');
    assert.strictEqual(getGreetingName('fatema kapadia'), 'Fatema');
    assert.strictEqual(getGreetingName('Alexander', relayEmail), 'Alexander');
    assert.strictEqual(getGreetingName('Na'), 'Na');
    assert.strictEqual(getGreetingName('Nikhil'), 'Nikhil');
    assert.strictEqual(getGreetingName('nikhil'), 'Nikhil');
});

test('getGreetingName falls back to there for invalid, null null, or relay hash names', () => {
    assert.strictEqual(getGreetingName('Null Null'), 'there');
    assert.strictEqual(getGreetingName('null null'), 'there');
    assert.strictEqual(getGreetingName('null'), 'there');
    assert.strictEqual(getGreetingName('Stationly User'), 'there');
    assert.strictEqual(getGreetingName('k4zsf776j5', 'k4zsf776j5@privaterelay.appleid.com'), 'there');
    assert.strictEqual(getGreetingName('', 'user@example.com'), 'there');
    assert.strictEqual(getGreetingName(undefined), 'there');
});


// ── Store purchases: per-platform config, Google Play verification, Apple fixes ──

test('support config: store apps get only their own store product, never a Stripe link', () => {
    const prev = { ...process.env };
    process.env.SUPPORT_MONEY_PAYMENT_URL_T4 = 'https://buy.stripe.com/test_A';
    process.env.SUPPORT_MONEY_PAYMENT_URL_ONEOFF = 'https://buy.stripe.com/test_D';
    try {
        for (const platform of ['ios', 'android']) {
            const cfg = SupportMoneyConfigService.getSupportMoneyConfig(platform);
            for (const t of cfg.tiers) assert.strictEqual(t.url, '', `${platform} ${t.id} must carry no Stripe link`);
            assert.strictEqual(cfg.cta.url_oneoff, '', `${platform} one-off link`);
            assert.strictEqual(cfg.cta.url_monthly, '', `${platform} monthly link`);
            assert.strictEqual(cfg.custom_amount.enabled, false, `${platform} has no custom amount`);
        }
        const android = SupportMoneyConfigService.getSupportMoneyConfig('android');
        assert.deepStrictEqual(android.tiers.map(t => t.google_product_id),
            android.tiers.map(t => `uk.co.stationly.support.${t.id}`));
        for (const t of android.tiers) assert.strictEqual(t.apple_product_id, '', 'android gets no App Store id');
        for (const t of SupportMoneyConfigService.getSupportMoneyConfig('ios').tiers) {
            assert.strictEqual(t.google_product_id, '', 'ios gets no Play id');
            assert.ok(t.apple_product_id);
        }
        // A client that names no platform (older builds) keeps the web links.
        const legacy = SupportMoneyConfigService.getSupportMoneyConfig();
        assert.ok(legacy.tiers[0].url.startsWith('https://buy.stripe.com/test_A'));
        assert.strictEqual(legacy.custom_amount.enabled, true);
    } finally {
        process.env = prev;
    }
});

test('support config: a Play product id can be overridden per tier from the env', () => {
    const prev = { ...process.env };
    process.env.SUPPORT_MONEY_GOOGLE_PRODUCT_T8 = 'uk.co.stationly.support.tip_eight';
    try {
        const t8 = SupportMoneyConfigService.getSupportMoneyConfig('android').tiers.find(t => t.id === 't8');
        assert.strictEqual(t8?.google_product_id, 'uk.co.stationly.support.tip_eight');
    } finally {
        process.env = prev;
    }
});

/** A fake Google: one purchase per token, and a record of consumes. */
function fakePlay(purchases: Record<string, any>) {
    const consumed: string[] = [];
    const api = {
        getPurchase: async (_productId: string, token: string) => purchases[token] ?? null,
        consume: async (_productId: string, token: string) => { consumed.push(token); },
    };
    return { api, consumed };
}

async function withPlay(api: any, body: () => Promise<void>): Promise<void> {
    const { GooglePlayIAPService } = await import('../services/googlePlayIAPService');
    const saved = GooglePlayIAPService.api;
    GooglePlayIAPService.api = api;
    try { await body(); } finally { GooglePlayIAPService.api = saved; }
}

test('google play: the account binding is sha256(uid) hex, the same vector the Android app pins', async () => {
    // Android's PlayBillingTest asserts this exact value for the same input. If
    // either side changes its hashing, every Android purchase is refused as
    // account_mismatch, so both are pinned to one known answer.
    const { playAccountId } = await import('../services/googlePlayIAPService');
    assert.strictEqual(playAccountId('uid_a'), 'fe8436efb888a5f9bda977733b623cb4baaf8723f5e04122d915aadaa988201a');
});

test('google play: an absurdly long token is refused before Google is asked', async () => {
    const { GooglePlayIAPService } = await import('../services/googlePlayIAPService');
    let asked = false;
    await withPlay({ getPurchase: async () => { asked = true; return null; }, consume: async () => {} }, async () => {
        const r = await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t4', 'x'.repeat(5000));
        assert.strictEqual(r.reason, 'invalid_purchase_token');
        assert.strictEqual(asked, false);
    });
});

test('support config: the store notice copy is served with the rest of the support strings', () => {
    const keys = SupportMoneyConfigService.homeConfigKeys('android');
    for (const k of ['unavailable', 'failed', 'pending', 'finishing']) {
        assert.ok(keys[`support_money.store.${k}`], `support_money.store.${k} must be served`);
    }
});

test('google play: a completed purchase for this account is recorded at OUR price and consumed', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api, consumed } = fakePlay({
        tok: { purchaseState: 0, consumptionState: 0, orderId: 'GPA.1', purchaseTimeMillis: '1700000000000',
               obfuscatedExternalAccountId: playAccountId('uid_a') },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1 }), async (calls) => {
        const r = await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t8', 'tok');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.recorded, true);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].txnId, 'google_GPA.1');
        assert.strictEqual(calls[0].amountMinor, 800);
        assert.strictEqual(calls[0].nowMs, 1700000000000);
        assert.deepStrictEqual(consumed, ['tok']);
    }));
});

test('google play: another account\'s purchase token is refused, and nothing is recorded or consumed', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api, consumed } = fakePlay({
        tok: { purchaseState: 0, orderId: 'GPA.2', obfuscatedExternalAccountId: playAccountId('uid_owner') },
        bare: { purchaseState: 0, orderId: 'GPA.3' },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1 }), async (calls) => {
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_thief', 'uk.co.stationly.support.t4', 'tok')).reason, 'account_mismatch');
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_thief', 'uk.co.stationly.support.t4', 'bare')).reason, 'account_mismatch');
        assert.strictEqual(calls.length, 0);
        assert.deepStrictEqual(consumed, []);
    }));
});

test('google play: pending, cancelled, unknown tokens and unknown products are not credited', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const acct = playAccountId('uid_a');
    const { api, consumed } = fakePlay({
        pending: { purchaseState: 2, orderId: 'GPA.4', obfuscatedExternalAccountId: acct },
        cancelled: { purchaseState: 1, orderId: 'GPA.5', obfuscatedExternalAccountId: acct },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1 }), async (calls) => {
        const p = 'uk.co.stationly.support.t4';
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_a', p, 'pending')).reason, 'purchase_pending');
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_a', p, 'cancelled')).reason, 'purchase_not_completed');
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_a', p, 'nope')).reason, 'purchase_not_found');
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t999', 'pending')).reason, 'unknown_product_id');
        assert.strictEqual((await GooglePlayIAPService.verifyAndRecord('uid_a', 'com.other.thing', 'pending')).reason, 'unknown_product_id');
        assert.strictEqual(calls.length, 0);
        assert.deepStrictEqual(consumed, []);
    }));
});

test('google play: a retry of an already-recorded purchase is ok, not re-credited, and consumes it', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api, consumed } = fakePlay({
        tok: { purchaseState: 0, consumptionState: 0, orderId: 'GPA.6', obfuscatedExternalAccountId: playAccountId('uid_a') },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'duplicate_txn', count: 3 }), async () => {
        const r = await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t12', 'tok');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.recorded, false, 'the client must not celebrate a retry');
        assert.deepStrictEqual(consumed, ['tok']);
    }));
});

test('google play: a purchase for a deleted account is left unconsumed so Google refunds it', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api, consumed } = fakePlay({
        tok: { purchaseState: 0, orderId: 'GPA.7', obfuscatedExternalAccountId: playAccountId('uid_gone') },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'missing_account', count: 0 }), async () => {
        const r = await GooglePlayIAPService.verifyAndRecord('uid_gone', 'uk.co.stationly.support.t4', 'tok');
        assert.strictEqual(r.ok, false);
        assert.deepStrictEqual(consumed, []);
    }));
});

test('google play: the first record sends one receipt, with the order id, test flag and country', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api } = fakePlay({
        tok: { purchaseState: 0, consumptionState: 0, orderId: 'GPA.9', purchaseTimeMillis: '1700000000000',
               obfuscatedExternalAccountId: playAccountId('uid_a'), purchaseType: 0, regionCode: 'FR' },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(
        async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: 'Ana B' } } as any),
        () => withReceiptSpy(async issued => {
            await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t8', 'tok');
            assert.strictEqual(issued.length, 1);
            const r = issued[0];
            assert.strictEqual(r.txnId, 'google_GPA.9', 'the ledger id, so the receipt is per payment');
            assert.strictEqual(r.rail, 'google');
            assert.strictEqual(r.storeRef, 'GPA.9');
            assert.strictEqual(r.amountMinor, 800);
            assert.strictEqual(r.paidAtMs, 1700000000000);
            assert.strictEqual(r.test, true, 'license tester');
            assert.strictEqual(r.regionCode, 'FR');
            assert.strictEqual(r.linkedToAccount, true);
        })));
});

test('google play: every call asks for the receipt; an account without an email leaves a skipped record', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api } = fakePlay({
        tok: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.10', obfuscatedExternalAccountId: playAccountId('uid_a') },
    });
    await withPlay(api, () => withReceiptSpy(async issued => {
        await withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'duplicate_txn', count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
            async () => { await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t4', 'tok'); });
        assert.strictEqual(issued.length, 1, 'a retry asks; the claim and the date rule decide');
        await withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: null, displayName: null } } as any),
            async () => { await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t4', 'tok'); });
        assert.strictEqual(issued.length, 2);
        assert.strictEqual(issued[1].email, '', 'asked with no address: the service records it as skipped');
    }));
});

test('google play: a promo code or reward gets the badge but no receipt and no place in the total', async () => {
    const { GooglePlayIAPService, playAccountId, isFreePurchase } = await import('../services/googlePlayIAPService');
    assert.deepStrictEqual([undefined, null, 0, 1, 2].map(t => isFreePurchase(t as any)), [false, false, false, true, true]);
    const acct = playAccountId('uid_a');
    const { api } = fakePlay({
        promo: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.11', obfuscatedExternalAccountId: acct, purchaseType: 1 },
        reward: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.12', obfuscatedExternalAccountId: acct, purchaseType: 2 },
        paid: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.13', obfuscatedExternalAccountId: acct },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(
        async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
        (calls) => withReceiptSpy(async issued => {
            for (const tok of ['promo', 'reward', 'paid']) {
                const r = await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t8', tok);
                assert.strictEqual(r.ok, true, `${tok} is still credited`);
            }
            assert.deepStrictEqual(calls.map((c: any) => c.payment.kind), ['promo', 'promo', 'paid'], 'only the real payment counts in the total');
            assert.deepStrictEqual(issued.map(i => i.txnId), ['google_GPA.13'], 'only the real payment gets a receipt');
        })));
});

test('payments ledger: Google hands over its order, kind, country and a receipt number matching the receipt', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const acct = playAccountId('uid_a');
    const { api } = fakePlay({
        paid: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.21', purchaseTimeMillis: '1700000000000', obfuscatedExternalAccountId: acct, regionCode: 'IE' },
        tester: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.22', obfuscatedExternalAccountId: acct, purchaseType: 0 },
        promo: { purchaseState: 0, consumptionState: 1, orderId: 'GPA.23', obfuscatedExternalAccountId: acct, purchaseType: 1 },
    });
    await withPlay(api, () => withRecordSupportMoneySpy(
        async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
        (calls) => withReceiptSpy(async issued => {
            for (const tok of ['paid', 'tester', 'promo']) await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t8', tok);
            const [paid, tester, promo] = calls.map((c: any) => c.payment);
            assert.strictEqual(paid.kind, 'paid');
            assert.strictEqual(paid.storeRef, 'GPA.21');
            assert.strictEqual(paid.productId, 'uk.co.stationly.support.t8');
            assert.strictEqual(paid.regionCode, 'IE');
            assert.strictEqual(paid.amountMinor, 800);
            assert.strictEqual(paid.chargedMinor, null, 'Google does not tell us the charged price');
            assert.strictEqual(paid.paidAtMs, 1700000000000);
            assert.strictEqual(paid.receiptNumber, buildReceipt(issued[0]).number);
            assert.strictEqual(calls[0].nowMs, paid.paidAtMs, 'account ledger, entry and receipt share one time');
            assert.strictEqual(tester.kind, 'test');
            assert.strictEqual(promo.kind, 'promo', 'a promo is still on the books, as no money');
        })));
});

test('payments ledger: a vouched-for payment replaces a placeholder entry; nothing else is ever overwritten', async () => {
    const { entryToWrite } = await import('../services/supportPayments');
    const real = entry({ kind: 'paid', uid: 'buyer' });
    assert.deepStrictEqual(entryToWrite(undefined, real), real, 'absent: written');
    for (const k of ['unknown']) {
        const out = entryToWrite({ kind: k as any, uid: 'attacker', note: k === 'unknown' ? 'backfill' : null } as any, real)!;
        assert.strictEqual(out.uid, 'buyer', `${k} replaced by the real payment`);
        assert.strictEqual(out.note, `replaced:${k}${k === 'unknown' ? '/backfill' : ''}`, 'the replacement is noted');
    }
    for (const k of ['paid', 'test', 'promo']) {
        assert.strictEqual(entryToWrite({ kind: k as any } as any, real), null, `${k} is never overwritten`);
    }
    assert.strictEqual(entryToWrite({ kind: 'unknown' } as any, entry({ kind: 'unknown' })), null, 'a placeholder never replaces a placeholder');
    // Through the real transaction: a backfilled `unknown` entry upgraded by the signed payment.
    await withFakeTx({ 'users/buyer': {}, [`${PAYMENTS_COLLECTION}/cs_live_x`]: { kind: 'unknown', note: 'backfill', uid: 'someone' } }, async writes => {
        const r = await UserService.recordSupportMoney({ uid: 'buyer', txnId: 'cs_live_x', amountMinor: 800, nowMs: PAID_AT, payment: real });
        assert.strictEqual(r.recorded, true);
        const set = writes.find(w => w.path === `${PAYMENTS_COLLECTION}/cs_live_x`)!;
        assert.strictEqual(set.data.uid, 'buyer');
        assert.strictEqual(set.data.kind, 'paid');
    });
});

test('google play: a broken receipt system NEVER blocks the consume (Google refunds unconsumed purchases)', async () => {
    const { GooglePlayIAPService, playAccountId } = await import('../services/googlePlayIAPService');
    const { api, consumed } = fakePlay({ tok: { purchaseState: 0, consumptionState: 0, orderId: 'GPA.31', obfuscatedExternalAccountId: playAccountId('uid_a') } });
    await withPlay(api, () => withRecordSupportMoneySpy(
        async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any),
        () => withBrokenReceipts(async () => {
            const r = await GooglePlayIAPService.verifyAndRecord('uid_a', 'uk.co.stationly.support.t4', 'tok');
            assert.strictEqual(r.ok, true);
            assert.deepStrictEqual(consumed, ['tok'], 'consumed: the payment stands');
        })));
});

test('apple iap: a SIGNED payment is booked, receipted with what Apple charged, and asked again on a repeat', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const decoded = {
        bundleId: 'com.stationly.mobile', productId: 'uk.co.stationly.support.t4', transactionId: '888', originalTransactionId: '888',
        purchaseDate: 1700000000000, currency: 'EUR', price: 4990, environment: 'Production',
    };
    const signed = appleJws(decoded);
    await withVerifiedApple(decoded, () => withReceiptSpy(async issued => {
        await withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: 'Ana B' } } as any), async calls => {
            await AppleIAPService.verifyAndRecord('u', signed);
            const p = calls[0].payment;
            assert.strictEqual(p.kind, 'paid');
            assert.strictEqual(p.amountMinor, 400, 'our tier price on the books');
            assert.strictEqual(p.chargedMinor, 499);
            assert.strictEqual(p.chargedCurrency, 'EUR');
            assert.strictEqual(p.storeRef, '888');
            assert.strictEqual(issued[0].amountMinor, 499, 'the receipt shows what Apple charged');
            assert.strictEqual(issued[0].currency, 'EUR');
            assert.strictEqual(p.receiptNumber, buildReceipt(issued[0]).number);
        });
        await withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'duplicate_txn', count: 1, contact: { email: 'a@example.com', displayName: null } } as any), async () => {
            await AppleIAPService.verifyAndRecord('u', signed);
        });
        assert.strictEqual(issued.length, 2, 'a repeat asks too (the claim and the date rule decide)');
        await withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'missing_account', count: 0 } as any), async () => {
            await AppleIAPService.verifyAndRecord('gone', signed);
        });
        assert.strictEqual(issued.length, 2, 'no account: no receipt');
    }));
    await withVerifiedApple({ ...decoded, environment: 'Sandbox' }, () => withReceiptSpy(async issued => {
        await withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: null, displayName: null } } as any), async calls => {
            await AppleIAPService.verifyAndRecord('u', appleJws({ ...decoded, environment: 'Sandbox' }));
            assert.strictEqual(calls[0].payment.kind, 'test');
            assert.strictEqual(issued[0].test, true);
            assert.strictEqual(issued[0].email, '', 'no address: the service records it as skipped');
        });
    }));
});

test('apple iap: a SIGNED payment for an account that no longer exists is booked unlinked, not lost', async () => {
    const { AppleIAPService } = await import('../services/appleIAPService');
    const decoded = { bundleId: 'com.stationly.mobile', productId: 'uk.co.stationly.support.t4', transactionId: '901', originalTransactionId: '901',
        purchaseDate: 1700000000000, currency: 'GBP', price: 4000, environment: 'Production' };
    await withVerifiedApple(decoded, () => withRecordSupportMoneySpy(async () => ({ recorded: false, reason: 'missing_account', count: 0 } as any), () =>
        withReceiptSpy(async issued => {
            await withFakeTx({}, async writes => {
                await AppleIAPService.verifyAndRecord('gone_uid', appleJws(decoded));
                const set = writes.find(w => w.path === `${PAYMENTS_COLLECTION}/apple_901`)!;
                assert.ok(set, 'booked in the ledger');
                assert.strictEqual(set.data.uid, null);
                assert.strictEqual(set.data.linkedToAccount, false);
                assert.strictEqual(set.data.kind, 'paid');
                assert.strictEqual(set.data.note, 'account_missing:gone_uid');
            });
            assert.strictEqual(issued.length, 0, 'no account, no email: no receipt');
        })));
});

test('backfill: old payments are classified conservatively', async () => {
    const { backfillKind } = await import('../scripts/support_payments_backfill');
    assert.strictEqual(backfillKind('cs_live_a', false), 'paid');
    assert.strictEqual(backfillKind('cs_test_a', true), 'test');
    assert.strictEqual(backfillKind('apple_1', true), 'paid', 'the old total held only signed production Apple payments');
    assert.strictEqual(backfillKind('apple_1', false), 'unknown');
    assert.strictEqual(backfillKind('google_GPA.1', true), 'unknown', 'the old total also held promo codes: never assumed paid');
    assert.strictEqual(backfillKind('google_GPA.1', false), 'unknown');
});

test('support service: a free checkout (100% coupon or £0) is booked as promo, with no receipt and no place in the total', async () => {
    await withStripeEventLedger(async () => {
        for (const over of [{ payment_status: 'no_payment_required', amount_total: 0 }, { amount_total: 0 }]) {
            await withRecordSupportMoneySpy(async () => ({ recorded: true, count: 1, contact: { email: 'a@example.com', displayName: null } } as any), async calls => {
                await withReceiptSpy(async issued => {
                    const out = await SupportMoneyService.processStripeEvent(checkoutEvent({ ...over, livemode: true }));
                    assert.strictEqual(out.status, 'recorded', 'the badge is still granted');
                    assert.strictEqual(calls[0].payment.kind, 'promo');
                    assert.strictEqual(issued.length, 0, 'no "Paid £0.00" receipt');
                });
            });
        }
        await withWebDonations(async () => true, async saved => {
            await withReceiptSpy(async issued => {
                await SupportMoneyService.processStripeEvent(checkoutEvent({ client_reference_id: 'web', amount_total: 0, customer_details: { email: 'd@example.com' } }));
                assert.strictEqual(saved[0].payment.kind, 'promo');
                assert.strictEqual(issued.length, 0);
            });
        });
    });
});

// ── Notification policy (notify.*) ──────────────────────────────────────────

const policyModule = () => import('../services/notificationPolicyService');

test('notify policy: every default is valid, unique and namespaced', async () => {
    const { NotificationPolicyService, NOTIFICATION_POLICY_KEYS, policyValueError } = await policyModule();
    NotificationPolicyService.adoptLive({});
    for (const p of NOTIFICATION_POLICY_KEYS) {
        assert.strictEqual(policyValueError(p.key, p.value), null, p.key);
        assert.ok(p.key.startsWith('notify.') && p.env.startsWith('NOTIFY_') && p.about);
    }
    assert.strictEqual(new Set(NOTIFICATION_POLICY_KEYS.map(p => p.key)).size, NOTIFICATION_POLICY_KEYS.length);
    assert.strictEqual(new Set(NOTIFICATION_POLICY_KEYS.map(p => p.env)).size, NOTIFICATION_POLICY_KEYS.length);
    assert.strictEqual(Object.keys(NotificationPolicyService.homeConfigKeys({})).length, NOTIFICATION_POLICY_KEYS.length);
});

test('notify policy: the nightly and planned statuses are never alert-worthy by default', async () => {
    const { NotificationPolicyService } = await policyModule();
    NotificationPolicyService.adoptLive({});
    const keys = NotificationPolicyService.homeConfigKeys({});
    for (const list of [keys['notify.line.alertSeverities'], keys['notify.line.allSeverities']]) {
        for (const quiet of ['Service Closed', 'Planned Closure', 'Special Service', 'Good Service']) {
            assert.ok(!list.split(',').includes(quiet), `${quiet} must not alert`);
        }
    }
    assert.ok(!keys['notify.line.modes'].split(',').includes('bus'), 'buses are off by default');
});

test('notify policy: live beats environment beats default, and says which', async () => {
    const { NotificationPolicyService: S } = await policyModule();
    const env = { NOTIFY_LINE_MAX_PER_DAY: '5', NOTIFY_LINE_COOLDOWN_MS: '60000' };
    S.adoptLive({ 'notify.line.maxPerDay': '2' });
    const e = S.effective(env);
    assert.deepStrictEqual(e['notify.line.maxPerDay'], { value: '2', source: 'live' });
    assert.deepStrictEqual(e['notify.line.cooldownMs'], { value: '60000', source: 'env' });
    assert.strictEqual(e['notify.line.enabled'].source, 'default');
    S.adoptLive({});
    assert.strictEqual(S.homeConfigKeys(env)['notify.line.maxPerDay'], '5');
});

test('notify policy: a bad environment or stored value is ignored, never served', async () => {
    const { NotificationPolicyService: S } = await policyModule();
    S.adoptLive({ 'notify.line.maxPerDay': '9999', 'notify.nonsense': 'x', 'notify.line.enabled': 'false' });
    const keys = S.homeConfigKeys({ NOTIFY_QUIET_START: '25:00', NOTIFY_LINE_COOLDOWN_MS: '  ' });
    assert.strictEqual(keys['notify.line.maxPerDay'], '3');
    assert.strictEqual(keys['notify.quiet.start'], '22:30');
    assert.strictEqual(keys['notify.line.enabled'], 'false');
    assert.ok(!('notify.nonsense' in keys));
    S.adoptLive({});
});

test('notify policy: an edit is refused whole, naming every problem', async () => {
    const { NotificationPolicyService: S } = await policyModule();
    const errs = S.editErrors({ by: 't', reason: '', set: {
        'notify.line.maxPerDay': '51', 'notify.quiet.mode': 'loud', 'notify.quiet.zone': 'Mars/One',
        'notify.line.modes': 'tube,,bus', 'notify.typo': '1', 'notify.gone': null, 'notify.line.enabled': null,
        'notify.copy.alertTitle': 'x'.repeat(121),
    } });
    for (const part of ['maxPerDay', 'quiet.mode', 'quiet.zone', 'line.modes', 'notify.typo', 'notify.gone', 'alertTitle', 'reason']) {
        assert.ok(errs.some(e => e.includes(part)), part);
    }
    assert.ok(!errs.some(e => e.includes('line.enabled')), 'removing an override is fine');
    assert.deepStrictEqual(S.editErrors({ by: 't', reason: 'ok', set: {
        'notify.line.alertSeverities.bus': 'Suspended', 'notify.remote.disabledTypes': '-', 'notify.quiet.zone': 'Europe/London',
    } }), []);
    assert.ok(S.editErrors({ by: 't', reason: 'ok', set: {} }).length);
});

test('notify send: a line goes to the topic the app subscribes to', async () => {
    const { NotificationService: N } = await import('../admin/notificationService');
    const real = DataCacheService.getLineById;
    (DataCacheService as any).getLineById = (id: string) => (({ mildmay: { id: 'mildmay', modeName: 'overground' }, '21': { id: '21', modeName: 'bus' } }) as any)[id];
    try {
        assert.strictEqual(N.lineTopic('Mildmay'), 'LineStatus_overground_mildmay');
        assert.strictEqual(N.lineTopic('21'), 'LineStatus_bus_21');
        assert.throws(() => N.lineTopic('nope'), /Unknown line/);
    } finally { (DataCacheService as any).getLineById = real; }
});

test('notify send: what is sent expires with its TTL', async () => {
    const { NotificationService: N } = await import('../admin/notificationService');
    const real = (N as any).sendToTopic; let got: any[] = [];
    (N as any).sendToTopic = async (...a: any[]) => { got = a; return { successCount: 1, failureCount: 0 }; };
    try {
        await N.send({ type: 'all' }, { type: 'announcement', title: 't', body: 'b', ttlSeconds: 60 });
        const p = JSON.parse(got[1].notification_payload);
        assert.strictEqual(got[0], 'stationly_all');
        assert.strictEqual(got[2], 60_000);
        assert.ok(Math.abs(p.expiresAtMs - Date.now() - 60_000) < 5_000);
        await N.send({ type: 'all' }, { type: 'announcement', title: 't', body: 'b' });
        assert.strictEqual(got[2], 24 * 3600 * 1000);
    } finally { (N as any).sendToTopic = real; }
});

test('notify send: refuses what a phone could not show', async () => {
    const { NotificationService: N } = await import('../admin/notificationService');
    const base = { type: 'announcement', title: 't', body: 'b' };
    for (const bad of [{ channel: 'made_up' }, { title: 'x'.repeat(121) }, { body: 'x'.repeat(1001) }, { ttlSeconds: -1 },
        { ttlSeconds: 1.5 }, { largeIconUrl: 'http://x' }, { timeoutAfterMs: -5 }, { minVersionCode: 1.2 }]) {
        await assert.rejects(N.send({ type: 'all' }, { ...base, ...bad } as any), JSON.stringify(bad));
    }
});

// ── Line alerts decided by the backend ──────────────────────────────────────

const alertRules = async (over: Record<string, string> = {}) => {
    const { NotificationPolicyService: S } = await policyModule(); S.adoptLive({});
    return { ...S.homeConfigKeys({}), ...over };
};
const st = (sev: string, mode = 'tube') => ({ id: 'victoria', name: 'Victoria', mode, statusSeverityDescription: sev, reason: null, lastUpdatedTime: '' });
/** Plays statuses at given minutes, claiming deadlines as they pass. */
const playLine = async (steps: [number, string][], until: number, over = {}, mode = 'tube') => {
    const { advance, claimDue } = await import('../services/lineAlertService');
    const rules = await alertRules(over); const out: string[] = []; let state: any;
    for (let m = 0; m <= until; m++) {
        for (const [at, sev] of steps) if (at === m) {
            const r = advance(state, st(sev, mode), m * 60_000, rules, m * 60_000);
            if (r) { state = r.state; r.send.forEach(s => out.push(`${m} ${s.kind} ${s.tier} ${s.status.statusSeverityDescription}`)); }
        }
        const c = state && claimDue(state, rules, m * 60_000);
        if (c) { state = c.state; c.send.forEach((s: any) => out.push(`${m} ${s.kind} ${s.tier} ${s.status.statusSeverityDescription}`)); }
    }
    return out;
};

test('line alerts: a disruption that holds is announced once, then cleared', async () => {
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [5, 'Severe Delays'], [60, 'Good Service']], 90), [
        '15 alert severe Severe Delays', '15 alert all Severe Delays', '60 clear severe Good Service', '60 clear all Good Service']);
});

test('line alerts: nightly closure, planned works, first sighting, short blip and buses say nothing', async () => {
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [5, 'Service Closed'], [300, 'Good Service']], 400), []);
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [5, 'Planned Closure'], [30, 'Special Service']], 90), []);
    assert.deepStrictEqual(await playLine([[0, 'Suspended']], 60), []);
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [5, 'Suspended'], [14, 'Good Service']], 60), []);
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [5, 'Suspended']], 60, {}, 'bus'), []);
});

test('line alerts: each tier gets its own full wait, and swapping cannot postpone for ever', async () => {
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [1, 'Minor Delays'], [6, 'Severe Delays']], 30), [
        '11 alert all Severe Delays', '16 alert severe Severe Delays']);
    const swap: [number, string][] = [[0, 'Good Service']];
    for (let m = 1; m < 30; m += 2) swap.push([m, m % 4 === 1 ? 'Suspended' : 'Severe Delays']);
    assert.ok((await playLine(swap, 30)).some(x => x.startsWith('11 alert severe')));
});

test('line alerts: the rules at the deadline decide, and per-mode severities apply', async () => {
    const { advance, claimDue } = await import('../services/lineAlertService');
    const rules = await alertRules();
    const a = advance(undefined, st('Good Service'), 0, rules, 0)!;
    const b = advance(a.state, st('Suspended'), 1, rules, 1)!;
    const killed = claimDue(b.state, { ...rules, 'notify.line.enabled': 'false' }, 1e9)!;
    assert.deepStrictEqual(killed.send, []);
    assert.strictEqual(killed.state.tiers.severe.dueAt, null);
    const over = { 'notify.line.alertSeverities.tube': 'Special Service' };
    assert.deepStrictEqual(await playLine([[0, 'Good Service'], [1, 'Special Service']], 20, over), ['11 alert severe Special Service']);
});

test('line alerts: an escalation is announced, a late or repeated status changes nothing', async () => {
    assert.deepStrictEqual((await playLine([[0, 'Good Service'], [1, 'Severe Delays'], [30, 'Suspended']], 60)).filter(x => x.includes(' severe ')), [
        '11 alert severe Severe Delays', '40 alert severe Suspended']);
    const { advance } = await import('../services/lineAlertService');
    const rules = await alertRules();
    const a = advance(undefined, st('Good Service'), 100, rules, 100)!;
    assert.strictEqual(advance(a.state, st('Suspended'), 50, rules, 200), null);
    assert.strictEqual(advance(a.state, st(' good service '), 200, rules, 200), null);
});

test('line alerts: stored, confirmed against a fresh status, sent once, and retried when a send fails', async () => {
    const fb = await import('../config/firebase') as any;
    const { LineAlertService: L } = await import('../services/lineAlertService') as any;
    const { NotificationPolicyService: S } = await policyModule();
    const real = { collection: fb.db.collection, tx: fb.db.runTransaction, send: fb.messaging.send };
    const docs = new Map<string, any>(); const sent: any[] = []; let failNext = false;
    fb.db.collection = () => ({ doc: (id: string) => ({ id }) });
    fb.db.runTransaction = async (fn: any) => fn({ get: async (r: any) => ({ data: () => docs.get(r.id) }), set: (r: any, v: any) => { docs.set(r.id, v); } });
    fb.messaging.send = async (m: any) => { if (failNext) { failNext = false; throw new Error('fcm down'); } sent.push(m); return 'id'; };
    const say = async (sev: string, mode = 'tube') => {
        L.observe('victoria', { name: 'Victoria', mode, statusSeverityDescription: sev, lastUpdatedTime: Date.now() }); await L.queue.get('victoria');
    };
    const due = () => { const d = docs.get('victoria'); for (const t of ['severe', 'all']) if (d.tiers[t].dueAt) d.tiers[t].dueAt = 1; L.states.set('victoria', d); };
    const kinds = () => sent.map(m => `${m.data.kind} ${m.data.tier}`);
    L.states.clear(); L.queue.clear(); L.refreshMode = async () => undefined;
    try {
        S.adoptLive({});
        await say('Good Service'); await say('Suspended'); await L.tick();
        assert.deepStrictEqual(kinds(), [], 'nothing before the deadline');
        due(); await L.tick(); await L.tick();
        assert.deepStrictEqual(kinds(), ['alert severe', 'alert all'], 'once, however often it looks');
        assert.strictEqual(sent[0].topic, 'LineStatus_tube_victoria');
        assert.ok(!('payload' in sent[0].data), 'older apps read `payload`, so they ignore this');
        assert.strictEqual(sent[0].android.priority, 'high');
        await say('Good Service');
        assert.deepStrictEqual(kinds().slice(2), ['clear severe', 'clear all']);

        // The Syncer stalled: the refresh at the deadline finds it already over.
        sent.length = 0; await say('Suspended'); due();
        L.refreshMode = async () => { L.observe('victoria', { name: 'Victoria', mode: 'tube', statusSeverityDescription: 'Good Service', lastUpdatedTime: Date.now() }); };
        await L.tick();
        assert.deepStrictEqual(kinds(), []);
        L.refreshMode = async () => undefined;

        // A failed send is tried again.
        await say('Suspended'); due(); failNext = true; await L.tick();
        assert.deepStrictEqual(kinds(), ['alert all']);
        due(); await L.tick();
        assert.deepStrictEqual(kinds(), ['alert all', 'alert severe']);

        // Told to leave it to the phone, or a mode that does not alert: silent.
        sent.length = 0; await say('Good Service'); sent.length = 0;
        S.adoptLive({ 'notify.line.decider': 'device' }); await say('Suspended'); due(); await L.tick();
        assert.deepStrictEqual(kinds(), []);
        S.adoptLive({}); const before = docs.size;
        L.observe('21', { mode: 'bus', statusSeverityDescription: 'Suspended' });
        assert.strictEqual(docs.size, before);
    } finally {
        fb.db.collection = real.collection; fb.db.runTransaction = real.tx; fb.messaging.send = real.send;
        L.states.clear(); L.queue.clear(); S.adoptLive({});
    }
});

// ── Feature flags ───────────────────────────────────────────────────────────

const flagModule = () => import('../services/featureFlagService');
/** Runs with one more flag in the registry. */
const withFlags = async (extra: any[], fn: (F: any) => void | Promise<void>) => {
    const { FEATURE_FLAGS, FeatureFlagService: F } = await flagModule();
    FEATURE_FLAGS.push(...extra);
    try { F.adoptLive({}); await fn(F); } finally { FEATURE_FLAGS.splice(-extra.length, extra.length); F.adoptLive({}); }
};

test('flags: every flag is documented, unique and off by default', async () => {
    const { FEATURE_FLAGS, FeatureFlagService: F, flagEnv } = await flagModule();
    F.adoptLive({});
    for (const f of FEATURE_FLAGS) {
        assert.ok(f.about && f.targets.length, f.key);
        for (const t of f.targets) if (!f.defaultOn?.includes(t)) assert.strictEqual(F.isOn(f.key, t, {}), false, f.key);
    }
    assert.strictEqual(new Set(FEATURE_FLAGS.map(f => f.key)).size, FEATURE_FLAGS.length);
    assert.strictEqual(new Set(FEATURE_FLAGS.map(f => flagEnv(f.key))).size, FEATURE_FLAGS.length);
    assert.strictEqual(flagEnv('stationStatus.sampleBus'), 'FLAG_STATION_STATUS_SAMPLE_BUS');
});

test('flags: live beats environment beats default, and off is off', () => withFlags([{ key: 'x.srv', about: 'a', targets: ['server'] }], F => {
    const env = { FLAG_X_SRV: 'true' };
    F.adoptLive({});
    assert.strictEqual(F.isOn('x.srv', 'server', {}), false);
    assert.strictEqual(F.isOn('x.srv', 'server', env), true);
    F.adoptLive({ 'x.srv': { server: false } });
    assert.strictEqual(F.isOn('x.srv', 'server', env), false, 'the live kill switch wins');
    F.adoptLive({});
}));

test('flags: anything that is not exactly true is off', () => withFlags([{ key: 'x.srv', about: 'a', targets: ['server'] }], F => {
    for (const bad of [null, 'x', [], { 'x.srv': true }, { 'x.srv': { server: 'true' } },
        { 'x.srv': { server: 1 } }, { 'x.srv': { ios: true } }, { nope: { server: true } }]) {
        F.adoptLive(bad);
        assert.strictEqual(F.isOn('x.srv', 'server', {}), false, JSON.stringify(bad));
    }
    for (const v of ['1', 'yes', 'on', '']) assert.strictEqual(F.isOn('x.srv', 'server', { FLAG_X_SRV: v }), false);
    assert.strictEqual(F.isOn('nope', 'server', { FLAG_NOPE: 'true' }), false);
    F.adoptLive({});
}));

test('flags: closures can be turned on for Android and iOS (1.2+, I12-13), each on its own, and never the server', async () => {
    const { FeatureFlagService: F } = await flagModule();
    F.adoptLive({ 'stationStatus.show': { android: true, ios: true, server: true } as any });
    assert.deepStrictEqual(['android', 'ios', 'server'].map(t => F.isOn('stationStatus.show', t as any, {})), [true, true, false]);
    F.adoptLive({ 'stationStatus.show': { android: true } });
    assert.deepStrictEqual(['android', 'ios'].map(t => F.isOn('stationStatus.show', t as any, {})), [true, false], 'iOS stays off unless named');
    assert.strictEqual(F.editErrors({ set: { 'stationStatus.show': { ios: true } }, by: 't', reason: 'r' }).length, 0);
    assert.ok(F.editErrors({ set: { 'stationStatus.show': { server: true } }, by: 't', reason: 'r' }).length);
    F.adoptLive({});
});

test('flags: an app sees only its own targets, as strings, and never a server flag', async () => {
    await withFlags([{ key: 'x.a', about: 'a', targets: ['android', 'ios'] }], F => {
        F.adoptLive({ 'x.a': { android: true } });
        assert.strictEqual(F.homeConfigKeys('Android', {})['flag.x.a'], 'true');
        for (const other of ['ios', 'web', 'unknown', 'server', '', undefined]) {
            assert.strictEqual(F.homeConfigKeys(other, {})['flag.x.a'], 'false', String(other));
        }
        assert.ok(!('flag.x.srv' in F.homeConfigKeys('android', {})));
        const strings = (SduiService.getHomeConfig('android') as any).strings;
        assert.strictEqual(strings['flag.x.a'], 'true');
        assert.strictEqual(strings['flag.stationStatus.show'], 'false');
    });
});

test('flags: the screensaver designer is served to both apps, off until turned on', async () => {
    const { FeatureFlagService: F } = await flagModule();
    F.adoptLive({});
    for (const p of ['android', 'ios']) {
        assert.strictEqual(F.homeConfigKeys(p, {})['flag.dream.designer'], 'false', p);
        assert.strictEqual(F.homeConfigKeys(p, { FLAG_DREAM_DESIGNER: 'true' })['flag.dream.designer'], 'true', p);
    }
    assert.strictEqual(F.homeConfigKeys('web', { FLAG_DREAM_DESIGNER: 'true' })['flag.dream.designer'], 'false');
    assert.strictEqual(F.isOn('dream.designer', 'server', { FLAG_DREAM_DESIGNER: 'true' }), false);
});

test('flags: an edit is refused whole, naming every problem', () => withFlags([{ key: 'x.srv', about: 'a', targets: ['server'] }], F => {
    const errs = F.editErrors({ by: 't', reason: ' ', set: {
        nope: true, 'x.srv': { ios: true }, 'x.nope': 'true', 'stationStatus.show': { android: 'x' },
    } as any });
    for (const part of ['nope', 'no target ios', 'x.nope', 'show.android', 'reason']) assert.ok(errs.some((e: string) => e.includes(part)), part);
    for (const set of [undefined, null, {}, [], 'x']) assert.ok(F.editErrors({ set, by: 't', reason: 'r' } as any).length);
    for (const reason of [undefined, 5, '']) assert.ok(F.editErrors({ set: { 'x.srv': true }, by: 't', reason } as any).length);
}));

test('flags: an edit changes only the targets it names, and null removes', async () => {
    await withFlags([{ key: 'x.a', about: 'a', targets: ['android', 'ios'] }], F => {
        assert.deepStrictEqual(F.merged({}, { 'x.a': true }), { 'x.a': { android: true, ios: true } });
        assert.deepStrictEqual(F.merged({ 'x.a': { android: true, ios: true } }, { 'x.a': { ios: false } }), { 'x.a': { android: true, ios: false } });
        assert.deepStrictEqual(F.merged({ 'x.a': { android: true } }, { 'x.a': { android: null } }), {});
        assert.deepStrictEqual(F.merged({ 'x.a': { android: true }, y: { server: true } }, { 'x.a': null }), { y: { server: true } });
    });
});

// ── Station status ──────────────────────────────────────────────────────────

/** A real, empty database and a fresh service for [fn]. */
const withStatus = async (fn: (S: any, x: any) => Promise<void>) => {
    const { StationStatusService: S } = await import('../services/stationStatusService');
    const sqlite3 = (await import('sqlite3')).default;
    const real = (LocalDbService as any).db;
    (LocalDbService as any).db = new sqlite3.Database(':memory:');
    await (LocalDbService as any).createTables();
    S.resetForTest();
    const x: any = { now: Date.parse('2026-11-25T12:00:00Z') };
    x.said = (kind: string, id = '940GZZLUASL', mode = 'tube') => ({ id, name: id, mode, kind, text: 'TfL said so' });
    x.notice = (kind: string, id = '940GZZLUASL', over: any = {}) => ({ id, kind, title: 'Station closed', from: x.now - 1000, to: x.now + 9e6, expiresAt: x.now + 8e6, at: x.now, ...over });
    x.post = (over: any = {}) => ({ group: 'rail', at: x.now, known: true, notices: [x.notice('closed')], statuses: [x.said('closed')], ...over });
    x.log = async () => (await LocalDbService.all<any>('SELECT event, kind FROM station_status_log ORDER BY id')).map(r => `${r.event} ${r.kind}`);
    x.kinds = async (ids: string[], now = x.now) => { const r = await S.notices(ids, now); return `${Object.keys(r.known).join()} ${r.notices.map((n: any) => n.kind).join()}`; };
    try { await fn(S, x); } finally { (LocalDbService as any).db = real; S.resetForTest(); }
};

test('station status: serves what the Syncer said, as it came, and only for what it is asked', () => withStatus(async (S, x) => {
    await S.ingest(x.post(), x.now);
    const r = await S.notices(['940GZZLUASL', '940GZZLUOXC', '490000091F'], x.now);
    assert.deepStrictEqual(r.notices, [x.notice('closed')]);
    assert.deepStrictEqual(r.known, { '940GZZLUASL': x.now, '940GZZLUOXC': x.now }, 'nothing heard of buses');
    assert.deepStrictEqual((await S.notices(['940GZZLUOXC'], x.now)).notices, []);
    assert.deepStrictEqual(await S.notices([], x.now), { known: {}, notices: [] });
}));

test('station status I12-13: a change is streamed to the stop\'s watchers (the iPhone\'s live path), and only a change', () => withStatus(async (S, x) => {
    const watcher = fakeSocket();
    const elsewhere = fakeSocket();
    StationStreamHub.register(watcher, 'uid-1');
    StationStreamHub.register(elsewhere, 'uid-2');
    StationStreamHub.subscribe(watcher, ['940GZZLUASL']);
    StationStreamHub.subscribe(elsewhere, ['940GZZLUOXC']);
    try {
        const frames = () => watcher.sent.map(f => JSON.parse(f)).filter(f => f.type === 'station_status');

        await S.ingest(x.post(), x.now);
        assert.strictEqual(frames().length, 1, 'closed: one frame');
        const f = frames()[0];
        assert.strictEqual(f.station, '940GZZLUASL');
        assert.deepStrictEqual(f.payload, { known: { '940GZZLUASL': x.now }, notices: [x.notice('closed')] },
            'the REST answer\'s shape, which StationNoticeStore.adopt reads');
        const other = elsewhere.sent.map(f => JSON.parse(f)).filter(f => f.type === 'station_status');
        assert.deepStrictEqual(other.map(f => f.payload), [{ known: { '940GZZLUOXC': x.now }, notices: [] }],
            'first answer for an open stop: "open", which clears anything stale the phone holds');

        await S.ingest(x.post({ at: x.now + 60_000 }), x.now + 60_000);
        assert.strictEqual(frames().length, 1, 'the same answer again is not streamed');
        assert.strictEqual(elsewhere.sent.filter(f => f.includes('station_status')).length, 1, 'nor to the open stop');

        await S.ingest(x.post({ at: x.now + 120_000, notices: [], statuses: [] }), x.now + 120_000);
        assert.strictEqual(frames().length, 2, 'the closure ending is streamed');
        assert.deepStrictEqual(frames()[1].payload, { known: { '940GZZLUASL': x.now + 120_000 }, notices: [] }, 'known with no notice: open again');

        await S.ingest(x.post({ group: 'bus', at: x.now + 130_000, notices: [], statuses: [] }), x.now + 130_000);
        assert.strictEqual(frames().length, 2, 'a bus post never streams to a rail stop');

        await S.ingest(x.post({ at: x.now + 200_000, known: false, notices: [], statuses: [] }), x.now + 200_000);
        assert.strictEqual(frames().length, 2, 'an answer the Syncer is not sure of is never streamed');

        // The Syncer restamps `at` / `expiresAt` on every poll (PR #198 review).
        const restamped = (t: number) => x.post({ at: t, notices: [x.notice('closed', '940GZZLUASL', { at: t, expiresAt: t + 8e6 })] });
        const t0 = x.now + 300_000;
        await S.ingest(restamped(t0), t0);
        assert.strictEqual(frames().length, 3, 'closed again: streamed');
        await S.ingest(restamped(t0 + 90_000), t0 + 90_000);
        assert.strictEqual(frames().length, 3, 'a restamped but unchanged notice is not streamed');
        await S.ingest(restamped(t0 + 61 * 60_000), t0 + 61 * 60_000);
        assert.strictEqual(frames().length, 4, 'but it is again after an hour, so an open board\'s copy never expires');
    } finally {
        StationStreamHub.unregister(watcher);
        StationStreamHub.unregister(elsewhere);
    }
}));

test('station status: not known is not open', () => withStatus(async (S, x) => {
    assert.strictEqual(await x.kinds(['940GZZLUASL']), ' ', 'nothing heard yet');
    await S.ingest(x.post({ known: false, notices: [], statuses: [] }), x.now);
    assert.strictEqual(await x.kinds(['940GZZLUASL']), ' ', 'the Syncer is not sure yet');
    await S.ingest(x.post({ at: x.now + 1 }), x.now + 1);
    assert.strictEqual(await x.kinds(['940GZZLUASL']), '940GZZLUASL closed');
    assert.strictEqual(await x.kinds(['940GZZLUASL'], x.now + 11 * 60_000), ' ', 'the Syncer has gone quiet');
}));

test('station status: answers, and takes a post, before the database is open', () => withStatus(async (S, x) => {
    const db = (LocalDbService as any).db; (LocalDbService as any).db = null;
    try {
        assert.strictEqual(await x.kinds(['940GZZLUASL']), ' ');
        assert.strictEqual(await S.ingest(x.post(), x.now), true);
        assert.strictEqual(await x.kinds(['940GZZLUASL']), '940GZZLUASL closed');
        await S.describe(x.now); await assert.rejects(S.report(7, x.now), /starting/);
    } finally { (LocalDbService as any).db = db; }
}));

test('station status: each stop is as old as what is known of it, so neither a late push nor quiet buses matter', () => withStatus(async (S, x) => {
    await S.ingest(x.post(), x.now);
    await S.ingest(x.post({ group: 'bus', at: x.now - 240_000, notices: [], statuses: [] }), x.now);
    assert.deepStrictEqual((await S.notices(['940GZZLUASL', '490000091F'], x.now + 30_000)).known, { '940GZZLUASL': x.now, '490000091F': x.now - 240_000 });
    await S.ingest(x.post({ at: x.now + 23 * 60_000 }), x.now + 23 * 60_000);
    assert.deepStrictEqual((await S.notices(['940GZZLUASL', '490000091F'], x.now + 23 * 60_000)).known, { '940GZZLUASL': x.now + 23 * 60_000 }, 'buses have gone quiet');
}));

test('station status: a bus stop outside London is a bus stop', () => withStatus(async (S, x) => {
    await S.ingest(x.post({ group: 'bus', notices: [x.notice('closed', '210021000010')], statuses: [] }), x.now);
    assert.strictEqual(await x.kinds(['210021000010', '910GCAMHTH', '940GZZCRADD']), '210021000010 closed');
}));

test('station status: an old or repeated post changes nothing, nonsense is refused', () => withStatus(async (S, x) => {
    assert.strictEqual(await S.ingest(x.post(), x.now), true);
    for (const at of [x.now, x.now - 1]) assert.strictEqual(await S.ingest(x.post({ at, notices: [], statuses: [] }), x.now), false);
    assert.strictEqual(await S.ingest(x.post({ at: x.now + 1e9, notices: [] }), x.now), false, 'from the future is from now');
    for (const bad of [null, 'x', [], {}, x.post({ group: 'constructor' }), x.post({ at: 'x' }), x.post({ at: NaN }), x.post({ known: 'yes' }), x.post({ notices: {} }), x.post({ statuses: null })]) {
        await assert.rejects(S.ingest(bad, x.now + 5), /not a station status post/, JSON.stringify(bad));
    }
    assert.strictEqual(await x.kinds(['940GZZLUASL']), '940GZZLUASL closed');
    assert.strictEqual(await S.ingest(x.post({ at: x.now + 5, notices: [null, 5, {}, { id: 'a' }, x.notice('closed')] }), x.now + 5), true, 'junk among good ones is skipped');
    assert.strictEqual(await x.kinds(['940GZZLUASL'], x.now + 5), '940GZZLUASL closed');
}));

test('station status: what has ended or expired is not served', () => withStatus(async (S, x) => {
    await S.ingest(x.post({ notices: [x.notice('closed', '940Ga', { to: x.now + 1000 }), x.notice('closed', '940Gb', { expiresAt: x.now + 1000 }), x.notice('closed', '940Gc')] }), x.now);
    assert.strictEqual(await x.kinds(['940Ga', '940Gb', '940Gc'], x.now + 2000), '940Ga,940Gb,940Gc closed');
}));

test('station status: workers share one answer, and a restart keeps it', () => withStatus(async (S, x) => {
    await S.ingest(x.post(), x.now);
    S.resetForTest(); // another worker, or this one again
    assert.strictEqual(await x.kinds(['940GZZLUASL'], x.now + 1000), '940GZZLUASL closed');
    assert.strictEqual(await S.ingest(x.post({ notices: [] }), x.now), false, 'the same post to another worker');
    await LocalDbService.run(`UPDATE station_status_state SET data = '{', at = at + 1`, []);
    S.resetForTest();
    assert.strictEqual(await x.kinds(['940GZZLUASL']), ' ', 'an unreadable one is none');
}));

test('station status: the closed now, and no others', () => withStatus(async (S, x) => {
    await S.ingest(x.post({ group: 'bus', notices: [x.notice('closed', '490A'), x.notice('exit_only', '490B'), x.notice('closing', '490C', { from: x.now + 60_000 }), x.notice('part_closed', '490D')], statuses: [] }), x.now);
    assert.deepStrictEqual([...await S.closedIds(x.now)], ['490A']);
    assert.deepStrictEqual([...await S.closedIds(x.now + 61_000)], ['490A', '490C']);
    assert.deepStrictEqual([...await S.closedIds(x.now + 26 * 60_000)], [], 'stale');
}));

test('station status: "Closed now" in a search, for Android with the flag, when every stop of it is', () => withStatus(async (S, x) => {
    const { FeatureFlagService: F } = await flagModule();
    const real = { q: DataCacheService.searchStationsByQuery, by: DataCacheService.getStationById, group: DataCacheService.stationsInGroup, now: Date.now };
    const stop = (id: string) => ({ naptanId: id, commonName: 'High Road', stationNaptan: 'HUB', modes: { bus: {} } }) as any;
    let passes = 0;
    (DataCacheService as any).searchStationsByQuery = () => [stop('490A')];
    (DataCacheService as any).getStationById = (id: string) => stop(id);
    (DataCacheService as any).stationsInGroup = () => { passes++; return [stop('490A'), stop('490B')]; };
    (Date as any).now = () => x.now;
    const label = async (client?: string) => {
        let body: any;
        await StationController.searchStations({ query: { searchKey: 'high', mode: 'bus' }, headers: { 'x-stationly-client': client } } as any, { set: () => {}, json: (b: any) => { body = b; }, status: () => ({ json: (b: any) => { body = b; } }) } as any);
        return body[0].secondaryLabel;
    };
    const post = (...ids: string[]) => S.ingest(x.post({ group: 'bus', at: ++x.now, notices: ids.map(id => x.notice('closed', id)), statuses: [] }), x.now);
    try {
        F.adoptLive({});
        await post('490A', '490B');
        assert.strictEqual(await label('android;2.0;8'), undefined, 'flag off'); assert.strictEqual(passes, 0, 'and it costs nothing');
        F.adoptLive({ 'stationStatus.show': { android: true } });
        assert.strictEqual(await label('android;2.0;8'), 'Closed now');
        passes = 0;
        for (const c of ['ios;1.1;1', undefined]) assert.strictEqual(await label(c), undefined, String(c));
        assert.strictEqual(passes, 0, 'nor for others');
        await post('490A'); assert.strictEqual(await label('android;2.0;8'), undefined, 'the other pole is open');
        passes = 0; await post(); assert.strictEqual(await label('android;2.0;8'), undefined); assert.strictEqual(passes, 0);
    } finally {
        F.adoptLive({}); (Date as any).now = real.now;
        Object.assign(DataCacheService, { searchStationsByQuery: real.q, getStationById: real.by, stationsInGroup: real.group });
    }
}));

test('station status: what TfL is held to have said is logged once', () => withStatus(async (S, x) => {
    await S.ingest(x.post(), x.now);
    await S.ingest(x.post({ at: x.now + 1 }), x.now + 1);
    await S.ingest(x.post({ at: x.now + 2, notices: [], statuses: [x.said('unclear')] }), x.now + 2);
    await S.ingest(x.post({ at: x.now + 3, notices: [], statuses: [] }), x.now + 3);
    assert.deepStrictEqual(await x.log(), ['started closed', 'changed unclear', 'cleared unclear']);
    const r: any = await S.report(7, x.now + 4);
    assert.deepStrictEqual(r.states.map((q: any) => `${q.kind} ${q.stations}`), ['closed 1', 'unclear 1']);
}));

test('station status: the ingest endpoint is guarded and refuses nonsense', () => withStatus(async (S, x) => {
    const express = (await import('express')).default;
    const internal = (await import('../routes/internalRoutes')).default;
    const before = process.env.LIVESTREAM_INGEST_SECRET; process.env.LIVESTREAM_INGEST_SECRET = 's3cret';
    const app = express(); app.use(express.json({ limit: '5mb' })); app.use(internal);
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const call = async (body: any, secret = 's3cret') => {
        const r = await fetch(`http://127.0.0.1:${(server.address() as any).port}/station-statuses`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Internal-Secret': secret }, body: JSON.stringify(body) });
        return [r.status, await r.json()] as [number, any];
    };
    try {
        x.now = Date.now();
        assert.strictEqual((await call(x.post(), 'wrong'))[0], 403);
        for (const bad of [{}, [], x.post({ group: 'trams' })]) assert.strictEqual((await call(bad))[0], 400);
        assert.deepStrictEqual((await call(x.post()))[1], { taken: true });
        assert.deepStrictEqual((await call(x.post()))[1], { taken: false });
        assert.strictEqual(await x.kinds(['940GZZLUASL']), '940GZZLUASL closed');
    } finally { server.close(); if (before === undefined) delete process.env.LIVESTREAM_INGEST_SECRET; else process.env.LIVESTREAM_INGEST_SECRET = before; }
}));

test('flags: the admin API needs the key, refuses bad edits, stores good ones with their history', async () => {
    const { FEATURE_FLAGS } = await flagModule(); FEATURE_FLAGS.push({ key: 'x.srv', about: 'a', targets: ['server'] });
    const express = (await import('express')).default;
    const adminRouter = (await import('../admin/adminRoutes')).default;
    const fb: any = await import('../config/firebase');
    const real = { collection: fb.db.collection, tx: fb.db.runTransaction, send: fb.messaging.send, key: process.env.STATIONLY_ADMIN_KEY };
    const stored: any = {}; const history: any[] = []; let pushes = 0;
    const doc = { collection: () => ({ doc: () => 'history' }) };
    fb.db.collection = () => ({ doc: () => doc });
    fb.db.runTransaction = async (fn: any) => fn({
        get: async () => ({ data: () => stored.doc }),
        set: (ref: any, v: any) => { if (ref === 'history') history.push(v); else stored.doc = v; },
    });
    fb.messaging.send = async () => { pushes++; return 'id'; };
    process.env.STATIONLY_ADMIN_KEY = 'k'.repeat(40);
    const app = express(); app.use(express.json()); app.use(adminRouter);
    const server = app.listen(0); const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const call = async (method: string, path: string, body?: any, key = 'k'.repeat(40)) => {
        const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    try {
        for (const [m, p] of [['GET', '/flags'], ['PUT', '/flags'], ['GET', '/station-status'], ['GET', '/station-status/report']]) {
            assert.ok([401, 403].includes((await call(m, p, m === 'PUT' ? {} : undefined, 'wrong')).status), `${m} ${p}`);
        }
        const bad = await call('PUT', '/flags', { set: { nope: true }, reason: 'r' });
        assert.strictEqual(bad.status, 400); assert.strictEqual(stored.doc, undefined);
        assert.strictEqual((await call('PUT', '/flags', {})).status, 400);
        const ok = await call('PUT', '/flags', { set: { 'x.srv': true }, reason: 'shadow', by: 'me' });
        assert.strictEqual(ok.status, 200); assert.strictEqual(pushes, 0);
        assert.deepStrictEqual(stored.doc.values, { 'x.srv': { server: true } });
        assert.deepStrictEqual([history[0].by, history[0].reason], ['me', 'shadow']);
        await call('PUT', '/flags', { set: { 'x.srv': null }, reason: 'stop', push: true });
        assert.deepStrictEqual(stored.doc.values, {}); assert.strictEqual(pushes, 1);
        const list = await call('GET', '/flags');
        assert.strictEqual(list.body.flags.find((f: any) => f.key === 'x.srv').targets.server.on, false);
        assert.strictEqual((await call('GET', '/station-status')).status, 200);
    } finally {
        FEATURE_FLAGS.pop(); server.close(); fb.db.collection = real.collection; fb.db.runTransaction = real.tx; fb.messaging.send = real.send;
        if (real.key === undefined) delete process.env.STATIONLY_ADMIN_KEY; else process.env.STATIONLY_ADMIN_KEY = real.key;
    }
});

// ─── admin insights ──────────────────────────────────────────────────────────

const insightUser = (uid: string, sessions: any[], extra: any = {}): any => ({
    uid, email: '', displayName: '', photoURL: '', signInProvider: '', createdAt: Date.UTC(2026, 10, 2),
    updatedAt: 0, lastLoggedInTime: 0, loggedIn: true, emailVerified: true, stationCount: 0,
    sessions, stations: [], support: { count: 0, totalMinor: 0, lastAtMs: 0 }, ...extra,
});

test('platform overview: accounts on Android and iOS count as both, and windows use lastSeen', () => {
    const now = Date.UTC(2026, 10, 26, 12);
    const H = 3600_000;
    const users = [
        insightUser('a', [{ deviceId: '1', platform: 'android', appVersion: '2.0.0', lastSeen: now - 2 * H }]),
        insightUser('i', [{ deviceId: '2', platform: 'ios', appVersion: '1.1', lastSeen: new Date(now - 3 * 24 * H).toISOString() }]),
        insightUser('b', [
            { deviceId: '3', platform: 'android', appVersion: '1.9', lastSeen: now - 40 * 24 * H },
            { deviceId: '4', platform: 'ios', appVersion: '1.1', lastSeen: now - H },
        ], { support: { count: 2, totalMinor: 500, lastAtMs: now - 24 * H } }),
        insightUser('n', []),
    ];
    const o = buildPlatformOverview(users, now);
    assert.deepStrictEqual(o.segments, { androidOnly: 1, iosOnly: 1, both: 1, webOnly: 0, noDevice: 1 });
    assert.deepStrictEqual(o.active.d1, { any: 2, android: 1, ios: 1, web: 0, both: 0 });
    assert.deepStrictEqual(o.active.d7, { any: 3, android: 1, ios: 2, web: 0, both: 0 });
    assert.strictEqual(o.versions.ios[0].version, '1.1');
    assert.strictEqual(o.versions.ios[0].active30, 2);
    assert.deepStrictEqual(o.versions.android.find(v => v.version === '1.9'), { version: '1.9', active30: 0, all: 1 });
    assert.deepStrictEqual(o.supporters, { ever: 1, active: 1 });
});

test('platform overview: rail-ready counts devices seen in 30 days on at least the rail version floor', () => {
    const now = Date.UTC(2026, 11, 26, 12);
    const H = 3600_000;
    const users = [
        insightUser('a', [{ deviceId: '1', platform: 'android', appVersion: '2.0.1', lastSeen: now - H }]),
        insightUser('b', [{ deviceId: '2', platform: 'android', appVersion: '2.0.0', lastSeen: now - H }]),
        insightUser('c', [{ deviceId: '3', platform: 'android', appVersion: '2.1 (60)', lastSeen: now - 40 * 24 * H }]),
        insightUser('d', [{ deviceId: '4', platform: 'ios', appVersion: '1.2', lastSeen: now - H }]),
        insightUser('e', [{ deviceId: '5', platform: 'ios', appVersion: '', lastSeen: now - H }]),
    ];
    const o = buildPlatformOverview(users, now, 0, 31 * 24 * H, { android: '2.0.1', ios: '1.2' });
    assert.deepStrictEqual(o.railReady.android, { minVersion: '2.0.1', active30: 2, ready: 1 }, 'the 40-day-old 2.1 is not active');
    assert.deepStrictEqual(o.railReady.ios, { minVersion: '1.2', active30: 2, ready: 1 }, 'no version is never ready');
});

test('usage: both-platform accounts, daily actives, funnels and breakdowns from activity docs', () => {
    const t = Date.UTC(2026, 10, 25, 9);
    const docs: any[] = [
        { uid: 'u1', date: '2026-11-25', platform: 'android', appVersion: '2.0', events: [
            { name: 'app.opened', t }, { name: 'support.asked', t, props: { trigger: 'on_open' } },
            { name: 'support.sheet_opened', t, props: { from: 'banner' } },
            { name: 'support.purchase', t, props: { result: 'cancelled' } },
        ] },
        { uid: 'u1', date: '2026-11-26', platform: 'ios', appVersion: '1.1', events: [{ name: 'app.opened', t }] },
        { uid: 'u2', date: '2026-11-26', platform: 'android', appVersion: '2.0', events: [
            { name: 'support.asked', t, props: { trigger: 'board_added' } },
            { name: 'support.purchase', t, props: { result: 'purchased' } },
        ] },
        { uid: 'u3', date: '2026-11-10', platform: 'android', events: [{ name: 'app.opened', t }] }, // out of range
    ];
    const r = aggregateUsage(docs, 2, '2026-11-25', '2026-11-26', t);
    assert.deepStrictEqual(r.activeUsers, { any: 2, android: 2, ios: 1, web: 0, both: 1 });
    assert.deepStrictEqual(r.daily.map(d => [d.date, d.android, d.ios, d.opens]), [['2026-11-25', 1, 0, 1], ['2026-11-26', 1, 1, 1]]);
    const support = r.funnels.find(f => f.key === 'support')!;
    assert.deepStrictEqual(support.steps.map(s => s.users.all), [2, 1, 0, 1, 0]);
    assert.deepStrictEqual(r.events.find(e => e.name === 'support.asked')!.breakdown, { on_open: 1, board_added: 1 });
    assert.strictEqual(r.versions.android[0].users, 2);
});

test('support months: GBP only, split by route, empty months kept', () => {
    const rows = [
        { month: '2026-11', amountMinor: 300, currency: 'GBP', source: 'google' },
        { month: '2026-11', amountMinor: 500, currency: 'gbp', source: 'stripe' },
        { month: '2026-11', amountMinor: 999, currency: 'USD', source: 'apple' },
        { month: '2026-09', amountMinor: 100, currency: 'GBP', source: 'google' },
    ];
    const m = summariseSupportTxns(rows, ['2026-10', '2026-11']);
    assert.deepStrictEqual(m[0], { month: '2026-10', raisedMinor: 0, count: 0, bySource: {}, byPlatform: {} });
    assert.deepStrictEqual(m[1].byPlatform.android, { minor: 300, count: 1 });
    assert.deepStrictEqual(m[1].byPlatform.app, { minor: 500, count: 1 });
    assert.strictEqual(m[1].raisedMinor, 800);
    assert.deepStrictEqual(m[1].bySource.google, { minor: 300, count: 1 });
});

test('admin: old Apple amounts stored 1000x too big are shown corrected, nothing else changes', async () => {
    const { correctedAmount } = await import('../admin/adminDataService');
    assert.strictEqual(correctedAmount('apple_1', 1_200_000), 1200);
    assert.strictEqual(correctedAmount('apple_1', 2_499_000), 2499);
    assert.strictEqual(correctedAmount('apple_1', 1200), 1200);
    assert.strictEqual(correctedAmount('google_1', 1_200_000), 1_200_000);
});

test('support platform: stores say it, website says it, an app Stripe payment is read off the account', () => {
    assert.strictEqual(paymentPlatform('google'), 'android');
    assert.strictEqual(paymentPlatform('apple', ['android']), 'ios');
    assert.strictEqual(paymentPlatform('web'), 'web');
    assert.strictEqual(paymentPlatform('stripe', ['android']), 'android');
    assert.strictEqual(paymentPlatform('stripe', ['ios']), 'ios');
    assert.strictEqual(paymentPlatform('stripe', ['android', 'ios']), 'app');
    assert.strictEqual(paymentPlatform('stripe', undefined), 'app');
    const m = summariseSupportTxns([{ month: '2026-11', amountMinor: 400, currency: 'GBP', source: 'stripe', txnId: 'cs_1' }], ['2026-11'],
        (t) => (t === 'cs_1' ? ['ios'] : undefined));
    assert.deepStrictEqual(m[0].byPlatform, { ios: { minor: 400, count: 1 } });
});

test('user activity: from the local copy, newest first, platform from the row', async () => {
    const real = AdminInsightsService.mirrorReader;
    let asked: any[] = [];
    AdminInsightsService.mirrorReader = async (from, to, uid) => {
        asked = [from, to, uid];
        return [
            { uid: 'x', date: '2026-11-26', deviceId: 'd', platform: 'ios', appVersion: '1.1', name: 'a', t: 1, props: '{}' },
            { uid: 'x', date: '2026-11-26', deviceId: 'd', platform: 'ios', appVersion: '1.1', name: 'b', t: 3, props: '{"k":"v"}' },
            { uid: 'x', date: '2026-11-26', deviceId: 'd', platform: 'ios', appVersion: '1.1', name: 'c', t: 2, props: 'not json' },
        ];
    };
    try {
        const r = await AdminInsightsService.userActivity('x', 7, Date.UTC(2026, 10, 26, 12));
        assert.deepStrictEqual(asked, ['2026-11-20', '2026-11-27', 'x']);
        assert.deepStrictEqual(r.events.map(e => e.name), ['b', 'c', 'a']);
        assert.deepStrictEqual(r.events[0].props, { k: 'v' });
        assert.strictEqual(r.events[0].platform, 'ios');
    } finally { AdminInsightsService.mirrorReader = real; }
});

test('admin mirror: change marks survive a sync that started before them, and activity is copied once', async () => {
    if (!LocalDbService.isOpen()) await LocalDbService.initialize();
    const { AdminMirror } = await import('../admin/adminMirror');
    const { MARK_GRACE_MS } = await import('../admin/adminMirror');
    AdminMirror.markDirty('mirror-test-a', 'mirror-test-b', '', null);
    await new Promise(r => setTimeout(r, 50));
    // Not due yet: a write that marked them may still be in flight.
    assert.deepStrictEqual((await AdminMirror.dirtyUids(Date.now())).filter(u => u.startsWith('mirror-test-')), []);
    const upTo = Date.now() + MARK_GRACE_MS;
    const uids = (await AdminMirror.dirtyUids(upTo)).filter(u => u.startsWith('mirror-test-'));
    assert.deepStrictEqual(uids.sort(), ['mirror-test-a', 'mirror-test-b']);
    await new Promise(r => setTimeout(r, 5));
    AdminMirror.markDirty('mirror-test-a'); // changed again during the sync
    await new Promise(r => setTimeout(r, 50));
    await AdminMirror.clearDirty(uids, upTo);
    const later = Date.now() + 2 * MARK_GRACE_MS;
    const left = (await AdminMirror.dirtyUids(later)).filter(u => u.startsWith('mirror-test-'));
    assert.deepStrictEqual(left, ['mirror-test-a']);
    await AdminMirror.clearDirty(left, later);

    const ev = { id: 'e1', name: 'app.opened', t: Date.UTC(2026, 10, 26, 9), props: { cold: 'true' } };
    await AdminMirror.recordActivity({ uid: 'mirror-test-a', deviceId: 'd1', platform: 'android', appVersion: '2.0', events: [ev] });
    await AdminMirror.recordActivity({ uid: 'mirror-test-a', deviceId: 'd1', platform: 'android', appVersion: '2.0', events: [ev] });
    const rows = await AdminMirror.activityRows('2026-11-26', '2026-11-26', 'mirror-test-a');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].platform, 'android');
    AdminMirror.forgetUser('mirror-test-a');
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual((await AdminMirror.activityRows('2026-11-26', '2026-11-26', 'mirror-test-a')).length, 0);
});


// ── Direction names (DirectionSignService) ─────────────────────────────────
//
// The table rows below are TfL's own platform names, surveyed 2026-12-04
// (Line/{id}/Arrivals, every line). If one of these fails, a passenger is
// being told the wrong way: check TfL before changing the expectation.

test('signs: the compass word is read from a TfL platform name', () => {
    assert.strictEqual(compassFromPlatformName('Westbound - Platform 1'), 'Westbound');
    assert.strictEqual(compassFromPlatformName('Northbound - Platform 7'), 'Northbound');
    assert.strictEqual(compassFromPlatformName('Platform 2 (eastbound)'), 'Eastbound');
    assert.strictEqual(compassFromPlatformName('Inner Rail - Platform 1'), null);
    assert.strictEqual(compassFromPlatformName('Platform 3'), null);
    assert.strictEqual(compassFromPlatformName(undefined), null);
});

test('signs: fallback table matches TfL platform signage per line', () => {
    const want: Array<[string, string, string]> = [
        ['hammersmith-city', 'Westbound', 'Eastbound'], // was flipped (King's Cross)
        ['central', 'Westbound', 'Eastbound'],          // was flipped
        ['waterloo-city', 'Westbound', 'Eastbound'],    // was flipped: inbound runs Bank → Waterloo
        ['piccadilly', 'Westbound', 'Eastbound'],       // was Southbound/Northbound
        ['jubilee', 'Northbound', 'Southbound'],        // majority; Westbound/Eastbound stations are learned
        ['metropolitan', 'Northbound', 'Southbound'],   // majority; King's Cross–Aldgate are learned
        ['district', 'Westbound', 'Eastbound'],
        ['victoria', 'Southbound', 'Northbound'],
        ['northern', 'Southbound', 'Northbound'],
        ['bakerloo', 'Southbound', 'Northbound'],
        ['elizabeth', 'Eastbound', 'Westbound'],
        ['tram', 'Eastbound', 'Westbound'],
        ['circle', 'Westbound', 'Eastbound'],           // was Clockwise/Anticlockwise: no platform says that
        ['liberty', 'Westbound', 'Eastbound'],          // was Northbound/Southbound: Romford-Upminster runs east-west
        ['dlr', 'Northbound', 'Southbound'],            // majority; the Beckton/Woolwich branches are in the seed
        ['mildmay', 'Eastbound', 'Westbound'],
        ['windrush', 'Northbound', 'Southbound'],
        ['suffragette', 'Westbound', 'Eastbound'],
        ['lioness', 'Southbound', 'Northbound'],
        ['weaver', 'Southbound', 'Northbound'],
    ];
    for (const [line, inbound, outbound] of want) {
        assert.strictEqual(fallbackCompass(line, 'inbound'), inbound, `${line} inbound`);
        assert.strictEqual(fallbackCompass(line, 'outbound'), outbound, `${line} outbound`);
    }
});

test('signs: a near-unanimous word per station wins; odd trains and contradictions are dropped', () => {
    const a = (lineId: string, naptanId: string, direction: string, platformName: string) => ({ lineId, naptanId, direction, platformName });
    const learned = learnSigns([
        // King's Cross, H&C: the real signs, 9 of 10 (one odd train is tolerated)
        ...Array.from({ length: 9 }, () => a('hammersmith-city', '940GZZLUKSX', 'inbound', 'Westbound - Platform 1')),
        a('hammersmith-city', '940GZZLUKSX', 'inbound', 'Eastbound - Platform 2'), // odd one out
        a('hammersmith-city', '940GZZLUKSX', 'outbound', 'Eastbound - Platform 2'),
        a('hammersmith-city', '940GZZLUKSX', 'outbound', 'Eastbound - Platform 2'),
        a('hammersmith-city', '940GZZLUKSX', '', 'Westbound - Platform 1'),          // no direction: ignored
        // seen once: not a sign yet
        a('jubilee', '940GZZLUCYF', 'inbound', 'Westbound - Platform 1'),
        // both directions the same word: contradictory, dropped
        a('circle', '940GZZLUERC', 'inbound', 'Eastbound - Platform 1'),
        a('circle', '940GZZLUERC', 'inbound', 'Eastbound - Platform 1'),
        a('circle', '940GZZLUERC', 'outbound', 'Eastbound - Platform 2'),
        a('circle', '940GZZLUERC', 'outbound', 'Eastbound - Platform 2'),
    ]);
    assert.deepStrictEqual(learned, { 'hammersmith-city': { '940GZZLUKSX': { inbound: 'Westbound', outbound: 'Eastbound' } } });
});

test('signs: a survey adds and corrects, and keeps what it did not see', () => {
    const known = { jubilee: { A: { inbound: 'Northbound', outbound: 'Southbound' } }, central: { B: { inbound: 'Eastbound' } } } as any;
    const same = mergeSigns(known, { jubilee: { A: { inbound: 'Northbound' } } } as any);
    assert.strictEqual(same.changed, false);
    const fixed = mergeSigns(known, { central: { B: { inbound: 'Westbound', outbound: 'Eastbound' } } } as any);
    assert.strictEqual(fixed.changed, true);
    assert.deepStrictEqual(fixed.signs.central.B, { inbound: 'Westbound', outbound: 'Eastbound' });
    assert.deepStrictEqual(fixed.signs.jubilee.A, { inbound: 'Northbound', outbound: 'Southbound' });
    assert.deepStrictEqual(known.central.B, { inbound: 'Eastbound' }, 'input not mutated');
    // A new word for one direction that equals the other's stored word drops the stale one.
    const flip = mergeSigns({ x: { S: { inbound: 'Eastbound', outbound: 'Westbound' } } } as any, { x: { S: { outbound: 'Eastbound' } } } as any);
    assert.deepStrictEqual(flip.signs.x.S, { outbound: 'Eastbound' });
});

test('signs: a learned station sign beats the line table; buses stay "Towards"', () => {
    DirectionSignService.adopt({ signs: { jubilee: { '940GZZLUCYF': { inbound: 'Westbound', outbound: 'Eastbound' } } }, changedAtMs: 5 });
    try {
        assert.strictEqual(compassDirection('jubilee', 'inbound', 'tube', ['940GZZLUCYF']), 'Westbound'); // Canary Wharf
        assert.strictEqual(compassDirection('jubilee', 'inbound', 'tube', ['940GZZLUBST']), 'Northbound'); // Baker Street: seed
        assert.strictEqual(compassDirection('jubilee', 'outbound', 'tube'), 'Southbound');
        assert.strictEqual(compassDirection('73', 'inbound', 'bus', ['490000001']), 'Towards');
        assert.strictEqual(DirectionSignService.labelsChangedAtMs(), 5);
        // Only one side's sign known (King's Cross, Metropolitan): the other is its opposite.
        DirectionSignService.adopt({ signs: { metropolitan: { '940GZZLUKSX': { outbound: 'Eastbound' } } } });
        assert.strictEqual(compassDirection('metropolitan', 'inbound', 'tube', ['940GZZLUKSX']), 'Westbound');
        assert.strictEqual(compassDirection('metropolitan', 'outbound', 'tube', ['940GZZLUKSX']), 'Eastbound');
        assert.strictEqual(compassDirection('metropolitan', 'inbound', 'tube', ['940GZZLUWYP']), 'Northbound');
    } finally {
        DirectionSignService.adopt(undefined);
    }
});

test('signs: the built-in seed answers before any survey, and a stored sign beats it', () => {
    DirectionSignService.adopt(undefined);
    // From TfL's own platform names (seed, 2026-12-03 evening peak).
    assert.strictEqual(compassDirection('hammersmith-city', 'inbound', 'tube', ['940GZZLUKSX']), 'Westbound');
    assert.strictEqual(compassDirection('metropolitan', 'inbound', 'tube', ['940GZZLUKSX']), 'Westbound');
    assert.strictEqual(compassDirection('circle', 'inbound', 'tube', ['940GZZLUKSX']), 'Westbound');
    assert.strictEqual(compassDirection('jubilee', 'inbound', 'tube', ['940GZZLUCYF']), 'Westbound');
    assert.strictEqual(compassDirection('metropolitan', 'inbound', 'tube', ['940GZZLUWYP']), 'Northbound');
    DirectionSignService.adopt({ signs: { jubilee: { '940GZZLUCYF': { inbound: 'Eastbound', outbound: 'Westbound' } } } });
    try {
        assert.strictEqual(compassDirection('jubilee', 'inbound', 'tube', ['940GZZLUCYF']), 'Eastbound');
    } finally {
        DirectionSignService.adopt(undefined);
    }
});

test('signs: a split vote is not a sign (High Street Kensington, District)', () => {
    const a = (direction: string, platformName: string) => ({ lineId: 'district', naptanId: '940GZZLUHSK', direction, platformName });
    // 2026-12-03: trains reversing in bay platforms 3-4 (signed Westbound) outvoted
    // the through platform 2 (Eastbound). A bare majority learned the wrong word.
    assert.deepStrictEqual(learnSigns([
        a('outbound', 'Westbound - Platform 3'), a('outbound', 'Westbound - Platform 4'), a('outbound', 'Eastbound - Platform 2'),
    ]), {});
    // Unanimous is learned.
    assert.deepStrictEqual(learnSigns([a('outbound', 'Eastbound - Platform 2'), a('outbound', 'Eastbound - Platform 2')]),
        { district: { '940GZZLUHSK': { outbound: 'Eastbound' } } });
    DirectionSignService.adopt(undefined);
    // The seed gives it the Circle's words for the platforms the two lines share.
    assert.strictEqual(compassDirection('district', 'outbound', 'tube', ['940GZZLUHSK']), 'Eastbound');
    assert.strictEqual(compassDirection('circle', 'outbound', 'tube', ['940GZZLUHSK']), 'Eastbound');
    assert.strictEqual(compassDirection('district', 'inbound', 'tube', ['940GZZLUHSK']), 'Westbound');
});

test('signs: the seed names every line, including those whose platforms carry no compass', () => {
    DirectionSignService.adopt(undefined);
    // [line, station, direction, TfL's sign] - from the 2026-12-04 audit. Each was
    // wrong before it (the per-line table, or "Clockwise").
    const want: Array<[string, string, string, string]> = [
        ['dlr', '940GZZDLBEC', 'inbound', 'Westbound'],          // Beckton: leaves towards Gallions Reach
        ['dlr', '940GZZDLLIM', 'inbound', 'Westbound'],          // Limehouse
        ['dlr', '940GZZDLLIM', 'outbound', 'Eastbound'],
        ['circle', '940GZZLUPAC', 'inbound', 'Westbound'],       // Paddington (H&C/Circle)
        ['circle', '940GZZLUNHG', 'outbound', 'Eastbound'],      // Notting Hill Gate
        ['mildmay', '910GSHPDSB', 'inbound', 'Northbound'],     // Shepherd's Bush
        ['mildmay', '910GSHPDSB', 'outbound', 'Southbound'],
        ['windrush', '910GDENMRKH', 'inbound', 'Eastbound'],     // Denmark Hill (Clapham branch)
        ['jubilee', '940GZZLUSTD', 'inbound', 'Westbound'],      // Stratford
        ['liberty', '910GEMRSPKH', 'outbound', 'Eastbound'],     // Emerson Park: one platform, travel direction
        // Ilford: TfL labels every train "outbound" here, so a vote on its labels
        // is a coin toss (19 v 16). The route says inbound = towards Shenfield.
        ['elizabeth', '910GILFORD', 'inbound', 'Eastbound'],
        ['elizabeth', '910GILFORD', 'outbound', 'Westbound'],
        ['dlr', '940GZZDLSTD', 'outbound', 'Southbound'],        // junction: the Woolwich Arsenal platform
        ['dlr', '940GZZDLPOP', 'outbound', 'Eastbound'],         // junction: the Beckton platform
        // Unchanged and right before: still right.
        ['victoria', '940GZZLUKSX', 'inbound', 'Southbound'],
        ['piccadilly', '940GZZLUKSX', 'outbound', 'Eastbound'],
    ];
    for (const [line, stop, dir, sign] of want) {
        assert.strictEqual(compassDirection(line, dir, 'tube', [stop]), sign, `${line} ${stop} ${dir}`);
    }
});

test('signs: only what a survey saw is stored; a stale stored copy cannot mask the seed', async () => {
    DirectionSignService.adopt(undefined);
    // A stored word for ONE station replaces the seed there and nowhere else.
    DirectionSignService.adopt({ signs: { dlr: { '940GZZDLBEC': { inbound: 'Northbound', outbound: 'Southbound' } } } });
    try {
        assert.strictEqual(compassDirection('dlr', 'inbound', 'tube', ['940GZZDLBEC']), 'Northbound');
        assert.strictEqual(compassDirection('dlr', 'inbound', 'tube', ['940GZZDLLIM']), 'Westbound', 'seed elsewhere');
    } finally {
        DirectionSignService.adopt(undefined);
    }
});

test('signs: reverse lookup finds the direction a platform sign belongs to', () => {
    DirectionSignService.adopt(undefined);
    assert.strictEqual(DirectionSignService.directionForSign('hammersmith-city', '940GZZLUKSX', 'Westbound'), 'inbound');
    assert.strictEqual(DirectionSignService.directionForSign('hammersmith-city', '940GZZLUKSX', 'Eastbound'), 'outbound');
    assert.strictEqual(DirectionSignService.directionForSign('hammersmith-city', '940GZZLUKSX', null), null);
    // One-platform stop signed the same both ways: no answer rather than a guess.
    assert.strictEqual(DirectionSignService.directionForSign('tram', '940GZZCRCHR', 'Westbound'), null);
});

test('directions: trains TfL sends without a direction are not filed as outbound blindly', () => {
    DirectionSignService.adopt(undefined);
    const KSX = '940GZZLUKSX';
    const t = (direction: string, platformName: string, lineId = 'hammersmith-city') =>
        ({ lineId, naptanId: KSX, direction, platformName, towards: 'Check Front of Train' });
    // 1. same platform as a train that has a direction
    let infer = directionInference([t('inbound', 'Westbound - Platform 1')], KSX);
    assert.strictEqual(infer(t('', 'Westbound - Platform 1')), 'inbound');
    // 2. same compass word, other platform number
    infer = directionInference([t('inbound', 'Westbound - Platform 1')], KSX);
    assert.strictEqual(infer(t('', 'Westbound - Platform 9')), 'inbound');
    // 3. only the opposite word has directed trains
    infer = directionInference([t('outbound', 'Eastbound - Platform 2')], KSX);
    assert.strictEqual(infer(t('', 'Westbound - Platform 1')), 'inbound');
    // 4. no other trains at all: the station's own signs
    infer = directionInference([], KSX);
    assert.strictEqual(infer(t('', 'Westbound - Platform 1')), 'inbound');
    assert.strictEqual(infer(t('', 'Eastbound - Platform 2')), 'outbound');
    // A platform used both ways teaches nothing; no word and no peers: no answer.
    infer = directionInference([t('inbound', 'Platform 3'), t('outbound', 'Platform 3')], KSX);
    assert.strictEqual(infer(t('', 'Platform 3')), null);
    // Another line's trains never decide this one.
    infer = directionInference([t('outbound', 'Westbound - Platform 1', 'circle')], KSX);
    assert.strictEqual(infer(t('', 'Westbound - Platform 1')), 'inbound', 'H&C seed, not the Circle train');
});

test('directions: a train ending its run mid-line follows its platform (Earl\'s Court)', async () => {
    DirectionSignService.adopt(undefined);
    const ECT = '940GZZLUECT';
    const soon = new Date(Date.now() + 4 * 60_000).toISOString();
    const t = (direction: string, platformName: string, destinationNaptanId: string, towards: string) => ({
        lineId: 'district', lineName: 'District', modeName: 'tube', naptanId: ECT, direction, platformName,
        expectedArrival: soon, towards, destinationNaptanId,
    });
    const lines = await new TubeDlrBusTramMixPredictionSource().buildStationPredictions({
        naptanId: ECT,
        arrivals: Promise.resolve([
            t('inbound', 'Westbound - Platform 4', '940GZZLURMD', 'Richmond'),   // through train, westbound platform
            t('outbound', 'Eastbound - Platform 2', '940GZZLUUPM', 'Upminster'), // through train, eastbound platform
            t('', 'Westbound - Platform 3', ECT, ''),                            // terminates here, westbound platform
        ]),
    } as any);
    const d = lines.district.dirs;
    assert.strictEqual(d.inbound.preds.length, 2, 'terminating train on the westbound board');
    assert.ok(d.inbound.preds.some((p: any) => p.displayName === 'Check Front of Train'));
    assert.strictEqual(d.outbound.preds.length, 1);
    // A terminating train never teaches its platform's direction: it carries the one it arrived in.
    const infer = directionInference([t('outbound', 'Westbound - Platform 3', ECT, '')], ECT);
    assert.strictEqual(infer(t('', 'Westbound - Platform 3', '940GZZLURMD', 'Check Front of Train')), 'inbound', 'from the seed, not the terminating train');
});

test('directions: a direction-less westbound train lands on the westbound board', async () => {
    DirectionSignService.adopt(undefined);
    const KSX = '940GZZLUKSX';
    const soon = new Date(Date.now() + 3 * 60_000).toISOString();
    const lines = await new TubeDlrBusTramMixPredictionSource().buildStationPredictions({
        naptanId: KSX,
        arrivals: Promise.resolve([
            { lineId: 'hammersmith-city', lineName: 'Hammersmith & City', modeName: 'tube', naptanId: KSX, direction: 'outbound',
              platformName: 'Eastbound - Platform 2', expectedArrival: soon, towards: 'Barking', destinationNaptanId: '940GZZLUBKG' },
            { lineId: 'hammersmith-city', lineName: 'Hammersmith & City', modeName: 'tube', naptanId: KSX, direction: '',
              platformName: 'Westbound - Platform 1', expectedArrival: soon, towards: 'Check Front of Train' },
        ]),
    } as any);
    const hc = lines['hammersmith-city'];
    assert.strictEqual(hc.dirs.inbound?.preds.length, 1, 'westbound train on the inbound (Westbound) board');
    assert.strictEqual(hc.dirs.outbound?.preds.length, 1);
    assert.strictEqual(hc.dirs.outbound.preds[0].displayName, 'Barking');
});

test("directions: a destination's direction comes from the route, not TfL's label (Ilford)", () => {
    // 2026-12-04: TfL labelled EVERY Elizabeth line train at Ilford "outbound",
    // so Paddington and Shenfield trains shared one board. The picker decides
    // a direction's destinations from the route sequences; the board must too.
    const prev = DataCacheService.getRoute('elizabeth');
    DataCacheService.setRoute('elizabeth', {
        id: 'elizabeth', directions: [],
        sequences: {
            inbound: [['910GLIVST', '910GSTFD', '910GILFORD', '910GSVNKNGS', '910GSHENFLD']],
            outbound: [['910GSHENFLD', '910GSVNKNGS', '910GILFORD', '910GSTFD', '910GLIVST', '910GPADTON']],
        },
    });
    try {
        assert.strictEqual(routeDirectionAhead('elizabeth', '910GILFORD', '910GSHENFLD'), 'inbound');
        assert.strictEqual(routeDirectionAhead('elizabeth', '910GILFORD', '910GPADTON'), 'outbound');
        assert.strictEqual(routeDirectionAhead('elizabeth', '910GILFORD', '910GSTFD'), 'outbound');
        assert.strictEqual(routeDirectionAhead('elizabeth', '910GILFORD', '910GNOWHERE'), '', 'off-route: no answer');
        assert.strictEqual(routeDirectionAhead('elizabeth', '910GILFORD', 'unknown'), '');
        assert.strictEqual(routeDirectionAhead('weaver', '910GILFORD', '910GSHENFLD'), '', 'no route cached');
        // Ahead both ways (a loop): no answer rather than a guess.
        DataCacheService.setRoute('elizabeth', { sequences: { inbound: [['A', 'B', 'C']], outbound: [['X', 'B', 'C']] } });
        assert.strictEqual(routeDirectionAhead('elizabeth', 'B', 'C'), '');
        // Routes read from Firestore carry sequencesJson, not sequences.
        DataCacheService.setRoute('elizabeth', { sequencesJson: JSON.stringify({ inbound: [['P', 'Q']], outbound: [['Q', 'P']] }) });
        assert.strictEqual(routeDirectionAhead('elizabeth', 'P', 'Q'), 'inbound');
    } finally {
        DataCacheService.setRoute('elizabeth', prev);
    }
});

test('directions: live labels are checked against the route before use (Liverpool St, Ilford)', () => {
    const row = (lineId: string, routeDir: string, liveDir: string, towardsDir = '') => ({ lineId, routeDir, liveDir, towardsDir, direction: '' });
    // Liverpool St: live labels consistently the reverse of the route.
    const lst = [row('elizabeth', 'inbound', 'outbound'), row('elizabeth', 'outbound', 'inbound'), row('elizabeth', '', 'outbound')];
    resolveRowDirections(lst);
    assert.deepStrictEqual(lst.map(r => r.direction), ['inbound', 'outbound', 'inbound'], 'leftover row flipped with the rest');
    // Ilford: live labels mixed against the route (all "outbound"): not used.
    const ilf = [row('elizabeth', 'inbound', 'outbound'), row('elizabeth', 'outbound', 'outbound'), row('elizabeth', '', 'outbound', 'outbound')];
    resolveRowDirections(ilf);
    assert.deepStrictEqual(ilf.map(r => r.direction), ['inbound', 'outbound', 'outbound'], 'falls to towardsDir, not the live label');
    const ilf2 = [row('elizabeth', 'inbound', 'outbound'), row('elizabeth', 'outbound', 'outbound'), row('elizabeth', '', 'outbound')];
    resolveRowDirections(ilf2);
    assert.strictEqual(ilf2[2].direction, '', 'left for the platform / uniformity passes');
    // Agreeing or no route answers: live labels as they are; lines are separate.
    const ok = [row('windrush', 'inbound', 'inbound'), row('windrush', '', 'outbound'), row('mildmay', '', 'inbound')];
    resolveRowDirections(ok);
    assert.deepStrictEqual(ok.map(r => r.direction), ['inbound', 'outbound', 'inbound']);
});

test('directions: bad route data never throws (null branches)', () => {
    const prev = DataCacheService.getRoute('elizabeth');
    DataCacheService.setRoute('elizabeth', { sequences: { inbound: null, outbound: [null, ['A', 'B']] } });
    try {
        assert.strictEqual(routeDirectionAhead('elizabeth', new Set(['A']), 'B'), 'outbound');
    } finally {
        DataCacheService.setRoute('elizabeth', prev);
    }
});

test('signs: trains ending their run at a station teach no sign', () => {
    const t = (direction: string, platformName: string, dest = 'X') => ({ lineId: 'northern', naptanId: '940GZZLUMDN', destinationNaptanId: dest, direction, platformName });
    const learned = learnSigns([
        t('inbound', 'Northbound - Platform 2', '940GZZLUMDN'),
        t('inbound', 'Northbound - Platform 3', '940GZZLUMDN'),
        t('inbound', 'Northbound - Platform 5', '940GZZLUMDN'),
    ]);
    assert.deepStrictEqual(learned, {});
});

// ── Bus directions (docs/BUS_DIRECTIONS.md) ──
// Route 7 as staging had it on 2026-12-04: destinations still say Oxford
// Circus (old), the stop lists (refreshed later) end at Marble Arch.
const route7 = () => ({
    id: 't7', name: '7', modeName: 'bus',
    directions: [
        { direction: 'inbound', destinations: [{ id: 'BRUNEL', name: 'Brunel Road' }] },
        { direction: 'outbound', destinations: [{ id: 'OXCIRC', name: 'Oxford Circus Station / John Lewis' }] },
    ],
    sequences: { inbound: [['MARBLE', 'PADD_F', 'BRUNEL']], outbound: [['BRUNEL', 'PADD_H', 'MARBLE']] },
    sequenceVias: { inbound: [null], outbound: [null] },
    stationNames: { MARBLE: 'Marble Arch Station / Edgware Road', PADD_F: 'Paddington', PADD_H: 'Paddington', BRUNEL: 'Brunel Road' },
});

test('bus: a stale destination is named from where the stop list ends, never a bare "Towards"', () => {
    const out = LineController.directionsFor(route7(), 't7', 'PADD_H', 'bus');
    assert.strictEqual(out.length, 1, 'only outbound boards at PADD_H');
    assert.strictEqual(out[0].id, 'outbound');
    assert.deepStrictEqual(out[0].destinations.map((d: any) => d.id), ['MARBLE']);
    assert.ok(/^Towards Marble Arch/.test(out[0].label), out[0].label);
    assert.deepStrictEqual(out[0].upcomingStops.map((s: any) => s.id), ['MARBLE']);
});

test('bus: matching destinations are left exactly as they were', () => {
    const out = LineController.directionsFor(route7(), 't7', 'PADD_F', 'bus');
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(out[0].destinations.map((d: any) => d.name), ['Brunel Road']);
});

test('bus: the last stop of a run and a stop off the route board nothing', () => {
    assert.deepStrictEqual(LineController.directionsFor(route7(), 't7', 'NOT_ON_ROUTE', 'bus'), []);
    // MARBLE ends outbound but starts inbound: boardable inbound only.
    assert.deepStrictEqual(LineController.directionsFor(route7(), 't7', 'MARBLE', 'bus').map((d: any) => d.id), ['inbound']);
});

test('bus: boardableAt says no at a set-down-only stop and off the route, null with no stop lists', () => {
    const r = { sequences: { inbound: [['A', 'B', 'END']], outbound: [['X', 'Y']] } };
    assert.strictEqual(RouteRefreshService.boardableAt(r, new Set(['B'])), true);
    assert.strictEqual(RouteRefreshService.boardableAt(r, new Set(['END'])), false);
    assert.strictEqual(RouteRefreshService.boardableAt(r, new Set(['Y'])), false);
    assert.strictEqual(RouteRefreshService.boardableAt(r, new Set(['ELSEWHERE'])), false);
    assert.strictEqual(RouteRefreshService.boardableAt({ sequencesJson: JSON.stringify({ inbound: [['P', 'Q']] }) }, new Set(['P'])), true);
    assert.strictEqual(RouteRefreshService.boardableAt({ directions: [] }, new Set(['P'])), null);
});

test('bus: a route is stale until fully rebuilt; lastUpdatedTime alone does not count', () => {
    assert.strictEqual(RouteRefreshService.isStale({ lastUpdatedTime: Date.now() }), true);
    assert.strictEqual(RouteRefreshService.isStale({ fullRefreshMs: Date.now() }), false);
    assert.strictEqual(RouteRefreshService.isStale({ fullRefreshMs: Date.now() - 8 * 86400000 }), true);
    assert.strictEqual(RouteRefreshService.isStale(null), true);
});
test('bus: routeContent ignores timestamps and the Firestore encoding, and sees real changes', () => {
    const built = { ...route7(), lastUpdatedTime: 1, fullRefreshMs: 1 };
    const saved = { ...encodeRouteForFirestore(route7()), lastUpdatedTime: 99, fullRefreshMs: 50 };
    assert.strictEqual(routeContent(saved), routeContent(built), 'same route, different stamps and shape');
    const moved = route7();
    moved.directions[1].destinations = [{ id: 'MARBLE', name: 'Marble Arch' }];
    assert.notStrictEqual(routeContent(moved), routeContent(built));
    // Key order in stationNames never counts as a change.
    const reordered: any = route7();
    reordered.stationNames = Object.fromEntries(Object.entries(reordered.stationNames).reverse());
    assert.strictEqual(routeContent(reordered), routeContent(built));
});
test('bus: boardingIndex boards from where the bus leaves the group, never where it finishes', () => {
    const g = new Set(['W', 'C']);
    // 182 at Harrow Weald: ...X, stand W, stand C (end). Finishes here: not boardable.
    assert.strictEqual(boardingIndex(['P', 'X', 'W', 'C'], g), -1);
    // Outbound starts at C: boardable from C.
    assert.strictEqual(boardingIndex(['C', 'Q', 'R'], g), 0);
    // Two stands back to back, then away: start after the second.
    assert.strictEqual(boardingIndex(['W', 'C', 'Q'], g), 1);
    // H2: a loop that starts and ends here.
    assert.strictEqual(boardingIndex(['W', 'Q', 'R', 'C'], g), 0);
    assert.strictEqual(boardingIndex(['Q', 'R'], g), -1);
    assert.strictEqual(boardingIndex(null, g), -1);
});

test('bus: a loop starting and ending at one place offers its direction (H2 at Golders Green)', () => {
    const h2 = { id: 'th2', name: 'H2', modeName: 'bus',
        directions: [{ direction: 'outbound', destinations: [{ id: 'GV', name: 'Golders Green' }] }],
        sequences: { outbound: [['GW', 'A', 'B', 'GV']] }, sequenceVias: { outbound: [null] },
        stationNames: { GW: 'Golders Green', A: 'A', B: 'B', GV: 'Golders Green' } };
    const prev = DataCacheService.getAllStations;
    (DataCacheService as any).getAllStations = () => [];
    (DataCacheService as any).stationsInGroupOrig = DataCacheService.stationsInGroup;
    (DataCacheService as any).stationsInGroup = () => [{ naptanId: 'GV' }, { naptanId: 'GW' }];
    try {
        const out = LineController.directionsFor(h2, 'th2', 'HUB', 'bus');
        assert.strictEqual(out.length, 1);
        assert.deepStrictEqual(out[0].destinations[0].upcomingStops.map((s: any) => s.id), ['A', 'B', 'GV']);
    } finally {
        (DataCacheService as any).getAllStations = prev;
        (DataCacheService as any).stationsInGroup = (DataCacheService as any).stationsInGroupOrig;
    }
});

test('bus: every place the stops reach gets a chip, even one TfL names by another stand (B11)', () => {
    const b11 = { id: 'tb11', name: 'B11', modeName: 'bus',
        directions: [{ direction: 'outbound', destinations: [{ id: 'YW', name: 'Yarnton Way' }, { id: 'SA_N', name: "St Andrew's Parish Church" }] }],
        sequences: { outbound: [['BX', 'M', 'SA_E'], ['BX', 'M', 'YW']] }, sequenceVias: { outbound: [null, null] },
        stationNames: { BX: 'Bexleyheath', M: 'Middle', SA_E: "St Andrew's Parish Church", YW: 'Yarnton Way' } };
    const out = LineController.directionsFor(b11, 'tb11', 'BX', 'bus');
    assert.deepStrictEqual(out[0].destinations.map((d: any) => d.id).sort(), ['SA_E', 'YW']);
    assert.deepStrictEqual(out[0].upcomingStops.map((s: any) => s.id), ['M'], 'the trunk is what both share');
});

test('search: punctuation-blind, mode inside the sieves, the station named first (2026-12-25)', async () => {
    const st = (id: string, name: string, modes: string[], extra: any = {}) =>
        ({ naptanId: id, commonName: name, modes: Object.fromEntries(modes.map(m => [m, {}])), ...extra }) as any;
    const all = [
        st('940GZZLUECT', "Earl's Court Underground Station", ['tube'], { lat: 51.4914, lon: -0.1934 }),
        st('910GEARLFLD', 'Earlsfield Rail Station', ['national-rail']),
        st('490EARLS1', 'Earlsfield Station', ['bus']),
        st('940GZZLUSPU', "St. Paul's Underground Station", ['tube']),
        st('490STPAULS', 'St Pauls Road', ['bus']),
        st('940GZZLUSBC', "Shepherd's Bush (Central) Underground Station", ['tube']),
        st('490SHEPB', 'Shepherds Bush Green', ['bus']),
        st('940GZZLUKSX', "King's Cross St. Pancras Underground Station", ['tube'], { lat: 51.5308, lon: -0.1238 }),
        st('940GZZLUBKE', 'Barkingside Underground Station', ['tube'], { lat: 51.5856, lon: 0.0886 }),
        st('940GZZLUEAC', 'Elephant & Castle Underground Station', ['tube']),
    ];
    const prev = DataCacheService.getAllStations;
    (DataCacheService as any).getAllStations = () => all;
    const tube = (s: any) => DataCacheService.stationServesMode(s, 'tube');
    const names = (q: string) => DataCacheService.searchStationsByQuery(q, tube).map((s: any) => s.commonName);
    try {
        assert.deepStrictEqual(names('Earls'), ["Earl's Court Underground Station"], 'not hidden by the Earlsfield stops');
        assert.deepStrictEqual(names('earls court'), ["Earl's Court Underground Station"]);
        assert.deepStrictEqual(names('St Pauls'), ["St. Paul's Underground Station"]);
        assert.deepStrictEqual(names("st. paul's"), ["St. Paul's Underground Station"]);
        assert.deepStrictEqual(names('Shepherds Bush'), ["Shepherd's Bush (Central) Underground Station"]);
        assert.deepStrictEqual(names('Kings Cross'), ["King's Cross St. Pancras Underground Station"]);
        assert.deepStrictEqual(names('elephant and castle'), ['Elephant & Castle Underground Station']);
        assert.deepStrictEqual(names("'"), [], 'nothing to look for');
        assert.ok(DataCacheService.searchStationsByQuery('Earls').some((s: any) => s.naptanId === '490EARLS1'), 'with no mode, the stops still come');
        assert.strictEqual(DataCacheService.searchText("  St. Paul's & Co\u2019s  "), 'st pauls and cos');

        let body: any;
        const res = { set: () => {}, json: (b: any) => { body = b; }, status: () => ({ json: (b: any) => { body = b; } }) } as any;
        await StationController.searchStations({ query: { searchKey: 'kings', mode: 'tube', lat: '51.5856', lon: '0.0886' }, headers: {} } as any, res);
        assert.deepStrictEqual(body.map((o: any) => o.label),
            ["King's Cross St. Pancras Underground Station", 'Barkingside Underground Station'],
            'Barkingside is nearer, but only has the letters inside a word');
        await StationController.searchStations({ query: { searchKey: 'Earls', mode: 'tube' }, headers: {} } as any, res);
        assert.deepStrictEqual(body.map((o: any) => o.label), ["Earl's Court Underground Station"], 'through the endpoint too');
    } finally {
        (DataCacheService as any).getAllStations = prev;
    }
});

main();
