// dcg-guard.ts — block destructive shell commands with dcg
// https://github.com/Dicklesworthstone/destructive_command_guard
//
// Vendored from the recipe in dcg's docs/pi-integration.md. dcg ships no Pi
// installer (its `dcg install` targets OMP and other agents, not Pi), so this
// file is copied by hand and maintained here. Fixes to the *rules* go to dcg;
// fixes to this adapter go to this repo.
import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { shellQuote } from "./lib/shell-quote.ts";
import { splitSegments, splitTokens } from "./lib/shell-tokenize.ts";
import { unwrapPrefixes } from "./git-trunk-commit-guard.ts";

const DCG_BIN = process.env.DCG_BIN ?? "dcg";

type Decision = { deny: boolean; reason: string };

// Fail open when dcg itself cannot run (not installed, fd exhaustion, ...),
// so a broken install never wedges Pi. Flip this to fail closed instead.
const UNAVAILABLE: Decision = { deny: false, reason: "" };

/**
 * True when dcg's denial is a parse failure, not a destructive-command match.
 * dcg misreads some heredocs as PowerShell and answers exit 1 with "A visible
 * PowerShell alias/executable block script has syntax that dcg cannot safely
 * segment". That is a guard limitation: dcg found no dangerous command, it
 * just could not read the line. Blocking on it stopped legitimate
 * `git commit -F - <<'EOF'` and `gh pr create --body-file` work (30-day trace).
 * A real deny names a rule_id and its reason never contains this phrase.
 */
export function isDcgSegmentFailure(reason: string): boolean {
  return /cannot safely segment/i.test(reason);
}

function dcgDecision(command: string): Promise<Decision> {
  return new Promise((resolve) => {
    // Resolve exactly once: "error" and "close" can both fire, and a
    // synchronous spawn failure must not race a later event.
    let settled = false;
    const settle = (decision: Decision) => {
      if (settled) return;
      settled = true;
      resolve(decision);
    };

    // Pi runs on Bun, and Bun's spawn() differs from Node in two ways that
    // matter here: a failed posix_spawn (ENOENT, ENFILE, EAGAIN, ...) is
    // thrown synchronously from spawn() rather than delivered as an "error"
    // event, and when the stdio pipes cannot be set up the returned child can
    // have no `stdout` at all. Handle both, or the extension crashes and the
    // host aborts the tool call instead of failing open.
    let child: ChildProcess;
    try {
      child = spawn(DCG_BIN, ["--robot", "test", "--dialect", "posix", command], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      settle(UNAVAILABLE);
      return;
    }

    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.on("error", () => settle(UNAVAILABLE));

    child.on("close", (code) => {
      if (code === 1) {
        // Denied. The reason lives in the robot-mode JSON.
        let reason = "Blocked by dcg (destructive command).";
        try {
          const parsed = JSON.parse(stdout) as { reason?: unknown; rule_id?: unknown } | null;
          if (typeof parsed?.reason === "string") reason = parsed.reason;
          // A parse failure is not evidence of a destructive command; fail open.
          if (isDcgSegmentFailure(reason)) {
            settle(UNAVAILABLE);
            return;
          }
          if (typeof parsed?.rule_id === "string") reason += ` [${parsed.rule_id}]`;
        } catch {
          /* keep the default reason */
        }
        settle({ deny: true, reason });
      } else {
        // 0 = allowed; >=3 = dcg error -> fail open.
        settle(UNAVAILABLE);
      }
    });
  });
}

/**
 * The `rtk` extension rewrites recognised commands before this handler
 * runs, and dcg has no `rtk` wrapper rule: `rtk git push --force` parses
 * as the program `rtk` and every structured deny is missed. Rewrite only
 * the segments rtk touched — proxy passthrough and executor argv forms
 * become the inner command, `-c`/`--shell` payloads become their script
 * text — and leave every other segment byte-identical for dcg's own
 * parser. Segments joined with `;` keep every simple command dcg would
 * have seen; operators between them do not change deny matching.
 */
export function dcgInput(command: string): string {
  const segments = splitSegments(command);
  let changed = false;
  const out = segments.map((seg) => {
    let current = seg;
    for (;;) {
      const unwrapped = unwrapPrefixes(splitTokens(current));
      if (!unwrapped.rtk) return current;
      changed = true;
      if (unwrapped.scans.length > 0) {
        current = unwrapped.scans.join(" ; ");
        continue;
      }
      if (unwrapped.rest.length === 0) return ":"; // help/version: runs nothing
      current = unwrapped.rest.map(shellQuote).join(" ");
    }
  });
  return changed ? out.join(" ; ") : command;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;

    let decision: Decision;
    try {
      decision = await dcgDecision(dcgInput(command));
    } catch {
      // Anything unexpected inside the guard is a guard failure, not a
      // reason to abort the tool call.
      decision = UNAVAILABLE;
    }
    if (decision.deny) {
      return { block: true, reason: decision.reason };
    }
  });
}
