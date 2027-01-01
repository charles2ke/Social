import { describe, expect, it, vi } from "vitest";
import { createAdapters, PrePublishError, type PlatformId } from "@social/core";
import { createMemoryPostRepository } from "../src/posts.js";
import { isUnknownPublishError } from "../src/publish-outcome.js";

const media = [{ url: "https://example.com/a.jpg", kind: "image" as const }];
const published = async (platform: PlatformId) => ({ platformPostId: `${platform}-1`, publishedAt: new Date() });

describe("publish outcome classification", () => {
  it.each(["TimeoutError", "AbortError"])("classifies a direct %s as unknown", (name) => {
    expect(isUnknownPublishError(new DOMException("provider send stalled", name))).toBe(true);
  });

  it("classifies send-phase connection resets as unknown", () => {
    expect(isUnknownPublishError(new TypeError("fetch failed"))).toBe(true);
  });

  it("classifies pre-publish timeout markers as retryable failures", () => {
    expect(isUnknownPublishError(new PrePublishError(new DOMException("credential refresh stalled", "TimeoutError")))).toBe(false);
  });
});

describe("post repository", () => {
  it("does not resend after a malformed provider success response", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const fetch = vi.fn().mockResolvedValue(new Response("{broken"));
    const adapter = createAdapters({ env: { MOCK_MODE: "false" }, fetch }).linkedin;
    const publish = vi.fn(() => adapter.publish({ accessToken: "token", externalId: "account" }, { text: "hello" }));
    const first = await posts.publishNow(draft.id, { publish });
    expect(first?.claimed && first.results).toMatchObject([{ platform: "linkedin", status: "unknown" }]);
    await posts.publishNow(draft.id, { publish });
    expect(fetch).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it.each(["success", "pending"] as const)("permits unchanged payloads but rejects mutations with a %s outcome", async (outcome) => {
    const posts = createMemoryPostRepository();
    const input = {
      text: "original",
      media: [{ url: "https://example.com/a.jpg", kind: "image" as const, altText: "" }],
      platforms: ["linkedin", "facebook"] as PlatformId[],
      platformOverrides: { linkedin: { text: "LinkedIn" }, facebook: { text: "Facebook" } },
    };
    const post = await posts.create(input);
    await posts.publishNow(post.id, { publish: async (platform) => {
      if (platform === "facebook") throw new Error("failed");
      if (outcome === "pending") throw new DOMException("timeout", "TimeoutError");
      return published(platform);
    } });
    const unchanged = {
      ...input,
      media: [{ kind: "image" as const, url: input.media[0].url }],
      platformOverrides: { facebook: { text: "Facebook" }, linkedin: { text: "LinkedIn" } },
    };
    expect(await posts.update(post.id, unchanged)).toMatchObject({ status: "failed" });
    const when = new Date(Date.now() + 60_000);
    expect(await posts.schedule(post.id, when, unchanged)).toMatchObject({ scheduled: true, post: { scheduledFor: when.toISOString() } });
    for (const changes of [
      { text: "changed" },
      { media: [{ url: "https://example.com/b.jpg", kind: "image" as const }] },
      { platforms: ["facebook"] as PlatformId[] },
      { platformOverrides: {} },
    ]) {
      expect(await posts.schedule(post.id, new Date(when.getTime() + 1000), changes)).toMatchObject({
        scheduled: false, post: { status: "scheduled", scheduledFor: when.toISOString() },
      });
      expect(await posts.update(post.id, changes)).toMatchObject({ text: "original", scheduledFor: when.toISOString() });
      expect(await posts.publishNow(post.id, { publish: vi.fn(published) }, changes)).toMatchObject({ claimed: false });
    }
    const retry = vi.fn(published);
    const result = await posts.publishNow(post.id, { publish: retry }, unchanged);
    expect(result?.claimed).toBe(true);
    expect(retry.mock.calls.map(([platform]) => platform)).toEqual(["facebook"]);
  });

  it("treats omitted and empty overrides as equivalent for a retry", async () => {
    const posts = createMemoryPostRepository();
    const post = await posts.create({ text: "hello", platforms: ["linkedin", "facebook"] });
    await posts.publishNow(post.id, { publish: async (platform) => {
      if (platform === "facebook") throw new Error("failed");
      return published(platform);
    } });
    expect(await posts.schedule(post.id, new Date(), { platformOverrides: {} })).toMatchObject({ scheduled: true });
    expect(await posts.publishNow(post.id, { publish: vi.fn(published) }, { platformOverrides: {} })).toMatchObject({ claimed: true });
  });

  it("refuses finalization for empty, failed, or terminal posts", async () => {
    const posts = createMemoryPostRepository();
    const empty = await posts.create({ text: "empty" });
    expect(await posts.finalize(empty.id)).toMatchObject({ finalized: false, post: { status: "draft" } });
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    await posts.publishNow(draft.id, { publish: async () => { throw new Error("failed"); } });
    expect(await posts.finalize(draft.id)).toMatchObject({ finalized: false, post: { status: "failed" } });
    await posts.cancel(draft.id);
    expect(await posts.finalize(draft.id)).toMatchObject({ finalized: false, post: { status: "cancelled" } });
  });

  it("blocks content and target edits while delivery attempts are pending or successful", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "original", platforms: ["linkedin"] });
    await posts.publishNow(draft.id, { publish: async () => { throw new DOMException("provider stalled", "TimeoutError"); } });
    expect(await posts.update(draft.id, { text: "edited" })).toMatchObject({ text: "original", status: "failed" });
    expect(await posts.schedule(draft.id, new Date(Date.now() + 60_000), { platforms: ["facebook"] })).toMatchObject({ scheduled: false, post: { platforms: ["linkedin"], status: "failed" } });
    expect(await posts.publishNow(draft.id, {
      publish: async () => { throw new Error("should not publish"); },
    }, { text: "edited" })).toMatchObject({ claimed: false, post: { text: "original", status: "failed" } });

    const pending = await posts.get(draft.id);
    const reconciliationToken = pending?.attempts?.[0]?.reconciliationToken;
    expect(reconciliationToken).toBeTruthy();
    await posts.reconcile(draft.id, "linkedin", {
      outcome: "published",
      expectedAttempt: reconciliationToken as string,
      externalPostId: "confirmed",
    });
    expect(await posts.update(draft.id, { media: media })).toMatchObject({ media: [], status: "failed" });
  });

  it("validates the current merged post before edits, scheduling and publishing", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const when = new Date(Date.now() + 60_000);
    await posts.schedule(draft.id, when);
    await expect(posts.update(draft.id, { platforms: [] })).rejects.toThrow("At least one platform is required");
    await expect(posts.update(draft.id, { platformOverrides: { linkedin: { text: "x".repeat(3001) } } })).rejects.toThrow();
    expect(await posts.get(draft.id)).toMatchObject({ status: "scheduled", platforms: ["linkedin"], text: "hello" });

    const other = await posts.create({ text: "hello", platforms: ["linkedin"] });
    await posts.update(other.id, { text: "x".repeat(3001) });
    await expect(posts.schedule(other.id, when)).rejects.toThrow();
    const publish = vi.fn(published);
    await expect(posts.publishNow(other.id, { publish })).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(await posts.get(other.id)).toMatchObject({ status: "draft", text: "x".repeat(3001) });
    await posts.update(other.id, { text: "hello", platforms: [] });
    await expect(posts.publishNow(other.id, { publish })).rejects.toThrow("At least one platform is required");
  });

  it("creates a draft that is not scheduled", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", media });
    expect(draft).toMatchObject({ text: "hello", status: "draft", media });
    expect(await posts.list("draft")).toHaveLength(1);
    expect(await posts.list("scheduled")).toHaveLength(0);
  });

  it("schedules a draft for the worker to pick up", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const when = new Date(Date.now() + 60_000);

    const scheduled = await posts.schedule(draft.id, when);

    expect(scheduled).toMatchObject({ scheduled: true, post: { id: draft.id, status: "scheduled", scheduledFor: when.toISOString() } });
  });

  it("keeps existing media on a text-only update", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", media });

    const updated = await posts.update(draft.id, { text: "goodbye" });

    expect(updated).toMatchObject({ text: "goodbye", media });
  });

  it("cancels a scheduled post", async () => {
    const posts = createMemoryPostRepository();
    const post = await posts.create({ text: "hello", platforms: ["linkedin"], scheduledFor: new Date() });

    expect(await posts.cancel(post.id)).toMatchObject({ status: "cancelled" });
  });

  it("refuses to requeue a cancelled post", async () => {
    const posts = createMemoryPostRepository();
    const post = await posts.create({ text: "hello", platforms: ["linkedin"], scheduledFor: new Date() });
    await posts.cancel(post.id);

    expect(await posts.schedule(post.id, new Date(Date.now() + 60_000))).toMatchObject({ scheduled: false, post: { status: "cancelled" } });
  });

  it("returns undefined for an unknown id", async () => {
    const posts = createMemoryPostRepository();
    expect(await posts.get("missing")).toBeUndefined();
    expect(await posts.update("missing", { text: "x" })).toBeUndefined();
    expect(await posts.cancel("missing")).toBeUndefined();
    expect(await posts.publishNow("missing", { publish: vi.fn(published) })).toBeUndefined();
  });

  it("lists the newest post first", async () => {
    const posts = createMemoryPostRepository();
    await posts.create({ text: "first" });
    await posts.create({ text: "second" });

    expect((await posts.list()).map((post) => post.text)).toEqual(["second", "first"]);
  });

  it("does not edit a post that was already published", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    await posts.publishNow(draft.id, { publish: vi.fn(published) });

    expect(await posts.update(draft.id, { text: "changed" })).toMatchObject({ text: "hello", status: "published" });
  });
});

describe("publishing a stored post now", () => {
  it("applies the changes, publishes to every platform and records the attempts", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const publish = vi.fn(published);

    const result = await posts.publishNow(draft.id, { publish }, { text: "edited", platforms: ["linkedin", "facebook"] });

    expect(publish.mock.calls.map(([platform, post]) => [platform, post.text])).toEqual([["linkedin", "edited"], ["facebook", "edited"]]);
    expect(result).toMatchObject({
      claimed: true,
      post: { status: "published", text: "edited", attempts: [{ platform: "linkedin", status: "success" }, { platform: "facebook", status: "success" }] },
      results: [{ platform: "linkedin", status: "published", platformPostId: "linkedin-1" }, { platform: "facebook", status: "published" }],
    });
  });

  it("fails the post with the error, then retries only the platform that failed", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin", "facebook"] });
    const facebookDown = vi.fn(async (platform: PlatformId) => {
      if (platform === "facebook") throw new Error('Facebook is down {"access_token":"secret-token"}');
      return published(platform);
    });

    const failed = await posts.publishNow(draft.id, { publish: facebookDown });
    expect(failed?.post).toMatchObject({ status: "failed", lastError: expect.stringContaining("facebook: Facebook is down") });
    expect(failed?.post.lastError).not.toContain("secret-token");

    const retry = vi.fn(published);
    const retried = await posts.publishNow(draft.id, { publish: retry });

    expect(retry.mock.calls.map(([platform]) => platform)).toEqual(["facebook"]);
    expect(retried?.post.status).toBe("published");
    expect(retried?.post.lastError).toBeUndefined();
  });

  it("preserves ambiguous publish outcomes and requires explicit reconciliation before retrying", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const timedOut = vi.fn(async () => { throw new DOMException("provider timed out", "TimeoutError"); });

    const first = await posts.publishNow(draft.id, { publish: timedOut });
    expect(first?.claimed && first.results).toMatchObject([{ platform: "linkedin", status: "unknown" }]);
    const attempt = first?.post.attempts?.[0];
    expect(attempt).toMatchObject({ platform: "linkedin", status: "pending", error: "provider timed out" });
    expect(attempt?.reconciliationToken).toBeTruthy();

    const retry = vi.fn(published);
    const blocked = await posts.publishNow(draft.id, { publish: retry });
    expect(retry).not.toHaveBeenCalled();
    expect(blocked?.claimed && blocked.results).toMatchObject([{ platform: "linkedin", status: "unknown" }]);

    const expectedAttempt = attempt!.reconciliationToken!;
    expect(await posts.reconcile(draft.id, "linkedin", { outcome: "published", externalPostId: "linkedin-confirmed", expectedAttempt })).toBe("reconciled");
    expect(await posts.reconcile(draft.id, "linkedin", { outcome: "resend", expectedAttempt })).toBe("conflict");
    expect(await posts.get(draft.id)).toMatchObject({
      status: "failed",
      attempts: [{ platform: "linkedin", status: "success", externalPostId: "linkedin-confirmed" }],
    });
  });

  it("treats a pre-publish timeout marker as retryable failure, not an unknown outcome", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    const prePublishFailure = vi.fn()
      .mockRejectedValueOnce(new PrePublishError(new DOMException("credential refresh timed out", "TimeoutError")))
      .mockImplementationOnce(published);

    const failed = await posts.publishNow(draft.id, { publish: prePublishFailure });
    expect(failed?.post.attempts).toMatchObject([{ platform: "linkedin", status: "failed", error: "credential refresh timed out" }]);
    expect(failed?.post.attempts?.[0]).not.toHaveProperty("reconciliationToken");

    const retried = await posts.publishNow(draft.id, { publish: prePublishFailure });
    expect(prePublishFailure).toHaveBeenCalledTimes(2);
    expect(retried?.post.status).toBe("published");
  });

  it("refuses a cancelled post", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    await posts.cancel(draft.id);
    const publish = vi.fn(published);

    expect(await posts.publishNow(draft.id, { publish })).toMatchObject({ claimed: false, post: { status: "cancelled" } });
    expect(publish).not.toHaveBeenCalled();
  });

  it("refuses a second publish while the first is still in flight", async () => {
    const posts = createMemoryPostRepository();
    const draft = await posts.create({ text: "hello", platforms: ["linkedin"] });
    let finish: () => void = () => undefined;
    const slow = vi.fn(async (platform: PlatformId) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return published(platform);
    });

    const first = posts.publishNow(draft.id, { publish: slow });
    const second = await posts.publishNow(draft.id, { publish: slow });
    finish();

    expect(second).toMatchObject({ claimed: false, post: { status: "publishing" } });
    expect((await first)?.post.status).toBe("published");
    expect(slow).toHaveBeenCalledTimes(1);
  });
});
