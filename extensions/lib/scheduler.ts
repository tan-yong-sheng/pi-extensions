// extensions/lib/scheduler.ts — the scheduler's state and timers
//
// Split out of extensions/scheduler.ts to keep the entry file under the
// file-token gate: this module owns the armed set (one pending wakeup, one
// fixed-interval loop, one live self-paced loop) and the timers that
// deliver them; the entry file keeps the schedule_wakeup tool and /loop
// command.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SchedulerStatus, type ArmedSchedule } from "./scheduler-status.ts";
import { WAKEUP_ENTRY, type WakeupEntry } from "./scheduler-restore.ts";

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
  // Status bookkeeping: the timers above hold no prompt or deadline, so the
  // values /loop status and the footer need are mirrored here.
  private wakeupFireAt?: number;
  private wakeupPrompt?: string;
  private loopInfo?: { seconds: number; prompt: string; nextFireAt: number };
  private selfPacedPrompt?: string;
  // Footer and dock live in lib/scheduler-status.ts; it pulls the armed set
  // from status() on every refresh so it cannot hold a stale copy.
  private readonly statusSurface = new SchedulerStatus(() => this.status());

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
    this.wakeupFireAt = Date.now() + seconds * 1000;
    this.wakeupPrompt = prompt;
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
        this.refreshStatus();
        return;
      }
      this.wakeupFireAt = undefined;
      this.wakeupPrompt = undefined;
      this.tryFire(prompt);
      this.refreshStatus();
    };
    this.wakeup = setTimeout(deliver, seconds * 1000);
    this.wakeup.unref();
    this.refreshStatus();
  }

  /**
   * A self-paced loop lives only while the model keeps re-arming it: the run
   * that just settled either scheduled its next wakeup (or parked one) or it
   * didn't, and "didn't" is how the loop ends. Reap the status before
   * `flushDue` delivers a parked wakeup, or a continuing loop would look dead.
   * Called from `agent_settled`; called directly by tests.
   */
  reapSelfPaced(): void {
    if (!this.selfPaced) return;
    if (this.wakeup !== undefined || this.due !== undefined) return;
    this.selfPaced = false;
    this.selfPacedPrompt = undefined;
    this.refreshStatus();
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
    this.wakeupFireAt = undefined;
    this.wakeupPrompt = undefined;
    this.tryFire(prompt);
    this.refreshStatus();
  }

  cancelWakeup(): boolean {
    const had = this.wakeup !== undefined || this.due !== undefined;
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
    this.due = undefined;
    this.wakeupFireAt = undefined;
    this.wakeupPrompt = undefined;
    this.refreshStatus();
    return had;
  }

  startLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.persist({ prompt, loopSeconds: seconds });
    this.armLoop(seconds, prompt, ctx);
  }

  /** Re-arm a loop restored from the session file, without a second entry. */
  private armLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    // A second /loop replaces the first: clear the old interval or it keeps
    // firing its captured prompt with nothing left tracking it.
    clearInterval(this.loop);
    this.loop = undefined;
    this.loopInfo = { seconds, prompt, nextFireAt: Date.now() + seconds * 1000 };
    // A tick that lands mid-run is dropped, so a slow iteration cannot pile up.
    this.loop = setInterval(() => {
      if (this.loopInfo) this.loopInfo.nextFireAt = Date.now() + seconds * 1000;
      try {
        if (ctx.isIdle()) this.tryFire(prompt);
      } catch {
        this.stopAll();
      }
      this.refreshStatus();
    }, seconds * 1000);
    this.loop.unref();
    this.refreshStatus();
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
    this.loopInfo = undefined;
    return had;
  }

  startSelfPaced(prompt: string): void {
    this.selfPaced = true;
    this.selfPacedPrompt = prompt;
    this.refreshStatus();
  }

  stopAll(midRun = false): boolean {
    const wakeup = this.cancelWakeup();
    const selfPaced = this.selfPaced;
    this.selfPaced = false;
    this.selfPacedPrompt = undefined;
    if (midRun) this.sealed = true;
    const stopped = this.stopLoop() || wakeup || selfPaced;
    this.refreshStatus();
    return stopped;
  }

  /** What is armed right now, for `/loop status` and the footer. */
  status(): ArmedSchedule[] {
    const items: ArmedSchedule[] = [];
    if (this.due !== undefined) {
      items.push({ kind: "wakeup", prompt: this.due, fireAt: this.wakeupFireAt, due: true });
    } else if (this.wakeup !== undefined) {
      items.push({ kind: "wakeup", prompt: this.wakeupPrompt ?? "", fireAt: this.wakeupFireAt });
    }
    if (this.loopInfo !== undefined) {
      items.push({ kind: "loop", prompt: this.loopInfo.prompt, intervalSeconds: this.loopInfo.seconds, fireAt: this.loopInfo.nextFireAt });
    }
    if (this.selfPaced) {
      items.push({ kind: "self-paced", prompt: this.selfPacedPrompt ?? "" });
    }
    return items;
  }

  /** Where the footer line goes; undefined text clears it. */
  setStatusSink(sink: ((text: string | undefined) => void) | undefined): void {
    this.statusSurface.setStatusSink(sink);
  }

  /** Where the dock panel goes; undefined items clear it. */
  setDockSink(sink: ((items: readonly ArmedSchedule[] | undefined) => void) | undefined): void {
    this.statusSurface.setDockSink(sink);
  }

  private refreshStatus(): void {
    this.statusSurface.refresh();
  }
}
