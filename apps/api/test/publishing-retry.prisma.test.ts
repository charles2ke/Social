import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claimDuePosts, createPrismaClient, recordAttempt } from "@social/db";
import { publishClaimedPost } from "../src/publishing.js";
import { testDatabaseUrl } from "../../../packages/db/test/setup.js";

const prisma = createPrismaClient({ databaseUrl: testDatabaseUrl() });

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.platformPublishAttempt.deleteMany();
  await prisma.post.deleteMany();
  await prisma.account.deleteMany();
});

describe("Prisma publish retry account binding", () => {
  it("publishes with A after A fails, even when B is selected for the retry", async () => {
    const accountA = await prisma.account.create({
      data: { id: "acct-a", platform: "LINKEDIN", displayName: "A", externalId: "a", requiresReconnect: true },
    });
    await prisma.account.create({
      data: { id: "acct-b", platform: "LINKEDIN", displayName: "B", externalId: "b" },
    });
    const post = await prisma.post.create({
      data: {
        content: "retry me",
        status: "SCHEDULED",
        platforms: ["LINKEDIN"],
        scheduledFor: new Date(Date.now() - 1000),
      },
    });
    await recordAttempt(prisma, {
      postId: post.id,
      platform: "LINKEDIN",
      accountId: accountA.id,
      status: "FAILED",
      error: "first attempt failed",
    });

    const [claimed] = await claimDuePosts(prisma, "worker-retry", { now: new Date(), claimTimeoutMs: 60_000 });
    expect(claimed).toBeDefined();

    const publish = vi.fn(async () => ({ platformPostId: "published-with-a", publishedAt: new Date() }));
    const accountIdFor = vi.fn(async () => "acct-b");

    await publishClaimedPost({
      prisma,
      post: claimed!,
      publish,
      accountIdFor,
      claimTimeoutMs: 60_000,
    });

    expect(accountIdFor).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith("linkedin", expect.anything(), "acct-a");
    expect(await prisma.platformPublishAttempt.findUniqueOrThrow({
      where: { postId_platform: { postId: post.id, platform: "LINKEDIN" } },
    })).toMatchObject({ accountId: "acct-a", status: "SUCCESS", externalPostId: "published-with-a" });
  });
});
