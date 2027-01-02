"use client";
import { useEffect, useState } from "react";
import { CheckIcon, XIcon } from "../icons";
import { safeUrl } from "../media";
import { platformMeta } from "../platforms";
import { approvalMeta, callApi, errorMessage, formatDate, isEditable, type Approval, type PostEvent, type StoredPost } from "../posts";

export function ApprovalBadge({ approval }: { approval?: Approval }) {
  if (!approval) return null;
  const meta = approvalMeta[approval.status];
  return <span className={`badge ${meta.className}`}>{meta.label}</span>;
}

/** Shows a pending post's full content and the decision buttons, or the note left with a rejection. */
export function ApprovalPanel({ post, busy, canReview, onReview }: {
  post: StoredPost;
  busy: boolean;
  canReview: boolean;
  onReview: (decision: "approve" | "reject", note: string) => void;
}) {
  const [note, setNote] = useState("");
  const { approval } = post;
  if (approval?.status === "rejected") {
    return (
      <p className="rounded-xl border border-edge bg-surface-muted p-3 text-sm">
        <span className="font-medium">{approval.by} asked for changes</span>
        {approval.note ? <span className="whitespace-pre-wrap break-words">: {approval.note}</span> : "."}
      </p>
    );
  }
  if (approval?.status !== "pending" || !isEditable(post.status)) return null;
  return (
    <section className="space-y-3 rounded-xl border border-edge bg-surface-muted p-3 text-sm" aria-label="Approval">
      <p className="text-ink-muted">
        Submitted by {approval.by} on {formatDate(approval.at)}.
      </p>
      {Object.entries(post.platformOverrides ?? {}).map(([platform, { text }]) => (
        <div key={platform}>
          <p className="font-medium">{platformMeta(platform).label} text</p>
          <p className="whitespace-pre-wrap break-words">{text}</p>
        </div>
      ))}
      {post.media.length > 0 ? (
        <ul className="space-y-1" aria-label="Attachments">
          {post.media.map((item) => (
            <li key={item.url} className="break-all">
              <span className="badge">{item.kind}</span>{" "}
              <a href={safeUrl(item.url)} target="_blank" rel="noreferrer" className="text-brand underline-offset-2 hover:underline">
                {item.url}
              </a>{" "}
              <span className="text-ink-muted">{item.altText ? `Alt text: ${item.altText}` : "No alt text"}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {canReview ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 basis-60 font-medium">
            Note (optional)
            <input type="text" value={note} maxLength={1000} onChange={(event) => setNote(event.target.value)} className="field mt-1 bg-surface font-normal" />
          </label>
          <button type="button" className="btn-primary px-3 py-2 text-xs" disabled={busy} onClick={() => onReview("approve", note)}>
            <CheckIcon width={14} height={14} /> Approve
          </button>
          <button type="button" className="btn-ghost px-3 py-2 text-xs" disabled={busy} onClick={() => onReview("reject", note)}>
            <XIcon width={14} height={14} /> Request changes
          </button>
        </div>
      ) : null}
    </section>
  );
}

const actionLabels: Record<string, string> = {
  created: "created the post",
  edited: "edited the post",
  submitted: "submitted it for approval",
  approved: "approved it",
  rejected: "asked for changes",
  scheduled: "scheduled it",
  publish_requested: "published it now",
  cancelled: "cancelled it",
};

/** Times inside a detail are stored in UTC; show them like every other time. */
const localTimes = (detail: string) => detail.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (iso) => formatDate(iso));

/** The post's audit trail, loaded when it is opened and reloaded when the post changes. */
export function PostHistory({ post }: { post: StoredPost }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<PostEvent[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const version = JSON.stringify(post);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    callApi<PostEvent[]>(`/posts/${encodeURIComponent(post.id)}/events`, { signal: controller.signal })
      .then((list) => { setEvents(list); setError(undefined); })
      .catch((caught) => { if (!controller.signal.aborted) setError(errorMessage(caught)); });
    return () => controller.abort();
  }, [open, post.id, version]);

  return (
    <details className="text-xs text-ink-muted" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">History</summary>
      {error ? <p className="mt-2 text-rose-500">{error}</p> : events === undefined ? <p className="mt-2">Loading…</p> : events.length === 0 ? <p className="mt-2">Nothing recorded for this post.</p> : (
        <ol className="mt-2 space-y-1" aria-label="History">
          {events.map((event, index) => (
            <li key={index} className="break-words">
              <time dateTime={event.createdAt}>{formatDate(event.createdAt)}</time> — <span title={event.actorId} className="font-medium text-ink">{event.actor}</span>{" "}
              {actionLabels[event.action] ?? event.action}
              {event.detail ? ` (${localTimes(event.detail)})` : ""}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
