import { describe, expect, it } from "bun:test";
import {
  CERT_BEGIN_RE,
  PRIVATE_BEGIN_RE,
  PRIVATE_END_RE,
  hasCertBegin,
  hasPrivateBegin,
  hasPrivateEnd,
  isPartialPrivateKey,
  isPrivateTailOnly,
} from "../src/core/pem.js";
import { scanArgs, DEFAULT_CONFIDENCE } from "../src/core/scanner.js";
import { MAX_SCAN_CHARS, TAIL_SCAN_CHARS, windowsForScan } from "../src/core/policy.js";

const HEAD = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...29 lines, no END"; // gitleaks:allow
const FULL = "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----";
const TAIL = "remaining base64...\n-----END RSA PRIVATE KEY-----";
const MIDDLE = "MIIE...more base64, no markers...";
const CERT =
  "-----BEGIN CERTIFICATE-----\nMIIDQTCCAimgAwIBAgITBmyfz5m/jAo54vB4ikPmljZbyjANBgkqhkiG9w0BAQsFADA5\n-----END CERTIFICATE-----";

describe("pem helpers (P2a/P2b true-gap shims)", () => {
  it("matches BEGIN/END/CERT headers", () => {
    expect(PRIVATE_BEGIN_RE.test(HEAD)).toBe(true);
    expect(PRIVATE_END_RE.test(FULL)).toBe(true);
    expect(CERT_BEGIN_RE.test(CERT)).toBe(true);
    expect(hasPrivateBegin(HEAD)).toBe(true);
    expect(hasPrivateEnd(TAIL)).toBe(true);
    expect(hasCertBegin(CERT)).toBe(true);
  });

  it("does not confuse CERT with private key", () => {
    expect(hasPrivateBegin(CERT)).toBe(false);
    expect(hasCertBegin(HEAD)).toBe(false);
  });

  it("detects head-only partial (BEGIN without END)", () => {
    expect(isPartialPrivateKey(HEAD)).toBe(true);
    expect(isPartialPrivateKey(FULL)).toBe(false);
    expect(isPartialPrivateKey(TAIL)).toBe(false);
    expect(isPartialPrivateKey(MIDDLE)).toBe(false);
  });

  it("detects tail-only (END without BEGIN)", () => {
    expect(isPrivateTailOnly(TAIL)).toBe(true);
    expect(isPrivateTailOnly(FULL)).toBe(false);
    expect(isPrivateTailOnly(HEAD)).toBe(false);
    expect(isPrivateTailOnly(MIDDLE)).toBe(false);
  });
});

describe("windowsForScan (F1 fix)", () => {
  it("returns the whole text when within budget", () => {
    expect(windowsForScan("hello")).toEqual(["hello"]);
    expect(windowsForScan("x".repeat(MAX_SCAN_CHARS))).toHaveLength(1);
  });

  it("scans head + tail for oversized inputs", () => {
    const text = "H".repeat(MAX_SCAN_CHARS + 100) + "T".repeat(TAIL_SCAN_CHARS);
    const windows = windowsForScan(text);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toHaveLength(MAX_SCAN_CHARS);
    expect(windows[1]).toHaveLength(TAIL_SCAN_CHARS);
    expect(windows[0]).toBe(text.slice(0, MAX_SCAN_CHARS));
    expect(windows[1]).toBe(text.slice(-TAIL_SCAN_CHARS));
  });
});

describe("scanArgs confidence (P8)", () => {
  it("defaults to low with no flag", () => {
    expect(DEFAULT_CONFIDENCE).toBe("low");
    expect(scanArgs("low")).not.toContain("--confidence");
  });

  it("appends --confidence for medium/high", () => {
    expect(scanArgs("medium")).toEqual([
      "stdin",
      "--no-banner",
      "--log-level",
      "fatal",
      "--timeout",
      "20",
      "--ignore-gitleaks-allow",
      "--confidence",
      "medium",
    ]);
    expect(scanArgs("high")).toContain("high");
  });
});
