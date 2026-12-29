/** Whether a publish failure may have occurred after a provider accepted the post. */
export const isUnknownPublishError = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
