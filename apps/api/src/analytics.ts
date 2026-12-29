import { randomUUID } from "node:crypto";
import { adapters, redactSecrets, type Metrics, type PlatformId } from "@social/core";
import { formatCsv } from "./csv.js";
import { stringEnv } from "./env.js";
import type { PostRepository } from "./posts.js";

export type Snapshot = { postId: string; platform: PlatformId; externalPostId: string; metrics: Metrics; capturedAt: string };
export type SnapshotFilter = {
  from: Date;
  to: Date;
  platform?: PlatformId;
  postId?: string;
  /** Also return each post/platform's latest snapshot from before `from`. */
  includeBaseline?: boolean;
};

type Target = { postId: string; platform: PlatformId };

export interface AnalyticsRepository {
  add(snapshot: Omit<Snapshot, "capturedAt"> & { accountId?: string }): Promise<void>;
  /** Persists only while this unexpired claim is still owned, in one atomic operation. */
  addClaimed(snapshot: Omit<Snapshot, "capturedAt"> & { accountId?: string }, token: string, leaseMs: number): Promise<boolean>;
  /** Remembers a failed capture so it isn't retried straight away. */
  addFailure(target: Target): Promise<void>;
  /** Records a failure only while this unexpired claim is still owned, atomically. */
  addFailureClaimed(target: Target, token: string, leaseMs: number): Promise<boolean>;
  /** Targets with a snapshot or a failed capture in the range, both ends inclusive. */
  attempted(from: Date, to: Date): Promise<Target[]>;
  /** Atomically claims a target unless it is already claimed or recently attempted. */
  claim(target: Target, options: { minAgeMs: number; token: string; leaseMs: number }): Promise<boolean>;
  /** Extends a live claim; false means this caller no longer owns it. */
  renewClaim(target: Target, token: string, leaseMs: number): Promise<boolean>;
  /** Releases only this caller's claim. */
  releaseClaim(target: Target, token: string): Promise<void>;
  /** Oldest first, both ends inclusive. */
  list(filter: SnapshotFilter): Promise<Snapshot[]>;
}

const targetKey = ({ postId, platform }: Target) => `${platform}:${postId}`;

export function createMemoryAnalyticsRepository(): AnalyticsRepository {
  const snapshots: Snapshot[] = [];
  const failures: (Target & { at: number })[] = [];
  const claims = new Map<string, { token: string; expiresAt: number }>();
  const within = (at: number, from: Date, to: Date) => at >= from.getTime() && at <= to.getTime();
  return {
    async add({ postId, platform, externalPostId, metrics }) {
      snapshots.push({ postId, platform, externalPostId, metrics, capturedAt: new Date().toISOString() });
    },
    async addClaimed(snapshot, token, leaseMs) {
      const current = claims.get(targetKey(snapshot));
      if (!current || current.token !== token || current.expiresAt <= Date.now()) return false;
      current.expiresAt = Date.now() + leaseMs;
      const { postId, platform, externalPostId, metrics } = snapshot;
      snapshots.push({ postId, platform, externalPostId, metrics, capturedAt: new Date().toISOString() });
      return true;
    },
    async addFailure({ postId, platform }) {
      failures.push({ postId, platform, at: Date.now() });
    },
    async addFailureClaimed(target, token, leaseMs) {
      const current = claims.get(targetKey(target));
      if (!current || current.token !== token || current.expiresAt <= Date.now()) return false;
      current.expiresAt = Date.now() + leaseMs;
      failures.push({ ...target, at: Date.now() });
      return true;
    },
    async attempted(from, to) {
      return [
        ...snapshots.filter(({ capturedAt }) => within(Date.parse(capturedAt), from, to)),
        ...failures.filter(({ at }) => within(at, from, to)),
      ].map(({ postId, platform }) => ({ postId, platform }));
    },
    async claim(target, { minAgeMs, token, leaseMs }) {
      const key = targetKey(target);
      const now = Date.now();
      const current = claims.get(key);
      if (current && current.expiresAt > now) return false;
      const from = new Date(now - minAgeMs);
      const to = new Date(now);
      const alreadyAttempted = snapshots.some((snapshot) =>
        snapshot.postId === target.postId && snapshot.platform === target.platform && within(Date.parse(snapshot.capturedAt), from, to),
      ) || failures.some((failure) =>
        failure.postId === target.postId && failure.platform === target.platform && within(failure.at, from, to),
      );
      if (alreadyAttempted) return false;
      claims.set(key, { token, expiresAt: now + leaseMs });
      return true;
    },
    async renewClaim(target, token, leaseMs) {
      const current = claims.get(targetKey(target));
      if (!current || current.token !== token || current.expiresAt <= Date.now()) return false;
      current.expiresAt = Date.now() + leaseMs;
      return true;
    },
    async releaseClaim(target, token) {
      const key = targetKey(target);
      if (claims.get(key)?.token === token) claims.delete(key);
    },
    async list({ from, to, platform, postId, includeBaseline }) {
      const matching = snapshots.filter((snapshot) => (!platform || snapshot.platform === platform) && (!postId || snapshot.postId === postId));
      const baseline = new Map<string, Snapshot>();
      if (includeBaseline) {
        for (const snapshot of matching) {
          if (Date.parse(snapshot.capturedAt) >= from.getTime()) continue;
          // Re-inserted so the map stays oldest first.
          baseline.delete(targetKey(snapshot));
          baseline.set(targetKey(snapshot), snapshot);
        }
      }
      return [...baseline.values(), ...matching.filter(({ capturedAt }) => within(Date.parse(capturedAt), from, to))];
    },
  };
}

type PrismaModule = typeof import("@social/db");
type PrismaClient = ReturnType<PrismaModule["getPrismaClient"]>;

export async function createPrismaAnalyticsRepository(options: { prisma?: PrismaClient } = {}): Promise<AnalyticsRepository> {
  const { getPrismaClient, Prisma }: PrismaModule = await import("@social/db");
  const prisma = options.prisma ?? getPrismaClient();
  const toPlatformEnum = (platform: PlatformId) => platform.toUpperCase() as Uppercase<PlatformId>;
  return {
    async add({ postId, platform, externalPostId, metrics, accountId }) {
      await prisma.analyticsSnapshot.create({
        data: { postId, platform: toPlatformEnum(platform), externalPostId, accountId: accountId ?? null, metrics: { ...metrics } },
      });
    },
    async addClaimed({ postId, platform, externalPostId, metrics, accountId }, token, leaseMs) {
      return prisma.$transaction(async (tx) => {
        const owned = await tx.$queryRaw<{ postId: string }[]>(Prisma.sql`
          UPDATE analytics_capture_claims
          SET expires_at = clock_timestamp() + (${leaseMs} * INTERVAL '1 millisecond')
          WHERE post_id = ${postId} AND platform = ${toPlatformEnum(platform)}::"Platform"
            AND claim_token = ${token} AND expires_at > clock_timestamp()
          RETURNING post_id AS "postId"
        `);
        if (!owned.length) return false;
        await tx.analyticsSnapshot.create({
          data: { postId, platform: toPlatformEnum(platform), externalPostId, accountId: accountId ?? null, metrics: { ...metrics } },
        });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    },
    // A failure is a row without an external post id, which `list` leaves out.
    async addFailure({ postId, platform }) {
      await prisma.analyticsSnapshot.create({ data: { postId, platform: toPlatformEnum(platform), metrics: {} } });
    },
    async addFailureClaimed({ postId, platform }, token, leaseMs) {
      return prisma.$transaction(async (tx) => {
        const owned = await tx.$queryRaw<{ postId: string }[]>(Prisma.sql`
          UPDATE analytics_capture_claims
          SET expires_at = clock_timestamp() + (${leaseMs} * INTERVAL '1 millisecond')
          WHERE post_id = ${postId} AND platform = ${toPlatformEnum(platform)}::"Platform"
            AND claim_token = ${token} AND expires_at > clock_timestamp()
          RETURNING post_id AS "postId"
        `);
        if (!owned.length) return false;
        await tx.analyticsSnapshot.create({
          data: { postId, platform: toPlatformEnum(platform), metrics: {} },
        });
        return true;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    },
    async attempted(from, to) {
      const rows = await prisma.analyticsSnapshot.findMany({
        where: { capturedAt: { gte: from, lte: to }, postId: { not: null } },
        select: { postId: true, platform: true },
      });
      return rows.map((row) => ({ postId: row.postId!, platform: row.platform.toLowerCase() as PlatformId }));
    },
    async claim({ postId, platform }, { minAgeMs, token, leaseMs }) {
      return prisma.$transaction(async (tx) => {
        const claimed = await tx.$queryRaw<{ postId: string }[]>(Prisma.sql`
          INSERT INTO analytics_capture_claims (post_id, platform, claim_token, expires_at)
          VALUES (${postId}, ${toPlatformEnum(platform)}::"Platform", ${token},
            clock_timestamp() + (${leaseMs} * INTERVAL '1 millisecond'))
          ON CONFLICT (post_id, platform) DO UPDATE
          SET claim_token = EXCLUDED.claim_token, expires_at = EXCLUDED.expires_at
          WHERE analytics_capture_claims.expires_at <= clock_timestamp()
          RETURNING post_id AS "postId"
        `);
        if (!claimed.length) return false;
        const recent = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM analytics_snapshots
          WHERE post_id = ${postId} AND platform = ${toPlatformEnum(platform)}::"Platform"
            AND captured_at >= clock_timestamp() - (${minAgeMs} * INTERVAL '1 millisecond')
            AND captured_at <= clock_timestamp()
          LIMIT 1
        `);
        if (!recent.length) return true;
        await tx.analyticsCaptureClaim.deleteMany({ where: { postId, platform: toPlatformEnum(platform), claimToken: token } });
        return false;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    },
    async renewClaim({ postId, platform }, token, leaseMs) {
      const updated = await prisma.$executeRaw(Prisma.sql`
        UPDATE analytics_capture_claims
        SET expires_at = clock_timestamp() + (${leaseMs} * INTERVAL '1 millisecond')
        WHERE post_id = ${postId} AND platform = ${toPlatformEnum(platform)}::"Platform"
          AND claim_token = ${token} AND expires_at > clock_timestamp()
      `);
      return updated > 0;
    },
    async releaseClaim({ postId, platform }, token) {
      await prisma.analyticsCaptureClaim.deleteMany({ where: { postId, platform: toPlatformEnum(platform), claimToken: token } });
    },
    async list({ from, to, platform, postId, includeBaseline }) {
      const where = {
        postId: postId ?? { not: null },
        externalPostId: { not: null },
        ...(platform ? { platform: toPlatformEnum(platform) } : {}),
      };
      const [baseline, inRange] = await Promise.all([
        includeBaseline
          ? prisma.$queryRaw<{
              postId: string; platform: string; externalPostId: string; metrics: Metrics; capturedAt: Date;
            }[]>(Prisma.sql`
              SELECT DISTINCT ON (post_id, platform)
                post_id AS "postId", platform, external_post_id AS "externalPostId",
                metrics, captured_at AS "capturedAt"
              FROM analytics_snapshots
              WHERE post_id IS NOT NULL AND external_post_id IS NOT NULL
                AND captured_at < ${from}
                ${postId ? Prisma.sql`AND post_id = ${postId}` : Prisma.empty}
                ${platform ? Prisma.sql`AND platform = ${toPlatformEnum(platform)}::"Platform"` : Prisma.empty}
              ORDER BY post_id, platform, captured_at DESC, id DESC
            `)
          : [],
        prisma.analyticsSnapshot.findMany({ where: { ...where, capturedAt: { gte: from, lte: to } }, orderBy: { capturedAt: "asc" } }),
      ]);
      baseline.sort((a, b) => a.capturedAt.getTime() - b.capturedAt.getTime());
      return [...baseline, ...inRange].flatMap((row) =>
        row.postId && row.externalPostId
          ? [{
              postId: row.postId,
              platform: row.platform.toLowerCase() as PlatformId,
              externalPostId: row.externalPostId,
              metrics: row.metrics as Metrics,
              capturedAt: row.capturedAt.toISOString(),
            }]
          : [],
      );
    },
  };
}

export async function createAnalyticsRepository(): Promise<AnalyticsRepository> {
  return stringEnv(process.env, "DATABASE_URL") ? createPrismaAnalyticsRepository() : createMemoryAnalyticsRepository();
}

export type CaptureResult = {
  captured: number;
  /** Posts captured or tried recently enough, or without their publishing account. */
  skipped: number;
  failed: { postId: string; platform: PlatformId; error: string }[];
};

/** Older posts barely change, so polling them would only spend the platforms' API quota. */
const TRACKED_DAYS = 30;
const CAPTURE_CLAIM_LEASE_MS = 60_000;
const CAPTURE_FETCH_TIMEOUT_MS = 30_000;
const CAPTURE_MAX_CONCURRENCY = 5;

/** Stores the current analytics of every recently published post; one platform failing never stops the others. */
export async function captureSnapshots(options: {
  posts: Pick<PostRepository, "analyticsAttempts">;
  analytics: AnalyticsRepository;
  /** `accountId` is the account that published. Resolves to undefined when that account can't be used (disconnected, or unrecorded when live). */
  fetchMetrics: (platform: PlatformId, externalPostId: string, accountId?: string, signal?: AbortSignal) => Promise<Metrics | undefined>;
  /** Posts captured, or tried and failed, more recently than this are left alone. */
  minAgeMs: number;
  /** Bounds a platform request and aborts its signal even if the request cannot be interrupted. */
  fetchTimeoutMs?: number;
  /** Limits concurrent targets; defaults to a small fixed batch. */
  maxConcurrency?: number;
  /** Stops starting targets and aborts any active platform requests. */
  signal?: AbortSignal;
  now?: Date;
}): Promise<CaptureResult> {
  const { posts, analytics, minAgeMs } = options;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? CAPTURE_FETCH_TIMEOUT_MS;
  const maxConcurrency = options.maxConcurrency ?? CAPTURE_MAX_CONCURRENCY;
  const signal = options.signal;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new RangeError("maxConcurrency must be a positive integer");
  const now = options.now ?? new Date();
  const recent = new Set((await analytics.attempted(new Date(now.getTime() - minAgeMs), now)).map(targetKey));
  if (signal?.aborted) return { captured: 0, skipped: 0, failed: [] };

  const targets = (await posts.analyticsAttempts(new Date(now.getTime() - TRACKED_DAYS * 86_400_000)))
    .filter(({ platform }) => adapters[platform].capabilities.analytics);
  if (signal?.aborted) return { captured: 0, skipped: 0, failed: [] };
  const outcomes: CaptureResult[] = targets.map(() => ({ captured: 0, skipped: 0, failed: [] }));

  const captureTarget = async ({ postId, platform, externalPostId, accountId }: typeof targets[number]): Promise<CaptureResult> => {
    const outcome: CaptureResult = { captured: 0, skipped: 0, failed: [] };
    if (recent.has(targetKey({ postId, platform }))) {
      outcome.skipped++;
      return outcome;
    }
    const target = { postId, platform };
    const token = randomUUID();
    let claimed: boolean;
    try {
      claimed = await analytics.claim(target, {
        minAgeMs,
        token,
        leaseMs: CAPTURE_CLAIM_LEASE_MS,
      });
    } catch (error) {
      if (!signal?.aborted) {
        outcome.failed.push({ postId, platform, error: redactSecrets(error instanceof Error ? error.message : "Analytics claim failed") });
      }
      return outcome;
    }
    if (!claimed) {
      if (!signal?.aborted) outcome.skipped++;
      return outcome;
    }
    if (signal?.aborted) {
      await analytics.releaseClaim(target, token).catch(() => {});
      return outcome;
    }

    const renewals = new Set<Promise<unknown>>();
    const heartbeat = setInterval(() => {
      if (signal?.aborted) return;
      let renewal: Promise<unknown>;
      try {
        renewal = Promise.resolve(analytics.renewClaim(target, token, CAPTURE_CLAIM_LEASE_MS))
          .catch(() => undefined);
      } catch {
        return;
      }
      renewals.add(renewal);
      void renewal.then(() => renewals.delete(renewal));
    }, Math.max(1_000, Math.floor(CAPTURE_CLAIM_LEASE_MS / 3)));
    heartbeat.unref();
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    try {
      if (signal?.aborted) throw signal.reason;
      const cancelled = Symbol("analytics capture cancelled");
      const cancellation = signal && new Promise<typeof cancelled>((resolve) => {
        abortListener = () => {
          const error = signal.reason instanceof Error ? signal.reason : new Error("Analytics capture cancelled");
          clearInterval(heartbeat);
          controller.abort(error);
          resolve(cancelled);
        };
        signal.addEventListener("abort", abortListener, { once: true });
      });
      const request = options.fetchMetrics(platform, externalPostId, accountId, controller.signal);
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error(`Analytics request timed out after ${fetchTimeoutMs} ms`);
          controller.abort(error);
          reject(error);
        }, fetchTimeoutMs);
      });
      const pending: Promise<Metrics | undefined>[] = [request, deadline];
      const outcomeOrCancellation = await Promise.race([...pending, ...(cancellation ? [cancellation] : [])]);
      if (outcomeOrCancellation === cancelled) {
        return outcome;
      }
      const metrics = outcomeOrCancellation;
      if (!metrics) {
        outcome.skipped++;
        return outcome;
      }
      if (signal?.aborted) return outcome;
      if (!await analytics.addClaimed(
        { postId, platform, externalPostId, metrics, ...(accountId ? { accountId } : {}) },
        token,
        CAPTURE_CLAIM_LEASE_MS,
      )) {
        outcome.skipped++;
        return outcome;
      }
      outcome.captured++;
    } catch (error) {
      if (!signal?.aborted) {
        outcome.failed.push({ postId, platform, error: redactSecrets(error instanceof Error ? error.message : "Analytics request failed") });
        // The post may be gone, or storage down; the other posts still get their turn.
        await analytics.addFailureClaimed(target, token, CAPTURE_CLAIM_LEASE_MS).catch(() => false);
      }
    } finally {
      if (timeout) clearTimeout(timeout);
      if (abortListener) signal?.removeEventListener("abort", abortListener);
      clearInterval(heartbeat);
      await Promise.allSettled([...renewals]);
      await analytics.releaseClaim(target, token).catch(() => {});
    }
    return outcome;
  };

  let nextTarget = 0;
  const worker = async () => {
    while (!signal?.aborted) {
      const index = nextTarget++;
      if (index >= targets.length) return;
      outcomes[index] = await captureTarget(targets[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxConcurrency, targets.length) }, () => worker()));
  return outcomes.reduce<CaptureResult>((result, outcome) => {
    result.captured += outcome.captured;
    result.skipped += outcome.skipped;
    result.failed.push(...outcome.failed);
    return result;
  }, { captured: 0, skipped: 0, failed: [] });
}

export const snapshotsCsv = (snapshots: (Snapshot & { text: string })[]) =>
  formatCsv([
    ["captured_at", "platform", "post_id", "platform_post_id", "text", "impressions", "engagements", "likes", "comments"],
    ...snapshots.map(({ capturedAt, platform, postId, externalPostId, text, metrics }) => [
      capturedAt, platform, postId, externalPostId, text, metrics.impressions, metrics.engagements, metrics.likes, metrics.comments,
    ]),
  ]);
