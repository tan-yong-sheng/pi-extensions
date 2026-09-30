/**
 * Backend-neutral child-process invocation policy.
 *
 * Both adapters spawn a browser CLI (agent-browser or orca-ide) through the
 * shared process runner. They share one timeout so tool calls fail
 * consistently instead of each adapter inventing its own wait budget.
 */

const configuredTimeout = Number(
  process.env.WEB_BROWSER_TOOL_TIMEOUT_MS || 60_000,
);

export const TIMEOUT_MS =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : 60_000;
