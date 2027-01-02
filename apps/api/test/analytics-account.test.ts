import { afterEach, expect, it, vi } from "vitest";
import { adapters } from "@social/core";
import { createMemoryAccountRepository } from "../src/accounts.js";
import { createMemoryAnalyticsRepository } from "../src/analytics.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createMemoryPostRepository } from "../src/posts.js";
import { createPublisher } from "../src/publisher.js";

afterEach(() => vi.restoreAllMocks());

it("captures with the publishing account, never the replacement account, and skips disconnects", async () => {
  const accounts = createMemoryAccountRepository();
  const analytics = createMemoryAnalyticsRepository();
  const posts = createMemoryPostRepository();
  const add = vi.spyOn(analytics, "addClaimed");
  const metrics = vi.spyOn(adapters.linkedin, "getAnalytics").mockResolvedValue({ likes: 3 });
  const publish = vi.spyOn(adapters.linkedin, "publish").mockResolvedValue({ platformPostId: "original-post", publishedAt: new Date() });
  const a = await accounts.connect("linkedin", { id: "a", name: "Original" }, { accessToken: "test-original" });
  const app = await buildApp({ config: loadConfig({ MOCK_MODE: "true" }), accounts, posts, analytics, publisher: createPublisher(accounts, { mockMode: true }) });
  try {
    const draft = await posts.create({ text: "Original post", platforms: ["linkedin"] });
    expect((await app.inject({ method: "POST", url: `/posts/${draft.id}/publish`, payload: {} })).statusCode).toBe(200);
    expect(publish).toHaveBeenCalledOnce();
    expect((await posts.get(draft.id))?.attempts?.[0]).toMatchObject({ accountId: a.id, completedAt: expect.any(String) });
    await accounts.disconnect(a.id);
    const b = await accounts.connect("linkedin", { id: "b", name: "Replacement" }, { accessToken: "test-replacement" });
    expect((await app.inject({ method: "POST", url: "/analytics/snapshots", payload: {} })).json()).toEqual({ captured: 0, skipped: 1, failed: [] });
    expect(metrics).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();

    await accounts.connect("linkedin", { id: "a", name: "Original" }, { accessToken: "test-original-reconnected" });
    expect((await accounts.findByPlatform("linkedin"))?.id).toBe(b.id);
    expect((await app.inject({ method: "POST", url: "/analytics/snapshots", payload: {} })).json()).toEqual({ captured: 1, skipped: 0, failed: [] });
    expect(metrics).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "test-original-reconnected" }), { platformPostId: "original-post" }, { signal: expect.any(AbortSignal) });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ accountId: a.id }), expect.any(String), expect.any(Number));
  } finally {
    await app.close();
  }
});

it("queues a manual capture with its shorter interval behind an automatic capture", async () => {
  const accounts = createMemoryAccountRepository();
  const analytics = createMemoryAnalyticsRepository();
  const posts = createMemoryPostRepository();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const automaticStarted = new Promise<void>((resolve) => { started = resolve; });
  const attempted = vi.spyOn(analytics, "attempted").mockImplementationOnce(async () => {
    started();
    await held;
    return [];
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = await buildApp({
    config: { ...loadConfig({ MOCK_MODE: "true" }), analyticsIntervalMs: 3_600_000 },
    accounts, posts, analytics, publisher: createPublisher(accounts, { mockMode: true }),
  });
  try {
    vi.advanceTimersByTime(3_600_000);
    await automaticStarted;
    const manual = app.inject({ method: "POST", url: "/analytics/snapshots", payload: {} }).then((response) => response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(attempted).toHaveBeenCalledTimes(1);
    release();
    expect((await manual).json()).toEqual({ captured: 0, skipped: 0, failed: [] });
    expect(attempted).toHaveBeenCalledTimes(2);
    const manualFrom = attempted.mock.calls[1][0].getTime();
    expect(Date.now() - manualFrom).toBeGreaterThanOrEqual(60_000);
    expect(Date.now() - manualFrom).toBeLessThan(65_000);
  } finally {
    release();
    await app.close();
    vi.useRealTimers();
  }
});

it("cancels the automatic provider capture, its queued manual pass, and renewal before shutdown", async () => {
  const accounts = createMemoryAccountRepository();
  const analytics = createMemoryAnalyticsRepository();
  const posts = createMemoryPostRepository();
  const attempts = vi.spyOn(posts, "analyticsAttempts").mockResolvedValue([{
    postId: "post-shutdown",
    platform: "linkedin",
    externalPostId: "external-shutdown",
    accountId: undefined,
    completedAt: new Date().toISOString(),
  }]);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let requestSignal: AbortSignal | undefined;
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  vi.spyOn(adapters.linkedin, "getAnalytics").mockImplementation((_token, _post, options) => {
    requestSignal = options?.signal;
    started();
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    });
  });
  let finishRenewal!: (renewed: boolean) => void;
  let renewalStarted!: () => void;
  const renewalIsStarted = new Promise<void>((resolve) => { renewalStarted = resolve; });
  const renewal = new Promise<boolean>((resolve) => { finishRenewal = resolve; });
  vi.spyOn(analytics, "renewClaim").mockImplementation(() => {
    renewalStarted();
    return renewal;
  });
  const addClaimed = vi.spyOn(analytics, "addClaimed");
  const addFailureClaimed = vi.spyOn(analytics, "addFailureClaimed");
  const app = await buildApp({
    config: { ...loadConfig({ MOCK_MODE: "true" }), analyticsIntervalMs: 3_600_000 },
    accounts, posts, analytics, publisher: createPublisher(accounts, { mockMode: true }),
  });
  try {
    vi.advanceTimersByTime(3_600_000);
    await requestStarted;
    await vi.advanceTimersByTimeAsync(20_000);
    await renewalIsStarted;
    const manual = app.inject({ method: "POST", url: "/analytics/snapshots", payload: {} });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(attempts).toHaveBeenCalledOnce();

    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requestSignal?.aborted).toBe(true);
    expect(closed).toBe(false);
    finishRenewal(true);
    await closing;
    expect((await manual).json()).toEqual({ captured: 0, skipped: 0, failed: [] });

    expect(addClaimed).not.toHaveBeenCalled();
    expect(addFailureClaimed).not.toHaveBeenCalled();
    expect(await analytics.attempted(new Date(0), new Date())).toEqual([]);
    const target = { postId: "post-shutdown", platform: "linkedin" as const };
    expect(await analytics.claim(target, { minAgeMs: 0, token: "after-close", leaseMs: 60_000 })).toBe(true);
    await analytics.releaseClaim(target, "after-close");
  } finally {
    finishRenewal(true);
    await app.close();
    vi.useRealTimers();
  }
});

it("closes despite a stalled refresh and does not persist its late result", async () => {
  const accounts = createMemoryAccountRepository();
  const analytics = createMemoryAnalyticsRepository();
  const posts = createMemoryPostRepository();
  const account = await accounts.connect("linkedin", { id: "stalled", name: "Stalled" }, {
    accessToken: "expired-token",
    refreshToken: "refresh-token",
    expiresAt: new Date(0),
  });
  vi.spyOn(posts, "analyticsAttempts").mockResolvedValue([{
    postId: "post-stalled",
    platform: "linkedin",
    externalPostId: "external-stalled",
    accountId: account.id,
    completedAt: new Date().toISOString(),
  }]);
  let finishRefresh!: (value: { accessToken: string; expiresAt: Date }) => void;
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
  vi.spyOn(adapters.linkedin, "refreshToken").mockImplementation(() => {
    refreshStarted();
    return new Promise((resolve) => { finishRefresh = resolve; });
  });
  const writeToken = vi.spyOn(accounts, "writeToken");
  const getAnalytics = vi.spyOn(adapters.linkedin, "getAnalytics");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = await buildApp({
    config: { ...loadConfig({ MOCK_MODE: "true" }), analyticsIntervalMs: 3_600_000 },
    accounts, posts, analytics, publisher: createPublisher(accounts, { mockMode: true }),
  });
  try {
    vi.advanceTimersByTime(3_600_000);
    await started;
    await app.close();
    finishRefresh({ accessToken: "refreshed-token", expiresAt: new Date(Date.now() + 3_600_000) });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writeToken).not.toHaveBeenCalled();
    expect(getAnalytics).not.toHaveBeenCalled();
  } finally {
    await app.close();
    vi.useRealTimers();
  }
});

it("waits for a started credential write before app shutdown completes", async () => {
  const accounts = createMemoryAccountRepository();
  const analytics = createMemoryAnalyticsRepository();
  const posts = createMemoryPostRepository();
  const account = await accounts.connect("linkedin", { id: "refresh", name: "Refresh" }, {
    accessToken: "expired-token",
    refreshToken: "refresh-token",
    expiresAt: new Date(0),
  });
  vi.spyOn(posts, "analyticsAttempts").mockResolvedValue([{
    postId: "post-refresh",
    platform: "linkedin",
    externalPostId: "external-refresh",
    accountId: account.id,
    completedAt: new Date().toISOString(),
  }]);
  const originalWriteToken = accounts.writeToken.bind(accounts);
  let finishWrite!: () => void;
  let writeStarted!: () => void;
  const writeIsStarted = new Promise<void>((resolve) => { writeStarted = resolve; });
  const write = new Promise<void>((resolve) => { finishWrite = resolve; });
  const writeToken = vi.spyOn(accounts, "writeToken").mockImplementation(async (...args) => {
    writeStarted();
    await write;
    await originalWriteToken(...args);
  });
  vi.spyOn(adapters.linkedin, "refreshToken").mockResolvedValue({
    accessToken: "refreshed-token",
    refreshToken: "refresh-token",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const getAnalytics = vi.spyOn(adapters.linkedin, "getAnalytics").mockResolvedValue({ likes: 1 });
  const addClaimed = vi.spyOn(analytics, "addClaimed");
  const addFailureClaimed = vi.spyOn(analytics, "addFailureClaimed");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = await buildApp({
    config: { ...loadConfig({ MOCK_MODE: "true" }), analyticsIntervalMs: 3_600_000 },
    accounts, posts, analytics, publisher: createPublisher(accounts, { mockMode: true }),
  });
  try {
    vi.advanceTimersByTime(3_600_000);
    await writeIsStarted;
    const manual = app.inject({ method: "POST", url: "/analytics/snapshots", payload: {} });
    await new Promise<void>((resolve) => setImmediate(resolve));

    let closed = false;
    const closing = app.close().then(() => { closed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(writeToken).toHaveBeenCalledOnce();
    expect(getAnalytics).not.toHaveBeenCalled();
    finishWrite();
    await closing;
    expect((await manual).json()).toEqual({ captured: 0, skipped: 0, failed: [] });

    expect(addClaimed).not.toHaveBeenCalled();
    expect(addFailureClaimed).not.toHaveBeenCalled();
    expect(await analytics.attempted(new Date(0), new Date())).toEqual([]);
    const target = { postId: "post-refresh", platform: "linkedin" as const };
    expect(await analytics.claim(target, { minAgeMs: 0, token: "after-close", leaseMs: 60_000 })).toBe(true);
    await analytics.releaseClaim(target, "after-close");
  } finally {
    finishWrite();
    await app.close();
    vi.useRealTimers();
  }
});

it("binds publishing credentials to the account recorded on the attempt even if selection changes", async () => {
  const accounts = createMemoryAccountRepository();
  const a = await accounts.connect("linkedin", { id: "a", name: "Original" }, { accessToken: "test-original" });
  const b = await accounts.connect("linkedin", { id: "b", name: "Replacement" }, { accessToken: "test-replacement" });
  const publisher = createPublisher(accounts, { mockMode: true });
  const publish = vi.spyOn(adapters.linkedin, "publish").mockResolvedValue({ platformPostId: "bound-post", publishedAt: new Date() });
  const selection = vi.spyOn(accounts, "findByPlatform").mockResolvedValueOnce(a).mockResolvedValue(b);
  const posts = createMemoryPostRepository();
  const post = await posts.create({ text: "Bound", platforms: ["linkedin"] });
  const result = await posts.publishNow(post.id, { publish: publisher.publish, accountIdFor: async (platform) => (await publisher.accountFor(platform))?.id });
  expect(result?.post.attempts?.[0]?.accountId).toBe(a.id);
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "test-original" }), expect.anything());
  expect(selection).toHaveBeenCalledOnce();
});
