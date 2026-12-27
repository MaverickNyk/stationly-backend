/**
 * GET /api/v1/rail/operators — the train companies, server-driven.
 *
 * One list for every client (Android, iOS, web): code, display name, livery
 * colour and, where we hold one, the company's logo as a PNG on a transparent
 * background (served from /icons/operators/). On the board a client draws a
 * `compact` logo as a one-colour outline in the board's amber, and names the
 * company in words where the logo is not compact or there is none. It never
 * shows the two-letter code: riders do not know them.
 *
 * Adding a logo is a file in public/icons/operators/ plus its entry in
 * src/services/nationalRail/railOperators.data.ts: no app release. Changing one
 * that clients already hold also needs a `version` bump, or they keep the old
 * picture. Each logo records where it came from and its licence.
 *
 * Public and read-only, like the web feeds: it holds nothing about anyone.
 */
import { Request, Response } from 'express';
import { getBaseUrl } from '../utils/formatters';
import { RAIL_OPERATORS } from '../services/nationalRail/railOperators.data';

export class RailOperatorsController {
    static get(_req: Request, res: Response) {
        const data = RAIL_OPERATORS;
        const base = getBaseUrl().replace(/\/$/, '');
        res.set('Cache-Control', 'public, max-age=3600');
        res.json({
            version: data.version,
            operators: data.operators.map(o => ({
                code: o.code,
                name: o.name,
                color: o.color,
                logoUrl: o.logo ? `${base}/icons/operators/${o.logo}?v=${data.version}` : null,
                // For a board that draws it in one colour; null where logoUrl does for both.
                boardLogoUrl: o.boardLogo ? `${base}/icons/operators/${o.boardLogo}?v=${data.version}` : null,
                // For the small company plates; null where logoUrl does for plates too.
                plateLogoUrl: o.plateLogo ? `${base}/icons/operators/${o.plateLogo}?v=${data.version}` : null,
                // How much of that mark's height its letters take, so a client can draw every company's the same size.
                boardLetters: o.boardLetters ?? 1,
                logoWidth: o.logoWidth ?? null,
                logoHeight: o.logoHeight ?? null,
                compact: o.compact === true,
            })),
        });
    }
}
