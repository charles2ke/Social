import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { createAdapters } from "../src/index.js";

it("does not start an analytics provider request after cancellation", async () => {
  const fetchProvider = vi.fn(async () => new Response("{}"));
  const linkedin = createAdapters({ env: { MOCK_MODE: "false" }, fetch: fetchProvider }).linkedin;
  const controller = new AbortController();
  controller.abort(new Error("Analytics capture cancelled"));

  await expect(linkedin.getAnalytics(
    { accessToken: "test-token", externalId: "member" },
    { platformPostId: "urn:li:share:1" },
    { signal: controller.signal },
  )).rejects.toThrow("Analytics capture cancelled");

  expect(fetchProvider).not.toHaveBeenCalled();
});

it("aborts an analytics response body that stalls after provider headers arrive", async () => {
  let markBodyStarted!: () => void;
  const bodyStarted = new Promise<void>((resolve) => { markBodyStarted = resolve; });
  let markConnectionClosed!: () => void;
  const connectionClosed = new Promise<void>((resolve) => { markConnectionClosed = resolve; });
  const provider = createServer((_request, response) => {
    response.on("close", markConnectionClosed);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"elements":[');
    markBodyStarted();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const { port } = provider.address() as AddressInfo;
  const controller = new AbortController();
  const fetchProvider = vi.fn((_url: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}`, init));
  const linkedin = createAdapters({ env: { MOCK_MODE: "false" }, fetch: fetchProvider }).linkedin;
  try {
    const metrics = linkedin.getAnalytics(
      { accessToken: "test-token", externalId: "member" },
      { platformPostId: "urn:li:share:1" },
      { signal: controller.signal },
    );
    const rejection = expect(metrics).rejects.toThrow("Analytics capture deadline");
    await bodyStarted;
    expect(fetchProvider.mock.calls[0][1]?.signal).toBe(controller.signal);

    controller.abort(new Error("Analytics capture deadline"));

    await rejection;
    await connectionClosed;
  } finally {
    controller.abort();
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
  }
});
