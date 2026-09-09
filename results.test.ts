import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { imageContent, resultText, screenshotPath } from "./results.ts";

describe("browser result helpers", () => {
  test("joins text result items and ignores non-text content", () => {
    expect(resultText({
      content: [
        { type: "image", text: "ignored" },
        { type: "text", text: "first" },
        { type: "text" },
        { type: "text", text: "last" },
      ],
    })).toBe("first\n\nlast");
    expect(resultText({})).toBe("");
  });

  test("finds nested screenshot paths and resolves relative paths", () => {
    const cwd = "/workspaces/project";
    expect(screenshotPath(
      JSON.stringify({ result: { files: [{ path: "./screenshots/page.PNG" }] } }),
      cwd,
    )).toBe(resolve(cwd, "./screenshots/page.PNG"));
    expect(screenshotPath(
      JSON.stringify({ path: "/tmp/page.webp" }),
      cwd,
    )).toBe("/tmp/page.webp");
  });

  test("extracts screenshot paths from human-readable output", () => {
    expect(screenshotPath("saved screenshot to ../artifacts/page.jpeg", "/workspaces/project"))
      .toBe(resolve("/workspaces/project", "../artifacts/page.jpeg"));
    expect(screenshotPath("no image path here", "/workspaces/project")).toBeUndefined();
    expect(screenshotPath("not valid json ./page.png", "/workspaces/project"))
      .toBe(resolve("/workspaces/project", "./page.png"));
  });

  test("loads supported image formats as bounded base64 content", async () => {
    const root = await mkdtemp(join(tmpdir(), "web-browser-results-"));
    try {
      const png = join(root, "page.png");
      const jpeg = join(root, "page.jpeg");
      const webp = join(root, "page.webp");
      await writeFile(png, Buffer.from([0, 1, 2, 3]));
      await writeFile(jpeg, Buffer.from([4, 5, 6]));
      await writeFile(webp, Buffer.from([7, 8]));

      await expect(imageContent(undefined)).resolves.toBeUndefined();
      await expect(imageContent(join(root, "missing.png"))).resolves.toBeUndefined();
      await expect(imageContent(png)).resolves.toMatchObject({
        type: "image",
        data: Buffer.from([0, 1, 2, 3]).toString("base64"),
        mimeType: "image/png",
      });
      await expect(imageContent(jpeg)).resolves.toMatchObject({ mimeType: "image/jpeg" });
      await expect(imageContent(webp)).resolves.toMatchObject({ mimeType: "image/webp" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects images larger than the configured limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "web-browser-results-large-"));
    try {
      const large = join(root, "large.png");
      await writeFile(large, Buffer.alloc(5_000_001));
      await expect(imageContent(large)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
