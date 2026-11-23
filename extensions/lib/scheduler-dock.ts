// extensions/lib/scheduler-dock.ts — the "what is armed" panel above the editor
//
// The footer answers *when* ("wakeup 15m · loop 9m in 8m") and ticks once a
// second. The dock answers *what*: one line per armed item with its prompt
// and an absolute next fire ("at 14:37"), so it only re-renders when the set
// changes or the minute turns over. A Scheduler holds at most three items —
// one wakeup, one fixed loop, one self-paced loop — so the panel is capped at
// three lines and needs no expand/collapse like todo's unbounded list.

import type { Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { cutByGrapheme } from "./output-limits.ts";
import { formatInterval, type ArmedSchedule } from "./scheduler-status.ts";

/** Characters of prompt text a dock line keeps before it is ellipsized. */
const MAX_PROMPT_CHARS = 48;

const GLYPHS = { wakeup: "⏱", loop: "↻", "self-paced": "↻" } as const;

/** Local HH:MM: the dock states an absolute fire time, not a countdown. */
function clockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function clipPrompt(prompt: string): string {
  const clean = replaceControlCharacters(prompt).trim();
  if (clean.length <= MAX_PROMPT_CHARS) return clean;
  return `${cutByGrapheme(clean, MAX_PROMPT_CHARS - 1)}…`;
}

function label(item: ArmedSchedule): string {
  switch (item.kind) {
    case "wakeup":
      if (item.due) return "wakeup now";
      return item.fireAt === undefined ? "wakeup" : `wakeup at ${clockTime(item.fireAt)}`;
    case "loop": {
      const every = `loop every ${formatInterval(item.intervalSeconds ?? 0)}`;
      return item.fireAt === undefined ? every : `${every} · next ${clockTime(item.fireAt)}`;
    }
    case "self-paced":
      // The model re-arms this one; there is no deadline to show.
      return "self-paced loop";
  }
}

/** One line per armed item, at most three, clipped to the widget width. */
export function schedulerDockLines(
  items: readonly ArmedSchedule[],
  width: number,
  theme: Theme,
): string[] {
  return items.slice(0, 3).map((item) => {
    const glyph = theme.fg("accent", GLYPHS[item.kind]);
    const prompt = clipPrompt(item.prompt);
    const quoted = prompt === "" ? "" : ` ${theme.fg("dim", `"${prompt}"`)}`;
    const line = `${glyph} ${theme.fg("text", label(item))}${quoted}`;
    return truncateToWidth(line, width);
  });
}

/**
 * Widget factory for one snapshot of armed items. The snapshot is frozen at
 * registration, so the panel re-renders only when the caller registers a new
 * one — which `dockSignature` limits to once a minute.
 */
export function schedulerDockWidget(items: readonly ArmedSchedule[]) {
  const snapshot = items;
  return (_tui: TUI, theme: Theme): Component => ({
    render: (width: number) => schedulerDockLines(snapshot, width, theme),
    invalidate: () => {},
  });
}
