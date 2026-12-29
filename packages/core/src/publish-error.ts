import { redactSecrets } from "./http.js";

/** A failure before a platform post could have been sent. */
export class PrePublishError extends Error {
  constructor(error: unknown) {
    super(redactSecrets(error instanceof Error ? error.message : "Publishing failed"));
    this.name = "PrePublishError";
  }
}

/** Mark timeout and abort errors only when the operation cannot publish a post. */
export async function beforePublish<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new PrePublishError(error);
    }
    throw error;
  }
}
