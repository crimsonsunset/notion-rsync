/**
 * Tests for proactive Notion API rate-limit pacing.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from "bun:test";
import {
  waitForSlot,
  MIN_INTERVAL_MS,
  resetRateLimiterState,
} from "../rate-limiter.ts";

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
});
