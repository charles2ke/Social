import { adapters, redactSecrets, type Metrics, type PlatformId } from "@social/core";
import { formatCsv } from "./csv.js";
import { stringEnv } from "./env.js";
import type { PostRepository } from "./posts.js";

export type Snapshot = { postId: string; platform: PlatformId; externalPostId: string; metrics: Metrics; capturedAt: string };
export type SnapshotFilter = { from: Date; to: Date; platform?: PlatformId; postId?: string };

export interface AnalyticsRepository {
  add(snapshot: Omit<Snapshot, "capturedAt"> & { accountId?: string }): Promise<void>;
  /** Oldest first, both ends inclusive. */
  list(filter: SnapshotFilter): Promise<Snapshot[]>;
}

export function createMemoryAnalyticsRepository(): AnalyticsRepository {
  const snapshots: Snapshot[] = [];
  return {
    async add({ postId, platform, externalPostId, metrics }) {
      snapshots.push({ postId, platform, externalPostId, metrics, capturedAt: new Date().toISOString() });
    },
    async list({ from, to, platform, postId }) {
      return snapshots.filter((snapshot) => {
        const at = Date.parse(snapshot.capturedAt);
        return at >= from.getTime() && at <= to.getTime() && (!platform || snapshot.platform === platform) && (!postId || snapshot.postId === postId);
      });
    },
  };
}

type PrismaModule = typeof import("@social/db");
type PrismaClient = ReturnType<PrismaModule["getPrismaClient"]>;

export async function createPrismaAnalyticsRepository(options: { prisma?: PrismaClient } = {}): Promise<AnalyticsRepository> {
  const { getPrismaClient }: PrismaModule = await import("@social/db");
  const prisma = options.prisma ?? getPrismaClient();
  const toPlatformEnum = (platform: PlatformId) => platform.toUpperCase() as Uppercase<PlatformId>;
  return {
    async add({ postId, platform, externalPostId, metrics, accountId }) {
      await prisma.analyticsSnapshot.create({
        data: { postId, platform: toPlatformEnum(platform), externalPostId, accountId: accountId ?? null, metrics: { ...metrics } },
      });
    },
    async list({ from, to, platform, postId }) {
      const rows = await prisma.analyticsSnapshot.findMany({
        where: { capturedAt: { gte: from, lte: to }, postId: postId ?? { not: null }, ...(platform ? { platform: toPlatformEnum(platform) } : {}) },
        orderBy: { capturedAt: "asc" },
      });
      return rows.flatMap((row) =>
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
  /** Posts whose latest snapshot is recent enough. */
  skipped: number;
  failed: { postId: string; platform: PlatformId; error: string }[];
};

/** Older posts barely change, so polling them would only spend the platforms' API quota. */
const TRACKED_DAYS = 30;

/** Stores the current analytics of every recently published post; one platform failing never stops the others. */
export async function captureSnapshots(options: {
  posts: PostRepository;
  analytics: AnalyticsRepository;
  fetchMetrics: (platform: PlatformId, externalPostId: string) => Promise<Metrics>;
  accountIdFor?: (platform: PlatformId) => Promise<string | undefined>;
  /** Posts captured more recently than this are left alone. */
  minAgeMs: number;
  now?: Date;
}): Promise<CaptureResult> {
  const { posts, analytics, minAgeMs } = options;
  const now = options.now ?? new Date();
  const since = now.getTime() - TRACKED_DAYS * 86_400_000;
  const key = (postId: string, platform: PlatformId) => `${platform}:${postId}`;
  const recent = new Set((await analytics.list({ from: new Date(now.getTime() - minAgeMs), to: now })).map(({ postId, platform }) => key(postId, platform)));

  const result: CaptureResult = { captured: 0, skipped: 0, failed: [] };
  for (const post of await posts.list()) {
    if (Date.parse(post.scheduledFor ?? post.createdAt) < since) continue;
    for (const { platform, status, externalPostId } of post.attempts ?? []) {
      if (status !== "success" || !externalPostId || !adapters[platform].capabilities.analytics) continue;
      if (recent.has(key(post.id, platform))) {
        result.skipped++;
        continue;
      }
      try {
        const metrics = await options.fetchMetrics(platform, externalPostId);
        const accountId = await options.accountIdFor?.(platform);
        await analytics.add({ postId: post.id, platform, externalPostId, metrics, ...(accountId ? { accountId } : {}) });
        result.captured++;
      } catch (error) {
        result.failed.push({ postId: post.id, platform, error: redactSecrets(error instanceof Error ? error.message : "Analytics request failed") });
      }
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
