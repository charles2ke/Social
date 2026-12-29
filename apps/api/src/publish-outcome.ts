import { isUnknownPublishOutcome } from "@social/core";

/** Whether a publish failure may have occurred after a provider accepted the post. */
export const isUnknownPublishError = isUnknownPublishOutcome;
