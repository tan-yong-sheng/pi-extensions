/**
 * Tests for the TokenSpeedEngine metric fixes in pi-perf.ts.
 *
 * The engine class is not exported from pi-perf.ts (it is module-private).
 * We extract it at test time by reading the source and evaluating the class
 * definition, so the tests exercise the real shipped code, not a copy.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmdirSync } from "node:fs";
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

// Take the constants from the source instead of copying them: a copied
// constant would let the tests pass against stale values after the source
// changes. Each is required to exist.
function sourceConst(name: string): string {
  const match = src.match(new RegExp(`^const ${name} = .*?;`, "m"));
  if (!match) throw new Error(`const ${name} not found in pi-perf.ts`);
  return match[0];
}

const constSrc = [
  sourceConst("COMPACTION"),
  sourceConst("WINDOW_MS"),
  sourceConst("MIN_SPAN_MS"),
  sourceConst("TOKEN_GENERATION_TOOLS"),
].join("\n");

const extracted = constSrc + "\n" + src.slice(classStart, classEnd) + "\nexport { TokenSpeedEngine, WINDOW_MS, MIN_SPAN_MS };\n";
// A private directory per run: a predictable path in the shared tmpdir would
// let a pre-created symlink redirect writeFileSync and the import below.
const tmpDir = mkdtempSync(resolve(tmpdir(), "pi-perf-engine-test-"));
const tmpFile = resolve(tmpDir, "pi-perf-engine-test.ts");
writeFileSync(tmpFile, extracted);

const { TokenSpeedEngine, WINDOW_MS, MIN_SPAN_MS } = await import(tmpFile);
unlinkSync(tmpFile);
rmdirSync(tmpDir);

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
      expect(engine.runTokens).toBe(3);
    });

    it("adds provider delta when usage increases", () => {
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 8);
      expect(engine.runTokens).toBe(8);
    });

    it("does not add 1 when providerOutput is unchanged", () => {
      // Bug 1: old code added 1 for every repeated usage value.
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 6);
      // Expected: 5 (first) + 0 (unchanged) + 0 (unchanged) + 1 (increased) = 6
      // Old buggy code produced 8.
      expect(engine.runTokens).toBe(6);
    });

    it("does not add when providerOutput regresses", () => {
      engine.recordDelta("tok", 10);
      engine.recordDelta("tok", 3);
      expect(engine.runTokens).toBe(10);
    });

    it("counts 1 per delta when the provider reports 0 output", () => {
      // The OpenAI Responses and Chat Completions providers initialise
      // usage.output to 0 and only fill it in when the response ends, so every
      // streaming delta carries providerOutput === 0.
      for (let i = 0; i < 10; i++) engine.recordDelta("tok", 0);
      expect(engine.runTokens).toBe(10);
    });

    it("keeps the estimate until the provider reports a positive count", () => {
      // The estimate runs first, then the provider's cumulative count arrives
      // and is reconciled without double counting.
      engine.recordDelta("a");
      engine.recordDelta("b");
      engine.recordDelta("c");
      expect(engine.runTokens).toBe(3);
      // Provider now claims 12 output tokens for this message.
      engine.recordDelta("d", 12);
      expect(engine.runTokens).toBe(12);
      // A later repeat of the same count must not add anything.
      engine.recordDelta("e", 12);
      expect(engine.runTokens).toBe(12);
    });

    it("reconcileTotal snaps to authoritative count", () => {
      engine.recordDelta("tok", 5);
      engine.recordDelta("tok", 5);
      // Reconcile to a different value so the snap is observable: if
      // reconcileTotal stopped snapping, the count would stay at 5.
      engine.reconcileTotal(7);
      expect(engine.runTokens).toBe(7);
    });
  });

  // ——— Bug 3: isWindow uses run elapsed, not message events ——————————————

  describe("isWindow", () => {
    it("is false during the first second of a run", () => {
      advance(500);
      // An event must be in the window, or the empty-window check alone makes
      // this false and the elapsed-time guard is never exercised.
      engine.recordDelta("tok");
      expect(engine.elapsedMs).toBeLessThan(WINDOW_MS);
      expect(engine.isWindow).toBe(false);
      // The same in-window event flips it on once a second has elapsed.
      advance(600);
      expect(engine.elapsedMs).toBeGreaterThanOrEqual(WINDOW_MS);
      expect(engine.isWindow).toBe(true);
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
      engine.pauseDecodeSpan();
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

    it("is false once every event has aged out of the window", () => {
      // One event, then let it fall outside the 1s window.
      advance(1500);
      engine.recordDelta("tok");
      expect(engine.isWindow).toBe(true);
      advance(WINDOW_MS + 100);
      // The event is still in _events but outside the window, so the window
      // is empty and the widget must show the average, not a live reading.
      expect(engine.isWindow).toBe(false);
      expect(engine.tps).toBeCloseTo((engine as any)._avg, 6);
    });
  });

  // ——— Bug 4: burst span uses stale previous event ———————————————————————

  describe("_windowTps burst handling", () => {
    it("does not extend span to an event older than WINDOW_MS", () => {
      // Push an old event 10s ago, then a burst of same-timestamp events.
      advance(-10000); // go back 10s
      engine.recordDelta("old");
      advance(10000); // back to now
      // Burst: 50 tokens all at the same timestamp.
      for (let i = 0; i < 50; i++) engine.recordDelta("burst");
      // _trimWindow advances _windowIdx past the 10s-old event but keeps it in
      // _events, so _events[_windowIdx - 1] is still that old event. The
      // burst extension is bounded by the window, so the span cannot exceed
      // WINDOW_MS: the rate must not be dragged down by a stale event.
      const tps = (engine as any)._windowTps;
      // The window holds only the 50-token burst: the 10s-old event is trimmed
      // from the window but remains in the run total.
      expect((engine as any)._sumWindow()).toBe(50);
      expect(engine.runTokens).toBe(51);
      // The span is bounded by the window, so the burst reads as
      // 50 tokens / 1s = 50 tok/s, not 5 (unbounded span) or 500 (MIN_SPAN).
      expect(tps).toBeCloseTo(50, 6);
    });

    it("reads 0 for a window with no events", () => {
      // An empty engine is still worth asserting on: a nonzero or NaN
      // reading here would be a defect, and the assertion below catches it.
      const tps = (engine as any)._windowTps;
      expect(tps).toBe(0);
      expect(Number.isNaN(tps)).toBe(false);
    });
  });

  // ——— Bug 2: _avg label —————————————————————————————————————————————————

  describe("_avg semantics", () => {
    it("excludes tool pause time but includes inter-message latency", () => {
      // Real flow: message 1 streams (2s, 100 tokens), tool runs (5s pause),
      // message 2 streams (2s latency + 2s generation, 100 tokens).
      // pauseDecodeSpan() is called on toolcall_end, resumeDecodeSpan() on next recordDelta.
      advance(2000);
      engine.stopTTFT(); // first token of message 1
      for (let i = 0; i < 100; i++) engine.recordDelta("tok");
      engine.pauseDecodeSpan();
      advance(5000);
      // Tool ends -> new message starts -> first delta resumes
      engine.stop();
      engine.start();
      // recordDelta calls resumeDecodeSpan() which adds 5000 to _pausedMs
      engine.recordDelta("tok2"); // resumes, adds 1 token
      advance(2000); // inter-message latency
      advance(2000); // second generation
      for (let i = 0; i < 99; i++) engine.recordDelta("tok"); // 99 more = 100 total for msg2
      engine.stop();

      const avg = (engine as any)._avg;
      // runTokens=200, origin=firstTokenAt(2s), end=11s, span=11-2-5=4s, avg=50
      // This includes inter-message latency (2s) but excludes tool pause (5s).
      // It is run throughput from first token, not decode-only per-message.
      expect(avg).toBeCloseTo(50, 0);
    });
  });
});
