import { describe, expect, it, beforeAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { delimiter } from "node:path";
import { scanArgs, scanEnv } from "../src/core/scanner.js";

/**
 * The scanner runs as a child process, so its environment is the first thing an
 * attacker with a buggy or swapped binary would read. These tests pin both halves of
 * that contract: the environment is an allowlist, and the stripped environment still
 * lets betterleaks reach the right verdict — because a strip that silently turned
 * every scan into "unavailable" would be fail-closed and withhold every tool result.
 */

const hasBetterleaks =
  existsSync("/home/linuxbrew/.linuxbrew/bin/betterleaks") ||
  spawnSync("betterleaks", ["--version"], { stdio: "ignore" }).status === 0;

describe("scanEnv is an allowlist", () => {
  it("passes no secret-bearing variable from the parent", () => {
    process.env.OCR_FAKE_API_KEY = "not-a-real-key";
    try {
      const env = scanEnv();
      expect(env.OCR_FAKE_API_KEY).toBeUndefined();
      expect(env.PATH).toBeTruthy();
    } finally {
      delete process.env.OCR_FAKE_API_KEY;
    }
  });

  it("cannot be configured out of band through the environment", () => {
    process.env.GITLEAKS_CONFIG = "/tmp/attacker.toml";
    try {
      // The rule is "config is not respected", so the child must not even see the key.
      expect(scanEnv().GITLEAKS_CONFIG).toBeUndefined();
    } finally {
      delete process.env.GITLEAKS_CONFIG;
    }
  });

  it("keeps the vars betterleaks plausibly needs", () => {
    const env = scanEnv();
    expect(Object.keys(env).every((k) => k === "PATH" || k === "HOME" || k.length <= 10)).toBe(true);
    expect(env.PATH?.split(delimiter).length).toBeGreaterThan(1);
  });
});

describe.if(hasBetterleaks)("betterleaks still reaches a verdict with the stripped env", () => {
  let key: string;

  beforeAll(() => {
    key = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      // Both encodings are required: every overload takes an
      // RSAKeyPairOptions<PubF, PrivF>, which declares publicKeyEncoding as
      // mandatory. Node itself tolerates omitting it, but that asymmetric
      // shape is not modelled, so the call matched no overload.
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    }).privateKey;
  });

  const scanWith = (text: string) =>
    spawnSync("betterleaks", scanArgs(), { input: text, env: scanEnv(), stdio: ["pipe", "ignore", "pipe"] });

  it("exits 1 for a private key and 0 for clean text", () => {
    // Generated locally and never leaves the machine: stdin, not argv, not a fixture.
    expect(scanWith(key).status).toBe(1);
    expect(scanWith("hello world, nothing sensitive here\n").status).toBe(0);
  });

  it("sees no credentials through the environment", () => {
    process.env.OCR_FAKE_API_KEY = "not-a-real-key";
    try {
      // If the key leaked into the child env, the child sees it; assert our own view.
      expect(scanEnv().OCR_FAKE_API_KEY).toBeUndefined();
    } finally {
      delete process.env.OCR_FAKE_API_KEY;
    }
  });
});
