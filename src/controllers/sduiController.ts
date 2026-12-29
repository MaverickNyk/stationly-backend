import { optionalUid } from '../middleware/optionalUser';
import { Request, Response } from 'express';
import { SduiService } from '../services/sduiService';
import { RefreshPolicyService } from '../services/refreshPolicyService';
import { AppReleaseService, parseClientIdentity } from '../services/appReleaseService';

export class SduiController {
    /**
     * @swagger
     * /sdui/app/login:
     *   get:
     *     summary: Get Login Layout
     *     description: Retrieves the server-driven UI layout for the login screen.
     *     tags: [SDUI, Auth]
     *     responses:
     *       200:
     *         description: JSON Layout
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Layout'
     */
    static getLoginLayout(req: Request, res: Response) {
        res.json(SduiService.getLoginLayout());
    }

    /**
     * @swagger
     * /sdui/app/register:
     *   get:
     *     summary: Get Register Layout
     *     description: Retrieves the server-driven UI layout for the registration screen.
     *     tags: [SDUI, Auth]
     *     responses:
     *       200:
     *         description: JSON Layout
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Layout'
     */
    static getRegisterLayout(req: Request, res: Response) {
        res.json(SduiService.getRegisterLayout());
    }

    /**
     * @swagger
     * /sdui/app/forgot-password:
     *   get:
     *     summary: Get Forgot Password Layout
     *     description: Retrieves the server-driven UI layout for the forgot password screen.
     *     tags: [SDUI, Auth]
     *     responses:
     *       200:
     *         description: JSON Layout
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Layout'
     */
    static getForgotPasswordLayout(req: Request, res: Response) {
        res.json(SduiService.getForgotPasswordLayout());
    }

    /**
     * @swagger
     * /sdui/app/layout:
     *   get:
     *     summary: Get Station Selection Layout
     *     description: Retrieves the server-driven UI layout for the station selection screen.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON Layout
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Layout'
     */
    static getSelectionLayout(req: Request, res: Response) {
        const track = req.query.track as string;
        res.json(SduiService.getSelectionLayout(track));
    }

    static async getAboutLayout(req: Request, res: Response) {
        // Names National Rail for whoever is offered it, their account included.
        const uid = await optionalUid(req);
        res.set('Vary', 'Authorization, X-Stationly-Client');
        if (uid) res.set('Cache-Control', 'private, no-cache');
        res.json(SduiService.getAboutLayout(req.headers['x-stationly-client'] as string | undefined, uid));
    }

    /**
     * @swagger
     * /sdui/app/widget-guide:
     *   get:
     *     summary: Get the in-app widget guide layout
     *     description: >
     *       The reference SDUI payload: images, a numbered walkthrough, a grid,
     *       a weighted row and per-component visibility rules resolved against
     *       client device facts (`widget.supported`, `widget.count`, `os.major`).
     *       One payload renders differently on an iPhone that cannot run the
     *       widget, one that has none, and one that already has several.
     *       Clients cache the response and ship a compiled fallback, so a
     *       failure here degrades to the built-in guide rather than a blank
     *       screen.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON screen layout
     */
    static getWidgetGuideLayout(req: Request, res: Response) {
        res.json(SduiService.getWidgetGuideLayout());
    }

    static getHomeAnnouncement(req: Request, res: Response) {
        res.json(SduiService.getHomeAnnouncement());
    }

    static async getHomeConfig(req: Request, res: Response) {
        const client = parseClientIdentity(req.headers['x-stationly-client'] as string);
        const platform = (req.query.platform as string) || client.platform;
        // A signed-in app sends its token, so the flags on for its account
        // first come back on (`FeatureFlagService`, `flag._for`). Never fails
        // for a bad token: that caller gets everyone's config.
        const uid = await optionalUid(req);
        res.set('Vary', 'Authorization, X-Stationly-Client');
        if (uid) res.set('Cache-Control', 'private, no-cache');
        try {
            res.json(SduiService.getHomeConfig(platform, req.headers['x-stationly-client'] as string | undefined, uid));
        } catch (e: any) {
            console.error('SDUI: home-config failed', e?.message);
            res.status(500).json({ error: 'home-config unavailable' });
        }
    }

    /**
     * @swagger
     * /sdui/app/refresh-policy:
     *   get:
     *     summary: Get widget refresh policy
     *     description: >
     *       The cadence schedule clients evaluate to decide when to refresh
     *       glanceable surfaces (the iOS widget today; shared with Android).
     *       Tiers are keyed by opaque string ids so bands can be added without
     *       shipping a client.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON policy document
     */
    static getRefreshPolicy(req: Request, res: Response) {
        res.json(RefreshPolicyService.getRefreshPolicy());
    }

    /**
     * @swagger
     * /sdui/app/release-policy:
     *   get:
     *     summary: Get app release / update policy
     *     description: >
     *       Per-platform version floors and store links. `minimumVersion` blocks
     *       a client outright, `recommendedVersion` allows a dismissible nudge.
     *       Deliberately EXEMPT from the version gate itself: a blocked client
     *       has to be able to read the document that explains the block.
     *     tags: [SDUI]
     *     responses:
     *       200:
     *         description: JSON release policy document
     */
    static getReleasePolicy(req: Request, res: Response) {
        res.json(AppReleaseService.getReleasePolicy());
    }
}
