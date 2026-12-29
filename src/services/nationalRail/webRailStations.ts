/**
 * The station facts behind the website's station pages
 * (stationly.co.uk/stations/<slug>/, docs/national-rail/PROJECT_PLAN.md Phase 6).
 *
 * The website is static and its production build runs in StationlyUI's own CI,
 * so it cannot read this repo. `exportWebRailStations.ts` writes this snapshot
 * into `StationlyUI/web/src/data/rail-stations.json`, where it is checked in.
 * Run it again when the station list changes.
 *
 * Pure: station docs and TfL stations in, snapshot out. Tested in webRail.test.ts.
 */
import { RailStation } from '../../models/railStation';
import { haversineMeters } from '../railStationService';

/** A TfL station from the local replica: what "Tube and other TfL stations nearby" needs. */
export interface TflStop {
    id: string;
    name: string;
    lat: number;
    lon: number;
    /** TfL line ids at this stop, rapid transit only (no buses). */
    lines: string[];
}

export interface TflLineInfo {
    name: string;
    mode: string;
    /** The website's /lines/<page>/ for this line, when there is one. */
    page: string | null;
}

export interface WebRailStation {
    slug: string;
    crs: string;
    name: string;
    locality?: string;
    country?: string;
    lat?: number;
    lon?: number;
    /** Nearest other stations: [crs, metres], nearest first. */
    near: Array<[string, number]>;
    /** TfL stations within a short walk: name, metres, line ids. */
    tfl: Array<{ name: string; m: number; lines: string[] }>;
}

export interface WebRailSnapshot {
    /** When the snapshot was made (date only, so a re-run on the same day changes nothing). */
    made: string;
    count: number;
    lines: Record<string, TflLineInfo>;
    stations: WebRailStation[];
}

/** How many nearest stations a page lists, and how far "nearby" reaches. */
export const NEAR_COUNT = 6;
export const NEAR_MAX_M = 25_000;
/** A short walk from the station's own coordinates. */
export const TFL_WALK_M = 400;

/** The name a page shows: two source names end in "(Rail Station)", which says nothing on a station page. */
export function displayName(shortName: string): string {
    return String(shortName ?? '').replace(/\s*\(Rail Station\)\s*$/i, '').trim();
}

/** "London King's Cross" → "london-kings-cross". Lower case, apostrophes dropped, "&" as "and". */
export function stationSlug(shortName: string): string {
    return String(shortName ?? '')
        .toLowerCase()
        .normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/['’`]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

const round10 = (m: number) => Math.round(m / 10) * 10;
const hasCoords = (s: { lat?: number; lon?: number }): s is { lat: number; lon: number } =>
    typeof s.lat === 'number' && typeof s.lon === 'number';

export function webRailSnapshot(
    stations: RailStation[],
    tflStops: TflStop[],
    lineInfo: Record<string, TflLineInfo>,
    made: string,
): { snapshot: WebRailSnapshot; errors: string[] } {
    const errors: string[] = [];
    const live = stations.filter(s => !s.deleted);
    const located = live.filter(hasCoords);
    const usedLines = new Set<string>();
    const slugs = new Map<string, string>();

    const out: WebRailStation[] = live.map(s => {
        const name = displayName(s.shortName);
        const slug = stationSlug(name);
        if (!slug) errors.push(`${s.crs}: no slug from "${s.shortName}"`);
        const clash = slugs.get(slug);
        if (clash) errors.push(`${s.crs}: slug "${slug}" already used by ${clash}`);
        slugs.set(slug, s.crs);

        const row: WebRailStation = { slug, crs: s.crs, name, near: [], tfl: [] };
        if (s.locality) row.locality = s.locality;
        if (s.country) row.country = s.country;
        if (!hasCoords(s)) return row;
        row.lat = Number(s.lat.toFixed(5));
        row.lon = Number(s.lon.toFixed(5));

        row.near = located
            .filter(o => o.crs !== s.crs)
            .map(o => [o.crs, haversineMeters(s.lat, s.lon, o.lat!, o.lon!)] as [string, number])
            .filter(([, m]) => m <= NEAR_MAX_M)
            .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
            .slice(0, NEAR_COUNT)
            .map(([crs, m]) => [crs, round10(m)]);

        row.tfl = tflStops
            .map(t => ({ t, m: haversineMeters(s.lat, s.lon, t.lat, t.lon) }))
            .filter(({ t, m }) => m <= TFL_WALK_M && t.lines.some(l => lineInfo[l]))
            .sort((a, b) => a.m - b.m || a.t.name.localeCompare(b.t.name))
            .map(({ t, m }) => {
                const lines = [...new Set(t.lines.filter(l => lineInfo[l]))].sort((a, b) => lineInfo[a].name.localeCompare(lineInfo[b].name));
                lines.forEach(l => usedLines.add(l));
                return { name: t.name, m: round10(m), lines };
            });
        return row;
    });

    out.sort((a, b) => a.slug.localeCompare(b.slug));
    const lines = Object.fromEntries([...usedLines].sort().map(l => [l, lineInfo[l]]));
    return { snapshot: { made, count: out.length, lines, stations: out }, errors };
}
