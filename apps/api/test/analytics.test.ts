import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSnapshots, createMemoryAnalyticsRepository } from "../src/analytics.js";

const HOUR = 3_600_000;
const attempt = { postId: "p1", platform: "linkedin" as const, externalPostId: "1", accountId: "acc-1", completedAt: "2026-01-01T00:00:00.000Z" };
const posts = { analyticsAttempts: vi.fn(async () => [attempt]) };
const at = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(() => {
  vi.useFakeTimers();
  at("2026-03-01T00:00:00Z");
});
afterEach(() => vi.useRealTimers());

describe("captureSnapshots", () => {
  it("skips, without storing anything, when the publishing account can't be used", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const fetchMetrics = vi.fn(async () => undefined);

    expect(await captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR })).toEqual({ captured: 0, skipped: 1, failed: [] });
    // Neither a snapshot nor a failure, so reconnecting takes effect on the next capture.
    expect(await analytics.attempted(new Date(0), new Date())).toEqual([]);
  });

  it("fetches with the publishing account and backs off after a failure", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const fetchMetrics = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue({ likes: 1 });
    const capture = () => captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR });

    expect(await capture()).toMatchObject({ captured: 0, failed: [{ postId: "p1", error: "down" }] });
    expect(await capture()).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(await analytics.list({ from: new Date(0), to: new Date() })).toEqual([]);
    vi.advanceTimersByTime(HOUR + 1);
    expect(await capture()).toEqual({ captured: 1, skipped: 0, failed: [] });
    expect(fetchMetrics).toHaveBeenLastCalledWith("linkedin", "1", "acc-1");
    expect(posts.analyticsAttempts).toHaveBeenLastCalledWith(new Date(Date.now() - 30 * 24 * HOUR));
  });
});

describe("snapshot baseline", () => {
  it("adds only the latest earlier snapshot of each post and platform, on request", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const add = async (day: string, postId: string, likes: number) => {
      at(day);
      await analytics.add({ postId, platform: "linkedin", externalPostId: postId, metrics: { likes } });
    };
    await add("2026-01-01", "a", 1);
    await add("2026-01-02", "b", 2);
    await add("2026-01-03", "a", 3);
    await add("2026-02-02", "a", 4);
    const range = { from: new Date("2026-02-01"), to: new Date("2026-02-28") };
    const likes = async (includeBaseline: boolean) => (await analytics.list({ ...range, includeBaseline })).map(({ metrics }) => metrics.likes);

    expect(await likes(false)).toEqual([4]);
    expect(await likes(true)).toEqual([2, 3, 4]);
  });
});
