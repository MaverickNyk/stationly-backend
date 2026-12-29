/**
 * Brings `src/data/nationalRail/stations.json` up to date from NaPTAN, the
 * Department for Transport's list of every stop (owner, 2026-12-26: "make this
 * station list up to date for today"). NaPTAN is where the July list came from
 * (area 910: National Rail), so ids, names and places line up.
 *
 *   1. Download NaPTAN's rail stops as XML (public, Open Government Licence):
 *        https://naptan.api.dft.gov.uk/v1/access-nodes?atcoAreaCodes=910&dataFormat=xml
 *   2. npx ts-node src/scripts/refreshRailStations.ts --naptan <file.xml>                         # dry run: what changes
 *      npx ts-node src/scripts/refreshRailStations.ts --naptan <file.xml> --add BBZ,OKI --write   # rewrite stations.json
 *   3. npx ts-node src/scripts/makeRailCrsIndex.ts --out=<Syncer>/src/main/resources/nationalrail/rail-crs-index.json
 *      (the Syncer calls National Rail by these codes; nationalRail.test.ts fails if they drift)
 *   4. seedRailStations.ts --write (each environment), and the Syncer deployed with the new index.
 *
 * What it changes, and only for an active NaPTAN rail station (StopType RLY):
 *  - a new station: only the codes named in `--add`. NaPTAN's area 910 also
 *    holds heritage lines, closed halts, Metro stops and bus links, and
 *    National Rail's own service knows many of those codes too, so whether a
 *    stop is a National Rail station is a person's call (2026-12-26: 24
 *    candidates, 6 real). Ones judged not to be are kept, with the reason, in
 *    `notNationalRail.json` and not offered again. Country from its nearest station.
 *  - a station that moved more than 100 m: its place;
 *  - a new name: taken from NaPTAN.
 * A new CRS code for a station we have is reported, not taken (`--take-codes`):
 * the "Low Level" and Thameslink platforms carry codes of their own in NaPTAN
 * but are one station with their main one here (St Pancras's SPL is STP).
 * A station no longer active in NaPTAN is only reported: people may have it
 * saved, so taking one out is a decision (`--remove-gone` takes them out).
 * A new station without a CRS code is reported and left out (National Rail's
 * boards are asked by code).
 */
import * as fs from 'fs';
import * as path from 'path';

export interface SourceRow {
    naptanId: string; tiploc: string; crs: string; name: string; shortName: string;
    locality: string; country: string; lat: number; lon: number;
}
export interface NaptanRail {
    naptanId: string; tiploc: string; crs: string; name: string; locality: string;
    lat: number; lon: number; active: boolean;
}

const SOURCE = path.resolve(__dirname, '../data/nationalRail/stations.json');
const NOT_RAIL = path.resolve(__dirname, '../data/nationalRail/notNationalRail.json');
const MOVED_M = 100;

const tag = (block: string, name: string): string | undefined =>
    block.match(new RegExp(`<${name}(?:\\s[^>]*)?>\\s*([^<]*?)\\s*</${name}>`))?.[1];
const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** Every rail stop point (StopType RLY, ids 9100...) in a NaPTAN XML file. */
export function parseNaptanRail(xml: string): NaptanRail[] {
    const out: NaptanRail[] = [];
    for (const m of xml.matchAll(/<StopPoint\b([^>]*)>([\s\S]*?)<\/StopPoint>/g)) {
        const [, attrs, body] = m;
        const id = tag(body, 'AtcoCode');
        if (!id || !id.startsWith('9100') || tag(body, 'StopType') !== 'RLY') continue;
        const status = attrs.match(/\bStatus="([^"]*)"/)?.[1] ?? tag(body, 'Status') ?? 'active';
        const lat = Number(tag(body, 'Latitude')), lon = Number(tag(body, 'Longitude'));
        out.push({
            naptanId: id,
            tiploc: tag(body, 'TiplocRef') ?? id.slice(4),
            crs: (tag(body, 'CrsRef') ?? '').toUpperCase(),
            // CommonName, as the July list took it: the same names unless NaPTAN changed one.
            name: decode(tag(body, 'CommonName') ?? tag(body, 'StationName') ?? ''),
            locality: decode(tag(body, 'LocalityName') ?? ''),
            lat, lon,
            active: status.toLowerCase() === 'active',
        });
    }
    return out;
}

export function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
    const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
    return Math.sqrt(x * x + y * y) * 6_371_000;
}

/** "London Paddington Rail Station" -> "London Paddington". */
export const shortNameOf = (name: string) => name.replace(/\s+(Rail(way)? Station|Station)$/i, '').trim();

export interface Refresh {
    rows: SourceRow[];
    added: SourceRow[];
    /** New stops with a code of their own, not named in `add`. */
    candidates: SourceRow[];
    sharedCode: NaptanRail[];
    moved: { row: SourceRow; by: number }[];
    renamed: { row: SourceRow; from: string }[];
    recoded: { row: SourceRow; from: string }[];
    gone: SourceRow[];
    noCode: NaptanRail[];
}

export interface RefreshOptions { removeGone?: boolean; add?: Set<string>; takeCodes?: boolean; notRail?: Set<string> }

export function refresh(current: SourceRow[], naptan: NaptanRail[], opts: RefreshOptions = {}): Refresh {
    const { removeGone = false, add, takeCodes = false, notRail = new Set<string>() } = opts;
    const active = new Map(naptan.filter(n => n.active && Number.isFinite(n.lat) && Number.isFinite(n.lon)).map(n => [n.naptanId, n]));
    const out: Refresh = { rows: [], added: [], candidates: [], moved: [], renamed: [], recoded: [], gone: [], noCode: [], sharedCode: [] };
    for (const row of current) {
        const n = active.get(row.naptanId);
        if (!n) {
            out.gone.push(row);
            if (!removeGone) out.rows.push(row);
            continue;
        }
        const next = { ...row };
        const by = Number.isFinite(row.lat) ? metres(row, n) : Infinity;
        if (by > MOVED_M) { next.lat = n.lat; next.lon = n.lon; out.moved.push({ row: next, by: Math.round(by) }); }
        if (n.name && n.name !== row.name) { next.name = n.name; next.shortName = shortNameOf(n.name); out.renamed.push({ row: next, from: row.name }); }
        if (/^[A-Z]{3}$/.test(n.crs) && n.crs !== row.crs) {
            out.recoded.push({ row: { ...next, crs: n.crs }, from: row.crs });
            if (takeCodes) next.crs = n.crs;
        }
        out.rows.push(next);
    }
    const known = new Set(current.map(r => r.naptanId));
    const codesHeld = new Set(current.map(r => r.crs));
    const fresh = [...active.values()].filter(n => !known.has(n.naptanId) && !notRail.has(n.naptanId));
    const codeCount = new Map<string, number>();
    for (const n of fresh) codeCount.set(n.crs, (codeCount.get(n.crs) ?? 0) + 1);
    for (const n of fresh) {
        if (!/^[A-Z]{3}$/.test(n.crs)) { out.noCode.push(n); continue; }
        // A code another of our stations has, or several new stops share: not a station of its own.
        if (codesHeld.has(n.crs) || (codeCount.get(n.crs) ?? 0) > 1) { out.sharedCode.push(n); continue; }
        const near = current.filter(r => Number.isFinite(r.lat)).reduce((best, r) => (metres(r, n) < metres(best, n) ? r : best));
        const row: SourceRow = {
            naptanId: n.naptanId, tiploc: n.tiploc, crs: n.crs, name: n.name, shortName: shortNameOf(n.name),
            locality: n.locality || shortNameOf(n.name), country: near.country, lat: n.lat, lon: n.lon,
        };
        if (add?.has(n.crs)) { out.added.push(row); out.rows.push(row); } else out.candidates.push(row);
    }
    out.rows.sort((a, b) => a.naptanId.localeCompare(b.naptanId));
    return out;
}

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
}

function main() {
    const file = arg('naptan');
    if (!file) { console.error('usage: refreshRailStations.ts --naptan <NaPTAN area 910 XML> [--write] [--remove-gone]'); process.exit(2); }
    const naptan = parseNaptanRail(fs.readFileSync(path.resolve(file), 'utf8'));
    const doc = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
    const current = doc.stations as SourceRow[];
    // A file this short is a broken or wrong download, not the network.
    if (naptan.filter(n => n.active).length < 2000) {
        console.error(`refused: only ${naptan.filter(n => n.active).length} active rail stations in ${file}`);
        process.exit(2);
    }
    const notRail = new Set(Object.keys(JSON.parse(fs.readFileSync(NOT_RAIL, 'utf8')).stops));
    const add = new Set((arg('add') ?? '').toUpperCase().split(',').map(c => c.trim()).filter(Boolean));
    const r = refresh(current, naptan, { removeGone: process.argv.includes('--remove-gone'), add, takeCodes: process.argv.includes('--take-codes'), notRail });
    const unknownAdd = [...add].filter(c => !r.added.some(a => a.crs === c));
    if (unknownAdd.length) { console.error(`refused: --add names codes that are not new stations here: ${unknownAdd.join(', ')}`); process.exit(2); }
    const line = (row: SourceRow) => `${row.crs} ${row.shortName} (${row.naptanId})`;
    console.log(`NaPTAN: ${naptan.length} rail stops, ${naptan.filter(n => n.active).length} active. Ours: ${current.length} rows.`);
    console.log(`added ${r.added.length}:`); r.added.forEach(x => console.log(`  + ${line(x)}, ${x.country}, ${x.lat.toFixed(5)},${x.lon.toFixed(5)}`));
    console.log(`new, not added (name them in --add, or list them in notNationalRail.json) ${r.candidates.length}:`); r.candidates.forEach(x => console.log(`  ? ${line(x)}, ${x.country}`));
    console.log(`new with a code another station has ${r.sharedCode.length} (left out):`); r.sharedCode.forEach(n => console.log(`  - ${n.crs} ${n.name} (${n.naptanId})`));
    console.log(`known not to be National Rail: ${notRail.size} (notNationalRail.json)`);
    console.log(`moved over ${MOVED_M} m ${r.moved.length}:`); r.moved.forEach(x => console.log(`  ~ ${line(x.row)} by ${x.by} m`));
    console.log(`renamed ${r.renamed.length}:`); r.renamed.forEach(x => console.log(`  ~ ${line(x.row)}, was "${x.from}"`));
    console.log(`new code in NaPTAN ${r.recoded.length}${process.argv.includes('--take-codes') ? ' (taken)' : ' (not taken)'}:`); r.recoded.forEach(x => console.log(`  ~ ${line(x.row)}, ours ${x.from}`));
    console.log(`no longer active in NaPTAN ${r.gone.length}${process.argv.includes('--remove-gone') ? ' (taken out)' : ' (kept)'}:`); r.gone.forEach(x => console.log(`  ? ${line(x)}`));
    console.log(`new without a CRS code, left out ${r.noCode.length}:`); r.noCode.forEach(n => console.log(`  - ${n.name} (${n.naptanId})`));
    if (!process.argv.includes('--write')) { console.log('dry run: nothing written'); return; }
    doc.meta = { ...doc.meta, refreshed: new Date().toISOString().slice(0, 10), refreshedFrom: 'NaPTAN area 910 XML (DfT access-nodes API)' };
    doc.stations = r.rows;
    // The file's own layout (one-space indent, non-ASCII escaped, no final newline), so a refresh changes only what changed.
    fs.writeFileSync(SOURCE, JSON.stringify(doc, null, 1).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
    console.log(`wrote ${r.rows.length} rows to ${SOURCE}`);
}

if (require.main === module) main();
