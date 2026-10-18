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

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const MIN_DELAY_S = 60;
const MAX_DELAY_S = 3600;
// setInterval treats a delay above 2^31-1 ms as 1 ms.
const MAX_LOOP_S = 24 * 86400;
const IDLE_RETRY_MS = 1000;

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
  // Set by a /loop command that ends or replaces the loop while a run is in
  // flight, until that run settles.
  sealed = false;
  running = false;

  constructor(private readonly pi: ExtensionAPI) {}

  fire(prompt: string): void {
    this.pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: true });
  }

  scheduleWakeup(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.cancelWakeup();
    const deliver = () => {
      // Pi rejects prompts during manual compaction. Keep the wakeup pending
      // until idle, including while a run or compaction is still finishing.
      if (!ctx.isIdle()) {
        this.wakeup = setTimeout(deliver, IDLE_RETRY_MS).unref();
        return;
      }
      this.wakeup = undefined;
      this.fire(prompt);
    };
    this.wakeup = setTimeout(deliver, seconds * 1000);
    this.wakeup.unref();
  }

  cancelWakeup(): boolean {
    const had = this.wakeup !== undefined;
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
    return had;
  }

  startLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    // A tick that lands mid-run is dropped, so a slow iteration cannot pile up.
    this.loop = setInterval(() => ctx.isIdle() && this.fire(prompt), seconds * 1000);
    this.loop.unref();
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
    description: `Schedule this session to be re-invoked with a prompt after delaySeconds (clamped to ${MIN_DELAY_S}-${MAX_DELAY_S}), once the session is idle. One wakeup is pending at a time: a new call replaces it, and stop: true cancels it. Used by /loop's self-paced mode.`,
    parameters: wakeupParams,
    promptSnippet: "Re-invoke this session with a prompt after a delay",
    promptGuidelines: [
      `Use schedule_wakeup when you need to act later: a follow-up, a poll for a state change you cannot subscribe to, or a self-paced loop.`,
      `One wakeup is pending at a time. A new call replaces any earlier one; stop: true cancels it.`,
      `The delay is clamped to ${MIN_DELAY_S}-${MAX_DELAY_S} seconds. Shorter delays round up; longer ones round down.`,
      `Do not poll by sleeping in bash. Use schedule_wakeup or bg_task instead.`,
    ],
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (params.stop) {
        const had = !scheduler.sealed && scheduler.cancelWakeup();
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
  pi.on("agent_settled", () => {
    scheduler.running = false;
    scheduler.sealed = false;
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
        case "stop":
          ctx.ui.notify(scheduler.stopAll(scheduler.running) ? "Loop stopped." : "No loop was running.", "info");
          return;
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
