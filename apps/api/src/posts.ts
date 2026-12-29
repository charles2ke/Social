import { randomUUID } from "node:crypto";
import { adapters, redactSecrets, textProblems, type MediaAttachment, type PlatformId, type PlatformOverrides, type PostDraft } from "@social/core";
import type { Prisma } from "@social/db";
import { hasOverrides, storedOverrides } from "./overrides.js";
import type { PlatformOutcome, PublishFn } from "./publishing.js";
import { stringEnv } from "./env.js";

export type PostStatus = "draft" | "scheduled" | "publishing" | "published" | "failed" | "cancelled";

export type ApprovalStatus = "pending" | "approved" | "rejected";
export type Approval = {
  status: ApprovalStatus;
  submissionId: string;
  /** Who submitted the content (pending) or decided on it. */
  by: string;
  /** When the submission or decision was made; identity is `submissionId`. */
  at: string;
  note?: string;
};

export type PostEventAction = "created" | "edited" | "submitted" | "approved" | "rejected" | "scheduled" | "publish_requested" | "cancelled";
/** One entry of a post's audit trail. */
export type PostEvent = { actor: string; actorId?: string; action: PostEventAction; detail?: string; createdAt: string };

/** Who is making a change, and whether content must be approved before it is queued or published. */
export type ActionContext = {
  actor: string;
  actorId?: string;
  role?: "admin" | "editor" | "reviewer";
  requireApproval: boolean;
};

export type AnalyticsAttempt = {
  postId: string;
  platform: PlatformId;
  externalPostId: string;
  accountId?: string;
  completedAt: string;
};

export type StoredPost = {
  id: string;
  text: string;
  media: MediaAttachment[];
  platforms: PlatformId[];
  /** Text that replaces `text` on individual platforms; absent when there is none. */
  platformOverrides?: PlatformOverrides;
  status: PostStatus;
  scheduledFor?: string;
  nextAttemptAt?: string;
  createdAt: string;
  lastError?: string;
  /** Absent until the current content is submitted for approval; any content change clears it. */
  approval?: Approval;
  attempts?: { platform: PlatformId; status: string; externalPostId?: string; error?: string; completedAt?: string; accountId?: string }[];
};

export type PostInput = {
  text: string;
  media?: MediaAttachment[];
  platforms?: PlatformId[];
  /** Replaces all of a post's overrides when given; `{}` removes them. */
  platformOverrides?: PlatformOverrides;
  scheduledFor?: Date;
};

/** `scheduledFor: null` clears a draft's planned time. */
export type PostChanges = Partial<Omit<PostInput, "scheduledFor">> & { scheduledFor?: Date | null };

/** How a repository reaches the platforms when a stored post is published immediately. */
export type PostPublisher = {
  publish: PublishFn;
  /** Resolves the connected account id recorded on each attempt. */
  accountIdFor?: (platform: PlatformId) => Promise<string | undefined>;
};

export type PublishNowResult =
  | { claimed: true; post: StoredPost; results: PlatformOutcome[] }
  /** The post's status did not allow publishing; it is returned unchanged. */
  | { claimed: false; post: StoredPost };

export type DirectPublishOutcome =
  | { platform: PlatformId; status: "published"; platformPostId: string; publishedAt: Date; url?: string }
  | { platform: PlatformId; status: "failed"; error: string };

export type ReviewResult =
  | { ok: true; post: StoredPost }
  /** The post was not in a state that allows the decision; it is returned unchanged. */
  | { ok: false; post: StoredPost };

/**
 * Every method that changes a post takes an optional context: the audit trail
 * names its actor, and with `requireApproval` a post whose content is not
 * approved is refused (`ApprovalRequiredError`) instead of queued or published.
 */
export interface PostRepository {
  /** Shared identity for repositories synchronized by the same database. */
  readonly policyLock?: object;
  /** Newest first. */
  list(status?: PostStatus): Promise<StoredPost[]>;
  /** Text only, for the posts referenced by an analytics result. */
  texts(ids: string[]): Promise<{ id: string; text: string }[]>;
  /** Successful platform attempts completed on or after `since`. */
  analyticsAttempts(since: Date): Promise<AnalyticsAttempt[]>;
  get(id: string): Promise<StoredPost | undefined>;
  create(input: PostInput, context?: ActionContext): Promise<StoredPost>;
  /**
   * Creates every post or none. When approval is required they are created as
   * drafts awaiting approval, with `scheduledFor` as the planned time.
   */
  createMany(inputs: (PostInput & { scheduledFor: Date })[], context?: ActionContext): Promise<StoredPost[]>;
  /**
   * Returns the post unchanged when its status no longer allows editing (see
   * `isEditable`). When approval is required, changing a scheduled post's
   * content, or the time of one that is not approved, takes it out of the queue:
   * it becomes a draft to be approved.
   */
  update(id: string, changes: PostChanges, context?: ActionContext): Promise<StoredPost | undefined>;
  /**
   * Moves a draft (or an already scheduled post) into the worker's queue,
   * applying `changes` in the same transition. Returns the post unchanged when
   * its status does not allow scheduling, so the caller can report a conflict.
   */
  schedule(id: string, scheduledFor: Date, changes?: PostChanges, context?: ActionContext): Promise<StoredPost | undefined>;
  /** Returns the post unchanged when it is already claimed or terminal. */
  cancel(id: string, context?: ActionContext): Promise<StoredPost | undefined>;
  /**
   * Publishes a draft, scheduled or failed post right away, applying `changes`
   * in the same transition. Platforms that already succeeded are skipped, so
   * retrying a partially failed post never double-posts. The post ends up
   * `published`, or `failed` with `lastError` — it is not retried
   * automatically, the caller decides whether to retry or reschedule.
   */
  publishNow(id: string, publisher: PostPublisher, changes?: PostChanges, context?: ActionContext): Promise<PublishNowResult | undefined>;
  /** Publishes unsaved content after atomically revalidating the team policy. */
  publishDirect(draft: PostDraft & { platforms: readonly PlatformId[] }, publisher: PostPublisher, context?: ActionContext): Promise<DirectPublishOutcome[]>;
  /**
   * Submits a draft, scheduled or failed post's current content for approval.
   * A scheduled post stays queued for its time while it is reviewed.
   */
  submit(id: string, context?: ActionContext): Promise<ReviewResult | undefined>;
  /**
   * Approves or rejects the pending `submissionId` made at `submittedAt`. Naming the
   * submission means content that was edited and resubmitted while the
   * reviewer was reading is never approved unseen. Rejecting a scheduled post
   * takes it out of the queue.
   */
  review(id: string, decision: { approve: boolean; submissionId: string; submittedAt: Date; note?: string }, context?: ActionContext): Promise<ReviewResult | undefined>;
  /** The post's audit trail, oldest first; undefined when the post does not exist. */
  events(id: string): Promise<PostEvent[] | undefined>;
}

/**
 * Lifecycle guard: a post may only be (re)queued or cancelled while it is not
 * claimed by the worker and not in a terminal state — a published post must
 * never be silently requeued, and a cancelled one must not be republished.
 */
const schedulable = new Set<PostStatus>(["draft", "scheduled", "failed"]);
const cancellable = new Set<PostStatus>(["draft", "scheduled", "failed"]);
/** Editing is refused once the worker owns the post or it reached a terminal state. */
const editable = new Set<PostStatus>(["draft", "scheduled", "failed"]);
export const isEditable = (status: PostStatus) => editable.has(status);

export const draftOf = (post: StoredPost): PostDraft => ({
  id: post.id,
  text: post.text,
  media: post.media,
  ...(post.platformOverrides ? { perPlatformOverrides: post.platformOverrides } : {}),
});

/** A post's content in a canonical form, so equal content compares equal whatever its key or platform order. */
function contentKey(post: Pick<StoredPost, "text" | "media" | "platforms" | "platformOverrides">): string {
  return JSON.stringify([
    post.text,
    post.media.map(({ url, kind, altText }) => [url, kind, altText ?? ""]),
    [...post.platforms].sort(),
    Object.entries(post.platformOverrides ?? {}).map(([platform, override]) => [platform, override.text]).sort(),
  ]);
}

/**
 * Applies content changes to a post, dropping the overrides key when they are
 * cleared. Approval belongs to the exact content that was reviewed, so it is
 * dropped as soon as that content differs.
 */
function withChanges(post: StoredPost, changes: PostChanges = {}): StoredPost {
  const { platformOverrides, approval, ...rest } = {
    ...post,
    ...(changes.text !== undefined ? { text: changes.text } : {}),
    ...(changes.media !== undefined ? { media: changes.media } : {}),
    ...(changes.platforms !== undefined ? { platforms: changes.platforms } : {}),
    ...(changes.platformOverrides !== undefined ? { platformOverrides: changes.platformOverrides } : {}),
  };
  const changed: StoredPost = hasOverrides(platformOverrides) ? { ...rest, platformOverrides } : rest;
  return approval && contentKey(changed) === contentKey(post) ? { ...changed, approval } : changed;
}

export class PostValidationError extends Error {}
export class ActorRevalidationError extends Error {
  constructor(public readonly status: 401 | 403, message: string) {
    super(message);
    this.name = "ActorRevalidationError";
  }
}
export class ApprovalRequiredError extends Error {
  constructor() {
    super("This content must be approved before it can be scheduled or published — save it as a draft and submit it for approval");
    this.name = "ApprovalRequiredError";
  }
}

function assertApproved(post: Pick<StoredPost, "approval">, context: ActionContext | undefined): void {
  if (context?.requireApproval && post.approval?.status !== "approved") throw new ApprovalRequiredError();
}

/** The actor recorded when a caller passes no context. */
const actorOf = (context: ActionContext | undefined) => context?.actor ?? "system";
const actorIdOf = (context: ActionContext | undefined) => context?.actorId ?? "system";
/**
 * Submitting is for content that is not live or already under review. That
 * includes queued posts, which may predate approvals being switched on.
 */
const canSubmit = (post: StoredPost) => editable.has(post.status) && (!post.approval || post.approval.status === "rejected");
const canReview = (post: StoredPost, submissionId: string, submittedAt: Date) =>
  editable.has(post.status) && post.approval?.status === "pending" && post.approval.submissionId === submissionId && post.approval.at === submittedAt.toISOString();
/** A queued post must leave the queue when its content changes, or when it is retimed without being approved. */
const mustUnschedule = (before: StoredPost, after: StoredPost, scheduledFor: Date | null | undefined, context: ActionContext | undefined) =>
  Boolean(context?.requireApproval) &&
  before.status === "scheduled" &&
  (contentKey(before) !== contentKey(after) || (Boolean(scheduledFor) && after.approval?.status !== "approved"));

/** What the audit trail says about an edit beyond that it happened. */
const editDetail = (unscheduled: boolean, scheduledFor: Date | null | undefined) =>
  [
    unscheduled ? "Removed from the queue: the change needs approval" : "",
    scheduledFor ? `Planned for ${scheduledFor.toISOString()}` : scheduledFor === null ? "Planned time removed" : "",
  ].filter(Boolean).join(". ") || undefined;

/** Keeps an unchanged planned time out of the change, so saving a draft does not record it again. */
const plannedTime = (post: StoredPost, scheduledFor: Date | null | undefined) =>
  scheduledFor === undefined || (scheduledFor?.toISOString() ?? null) === (post.scheduledFor ?? null) ? undefined : scheduledFor;

function assertTimed(post: Pick<StoredPost, "status">, unschedule: boolean, scheduledFor: Date | null | undefined): void {
  if (post.status === "scheduled" && !unschedule && scheduledFor === null) throw new PostValidationError("A scheduled post needs a time — cancel it instead");
}

function validatePublishable(post: Pick<StoredPost, "platforms" | "text" | "platformOverrides">): void {
  if (!post.platforms.length) throw new PostValidationError("At least one platform is required");
  const problems = post.platforms.flatMap((platform) =>
    textProblems(platform, adapters[platform].textConstraints, post.platformOverrides?.[platform]?.text ?? post.text),
  );
  if (problems.length) throw new PostValidationError(problems.join("; "));
}

/** Used when no DATABASE_URL is configured (e.g. the mock-mode demo). */
export function createMemoryPostRepository(): PostRepository {
  const posts = new Map<string, StoredPost>();
  const trail = new Map<string, PostEvent[]>();
  const record = (id: string, context: ActionContext | undefined, action: PostEventAction, detail?: string) => {
    trail.set(id, [...(trail.get(id) ?? []), { actor: actorOf(context), actorId: actorIdOf(context), action, ...(detail ? { detail } : {}), createdAt: new Date().toISOString() }]);
  };
  const put = (post: StoredPost) => {
    posts.set(post.id, post);
    return post;
  };
  const build = (input: PostInput) => withChanges({
    id: randomUUID(),
    text: input.text,
    media: input.media ?? [],
    platforms: input.platforms ?? [],
    status: input.scheduledFor ? "scheduled" : "draft",
    scheduledFor: input.scheduledFor?.toISOString(),
    createdAt: new Date().toISOString(),
  }, { platformOverrides: input.platformOverrides });
  return {
    async list(status) {
      // Map iteration follows insertion (creation) order.
      return [...posts.values()].reverse().filter((post) => !status || post.status === status);
    },
    async get(id) {
      return posts.get(id);
    },
    async texts(ids) {
      return [...new Set(ids)].flatMap((id) => {
        const post = posts.get(id);
        return post ? [{ id, text: post.text }] : [];
      });
    },
    async analyticsAttempts(since) {
      return [...posts.values()].flatMap((post) => (post.attempts ?? []).flatMap((attempt) =>
        attempt.status === "success" && attempt.externalPostId && attempt.completedAt && Date.parse(attempt.completedAt) >= since.getTime()
          ? [{ postId: post.id, platform: attempt.platform, externalPostId: attempt.externalPostId, completedAt: attempt.completedAt, ...(attempt.accountId ? { accountId: attempt.accountId } : {}) }]
          : [],
      ));
    },
    async create(input, context) {
      const post = build(input);
      if (post.status === "scheduled") {
        validatePublishable(post);
        assertApproved(post, context);
      }
      record(post.id, context, "created");
      if (post.status === "scheduled") record(post.id, context, "scheduled", post.scheduledFor);
      return put(post);
    },
    async createMany(inputs, context) {
      const built = inputs.map((input): StoredPost => {
        const post = build(input);
        validatePublishable(post);
        return context?.requireApproval
          ? { ...post, status: "draft", approval: { status: "pending", submissionId: randomUUID(), by: actorOf(context), at: new Date().toISOString() } }
          : post;
      });
      for (const post of built) {
        put(post);
        record(post.id, context, "created");
        if (post.approval) record(post.id, context, "submitted");
        else record(post.id, context, "scheduled", post.scheduledFor);
      }
      return built;
    },
    async update(id, changes, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!editable.has(post.status)) return post;
      const scheduledFor = plannedTime(post, changes.scheduledFor);
      const updated = { ...withChanges(post, changes), ...(scheduledFor !== undefined ? { scheduledFor: scheduledFor?.toISOString() } : {}) };
      const unschedule = mustUnschedule(post, updated, scheduledFor, context);
      if (updated.status === "scheduled" && !unschedule) validatePublishable(updated);
      assertTimed(post, unschedule, scheduledFor);
      if (unschedule) updated.status = "draft";
      record(id, context, "edited", editDetail(unschedule, scheduledFor));
      return put(updated);
    },
    async schedule(id, scheduledFor, changes, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!schedulable.has(post.status)) return post;
      const updated = { ...withChanges(post, changes), status: "scheduled" as const, scheduledFor: scheduledFor.toISOString() };
      validatePublishable(updated);
      assertApproved(updated, context);
      record(id, context, "scheduled", updated.scheduledFor);
      return put(updated);
    },
    async cancel(id, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!cancellable.has(post.status)) return post;
      record(id, context, "cancelled");
      return put({ ...post, status: "cancelled" });
    },
    async submit(id, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!canSubmit(post)) return { ok: false, post };
      validatePublishable(post);
      record(id, context, "submitted");
      return { ok: true, post: put({ ...post, approval: { status: "pending", submissionId: randomUUID(), by: actorOf(context), at: new Date().toISOString() } }) };
    },
    async review(id, { approve, submissionId, submittedAt, note }, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!canReview(post, submissionId, submittedAt)) return { ok: false, post };
      const status = approve ? "approved" : "rejected";
      record(id, context, status, note);
      return {
        ok: true,
        post: put({
          ...post,
          ...(!approve && post.status === "scheduled" ? { status: "draft" as const } : {}),
          approval: { status, submissionId, by: actorOf(context), at: new Date().toISOString(), ...(note ? { note } : {}) },
        }),
      };
    },
    async events(id) {
      return posts.has(id) ? (trail.get(id) ?? []) : undefined;
    },
    async publishNow(id, publisher, changes, context) {
      const post = posts.get(id);
      if (!post) return undefined;
      if (!schedulable.has(post.status)) return { claimed: false, post };
      // Claimed synchronously, before the first await, so a concurrent request sees "publishing" and is refused.
      const merged = withChanges(post, changes);
      validatePublishable(merged);
      assertApproved(merged, context);
      record(id, context, "publish_requested");
      const claimed = put({ ...merged, status: "publishing", scheduledFor: new Date().toISOString() });
      const attempts = new Map((claimed.attempts ?? []).map((attempt) => [attempt.platform, attempt]));
      const results: PlatformOutcome[] = [];
      const errors = claimed.platforms.length ? [] : ["no target platforms — the post cannot be published"];
      for (const platform of claimed.platforms) {
        const previous = attempts.get(platform);
        if (previous?.status === "success") continue;
        let accountId = previous?.accountId;
        try {
          accountId ??= await publisher.accountIdFor?.(platform);
          const result = await publisher.publish(platform, draftOf(claimed), accountId ?? null);
          attempts.set(platform, { platform, status: "success", externalPostId: result.platformPostId, completedAt: new Date().toISOString(), ...(accountId ? { accountId } : {}) });
          results.push({ platform, status: "published", platformPostId: result.platformPostId, ...(result.url ? { url: result.url } : {}) });
        } catch (error) {
          const message = redactSecrets(error instanceof Error ? error.message : "Publishing failed");
          attempts.set(platform, { platform, status: "failed", error: message, ...(accountId ? { accountId } : {}) });
          errors.push(`${platform}: ${message}`);
          results.push({ platform, status: "failed", error: message });
        }
      }
      const settled: StoredPost = { ...claimed, attempts: [...attempts.values()], status: errors.length ? "failed" : "published" };
      if (errors.length) settled.lastError = errors.join("; ");
      else delete settled.lastError;
      return { claimed: true, post: put(settled), results };
    },
    async publishDirect(draft, publisher, context) {
      if (context?.requireApproval) throw new ApprovalRequiredError();
      return Promise.all(draft.platforms.map(async (platform) => {
        try {
          const result = await publisher.publish(platform, draft);
          return {
            platform,
            status: "published" as const,
            platformPostId: result.platformPostId,
            publishedAt: result.publishedAt,
            ...(result.url ? { url: result.url } : {}),
          };
        } catch (error) {
          return {
            platform,
            status: "failed" as const,
            error: redactSecrets(error instanceof Error ? error.message : "Publishing failed"),
          };
        }
      }));
    },
  };
}

type PrismaModule = typeof import("@social/db");
type PrismaClient = ReturnType<PrismaModule["getPrismaClient"]>;
type PostRow = Awaited<ReturnType<PrismaClient["post"]["findFirstOrThrow"]>> & {
  attempts?: { platform: string; status: string; externalPostId: string | null; error: string | null; accountId: string | null; completedAt: Date | null }[];
};

const toPlatformEnum = (platform: PlatformId) => platform.toUpperCase() as Uppercase<PlatformId>;
const toPlatformId = (value: string) => value.toLowerCase() as PlatformId;
const toStatus = (value: string) => value.toLowerCase() as PostStatus;
const toStatusEnum = (value: PostStatus) => value.toUpperCase() as Uppercase<PostStatus>;

/**
 * Postgres-backed posts. This is what makes scheduling durable: the scheduler
 * worker claims rows from the same `posts` table (see
 * packages/db/src/scheduler.ts), so a post survives an API restart and is
 * visible to every replica.
 */
export async function createPrismaPostRepository(options: { prisma?: PrismaClient } = {}): Promise<PostRepository> {
  const { DEFAULT_CLAIM_TIMEOUT_MS, claimPost, completePost, getPrismaClient }: PrismaModule = await import("@social/db");
  // Loaded lazily like @social/db itself, so the in-memory mode never needs a generated Prisma client.
  const { publishClaimedPost } = await import("./publishing.js");
  const prisma = options.prisma ?? getPrismaClient();

  const toPost = (row: PostRow): StoredPost => {
    const platformOverrides = storedOverrides(row.platformOverrides);
    return {
      id: row.id,
      text: row.content,
      media: Array.isArray(row.mediaUrls) ? (row.mediaUrls as unknown as MediaAttachment[]) : [],
      platforms: row.platforms.map((platform) => toPlatformId(platform)),
      ...(hasOverrides(platformOverrides) ? { platformOverrides } : {}),
      status: toStatus(row.status),
      scheduledFor: row.scheduledFor?.toISOString(),
      nextAttemptAt: row.nextAttemptAt?.toISOString(),
      createdAt: row.createdAt.toISOString(),
      ...(row.lastError ? { lastError: row.lastError } : {}),
      // A queued post can go out while still under review; there is nothing left to decide then.
      ...(row.approvalStatus !== "NONE" && row.approvalAt && !(row.approvalStatus === "PENDING" && row.status === "PUBLISHED")
        ? {
            approval: {
              status: row.approvalStatus.toLowerCase() as ApprovalStatus,
              submissionId: row.approvalSubmissionId!,
              by: row.approvalBy ?? "system",
              at: row.approvalAt.toISOString(),
              ...(row.approvalNote ? { note: row.approvalNote } : {}),
            },
          }
        : {}),
      ...(row.attempts?.length
        ? {
            attempts: row.attempts.map((attempt) => ({
              platform: toPlatformId(attempt.platform),
              status: attempt.status.toLowerCase(),
              ...(attempt.externalPostId ? { externalPostId: attempt.externalPostId } : {}),
              ...(attempt.error ? { error: attempt.error } : {}),
              ...(attempt.accountId ? { accountId: attempt.accountId } : {}),
              ...(attempt.completedAt ? { completedAt: attempt.completedAt.toISOString() } : {}),
            })),
          }
        : {}),
    };
  };

  const find = async (id: string) => prisma.post.findUnique({ where: { id }, include: { attempts: true } });
  const effectiveContext = async (tx: Prisma.TransactionClient, context: ActionContext | undefined) => {
    let actor = context?.actor ?? "system";
    let role = context?.role;
    if (context?.actorId && context.actorId !== "admin" && context.actorId !== "system") {
      const member = await tx.member.findUnique({ where: { id: context.actorId } });
      if (!member) throw new ActorRevalidationError(401, "Unauthorized");
      actor = member.name;
      role = member.role.toLowerCase() as "editor" | "reviewer";
      if (context.role && context.role !== role) {
        throw new ActorRevalidationError(403, `Your role (${context.role}) does not allow this`);
      }
    }
    return { ...(context ?? {}), actor, role, requireApproval: Boolean(context?.requireApproval) || (await tx.member.count()) > 0 } as ActionContext;
  };
  const withLockedApprovalPost = <T>(id: string, context: ActionContext | undefined, work: (tx: Prisma.TransactionClient, row: PostRow | null, context: ActionContext) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      // SHARE conflicts with member inserts/deletes, making the approval-policy
      // read and the post transition atomic against membership changes.
      await tx.$executeRaw`LOCK TABLE members IN SHARE MODE`;
      await tx.$queryRaw`SELECT id FROM posts WHERE id = ${id} FOR UPDATE`;
      const row = await tx.post.findUnique({ where: { id }, include: { attempts: true } });
      return work(tx, row, await effectiveContext(tx, context));
    }, { isolationLevel: "ReadCommitted" });
  const contentChanges = (changes?: PostChanges) => ({
    ...(changes?.text !== undefined ? { content: changes.text } : {}),
    ...(changes?.media !== undefined ? { mediaUrls: changes.media as unknown as object } : {}),
    ...(changes?.platforms !== undefined ? { platforms: changes.platforms.map(toPlatformEnum) } : {}),
    ...(changes?.platformOverrides !== undefined ? { platformOverrides: changes.platformOverrides as object } : {}),
  });
  /** Clears a stored approval that `after` no longer carries. */
  const approvalReset = (before: StoredPost, after: StoredPost) =>
    before.approval && !after.approval ? { approvalStatus: "NONE" as const, approvalBy: null, approvalAt: null, approvalNote: null, approvalSubmissionId: null } : {};
  const event = (context: ActionContext | undefined, action: PostEventAction, detail?: string) => ({ actor: actorOf(context), actorId: actorIdOf(context), action, detail: detail ?? null });
  const createData = (input: PostInput) => ({
    content: input.text,
    mediaUrls: (input.media ?? []) as unknown as object,
    platforms: (input.platforms ?? []).map(toPlatformEnum),
    ...(hasOverrides(input.platformOverrides) ? { platformOverrides: input.platformOverrides as object } : {}),
    scheduledFor: input.scheduledFor ?? null,
  });
  const pending = (context: ActionContext | undefined) =>
    ({ approvalStatus: "PENDING", approvalSubmissionId: randomUUID(), approvalBy: actorOf(context), approvalAt: new Date(), approvalNote: null }) as const;

  return {
    policyLock: prisma,
    async list(status) {
      const rows = await prisma.post.findMany({
        where: status ? { status: toStatusEnum(status) } : undefined,
        include: { attempts: true },
        orderBy: { createdAt: "desc" },
      });
      return rows.map(toPost);
    },
    async get(id) {
      const row = await find(id);
      return row ? toPost(row) : undefined;
    },
    async texts(ids) {
      if (!ids.length) return [];
      const rows = await prisma.post.findMany({ where: { id: { in: ids } }, select: { id: true, content: true } });
      return rows.map(({ id, content }) => ({ id, text: content }));
    },
    async analyticsAttempts(since) {
      const rows = await prisma.platformPublishAttempt.findMany({
        where: { status: "SUCCESS", completedAt: { gte: since }, externalPostId: { not: null } },
        select: { postId: true, platform: true, externalPostId: true, accountId: true, completedAt: true },
      });
      return rows.map((row) => ({
        postId: row.postId,
        platform: toPlatformId(row.platform),
        externalPostId: row.externalPostId!,
        completedAt: row.completedAt!.toISOString(),
        ...(row.accountId ? { accountId: row.accountId } : {}),
      }));
    },
    async create(input, context) {
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE members IN SHARE MODE`;
        const effective = await effectiveContext(tx, context);
        if (input.scheduledFor) {
          validatePublishable({ text: input.text, platforms: input.platforms ?? [], platformOverrides: input.platformOverrides });
          assertApproved({}, effective);
        }
        const row = await tx.post.create({
          data: {
            ...createData(input),
            status: input.scheduledFor ? "SCHEDULED" : "DRAFT",
            events: {
              create: [
                event(effective, "created"),
                ...(input.scheduledFor ? [event(effective, "scheduled", input.scheduledFor.toISOString())] : []),
              ],
            },
          },
          include: { attempts: true },
        });
        return toPost(row);
      }, { isolationLevel: "ReadCommitted" });
    },
    async createMany(inputs, context) {
      for (const input of inputs) validatePublishable({ text: input.text, platforms: input.platforms ?? [], platformOverrides: input.platformOverrides });
      return prisma.$transaction(async (tx) => {
        // Member INSERT/DELETE takes ROW EXCLUSIVE, which conflicts with SHARE.
        // Keep the policy read and the entire queue creation before or after it.
        await tx.$executeRaw`LOCK TABLE members IN SHARE MODE`;
        const effective = await effectiveContext(tx, context);
        const requireApproval = effective.requireApproval;
        const created: StoredPost[] = [];
        for (const input of inputs) {
          const row = await tx.post.create({
            data: {
              ...createData(input),
              status: requireApproval ? "DRAFT" : "SCHEDULED",
              ...(requireApproval ? pending(effective) : {}),
              events: { create: [event(effective, "created"), requireApproval ? event(effective, "submitted") : event(effective, "scheduled", input.scheduledFor.toISOString())] },
            },
            include: { attempts: true },
          });
          created.push(toPost(row));
        }
        return created;
      }, { isolationLevel: "ReadCommitted", timeout: 60_000 });
    },
    async update(id, changes, context) {
      return withLockedApprovalPost(id, context, async (tx, row, effective) => {
        if (!row) return undefined;
        const post = toPost(row);
        if (!editable.has(post.status)) return post;
        const merged = withChanges(post, changes);
        const scheduledFor = plannedTime(post, changes.scheduledFor);
        const unschedule = mustUnschedule(post, merged, scheduledFor, effective);
        if (post.status === "scheduled" && !unschedule) validatePublishable(merged);
        assertTimed(post, unschedule, scheduledFor);
        const updated = await tx.post.update({
          where: { id },
          data: {
            ...contentChanges(changes),
            ...approvalReset(post, merged),
            ...(scheduledFor !== undefined ? { scheduledFor, nextAttemptAt: null } : {}),
            ...(unschedule ? { status: "DRAFT", nextAttemptAt: null } : {}),
            events: { create: event(effective, "edited", editDetail(unschedule, scheduledFor)) },
          },
          include: { attempts: true },
        });
        return toPost(updated);
      });
    },
    async schedule(id, scheduledFor, changes, context) {
      // Requeuing starts a fresh retry budget, so a failed post that exhausted
      // its attempts gets the full set again rather than a single try.
      return withLockedApprovalPost(id, context, async (tx, row, effective) => {
        if (!row) return undefined;
        const post = toPost(row);
        if (!schedulable.has(post.status)) return post;
        const merged = withChanges(post, changes);
        validatePublishable(merged);
        assertApproved(merged, effective);
        const updated = await tx.post.update({
          where: { id },
          data: {
            ...contentChanges(changes),
            ...approvalReset(post, merged),
            events: { create: event(effective, "scheduled", scheduledFor.toISOString()) },
            status: "SCHEDULED",
            scheduledFor,
            attemptCount: 0,
            nextAttemptAt: null,
            claimExpiresAt: null,
            claimToken: null,
          },
          include: { attempts: true },
        });
        return toPost(updated);
      });
    },
    async cancel(id, context) {
      // A post the worker already claimed is mid-publish; cancelling it would
      // not stop the in-flight platform calls, so the update is conditional on
      // a still-cancellable status rather than on a separate status read.
      await withLockedApprovalPost(id, context, async (tx, row, effective) => {
        if (!row) return;
        const { count } = await tx.post.updateMany({
          where: { id, status: { in: [...cancellable].map(toStatusEnum) } },
          data: { status: "CANCELLED", scheduledFor: null, nextAttemptAt: null, claimExpiresAt: null, claimToken: null },
        });
        if (count) await tx.postEvent.create({ data: { postId: id, ...event(effective, "cancelled") } });
      });
      const row = await find(id);
      return row ? toPost(row) : undefined;
    },
    async submit(id, context) {
      return withLockedApprovalPost(id, context, async (tx, row, effective): Promise<ReviewResult | undefined> => {
        if (!row) return undefined;
        const post = toPost(row);
        if (!canSubmit(post)) return { ok: false, post };
        validatePublishable(post);
        const updated = await tx.post.update({
          where: { id },
          data: { ...pending(effective), events: { create: event(effective, "submitted") } },
          include: { attempts: true },
        });
        return { ok: true, post: toPost(updated) };
      });
    },
    async review(id, { approve, submissionId, submittedAt, note }, context) {
      return withLockedApprovalPost(id, context, async (tx, row, effective): Promise<ReviewResult | undefined> => {
        if (!row) return undefined;
        const post = toPost(row);
        if (!canReview(post, submissionId, submittedAt)) return { ok: false, post };
        const updated = await tx.post.update({
          where: { id },
          data: {
            approvalStatus: approve ? "APPROVED" : "REJECTED",
            approvalBy: actorOf(effective),
            approvalAt: new Date(),
            approvalNote: note || null,
            ...(!approve && post.status === "scheduled" ? { status: "DRAFT", nextAttemptAt: null } : {}),
            events: { create: event(effective, approve ? "approved" : "rejected", note) },
          },
          include: { attempts: true },
        });
        return { ok: true, post: toPost(updated) };
      });
    },
    async events(id) {
      const row = await prisma.post.findUnique({ where: { id }, select: { events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } });
      return row?.events.map(({ actor, actorId, action, detail, createdAt }) => ({
        actor,
        ...(actorId ? { actorId } : {}),
        action: action as PostEventAction,
        ...(detail ? { detail } : {}),
        createdAt: createdAt.toISOString(),
      }));
    },
    async publishNow(id, publisher, changes, context) {
      // The claim is the same lease the worker uses, so the worker can neither
      // pick the post up mid-publish nor lose it if this process dies.
      const result = await withLockedApprovalPost(id, context, async (tx, row, effective) => {
        if (!row) return undefined;
        const post = toPost(row);
        if (!schedulable.has(post.status)) return { claimed: false as const, post };
        const merged = withChanges(post, changes);
        validatePublishable(merged);
        assertApproved(merged, effective);
        const claimed = await claimPost(tx, id, `api-${randomUUID()}`, { data: { ...contentChanges(changes), ...approvalReset(post, merged) } });
        if (!claimed) throw new Error("Post claim failed while locked");
        await tx.postEvent.create({ data: { postId: id, ...event(effective, "publish_requested") } });
        return { claimed: true as const, post: claimed };
      });
      if (!result || !result.claimed) return result;
      const claimed = result.post;
      const claimToken = claimed.claimToken ?? undefined;
      const outcome = await publishClaimedPost({
        prisma,
        post: claimed,
        publish: publisher.publish,
        accountIdFor: publisher.accountIdFor,
        claimTimeoutMs: DEFAULT_CLAIM_TIMEOUT_MS,
      });
      if (outcome.leaseHeld) {
        const failed = outcome.errors.length > 0;
        await completePost(prisma, id, failed ? "FAILED" : "PUBLISHED", {
          ...(claimToken ? { claimToken } : {}),
          ...(failed ? { lastError: outcome.errors.join("; ") } : {}),
        });
      }
      const row = await find(id);
      return row ? { claimed: true, post: toPost(row), results: outcome.results } : undefined;
    },
    async publishDirect(draft, publisher, context) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`LOCK TABLE members IN SHARE MODE`;
        const effective = await effectiveContext(tx, context);
        if (effective.requireApproval) throw new ApprovalRequiredError();
      }, { isolationLevel: "ReadCommitted" });
      return Promise.all(draft.platforms.map(async (platform) => {
        try {
          const result = await publisher.publish(platform, draft);
          return {
            platform,
            status: "published" as const,
            platformPostId: result.platformPostId,
            publishedAt: result.publishedAt,
            ...(result.url ? { url: result.url } : {}),
          };
        } catch (error) {
          return {
            platform,
            status: "failed" as const,
            error: redactSecrets(error instanceof Error ? error.message : "Publishing failed"),
          };
        }
      }));
    },
  };
}

export async function createPostRepository(): Promise<PostRepository> {
  if (stringEnv(process.env, "DATABASE_URL")) return createPrismaPostRepository();
  if (process.env.MOCK_MODE !== "true") {
    console.warn("DATABASE_URL is not set — drafts and scheduled posts will only live in memory and are never published by the worker");
  }
  return createMemoryPostRepository();
}
