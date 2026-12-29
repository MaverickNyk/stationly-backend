import { RailStation } from '../models/railStation';
import { geoHash } from '../utils/geohash';

/** One row of `src/data/nationalRail/stations.json`. */
export interface RailStationSource {
    naptanId: string;
    tiploc: string;
    crs: string;
    name: string;
    shortName: string;
    locality?: string;
    country?: string;
    lat?: number;
    lon?: number;
    /** TfL doc to inherit coordinates from (9 Elizabeth line stops). */
    coordsFrom?: string;
}

/** What the builder needs to know about TfL docs: existence and coordinates. */
export interface TflStationLookup {
    get(naptanId: string): { lat?: number; lon?: number } | undefined;
}

export interface BuildResult {
    docs: RailStation[];
    errors: string[];
    warnings: string[];
}

const hasCoords = (s: { lat?: number; lon?: number }) =>
    typeof s.lat === 'number' && typeof s.lon === 'number' && !(s.lat === 0 && s.lon === 0);

/**
 * Canonical member of a CRS group: has coordinates, then the shortest short
 * name ("Glasgow Central" over "Glasgow Central Low Level"), then the first
 * TIPLOC alphabetically. Deterministic, so re-seeding never moves a board id.
 */
export function pickCanonical(members: RailStationSource[]): RailStationSource {
    return [...members].sort((a, b) =>
        Number(hasCoords(b)) - Number(hasCoords(a))
        || a.shortName.length - b.shortName.length
        || a.tiploc.localeCompare(b.tiploc))[0];
}

/**
 * Pure: station list (+ optional TfL lookup) → one `railStations` doc per CRS.
 * No I/O, so the seeder's dry run and the tests run the exact same code.
 */
export function buildRailStations(
    sources: RailStationSource[],
    tfl: TflStationLookup | null,
    nowMs: number,
): BuildResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const byCrs = new Map<string, RailStationSource[]>();

    for (const s of sources) {
        if (!/^9100[A-Z0-9]+$/.test(s.naptanId)) { errors.push(`bad naptanId ${s.naptanId}`); continue; }
        if (s.naptanId !== `9100${s.tiploc}`) { errors.push(`${s.naptanId}: id is not 9100+tiploc (${s.tiploc})`); continue; }
        if (!/^[A-Z]{3}$/.test(s.crs)) { errors.push(`${s.naptanId}: bad crs "${s.crs}"`); continue; }
        const list = byCrs.get(s.crs) ?? [];
        list.push(s);
        byCrs.set(s.crs, list);
    }

    const docs: RailStation[] = [];
    for (const [crs, members] of byCrs) {
        const canon = pickCanonical(members);
        const ordered = [canon, ...members.filter(m => m !== canon).sort((a, b) => a.tiploc.localeCompare(b.tiploc))];

        let lat = canon.lat, lon = canon.lon;
        if (!hasCoords(canon)) {
            const inherit = ordered.map(m => m.coordsFrom).find(Boolean);
            const from = inherit && tfl?.get(inherit);
            if (from && hasCoords(from)) { lat = from.lat; lon = from.lon; }
            else { lat = undefined; lon = undefined; warnings.push(`${canon.naptanId} (${crs}): no coordinates, left out of nearby`); }
        }

        const twins = tfl
            ? ordered.map(m => `910G${m.tiploc}`).filter(id => !!tfl.get(id))
            : [];

        const doc: RailStation = {
            id: canon.naptanId,
            stationNaptan: canon.naptanId,
            crs,
            tiploc: canon.tiploc,
            name: canon.name,
            shortName: canon.shortName,
            memberIds: ordered.map(m => m.naptanId),
            tflTwinIds: [...new Set(twins)],
            tflOnly: null,
            frequentCallingPoints: [],
            lastUpdatedTime: nowMs,
        };
        if (canon.locality) doc.locality = canon.locality;
        if (canon.country) doc.country = canon.country;
        if (lat !== undefined && lon !== undefined) {
            doc.lat = lat; doc.lon = lon; doc.geoHash = geoHash(lat, lon);
        }
        docs.push(doc);
    }

    const ids = new Set<string>();
    for (const d of docs) {
        if (ids.has(d.id)) errors.push(`duplicate id ${d.id}`);
        ids.add(d.id);
    }
    docs.sort((a, b) => a.id.localeCompare(b.id));
    return { docs, errors, warnings };
}
