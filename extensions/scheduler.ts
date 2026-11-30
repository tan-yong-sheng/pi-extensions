// scheduler.ts — schedule_wakeup tool and /loop command
//
// AGENTS.md Long-Running and Unattended Tasks: "stop loops that produce no new
// evidence or progress." A self-paced loop that re-invokes on a condition is
// that: the loop body is work, the re-arm is the mechanism, and a failed
// condition ends it.
//
// Ported from pstack's `schedule.ts` (MIT). The one-shot holding logic was
// dropped because Pi 1.3.0 exits on completion in print/json mode and does not
// need the child-process hold that Claude Code required.
//
// Two modes:
//   - /loop 5m <prompt>  — fixed-interval, runs <prompt> every 5 minutes.
//   - /loop <prompt>     — self-paced, the prompt decides when to call
//                          schedule_wakeup again; not calling ends the loop.
//
// The tool is `model-only`: declared to the model, never callable from
// codemode. That matches the "this session re-invokes itself" semantics — a
// codemode script already runs and can schedule its own next turn with a timer.
//
// ── Runtime lifetime (why the timers are guarded) ──────────────────────────
//
// `/reload` emits `session_shutdown`, then invalidates the extension runner.
// A captured `pi` or `ctx` is dead from that moment on: `ctx.isIdle()` and
// `pi.sendUserMessage()` both go through `assertActive()` and throw. A throw
// from a timer callback reaches the host's `uncaughtException` handler, which
// exits the process — a stale wakeup must never be able to kill the session.
// So: every timer path is guarded, `session_shutdown` cancels the timers, and
// `unref()` is treated as "do not hold the loop open", never as cleanup.
//
// ── Reload durability (why the entry exists) ───────────────────────────────
//
// A reload also replaces this module, so in-memory timers cannot survive it.
// The pending work is recorded with `pi.appendEntry` (durable, and excluded
// from model context) and restored on the next `session_start` for a reload or
// resume of the same session.
//
// The entry is authoritative only while it is still in the future: a wakeup
// whose deadline has passed is dropped rather than fired late, which is also
// why delivering one writes nothing. Only an explicit cancel writes
// `cleared` — a fixed loop carries no deadline, so without a tombstone it
// would resurrect on the next reload after `/loop stop`.

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { schedulerDockWidget } from "./lib/scheduler-dock.ts";
import { Scheduler } from "./lib/scheduler.ts";
import { statusReport } from "./lib/scheduler-status.ts";
import { lastWakeupEntry, restorePlans } from "./lib/scheduler-restore.ts";
import { MAX_DELAY_S, MAX_LOOP_S, MIN_DELAY_S, dynamicPrompt, parseLoop } from "./lib/scheduler-loop.ts";


const wakeupParams = Type.Object({
  delaySeconds: Type.Optional(Type.Number({ description: `Seconds until the wakeup (${MIN_DELAY_S}-${MAX_DELAY_S})` })),
  prompt: Type.Optional(Type.String({ description: "The prompt to run when the wakeup fires" })),
  reason: Type.Optional(Type.String({ description: "Why this delay, in one short sentence" })),
  noop: Type.Optional(Type.Boolean({ description: "Mark this wakeup as routine; scheduled all the same" })),
  stop: Type.Optional(Type.Boolean({ description: "Cancel the pending wakeup; no other field is needed" })),
});

function clampDelay(seconds: number): number {
  return Math.min(MAX_DELAY_S, Math.max(MIN_DELAY_S, Math.round(seconds)));
}


const DOCK_KEY = "scheduler-dock";

export function registerScheduler(pi: ExtensionAPI, scheduler: Scheduler): void {
  // The footer lives on the UI context, valid only while a session is
  // attached; `statusUi` is refreshed on every session_start so a /reload
  // swaps in the new runtime's UI instead of writing to a dead one.
  let statusUi: ExtensionUIContext | undefined;
  // Widgets need a live UI; print/RPC sessions have none.
  let dockHasUI = false;
  scheduler.setStatusSink((text) => {
    try {
      statusUi?.setStatus("scheduler", text);
    } catch {
      // Stale runtime: the footer is cosmetic.
    }
  });
  scheduler.setDockSink((items) => {
    try {
      if (statusUi === undefined || !dockHasUI) return;
      if (items === undefined || items.length === 0) {
        statusUi.setWidget(DOCK_KEY, undefined);
        return;
      }
      statusUi.setWidget(DOCK_KEY, schedulerDockWidget(items));
    } catch {
      // Stale runtime: the dock is cosmetic.
    }
  });

  pi.registerTool({
    name: "schedule_wakeup",
    label: "Schedule wakeup",
    exposure: "model-only",
    description: `Schedule this session to be re-invoked with a prompt after delaySeconds (clamped to ${MIN_DELAY_S}-${MAX_DELAY_S}), once the session is idle. One wakeup is pending at a time: a new call replaces it, and stop: true cancels it. A pending wakeup survives /reload and /resume. Used by /loop's self-paced mode.`,
    parameters: wakeupParams,
    promptSnippet: "Re-invoke this session with a prompt after a delay",
    promptGuidelines: [
      `Use schedule_wakeup when you need to act later: a follow-up, a poll for a state change you cannot subscribe to, or a self-paced loop.`,
      `One wakeup is pending at a time. A new call replaces any earlier one; stop: true cancels it.`,
      `The delay is clamped to ${MIN_DELAY_S}-${MAX_DELAY_S} seconds and is measured from now, not added to an earlier delay. Shorter delays round up; longer ones round down. The tool result states the exact fire time.`,
      `A pending wakeup survives /reload; a deadline that passed while Pi was down is dropped rather than fired late.`,
      `Do not poll by sleeping in bash. Use schedule_wakeup or bg_task instead.`,
    ],
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.stop) {
        const had = !scheduler.sealed && scheduler.cancelWakeup();
        if (had) scheduler.persistArmed();
        const text = had ? "Pending wakeup cancelled." : "No wakeup was pending.";
        return { content: [{ type: "text", text }], details: { cancelled: had } };
      }
      if (params.delaySeconds === undefined || !params.prompt) {
        throw new Error("schedule_wakeup needs delaySeconds and prompt unless stop is true.");
      }
      if (scheduler.sealed) {
        ctx.ui.notify("A wakeup this run asked for was not scheduled: /loop ended or replaced the loop while it ran.", "warning");
        return {
          content: [{ type: "text", text: "Not scheduled: the user ended or replaced the loop with a /loop command during this run. Do not schedule another wakeup in this run." }],
          details: { refused: true },
        };
      }
      // In print/json mode, the session exits on completion and a wakeup cannot fire.
      // The model can still schedule one, but it will not run unless the operator
      // re-invokes the session. Accept it rather than refusing — the operator may
      // have a reason to keep the prompt on record.
      const seconds = clampDelay(params.delaySeconds);
      scheduler.scheduleWakeup(seconds, params.prompt, ctx);
      const fireAtMs = Date.now() + seconds * 1000;
      const fireAt = new Date(fireAtMs).toISOString();
      const local = new Date(fireAtMs).toString();
      const clamped = seconds !== params.delaySeconds ? ` (clamped from ${params.delaySeconds})` : "";
      return {
        content: [{ type: "text", text: `Wakeup scheduled in ${seconds}s${clamped}.\nFires at ${fireAt} (UTC) — ${local} (your local time).\nThe delay is measured from now, not added to an earlier one. It replaces any earlier pending wakeup.` }],
        details: { delaySeconds: seconds, fireAt, fireAtLocal: local, noop: params.noop === true },
      };
    },
  });

  pi.on("agent_start", () => {
    scheduler.running = true;
  });
  // A wakeup that came due mid-run parks until the session is idle again.
  // `agent_settled` covers a run finishing; `session_compact` covers a manual
  // compaction, which ends without one and would otherwise strand the prompt.
  pi.on("agent_settled", (_event, ctx) => {
    scheduler.running = false;
    scheduler.sealed = false;
    scheduler.reapSelfPaced();
    scheduler.flushDue(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    scheduler.flushDue(ctx);
  });

  // A reload or resume replaces the runtime, and with it every timer this
  // module holds. Restore the pending work from the session file.
  pi.on("session_start", (event, ctx) => {
    statusUi = ctx.ui;
    dockHasUI = ctx.hasUI;
    // `new` and `fork` are different sessions: a forked copy of the entries
    // must not inherit a wakeup the original session still owns.
    if (event.reason !== "reload" && event.reason !== "resume") return;
    // The entry holds the whole armed set, so a wakeup and a loop can both
    // come back: reading one plan per entry meant the last write won.
    const plans = restorePlans(lastWakeupEntry(ctx.sessionManager.getEntries()), Date.now());
    for (const plan of plans) {
      switch (plan.kind) {
        case "loop":
          scheduler.restoreLoop(plan.seconds, plan.prompt, ctx);
          ctx.ui.notify(`Loop resumed after ${event.reason}: every ${plan.seconds}s. /loop stop ends it.`, "info");
          break;
        case "self-paced":
          scheduler.restoreSelfPaced(plan.prompt, ctx);
          ctx.ui.notify(`Self-paced loop resumed after ${event.reason}.`, "info");
          break;
        case "wakeup":
          scheduler.scheduleWakeup(plan.delayMs / 1000, plan.prompt, ctx);
          ctx.ui.notify(`Wakeup restored after ${event.reason}: fires in ${Math.round(plan.delayMs / 1000)}s.`, "info");
          break;
      }
    }
  });

  // Emitted before the runner is invalidated, so this is the last moment the
  // timers can be cleared safely. Deliberately does NOT write a tombstone:
  // the entry is what the reload restores.
  pi.on("session_shutdown", () => {
    scheduler.stopAll();
    scheduler.sealed = false;
    scheduler.running = false;
  });

  pi.registerCommand("loop", {
    description: "Run a prompt on an interval (/loop 5m <prompt>), self-paced (/loop <prompt>), check what's armed (/loop status), or stop (/loop stop)",
    async handler(args: string, ctx: ExtensionCommandContext) {
      statusUi = ctx.ui;
      dockHasUI = ctx.hasUI;
      const cmd = parseLoop(args);
      const midRun = !ctx.isIdle();

      const fire = async (prompt: string) => {
        if (midRun) {
          // Queue, not a zero-delay wakeup: the wakeup slot may hold work the
          // user armed separately and starting a loop must not drop it.
          scheduler.queueFire(prompt);
          ctx.ui.notify("The loop starts once the session is idle.", "info");
          return;
        }
        scheduler.fire(prompt);
      };

      switch (cmd.kind) {
        case "usage":
          ctx.ui.notify(`${cmd.reason ? `${cmd.reason} ` : ""}Usage: /loop [interval like 5m or 1h] <prompt>, /loop status, or /loop stop`, "info");
          return;
        case "status":
          ctx.ui.notify(statusReport(scheduler.status(), Date.now()), "info");
          return;
        case "stop": {
          // Stops the loop and the self-paced marker. A self-paced loop
          // also stops its continuation wakeup (see stopLoops); a fixed
          // loop leaves a separately armed wakeup alone.
          const had = scheduler.stopLoops(scheduler.running);
          ctx.ui.notify(had ? "Loop stopped." : "No loop was running.", "info");
          return;
        }
        case "fixed": {
          const seconds = Math.max(MIN_DELAY_S, cmd.seconds);
          // A new loop replaces the old loop, not a pending wakeup.
          scheduler.stopLoops(scheduler.running);
          scheduler.startLoop(seconds, cmd.prompt, ctx);
          ctx.ui.notify(`Looping every ${seconds}s. /loop stop ends it.`, "info");
          await fire(cmd.prompt);
          return;
        }
        case "dynamic":
          scheduler.stopLoops(scheduler.running);
          scheduler.startSelfPaced(cmd.prompt);
          await fire(dynamicPrompt(cmd.prompt));
      }
    },
  });
}

export default function (pi: ExtensionAPI) {
  const scheduler = new Scheduler(pi);
  registerScheduler(pi, scheduler);
}
