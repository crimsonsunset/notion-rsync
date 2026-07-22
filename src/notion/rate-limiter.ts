/**
 * Proactive interval gate for Notion API calls (~2.7 req/sec under the 3 req/sec ceiling).
 */

/** Minimum spacing between outbound API attempts (~2.7 req/sec). */
export const MIN_INTERVAL_MS = 370;

let lastRequestAt = 0;

/**
 * Wait until the next API call slot is available, then reserve it.
 */
export async function waitForSlot(): Promise<void> {
  const now = Date.now();
  const elapsed = now - lastRequestAt;
  if (elapsed < MIN_INTERVAL_MS) {
    await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL_MS - elapsed));
  }
  lastRequestAt = Date.now();
}

/**
 * Reset gate state (for tests).
 */
export function resetRateLimiterState(): void {
  lastRequestAt = 0;
}
