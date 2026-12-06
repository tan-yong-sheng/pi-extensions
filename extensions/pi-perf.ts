// pi-perf — minimal performance monitor for pi.
// Shows: ↑ HH:MM:SS  ⏱ 9.4s  TTFT 450ms  ⚡ 411.8 tok/s        (live 1s window, default)
//        ↑ HH:MM:SS  ⏱ 9.4s  TTFT 450ms  ⚡ 38.2 tok/s avg   (decode avg since first token, <1s or settled)
// ⏱ is wall time: it counts from the start of the run through tool calls and
// waits, and only stops at agent_settled. tok/s is a decode metric, so its span
// still excludes non-generation tool time.
// WINDOW_MS=1000 live = sum(tokens in [now-1s,now])/span, avg = totalTokens/(now-firstToken-paused)

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ——— types ————————————————————————————————————————————————————————

/**
 * Derived from the real extension context rather than re-declared locally: a
 * local `fg: (s: string, t: string) => string` property is not assignable from
 * `Theme.fg(color: ThemeColor, text: string)`, which made every handler below
 * fail overload resolution.
 */
type Theme = ExtensionContext["ui"]["theme"];

// ——— state —————————————————————————————————————————————————————————————————

const state = {
  when: null as Date | null,
  tick: null as ReturnType<typeof setInterval> | null,
  /** True once a run clock is armed; cleared on settle or session reset. */
  clockArmed: false,
};

function resetState(): void {
  state.when = null;
  state.clockArmed = false;
  if (state.tick) {
    clearInterval(state.tick);
    state.tick = null;
  }
}

// ——— metrics ————————————————————————————————————————————————————————————————

/** ANSI truecolor prefix for a TPS value. */
function clr(v: number): string {
  if (v >= 45) return "\x1b[38;2;68;221;255m";
  if (v >= 30) return "\x1b[38;2;0;255;136m";
  if (v >= 15) return "\x1b[38;2;255;170;0m";
  return "\x1b[38;2;255;68;68m";
}

interface Unit { n: number; s: string }

/** Build a display string from a list of (count, label) pairs. */
function join(parts: Unit[]): string {
  const filtered = parts.filter((p) => p.n > 0);
  return filtered
    .slice(0, 2)
    .map((p) => `${p.n}${p.s}`)
    .join(" ");
}

/** Human-friendly duration with adaptive units: s / min / h / d / mo / yr. Keeps s until 1d. */
function fmt(ms: number): string {
  if (ms <= 0) return "--";

  const s = Math.floor(ms / 1000);
  const min = Math.floor(s / 60);
  const h = Math.floor(min / 60);
  const d = Math.floor(h / 24);
  const mo = Math.floor(d / 30);
  const yr = Math.floor(d / 365);

  if (min < 1) return `${s}s`;
  if (h < 1) return join([{ n: min, s: "min" }, { n: s % 60, s: "s" }]);
  if (d < 1) {
    // Keep seconds until 1d: h min s (fixes 1.1h decimal bug that lost 5min+s)
    const remMin = min % 60;
    const remS = s % 60;
    const parts: Unit[] = [
      { n: h, s: "h" },
      { n: remMin, s: "min" },
      { n: remS, s: "s" },
    ];
    const filtered = parts.filter((p) => p.n > 0);
    return filtered.slice(0, 3).map((p) => `${p.n}${p.s}`).join(" ");
  }
  if (mo < 1) return join([{ n: d, s: "d" }, { n: h % 24, s: "h" }]);
  if (yr < 1) return join([{ n: mo, s: "mo" }, { n: d % 30, s: "d" }]);
  return join([{ n: yr, s: "yr" }, { n: Math.floor((d % 365) / 30), s: "mo" }]);
}

// ——— engine —————————————————————————————————————————————————————————————

const COMPACTION = 1000;
const WINDOW_MS = 1000; // live sliding window for tok/s
const MIN_SPAN_MS = 100;
const TOKEN_GENERATION_TOOLS = new Set(["edit", "write"]);

class TokenSpeedEngine {
  isStreaming = false;
  /** Output tokens for the assistant message currently streaming. */
  tokenCount = 0;
  startTime = 0;
  endTime = 0;
  ttftStart = 0;
  ttftEnd = 0;

  /** When > 0, elapsedMs is frozen at this timestamp (set by settle()). */
  private _frozenAt = 0;
  /** When the current assistant message started streaming. */
  private _messageStart = 0;
  /** First-token timestamp of the run (0 until it arrives). Kept across messages in one run. */
  private _firstTokenAt = 0;
  private _events: { t: number; n: number }[] = [];
  private _windowIdx = 0;
  /** Output tokens counted so far for the current assistant message. */
  private _messageTokens = 0;
  private _isPaused = false;
  private _startPause = 0;
  private _pausedMs = 0;

  /** Begin a new assistant message. Keeps tokenCount/run state cumulative. Keeps the tool-time accumulator across the gap. */
  start(): void {
    if (this.isStreaming) return;
    this.isStreaming = true;
    // tokenCount is run-cumulative: only reset() clears it (armRun). Per-message reset would undercount multi-LLM-call turns.
    this._messageStart = Date.now();
    this.endTime = this._messageStart;
    this._events = [];
    this._windowIdx = 0;
    this._messageTokens = 0;
  }

  /** Record the run start: TTFT count-up origin and the elapsed clock. */
  startTTFT(): void {
    const now = Date.now();
    this.ttftStart = now;
    this.ttftEnd = 0;
    // A run already in flight keeps its origin. pi delivers a mid-run steer or
    // follow-up as a user message_start inside that same run, and re-origining
    // here put startTime after an already-open pause, so elapsedMs went negative
    // and the widget rendered "--" until decoding outran the pause.
    if (this.startTime === 0) this.startTime = now;
  }

  /** Record the first-token arrival: per-response origin, plus the run-level TTFT once. */
  stopTTFT(): void {
    const now = Date.now();
    if (this.ttftEnd === 0) this.ttftEnd = now;
    if (this._firstTokenAt === 0) this._firstTokenAt = now;
  }

  /** End a streaming session and release memory. Does NOT freeze elapsed. Keeps the tool-time accumulator across the gap. */
  stop(): void {
    this.isStreaming = false;
    this.endTime = Date.now();
    this._events = [];
    this._windowIdx = 0;
  }

  /** Freeze the elapsed timer at the current moment — called once at agent_settled. */
  settle(): void {
    if (this._isPaused) {
      this._pausedMs += Date.now() - this._startPause;
      this._isPaused = false;
    }
    this._frozenAt = Date.now();
    this.isStreaming = false;
    // A run that failed or was aborted before any token never reaches
    // stopTTFT() via message_update, leaving the count-up running forever.
    this.stopTTFT();
    // `endTime` keeps the last message's own end (set by stop()) so the
    // settled average is not diluted by the tail between stop() and settle().
    this._events = [];
    this._windowIdx = 0;
  }

  /** Clear all state so a new agent session starts fresh. */
  reset(): void {
    this.isStreaming = false;
    this.tokenCount = 0;
    this.startTime = 0;
    this.endTime = 0;
    this.ttftStart = 0;
    this.ttftEnd = 0;
    this._frozenAt = 0;
    this._events = [];
    this._windowIdx = 0;
    this._messageTokens = 0;
    this._messageStart = 0;
    this._firstTokenAt = 0;
    this._isPaused = false;
    this._startPause = 0;
    this._pausedMs = 0;
  }

  /**
   * Exclude non-generation tool time from the tok/s average. The elapsed clock
   * is wall time and ignores this; only the decode-rate span subtracts it.
   */
  pause(): void {
    if (!this.isStreaming || this._isPaused) return;
    this._isPaused = true;
    this._startPause = Date.now();
  }

  private resume(): void {
    if (!this._isPaused) return;
    this._isPaused = false;
    this._pausedMs += Date.now() - this._startPause;
  }

  /**
   * Record a streaming delta. Counts output tokens for the current message.
   *
   * Providers report usage two different ways: some send a cumulative output
   * count during the stream, others only fill it in at the end of the
   * response and report 0 (or nothing) while the text is streaming. So a
   * reported count is authoritative when it is positive and ahead of the
   * tokens counted so far; non-positive or missing usage falls back to one
   * token per delta event, while a stale positive count adds nothing.
   */
  recordDelta(delta: string, providerOutput?: number): void {
    if (!this.isStreaming) return;
    if (this._isPaused) this.resume();
    if (providerOutput !== undefined && providerOutput > 0) {
      // Provider reported a cumulative output count for this message.
      const diff = providerOutput - this._messageTokens;
      if (diff > 0) this._addTokens(diff);
      if (providerOutput > this._messageTokens) this._messageTokens = providerOutput;
    } else {
      // No provider usage yet: estimate one token per delta event.
      this._addTokens(1);
      this._messageTokens += 1;
    }
  }

  /** Snap the current message's total to the authoritative provider count. */
  reconcileTotal(n: number): void {
    if (n > 0) this.tokenCount = n;
  }

  /**
   * Wall milliseconds since the run started, including tool calls and waits.
   * Live count-up from startTime until settle() is called, then frozen.
   */
  get elapsedMs(): number {
    if (this.startTime === 0) return 0;
    if (this._frozenAt > 0) return this._frozenAt - this.startTime;
    return Date.now() - this.startTime;
  }

  /**
   * Time to first token in ms.
   * Before the first token arrives, shows a live count-up from user message submission.
   */
  get ttft(): number {
    if (this.ttftStart === 0) return 0;
    if (this.ttftEnd !== 0) return this.ttftEnd - this.ttftStart;
    return Date.now() - this.ttftStart;
  }

  /** True when live 1s window is active: streaming + ≥1s elapsed + window has events. */
  get isWindow(): boolean {
    if (!this.isStreaming) return false;
    if (this.elapsedMs < WINDOW_MS) return false;
    // Trim first: the window index is stale until it is advanced, so checking
    // _events.length alone would report a live window whose events have all
    // aged out. renderLine reads this before tps, and tps falls back to the
    // run average when the window is empty, so a stale true here renders the
    // average without its " avg" label.
    this._trimWindow(Date.now() - WINDOW_MS);
    return this._windowIdx < this._events.length;
  }

  /**
   * Tokens per second via 1-second sliding window while streaming.
   * Falls back to run average (no window) during the first second, when the
   * window has no events, or when stopped.
   */
  get tps(): number {
    if (!this.isStreaming) return this._avg;
    if (this.elapsedMs < WINDOW_MS) return this._avg;
    return this._windowTps;
  }

  /**
   * Run-average tokens per second, measured from the first token of the run.
   * tokenCount is run-cumulative; the span excludes tool time (pause) but
   * includes inter-message latency and model request time, so this is a
   * run throughput rate, not a decode-only rate.
   */
  private get _avg(): number {
    if (this.tokenCount === 0) return 0;
    // Run origin: first token of the run, fall back to first message start.
    const origin = this._firstTokenAt !== 0 ? this._firstTokenAt : this._messageStart;
    if (origin === 0) return 0;
    const end = this.isStreaming ? Date.now() : this.endTime;
    const extraPaused = this._isPaused ? Date.now() - this._startPause : 0;
    const rawSpanMs = end - origin - this._pausedMs - extraPaused;
    const span = Math.max(rawSpanMs / 1000, 0.1);
    return this.tokenCount / span;
  }

  /** Sliding-window TPS over the most recent WINDOW_MS window. */
  private get _windowTps(): number {
    const now = Date.now();
    this._trimWindow(now - WINDOW_MS);
    if (this._windowIdx >= this._events.length) return this._avg;

    const sum = this._sumWindow();
    if (sum === 0) return this._avg;

    let spanStart = this._events[this._windowIdx].t;
    // Burst fix (from pi-token-speed SlidingWindow): if all events in window share the same
    // timestamp (provider buffered then flushed), extend span to include gap before burst.
    // The extension is bounded by the window itself: the event before the window
    // can be arbitrarily old, and an unbounded span would understate the rate,
    // while a zero span would overstate it.
    const firstT = this._events[this._windowIdx].t;
    const lastT = this._events[this._events.length - 1].t;
    if (firstT === lastT && this._windowIdx > 0) {
      const prevT = this._events[this._windowIdx - 1].t;
      spanStart = Math.max(prevT, now - WINDOW_MS);
    }
    const span = Math.max((now - spanStart) / 1000, MIN_SPAN_MS / 1000);

    return sum / span;
  }

  /** Advance _windowIdx past events older than cutoff. */
  private _trimWindow(cutoff: number): void {
    while (this._windowIdx < this._events.length && this._events[this._windowIdx].t < cutoff) {
      this._windowIdx++;
    }
  }

  /** Sum tokens in the active window starting at _windowIdx. */
  private _sumWindow(): number {
    let sum = 0;
    for (let i = this._windowIdx; i < this._events.length; i++) {
      sum += this._events[i].n;
    }
    return sum;
  }

  /** Push a timestamped token batch and compact the events array when the dead prefix exceeds the threshold. */
  private _addTokens(n: number): void {
    if (n <= 0) return;
    this.tokenCount += n;
    this._events.push({ t: Date.now(), n });

    if (this._windowIdx >= COMPACTION) {
      this._events = this._events.slice(this._windowIdx);
      this._windowIdx = 0;
    }
  }
}

const engine = new TokenSpeedEngine();

// ——— widget ————————————————————————————————————————————————————————————————

function timeStr(t: Theme): string {
  if (!state.when) return "";
  const s = state.when.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return t.fg("dim", `↑ ${s}`);
}

function elapsedStr(): string {
  const ms = engine.elapsedMs;
  if (ms <= 0) return "--";
  return fmt(ms);
}

function ttftStr(): string {
  const ms = engine.ttft;
  if (ms <= 0) return "--";
  return fmt(ms);
}

function tpsStr(v: number): string {
  if (v <= 0) return "--";
  return `${v.toFixed(1)} tok/s`;
}

function renderLine(t: Theme): string | null {
  if (!state.when) return null;
  // Read once: the tps getter advances its sliding window on every read.
  const isWindow = engine.isWindow;
  const tps = engine.tps;
  const tpsPart = `⚡ ${clr(tps)}${tpsStr(tps)}\x1b[0m` + (isWindow ? "" : t.fg("dim", " avg"));
  const parts = [
    timeStr(t),
    t.fg("dim", `⏱ ${elapsedStr()}`),
    t.fg("dim", `TTFT ${ttftStr()}`),
    tpsPart,
  ];
  return parts.join("  ");
}

// ——— handlers —————————————————————————————————————————————————————————————

function setWidget(ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  const rendered = renderLine(ctx.ui.theme);
  if (rendered) ctx.ui.setWidget("perf", [rendered]);
}

function startTicker(ctx: ExtensionContext): void {
  if (state.tick) clearInterval(state.tick);
  if (!ctx.hasUI) return;
  state.tick = setInterval(() => setWidget(ctx), 1000);
}

function onSessionStart(): void {
  if (engine.isStreaming) engine.stop();
  resetState();
}

function onSessionShutdown(): void {
  if (engine.isStreaming) engine.stop();
  resetState();
}

/** Arm a fresh run clock and render the widget. */
function armRun(ctx: ExtensionContext): void {
  resetState();
  engine.reset();
  state.when = new Date();
  state.clockArmed = true;
  engine.startTTFT();
  setWidget(ctx);
}

/**
 * Runs started by an extension custom message (`sendCustomMessage` with
 * `triggerTurn`) never emit before_agent_start, so without this the clock would
 * stay frozen at the previous run's value and `state.when` would be stale.
 */
function onAgentStart(ctx: ExtensionContext): void {
  if (!state.clockArmed) armRun(ctx);
}

function onTurnStart(_e: any, ctx: ExtensionContext): void {
  startTicker(ctx);
}

function onMessageStart(e: any, ctx: ExtensionContext): void {
  if (!e.message) return;

  if (e.message.role === "user") {
    // Only a genuine run origin arms the clock. A steer/follow-up queued while
    // the agent is running reaches this same branch mid-run, and re-arming here
    // discarded the run's elapsed time and TTFT.
    if (!state.clockArmed) armRun(ctx);
    else setWidget(ctx);
  }

  if (e.message.role === "assistant") {
    engine.start();
  }
}

// fallow-ignore-next-line complexity
function onMessageUpdate(e: any, ctx: ExtensionContext): void {
  const ev = e.assistantMessageEvent;
  if (!ev) return;

  if (ev.type === "text_start" || ev.type === "thinking_start" || ev.type === "toolcall_start") {
    engine.stopTTFT();
    if (!engine.isStreaming) engine.start();
  }

  if (ev.type === "text_delta" || ev.type === "thinking_delta") {
    engine.recordDelta(ev.delta ?? "", ev.partial?.usage?.output);
  } else if (ev.type === "toolcall_delta") {
    const toolCall = ev.partial?.content?.[ev.contentIndex ?? 0] as any;
    if (toolCall?.type === "toolCall" && TOKEN_GENERATION_TOOLS.has(toolCall.name)) {
      engine.recordDelta(ev.delta ?? "", ev.partial?.usage?.output);
    }
  } else if (ev.type === "toolcall_end") {
    const toolCall = ev.partial?.content?.[ev.contentIndex ?? 0] as any;
    if (toolCall?.type === "toolCall" && !TOKEN_GENERATION_TOOLS.has(toolCall.name)) {
      engine.pause();
    }
  }

  setWidget(ctx);
}

function onMessageEnd(e: any, ctx?: ExtensionContext): void {
  const msg = e.message;
  if (msg == null) return;
  if (msg.role !== "assistant") return;
  // Run total is set on agent_end (sum of all assistant+toolResult usage) so multi-LLM-call turns are not undercounted.
  engine.stop();
  if (ctx) setWidget(ctx);
}

function onAgentEnd(e: any, ctx?: ExtensionContext): void {
  const messages = (e as any)?.messages as any[] | undefined;
  if (!Array.isArray(messages) || messages.length === 0) return;
  let total = 0;
  for (const m of messages) {
    if (m.role === "assistant" && m.usage?.output) total += m.usage.output;
    else if (m.role === "toolResult" && m.usage?.output) total += m.usage.output;
  }
  if (total > 0) engine.reconcileTotal(total);
  if (ctx) setWidget(ctx);
}

function onTurnEnd(_e?: any, ctx?: ExtensionContext): void {
  if (engine.isStreaming) engine.stop();
  if (ctx) setWidget(ctx);
}

function onAgentSettled(_e?: any, ctx?: ExtensionContext): void {
  engine.settle();
  state.clockArmed = false;
  if (state.tick) {
    clearInterval(state.tick);
    state.tick = null;
  }
  if (ctx) setWidget(ctx);
}

// ——— entry point ————————————————————————————————————————————————————————————

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async () => onSessionStart());
  pi.on("session_shutdown", async () => onSessionShutdown());
  pi.on("before_agent_start", async (_e: any, ctx: ExtensionContext) => armRun(ctx));
  pi.on("agent_start", async (_e: any, ctx: ExtensionContext) => onAgentStart(ctx));
  pi.on("turn_start", async (_e: any, ctx: ExtensionContext) => onTurnStart(_e, ctx));
  pi.on("message_start", async (e: any, ctx: ExtensionContext) => onMessageStart(e, ctx));
  pi.on("message_update", async (e: any, ctx: ExtensionContext) => onMessageUpdate(e, ctx));
  pi.on("message_end", async (e: any, ctx: ExtensionContext) => onMessageEnd(e, ctx));
  pi.on("agent_end", async (e: any, ctx: ExtensionContext) => onAgentEnd(e, ctx));
  pi.on("turn_end", async (e: any, ctx: ExtensionContext) => onTurnEnd(e, ctx));
  pi.on("agent_settled", async (e: any, ctx: ExtensionContext) => onAgentSettled(e, ctx));
}
