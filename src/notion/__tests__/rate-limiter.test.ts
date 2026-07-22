/**
 * Tests for proactive Notion API rate-limit pacing.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from "bun:test";
import { waitForSlot, MIN_INTERVAL_MS, resetRateLimiterState } from "../rate-limiter.ts";

describe("waitForSlot", () => {
  beforeEach(() => {
    resetRateLimiterState();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("spaces consecutive calls at least MIN_INTERVAL_MS apart", async () => {
    const timestamps: number[] = [];

    const first = waitForSlot().then(() => {
      timestamps.push(Date.now());
    });
    await first;

    const second = waitForSlot().then(() => {
      timestamps.push(Date.now());
    });

    expect(jest.getTimerCount()).toBeGreaterThan(0);
    jest.advanceTimersByTime(MIN_INTERVAL_MS);
    await second;

    expect(timestamps).toHaveLength(2);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(MIN_INTERVAL_MS);
  });

  it("does not let concurrent callers fire in the same slot", async () => {
    // Prime the gate so both following callers must wait (limiter saturated).
    await waitForSlot();

    const times: number[] = [];
    const start = Date.now();

    // Fire two concurrently without awaiting the first — the race case.
    const a = waitForSlot().then(() => times.push(Date.now() - start));
    const b = waitForSlot().then(() => times.push(Date.now() - start));

    jest.advanceTimersByTime(MIN_INTERVAL_MS);
    await a;
    jest.advanceTimersByTime(MIN_INTERVAL_MS);
    await b;

    // With the old shared-timestamp read, both resolved in the same slot (delta 0).
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(MIN_INTERVAL_MS);
  });
});
