/**
 * Proactive interval gate for Notion API calls (~2.7 req/sec under the 3 req/sec ceiling).
 */

import { log } from "../utils/logger.ts";

/** Minimum spacing between outbound API attempts (~2.7 req/sec). */
export const MIN_INTERVAL_MS = 370;

/**
 * Epoch ms at which the next request slot opens. Reserved synchronously (no
 * await between read and write), so concurrent callers each claim a distinct,
 * spaced slot instead of racing on a shared "last request" timestamp — the bug
 * that let two parallel crawl branches fire in lockstep and blow the ceiling.
 */
let nextAvailableAt = 0;

/**
 * Epoch ms of the last actual dispatch. Timers that fire late (event-loop stall)
 * can wake together, so each waiter re-checks this before it is released.
 */
let lastDispatchAt = Number.NEGATIVE_INFINITY;

/**
 * Sleep for `ms` milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reserve the next API call slot, wait until it opens, then wait again if a
 * late-waking sibling dispatched less than MIN_INTERVAL_MS ago.
 */
export async function waitForSlot(): Promise<void> {
  const now = Date.now();
  const scheduledAt = Math.max(now, nextAvailableAt);
  nextAvailableAt = scheduledAt + MIN_INTERVAL_MS;

  const waitMs = scheduledAt - now;
  if (waitMs > 0) {
    log.debug(`[rate-limiter] pacing: waiting ${waitMs}ms before next call`);
    await sleep(waitMs);
  }

  let gapMs = lastDispatchAt + MIN_INTERVAL_MS - Date.now();
  while (gapMs > 0) {
    await sleep(gapMs);
    gapMs = lastDispatchAt + MIN_INTERVAL_MS - Date.now();
  }

  lastDispatchAt = Date.now();
  nextAvailableAt = Math.max(nextAvailableAt, lastDispatchAt + MIN_INTERVAL_MS);
}

/**
 * Reset gate state (for tests).
 */
export function resetRateLimiterState(): void {
  nextAvailableAt = 0;
  lastDispatchAt = Number.NEGATIVE_INFINITY;
}
