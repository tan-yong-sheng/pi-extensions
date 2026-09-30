/** Headless modes (print/json) bind a no-op UI, so ctx.ui.notify there discards the message. Route those to stderr, which is also the only CI-visible surface. Never both: stderr would corrupt the TUI. */

export type WarningCtx = {
  hasUI: boolean;
  ui: { notify(message: string, level: "warning"): void };
};

export function notifyWarning(ctx: WarningCtx, message: string): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, "warning");
    return;
  }
  process.stderr.write(`secret-guard: ${message}\n`);
}
