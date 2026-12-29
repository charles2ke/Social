import type { APIRequestContext } from "@playwright/test";
import { expect, sessionKey, test } from "./fixtures";
import { choosePlatforms, snap, stubMediaCdn, toLocalInputValue, uniqueText } from "./helpers";
import { adminToken, apiOrigin } from "./servers";

type Post = { id: string; status: string; scheduledFor?: string; text: string };

const post = async <T>(api: APIRequestContext, route: string, data: object = {}) => {
  const response = await api.post(route, { data });
  expect(response.ok(), `${route} answered ${response.status()}`).toBeTruthy();
  return (await response.json()) as T;
};
const dayLabel = (date: Date) => date.toLocaleDateString("en-US", { dateStyle: "full" });
/** A day of next month, so it is always in the future and inside one calendar page. */
const nextMonth = (day: number, hour = 10, minute = 30) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth() + 1, day, hour, minute);
};

test.beforeEach(async ({ page }) => {
  await stubMediaCdn(page);
  page.on("dialog", (dialog) => void dialog.accept());
});

test("reschedules a queued post by dragging it, keeping its time of day", async ({ page, api }) => {
  const text = uniqueText("Dragged");
  const queued = await post<Post>(api, "/schedule", { text, platforms: ["linkedin", "facebook"], scheduledFor: nextMonth(10).toISOString() });
  const draft = await post<Post>(api, "/drafts", { text: uniqueText("Unplanned draft"), platforms: ["linkedin"] });

  await page.goto("/calendar");
  await page.getByRole("button", { name: "Next month" }).click();
  const chip = page.getByRole("region", { name: dayLabel(nextMonth(10)) }).getByRole("button", { name: text });
  await expect(chip).toContainText("10:30");
  await chip.dragTo(page.getByRole("region", { name: dayLabel(nextMonth(17)) }));
  await expect(page.getByRole("status").first()).toContainText("Rescheduled to");
  await expect(page.getByRole("region", { name: dayLabel(nextMonth(17)) }).getByRole("button", { name: text })).toBeVisible();
  const moved = (await (await api.get(`/posts/${queued.id}`)).json()) as Post;
  expect(moved).toMatchObject({ status: "scheduled", scheduledFor: nextMonth(17).toISOString() });

  // A dropped draft gets a planned time but is not queued.
  await page
    .getByRole("region", { name: "Drafts without a planned time" })
    .getByRole("button", { name: draft.text })
    .dragTo(page.getByRole("region", { name: dayLabel(nextMonth(12)) }));
  await expect(page.getByRole("status").first()).toContainText("It stays a draft");
  expect(await (await api.get(`/posts/${draft.id}`)).json()).toMatchObject({ status: "draft", scheduledFor: nextMonth(12, 9, 0).toISOString() });
  await snap(page, "calendar-month");
});

test("reschedules a post without replacing its current platforms with stale calendar data", async ({ page, api }) => {
  const text = uniqueText("Time-only drag");
  const queued = await post<Post & { platforms: string[] }>(api, "/schedule", {
    text,
    platforms: ["linkedin"],
    scheduledFor: nextMonth(10).toISOString(),
  });
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [queued] }));

  await page.goto("/calendar");
  await page.getByRole("button", { name: "Next month" }).click();
  const chip = page.getByRole("region", { name: dayLabel(nextMonth(10)) }).getByRole("button", { name: text });
  await expect(chip).toBeVisible();

  await post(api, `/drafts/${queued.id}`, { platforms: ["facebook"] });
  await chip.dragTo(page.getByRole("region", { name: dayLabel(nextMonth(17)) }));
  await expect(page.getByRole("status").first()).toContainText("Rescheduled to");

  expect(await (await api.get(`/posts/${queued.id}`)).json()).toMatchObject({
    status: "scheduled",
    platforms: ["facebook"],
    scheduledFor: nextMonth(17).toISOString(),
  });
});

test("schedules a planned draft without restoring stale platforms", async ({ page, api }) => {
  const text = uniqueText("Planned stale targets");
  const draft = await post<Post & { platforms: string[] }>(api, "/drafts", { text, platforms: ["linkedin"] });
  const scheduledFor = nextMonth(12).toISOString();
  const planned = await post<Post>(api, `/drafts/${draft.id}`, { scheduledFor });
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({ json: [planned] }));
  await page.goto("/posts");
  const card = page.getByRole("article").filter({ hasText: text });
  await expect(card).toContainText("LinkedIn");
  await post(api, `/drafts/${draft.id}`, { platforms: ["facebook"] });
  await card.getByRole("button", { name: "Schedule as planned" }).click();
  await expect(page.getByRole("status")).toContainText("Queued for");
  expect(await (await api.get(`/posts/${draft.id}`)).json()).toMatchObject({
    status: "scheduled", platforms: ["facebook"], scheduledFor,
  });
});

test("keeps a draft dropped on today late in the evening on today", async ({ page, api }) => {
  const draft = await post<Post>(api, "/drafts", { text: uniqueText("Late draft"), platforms: ["linkedin"] });
  // Yesterday, so the browser's clock is never ahead of the signed-in session's expiry.
  const late = new Date(Date.now() - 86_400_000);
  late.setHours(23, 15, 0, 0);
  await page.clock.setFixedTime(late);
  await page.goto("/calendar");
  await page
    .getByRole("region", { name: "Drafts without a planned time" })
    .getByRole("button", { name: draft.text })
    .dragTo(page.getByRole("region", { name: dayLabel(late) }));
  await expect(page.getByRole("status").first()).toContainText("It stays a draft");
  late.setMinutes(59);
  expect(await (await api.get(`/posts/${draft.id}`)).json()).toMatchObject({ status: "draft", scheduledFor: late.toISOString() });
  await snap(page, "calendar-late-drop");
});

test("calendar uses retry and successful publish completion times", async ({ page }) => {
  const now = new Date();
  const completedAt = new Date(now.getFullYear(), now.getMonth(), 2, 14, 20).toISOString();
  const scheduledFor = nextMonth(10, 10, 0).toISOString();
  const nextAttemptAt = nextMonth(11, 11, 0).toISOString();
  await page.route(`${apiOrigin}/posts`, (route) => route.fulfill({
    json: [
      {
        id: "retry-calendar",
        text: "Retry time in calendar",
        status: "scheduled",
        scheduledFor,
        nextAttemptAt,
        createdAt: scheduledFor,
        media: [],
        platforms: [],
      },
      {
        id: "published-calendar",
        text: "Completion time in calendar",
        status: "published",
        scheduledFor: new Date(now.getFullYear(), now.getMonth() - 1, 2, 9, 0).toISOString(),
        createdAt: new Date(now.getFullYear(), now.getMonth() - 1, 2, 8, 0).toISOString(),
        attempts: [{ platform: "linkedin", status: "success", completedAt }],
        media: [],
        platforms: [],
      },
    ],
  }));
  await page.goto("/calendar");
  const completedDay = new Date(completedAt);
  const publishedChip = page.getByRole("region", { name: dayLabel(completedDay) }).getByRole("button", { name: "Completion time in calendar" });
  await expect(publishedChip).toContainText(completedDay.toLocaleTimeString(undefined, { timeStyle: "short" }));

  await page.getByRole("button", { name: "Next month" }).click();
  const retryDay = nextMonth(11, 11, 0);
  const retryChip = page.getByRole("region", { name: dayLabel(retryDay) }).getByRole("button", { name: "Retry time in calendar" });
  await expect(retryChip).toContainText(retryDay.toLocaleTimeString(undefined, { timeStyle: "short" }));
});

test("moves a post to an exact time without dragging, in the week view too", async ({ page, api }) => {
  const text = uniqueText("Moved by form");
  const { id } = await post<Post>(api, "/schedule", { text, platforms: ["linkedin"], scheduledFor: nextMonth(11).toISOString() });
  await page.goto("/calendar");
  await page.getByRole("button", { name: "Next month" }).click();
  await page.getByRole("button", { name: text }).click();
  const panel = page.getByRole("region", { name: "Selected post" });
  await panel.getByLabel("Move to").fill("2020-01-01T10:00");
  await panel.getByRole("button", { name: "Move" }).click();
  await expect(page.getByRole("status").first()).toContainText("has already passed");
  await panel.getByLabel("Move to").fill(toLocalInputValue(nextMonth(1, 16, 45)));
  await panel.getByRole("button", { name: "Move" }).click();
  await expect(page.getByRole("status").first()).toContainText("Rescheduled to");
  expect(await (await api.get(`/posts/${id}`)).json()).toMatchObject({ scheduledFor: nextMonth(1, 16, 45).toISOString() });

  await page.getByRole("button", { name: "week", exact: true }).click();
  await expect(page.getByRole("region", { name: dayLabel(nextMonth(1)) }).getByRole("button", { name: text })).toBeVisible();
  await snap(page, "calendar-week");
});

test("imports a CSV file only once every row is valid", async ({ page, api }) => {
  const label = uniqueText("Bulk");
  const file = (rows: string[]) => ({
    name: "posts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(["text,platforms,scheduled_for,media_urls", ...rows].join("\n")),
  });
  const good = `"${label}, one",linkedin|facebook,${nextMonth(20).toISOString()},`;
  await page.goto("/calendar");
  const section = page.getByRole("region", { name: "Import from CSV" });
  await section.getByLabel("CSV file").setInputFiles(file([good, `${label} two,instagram,yesterday,`]));
  await expect(section.getByRole("status")).toContainText("Nothing was imported");
  await expect(section.getByRole("row", { name: /^3 scheduled_for/ })).toBeVisible();
  await expect(section.getByRole("row", { name: /^3 media_urls/ })).toBeVisible();
  await snap(page, "calendar-import-errors");
  const stored = async () => ((await (await api.get("/posts")).json()) as Post[]).filter((item) => item.text.startsWith(label));
  expect(await stored()).toEqual([]);

  await section.getByLabel("CSV file").setInputFiles(file([good, `${label} two,facebook,${nextMonth(21).toISOString()},`]));
  await expect(section).toContainText("posts.csv: 2 valid post(s).");
  expect(await stored()).toEqual([]);
  await section.getByRole("button", { name: "Schedule all" }).click();
  await expect(section.getByRole("status")).toContainText("2 post(s) scheduled.");
  expect((await stored()).map(({ status }) => status)).toEqual(["scheduled", "scheduled"]);
});

test.describe("with a team", () => {
  // Members switch approvals on for the whole shared API, so they must be gone before the next test.
  test.afterEach(async ({ api }) => {
    for (const { id } of (await (await api.get("/members")).json()) as { id: string }[]) await post(api, `/members/${id}/remove`);
  });

  test("submits a post queued before approvals were on, keeping it queued", async ({ page, api }) => {
    const text = uniqueText("Queued early");
    const queued = await post<Post>(api, "/schedule", { text, platforms: ["linkedin"], scheduledFor: nextMonth(18).toISOString() });
    await post(api, "/members", { name: "Rae", role: "reviewer" });
    await page.goto("/posts");
    const card = page.getByRole("article").filter({ hasText: text });
    await card.getByRole("button", { name: "Submit for approval" }).click();
    await expect(page.getByRole("status")).toContainText("It stays queued");
    await snap(page, "queued-post-pending");
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByRole("status")).toContainText("Post approved.");
    expect(await (await api.get(`/posts/${queued.id}`)).json()).toMatchObject({ status: "scheduled", scheduledFor: queued.scheduledFor, approval: { status: "approved" } });
  });

  test("does not offer review actions for a cancelled post that still has pending approval metadata", async ({ page, api }) => {
    const text = uniqueText("Cancelled pending review");
    const draft = await post<Post>(api, "/drafts", { text, platforms: ["linkedin"], platformOverrides: { linkedin: { text: "Custom review text" } } });
    await post(api, "/members", { name: "Rae", role: "reviewer" });
    await post(api, `/posts/${draft.id}/submit`);
    await post(api, `/posts/${draft.id}/cancel`);
    expect(await (await api.get(`/posts/${draft.id}`)).json()).toMatchObject({
      status: "cancelled",
      approval: { status: "pending" },
    });

    await page.goto("/posts");
    await page.getByRole("button", { name: /^Awaiting approval/ }).click();
    await expect(page.getByRole("article")).toHaveCount(0);
    await page.getByRole("button", { name: /^All/ }).click();
    const card = page.getByRole("article").filter({ hasText: text });
    await expect(card).toContainText("Cancelled");
    await expect(card.getByText("Awaiting approval")).toHaveCount(0);
    await expect(card.getByText("Custom text for LinkedIn")).toBeVisible();
    await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Request changes" })).toHaveCount(0);
  });

  test("an editor submits, a reviewer asks for changes and then approves, and the editor schedules", async ({ page, api, browser }) => {
    const signedInPage = async (token: string) => {
      const session = await post<object>(api, "/auth/session", { token });
      const context = await browser.newContext();
      await context.addInitScript(([key, value]) => window.sessionStorage.setItem(key, value), [sessionKey, JSON.stringify(session)] as const);
      return context.newPage();
    };
    await page.goto("/team");
    const addMember = async (name: string, role: string) => {
      await page.getByLabel("Name", { exact: true }).fill(name);
      await page.getByRole("radio", { name: new RegExp(`^${role}`) }).check();
      await page.getByRole("button", { name: "Add member" }).click();
      const added = page.getByRole("region", { name: "New access token" });
      await expect(added).toContainText(`${name}'s access token.`);
      return (await added.locator("code").innerText()).trim();
    };
    const editor = await signedInPage(await addMember("Edie", "Editor"));
    const reviewer = await signedInPage(await addMember("Rae", "Reviewer"));
    await expect(page.getByText("Approvals are on")).toBeVisible();
    // The screenshot is published, so it must not show a token, even a short-lived test one.
    await page.reload();
    await expect(page.getByRole("list", { name: "Members" }).getByRole("listitem")).toHaveCount(2);
    await snap(page, "team");

    const text = uniqueText("Team launch");
    await editor.goto("/");
    await expect(editor.getByRole("link", { name: /^Team/ })).toHaveCount(0);
    await editor.getByLabel("Post text").fill(text);
    await choosePlatforms(editor, ["LinkedIn"]);
    await editor.getByLabel("Schedule for later").check();
    await editor.getByLabel("Publish at").fill(toLocalInputValue(nextMonth(15)));
    await editor.getByRole("button", { name: "Submit for approval" }).click();
    await expect(editor.getByRole("status")).toContainText("Submitted for approval.");

    await reviewer.goto("/");
    await expect(reviewer.getByRole("heading", { name: "Nothing to write here" })).toBeVisible();
    await reviewer.getByRole("link", { name: "Review posts" }).click();
    await reviewer.getByRole("button", { name: /^Awaiting approval/ }).click();
    const review = reviewer.getByRole("article").filter({ hasText: text });
    await expect(review.getByRole("button", { name: "Publish now" })).toHaveCount(0);
    await review.getByLabel("Note (optional)").fill("Mention the date");
    await snap(reviewer, "review-pending-post");
    await review.getByRole("button", { name: "Request changes" }).click();
    await expect(reviewer.getByRole("status")).toContainText("Changes requested.");

    await editor.goto("/posts");
    const card = editor.getByRole("article").filter({ hasText: text });
    await expect(card).toContainText("Rae asked for changes: Mention the date");
    await card.getByRole("link", { name: "Edit" }).click();
    await expect(editor.getByLabel("Publish at")).toHaveValue(toLocalInputValue(nextMonth(15)));
    await editor.getByLabel("Post text").fill(`${text} on the 15th`);
    await editor.getByRole("button", { name: "Submit for approval" }).click();
    await expect(editor.getByRole("status")).toContainText("Submitted for approval.");

    await reviewer.reload();
    const pendingPost = ((await (await api.get("/posts")).json()) as Post[]).find((item) => item.text === `${text} on the 15th`)!;
    const reviewRequest = reviewer.waitForRequest((request) => request.url() === `${apiOrigin}/posts/${pendingPost.id}/review`);
    await reviewer.getByRole("article").filter({ hasText: `${text} on the 15th` }).getByRole("button", { name: "Approve" }).click();
    expect((await reviewRequest).postDataJSON()).toMatchObject({ submissionId: expect.any(String), submittedAt: expect.any(String) });
    await expect(reviewer.getByRole("status")).toContainText("Post approved.");

    await editor.goto("/posts");
    await card.getByRole("button", { name: "Schedule as planned" }).click();
    await expect(editor.getByRole("status")).toContainText("Queued for");
    await card.getByText("History", { exact: true }).click();
    const history = card.getByRole("list", { name: "History" }).getByRole("listitem");
    await expect(history.last()).toContainText("Edie scheduled it");
    await expect(history.filter({ hasText: "Rae approved it" })).toHaveCount(1);
    await snap(editor, "posts-approved-history");

    // Changing the approved text asks for approval again; the time alone does not.
    await card.getByRole("link", { name: "Edit" }).click();
    await expect(editor.getByRole("button", { name: "Update schedule" })).toBeVisible();
    await editor.getByLabel("Post text").fill(`${text} changed`);
    await expect(editor.getByRole("button", { name: "Submit for approval" })).toBeVisible();
    await editor.context().close();
    await reviewer.context().close();
  });
});

test("charts stored snapshots over time and exports them", async ({ page }) => {
  // Mock mode reports zeros, so the chart gets a made-up history; the export below is the real API's.
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString();
  const history: { postId: string; platform: string; externalPostId: string; text?: string; metrics: Partial<Record<"impressions" | "engagements" | "likes" | "comments", number>>; capturedAt: string }[] =
    Array.from({ length: 14 }, (_, index) => 13 - index).flatMap((ago) => [
      { postId: "post-one-1", platform: "linkedin", externalPostId: "1", text: "Text from snapshot history", metrics: { impressions: 1400 - ago * 90, engagements: 120 - ago * 8, likes: 60 - ago * 4, comments: 12 }, capturedAt: day(ago) },
      { postId: "post-two-2", platform: "facebook", externalPostId: "2", text: "Facebook history text", metrics: { impressions: 900 - ago * 40, likes: 45 - ago * 2 }, capturedAt: day(ago) },
    ]);
  history.unshift({ postId: "post-stable-3", platform: "linkedin", externalPostId: "3", metrics: { impressions: 100, engagements: 5 }, capturedAt: day(40) });
  let postsRequests = 0;
  await page.route(`${apiOrigin}/posts`, (route) => {
    postsRequests += 1;
    return route.fulfill({ json: [] });
  });
  await page.route(`${apiOrigin}/analytics/snapshots?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("includeBaseline")).toBe("true");
    return route.fulfill({ json: history });
  });
  await page.goto("/analytics");
  await expect(page.getByRole("img", { name: /Total impressions per day/ })).toHaveAccessibleName("Total impressions per day. Latest: LinkedIn 1,500, Facebook 900");
  await expect(page.locator("svg circle title")).toHaveCount(29);
  await expect(page.locator("svg circle title").first()).toHaveText(/^LinkedIn, .*: 100$/);
  await expect(page.getByRole("region", { name: "Posts by latest numbers" }).getByRole("row")).toHaveCount(3);
  await expect(page.getByRole("row", { name: /Text from snapshot history/ })).toBeVisible();
  expect(postsRequests).toBe(0);
  await snap(page, "analytics");
  await page.getByLabel("Metric").selectOption("engagements");
  await expect(page.getByRole("list", { name: "Latest totals" }).getByRole("listitem")).toHaveText(["LinkedIn: 125"]);

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  expect((await download).suggestedFilename()).toBe("social-analytics.csv");
});

test("charts a baseline-only platform at the start of the selected range", async ({ page }) => {
  let from = "";
  await page.route(`${apiOrigin}/analytics/snapshots?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("includeBaseline")).toBe("true");
    from = query.get("from") ?? "";
    return route.fulfill({
      json: [
        {
          postId: "baseline-only",
          platform: "linkedin",
          externalPostId: "baseline",
          metrics: { impressions: 700 },
          capturedAt: new Date(Date.parse(from) - 40 * 86_400_000).toISOString(),
        },
      ],
    });
  });
  await page.goto("/analytics");

  await expect(page.getByRole("img", { name: "Total impressions per day. Latest: LinkedIn 700" })).toBeVisible();
  const boundary = new Date(from);
  const boundaryLabel = boundary.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  await expect(page.locator("svg circle title")).toHaveText(`LinkedIn, ${boundaryLabel}: 700`);
});

test("keeps the selected analytics filter when an older request resolves late", async ({ page }) => {
  const now = new Date().toISOString();
  await page.route(`${apiOrigin}/analytics/snapshots?*`, (route) => {
    const platform = new URL(route.request().url()).searchParams.get("platform");
    const snapshot = platform === "facebook"
      ? { postId: "fresh", platform: "facebook", externalPostId: "fresh", text: "Fresh Facebook result", metrics: { likes: 2 }, capturedAt: now }
      : { postId: "stale", platform: "linkedin", externalPostId: "stale", text: "Stale LinkedIn result", metrics: { likes: 1 }, capturedAt: now };
    return route.fulfill({ json: [snapshot] });
  });
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (requestUrl.includes("/analytics/snapshots?") && !new URL(requestUrl).searchParams.has("platform")) {
        const response = await nativeFetch(input, { ...init, signal: undefined });
        await new Promise((resolve) => window.setTimeout(resolve, 300));
        return response;
      }
      return nativeFetch(input, init);
    };
  });

  await page.goto("/analytics");
  await page.getByLabel("Platform").selectOption("facebook");
  await expect(page.getByRole("row", { name: /Fresh Facebook result/ })).toBeVisible();
  await page.waitForTimeout(350);
  await expect(page.getByRole("row", { name: /Stale LinkedIn result/ })).toHaveCount(0);
});

test("takes a snapshot of a published post", async ({ page, api }) => {
  const text = uniqueText("Measured");
  const { id } = await post<Post>(api, "/drafts", { text, platforms: ["linkedin"] });
  await post(api, `/posts/${id}/publish`);
  await page.goto("/analytics");
  await page.getByRole("button", { name: "Take snapshot now" }).click();
  await expect(page.getByRole("status")).toContainText(/\d+ snapshot\(s\) taken/);
  await expect(page.getByRole("row", { name: new RegExp(text) })).toBeVisible();
  const exported = await api.get("/analytics/export.csv", { headers: { Authorization: ["Bearer", adminToken].join(" ") } });
  expect(await exported.text()).toContain(text);
});
