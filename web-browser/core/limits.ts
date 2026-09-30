import { positiveLimit } from "../../lib/output-limits.ts";

/**
 * Backend-neutral result bounding policy.
 *
 * Both adapters truncate unbounded tool output the same way and reject
 * oversized screenshot images before attaching them to a tool result.
 * The invocation timeout lives in runtime/policy.ts; these two bounds
 * constrain result content, not process waiting.
 */

export const MAX_OUTPUT_CHARS = positiveLimit(
  process.env.WEB_BROWSER_TOOL_MAX_OUTPUT_CHARS ??
    process.env.WEB_BROWSER_TOOL_MAX_OUTPUT,
  100_000,
);

export const MAX_IMAGE_BYTES = positiveLimit(
  process.env.WEB_BROWSER_TOOL_MAX_IMAGE_BYTES,
  5_000_000,
);
