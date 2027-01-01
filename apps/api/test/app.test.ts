import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PostDraft } from "@social/core";
import { type AccountRepository, createMemoryAccountRepository } from "../src/accounts.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createMemoryPostRepository, type PostRepository } from "../src/posts.js";
import { createPublisher, type Publisher } from "../src/publisher.js";

const adminToken = "t".repeat(40);
const dashboard = "http://dash.test";
const auth = { authorization: `Bearer ${adminToken}` };

beforeAll(() => {
  vi.stubEnv("MOCK_MODE", "true");
});
afterAll(() => {
  vi.unstubAllEnvs();
});

async function setup(options: { env?: Record<string, string>; posts?: PostRepository; publisher?: Publisher; accounts?: AccountRepository } = {}) {
  const config = loadConfig(options.env ?? { MOCK_MODE: "true", ADMIN_TOKEN: adminToken, WEB_ORIGIN: dashboard, BASE_URL: dashboard });
  const accounts = options.accounts ?? createMemoryAccountRepository();
  return buildApp({
    config,
    accounts,
    posts: options.posts ?? createMemoryPostRepository(),
    publisher: options.publisher ?? createPublisher(accounts, { mockMode: true }),
  });
}

describe("post edit and publish conflicts", () => {
  it.each(["publishing", "published"] as const)("reports the actual %s status when editing is no longer allowed", async (status) => {
    const repository = createMemoryPostRepository();
    const post = await repository.create({ text: "hello", platforms: ["linkedin"] });
    let release = () => {};
    let inFlight: Promise<unknown> | undefined;
    if (status === "publishing") {
      const hold = new Promise<void>((resolve) => { release = resolve; });
      inFlight = repository.publishNow(post.id, {
        publish: async () => {
          await hold;
          return { platformPostId: "confirmed", publishedAt: new Date() };
        },
      });
    } else {
      await repository.publishNow(post.id, {
        publish: async () => ({ platformPostId: "confirmed", publishedAt: new Date() }),
      });
    }

    const app = await setup({ posts: repository });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/drafts/${post.id}`,
        headers: auth,
        payload: { text: "changed" },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: `Post is already ${status}`, post: { status } });
    } finally {
      release();
      await inFlight;
      await app.close();
    }
  });

  it.each(["draft", "scheduled", "failed"] as const)("reports a payload lock for a %s post that cannot be published with changes", async (status) => {
    const repository = createMemoryPostRepository();
    const post = await repository.create({ text: "hello", platforms: ["linkedin"] });
    const lockedPost = {
      ...post,
      status,
      attempts: [{ platform: "linkedin" as const, status: "success" }],
    };
    const posts: PostRepository = {
      ...repository,
      async publishNow() {
        return { claimed: false, post: lockedPost };
      },
    };
    const app = await setup({ posts });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/posts/${post.id}/publish`,
        headers: auth,
        payload: { text: "changed" },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: "Post content cannot be edited while publish attempts are pending or confirmed",
        post: { status },
      });
    } finally {
      await app.close();
    }
  });
});

describe("concurrent post validation", () => {
  it("reports a schedule content conflict even when the post remains scheduled", async () => {
    const repository = createMemoryPostRepository();
    const post = await repository.create({ text: "hello", media: [{ url: "https://example.com/a.jpg", kind: "image" }], platforms: ["linkedin", "facebook"] });
    await repository.publishNow(post.id, { publish: async (platform) => {
      if (platform === "facebook") throw new Error("failed");
      return { platformPostId: "confirmed", publishedAt: new Date() };
    } });
    const app = await setup({ posts: repository });
    const original = new Date("2026-01-01T00:00:00Z").toISOString();
    const next = new Date("2026-01-02T00:00:00Z").toISOString();
    const unchanged = { text: "hello", mediaUrls: ["https://example.com/a.jpg"], platforms: ["linkedin", "facebook"], platformOverrides: {} };
    expect((await app.inject({ method: "POST", url: `/drafts/${post.id}`, headers: auth, payload: unchanged })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/schedule", headers: auth, payload: { id: post.id, scheduledFor: original, ...unchanged } })).statusCode).toBe(201);
    const conflict = await app.inject({ method: "POST", url: "/schedule", headers: auth, payload: { id: post.id, scheduledFor: next, ...unchanged, text: "changed" } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().post).toMatchObject({ status: "scheduled", text: "hello", scheduledFor: original });
    expect((await app.inject({ method: "POST", url: `/drafts/${post.id}`, headers: auth, payload: { text: "changed" } })).statusCode).toBe(409);
    const retry = await app.inject({ method: "POST", url: `/posts/${post.id}/publish`, headers: auth, payload: unchanged });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().results).toMatchObject([{ platform: "facebook", status: "published" }]);
    await app.close();
  });

  it.each(["update", "schedule", "publish"] as const)("validates the latest state at %s and returns 400", async (operation) => {
    const repository = createMemoryPostRepository();
    const post = await repository.create({ text: "short", platforms: ["linkedin"] });
    const when = new Date(Date.now() + 60_000);
    const posts: PostRepository = {
      ...repository,
      async update(id, changes) {
        await repository.schedule(id, when);
        return repository.update(id, changes);
      },
      async schedule(id, scheduledFor, changes) {
        await repository.update(id, { text: "x".repeat(3001) });
        return repository.schedule(id, scheduledFor, changes);
      },
      async publishNow(id, publisher, changes) {
        await repository.update(id, { platforms: [] });
        return repository.publishNow(id, publisher, changes);
      },
    };
    const app = await setup({ posts });
    const response = operation === "update"
      ? await app.inject({ method: "POST", url: `/drafts/${post.id}`, headers: auth, payload: { platforms: [] } })
      : operation === "schedule"
        ? await app.inject({ method: "POST", url: "/schedule", headers: auth, payload: { id: post.id, platforms: ["linkedin"], scheduledFor: when.toISOString() } })
        : await app.inject({ method: "POST", url: `/posts/${post.id}/publish`, headers: auth, payload: {} });

    expect(response.statusCode).toBe(400);
    expect((await repository.get(post.id))?.status).toBe(operation === "update" ? "scheduled" : "draft");
    await app.close();
  });
});

describe("authentication", () => {
  it("accepts the admin token or a session minted from it", async () => {
    const app = await setup();
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/posts" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/no-such-route" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/posts", headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ url: "/auth/session" })).json()).toEqual({ required: true, authenticated: false });
    expect((await app.inject({ method: "POST", url: "/auth/session", payload: { token: "t".repeat(39) } })).statusCode).toBe(401);

    const signIn = await app.inject({ method: "POST", url: "/auth/session", payload: { token: adminToken } });
    expect(signIn.statusCode).toBe(201);
    const session = { authorization: `Bearer ${signIn.json().token}` };
    expect((await app.inject({ url: "/posts", headers: session })).statusCode).toBe(200);
    expect((await app.inject({ url: "/auth/session", headers: session })).json()).toEqual({ required: true, authenticated: true, expiresAt: signIn.json().expiresAt });

    expect((await app.inject({ method: "POST", url: "/auth/logout", headers: session })).statusCode).toBe(200);
    expect((await app.inject({ url: "/posts", headers: session })).statusCode).toBe(401);
    expect((await app.inject({ url: "/posts", headers: auth })).statusCode).toBe(200);
  });

  it("is open in mock mode without an ADMIN_TOKEN", async () => {
    const app = await setup({ env: { MOCK_MODE: "true" } });
    expect((await app.inject({ url: "/posts" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/auth/session" })).json()).toEqual({ required: false, authenticated: true });
    expect((await app.inject({ method: "POST", url: "/auth/session", payload: { token: "x" } })).statusCode).toBe(400);
  });
});

describe("reconciling unconfirmed attempts", () => {
  it("finalizes only current confirmed targets without invoking a publisher", async () => {
    const repository = createMemoryPostRepository();
    const accounts = createMemoryAccountRepository();
    const publish = vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); });
    const app = await setup({ posts: repository, accounts, publisher: { ...createPublisher(accounts, { mockMode: true }), publish } });
    const post = await repository.create({ text: "hello", platforms: ["linkedin"] });
    const send = (id: string) => app.inject({ method: "POST", url: `/posts/${id}/finalize`, headers: auth });
    expect((await send("missing-post")).statusCode).toBe(404);
    expect((await send(post.id)).statusCode).toBe(409);
    const attempted = await repository.publishNow(post.id, { publish });
    const token = attempted!.post.attempts![0]!.reconciliationToken!;
    expect((await send(post.id)).statusCode).toBe(409);
    await repository.reconcile(post.id, "linkedin", { outcome: "published", expectedAttempt: token, externalPostId: "confirmed" });

    await repository.update(post.id, { platforms: ["linkedin", "facebook"] });
    const edited = await repository.get(post.id);
    expect(edited).toMatchObject({ status: "failed", platforms: ["linkedin"] });
    const stale = await send(post.id);
    expect(stale.statusCode).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(stale.json()).toMatchObject({ post: { status: "published" }, results: [] });
    expect(stale.json().post).not.toHaveProperty("lastError");
    expect((await send(post.id)).statusCode).toBe(409);
    expect(publish).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("reports stateless ambiguous timeouts as unknown rather than a definite failure", async () => {
    const accounts = createMemoryAccountRepository();
    const publisher = createPublisher(accounts, { mockMode: true });
    const app = await setup({
      accounts,
      publisher: { ...publisher, publish: async () => { throw new DOMException("timed out", "TimeoutError"); } },
    });
    const response = await app.inject({ method: "POST", url: "/publish", headers: auth, payload: { text: "hello", platforms: ["linkedin"] } });
    expect(response.json()).toMatchObject([{ platform: "linkedin", status: "unknown" }]);
    await app.close();
  });

  it("validates the request and passes a specific attempt to the repository", async () => {
    const repository = createMemoryPostRepository();
    const reconcile = vi.fn<PostRepository["reconcile"]>()
      .mockResolvedValueOnce("reconciled")
      .mockResolvedValueOnce("conflict")
      .mockResolvedValueOnce("not_found");
    const app = await setup({ posts: { ...repository, reconcile } });
    const url = "/posts/12345678/reconcile/linkedin";
    const send = (payload: object, headers = auth) => app.inject({ method: "POST", url, headers, payload });

    expect((await send({ outcome: "resend", expectedAttempt: "attempt-1" }, {})).statusCode).toBe(401);
    expect((await send({ outcome: "resend" })).statusCode).toBe(400);
    expect((await send({ outcome: "published", expectedAttempt: "attempt-1" })).statusCode).toBe(400);
    expect((await send({ outcome: "resend", expectedAttempt: "attempt-1", externalPostId: "id" })).statusCode).toBe(400);
    for (const externalPostId of ["", "   ", "id\u0000value", "id\u001fvalue", "x".repeat(201)]) {
      expect((await send({ outcome: "published", expectedAttempt: "attempt-1", externalPostId })).statusCode).toBe(400);
    }
    expect(reconcile).not.toHaveBeenCalled();
    expect((await send({ outcome: "published", expectedAttempt: "attempt-1", externalPostId: "v_pub_url~v2.123456789" })).json()).toEqual({ reconciled: true });
    expect(reconcile).toHaveBeenCalledWith("12345678", "linkedin", { outcome: "published", expectedAttempt: "attempt-1", externalPostId: "v_pub_url~v2.123456789" });
    expect((await send({ outcome: "resend", expectedAttempt: "attempt-1" })).statusCode).toBe(409);
    expect((await send({ outcome: "resend", expectedAttempt: "attempt-1" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/posts/12345678/reconcile/not-a-platform", headers: auth, payload: {} })).statusCode).toBe(400);
    await app.close();
  });
});

describe("responses", () => {
  it("sets security headers and allows only listed origins", async () => {
    const app = await setup();
    expect((await app.inject({ url: "/health" })).headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "x-frame-options": "DENY",
    });
    const preflight = await app.inject({ method: "OPTIONS", url: "/posts", headers: { origin: dashboard, "access-control-request-method": "POST" } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(dashboard);
    const foreign = await app.inject({ method: "OPTIONS", url: "/posts", headers: { origin: "http://evil.test", "access-control-request-method": "POST" } });
    expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("hides unexpected errors behind a request id and logs them redacted", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const posts = { ...createMemoryPostRepository(), list: async () => Promise.reject(new Error("connect ECONNREFUSED db.internal:5432 password=hunter2")) };
    const app = await setup({ posts });

    const response = await app.inject({ url: "/posts", headers: auth });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal server error", requestId: expect.any(String) });
    expect(String(log.mock.calls[0]?.[0])).toContain("db.internal");
    expect(String(log.mock.calls[0]?.[0])).not.toContain("hunter2");
    log.mockRestore();
  });

  it("rejects malformed bodies and analytics ids with 400", async () => {
    const app = await setup();
    const json = { ...auth, "content-type": "application/json" };
    expect((await app.inject({ method: "POST", url: "/drafts", headers: json, payload: "null" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/publish", headers: json, payload: "[]" })).statusCode).toBe(400);
    expect((await app.inject({ url: "/analytics/linkedin/..%2F..%2Fadmin", headers: auth })).statusCode).toBe(400);
  });
});

describe("per-platform text", () => {
  it("stores overrides, clears them, and publishes them with the post", async () => {
    const seen: PostDraft[] = [];
    const publisher: Publisher = {
      accountFor: async () => undefined,
      tokenFor: async () => ({ accessToken: "t" }),
      publish: async (platform, draft) => {
        seen.push(draft);
        return { platformPostId: `${platform}-1`, publishedAt: new Date() };
      },
    };
    const app = await setup({ publisher });
    const created = await app.inject({
      method: "POST",
      url: "/drafts",
      headers: auth,
      payload: { text: "Main", platforms: ["linkedin", "facebook"], platformOverrides: { linkedin: { text: "For LinkedIn" }, facebook: { text: " " } } },
    });
    expect(created.json()).toMatchObject({ platformOverrides: { linkedin: { text: "For LinkedIn" } } });
    const { id } = created.json();
    expect((await app.inject({ method: "POST", url: `/drafts/${id}`, headers: auth, payload: { platformOverrides: { myspace: { text: "x" } } } })).statusCode).toBe(400);

    expect((await app.inject({ method: "POST", url: `/posts/${id}/publish`, headers: auth, payload: {} })).statusCode).toBe(200);
    expect(seen.map((draft) => draft.perPlatformOverrides)).toEqual([{ linkedin: { text: "For LinkedIn" } }, { linkedin: { text: "For LinkedIn" } }]);

    const draft = (await app.inject({ method: "POST", url: "/drafts", headers: auth, payload: { text: "x", platformOverrides: { linkedin: { text: "y" } } } })).json();
    const cleared = await app.inject({ method: "POST", url: `/drafts/${draft.id}`, headers: auth, payload: { platformOverrides: {} } });
    expect(cleared.json()).not.toHaveProperty("platformOverrides");
  });

  it("refuses text over a platform's limit before publishing anywhere", async () => {
    const app = await setup();
    const long = "x".repeat(3500);
    const rejected = await app.inject({ method: "POST", url: "/publish", headers: auth, payload: { text: long, platforms: ["facebook", "linkedin"] } });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toBe("linkedin posts are limited to 3000 characters, this one has 3500");
    const fitted = await app.inject({ method: "POST", url: "/publish", headers: auth, payload: { text: long, platforms: ["facebook", "linkedin"], platformOverrides: { linkedin: { text: "Short" } } } });
    expect(fitted.json().map((result: { status: string }) => result.status)).toEqual(["published", "published"]);

    const { id } = (await app.inject({ method: "POST", url: "/drafts", headers: auth, payload: { text: long, platforms: ["linkedin"] } })).json();
    expect((await app.inject({ method: "POST", url: `/posts/${id}/publish`, headers: auth, payload: {} })).statusCode).toBe(400);
    const scheduledFor = new Date(Date.now() + 3_600_000).toISOString();
    expect((await app.inject({ method: "POST", url: "/schedule", headers: auth, payload: { id, platforms: ["linkedin"], scheduledFor } })).statusCode).toBe(400);
    expect((await app.inject({ url: `/posts/${id}`, headers: auth })).json().status).toBe("draft");
    const scheduled = await app.inject({ method: "POST", url: "/schedule", headers: auth, payload: { id, platforms: ["linkedin"], scheduledFor, platformOverrides: { linkedin: { text: "Short" } } } });
    expect(scheduled.statusCode).toBe(201);

    // A scheduled post stays queued, so editing it may not break a limit or drop every platform.
    const unfitted = await app.inject({ method: "POST", url: `/drafts/${id}`, headers: auth, payload: { platformOverrides: {} } });
    expect(unfitted.statusCode).toBe(400);
    expect(unfitted.json().error).toBe("linkedin posts are limited to 3000 characters, this one has 3500");
    expect((await app.inject({ method: "POST", url: `/drafts/${id}`, headers: auth, payload: { platforms: [] } })).statusCode).toBe(400);
    expect((await app.inject({ url: `/posts/${id}`, headers: auth })).json()).toMatchObject({ status: "scheduled", platforms: ["linkedin"], platformOverrides: { linkedin: { text: "Short" } } });
    const edited = await app.inject({ method: "POST", url: `/drafts/${id}`, headers: auth, payload: { text: "Fits now", platformOverrides: {} } });
    expect(edited.json()).toMatchObject({ status: "scheduled", text: "Fits now" });
  });
});

describe("accounts", () => {
  it("connects through OAuth, returns to the dashboard, and disconnects", async () => {
    const app = await setup();
    const start = await app.inject({ url: `/api/oauth/linkedin/start?returnTo=${encodeURIComponent(`${dashboard}/setup`)}`, headers: { ...auth, accept: "application/json" } });
    const { url } = start.json();

    const callback = await app.inject({ url });
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe(`${dashboard}/setup?connected=linkedin`);
    expect((await app.inject({ url })).statusCode).toBe(400);

    const [account] = (await app.inject({ url: "/accounts", headers: auth })).json();
    expect(account).toMatchObject({ platform: "linkedin" });
    const path = `/accounts/${encodeURIComponent(account.id)}/disconnect`;
    expect((await app.inject({ method: "POST", url: path, headers: auth })).json()).toEqual({ disconnected: account });
    expect((await app.inject({ url: "/accounts", headers: auth })).json()).toEqual([]);
    expect((await app.inject({ method: "POST", url: path, headers: auth })).statusCode).toBe(404);
  });

  it("returns only to dashboard origins and reports a denied authorization", async () => {
    const app = await setup();
    const evil = await app.inject({ url: `/api/oauth/linkedin/start?returnTo=${encodeURIComponent("https://evil.test/setup")}`, headers: auth });
    expect(evil.statusCode).toBe(400);

    const start = await app.inject({ url: "/api/oauth/linkedin/start", headers: auth });
    expect(start.statusCode).toBe(302);
    const state = new URL(String(start.headers.location), "http://api.test").searchParams.get("state") ?? "";
    const denied = await app.inject({ url: `/api/oauth/linkedin/callback?error=access_denied&state=${encodeURIComponent(state)}` });
    const location = new URL(String(denied.headers.location));
    expect(`${location.origin}${location.pathname}`).toBe(`${dashboard}/setup`);
    expect(location.searchParams.get("oauth_error")).toBe("linkedin denied the authorization request");
    expect((await app.inject({ url: "/api/oauth/linkedin/callback?code=x&state=forged" })).statusCode).toBe(400);
  });

  it("keeps unexpected connect errors out of the redirect", async () => {
    const accounts = createMemoryAccountRepository();
    accounts.connect = async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = await setup({ accounts });
    const { url } = (await app.inject({ url: "/api/oauth/linkedin/start", headers: { ...auth, accept: "application/json" } })).json();

    const location = new URL(String((await app.inject({ url })).headers.location));
    expect(location.searchParams.get("oauth_error")).toMatch(/^Connecting the account failed; the API log has the details \(request .+\)$/);
    expect(logged.mock.calls.flat().join("\n")).toContain("ECONNREFUSED");
    logged.mockRestore();
  });
});
