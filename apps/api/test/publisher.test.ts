import { afterEach, describe, expect, it, vi } from "vitest";
import { adapters, PrePublishError, type PostDraft } from "@social/core";
import { createMemoryAccountRepository } from "../src/accounts.js";
import { createPublisher } from "../src/publisher.js";

const draft: PostDraft = { id: "post-1", text: "hello", media: [] };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("publisher", () => {
  it.each(["TimeoutError", "AbortError"])("marks a token refresh %s as pre-publish", async (name) => {
    const repository = createMemoryAccountRepository();
    await repository.connect("linkedin", { id: "acct", name: "Account" }, {
      accessToken: "old",
      refreshToken: "refresh",
      expiresAt: new Date(0),
    });
    const refreshed = { accessToken: "new", expiresAt: new Date(Date.now() + 3_600_000) };
    const refresh = vi.spyOn(adapters.linkedin, "refreshToken")
      .mockRejectedValueOnce(new DOMException('refresh timed out {"access_token":"secret"}', name))
      .mockResolvedValueOnce(refreshed);
    const publish = vi.spyOn(adapters.linkedin, "publish").mockResolvedValue({ platformPostId: "id", publishedAt: new Date() });
    const publisher = createPublisher(repository, { mockMode: false });

    const first = publisher.publish("linkedin", draft);
    await expect(first).rejects.toBeInstanceOf(PrePublishError);
    await expect(first).rejects.toMatchObject({
      name: "PrePublishError",
      message: 'refresh timed out {"access_token":"[redacted]"}',
    });
    expect(refresh).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();

    await expect(publisher.publish("linkedin", draft)).resolves.toMatchObject({ platformPostId: "id" });
    expect(publish).toHaveBeenCalledWith(refreshed, draft);
  });

  it("marks credential lookup errors before calling the adapter", async () => {
    const repository = createMemoryAccountRepository();
    vi.spyOn(repository, "findByPlatform").mockRejectedValue(new DOMException("lookup timed out", "TimeoutError"));
    const publish = vi.spyOn(adapters.linkedin, "publish");
    const publisher = createPublisher(repository, { mockMode: false });

    await expect(publisher.publish("linkedin", draft)).rejects.toBeInstanceOf(PrePublishError);
    expect(publish).not.toHaveBeenCalled();
  });

  it("leaves adapter timeouts unchanged because a send may already have happened", async () => {
    const repository = createMemoryAccountRepository();
    const timeout = new DOMException("send timed out", "TimeoutError");
    const publish = vi.spyOn(adapters.linkedin, "publish").mockRejectedValue(timeout);
    const publisher = createPublisher(repository, { mockMode: true });

    await expect(publisher.publish("linkedin", draft)).rejects.toBe(timeout);
    expect(publish).toHaveBeenCalledOnce();
  });
});
