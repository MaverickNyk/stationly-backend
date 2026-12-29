const GEOHASH_B32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/**
 * Standard geohash (default 9 chars), matching what the Java Syncer stores on
 * TfL station docs. Verified against the stored value for 940GZZLUKSX
 * (moved here from the July National Rail seeder so it can be tested).
 */
export function geoHash(lat: number, lon: number, precision = 9): string {
    const la = [-90, 90], lo = [-180, 180];
    let hash = '', bit = 0, ch = 0, evenBit = true;
    while (hash.length < precision) {
        if (evenBit) {
            const mid = (lo[0] + lo[1]) / 2;
            if (lon > mid) { ch = ch * 2 + 1; lo[0] = mid; } else { ch *= 2; lo[1] = mid; }
        } else {
            const mid = (la[0] + la[1]) / 2;
            if (lat > mid) { ch = ch * 2 + 1; la[0] = mid; } else { ch *= 2; la[1] = mid; }
        }
        evenBit = !evenBit;
        if (++bit === 5) { hash += GEOHASH_B32[ch]; bit = 0; ch = 0; }
    }
    return hash;
}
