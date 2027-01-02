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
    expect(fetchMetrics).toHaveBeenLastCalledWith("linkedin", "1", "acc-1", expect.any(AbortSignal));
    expect((await analytics.list({ from: new Date(0), to: new Date() }))[0]).not.toHaveProperty("accountId");
    expect(posts.analyticsAttempts).toHaveBeenLastCalledWith(new Date(Date.now() - 30 * 24 * HOUR));
  });

  it("aborts a platform request at its deadline and releases its claim", async () => {
    const analytics = createMemoryAnalyticsRepository();
    let signal: AbortSignal | undefined;
    const fetchMetrics = vi.fn((_platform, _postId, _accountId, requestSignal: AbortSignal) => {
      signal = requestSignal;
      return new Promise<{ likes: number }>(() => {});
    });
    const capture = captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR, fetchTimeoutMs: 100 });
    await vi.waitFor(() => expect(fetchMetrics).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(100);

    expect(await capture).toMatchObject({
      captured: 0,
      failed: [{ postId: "p1", platform: "linkedin", error: "Analytics request timed out after 100 ms" }],
    });
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await analytics.claim({ postId: "p1", platform: "linkedin" }, {
      minAgeMs: 0,
      token: "after-timeout",
      leaseMs: 60_000,
    })).toBe(true);
  });

  it("serializes concurrent memory captures for the same target", async () => {
    const analytics = createMemoryAnalyticsRepository();
    let finishFetch!: (metrics: { likes: number }) => void;
    const fetchMetrics = vi.fn(() => new Promise<{ likes: number }>((resolve) => { finishFetch = resolve; }));
    const capture = () => captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR });

    const firstCapture = capture();
    await vi.waitFor(() => expect(fetchMetrics).toHaveBeenCalledOnce());
    expect(await capture()).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(fetchMetrics).toHaveBeenCalledOnce();

    finishFetch({ likes: 1 });
    expect(await firstCapture).toEqual({ captured: 1, skipped: 0, failed: [] });
    expect(await capture()).toEqual({ captured: 0, skipped: 1, failed: [] });
  });

  it("limits concurrent target captures while allowing later targets past a stalled request", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const attempts = Array.from({ length: 6 }, (_, index) => ({
      ...attempt,
      postId: `post-${index}`,
      externalPostId: `external-${index}`,
    }));
    let active = 0;
    let maximumActive = 0;
    let releaseFirst!: () => void;
    const fetchMetrics = vi.fn((_platform, externalPostId: string) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      return new Promise<{ likes: number }>((resolve) => {
        const complete = () => {
          active--;
          resolve({ likes: 1 });
        };
        if (externalPostId === "external-0") releaseFirst = complete;
        else complete();
      });
    });
    const capture = captureSnapshots({
      posts: { analyticsAttempts: vi.fn(async () => attempts) },
      analytics,
      fetchMetrics,
      minAgeMs: HOUR,
      maxConcurrency: 2,
    });

    await vi.waitFor(() => expect(fetchMetrics).toHaveBeenCalledTimes(attempts.length));
    expect(maximumActive).toBe(2);
    expect(active).toBe(1);
    releaseFirst();
    expect(await capture).toEqual({ captured: attempts.length, skipped: 0, failed: [] });
    expect(maximumActive).toBe(2);
  });

  it("checks recency at claim time when another capture finishes after this caller's start time", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const startedAt = new Date(Date.now());
    let finishFetch!: (metrics: { likes: number }) => void;
    const fetchMetrics = vi.fn(() => new Promise<{ likes: number }>((resolve) => { finishFetch = resolve; }));
    const firstCapture = captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR, now: startedAt });
    await vi.waitFor(() => expect(fetchMetrics).toHaveBeenCalledOnce());

    vi.setSystemTime(new Date(startedAt.getTime() + 1_000));
    finishFetch({ likes: 1 });
    expect(await firstCapture).toEqual({ captured: 1, skipped: 0, failed: [] });

    expect(await captureSnapshots({
      posts,
      analytics,
      fetchMetrics: vi.fn(async () => ({ likes: 2 })),
      minAgeMs: HOUR,
      now: startedAt,
    })).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(fetchMetrics).toHaveBeenCalledOnce();
  });

  it("does not persist results from a claim that expired and was taken over", async () => {
    const analytics = createMemoryAnalyticsRepository();
    let finishFetch!: (metrics: { likes: number }) => void;
    const fetchMetrics = () => new Promise<{ likes: number }>((resolve) => { finishFetch = resolve; });
    const oldCapture = captureSnapshots({ posts, analytics, fetchMetrics, minAgeMs: HOUR });
    await vi.waitFor(() => expect(finishFetch).toBeTypeOf("function"));

    vi.setSystemTime(new Date(Date.now() + 60_001));
    const target = { postId: attempt.postId, platform: attempt.platform };
    expect(await analytics.claim(target, { minAgeMs: HOUR, token: "replacement", leaseMs: 60_000 })).toBe(true);
    finishFetch({ likes: 1 });

    expect(await oldCapture).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(await analytics.list({ from: new Date(0), to: new Date(Date.now() + HOUR) })).toEqual([]);
    expect(await analytics.attempted(new Date(0), new Date(Date.now() + HOUR))).toEqual([]);
  });

  it("does not record a failed-attempt marker from an expired claim", async () => {
    const analytics = createMemoryAnalyticsRepository();
    const target = { postId: attempt.postId, platform: attempt.platform };
    expect(await analytics.claim(target, { minAgeMs: HOUR, token: "old", leaseMs: 60_000 })).toBe(true);

    vi.setSystemTime(new Date(Date.now() + 60_001));
    expect(await analytics.claim(target, { minAgeMs: HOUR, token: "replacement", leaseMs: 60_000 })).toBe(true);
    expect(await analytics.addFailureClaimed(target, "old", 60_000)).toBe(false);
    expect(await analytics.attempted(new Date(0), new Date(Date.now() + HOUR))).toEqual([]);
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
