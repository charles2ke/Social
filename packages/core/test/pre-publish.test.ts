import { describe, expect, it, vi } from "vitest";
import { createAdapters, isUnknownPublishOutcome, PrePublishError } from "../src/index.js";

const env = { MOCK_MODE: "false" };
const token = { accessToken: "token", externalId: "account" };
const video = { text: "Title", media: [{ url: "https://example.com/video.mp4", kind: "video" as const }] };
const image = { text: "Caption", media: [{ url: "https://example.com/image.jpg", kind: "image" as const }] };
const downloaded = { bytes: new Uint8Array([1, 2]), contentType: "video/mp4" };
const timeout = (name: string) => new DOMException('stalled {"access_token":"secret"}', name);
const sessionResponse = () => new Response(null, { headers: { location: "https://upload.example/session" } });
const containerResponse = () => new Response(JSON.stringify({ id: "container-1" }));

describe("send transport classification", () => {
  it("marks setup TypeError as pre-publish and leaves final send TypeError ambiguous", async () => {
    const setupFetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(createAdapters({ env, fetch: setupFetch }).instagram.publish(token, image)).rejects.toBeInstanceOf(PrePublishError);

    const sendFetch = vi.fn()
      .mockResolvedValueOnce(containerResponse())
      .mockRejectedValueOnce(new TypeError("connection reset"));
    await expect(createAdapters({ env, fetch: sendFetch }).instagram.publish(token, image)).rejects.toMatchObject({ name: "TypeError" });
  });

  it.each(["ENOTFOUND", "ECONNREFUSED", "ECONNRESET"])("keeps %s ambiguous even after a response starts", async (code) => {
    const error = new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    const fetch = vi.fn().mockResolvedValue({ ok: true, text: async () => { throw error; } });
    const result = createAdapters({ env, fetch }).linkedin.publish(token, { text: "Hello" });
    await expect(result).rejects.toBe(error);
    expect(isUnknownPublishOutcome(error)).toBe(true);
  });
});

describe("malformed success responses", () => {
  it("leaves a malformed LinkedIn JSON response unknown", async () => {
    const body = "{broken";
    const fetch = vi.fn().mockResolvedValue(new Response(body));
    const error = await createAdapters({ env, fetch }).linkedin.publish(token, { text: "Hello" }).catch((reason: unknown) => reason);
    expect(isUnknownPublishOutcome(error)).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("marks malformed Instagram container JSON as pre-publish", async () => {
    const body = "{broken";
    const fetch = vi.fn().mockResolvedValue(new Response(body));
    const error = await createAdapters({ env, fetch }).instagram.publish(token, image).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PrePublishError);
    expect(isUnknownPublishOutcome(error)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("leaves Instagram final response parsing failure unknown", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(containerResponse()).mockResolvedValueOnce(new Response("{broken"));
    const error = await createAdapters({ env, fetch }).instagram.publish(token, image).catch((reason: unknown) => reason);
    expect(isUnknownPublishOutcome(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["{broken", ""])("leaves malformed YouTube upload response %j unknown", async (body) => {
    const fetch = vi.fn().mockResolvedValueOnce(sessionResponse()).mockResolvedValueOnce(new Response(body));
    const download = vi.fn().mockResolvedValue(downloaded);
    const error = await createAdapters({ env, fetch, download }).youtube.publish(token, video).catch((reason: unknown) => reason);
    expect(isUnknownPublishOutcome(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not mistake a malformed error response for a successful send", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{broken", { status: 400 }));
    const error = await createAdapters({ env, fetch }).linkedin.publish(token, { text: "Hello" }).catch((reason: unknown) => reason);
    expect(isUnknownPublishOutcome(error)).toBe(false);
  });
});

describe.each(["TimeoutError", "AbortError"])("pre-publish %s", (name) => {
  it("marks YouTube download failures before starting an upload", async () => {
    const fetch = vi.fn();
    const download = vi.fn().mockRejectedValue(timeout(name));
    const adapter = createAdapters({ env, fetch, download }).youtube;
    const result = adapter.publish(token, video);

    await expect(result).rejects.toBeInstanceOf(PrePublishError);
    await expect(result).rejects.toMatchObject({ message: 'stalled {"access_token":"[redacted]"}' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks YouTube session creation failures before uploading", async () => {
    const fetch = vi.fn().mockRejectedValue(timeout(name));
    const download = vi.fn().mockResolvedValue(downloaded);

    await expect(createAdapters({ env, fetch, download }).youtube.publish(token, video)).rejects.toBeInstanceOf(PrePublishError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("marks YouTube session error-body failures before uploading", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => { throw timeout(name); } });
    const download = vi.fn().mockResolvedValue(downloaded);

    await expect(createAdapters({ env, fetch, download }).youtube.publish(token, video)).rejects.toBeInstanceOf(PrePublishError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("leaves YouTube upload and response-body failures ambiguous", async () => {
    const download = vi.fn().mockResolvedValue(downloaded);
    const error = timeout(name);
    const fetch = vi.fn().mockResolvedValueOnce(sessionResponse()).mockRejectedValueOnce(error);
    await expect(createAdapters({ env, fetch, download }).youtube.publish(token, video)).rejects.toBe(error);

    const bodyError = timeout(name);
    const bodyFetch = vi.fn().mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce({ text: async () => { throw bodyError; } });
    await expect(createAdapters({ env, fetch: bodyFetch, download }).youtube.publish(token, video)).rejects.toBe(bodyError);
  });

  it("marks Instagram container request and response-body failures", async () => {
    const fetch = vi.fn().mockRejectedValue(timeout(name));
    await expect(createAdapters({ env, fetch }).instagram.publish(token, image)).rejects.toBeInstanceOf(PrePublishError);
    expect(fetch).toHaveBeenCalledOnce();

    const bodyFetch = vi.fn().mockResolvedValue({ text: async () => { throw timeout(name); } });
    await expect(createAdapters({ env, fetch: bodyFetch }).instagram.publish(token, image)).rejects.toBeInstanceOf(PrePublishError);
    expect(bodyFetch).toHaveBeenCalledOnce();
  });

  it("leaves Instagram final publish and response-body failures ambiguous", async () => {
    const error = timeout(name);
    const fetch = vi.fn().mockResolvedValueOnce(containerResponse()).mockRejectedValueOnce(error);
    await expect(createAdapters({ env, fetch }).instagram.publish(token, image)).rejects.toBe(error);

    const bodyError = timeout(name);
    const bodyFetch = vi.fn().mockResolvedValueOnce(containerResponse())
      .mockResolvedValueOnce({ text: async () => { throw bodyError; } });
    await expect(createAdapters({ env, fetch: bodyFetch }).instagram.publish(token, image)).rejects.toBe(bodyError);
  });
});

it("does not change ordinary setup errors", async () => {
  const error = new Error("download failed");
  const download = vi.fn().mockRejectedValue(error);
  await expect(createAdapters({ env, download }).youtube.publish(token, video)).rejects.toBe(error);
});
