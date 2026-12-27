import { RailBannerService, bannerFlagOn } from './railBannerService';
import { getBaseUrl, getWebUrl, isStaging } from '../utils/formatters';
import { assetUrl } from './assetVersionService';
import { WhatsNewService } from './whatsNewService';
import { ReviewAskService } from './reviewAskService';
import { SupportMoneyConfigService } from './supportMoneyConfigService';
import { FeatureFlagService } from './featureFlagService';
import { flagsFor, railAwareClient, railModeAllowed } from './nationalRailGate';
import { DirectionSignService } from './directionSignService';
import { NotificationPolicyService } from './notificationPolicyService';
import { LineSeverityService } from './lineSeverityService';
import { LinePaletteService } from './linePaletteService';
import { BANK_HOLIDAYS_EW } from '../utils/bankHolidays';

export interface SduiValidation {
    required?: boolean;
    minLength?: number;
    maxLength?: number;
    pattern?: string;       // regex string — client applies via platform engine
    errorMessage?: string;  // shown to user on failure
}

export interface SduiCondition {
    dependsOn: string;
    /**
     * `gte` / `lte` compare as NUMBERS and are false when either side is not
     * one, so a gate on a fact the client cannot answer hides its block rather
     * than showing it.
     */
    operator: "not_empty" | "equals" | "empty" | "not_equals" | "gte" | "lte";
    value?: string;
}

/** One numbered step of a `steps` component. Media fields match `demo`. */
export interface SduiStep {
    title: string;
    body?: string;
    /** Icon name from the client's `SduiIcons` table; replaces the step number. */
    icon?: string;
    /** Hex tint for the marker, e.g. "#4CAF50". Defaults to the board amber. */
    tint?: string;
    url?: string;
    frames?: string[];
    frameMs?: number;
    aspectRatio?: number;
    corner?: number;
    fit?: "fit" | "fill";
    background?: string;
}

/** One pane of a `tabs` component. */
export interface SduiTab {
    title: string;
    icon?: string;
    components: SduiComponent[];
}

export interface SduiComponent {
    type: string;
    id?: string;
    text?: string;
    label?: string;
    placeholder?: string;
    helpText?: string;
    style?: string;
    dataSourceUrl?: string;
    dependsOn?: string;
    action?: string;
    color?: string;
    imageUrl?: string;
    textAlign?: string;
    options?: any[];
    title?: string;
    subtitle?: string;
    body?: string;
    url?: string;
    icon?: string;
    components?: SduiComponent[];
    variant?: string;       // button: primary | secondary | ghost | danger  |  announcement: info | warning | tip
    dismissKey?: string;
    size?: number;
    validation?: SduiValidation;
    condition?: SduiCondition;

    // ── Media (`demo`, `image`) ─────────────────────────────────────────────
    //
    // `frames` rather than a `.gif` URL: Coil decodes animated GIFs on Android
    // only, so a gif renders on iOS as a frozen first frame. The client plays
    // an ordered list of ordinary images instead. `scripts/demo_frames.py` in
    // the app repo turns a recording into this block.
    frames?: string[];
    frameMs?: number;
    loop?: boolean;
    /**
     * Width ÷ height. The client reserves the box at this shape BEFORE the
     * image arrives, so a wrong value makes the whole screen jump when it
     * lands. Measure it, do not estimate it.
     */
    aspectRatio?: number;
    caption?: string;
    /**
     * Corner radius in dp. A screenshot with rounded corners already in its
     * pixels needs this to match, or a second curve is clipped inside the first.
     */
    corner?: number;
    fit?: "fit" | "fill";
    /** Hex fill behind the media, e.g. "#000000" for a widget screenshot. */
    background?: string;
    contentDescription?: string;
    width?: number;
    height?: number;

    // ── Layout (`row`, `grid`) ──────────────────────────────────────────────
    /** `row`: share of the leftover width per child, positional. */
    weights?: number[];
    /** `row` / `grid`: spacing in dp. */
    gap?: number;
    /** `row`: top | center | bottom */
    align?: "top" | "center" | "bottom";
    /** `grid`: number of equal columns, 1-4. */
    columns?: number;

    // ── `steps` ─────────────────────────────────────────────────────────────
    steps?: SduiStep[];

    // ── `tabs` ──────────────────────────────────────────────────────────────
    tabs?: SduiTab[];

    // ── `stat_row` ──────────────────────────────────────────────────────────
    /** Name of a client device fact, e.g. "widget.count". */
    fact?: string;
    zero?: string;
    one?: string;
    many?: string;
}

export interface SduiLayout {
    id: string;
    version?: string;
    title: string;
    theme: {
        primaryColor: string;
        backgroundColor: string;
    };
    loadingMessage?: string;
    successMessage?: string;
    components: SduiComponent[];
}

/**
 * The home config's strings without the National Rail wording, for a build
 * that cannot show National Rail (`railAwareClient`: older, unknown, or under
 * the version floor). About 220 keys, 11.6 KB of every response, that such a
 * build never reads (code review, 2026-12-26). The `flag.*` keys stay: every
 * build reads its flags, and theirs are off for it anyway. So do the keys
 * production served before National Rail (`station.mode.*`, the mode names):
 * a served key is never taken away from a build that already reads it.
 */
export function withoutRailStrings(strings: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(strings).filter(([k]) =>
        k.startsWith('flag.') || k.startsWith('station.mode.') || !/rail/i.test(k)));
}

export class SduiService {
    /**
     * Layout for the Login Screen
     */
    /**
     * Layout for the Login Screen - Spotify Style
     */
    static getLoginLayout(): SduiLayout {
        return {
            id: "login_screen",
            title: "Sign In",
            theme: {
                primaryColor: "#FFB81C",
                backgroundColor: "#000000"
            },
            components: [
                {
                    type: "image",
                    id: "logo",
                    imageUrl: "stationly_logo", // Mapping to local resource
                    style: "logo",
                    textAlign: "center"
                },
                {
                    type: "text",
                    id: "login_header",
                    text: "Sign in to Stationly",
                    style: "title",
                    textAlign: "center"
                },
                {
                    type: "input",
                    id: "email",
                    label: "Email or username",
                    placeholder: "Email or username",
                    style: "email",
                    validation: { required: true, errorMessage: "Please enter your email." }
                },
                {
                    type: "input",
                    id: "password",
                    label: "Password",
                    placeholder: "Password",
                    style: "password",
                    validation: { required: true, minLength: 6, errorMessage: "Please enter your password." }
                },
                {
                    type: "button",
                    id: "login_btn",
                    label: "Log In",
                    action: "LOGIN_ACTION",
                    color: "#FFB81C",
                    variant: "primary"
                },
                {
                    type: "button",
                    id: "forgot_password_nav",
                    label: "Forgot your password?",
                    action: "NAVIGATE_TO_FORGOT_PASSWORD",
                    variant: "ghost"
                },
                {
                    type: "button",
                    id: "google_login_btn",
                    label: "Continue with Google",
                    action: "GOOGLE_LOGIN_ACTION",
                    color: "#FFFFFF",
                    variant: "secondary"
                },
                {
                    type: "button",
                    id: "register_nav",
                    label: "Don't have an account? Sign up",
                    action: "NAVIGATE_TO_REGISTER",
                    variant: "ghost"
                }
            ]
        };
    }

    /**
     * Layout for the Register Screen
     */
    static getRegisterLayout(): SduiLayout {
        return {
            id: "register_screen",
            title: "Sign Up",
            theme: {
                primaryColor: "#FFB81C",
                backgroundColor: "#000000"
            },
            components: [
                {
                    type: "image",
                    id: "logo",
                    imageUrl: "stationly_logo",
                    style: "logo",
                    textAlign: "center"
                },
                {
                    type: "text",
                    id: "register_header",
                    text: "Create a free account",
                    style: "title",
                    textAlign: "center"
                },
                {
                    type: "input",
                    id: "displayName",
                    label: "What's your name?",
                    placeholder: "Enter your name",
                    style: "text",
                    validation: { required: true, errorMessage: "Please enter your name." }
                },
                {
                    type: "input",
                    id: "email",
                    label: "What's your email?",
                    placeholder: "Enter your email",
                    style: "email",
                    validation: {
                        required: true,
                        pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
                        errorMessage: "Please enter a valid email address."
                    }
                },
                {
                    type: "input",
                    id: "password",
                    label: "Create a password",
                    placeholder: "Create a password",
                    style: "password",
                    helpText: "Must be at least 8 characters",
                    validation: { required: true, minLength: 8, errorMessage: "Password must be at least 8 characters." }
                },
                {
                    type: "button",
                    id: "register_btn",
                    label: "Sign Up",
                    action: "REGISTER_ACTION",
                    color: "#FFB81C",
                    variant: "primary"
                },
                {
                    type: "button",
                    id: "login_nav",
                    label: "Already have an account? Log in",
                    action: "NAVIGATE_TO_LOGIN",
                    variant: "ghost"
                }
            ]
        };
    }

    /**
     * Layout for Forgot Password Screen
     */
    static getForgotPasswordLayout(): SduiLayout {
        return {
            id: "forgot_password_screen",
            title: "Reset Password",
            theme: {
                primaryColor: "#FFB81C",
                backgroundColor: "#000000"
            },
            components: [
                {
                    type: "image",
                    id: "logo",
                    imageUrl: "stationly_logo",
                    style: "logo",
                    textAlign: "center"
                },
                {
                    type: "text",
                    id: "forgot_header",
                    text: "Recover Access",
                    style: "title",
                    textAlign: "center"
                },
                {
                    type: "text",
                    id: "forgot_subtitle",
                    text: "Enter your email address to receive a recovery link.",
                    style: "subtitle",
                    textAlign: "center"
                },
                {
                    type: "input",
                    id: "email",
                    label: "Email address",
                    placeholder: "Email address",
                    style: "email",
                    validation: {
                        required: true,
                        pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
                        errorMessage: "Please enter a valid email address."
                    }
                },
                {
                    type: "button",
                    id: "reset_btn",
                    label: "Send Link",
                    action: "RESET_PASSWORD_ACTION",
                    color: "#FFB81C",
                    variant: "primary"
                },
                {
                    type: "button",
                    id: "login_nav",
                    label: "Remembered? Log in",
                    action: "NAVIGATE_TO_LOGIN",
                    variant: "ghost"
                }
            ]
        };
    }

    /**
     * Layout for User Profile Screen
     */
    static getProfileLayout(user: any): SduiLayout {
        return {
            id: "profile_screen",
            title: "Your Account",
            theme: {
                primaryColor: "#FFB81C",
                backgroundColor: "#000000"
            },
            components: [
                {
                    type: "image",
                    id: "profile_pic",
                    imageUrl: user.photoURL || null,
                    style: "circle"
                },
                {
                    type: "text",
                    id: "user_name",
                    text: user.displayName || "Stationly User",
                    style: "bold"
                },
                {
                    type: "text",
                    id: "user_email",
                    text: user.email,
                    style: "subtitle"
                },
                {
                    type: "input",
                    id: "address",
                    label: "Current Address",
                    placeholder: "123 London Rd, NW1",
                    text: user.address || "",
                    style: "address"
                },
                {
                    type: "button",
                    id: "update_profile",
                    label: "Save Changes",
                    action: "UPDATE_PROFILE_ACTION",
                    color: "#FFB81C"
                },
                {
                    type: "button",
                    id: "logout_btn",
                    label: "Sign Out",
                    action: "LOGOUT_ACTION",
                    color: "#FF5252"
                }
            ]
        };
    }

    /**
     * About Stationly, the profile's About section. Where this app offers
     * National Rail (`railModeAllowed`: rail on for the server and this
     * platform, the mode offered, a build that can show it), the first line
     * names it and the credits carry National Rail Enquiries' own, as its
     * times are on the boards. The Crown copyright year is this year's.
     */
    static getAboutLayout(clientHeader?: string, uid?: string): SduiLayout {
        const webUrl = getWebUrl();
        const rail = railModeAllowed(clientHeader, flagsFor(uid));
        const year = new Date().getFullYear();
        const about = rail
            ? "Real-time departures at your fingertips. Track buses, tubes, DLR, Overground and National Rail trains, all from one board."
            : "Real-time London transport departures at your fingertips. Track buses, tubes, DLR and Overground, all from one board.";
        const credits = rail
            ? `Powered by TfL Open Data. Train times powered by National Rail Enquiries. Contains OS data \u00a9 Crown copyright and database rights ${year}. TfL, National Rail and the UK Government do not endorse this app.`
            : `Powered by TfL Open Data. Contains OS data \u00a9 Crown copyright and database rights ${year}. Neither TfL nor the UK Government endorse this app.`;
        return {
            id: "about_screen",
            title: "About",
            theme: { primaryColor: "#FFB81C", backgroundColor: "#000000" },
            components: [
                {
                    type: "card",
                    id: "about_info",
                    title: "Stationly",
                    body: about,
                    style: "brand"
                },
                {
                    type: "section",
                    id: "links_section",
                    components: [
                        { type: "link_row", id: "website",  title: "Visit Website",    subtitle: "stationly.co.uk",            url: webUrl,                                  icon: "public"      },
                        { type: "link_row", id: "privacy",  title: "Privacy Policy",   subtitle: "How we handle your data",     url: `${webUrl}/privacy`,                     icon: "privacy_tip" },
                        { type: "link_row", id: "terms",    title: "Terms of Service", subtitle: "Usage terms and conditions",  url: `${webUrl}/terms`,                       icon: "description" },
                        { type: "link_row", id: "contact",  title: "Contact Us",       subtitle: "Questions or feedback",       url: "mailto:info@stationly.co.uk",            icon: "email"       },
                        { type: "link_row", id: "rate",     title: "Rate Stationly",   subtitle: "Love the app? Let us know",   url: "market://details?id=com.stationly.mobile", icon: "star"     }
                    ]
                },
                {
                    type: "card",
                    id: "acknowledgements",
                    body: credits,
                    style: "subtle"
                }
            ]
        };
    }

    /**
     * The in-app widget guide, served by `GET /sdui/app/widget-guide`.
     *
     * ## This screen is the reference payload
     * Every other layout here is a form or a list of link rows. This one is the
     * demonstration of what the channel can actually do: images, a numbered
     * walkthrough, a two-column grid, a weighted row, a live count of the
     * reader's own state, and per-component visibility rules that make one
     * payload render three different screens. Change any of it and the app
     * changes on next open, with no release.
     *
     * ## The one thing that is NOT server-driven, and must not be
     * The iOS 26 floor. The app ships to iOS 16 and the widget extension needs
     * 26, so on an older iPhone the widget is absent from the SYSTEM gallery
     * and no guide can help. The client publishes that as the `widget.supported`
     * fact and this payload gates on it; the number itself lives in the client
     * (`SduiFacts.WIDGET_MIN_IOS`) because it changes when the extension's
     * deployment target changes and at no other time.
     *
     * ## Client facts available to `condition`
     * `platform`, `os.version`, `os.major`, `widget.supported`, `widget.count`,
     * `board.count`. A fact the client does not publish HIDES its block.
     *
     * Client fallback: `WidgetGuideDefaults` in the app repo ships the same
     * guide compiled in, so an offline reader still gets the words. Keep the two
     * broadly in step. The difference is invisible until somebody has no
     * signal.
     */
    static getWidgetGuideLayout(): SduiLayout {
        // Versioned by content hash, so the URL changes exactly when the file
        // does and the device's cached copy is replaced only then. See
        // `assetVersionService`.
        const asset = assetUrl;

        // Shown only where the widget can actually exist, and its complement.
        const supported: SduiCondition = { dependsOn: "widget.supported", operator: "not_empty" };
        const unsupported: SduiCondition = { dependsOn: "widget.supported", operator: "empty" };

        return {
            id: "widget_guide",
            title: "Widgets",
            theme: { primaryColor: "#FFC819", backgroundColor: "#000000" },
            components: [
                // One line, and it is the reader's own state rather than a
                // pitch. Everything else lives behind a tab.
                {
                    type: "stat_row",
                    id: "widget_count",
                    fact: "widget.count",
                    zero: "No widgets on your Home Screen yet",
                    one: "1 widget on your Home Screen",
                    many: "{count} widgets on your Home Screen",
                    condition: supported
                },

                // The only block an unsupported device sees. It names the
                // version, because "not supported" leaves the reader asking
                // "from when".
                {
                    type: "card",
                    id: "unsupported",
                    title: "Widgets need iOS 26",
                    body: "Stationly's departure board widget uses a part of iOS that only arrived in iOS 26, so it will not appear in the widget gallery on this iPhone. Everything else in the app works as normal.",
                    style: "brand",
                    condition: unsupported
                },

                {
                    type: "tabs",
                    id: "guide_tabs",
                    condition: supported,
                    tabs: [
                        {
                            // First tab, and first thing inside it: the four
                            // gestures. This is what somebody opens the screen
                            // to find.
                            title: "Add a widget",
                            icon: "add",
                            components: [
                                {
                                    type: "card",
                                    id: "widget_intro",
                                    title: "Live departures at a glance",
                                    body: "Glance at upcoming departures for any station right from your Home Screen without opening the app. Zero clicks needed."
                                },
                                {
                                    type: "demo",
                                    id: "hero_board",
                                    url: asset("widget_guide_medium.png"),
                                    aspectRatio: 2.1453,
                                    corner: 26,
                                    fit: "fit",
                                    background: "#000000",
                                    caption: "One station, counting down"
                                },
                                {
                                    type: "steps",
                                    id: "add_steps",
                                    steps: [
                                        { title: "Touch and hold the Home Screen", body: "Anywhere empty, until the icons jiggle.", icon: "touch", tint: "#FFC819" },
                                        { title: "Tap Edit, then Add Widget", body: "Top-left corner.", icon: "edit", tint: "#4FC3F7" },
                                        { title: "Search for Stationly", body: "Pick a size and add it.", icon: "search", tint: "#81C784" },
                                        { title: "Choose the station", body: "Hold the widget, tap Edit Widget.", icon: "station", tint: "#F06292" }
                                    ]
                                }
                            ]
                        },
                        {
                            title: "Multiple widgets",
                            icon: "layers",
                            components: [
                                {
                                    type: "card",
                                    id: "one_each",
                                    title: "One widget per station",
                                    body: "A widget shows a single station, so add as many as you track: one for each end of your commute, one for the station near work. Repeat the steps in Add a widget and pick a different station each time."
                                },
                                {
                                    type: "steps",
                                    id: "stack_steps",
                                    title: "Stack them",
                                    steps: [
                                        { title: "Drag one onto another", body: "Same size only. iOS turns the pair into a stack.", icon: "drag", tint: "#FFC819" },
                                        { title: "Swipe to switch station", body: "The stack holds up to ten widgets in one slot.", icon: "layers", tint: "#4FC3F7" },
                                        { title: "Leave Smart Rotate on", body: "iOS brings the board it thinks you want to the top.", icon: "rotate", tint: "#81C784" }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        };
    }

    /**
     * Home announcement banner — leave components empty for no active announcement.
     * To push a banner, add an announcement component here and deploy.
     */
    static getHomeAnnouncement(): SduiLayout {
        return {
            id: "home_announcement",
            title: "Announcements",
            theme: { primaryColor: "#FFB81C", backgroundColor: "#000000" },
            components: [
                ...(isStaging() ? [{
                    type: "announcement",
                    id: "staging_env_banner",
                    title: "Staging Environment",
                    body: "You are connected to the staging server. Data and behaviour may differ from production.",
                    variant: "warning",
                    dismissKey: undefined
                }] : [])
                // Example (uncomment to activate):
                // {
                //     type: "announcement",
                //     id: "maintenance_notice",
                //     title: "Planned Maintenance",
                //     body: "TfL data feeds may be intermittent on Sunday 13 Apr between 02:00–06:00.",
                //     variant: "warning",
                //     dismissKey: "maintenance_2026_04_13"
                // }
            ]
        };
    }

    /**
     * Flat string map controlling all hardcoded labels in the home / empty-state / explore UI.
     * Update any value here and it takes effect on next app launch — no app update required.
     */
    /** [uid]: the signed-in caller (`optionalUid`), for the flags on for their account first. */
    static getHomeConfig(platform?: 'ios' | 'android' | 'web' | 'unknown' | string, clientHeader?: string, uid?: string): object {
        const isAndroid = (platform ?? '').trim().toLowerCase() === 'android';
        const config = {
            id: "home_config",
            strings: {
                // Empty state screen
                "empty.title":    "Your board is empty",
                "empty.subtitle": "Pick a station and we\u2019ll show you live\ndepartures, just like the real board.",
                "empty.cta":      "Set up my board",
                "empty.chips":    "Tube,Bus,DLR,Overground",
                "empty.footer":   "Powered by TfL Open Data",
                // Summary header
                "greeting.morning":   "Good morning",
                "greeting.afternoon": "Good afternoon",
                "greeting.evening":   "Good evening",
                "greeting.night":     "Good night",
                "header.location":    "London",
                // Explore / Network section
                "explore.title":              "Network",
                "explore.good_service":       "Good Service",
                "explore.good_service_sub":   "All lines running normally",
                "explore.disruptions_sub":    "Delays on network",
                "explore.disruptions_label":  "Disruption",        // client appends count + pluralises
                // Fares card (Peak / Off-Peak). Times are fixed by TfL fare rules
                // (Mon–Fri 06:30–09:30 + 16:00–19:00) and live in the Android client;
                // these strings just control labels + copy.
                "explore.fares.peak.title":              "Peak Hours",
                "explore.fares.peak.subtitle_prefix":    "Pricier fares · until ",
                "explore.fares.offpeak.title":           "Off-Peak",
                // Beside National Rail stations, whose off-peak hours differ.
                "explore.fares.peak.title_tfl":          "TfL Peak",
                "explore.fares.offpeak.title_tfl":       "TfL Off-Peak",
                "explore.fares.offpeak.subtitle_prefix": "Cheaper fares · until ",
                "explore.fares.dialog.title.peak":       "Rush hour for your wallet too.",
                "explore.fares.dialog.title.offpeak":    "You’re riding cheap.",
                "explore.fares.dialog.body.peak":        "Tap in right now and you’ll pay TfL’s peak fare. Prices drop at 09:30 (or at 19:00 in the evening), and weekends are always off-peak.\n\nPeak windows are Monday to Friday, 06:30 to 09:30 and 16:00 to 19:00. Same trains either side, just a few quid lighter outside the window.",
                "explore.fares.dialog.body.offpeak":     "Right now London’s letting you off easy: every Tube tap is at the off-peak rate.\n\nPeak fares only apply Monday to Friday, 06:30 to 09:30 and 16:00 to 19:00. Weekends and bank holidays are off-peak all day. Same trains, less money. Stationly approves.",
                "explore.fares.dialog.link":             "See TfL fares",
                "explore.fares.dialog.dismiss":          "Got it",
                "explore.fares.tflUrl":                  "https://tfl.gov.uk/fares/find-fares/tube-and-rail-fares",
                // CSV of YYYY-MM-DD dates (UK bank holidays — England & Wales).
                // On these dates the Fares card stays Off-Peak all day. The Android
                // client carries the same list as a baked-in fallback so accuracy
                // doesn't depend on a fresh config fetch; the remote value wins when
                // populated. The list lives in utils/bankHolidays.ts (the National
                // Rail timetable import reads it too); top it up there once a year.
                "explore.fares.bankHolidays":            BANK_HOLIDAYS_EW.join(","),
                // Top bar
                "topbar.live_label":          "Live Network",
                // Board card status row — always visible to keep board size
                // stable; shows real line status when available, "Good Service"
                // as the default. The "we have no data right now" cases live
                // in the board.fallback.* family below and render inside the
                // dot-matrix rows themselves on home / dream / widget.
                "board.status_label":         "Status",
                "board.status_failed_label":  "Status unavailable. Pull down to retry",
                "board.good_service_label":   "Good Service",      // default when no lineStatus has arrived yet
                // ── Board fallback panel (unified across home / dream / widget) ──
                // Title + detail surface in the empty-board slot when there's
                // nothing to render. Detection happens client-side; only the
                // copy + thresholds are server-driven.
                // Copy is kept tight (≤ ~30 chars per line) so it fits one
                // line on a ~260dp widget cell without truncation. Anything
                // longer would clip with "..." on widget row width.
                "board.fallback.offline.title":          "Offline",
                "board.fallback.offline.detail":         "Catching up when you’re back",
                "board.fallback.signal_lost.title":      "Live updates paused",
                "board.fallback.signal_lost.detail":     "Last refresh {age} ago",            // {age} placeholder
                "board.fallback.late_night.title":       "Service ended for tonight",
                "board.fallback.late_night.detail":      "Back in the morning",
                "board.fallback.early_morning.title":    "Service starting soon",
                "board.fallback.early_morning.detail":   "First departures incoming",
                "board.fallback.no_upcoming.title":      "Nothing departing right now",
                "board.fallback.no_upcoming.detail":     "Watching for the next one",
                "board.fallback.connecting.title":       "Connecting",
                "board.fallback.connecting.detail":      "Live data starting up",
                // DISRUPTED: title is normally the live TfL severity (e.g.
                // "Part Closure", "Severe Delays"); these defaults only kick
                // in if TfL sends back blank severity text. `\n` in detail
                // splits across two rows in the client.
                "board.fallback.disrupted.title":        "Service disrupted",
                "board.fallback.disrupted.detail":       "No departures expected here\nWe’ll update as things change",
                // Tunable thresholds (string-encoded for the homeConfig flat map)
                "board.fallback.signalLostMin":          "6",          // minutes since last FCM before "Live updates paused"
                "board.fallback.lateNightStart":        "00:00",       // start of "ended for tonight" window (Europe/London)
                "board.fallback.lateNightEnd":         "04:30",        // late night → early morning cutoff
                "board.fallback.earlyMorningEnd":      "06:00",        // early morning → "no upcoming" cutoff

                // National Rail's quiet boards (the app's RailQuiet). A rail row is a
                // clock time, so a board holding only the morning's trains says so
                // in words; and it says how far ahead it knows the board is complete
                // (coversUntil, CONTRACT §4). {time} is "04:52", {span} "3h 40m",
                // {hours} a whole number. Widget lines: at most 30 characters.
                "board.rail.wait":                     "No trains until {time}",
                "board.rail.away":                     "{span} away",
                "board.rail.night":                    "No more trains tonight",
                "board.rail.none":                     "No trains in the next {hours} hours",
                "board.rail.none_hour":                "No trains in the next hour",
                "board.rail.next":                     "The next one will show here",
                // National Rail switched off (nationalRail.enabled): the board says so
                // and keeps the station (app RailCopy.empty).
                "board.rail.paused":                   "Live train times paused",
                "board.rail.paused_detail":            "Your station is saved",
                // The train sheet (tap a train on a rail board; app RailBoardCard
                // TrainDetailSheet and RailCopy). {station}, {route}, {line},
                // {span} ("3h 40m"), {time} ("18:28"), {minutes}, {platform} and
                // {count} are filled in by the app.
                "rail.sheet.from":                     "From {station}",
                "rail.sheet.via":                      "via {route}",
                "rail.sheet.line_train":               "{line} train",
                "rail.sheet.uncertain":                "This estimate may change.",
                "rail.sheet.platform":                 "Platform",
                "rail.sheet.tbc":                      "TBC",
                "rail.sheet.leaves":                   "Leaves",
                // A delayed train with no new time: its timetabled time, called that.
                "rail.sheet.timetabled":               "Timetabled",
                "rail.sheet.coaches":                  "Coaches",
                "rail.sheet.coach_one_spoken":         "1 coach",
                "rail.sheet.coaches_spoken":           "{count} coaches",
                "rail.sheet.leaves_cancelled":         "Cancelled",
                "rail.sheet.leaves_in":                "in {span}",
                "rail.sheet.leaves_due":               "Due now",
                "rail.sheet.calling_at":               "Calling at",
                "rail.sheet.journey":                  "Journey",
                "rail.sheet.stops_one":                "1 stop",
                "rail.sheet.stops":                    "{count} stops",
                "rail.sheet.loop":                     "Runs in a loop and returns here",
                "rail.sheet.departs_here":             "Departs here",
                "rail.sheet.no_longer_stops":          "No longer stops here",
                "rail.sheet.your_stop":                "Your stop",
                "rail.sheet.departed":                 "Departed",
                "rail.sheet.on_the_way":               "{count} stops on the way",
                "rail.sheet.more_stop_one":            "1 more stop",
                "rail.sheet.more_stops":               "{count} more stops",
                "rail.sheet.show_every_stop":          "Show every stop",
                "rail.sheet.bus":                      "Replacement bus",
                "rail.sheet.ferry":                    "Ferry",
                "rail.sheet.platform_line":            "Platform {platform}",
                "rail.sheet.platform_none":            "Platform not announced yet",
                "rail.sheet.status.cancelled":         "Cancelled",
                "rail.sheet.status.on_time":           "On time",
                // The board's own word, and no time where none is known (UX review, 2026-12-25).
                "rail.sheet.status.delayed":           "Delayed, no new time yet",
                "rail.sheet.status.expected":          "Expected {time}",
                "rail.sheet.status.expected_late":     "Expected {time}, {minutes} min late",
                "rail.sheet.status.no_report":         "No live report",
                "rail.sheet.stale":                    "Live times paused. Showing the timetable.",
                // Picker, rail station step and destination step (app SelectionScreen).
                "selection.nearby.retry":              "Find stations near me",
                "selection.rail.dest.none":            "No trains in the next few hours, so nothing to suggest yet. Search for the station you are going to.",
                "selection.rail.dest.search":          "Search for the station you are going to.",
                // Android widget settings, "How it moves" (WidgetPagingPicker.kt).
                // {pages} names the pages ("Thameslink and EMR"), {count} counts
                // them, {seconds} is the served turn time (board.widget.turnMs).
                "widget.paging.title":                 "How it moves",
                "widget.paging.itself":                "By itself",
                "widget.paging.arrows":                "With arrows",
                "widget.paging.list":                  "By scrolling",
                "widget.paging.count":                 "{count} pages",
                "widget.paging.list.rail":             "Every train in one list, soonest first. Scroll inside the widget for later ones.",
                "widget.paging.list.tfl":              "Every platform in one list. Scroll inside the widget for the rest.",
                "widget.paging.companies_hint":        "To see only some operators, choose them under \"Operators\" in this station's settings in the app.",
                "widget.paging.itself.one":            "There is one page here, so it stays still.",
                "widget.paging.itself.any":            "One page at a time, {seconds} seconds each. The arrows still work.",
                "widget.paging.itself.named":          "{pages} take turns, {seconds} seconds each. The arrows still work.",
                "widget.paging.arrows.one":            "There is one page here, so it has no arrows.",
                "widget.paging.arrows.any":            "One page at a time. Tap an arrow to change it.",
                "widget.paging.arrows.named":          "{pages}, one at a time. Tap an arrow to change it.",
                // National Rail station settings (app StationSettingsScreen, rail
                // part). {count} a number, {company} a company's name ("the
                // Elizabeth line"), {min} minutes. The app holds the same words.
                "rail.settings.dest.title":            "Where you're going",
                "rail.settings.dest.all":              "All departures",
                // The "Going to" row's value (2026-12-24): the places alone.
                "rail.settings.dest.anywhere":         "Anywhere",
                "rail.settings.dest.ends_at":          "Ends at {places}",
                // "Where are you going?": the note above the choices at a busy or mixed station.
                "rail.dest.busy":                      "Busy station: {trains} trains in the next 2 hours. Pick where you're going for a clearer board.",
                "rail.dest.busy_companies":            "Busy station: {trains} trains in the next 2 hours from {companies} operators. Pick where you're going for a clearer board.",
                "rail.dest.mixed":                     "Trains from {companies} operators leave here. Pick where you're going for a clearer board.",
                "rail.dest.no_direct":                 "No direct trains from {from}",
                "rail.dest.not_seen":                  "No direct train from {from} seen yet",
                // How often trains go to a destination, under its name: next to
                // the busiest place trains from here go, never a share of all
                // trains (the counts are a ranking). Words, not a three-bar mark
                // that read as phone signal (owner, 2026-12-25).
                "rail.dest.level.3":                   "Lots of trains",
                "rail.dest.level.2":                   "Some trains",
                "rail.dest.level.1":                   "Fewer trains",
                // The marks beside a station's name, spoken.
                "rail.station.badge.airport":          "Airport",
                "rail.station.badge.ferry":            "Ferry port",
                "rail.dest.top_label":                 "Where trains from here go most",
                // "Where are you going?" suggestions after the product and design
                // review (2026-12-25): one list, big stations to change at first,
                // each row "RDG · 34 mi from PAD · Lots of trains" (a straight line
                // from the station being set up, never "by rail").
                "rail.dest.popular_label":             "Popular from here",
                "rail.dest.more":                      "Show {count} more",
                "rail.dest.distance_from":             "{distance} from {code}",
                "rail.dest.distance_spoken":           "{distance} from {station}",
                "rail.dest.none_yet":                  "No suggestions yet. Search for any station.",
                "rail.dest.all_sub":                   "Every train, like the station board",
                // Deleting a station: "the app", since "home screen" is where the
                // phone keeps its widgets (UX review, 2026-12-25).
                // Setup's last button when the station already has a board.
                "selection.cta.save":                  "Save changes",
                "selection.saving.edit":     "Saving your changes",
                // What a screen reader says for every search field's clear button.
                "search.clear":              "Clear search",
                "settings.delete.row_sub":   "Removes its board. You can add it back any time.",
                "settings.delete.row_sub_many": "Removes all {count} boards. You can add them back any time.",
                "settings.delete.body_one":            "Its board is removed from the app. You can add it back any time.",
                "settings.delete.body_many":           "All {count} boards are removed from the app. You can add them back any time.",
                "rail.dest.live_label":                "Popular from here right now",
                "rail.dest.frequent_label":            "Most frequent from here",
                "rail.settings.dest.subtitle":         "Every train, or only the ones calling where you're going",
                // The held board over a rail station's settings (StationSettingsScreen
                // PreviewHeading), and the page's last control, on every station.
                "rail.settings.preview.label":         "Preview",
                "rail.settings.preview.expand":        "See the whole board",
                "settings.done":                       "Done",
                "settings.saved":                      "Saved",
                // "pinned" holds Done under every station's settings page, one tap
                // from anywhere in it; "end" puts it back after Delete.
                "settings.done.placement":             "pinned",
                // The page's two groups (2026-12-24 redesign) and their rows.
                "rail.settings.group.trains":          "Which trains",
                "rail.settings.group.board":           "The board",
                "rail.settings.dest.label":            "Going to",
                "rail.settings.companies.label":       "Operators",
                "rail.settings.companies.choose":      "Choose",
                "rail.settings.companies.caption_all": "Every operator that runs here. Choose to keep only the trains you take, like just {company}.",
                "rail.settings.companies.caption_all_plain": "Every operator that runs here. Choose to keep only the trains you take.",
                "rail.settings.companies.caption_choose": "Tap the operators you travel with. Until you pick one, every train shows.",
                "rail.settings.companies.caption_picked": "Only the operators you picked. Tap one to add it or take it off.",
                "rail.settings.each_way.value":        "Up to {count}",
                "rail.settings.pages.label":           "Operators shown as",
                "rail.settings.companies.title":       "Trains to show",
                "rail.settings.companies.all":         "All trains",
                "rail.settings.companies.all_sub":     "Every operator that runs here",
                "rail.settings.companies.none_now":    "No trains on the board right now",
                "rail.settings.companies.one_now":     "1 train on the board now",
                "rail.settings.companies.many_now":    "{count} trains on the board now",
                "rail.settings.companies.pick_example": "Pick the trains you take, like just {company}, and this board shows only those.",
                "rail.settings.companies.pick":        "Pick the trains you take and this board shows only those.",
                "rail.settings.companies.picked":      "This board shows only the trains you picked. Pick All trains to see every one again.",
                "rail.settings.walk.title":            "Time to get here",
                "rail.settings.walk.title_set":        "{min} min to get here",
                "rail.settings.walk.off":              "Off",
                "rail.settings.walk.value":            "{min} minutes",
                "rail.settings.walk.caption_off":      "Every train shows. Set how long it takes you to get here, and trains you would miss come off the board.",
                "rail.settings.walk.caption_on":       "Trains leaving in under {min} min come off the board, the widget and the screensaver, so the first one you see is one you can catch.",
                "rail.settings.lead.title":            "Next train",
                "rail.settings.lead.large":            "Large",
                "rail.settings.lead.list":             "In the list",
                "rail.settings.lead.large_caption":    "The next train leads in bold, with its stops scrolling under it.",
                "rail.settings.lead.list_caption":     "Every train is one row. The strip at the bottom says where the next one calls.",
                "rail.settings.each_way.title":        "Up to {count} trains each way",
                "rail.settings.each_way.label":        "Trains each way",
                "rail.settings.each_way.caption":      "The next train counts as one. More looks further ahead, fewer keeps the board short.",
                "rail.settings.pages.title":           "Train operators",
                "rail.settings.pages.tabs":            "Tabs",
                "rail.settings.pages.pages":           "Pages",
                "rail.settings.pages.tabs_caption":    "Tap an operator on the board to see only its trains.",
                "rail.settings.pages.pages_caption":   "The board turns through each operator every 10 seconds, like a station display.",
                // The switch that replaced "Tabs | Pages" (2026-12-24).
                "rail.settings.pages.toggle":          "Show each operator in turn",
                "rail.settings.pages.caption_on":      "The board turns to each operator every 10 seconds, like a station display.",
                "rail.settings.pages.caption_off":     "The board stays on All. Tap an operator above it to see just its trains.",
                // The company plates above a rail board, for VoiceOver and TalkBack.
                "rail.board.tab.all":                  "All operators",
                "rail.board.tab.spoken":               "{name}, {count} trains",
                "rail.board.tab.spoken_one":           "{name}, 1 train",

                // ── Board policy ───────────────────────────────────────────────
                //
                // How the countdown behaves, as opposed to what it says. The
                // client mirrors these in `core/config/BoardPolicy.kt`, which is
                // also where each number is argued; it CLAMPS every one of them
                // on read, so a typo here moves a value to the edge of a
                // sensible range rather than to whatever was typed.
                //
                // These reach the iOS widget too — the app republishes them into
                // its App Group alongside the fallback copy above, because the
                // extension never calls the network.
                //
                // Two rules worth knowing before editing:
                //  · `departedLabel` sizes the ETA column, which is what the
                //    destination truncates against. Four characters is why it
                //    reads "Gone" and not "Departed"; the client caps it at six.
                //  · `freshMs` and `retentionMinAgeMs` are the same number on
                //    purpose — the footer going grey and the rows going "Gone"
                //    are one statement about one payload. Set `freshMs` alone
                //    and the client moves retention with it. Set both to mean
                //    them differently.
                "board.tick.departedGraceMs":     "30000",   // ms a departed train stays up (tube dwell)
                "board.tick.retentionMinAgeMs":   "60000",   // payload age before departed rows are HELD not dropped
                "board.tick.departedLabel":       "Gone",    // what a held row reads
                "board.tick.rowReserve":          "10",      // rows per platform written at ingest, not what is drawn
                "board.stale.freshMs":            "60000",   // "ago" chronometer: amber → grey
                "board.stale.staleMs":           "180000",   // "ago" chronometer: grey → red
                // National Rail on the home-screen widgets: how old their data may be
                // before a train stops saying "On time" or "Exp 07:58" (app
                // BoardPolicy.railWidgetStatusMaxAgeMs; 1 to 30 minutes). The iPhone's
                // widget is updated every 10 to 15 minutes, so the home board's 5
                // emptied its status column for half of every gap (2026-12-24).
                // 25 min since 2026-12-26, with the home board's own limit: the Syncer
                // checks a rail board every 2 to 10 minutes and sends an unchanged one
                // to phones only every 15 (owner: "trains are not like TfL").
                "board.rail.widgetStatusMaxAgeMs": "1500000", // 25 min
                "board.rail.statusMaxAgeMs":       "1500000", // 25 min
                // When a passed train leaves a rail board: the feed decides for
                // this long after a sync, then the clock, this long after the
                // train's time (app BoardPolicy.railFeedTrustMs and
                // railStaleDepartedGraceMs). Served at the apps' own defaults, so
                // nothing changes until tuned (StationlyUI PR #126 review).
                "board.rail.feedTrustMs":          "150000", // 2.5 min
                "board.rail.staleDepartedGraceMs": "120000", // 2 min
                // National Rail's own "ago" ladder, for the same reason: TfL's 1 and 3
                // minutes would show a healthy rail board grey, then red.
                "board.rail.freshMs":              "900000",  // 15 min: amber → grey
                "board.rail.staleMs":              "2400000", // 40 min: grey → red (a board with no trains is checked every 30)
                "board.hero.urgency_min":          "1",      // minutes <= this triggers urgent hero border/pulse
                "selection.dropdown.cache_ttl_ms": "86400000", // 24h dropdown options cache TTL
                "station.route_text.max_age_ms":   "1209600000", // 14d route text cache max age before re-resolve
                // When a direction's name last changed (a platform sign learned or
                // corrected; DirectionSignService). Boards and cached picker lists
                // resolved before it are re-resolved, so a corrected "Westbound"
                // reaches boards saved with the old word.
                "station.route_text.valid_after_ms": String(DirectionSignService.labelsChangedAtMs()),
                "support.fetch.min_interval_ms":   "60000",  // 60s min interval between support status fetches
                "explore.fares.max_days_to_peak":  "14",     // 14d max forward walk for next peak fare window
                "weather.refresh_interval_ms":     "1800000", // 30 min weather station poll interval

                // ── Limits and quotas ─────────────────────────────────────────
                //
                // TWO limits, and there is deliberately no third. Clamped on
                // client-side read via BoardPolicyStore.
                //
                // A per-station ceiling counted in (line, direction) ROWS was
                // served here briefly and is gone. A line runs inbound and
                // outbound and nothing else, so the line limit already bounds a
                // station card at twice itself; a row ceiling could only ever
                // fire FIRST, refusing three lines with both ways ticked — a
                // board the line limit calls legal.
                //
                // DELETED rather than left dormant. It is live on staging (this
                // file was deployed from a dirty tree), but the additive-only
                // rule protects keys a SHIPPED client reads: Android is frozen
                // at versionCode 2 and predates these keys, and iOS has never
                // been released. Staging is not "shipped". Removing them here
                // and deploying takes them off staging too, which is the point.
                "limits.boards.max":             "4",
                "limits.boards.reached.title":   "Station limit reached",
                "limits.boards.reached.message": "You can keep up to 4 stations. Delete one to add another.",
                "limits.boards.reached.cta":     "Got it",
                "limits.lines_per_board.max":    "4",
                "limits.lines.reached.title":    "Line limit reached",
                "limits.lines.reached.message":  "You can pick up to 4 lines at a station. Untick one to choose another.",

                // ── Explore, board hero, empty state, dream ───────────────────
                //
                // Restored 2026-08-30 after a regex edit removed them: the
                // replacement that introduced `LineSeverityService` matched from a
                // comment that sat ABOVE this whole block, so a `.*?` intended to
                // span one key spanned thirty-seven.
                //
                // Values recovered from the deployed staging payload, which was the
                // only remaining record — the file was uncommitted at the time. The
                // `--check` guard in `scripts/sdui_keys.py` exists to catch exactly
                // this and would have, had it not been run AFTER a regenerate, which
                // makes it compare the payload against a record just written from
                // that same payload. It now reads the COMMITTED inventory from git
                // instead, so the order of the two commands no longer matters.
                "board.hero.min_label": "min",
                "board.hero.no_departures": "No departures reported yet",
                "dream.settings.start": "Start screensaver",
                "empty.hint": "Tube · Bus · DLR · Overground · Elizabeth line",
                "explore.fares.offpeak.subtitle_short": "Until ",
                "explore.fares.peak.subtitle_short": "Until ",
                "explore.fares.sheet.heading": "Fares",
                "explore.fares.sheet.note.offpeak": "Weekends and bank holidays stay off-peak all day, whatever the clock says.",
                "explore.fares.sheet.note.peak": "Same trains either side of the window, just a few quid lighter once it passes.",
                "explore.fares.sheet.title.offpeak": "You're riding cheap",
                "explore.fares.sheet.title.peak": "You're paying peak",
                "explore.fares.sheet.until": "Until {t}",
                "explore.fares.sheet.window.am": "Morning peak",
                "explore.fares.sheet.window.pm": "Evening peak",
                "explore.fares.sheet.window.weekend": "Weekends",
                "explore.fares.sheet.window.weekend_value": "Off-peak all day",
                // National Rail's peak (owner, 2026-12-25: "make it detailed for National
                // Rail as well"). The card of a home of rail stations only, and a section
                // of the sheet beside TfL's. No one national rule exists, so it names
                // London for the evening and says routes differ. See the app's RailFares.kt.
                "explore.fares.rail.peak.title": "Peak",
                "explore.fares.rail.offpeak.title": "Off-Peak",
                "explore.fares.rail.evening.title": "Evening Peak",
                "explore.fares.rail.evening.subtitle": "Leaving London",
                "explore.fares.rail.allday.subtitle": "All day today",
                "explore.fares.rail.sheet.heading": "National Rail",
                "explore.fares.rail.sheet.title.peak": "Peak on most routes",
                "explore.fares.rail.sheet.title.evening": "Peak if you're leaving London",
                "explore.fares.rail.sheet.title.offpeak": "Off-peak on most routes",
                "explore.fares.rail.sheet.title.allday": "Off-peak all day",
                "explore.fares.rail.sheet.evening_now": "Leaving London until {t}",
                "explore.fares.rail.sheet.peak_again": "Peak again {t}",
                "explore.fares.rail.window.am": "Weekday mornings",
                "explore.fares.rail.window.am_value": "Peak until {t}",
                "explore.fares.rail.window.pm": "Leaving London",
                "explore.fares.rail.window.weekend": "Weekends, bank holidays",
                "explore.fares.rail.window.scotrail": "ScotRail",
                "explore.fares.rail.window.scotrail_value": "No peak fares",
                "explore.fares.rail.sheet.note": "Each route sets its own times, so check your ticket. What counts is when each train you catch leaves.",
                "explore.fares.rail.link": "Check peak times",
                "explore.fares.rail.url": "https://www.nationalrail.co.uk/peak/",
                // National Rail stations, on the same card and sheet
                // (app RailNetwork.kt). An app too old for them ignores them.
                "explore.rail.card.at_all": "At all {n} stations",
                "explore.rail.card.at_both": "At both stations",
                "explore.rail.card.at_one": "At {station}",
                "explore.rail.card.at_some": "At {n} of {total} stations",
                "explore.rail.card.cancelled": "Cancellations",
                "explore.rail.card.good": "Trains running well",
                "explore.rail.card.late": "Trains delayed",
                "explore.rail.card.loading": "Checking trains",
                "explore.rail.card.loading_sub": "From National Rail",
                "explore.rail.card.paused": "Train times paused",
                "explore.rail.card.paused_sub": "Your stations are saved",
                "explore.rail.sheet.paused": "Live train times are paused for now. Your stations are saved.",
                "explore.rail.sheet.paused_station": "Live times paused",
                "explore.rail.sheet.basis": "From the trains on your boards now. Late is 5 minutes or more.",
                "explore.rail.sheet.cancelled": "{n} cancelled",
                "explore.rail.sheet.cancelled_of": "{n} of {total} trains cancelled",
                "explore.rail.sheet.good": "Trains are running well.",
                "explore.rail.sheet.late": "{n} of {total} trains late",
                "explore.rail.sheet.link": "See full status on National Rail",
                "explore.rail.sheet.on_time": "All {total} trains on time or close to it",
                "explore.rail.sheet.section": "National Rail",
                "explore.rail.sheet.unknown": "No live trains to go by yet",
                "explore.rail.statusUrl": "https://www.nationalrail.co.uk/status-and-disruptions/",
                "explore.status.card.affected": "{n} lines affected",
                "explore.status.card.affected_tfl": "{n} TfL lines affected",
                "explore.status.card.loading": "Checking lines",
                "explore.status.card.loading_sub": "Fetching from TfL",
                "explore.status.count.blocked": "{n} closed",
                "explore.status.count.delayed": "{n} delayed",
                "explore.status.count.other": "{n} with notices",
                "explore.status.dialog.body.disrupted": "Here's the live picture from TfL across the lines you follow.",
                "explore.status.dialog.body.good": "Every line you're watching is on time. We'll flag changes the moment TfL does.",
                "explore.status.dialog.dismiss": "Got it",
                "explore.status.dialog.title.good": "All running normally",
                "explore.status.sheet.body.empty": "Add a station and we'll keep an eye on its lines.",
                "explore.status.sheet.body.good": "Good service on all {n} lines you follow. Nothing to do.",
                "explore.status.sheet.good_count": "{n} more running normally",
                "explore.status.sheet.heading": "Network status",
                "explore.status.sheet.link": "See full status on TfL",
                "explore.status.sheet.title.empty": "Nothing to watch yet",
                "explore.status.sheet.title.good": "All clear.",
                "explore.status.sheet.title.many": "{n} of your {total} lines are affected",
                "explore.status.sheet.title.one": "One line needs a look",
                "explore.status.tflUrl": "https://tfl.gov.uk/tube-dlr-overground/status/",

                // TfL severity vocabulary — ORDER, TONE and DISPLAY NAMES, all
                // generated from one table so the three can never disagree. See
                // `lineSeverityService.ts`, which is also where the argument for
                // each tone lives.
                //
                // This block used to be a hand-written order list here, a display
                // map in the iOS client, and a red-set in shared Kotlin: three
                // enumerations of one vocabulary, in two languages, that TfL could
                // desynchronise at any time.
                ...LineSeverityService.homeConfigKeys(),

                // ── Line-status alerts: every rule served, none compiled ─────
                //
                // v1 decided on the device whether a status change became a
                // notification, with the rules compiled in, and could not be
                // quietened without a release. See notificationPolicyService.ts.
                ...NotificationPolicyService.homeConfigKeys(),

                // ── Feature flags for this platform: flag.* = "true"/"false" ──
                ...FeatureFlagService.homeConfigKeys(platform, process.env, uid),

                // ── TfL colour palette ────────────────────────────────────────
                //
                // Brand hex per line, per-theme legibility overrides, and the
                // roundel tint per mode. One table in `linePaletteService.ts`,
                // four key families out of it, replacing four hand-synced copies
                // across two languages and two repos.
                //
                // `line.color.dark.northern` is the one worth understanding: the
                // brand colour is pure black, which is invisible on a near-black
                // departure board. Two surfaces wanting different answers is why
                // this is a base palette plus overrides rather than one flat map.
                ...LinePaletteService.homeConfigKeys(),
                // ── Auth: what the sign-in flow says when something fails ─────
                //
                // Seeded 2026-08-30 from the client's own fallbacks, so the first
                // deploy of these renders identical words. See `AuthStrings.kt`.
                //
                // ## The wording is ours, the MAPPING is not
                // Which Firebase code means "wrong password" is a fact about
                // Firebase, and the client keeps that decision. Nothing here can
                // re-point `wrong-password` at the "no such account" line, because
                // a server able to do that could only make the app lie about what
                // just happened. These keys change the sentence, never which
                // sentence applies.
                //
                // ## Why these before any other copy
                // Error text is the copy most likely to be wrong on the first
                // guess and the only copy whose reader is already stuck. It was
                // also the copy that needed an App Store release to fix.
                //
                // A blank value here is treated as ABSENT, not honoured — an empty
                // error box on the screen where someone is already stuck is worse
                // than wording nobody has got round to improving.
                "auth.error.wrong_password":      "Incorrect email or password. Try again or reset your password.",
                "auth.error.user_not_found":      "No account found with this email. Create an account to get started.",
                "auth.error.email_in_use":        "This email is already registered. Sign in instead.",
                "auth.error.weak_password":       "Please use a stronger password (at least 6 characters).",
                "auth.error.too_many_requests":   "Too many failed attempts. Please wait a moment and try again.",
                "auth.error.no_network":          "No internet connection. Check your connection and try again.",
                "auth.error.generic":             "Something went wrong. Please try again.",

                // Reaching us at all. `sync_rollback` is deliberately separate from
                // `backend_unreachable`: the credentials were correct and the client
                // has already signed back out, so telling someone "could not connect"
                // alone invites them to retype a password that was never the problem.
                "auth.error.backend_unreachable": "Could not connect to Stationly servers.",
                "auth.error.sync_rollback":       "We couldn't reach our servers to finish signing you in. Please check your connection and try again.",

                // Password reset
                "auth.error.reset_email_required": "Enter your email to receive a reset link.",
                "auth.error.reset_send_failed":    "Could not send reset link. Please try again.",
                "auth.error.reset_link_invalid":   "Invalid reset link",
                "auth.error.reset_link_expired":   "This reset link has expired. Please request a new one.",
                "auth.error.reset_failed":         "Could not reset password. Please try again.",

                // Email verification
                "auth.error.session_expired":   "Your session expired. Please sign in again.",
                "auth.error.still_unverified":  "Still not verified. Tap the link in the email and try again.",
                "auth.error.resend_failed":     "Couldn't resend right now. Please try again in a minute.",

                // Raised when an account was deleted from another device. Not an
                // error the user caused, which is why it reads as an explanation.
                "auth.notice.account_removed": "Your account was deleted on another device, so you've been signed out here.",

                // The password RULE, not just its wording. `{n}` is substituted
                // client-side from the value below, so the two can never disagree.
                //
                // The client floors this at six whatever is sent, because Firebase
                // enforces six: a lower value here would have the form accept a
                // password and the network then reject it as too short, which is the
                // form contradicting itself in front of the user.
                "auth.password.min_length":       "6",
                "auth.error.password_too_short":  "Password must be at least {n} characters",

                // ── Auth: the verify-your-email screen ────────────────────────
                //
                // Eight keys the client has read since it was written, through a
                // local `str()` helper, and which nothing ever sent. They were
                // missed by the first audit sweep for the same reason: a matcher
                // looking for `strings["k"]` cannot see a key passed to a helper.
                // See `scripts/sdui_keys.py`, which now looks for the key rather
                // than the call.
                //
                // `{s}` is the live countdown, substituted client-side each second.
                "auth.verify.title":            "Check your inbox",
                "auth.verify.subtitle":         "We sent a verification link to",
                "auth.verify.body":             "Tap the link in the email, then come back here and tap \"I've verified\".",
                "auth.verify.open_email":       "Open email app",
                "auth.verify.confirm":          "I've verified",
                "auth.verify.resend":           "Resend email",
                "auth.verify.resend_cooldown":  "Resend email in {s}s",
                "auth.verify.different_email":  "Use a different email",

                // How long the resend button stays disabled. A rate limit, not a
                // feel decision: it exists to keep someone from hammering the send
                // endpoint, and the right number is whatever the mail provider will
                // tolerate — which is learned in production, not guessed here.
                "auth.verify.resend_cooldown_sec": "60",

                // ── Widget: the four "no board at all" states ─────────────────
                //
                // Distinct from the `board.fallback.*` family above. Those cover a
                // board that EXISTS and is empty ("Service ended for tonight").
                // These cover a widget with no board: signed out, no stations,
                // never configured, or configured for a station since removed.
                //
                // They are the messages a CONFUSED user reads. Every other string
                // on the widget is seen by someone whose widget works; these are
                // seen by someone staring at a blank panel who has to be told, in
                // about six words, which of four different things to do.
                //
                // The app republishes them into the App Group with the rest of the
                // widget's table — the extension never fetches anything.
                //
                // Three rules produced this wording, and they are worth keeping if
                // you retune it:
                //  · No apology, no alarm. `needs_station` is a SETUP step, not an
                //    error, and it can surface on several widgets at once (adding a
                //    first station un-masks every stale configuration together),
                //    which is exactly when alarmed wording reads as a broken app.
                //  · Name the whole gesture. Touch-and-hold alone only opens the
                //    jiggle menu; someone who has never configured a widget has no
                //    reason to know there is a second step.
                //  · Use the phone's words. "Touch and hold", not "long press";
                //    "Edit Widget" exactly as the menu spells it.
                //
                // `removed.title` is a FALLBACK only: normally the removed
                // station's own name takes that slot, because it is what tells the
                // user which of several widgets needs attention without opening any
                // of them.
                //
                // ANDROID gets its own details. Its widget can act, so every
                // state is a short tap (≤30 chars, the widget budget) and the
                // tap lands where the fix is (`WidgetEmptyState.kt`). An iOS
                // gesture on an Android widget is an instruction nobody can
                // follow. v1 Android never read these keys, so this is additive.
                "widget.state.signed_out.title":     "Signed out",
                "widget.state.signed_out.detail":    isAndroid ? "Tap to sign in" : "Open Stationly to sign in",
                "widget.state.no_stations.title":    "No stations yet",
                "widget.state.no_stations.detail":   isAndroid ? "Tap to add your first station" : "Open Stationly to add one",
                "widget.state.needs_station.title":  "Choose a station",
                "widget.state.needs_station.detail": isAndroid ? "Tap to choose one" : "Touch and hold, then tap Edit Widget",
                "widget.state.removed.title":        "Station removed",
                "widget.state.removed.detail":       isAndroid ? "Tap to choose another" : "Not in your stations. Touch and hold, then tap Edit Widget",

                // ── Force-update gate (LEGACY — Android binary only) ───────────
                //
                // These two keys are read by the Android build that is already in
                // the Play Store, so under the additive rule they can never be
                // removed or given a new meaning. `app.storeUrl` is a Play URL
                // and there is no platform branching on this endpoint, which is
                // exactly the bug: an iPhone tapping "Update Now" landed on
                // Google Play.
                //
                // The real policy now lives at GET /sdui/app/release-policy
                // (AppReleaseService) — per platform, two thresholds, enforced
                // server-side by versionGateMiddleware. New clients read that.
                // These stay frozen at the floor so the shipped Android binary
                // never sees a nudge it cannot act on.
                "app.minVersion": "1.0",
                "app.storeUrl":   "https://play.google.com/store/apps/details?id=com.stationly.mobile",
                // Platform-correct store links, additive. Read by clients that
                // predate the structured endpoint but postdate this key; also
                // the offline fallback for the blocking screen's CTA.
                "app.ios.storeUrl":    "itms-apps://apps.apple.com/app/id0000000000",
                "app.ios.storeUrlWeb": "https://apps.apple.com/app/id0000000000",
                "app.update.title":   "New update available",
                "app.update.message": "Update Stationly for the latest features and improvements.",
                "app.update.cta":     "Update Now",
                "app.update.dismiss": "Maybe Later",
                // ── Station label templates (widget + fullscreen dream) ───────
                // Drives the line-prefix shown on platform-header rows
                // ("Piccadilly: Platform 1", "Bus 39: …", "DLR: …").
                // Client substitutes {line} with the formatted line name; bus
                // line ids get uppercased so "n30" → "N30". Mode-specific
                // templates win over `default`.
                "station.label.bus":             "Bus {line}",
                "station.label.dlr":             "DLR",
                "station.label.elizabeth":       "Elizabeth",
                "station.label.elizabeth-line":  "Elizabeth",
                "station.label.default":         "{line}",       // tube, overground, tram, national-rail, …
                // Mode display names — used in the line-status dialog and
                // anywhere we need a human-readable mode string. Add a key
                // for any new TfL mode we start supporting.
                "station.mode.tube":             "Tube",
                "station.mode.overground":       "Overground",
                "station.mode.dlr":              "DLR",
                "station.mode.elizabeth":        "Elizabeth line",
                "station.mode.elizabeth-line":   "Elizabeth line",
                "station.mode.tram":             "Tram",
                "station.mode.national-rail":    "National Rail",
                "station.mode.bus":              "Bus",
                "station.mode.river-bus":        "River Bus",
                "station.mode.cable-car":        "Cable Car",
                // ── Home promo banners (widget + screensaver) ─────────────────
                // Each has a `show` master switch so we can kill the banner
                // server-side if it ever feels noisy. Defaults still ship on
                // the client for offline first-launch safety.
                "home.promo.widget.show":        "true",
                "home.promo.widget.title":       "Add a home screen widget",
                "home.promo.widget.subtitle":    "Pin your live board for one-tap glances, no need to open the app",
                "home.promo.widget.cta":         "Add",
                "home.promo.dream.show":         "true",
                "home.promo.dream.title":        "Set as Screensaver",
                "home.promo.dream.subtitle":     "Live departures when docked or charging",
                "home.promo.dream.cta":          "Set up",
                // Notification-permission denied banner — surfaces when the
                // user has been asked for POST_NOTIFICATIONS and denied (or
                // toggled it off later in system Settings). Without this nudge
                // every line-status auto-alert silently no-ops inside
                // NotificationDispatcher. Same `show` kill-switch shape as the
                // promo banners above so it can be suppressed server-side.
                "home.notif_denied.show":        "true",
                "home.notif_denied.title":       "Turn on notifications",
                "home.notif_denied.subtitle":    "Stationly can alert you when your line has delays, closures, or recovers.",
                "home.notif_denied.cta":         "Enable",
                // ── Dream settings screen ─────────────────────────────────────
                // Labels for the Daydream configuration activity launched
                // from system Settings → Display → Screen saver.
                "dream.settings.title":                            "Screensaver",
                "dream.settings.section.layout":                   "Layout",
                "dream.settings.section.theme":                    "Theme",
                "dream.settings.section.clock":                    "Clock style",
                "dream.settings.section.station":                  "Station to display",
                "dream.settings.layout.clock_and_board.name":      "Clock + Board",
                "dream.settings.layout.clock_and_board.desc":      "Big clock with departure board alongside",
                "dream.settings.layout.fullscreen_board.name":     "Fullscreen Board",
                "dream.settings.layout.fullscreen_board.desc":     "Just the departure board, filling the screen",
                "dream.settings.theme.system":                     "System",
                "dream.settings.theme.light":                      "Light",
                "dream.settings.theme.dark":                       "Dark",
                "dream.settings.clock.digital":                    "Digital",
                "dream.settings.clock.analog":                     "Analog",
                "dream.settings.station.auto.title":               "Auto",
                "dream.settings.station.auto.subtitle":            "Match the top board on your home screen",
                // ── Profile screen ─────────────────────────────────────────────
                "profile.stations.title":            "My Stations",
                "profile.stations.empty_title":      "No stations yet",
                "profile.stations.empty_subtitle":   "Set up a board to start tracking departures",
                "profile.about.title":               "About Stationly",
                "profile.signout.label":             "Sign Out",
                // Delete station dialog
                "profile.delete_station.title":      "Delete This Board?",
                "profile.delete_station.body":       "You\u2019re about to remove your {name} board.",
                "profile.delete_station.bullets":    "Live departure tracking will stop,Departure notifications will be unsubscribed,Widget will be cleared",
                "profile.delete_station.footer":     "You can always set up a new board from the home screen.",
                "profile.delete_station.confirm":    "Delete Board",
                "profile.delete_station.cancel":     "Keep It",
                // Delete account dialog
                "profile.delete_account.title":      "Delete Your Account?",
                "profile.delete_account.intro":      "This action is permanent and cannot be undone. You will lose:",
                "profile.delete_account.bullets":    "All your saved stations and boards,Your notification preferences,Your profile and account data",
                "profile.delete_account.footer":     "You\u2019ll need to create a new account to use Stationly again.",
                "profile.delete_account.confirm":    "Delete Permanently",
                "profile.delete_account.cancel":     "Keep Account",

                // ── Support / contributions ──────────────────────────────────
                // `support_money.card.json` is the whole SupportMoneyCardConfig as a JSON
                // string (one key, so the flat Record<string,string> contract
                // both platforms consume is unchanged). `home.promo.support_money.*`
                // drives the "after you add a board" contextual card, same
                // shape and `show` switch as the widget/dream promos above.
                // All owned by SupportMoneyConfigService; `SUPPORT_MONEY_*_ENABLED` gates it per platform.
                ...SupportMoneyConfigService.homeConfigKeys(platform),
                // The one-time "What's new" screen after an update: Android v1 to
                // 2.0, and iPhone 1.x to 1.2 (its own copy, by platform).
                ...WhatsNewService.homeConfigKeys(process.env, platform),
                // The store rating ask (`home.promo.review.*`): off switch and
                // which platforms get it. See ReviewAskService.
                ...ReviewAskService.homeConfigKeys(platform),
                // The National Rail banner on home and the mode step (`rail.banner.*`),
                // on for builds offered the rail tile until April 2027. See RailBannerService.
                ...RailBannerService.homeConfigKeys(clientHeader, process.env, Date.now(),
                    h => railModeAllowed(h, flagsFor(uid)), h => bannerFlagOn(h, uid)),
            }
        };
        return railAwareClient(clientHeader) ? config : { ...config, strings: withoutRailStrings(config.strings) };
    }

    /**
     * Unified station selection layout.
     * Flow: Mode → Station (nearby + search) → Line → Direction
     * The old track / flow_picker logic has been removed; discovery and manual are now one flow.
     * `track` param is accepted but ignored so old clients with the query-string don't break.
     */
    static getSelectionLayout(_track?: string): SduiLayout {
        return {
            id: "station_selection_screen",
            version: "unified-2.0",
            title: "Stationly Setup",
            theme: { primaryColor: "#FFB81C", backgroundColor: "#000000" },
            loadingMessage: "Setting up your board",
            successMessage: "Your Board is now active!",
            components: [
                // ── Screen 0 — Mode picker ──
                // Copy is interpolated on the client: {mode} → mode label,
                // {station}/{line} → the chosen names, and the mode-correct
                // nouns {stop} (station|stop), {lines} (Lines|Routes),
                // {line_noun} (line|route), {vehicle} (Trains|Buses). Change
                // any wording here — no app release needed.
                { type: "text", id: "screen_mode_title",    text: "How are you travelling?",        style: "screen_title"    },
                { type: "text", id: "screen_mode_subtitle", text: "Pick a transport mode to track.", style: "screen_subtitle" },
                { type: "dropdown", id: "mode", label: "1. Select Mode", style: "grid_picker", dataSourceUrl: "/modes" },

                // ── Screen 1 — Station picker (nearby shown by default, search bar always visible) ──
                { type: "text", id: "screen_station_title",    text: "Find a {mode} {stop}",                 style: "screen_title"    },
                { type: "text", id: "screen_station_subtitle", text: "Nearby {stop}s first, or search for another.", style: "screen_subtitle" },
                {
                    type: "dropdown", id: "station", label: "2. Select Station",
                    dependsOn: "mode",
                    // lat / lon are resolved from ViewModel selections; falls back to text search
                    dataSourceUrl: "/stations/search?mode={mode}&lat={lat}&lon={lon}"
                },

                // ── Screen 2 — Line picker (filtered to lines at the selected station group) ──
                { type: "text", id: "screen_line_title",    text: "{lines} from {station}",         style: "screen_title"    },
                { type: "text", id: "screen_line_subtitle", text: "Which {line_noun} are you taking?", style: "screen_subtitle" },
                // Shown when a stop has no {line_noun}s to board. Older apps ignore it.
                { type: "text", id: "screen_line_empty", text: "No {vehicle} leave from this {stop} right now. Try a {stop} nearby.", style: "label" },
                {
                    type: "dropdown", id: "line", label: "3. Select Line",
                    dependsOn: "station",
                    dataSourceUrl: "/lines/mode/{mode}?station={station}"
                },

                // ── Screen 3 — Direction picker ──
                { type: "text", id: "screen_direction_title",        text: "Which direction?",       style: "screen_title"    },
                { type: "text", id: "screen_direction_subtitle",     text: "{vehicle} from {station}", style: "screen_subtitle" },
                // Direction-card chrome labels (client renders the route response;
                // these let the wording be tuned from the backend). {dest} is
                // interpolated with the tapped destination's name.
                { type: "text", id: "dir_towards_label",     text: "towards",            style: "label" },
                { type: "text", id: "dir_stations_label",    text: "STATIONS THIS WAY",  style: "label" },
                { type: "text", id: "dir_stations_to_label", text: "STATIONS TO {dest}", style: "label" },
                // Shown when a line has no direction to board at this stop
                // (it ends here, or no longer calls). Older apps ignore it.
                { type: "text", id: "dir_none_label",        text: "No {vehicle} on this {line_noun} leave from this {stop}. It may end here, or no longer call here. Untick it to carry on.", style: "label" },
                { type: "text", id: "dir_split_hint",        text: "This direction splits — tap a destination above to see its full line of stops.", style: "label" },
                {
                    type: "dropdown", id: "direction", label: "4. Select Direction",
                    dependsOn: "line",
                    dataSourceUrl: "/lines/{line}/route?station={station}&mode={mode}"
                },

                // ── Save ──
                { type: "button", id: "save_button", label: "Set up my board", action: "SAVE_SELECTION_ACTION", color: "#FFB81C" }
            ]
        };
    }
}
