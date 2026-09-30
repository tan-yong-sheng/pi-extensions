import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { BrowserCommandResult } from "../core/protocol.ts";

export type PathValidationError = {
  code: "path_traversal" | "unsafe_absolute_path";
  message: string;
  details: Record<string, unknown>;
};

export function pathValidationResult(
  backend: "orca" | "agent-browser",
  command: string[],
  error: PathValidationError,
): BrowserCommandResult {
  return {
    backend,
    command,
    code: 1,
    stdout: "",
    stderr: "",
    error: error.message,
    errorCode: error.code,
    errorDetails: error.details,
  };
}

async function canonicalPath(path: string): Promise<string | undefined> {
  // Annotated: `sep` is typed `"\\" | "/"`, so an inferred `current` would
  // wrongly keep that literal union and reject every dirname/join/realpath
  // result. It only ever holds a full path.
  let current: string = sep;
  for (const segment of path.split(sep)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      continue;
    }
    current = join(current, segment);
    try {
      current = await realpath(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
  }
  return current;
}

async function validateBrowserPath(
  kind: "upload" | "download",
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  const normalizedCwd = resolve(cwd);
  const canonicalCwd = await canonicalPath(normalizedCwd);
  const wasAbsolute = isAbsolute(file);
  const absolute = wasAbsolute ? file : `${normalizedCwd}${sep}${file}`;
  const canonical = canonicalCwd ? await canonicalPath(absolute) : undefined;
  const safelyContained = canonical !== undefined && canonicalCwd !== undefined &&
    (canonical === canonicalCwd || canonical.startsWith(`${canonicalCwd}${sep}`));
  if (safelyContained) return canonical;
  const code = wasAbsolute ? "unsafe_absolute_path" : "path_traversal";
  const message = code === "unsafe_absolute_path"
    ? kind === "upload"
      ? `upload file path is outside the session working directory: ${file}`
      : `download path is outside the session working directory: ${file}`
    : kind === "upload"
      ? `upload file path escapes the session working directory: ${file}`
      : `download path escapes the session working directory: ${file}`;
  return {
    code,
    message,
    details: {
      file,
      cwd: normalizedCwd,
      resolved: absolute,
      ...(canonical === undefined ? { reason: "path_could_not_be_resolved" } : {}),
      suggested_action: code === "unsafe_absolute_path"
        ? "Use a path relative to the session working directory or a reviewed absolute path within it."
        : "Provide a path relative to the session working directory.",
    },
  };
}

export function validateUploadPath(
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  return validateBrowserPath("upload", file, cwd);
}

export function validateDownloadPath(
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  return validateBrowserPath("download", file, cwd);
}

export async function validateUploadFiles(
  files: string[],
  cwd: string,
): Promise<string[] | PathValidationError> {
  const validatedFiles: string[] = [];
  for (const file of files) {
    const validated = await validateUploadPath(file, cwd);
    if (typeof validated !== "string") return validated;
    validatedFiles.push(validated);
  }
  return validatedFiles;
}
