"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useViewer } from "../components/viewer";
import { PlatformIcon, RefreshIcon } from "../icons";
import { platformMeta, publishablePlatformIds } from "../platforms";
import { ApiError, callApi, downloadFile, errorMessage, formatDate } from "../posts";

const metrics = ["impressions", "engagements", "likes", "comments"] as const;
type Metric = (typeof metrics)[number];
type Snapshot = { postId: string; platform: string; externalPostId: string; text?: string; metrics: Partial<Record<Metric, number>>; capturedAt: string };
type Point = { day: number; value: number };
type Notice = { message: string; tone: "success" | "error" };

const DAY_MS = 86_400_000;
const ranges = [7, 30, 90, 365];
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const seriesKey = (snapshot: Snapshot) => `${snapshot.platform} ${snapshot.postId}`;

/**
 * Per platform, the total over its posts on each day with a snapshot. A post
 * without a snapshot that day counts with its latest earlier one, so a total
 * does not dip just because a post is no longer measured.
 */
function totalsPerDay(snapshots: Snapshot[], metric: Metric, from: number): Map<string, Point[]> {
  const latest = new Map<string, Map<string, number>>();
  const totals = new Map<string, Point[]>();
  const ordered = [...snapshots].sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  const runningTotals = new Map<string, number>();
  const boundary = startOfDay(new Date(from));
  for (const snapshot of ordered) {
    const value = snapshot.metrics[metric];
    if (value === undefined) continue;
    const posts = latest.get(snapshot.platform) ?? new Map<string, number>();
    const previous = posts.get(snapshot.postId) ?? 0;
    runningTotals.set(snapshot.platform, (runningTotals.get(snapshot.platform) ?? 0) + value - previous);
    latest.set(snapshot.platform, posts.set(snapshot.postId, value));
    if (Date.parse(snapshot.capturedAt) < from) {
      totals.set(snapshot.platform, [{ day: boundary, value: runningTotals.get(snapshot.platform) ?? 0 }]);
      continue;
    }
    const point = { day: startOfDay(new Date(snapshot.capturedAt)), value: runningTotals.get(snapshot.platform) ?? 0 };
    const points = totals.get(snapshot.platform) ?? [];
    if (points.at(-1)?.day === point.day) points.pop();
    points.push(point);
    totals.set(snapshot.platform, points);
  }
  return totals;
}

/** Several brand colours are close to each other, so the line pattern tells platforms apart too. */
const dashOf = (platform: string) => ["", "8 4", "2 4", "12 4 2 4", "5 5", "1 6", "14 6"][Math.max(publishablePlatformIds.findIndex((id) => id === platform), 0) % 7];

const width = 720;
const height = 260;
const margin = { top: 12, right: 16, bottom: 28, left: 56 };

function TrendChart({ series, metric }: { series: Map<string, Point[]>; metric: Metric }) {
  const points = [...series.values()].flat();
  const first = Math.min(...points.map(({ day }) => day));
  const last = Math.max(...points.map(({ day }) => day));
  const top = Math.max(...points.map(({ value }) => value), 1);
  const x = (day: number) => (first === last ? (margin.left + width - margin.right) / 2 : margin.left + ((day - first) / (last - first)) * (width - margin.left - margin.right));
  const y = (value: number) => height - margin.bottom - (value / top) * (height - margin.top - margin.bottom);
  const day = (time: number) => new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const summary = [...series].map(([platform, items]) => `${platformMeta(platform).label} ${items.at(-1)?.value.toLocaleString()}`).join(", ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={`Total ${metric} per day. Latest: ${summary}`}>
      {[...new Set([0, Math.round(top / 2), top])].map((value) => (
        <g key={value}>
          <line x1={margin.left} x2={width - margin.right} y1={y(value)} y2={y(value)} className="stroke-edge" />
          <text x={margin.left - 8} y={y(value) + 4} textAnchor="end" className="fill-ink-muted text-[11px]">
            {value.toLocaleString()}
          </text>
        </g>
      ))}
      {[...new Set([first, last])].map((time) => (
        <text key={time} x={x(time)} y={height - 8} textAnchor={first === last ? "middle" : time === first ? "start" : "end"} className="fill-ink-muted text-[11px]">
          {day(time)}
        </text>
      ))}
      {[...series].map(([platform, items]) => (
        <g key={platform} style={{ color: platformMeta(platform).accent }}>
          <polyline points={items.map((item) => `${x(item.day)},${y(item.value)}`).join(" ")} fill="none" stroke="currentColor" strokeWidth={2} strokeDasharray={dashOf(platform)} />
          {items.map((item) => (
            <circle key={item.day} cx={x(item.day)} cy={y(item.value)} r={3.5} fill="currentColor">
              <title>{`${platformMeta(platform).label}, ${day(item.day)}: ${item.value.toLocaleString()}`}</title>
            </circle>
          ))}
        </g>
      ))}
    </svg>
  );
}

export default function AnalyticsPage() {
  const { viewer } = useViewer();
  const [days, setDays] = useState(30);
  const [platform, setPlatform] = useState("");
  const [metric, setMetric] = useState<Metric>("impressions");
  const [snapshots, setSnapshots] = useState<Snapshot[] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const loadId = useRef(0);

  const from = useMemo(() => new Date(Date.now() - days * DAY_MS).toISOString(), [days]);
  const query = useCallback(
    (includeBaseline = false) => new URLSearchParams({ from, ...(includeBaseline ? { includeBaseline: "true" } : {}), ...(platform ? { platform } : {}) }).toString(),
    [from, platform],
  );
  const queryRef = useRef(query);
  queryRef.current = query;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const requestId = ++loadId.current;
      try {
        const result = await callApi<Snapshot[]>(`/analytics/snapshots?${queryRef.current(true)}`, { signal });
        if (requestId === loadId.current && !signal?.aborted) setSnapshots(result);
      } catch (error) {
        if (requestId === loadId.current && !signal?.aborted && !(error instanceof ApiError && error.status === 401)) {
          setNotice({ message: errorMessage(error), tone: "error" });
        }
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, query]);

  const fromTime = Date.parse(from);
  const visibleSnapshots = useMemo(() => (snapshots ?? []).filter((snapshot) => Date.parse(snapshot.capturedAt) >= fromTime), [snapshots, fromTime]);
  const series = useMemo(() => totalsPerDay(snapshots ?? [], metric, fromTime), [snapshots, metric, fromTime]);
  const latest = useMemo(() => {
    const byPost = new Map(visibleSnapshots.map((snapshot) => [seriesKey(snapshot), snapshot]));
    return [...byPost.values()].sort((a, b) => (b.metrics[metric] ?? -1) - (a.metrics[metric] ?? -1));
  }, [visibleSnapshots, metric]);

  const run = async (action: () => Promise<Notice | undefined>) => {
    setBusy(true);
    setNotice(undefined);
    try {
      setNotice(await action());
    } catch (error) {
      setNotice({ message: errorMessage(error), tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const capture = () =>
    run(async () => {
      const { captured, skipped, failed } = await callApi<{ captured: number; skipped: number; failed: unknown[] }>("/analytics/snapshots", { method: "POST" });
      await load();
      return {
        message: `${captured} snapshot(s) taken${skipped ? `, ${skipped} already recent` : ""}${failed.length ? `, ${failed.length} failed` : ""}.`,
        tone: failed.length ? "error" : "success",
      };
    });

  const download = () =>
    run(async () => {
      await downloadFile(`/analytics/export.csv?${query()}`, "social-analytics.csv");
      return undefined;
    });

  return (
    <main className="space-y-6">
      <section className="card flex flex-wrap items-start gap-4 bg-gradient-to-br from-brand/10 to-transparent">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="text-2xl font-bold tracking-tight">Analytics</h1>
          <p className="mt-1 text-sm text-ink-muted">How published posts perform over time, from the snapshots the API takes of each platform&apos;s numbers.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {viewer.role !== "reviewer" ? (
            <button type="button" className="btn-ghost" disabled={busy} onClick={() => void capture()}>
              <RefreshIcon width={16} height={16} /> Take snapshot now
            </button>
          ) : null}
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void download()}>
            Export CSV
          </button>
        </div>
      </section>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm font-medium">
          Period
          <select value={days} onChange={(event) => setDays(Number(event.target.value))} className="field mt-1 font-normal">
            {ranges.map((range) => (
              <option key={range} value={range}>
                Last {range} days
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm font-medium">
          Platform
          <select value={platform} onChange={(event) => setPlatform(event.target.value)} className="field mt-1 font-normal">
            <option value="">All platforms</option>
            {publishablePlatformIds.map((id) => (
              <option key={id} value={id}>
                {platformMeta(id).label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm font-medium">
          Metric
          <select value={metric} onChange={(event) => setMetric(event.target.value as Metric)} className="field mt-1 font-normal capitalize">
            {metrics.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
      </div>

      <div role="status" aria-live="polite">
        {notice ? (
          <p className={`card py-3 text-sm ${notice.tone === "error" ? "border-rose-500/40 text-rose-500" : "border-emerald-500/40 text-emerald-600"}`}>{notice.message}</p>
        ) : null}
      </div>

      {snapshots === undefined ? (
        notice ? null : <p className="card text-sm text-ink-muted">Loading analytics…</p>
      ) : visibleSnapshots.length === 0 && series.size === 0 ? (
        <p className="card text-center text-sm text-ink-muted">No snapshots in this period yet. They appear once posts are published and measured.</p>
      ) : (
        <>
          <section className="card space-y-3" aria-label="Trend">
            <h2 className="text-lg font-semibold">Total {metric} per day</h2>
            {series.size > 0 ? <TrendChart series={series} metric={metric} /> : <p className="text-sm text-ink-muted">No platform reported {metric} in this period.</p>}
            <ul className="flex flex-wrap gap-3 text-xs" aria-label="Latest totals">
              {[...series].map(([id, points]) => (
                <li key={id} className="flex items-center gap-1.5">
                  <svg width={32} height={14} aria-hidden="true" style={{ color: platformMeta(id).accent }}>
                    <line x1={0} x2={32} y1={7} y2={7} stroke="currentColor" strokeWidth={2} strokeDasharray={dashOf(id)} />
                  </svg>
                  <PlatformIcon platform={id} width={14} height={14} style={{ color: platformMeta(id).accent }} />
                  {platformMeta(id).label}: <strong className="tabular-nums">{points.at(-1)?.value.toLocaleString()}</strong>
                </li>
              ))}
            </ul>
          </section>
          <section className="card overflow-x-auto" aria-label="Posts by latest numbers">
            <h2 className="mb-3 text-lg font-semibold">Posts</h2>
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-muted">
                <tr>
                  <th className="p-2">Post</th>
                  <th className="p-2">Platform</th>
                  {metrics.map((item) => (
                    <th key={item} className="p-2 text-right capitalize">
                      {item}
                    </th>
                  ))}
                  <th className="p-2">Measured</th>
                </tr>
              </thead>
              <tbody>
                {latest.map((snapshot) => (
                  <tr key={seriesKey(snapshot)} className="border-t border-edge">
                    <td className="max-w-48 truncate p-2">{snapshot.text || "—"}</td>
                    <td className="p-2">{platformMeta(snapshot.platform).label}</td>
                    {metrics.map((item) => (
                      <td key={item} className="p-2 text-right tabular-nums">
                        {snapshot.metrics[item]?.toLocaleString() ?? "—"}
                      </td>
                    ))}
                    <td className="whitespace-nowrap p-2 text-xs text-ink-muted">{formatDate(snapshot.capturedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
    </main>
  );
}
