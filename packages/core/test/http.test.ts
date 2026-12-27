import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFetch } from "../src/http.js";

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
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetch);
    await defaultFetch("https://example.com", { method: "POST", signal: controller.signal });
    const init = fetch.mock.calls[0]![1];
    expect(init.method).toBe("POST");
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });
});
