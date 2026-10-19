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

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MIN_DELAY_S = 60;
const MAX_DELAY_S = 3600;
// setInterval treats a delay above 2^31-1 ms as 1 ms.
const MAX_LOOP_S = 24 * 86400;

/** Session entry type carrying the pending wakeup or loop. Not model-visible. */
export const WAKEUP_ENTRY = "scheduler-wakeup";

/**
 * What a scheduler entry holds. Delivering a one-shot wakeup needs no
 * tombstone: once `fireAt` is in the past the entry restores nothing.
 */
export type WakeupEntry =
  | { cleared: true }
  | { prompt: string; fireAt: number }
  | { prompt: string; loopSeconds: number };

/** The subset of a session entry this module reads, so the restore logic stays SDK-free. */
export interface EntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

/** The most recent scheduler entry, or undefined when none was ever written. */
export function lastWakeupEntry(entries: readonly EntryLike[]): WakeupEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== WAKEUP_ENTRY) continue;
    return entry.data as WakeupEntry | undefined;
  }
  return undefined;
}

export type RestorePlan =
  | { kind: "none" }
  | { kind: "wakeup"; prompt: string; delayMs: number }
  | { kind: "loop"; prompt: string; seconds: number };

/**
 * What a reload/resume should re-arm. A wakeup already at or past its deadline
 * returns `none`: either it fired before the reload or the process was down
 * when it came due, and re-firing an overdue prompt is worse than dropping it.
 */
export function restorePlan(entry: WakeupEntry | undefined, now: number): RestorePlan {
  if (entry === undefined || "cleared" in entry) return { kind: "none" };
  if ("loopSeconds" in entry) return { kind: "loop", prompt: entry.prompt, seconds: entry.loopSeconds };
  if (entry.fireAt <= now) return { kind: "none" };
  return { kind: "wakeup", prompt: entry.prompt, delayMs: entry.fireAt - now };
}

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

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

type LoopCommand =
  | { kind: "stop" }
  | { kind: "usage"; reason?: string }
  | { kind: "fixed"; seconds: number; prompt: string }
  | { kind: "dynamic"; prompt: string };

function parseLoop(args: string): LoopCommand {
  const text = args.trim();
  if (!text) return { kind: "usage" };
  if (text === "stop") return { kind: "stop" };
  const m = /^(\d+)([smhd])(?:\s+([\s\S]+))?$/.exec(text);
  if (m) {
    const seconds = Number(m[1]) * UNIT_SECONDS[m[2]];
    if (!m[3]) return { kind: "usage" };
    if (seconds > MAX_LOOP_S) return { kind: "usage", reason: "Intervals over 24 days are not supported." };
    return { kind: "fixed", seconds, prompt: m[3].trim() };
  }
  return { kind: "dynamic", prompt: text };
}

function dynamicPrompt(prompt: string): string {
  return (
    `${prompt}\n\n` +
    `[/loop, self-paced] When this iteration is done, call schedule_wakeup with prompt "/loop ${prompt}" ` +
    `and a delay that fits what you are waiting for (${MIN_DELAY_S} to ${MAX_DELAY_S} seconds) to run it again. ` +
    `Skip the call to end the loop.`
  );
}

/**
 * One pending wakeup, one fixed-interval loop, and one live self-paced loop
 * per session. A fire delivers the prompt as a follow-up user message, which
 * runs at once when the agent is idle.
 */
export class Scheduler {
  private wakeup?: NodeJS.Timeout;
  private loop?: NodeJS.Timeout;
  private selfPaced = false;
  // A wakeup that came due while a run was in flight. Delivered on the next
  // `agent_settled` rather than by re-checking on a timer: Pi rejects prompts
  // during compaction, and polling for that costs a wakeup per second.
  private due?: string;
  // Set by a /loop command that ends or replaces the loop while a run is in
  // flight, until that run settles.
  sealed = false;
  running = false;

  constructor(private readonly pi: ExtensionAPI) {}

  fire(prompt: string): void {
    this.pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: true });
  }

  /**
   * Deliver from a timer or a settled run, where a replaced runtime is a real
   * possibility. `pi` is asserted active on send, so the throw has to be
   * caught here: an escaping error exits the whole session.
   */
  private tryFire(prompt: string): boolean {
    try {
      this.fire(prompt);
      return true;
    } catch {
      this.stopAll();
      return false;
    }
  }

  /** Record the pending work so a reload can restore it. */
  private persist(entry: WakeupEntry): void {
    try {
      this.pi.appendEntry(WAKEUP_ENTRY, entry);
    } catch {
      // Stale runtime: nothing to record, and nothing worth crashing over.
    }
  }

  /** Tombstone for an explicit cancel; a loop entry has no deadline to expire it. */
  persistCleared(): void {
    this.persist({ cleared: true });
  }

  scheduleWakeup(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.cancelWakeup();
    this.persist({ prompt, fireAt: Date.now() + seconds * 1000 });
    this.armWakeup(seconds, prompt, ctx);
  }

  private armWakeup(seconds: number, prompt: string, ctx: ExtensionContext): void {
    const deliver = () => {
      this.wakeup = undefined;
      let idle: boolean;
      try {
        idle = ctx.isIdle();
      } catch {
        // Runtime replaced: drop the wakeup instead of re-arming against it.
        this.stopAll();
        return;
      }
      // Not idle yet (a run or a manual compaction is finishing): park the
      // prompt and let `agent_settled` deliver it.
      if (!idle) {
        this.due = prompt;
        return;
      }
      this.tryFire(prompt);
    };
    this.wakeup = setTimeout(deliver, seconds * 1000);
    this.wakeup.unref();
  }

  /** Deliver a wakeup that came due mid-run. Called from `agent_settled`. */
  flushDue(ctx: ExtensionContext): void {
    const prompt = this.due;
    if (prompt === undefined) return;
    let idle: boolean;
    try {
      idle = ctx.isIdle();
    } catch {
      this.stopAll();
      return;
    }
    if (!idle) return;
    this.due = undefined;
    this.tryFire(prompt);
  }

  cancelWakeup(): boolean {
    const had = this.wakeup !== undefined || this.due !== undefined;
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
    this.due = undefined;
    return had;
  }

  startLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.persist({ prompt, loopSeconds: seconds });
    this.armLoop(seconds, prompt, ctx);
  }

  /** Re-arm a loop restored from the session file, without a second entry. */
  private armLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    // A tick that lands mid-run is dropped, so a slow iteration cannot pile up.
    this.loop = setInterval(() => {
      try {
        if (ctx.isIdle()) this.tryFire(prompt);
      } catch {
        this.stopAll();
      }
    }, seconds * 1000);
    this.loop.unref();
  }

  /** Restore a loop found in the session file after a reload or resume. */
  restoreLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.stopAll();
    this.armLoop(seconds, prompt, ctx);
  }

  private stopLoop(): boolean {
    const had = this.loop !== undefined;
    clearInterval(this.loop);
    this.loop = undefined;
    return had;
  }

  startSelfPaced(): void {
    this.selfPaced = true;
  }

  stopAll(midRun = false): boolean {
    const wakeup = this.cancelWakeup();
    const selfPaced = this.selfPaced;
    this.selfPaced = false;
    if (midRun) this.sealed = true;
    return this.stopLoop() || wakeup || selfPaced;
  }
}

export function registerScheduler(pi: ExtensionAPI, scheduler: Scheduler): void {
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
      `The delay is clamped to ${MIN_DELAY_S}-${MAX_DELAY_S} seconds. Shorter delays round up; longer ones round down.`,
      `A pending wakeup survives /reload; a deadline that passed while Pi was down is dropped rather than fired late.`,
      `Do not poll by sleeping in bash. Use schedule_wakeup or bg_task instead.`,
    ],
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.stop) {
        const had = !scheduler.sealed && scheduler.cancelWakeup();
        if (had) scheduler.persistCleared();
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
      const fireAt = new Date(Date.now() + seconds * 1000).toISOString();
      const clamped = seconds !== params.delaySeconds ? ` (clamped from ${params.delaySeconds})` : "";
      return {
        content: [{ type: "text", text: `Wakeup scheduled in ${seconds}s${clamped}, at ${fireAt}. It replaces any earlier pending wakeup.` }],
        details: { delaySeconds: seconds, fireAt, noop: params.noop === true },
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
    scheduler.flushDue(ctx);
  });
  pi.on("session_compact", (_event, ctx) => {
    scheduler.flushDue(ctx);
  });

  // A reload or resume replaces the runtime, and with it every timer this
  // module holds. Restore the pending work from the session file.
  pi.on("session_start", (event, ctx) => {
    // `new` and `fork` are different sessions: a forked copy of the entries
    // must not inherit a wakeup the original session still owns.
    if (event.reason !== "reload" && event.reason !== "resume") return;
    const plan = restorePlan(lastWakeupEntry(ctx.sessionManager.getEntries()), Date.now());
    switch (plan.kind) {
      case "none":
        return;
      case "loop":
        scheduler.restoreLoop(plan.seconds, plan.prompt, ctx);
        ctx.ui.notify(`Loop resumed after ${event.reason}: every ${plan.seconds}s. /loop stop ends it.`, "info");
        return;
      case "wakeup":
        scheduler.scheduleWakeup(plan.delayMs / 1000, plan.prompt, ctx);
        ctx.ui.notify(`Wakeup restored after ${event.reason}: fires in ${Math.round(plan.delayMs / 1000)}s.`, "info");
        return;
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
    description: "Run a prompt on an interval (/loop 5m <prompt>), self-paced (/loop <prompt>), or stop (/loop stop)",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const cmd = parseLoop(args);
      const midRun = !ctx.isIdle();

      const fire = async (prompt: string) => {
        if (midRun) {
          scheduler.scheduleWakeup(0, prompt, ctx);
          ctx.ui.notify("The loop starts once the session is idle.", "info");
          return;
        }
        scheduler.fire(prompt);
      };

      switch (cmd.kind) {
        case "usage":
          ctx.ui.notify(`${cmd.reason ? `${cmd.reason} ` : ""}Usage: /loop [interval like 5m or 1h] <prompt>, or /loop stop`, "info");
          return;
        case "stop": {
          const had = scheduler.stopAll(scheduler.running);
          if (had) scheduler.persistCleared();
          ctx.ui.notify(had ? "Loop stopped." : "No loop was running.", "info");
          return;
        }
        case "fixed": {
          const seconds = Math.max(MIN_DELAY_S, cmd.seconds);
          scheduler.stopAll(scheduler.running);
          scheduler.startLoop(seconds, cmd.prompt, ctx);
          ctx.ui.notify(`Looping every ${seconds}s. /loop stop ends it.`, "info");
          await fire(cmd.prompt);
          return;
        }
        case "dynamic":
          scheduler.stopAll(scheduler.running);
          scheduler.startSelfPaced();
          await fire(dynamicPrompt(cmd.prompt));
      }
    },
  });
}

export default function (pi: ExtensionAPI) {
  const scheduler = new Scheduler(pi);
  registerScheduler(pi, scheduler);
}
