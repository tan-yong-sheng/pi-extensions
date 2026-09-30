/**
 * Pi adapter: input (prompt) guard — thin seam. SDK surface: pi.on("input"), ctx.ui/ctx.hasUI/ctx.signal.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { strictEnabled } from "../core/config.js";
import { notifyWarning } from "../core/notify.js";
import { decideInput, shouldSkipInput, windowsForScan } from "../core/policy.js";
import { hasCertBegin, isPartialPrivateKey } from "../core/pem.js";
import { scan, type ConfidenceThreshold } from "../core/scanner.js";
import { getBetterleaksBin } from "./betterleaks-bin.js";

const DIALOG_TITLE = "Potential secret detected";
const DIALOG_BODY =
  "Your prompt may contain a credential. Sending it would store it in session history and send it to the model.";

/** Shared dialog for the CERT, partial-key, and leak sites. Callers handle headless first; `ui: any` matches the SDK ctx and test mocks. */
async function confirmSecretDialog(ctx: { ui: any }, text: string) {
  const choice = await ctx.ui.select(`${DIALOG_TITLE}\n\n${DIALOG_BODY}`, [
    "Cancel & edit",
    "Send anyway",
  ]);
  if (choice === "Send anyway") return { action: "continue" as const };
  ctx.ui.setEditorText(text);
  ctx.ui.notify("Prompt withheld — edit to remove the secret, then send again.", "warning");
  return { action: "handled" as const };
}

function unavailableMessage(strict: boolean, hasUI: boolean): string {
  if (strict && !hasUI) {
    // Names the posture, not the source: strict can also arrive via opts.strict, and
    // blaming the env var would misattribute a mode the user never turned on there.
    return "Could not scan prompt safely (betterleaks error or missing) and strict mode is enabled. Prompt withheld — install betterleaks, then send again.";
  }
  return "Could not scan prompt safely (betterleaks error or missing). Prompt withheld — fix the betterleaks install, then send again.";
}

export type InputGuardOptions = {
  getBin?: () => string | null;
  confidence?: ConfidenceThreshold;
  /** Withhold an unscannable prompt in headless too (default: PI_SECRET_GUARD_STRICT). */
  strict?: boolean;
};

export function registerInputGuard(
  pi: ExtensionAPI,
  opts?: InputGuardOptions,
): void {
  const getBin = opts?.getBin ?? getBetterleaksBin;
  const confidence = opts?.confidence;
  const strict = opts?.strict ?? strictEnabled();

  pi.on("input", async (event, ctx) => {
    if (shouldSkipInput(event.text, event.source, event.streamingBehavior as string | undefined)) {
      return { action: "continue" as const };
    }
    const text = event.text;
    if (!text.trim()) return { action: "continue" as const };

    // CERT has no betterleaks rule, so check it in JS.
    if (hasCertBegin(text)) {
      if (!ctx.hasUI) {
        notifyWarning(
          ctx,
          "potential certificate detected in prompt — headless mode: warning only, prompt was sent. Review before committing history.",
        );
        return { action: "continue" as const };
      }
      return confirmSecretDialog(ctx, text);
    }

    // betterleaks misses a truncated key (needs BEGIN+END together), so check
    // the full text here before the scan windows.
    if (isPartialPrivateKey(text)) {
      if (!ctx.hasUI) {
        notifyWarning(
          ctx,
          "potential partial private key detected in prompt — headless mode: warning only, prompt was sent. Review before committing history.",
        );
        return { action: "continue" as const };
      }
      return confirmSecretDialog(ctx, text);
    }

    let result;
    try {
      // Oversized inputs scan head + tail; padding can push a secret past the head.
      const bin = getBin();
      const partials = await Promise.all(
        windowsForScan(text).map((window) =>
          scan(window, { bin, signal: ctx.signal, confidence }),
        ),
      );
      // A confirmed leak outranks an unavailable window. Windows scan in separate
      // processes, so one timeout or spawn error must not downgrade a detected
      // secret to "cannot tell" — that would fail a known leak open in headless.
      result = partials.some((partial) => !partial.clean && !partial.unavailable)
        ? { clean: false as const }
        : partials.some((partial) => partial.unavailable)
          ? { clean: false as const, unavailable: true as const }
          : { clean: true as const };
    } catch {
      // Fail-closed TUI, fail-open headless unless strict (mirrors tool-output guard).
      if (!ctx.hasUI && !strict) {
        notifyWarning(
          ctx,
          "could not scan prompt (betterleaks unavailable or interrupted) — allowing through (headless).",
        );
        return { action: "continue" as const };
      }
      notifyWarning(ctx, unavailableMessage(strict, !!ctx.hasUI));
      ctx.ui.setEditorText(text);
      return { action: "handled" as const };
    }

    if (result.clean) return { action: "continue" as const };

    const decision = decideInput(result, !!ctx.hasUI, strict);

    if (result.unavailable) {
      if (decision.action === "continue") {
        notifyWarning(
          ctx,
          "could not scan prompt (betterleaks unavailable or interrupted) — allowing through (headless).",
        );
        return { action: "continue" as const };
      }
      notifyWarning(ctx, unavailableMessage(strict, !!ctx.hasUI));
      ctx.ui.setEditorText(text);
      return { action: "handled" as const };
    }

    if (decision.action === "continue") {
      notifyWarning(
        ctx,
        "potential secret detected in prompt — headless mode: warning only, prompt was sent. Review before committing history.",
      );
      return { action: "continue" as const };
    }

    return confirmSecretDialog(ctx, text);
  });
}
