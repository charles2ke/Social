import { describe, expect, it, vi } from "vitest";
import type { PlatformId } from "@social/core";
import { createMemoryPostRepository } from "../src/posts.js";

const published = async (platform: PlatformId) => ({ platformPostId: `${platform}-1`, publishedAt: new Date() });

describe("memory publish account retries", () => {
  it("returns a failed outcome when account resolution throws", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const publish = vi.fn(published);

    const result = await posts.publishNow(draft.id, {
      publish,
      accountIdFor: async () => {
        throw new Error("account lookup failed");
      },
    });

    expect(result?.post.status).toBe("failed");
    expect(result?.post.lastError).toContain("account lookup failed");
    expect(publish).not.toHaveBeenCalled();
  });

  it("preserves the original account ID across a retry", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const accountIdFor = vi.fn(async () => "acct-replacement");
    const publish = vi.fn(async (_platform: PlatformId, _draft: unknown, accountId: string | null) => {
      if (accountId === "acct-original") throw new Error("A failed");
      throw new Error("unexpected account");
    });

    const first = await posts.publishNow(draft.id, {
      publish,
      accountIdFor: async () => "acct-original",
    });
    expect(first?.post.status).toBe("failed");

    const retriedPublish = vi.fn(published);
    const retried = await posts.publishNow(draft.id, {
      publish: retriedPublish,
      accountIdFor,
    });

    expect(accountIdFor).not.toHaveBeenCalled();
    expect(retriedPublish).toHaveBeenCalledWith("linkedin", expect.anything(), "acct-original");
    expect(retried?.post.attempts?.[0]?.accountId).toBe("acct-original");
  });
});
