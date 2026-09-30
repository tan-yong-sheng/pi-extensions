/** Opt-in strict posture: an unavailable scanner withholds instead of warning, in every mode. Off by default so a missing optional binary can't wedge headless runs. */
export function strictEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PI_SECRET_GUARD_STRICT?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}
