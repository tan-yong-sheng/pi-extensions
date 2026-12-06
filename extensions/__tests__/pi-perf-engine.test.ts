/**
 * Tests for the TokenSpeedEngine metric fixes in pi-perf.ts.
 *
 * The engine class is not exported from pi-perf.ts (it is module-private).
 * We extract it at test time by reading the source and evaluating the class
 * definition, so the tests exercise the real shipped code, not a copy.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(__dirname, "../pi-perf.ts"), "utf8");

// Extract the class and its constants, then transpile with bun's TypeScript
// support by writing to a temp .ts file and importing it.
const classStart = src.indexOf("class TokenSpeedEngine");
const classEnd = src.indexOf("\nconst engine = new TokenSpeedEngine");
if (classStart < 0 || classEnd < 0) throw new Error("TokenSpeedEngine not found in pi-perf.ts");

const constSrc = `
const COMPACTION = 1000;
const WINDOW_MS = 1000;
const MIN_SPAN_MS = 100;
const TOKEN_GENERATION_TOOLS = new Set(["edit", "write"]);
`;

const extracted = constSrc + "\n" + src.slice(classStart, classEnd) + "\nexport { TokenSpeedEngine };\n";
const tmpFile = resolve(tmpdir(), `pi-perf-engine-test-${Date.now()}.ts`);
writeFileSync(tmpFile, extracted);

const { TokenSpeedEngine } = await import(tmpFile);
unlinkSync(tmpFile);

describe("TokenSpeedEngine", () => {
  let engine: InstanceType<typeof TokenSpeedEngine>;
  let now: number;
  let realNow: () => number;

  beforeEach(() => {
    now = 1_000_000;
    realNow = Date.now;
    Date.now = () => now;
    engine = new TokenSpeedEngine();
    engine.reset();
    engine.startTTFT();
    engine.start();
  });

  afterEach(() => {
    Date.now = realNow;
  });

  function advance(ms: number) {
    now += ms;
  }

  // ——— Bug 1: provider token counting ————————————————————————————————————

  describe("recordDelta provider token counting", () => {
    it("counts 1 per delta when providerOutput is undefined", () => {
      engine.recordDelta("tok");
      engine.recordDelta("tok");
      engine.recordDelta("tok");
      expect(engine.tokenCount).toBe(3);
    });

    it("adds provider delta when usage increases", () => {
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 8);
      expect(engine.tokenCount).toBe(8);
    });

    it("does not add 1 when providerOutput is unchanged", () => {
      // Bug 1: old code added 1 for every repeated usage value.
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 6);
      // Expected: 5 (first) + 0 (unchanged) + 0 (unchanged) + 1 (increased) = 6
      // Old buggy code produced 8.
      expect(engine.tokenCount).toBe(6);
    });

    it("does not add when providerOutput regresses", () => {
      engine.recordDelta("tok", 10);
      engine.recordDelta("tok", 3);
      expect(engine.tokenCount).toBe(10);
    });

    it("reconcileTotal snaps to authoritative count", () => {
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      engine.reconcileTotal(5);
      expect(engine.tokenCount).toBe(5);
    });
  });

  // ——— Bug 3: isWindow uses run elapsed, not message events ——————————————

  describe("isWindow", () => {
    it("is false during the first second of a run", () => {
      advance(500);
      expect(engine.isWindow).toBe(false);
    });

    it("is true after 1s with events in the window", () => {
      advance(1500);
      engine.recordDelta("tok");
      expect(engine.isWindow).toBe(true);
    });

    it("is false after 1s but with no events (new message after tool pause)", () => {
      // Simulate: 2s generation, 10s tool pause, new message starts.
      advance(2000);
      engine.recordDelta("tok");
      engine.pause();
      advance(10000);
      engine.stop();
      engine.start(); // clears _events
      advance(50);
      engine.recordDelta("tok2"); // 1 event, but window may not have enough
      // After 50ms, the window (last 1000ms) has 1 event. isWindow should be
      // true because elapsedMs >= 1000 AND there is 1 event in the window.
      // The bug was: isWindow=true even with ZERO events. Test the zero-event case.
      engine.stop();
      engine.start(); // clears _events again
      advance(100);
      // No deltas yet — _events is empty
      expect(engine.isWindow).toBe(false);
    });

    it("is false when streaming but no events recorded", () => {
      engine.stop();
      engine.start();
      advance(2000);
      // No recordDelta calls — _events is empty
      expect(engine.isStreaming).toBe(true);
      expect(engine.elapsedMs).toBeGreaterThanOrEqual(1000);
      expect(engine.isWindow).toBe(false);
    });
  });

  // ——— Bug 4: burst span uses stale previous event ———————————————————————

  describe("_windowTps burst handling", () => {
    it("does not extend span to an event older than WINDOW_MS", () => {
      // Push an old event 10s ago, then a burst of same-timestamp events.
      advance(-10000); // go back 10s
      engine.recordDelta("old", 1);
      advance(10000); // back to now
      // Burst: 50 tokens all at the same timestamp.
      // Use undefined providerOutput so each delta counts 1 token.
      for (let i = 0; i < 50; i++) engine.recordDelta("burst");
      // _trimWindow removes events older than now-1000ms. The "old" event is
      // 10s old, so it should be trimmed. _windowIdx points to the first burst event.
      // firstT === lastT (all burst events share timestamp). _windowIdx > 0 is
      // false after trimming (old event was trimmed, _windowIdx=0... wait).
      // Actually _trimWindow advances _windowIdx past old events but does NOT
      // remove them from _events. So _events[0] is still "old", _windowIdx=1.
      // The burst fix checks _events[_windowIdx - 1] = _events[0] = "old".
      // With the fix, now - prevT = 10000 > WINDOW_MS, so spanStart stays at
      // firstT (the burst timestamp), giving a very high TPS.
      // Without the fix, spanStart = "old".t, giving ~5 tok/s.
      const tps = (engine as any)._windowTps;
      // With fix: span is ~0 (MIN_SPAN_MS=100ms), sum=50, tps ~500
      // Without fix: span is ~10s, tps ~5
      expect(tps).toBeGreaterThan(100);
    });
  });

  // ——— Bug 2: _avg label —————————————————————————————————————————————————

  describe("_avg semantics", () => {
    it("excludes tool pause time but includes inter-message latency", () => {
      // Real flow: message 1 streams (2s, 100 tokens), tool runs (5s pause),
      // message 2 streams (2s latency + 2s generation, 100 tokens).
      // pause() is called on toolcall_end, resume() on next recordDelta.
      advance(2000);
      engine.stopTTFT(); // first token of message 1
      for (let i = 0; i < 100; i++) engine.recordDelta("tok");
      engine.pause();
      advance(5000);
      // Tool ends -> new message starts -> first delta resumes
      engine.stop();
      engine.start();
      // recordDelta calls resume() which adds 5000 to _pausedMs
      engine.recordDelta("tok2"); // resumes, adds 1 token
      advance(2000); // inter-message latency
      advance(2000); // second generation
      for (let i = 0; i < 99; i++) engine.recordDelta("tok"); // 99 more = 100 total for msg2
      engine.stop();

      const avg = (engine as any)._avg;
      // tokenCount=200, origin=firstTokenAt(2s), end=11s, span=11-2-5=4s, avg=50
      // This includes inter-message latency (2s) but excludes tool pause (5s).
      // It is run throughput from first token, not decode-only per-message.
      expect(avg).toBeCloseTo(50, 0);
    });
  });
});
