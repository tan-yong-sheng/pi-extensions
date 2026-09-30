import { resolveExecutable } from "../../../lib/resolve-bin.js";

let cachedBin: string | null | undefined;

/** Misses are not cached: installing betterleaks mid-session recovers on the next scan. */
export function getBetterleaksBin(): string | null {
  if (cachedBin) return cachedBin;
  cachedBin = resolveExecutable({ envVar: "BETTERLEAKS_BIN", names: "betterleaks" }) ?? undefined;
  return cachedBin ?? null;
}
