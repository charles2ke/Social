import type { DownloadedMedia } from "../download.js";
import { PlatformApiError } from "../http.js";
import type { MediaAttachment, MediaKind } from "../types.js";
import { maxDownloadBytes, requireExternalId, type AdapterContext, type PlatformSpec } from "./base.js";

const API = "https://api.linkedin.com";
const LINKEDIN_VERSION = "202611";

const UPLOAD_MECHANISM = "com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest";
type RegisteredUpload = {
  value?: { asset?: string; uploadMechanism?: { [UPLOAD_MECHANISM]?: { uploadUrl?: string; headers?: Record<string, string> } } };
};

type AssetStatus = {
  status?: string;
  value?: { status?: string; recipes?: { status?: string }[] };
  recipes?: { status?: string }[];
};

const READY_STATUSES = new Set(["AVAILABLE"]);
const FAILED_STATUSES = new Set(["FAILED", "PROCESSING_FAILED", "CLIENT_ERROR", "ERROR"]);
const BLOCKED_ASSET_STATUSES = new Set(["BLOCKED", "ABANDONED"]);
const ASYNC_STATUS_ATTEMPTS = 30;
const ASYNC_STATUS_DELAY_MS = 10_000;
const MEDIA_PREPARATION_DEADLINE_MS = 4 * 60_000;
const MAX_SINGLE_VIDEO_UPLOAD_BYTES = 200_000_000 - 1;
const ASSET_URN = /^urn:li:digitalmediaAsset:([A-Za-z0-9_-]+)$/;

function assetKey(asset: string): string {
  const match = ASSET_URN.exec(asset);
  if (!match) throw new Error("LinkedIn returned an invalid media asset URN");
  return match[1]!;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function awaitWithSignal<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) {
    void pending.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
    if (signal.aborted) onAbort();
  });
}

function mediaPreparationContext(ctx: AdapterContext): { context: AdapterContext; finish: () => void } {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(`LinkedIn media preparation exceeded its ${MEDIA_PREPARATION_DEADLINE_MS} ms deadline`)),
    MEDIA_PREPARATION_DEADLINE_MS,
  );
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
  const context: AdapterContext = {
    ...ctx,
    signal,
    fetch: (url, init = {}) => awaitWithSignal(ctx.fetch(url, { ...init, signal }), signal),
    download: (url, options) => awaitWithSignal(ctx.download(url, { ...options, signal }), signal),
    request: (url, init = {}) => awaitWithSignal(ctx.request(url, { ...init, signal }), signal),
  };
  return { context, finish: () => clearTimeout(timer) };
}

const uploadableType: Record<MediaKind, RegExp> = {
  image: /^(image\/|application\/octet-stream|binary\/octet-stream)/i,
  video: /^(video\/|application\/octet-stream|binary\/octet-stream)/i,
};

/** The upload request carries the member's token, so it only ever goes to LinkedIn itself. */
function assertLinkedInUrl(value: string): void {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== "https:" || !url.hostname.endsWith(".linkedin.com")) throw new Error("LinkedIn returned an unexpected upload URL");
}

/** Downloads every asset before anything is registered, sharing one size budget because they are all held in memory. */
async function downloadAll(ctx: AdapterContext, media: MediaAttachment[]): Promise<DownloadedMedia[]> {
  let remaining = maxDownloadBytes(ctx.env);
  const files: DownloadedMedia[] = [];
  for (const { url, kind } of media) {
    throwIfAborted(ctx.signal);
    const maxBytes = kind === "video" ? Math.min(remaining, MAX_SINGLE_VIDEO_UPLOAD_BYTES) : remaining;
    const file = await ctx.download(url, { maxBytes, signal: ctx.signal });
    throwIfAborted(ctx.signal);
    if (file.contentType && !uploadableType[kind].test(file.contentType)) {
      throw new Error(`The media to upload is not ${kind === "image" ? "an image" : "a video"} (content-type ${file.contentType.slice(0, 100)})`);
    }
    remaining -= file.bytes.byteLength;
    files.push(file);
  }
  return files;
}

/** Registers an upload, sends the bytes and returns the asset URN to share. */
async function uploadAsset(ctx: AdapterContext, owner: string, kind: MediaKind, file: DownloadedMedia): Promise<string> {
  const registered = await ctx.request<RegisteredUpload>(`${API}/rest/assets?action=registerUpload`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0", "Linkedin-Version": LINKEDIN_VERSION },
    body: JSON.stringify({
      registerUploadRequest: {
        recipes: [`urn:li:digitalmediaRecipe:feedshare-${kind}`],
        owner,
        serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
        ...(kind === "image" ? { supportedUploadMechanism: ["SYNCHRONOUS_UPLOAD"] } : {}),
      },
    }),
  });
  const asset = registered.value?.asset;
  const upload = registered.value?.uploadMechanism?.[UPLOAD_MECHANISM];
  if (!asset || !upload?.uploadUrl) throw new Error("LinkedIn did not return an upload URL");
  assetKey(asset);
  assertLinkedInUrl(upload.uploadUrl);
  throwIfAborted(ctx.signal);
  const response = await ctx.fetch(upload.uploadUrl, {
    method: "PUT",
    redirect: "error",
    signal: ctx.signal,
    headers: {
      "Content-Type": file.contentType ?? "application/octet-stream",
      ...upload.headers,
      Authorization: ["Bearer", ctx.token.accessToken].join(" "),
    },
    body: file.bytes,
  });
  if (!response.ok) throw new PlatformApiError("linkedin", response.status, await awaitWithSignal(response.text(), ctx.signal));
  // Upload responses are often empty; cancel rather than buffer any provider
  // response body, which can otherwise keep the connection occupied.
  if (response.body) {
    try {
      await awaitWithSignal(response.body.cancel(), ctx.signal);
    } catch {
      // The upload result remains successful if the response stream already closed.
    }
  }
  return asset;
}

/** Video recipes are asynchronous. Poll at a bounded cadence and never share a failed asset. */
async function waitForAsset(ctx: AdapterContext, asset: string): Promise<void> {
  const key = assetKey(asset);
  for (let attempt = 0; attempt < ASYNC_STATUS_ATTEMPTS; attempt++) {
    throwIfAborted(ctx.signal);
    const response = await ctx.request<AssetStatus>(
      `${API}/rest/assets/${encodeURIComponent(key)}?fields=mediaArtifacts,recipes,id,status`,
      { headers: { "X-Restli-Protocol-Version": "2.0.0", "Linkedin-Version": LINKEDIN_VERSION } },
    );
    const status = response.value ?? response;
    // The asset's ALLOWED flag controls serving; AVAILABLE belongs to its recipes.
    const assetStatus = status.status?.toUpperCase();
    const statuses = (status.recipes ?? []).map((recipe) => recipe.status?.toUpperCase() ?? "");
    if (assetStatus && BLOCKED_ASSET_STATUSES.has(assetStatus)) {
      throw new Error(`LinkedIn media asset ${asset} cannot be served (${assetStatus})`);
    }
    if (statuses.some((value) => FAILED_STATUSES.has(value))) {
      throw new Error(`LinkedIn media asset ${asset} failed processing (${statuses.join(", ")})`);
    }
    if ((!assetStatus || assetStatus === "ALLOWED") && statuses.length && statuses.every((value) => READY_STATUSES.has(value))) return;
    if (attempt + 1 < ASYNC_STATUS_ATTEMPTS) {
      await delay(ASYNC_STATUS_DELAY_MS, ctx.signal);
    }
  }
  throw new Error(`LinkedIn media asset ${asset} did not become ready after bounded processing checks`);
}

/** LinkedIn member posting via UGC Posts; analytics is limited to social actions. */
export const linkedinSpec: PlatformSpec = {
  id: "linkedin",
  capabilities: { text: true, image: true, video: true, schedule: true, analytics: true },
  // LinkedIn posts carry up to 9 images or a single video, never both.
  mediaConstraints: { maxAttachments: 9, maxVideos: 1, allowsMixedKinds: false },
  textConstraints: { maxLength: 3000 },
  oauth: {
    authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization",
    tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
    scopes: ["openid", "profile", "w_member_social"],
    clientIdEnv: "LINKEDIN_CLIENT_ID",
    clientSecretEnv: "LINKEDIN_CLIENT_SECRET",
    refreshable: true,
  },
  async getProfile(ctx) {
    const me = await ctx.request<{ sub: string; name?: string; picture?: string }>(`${API}/v2/userinfo`);
    return { id: me.sub, name: me.name ?? me.sub, avatarUrl: me.picture };
  },
  async publish(ctx, post) {
    const author = `urn:li:person:${requireExternalId(ctx)}`;
    const assets: Record<string, unknown>[] = [];
    const preparation = mediaPreparationContext(ctx);
    try {
      const { context } = preparation;
      const files = await downloadAll(context, post.media);
      for (const [index, { kind, altText }] of post.media.entries()) {
        const media = await uploadAsset(context, author, kind, files[index]!);
        if (kind === "video") await waitForAsset(context, media);
        assets.push({ status: "READY", media, ...(altText ? { description: { text: altText } } : {}) });
      }
      throwIfAborted(context.signal);
    } finally {
      preparation.finish();
    }
    throwIfAborted(ctx.signal);
    const created = await ctx.request<{ id: string }>(`${API}/v2/ugcPosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0" },
      // Once UGC creation starts an abort could leave the result unknown and
      // make a retry duplicate the post. The preparation deadline ends first.
      signal: null,
      body: JSON.stringify({
        author,
        lifecycleState: "PUBLISHED",
        specificContent: {
          "com.linkedin.ugc.ShareContent": {
            shareCommentary: { text: post.text },
            shareMediaCategory: post.media[0]?.kind.toUpperCase() ?? "NONE",
            ...(assets.length ? { media: assets } : {}),
          },
        },
        visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" },
      }),
    });
    return {
      platformPostId: created.id,
      url: `https://www.linkedin.com/feed/update/${created.id}`,
      publishedAt: new Date(),
    };
  },
  async getAnalytics(ctx, ref) {
    const actions = await ctx.request<{
      likesSummary?: { totalLikes?: number };
      commentsSummary?: { totalFirstLevelComments?: number };
    }>(`${API}/v2/socialActions/${encodeURIComponent(ref.platformPostId)}`);
    return {
      likes: actions.likesSummary?.totalLikes,
      comments: actions.commentsSummary?.totalFirstLevelComments,
    };
  },
};
