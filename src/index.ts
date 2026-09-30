/** Single deep module: SDK-free core plus thin Pi adapters. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInputGuard } from "./adapters/input-guard.js";
import { getBetterleaksBin } from "./adapters/betterleaks-bin.js";
import {
  registerToolOutputGuard,
  resetPartialPrivateKeyPaths,
} from "./adapters/tool-output-guard.js";
import { strictEnabled } from "./core/config.js";
import { notifyWarning } from "./core/notify.js";
import type { ConfidenceThreshold } from "./core/scanner.js";

export type SecretGuardOptions = {
  /** betterleaks confidence floor (default "low"). */
  confidence?: ConfidenceThreshold;
  /** Withhold unscannable prompts and tool results in headless too (default: PI_SECRET_GUARD_STRICT). */
  strict?: boolean;
};

const INSTALL_HINT =
  "Install with: brew install betterleaks / go install github.com/betterleaks/betterleaks@latest (or set BETTERLEAKS_BIN)";

export default function (pi: ExtensionAPI, opts?: SecretGuardOptions): void {
  let warnedMissingBinary = false;
  const strict = opts?.strict ?? strictEnabled();

  pi.on("session_start", async (_event, ctx) => {
    resetPartialPrivateKeyPaths();
    if (warnedMissingBinary) return;
    if (getBetterleaksBin()) return;
    warnedMissingBinary = true;
    notifyWarning(
      ctx,
      strict
        ? `betterleaks not found and PI_SECRET_GUARD_STRICT is set — unscannable prompts and tool output will be withheld. ${INSTALL_HINT}`
        : `betterleaks not found — prompt and output scanning disabled. ${INSTALL_HINT}`,
    );
  });

  registerInputGuard(pi, { confidence: opts?.confidence, strict });
  registerToolOutputGuard(pi, { confidence: opts?.confidence, strict });
}
