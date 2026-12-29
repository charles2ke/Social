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

test("tracks a new draft and retries a failed planned-time update without duplicating it", async ({ page }) => {
  const text = uniqueText("Planned draft");
  await page.goto("/");
  await page.getByLabel("Post text").fill(text);
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByLabel("Schedule for later").check();
  await page.getByLabel("Publish at").fill(toLocalInputValue(new Date(Date.now() + 86_400_000)));

  let releasePlanned!: () => void;
  let startPlanned!: () => void;
  const plannedPending = new Promise<void>((resolve) => { releasePlanned = resolve; });
  const plannedStarted = new Promise<void>((resolve) => { startPlanned = resolve; });
  let created = 0;
  page.on("request", (request) => {
    if (request.url() === `${apiOrigin}/drafts` && request.method() === "POST") created += 1;
  });
  let updates = 0;
  await page.route(`${apiOrigin}/drafts/*`, async (route) => {
    updates += 1;
    if (updates > 1) return route.continue();
    startPlanned();
    await plannedPending;
    await route.fulfill({ status: 500, json: { error: "Planned time unavailable" } });
  });

  try {
    await page.getByRole("button", { name: "Save draft" }).click();
    await plannedStarted;
    await expect(page).toHaveURL(/\?post=/);
    const createdId = new URL(page.url()).searchParams.get("post");
    expect(createdId).toBeTruthy();
    await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("Editing a saved draft.");
    releasePlanned();
    await expect(page.getByRole("status")).toContainText("Planned time unavailable");
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByRole("status")).toContainText("Changes saved.");
    expect(new URL(page.url()).searchParams.get("post")).toBe(createdId);
    expect(created).toBe(1);
  } finally {
    releasePlanned();
  }
});

test("does not update a newly created draft after navigating away", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Post text").fill(uniqueText("Abandoned planned draft"));
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByLabel("Schedule for later").check();
  await page.getByLabel("Publish at").fill(toLocalInputValue(new Date(Date.now() + 86_400_000)));

  let releaseCreate!: () => void;
  let startCreate!: () => void;
  const createPending = new Promise<void>((resolve) => { releaseCreate = resolve; });
  const createStarted = new Promise<void>((resolve) => { startCreate = resolve; });
  let plannedUpdates = 0;
  await page.route(`${apiOrigin}/drafts`, async (route) => {
    const response = await route.fetch();
    startCreate();
    await createPending;
    await route.fulfill({ response });
  });
  await page.route(`${apiOrigin}/drafts/*`, async (route) => {
    plannedUpdates += 1;
    await route.continue();
  });

  try {
    await page.getByRole("button", { name: "Save draft" }).click();
    await createStarted;
    await page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /Posts/ }).click();
    await expect(page).toHaveURL(/\/posts$/);
    const createdResponse = page.waitForResponse(`${apiOrigin}/drafts`);
    releaseCreate();
    await createdResponse;
    await page.waitForLoadState("networkidle");
    expect(plannedUpdates).toBe(0);
  } finally {
    releaseCreate();
  }
});

test("refreshes the membership approval policy on focus and periodically", async ({ page }) => {
  let approvalRequired = false;
  let meRequests = 0;
  await page.route(`${apiOrigin}/me`, (route) => {
    meRequests += 1;
    return route.fulfill({ json: { name: "Admin", role: "admin", approvalRequired } });
  });
  await page.clock.install();
  await page.goto("/");
  await expect.poll(() => meRequests).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Publish now" })).toBeVisible();

  approvalRequired = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("button", { name: "Submit for approval" })).toBeVisible();

  const beforeTimer = meRequests;
  approvalRequired = false;
  await page.clock.fastForward(30_000);
  await expect.poll(() => meRequests).toBeGreaterThan(beforeTimer);
  await expect(page.getByRole("button", { name: "Publish now" })).toBeVisible();
});

test("saves an override-only draft and restores the override", async ({ page }) => {
  await page.goto("/");
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByRole("button", { name: "Customize LinkedIn" }).click();
  const override = uniqueText("LinkedIn-only caption");
  await page.getByLabel("LinkedIn text").fill(override);
  await page.getByRole("button", { name: "Save draft" }).click();

  await expect(page.getByRole("status")).toContainText("Draft saved.");
  await expect(page).toHaveURL(/\?post=/);
  await page.reload();
  await expect(page.getByLabel("LinkedIn text")).toHaveValue(override);
  await expect(page.getByLabel("Post text")).toHaveValue("");
});

test("does not save or submit using an override for an unselected platform", async ({ page }) => {
  await page.goto("/");
  await choosePlatforms(page, ["LinkedIn"]);
  await page.getByRole("button", { name: "Customize LinkedIn" }).click();
  await page.getByLabel("LinkedIn text").fill("Remembered text");
  await choosePlatforms(page, ["Facebook"]);

  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status")).toContainText("before saving");
  await expect(page).not.toHaveURL(/\?post=/);
  await page.getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByRole("status")).toContainText("Write something, attach media, or customize text");
  await expect(page).not.toHaveURL(/\?post=/);
});

test("recognizes approval granted after loading a pending post", async ({ page, api }) => {
  const memberResponse = await api.post("/members", { data: { name: uniqueText("Reviewer"), role: "reviewer" } });
  expect(memberResponse.status()).toBe(201);
  const { member, token } = await memberResponse.json() as { member: { id: string }; token: string };
  try {
    const text = uniqueText("Approval race");
    const created = await api.post("/drafts", { data: { text, platforms: ["linkedin"] } });
    expect(created.status()).toBe(201);
    const { id } = await created.json() as { id: string };
    const submit = await api.post(`/posts/${id}/submit`, { data: {} });
    expect(submit.status()).toBe(200);
    const pending = await submit.json() as { approval: { submissionId: string; at: string } };

    await page.goto(`/?post=${id}`);
    await expect(page.getByLabel("Post text")).toHaveValue(text);
    await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("Awaiting approval");
    const review = await api.post(`/posts/${id}/review`, {
      headers: { Authorization: ["Bearer", token].join(" ") },
      data: { decision: "approve", submissionId: pending.approval.submissionId, submittedAt: pending.approval.at },
    });
    expect(review.status()).toBe(200);

    let submitRequests = 0;
    page.on("request", (request) => {
      if (request.url() === `${apiOrigin}/posts/${id}/submit` && request.method() === "POST") submitRequests += 1;
    });
    await page.getByRole("button", { name: "Submit for approval" }).click();
    await expect(page.getByRole("status")).toContainText("Already approved.");
    await expect(page.getByRole("region", { name: "Editing a saved post" })).toContainText("Approved");
    await expect(page.getByRole("button", { name: "Publish now" })).toBeVisible();
    expect(submitRequests).toBe(0);
    expect(await (await api.get(`/posts/${id}`)).json()).toMatchObject({ approval: { status: "approved" } });
  } finally {
    expect((await api.post(`/members/${member.id}/remove`, { data: {} })).ok()).toBeTruthy();
  }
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

  await card.getByRole("link", { name: "Edit" }).click();
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await page.getByLabel("Media URL").fill("https://cdn.example.com/launch.png");
  await page.getByRole("button", { name: "Add media" }).click();
  await page.getByRole("button", { name: "Publish now" }).click();

  await expect(status).toContainText("Published.");
  // LinkedIn already succeeded, so only Instagram was sent again.
  await expect(status.getByRole("listitem")).toHaveCount(1);
  await expect(status.getByRole("listitem")).toContainText("Instagram");
  await expect(page).not.toHaveURL(/\?post=/);

  await page.goto("/posts");
  const published = page.getByRole("article").filter({ hasText: text });
  await expect(published).toContainText("Published");
  await expect(published.getByRole("listitem")).toHaveText(["LinkedIn published", "Instagram published"]);
  await expect(published).toContainText("1 attachment");
  await snap(page, "posts-published");

  await published.getByRole("link", { name: "Copy to new post" }).click();
  await expect(page.getByRole("status")).toContainText("That post is published, so it was copied into a new post.");
  await expect(page.getByLabel("Post text")).toHaveValue(text);
  await expect(page).not.toHaveURL(/\?post=/);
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
