import { Request, Response } from 'express';
import { LineController } from './lineController';
import { DataCacheService } from '../services/dataCacheService';
import { LinePaletteService } from '../services/linePaletteService';
import { LineSeverityService, SeverityTone } from '../services/lineSeverityService';
import { TflStrikesService, extractStrikeWindows } from '../services/tflStrikesService';
import { toEpochMs, toIso } from '../utils/timestamps';

const SUPPORTED_MODES = ['tube', 'elizabeth-line', 'overground', 'dlr', 'tram'] as const;

const MODE_LABELS: Record<string, string> = {
    tube: 'London Underground',
    'elizabeth-line': 'Elizabeth line',
    overground: 'London Overground',
    dlr: 'DLR',
    tram: 'London Tram',
};

export const LINE_WEB_SLUGS: Record<string, string> = {
    bakerloo: 'bakerloo-line',
    central: 'central-line',
    circle: 'circle-line',
    district: 'district-line',
    'hammersmith-city': 'hammersmith-and-city-line',
    jubilee: 'jubilee-line',
    metropolitan: 'metropolitan-line',
    northern: 'northern-line',
    piccadilly: 'piccadilly-line',
    victoria: 'victoria-line',
    'waterloo-city': 'waterloo-and-city-line',
    elizabeth: 'elizabeth-line',
    dlr: 'dlr',
    lioness: 'london-overground',
    mildmay: 'london-overground',
    windrush: 'london-overground',
    weaver: 'london-overground',
    suffragette: 'london-overground',
    liberty: 'london-overground',
    'london-overground': 'london-overground',
};

// Browsers keep a copy for `max-age`; a shared cache (Cloudflare, once a Cache
// Rule makes /api/v1/web/* eligible) keeps one for `s-maxage`, so a traffic spike
// on the website reaches this server about once per window per edge, not once per visitor.
const LIVE_CACHE_CONTROL = 'public, max-age=30, s-maxage=30, stale-while-revalidate=60, stale-if-error=600';
const STRIKES_CACHE_CONTROL = 'public, max-age=300, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400';

// The mapped bus list (~700 routes) is rebuilt at most this often, whatever the
// request rate. The underlying cache only changes once a minute anyway.
const BUS_MEMO_MS = 15_000;
let busMemo: { builtAt: number; mapped: WebLineStatus[]; newestEpochMs: number } | null = null;

/**
 * TfL repeats the line name at the start of every notice ("Piccadilly Line: No
 * service between ..."). The web card already shows the name, so drop it.
 */
export function stripLinePrefix(reason: string, name: string): string {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return reason.replace(new RegExp(`^\\s*${escaped}(?:\\s+(?:line|route))?\\s*:\\s*`, 'i'), '').trim();
}

// After a failed TfL refresh for a mode, public requests serve what the cache
// holds for this long instead of each starting (and waiting on) a new TfL call.
// ensureLineStatuses only records SUCCESSFUL refreshes, so without this an
// outage would turn every anonymous page view into a TfL call.
const WEB_REFRESH_BACKOFF_MS = 60_000;
const lastWebRefreshFailure = new Map<string, number>();

/**
 * Make sure a mode's statuses are present, for the public web routes.
 *
 * Passes every known line id so lines missing after a restart force a refresh
 * (the Syncer pushes only CHANGED lines, so a mode can look fresh while most of
 * it is absent). Returns false only when the cache is still empty afterwards.
 */
async function ensureForWeb(mode: string): Promise<boolean> {
    const cached = DataCacheService.getLineStatuses(mode);
    const failedAt = lastWebRefreshFailure.get(mode) ?? 0;
    if (cached.length > 0 && Date.now() - failedAt < WEB_REFRESH_BACKOFF_MS) return true;

    const ids = DataCacheService.getLinesByMode(mode).map((l: any) => l.id);
    const ok = await LineController.ensureLineStatuses(mode, ids);
    if (ok) lastWebRefreshFailure.delete(mode);
    else lastWebRefreshFailure.set(mode, Date.now());
    return DataCacheService.getLineStatuses(mode).length > 0;
}

/** No data at all: say so, and let nobody cache the answer. */
function unavailable(res: Response, message: string) {
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({ error: message });
}

const TONE_PRIORITY: Record<SeverityTone, number> = {
    red: 2,
    amber: 1,
    green: 0,
};

export interface WebLineStatus {
    id: string;
    name: string;
    mode: string;
    modeLabel: string;
    color: string;
    statusSeverityDescription: string;
    displayStatus: string;
    tone: SeverityTone;
    rank: number;
    reason: string;
    webSlug: string | null;
    lastUpdatedTime: string;
}

export class WebStatusController {
    /**
     * Public web wrapper for live line statuses across all rapid-transit modes.
     * Reuses Stationly's warm in-memory + 60s TfL cache so website traffic never
     * hammers TfL directly and browsers don't need an X-Stationly-Key.
     */
    static async getLineStatuses(req: Request, res: Response) {
        try {
            const requestedMode = typeof req.query.mode === 'string'
                ? req.query.mode.trim().toLowerCase()
                : undefined;

            const modesToFetch = requestedMode && (SUPPORTED_MODES as readonly string[]).includes(requestedMode)
                ? [requestedMode]
                : [...SUPPORTED_MODES];

            const present = await Promise.all(modesToFetch.map((m) => ensureForWeb(m)));
            // An empty answer would read as "Good service on all lines" and be
            // cached publicly. Better to say nothing than say something false.
            if (present.every((p) => !p)) {
                return unavailable(res, 'Unable to load live line status right now.');
            }

            const lines: WebLineStatus[] = [];
            let newestEpochMs = 0;

            for (const mode of modesToFetch) {
                const rawStatuses = DataCacheService.getLineStatuses(mode);
                for (const s of rawStatuses) {
                    const epoch = toEpochMs(s.lastUpdatedTime) ?? Date.now();
                    if (epoch > newestEpochMs) newestEpochMs = epoch;

                    const classified = LineSeverityService.classify(s.statusSeverityDescription);
                    const isGood = classified.tone === 'green';
                    // LineController inserts cheerful safety slogans into `reason` for Good Service;
                    // omit those from the status/disruptions web UI so only real notices appear.
                    const reason = isGood ? '' : stripLinePrefix(s.reason || '', s.name || '');

                    lines.push({
                        id: s.id,
                        name: s.name,
                        mode: s.mode || mode,
                        modeLabel: MODE_LABELS[s.mode || mode] || mode,
                        color: LinePaletteService.darkHex(s.id, s.mode || mode),
                        statusSeverityDescription: s.statusSeverityDescription || 'Good Service',
                        displayStatus: classified.display,
                        tone: classified.tone,
                        rank: classified.rank,
                        reason,
                        webSlug: LINE_WEB_SLUGS[s.id] || null,
                        lastUpdatedTime: toIso(epoch) || new Date(epoch).toISOString(),
                    });
                }
            }

            lines.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));

            const disrupted = lines.filter((l) => l.tone !== 'green');
            const severeCount = lines.filter((l) => l.tone === 'red').length;
            let overallTone: SeverityTone = 'green';
            for (const l of lines) {
                if (TONE_PRIORITY[l.tone] > TONE_PRIORITY[overallTone]) {
                    overallTone = l.tone;
                }
            }

            const headline = disrupted.length === 0
                ? 'Good service on all lines'
                : disrupted.length === 1
                    ? `${disrupted[0].name}: ${disrupted[0].displayStatus}`
                    : `${disrupted.length} lines with delays or closures`;

            res.set('Cache-Control', LIVE_CACHE_CONTROL);
            return res.json({
                updatedAt: (newestEpochMs ? toIso(newestEpochMs) : null) || new Date().toISOString(),
                // When this answer was built. updatedAt is when a status last CHANGED,
                // which on a quiet day can be hours ago.
                checkedAt: new Date().toISOString(),
                modes: modesToFetch.map((id) => ({ id, label: MODE_LABELS[id] || id })),
                summary: {
                    total: lines.length,
                    disruptedCount: disrupted.length,
                    severeCount,
                    overallTone,
                    headline,
                },
                lines,
            });
        } catch (error) {
            console.error('WEB STATUS: ❌ Error serving public line statuses:', error);
            return res.status(500).json({ error: 'Unable to load live line status right now.' });
        }
    }

    /**
     * Public web wrapper for London bus route statuses ("is bus 214 running today?").
     * Uses the already-cached `bus` mode status store (60s TTL + Syncer) so searching
     * any route number never hits TfL per request.
     */
    static async getBusStatuses(req: Request, res: Response) {
        try {
            const rawRoute = typeof req.query.route === 'string' ? req.query.route.trim().slice(0, 8) : '';
            const query = rawRoute.toUpperCase();

            const summaryOnly = req.query.summary === '1';
            const { mapped, newestEpochMs } = await WebStatusController.busStatuses();
            if (mapped.length === 0) {
                return unavailable(res, 'Unable to load London bus route status right now.');
            }

            const disrupted = mapped
                .filter((b) => b.tone !== 'green')
                .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, undefined, { numeric: true }));

            let matches: WebLineStatus[] = [];
            if (query) {
                const exact = mapped.filter((b) => b.id.toUpperCase() === query || b.name.toUpperCase() === query);
                const nightVariant = mapped.filter(
                    (b) => b.id.toUpperCase() === `N${query}` || b.name.toUpperCase() === `N${query}`
                );
                const partial = mapped
                    .filter((b) => {
                        const upId = b.id.toUpperCase();
                        const upName = b.name.toUpperCase();
                        return upId !== query && upId !== `N${query}` && (upId.includes(query) || upName.includes(query));
                    })
                    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

                matches = [...exact, ...nightVariant, ...partial].slice(0, 12);
            }

            res.set('Cache-Control', LIVE_CACHE_CONTROL);
            if (summaryOnly) {
                // Counts only (~150 bytes instead of ~60 KB): what the status and
                // strikes pages show before anyone opens the Buses tab.
                return res.json({
                    updatedAt: (newestEpochMs ? toIso(newestEpochMs) : null) || new Date().toISOString(),
                    totalBusRoutes: mapped.length,
                    disruptedCount: disrupted.length,
                });
            }
            return res.json({
                updatedAt: (newestEpochMs ? toIso(newestEpochMs) : null) || new Date().toISOString(),
                query: rawRoute,
                totalBusRoutes: mapped.length,
                disruptedCount: disrupted.length,
                matches,
                disrupted: query ? [] : disrupted.slice(0, 100),
            });
        } catch (error) {
            console.error('WEB BUS STATUS: ❌ Error serving bus statuses:', error);
            return res.status(500).json({ error: 'Unable to load London bus route status right now.' });
        }
    }

    /** Every bus route, mapped for the web. Memoised for BUS_MEMO_MS. */
    private static async busStatuses(): Promise<{ mapped: WebLineStatus[]; newestEpochMs: number }> {
        if (busMemo && Date.now() - busMemo.builtAt < BUS_MEMO_MS) return busMemo;
        await ensureForWeb('bus');
        let newestEpochMs = 0;
        const mapped: WebLineStatus[] = DataCacheService.getLineStatuses('bus').map((s: any) => {
            const epoch = toEpochMs(s.lastUpdatedTime) ?? Date.now();
            if (epoch > newestEpochMs) newestEpochMs = epoch;
            const classified = LineSeverityService.classify(s.statusSeverityDescription);
            const isGood = classified.tone === 'green';
            return {
                id: s.id,
                name: s.name || s.id,
                mode: 'bus',
                modeLabel: 'London Buses',
                color: LinePaletteService.darkHex(s.id, 'bus'),
                statusSeverityDescription: s.statusSeverityDescription || 'Good Service',
                displayStatus: classified.display,
                tone: classified.tone,
                rank: classified.rank,
                reason: isGood ? '' : stripLinePrefix(s.reason || '', s.name || s.id),
                webSlug: 'london-buses',
                lastUpdatedTime: toIso(epoch) || new Date(epoch).toISOString(),
            };
        });
        const built = { builtAt: Date.now(), mapped, newestEpochMs };
        // Never memoise an empty list: it would answer "no such route" for 15s.
        if (mapped.length > 0) busMemo = built;
        return built;
    }

    /**
     * Public web wrapper for TfL strike information (cached 15 min in memory,
     * parsed cleanly from https://tfl.gov.uk/status-updates/strikes).
     */
    static async getStrikes(req: Request, res: Response) {
        try {
            const summary = await TflStrikesService.getStrikesSummary();
            res.set('Cache-Control', STRIKES_CACHE_CONTROL);
            return res.json({ ...summary, windows: extractStrikeWindows(summary.sections) });
        } catch (error) {
            console.error('WEB STRIKES: ❌ Error serving strikes summary:', error);
            return res.status(500).json({ error: 'Unable to load TfL strike updates right now.' });
        }
    }
}
