import { describe, expect, it, vi } from "vitest";
import { adapters, platformIds, type PlatformId } from "@social/core";
import { createMemoryAccountRepository } from "../src/accounts.js";
import { createPublisher } from "../src/publisher.js";

describe("publisher connection requirements", () => {
  it("blocks publishing with a legacy Facebook token until the account is reconnected", async () => {
    const storedAccounts = createMemoryAccountRepository();
    const connected = await storedAccounts.connect("facebook", { id: "page-1", name: "Test Page" }, { accessToken: "legacy-user-token" });
    const repository = {
      ...storedAccounts,
      findByPlatform: vi.fn(async (platform: PlatformId) =>
        platform === "facebook" ? { ...connected, requiresReconnect: true } : undefined,
      ),
      readToken: vi.fn(storedAccounts.readToken),
    };
    const publisher = createPublisher(repository, { mockMode: false });

    await expect(publisher.publish("facebook", {
      text: "Ready to publish",
      media: [{ url: "https://cdn.example/image.jpg", kind: "image" }],
    })).rejects.toThrow(/reconnect this Facebook Page in Setup.*before publishing/i);
    expect(repository.readToken).not.toHaveBeenCalled();

    await expect(publisher.tokenFor("facebook")).resolves.toMatchObject({ accessToken: "legacy-user-token" });
  });

  it("allows historical analytics tokens but blocks publishing for a pinned legacy account", async () => {
    const storedAccounts = createMemoryAccountRepository();
    const legacy = await storedAccounts.connect("facebook", { id: "legacy", name: "Old user" }, { accessToken: "user-token" });
    const repository = {
      ...storedAccounts,
      get: vi.fn(async () => ({ ...legacy, requiresReconnect: true })),
      findByPlatform: vi.fn(storedAccounts.findByPlatform),
    };
    const publisher = createPublisher(repository, { mockMode: false });

    await expect(publisher.tokenFor("facebook", legacy.id)).resolves.toMatchObject({ accessToken: "user-token" });
    await expect(publisher.publish("facebook", { text: "Hello" }, legacy.id)).rejects.toThrow(/reconnect/i);
    expect(repository.findByPlatform).not.toHaveBeenCalled();
  });

  it("publishes with the same account whose connection was checked without resolving it again", async () => {
    const storedAccounts = createMemoryAccountRepository();
    const page = await storedAccounts.connect("facebook", { id: "page", name: "Page" }, { accessToken: "page-token" });
    const repository = {
      ...storedAccounts,
      findByPlatform: vi.fn(storedAccounts.findByPlatform),
      get: vi.fn(storedAccounts.get),
    };
    const publish = vi.spyOn(adapters.facebook, "publish").mockResolvedValue({ platformPostId: "post", publishedAt: new Date() });
    try {
      await createPublisher(repository, { mockMode: false }).publish("facebook", { text: "Hello" });
      expect(repository.findByPlatform).toHaveBeenCalledTimes(1);
      expect(repository.get).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ accessToken: "page-token", externalId: page.externalId }),
        { text: "Hello" },
      );
    } finally {
      publish.mockRestore();
    }
  });

  it.each(["missing", "wrong-platform"])("keeps explicit %s account validation for tokens and publishing", async (kind) => {
    const repository = createMemoryAccountRepository();
    await repository.connect("facebook", { id: "page", name: "Page" }, { accessToken: "page-token" });
    const wrong = await repository.connect("linkedin", { id: "other", name: "Other" }, { accessToken: "other-token" });
    const accountId = kind === "missing" ? "missing" : wrong.id;
    const publisher = createPublisher(repository, { mockMode: true });

    await expect(publisher.tokenFor("facebook", accountId)).rejects.toThrow(/account that owns this publish attempt/);
    await expect(publisher.publish("facebook", { text: "Hello" }, accountId)).rejects.toThrow(/account that owns this publish attempt/);
  });

  it.each(platformIds.filter((platform) => platform !== "facebook"))("keeps %s credentials usable without a Facebook upgrade", async (platform) => {
    const repository = createMemoryAccountRepository();
    const account = await repository.connect(platform, { id: "provider-account", name: "Provider" }, { accessToken: "provider-token" });
    const publisher = createPublisher(repository, { mockMode: false });

    await expect(publisher.tokenFor(platform, account.id)).resolves.toMatchObject({
      accessToken: "provider-token",
      externalId: "provider-account",
    });
  });
});
