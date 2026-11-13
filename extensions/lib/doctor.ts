/**
 * Report whether the binaries the extensions depend on are present, and how
 * severely their absence hurts.
 *
 * Read-only. It resolves each binary through the same `resolveExecutable` seam
 * the extensions use, so the report matches runtime behaviour rather than
 * guessing at PATH rules.
 *
 *   bun run lib/doctor.ts            # report, exit 1 if a required binary is missing
 *   bun run lib/doctor.ts --json     # machine-readable
 *   bun run lib/doctor.ts --all      # include managed binaries in the failure check
 *
 * Exit codes: 0 all good, 1 a required binary is missing, 2 usage error.
 */
import { resolveExecutable } from "./resolve-bin.ts";
import {
	BINARY_DEPENDENCIES,
	type BinaryDependency,
	type DependencySeverity,
} from "./binary-deps.ts";

interface Report {
	name: string;
	label: string;
	severity: DependencySeverity;
	found: boolean;
	path: string | null;
	consumers: string[];
	purpose: string;
	degradeMode: string | null;
	/** Whether this machine can install the binary: an install method AND a
	 * release asset for the current platform. herdr and nono ship Linux-only
	 * assets, so "installable" is false on macOS even though a recipe
	 * exists. */
	installable: boolean;
	version: string | null;
}

/** The platform token the contract's asset maps are keyed by. Bun and Node
 * report `x64` where the assets say `x86_64`, and `arm64` where some say
 * `aarch64`. */
function normalizeArch(arch: string): string {
	if (arch === "x64") return "x86_64";
	if (arch === "arm64") return "aarch64";
	return arch;
}

const PLATFORM = `${process.platform}-${normalizeArch(process.arch)}`;

function detectVersion(dep: BinaryDependency, resolved: string | null): string | null {
	if (!resolved) return null;
	try {
		const out = Bun.spawnSync([resolved, "--version"], { stdout: "pipe", stderr: "pipe" });
		const text = out.stdout.toString().trim();
		if (text) return text.split("\n")[0]!.slice(0, 60);
	} catch {
		/* a binary that cannot report a version is still present */
	}
	return null;
}

function buildReport(): Report[] {
	const reports: Report[] = [];
	for (const dep of BINARY_DEPENDENCIES) {
		const resolved = resolveExecutable(
			dep.envVar
				? { envVar: dep.envVar, names: dep.name }
				: { names: [dep.name, ...(dep.alternatives ?? [])] },
		);
		reports.push({
			name: dep.name,
			label: dep.label,
			severity: dep.severity,
			found: resolved !== null,
			path: resolved,
			consumers: [...dep.consumers],
			purpose: dep.purpose,
			degradeMode: dep.degradeMode ?? null,
			installable: dep.install !== "none" && Boolean(dep.assets?.[PLATFORM]),
			version: detectVersion(dep, resolved),
		});
	}
	return reports;
}

const args = process.argv.slice(2);
const KNOWN_FLAGS = new Set(["--json", "--all", "--help", "-h"]);

if (args.includes("--help") || args.includes("-h")) {
	console.log(
		[
			"Usage: bun run lib/doctor.ts [--json] [--all]",
			"",
			"  --json   emit JSON instead of a table",
			"  --all    treat managed binaries as required for the exit code",
			"",
			"Reports whether the external binaries the extensions depend on are",
			"present. Exits 1 when a required one is missing.",
		].join("\n"),
	);
	process.exit(0);
}

// A mistyped flag must not read as a clean bill of health. An unknown option
// exits 2 before anything is reported, so the caller cannot mistake silence
// for success.
const unknown = args.filter((a) => !KNOWN_FLAGS.has(a));
if (unknown.length > 0) {
	console.error(`Unknown option: ${unknown.join(", ")}`);
	console.error("Usage: bun run lib/doctor.ts [--json] [--all]");
	process.exit(2);
}

const reports = buildReport();

if (args.includes("--json")) {
	console.log(JSON.stringify(reports, null, 2));
} else {
	console.log("=== Extension binary dependencies ===");
	for (const r of reports) {
		const state = r.found ? "OK     " : r.severity === "required" ? "MISSING" : "absent ";
		const where = r.found ? `${r.path}${r.version ? ` (${r.version})` : ""}` : "-";
		console.log(`  [${state}] ${r.label.padEnd(8)} ${where}`);
		if (!r.found && r.degradeMode) {
			console.log(`             impact: ${r.degradeMode}`);
		}
	}
	const missingRequired = reports.filter((r) => r.severity === "required" && !r.found);
	const missingOptional = reports.filter((r) => r.severity === "optional" && !r.found);
	const missingManaged = reports.filter((r) => r.severity === "managed" && !r.found);
	console.log("");
	console.log(`  required: ${missingRequired.length} missing`);
	console.log(`  optional: ${missingOptional.length} absent`);
	console.log(`  managed : ${missingManaged.length} absent (owned by a third-party tool)`);
}

// Exit code. `--all` promotes managed binaries to required, for a machine
// that is supposed to be a full peer of the hub.
const treatManagedAsRequired = args.includes("--all");
const failing = reports.filter(
	(r) =>
		!r.found &&
		(r.severity === "required" || (treatManagedAsRequired && r.severity === "managed")),
);

if (failing.length > 0) {
	console.error("");
	console.error(
		`Missing required binary: ${failing.map((f) => f.name).join(", ")}`,
	);
	process.exit(1);
}
process.exit(0);
