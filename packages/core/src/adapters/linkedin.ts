import type { DownloadedMedia } from "../download.js";
import { PlatformApiError } from "../http.js";
import type { MediaAttachment, MediaKind } from "../types.js";
import { maxDownloadBytes, requireExternalId, type AdapterContext, type PlatformSpec } from "./base.js";

const API = "https://api.linkedin.com";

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
const MAX_SINGLE_VIDEO_UPLOAD_BYTES = 200_000_000 - 1;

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
    const maxBytes = kind === "video" ? Math.min(remaining, MAX_SINGLE_VIDEO_UPLOAD_BYTES) : remaining;
    const file = await ctx.download(url, { maxBytes });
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
  const registered = await ctx.request<RegisteredUpload>(`${API}/v2/assets?action=registerUpload`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0" },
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
  assertLinkedInUrl(upload.uploadUrl);
  const response = await ctx.fetch(upload.uploadUrl, {
    method: "PUT",
    redirect: "error",
    headers: {
      "Content-Type": file.contentType ?? "application/octet-stream",
      ...upload.headers,
      Authorization: ["Bearer", ctx.token.accessToken].join(" "),
    },
    body: file.bytes,
  });
  if (!response.ok) throw new PlatformApiError("linkedin", response.status, await response.text());
  return asset;
}

/** Video recipes are asynchronous. Poll at a bounded cadence and never share a failed asset. */
async function waitForAsset(ctx: AdapterContext, asset: string): Promise<void> {
  for (let attempt = 0; attempt < ASYNC_STATUS_ATTEMPTS; attempt++) {
    const response = await ctx.request<AssetStatus>(`${API}/v2/assets/${encodeURIComponent(asset)}?fields=status,recipes`);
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
      await new Promise((resolve) => setTimeout(resolve, ASYNC_STATUS_DELAY_MS));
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
    const files = await downloadAll(ctx, post.media);
    const assets: Record<string, unknown>[] = [];
    for (const [index, { kind, altText }] of post.media.entries()) {
      const media = await uploadAsset(ctx, author, kind, files[index]!);
      if (kind === "video") await waitForAsset(ctx, media);
      assets.push({ status: "READY", media, ...(altText ? { description: { text: altText } } : {}) });
    }
    const created = await ctx.request<{ id: string }>(`${API}/v2/ugcPosts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Restli-Protocol-Version": "2.0.0" },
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
