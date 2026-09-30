/**
 * Two-tier gate for the Pi SDK seam.
 *
 * Pi loads extensions through jiti, which transpiles without typechecking. So a
 * breaking SDK change is erased at load and arrives in a live session as a
 * runtime `undefined` — which is exactly how `git-repo-guard.ts` became a
 * permanent no-op. This gate turns that silence into a report.
 *
 * Tier 1 — SDK surface. Hard-fails at zero. This is the resilience gate: the
 *   seam itself breaking, or any NEW error in a file that imports a host
 *   package. Fails closed, because drift lands in exactly those files.
 *
 * Tier 2 — the rest of the project. Ratcheted per file against a stored
 *   baseline, so the count can only fall. Never blocks on pre-existing
 *   internal type debt, which is deliberately not this gate's business.
 *
 * Usage:
 *   bun run lib/sdk-gate.ts                 # both tiers
 *   bun run lib/sdk-gate.ts --tier sdk      # tier 1 only
 *   bun run lib/sdk-gate.ts --update-baseline
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSdkMatch, reportSdkMismatch } from "./sdk-version.ts";
import { PROBE_DIR, isManaged, syncGeneratedTsconfig } from "./managed.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = join(ROOT, "lib", ".sdk-gate-baseline.json");

/**
 * The five packages Pi supplies to extensions at runtime (Pi docs/packages.md).
 * They must be declared in peerDependencies and never bundled.
 */
const HOST_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "typebox",
] as const;

/** Tool-generated files: never edited, never ratcheted, never blamed. */
const args = new Set(process.argv.slice(2));
const updateBaseline = args.has("--update-baseline");
const sdkOnly = args.has("--tier") && process.argv.includes("sdk");

// ── collect sources ──────────────────────────────────────────────────────────
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === ".lavish") continue;
    if (entry === PROBE_DIR) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const relOf = (f: string) => relative(ROOT, f).split("\\").join("/");

/**
 * Files that actually import a host package — where SDK drift can land.
 *
 * Matched on import/dynamic-import specifiers, not on the package name
 * appearing anywhere. A file that merely names the packages (a config list, a
 * doc comment) is not on the seam, and treating it as such would make Tier 1
 * stricter than intended and mislabel its errors as drift.
 */
const sdkFiles = new Set<string>();
for (const file of files) {
  if (isManaged(relOf(file))) continue;
  const src = readFileSync(file, "utf8");
  const importsHost = HOST_PACKAGES.some((p) => {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `(?:from|import|require)\\s*\\(?\\s*["']${esc}(?:/[^"']*)?["']`,
    ).test(src);
  });
  if (importsHost) sdkFiles.add(relOf(file));
}

// ── refresh the generated tsconfig from lib/managed.ts ───────────────────────
// tsconfig.json extends tsconfig.generated.json for its `exclude`, and a
// child config's `exclude` replaces the parent's. So the generated file has to
// be written before tsc runs, or a newly-added managed extension would be
// typechecked (and blamed) until someone remembered.
syncGeneratedTsconfig();

// ── the typecheck must be reading the SDK that is actually running ───────────
// Extensions load the SDK from Pi's bundled copy at runtime, but from
// node_modules at typecheck time. If those disagree, every .d.ts consulted
// below is the wrong version and a clean report means nothing. Fail before
// running tsc rather than reporting a confident pass.
const sdkMatch = checkSdkMatch();
if (!sdkMatch.ok) {
  reportSdkMismatch(sdkMatch, "gate");
  process.exit(1);
}

// ── run tsc ──────────────────────────────────────────────────────────────────
const tsc = join(ROOT, "node_modules", ".bin", "tsc");
const proc = spawnSync(tsc, ["-p", join(ROOT, "tsconfig.json"), "--pretty", "false"], {
  cwd: ROOT,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
if (proc.error) {
  console.error(`✗ could not run tsc: ${proc.error.message}`);
  console.error("  Run `npm install` in the extensions directory first.");
  process.exit(2);
}

interface Diagnostic {
  file: string;
  line: number;
  code: string;
  message: string;
}

// tsc emits `path(line,col): error TSxxxx: message`, then indented continuations.
const diagnostics: Diagnostic[] = [];
for (const raw of (proc.stdout || "").split("\n")) {
  const m = raw.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/);
  if (m) {
    diagnostics.push({ file: relOf(m[1]), line: Number(m[2]), code: m[4], message: m[5] });
  }
}

const countByFile = new Map<string, number>();
for (const d of diagnostics) countByFile.set(d.file, (countByFile.get(d.file) ?? 0) + 1);

// ── baseline ─────────────────────────────────────────────────────────────────
interface Baseline {
  generatedAt: string;
  sdkVersion: string;
  total: number;
  perFile: Record<string, number>;
}

let baseline: Baseline = { generatedAt: "never", sdkVersion: "unknown", total: 0, perFile: {} };
try {
  baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
} catch {
  /* first run */
}

if (updateBaseline) {
  const perFile: Record<string, number> = {};
  for (const [f, n] of [...countByFile].sort()) perFile[f] = n;
  let sdkVersion = "unknown";
  try {
    sdkVersion = JSON.parse(
      readFileSync(join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8"),
    ).version;
  } catch { /* keep unknown */ }
  const next: Baseline = {
    generatedAt: new Date().toISOString(),
    sdkVersion,
    total: diagnostics.length,
    perFile,
  };
  writeFileSync(BASELINE_PATH, JSON.stringify(next, null, 2) + "\n");
  console.log(`✓ baseline written: ${next.total} errors across ${Object.keys(perFile).length} files`);
  console.log(`  SDK ${sdkVersion} · ${BASELINE_PATH}`);
  process.exit(0);
}

// ── tier 1: SDK surface, hard-fail at zero ───────────────────────────────────
const seamBreak: Diagnostic[] = [];
const newInSdkFile: Diagnostic[] = [];

for (const d of diagnostics) {
  // The seam itself broke — a host package stopped resolving.
  if (d.code === "TS2307" && HOST_PACKAGES.some((p) => d.message.includes(p))) {
    seamBreak.push(d);
    continue;
  }
  // Drift inside a file that talks to the SDK. Compare against the baseline
  // count for that file: a line already accounted for is pre-existing debt.
  const known = baseline.perFile[d.file] ?? 0;
  const seenSoFar = diagnostics.filter((x) => x.file === d.file).indexOf(d) + 1;
  if (sdkFiles.has(d.file) && seenSoFar > known) newInSdkFile.push(d);
}

const t1 = [...seamBreak, ...newInSdkFile];

// ── tier 2: per-file ratchet ────────────────────────────────────────────────
const regressions: { file: string; baseline: number; now: number }[] = [];
for (const [file, now] of countByFile) {
  const was = baseline.perFile[file] ?? 0;
  if (now > was) regressions.push({ file, baseline: was, now });
}

// ── report ───────────────────────────────────────────────────────────────────
// Plain text only. No ANSI escapes: this output is read in logs, CI, and
// plain terminals, where escape bytes are noise at best and corrupt captured
// output at worst. Status is carried by words, not colour.
const header = (s: string) => console.log(s);
const note = (s: string) => console.log(s);

if (!sdkOnly) {
  header("Tier 2 - project ratchet (per file)");
  if (baseline.generatedAt === "never") {
    note("  no baseline yet - run with --update-baseline");
  } else {
    const was = Object.values(baseline.perFile).reduce((a, b) => a + b, 0);
    const delta = diagnostics.length - was;
    const trend = delta > 0 ? `UP +${delta}` : delta < 0 ? `DOWN ${delta}` : "unchanged";
    console.log(`  ${was} -> ${diagnostics.length} errors (${trend})  baseline ${baseline.sdkVersion}`);
  }
  for (const r of regressions.sort((a, b) => b.now - b.baseline - (a.now - a.baseline))) {
    console.log(`  ${r.file}: ${r.baseline} -> ${r.now}`);
  }
  console.log();
}

header("Tier 1 - SDK surface (must be zero)");
if (t1.length === 0) {
  console.log(`  PASS: 0 - ${sdkFiles.size} SDK-touching files clean, seam intact`);
} else {
  for (const d of seamBreak) console.log(`  SEAM  ${d.file}:${d.line} ${d.code} ${d.message}`);
  for (const d of newInSdkFile) console.log(`  DRIFT ${d.file}:${d.line} ${d.code} ${d.message}`);
}

// ── verdict ──────────────────────────────────────────────────────────────────
const failed = t1.length > 0 || regressions.length > 0;
if (failed) {
  console.log();
  console.log(`FAIL: gate failed - ${t1.length} SDK-surface, ${regressions.length} ratchet regression(s)`);
  process.exit(1);
}
console.log();
console.log("PASS: gate passed");
