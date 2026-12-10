import { Request, Response, NextFunction } from 'express';

/**
 * Keeps every response from this server out of search results.
 *
 * This process only ever answers on api.stationly.co.uk and
 * staging-api.stationly.co.uk (nginx proxies nothing else to it); the website
 * on stationly.co.uk is served separately and is NOT affected.
 *
 * Why a header and not robots.txt `Disallow`:
 *  - The website's status and strike pages fetch their live data from
 *    api.stationly.co.uk/api/v1/web/*. A `Disallow` would stop Googlebot
 *    fetching that data while rendering those pages. `noindex` lets it fetch,
 *    it just never lists the API URL itself.
 *  - A `Disallow`ed URL is never recrawled, so Google would never see the
 *    noindex and already-indexed API URLs (api.stationly.co.uk/ and /docs were)
 *    would stay in the index.
 *  - robots.txt on these hosts is Cloudflare's managed file, not ours.
 */
export const noIndex = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
};
