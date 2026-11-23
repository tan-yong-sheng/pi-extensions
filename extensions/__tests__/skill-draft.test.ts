import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildSkillMarkdown,
	MAX_BODY_CHARS,
	draftsDir,
	isForbiddenPath,
	listDrafts,
	promoteDraft,
	redactSecrets,
	slugify,
	validateName,
	writeDraft,
} from "../lib/skill-draft.ts";

const dirs: string[] = [];
function tmpRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "skill-draft-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const fields = {
	name: "recover-bash-timeout",
	description: "Recover when a bash command times out.",
	body: "## Steps\n1. Retry with a longer timeout.\n\n## Verification\n- Exit code 0.",
};

describe("slugify", () => {
	test("lowercases and hyphenates", () => {
		expect(slugify("Fix Bash TIMEOUT!")).toBe("fix-bash-timeout");
	});
	test("falls back to untitled", () => {
		expect(slugify("!!!")).toBe("untitled");
	});
	test("caps at 64 chars without a trailing hyphen", () => {
		const slug = slugify("a".repeat(100));
		expect(slug.length).toBeLessThanOrEqual(64);
		expect(slug.endsWith("-")).toBe(false);
	});
});

describe("validateName", () => {
	test("accepts a normal name", () => {
		expect(validateName("recover-bash-timeout")).toBeNull();
	});
	test("rejects uppercase and underscores", () => {
		expect(validateName("Bad_Name")).not.toBeNull();
	});
	test("rejects leading/trailing/double hyphens", () => {
		expect(validateName("-bad")).not.toBeNull();
		expect(validateName("bad-")).not.toBeNull();
		expect(validateName("ba--d")).not.toBeNull();
	});
});

describe("buildSkillMarkdown", () => {
	test("emits frontmatter Pi can parse", () => {
		const md = buildSkillMarkdown(fields);
		expect(md).toContain("---\nname: recover-bash-timeout\n");
		expect(md).toContain('description: "Recover when a bash command times out."');
		expect(md).toContain("## Steps");
	});
	test("quotes descriptions containing colons", () => {
		const md = buildSkillMarkdown({ ...fields, description: "Use when: X fails" });
		expect(md).toContain('description: "Use when: X fails"');
	});
});

describe("writeDraft", () => {
	test("writes under .drafts, never at the root", () => {
		const root = tmpRoot();
		const path = writeDraft(root, fields);
		expect(path).toBe(join(draftsDir(root), fields.name, "SKILL.md"));
		expect(existsSync(path)).toBe(true);
		expect(existsSync(join(root, fields.name))).toBe(false);
	});
	test("second write gets a suffixed name", () => {
		const root = tmpRoot();
		writeDraft(root, fields);
		const second = writeDraft(root, fields);
		expect(second).toContain(`${fields.name}-2`);
	});
	test("refuses empty description", () => {
		const root = tmpRoot();
		expect(() => writeDraft(root, { ...fields, description: "  " })).toThrow(/description/i);
	});
	test("refuses empty body", () => {
		const root = tmpRoot();
		expect(() => writeDraft(root, { ...fields, body: "" })).toThrow(/body/i);
	});
});

describe("isForbiddenPath", () => {
	test("flags Pi's and agents' live skills dirs", () => {
		const home = tmpRoot();
		expect(isForbiddenPath(join(home, ".pi", "agent", "skills", "x"), home)).toBe(true);
		expect(isForbiddenPath(join(home, ".agents", "skills"), home)).toBe(true);
		expect(isForbiddenPath(join(home, "tan-yong-sheng", "skills"), home)).toBe(false);
	});
});

describe("listDrafts + promoteDraft", () => {
	test("lists drafts with description and promotes to live root", () => {
		const root = tmpRoot();
		const drafted = writeDraft(root, fields);
		const before = readFileSync(drafted, "utf8");
		const drafts = listDrafts(root);
		expect(drafts).toHaveLength(1);
		expect(drafts[0].name).toBe(fields.name);
		expect(drafts[0].description).toBe(fields.description);

		const promoted = promoteDraft(root, fields.name);
		expect(promoted).toBe(join(root, fields.name, "SKILL.md"));
		expect(existsSync(promoted)).toBe(true);
		expect(listDrafts(root)).toHaveLength(0);
		// Promoted file is byte-identical to what was drafted.
		expect(readFileSync(promoted, "utf8")).toBe(before);
	});
	test("promote refuses an existing live skill", () => {
		const root = tmpRoot();
		writeDraft(root, fields);
		// Simulate a pre-existing live skill.
		const liveDir = join(root, fields.name);
		mkdirSync(liveDir, { recursive: true });
		writeFileSync(join(liveDir, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
		expect(() => promoteDraft(root, fields.name)).toThrow(/already exists/);
	});
	test("promote refuses an unknown draft", () => {
		const root = tmpRoot();
		expect(() => promoteDraft(root, "nope")).toThrow(/No draft/);
	});
	test("promote refuses a symlinked draft directory", () => {
		const root = tmpRoot();
		const outside = tmpRoot();
		writeFileSync(join(outside, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
		mkdirSync(draftsDir(root), { recursive: true });
		symlinkSync(outside, join(draftsDir(root), "evil"), "dir");
		expect(() => promoteDraft(root, "evil")).toThrow(/resolves outside/);
	});
	test("promote refuses a symlinked SKILL.md", () => {
		const root = tmpRoot();
		const elsewhere = tmpRoot();
		const secret = join(elsewhere, "SKILL.md");
		writeFileSync(secret, "---\nname: x\ndescription: y\n---\n");
		writeDraft(root, fields);
		// Replace the drafted SKILL.md with a link to content outside .drafts.
		rmSync(join(draftsDir(root), fields.name, "SKILL.md"));
		symlinkSync(secret, join(draftsDir(root), fields.name, "SKILL.md"));
		expect(() => promoteDraft(root, fields.name)).toThrow(/symlinked SKILL.md/);
	});
	test("promote refuses when .drafts itself points into a live skills dir", () => {
		const home = tmpRoot();
		const live = join(home, ".pi", "agent", "skills");
		mkdirSync(live, { recursive: true });
		const root = tmpRoot();
		// A live skill sitting in the protected dir, reachable through .drafts.
		mkdirSync(join(live, fields.name), { recursive: true });
		writeFileSync(join(live, fields.name, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
		symlinkSync(live, draftsDir(root), "dir");
		expect(() => promoteDraft(root, fields.name, home)).toThrow(/live skills directory/);
		// The protected skill must still be there: promotion must not move it out.
		expect(existsSync(join(live, fields.name, "SKILL.md"))).toBe(true);
	});
	test("listDrafts skips a draft whose SKILL.md is a symlink", () => {
		const root = tmpRoot();
		const outside = tmpRoot();
		const secret = join(outside, "SKILL.md");
		writeFileSync(secret, "---\nname: x\ndescription: leaked-description\n---\n");
		writeDraft(root, fields);
		rmSync(join(draftsDir(root), fields.name, "SKILL.md"));
		symlinkSync(secret, join(draftsDir(root), fields.name, "SKILL.md"));
		// listDrafts must not read through the link and leak the outside file.
		expect(listDrafts(root)).toHaveLength(0);
	});
});

describe("forbidden-root enforcement", () => {
	test("refuses a root that is a symlink to a live skills dir", () => {
		const home = tmpRoot();
		const live = join(home, ".pi", "agent", "skills");
		mkdirSync(live, { recursive: true });
		const alias = join(tmpRoot(), "alias");
		symlinkSync(live, alias, "dir");
		expect(isForbiddenPath(alias, home)).toBe(true);
		expect(() => writeDraft(alias, fields, home)).toThrow(/live skills directory/);
	});
	test("refuses a .drafts symlink pointing at a live skills dir", () => {
		const home = tmpRoot();
		const live = join(home, ".agents", "skills");
		mkdirSync(live, { recursive: true });
		const root = tmpRoot();
		symlinkSync(live, draftsDir(root), "dir");
		expect(() => writeDraft(root, fields, home)).toThrow(/live skills directory/);
	});
	test("still allows the configured global skills root", () => {
		const home = tmpRoot();
		expect(isForbiddenPath(join(home, "tan-yong-sheng", "skills"), home)).toBe(false);
	});
});

describe("writeDraft limits", () => {
	test("refuses an oversized body", () => {
		const root = tmpRoot();
		expect(() => writeDraft(root, { ...fields, body: "x".repeat(MAX_BODY_CHARS + 1) })).toThrow(/too large/);
	});
	test("never creates a draft name longer than 64 chars", () => {
		const root = tmpRoot();
		const longName = "a".repeat(64);
		writeDraft(root, { ...fields, name: longName });
		// The suffix would push the name to 66 chars, which Pi would reject, so the
		// second write must fail rather than leave an unloadable draft behind.
		expect(() => writeDraft(root, { ...fields, name: longName })).toThrow(/free draft name/);
		expect(listDrafts(root)).toHaveLength(1);
	});
	test("redacts secrets in caller-provided body and description", () => {
		const root = tmpRoot();
		const target = writeDraft(root, {
			...fields,
			description: "Use the key sk-abcdefghijklmnopqrstuvwxyz012345 when calling the API.",
			body: 'curl -H "Authorization: Bearer abc.def-123" https://example.com', // gitleaks:allow
		});
		const content = readFileSync(target, "utf8");
		expect(content).not.toContain("abc.def-123");
		expect(content).not.toContain("sk-abcdefghijklmnopqrstuvwxyz012345");
		expect(content).toContain("Bearer [redacted]");
	});
});

describe("redactSecrets", () => {
	test("removes bearer tokens and known key shapes", () => {
		const out = redactSecrets('curl -H "Authorization: Bearer abc.def-123" https://x'); // gitleaks:allow
		expect(out).not.toContain("abc.def-123");
		expect(out).toContain("Bearer [redacted]");
		expect(redactSecrets("token ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toContain("[redacted-token]");
		expect(redactSecrets("sk-abcdefghijklmnopqrstuvwxyz012345")).toContain("[redacted-token]");
	});
	test("removes secrets in query strings", () => {
		const out = redactSecrets("https://api.example.com/v1?api_key={{SECRET_s3cr3tvalue}}&ok=1");
		expect(out).not.toContain("{{SECRET_s3cr3tvalue}}");
		expect(out).toContain("api_key=[redacted]");
		expect(out).toContain("ok=1");
	});
	test("removes password, client_secret and Basic auth", () => {
		expect(redactSecrets("https://x.test/?password=hunter2")).not.toContain("hunter2");
		expect(redactSecrets("https://x.test/?client_secret=abc123")).not.toContain("abc123");
		const basic = redactSecrets('curl -H "Authorization: Basic dXNlcjpwYXNz" https://x'); // gitleaks:allow
		expect(basic).not.toContain("dXNlcjpwYXNz");
		expect(basic).toContain("Authorization: Basic [redacted]");
	});
	test("leaves ordinary text alone", () => {
		expect(redactSecrets("npm install failed with EACCES")).toBe("npm install failed with EACCES");
	});
});
