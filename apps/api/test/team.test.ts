import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { createPrismaClient } from "@social/db";
import { createMemoryAccountRepository } from "../src/accounts.js";
import { createMemoryAnalyticsRepository, createPrismaAnalyticsRepository } from "../src/analytics.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createMemoryMemberRepository, createPrismaMemberRepository, type MemberRepository } from "../src/members.js";
import { createMemoryPostRepository, createPrismaPostRepository } from "../src/posts.js";
import { createPublisher } from "../src/publisher.js";
import { testDatabaseUrl } from "../../../packages/db/test/setup.js";

const adminToken = "t".repeat(40);
const prisma = createPrismaClient({ databaseUrl: testDatabaseUrl() });

beforeAll(() => {
  vi.stubEnv("MOCK_MODE", "true");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$disconnect();
});

describe.each(["memory", "postgres"] as const)("team workflow on %s storage", (storage) => {
  let app: FastifyInstance;
  let members: MemberRepository;
  const publish = vi.fn();
  const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();

  beforeEach(async () => {
    await prisma.post.deleteMany();
    await prisma.member.deleteMany();
    const accounts = createMemoryAccountRepository();
    const publisher = createPublisher(accounts, { mockMode: true });
    publish.mockReset().mockImplementation(publisher.publish);
    members = storage === "memory"
      ? createMemoryMemberRepository()
      : await createPrismaMemberRepository({ prisma });
    app = await buildApp({
      config: loadConfig({ MOCK_MODE: "true", ADMIN_TOKEN: adminToken }),
      accounts,
      publisher: { ...publisher, publish },
      ...(storage === "memory"
        ? { posts: createMemoryPostRepository(), members, analytics: createMemoryAnalyticsRepository() }
        : {
            posts: await createPrismaPostRepository({ prisma }),
            members,
            analytics: await createPrismaAnalyticsRepository({ prisma }),
          }),
    });
  });
  afterEach(() => app.close());

  const call = async (token: string, url: string, payload?: InjectOptions["payload"]) => {
    const response = await app.inject({ method: payload === undefined ? "GET" : "POST", url, headers: { authorization: ["Bearer", token].join(" ") }, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, headers: response.headers, text: response.body, body: response.headers["content-type"]?.toString().includes("json") ? response.json() : undefined };
  };
  /** Adds a member and signs them in, as the dashboard does. */
  const join = async (name: string, role: string) => {
    const added = await call(adminToken, "/members", { name, role });
    expect(added.status).toBe(201);
    const session = await call("none", "/auth/session", { token: added.body.token });
    expect(session.status).toBe(201);
    return { id: added.body.member.id as string, accessToken: added.body.token as string, session: session.body.token as string };
  };
  const approve = (token: string, post: { id: string; approval: { at: string; submissionId: string } }, decision = "approve", note?: string) =>
    call(token, `/posts/${post.id}/review`, { decision, submissionId: post.approval.submissionId, submittedAt: post.approval.at, ...(note ? { note } : {}) });

  it("keeps a lone admin free of approvals", async () => {
    expect((await call(adminToken, "/me")).body).toEqual({ name: "Admin", role: "admin", approvalRequired: false });
    expect((await call(adminToken, "/publish", { text: "Hi", platforms: ["linkedin"] })).status).toBe(200);
  });

  it.each([
    ["publish", "/publish"],
    ["schedule", "/schedule"],
    ["edit", "/drafts/POST_ID"],
  ] as const)("does not let a held %s request by a removed member skip approval", async (_name, routeTemplate) => {
    const editor = await join("Edie", "editor");
    const post = (await call(editor.session, "/drafts", { text: "Unapproved", platforms: ["linkedin"] })).body;
    const route = routeTemplate.replace("POST_ID", post.id);
    const body = new PassThrough();
    const pending = app.inject({ method: "POST", url: route, headers: { authorization: ["Bearer", editor.session].join(" "), "content-type": "application/json" }, payload: body });
    // The request is authenticated from its headers while the body is still on its way.
    body.write(_name === "edit" ? '{"text":"Changed",' : '{"text":"Unapproved",');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await call(adminToken, `/members/${editor.id}/remove`, {})).status).toBe(200);
    body.end('"platforms":["linkedin"]}');
    expect((await pending).statusCode).toBe(401);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not let a held review outlive the removal of its reviewer", async () => {
    const editor = await join("Edie", "editor");
    const reviewer = await join("Rae", "reviewer");
    const post = (await call(editor.session, "/drafts", { text: "Review race", platforms: ["linkedin"] })).body;
    const submitted = (await call(editor.session, `/posts/${post.id}/submit`, {})).body;
    const body = new PassThrough();
    const pending = app.inject({
      method: "POST",
      url: `/posts/${post.id}/review`,
      headers: { authorization: ["Bearer", reviewer.session].join(" "), "content-type": "application/json" },
      payload: body,
    });
    body.write(`{"decision":"approve","submissionId":"${submitted.approval.submissionId}",`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await call(adminToken, `/members/${reviewer.id}/remove`, {})).status).toBe(200);
    body.end(`"submittedAt":"${submitted.approval.at}"}`);
    expect((await pending).statusCode).toBe(401);
  });

  it("revalidates a memory reviewer after a removed-member barrier", async () => {
    if (storage !== "memory") return;
    const editor = await join("Edie", "editor");
    const reviewer = await join("Rae", "reviewer");
    const post = (await call(editor.session, "/drafts", { text: "Barrier review", platforms: ["linkedin"] })).body;
    const submitted = (await call(editor.session, `/posts/${post.id}/submit`, {})).body;
    const originalRemove = members.remove.bind(members);
    let release = () => {};
    let ready = () => {};
    const held = new Promise<void>((resolve) => { ready = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(members, "remove").mockImplementation(async (id) => {
      ready();
      await hold;
      return originalRemove(id);
    });
    const removing = call(adminToken, `/members/${reviewer.id}/remove`, {});
    await held;
    let reviewed = false;
    const reviewing = call(reviewer.session, `/posts/${post.id}/review`, {
      decision: "approve",
      submissionId: submitted.approval.submissionId,
      submittedAt: submitted.approval.at,
    }).then((response) => { reviewed = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reviewed).toBe(false);
    release();
    expect((await removing).status).toBe(200);
    expect((await reviewing).status).toBe(401);
  });

  it("revalidates a memory bulk editor after a removed-member barrier", async () => {
    if (storage !== "memory") return;
    const editor = await join("Edie", "editor");
    const originalRemove = members.remove.bind(members);
    let release = () => {};
    let ready = () => {};
    const held = new Promise<void>((resolve) => { ready = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(members, "remove").mockImplementation(async (id) => {
      ready();
      await hold;
      return originalRemove(id);
    });
    const removing = call(adminToken, `/members/${editor.id}/remove`, {});
    await held;
    let imported = false;
    const importing = call(editor.session, "/schedule/bulk", {
      csv: `text,platforms,scheduled_for\nAfter,linkedin,${tomorrow()}`,
    }).then((response) => { imported = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(imported).toBe(false);
    release();
    expect((await removing).status).toBe(200);
    expect((await importing).status).toBe(401);
  });

  it("allows memory member removal while an approved provider publish is held", async () => {
    if (storage !== "memory") return;
    const editor = await join("Edie", "editor");
    await join("Rae", "reviewer");
    const post = (await call(editor.session, "/drafts", { text: "Held publish", platforms: ["linkedin"] })).body;
    const submitted = (await call(editor.session, `/posts/${post.id}/submit`, {})).body;
    await approve(adminToken, submitted);
    let releasePublish = () => {};
    let publishStarted = () => {};
    const started = new Promise<void>((resolve) => { publishStarted = resolve; });
    const held = new Promise<void>((resolve) => { releasePublish = resolve; });
    publish.mockImplementationOnce(async () => {
      publishStarted();
      await held;
      return { platformPostId: "held-post", publishedAt: new Date(), url: "https://example.com/held" };
    });
    const publishing = call(editor.session, `/posts/${post.id}/publish`, {});
    await started;
    expect((await call(adminToken, `/members/${editor.id}/remove`, {})).status).toBe(200);
    releasePublish();
    expect((await publishing).status).toBe(200);
  });

  it("never treats a member session as the admin's while it expires", async () => {
    const editor = await join("Edie", "editor");
    const [, , , expiry] = editor.session.split(".");
    // The clock passes the expiry between any two reads of it.
    const clock = vi.spyOn(Date, "now");
    try {
      for (let reads = 0; reads < 6; reads++) {
        let left = reads;
        clock.mockImplementation(() => (left-- > 0 ? Number(expiry) - 1 : Number(expiry)));
        expect((await call(editor.session, "/members")).status, `expired after ${reads} read(s)`).not.toBe(200);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("takes a post from draft through review to the queue, recording who did what", async () => {
    const editor = await join("Edie", "editor");
    const reviewer = await join("Rae", "reviewer");
    expect((await call(reviewer.session, "/me")).body).toEqual({ name: "Rae", role: "reviewer", approvalRequired: true });

    const { id } = (await call(editor.session, "/drafts", { text: "Launch", platforms: ["linkedin"] })).body;
    const schedule = { id, platforms: ["linkedin"], scheduledFor: tomorrow() };
    expect((await call(editor.session, "/schedule", schedule)).status).toBe(403);

    const rejected = await approve(reviewer.session, (await call(editor.session, `/posts/${id}/submit`, {})).body, "reject", "Add a link");
    expect(rejected.body.approval).toMatchObject({ status: "rejected", by: "Rae", note: "Add a link" });
    expect((await call(editor.session, "/schedule", schedule)).status).toBe(403);

    await call(editor.session, `/drafts/${id}`, { text: "Launch https://example.com" });
    const submitted = (await call(editor.session, `/posts/${id}/submit`, {})).body;
    expect((await approve(reviewer.accessToken, submitted)).body.approval.status).toBe("approved");
    const scheduled = await call(editor.session, "/schedule", schedule);
    expect(scheduled).toMatchObject({ status: 201, body: { status: "scheduled", approval: { status: "approved" } } });

    const events = (await call(editor.session, `/posts/${id}/events`)).body as { actor: string; action: string; detail?: string }[];
    expect(events.map(({ actor, action }) => `${actor} ${action}`)).toEqual([
      "Edie created", "Edie submitted", "Rae rejected", "Edie edited", "Edie submitted", "Rae approved", "Edie scheduled",
    ]);
    expect(events[2]?.detail).toBe("Add a link");
  });

  it("refuses unapproved content on every publish and schedule route, for the admin too", async () => {
    const editor = await join("Edie", "editor");
    for (const token of [editor.session, adminToken]) {
      const { id } = (await call(token, "/drafts", { text: "Unreviewed", platforms: ["linkedin"] })).body;
      const content = { text: "Unreviewed", platforms: ["linkedin"] };
      for (const attempt of [() => call(token, "/publish", content), () => call(token, "/schedule", { ...content, scheduledFor: tomorrow() }), () => call(token, "/schedule", { id, platforms: ["linkedin"], scheduledFor: tomorrow() }), () => call(token, `/posts/${id}/publish`, {})]) {
        expect(await attempt()).toMatchObject({ status: 403, body: { error: expect.stringContaining("must be approved") } });
      }
      await call(token, `/posts/${id}/submit`, {});
      expect((await call(token, `/posts/${id}/publish`, {})).status).toBe(403);
      expect((await call(token, `/posts/${id}`)).body.status).toBe("draft");
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("ties approval to the reviewed content", async () => {
    const editor = await join("Edie", "editor");
    const { id } = (await call(editor.session, "/drafts", { text: "Reviewed", platforms: ["linkedin", "facebook"], media: [{ url: "https://cdn.example/a.png", kind: "image", altText: "A" }] })).body;
    const submitted = (await call(editor.session, `/posts/${id}/submit`, {})).body;

    // Edited and resubmitted while the reviewer reads: the old submission can't be approved.
    await call(editor.session, `/drafts/${id}`, { text: "Swapped" });
    expect((await approve(adminToken, submitted)).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const resubmitted = (await call(editor.session, `/posts/${id}/submit`, {})).body;
    expect((await approve(adminToken, submitted)).status).toBe(409);
    expect((await approve(adminToken, resubmitted)).status).toBe(200);

    // New text slipped in while scheduling or publishing is refused and not stored.
    const when = tomorrow();
    expect((await call(editor.session, "/schedule", { id, platforms: ["linkedin", "facebook"], text: "Sneaky", scheduledFor: when })).status).toBe(403);
    expect((await call(editor.session, `/posts/${id}/publish`, { platformOverrides: { linkedin: { text: "Sneaky" } } })).status).toBe(403);
    // The same content in another platform order is still the approved content.
    expect((await call(editor.session, "/schedule", { id, platforms: ["facebook", "linkedin"], text: "Swapped", scheduledFor: when })).status).toBe(201);

    // Editing a queued post takes it out of the queue until it is approved again.
    const edited = await call(editor.session, `/drafts/${id}`, { text: "Changed later" });
    expect(edited).toMatchObject({ status: 200, body: { status: "draft" } });
    expect(edited.body).not.toHaveProperty("approval");
  });

  it("rejects a stale review even when the new submission has the same timestamp", async () => {
    const editor = await join("Edie", "editor");
    const { id } = (await call(editor.session, "/drafts", { text: "First", platforms: ["linkedin"] })).body;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date());
      const old = (await call(editor.session, `/posts/${id}/submit`, {})).body;
      await call(editor.session, `/drafts/${id}`, { text: "Unseen" });
      const current = (await call(editor.session, `/posts/${id}/submit`, {})).body;
      expect(current.approval.at).toBe(old.approval.at);
      expect(current.approval.submissionId).not.toBe(old.approval.submissionId);
      expect((await approve(adminToken, old)).status).toBe(409);
      expect((await call(adminToken, `/posts/${id}/review`, { decision: "approve", submittedAt: current.approval.at })).status).toBe(400);
      expect((await approve(adminToken, current)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ platforms: [] }, { text: "x".repeat(3001) }])("allows an edit requiring review to become an incomplete draft (%j)", async (changes) => {
    const editor = await join("Edie", "editor");
    const { id } = (await call(editor.session, "/drafts", { text: "Approved", platforms: ["linkedin"] })).body;
    await approve(adminToken, (await call(editor.session, `/posts/${id}/submit`, {})).body);
    await call(editor.session, "/schedule", { id, platforms: ["linkedin"], scheduledFor: tomorrow() });
    const edited = await call(editor.session, `/drafts/${id}`, changes);
    expect(edited).toMatchObject({ status: 200, body: { status: "draft", ...changes } });
    expect(edited.body.approval).toBeUndefined();
  });

  it("distinguishes audit actors after a removed member's name is reused", async () => {
    const original = await join("Edie", "editor");
    const { id } = (await call(original.session, "/drafts", { text: "Mine", platforms: ["linkedin"] })).body;
    await call(adminToken, `/members/${original.id}/remove`, {});
    const replacement = await join("Edie", "editor");
    await call(replacement.session, `/drafts/${id}`, { text: "Changed" });
    const events = (await call(adminToken, `/posts/${id}/events`)).body;
    expect(events).toMatchObject([
      { actor: "Edie", actorId: original.id, action: "created" },
      { actor: "Edie", actorId: replacement.id, action: "edited" },
    ]);
    expect(events[0].actorId).not.toBe(events[1].actorId);
  });

  it("lets a post queued before approvals were on be reviewed and rescheduled", async () => {
    const queue = async (text: string) => (await call(adminToken, "/schedule", { text, platforms: ["linkedin"], scheduledFor: tomorrow() })).body;
    const [approved, rejected, retimed] = [await queue("Approve me"), await queue("Reject me"), await queue("Retime me")];
    const editor = await join("Edie", "editor");
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const reschedule = () => call(editor.session, "/schedule", { id: approved.id, platforms: ["linkedin"], scheduledFor: later });
    expect((await reschedule()).status).toBe(403);

    const submitted = await call(editor.session, `/posts/${approved.id}/submit`, {});
    expect(submitted).toMatchObject({ status: 200, body: { status: "scheduled", scheduledFor: approved.scheduledFor, approval: { status: "pending" } } });
    expect((await reschedule()).status).toBe(403);
    expect((await approve(adminToken, submitted.body)).body).toMatchObject({ status: "scheduled", approval: { status: "approved" } });
    expect(await reschedule()).toMatchObject({ status: 201, body: { id: approved.id, scheduledFor: later } });

    const unwanted = (await call(editor.session, `/posts/${rejected.id}/submit`, {})).body;
    expect((await approve(adminToken, unwanted, "reject")).body).toMatchObject({ status: "draft", scheduledFor: rejected.scheduledFor, approval: { status: "rejected" } });

    // Moving the time through an edit must not get around the review.
    await call(editor.session, `/posts/${retimed.id}/submit`, {});
    expect((await call(editor.session, `/drafts/${retimed.id}`, { scheduledFor: retimed.scheduledFor })).body.status).toBe("scheduled");
    expect((await call(editor.session, `/drafts/${retimed.id}`, { scheduledFor: later })).body).toMatchObject({ status: "draft", scheduledFor: later, approval: { status: "pending" } });
    expect((await call(adminToken, "/posts")).body).toHaveLength(3);
  });

  it("plans a draft without queueing it or losing its approval", async () => {
    const editor = await join("Edie", "editor");
    const { id } = (await call(editor.session, "/drafts", { text: "Planned", platforms: ["linkedin"] })).body;
    await approve(adminToken, (await call(editor.session, `/posts/${id}/submit`, {})).body);
    const when = tomorrow();
    expect((await call(editor.session, `/drafts/${id}`, { scheduledFor: when })).body).toMatchObject({ status: "draft", scheduledFor: when, approval: { status: "approved" } });
    expect((await call(editor.session, `/posts/${id}/events`)).body.at(-1)).toMatchObject({ action: "edited", detail: `Planned for ${when}` });
    expect((await call(editor.session, `/drafts/${id}`, { scheduledFor: "soon" })).status).toBe(400);
    expect((await call(editor.session, `/drafts/${id}`, { scheduledFor: null })).body).not.toHaveProperty("scheduledFor");
    await call(editor.session, "/schedule", { id, platforms: ["linkedin"], scheduledFor: when });
    expect((await call(editor.session, `/drafts/${id}`, { scheduledFor: null })).status).toBe(400);
  });

  it("publishes approved content", async () => {
    await join("Rae", "reviewer");
    const { id } = (await call(adminToken, "/drafts", { text: "Go", platforms: ["linkedin"] })).body;
    await approve(adminToken, (await call(adminToken, `/posts/${id}/submit`, {})).body);
    expect((await call(adminToken, `/posts/${id}/publish`, {})).body.post.status).toBe("published");
    expect(publish).toHaveBeenCalledOnce();
  });

  it("limits each role to its own actions", async () => {
    const editor = await join("Edie", "editor");
    const reviewer = await join("Rae", "reviewer");
    const post = (await call(editor.session, "/drafts", { text: "Mine", platforms: ["linkedin"] })).body;
    const submitted = (await call(editor.session, `/posts/${post.id}/submit`, {})).body;
    expect((await approve(editor.session, submitted)).status).toBe(403);
    for (const url of ["/drafts", `/drafts/${post.id}`, "/schedule", "/schedule/bulk", "/publish", `/posts/${post.id}/publish`, `/posts/${post.id}/cancel`, `/posts/${post.id}/submit`, "/analytics/snapshots"]) {
      expect((await call(reviewer.session, url, {})).status, url).toBe(403);
    }
    for (const { session } of [editor, reviewer]) {
      expect((await call(session, "/members")).status).toBe(403);
      expect((await call(session, "/members", { name: "Eve", role: "editor" })).status).toBe(403);
      expect((await call(session, "/api/oauth/linkedin/start")).status).toBe(403);
      expect((await call(session, "/accounts/some-account/disconnect", {})).status).toBe(403);
      expect((await call(session, "/posts")).status).toBe(200);
    }
    expect((await call(reviewer.session, "/auth/logout", {})).status).toBe(200);
    expect((await call(reviewer.session, "/posts")).status).toBe(401);
  });

  it("cuts a removed member off at once and never lists access tokens", async () => {
    const editor = await join("Edie", "editor");
    expect((await call(adminToken, "/members", { name: "Edie", role: "reviewer" })).status).toBe(409);
    expect((await call(adminToken, "/members", { name: "admin", role: "reviewer" })).status).toBe(400);
    expect((await call(adminToken, "/members", { name: "Eve", role: "admin" })).status).toBe(400);
    expect((await call(adminToken, "/members")).text).not.toContain(editor.accessToken);
    expect((await call(adminToken, `/members/${editor.id}/remove`, {})).status).toBe(200);
    for (const token of [editor.session, editor.accessToken]) expect((await call(token, "/posts")).status).toBe(401);
    expect((await call(adminToken, `/members/${editor.id}/remove`, {})).status).toBe(404);
  });

  const header = "text,platforms,scheduled_for,media_urls,text_linkedin";

  it("imports a valid CSV file and only checks it on a dry run", async () => {
    const when = tomorrow();
    const csv = `\uFEFF${header}\r\n"Hello, ""world""\nline two",linkedin|facebook,${when},https://cdn.example/a.png,Tailored\r\n\r\nSecond,facebook,2099-01-31T09:00:00+02:00,,\r\n`;
    expect((await call(adminToken, "/schedule/bulk", { csv, dryRun: true })).body).toEqual({ valid: 2, requiresApproval: false });
    expect((await call(adminToken, "/posts")).body).toEqual([]);
    const imported = await call(adminToken, "/schedule/bulk", { csv });
    expect(imported.status).toBe(201);
    expect(imported.body.created).toMatchObject([
      { status: "scheduled", text: 'Hello, "world"\nline two', platforms: ["linkedin", "facebook"], scheduledFor: when, platformOverrides: { linkedin: { text: "Tailored" } }, media: [{ kind: "image" }] },
      { status: "scheduled", scheduledFor: "2099-01-31T07:00:00.000Z" },
    ]);
  });

  it("reports every bad row and imports nothing", async () => {
    const rows = [
      `Fine,linkedin,${tomorrow()},,`,
      `${"x".repeat(3001)},linkedin,${tomorrow()},,`,
      `No media,instagram,${tomorrow()},,`,
      `Two videos,facebook,${tomorrow()},https://cdn.example/a.mp4|https://cdn.example/b.mp4,`,
      "Bad,myspace,2030-01-31T09:00,,",
      `Ghost,snapchat,2030-02-30T09:00:00Z,,`,
      "Past,facebook,2020-01-01T00:00:00Z,,Unused",
      "Too few,facebook",
    ];
    const response = await call(adminToken, "/schedule/bulk", { csv: [header, ...rows].join("\n") });
    expect(response.status).toBe(400);
    expect(response.body.errors.map(({ row, column }: { row: number; column?: string }) => `${row}:${column ?? "row"}`)).toEqual([
      "3:text", "4:media_urls", "5:media_urls", "6:platforms", "6:scheduled_for", "7:platforms", "7:scheduled_for", "8:scheduled_for", "8:text_linkedin", "9:row",
    ]);
    expect((await call(adminToken, "/posts")).body).toEqual([]);
  });

  it.each([["", "empty"], [`${header}\n`, "no posts"], ["text,platforms\nHi,facebook", "Missing column"], [`${header},extra\n`, "Unknown column"], [`${header}\n"open,facebook`, "never closed"], [`${header}\n${"a,facebook,2099-01-01T00:00:00Z,,\n".repeat(201)}`, "at most 200"]])("explains an unusable file (%#)", async (csv, message) => {
    const response = await call(adminToken, "/schedule/bulk", { csv });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body.errors)).toContain(message);
  });

  it("imports into review when approval is required", async () => {
    const editor = await join("Edie", "editor");
    const when = tomorrow();
    const imported = await call(editor.session, "/schedule/bulk", { csv: `${header}\nPlanned,linkedin,${when},,` });
    expect(imported.body.created).toMatchObject([{ status: "draft", scheduledFor: when, approval: { status: "pending", by: "Edie" } }]);
    expect((await approve(adminToken, imported.body.created[0])).body.approval.status).toBe("approved");
  });

  it("stores analytics snapshots and exports them safely", async () => {
    const { id } = (await call(adminToken, "/drafts", { text: "=HYPERLINK(1), \"x\"", platforms: ["linkedin"] })).body;
    await call(adminToken, `/posts/${id}/publish`, {});
    expect((await call(adminToken, "/analytics/snapshots", {})).body).toEqual({ captured: 1, skipped: 0, failed: [] });
    expect((await call(adminToken, "/analytics/snapshots", {})).body).toEqual({ captured: 0, skipped: 1, failed: [] });

    const history = (await call(adminToken, "/analytics/snapshots?platform=linkedin")).body;
    expect(history).toMatchObject([{ postId: id, platform: "linkedin", metrics: { impressions: 0, likes: 0 } }]);
    expect((await call(adminToken, "/analytics/snapshots?platform=facebook")).body).toEqual([]);
    expect((await call(adminToken, "/analytics/snapshots?to=2020-01-01T00:00:00Z")).body).toEqual([]);
    for (const query of ["from=nope", "platform=myspace", "from=2020-01-01&to=2026-01-01", "from=2026-02-01&to=2026-01-01"]) {
      expect((await call(adminToken, `/analytics/snapshots?${query}`)).status).toBe(400);
    }

    const exported = await call(adminToken, "/analytics/export.csv");
    expect(exported.headers).toMatchObject({ "content-type": "text/csv; charset=utf-8", "x-content-type-options": "nosniff" });
    const [head, row] = exported.text.split("\r\n");
    expect(head).toBe("captured_at,platform,post_id,platform_post_id,text,impressions,engagements,likes,comments");
    expect(row).toContain(`"'=HYPERLINK(1), ""x"""`);
    expect(row).toMatch(/,0,0,0,0$/);
  });
});

it("preserves direct publish publishedAt in the response", async () => {
  const accounts = createMemoryAccountRepository();
  const publisher = createPublisher(accounts, { mockMode: true });
  const publishedAt = new Date("2026-12-29T09:22:10.000Z");
  vi.spyOn(publisher, "publish").mockResolvedValue({
    platformPostId: "direct-post",
    publishedAt,
    url: "https://example.com/direct-post",
  });
  const app = await buildApp({
    config: loadConfig({ MOCK_MODE: "true" }),
    accounts,
    posts: createMemoryPostRepository(),
    publisher,
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/publish",
      payload: { text: "Direct", platforms: ["linkedin"] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([{
      platform: "linkedin",
      status: "published",
      platformPostId: "direct-post",
      publishedAt: publishedAt.toISOString(),
      url: "https://example.com/direct-post",
    }]);
  } finally {
    await app.close();
  }
});

it("allows unrelated PostgreSQL edits while one post row is locked", async () => {
  const accounts = createMemoryAccountRepository();
  const posts = await createPrismaPostRepository({ prisma });
  const members = await createPrismaMemberRepository({ prisma });
  const first = await posts.create({ text: "First", platforms: ["linkedin"] });
  const second = await posts.create({ text: "Second", platforms: ["linkedin"] });
  let release = () => {};
  let ready = () => {};
  const held = new Promise<void>((resolve) => { ready = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const lock = prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM posts WHERE id = ${first.id} FOR UPDATE`;
    ready();
    await hold;
  });
  await held;
  let started = () => {};
  const updateStarted = new Promise<void>((resolve) => { started = resolve; });
  const update = posts.update.bind(posts);
  vi.spyOn(posts, "update").mockImplementation(async (...args) => {
    if (args[0] === first.id) started();
    return update(...args);
  });
  const app = await buildApp({ config: loadConfig({ MOCK_MODE: "true", ADMIN_TOKEN: adminToken }), accounts, posts, members, publisher: createPublisher(accounts, { mockMode: true }) });
  const headers = { authorization: ["Bearer", adminToken].join(" ") };
  const blocked = app.inject({ method: "POST", url: `/drafts/${first.id}`, headers, payload: { text: "Waiting" } }).then((response) => response);
  try {
    await updateStarted;
    const independent = await Promise.race([
      app.inject({ method: "POST", url: `/drafts/${second.id}`, headers, payload: { text: "Independent" } }).then((response) => response.statusCode),
      new Promise<number>((resolve) => setTimeout(() => resolve(0), 1_000)),
    ]);
    expect(independent).toBe(200);
  } finally {
    release();
    await lock;
    await blocked;
    await app.close();
  }
});

it("requires approval from a lone admin when REQUIRE_APPROVAL is set", async () => {
  const accounts = createMemoryAccountRepository();
  const app = await buildApp({ config: loadConfig({ MOCK_MODE: "true", REQUIRE_APPROVAL: "true" }), accounts, posts: createMemoryPostRepository(), publisher: createPublisher(accounts, { mockMode: true }) });
  expect((await app.inject({ method: "POST", url: "/publish", payload: { text: "Hi", platforms: ["linkedin"] } })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: "/members", payload: { name: "Edie", role: "editor" } })).statusCode).toBe(400);
  await app.close();
});

it("keeps memory bulk creation and membership activation in one policy order", async () => {
  const accounts = createMemoryAccountRepository();
  const posts = createMemoryPostRepository();
  let release = () => {};
  let ready = () => {};
  const held = new Promise<void>((resolve) => { ready = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const createMany = posts.createMany.bind(posts);
  vi.spyOn(posts, "createMany").mockImplementation(async (...args) => {
    ready();
    await hold;
    return createMany(...args);
  });
  const app = await buildApp({ config: loadConfig({ MOCK_MODE: "true", ADMIN_TOKEN: adminToken }), accounts, posts, publisher: createPublisher(accounts, { mockMode: true }) });
  const headers = { authorization: ["Bearer", adminToken].join(" ") };
  const importing = app.inject({ method: "POST", url: "/schedule/bulk", headers, payload: { csv: "text,platforms,scheduled_for\nBefore,linkedin,2099-01-01T10:00:00Z" } }).then((response) => response);
  await held;
  let added = false;
  const adding = app.inject({ method: "POST", url: "/members", headers, payload: { name: "Rae", role: "reviewer" } })
    .then((response) => { added = true; return response; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(added).toBe(false);
  } finally {
    release();
  }
  try {
    expect((await importing).json()).toMatchObject({ requiresApproval: false, created: [{ status: "scheduled" }] });
    expect((await adding).statusCode).toBe(201);
    const after = await app.inject({ method: "POST", url: "/schedule/bulk", headers, payload: { csv: "text,platforms,scheduled_for\nAfter,linkedin,2099-01-01T10:00:00Z" } });
    expect(after.json()).toMatchObject({ requiresApproval: true, created: [{ status: "draft", approval: { status: "pending" } }] });
  } finally {
    await app.close();
  }
});
