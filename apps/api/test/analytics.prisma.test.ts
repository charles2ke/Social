import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "@social/db";
import { createPrismaAnalyticsRepository } from "../src/analytics.js";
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
