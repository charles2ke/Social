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
  /** Remembers a failed capture so it isn't retried straight away. */
  addFailure(target: Target): Promise<void>;
  /** Targets with a snapshot or a failed capture in the range, both ends inclusive. */
  attempted(from: Date, to: Date): Promise<Target[]>;
  /** Oldest first, both ends inclusive. */
  list(filter: SnapshotFilter): Promise<Snapshot[]>;
}

const targetKey = ({ postId, platform }: Target) => `${platform}:${postId}`;

export function createMemoryAnalyticsRepository(): AnalyticsRepository {
  const snapshots: Snapshot[] = [];
  const failures: (Target & { at: number })[] = [];
  const within = (at: number, from: Date, to: Date) => at >= from.getTime() && at <= to.getTime();
  return {
    async add({ postId, platform, externalPostId, metrics }) {
      snapshots.push({ postId, platform, externalPostId, metrics, capturedAt: new Date().toISOString() });
    },
    async addFailure({ postId, platform }) {
      failures.push({ postId, platform, at: Date.now() });
    },
    async attempted(from, to) {
      return [
        ...snapshots.filter(({ capturedAt }) => within(Date.parse(capturedAt), from, to)),
        ...failures.filter(({ at }) => within(at, from, to)),
      ].map(({ postId, platform }) => ({ postId, platform }));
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
    // A failure is a row without an external post id, which `list` leaves out.
    async addFailure({ postId, platform }) {
      await prisma.analyticsSnapshot.create({ data: { postId, platform: toPlatformEnum(platform), metrics: {} } });
    },
    async attempted(from, to) {
      const rows = await prisma.analyticsSnapshot.findMany({
        where: { capturedAt: { gte: from, lte: to }, postId: { not: null } },
        select: { postId: true, platform: true },
      });
      return rows.map((row) => ({ postId: row.postId!, platform: row.platform.toLowerCase() as PlatformId }));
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

/** Stores the current analytics of every recently published post; one platform failing never stops the others. */
export async function captureSnapshots(options: {
  posts: Pick<PostRepository, "analyticsAttempts">;
  analytics: AnalyticsRepository;
  /** `accountId` is the account that published. Resolves to undefined when that account can't be used (disconnected, or unrecorded when live). */
  fetchMetrics: (platform: PlatformId, externalPostId: string, accountId?: string) => Promise<Metrics | undefined>;
  /** Posts captured, or tried and failed, more recently than this are left alone. */
  minAgeMs: number;
  now?: Date;
}): Promise<CaptureResult> {
  const { posts, analytics, minAgeMs } = options;
  const now = options.now ?? new Date();
  const recent = new Set((await analytics.attempted(new Date(now.getTime() - minAgeMs), now)).map(targetKey));

  const result: CaptureResult = { captured: 0, skipped: 0, failed: [] };
  for (const { postId, platform, externalPostId, accountId } of await posts.analyticsAttempts(new Date(now.getTime() - TRACKED_DAYS * 86_400_000))) {
    if (!adapters[platform].capabilities.analytics) continue;
    if (recent.has(targetKey({ postId, platform }))) {
      result.skipped++;
      continue;
    }
    try {
      const metrics = await options.fetchMetrics(platform, externalPostId, accountId);
      if (!metrics) {
        result.skipped++;
        continue;
      }
      await analytics.add({ postId, platform, externalPostId, metrics, ...(accountId ? { accountId } : {}) });
      result.captured++;
    } catch (error) {
      result.failed.push({ postId, platform, error: redactSecrets(error instanceof Error ? error.message : "Analytics request failed") });
      // The post may be gone, or storage down; the other posts still get their turn.
      await analytics.addFailure({ postId, platform }).catch(() => {});
    }
  }
  return result;
}

export const snapshotsCsv = (snapshots: (Snapshot & { text: string })[]) =>
  formatCsv([
    ["captured_at", "platform", "post_id", "platform_post_id", "text", "impressions", "engagements", "likes", "comments"],
    ...snapshots.map(({ capturedAt, platform, postId, externalPostId, text, metrics }) => [
      capturedAt, platform, postId, externalPostId, text, metrics.impressions, metrics.engagements, metrics.likes, metrics.comments,
    ]),
  ]);
