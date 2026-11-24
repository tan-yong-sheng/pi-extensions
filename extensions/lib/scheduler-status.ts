// extensions/lib/scheduler-status.ts — rendering for /loop status and the footer
//
// Split from scheduler.ts: this module owns everything the user sees about
// armed work — the one-line footer countdown and the multi-line report —
// as pure functions over `ArmedSchedule`, so the Scheduler class stays
// about timers and the rendering stays testable without one.

/**
 * One armed piece of scheduled work, for `/loop status` and the footer.
 * At most one wakeup, one fixed loop, and one self-paced loop can be armed;
 * a wakeup and a loop can coexist because `schedule_wakeup` does not stop loops.
 */
export interface ArmedSchedule {
  kind: "wakeup" | "loop" | "self-paced";
  prompt: string;
  /** Epoch ms of the next fire; absent for a self-paced loop, which the model re-arms. */
  fireAt?: number;
  /** Fixed interval in seconds; loop only. */
  intervalSeconds?: number;
  /** The wakeup came due mid-run and waits for `agent_settled`. */
  due?: boolean;
}

/** "45s", "2m", "1h 5m" — the short countdown the footer can afford. */
export function formatCountdown(ms: number): string {
  // Round, not ceil: a footer countdown that ticks every second is noise;
  // minute granularity is the smallest unit worth showing past 60s.
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

/** "5m", "90s", "1h" — how often a loop fires. */
export function formatInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

const FOOTER_MAX = 30;

/** One short footer line for everything armed, or undefined when nothing is. */
export function footerText(items: readonly ArmedSchedule[], now: number): string | undefined {
  if (items.length === 0) return undefined;
  const parts = items.map((item) => {
    switch (item.kind) {
      case "wakeup": {
        const remaining = (item.fireAt ?? now) - now;
        return item.due || remaining <= 0 ? "wakeup now" : `wakeup ${formatCountdown(remaining)}`;
      }
      case "loop": {
        const every = item.intervalSeconds === undefined ? "" : `${formatInterval(item.intervalSeconds)} `;
        const remaining = item.fireAt === undefined ? undefined : item.fireAt - now;
        const next = remaining !== undefined && remaining > 0 ? formatCountdown(remaining) : "now";
        return `loop ${every}in ${next}`;
      }
      case "self-paced":
        return "loop self-paced";
    }
  });
  const text = `⏱ ${parts.join(" · ")}`;
  return text.length <= FOOTER_MAX ? text : `⏱ ${items.length} scheduled`;
}

function firstLine(prompt: string, max = 60): string {
  const line = prompt.split("\n", 1)[0].trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Multi-line report for `/loop status`. */
export function statusReport(items: readonly ArmedSchedule[], now: number): string {
  if (items.length === 0) {
    return "Nothing scheduled. /loop <interval> <prompt> for a fixed loop, /loop <prompt> for a self-paced one, /loop status to check, /loop stop to end.";
  }
  return items
    .map((item) => {
      const prompt = `"${firstLine(item.prompt)}"`;
      switch (item.kind) {
        case "wakeup": {
          const remaining = (item.fireAt ?? now) - now;
          const when = item.due || remaining <= 0 ? "due now (delivers when idle)" : `in ${formatCountdown(remaining)}`;
          return `• wakeup ${when} — ${prompt}`;
        }
        case "loop": {
          const every = item.intervalSeconds === undefined ? "?" : formatInterval(item.intervalSeconds);
          const remaining = item.fireAt === undefined ? undefined : item.fireAt - now;
          const next = remaining !== undefined && remaining > 0 ? `, next in ${formatCountdown(remaining)}` : "";
          return `• loop every ${every}${next} — ${prompt}`;
        }
        case "self-paced":
          return `• self-paced loop — ${prompt} (re-arms itself with schedule_wakeup; ends when it stops calling it)`;
      }
    })
    .join("\n");
}
