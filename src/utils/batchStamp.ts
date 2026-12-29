let lastStamp = 0;

/**
 * A `lastUpdatedTime` for one batch, always later than the one before. With one
 * for the whole run, a worker that synced the first batch and restarted had its
 * checkpoint at that time, and its strict "later than" skipped every other batch
 * for good (PR #208 review, P1).
 */
export function batchStamp(now: number = Date.now()): number {
    lastStamp = Math.max(now, lastStamp + 1);
    return lastStamp;
}
