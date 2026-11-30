// extensions/lib/scheduler.ts — the scheduler's state and timers
//
// Split from extensions/scheduler.ts: this module owns the armed set (one
// pending wakeup, one fixed-interval loop, one live self-paced loop) and the
// timers that deliver them. extensions/scheduler.ts keeps the entry-point
// side: the schedule_wakeup tool and the /loop command.
//
// The class is deliberately free of UI and of the session file: it takes the
// armed set as input and reports what is armed, so the restore logic, the
// footer and the dock can all read one source of truth.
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
// ── Durability (why the session entry exists) ──────────────────────────────
//
// A reload also replaces this module, so in-memory timers cannot survive it.
// The armed set is recorded with `pi.appendEntry` (durable, and excluded from
// model context) and restored on the next `session_start` for a reload or
// resume of the same session. The entry holds the WHOLE armed set, so a
// wakeup and a loop can both come back.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SchedulerStatus, type ArmedSchedule } from "./scheduler-status.ts";
import { schedulerEntry, WAKEUP_ENTRY, type ArmedSet, type SchedulerEntry } from "./scheduler-restore.ts";
import { MIN_DELAY_S, dynamicPrompt, isLoopContinuation, loopTickPrompt } from "./scheduler-loop.ts";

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
  /**
   * A prompt waiting for the idle session, kept out of the wakeup slot so a
   * pending wakeup survives a `/loop` started mid-run. Not persisted: the
   * loop it starts is, so a reload loses only the immediate first iteration.
   */
  private queued?: string;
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
  // Whether the armed wakeup is the self-paced loop's own continuation. The
  // loop re-arms through the same `schedule_wakeup` tool a user reminder uses,
  // so ownership is inferred from the prompt shape `dynamicPrompt()` produces.
  private loopWakeup = false;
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
  private persist(entry: SchedulerEntry): void {
    try {
      this.pi.appendEntry(WAKEUP_ENTRY, entry);
    } catch {
      // Stale runtime: nothing to record, and nothing worth crashing over.
    }
  }

  /**
   * Record the whole armed set.
   *
   * One entry holds everything that is armed, so a wakeup and a loop can
   * both survive a reload: writing one slot per change meant the last write
   * won and the other was silently dropped. An empty set is written as a
   * tombstone, which is what stops a loop from resurrecting after
   * `/loop stop` — a loop entry has no deadline to expire it.
   */
  persistArmed(): void {
    const armed: ArmedSet = {};
    if (this.due !== undefined) {
      armed.wakeup = { prompt: this.due, fireAt: this.wakeupFireAt ?? Date.now(), pending: true };
    } else if (this.wakeup !== undefined) {
      armed.wakeup = { prompt: this.wakeupPrompt ?? "", fireAt: this.wakeupFireAt ?? Date.now() };
    }
    if (this.loopInfo !== undefined) {
      armed.loop = { prompt: this.loopInfo.prompt, loopSeconds: this.loopInfo.seconds };
    }
    if (this.selfPaced) {
      armed.selfPaced = { prompt: this.selfPacedPrompt ?? "" };
    }
    this.persist(schedulerEntry(armed));
  }

  /** Tombstone for an explicit cancel; a loop entry has no deadline to expire it. */
  persistCleared(): void {
    this.persist({ cleared: true });
  }

  scheduleWakeup(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.cancelWakeup();
    this.armWakeup(seconds, prompt, ctx);
    this.persistArmed();
  }

  private armWakeup(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.wakeupFireAt = Date.now() + seconds * 1000;
    this.wakeupPrompt = prompt;
    this.loopWakeup = isLoopContinuation(prompt);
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
        this.persistArmed();
        return;
      }
      this.wakeupFireAt = undefined;
      this.wakeupPrompt = undefined;
      this.loopWakeup = false;
      this.tryFire(prompt);
      this.refreshStatus();
      this.persistArmed();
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
    if (this.wakeup !== undefined || this.due !== undefined || this.queued !== undefined) return;
    this.selfPaced = false;
    this.selfPacedPrompt = undefined;
    this.refreshStatus();
    this.persistArmed();
  }

  /** Deliver a wakeup that came due mid-run. Called from `agent_settled`. */
  flushDue(ctx: ExtensionContext): void {
    if (this.due === undefined && this.queued === undefined) return;
    let idle: boolean;
    try {
      idle = ctx.isIdle();
    } catch {
      this.stopAll();
      return;
    }
    if (!idle) return;
    const due = this.due;
    const queued = this.queued;
    this.due = undefined;
    this.queued = undefined;
    // Only the consumed wakeup loses its metadata: a queued prompt may be the
    // only thing flushed here, and the armed timer must keep its deadline for
    // status() and the durable entry.
    if (due !== undefined) {
      this.wakeupFireAt = undefined;
      this.wakeupPrompt = undefined;
      this.loopWakeup = false;
      this.tryFire(due);
    }
    if (queued !== undefined) this.tryFire(queued);
    this.refreshStatus();
    this.persistArmed();
  }

  cancelWakeup(): boolean {
    const had = this.wakeup !== undefined || this.due !== undefined;
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
    this.due = undefined;
    this.wakeupFireAt = undefined;
    this.wakeupPrompt = undefined;
    this.loopWakeup = false;
    this.refreshStatus();
    return had;
  }

  startLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    this.armLoop(seconds, prompt, ctx);
    this.persistArmed();
  }

  /** Re-arm a loop restored from the session file, without a second entry. */
  private armLoop(seconds: number, prompt: string, ctx: ExtensionContext): void {
    // A second /loop replaces the first: clear the old interval or it keeps
    // firing its captured prompt with nothing left tracking it.
    clearInterval(this.loop);
    this.loop = undefined;
    this.loopInfo = { seconds, prompt, nextFireAt: Date.now() + seconds * 1000 };
    // A tick that lands mid-run is queued, not dropped: the single `queued`
    // slot coalesces missed ticks into one catch-up delivered when the run
    // settles, so a slow iteration still cannot pile up.
    this.loop = setInterval(() => {
      if (this.loopInfo) this.loopInfo.nextFireAt = Date.now() + seconds * 1000;
      const tick = loopTickPrompt(prompt);
      try {
        if (ctx.isIdle()) this.tryFire(tick);
        else this.queueFire(tick);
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
    // Only the loop is replaced: a wakeup restored moments ago must survive.
    this.clearLoopState();
    this.armLoop(seconds, prompt, ctx);
    // Write the set back so the entry holds the wakeup restored before this
    // plan and the loop beside it — otherwise a second reload loses the loop.
    this.persistArmed();
  }

  private stopLoop(): boolean {
    const had = this.loop !== undefined;
    clearInterval(this.loop);
    this.loop = undefined;
    this.loopInfo = undefined;
    return had;
  }

  /**
   * Forget the loop and the self-paced marker, leaving any pending wakeup
   * alone. A wakeup and a loop are independent schedules: one replacing the
   * other would silently drop work the user had armed.
   */
  private clearLoopState(): boolean {
    const had = this.stopLoop();
    const selfPaced = this.selfPaced;
    this.selfPaced = false;
    this.selfPacedPrompt = undefined;
    return had || selfPaced;
  }

  /**
   * Stop the loop and the self-paced marker, and record what is left so a
   * reload restores the same set. A self-paced loop continues through its
   * wakeup — after a reload that wakeup carries dynamicPrompt() and gives
   * the model a turn to re-arm — so stopping the loop must stop the wakeup
   * too, or `/loop stop` resurrects the loop it just ended. A fixed loop
   * leaves a separately armed wakeup alone.
   */
  stopLoops(midRun = false): boolean {
    const selfPaced = this.selfPaced;
    // Only the loop's own continuation wakeup is cancelled: a reminder the user
    // armed separately must survive `/loop stop`.
    const ownsWakeup = this.loopWakeup;
    const stopped = this.clearLoopState();
    if (selfPaced && ownsWakeup) this.cancelWakeup();
    // A queued first iteration belongs to the loop that just stopped.
    this.queued = undefined;
    if (midRun) this.sealed = true;
    this.refreshStatus();
    this.persistArmed();
    return stopped;
  }

  startSelfPaced(prompt: string): void {
    this.selfPaced = true;
    this.selfPacedPrompt = prompt;
    this.refreshStatus();
    this.persistArmed();
  }

  /**
   * Queue a one-shot prompt for the next idle moment. Unlike a zero-delay
   * wakeup it leaves the wakeup slot alone, so starting a loop mid-run no
   * longer drops a wakeup the user armed separately.
   */
  queueFire(prompt: string): void {
    this.queued = prompt;
    this.refreshStatus();
  }

  /**
   * Restore a self-paced loop after a reload.
   *
   * The marker alone would die at the first settle: a self-paced loop
   * continues only while the model keeps re-arming, and nothing prompts the
   * model after a reload. So the loop is restored together with one wakeup
   * that gives the model a turn to re-arm — the same shape the loop had
   * before the reload.
   */
  restoreSelfPaced(prompt: string, ctx: ExtensionContext): void {
    this.selfPaced = true;
    this.selfPacedPrompt = prompt;
    this.refreshStatus();
    if (this.wakeup === undefined && this.due === undefined) {
      this.armWakeup(MIN_DELAY_S, dynamicPrompt(prompt), ctx);
    }
    this.persistArmed();
  }

  /**
   * Drop everything armed. Used when the runtime is gone (a reload, a
   * shutdown) or when an error means the schedule cannot be trusted — the
   * durable entry is left alone, so a reload restores what it recorded.
   */
  stopAll(midRun = false): boolean {
    const wakeup = this.cancelWakeup();
    this.queued = undefined;
    const stopped = this.clearLoopState() || wakeup;
    if (midRun) this.sealed = true;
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
