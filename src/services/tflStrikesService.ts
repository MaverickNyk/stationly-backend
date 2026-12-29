import axios from 'axios';
import crypto from 'node:crypto';
import { LocalDbService } from './localDbService';

export interface StrikeSectionGroup {
    heading: string;
    items: string[];
}

export interface StrikeSection {
    heading: string;
    paragraphs: string[];
    groups: StrikeSectionGroup[];
    items: string[];
}

/** One strike period, as TfL lists it, with exact UTC instants for "is it on now?". */
export interface StrikeWindow {
    label: string;
    startsAt: string;
    endsAt: string;
}

export interface StrikesSummary {
    available: boolean;
    title: string;
    intro: string;
    sourceUrl: string;
    lastEditedAt: string | null;
    contentChangedAt: string | null;
    fetchedAt: string;
    contentHash: string | null;
    sections: StrikeSection[];
    /** Parsed from the "Strike dates" section. Derived on every read, never stored. */
    windows?: StrikeWindow[];
}

interface StoredStrikesCache {
    summary: StrikesSummary;
    fetchedAtMs: number;
    etag?: string;
    lastModified?: string;
}

const TFL_STRIKES_URL = 'https://tfl.gov.uk/status-updates/strikes';
const SQLITE_CACHE_KEY = 'web_tfl_strikes_cache';
// Strike pages rarely change minute-to-minute; check TfL at most once per hour
// (env-overridable via STRIKES_CACHE_TTL_MS).
const CACHE_TTL_MS =
    Number(process.env.STRIKES_CACHE_TTL_MS) > 0
        ? Number(process.env.STRIKES_CACHE_TTL_MS)
        : 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
// After a failed or unparseable fetch, wait this long before asking TfL again.
// Without it, every request after the TTL expired would retry TfL in turn
// (single-flight only merges CONCURRENT requests), each waiting up to 10s.
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

const MONTHS: Record<string, number> = {
    january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
    july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

/** Offset of Europe/London from UTC at a given instant, in ms (0 in GMT, 3600000 in BST). */
function londonOffsetMs(utcMs: number): number {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(new Date(utcMs));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return asUtc - utcMs;
}

/** London wall-clock time to a UTC instant. */
function londonToUtc(year: number, month: number, day: number, hh: number, mm: number): number {
    const naive = Date.UTC(year, month, day, hh, mm);
    return naive - londonOffsetMs(naive - londonOffsetMs(naive));
}

const WINDOW_RE =
    /^(\d{1,2}):(\d{2})\s+[a-z]+day\s+(\d{1,2})(?:\s+([a-z]+))?(?:\s+(\d{4}))?\s+(?:to|until)\s+(\d{1,2}):(\d{2})\s+[a-z]+day\s+(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/i;

/**
 * Parse one TfL strike line, e.g. "12:00 Thursday 17 to 11:59 Friday 18 December 2026"
 * or "12:00 Saturday 31 January to 11:59 Sunday 1 February 2027". A missing year
 * comes from the group heading ("January 2027"). Returns null for anything else,
 * so a wording change on TfL's side drops the window rather than inventing one.
 */
export function parseStrikeWindow(text: string, headingYear?: number): StrikeWindow | null {
    const m = WINDOW_RE.exec(text.replace(/\s+/g, ' ').trim());
    if (!m) return null;
    const endMonth = MONTHS[m[9].toLowerCase()];
    if (endMonth === undefined) return null;
    const startMonth = m[4] ? MONTHS[m[4].toLowerCase()] : endMonth;
    if (startMonth === undefined) return null;
    const endYear = m[10] ? Number(m[10]) : headingYear;
    if (!endYear) return null;
    const startYear = m[5] ? Number(m[5]) : (startMonth > endMonth ? endYear - 1 : endYear);

    const start = londonToUtc(startYear, startMonth, Number(m[3]), Number(m[1]), Number(m[2]));
    // TfL writes the end as 11:59, meaning the whole minute: end at 12:00.
    const end = londonToUtc(endYear, endMonth, Number(m[8]), Number(m[6]), Number(m[7])) + 60_000;
    if (!(end > start) || end - start > 14 * 24 * 3600_000) return null;
    return { label: text.trim(), startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() };
}

/** Every parseable strike window in the summary, oldest first. */
export function extractStrikeWindows(sections: StrikeSection[]): StrikeWindow[] {
    const out: StrikeWindow[] = [];
    for (const sec of sections) {
        if (!/strike/i.test(sec.heading) || !/date/i.test(sec.heading)) continue;
        const loose = sec.items.map((item) => ({ item, year: undefined as number | undefined }));
        const grouped = sec.groups.flatMap((g) => {
            const y = g.heading.match(/\b(20\d{2})\b/);
            return g.items.map((item) => ({ item, year: y ? Number(y[1]) : undefined }));
        });
        for (const { item, year } of [...grouped, ...loose]) {
            const w = parseStrikeWindow(item, year);
            if (w) out.push(w);
        }
    }
    return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

const HTML_ENTITIES: Record<string, string> = {
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&#x27;': "'",
    '&nbsp;': ' ',
    '&ndash;': '–',
    '&mdash;': '—',
    '&rsquo;': '’',
    '&lsquo;': '‘',
    '&ldquo;': '“',
    '&rdquo;': '”',
};

function decodeEntities(text: string): string {
    return text
        .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&[a-zA-Z0-9#]+;/g, (ent) => HTML_ENTITIES[ent] ?? ent);
}

function stripTags(html: string): string {
    return decodeEntities(
        html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
    )
        .replace(/\s+/g, ' ')
        .trim();
}

function computeContentHash(intro: string, sections: StrikeSection[]): string {
    return crypto
        .createHash('sha256')
        .update(JSON.stringify({ intro, sections }))
        .digest('hex');
}

/**
 * Extract structured sections from a single TfL CMS HTML block.
 * TfL uses `<div data-fs-style="format.h2">...</div>`, `format.h3`, `format.h4`,
 * `<p>...</p>`, and `<ul><li>...</li></ul>` (sometimes nested inside `<p>`).
 */
export function parseTflCmsBlock(html: string): StrikeSection[] {
    const sections: StrikeSection[] = [];
    let currentSection: StrikeSection | null = null;
    let currentGroup: StrikeSectionGroup | null = null;

    const normalized = html
        .replace(/<p>\s*(<ul\b)/gi, '$1')
        .replace(/(<\/ul>)\s*<\/p>/gi, '$1');

    const tokenRe =
        /<div\s+data-fs-style="format\.(h2|h3|h4)"[^>]*>([\s\S]*?)<\/div>|<h([234])[^>]*>([\s\S]*?)<\/h\3>|<ul[^>]*>([\s\S]*?)<\/ul>|<p[^>]*>([\s\S]*?)<\/p>/gi;

    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(normalized)) !== null) {
        const headingLevel = match[1] || (match[3] ? `h${match[3]}` : null);
        const headingBody = match[2] || match[4];
        const ulBody = match[5];
        const pBody = match[6];

        if (headingLevel && headingBody) {
            const text = stripTags(headingBody);
            if (!text) continue;

            if (headingLevel === 'h2') {
                currentSection = { heading: text, paragraphs: [], groups: [], items: [] };
                sections.push(currentSection);
                currentGroup = null;
            } else {
                if (!currentSection) {
                    currentSection = { heading: 'Strike information', paragraphs: [], groups: [], items: [] };
                    sections.push(currentSection);
                }
                currentGroup = { heading: text, items: [] };
                currentSection.groups.push(currentGroup);
            }
            continue;
        }

        if (ulBody !== undefined) {
            const items = Array.from(ulBody.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi))
                .map((m) => stripTags(m[1]))
                .filter(Boolean);
            if (items.length === 0) continue;

            if (!currentSection) {
                currentSection = { heading: 'Details', paragraphs: [], groups: [], items: [] };
                sections.push(currentSection);
            }
            if (currentGroup) {
                currentGroup.items.push(...items);
            } else {
                currentSection.items.push(...items);
            }
            continue;
        }

        if (pBody !== undefined) {
            const text = stripTags(pBody);
            if (!text) continue;
            if (!currentSection) {
                currentSection = { heading: 'Overview', paragraphs: [], groups: [], items: [] };
                sections.push(currentSection);
            }
            currentSection.paragraphs.push(text);
        }
    }

    return sections;
}

/**
 * Text rows of a Next.js RSC stream, by id: `21:T1a4,<text>`. The hex number is the
 * text's length in UTF-8 bytes, and nothing separates it from the next row, so the
 * length is the only safe way to find where it ends.
 *
 * Relies on the React Flight format: every other row (`5:[...]`) ends with `\n`, so
 * a text row starts either right after another text row or right after a newline.
 * We don't look for `id:T` anywhere else, because that text can turn up inside a
 * JSON row and would cut a real text short. If TfL ever broke the format, the
 * missed chunk shows up as a missing block and the parse fails safe (last good copy).
 */
function readTextChunks(stream: string): Map<string, string> {
    const chunks = new Map<string, string>();
    const rowStart = /(?:^|\n)([0-9a-f]+):T([0-9a-f]+),/gi;
    const nextRow = /([0-9a-f]+):T([0-9a-f]+),/iy;
    let m = rowStart.exec(stream);
    while (m) {
        const from = m.index + m[0].length;
        const bytes = parseInt(m[2], 16);
        // No character is shorter than one byte, so this slice always holds the text.
        const text = Buffer.from(stream.slice(from, from + bytes), 'utf8').subarray(0, bytes).toString('utf8');
        chunks.set(m[1].toLowerCase(), text);

        const end = from + text.length;
        nextRow.lastIndex = end;
        rowStart.lastIndex = end;
        m = nextRow.exec(stream) || rowStart.exec(stream);
    }
    return chunks;
}

/**
 * Unescape the Next.js App Router RSC payload (`self.__next_f.push([1,"..."])`)
 * and pull out TfL's CMS blocks (`st_content`) + intro/title/changeInfo date.
 */
export function parseTflStrikesDocument(
    rawHtml: string
): Omit<StrikesSummary, 'fetchedAt' | 'contentChangedAt' | 'contentHash'> | null {
    const titleMatch = rawHtml.match(/<title>([^<]+)<\/title>/i);
    const introMatch = rawHtml.match(/class="standard-content-page__intro-text"[^>]*>([\s\S]*?)<\/div>/i);
    const title = titleMatch ? stripTags(titleMatch[1]) : 'Strikes';
    const intro = introMatch ? stripTags(introMatch[1]) : 'Information about strikes and their impact on TfL services.';

    const rscChunks: string[] = [];
    const pushRe = /self\.__next_f\.push\(\[\s*1\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
    let pm: RegExpExecArray | null;
    while ((pm = pushRe.exec(rawHtml)) !== null) {
        try {
            rscChunks.push(JSON.parse(pm[1]));
        } catch {
            // Skip malformed chunk
        }
    }
    const rscStream = rscChunks.join('');

    const editedMatches = Array.from(
        rscStream.matchAll(/"st_last_edited_date":\{"fsType":"CMS_INPUT_DATE","name":"st_last_edited_date","value":"([^"]+)"/g)
    ).map((m) => m[1]);
    const changeDateMatch = rscStream.match(/"changeInfo":\{"date":"([^"]+)"/);
    const lastEditedAt = editedMatches[0] || changeDateMatch?.[1] || null;

    // Long text is sent as its own chunk ("21:T1a4,<html>"); the block then holds
    // only a reference to it ("$21"). Short text sits inline in the block itself.
    const textChunks = readTextChunks(rscStream);

    // Read every CMS block in page order, inline or referenced. Reading only the
    // chunks lost the whole page once TfL's strike notices got short (Dec 2026).
    const blocks: string[] = [];
    const contentRe = /"name":"st_content","value":("(?:\\.|[^"\\])*")/g;
    let cm: RegExpExecArray | null;
    while ((cm = contentRe.exec(rscStream)) !== null) {
        try {
            const value: string = JSON.parse(cm[1]);
            const ref = /^\$([0-9a-f]+)$/i.exec(value);
            const body = ref ? textChunks.get(ref[1].toLowerCase()) : value;
            if (body === undefined) {
                // A missing block could be the strike dates. Fail the parse, so the
                // last good copy stays up, rather than publish a page without them.
                console.warn(`STRIKES: ⚠️ TfL block ${value} has no text chunk; not using this copy.`);
                return null;
            }
            if (body) blocks.push(body);
        } catch {
            // Same rule as a missing block: a block we can't read could be the strike
            // dates, so keep the last good copy rather than publish a page without them.
            console.warn('STRIKES: ⚠️ TfL block is not valid JSON; not using this copy.');
            return null;
        }
    }

    if (blocks.length === 0 && textChunks.size > 0) {
        // No st_content blocks: TfL may have renamed the field. This guess misses short
        // inline notices and may pick up other text, so say so loudly in the logs.
        console.warn(`STRIKES: ⚠️ No st_content blocks on the TfL page; guessing from ${textChunks.size} text chunk(s). Check the page format.`);
        for (const body of textChunks.values()) {
            if (body.includes('data-fs-style="format.h2"') || body.includes('<p>')) blocks.push(body);
        }
    }

    if (blocks.length === 0) {
        const cmsMatch = rawHtml.match(/<div\s+id="cms-section"[^>]*>([\s\S]*?)<\/div>\s*<div\s+class="left-column-bottom-container"/i);
        if (cmsMatch && cmsMatch[1].trim()) {
            blocks.push(cmsMatch[1]);
        }
    }

    const parsedSections: StrikeSection[] = [];
    for (const block of blocks) {
        const sections = parseTflCmsBlock(block);
        for (const sec of sections) {
            if (/^travel tools$/i.test(sec.heading)) continue;
            parsedSections.push(sec);
        }
    }

    if (parsedSections.length === 0) {
        return null;
    }

    return {
        available: true,
        title,
        intro,
        sourceUrl: TFL_STRIKES_URL,
        lastEditedAt,
        sections: parsedSections,
    };
}

export class TflStrikesService {
    private static cached: StoredStrikesCache | null = null;
    private static loadedFromDb = false;
    private static inFlight: Promise<StrikesSummary> | null = null;
    private static lastFailureMs = 0;

    private static async loadPersistedCache(): Promise<StoredStrikesCache | null> {
        if (this.cached) return this.cached;
        if (this.loadedFromDb) return null;
        this.loadedFromDb = true;

        try {
            const row = await LocalDbService.get<{ value: string }>(
                'SELECT value FROM sync_metadata WHERE key = ?',
                [SQLITE_CACHE_KEY]
            );
            if (row?.value) {
                const parsed = JSON.parse(row.value) as StoredStrikesCache;
                if (parsed?.summary && typeof parsed.fetchedAtMs === 'number') {
                    this.cached = parsed;
                    return parsed;
                }
            }
        } catch (err: any) {
            // SQLite may not be initialized in isolated unit tests; degrade to RAM cache cleanly.
            console.warn(`STRIKES: ⚠️ SQLite cache read skipped: ${err?.message || err}`);
        }
        return null;
    }

    private static async persistCache(entry: StoredStrikesCache): Promise<void> {
        this.cached = entry;
        try {
            await LocalDbService.run(
                'INSERT OR REPLACE INTO sync_metadata (key, value) VALUES (?, ?)',
                [SQLITE_CACHE_KEY, JSON.stringify(entry)]
            );
        } catch (err: any) {
            console.warn(`STRIKES: ⚠️ SQLite cache write skipped: ${err?.message || err}`);
        }
    }

    static async getStrikesSummary(forceRefresh = false): Promise<StrikesSummary> {
        const existing = await this.loadPersistedCache();
        const now = Date.now();
        if (!forceRefresh && existing && now - existing.fetchedAtMs < CACHE_TTL_MS) {
            return existing.summary;
        }

        if (!forceRefresh && now - this.lastFailureMs < FAILURE_BACKOFF_MS) {
            return existing ? existing.summary : this.unavailableSummary();
        }

        if (this.inFlight) return this.inFlight;

        this.inFlight = (async (): Promise<StrikesSummary> => {
            const prev = existing;
            const headers: Record<string, string> = {
                'User-Agent': 'StationlyWebStatusBot/1.0 (+https://stationly.co.uk)',
                Accept: 'text/html,application/xhtml+xml',
            };
            if (prev?.etag) headers['If-None-Match'] = prev.etag;
            if (prev?.lastModified) headers['If-Modified-Since'] = prev.lastModified;

            try {
                const response = await axios.get<string>(TFL_STRIKES_URL, {
                    timeout: REQUEST_TIMEOUT_MS,
                    responseType: 'text',
                    headers,
                    validateStatus: (status) => (status >= 200 && status < 300) || status === 304,
                });

                const nowMs = Date.now();
                const nowIso = new Date(nowMs).toISOString();

                if (response.status === 304 && prev) {
                    const updated: StoredStrikesCache = {
                        ...prev,
                        summary: { ...prev.summary, fetchedAt: nowIso },
                        fetchedAtMs: nowMs,
                    };
                    await this.persistCache(updated);
                    return updated.summary;
                }

                const parsed = parseTflStrikesDocument(response.data);
                if (parsed) {
                    const contentHash = computeContentHash(parsed.intro, parsed.sections);
                    const unchanged = prev?.summary.contentHash === contentHash;
                    const contentChangedAt = unchanged
                        ? prev.summary.contentChangedAt || parsed.lastEditedAt || nowIso
                        : parsed.lastEditedAt || nowIso;

                    const summary: StrikesSummary = {
                        ...parsed,
                        contentHash,
                        contentChangedAt,
                        fetchedAt: nowIso,
                    };
                    await this.persistCache({
                        summary,
                        fetchedAtMs: nowMs,
                        etag: typeof response.headers?.etag === 'string' ? response.headers.etag : prev?.etag,
                        lastModified:
                            typeof response.headers?.['last-modified'] === 'string'
                                ? response.headers['last-modified']
                                : prev?.lastModified,
                    });
                    if (!unchanged) {
                        console.log(`STRIKES: ✅ Updated TfL strikes cache (${parsed.sections.length} section(s), hash ${contentHash.slice(0, 8)}).`);
                    }
                    return summary;
                }

                console.warn('STRIKES: ⚠️ Parsed zero sections from TfL strikes page; returning fallback.');
            } catch (err: any) {
                console.warn(`STRIKES: ⚠️ Failed to fetch TfL strikes page: ${err?.message || err}`);
            }

            this.lastFailureMs = Date.now();
            return prev ? prev.summary : this.unavailableSummary();
        })();

        try {
            return await this.inFlight;
        } finally {
            this.inFlight = null;
        }
    }

    private static unavailableSummary(): StrikesSummary {
        return {
            available: false,
            title: 'Strikes',
            intro: 'Information about strikes and their impact on TfL services.',
            sourceUrl: TFL_STRIKES_URL,
            lastEditedAt: null,
            contentChangedAt: null,
            fetchedAt: new Date().toISOString(),
            contentHash: null,
            sections: [],
        };
    }

    /** Test hook: forget every cached and backoff state. */
    static resetForTests(): void {
        this.cached = null;
        this.loadedFromDb = true;
        this.inFlight = null;
        this.lastFailureMs = 0;
    }
}
