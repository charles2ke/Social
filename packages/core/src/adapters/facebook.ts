import { requireExternalId, type AdapterContext, type PlatformSpec } from "./base.js";
import { GRAPH_API, insightValue, metaOAuth, type GraphInsights } from "./meta.js";

const graphPost = <T>(ctx: AdapterContext, path: string, body: Record<string, unknown>) =>
  ctx.request<T>(`${GRAPH_API}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * Publishes to a Facebook Page via the Graph API. Images and videos become
 * native media: Facebook fetches each one from its public URL.
 */
export const facebookSpec: PlatformSpec = {
  id: "facebook",
  capabilities: { text: true, image: true, video: true, schedule: true, analytics: true },
  mediaConstraints: { maxAttachments: 10, maxVideos: 1, allowsMixedKinds: false },
  textConstraints: { maxLength: 63206 },
  oauth: metaOAuth(["pages_show_list", "pages_manage_posts", "pages_read_engagement", "read_insights"]),
  async getProfile(ctx) {
    // Publishing targets a Page feed, so the connected identity must be the Page the
    // user administers — not the /me user id that authorized the app. Publishing
    // also requires the Page token returned alongside that Page.
    const pages = await ctx.request<{ data?: { id: string; name?: string; access_token?: string }[] }>(
      `${GRAPH_API}/me/accounts?fields=id,name,access_token`,
    );
    const preferred = ctx.env.FACEBOOK_PAGE_ID;
    const page = preferred ? pages.data?.find((candidate) => candidate.id === preferred) : pages.data?.[0];
    if (!page) {
      throw new Error(
        preferred
          ? `The authorized account does not manage a Facebook Page with id ${preferred}`
          : "The authorized account manages no Facebook Page — publishing requires one",
      );
    }
    if (!page.access_token) throw new Error(`Facebook Page ${page.id} did not return a Page access token`);
    return {
      id: page.id,
      name: page.name ?? page.id,
      accessToken: page.access_token,
    };
  },
  async publish(ctx, post) {
    const pageId = encodeURIComponent(requireExternalId(ctx));
    const published = (id: string) => ({ platformPostId: id, url: `https://www.facebook.com/${id}`, publishedAt: new Date() });
    const [first, ...others] = post.media;
    if (first?.kind === "video") {
      const video = await graphPost<{ id: string }>(ctx, `${pageId}/videos`, { file_url: first.url, description: post.text });
      return published(video.id);
    }
    const altText = (image: { altText?: string }) => (image.altText ? { alt_text_custom: image.altText } : {});
    if (first && !others.length) {
      // `id` is the photo; `post_id` is the feed story that analytics are reported for.
      const photo = await graphPost<{ id: string; post_id?: string }>(ctx, `${pageId}/photos`, { url: first.url, caption: post.text, ...altText(first) });
      return published(photo.post_id ?? photo.id);
    }
    // Several images are uploaded unpublished, then attached to a single feed post.
    const attached: { media_fbid: string }[] = [];
    for (const image of post.media) {
      const photo = await graphPost<{ id: string }>(ctx, `${pageId}/photos`, { url: image.url, published: false, ...altText(image) });
      attached.push({ media_fbid: photo.id });
    }
    const created = await graphPost<{ id: string }>(ctx, `${pageId}/feed`, {
      message: post.text,
      ...(attached.length ? { attached_media: attached } : {}),
    });
    return published(created.id);
  },
  async getAnalytics(ctx, ref) {
    const id = encodeURIComponent(ref.platformPostId);
    // Feed posts are `<page>_<post>`. A bare id is a video (or photo), which post insights do not cover.
    const isFeedPost = ref.platformPostId.includes("_");
    const [insights, summary] = await Promise.all([
      isFeedPost ? ctx.request<GraphInsights>(`${GRAPH_API}/${id}/insights?metric=post_impressions,post_engaged_users`) : {},
      ctx.request<{ likes?: { summary?: { total_count?: number } }; comments?: { summary?: { total_count?: number } } }>(
        `${GRAPH_API}/${id}?fields=likes.summary(true),comments.summary(true)`,
      ),
    ]);
    return {
      impressions: insightValue(insights, "post_impressions"),
      engagements: insightValue(insights, "post_engaged_users"),
      likes: summary.likes?.summary?.total_count,
      comments: summary.comments?.summary?.total_count,
    };
  },
};
