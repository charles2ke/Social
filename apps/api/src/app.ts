import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  ConfigurationError,
  MediaValidationError,
  PlatformApiError,
  TextValidationError,
  UnsupportedOperation,
  adapters,
  normalizeMedia,
  platformIds,
  redactSecrets,
  textProblems,
  validateMedia,
  type MediaAttachment,
  type PlatformId,
  type PlatformOverrides,
  type PostDraft,
} from "@social/core";
import { authorizedToken, type AccountRepository } from "./accounts.js";
import { captureSnapshots, createMemoryAnalyticsRepository, snapshotsCsv, type AnalyticsRepository, type CaptureResult, type SnapshotFilter } from "./analytics.js";
import { createSessions, presentedCredential, secretsMatch } from "./auth.js";
import { parseImport } from "./bulk-import.js";
import type { ApiConfig } from "./config.js";
import { createMemoryMemberRepository, memberRoles, type MemberRepository, type MemberRole } from "./members.js";
import { createOAuthStates } from "./oauth-state.js";
import { hasOverrides, parsePlatformOverrides } from "./overrides.js";
import { ActorRevalidationError, ApprovalRequiredError, isEditable, PostValidationError, type ActionContext, type PostChanges, type PostPublisher, type PostRepository, type PostStatus } from "./posts.js";
import type { Publisher } from "./publisher.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Reachable without the admin token or a session. */
    public?: boolean;
    /**
     * Which team roles may call the route (the admin always may). Unset means
     * any member may read (GET) but only editors may write, so a new route is
     * never open to reviewers by accident.
     */
    roles?: readonly MemberRole[];
  }
  interface FastifyRequest {
    /** Who is calling; undefined on public routes. */
    principal?: Principal;
  }
}

type Principal = { id?: string; role: "admin" | MemberRole; name: string };
const admin: Principal = { role: "admin", name: "Admin" };
const adminOnly = { roles: [] } as const;

export type AppDeps = {
  config: ApiConfig;
  accounts: AccountRepository;
  posts: PostRepository;
  publisher: Publisher;
  /** Default to in-memory storage. */
  members?: MemberRepository;
  analytics?: AnalyticsRepository;
  /** Readiness check for the database; omitted when the API runs on in-memory storage. */
  checkDatabase?: () => Promise<void>;
};

type Body = Record<string, unknown>;

const isPlatform = (value: unknown): value is PlatformId => typeof value === "string" && (platformIds as readonly string[]).includes(value);
const postStatuses = ["draft", "scheduled", "publishing", "published", "failed", "cancelled"] as const;
const isPostStatus = (value: string): value is PostStatus => (postStatuses as readonly string[]).includes(value);
/** Accepts both the in-memory repository's UUIDs and Postgres' cuids. */
const isPostId = (value: string) => /^[0-9a-z-]{8,64}$/i.test(value);
/** Platform post ids (numeric ids, `page_post` ids, LinkedIn URNs, YouTube ids) — never a path. */
const isPlatformPostId = (value: string) => /^[\w:-][\w:.-]{0,199}$/.test(value);
/** Request bodies are untrusted JSON: anything but an object (null, an array, a string) counts as empty. */
const asBody = (value: unknown): Body => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Body) : {});

/**
 * Returns the error message for an invalid `platforms` array, or undefined
 * when it is valid. Drafts may be saved before any platform is picked.
 */
function validatePlatforms(platforms: unknown, options: { allowEmpty?: boolean } = {}): string | undefined {
  if (!Array.isArray(platforms)) return options.allowEmpty ? "platforms must be an array" : "At least one platform is required";
  if (!platforms.length && !options.allowEmpty) return "At least one platform is required";
  const unknown = platforms.filter((platform) => !isPlatform(platform));
  if (unknown.length) return `Unknown platform(s): ${unknown.map(String).join(", ").slice(0, 200)}`;
  const duplicates = platforms.filter((platform, index) => platforms.indexOf(platform) !== index);
  return duplicates.length ? `Duplicate platform(s): ${[...new Set(duplicates)].join(", ")}` : undefined;
}

/** Merge `media`/`mediaUrls` into typed attachments, returning the validation error instead of throwing. */
function resolveMedia(body: Body): MediaAttachment[] | Error {
  try {
    return normalizeMedia(body as Pick<PostDraft, "media" | "mediaUrls">);
  } catch (error) {
    return error instanceof MediaValidationError ? error : new Error("Invalid media");
  }
}

/**
 * Validates the optional content changes carried by an update or publish
 * request. Fields left out keep their stored values, so a text-only change
 * keeps the stored attachments and overrides.
 */
function resolveChanges(body: Body, options: { allowNoPlatforms: boolean }): Omit<PostChanges, "scheduledFor"> | Error {
  const hasMedia = body.media !== undefined || body.mediaUrls !== undefined;
  const media = hasMedia ? resolveMedia(body) : undefined;
  if (media instanceof Error) return media;
  if (body.text !== undefined && typeof body.text !== "string") return new Error("text must be a string");
  const platformError = body.platforms === undefined ? undefined : validatePlatforms(body.platforms, { allowEmpty: options.allowNoPlatforms });
  if (platformError) return new Error(platformError);
  const platformOverrides = body.platformOverrides === undefined ? undefined : parsePlatformOverrides(body.platformOverrides);
  if (platformOverrides instanceof Error) return platformOverrides;
  return {
    ...(typeof body.text === "string" ? { text: body.text } : {}),
    ...(media ? { media } : {}),
    ...(body.platforms !== undefined ? { platforms: body.platforms as PlatformId[] } : {}),
    ...(platformOverrides ? { platformOverrides } : {}),
  };
}

/** Every text limit the post breaks on the platforms it targets (each platform's override, or the main text). */
function textLimitError(platforms: readonly PlatformId[], text: string, overrides: PlatformOverrides = {}): string | undefined {
  const problems = platforms.flatMap((platform) => textProblems(platform, adapters[platform].textConstraints, overrides[platform]?.text ?? text));
  return problems.length ? problems.join("; ") : undefined;
}

const DAY_MS = 86_400_000;

/** Reads the `from`/`to`/`platform`/`postId` query of the analytics history; the last 90 days by default. */
function snapshotFilter(query: Record<string, unknown>, now = Date.now()): SnapshotFilter | Error {
  const date = (value: unknown, fallback: number) => (value === undefined ? new Date(fallback) : new Date(typeof value === "string" ? value : ""));
  const to = date(query.to, now);
  const from = date(query.from, to.getTime() - 90 * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return new Error("from and to must be ISO 8601 date-times");
  if (from > to) return new Error("from must be before to");
  if (to.getTime() - from.getTime() > 366 * DAY_MS) return new Error("The range can be at most 366 days");
  const { platform, postId, includeBaseline } = query;
  if (platform !== undefined && !isPlatform(platform)) return new Error("Unknown platform");
  if (postId !== undefined && (typeof postId !== "string" || !isPostId(postId))) return new Error("Invalid post id");
  if (includeBaseline !== undefined && includeBaseline !== "true" && includeBaseline !== "false") return new Error("includeBaseline must be true or false");
  return { from, to, ...(platform ? { platform } : {}), ...(postId ? { postId } : {}), ...(includeBaseline === "true" ? { includeBaseline: true } : {}) };
}

/** Errors with a message meant for the user, and the status they map to. */
function knownErrorStatus(error: unknown): number | undefined {
  if (error instanceof MediaValidationError || error instanceof TextValidationError || error instanceof ConfigurationError || error instanceof PostValidationError) return 400;
  if (error instanceof ApprovalRequiredError) return 403;
  if (error instanceof ActorRevalidationError) return error.status;
  if (error instanceof UnsupportedOperation) return 501;
  if (error instanceof PlatformApiError) return 502;
  return undefined;
}

function logError(request: FastifyRequest, error: unknown) {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  // The route pattern, never the URL: query strings (OAuth codes) stay out of logs.
  console.error(JSON.stringify({ level: "error", msg: "request failed", requestId: request.id, method: request.method, route: request.routeOptions.url, error: redactSecrets(message) }));
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, accounts, posts, publisher, members = createMemoryMemberRepository(), analytics = createMemoryAnalyticsRepository() } = deps;
  const { adminToken } = config;
  const sessions = adminToken ? createSessions(adminToken, config.sessionTtlMs) : undefined;
  const states = createOAuthStates(config.oauthStateSecret);
  const postPublisher: PostPublisher = {
    publish: publisher.publish,
    accountIdFor: async (platform) => (await publisher.accountFor(platform))?.id,
  };
  // A hop count trusts that many proxies in front of the API (the typings omit the numeric form, so it is spelled out).
  const hops = config.trustProxy;
  const trustProxy = typeof hops === "number" ? (_address: string, hop: number) => hop < hops : hops;
  const app = Fastify({ logger: false, bodyLimit: config.bodyLimit, trustProxy });

  /**
   * Who the credential belongs to: the admin token, a member's access token, or
   * a session minted from either. Members are looked up on every request, so
   * removing one takes effect at once.
   */
  const authenticate = async (request: FastifyRequest): Promise<Principal | undefined> => {
    if (!adminToken || !sessions) return admin;
    const credential = presentedCredential(request.headers.authorization);
    if (!credential || credential.length > 1024) return undefined;
    if (secretsMatch(credential, adminToken)) return admin;
    const holder = sessions.holder(credential);
    if (!holder) return members.findByToken(credential);
    return holder.role === "member" ? members.get(holder.memberId) : admin;
  };
  /** A team always works with approvals, its last member included; a lone admin only when REQUIRE_APPROVAL is set. */
  const approvalRequired = async (request: FastifyRequest) =>
    config.requireApproval || (request.principal ?? admin).role !== "admin" || (await members.list()).length > 0;
  const contextOf = async (request: FastifyRequest): Promise<ActionContext> => {
    const principal = request.principal ?? admin;
    if (principal.role !== "admin") {
      if (!principal.id) throw new ActorRevalidationError(401, "Unauthorized");
      const member = await members.get(principal.id);
      if (!member) throw new ActorRevalidationError(401, "Unauthorized");
      if (member.role !== principal.role) {
        throw new ActorRevalidationError(403, `Your role (${principal.role}) does not allow this`);
      }
      return {
        actor: member.name,
        actorId: member.id,
        role: member.role,
        requireApproval: await approvalRequired(request),
      };
    }
    return {
      actor: principal.name,
      actorId: principal.id ?? "admin",
      role: "admin",
      requireApproval: await approvalRequired(request),
    };
  };
  // Memory repositories have no database transaction. Serialize their policy
  // read and bulk creation with membership writes in this API instance too.
  let membershipPolicy = Promise.resolve();
  const withMembershipPolicy = async <T>(work: () => Promise<T>): Promise<T> => {
    if (posts.policyLock && posts.policyLock === members.policyLock) return work();
    const previous = membershipPolicy;
    let release = () => {};
    membershipPolicy = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  };

  /**
   * Where the browser may be sent after connecting an account: a dashboard
   * page on an allowed origin, so the API is never an open redirect.
   */
  const returnOrigins = new Set(config.allowedOrigins);
  if (config.dashboardUrl) returnOrigins.add(new URL(config.dashboardUrl).origin);
  const isAllowedReturnTo = (value: string) => {
    if (value.length > 2048) return false;
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && returnOrigins.has(url.origin);
    } catch {
      return false;
    }
  };

  await app.register(rateLimit, { max: config.rateLimit, timeWindow: "1 minute" });

  /**
   * The dashboard is served from a different origin than the API (3000 vs
   * 3001), so browsers need an explicit allow-list (`WEB_ORIGIN`). Credentials
   * travel in the Authorization header, never cookies, and an unlisted origin
   * simply gets no CORS headers.
   */
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (config.allowedOrigins.size) reply.header("Vary", "Origin");
    const origin = request.headers.origin;
    if (!origin || !config.allowedOrigins.has(origin)) return;
    reply.header("Access-Control-Allow-Origin", origin);
    if (request.method !== "OPTIONS") return;
    // Preflights carry no Authorization header, so they are answered before the auth check below.
    reply.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    reply.header("Access-Control-Max-Age", "600");
    return reply.code(204).send();
  });

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions.config;
    if (route?.public) return;
    const principal = await authenticate(request);
    if (!principal) return reply.code(401).send({ error: "Unauthorized" });
    request.principal = principal;
    if (principal.role === "admin") return;
    const roles = route?.roles ?? (request.method === "GET" || request.method === "HEAD" ? memberRoles : (["editor"] as const));
    if (!(roles as readonly MemberRole[]).includes(principal.role)) return reply.code(403).send({ error: `Your role (${principal.role}) does not allow this` });
  });

  /** A body can arrive long after its headers were authenticated, so a member removed in the meantime is refused here. */
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.principal || request.principal.role === "admin") return;
    const principal = await authenticate(request);
    if (!principal) return reply.code(401).send({ error: "Unauthorized" });
    request.principal = principal;
    const route = request.routeOptions.config;
    const roles = route?.roles ?? (request.method === "GET" || request.method === "HEAD" ? memberRoles : (["editor"] as const));
    if (!(roles as readonly MemberRole[]).includes(principal.role as MemberRole)) {
      return reply.code(403).send({ error: `Your role (${principal.role}) does not allow this` });
    }
  });

  // Every route replies with JSON (or a CSV download) only: nosniff and the CSP keep a browser from rendering echoed draft text as HTML.
  app.addHook("onSend", async (request, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    if (request.protocol === "https") reply.header("Strict-Transport-Security", "max-age=31536000");
    const isCsv = String(reply.getHeader("content-type") ?? "").startsWith("text/csv");
    if (!reply.hasHeader("location") && !isCsv) reply.type("application/json");
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const known = knownErrorStatus(error);
    if (known) {
      if (known >= 500) logError(request, error);
      return reply.code(known).send({ error: redactSecrets(error.message) });
    }
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (status < 500) return reply.code(status).send({ error: redactSecrets(error.message || "Request failed") });
    // Unexpected errors can carry internals (SQL, hostnames); the details go to the log, keyed by request id.
    logError(request, error);
    return reply.code(500).send({ error: "Internal server error", requestId: request.id });
  });

  app.get("/health", { config: { public: true } }, async () => ({ ok: true }));
  /** Readiness: unlike /health this fails when a dependency the API needs is down. */
  app.get("/ready", { config: { public: true } }, async (_request, reply) => {
    if (!deps.checkDatabase) return { ok: true, database: "memory" };
    try {
      await deps.checkDatabase();
      return { ok: true, database: "up" };
    } catch {
      return reply.code(503).send({ ok: false, database: "down" });
    }
  });

  /** Whether the dashboard must sign in, and whether the presented credential is valid. */
  app.get("/auth/session", { config: { public: true } }, async (request) => {
    const credential = presentedCredential(request.headers.authorization);
    const principal = await authenticate(request);
    const expiresAt = credential && principal ? sessions?.verify(credential) : undefined;
    return {
      required: Boolean(adminToken),
      authenticated: Boolean(principal),
      ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
    };
  });
  /** The caller's role, and whether posts need approval: what the dashboard offers depends on both. */
  app.get("/me", async (request) => ({
    name: request.principal?.name ?? admin.name,
    role: request.principal?.role ?? admin.role,
    approvalRequired: await approvalRequired(request),
  }));
  /** Exchanges the admin token (or a team member's access token) for a short-lived session token; tightly rate limited against guessing. */
  app.post(
    "/auth/session",
    { config: { public: true, rateLimit: { max: config.sessionRateLimit, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!adminToken || !sessions) return reply.code(400).send({ error: "Sign-in is not required: ADMIN_TOKEN is not set" });
      const { token } = asBody(request.body);
      if (typeof token !== "string" || !token || token.length > 1024) return reply.code(401).send({ error: "Invalid admin token" });
      const member = secretsMatch(token, adminToken) ? undefined : await members.findByToken(token);
      if (!member && !secretsMatch(token, adminToken)) return reply.code(401).send({ error: "Invalid admin token" });
      const session = sessions.issue(Date.now(), member?.id);
      return reply.code(201).send({ token: session.token, expiresAt: session.expiresAt.toISOString() });
    },
  );
  app.post("/auth/logout", { config: { roles: memberRoles } }, async (request) => {
    const credential = presentedCredential(request.headers.authorization);
    if (credential) sessions?.revoke(credential);
    return { ok: true };
  });

  app.get("/members", { config: adminOnly }, async () => members.list());
  /** Adds a team member. Their access token is in this response only. */
  app.post("/members", { config: adminOnly }, async (request, reply) => {
    if (!adminToken) return reply.code(400).send({ error: "Set ADMIN_TOKEN before adding team members — without it the API is open to everyone" });
    const { name: rawName, role } = asBody(request.body);
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name || name.length > 80) return reply.code(400).send({ error: "name is required (at most 80 characters)" });
    // These names would make a member's entries in the audit trail look like someone else's.
    if (/^(admin|system)$/i.test(name)) return reply.code(400).send({ error: `"${name}" is reserved` });
    if (!memberRoles.includes(role as MemberRole)) return reply.code(400).send({ error: `role must be one of: ${memberRoles.join(", ")}` });
    const added = await withMembershipPolicy(() => members.add({ name, role: role as MemberRole }));
    return added ? reply.code(201).send(added) : reply.code(409).send({ error: `A team member named "${name}" already exists` });
  });
  app.post<{ Params: { id: string } }>("/members/:id/remove", { config: adminOnly }, async (request, reply) => {
    const removed = isPostId(request.params.id) ? await withMembershipPolicy(() => members.remove(request.params.id)) : undefined;
    return removed ? { removed } : reply.code(404).send({ error: "Team member not found" });
  });

  app.get("/platforms", async () =>
    Object.values(adapters).map(({ id, capabilities, mediaConstraints, textConstraints }) => ({ id, capabilities, mediaConstraints, ...(textConstraints ? { textConstraints } : {}) })),
  );
  app.get("/accounts", async () => accounts.list());
  /** Deletes the account's stored tokens. Revoking the app's access on the platform itself is done in its settings. */
  app.post<{ Params: { id: string } }>("/accounts/:id/disconnect", { config: adminOnly }, async (request, reply) => {
    const { id } = request.params;
    if (!id || id.length > 256) return reply.code(400).send({ error: "Invalid account id" });
    const account = await accounts.disconnect(id);
    return account ? { disconnected: account } : reply.code(404).send({ error: "Account not found" });
  });

  app.get("/drafts", async () => posts.list("draft"));
  app.post("/drafts", async (request, reply) => {
    return withMembershipPolicy(async () => {
      const body = asBody(request.body);
      if (typeof body.text !== "string") return reply.code(400).send({ error: "text is required" });
      const changes = resolveChanges(body, { allowNoPlatforms: true });
      if (changes instanceof Error) return reply.code(400).send({ error: changes.message });
      return reply.code(201).send(await posts.create({ ...changes, text: body.text, media: changes.media ?? [] }, await contextOf(request)));
    });
  });
  /**
   * Updates a draft, scheduled or failed post in place; it keeps its status
   * (409 once the post is publishing or done). `scheduledFor` moves a scheduled
   * post, but on a draft it is only the planned time (null clears it): the draft is not queued.
   */
  app.post<{ Params: { id: string } }>("/drafts/:id", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid draft id" });
    const body = asBody(request.body);
    const changes: PostChanges | Error = resolveChanges(body, { allowNoPlatforms: true });
    if (changes instanceof Error) return reply.code(400).send({ error: changes.message });
    if (body.scheduledFor === null) changes.scheduledFor = null;
    else if (body.scheduledFor !== undefined) {
      changes.scheduledFor = new Date(typeof body.scheduledFor === "string" ? body.scheduledFor : "");
      if (Number.isNaN(changes.scheduledFor.getTime())) return reply.code(400).send({ error: "scheduledFor must be an ISO 8601 date-time" });
    }
    return withMembershipPolicy(async () => {
      const draft = await posts.update(request.params.id, changes, await contextOf(request));
      if (!draft) return reply.code(404).send({ error: "Draft not found" });
      if (!isEditable(draft.status)) return reply.code(409).send({ error: `Post is already ${draft.status}`, post: draft });
      return draft;
    });
  });

  /** Queues a post for the scheduler worker to publish at `scheduledFor`. */
  app.post("/schedule", async (request, reply) => {
    const body = asBody(request.body);
    const { platforms, scheduledFor, id } = body;
    if (id === undefined || platforms !== undefined) {
      const platformError = validatePlatforms(platforms);
      if (platformError) return reply.code(400).send({ error: platformError });
    }
    const when = new Date(typeof scheduledFor === "string" ? scheduledFor : "");
    if (Number.isNaN(when.getTime())) return reply.code(400).send({ error: "scheduledFor must be an ISO 8601 date-time" });
    // Fields left out of the body keep their stored values for a saved post.
    const changes = resolveChanges(body, { allowNoPlatforms: false });
    if (changes instanceof Error) return reply.code(400).send({ error: changes.message });

    if (id !== undefined) {
      if (typeof id !== "string" || !isPostId(id)) return reply.code(400).send({ error: "Invalid post id" });
      // The content changes and the status transition are applied together, and
      // only from a status that may be queued — a published, cancelled or
      // already claimed post is reported as a conflict instead.
      const scheduled = await withMembershipPolicy(async () => posts.schedule(id, when, changes, await contextOf(request)));
      if (!scheduled) return reply.code(404).send({ error: "Post not found" });
      if (scheduled.status !== "scheduled") return reply.code(409).send({ error: `Post is already ${scheduled.status}`, post: scheduled });
      return reply.code(201).send(scheduled);
    }
    if (typeof body.text !== "string") return reply.code(400).send({ error: "text is required" });
    const targets = platforms as PlatformId[];
    const text = body.text;
    const textError = textLimitError(targets, text, changes.platformOverrides);
    if (textError) return reply.code(400).send({ error: textError });
    return reply.code(201).send(await withMembershipPolicy(async () => posts.create({ ...changes, text, media: changes.media ?? [], platforms: targets, scheduledFor: when }, await contextOf(request))));
  });
  /**
   * Schedules a CSV file of posts, all or nothing: any invalid row fails the
   * request with every problem listed, and nothing is created. `dryRun` only
   * checks the file. When approval is required the posts become drafts
   * awaiting approval, keeping their planned times.
   */
  app.post("/schedule/bulk", async (request, reply) => {
    const { csv, dryRun } = asBody(request.body);
    if (typeof csv !== "string") return reply.code(400).send({ error: "csv is required" });
    if (dryRun !== undefined && typeof dryRun !== "boolean") return reply.code(400).send({ error: "dryRun must be true or false" });
    const { posts: rows, errors } = parseImport(csv);
    if (errors.length) return reply.code(400).send({ error: `Nothing was imported: ${errors.length} problem(s) in the file`, errors });
    return withMembershipPolicy(async () => {
      const context = await contextOf(request);
      if (dryRun) return { valid: rows.length, requiresApproval: context.requireApproval };
      const created = await posts.createMany(rows, context);
      const requiresApproval = context.requireApproval || created.some((post) => post.approval?.status === "pending");
      return reply.code(201).send({ created, requiresApproval });
    });
  });

  app.get<{ Querystring: { status?: string } }>("/posts", async (request, reply) => {
    const { status } = request.query;
    if (status && !isPostStatus(status)) return reply.code(400).send({ error: `Unknown status: ${status.slice(0, 50)}` });
    return posts.list(status as PostStatus | undefined);
  });
  app.get<{ Params: { id: string } }>("/posts/:id", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    const post = await posts.get(request.params.id);
    return post ?? reply.code(404).send({ error: "Post not found" });
  });
  /**
   * Publishes a stored draft, scheduled or failed post right away, applying any
   * `{ text, media, platforms, platformOverrides }` in the body first.
   * Platforms that already succeeded are skipped, which makes this the retry
   * for a partially failed post. Responds with the settled post and this
   * attempt's per-platform results.
   */
  app.post<{ Params: { id: string } }>("/posts/:id/publish", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    const changes = resolveChanges(asBody(request.body), { allowNoPlatforms: false });
    if (changes instanceof Error) return reply.code(400).send({ error: changes.message });
    const { operation } = await withMembershipPolicy(async () => ({
      operation: posts.publishNow(request.params.id, postPublisher, changes, await contextOf(request)),
    }));
    const published = await operation;
    if (!published) return reply.code(404).send({ error: "Post not found" });
    if (!published.claimed) return reply.code(409).send({ error: `Post is already ${published.post.status}`, post: published.post });
    return { post: published.post, results: published.results };
  });
  /** Cancelling is a no-op once the worker has claimed the post — its platform calls are already in flight. */
  app.post<{ Params: { id: string } }>("/posts/:id/cancel", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    const post = await withMembershipPolicy(async () => posts.cancel(request.params.id, await contextOf(request)));
    if (!post) return reply.code(404).send({ error: "Post not found" });
    if (post.status !== "cancelled") return reply.code(409).send({ error: `Post is already ${post.status}`, post });
    return post;
  });

  /** Submits a draft or failed post's content for approval. */
  app.post<{ Params: { id: string } }>("/posts/:id/submit", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    const result = await withMembershipPolicy(async () => posts.submit(request.params.id, await contextOf(request)));
    if (!result) return reply.code(404).send({ error: "Post not found" });
    if (!result.ok) {
      const { approval, status } = result.post;
      return reply.code(409).send({ error: approval ? `This content is already ${approval.status}` : `Post is already ${status}`, post: result.post });
    }
    return result.post;
  });
  /** Both the immutable submission identity and its displayed timestamp must match the pending review. */
  app.post<{ Params: { id: string } }>("/posts/:id/review", { config: { roles: ["reviewer"] } }, async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    const { decision, submissionId, submittedAt, note } = asBody(request.body);
    if (decision !== "approve" && decision !== "reject") return reply.code(400).send({ error: 'decision must be "approve" or "reject"' });
    if (typeof submissionId !== "string" || !submissionId || submissionId.length > 128) return reply.code(400).send({ error: "submissionId must identify the submission you reviewed" });
    const submitted = new Date(typeof submittedAt === "string" ? submittedAt : "");
    if (Number.isNaN(submitted.getTime())) return reply.code(400).send({ error: "submittedAt must be the approval.at of the submission you reviewed" });
    if (note !== undefined && (typeof note !== "string" || note.length > 1000)) return reply.code(400).send({ error: "note must be a string of at most 1000 characters" });
    const trimmed = note?.trim();
    const result = await withMembershipPolicy(async () => posts.review(request.params.id, { approve: decision === "approve", submissionId, submittedAt: submitted, ...(trimmed ? { note: trimmed } : {}) }, await contextOf(request)));
    if (!result) return reply.code(404).send({ error: "Post not found" });
    if (!result.ok) return reply.code(409).send({ error: "This submission is no longer awaiting approval — reload to see the current content", post: result.post });
    return result.post;
  });
  app.get<{ Params: { id: string } }>("/posts/:id/events", async (request, reply) => {
    if (!isPostId(request.params.id)) return reply.code(400).send({ error: "Invalid post id" });
    return (await posts.events(request.params.id)) ?? reply.code(404).send({ error: "Post not found" });
  });

  /**
   * Starts connecting an account. Browsers can't add the Authorization header
   * to a navigation, so the dashboard asks for JSON (`{ url }`) and navigates
   * itself; other clients get the redirect. `returnTo` is the dashboard page
   * the callback sends the browser back to.
   */
  app.get<{ Params: { platform: string }; Querystring: { returnTo?: string } }>("/api/oauth/:platform/start", { config: adminOnly }, async (request, reply) => {
    const { platform } = request.params;
    const { returnTo } = request.query;
    if (!isPlatform(platform)) return reply.code(404).send({ error: "Unknown platform" });
    if (returnTo !== undefined && !isAllowedReturnTo(returnTo)) {
      return reply.code(400).send({ error: "returnTo must be a dashboard URL on an origin listed in WEB_ORIGIN" });
    }
    const url = adapters[platform].getAuthUrl(states.create(platform, returnTo));
    return request.headers.accept?.includes("application/json") ? { url } : reply.redirect(url, 302);
  });

  app.get<{ Params: { platform: string }; Querystring: { code?: string; state?: string; error?: string } }>(
    "/api/oauth/:platform/callback",
    // The only unauthenticated write path: authenticated by its signed, single-use `state`, and rate limited tightly.
    { config: { public: true, rateLimit: { max: config.callbackRateLimit, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const { platform } = request.params;
      const { code, state, error } = request.query;
      if (!isPlatform(platform)) return reply.code(404).send({ error: "Unknown platform" });
      const verified = typeof state === "string" ? states.consume(state, platform) : undefined;
      if (!verified) return reply.code(400).send({ error: "Invalid or expired OAuth state" });

      /** Back to the dashboard page that started the flow (or BASE_URL's setup page), with the outcome in the query. */
      const finish = (outcome: Record<string, string>, status: number, body: unknown) => {
        const page = verified.returnTo ?? (config.dashboardUrl ? `${config.dashboardUrl.replace(/\/$/, "")}/setup` : undefined);
        if (!page) return reply.code(status).send(body);
        const url = new URL(page);
        for (const [key, value] of Object.entries(outcome)) url.searchParams.set(key, value);
        return reply.redirect(url.toString(), 302);
      };
      if (error || typeof code !== "string" || !code) {
        const message = error ? `${platform} denied the authorization request` : "The platform returned no authorization code";
        return finish({ platform, oauth_error: message }, 400, { error: message });
      }
      try {
        const adapter = adapters[platform];
        const token = await adapter.exchangeCode(code);
        const profile = await adapter.getProfile(token);
        const account = await accounts.connect(platform, profile, {
          ...token,
          accessToken: profile.accessToken ?? token.accessToken,
          externalId: token.externalId ?? profile.id,
        });
        return finish({ connected: platform }, 200, account);
      } catch (caught) {
        const known = knownErrorStatus(caught);
        const status = known ?? 500;
        if (status >= 500) logError(request, caught);
        // Platform and configuration errors explain themselves; anything else (a database error, say) stays in the log.
        const message =
          known !== undefined && caught instanceof Error
            ? redactSecrets(caught.message).slice(0, 300)
            : `Connecting the account failed; the API log has the details (request ${request.id})`;
        return finish({ platform, oauth_error: message }, status, { error: message });
      }
    },
  );

  /** Publishes without saving a post; returns a per-platform `status`. */
  app.post("/publish", async (request, reply) => {
    const body = asBody(request.body);
    const platformError = validatePlatforms(body.platforms);
    if (platformError) return reply.code(400).send({ error: platformError });
    const platforms = body.platforms as PlatformId[];
    if (typeof body.text !== "string") return reply.code(400).send({ error: "text is required" });
    const text = body.text;
    const changes = resolveChanges(body, { allowNoPlatforms: false });
    if (changes instanceof Error) return reply.code(400).send({ error: changes.message });
    const textError = textLimitError(platforms, text, changes.platformOverrides);
    if (textError) return reply.code(400).send({ error: textError });
    const { operation } = await withMembershipPolicy(async () => {
      // Nothing is stored here, so there is no content anyone could have approved.
      if (await approvalRequired(request)) throw new ApprovalRequiredError();
      const draft: PostDraft = {
        text,
        media: changes.media ?? [],
        ...(hasOverrides(changes.platformOverrides) ? { perPlatformOverrides: changes.platformOverrides } : {}),
      };
      return {
        operation: posts.publishDirect({ ...draft, platforms }, { publish: publisher.publish }, await contextOf(request)),
      };
    });
    return operation;
  });

  /** Media compatibility for a draft, per platform — lets clients warn before publishing. */
  app.post("/media/validate", async (request, reply) => {
    const media = resolveMedia(asBody(request.body));
    if (media instanceof Error) return reply.code(400).send({ error: media.message });
    return Object.values(adapters).map((adapter) => {
      try {
        validateMedia(adapter.id, adapter.capabilities, adapter.mediaConstraints, media);
        return { platform: adapter.id, compatible: true };
      } catch (error) {
        return { platform: adapter.id, compatible: false, reason: error instanceof Error ? error.message : "Incompatible media" };
      }
    });
  });

  const credentialOperations = new Set<Promise<unknown>>();
  const trackCredentialOperation = <T>(operation: Promise<T>): Promise<T> => {
    credentialOperations.add(operation);
    void operation.then(
      () => credentialOperations.delete(operation),
      () => credentialOperations.delete(operation),
    );
    return operation;
  };
  let capture: { minAgeMs: number; promise: Promise<CaptureResult> } | undefined;
  let captureController: AbortController | undefined;
  let analyticsClosing = false;
  /** Share a capture only when its age policy is at least as permissive as requested. */
  const captureOnce = (minAgeMs: number): Promise<CaptureResult> => {
    if (analyticsClosing) return Promise.resolve({ captured: 0, skipped: 0, failed: [] });
    if (capture) {
      if (capture.minAgeMs <= minAgeMs) return capture.promise;
      return capture.promise.then(() => captureOnce(minAgeMs), () => captureOnce(minAgeMs));
    }
    const controller = new AbortController();
    const active = { minAgeMs, promise: captureSnapshots({
      posts,
      analytics,
      minAgeMs,
      signal: controller.signal,
      fetchMetrics: async (platform, platformPostId, accountId, signal) => {
        if (signal?.aborted) return undefined;
        const credentials = (async () => {
          const account = accountId ? await trackCredentialOperation(accounts.get(accountId)) : undefined;
          if (accountId && (!account || account.platform !== platform)) return undefined;
          if (!account && !config.mockMode) return undefined;
          return account
            ? authorizedToken(
                accounts,
                account,
                (stored, refreshSignal) => adapters[platform].refreshToken(stored, { signal: refreshSignal }),
                { signal, trackOperation: trackCredentialOperation },
              )
            : { accessToken: "mock", externalId: `mock-${platform}` };
        })();
        const token = await credentials;
        if (!token || signal?.aborted) return undefined;
        return adapters[platform].getAnalytics(token, { platformPostId }, { signal });
      },
    }).finally(() => {
      if (capture === active) {
        capture = undefined;
        captureController = undefined;
      }
    }) };
    capture = active;
    captureController = controller;
    return active.promise;
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  if (config.analyticsIntervalMs) {
    // Checked more often than captured, so a restart never postpones a snapshot by a whole interval.
    timer = setInterval(() => {
      captureOnce(config.analyticsIntervalMs).then(
        ({ failed }) => {
          if (failed.length) console.warn(JSON.stringify({ level: "warn", msg: "analytics capture incomplete", failed }));
        },
        (error: unknown) => console.error(JSON.stringify({ level: "error", msg: "analytics capture failed", error: redactSecrets(error instanceof Error ? error.message : String(error)) })),
      );
    }, Math.min(config.analyticsIntervalMs, 3_600_000));
    timer.unref();
  }
  const beginAnalyticsShutdown = () => {
    analyticsClosing = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    captureController?.abort(new Error("API shutting down"));
  };
  app.addHook("preClose", async () => beginAnalyticsShutdown());
  app.addHook("onClose", async () => {
    beginAnalyticsShutdown();
    await capture?.promise.catch(() => undefined);
    while (credentialOperations.size) {
      await Promise.allSettled([...credentialOperations]);
    }
  });
  const history = async (filter: SnapshotFilter) => {
    const snapshots = await analytics.list(filter);
    const stored = await posts.texts([...new Set(snapshots.map(({ postId }) => postId))]);
    const texts = new Map(stored.map((post) => [post.id, post.text]));
    return snapshots.map((snapshot) => ({ ...snapshot, text: (texts.get(snapshot.postId) ?? "").slice(0, 200) }));
  };
  /** Stores a snapshot of every recently published post now, unless it has one from the last minute. */
  app.post("/analytics/snapshots", async () => captureOnce(60_000));
  app.get<{ Querystring: Record<string, unknown> }>("/analytics/snapshots", async (request, reply) => {
    const filter = snapshotFilter(request.query);
    return filter instanceof Error ? reply.code(400).send({ error: filter.message }) : history(filter);
  });
  app.get<{ Querystring: Record<string, unknown> }>("/analytics/export.csv", async (request, reply) => {
    const filter = snapshotFilter(request.query);
    if (filter instanceof Error) return reply.code(400).send({ error: filter.message });
    return reply.header("Content-Disposition", 'attachment; filename="analytics.csv"').type("text/csv; charset=utf-8").send(snapshotsCsv(await history(filter)));
  });
  app.get<{ Params: { platform: string; postId: string } }>("/analytics/:platform/:postId", async (request, reply) => {
    const { platform, postId } = request.params;
    if (!isPlatform(platform)) return reply.code(404).send({ error: "Unknown platform" });
    if (!isPlatformPostId(postId)) return reply.code(400).send({ error: "Invalid post id" });
    return adapters[platform].getAnalytics(await publisher.tokenFor(platform), { platformPostId: postId });
  });

  return app;
}
