import { expect, test } from "./fixtures";
import { snap } from "./helpers";

test("connects an account through OAuth and disconnects it", async ({ page, api }) => {
  // The e2e API is shared; start from a disconnected LinkedIn.
  for (const account of (await (await api.get("/accounts")).json()) as { id: string; platform: string }[]) {
    if (account.platform === "linkedin") await api.post(`/accounts/${encodeURIComponent(account.id)}/disconnect`);
  }
  page.on("dialog", (dialog) => void dialog.accept());

  await page.goto("/setup");
  const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "LinkedIn" }) });
  await expect(card).toContainText("Not connected");
  // In mock mode the API's authorization URL is its own callback, which sends the browser back here.
  await card.getByRole("button", { name: "Connect LinkedIn" }).click();

  await expect(page.getByRole("status")).toHaveText("LinkedIn is connected.");
  await expect(page).toHaveURL(/\/setup$/);
  await expect(card).toContainText("Connected as");
  await snap(page, "setup-connected");

  await card.getByRole("button", { name: "Disconnect LinkedIn" }).click();
  await expect(page.getByRole("status")).toHaveText("LinkedIn is disconnected.");
  await expect(card).toContainText("Not connected");
  expect(((await (await api.get("/accounts")).json()) as { platform: string }[]).map(({ platform }) => platform)).not.toContain("linkedin");
});

test("reports a failed connection that the API sends back", async ({ page }) => {
  await page.goto("/setup?platform=linkedin&oauth_error=linkedin%20denied%20the%20authorization%20request");
  await expect(page.getByRole("status")).toHaveText("Connecting LinkedIn failed: linkedin denied the authorization request");
  await expect(page).toHaveURL(/\/setup$/);
});

test("shows the Facebook account the publisher selects when multiple Pages are connected", async ({ page }) => {
  await page.route("**/accounts", (route) => route.fulfill({
    json: [
      { id: "legacy", platform: "facebook", name: "Legacy account", requiresReconnect: true },
      { id: "publisher-page", platform: "facebook", name: "Publisher Page", requiresReconnect: false },
      { id: "another-page", platform: "facebook", name: "Another Page", requiresReconnect: false },
    ],
  }));
  await page.goto("/setup");
  const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Facebook" }) });
  await expect(card).toContainText("Connected as Publisher Page");
  let disconnected = "";
  page.on("dialog", (dialog) => dialog.accept());
  await page.route("**/accounts/*/disconnect", (route) => {
    disconnected = new URL(route.request().url()).pathname;
    return route.fulfill({ json: {} });
  });
  await card.getByRole("button", { name: "Disconnect" }).click();
  await expect.poll(() => disconnected).toBe("/accounts/publisher-page/disconnect");
});

test("warns before publishing from composer and posts, and clears after a Page upgrade", async ({ page }) => {
  let upgraded = false;
  await page.route("**/accounts", (route) => route.fulfill({
    json: [
      { id: "legacy", platform: "facebook", name: "Old user", requiresReconnect: true },
      ...(upgraded ? [{ id: "page", platform: "facebook", name: "Page", requiresReconnect: false }] : []),
    ],
  }));
  await page.goto("/");
  const warning = page.getByRole("status", { name: "Facebook connection warning" });
  await expect(warning).toContainText("before publishing, including photos and videos");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Posts", exact: false }).first().click();
  await expect(page).toHaveURL(/\/posts$/);
  await expect(warning).toBeVisible();
  await warning.getByRole("link", { name: "Reconnect Facebook in Setup" }).click();
  await expect(page).toHaveURL(/\/setup$/);
  upgraded = true;
  await page.goto("/");
  await expect(warning).toHaveCount(0);
});
