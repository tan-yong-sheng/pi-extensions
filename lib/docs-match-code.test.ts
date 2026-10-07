import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

// Retro ENV #1: docs-match-code is required (CODING_STANDARDS.md §7,
// rule.json `**/*.{md}`) but was enforced only by per-file LLM judgment —
// 4 OCR rounds caught 12 findings, incl. a `background:true` recipe for a
// tool with no such param and stale env-var rows for a removed backend.
// This pins the mechanical subset: env-var tables, script names, and
// dependency rows must resolve to code/config. Prose claims stay with OCR.

const ROOT = path.resolve(import.meta.dir, "..");

function mdFiles(): string[] {
	const out: string[] = [];
	const walk = (dir: string, rel: string) => {
		for (const entry of fs.readdirSync(dir)) {
			if (entry === "node_modules" || entry === ".git" || entry === ".lavish") continue;
			const full = path.join(dir, entry);
			const relFull = rel === "" ? entry : `${rel}/${entry}`;
			if (fs.statSync(full).isDirectory()) walk(full, relFull);
			else if (entry.endsWith(".md")) out.push(relFull);
		}
	};
	walk(ROOT, "");
	return out;
}

function codeText(): string {
	const chunks: string[] = [];
	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir)) {
			if (entry === "node_modules" || entry === ".git" || entry === ".lavish") continue;
			const full = path.join(dir, entry);
			if (fs.statSync(full).isDirectory()) { walk(full); continue; }
			if (entry.endsWith(".ts")) chunks.push(fs.readFileSync(full, "utf-8"));
		}
	};
	walk(ROOT);
	return chunks.join("\n");
}

describe("docs-match-code pins (retro ENV #1)", () => {
	test("every `bun run <script>` named in docs exists in package.json scripts", () => {
		const scripts = Object.keys(
			(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8")) as { scripts: Record<string, string> }).scripts,
		).filter((k) => !k.startsWith("//"));
		const bad: string[] = [];
		for (const rel of mdFiles()) {
			const src = fs.readFileSync(path.join(ROOT, rel), "utf-8");
			for (const m of src.matchAll(/bun run ([a-z0-9:_-]+)/g)) {
				if (!scripts.includes(m[1]!)) bad.push(`${rel}: bun run ${m[1]}`);
			}
		}
		expect(bad).toEqual([]);
	});

	test("every ALL_CAPS env-var named in DEPENDENCIES.md is read somewhere in code", () => {
		const deps = fs.readFileSync(path.join(ROOT, "DEPENDENCIES.md"), "utf-8");
		// Scope to the override table ("| Binary | Env-var override |"):
		// prose backticks elsewhere name constants (SCANNER_ENV_KEYS,
		// HOST_PACKAGES), not overrides — harvesting every ALL_CAPS
		// token over-accepts and under-specifies at once.
		const table = deps.split("| Binary | Env-var override |")[1]?.split("\n\n")[0] ?? "";
		const names = new Set<string>();
		for (const m of table.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)) names.add(m[1]!);
		expect(names.size).toBeGreaterThan(0);
		const code = codeText();
		// A bare substring mention (comment, fixture, install hint) does
		// not prove the override is wired: require an actual env lookup
		// (`process.env.X`) or resolver registration (`envVar: "X"`).
		const missing = [...names].filter(
			(n) => !code.includes(`process.env.${n}`) && !code.includes(`envVar: "${n}"`),
		);
		expect(missing).toEqual([]);
	});

	test("every `file.ts`-shaped backtick path in DEPENDENCIES.md quick-reference resolves", () => {
		const deps = fs.readFileSync(path.join(ROOT, "DEPENDENCIES.md"), "utf-8");
		const table = deps.split("## Notes")[0]!;
		const bad: string[] = [];
		for (const m of table.matchAll(/`([^`]*\.ts[^`]*)`/g)) {
			const candidate = m[1]!.replace(/\/$/, "");
			if (candidate.includes("*") || candidate.includes(" ")) continue;
			if (!fs.existsSync(path.join(ROOT, candidate))) bad.push(candidate);
		}
		expect(bad).toEqual([]);
	});
});
