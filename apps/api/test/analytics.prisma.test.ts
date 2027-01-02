import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "@social/db";
import { captureSnapshots, createPrismaAnalyticsRepository } from "../src/analytics.js";
import { createPrismaPostRepository } from "../src/posts.js";
import { testDatabaseUrl } from "../../../packages/db/test/setup.js";

const prisma = createPrismaClient({ databaseUrl: testDatabaseUrl() });
const posts = await createPrismaPostRepository({ prisma });

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.post.deleteMany();
});

describe("Postgres analytics repository", () => {
  it("remembers a failed capture across instances without listing it", async () => {
    const { id: postId } = await posts.create({ text: "Hi", platforms: ["linkedin"] });
    const from = new Date(Date.now() - 60_000);
    await (await createPrismaAnalyticsRepository({ prisma })).addFailure({ postId, platform: "linkedin" });

    const analytics = await createPrismaAnalyticsRepository({ prisma });
    const to = new Date(Date.now() + 60_000);
    expect(await analytics.attempted(from, to)).toEqual([{ postId, platform: "linkedin" }]);
    expect(await analytics.list({ from, to, includeBaseline: true })).toEqual([]);
  });

  it("serializes concurrent captures across repository instances", async () => {
    const { id: postId } = await posts.create({ text: "capture race", platforms: ["linkedin"] });
    const attempts = { analyticsAttempts: async () => [{ postId, platform: "linkedin" as const, externalPostId: "external-1", accountId: undefined, completedAt: new Date().toISOString() }] };
    const firstAnalytics = await createPrismaAnalyticsRepository({ prisma });
    const secondAnalytics = await createPrismaAnalyticsRepository({ prisma });
    let markFetchStarted!: () => void;
    let finishFetch!: (metrics: { likes: number }) => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const fetchMetrics = () => {
      markFetchStarted();
      return new Promise<{ likes: number }>((resolve) => { finishFetch = resolve; });
    };
    const capture = (analytics: typeof firstAnalytics, fetch = fetchMetrics) =>
      captureSnapshots({ posts: attempts, analytics, fetchMetrics: fetch, minAgeMs: 60_000 });

    const firstCapture = capture(firstAnalytics);
    await fetchStarted;
    expect(await capture(secondAnalytics, async () => ({ likes: 2 }))).toEqual({ captured: 0, skipped: 1, failed: [] });
    finishFetch({ likes: 1 });
    expect(await firstCapture).toEqual({ captured: 1, skipped: 0, failed: [] });
    expect(await capture(secondAnalytics, async () => ({ likes: 2 }))).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(await prisma.analyticsSnapshot.count({ where: { postId } })).toBe(1);
  });

  it("uses claim-time recency when a snapshot completes after another caller started", async () => {
    const { id: postId } = await posts.create({ text: "stale capture start", platforms: ["linkedin"] });
    const attempts = { analyticsAttempts: async () => [{ postId, platform: "linkedin" as const, externalPostId: "external-2", accountId: undefined, completedAt: new Date().toISOString() }] };
    const analytics = await createPrismaAnalyticsRepository({ prisma });
    const startedAt = new Date();
    let markFetchStarted!: () => void;
    let finishFetch!: (metrics: { likes: number }) => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const fetchMetrics = () => {
      markFetchStarted();
      return new Promise<{ likes: number }>((resolve) => { finishFetch = resolve; });
    };

    const firstCapture = captureSnapshots({ posts: attempts, analytics, fetchMetrics, minAgeMs: 60_000, now: startedAt });
    await fetchStarted;
    finishFetch({ likes: 1 });
    expect(await firstCapture).toEqual({ captured: 1, skipped: 0, failed: [] });

    const staleFetch = async () => ({ likes: 2 });
    expect(await captureSnapshots({ posts: attempts, analytics, fetchMetrics: staleFetch, minAgeMs: 60_000, now: startedAt }))
      .toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(await prisma.analyticsSnapshot.count({ where: { postId } })).toBe(1);
  });

  it("fences snapshot and failure writes from a claim that expired and was replaced", async () => {
    const { id: postId } = await posts.create({ text: "fenced capture", platforms: ["linkedin"] });
    const analytics = await createPrismaAnalyticsRepository({ prisma });
    const target = { postId, platform: "linkedin" as const };
    expect(await analytics.claim(target, { minAgeMs: 60_000, token: "old-claim", leaseMs: 60_000 })).toBe(true);

    await prisma.analyticsCaptureClaim.updateMany({
      where: { postId, platform: "LINKEDIN" },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    expect(await analytics.claim(target, { minAgeMs: 60_000, token: "replacement-claim", leaseMs: 60_000 })).toBe(true);

    expect(await analytics.addClaimed({
      ...target,
      externalPostId: "external-3",
      metrics: { likes: 3 },
    }, "old-claim", 60_000)).toBe(false);
    expect(await analytics.addFailureClaimed(target, "old-claim", 60_000)).toBe(false);
    expect(await prisma.analyticsSnapshot.count({ where: { postId } })).toBe(0);
  });

  it("adds only the latest earlier snapshot of each post and platform as the baseline", async () => {
    const analytics = await createPrismaAnalyticsRepository({ prisma });
    const [a, b] = [await posts.create({ text: "a", platforms: ["linkedin"] }), await posts.create({ text: "b", platforms: ["linkedin"] })];
    const row = (postId: string, day: string, likes: number, externalPostId: string | null = postId) =>
      ({ postId, platform: "LINKEDIN" as const, externalPostId, metrics: { likes }, capturedAt: new Date(day) });
    await prisma.analyticsSnapshot.createMany({
      // The row without an external id is a later failure, which must not hide the baseline.
      data: [row(a.id, "2026-01-01", 1), row(b.id, "2026-01-02", 2), row(a.id, "2026-01-03", 3), row(a.id, "2026-01-04", 0, null), row(a.id, "2026-02-02", 4)],
    });

    const listed = await analytics.list({ from: new Date("2026-02-01"), to: new Date("2026-02-28"), includeBaseline: true });
    expect(listed.map(({ metrics }) => metrics.likes)).toEqual([2, 3, 4]);
  });
});
