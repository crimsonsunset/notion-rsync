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
 * Reserve the next API call slot and wait until it opens.
 */
export async function waitForSlot(): Promise<void> {
  const now = Date.now();
  const scheduledAt = Math.max(now, nextAvailableAt);
  nextAvailableAt = scheduledAt + MIN_INTERVAL_MS;

  const waitMs = scheduledAt - now;
  if (waitMs > 0) {
    log.debug(`[rate-limiter] pacing: waiting ${waitMs}ms before next call`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/**
 * Reset gate state (for tests).
 */
export function resetRateLimiterState(): void {
  nextAvailableAt = 0;
}
