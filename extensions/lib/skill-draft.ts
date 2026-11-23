// Skill drafting: pure logic shared by the Pi extension (skill-drafter.ts) and
// the magpie plugin. A "draft" is a SKILL.md written under <root>/.drafts/, which
// is invisible to Pi's skill loader because dot-directories are skipped. A draft
// only becomes a live skill when it is promoted to <root>/<name>/SKILL.md by a
// human-run command, so a bad auto-draft can never be executed as a procedure.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

export const DRAFTS_DIRNAME = ".drafts";

/** Directories a draft may never be written into, resolved from the home dir. */
export function forbiddenRoots(home: string = homedir()): string[] {
	return [join(home, ".pi", "agent", "skills"), join(home, ".agents", "skills")];
}

export function skillsRoot(home: string = homedir()): string {
	return join(home, "tan-yong-sheng", "skills");
}

export function draftsDir(root: string): string {
	return join(root, DRAFTS_DIRNAME);
}

/**
 * Real path of `path`, resolving symlinks for the longest existing prefix and
 * re-appending the missing tail. Lexical `resolve` is not enough: a symlinked
 * root (or a symlinked `.drafts`) would otherwise slip past the forbidden-root
 * check while writes follow the link into a live skills directory.
 */
export function realpathDeep(path: string): string {
	let current = resolve(path);
	const missing: string[] = [];
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) return current;
		missing.unshift(basename(current));
		current = parent;
	}
	const base = realpathSync(current);
	return missing.length === 0 ? base : join(base, ...missing);
}

// Case-insensitive filesystems (macOS, Windows) treat ~/.agents/SKILLS as the
// same directory as ~/.agents/skills; Linux does not, so folding there would
// falsely refuse a legitimately different path.
const CASE_FOLD = process.platform === "darwin" || process.platform === "win32";

export function isForbiddenPath(path: string, home: string = homedir()): boolean {
	const fold = (value: string) => (CASE_FOLD ? value.toLowerCase() : value);
	const resolved = fold(realpathDeep(path));
	return forbiddenRoots(home).some((dir) => {
		const forbidden = fold(realpathDeep(dir));
		return resolved === forbidden || resolved.startsWith(forbidden + sep);
	});
}

/** Mirrors Pi's validateName (dist/core/skills.js): lowercase, digits, hyphens. */
export function validateName(name: string): string | null {
	if (!/^[a-z0-9-]+$/.test(name) || name.length > 64 || name.startsWith("-") || name.endsWith("-") || name.includes("--")) {
		return "Skill names use lowercase letters, digits and single hyphens, max 64 chars.";
	}
	return null;
}

/** Mirrors Pi's validateDescription: required, non-empty, max 1024 chars. */
export function validateDescription(description: string): string | null {
	if (!description.trim()) return "A description is required: it is the only field the skill index searches.";
	if (description.length > 1024) return "Description must be at most 1024 characters.";
	return null;
}

export function slugify(input: string): string {
	const slug = input
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-")
		.slice(0, 64)
		.replace(/-+$/g, "");
	return slug || "untitled";
}

export interface SkillDraftFields {
	name: string;
	description: string;
	body: string;
}

/** Renders a SKILL.md: YAML frontmatter (name, description) + markdown body. */
export function buildSkillMarkdown({ name, description, body }: SkillDraftFields): string {
	return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
}

export function assertDraftFields(fields: SkillDraftFields): void {
	const nameError = validateName(fields.name);
	if (nameError) throw new Error(`Invalid skill name "${fields.name}": ${nameError}`);
	const descError = validateDescription(fields.description);
	if (descError) throw new Error(descError);
	if (!fields.body.trim()) throw new Error("A skill body is required.");
}

/** Max accepted body size; keeps a stray huge body from stalling the host. */
export const MAX_BODY_CHARS = 64 * 1024;

/**
 * Strips credentials from text before it is persisted. Auto-drafts capture raw
 * command lines and error output, and a failed `curl -H "Authorization: Bearer …"`
 * would otherwise write the token into a file that lives in a git repository.
 */
export function redactSecrets(text: string): string {
	return text
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[redacted-token]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted-token]")
		.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted-token]")
		.replace(/\bxox[bpoa]-[A-Za-z0-9-]{10,}\b/g, "[redacted-token]")
		.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted-token]")
		.replace(/([?&](?:api[_-]?key|token|secret|access_token|password|client_secret)=)[^&\s"']+/gi, "$1[redacted]")
		.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[redacted]");
}

export function uniqueDraftPath(dir: string, name: string): string {
	let candidate = join(dir, name, "SKILL.md");
	let n = 2;
	while (existsSync(candidate)) {
		candidate = join(dir, `${name}-${n}`, "SKILL.md");
		n += 1;
	}
	return candidate;
}

/**
 * Reserves `<dir>/<name>` and returns its path, or null when the name is taken.
 * `mkdirSync` without `recursive` fails with EEXIST if the directory is already
 * there, which is what makes the claim atomic between two concurrent sessions.
 */
function claimDraftDir(dir: string, name: string): string | null {
	const skillDir = join(dir, name);
	try {
		mkdirSync(skillDir);
		return skillDir;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
		throw err;
	}
}

/** Writes <root>/.drafts/<name>/SKILL.md. Refuses paths outside <root>/.drafts. */
export function writeDraft(root: string, fields: SkillDraftFields, home: string = homedir()): string {
	// Redact every caller-supplied field, not just the auto-draft path: the
	// model-callable tool can be handed a procedure that quotes a token, and a
	// draft lives in a git repository until a human reviews it.
	const safe: SkillDraftFields = {
		name: fields.name,
		description: redactSecrets(fields.description),
		body: redactSecrets(fields.body),
	};
	assertDraftFields(safe);
	if (safe.body.length > MAX_BODY_CHARS) {
		throw new Error(`Skill body is too large (${safe.body.length} chars, max ${MAX_BODY_CHARS}).`);
	}
	if (isForbiddenPath(root, home)) throw new Error(`Refusing to write drafts under ${root}: that path is a live skills directory.`);
	const dir = draftsDir(root);
	mkdirSync(dir, { recursive: true });
	// Resolve after creating: a symlinked `.drafts` must not redirect the write.
	const realDir = realpathDeep(dir);
	if (isForbiddenPath(realDir, home)) throw new Error(`Refusing to write drafts under ${dir}: that path is a live skills directory.`);

	for (let attempt = 0; attempt < 100; attempt += 1) {
		const candidateName = attempt === 0 ? safe.name : `${safe.name}-${attempt + 1}`;
		// A suffix can push a max-length name past Pi's 64-char limit.
		if (validateName(candidateName)) continue;
		const skillDir = claimDraftDir(realDir, candidateName);
		if (!skillDir) continue;
		const target = join(skillDir, "SKILL.md");
		try {
			writeFileSync(target, buildSkillMarkdown(safe), { encoding: "utf8", flag: "wx" });
		} catch (err) {
			rmSync(skillDir, { recursive: true, force: true });
			throw err;
		}
		return target;
	}
	throw new Error(`Could not find a free draft name for "${safe.name}".`);
}

export interface DraftInfo {
	name: string;
	path: string;
	description: string;
	modified: string;
}

/** Lists drafts as {name, path, description, modified}, newest first. */
export function listDrafts(root: string): DraftInfo[] {
	const dir = draftsDir(root);
	if (!existsSync(dir)) return [];
	const out: DraftInfo[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const skillPath = join(dir, entry.name, "SKILL.md");
		// `existsSync`/`readFileSync`/`statSync` all follow links, so a crafted
		// symlink would expose an outside file's frontmatter through /skill-drafts.
		// Skip anything that is not a regular file.
		const stat = lstatIfExists(skillPath);
		if (!stat?.isFile()) continue;
		const md = safeRead(skillPath);
		out.push({
			name: entry.name,
			path: skillPath,
			description: frontmatterValue(md, "description") ?? "",
			modified: stat.mtime.toISOString(),
		});
	}
	return out.sort((a, b) => b.modified.localeCompare(a.modified));
}

function lstatIfExists(path: string) {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}

function safeRead(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function frontmatterValue(markdown: string, key: string): string | null {
	const match = markdown.match(/^---\n([\s\S]*?)\n---/);
	if (!match) return null;
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		if (line.slice(0, idx).trim() !== key) continue;
		const raw = line.slice(idx + 1).trim();
		try {
			return JSON.parse(raw) as string;
		} catch {
			return raw.replace(/^"|"$/g, "");
		}
	}
	return null;
}

/**
 * Promotes <root>/.drafts/<name> to <root>/<name>. Refuses if the target exists.
 *
 * Every path involved is resolved before the move, because `renameSync` follows
 * whatever it is handed: a symlinked `.drafts`, a symlinked draft directory, or a
 * symlinked SKILL.md would otherwise carry content from (or into) a live skills
 * directory. The forbidden-root check runs on real paths so a symlinked root
 * cannot redirect the promotion either.
 */
export function promoteDraft(root: string, name: string, home: string = homedir()): string {
	const nameError = validateName(name);
	if (nameError) throw new Error(nameError);
	if (isForbiddenPath(root, home)) throw new Error(`Refusing to promote under ${root}: that path is a live skills directory.`);

	const dir = draftsDir(root);
	const realDir = realpathDeep(dir);
	if (isForbiddenPath(realDir, home)) {
		throw new Error(`Refusing to promote from ${dir}: that path is a live skills directory.`);
	}

	const from = join(dir, name);
	const realFrom = realpathDeep(from);
	if (realFrom !== realDir && !realFrom.startsWith(realDir + sep)) {
		throw new Error(`Draft "${name}" resolves outside ${dir}; refusing to promote it.`);
	}
	if (isForbiddenPath(realFrom, home)) {
		throw new Error(`Draft "${name}" resolves into a live skills directory; refusing to promote it.`);
	}

	const markdown = join(from, "SKILL.md");
	if (!existsSync(markdown)) throw new Error(`No draft named "${name}".`);
	if (lstatSync(markdown).isSymbolicLink()) {
		throw new Error(`Draft "${name}" has a symlinked SKILL.md; refusing to promote it.`);
	}

	const to = join(root, name);
	if (isForbiddenPath(to, home)) throw new Error(`Refusing to promote into ${to}.`);
	if (existsSync(to)) throw new Error(`A skill named "${name}" already exists at ${to}; remove it first.`);
	renameSync(from, to);

	// The checks above and the rename are not atomic: another process could swap
	// SKILL.md for a symlink in between. Re-validate what actually landed and roll
	// the move back if it is not what was checked. The residual window is the gap
	// between this check and a concurrent skill loader, which a human-run command
	// cannot close.
	const promotedMarkdown = join(to, "SKILL.md");
	const bad =
		!existsSync(promotedMarkdown) ||
		lstatSync(promotedMarkdown).isSymbolicLink() ||
		isForbiddenPath(realpathDeep(to), home);
	if (bad) {
		renameSync(to, from);
		throw new Error(`Draft "${name}" changed while it was being promoted; it was moved back.`);
	}
	return promotedMarkdown;
}

export function draftExists(root: string, name: string): boolean {
	return existsSync(join(draftsDir(root), name, "SKILL.md"));
}

