import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFetch, requestJson } from "../src/http.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("defaultFetch", () => {
  it("aborts a stalled request at the deadline", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      }),
    ));

    const request = defaultFetch("https://example.com");
    expect(timeout).toHaveBeenCalledWith(120_000);
    deadline.abort(new Error("timed out"));
    await expect(request).rejects.toThrow("timed out");
  });

  it("preserves caller cancellation and request options", async () => {
    const controller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const combined = vi.spyOn(AbortSignal, "any").mockImplementation(() => controller.signal);
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetch);
    await defaultFetch("https://example.com", { method: "POST", signal: controller.signal, timeoutMs: 45_000 });
    const init = fetch.mock.calls[0]![1];
    expect(timeout).toHaveBeenCalledWith(45_000);
    expect(combined).toHaveBeenCalledWith([controller.signal, deadline.signal]);
    expect(init.method).toBe("POST");
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });

  it("rejects timeoutMs outside the supported integer range", async () => {
    expect(() => defaultFetch("https://example.com", { timeoutMs: 2_147_483_648 })).toThrow(
      /timeoutMs must be a whole number between 1 and 2147483647/,
    );
  });

  it("propagates caller AbortError", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () =>
          reject(new DOMException("caller cancelled", "AbortError")),
        );
      }),
    ));

    const request = defaultFetch("https://example.com", { signal: controller.signal });
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("propagates an AbortError when reading the response body", async () => {
    const aborted = new DOMException("response body aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockRejectedValue(aborted),
    }));

    await expect(requestJson("linkedin", defaultFetch, "https://example.com")).rejects.toBe(aborted);
  });
});
