import { RailSwitch } from '../services/nationalRail/railSwitch';
import { Request, Response } from 'express';
import { FeatureFlagService } from '../services/featureFlagService';
import { WebRailService } from '../services/nationalRail/webRailService';

export const NATIONAL_RAIL_WEB_FLAG = 'nationalRail.web';

// A fresh board: browsers and (once the Cloudflare rule is on) the edge keep it
// for 30 s, which is how often the page asks. The board itself may be up to
// 150 s old; the page says "as of" with the board's own time.
const FRESH_CACHE_CONTROL = 'public, max-age=30, s-maxage=30, stale-while-revalidate=30, stale-if-error=300';
const STALE_CACHE_CONTROL = 'public, max-age=15, s-maxage=15';

/**
 * GET /api/v1/web/rail/:crs: live departures for stationly.co.uk/stations/<slug>/.
 *
 * Public and read-only like the other web feeds (no X-Stationly-Key). The cost
 * rules live in WebRailService: a page view never starts a Darwin call while
 * a board is fresh, and only within an hourly budget when it is not.
 *
 *  - 200: the board (`stale: true` when live times are paused)
 *  - 400: not a three-letter code; 404: no such station, or the flag is off
 *  - 503: nothing to show; never an empty board, which would claim "no trains"
 */
export class WebRailController {
    static async getBoard(req: Request, res: Response) {
        if (!FeatureFlagService.isOn(NATIONAL_RAIL_WEB_FLAG, 'server') || !RailSwitch.on()) {
            res.set('Cache-Control', 'public, max-age=60');
            return res.status(404).json({ error: 'Live train times are not available here yet' });
        }
        const crs = String(req.params.crs ?? '').trim();
        if (!/^[A-Za-z]{3}$/.test(crs)) {
            res.set('Cache-Control', 'public, max-age=3600');
            return res.status(400).json({ error: 'A station code is three letters, like WAT' });
        }
        // Express 4 drops a rejected handler, and an unhandled rejection ends
        // the worker (PR #208 review).
        let result: Awaited<ReturnType<typeof WebRailService.board>>;
        try {
            result = await WebRailService.board(crs.toUpperCase());
        } catch (e) {
            console.error('WEB_RAIL: could not build a board', e);
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({ error: 'Live train times are not available right now' });
        }
        switch (result.kind) {
            case 'ok':
                res.set('Cache-Control', FRESH_CACHE_CONTROL);
                return res.json(result.board);
            case 'stale':
                res.set('Cache-Control', STALE_CACHE_CONTROL);
                return res.json(result.board);
            case 'unknown':
                res.set('Cache-Control', 'public, max-age=3600');
                return res.status(404).json({ error: `No National Rail station '${crs.toUpperCase()}'` });
            default:
                res.set('Cache-Control', 'no-store');
                return res.status(503).json({ error: 'Live train times are not available right now' });
        }
    }
}
