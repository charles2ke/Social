import { InvalidResponseError, redactSecrets } from "./http.js";

/** A failure before a platform post could have been sent. */
export class PrePublishError extends Error {
  constructor(error: unknown) {
    super(redactSecrets(error instanceof Error ? error.message : "Publishing failed"));
    this.name = "PrePublishError";
  }
}

/** A send-phase transport failure may have occurred after a provider accepted the post. */
export function isUnknownPublishOutcome(error: unknown): boolean {
  if (error instanceof PrePublishError) return false;
  if (!(error instanceof Error)) return false;
  return error instanceof InvalidResponseError || error.name === "TimeoutError" || error.name === "AbortError" || error.name === "TypeError";
}

/** Mark known setup failures before a provider send has begun. */
export async function beforePublish<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isUnknownPublishOutcome(error)) {
      throw new PrePublishError(error);
    }
    throw error;
  }
}
