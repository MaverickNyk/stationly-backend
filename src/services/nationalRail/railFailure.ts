/**
 * What a failed National Rail look means for a learning pass, shared by the
 * quick sweep (scripts/learnRailNow.ts) and the background round
 * (railLearnRound.ts) so both stop and skip alike.
 *
 * Some station codes get a server error every time (GLT, 2026-12: both
 * December sweeps stopped there, and the background round asked it every 15
 * minutes and never moved on, PR #211 review). So one station's 5xx skips that
 * station; only several in a row, which looks like National Rail itself being
 * down, stop. A refused key (401, 403) or a quota refusal (a 429 that is not
 * the gateway's spike arrest) always stops.
 */

/** Server errors in a row that mean National Rail is down, not one bad station. */
export const SERVER_ERRORS_IN_A_ROW = 5;

/** Whether [why] is a National Rail server error (HTTP 5xx). */
export function isServerError(why: string): boolean {
    return /HTTP 5\d\d\b/.test(why);
}

/**
 * 'stop' for a refused key or quota, or for the SERVER_ERRORS_IN_A_ROW-th server
 * error in a row ([serverErrorsInRow] counts this one); 'skip' for anything else
 * (the spike arrest, one station's 5xx, a timeout).
 */
export function afterFailure(why: string, busy: boolean, serverErrorsInRow: number): 'stop' | 'skip' {
    if (busy) return 'skip';
    if (/HTTP (401|403|429)\b/.test(why)) return 'stop';
    if (isServerError(why)) return serverErrorsInRow >= SERVER_ERRORS_IN_A_ROW ? 'stop' : 'skip';
    return 'skip';
}
