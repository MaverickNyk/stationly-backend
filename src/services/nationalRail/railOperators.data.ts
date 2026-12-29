/**
 * The train companies served by GET /api/v1/rail/operators (see
 * RailOperatorsController). Compiled in, because deploys ship dist/ and not
 * src/data. Logos live in public/icons/operators/<code>.png; bump `version`
 * when one changes so clients refetch (adding a first logo needs no bump).
 * Sources: Wikimedia, 2026-12-15; South Western Railway, Great Northern, Grand
 * Central, Heathrow Express and Caledonian Sleeper from their own sites,
 * 2026-12-16. Plate pictures (`*-plate.png`) cut from those logos, 2026-12-27. Still named in words: CrossCountry and Greater Anglia (their sites
 * refuse automated requests) and Island Line (part of South Western Railway).
 */
export interface RailOperatorRow {
    code: string; name: string; color: string;
    logo?: string; logoWidth?: number; logoHeight?: number; logoSource?: string; logoLicence?: string;
    /**
     * The same mark for the dark boards, which draw it in one colour: without
     * the parts that only a second colour tells apart (EMR's lilac shadow
     * blurred its letters) or that leave the lettering too small to read in a
     * row (eurostar's star, Hull Trains' heart). Left out where `logo` does for
     * both.
     */
    boardLogo?: string;
    /**
     * How much of the board mark's height its letters take, 1 when left out:
     * LNER's N hangs below the rest and GWR's W stands above it. Clients draw
     * every company's letters the same size by it.
     */
    boardLetters?: number;
    /**
     * The picture for the small company plates (station picker rows, station
     * settings), where `logo` would not read (2026-12-27): a one-line wordmark
     * (Northern's, without "GBR" and its grey box) drawn alone when `compact`,
     * or the company's symbol, square, drawn with the name beside it. Cut from
     * `logo`. Left out where `logo` does for plates too.
     */
    plateLogo?: string;
    /** A one-line wordmark that still reads at row size (about 11 dp); stacked logos and roundels show the name instead. */
    compact?: boolean;
}

export const RAIL_OPERATORS: { version: string; operators: RailOperatorRow[] } = {
    "version": "9",
    "operators": [
        {
            "code": "AW",
            "name": "Transport for Wales",
            "color": "#E30613",
            "logo": "AW.png",
            "logoWidth": 500,
            "logoHeight": 98,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Transport_wales_logo18.svg",
            "logoLicence": "Public domain",
            "compact": false,
            "plateLogo": "AW-plate.png"
        },
        {
            "code": "CC",
            "name": "c2c",
            "color": "#B7007C",
            "logo": "CC.png",
            "logoWidth": 250,
            "logoHeight": 116,
            "logoSource": "https://commons.wikimedia.org/wiki/File:C2c_logo.svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "CH",
            "name": "Chiltern Railways",
            "color": "#0094D8",
            "logo": "CH.png",
            "boardLetters": 0.69,
            "logoWidth": 500,
            "logoHeight": 74,
            "logoSource": "https://en.wikipedia.org/wiki/File:ChilternRailwaysLogo.svg",
            "logoLicence": "PD",
            "compact": true
        },
        {
            "code": "CS",
            "name": "Caledonian Sleeper",
            "color": "#1D2E35",
            "logo": "CS.png",
            "logoWidth": 337,
            "logoHeight": 96,
            "logoSource": "https://www.sleeper.scot/media/jbbnvbbg/unnamed.png",
            "logoLicence": "Company trademark, from its own site",
            "compact": false,
            "plateLogo": "CS-plate.png"
        },
        {
            "code": "EM",
            "name": "East Midlands Railway",
            "color": "#4C2F48",
            "logo": "EM.png",
            "boardLogo": "EM-board.png",
            "logoWidth": 500,
            "logoHeight": 120,
            "logoSource": "https://en.wikipedia.org/wiki/File:East_Midlands_Railway_logo.svg",
            "logoLicence": "PD",
            "compact": true
        },
        {
            "code": "ES",
            "name": "Eurostar",
            "color": "#0A1E5A",
            "logo": "ES.png",
            "boardLogo": "ES-board.png",
            "logoWidth": 500,
            "logoHeight": 115,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Eurostar_logo_(2023).svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "GC",
            "name": "Grand Central",
            "color": "#1D1D1B",
            "logo": "GC.png",
            "logoWidth": 208,
            "logoHeight": 96,
            "logoSource": "https://www.grandcentralrail.com/sites/default/files/GC%20Hollow%20Logo%20%281%29.png",
            "logoLicence": "Company trademark, from its own site",
            "compact": false
        },
        {
            "code": "GN",
            "name": "Great Northern",
            "color": "#0B2D72",
            "logo": "GN.png",
            "logoWidth": 283,
            "logoHeight": 52,
            "logoSource": "https://static.greatnorthernrail.com/images/single/logo-56c18dd057.svg",
            "logoLicence": "Company trademark, from its own site",
            "compact": true
        },
        {
            "code": "GR",
            "name": "LNER",
            "color": "#CE0E2D",
            "logo": "GR.png",
            "boardLetters": 0.66,
            "logoWidth": 250,
            "logoHeight": 98,
            "logoSource": "https://commons.wikimedia.org/wiki/File:LNER_Logo_2019.svg",
            "logoLicence": "CC BY-SA 4.0",
            "compact": true
        },
        {
            "code": "GW",
            "name": "GWR",
            "color": "#0A493E",
            "logo": "GW.png",
            "boardLetters": 0.44,
            "logoWidth": 250,
            "logoHeight": 139,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Great_Western_Railway_(2015)_logo.svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "GX",
            "name": "Gatwick Express",
            "color": "#D6001C",
            "logo": "GX.png",
            "logoWidth": 224,
            "logoHeight": 117,
            "logoSource": "https://en.wikipedia.org/wiki/File:GatwickExpress2016.svg",
            "logoLicence": "PD",
            "compact": true
        },
        {
            "code": "HT",
            "name": "Hull Trains",
            "color": "#DE005C",
            "logo": "HT.png",
            "boardLogo": "HT-board.png",
            "logoWidth": 330,
            "logoHeight": 101,
            "logoSource": "https://en.wikipedia.org/wiki/File:HullTrainsLogo.svg",
            "logoLicence": "PD",
            "compact": true
        },
        {
            "code": "HX",
            "name": "Heathrow Express",
            "color": "#532E63",
            "logo": "HX.png",
            "logoWidth": 336,
            "logoHeight": 96,
            "logoSource": "https://www.heathrowexpress.com/images/dark-hex-company-logo.svg",
            "logoLicence": "Company trademark, from its own site",
            "compact": false,
            "plateLogo": "HX-plate.png"
        },
        {
            "code": "IL",
            "name": "Island Line",
            "color": "#1E73BE",
            "plateLogo": "SW-plate.png"
        },
        {
            "code": "LD",
            "name": "Lumo",
            "color": "#2B6EF2",
            "logo": "LD.png",
            "logoWidth": 300,
            "logoHeight": 102,
            "logoSource": "https://commons.wikimedia.org/wiki/File:LumoLogo.png",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            // Lumo's London to Stirling trains run under their own code
            // ("Lumo Stirling" on National Rail's boards, 2026-12-22); same
            // brand, same mark.
            "code": "LF",
            "name": "Lumo",
            "color": "#2B6EF2",
            "logo": "LD.png",
            "logoWidth": 300,
            "logoHeight": 102,
            "logoSource": "https://commons.wikimedia.org/wiki/File:LumoLogo.png",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "LE",
            "name": "Greater Anglia",
            "color": "#D70428"
        },
        {
            "code": "LM",
            "name": "West Midlands Trains",
            "color": "#FF8300",
            "logo": "LM.png",
            "logoWidth": 330,
            "logoHeight": 125,
            "logoSource": "https://en.wikipedia.org/wiki/File:West_Midlands_Railway_full_logo.svg",
            "logoLicence": "Fair use",
            "compact": false,
            "plateLogo": "LM-plate.png"
        },
        {
            "code": "LO",
            "name": "London Overground",
            "color": "#EE7C0E",
            "logo": "LO.png",
            "logoWidth": 120,
            "logoHeight": 98,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Overground_roundel.svg",
            "logoLicence": "Public domain",
            "compact": false
        },
        {
            "code": "ME",
            "name": "Merseyrail",
            "color": "#FFD100",
            "logo": "ME.png",
            "logoWidth": 500,
            "logoHeight": 73,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Merseyrail_logo.svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "NT",
            "name": "Northern",
            "color": "#262262",
            "logo": "NT.png",
            "logoWidth": 250,
            "logoHeight": 105,
            "logoSource": "https://commons.wikimedia.org/wiki/File:GBR_Northern_Trains_Logo.svg",
            "logoLicence": "Public domain",
            "compact": true,
            "plateLogo": "NT-plate.png",
            "boardLogo": "NT-board.png"
        },
        {
            "code": "SE",
            "name": "Southeastern",
            "color": "#1E88E5",
            "logo": "SE.png",
            "logoWidth": 500,
            "logoHeight": 58,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Southeastern_logo_(2014%E2%80%93present).svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "SN",
            "name": "Southern",
            "color": "#5E9B2E",
            "logo": "SN.png",
            "logoWidth": 250,
            "logoHeight": 42,
            "logoSource": "https://en.wikipedia.org/wiki/File:SouthernRailwayLogo.svg",
            "logoLicence": "PD",
            "compact": true
        },
        {
            "code": "SR",
            "name": "ScotRail",
            "color": "#1C4074",
            "logo": "SR.png",
            "logoWidth": 205,
            "logoHeight": 49,
            "logoSource": "https://en.wikipedia.org/wiki/File:ScotRail_logo.svg",
            "logoLicence": "Fair use",
            "compact": true
        },
        {
            "code": "SW",
            "name": "South Western Railway",
            "color": "#24398C",
            "logo": "SW.png",
            "logoWidth": 311,
            "logoHeight": 96,
            "logoSource": "https://www.southwesternrailway.com/Assets/img/SWR-logo.svg",
            "logoLicence": "Company trademark, from its own site",
            "compact": false,
            "plateLogo": "SW-plate.png"
        },
        {
            "code": "TL",
            "name": "Thameslink",
            "color": "#E9438D",
            "logo": "TL.png",
            "logoWidth": 500,
            "logoHeight": 61,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Thameslink-logo.svg",
            "logoLicence": "Public domain",
            "compact": true
        },
        {
            "code": "TP",
            "name": "TransPennine Express",
            "color": "#0989C8",
            "logo": "TP.png",
            "logoWidth": 250,
            "logoHeight": 125,
            "logoSource": "https://en.wikipedia.org/wiki/File:TransPennineExpress.svg",
            "logoLicence": "PD",
            "compact": false,
            "plateLogo": "TP-plate.png"
        },
        {
            "code": "VT",
            "name": "Avanti West Coast",
            "color": "#004354",
            "logo": "VT.png",
            "logoWidth": 250,
            "logoHeight": 113,
            "logoSource": "https://en.wikipedia.org/wiki/File:Avanti_West_Coast_Logo.svg",
            "logoLicence": "PD",
            "compact": false,
            "plateLogo": "VT-plate.png"
        },
        {
            "code": "XC",
            "name": "CrossCountry",
            "color": "#660F21"
        },
        {
            "code": "XR",
            "name": "Elizabeth line",
            "color": "#6950A1",
            "logo": "XR.png",
            "logoWidth": 120,
            "logoHeight": 98,
            "logoSource": "https://commons.wikimedia.org/wiki/File:Elizabeth_line_roundel.svg",
            "logoLicence": "Public domain",
            "compact": false
        }
    ]
};
