/**
 * National Rail station, stored in its own `railStations` collection.
 *
 * Deliberately NOT a TfL `Station`: no modes/lines/directions/searchKeys, and
 * never written into `stations`. See docs/national-rail/CONTRACT.md §2 and
 * docs/NATIONAL_RAIL_V2_PLAN.md §9 for why rail is a separate provider.
 *
 * ONE doc per CRS. Darwin boards are keyed by CRS, and several CRS codes have
 * more than one NaPTAN entry (Clapham Junction has five); `id` is the canonical
 * member and `memberIds` keeps the rest, so any of them resolves here.
 */
export interface RailStation {
    /** Canonical `9100` + TIPLOC. Also the Firestore doc id and the board id. */
    id: string;
    /** Always equal to `id`. Present so any TfL-style grouping keys on it, never on a name. */
    stationNaptan: string;
    crs: string;
    tiploc: string;
    name: string;
    shortName: string;
    locality?: string;
    country?: string;
    lat?: number;
    lon?: number;
    geoHash?: string;
    /** Every NaPTAN id at this CRS, canonical first. */
    memberIds: string[];
    /** TfL docs at the same place (`910G…`), for "Also here". Never merged. */
    tflTwinIds: string[];
    /** Set by the daily timetable job; null = shared or unknown. */
    tflOnly: 'elizabeth-line' | 'overground' | null;
    /** Top calling points by trains per hour; empty until the timetable job exists. */
    frequentCallingPoints: Array<{ id: string; crs: string; name: string; perHour: number }>;
    /** Epoch ms, a NUMBER: the replication watermark. */
    lastUpdatedTime: number;
    deleted?: boolean;
}

export const RAIL_MODE = 'national-rail';
export const RAIL_LINE = 'national-rail';
export const RAIL_DIRECTION = 'all';
export const RAIL_TINT = '#1D3E89';
export const RAIL_COLLECTION = 'railStations';

export const isRailMode = (mode: unknown): boolean =>
    typeof mode === 'string' && mode.trim().toLowerCase() === RAIL_MODE;
