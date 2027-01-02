import { apiUrl } from "./config";
import type { MediaAttachment } from "./media";
import { clearSession, sessionToken } from "./session";

/** Mirrors `StoredPost` in apps/api/src/posts.ts. */
export type PostStatus = "draft" | "scheduled" | "publishing" | "published" | "failed" | "cancelled";
export type PostAttempt = { platform: string; status: string; externalPostId?: string; error?: string; completedAt?: string; accountId?: string };
/** The decision on current content; any content change drops it. `submissionId` identifies the reviewed revision. */
export type Approval = { status: "pending" | "approved" | "rejected"; by: string; at: string; submissionId: string; note?: string };
export type PostEvent = { actor: string; actorId?: string; action: string; detail?: string; createdAt: string };
export type StoredPost = {
  id: string;
  text: string;
  media: MediaAttachment[];
  platforms: string[];
  /** Text that replaces `text` on individual platforms. */
  platformOverrides?: Record<string, { text: string }>;
  status: PostStatus;
  scheduledFor?: string;
  nextAttemptAt?: string;
  createdAt: string;
  lastError?: string;
  approval?: Approval;
  /** One entry per platform the post was sent to; `pending` means the outcome was never confirmed. */
  attempts?: PostAttempt[];
};
export type PublishResult = { platform: string; status: "published" | "failed"; url?: string; error?: string };
export type PublishNowResponse = { post: StoredPost; results: PublishResult[] };

/** Draft, scheduled and failed posts can still be edited, published or cancelled; the rest are in flight or done. */
export const isEditable = (status: PostStatus) => status === "draft" || status === "scheduled" || status === "failed";

export const statusMeta: Record<PostStatus, { label: string; className: string }> = {
  draft: { label: "Draft", className: "" },
  scheduled: { label: "Scheduled", className: "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-300" },
  publishing: { label: "Publishing", className: "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300" },
  published: { label: "Published", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300" },
  failed: { label: "Failed", className: "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300" },
  cancelled: { label: "Cancelled", className: "opacity-70" },
};

export const approvalMeta: Record<Approval["status"], { label: string; className: string }> = {
  pending: { label: "Awaiting approval", className: statusMeta.publishing.className },
  approved: { label: "Approved", className: statusMeta.published.className },
  rejected: { label: "Changes requested", className: statusMeta.failed.className },
};

export const formatDate = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** `datetime-local` needs a local `YYYY-MM-DDTHH:mm` value, not the UTC string `toISOString()` returns. */
export function toLocalInputValue(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

export const attemptFor = (post: StoredPost, platform: string) => post.attempts?.find((attempt) => attempt.platform === platform);

/**
 * The platforms publishing now would send to. The API skips those that
 * already succeeded, and never resends one whose outcome is unconfirmed.
 */
export const remainingPlatforms = (post: StoredPost) =>
  post.platforms.filter((platform) => !["success", "pending"].includes(attemptFor(post, platform)?.status ?? ""));

/** A problem in an imported CSV file; `row` is the line in the file, counting the header as 1. */
export type RowError = { row: number; column?: string; message: string };

/** A non-2xx API reply, carrying the API's message and, for a 409, the post as it currently is. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly post?: StoredPost,
    readonly errors?: RowError[],
  ) {
    super(message);
  }
}

type CallOptions = { method?: "GET" | "POST"; body?: unknown; signal?: AbortSignal };

async function request(path: string, init: CallOptions): Promise<Response> {
  const hasBody = init.body !== undefined;
  const token = sessionToken();
  const response = await fetch(`${apiUrl}${path}`, {
    method: init.method ?? (hasBody ? "POST" : "GET"),
    headers: {
      Accept: "application/json",
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    signal: init.signal,
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status === 401) {
      // Unless a newer session was stored while this request was in flight.
      if (sessionToken() === token) clearSession();
      throw new ApiError("Your session has ended. Sign in and try again.", 401);
    }
    const error = body as { error?: string; post?: StoredPost; errors?: RowError[] } | undefined;
    throw new ApiError(error?.error ?? `Request failed (${response.status})`, response.status, error?.post, error?.errors);
  }
  return response;
}

/**
 * Calls the API with an optional JSON body and the signed-in session, throwing
 * `ApiError` for an error reply. A 401 drops the session, which brings back
 * the sign-in form.
 */
export async function callApi<T>(path: string, init: CallOptions = {}): Promise<T> {
  const response = await request(path, init);
  return (await response.json().catch(() => undefined)) as T;
}

/** Saves an API file. A plain link could not send the session, so it is fetched first. */
export async function downloadFile(path: string, filename: string): Promise<void> {
  const url = URL.createObjectURL(await (await request(path, {})).blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export const errorMessage = (error: unknown) => (error instanceof ApiError ? error.message : "Could not reach the API");
