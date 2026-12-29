import { adapters, normalizeMedia, platformIds, textProblems, validateMedia, type MediaAttachment, type PlatformId, type PlatformOverrides } from "@social/core";
import { CsvError, parseCsv } from "./csv.js";
import type { PostInput } from "./posts.js";

export const MAX_IMPORT_ROWS = 200;

/** `row` is the line the record starts on (the header is line 1); `column` is absent when the whole row is at fault. */
export type ImportError = { row: number; column?: string; message: string };
export type ImportRow = PostInput & { platforms: PlatformId[]; scheduledFor: Date };

const required = ["text", "platforms", "scheduled_for"] as const;
const columns: readonly string[] = [...required, "media_urls", ...platformIds.map((platform) => `text_${platform}`)];
const isPlatform = (value: string): value is PlatformId => (platformIds as readonly string[]).includes(value);
const splitList = (value: string) => value.split("|").map((entry) => entry.trim()).filter(Boolean);

/** A real calendar date-time with an explicit offset: without one, the same file would mean different times on different machines. */
function parseDateTime(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = match.slice(1, 4).map(Number) as [number, number, number];
  const calendarDay = new Date(Date.UTC(year, month - 1, day));
  const date = new Date(value);
  return calendarDay.getUTCMonth() === month - 1 && calendarDay.getUTCDate() === day && !Number.isNaN(date.getTime()) ? date : undefined;
}

function parseRow(row: number, values: Map<string, string>, now: Date): { post?: ImportRow; errors: ImportError[] } {
  const errors: ImportError[] = [];
  const fail = (column: string, message: string) => errors.push({ row, column, message });
  const value = (column: string) => values.get(column) ?? "";

  const text = value("text");
  const names = splitList(value("platforms").toLowerCase());
  const unknown = names.filter((name) => !isPlatform(name));
  const platforms = names.filter(isPlatform);
  if (!names.length) fail("platforms", "At least one platform is required");
  if (unknown.length) fail("platforms", `Unknown platform(s): ${unknown.join(", ").slice(0, 200)}`);
  if (new Set(names).size !== names.length) fail("platforms", "A platform is listed twice");
  for (const platform of platforms) {
    if (!adapters[platform].capabilities.schedule) fail("platforms", `${platform} does not support publishing through its API`);
  }

  const scheduledFor = parseDateTime(value("scheduled_for").trim());
  if (!scheduledFor) fail("scheduled_for", "Must be an ISO 8601 date-time with a time zone, e.g. 2030-01-31T09:00:00Z");
  else if (scheduledFor <= now) fail("scheduled_for", "Must be in the future");

  let media: MediaAttachment[] = [];
  try {
    media = normalizeMedia({ mediaUrls: splitList(value("media_urls")) });
  } catch (error) {
    fail("media_urls", error instanceof Error ? error.message : "Invalid media");
  }

  const platformOverrides: PlatformOverrides = {};
  for (const platform of platformIds) {
    const override = value(`text_${platform}`);
    if (!override.trim()) continue;
    if (platforms.includes(platform)) platformOverrides[platform] = { text: override };
    else fail(`text_${platform}`, `${platform} is not one of this row's platforms`);
  }

  for (const platform of platforms) {
    const adapter = adapters[platform];
    if (!adapter.capabilities.schedule) continue;
    const override = platformOverrides[platform]?.text;
    const column = override === undefined ? "text" : `text_${platform}`;
    for (const problem of textProblems(platform, adapter.textConstraints, override ?? text)) fail(column, problem);
    if (!(override ?? text).trim() && !media.length) fail(column, `${platform}: Text or media is required`);
    if (errors.some((error) => error.column === "media_urls")) continue;
    try {
      validateMedia(platform, adapter.capabilities, adapter.mediaConstraints, media);
    } catch (error) {
      fail("media_urls", error instanceof Error ? error.message : "Incompatible media");
    }
  }
  if (!platforms.length && !text.trim() && !media.length) fail("text", "Text or media is required");

  if (errors.length || !scheduledFor) return { errors };
  return { errors, post: { text, media, platforms, platformOverrides, scheduledFor } };
}

/**
 * Reads and validates a whole import file, reporting every problem rather than
 * stopping at the first. Posts are only usable when `errors` is empty.
 */
export function parseImport(csv: string, now = new Date()): { posts: ImportRow[]; errors: ImportError[] } {
  let records: ReturnType<typeof parseCsv>;
  try {
    records = parseCsv(csv);
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    return { posts: [], errors: [{ row: Number(/\d+/.exec(error.message)?.[0] ?? 1), message: error.message }] };
  }
  const [header, ...rows] = records;
  if (!header) return { posts: [], errors: [{ row: 1, message: "The file is empty" }] };

  const names = header.fields.map((name) => name.trim().toLowerCase());
  const headerErrors: ImportError[] = [
    ...required.filter((name) => !names.includes(name)).map((name) => ({ row: header.line, column: name, message: `Missing column "${name}"` })),
    ...names.filter((name) => !columns.includes(name)).map((name) => ({ row: header.line, column: name.slice(0, 50), message: `Unknown column "${name.slice(0, 50)}"` })),
    ...names.filter((name, index) => names.indexOf(name) !== index).map((name) => ({ row: header.line, column: name.slice(0, 50), message: `Column "${name.slice(0, 50)}" appears twice` })),
  ];
  if (headerErrors.length) return { posts: [], errors: headerErrors };
  if (!rows.length) return { posts: [], errors: [{ row: header.line, message: "The file has no posts below its header" }] };
  if (rows.length > MAX_IMPORT_ROWS) return { posts: [], errors: [{ row: header.line, message: `A file can have at most ${MAX_IMPORT_ROWS} posts, this one has ${rows.length}` }] };

  const posts: ImportRow[] = [];
  const errors: ImportError[] = [];
  for (const { line, fields } of rows) {
    if (fields.length !== names.length) {
      errors.push({ row: line, message: `Expected ${names.length} columns, found ${fields.length} — quote fields that contain commas` });
      continue;
    }
    const parsed = parseRow(line, new Map(names.map((name, index) => [name, fields[index]!])), now);
    errors.push(...parsed.errors);
    if (parsed.post) posts.push(parsed.post);
  }
  return { posts, errors };
}
