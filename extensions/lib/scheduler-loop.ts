// What `/loop <args>` means, and the prompt a self-paced loop re-arms with.
// Pure parsing and text, kept apart from the timers that act on it.

export const MIN_DELAY_S = 60;
// One ceiling for a wakeup delay and a loop interval: it sits just under the
// 2^31-1 ms point where Node's timers overflow and fire immediately, so the
// cap is the ceiling itself rather than an arbitrary smaller number.
export const MAX_DELAY_S = 24 * 86400;
export const MAX_LOOP_S = MAX_DELAY_S;

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

export type LoopCommand =
  | { kind: "stop" }
  | { kind: "status" }
  | { kind: "usage"; reason?: string }
  | { kind: "fixed"; seconds: number; prompt: string }
  | { kind: "dynamic"; prompt: string };

export function parseLoop(args: string): LoopCommand {
  const text = args.trim();
  if (!text) return { kind: "usage" };
  if (text === "stop") return { kind: "stop" };
  if (text === "status") return { kind: "status" };
  const m = /^(\d+)([smhd])(?:\s+([\s\S]+))?$/.exec(text);
  if (m) {
    const seconds = Number(m[1]) * UNIT_SECONDS[m[2]];
    if (!m[3]) return { kind: "usage" };
    if (seconds > MAX_LOOP_S) return { kind: "usage", reason: "Intervals over 24 days are not supported." };
    return { kind: "fixed", seconds, prompt: m[3].trim() };
  }
  return { kind: "dynamic", prompt: text };
}

/**
 * True for the two prompt shapes the self-paced loop produces: the
 * `/loop <prompt>` the model is told to re-arm with, and the
 * `dynamicPrompt()` text restored after a reload. Used to tell the loop's own
 * continuation wakeup apart from a reminder the user armed separately.
 */
export function isLoopContinuation(prompt: string): boolean {
	return prompt.startsWith("/loop ") || prompt.includes("[/loop, self-paced]");
}

/**
 * Prefix on every fixed-interval tick. A scheduled message is otherwise
 * indistinguishable from a request the user typed, and the model cannot tell
 * them apart — the header is what says "this came from /loop".
 */
export function loopTickPrompt(prompt: string): string {
	return `[loop tick · scheduled by /loop, not typed by the user]\n${prompt}`;
}

export function dynamicPrompt(prompt: string): string {
  return (
    `${prompt}\n\n` +
    `[/loop, self-paced] When this iteration is done, call schedule_wakeup with prompt "/loop ${prompt}" ` +
    `and a delay that fits what you are waiting for (${MIN_DELAY_S} to ${MAX_DELAY_S} seconds) to run it again. ` +
    `Skip the call to end the loop.`
  );
}
