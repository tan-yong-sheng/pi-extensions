import { readFile } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { isRecord } from "../core/args.ts";
import { MAX_IMAGE_BYTES } from "../core/limits.ts";

export function resultText(result: {
  content?: Array<{ type?: string; text?: string }>;
}): string {
  return (result.content ?? [])
    .filter((item) => item?.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}

export function screenshotPath(
  output: string,
  cwd: string,
): string | undefined {
  const candidates: string[] = [];
  try {
    const parsed = JSON.parse(output) as unknown;
    const visit = (value: unknown) => {
      if (typeof value === "string" && /\.(?:png|jpe?g|webp)$/i.test(value))
        candidates.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (isRecord(value)) Object.values(value).forEach(visit);
    };
    visit(parsed);
  } catch {
    // The CLI normally emits human-readable output, so scan that below.
  }
  candidates.push(
    ...(output.match(/(?:\/|\.?\.\/)[^\s"']+\.(?:png|jpe?g|webp)/gi) ?? []),
  );
  for (const candidate of candidates) {
    return isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
  }
  return undefined;
}

export async function imageContent(file: string | undefined) {
  if (!file) return undefined;
  try {
    const data = await readFile(file);
    if (data.byteLength > MAX_IMAGE_BYTES) return undefined;
    const ext = extname(file).toLowerCase();
    const mimeType =
      ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".webp"
          ? "image/webp"
          : "image/png";
    return {
      type: "image" as const,
      data: data.toString("base64"),
      mimeType,
    };
  } catch {
    return undefined;
  }
}
