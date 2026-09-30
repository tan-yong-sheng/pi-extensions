/**
 * Backend-neutral BrowserCommand argument access rules.
 *
 * Both browser adapters and the Pi tool layer normalize the same loosely
 * typed tool args. This module owns that normalization so neither adapter
 * imports it through the other adapter's home.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function strictStringArrayArg(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const normalized = value.map((item) => typeof item === "string" ? item.trim() : "");
  return normalized.every((item) => item.length > 0) ? normalized : undefined;
}

export function booleanArg(value: unknown): boolean {
  return value === true;
}

export function flattenArguments(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.args)) return value;
  const { args: nested, ...outer } = value;
  return { ...outer, ...nested };
}
