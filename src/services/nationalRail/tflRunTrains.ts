/**
 * TfL's own trains in National Rail's data: London Overground (`LO`), the
 * Elizabeth line (`XR`) and London Underground (`LT`, the Bakerloo line to
 * Harrow & Wealdstone and the District line to Richmond and Wimbledon, on
 * Network Rail track).
 *
 * National Rail boards show National Rail trains only (owner, 2027-01-01):
 * these trains have their own modes in Stationly, with TfL's own boards at
 * TfL's own station ids (910G…, 940G…), so a rail board listing them said the
 * same trains twice and differently. What leaves them out, and where:
 *
 *  - boards: both transforms drop them (this file's [isTflRun]; the Syncer's
 *    twin is `TflRunTrains.java`, same codes, in lockstep), buses replacing
 *    them too;
 *  - fetching: a full board holding them gets the longer list, so a shared
 *    station still shows up to forty trains, TfL's among them, before theirs
 *    are left out (railBoardService.ts, the Syncer's LdbwsRestSource), and no
 *    call is spent on their stops;
 *  - setup: their journeys add no destinations (railTimetable.ts), and the
 *    company lists the app is sent leave them out ([withoutTflRun]). They stay
 *    in the stored companies, because the rule that leaves a station whose
 *    only trains are TfL's to its TfL boards reads them
 *    (NationalRailSelection.onlyTflModes).
 *
 * docs/national-rail/CONTRACT.md §4 and OPERATIONS.md "TfL trains".
 */

/** London Overground, the Elizabeth line, London Underground. */
export const TFL_RUN_COMPANIES: ReadonlySet<string> = new Set(['LO', 'XR', 'LT']);

/** Whether a National Rail operator code is one of TfL's own services. */
export function isTflRun(code: string | null | undefined): boolean {
    return !!code && TFL_RUN_COMPANIES.has(code.trim().toUpperCase());
}

/** [codes] without TfL's own, in their order: what a station's company list shows. */
export function withoutTflRun(codes: readonly string[]): string[] {
    return codes.filter(code => !isTflRun(code));
}
