// bash-timeout.ts — inject a default timeout on bash tool calls where none is set
// Prevents hung commands from blocking a session indefinitely.
//
// Override the default via PI_BASH_DEFAULT_TIMEOUT (seconds).
// Example: PI_BASH_DEFAULT_TIMEOUT=300 pi
//
// Derived from @mrclrchtr/supi-bash-timeout logic; stripped of supi-core
// config scaffolding in favour of a simple env-var fallback.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";

const configured = Number(process.env.PI_BASH_DEFAULT_TIMEOUT);
const DEFAULT = Number.isFinite(configured) && configured > 0 ? configured : 120;

export default function bashTimeout(pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (!isBashToolCall(event)) return;
    if (event.input.timeout !== undefined && event.input.timeout !== null) return;
    event.input.timeout = DEFAULT;
  });
}
