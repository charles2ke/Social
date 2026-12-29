import { expect, sessionKey, test } from "./fixtures";
import { snap, uniqueText } from "./helpers";
import { adminToken, apiOrigin } from "./servers";

test.use({ signedIn: false });

test("shows the composer in the API-free demo without granting API access", async ({ page, request }) => {
  await page.route(`${apiOrigin}/**`, (route) => route.abort());
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Compose once, publish everywhere" })).toBeVisible();
  await expect(page.getByLabel("Post text")).toBeVisible();

  const response = await request.post(`${apiOrigin}/drafts`, {
    data: { text: "Unauthenticated demo request", media: [], platforms: ["linkedin"] },
  });
  expect(response.status()).toBe(401);
});

test("drops an expired cached credential and waits to expose admin identity", async ({ page }) => {
  await page.addInitScript((key) => {
    window.sessionStorage.setItem(key, JSON.stringify({
      token: "expired-session",
      expiresAt: "2000-01-01T00:00:00.000Z",
    }));
  }, sessionKey);

  let releaseViewer = () => {};
  const heldViewer = new Promise<void>((resolve) => { releaseViewer = resolve; });
  await page.route(`${apiOrigin}/me`, async (route) => {
    await heldViewer;
    await route.fulfill({ json: { name: "Admin", role: "admin", approvalRequired: false } });
  });

  await page.goto("/team");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBeNull();

  await page.getByLabel("Admin or access token").fill(adminToken);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: /^Team/ })).toHaveCount(0);
  releaseViewer();
  await expect(page.getByRole("link", { name: /^Team/ })).toBeVisible();
});

test("clears retained team credentials when an admin session ends", async ({ page, request, api }) => {
  const memberName = uniqueText("Editor");
  let releaseAdd = () => {};
  try {
    await page.goto("/team");
    await page.getByLabel("Admin or access token").fill(adminToken);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Name", { exact: true }).fill(memberName);
    await page.getByRole("button", { name: "Add member" }).click();
    const tokenBox = page.getByRole("region", { name: "New access token" });
    const editorToken = await tokenBox.locator("code").innerText();
    expect(editorToken).toBeTruthy();

    const heldAdd = new Promise<void>((resolve) => { releaseAdd = resolve; });
    let startedAdd = () => {};
    const pendingAdd = new Promise<void>((resolve) => { startedAdd = resolve; });
    await page.route(`${apiOrigin}/members`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      startedAdd();
      await heldAdd;
      await route.fulfill({ json: { member: { id: "late", name: "Late", role: "editor" }, token: "member_secret_late" } });
    });
    await page.getByLabel("Name", { exact: true }).fill("Late");
    await page.getByRole("button", { name: "Add member" }).click();
    await pendingAdd;
    const { token } = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "{}") as { token: string }, sessionKey);
    expect((await request.post(`${apiOrigin}/auth/logout`, { headers: { Authorization: ["Bearer", token].join(" ") } })).ok()).toBeTruthy();
    await page.evaluate(() => window.dispatchEvent(new Event("social:session")));
    const dialog = page.getByRole("dialog", { name: "Sign in again" });
    await expect(dialog).toBeVisible();
    await expect(page.locator("body")).not.toContainText(editorToken);
    await page.route(`${apiOrigin}/me`, (route) => route.fulfill({ status: 500, json: { error: "unavailable" } }));
    await dialog.getByLabel("Admin or access token").fill(editorToken);
    await dialog.getByRole("button", { name: "Sign in" }).click();
    await expect(dialog).toBeHidden();
    releaseAdd();
    await expect(page.getByText("Only the admin can manage the team.")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(editorToken);
    await expect(page.locator("body")).not.toContainText("member_secret_late");
  } finally {
    releaseAdd();
    const members = await (await api.get("/members")).json() as { id: string; name: string }[];
    for (const member of members.filter(({ name }) => name === memberName)) {
      expect((await api.post(`/members/${member.id}/remove`, { data: {} })).ok()).toBeTruthy();
    }
  }
});

test("keeps theme colors and shared button styles after CSS compilation", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(signIn).toBeDisabled();
  await expect(signIn).toHaveCSS("display", "inline-flex");
  await expect(signIn).toHaveCSS("padding-left", "16px");
  await expect(signIn).toHaveCSS("cursor", "not-allowed");
  await expect(signIn).toHaveCSS("opacity", "0.6");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(248, 250, 252)");
  await expect(signIn).toHaveCSS("background-color", "rgb(14, 165, 233)");
  await snap(page, "theme-light");

  await page.getByRole("button", { name: "Dark theme", exact: true }).click();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(12, 17, 30)");
  await expect(signIn).toHaveCSS("background-color", "rgb(56, 189, 248)");
  await snap(page, "theme-dark");

  await page.getByRole("button", { name: "Light theme", exact: true }).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(248, 250, 252)");
  await page.getByRole("button", { name: "System theme", exact: true }).click();
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(12, 17, 30)");
});

test("signs in with the admin token, keeps only a session in the browser, and signs out", async ({ page, request }) => {
  const response = await page.goto("/");
  expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Post text")).toHaveCount(0);

  await page.getByLabel("Admin or access token").fill("not-the-admin-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("form").getByRole("alert")).toHaveText("That token is not right.");
  await snap(page, "sign-in");

  await page.getByLabel("Admin or access token").fill(adminToken);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Post text")).toBeVisible();
  const stored = await page.evaluate(() =>
    [sessionStorage, localStorage].flatMap((storage) => Object.keys(storage).map((key) => `${key}=${storage.getItem(key)}`)).join("\n"),
  );
  expect(stored).toContain(`${sessionKey}=`);
  expect(stored).not.toContain(adminToken);

  // The session lasts for the tab, across reloads.
  await page.reload();
  await expect(page.getByLabel("Post text")).toBeVisible();

  const { token } = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "{}") as { token: string }, sessionKey);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Post text")).toHaveCount(0);
  // Signing out revokes the session on the API, not just in this tab.
  expect((await request.get(`${apiOrigin}/posts`, { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(401);
});

test("signs out locally even when logout never responds", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Admin or access token").fill(adminToken);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByLabel("Post text")).toBeVisible();

  let releaseLogout = () => {};
  const pendingLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
  let logoutStarted = () => {};
  const logoutRequest = new Promise<void>((resolve) => { logoutStarted = resolve; });
  await page.route(`${apiOrigin}/auth/logout`, async (route) => {
    logoutStarted();
    await pendingLogout;
    await route.fulfill({ status: 204 });
  });

  try {
    await page.getByRole("button", { name: "Sign out" }).click();
    await logoutRequest;
    await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
    await expect(page.getByLabel("Post text")).toHaveCount(0);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).toBeNull();

    await page.getByLabel("Admin or access token").fill(adminToken);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByLabel("Post text")).toBeVisible();
    releaseLogout();
    await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByLabel("Post text")).toBeVisible();
    expect(await page.evaluate((key) => sessionStorage.getItem(key), sessionKey)).not.toBeNull();
  } finally {
    releaseLogout();
  }
});

test("asks to sign in again when the session ends, without losing unsaved work", async ({ page, request }) => {
  await page.goto("/");
  await page.getByLabel("Admin or access token").fill(adminToken);
  await page.getByRole("button", { name: "Sign in" }).click();
  const text = uniqueText("Written before the session ended");
  await page.getByLabel("Post text").fill(text);

  // End the session from outside the page, as a sign-out in another tab or an expiry would.
  const { token } = await page.evaluate((key) => JSON.parse(sessionStorage.getItem(key) ?? "{}") as { token: string }, sessionKey);
  expect((await request.post(`${apiOrigin}/auth/logout`, { headers: { Authorization: `Bearer ${token}` } })).ok()).toBeTruthy();

  await page.getByRole("button", { name: "Save draft" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign in again" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveJSProperty("open", true);
  expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
  await expect(dialog.getByLabel("Admin or access token")).toBeFocused();
  await snap(page, "sign-in-again");
  await page.locator("header a").first().evaluate((element: HTMLElement) => element.focus());
  expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  const postsLink = await page.locator('aside a[href="/posts"]').boundingBox();
  expect(postsLink).not.toBeNull();
  await page.mouse.click(postsLink!.x + postsLink!.width / 2, postsLink!.y + postsLink!.height / 2);
  await expect(page).toHaveURL("/");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Admin or access token").fill("wrong-token");
  for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    expect(await dialog.evaluate((element) => document.activeElement === document.body || element.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("That token is not right.");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Admin or access token").fill(adminToken);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("Draft saved.");
});
