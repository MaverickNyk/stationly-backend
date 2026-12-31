import { RailDataReplica } from './railDataReplica';

/**
 * Which train companies serve a National Rail station: every company whose
 * trains call there to pick up or set down in Network Rail's full timetable
 * (scripts/buildRailTimetable.ts), so a station's settings offer all of them
 * and not only the ones on its board at that moment (owner, 2026-12-24).
 *
 * Firestore `railStationOperators/{stationId}`: `{ ops: { code: madeAt } }`,
 * `madeAt` being when that timetable was made. Written only by
 * scripts/applyRailTimetable.ts; every server reads its own copy in memory
 * (RailDataReplica), so a request never reads Firestore and never calls
 * National Rail.
 */

/** Only real timestamps: a malformed field must not stand for a company. */
export function opsOf(raw: unknown): Record<string, number> {
    const ops: Record<string, number> = {};
    for (const [code, at] of Object.entries((raw as Record<string, unknown>) || {})) {
        if (typeof at === 'number' && Number.isFinite(at)) ops[code] = at;
    }
    return ops;
}

export class RailStationOperators {
    /** The companies that serve [stationId], sorted; none for a station the timetable has no trains at. */
    static of(stationId: string): string[] {
        return Object.keys(opsOf(RailDataReplica.docs.railStationOperators.get(stationId)?.ops)).sort();
    }

    /** How many stations have a record (0 before the copy is read, or before the first timetable is applied). */
    static size(): number {
        return RailDataReplica.docs.railStationOperators.size;
    }

    /** Changes whenever the records do: for memos built from [of]. */
    static stamp(): string {
        return `${RailDataReplica.stamp()}:${this.size()}`;
    }
}
