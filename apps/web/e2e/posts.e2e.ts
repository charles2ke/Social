import { expect, test } from "./fixtures";
import { choosePlatforms, snap, stubMediaCdn, toLocalInputValue, uniqueText } from "./helpers";
import { apiOrigin } from "./servers";

test.beforeEach(async ({ page }) => {
  await stubMediaCdn(page);
  // Publishing and cancelling from the Posts list ask for confirmation first.
  page.on("dialog", (dialog) => void dialog.accept());
});

test("saves a draft, edits it from Posts and publishes it from the list", async ({ page }) => {
  const text = uniqueText("Draft from the e2e suite");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByRole("button", { name: "Save draft" }).click();

  await expect(page.getByRole("status")).toContainText("Draft saved.");
  await expect(page).toHaveURL(/\?post=/);
  await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("Editing a saved draft.");

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /Posts/ }).click();
  await page.getByRole("button", { name: /^Drafts/ }).click();
  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card).toContainText("Draft");
  await expect(card.getByRole("listitem")).toHaveText(["LinkedIn"]);
  await snap(page, "posts-drafts");

  await card.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await expect(page.getByRole("checkbox", { name: "LinkedIn" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Instagram" })).not.toBeChecked();
  const edited = `${text} — edited`;
  await page.getByLabel("Post text").fill(edited);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("Changes saved.");
  await snap(page, "composer-editing-draft");

  await page.getByRole("link", { name: "View in Posts" }).click();
  const editedCard = page.getByRole("article").filter({ hasText: edited });
  await editedCard.getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByRole("status")).toContainText("Published to LinkedIn.");
  await expect(editedCard).toContainText("Published");
  await expect(editedCard.getByRole("listitem")).toHaveText(["LinkedIn published"]);
});

test("customizes the text per platform and holds back text over a platform's limit", async ({ page }) => {
  const label = uniqueText("Long form");
  const long = `${label} ${"x".repeat(3000)}`;
  await page.goto("/");
  await page.getByLabel("Post text").fill(long);
  await choosePlatforms(page, ["LinkedIn", "Facebook"]);
  const limits = page.getByRole("list", { name: "Character limits" });
  await expect(limits.getByRole("listitem").filter({ hasText: "LinkedIn" })).toHaveText(`LinkedIn: ${long.length.toLocaleString("en-US")}/3,000 — too long`);
  await expect(limits.getByRole("listitem").filter({ hasText: "Facebook" })).toHaveText(`Facebook: ${long.length.toLocaleString("en-US")}/63,206`);

  await page.getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByRole("status")).toContainText("The text is too long for LinkedIn.");

  await page.getByRole("button", { name: "Customize LinkedIn" }).click();
  await expect(page.getByLabel("LinkedIn text")).toHaveValue(long);
  const custom = uniqueText("The short version for LinkedIn");
  await page.getByLabel("LinkedIn text").fill(custom);
  await expect(limits.getByRole("listitem").filter({ hasText: "LinkedIn" })).toHaveText(`LinkedIn (custom): ${custom.length}/3,000`);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("Draft saved.");
  await expect(page).toHaveURL(/\?post=/);

  // The custom text is stored with the post and comes back when it is opened again.
  await page.reload();
  await expect(page.getByLabel("LinkedIn text")).toHaveValue(custom);
  await expect(page.getByLabel("Post text")).toHaveValue(long);
  await snap(page, "composer-overrides");

  await page.getByRole("button", { name: "Publish now" }).click();
  const status = page.getByRole("status");
  await expect(status).toContainText("Published.");
  await expect(status.getByRole("listitem")).toHaveCount(2);

  await page.goto("/posts");
  await expect(page.getByRole("article").filter({ hasText: label })).toContainText("Custom text for LinkedIn");
});

test("records a partial failure and retries only the platform that failed", async ({ page }) => {
  const text = uniqueText("Launch day");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  // Instagram needs media, so in mock mode a text-only post fails there while LinkedIn succeeds.
  await choosePlatforms(page, ["LinkedIn", "Instagram"]);
  await page.getByRole("button", { name: "Publish now" }).click();

  const status = page.getByRole("status");
  await expect(status).toContainText("Some platforms failed");
  await expect(status.getByRole("listitem").filter({ hasText: "LinkedIn" })).toContainText("published");
  await expect(status.getByRole("listitem").filter({ hasText: "Instagram" })).toContainText("failed");
  await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("Failed");
  await snap(page, "composer-partial-failure");

  await page.goto("/posts");
  await page.getByRole("button", { name: /^Failed/ }).click();
  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card.getByRole("listitem")).toHaveText(["LinkedIn published", "Instagram failed"]);
  await expect(card).toContainText("instagram:");
  await expect(card.getByRole("button", { name: "Retry" })).toBeVisible();
  await snap(page, "posts-failed");

  await card.getByRole("link", { name: "View / reschedule" }).click();
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await expect(page.getByLabel("Post text")).toHaveAttribute("readonly");
  await expect(page.getByRole("checkbox", { name: "LinkedIn" })).toBeDisabled();
  await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("may duplicate");
  let retryBody: string | null = "not called";
  await page.route(`${apiOrigin}/posts/*/publish`, (route) => {
    retryBody = route.request().postData();
    return route.continue();
  });
  await page.getByRole("button", { name: "Publish now" }).click();
  await expect(status).toContainText("Some platforms failed");
  await expect(status.getByRole("listitem")).toHaveCount(1);
  await expect(status.getByRole("listitem")).toContainText("Instagram");
  expect(retryBody).toBeNull();
  await page.unroute(`${apiOrigin}/posts/*/publish`);
  await page.getByRole("button", { name: "Copy to new post" }).click();
  await expect(page).not.toHaveURL(/\?post=/);
  await page.getByLabel("Media URL").fill("https://cdn.example.com/launch.png");
  await page.getByRole("button", { name: "Add media" }).click();
  await page.getByRole("button", { name: "Publish now" }).click();

  await expect(status).toContainText("Published.");
  // The explicitly copied post is new, so it publishes to both platforms.
  await expect(status.getByRole("listitem")).toHaveCount(2);
  await expect(page).not.toHaveURL(/\?post=/);

  await page.goto("/posts");
  const published = page.getByRole("article").filter({ hasText: text }).filter({ hasText: "1 attachment" });
  await expect(published).toContainText("Published");
  await expect(published.getByRole("listitem")).toHaveText(["LinkedIn published", "Instagram published"]);
  await expect(published).toContainText("1 attachment");
  await snap(page, "posts-published");

  await published.getByRole("link", { name: "Copy to new post" }).click();
  await expect(page.getByRole("status")).toContainText("That post is published, so it was copied into a new post.");
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await expect(page).not.toHaveURL(/\?post=/);
});

test("keeps edits as a new post when a stale save meets a payload lock", async ({ page }) => {
  const post = {
    id: "stale-edit", text: "Original text", media: [], platforms: ["linkedin"], status: "failed",
    createdAt: new Date().toISOString(), attempts: [{ platform: "linkedin", status: "failed" }],
  };
  const locked = { ...post, attempts: [{ platform: "linkedin", status: "success" }] };
  let publishes = 0;
  await page.route(`${apiOrigin}/posts/${post.id}`, (route) => route.fulfill({ json: post }));
  await page.route(`${apiOrigin}/drafts/${post.id}`, (route) => route.fulfill({
    status: 409, json: { error: "Post content cannot be edited", post: locked },
  }));
  await page.route(`${apiOrigin}/posts/*/publish`, (route) => { publishes += 1; return route.abort(); });
  await page.goto(`/?post=${post.id}`);
  await expect(page.getByLabel("Post text")).toHaveValue(post.text);
  await page.getByLabel("Post text").fill("Unsaved edits");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("status")).toContainText("your edits are kept here as a new post");
  await expect(page.getByLabel("Post text")).toHaveValue("Unsaved edits");
  await expect(page.getByLabel("Post text")).not.toHaveAttribute("readonly");
  await expect(page).not.toHaveURL(/\?post=/);
  expect(publishes).toBe(0);
});

test("locks retained outcomes on any platform and reschedules the unchanged payload", async ({ page }) => {
  const post = {
    id: "locked-scheduled", text: "Locked payload", media: [{ url: "https://cdn.example.com/photo.png", kind: "image", altText: "Photo" }],
    platforms: ["linkedin"], platformOverrides: { linkedin: { text: "Custom text" } }, status: "scheduled",
    scheduledFor: new Date(Date.now() + 86_400_000).toISOString(), createdAt: new Date().toISOString(),
    attempts: [{ platform: "instagram", status: "pending" }],
  };
  let scheduleBody: unknown;
  let publishes = 0;
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [post] }));
  await page.route(`${apiOrigin}/posts/${post.id}`, (route) => route.fulfill({ json: post }));
  await page.route(`${apiOrigin}/schedule`, (route) => {
    scheduleBody = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { ...post, scheduledFor: (scheduleBody as { scheduledFor: string }).scheduledFor } });
  });
  await page.route(`${apiOrigin}/posts/*/publish`, (route) => { publishes += 1; return route.abort(); });
  await page.goto("/posts");
  const card = page.getByRole("article").filter({ hasText: post.text });
  await expect(card.getByRole("link", { name: "Edit" })).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Copy to new post" })).toBeVisible();
  await card.getByRole("link", { name: "View / reschedule" }).click();
  await expect(page.getByLabel("LinkedIn text")).toHaveAttribute("readonly");
  await expect(page.getByRole("button", { name: "Remove attachment" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Select all" })).toBeDisabled();
  const date = new Date(Date.now() + 2 * 86_400_000);
  await page.getByLabel("Publish at").fill(toLocalInputValue(date));
  await page.getByRole("button", { name: "Update schedule" }).click();
  await expect(page.getByRole("status")).toContainText("Saved for");
  expect(scheduleBody).toEqual({ id: post.id, platforms: post.platforms, scheduledFor: new Date(toLocalInputValue(date)).toISOString() });

  await page.goto("/posts");
  await card.getByRole("link", { name: "Copy to new post" }).click();
  await expect(page.getByLabel("Post text")).toHaveValue(post.text);
  await expect(page.getByLabel("Post text")).not.toHaveAttribute("readonly");
  await expect(page.getByLabel("LinkedIn text")).toHaveValue("Custom text");
  await expect(page.getByLabel("Schedule for later")).not.toBeChecked();
  await expect(page).not.toHaveURL(/\?post=/);
  expect(publishes).toBe(0);
});

test("warns when publishing has an unconfirmed platform outcome", async ({ page }) => {
  const text = uniqueText("Unconfirmed publish");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("Draft saved.");
  const id = new URL(page.url()).searchParams.get("post");
  expect(id).toBeTruthy();

  const settled = {
    id,
    text,
    media: [],
    platforms: ["linkedin"],
    status: "failed",
    createdAt: new Date().toISOString(),
    lastError: "linkedin: provider request timed out",
    attempts: [{
      platform: "linkedin",
      status: "pending",
      error: "provider request timed out",
      reconciliationToken: "attempt-token",
    }],
  };
  let published = false;
  await page.route(`${apiOrigin}/posts/${id}/publish`, (route) => {
    published = true;
    return route.fulfill({ json: { post: settled, results: [{ platform: "linkedin", status: "unknown", error: "provider request timed out" }] } });
  });
  await page.route(`${apiOrigin}/posts`, async (route) => {
    const response = await route.fetch();
    const posts = await response.json() as { id: string }[];
    return route.fulfill({ response, json: published ? posts.map((post) => post.id === id ? settled : post) : posts });
  });
  await page.getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByRole("status")).toContainText("unconfirmed");
  await expect(page.getByRole("status").getByRole("link", { name: "Reconciliation guide" })).toHaveAttribute(
    "href", "https://github.com/charles2ke/Social#scheduling",
  );
  // Exercise the list's unknown response independently of the composer response.
  published = false;
  await page.goto("/posts");
  const card = page.getByRole("article").filter({ hasText: text });
  await card.getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByRole("status")).toContainText("Outcome unconfirmed for LinkedIn");
  await expect(page.getByRole("status").getByRole("link", { name: "Reconciliation guide" })).toHaveAttribute(
    "href", "https://github.com/charles2ke/Social#scheduling",
  );
  await expect(card.getByRole("listitem")).toContainText("unconfirmed");
  await expect(card.getByRole("button", { name: "Retry" })).toBeDisabled();
  await expect(card).toContainText("provider request timed out");
  await expect(card.getByRole("link", { name: "reconciliation guide" })).toHaveAttribute(
    "href", "https://github.com/charles2ke/Social#scheduling",
  );
});

test("finalizes a reconciled failed post without resending confirmed platforms", async ({ page }) => {
  const text = uniqueText("Reconciled publish");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("Draft saved.");
  const id = new URL(page.url()).searchParams.get("post");
  expect(id).toBeTruthy();

  const reconciled = {
    id,
    text,
    media: [],
    platforms: ["linkedin"],
    status: "failed",
    createdAt: new Date().toISOString(),
    lastError: "linkedin: provider request timed out",
    attempts: [{
      platform: "linkedin",
      status: "success",
      externalPostId: "linkedin-confirmed",
    }],
  };
  const published = { ...reconciled, status: "published", lastError: undefined };
  let finalized = false;
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [finalized ? published : reconciled] }));
  await page.route(`${apiOrigin}/posts/${id}/finalize`, (route) => {
    finalized = true;
    return route.fulfill({ json: { post: published, results: [] } });
  });

  await page.goto("/posts");
  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card.getByRole("listitem")).toContainText("published");
  await expect(card.getByRole("button", { name: "Finalize" })).toBeEnabled();
  await card.getByRole("button", { name: "Finalize" }).click();
  await expect(page.getByRole("status")).toContainText("Post finalized as published.");
  await expect(card).toContainText("Published");
  await page.reload();
  await expect(card).toContainText("Published");
  await expect(card.getByRole("button", { name: "Finalize" })).toHaveCount(0);
});

test("does not finalize while any selected platform is unconfirmed", async ({ page }) => {
  const createdAt = new Date().toISOString();
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [
    {
      id: "mixed-pending", text: "Mixed pending", media: [], platforms: ["linkedin", "instagram"],
      status: "failed", createdAt, attempts: [
        { platform: "linkedin", status: "success" },
        { platform: "instagram", status: "pending", reconciliationToken: "attempt-token" },
      ],
    },
    { id: "empty-platforms", text: "Empty platforms", media: [], platforms: [], status: "draft", createdAt },
  ] }));
  await page.goto("/posts");
  const pending = page.getByRole("article").filter({ hasText: "Mixed pending" });
  await expect(pending.getByRole("button", { name: "Retry" })).toBeDisabled();
  await expect(pending.getByRole("button", { name: "Finalize" })).toHaveCount(0);
  const empty = page.getByRole("article").filter({ hasText: "Empty platforms" });
  await expect(empty.getByRole("button", { name: "Publish now" })).toBeDisabled();
});

test("reports a stale finalization without retrying publication", async ({ page }) => {
  const post = {
    id: "stale-finalize", text: "Stale finalization", media: [], platforms: ["linkedin"],
    status: "failed", createdAt: new Date().toISOString(), attempts: [{ platform: "linkedin", status: "success" }],
  };
  const current = { ...post, platforms: ["linkedin", "facebook"] };
  let finalizationRequested = false;
  let publishRequested = false;
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [finalizationRequested ? current : post] }));
  await page.route(`${apiOrigin}/posts/${post.id}/publish`, (route) => {
    publishRequested = true;
    return route.fulfill({ status: 500, json: {} });
  });
  await page.route(`${apiOrigin}/posts/${post.id}/finalize`, (route) => {
    finalizationRequested = true;
    return route.fulfill({ status: 409, json: { error: "Post cannot be finalized", post: current } });
  });
  await page.goto("/posts");
  const card = page.getByRole("article").filter({ hasText: post.text });
  await card.getByRole("button", { name: "Finalize" }).click();
  await expect(page.getByRole("status")).toContainText("Post cannot be finalized");
  await expect(card).toContainText("Facebook");
  expect(finalizationRequested).toBe(true);
  expect(publishRequested).toBe(false);
});

test("shows reconciliation warnings only for selected pending outcomes after publishing stops", async ({ page }) => {
  const createdAt = new Date().toISOString();
  const pendingAttempt = { platform: "linkedin", status: "pending", reconciliationToken: "attempt-token" };
  let publishing = true;
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [
    { id: "in-flight", text: "In-flight post", media: [], platforms: ["linkedin"], status: publishing ? "publishing" : "failed", createdAt, attempts: [pendingAttempt] },
    { id: "removed-target", text: "Removed target", media: [], platforms: ["instagram"], status: "failed", createdAt, attempts: [pendingAttempt] },
    { id: "empty-targets", text: "Empty targets", media: [], platforms: [], status: "draft", createdAt, attempts: [pendingAttempt] },
    { id: "no-attempts", text: "No attempts", media: [], platforms: ["linkedin"], status: "failed", createdAt },
    { id: "selected-target", text: "Selected target", media: [], platforms: ["instagram"], status: "failed", createdAt, attempts: [pendingAttempt, { platform: "instagram", status: "pending" }] },
  ] }));
  await page.goto("/posts");
  const card = (text: string) => page.getByRole("article").filter({ hasText: text });
  const guide = (text: string) => card(text).getByRole("link", { name: "reconciliation guide" });
  await expect(page.getByRole("article")).toHaveCount(5);
  await expect(guide("In-flight post")).toHaveCount(0);
  await expect(guide("Removed target")).toHaveCount(0);
  await expect(guide("Empty targets")).toHaveCount(0);
  await expect(guide("No attempts")).toHaveCount(0);
  await expect(guide("Selected target")).toBeVisible();

  publishing = false;
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(guide("In-flight post")).toBeVisible();
});

test("schedules a post, warns that memory mode never publishes it, and cancels it", async ({ page }) => {
  const text = uniqueText("Weekly digest");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await choosePlatforms(page, ["LinkedIn", "Facebook"]);
  await page.getByLabel("Schedule for later").check();
  await expect(page.getByText("Posts are only kept in memory.")).toBeVisible();
  await page.getByLabel("Publish at").fill(toLocalInputValue(new Date(Date.now() + 2 * 86_400_000)));
  await page.getByRole("button", { name: "Schedule post" }).click();

  await expect(page.getByRole("status")).toContainText("so it will not be published");
  await expect(page.getByRole("button", { name: "Update schedule" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save draft" })).toHaveCount(0);
  await snap(page, "composer-scheduled");

  await page.goto("/posts");
  await expect(page.getByText("Posts are only kept in memory.")).toBeVisible();
  await page.getByRole("button", { name: /^Scheduled/ }).click();
  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card).toContainText("Publishes");
  await snap(page, "posts-scheduled");

  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("status")).toContainText("Post cancelled.");
  await page.getByRole("button", { name: /^Cancelled/ }).click();
  await expect(card).toContainText("Cancelled");
  await expect(card.getByRole("link", { name: "Copy to new post" })).toBeVisible();
});

test("returns to a blank post when leaving an edit through the Composer link", async ({ page }) => {
  const text = uniqueText("Navigation check");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/\?post=/);

  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /Composer/ }).click();
  await expect(page).not.toHaveURL(/\?post=/);
  await expect(page.getByLabel("Post text")).toHaveValue("");
  await expect(page.getByRole("region", { name: "Editing a saved post" })).toHaveCount(0);
});

test("keeps actions disabled when an obsolete saved-post load finishes", async ({ page, api }) => {
  const first = await (await api.post("/drafts", { data: { text: uniqueText("First"), platforms: ["linkedin"] } })).json();
  const second = await (await api.post("/drafts", { data: { text: uniqueText("Second"), platforms: ["linkedin"] } })).json();
  await page.goto("/");

  let releaseFirst!: () => void;
  let startFirst!: () => void;
  let releaseSecond!: () => void;
  let startSecond!: () => void;
  const firstPending = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>((resolve) => { startFirst = resolve; });
  const secondPending = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const secondStarted = new Promise<void>((resolve) => { startSecond = resolve; });
  await page.route(`${apiOrigin}/posts/${first.id}`, async (route) => {
    const response = await route.fetch();
    startFirst();
    await firstPending;
    await route.fulfill({ response });
  });
  await page.route(`${apiOrigin}/posts/${second.id}`, async (route) => {
    const response = await route.fetch();
    startSecond();
    await secondPending;
    await route.fulfill({ response });
  });

  await page.evaluate((id) => history.pushState(null, "", `/?post=${id}`), first.id);
  await firstStarted;
  await page.evaluate((id) => history.pushState(null, "", `/?post=${id}`), second.id);
  await secondStarted;
  const oldResponse = page.waitForResponse(`${apiOrigin}/posts/${first.id}`);
  releaseFirst();
  await oldResponse;
  await page.waitForTimeout(100);
  await expect(page.getByRole("button", { name: "Save draft" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Publish now" })).toBeDisabled();
  await expect(page.getByRole("status")).toContainText("Loading the post");

  releaseSecond();
  await expect(page.getByLabel("Post text")).toHaveValue(second.text);
  await expect(page.getByRole("button", { name: "Save draft" })).toBeEnabled();
  await expect(page).toHaveURL(new RegExp(`\\?post=${second.id}$`));
});

test("shows the later of the scheduled and retry times for queued posts", async ({ page }) => {
  const scheduledFor = "2026-01-01T10:00:00.000Z";
  const laterRetry = "2026-01-02T10:00:00.000Z";
  const earlierRetry = "2025-12-31T10:00:00.000Z";
  const format = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({
    json: [
      { id: "retry", text: "Later retry", status: "scheduled", scheduledFor, nextAttemptAt: laterRetry, createdAt: scheduledFor, media: [], platforms: [] },
      { id: "early", text: "Earlier retry", status: "scheduled", scheduledFor, nextAttemptAt: earlierRetry, createdAt: scheduledFor, media: [], platforms: [] },
      { id: "normal", text: "No retry", status: "scheduled", scheduledFor, createdAt: scheduledFor, media: [], platforms: [] },
    ],
  }));
  await page.goto("/posts");
  await expect(page.getByRole("article").filter({ hasText: "Later retry" })).toContainText(`Publishes ${format(laterRetry)}`);
  await expect(page.getByRole("article").filter({ hasText: "Earlier retry" })).toContainText(`Publishes ${format(scheduledFor)}`);
  await expect(page.getByRole("article").filter({ hasText: "No retry" })).toContainText(`Publishes ${format(scheduledFor)}`);
});

for (const action of ["save", "save-error", "schedule", "publish"] as const) {
  test(`ignores a late ${action} response after leaving an edit`, async ({ page, api }) => {
    const original = uniqueText("Original post");
    const created = await api.post("/drafts", { data: { text: original, platforms: ["linkedin"] } });
    const { id } = (await created.json()) as { id: string };
    await page.goto(`/?post=${id}`);
    await expect(page.getByLabel("Post text")).toHaveValue(original);

    let releaseOld!: () => void;
    let oldStarted!: () => void;
    const oldPending = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldRequest = new Promise<void>((resolve) => { oldStarted = resolve; });
    const endpoint = action.startsWith("save") ? `/drafts/${id}` : action === "schedule" ? "/schedule" : `/posts/${id}/publish`;
    await page.route(`${apiOrigin}${endpoint}`, async (route) => {
      const response = await route.fetch();
      oldStarted();
      await oldPending;
      if (action === "save-error") {
        await route.fulfill({ status: 409, json: { error: "Post is published", post: { id, status: "published" } } });
      } else {
        await route.fulfill({ response });
      }
    });

    if (action === "schedule") {
      await page.getByLabel("Schedule for later").check();
      await page.getByLabel("Publish at").fill(toLocalInputValue(new Date(Date.now() + 86_400_000)));
    }
    await page.getByRole("button", { name: action.startsWith("save") ? "Save draft" : action === "schedule" ? "Schedule post" : "Publish now" }).click();
    await oldRequest;
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /Composer/ }).click();
    await expect(page).not.toHaveURL(/\?post=/);

    const fresh = uniqueText("New post");
    await page.getByLabel("Post text").fill(fresh);
    let releaseNew!: () => void;
    let newStarted!: () => void;
    const newPending = new Promise<void>((resolve) => { releaseNew = resolve; });
    const newRequest = new Promise<void>((resolve) => { newStarted = resolve; });
    await page.route(`${apiOrigin}/drafts`, async (route) => {
      const response = await route.fetch();
      newStarted();
      await newPending;
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Save draft" }).click();
    await newRequest;

    const oldResponse = page.waitForResponse((response) => response.url() === `${apiOrigin}${endpoint}` && response.request().method() === "POST");
    releaseOld();
    await oldResponse;
    await page.waitForTimeout(100);
    await expect(page).not.toHaveURL(/\?post=/);
    await expect(page.getByLabel("Post text")).toHaveValue(fresh);
    await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("Saving…");

    releaseNew();
    await expect(page.getByRole("status")).toContainText("Draft saved.");
    await expect(page).toHaveURL(/\?post=/);
    const newId = new URL(page.url()).searchParams.get("post");
    expect(newId).not.toBe(id);
    expect(await (await api.get(`/posts/${newId}`)).json()).toMatchObject({ text: fresh });
  });
}

test("does not publish an abandoned new post after draft creation", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Post text").fill(uniqueText("Abandoned publish"));
  await choosePlatforms(page, ["LinkedIn"]);
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const draftRequest = new Promise<void>((resolve) => { started = resolve; });
  let publishRequests = 0;
  await page.route(`${apiOrigin}/posts/*/publish`, async (route) => {
    publishRequests += 1;
    await route.continue();
  });
  await page.route(`${apiOrigin}/drafts`, async (route) => {
    const response = await route.fetch();
    started();
    await pending;
    await route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Publish now" }).click();
  await draftRequest;
  await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /Posts/ }).click();
  await expect(page).toHaveURL(/\/posts/);
  release();
  await page.waitForTimeout(100);
  expect(publishRequests).toBe(0);
});

for (const source of ["new", "saved"] as const) {
  test(`keeps the submitted payload unchanged while publishing a ${source} post`, async ({ page }) => {
    const id = `in-flight-${source}`;
    const text = "Submitted text";
    const custom = "Submitted LinkedIn text";
    const media = { url: "https://cdn.example.com/photo.png", kind: "image", altText: "Photo" };
    const content = { text, media: [media], platforms: ["linkedin", "instagram"], platformOverrides: { linkedin: { text: custom } } };
    const draft = { id, ...content, status: "draft", createdAt: new Date().toISOString() };
    const settled = {
      ...draft, status: "failed",
      attempts: [{ platform: "linkedin", status: "success" }, { platform: "instagram", status: "failed" }],
    };
    let releaseDraft!: () => void;
    let draftStarted!: () => void;
    const draftPending = new Promise<void>((resolve) => { releaseDraft = resolve; });
    const draftRequest = new Promise<void>((resolve) => { draftStarted = resolve; });
    let releasePublish!: () => void;
    let publishStarted!: () => void;
    const publishPending = new Promise<void>((resolve) => { releasePublish = resolve; });
    const publishRequest = new Promise<void>((resolve) => { publishStarted = resolve; });
    const publishBodies: (string | null)[] = [];

    await page.route(`${apiOrigin}/posts/${id}`, (route) => route.fulfill({ json: draft }));
    await page.route(`${apiOrigin}/drafts`, async (route) => {
      expect(route.request().postDataJSON()).toEqual(content);
      draftStarted();
      await draftPending;
      await route.fulfill({ json: draft });
    });
    await page.route(`${apiOrigin}/posts/${id}/publish`, async (route) => {
      publishBodies.push(route.request().postData());
      if (publishBodies.length === 1) {
        publishStarted();
        await publishPending;
      }
      await route.fulfill({ json: {
        post: settled,
        results: [{ platform: "linkedin", status: "published" }, { platform: "instagram", status: "failed" }],
      } });
    });

    await page.goto(source === "saved" ? `/?post=${id}` : "/");
    if (source === "saved") {
      await expect(page.getByLabel("Post text")).toHaveValue(text);
    } else {
      await page.getByLabel("Post text").fill(text);
      await choosePlatforms(page, ["LinkedIn", "Instagram"]);
      await page.getByRole("button", { name: "Customize LinkedIn" }).click();
      await page.getByLabel("LinkedIn text").fill(custom);
      await page.getByLabel("Media URL").fill(media.url);
      await page.getByLabel("Alt text").fill(media.altText);
      await page.getByRole("button", { name: "Add media" }).click();
    }

    const expectContentLocked = async () => {
      await expect(page.getByLabel("Post text")).toHaveAttribute("readonly");
      await expect(page.getByLabel("LinkedIn text")).toHaveAttribute("readonly");
      await expect(page.getByRole("button", { name: "Use the main text" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Customize Instagram" })).toBeDisabled();
      await expect(page.getByLabel("Media URL")).toBeDisabled();
      await expect(page.getByLabel("Alt text")).toBeDisabled();
      await expect(page.getByRole("button", { name: "Add media" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Remove attachment" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Select all" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Clear", exact: true })).toBeDisabled();
      await expect(page.getByRole("checkbox", { name: "LinkedIn" })).toBeDisabled();
      await expect(page.getByLabel("Schedule for later")).toBeDisabled();
    };

    await page.getByRole("button", { name: "Publish now" }).click();
    if (source === "new") {
      await draftRequest;
      await expectContentLocked();
      releaseDraft();
    }
    await publishRequest;
    await expectContentLocked();
    expect(JSON.parse(publishBodies[0]!)).toEqual(content);
    releasePublish();
    await expect(page.getByRole("status")).toContainText("Some platforms failed");
    await expect(page.getByLabel("Post text")).toHaveValue(text);
    await expect(page.getByLabel("LinkedIn text")).toHaveValue(custom);
    await expect(page.getByRole("checkbox", { name: "LinkedIn" })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Instagram" })).toBeChecked();
    await expect(page.getByRole("button", { name: "Remove attachment" })).toBeDisabled();

    await page.getByRole("button", { name: "Publish now" }).click();
    await expect.poll(() => publishBodies.length).toBe(2);
    expect(publishBodies[1]).toBeNull();
    await expect(page.getByRole("status")).toContainText("Some platforms failed");
    await page.getByRole("button", { name: "Copy to new post" }).click();
    await expect(page.getByLabel("Post text")).not.toHaveAttribute("readonly");
    await expect(page.getByLabel("Post text")).toHaveValue(text);
    await expect(page.getByLabel("LinkedIn text")).toHaveValue(custom);
  });
}
