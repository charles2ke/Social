import type { PlatformId } from "./types.js";

/** RequestInit plus an optional per-call timeout, kept out of the native fetch options. */
export type FetchInit = RequestInit & { timeoutMs?: number };

/** Injectable so adapters can be unit-tested without real network access. */
export type FetchLike = (input: string, init?: FetchInit) => Promise<Response>;

export const defaultFetch: FetchLike = (input, init) => {
  const { timeoutMs = 120_000, ...fetchInit } = init ?? {};
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error(`timeoutMs must be a whole number between 1 and 2147483647 milliseconds`);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = fetchInit.signal ? AbortSignal.any([fetchInit.signal, timeout]) : timeout;
  return fetch(input, { ...fetchInit, signal });
};

const SECRET_KEYS = [
  "access_token", "accessToken", "refresh_token", "refreshToken", "id_token", "idToken",
  "client_secret", "clientSecret", "api_key", "apiKey", "token", "password", "secret", "code", "authorization",
];

/**
 * Platform responses (and our own request bodies) routinely contain tokens.
 * Every value that reaches an error message goes through here first so that
 * tokens are never written to logs or returned to API clients.
 */
export function redactSecrets(value: string): string {
  let result = value;
  for (const key of SECRET_KEYS) {
    result = result.replace(new RegExp(`("${key}"\\s*:\\s*")[^"]*(")`, "gi"), "$1[redacted]$2");
    result = result.replace(new RegExp(`(\\b${key}=)[^&\\s]+`, "gi"), "$1[redacted]");
  }
  return result.replace(/\b(Bearer|Basic)\s+[\w\-.~+/]+=*/gi, "$1 [redacted]");
}

export class PlatformApiError extends Error {
  /** Redacted at construction: platform error payloads can echo tokens back, and this object gets logged and serialized. */
  readonly detail: string;

  constructor(
    readonly platform: PlatformId,
    readonly status: number,
    detail: string,
  ) {
    const safeDetail = redactSecrets(detail).slice(0, 500);
    super(`${platform} API request failed with status ${status}: ${safeDetail}`);
    this.detail = safeDetail;
    this.name = "PlatformApiError";
  }
}

/** Thrown when a platform is enabled but its credentials/settings are missing. */
export class ConfigurationError extends Error {
  constructor(platform: PlatformId, missing: string) {
    super(`${platform} is not configured: set ${missing}`);
    this.name = "ConfigurationError";
  }
}

/** A successful response could not be interpreted, so a write may have succeeded. */
export class InvalidResponseError extends Error {
  constructor() {
    super("Provider returned an invalid success response");
    this.name = "InvalidResponseError";
  }
}

export function parseResponseJson<T>(body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new InvalidResponseError();
  }
}

export async function requestJson<T>(platform: PlatformId, doFetch: FetchLike, url: string, init: RequestInit = {}): Promise<T> {
  const response = await doFetch(url, init);
  const body = await response.text();
  if (!response.ok) throw new PlatformApiError(platform, response.status, body);
  return body ? parseResponseJson<T>(body) : {} as T;
}
