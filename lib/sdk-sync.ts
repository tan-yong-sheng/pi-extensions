/**
 * Sync the typecheck SDK to the running Pi.
 *
 * The gate (sdk-gate.ts) and the watcher (sdk-watch.ts) both fail closed when
 * the SDK in node_modules disagrees with the Pi that is actually running --
 * see sdk-version.ts for why. After `pi update`, that means a manual install
 * of the running version before the gate passes again.
 *
 * This script automates exactly that step and nothing else: it asks
 * sdk-version.ts for the running Pi's version, installs that exact version
 * into node_modules WITHOUT touching package.json's `"*"` range contract
 * (npm `--no-save`, so the manifest keeps admitting whatever Pi runs --
 * commit 91d128d documents why a caret there is drift), and re-runs the
 * gate to prove the seam is checking the right SDK. It never touches the
 * contract snapshot -- if the new SDK moved the surface, `bun run watch-sdk
 * -- --accept` stays a deliberate human act.
 *
 * Usage:
 *   bun run lib/sdk-sync.ts          # install running version + re-run gate
 *   bun run sync-sdk                 # same, via package.json script
 */
import { execFileSync, spawnSync } from "node:child_process";
import { checkSdkMatch, reportSdkMismatch } from "./sdk-version.ts";

const match = checkSdkMatch();
if (match.ok) {
	console.log(`PASS: SDK already in sync -- running and installed agree on ${match.installed}.`);
	process.exit(0);
}
if (match.reason === "pi-undetectable" || match.running === null) {
	reportSdkMismatch(match, "sdk-sync");
	console.log("Cannot sync: the running Pi version is undetectable. Resolve PATH first.");
	process.exit(1);
}
console.log(`Syncing typecheck SDK to running Pi ${match.running} (installed: ${match.installed ?? "none"}) ...`);
// --no-save: the install lands in node_modules + package-lock only.
// package.json keeps `"*"` per the //dev contract (91d128d) -- the range
// admits whatever Pi runs, and the gate (not the manifest) pins the check
// to the exact running version. A caret would reintroduce manifest drift.
try {
	execFileSync(
		"npm",
		["install", "--no-save", `@earendil-works/pi-coding-agent@${match.running}`, "--no-audit", "--no-fund"],
		{ stdio: "inherit" },
	);
} catch {
	console.log("FAIL: sdk-sync -- `npm install` of the running SDK version failed.");
	process.exit(1);
}
const gate = spawnSync("bun", ["run", "gate"], { stdio: "inherit" });
process.exit(gate.status ?? 1);
